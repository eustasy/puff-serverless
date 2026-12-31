# Operator App Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Operators can register, configure, price, disable and rotate credentials for OAuth apps in the browser, with no SQL.

**Architecture:** A new `app_secrets` table holds several overlapping secrets per app, and `verifyAppCredentials` checks all live ones behind its existing signature. Domain functions in `src/` are wrapped by thin HTMX-fragment endpoints under `/api/admin/apps/`, which the existing operator gate already covers. Two server-rendered shells load those fragments.

**Tech Stack:** Cloudflare Pages Functions, CockroachDB via `pg`, HTMX 4, Vitest.

**Spec:** `docs/plans/app-management.md`

## Global Constraints

- `src/` functions take `dbClient` first and return envelopes; they never throw.
- All SQL is parameterised. Multi-statement writes use `runInTransaction`; business aborts throw `Rollback`.
- All reflected input goes through `escapeHtml`. `resultPositive` and `resultNegative` already escape, so do not escape twice.
- Plaintext secrets and hashes never reach logs, audit metadata or list output. Responses containing a plaintext secret send `Cache-Control: no-store`.
- Every handler file exports a catch-all `onRequest` returning `methodNotAllowed(...)`, and validates before touching the database.
- Every successful write emits its audit event with `emitFromContext`, setting `target_app_uuid` and `target_label` (the app name).
- At most 5 unexpired secrets per app. Never delete apps. `client_id` is immutable.
- No new dependencies and no new client-side JavaScript.
- Never run SQL against, or deploy to, production. The operator does both.

## Review Focus

- **Redirect URIs pasted from Windows or submitted by a textarea** (`\r\n`, blank lines, trailing spaces): each line is trimmed and blanks dropped, or exact matching would fail at login. Task 2.
- **A price typed as `30.00` in the cents field:** rejected with a message, never read as 30 cents. Task 3.
- **A secret UUID belonging to a different app:** returns 404 and changes nothing. Task 1.
- **A disabled app:** still opens and can be edited, have secrets rotated and be re-enabled. Tasks 2 and 4.
- **An unknown or mistyped app UUID:** returns 404, not a foreign-key 500. Tasks 1 and 4.

## File Structure

| File                                                            | Responsibility                                 |
| --------------------------------------------------------------- | ---------------------------------------------- |
| `sql/app_secrets.sql`                                           | Table                                          |
| `src/app-secrets.ts`                                            | Create, list, expire, revoke and match secrets |
| `src/apps.ts`                                                   | App reads and writes, credential verification  |
| `src/utilities/app-validation.ts`                               | Pure input validation                          |
| `src/app-licensing.ts`                                          | Tiers, permissions and default pool size       |
| `src/billing.ts`                                                | Adds pricing writes                            |
| `src/utilities/admin-apps.ts`                                   | Shared endpoint helpers and fragment builders  |
| `functions/api/admin/apps/**`                                   | Endpoints                                      |
| `functions/admin/apps.ts`, `functions/admin/apps/[app_uuid].ts` | Page shells                                    |

---

### Task 1: Secrets table and module

**Files:**

- Create: `sql/app_secrets.sql`, `src/app-secrets.ts`, `test/app-secrets.test.ts`
- Modify: `sql/schedules.sql`, `types.d.ts`

**Interfaces — produces:**

```ts
// types.d.ts (global)
interface AppSecretRow {
  app_secret_uuid: string;
  app_uuid: string;
  secret_name: string;
  secret_created_at: Date;
  secret_last_used: Date | null;
  secret_expires_at: Date | null;
}

// src/app-secrets.ts
export const MAX_LIVE_APP_SECRETS = 5;
export interface NewAppSecret {
  app_secret_uuid: string;
  plaintext: string;
  stored: string;
  algo: string;
}
export function generateAppSecret(): Promise<NewAppSecret>;
export function insertAppSecret(dbClient: DbClient, app_uuid: string, secret_name: string, secret: NewAppSecret): Promise<void>; // throws; for use inside a transaction
export function createAppSecret(
  dbClient: DbClient,
  app_uuid: string,
  secret_name: string,
): Promise<Envelope<{ app_secret_uuid: string; plaintext: string }>>;
export function listAppSecrets(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ secrets: AppSecretRow[] }>>;
export function expireAppSecret(
  dbClient: DbClient,
  app_uuid: string,
  app_secret_uuid: string,
  days: number,
): Promise<Envelope<{ secret_name: string }>>;
export function revokeAppSecret(dbClient: DbClient, app_uuid: string, app_secret_uuid: string): Promise<Envelope<{ secret_name: string }>>;
export function matchAppSecret(dbClient: DbClient, app_uuid: string, candidate: string): Promise<boolean>; // throws on a failed SELECT
```

