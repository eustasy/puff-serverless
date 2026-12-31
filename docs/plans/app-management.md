# Operator app management — design

Status: **implemented**. Closes the last open item in `phase-1-7-parity.md` (Phase 7, operator app-management UI).

## Intent

Operators can take an app from nothing to fully usable in the browser: registration, redirect URIs, licensing, pricing and credentials. Today every step is hand-written SQL. Rotating a client secret must no longer cause an outage.

### Goals

- No SQL needed to register, configure, price, disable or re-enable an app.
- Secrets can overlap, so an app can switch to a new one before the old one stops working.
- Existing apps keep working through the migration with their current credentials.
- Every change is audited.

### Non-goals

- Deleting apps. Deletion cascades into licensing, pricing, subscriptions and usage; disabling covers the need.
- Creating Stripe products, prices or meters. Operators paste in the Stripe price ID.
- Changing `client_id` after creation.
- App self-registration, org-owned apps and public (secretless) clients.
- The Phase 11 redesign. These pages use the existing styles.

**It has failed if** a plaintext secret can be seen twice, is logged or reaches the audit log; if deploying it breaks an existing app's login; or if a non-operator can read or change anything.

## Approaches

|                | Approach                                      | Trade-off                                                                |
| -------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| **A (chosen)** | New `app_secrets` table                       | One more table; user credentials untouched, clean cascade                |
| B              | Extend `secrets` with an app owner and expiry | One home for secrets, but loosens constraints on the password/TOTP table |
| C              | "Previous secret" columns on `apps`           | Smallest, but two secrets at most and no last-used tracking              |

A was picked because it isolates user credentials and matches the one-table-per-subject pattern of the key/value stores.

## Schema

`sql/app_secrets.sql`, imported after `apps.sql`:

| Column              | Notes                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `app_secret_uuid`   | Primary key                                                                                                           |
| `app_uuid`          | FK to `apps`, `ON DELETE CASCADE`, indexed                                                                            |
| `secret_name`       | Operator's label                                                                                                      |
| `secret_value`      | `hash:salt`, as today                                                                                                 |
| `secret_algo`       | Hash algorithm. Verification uses this, so changing the project's preferred algorithm does not invalidate app secrets |
| `secret_created_at` |                                                                                                                       |
| `secret_last_used`  | Nullable                                                                                                              |
| `secret_expires_at` | Nullable; null means no expiry                                                                                        |

`sql/schedules.sql` gains a TTL rule removing rows 30 days after they expire.

### Migration

1. Create `app_secrets` and apply its TTL rule.
2. Copy each `apps.client_secret` into it, named `Original`, algorithm `SHA-384`, no expiry. The copy must be safe to re-run.
3. Drop `NOT NULL` on `apps.client_secret`, so the new code can insert apps without it.
4. Deploy.
5. Once logins are confirmed, drop `apps.client_secret`. Until then, rolling back the Worker still works for existing apps and their original secrets.

The SQL goes in `docs/Deployment.md`. The operator runs it; the implementation does not touch the production database.

## Backend

**`src/app-secrets.ts`** (new)

- `createAppSecret`: 32 random bytes, base64url, server-generated. Returns the plaintext once.
- `listAppSecrets`: never selects `secret_value`.
- `expireAppSecret`: sets the expiry of a live secret. `revokeAppSecret` deletes the row, effective immediately.
- At most 5 unexpired secrets per app, checked in a transaction.

**`src/apps.ts`**

- `createApp` inserts the app and its first secret in one transaction. A duplicate `client_id` returns 409.
- `updateApp`, `setAppActive`, and `readAppForOperator`, which includes disabled apps. Existing reads stay active-only.
- `verifyAppCredentials` checks the candidate against every unexpired secret. Its signature and result are unchanged, so `/oauth/token` and the usage API need no edits.
- A match updates `secret_last_used`, at most once every 5 minutes per secret. A failure there is logged and never fails the login.
- `client_secret` is removed from `AppRow` and `APP_COLUMNS`.

**`src/billing.ts`** gains `setPricing` (upsert on app and tier) and `removePricing`. Tiers, permissions and pool size use the existing `app-keyvalues.ts`, with the app as both subject and owner.

### Validation