- [ ] **Step 1: Write `sql/app_secrets.sql`** in the style of `sql/apps.sql`: `app_secret_uuid`, `app_uuid`, `secret_name`, `secret_value` and `secret_algo` as `STRING NOT NULL`; `secret_created_at TIMESTAMP NOT NULL` defaulting to now; `secret_last_used` and `secret_expires_at` as `TIMESTAMP NULL`; FK `app_secrets_app_uuid_fkey` with `ON DELETE CASCADE`; index `idx_app_secrets_app_uuid`.
- [ ] **Step 2: Add the TTL rule** to `sql/schedules.sql`, with `ttl_job_cron = '0 * * * *'` and expression `secret_expires_at::TIMESTAMPTZ + INTERVAL ''30 days''`. A null expiry yields null, so those rows are kept.
- [ ] **Step 3: Write the failing tests** in `test/app-secrets.test.ts`:

| Test                                          | Assertion                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| generates a 32-byte base64url secret          | `plaintext` matches `/^[A-Za-z0-9_-]{43}$/`; two calls differ; `algo` is `SHA-384`; `stored` contains `:` and not the plaintext |
| create stores the hash, not the plaintext     | no `db.calls` value equals the returned `plaintext`; status 201                                                                 |
| create rejects a sixth live secret            | live count 5 → 409, no `INSERT` issued                                                                                          |
| create on an unknown app                      | app `SELECT` returns no rows → 404, no `INSERT`                                                                                 |
| create requires a name                        | `""` and 101 characters → 400, `db.calls` is empty                                                                              |
| list never selects the hash                   | SQL does not match `/secret_value/`                                                                                             |
| expire only touches a live secret of this app | `UPDATE` filters on both UUIDs and on being live; values include app, secret and `7`; no rows → 404                             |
| expire validates days                         | `0`, `1.5`, `366` → 400                                                                                                         |
| revoke is scoped to the app                   | `DELETE` filters on both UUIDs; no rows → 404                                                                                   |
| match accepts either of two live secrets      | both plaintexts → `true`; a third → `false`                                                                                     |
| match filters out expired rows                | SQL matches `/secret_expires_at IS NULL OR secret_expires_at > /`                                                               |
| match uses the stored algorithm               | a row hashed with `SHA-512` and `secret_algo: "SHA-512"` → `true`                                                               |
| match ignores a malformed row                 | `secret_value: "nocolon"` → `false`                                                                                             |
| match survives a failed last-used update      | `UPDATE` rejects → still `true`                                                                                                 |
| each envelope function maps a DB error        | status 500                                                                                                                      |

- [ ] **Step 4: Run** `npx vitest run test/app-secrets.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 5: Implement.** Encode with `src/utilities/base64url.ts`. `createAppSecret` checks the app exists, counts live secrets and inserts, all in one `runInTransaction`. After a match, issue one awaited `UPDATE` whose `WHERE` skips rows with `secret_last_used` in the last 5 minutes; catch and log its failure.
- [ ] **Step 6: Run** `npx vitest run test/app-secrets.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** `Add app_secrets table and module.`

### Task 2: App writes and multi-secret verification

**Files:**

- Create: `src/utilities/app-validation.ts`, `test/utilities/app-validation.test.ts`
- Modify: `src/apps.ts`, `sql/apps.sql`, `types.d.ts`, `test/apps.test.ts`, and any fixture that sets `client_secret` on an `AppRow`

**Interfaces — consumes:** `generateAppSecret`, `insertAppSecret`, `matchAppSecret`.

**Produces:**

```ts
// src/utilities/app-validation.ts
export function validateClientId(value: string): string | null; // error message or null
export function parseRedirectUris(raw: string): { uris: string[] } | { error: string };
export function validateLicenseName(value: string): string | null;
export function parseTrialDays(raw: string): { days: number | null } | { error: string };
export function parseWholeNumber(raw: string, min: number): number | null; // digits only

// src/apps.ts
export interface AppDetails {
  app_name: string;
  redirect_uris: string[];
  app_licensing_mode: AppLicensingMode;
  app_default_trial_days: number | null;
}
export function createApp(
  dbClient: DbClient,
  client_id: string,
  details: AppDetails,
): Promise<Envelope<{ app_uuid: string; plaintext: string }>>;
export function readAppForOperator(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ app: AppRow }>>;
export function updateApp(dbClient: DbClient, app_uuid: string, details: AppDetails): Promise<Envelope>;
export function setAppActive(dbClient: DbClient, app_uuid: string, active: boolean): Promise<Envelope>;
```

- [ ] **Step 1: Write the failing validation tests:**

| Function                   | Accepts                                                                                      | Rejects                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `validateClientId`         | `my-app`, `a.b_c`, 64 characters                                                             | `ab`, 65 characters, `My-App`, `a b`, `a:b`                                                                                                     |
| `parseRedirectUris`        | `https://a.example/cb`, `http://localhost:3000/cb`, `http://127.0.0.1/cb`, `http://[::1]/cb` | empty, `http://a.example/cb`, `https://a.example/cb#x`, `https://u:p@a.example/`, `https://*.a.example/`, `javascript:alert(1)`, `/cb`, 21 URIs |
| `validateLicenseName`      | `pro`, `read:all`                                                                            | empty, 65 characters, `Pro`, `a b`                                                                                                              |
| `parseTrialDays`           | `""` → `null`, `14` → `14`                                                                   | `0`, `731`, `1.5`, `abc`                                                                                                                        |
| `parseWholeNumber(raw, 0)` | `0`, `3000`                                                                                  | `30.00`, `-1`, `1e3`, empty                                                                                                                     |

Also: `parseRedirectUris(" https://a.example/cb \r\n\r\nhttps://a.example/cb\r\nhttps://b.example/cb")` returns exactly `["https://a.example/cb", "https://b.example/cb"]`, and `https://a.example` is returned without an added trailing slash.

- [ ] **Step 2: Run them; expect FAIL. Implement; expect PASS.**
- [ ] **Step 3: Write the failing `test/apps.test.ts` changes.** Remove `client_secret` from `sampleApp`. Rework the `verifyAppCredentials` tests to script `FROM app_secrets`, keeping the existing outcomes for right secret, wrong secret, unknown app, malformed value and DB error. Add:

| Test                                                  | Assertion                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| app reads no longer select the secret                 | no query matches `/client_secret/`                                                    |
| `createApp` inserts app and secret in one transaction | both `INSERT`s sit between `BEGIN` and `COMMIT`; secret name is `Initial`; status 201 |
| `createApp` on a taken `client_id`                    | `pgError("23505")` → 409, "That client ID is already in use."                         |
| `createApp` rolls back if the secret insert fails     | 500, `ROLLBACK` issued, no plaintext in the result                                    |
| `readAppForOperator` returns a disabled app           | SQL does not match `/app_active = TRUE/`                                              |
| `updateApp` never changes `client_id`                 | SQL does not match `/client_id/`; no rows → 404                                       |
| `setAppActive`                                        | values `[false, "a-1"]`; no rows → 404                                                |

- [ ] **Step 4: Run** `npx vitest run test/apps.test.ts`; expect FAIL.
- [ ] **Step 5: Implement.** Remove `client_secret` from `APP_COLUMNS`, `AppRow` and `sql/apps.sql`. Remove `hashClientSecret` and its test, which `generateAppSecret` replaces. Update the stale header comments.
- [ ] **Step 6: Run** `npm test && npm run typecheck`. Expected: PASS, with no edits to `functions/oauth/token.ts` or the usage API.
- [ ] **Step 7: Commit** `Verify app credentials against app_secrets and add app writes.`