- **Name:** required, 100 characters at most.
- **`client_id`:** 3–64 characters of `a-z`, `0-9`, `.`, `_`, `-`. Applies to new apps only.
- **Redirect URIs:** one per line, 1–20, deduplicated. Absolute `https:`, or `http:` for `localhost`, `127.0.0.1` and `[::1]`. No fragment, credentials or wildcard. Stored exactly as typed, because matching is exact.
- **Tier and permission names:** 1–64 characters of `a-z`, `0-9`, `_`, `-`, `:`.
- **Trial days:** blank, or 1–730. **Pool size:** a whole number, 1 or more.
- **Pricing:** the tier must be declared; price is a whole number of cents, 0 or more; three-letter lowercase currency; `month` or `year`; ID starts with `price_`.

### Endpoints

All under `/api/admin/apps/`, so the existing operator gate applies with no middleware change.

| Method and path                                                          | Purpose                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------- |
| `GET list`, `POST create`                                                | Directory and registration                      |
| `GET [app_uuid]/read`                                                    | Details fragment                                |
| `POST [app_uuid]/update`                                                 | Name, redirect URIs, licensing mode, trial days |
| `POST [app_uuid]/enable`, `disable`                                      |                                                 |
| `GET [app_uuid]/secrets/list`, `POST secrets/create`, `expire`, `revoke` |                                                 |
| `GET [app_uuid]/licensing/read`, `POST licensing/set`, `remove`          | Tiers, permissions and pool size                |
| `GET [app_uuid]/pricing/list`, `POST pricing/set`, `remove`              |                                                 |

Responses containing a plaintext secret send `Cache-Control: no-store`.

### Guardrails

- **Licensing mode:** moving from `none` to any other mode cuts off orgs without a subscription. The confirmation says so.
- **Removing a tier or its price** returns 409 while a subscription on that tier is not `canceled`. Removing a tier also requires its price to be removed first.
- **Editing a price** affects new checkouts and tier changes only; the page says existing subscriptions keep their Stripe price.
- **Revoking the last live secret** is allowed, because a leak may demand it. The confirmation says the app will stop working.

### Audit events

`app.created`, `app.updated`, `app.enabled`, `app.disabled`, `app.secret.created`, `app.secret.expiry_set`, `app.secret.revoked`, `app.licensing.set`, `app.licensing.removed`, `app.pricing.set`, `app.pricing.removed`.

Severity is `notice`, except `app.disabled` and the three secret events, which are `alert`. Metadata records changed fields and the secret's UUID and name, never its value or hash.

## Pages

Server-rendered shells with HTMX sections, like the organisation pages. The shell checks only that a session cookie is present; the fragments enforce operator access. There is no link from `/account`; the URL is documented for operators.

```text
/admin/apps
  Apps                                         [Register an app]
  My App      my-app      seat   Active        Manage
  Old Tool    old-tool    none   Disabled      Manage

/admin/apps/:app_uuid
  My App                                       Active
  Details      name · client ID (fixed) · redirect URIs · mode · trial   [Save]
  Secrets                                      [Add secret]
    2026-12    last used 2 min ago    active          [Expire in 7 days] [Revoke]
    Original   last used 3 days ago   expires in 7d   [Revoke]
  Licensing    tiers · permissions · default pool size (floating only)
  Pricing      pro   30.00 usd / month   price_abc                       [Remove]
  Disable app                                  [Disable]
```

A new secret appears once with "Copy this now. You won't be able to see it again." Rotation is: add a secret, deploy it to the app, expire the old one, and watch its last-used time.

## Tests and docs

- Unit tests for each new `src/` function and endpoint, following the `FakeDb` pattern.
- Specific cases: either of two live secrets verifies; expired and revoked ones do not; a stored algorithm other than the preferred one verifies; secret values never appear in list output or audit metadata; non-operators get 403.
- `docs/Operations.md`: replace the SQL registration steps, whose hashing instructions are wrong, and add rotation.
- `docs/Deployment.md`: migration, import order, and pricing through the UI. Correct the claim that `billing_interval` is free-form; the schema allows only `month` and `year`.
- Update `CLAUDE.md`'s import order, `docs/Architecture.md`, `docs/Hierarchy.md`, the scoped instructions, and the parity plan's checkbox.

## Left to the builder

File layout within these modules, fragment markup, and wording not quoted here.