### Task 3: Audit events, licensing and pricing writes

**Files:**

- Create: `src/app-licensing.ts`, `test/app-licensing.test.ts`
- Modify: `src/hooks/events.ts`, `src/billing.ts`, `test/billing.test.ts`

**Interfaces — consumes:** `app-keyvalues.ts`, `listAppTiers`, `listAppPermissions`, `validateLicenseName`, `parseWholeNumber`.

**Produces:**

```ts
// src/app-licensing.ts
export type LicensingKind = "tier" | "perm" | "pool";
export function readAppLicensing(
  dbClient: DbClient,
  app_uuid: string,
): Promise<Envelope<{ tiers: { name: string; label: string }[]; perms: { name: string; label: string }[]; pool: number | null }>>;
export function setAppLicensing(
  dbClient: DbClient,
  app_uuid: string,
  kind: LicensingKind,
  name: string,
  value: string,
): Promise<Envelope<{ created: boolean }>>;
export function removeAppLicensing(dbClient: DbClient, app_uuid: string, kind: LicensingKind, name: string): Promise<Envelope>;

// src/billing.ts
export interface PricingInput {
  tier: string;
  price_cents: number;
  currency: string;
  billing_interval: string;
  provider_price_id: string;
}
export function setPricing(dbClient: DbClient, app_uuid: string, input: PricingInput): Promise<Envelope>;
export function removePricing(dbClient: DbClient, app_uuid: string, tier: string): Promise<Envelope>;
```

New `EVENTS` keys: `APP_CREATED`, `APP_UPDATED`, `APP_ENABLED`, `APP_DISABLED`, `APP_SECRET_CREATED`, `APP_SECRET_EXPIRY_SET`, `APP_SECRET_REVOKED`, `APP_LICENSING_SET`, `APP_LICENSING_REMOVED`, `APP_PRICING_SET`, `APP_PRICING_REMOVED`. Values are as listed in the spec. Severity is `alert` for `APP_DISABLED` and the three secret events, and `notice` for the rest.

- [ ] **Step 1: Write the failing tests:**

| Test                                            | Assertion                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| tier, perm and pool map to the right keys       | `license:tiers:pro`, `license:perms:read`, `license:floating:max`, with the app as subject and owner |
| a bad name, blank label or pool of `0` or `1.5` | 400, no query                                                                                        |
| removing a tier that still has a price          | 409, no `DELETE`                                                                                     |
| removing a tier with a live subscription        | 409; the check uses `status <> 'canceled'`                                                           |
| removing an unused tier                         | 200                                                                                                  |
| removing a missing entry                        | 404                                                                                                  |
| `setPricing` on an undeclared tier              | 400, no `INSERT`                                                                                     |
| `setPricing` rejects bad input                  | `price_cents` `-1` or `1.5`, currency `USD` or `us`, interval `week`, ID `prod_1` → 400              |
| `setPricing` upserts                            | SQL matches `/ON CONFLICT \(app_uuid, tier\)/`                                                       |
| `removePricing` with a live subscription        | 409, no `DELETE`                                                                                     |
| `removePricing` when missing                    | 404                                                                                                  |

- [ ] **Step 2: Run** `npx vitest run test/app-licensing.test.ts test/billing.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.** Each guard and its delete share one `runInTransaction`, so the tier delete uses its own `DELETE` statement instead of nesting `deleteKeyValue`. The pool entry ignores `name`.
- [ ] **Step 4: Run** `npm test && npm run typecheck`; expect PASS.
- [ ] **Step 5: Commit** `Add app licensing and pricing writes with audit events.`

### Task 4: App and secret endpoints

**Files:**

- Create: `src/utilities/admin-apps.ts`, `test/api/admin-apps.test.ts`
- Create under `functions/api/admin/apps/`: `list.ts`, `create.ts`, `[app_uuid]/{read,update,enable,disable}.ts`, `[app_uuid]/secrets/{list,create,expire,revoke}.ts`

**Interfaces — produces:**

```ts
// src/utilities/admin-apps.ts
export function readForm(request: Request): Promise<FormData | Response>; // 400 fragment on a bad body
export function loadApp(context: Parameters<Handler<"app_uuid">>[0]): Promise<AppRow | Response>; // includes disabled; 404 fragment
export function parseAppDetails(form: FormData): AppDetails | { error: string };
export function secretOnceFragment(
  plaintext: string,
  app: { app_uuid: string; client_id: string },
  status?: number,
  headers?: Record<string, string>,
): Response; // always no-store
```

Form fields: `client_id`, `name`, `redirect_uris`, `licensing_mode`, `trial_days`, `confirm_mode`, `secret_name`, `app_secret_uuid`. Refresh triggers: `appsChanged`, `appChanged`, `appSecretsChanged`.

- [ ] **Step 1: Write the failing tests**, mocking `emitFromContext` as `test/utilities/entitlements-endpoint.test.ts` does:

| Test                                                          | Assertion                                                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| policy covers the new routes                                  | `policyFor("/api/admin/apps/x/secrets/create")` has `operator: true`                           |
| list and read escape app names                                | `<script>` in a name appears only as `&lt;script&gt;`                                          |
| list shows disabled apps                                      | contains `Disabled`                                                                            |
| create returns the secret once                                | 201, body contains the plaintext, `Cache-Control` is `no-store`, `HX-Trigger` is `appsChanged` |
| audit never holds the secret                                  | `JSON.stringify` of every emit call lacks the plaintext and the stored hash                    |
| create with invalid input                                     | 400, `db.calls` is empty, no emit                                                              |
| every `[app_uuid]` endpoint on an unknown app                 | 404                                                                                            |
| read, update, secret create and enable work on a disabled app | 2xx                                                                                            |
| update from `none` to `seat` without `confirm_mode=yes`       | 409 and no `UPDATE`; with it, 200                                                              |
| update audits what changed                                    | metadata is `{ changed: ["app_name"] }` when only the name differs                             |
| secret create                                                 | 201, `no-store`, `HX-Trigger: appSecretsChanged`                                               |
| secret expire                                                 | uses 7 days                                                                                    |
| revoke confirmation on the only live secret                   | list fragment contains "will stop working"                                                     |
| a wrong method on each file                                   | 405 with the right `Allow`                                                                     |

- [ ] **Step 2: Run** `npx vitest run test/api/admin-apps.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.** Exact copy: "Copy this now. You won't be able to see it again."; the mode checkbox, shown only when the current mode is `none`, reads "I understand that organisations without a subscription will lose access." Revoke and disable use `hx-confirm` naming the secret or app. Tables have `scope="col"` headers and row buttons an `aria-label` naming their object.
- [ ] **Step 4: Run** `npm test && npm run typecheck`; expect PASS.
- [ ] **Step 5: Commit** `Add operator endpoints for apps and their secrets.`

### Task 5: Licensing and pricing endpoints

**Files:**

- Create under `functions/api/admin/apps/[app_uuid]/`: `licensing/{read,set,remove}.ts`, `pricing/{list,set,remove}.ts`
- Modify: `test/api/admin-apps.test.ts`

**Interfaces — consumes:** Task 3's functions, `listPricing`, `readForm`, `loadApp`. Form fields: `kind`, `name`, `value`; `tier`, `price_cents`, `currency`, `billing_interval`, `provider_price_id`. Triggers: `appLicensingChanged`, `appPricingChanged`.

- [ ] **Step 1: Write the failing tests:**

| Test                           | Assertion                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| an unknown `kind`              | 400                                                                                                       |
| the pool form                  | present only when the mode is `floating`                                                                  |
| labels are escaped             | as in Task 4                                                                                              |
| `price_cents=30.00`            | 400, "Enter the price in cents as a whole number, for example 3000.", no query                            |
| pricing list                   | shows `30.00 usd / month` for 3000 and the copy "Existing subscriptions keep their current Stripe price." |
| pricing with no tiers declared | "Add a tier before setting a price." and no form                                                          |
| a 409 from the domain layer    | passed through as a `result-negative` with status 409                                                     |
| set and remove                 | emit the matching event and send the matching trigger                                                     |
| a wrong method on each file    | 405                                                                                                       |

- [ ] **Step 2: Run; expect FAIL. Implement; run** `npm test && npm run typecheck`; expect PASS.
- [ ] **Step 3: Commit** `Add operator endpoints for app licensing and pricing.`

### Task 6: Pages

**Files:**

- Create: `functions/admin/apps.ts`, `functions/admin/apps/[app_uuid].ts`, `test/api/admin-pages.test.ts`

- [ ] **Step 1: Write the failing tests:** without a `session_token` cookie, each page returns 302 to `/login` and stashes its own path; with one, 200 HTML containing its fragment URLs; the UUID is URL-encoded (`a"b` never appears raw); a POST returns 405.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement**, modelled on `functions/organisations/[org_uuid]/billing.ts`. The directory page has the registration form and the list. The app page has details, secrets, licensing and pricing sections, each loading its fragment on `load` and on its own trigger; licensing also reloads on `appChanged`, and pricing on `appLicensingChanged`. Give each section its own message area next to its controls. A new secret renders in the message area, so the list refresh cannot wipe it.
- [ ] **Step 4: Run** `npm test && npm run lint && npm run build`; expect PASS.
- [ ] **Step 5: Check in a browser** with `npx wrangler dev`, only if a non-production database is configured; confirm which one first. Register an app, add a second secret, expire the first, set a tier and price, then disable and enable. If no such database exists, report this step as not done.
- [ ] **Step 6: Commit** `Add operator pages for managing apps.`

### Task 7: Documentation and migration

**Files:**

- Modify: `docs/{Deployment,Operations,Architecture,Hierarchy}.md`, `CLAUDE.md`, `.github/instructions/{architecture,database,security}.instructions.md`, `docs/plans/phase-1-7-parity.md`, `docs/plans/app-management.md`

- [ ] **Step 1: Add the migration to `docs/Deployment.md`:** apply `sql/app_secrets.sql` and the updated `sql/schedules.sql`, run the SQL below, deploy, confirm an app can log in, then `ALTER TABLE apps DROP COLUMN client_secret;`.

```sql
-- Run once, before deploying. Skips any app that already has a secret.
INSERT INTO app_secrets (app_secret_uuid, app_uuid, secret_name, secret_value, secret_algo)
SELECT gen_random_uuid()::STRING, a.app_uuid, 'Original', a.client_secret, 'SHA-384'
FROM apps AS a
WHERE a.client_secret IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM app_secrets AS s WHERE s.app_uuid = a.app_uuid);

ALTER TABLE apps ALTER COLUMN client_secret DROP NOT NULL;
```

Warn against re-running the copy after deploying: it could restore a revoked secret. State that rolling back the Worker works only for apps created before the deploy, using their original secrets.

- [ ] **Step 2: Replace the SQL registration steps** in `docs/Operations.md` with the page at `/admin/apps`, and add a "Rotating a client secret" section: add, deploy to the app, expire the old one, watch its last-used time. Include the leak case: revoke immediately.
- [ ] **Step 3: Correct pricing in `docs/Deployment.md`:** use the page, and state that `billing_interval` is `month` or `year`.
- [ ] **Step 4: Update the rest:** import order (`app_secrets.sql` after `apps.sql`), the `apps` column descriptions, and the parity checkbox. Mark the design as implemented.
- [ ] **Step 5: Check** that `git grep -nE 'client_secret' docs sql src .github CLAUDE.md` shows no text implying the hash lives on `apps`, apart from the migration and history.
- [ ] **Step 6: Run** `npm run lint && npm run build && npx vitest run --coverage`; expect PASS with the thresholds met.
- [ ] **Step 7: Commit** `Document operator app management and the app_secrets migration.`
