# Organisation Apps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to
> implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let organisations buy apps and choose who uses them, and make sign-in enforce it.

**Architecture:** An `app_assignments` table holds each organisation's access list. `src/app-access.ts` resolves a person to a tier from it,
and every OAuth path uses that one check. Each tier is `seat`, `floating` or `usage`. Subscriptions gain one line per tier with an accepted
quantity, which is what Stripe bills. `src/metering.ts` works out metered charges and sends them as invoice items. `src/seats.ts` counts
use, records shortfalls and warns billing admins.

**Tech Stack:** Cloudflare Pages Functions, CockroachDB through `pg`, HTMX 4, Stripe REST API, Vitest.

**Spec:** `docs/plans/org-apps.md`

## Global Constraints

- `src/` functions take `dbClient` first and return envelopes. SQL is parameterised. Multi-statement writes use `runInTransaction`; business
  aborts throw `Rollback`.
- Endpoints return HTML fragments, check `can(...)` first, validate before querying, escape with `escapeHtml`, and answer other methods
  with 405.
- Buying, cancelling and accepting need `org:billing:write`. Access lists and pools need `org:entitlements:write`. Page data needs
  `org:entitlements:read`.
- "Live" means `trialing` or `active` (`ENTITLED_STATUSES`) for access, and anything except `canceled` and `incomplete` for buying again.
- Money is never held in floating point. Unit prices are `DECIMAL` in minor units, handled as integer micro-cents in TypeScript and rounded
  to a whole cent once, at the end.
- Months are UTC calendar months, stored as a `DATE` on the first of the month.
- Every write emits an audit event. An audit, count or email failure never blocks sign-in.
- No migration. New SQL files end with a semicolon.
- Format with `npx prettier --config .qlty/configs/.prettierrc.json --write`. `npm run lint` and coverage thresholds must pass before each
  commit.

## Review Focus

- Someone in two listed teams on different tiers, or listed twice, gets one tier and one seat.
- Two people signing in at the same moment for the last floating place: only one gets it.
- The last sign-in of one month and the first of the next count in different months.
- A declined card while accepting more seats leaves the existing subscription active and the accepted number unchanged.
- A monthly charge run that stops halfway, or runs twice, charges each metric exactly once.
- Lowering or raising a hard limit just before or after a month ends does not change what the earlier month costs.
- An organisation, team, person or subscription ID from another organisation returns 404 and changes nothing.

---

### Task 1: Tiers with their own kind

**Files:**

- Create: `sql/app_tiers.sql`, `src/app-tiers.ts`, `src/pricing.ts`, `test/app-tiers.test.ts`, `test/pricing.test.ts`
- Modify: `sql/apps.sql` (`app_free BOOL NOT NULL DEFAULT true` replaces `app_licensing_mode`), `sql/billing_pricing.sql` (add
  `price_bands JSONB NOT NULL`), `types.d.ts`, `src/apps.ts`, `src/app-licensing.ts`, `src/billing.ts`, `src/billing-stripe.ts`,
  `src/utilities/{admin-apps,app-validation}.ts`, the operator licensing and pricing endpoints, and their tests

**Interfaces:**

- Produces:
  - `type TierKind = "seat" | "floating" | "usage"`, `AppTierRow { app_uuid, tier, label, kind, default_pool }`
  - `listTiers(dbClient, app_uuid)`, `setTier(dbClient, app_uuid, { tier, label, kind, default_pool })`,
    `removeTier(dbClient, app_uuid, tier)`
  - `type PriceBand = { up_to: number | null; unit_cents: string; flat_cents: string }`
  - `costOf(bands: PriceBand[], quantity: number): number` in whole cents
  - Provider method
    `getPrice(priceId): Promise<{ currency: string; interval: string; interval_count: number; active: boolean; metered: boolean; tiers_mode: "graduated" | "volume" | null; bands: PriceBand[] }>`
  - `setPricing(dbClient, provider, app_uuid, { tier, provider_price_id })`

- [ ] **Step 1: Write failing tests.**

| Test                                                                        | Expected                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `costOf` with $10 to 10 and $9 to 100, for 1, 10, 11, 25                    | 1000, 10000, 10900, 23500                                          |
| `costOf` with a flat price, and for 0                                       | quantity x price; 0                                                |
| `costOf` above the last finite band                                         | throws, so callers refuse the quantity                             |
| `setPricing`                                                                | currency, interval and bands stored from Stripe, not from the form |
| `setPricing` with a volume, metered, inactive, one-off or two-monthly price | 400 with a message naming the problem                              |
| `setPricing` with an unknown price ID                                       | 400, nothing stored                                                |
| `setTier` changing kind while listed or subscribed                          | 409                                                                |
| an app with "Pro" (`seat`) and "Pro Floating" (`floating`)                  | both listed with their own price                                   |

- [ ] **Step 2: Implement.** `price_cents` stays as the price of one unit, for ordering. The operator form asks for the tier, label, kind,
      default pool (floating only) and Stripe price ID.
- [ ] **Step 3: Run** the listed tests, `test/api/admin-apps.test.ts`, `npm run lint` and `npm run build`; expect PASS. Commit
      `Give each app tier its own kind and price bands.`

### Task 2: Access lists

**Files:**

- Create: `sql/app_assignments.sql`, `src/groups.ts`, `src/app-access.ts`, `test/groups.test.ts`, `test/app-access.test.ts`
- Modify: `types.d.ts`, `src/hooks/events.ts`

**Interfaces:**

- Produces, in `src/groups.ts`: `GROUPS = ["everyone", "owner", "admin", "member", "billing", "guest"] as const`, `type GroupName`,
  `isGroupName(value): value is GroupName`, `groupLabel(group, org_name): string`
- Produces, in `src/app-access.ts`:
  - `type Grantee = { type: "group"; group: GroupName } | { type: "team"; team_uuid: string } | { type: "user"; user_uuid: string }`
  - `resolveTier(dbClient, org_uuid, app_uuid, user_uuid): Promise<Envelope<{ tier: string | null }>>`
  - `countPeopleByTier(dbClient, org_uuid, app_uuid): Promise<Envelope<{ people: Record<string, number> }>>`
  - `listAssignments(dbClient, org_uuid, app_uuid): Promise<Envelope<{ assignments: AssignmentView[] }>>`, where `AssignmentView` is the row
    plus `label` and `people`
  - `setAssignment(dbClient, app, org_uuid, grantee, tier, added_by): Promise<Envelope<{ created: boolean }>>`
  - `removeAssignment(dbClient, org_uuid, app_uuid, app_assignment_uuid): Promise<Envelope>`

- [ ] **Step 1: Write the table.** `app_assignment_uuid` PK; `org_uuid`, `app_uuid`, `tier` not null; `group_name`, `team_uuid`, `user_uuid`
      nullable; `added_by`, `added_at`. Foreign keys cascade, except `added_by`, which sets null. A CHECK requires exactly one grantee
      column, and another limits `group_name` to the six names. `grantee_id` is a stored computed
      `COALESCE(group_name, team_uuid, user_uuid)`; `UNIQUE (org_uuid, app_uuid, grantee_id)`.
- [ ] **Step 2: Write failing tests.**

| Test                                           | Expected                                                    |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `groupLabel("everyone", "Acme")`               | `Everyone in Acme`                                          |
| `groupLabel("billing", "Acme")`                | `Billing contacts`                                          |
| `resolveTier` with no row                      | `tier: null`                                                |
| `resolveTier` query                            | bound to organisation, app and person; ordered as in Step 3 |
| `setAssignment` with a tier the app lacks      | 400, no insert                                              |
| `setAssignment` with an outside team or person | 404 from `assertGranteeInOrg`, no insert                    |
| `setAssignment` twice for one grantee          | second call updates the tier, `created: false`              |
| `removeAssignment` for another organisation    | 404                                                         |

- [ ] **Step 3: Implement.** Both `resolveTier` and `countPeopleByTier` use this rule, so keep it in one SQL constant that yields
      `(user_uuid, tier, rank, price_cents)`:

```sql
SELECT om.user_uuid, a.tier, 3 AS rank FROM app_assignments a
  JOIN organisation_members om ON om.org_uuid = a.org_uuid
   AND ((a.group_name = 'everyone' AND om.role <> 'guest') OR a.group_name = om.role)
 WHERE a.org_uuid = $1 AND a.app_uuid = $2
UNION ALL
SELECT tm.user_uuid, a.tier, 2 FROM app_assignments a
  JOIN teams t ON t.team_uuid = a.team_uuid AND t.org_uuid = a.org_uuid
  JOIN team_members tm ON tm.team_uuid = t.team_uuid
 WHERE a.org_uuid = $1 AND a.app_uuid = $2
UNION ALL
SELECT a.user_uuid, a.tier, 1 FROM app_assignments a
 WHERE a.org_uuid = $1 AND a.app_uuid = $2 AND a.user_uuid IS NOT NULL
   AND EXISTS (SELECT 1 FROM organisation_members om WHERE om.org_uuid = a.org_uuid AND om.user_uuid = a.user_uuid)
```

Left-join `billing_pricing` on app and tier, then take the first row per person by `rank ASC, price_cents DESC NULLS LAST, tier ASC`
(`DISTINCT ON (user_uuid)` for counting).

- [ ] **Step 4: Add events** `ORG_APP_ACCESS_SET` (`org.app.access.set`) and `ORG_APP_ACCESS_REMOVED` (`org.app.access.removed`), severity
      `notice`.
- [ ] **Step 5: Run** `npx vitest run test/groups.test.ts test/app-access.test.ts && npm run lint`; expect PASS. Commit
      `Add per-organisation access lists for apps.`

### Task 3: One subscription line per tier

**Files:**

- Create: `sql/subscription_items.sql`
- Modify: `sql/subscriptions.sql` (drop `tier`), `types.d.ts`, `src/billing.ts`, `src/billing-stripe.ts`, `src/billing-webhook.ts`,
  `src/app-licensing.ts`, `functions/api/admin/billing/subscriptions.ts`, and their tests
- Delete: `functions/api/organisations/[org_uuid]/billing/subscriptions/[subscription_uuid]/update.ts`, and `createSubscription` and
  `updateSubscription` in `src/billing.ts` with their provider methods

**Interfaces:**

- Consumes: `app_assignments` from Task 2
- Produces:
  - `ProviderSubscription.items: { id: string; price_id: string; quantity: number }[]`
  - Provider method
    `setItemQuantity(providerSubscriptionId, { itemId: string | null; priceId: string; quantity: number; prorationBehavior: ProrationBehavior }): Promise<ProviderSubscription>`
  - `createCheckoutSession` takes `lines: { priceId: string; quantity: number }[]` instead of `priceId`
  - `startSubscriptionCheckout(dbClient, provider, { org_uuid, app, quantities: Record<string, number>, customerId, successUrl, cancelUrl })`
  - `listSubscriptionItems(dbClient, subscription_uuid): Promise<Envelope<{ items: SubscriptionItemRow[] }>>`
  - `acceptQuantity(dbClient, provider, { org_uuid, app_uuid, tier, quantity, in_use }): Promise<Envelope<{ previous: number }>>`

- [ ] **Step 1: Write the table.** PK `(subscription_uuid, tier)`; `provider_item_id`, `accepted_quantity INT NOT NULL`,
      `warned_at TIMESTAMP NULL`, `warned_over INT NOT NULL DEFAULT 0`. Cascade from `subscriptions`.
- [ ] **Step 2: Write failing tests.**

| Test                                                                    | Expected                                                                      |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| checkout with `{ basic: 40, pro: 10 }`                                  | two line items with those quantities                                          |
| checkout for a `usage` tier                                             | one line with quantity 1                                                      |
| checkout with an empty access list, or a listed tier missing or below 1 | 400, provider not called                                                      |
| checkout when a `canceled` or `incomplete` row exists                   | allowed                                                                       |
| checkout when a `past_due` or `paused` row exists                       | 409                                                                           |
| `acceptQuantity` on an existing line                                    | Stripe called with item ID and quantity, then the row updated                 |
| `acceptQuantity` on a new tier                                          | Stripe called with price and quantity, no item ID; new row stored             |
| `acceptQuantity`, monthly and yearly prices                             | `create_prorations` and `always_invoice`                                      |
| `acceptQuantity` with a Stripe error                                    | 502, no database write                                                        |
| `acceptQuantity` below `in_use`                                         | 400, Stripe not called                                                        |
| `setItemQuantity` request body                                          | includes `payment_behavior: error_if_incomplete`                              |
| webhook with two items                                                  | both stored by matching `provider_price_id`; removed lines deleted            |
| webhook with an unknown price                                           | logged, line skipped, subscription still updated                              |
| webhook for a different subscription while one is live                  | row unchanged, error logged with both Stripe IDs                              |
| webhook for a new subscription after cancellation                       | row replaced, old lines deleted                                               |
| `setPricing` with another currency or interval                          | 409 `All of an app's prices must use the same currency and billing interval.` |
| `setPricing` replacing the price ID of a live line                      | 409, because existing lines are matched by price ID                           |
| removing a tier or price used by an assignment or line                  | 409                                                                           |

- [ ] **Step 3: Implement.** Checkout requires a quantity for exactly the tiers returned by `countPeopleByTier`. The webhook locks the
      `(org_uuid, app_uuid)` row before comparing `provider_subscription_id`.
- [ ] **Step 4: Add event** `BILLING_QUANTITY_ACCEPTED` (`billing.quantity.accepted`), severity `notice`.
- [ ] **Step 5: Run** the billing, webhook and licensing tests, `npm run lint` and `npm run build`; expect PASS. Commit
      `Bill apps per tier with accepted quantities.`

### Task 4: Seat use and floating pools

**Files:**

- Create: `sql/app_seat_usage.sql`, `sql/app_pools.sql`, `sql/seat_shortfalls.sql`, `src/seats.ts`, `test/seats.test.ts`
- Modify: `sql/app_floating_sessions.sql` (add `tier`), `sql/schedules.sql`, `types.d.ts`, `src/app-floating-sessions.ts` and its test

**Interfaces:**

- Consumes: `SubscriptionItemRow`, `countPeopleByTier`
- Produces:
  - `recordSeatUse(dbClient, org_uuid, app_uuid, user_uuid, tier, now?: Date): Promise<Envelope<{ first: boolean }>>`
  - `quantitiesInUse(dbClient, app, org_uuid, now?: Date): Promise<Envelope<{ in_use: Record<string, number> }>>`: per tier: people this
    month for `seat`, pool size for `floating`, 1 for a listed `usage` tier
  - `getPool(dbClient, app_uuid, org_uuid, tier)` and `setPool(dbClient, app_uuid, org_uuid, tier, size)`; `getPool` falls back to the
    tier's default
  - `checkoutFloatingSeat(dbClient, app_uuid, org_uuid, user_uuid, tier, ttl_seconds?)`

- [ ] **Step 1: Write the tables.** `app_seat_usage` PK `(org_uuid, app_uuid, usage_month, user_uuid)` with `tier`. `app_pools` PK
      `(org_uuid, app_uuid, tier)` with `pool_size`. `seat_shortfalls` PK `(subscription_uuid, tier, day)` with `quantity_over`. All
      cascade. Expire `app_seat_usage` 400 days after `usage_month` in `sql/schedules.sql`.
- [ ] **Step 2: Write failing tests.**

| Test                                                     | Expected                                      |
| -------------------------------------------------------- | --------------------------------------------- |
| second use in the same month                             | `first: false`, still one row                 |
| use at `2027-01-31T23:59:59Z` and `2027-02-01T00:00:00Z` | months `2027-01-01` and `2027-02-01`          |
| tier changes to a more expensive one mid-month           | stored tier changes                           |
| tier changes to a cheaper one mid-month                  | stored tier stays                             |
| floating checkout with `pro` full and `basic` free       | `pro` refused, `basic` allowed                |
| a person moving tier while holding a session             | needs a free place in the new pool            |
| an expired session                                       | does not keep its place when the pool is full |

- [ ] **Step 3: Implement.** Count and insert for a floating place stay in one transaction. The last test fixes an existing gap: today any
      old row, expired or not, skips the limit.
- [ ] **Step 4: Run** `npx vitest run test/seats.test.ts test/app-floating-sessions.test.ts && npm run lint`; expect PASS. Commit
      `Count monthly seats and split floating pools by tier.`

### Task 5: Enforce access at sign-in

**Files:**

- Modify: `src/entitlements.ts`, `src/utilities/oauth-authorize.ts`, `src/utilities/oauth-token-grants.ts`, `functions/oauth/token.ts`,
  `src/oauth-claims.ts`, `src/utilities/entitlements-endpoint.ts`, `src/apps.ts`, and their tests

**Interfaces:**

- Consumes: `resolveTier`, `recordSeatUse`, `checkoutFloatingSeat`
- Produces:
  - `checkAppAccess(dbClient, app, org_uuid, user_uuid): Promise<Envelope<{ allowed: boolean; tier: string | null }>>`
  - `listAccessibleOrgs(dbClient, app, user_uuid): Promise<Envelope<{ orgs: { org_uuid: string; org_name: string }[] }>>`
  - Both grant handlers take a final `onSeatUsed: (org_uuid: string, tier: string) => void` argument, called only when `recordSeatUse`
    returns `first: true`
- Removes: `isLicensed`, `findEligibleOrgs`, `summariseLicensing`, `LICENSE_TIER_KEY`, `LICENSE_TIERS_PREFIX`, `LICENSE_FLOATING_MAX_KEY`

- [ ] **Step 1: Write failing tests**, starting with the three gaps in the spec.

| Test                                                            | Expected                                               |
| --------------------------------------------------------------- | ------------------------------------------------------ |
| authorise, no organisation named, one listed but not subscribed | `access_denied`                                        |
| authorise, floating app, organisation named, no subscription    | `access_denied`                                        |
| refresh after access is removed                                 | `invalid_grant`, no new tokens                         |
| code exchange after access is removed                           | `invalid_grant`, no new tokens                         |
| `past_due`, `paused`, `canceled` or `incomplete` subscription   | not allowed                                            |
| disabled organisation                                           | not allowed                                            |
| free app                                                        | allowed with no organisation, no queries               |
| two accessible organisations                                    | picker lists exactly those two                         |
| `seat` tier over its accepted quantity                          | allowed                                                |
| `recordSeatUse` fails                                           | token still issued, error logged                       |
| `puff:entitlements` claim                                       | `tier` is the resolved tier, `licensing_mode` its kind |
| setting `license:tier` through an entitlement endpoint          | 400                                                    |

- [ ] **Step 2: Implement.** `checkAppAccess` checks the active organisation and live subscription in one query, then calls `resolveTier`. A
      refused refresh releases any floating place and revokes the token chain. A database error returns `server_error` and does not revoke
      anything.
- [ ] **Step 3: Run** `npx vitest run test/entitlements.test.ts test/oauth-claims.test.ts test/utilities && npm run lint`; expect PASS.
      Commit `Check subscription and access on every OAuth path.`

### Task 6: Under-licensed warnings

**Files:**

- Modify: `src/seats.ts`, `src/email-templates.ts`, `src/mailer.ts`, `src/cron.ts`, `functions/oauth/token.ts`, `src/hooks/events.ts`, and
  their tests

**Interfaces:**

- Consumes: `quantitiesInUse`, `listSubscriptionItems`, `onSeatUsed`
- Produces:
  - `listShortfalls(dbClient, app, org_uuid): Promise<Envelope<{ shortfalls: { tier: string; in_use: number; accepted: number; over: number }[] }>>`
  - `checkShortfalls(dbClient, env, app, org_uuid): Promise<Envelope<{ warned: string[] }>>`
  - `checkAllShortfalls(dbClient, env): Promise<Envelope<{ checked: number }>>`
  - `sendUnderLicensedEmail(env, to, details): Promise<Envelope>`

- [ ] **Step 1: Write failing tests.**

| Test                                | Expected                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| 13 in use, 10 accepted              | shortfall row with 3 for today; one email to each verified owner and billing member |
| the same number an hour later       | no email                                                                            |
| a higher number within a day        | no email; shortfall row raised                                                      |
| a higher number after a day         | email sent                                                                          |
| back in balance                     | `warned_over` becomes 0, `warned_at` kept, so the once-a-day limit holds            |
| every email fails                   | claim released, so the next hourly run retries                                      |
| two checks at once                  | one sends, because the claim is a conditional `UPDATE … RETURNING`                  |
| person holding both roles           | one email                                                                           |
| email body                          | app, tier, both numbers, extra cost per interval and app page link, all escaped     |
| hourly job, one organisation throws | logged, the rest are still checked                                                  |

- [ ] **Step 2: Implement.** The token endpoint runs `checkShortfalls` in `context.waitUntil` on its own database connection, because the
      request's connection closes first. The hourly job calls `checkAllShortfalls` even if the email reconcile fails.
- [ ] **Step 3: Add event** `BILLING_UNDER_LICENSED` (`billing.under_licensed`), severity `warning`, emitted once per warning sent.
- [ ] **Step 4: Run**
      `npx vitest run test/seats.test.ts test/cron.test.ts test/mailer.test.ts test/email-templates.test.ts && npm run lint`; expect PASS.
      Commit `Warn billing admins when an app is under-licensed.`

### Task 7: Metered charges

**Files:**

- Create: `sql/app_meters.sql`, `sql/usage_charges.sql`, `src/metering.ts`, `test/metering.test.ts`, and
  `functions/api/admin/apps/[app_uuid]/meters/{list,set,remove}.ts`
- Modify: `types.d.ts`, `src/usage.ts` (remove `syncUsageRollups`), `sql/usage_rollups.sql` (drop `synced_at`, add `max_quantity`),
  `src/billing.ts` and `src/billing-stripe.ts` (replace `recordMeterEvent`), `src/cron.ts`, `functions/admin/apps/[app_uuid].ts`,
  `src/hooks/events.ts`, and their tests

**Interfaces:**

- Produces:
  - `AppMeterRow { app_uuid, metric, label, unit, meter_type: "total" | "level", unit_cents: string, block_size: string | null, block_cents: number | null, trial_allowance: string | null }`
  - `meterCost(meter, quantity: string): number` in whole cents
  - `monthlyQuantity(dbClient, meter, org_uuid, month: string, upTo?: Date): Promise<Envelope<{ quantity: string }>>`
  - `estimateCharges(dbClient, app_uuid, org_uuid, now?: Date)` for the app page
  - `chargeCompletedMonths(dbClient, provider, now?: Date): Promise<Envelope<{ charged: number }>>`
  - Provider methods
    `createInvoiceItem({ customerId, subscriptionId, amountCents, currency, description, idempotencyKey }): Promise<{ id: string }>` and
    `createInvoice({ customerId, idempotencyKey }): Promise<{ id: string }>`

- [ ] **Step 1: Write the tables.** `usage_charges` PK `(org_uuid, app_uuid, metric, charge_month)`, with `quantity`, `amount_cents`,
      `provider_invoice_item_id NULL`, `invoiced_at NULL`. It has no cascade from `app_meters`, so removing a meter keeps the history.
- [ ] **Step 2: Write failing tests.** With 20 cents per GB and 1,000 GB for 10000 cents:

| Test                                                  | Expected                                               |
| ----------------------------------------------------- | ------------------------------------------------------ |
| `meterCost` for 0, 300, 500, 700, 1000, 1200, 1700    | 0, 6000, 10000, 10000, 10000, 14000, 20000             |
| `meterCost` with no block                             | quantity x unit price                                  |
| `meterCost` for 3 units at 0.1 cents                  | 0, rounded once at the end                             |
| `total` metric, 10 a day for 30 days                  | 300                                                    |
| `level` metric, 50 every day of the month             | 50                                                     |
| `level` metric, 100 reported once on day 16 of 30     | 50                                                     |
| `level` metric held from the month before, no reports | the earlier level                                      |
| two `level` reports in a day                          | the higher counts                                      |
| run on the 1st                                        | last month not charged yet                             |
| run on the 2nd, then again                            | charged once                                           |
| run missed for a week                                 | charged on the next run                                |
| Stripe fails, then succeeds                           | same idempotency key, one charge                       |
| monthly plan; yearly plan; cancelled plan             | pending item; invoice created now; invoice created now |
| days inside a free trial                              | not counted                                            |
| block price not cheaper than the same units singly    | 400 when saving the meter                              |
| meter currency                                        | always the app's; 409 if the app has no price yet      |

- [ ] **Step 3: Implement.** Write the `usage_charges` row before calling Stripe, and store the item ID after. The daily job retries rows
      with no item ID. Idempotency key: `usage:<org>:<app>:<metric>:<month>`. A charge of 0 is stored but not sent. A price change applies
      to months not yet charged.
- [ ] **Step 4: Add events** `APP_METER_SET`, `APP_METER_REMOVED` and `BILLING_USAGE_CHARGED`, severity `notice`.
- [ ] **Step 5: Run**
      `npx vitest run test/metering.test.ts test/usage.test.ts test/cron.test.ts test/billing-stripe.test.ts test/api && npm run lint && npm run build`;
      expect PASS. Commit `Charge metered use with automatic block pricing.`

### Task 8: Trial allowances and budgets

**Files:**

- Create: `sql/app_budgets.sql`, `src/budgets.ts`, `test/budgets.test.ts`, `test/api/usage.test.ts`
- Modify: `types.d.ts`, `functions/api/billing/usage/[app_uuid].ts`, `src/metering.ts`, `src/billing.ts`, `src/email-templates.ts`,
  `src/mailer.ts`, `src/cron.ts`, `src/hooks/events.ts`, and their tests

**Interfaces:**

- Consumes: `meterCost`, `monthlyQuantity`, `AppMeterRow`
- Produces:
  - `type UsageState = { metric: string; state: "ok" | "warning" | "blocked"; reason: "trial" | "budget" | "subscription" | null; used: string; remaining: string | null }`
  - `usageState(dbClient, app, org_uuid, metric, now?: Date): Promise<Envelope<UsageState>>`
  - `projectedCost(dbClient, app, org_uuid, now?: Date): Promise<Envelope<{ cents: number }>>`
  - `budgetFor(dbClient, org_uuid, app_uuid, month: string)`: the newest row on or before that month
  - `setBudget(dbClient, app, org_uuid, { warn_cents: number | null, limit_cents: number | null }, now?: Date): Promise<Envelope>`
  - `sendBudgetWarnings(dbClient, env, app, org_uuid, now?: Date): Promise<Envelope<{ sent: string[] }>>`

- [ ] **Step 1: Write the table.** `app_budgets` PK `(org_uuid, app_uuid, budget_month)`; `warn_cents`, `limit_cents`, `warned_at`,
      `limit_reached_at` nullable.
- [ ] **Step 2: Write failing tests.** With 20 cents per GB, 1,000 GB for 10000 cents, and a 2 GB trial allowance:

| Test                                                   | Expected                                          |
| ------------------------------------------------------ | ------------------------------------------------- |
| trial with 1.5 GB held                                 | `ok`, `remaining: "0.5"`                          |
| trial with 2 GB held                                   | `blocked`, `trial`, `remaining: "0"`              |
| trial total metric used across two months              | both months count towards the allowance           |
| trial becomes active                                   | allowance no longer applies                       |
| checkout with trial days and a meter with no allowance | 409, provider not called                          |
| no budget                                              | `ok`, `remaining: null`                           |
| limit 6000, 200 GB held all month                      | `ok`, `remaining: "100"`                          |
| limit 6000, 300 GB first held on day 1                 | `blocked`, `budget`, `remaining: "0"`             |
| limit 10000, 300 GB held                               | `remaining: "700"`, because of the block cap      |
| two metrics sharing one budget                         | the other metric's cost is taken off first        |
| warning at 5000, projected 5000                        | `warning`; one email per owner and billing member |
| the same warning later that month; next month          | no email; a new email                             |
| `setBudget` with a limit below the projected cost      | 409, nothing stored                               |
| `setBudget` with a warning above the limit             | 400                                               |
| app reports use past the limit                         | recorded; the month's charge equals the limit     |
| limit raised on the 1st, before last month is charged  | last month still uses its own limit               |
| no live subscription                                   | `blocked`, `subscription`                         |
| `GET` with no, wrong or another app's credentials      | 401, 401, 403                                     |
| `POST` reply                                           | keeps `recorded` and `event_uuid`, adds the state |
| `POST` when the state cannot be worked out             | still 200 for the record, with the state left out |

- [ ] **Step 3: Implement.** Find `remaining` by binary search over `meterCost`, which never falls as quantity rises, to three decimal
      places. A shared limit is split across metrics in name order when capping a charge. Budget emails are claimed with the same
      conditional `UPDATE … RETURNING` as Task 6, and the hourly job retries them.
- [ ] **Step 4: Add events** `BILLING_BUDGET_SET`, severity `notice`, and `BILLING_BUDGET_REACHED`, severity `warning`.
- [ ] **Step 5: Run**
      `npx vitest run test/budgets.test.ts test/metering.test.ts test/cron.test.ts test/api && npm run lint && npm run build`; expect PASS.
      Commit `Add trial allowances and budgets for metered use.`

### Task 9: Endpoints

**Files:**

- Create, under `functions/api/organisations/[org_uuid]/apps/`: `list.ts`, and in `[app_uuid]/`: `status.ts`, `access/{list,set,remove}.ts`,
  `quantities/{read,accept}.ts`, `budget/{read,set}.ts`
- Create: `src/utilities/org-apps.ts` (shared rendering and `formatPrice(price_cents, currency)`), `test/api/org-apps.test.ts`
- Modify: `subscribe.ts`, `pool/set.ts`, `billing/summary.ts`, `billing/subscriptions/[subscription_uuid]/cancel.ts`
- Delete: `[app_uuid]/summary.ts`, `pool/remove.ts`

**Interfaces:**

- Consumes: everything above
- Produces: fragments that refresh on `appAccessChanged`, `appQuantitiesChanged` and `billingChanged`

- [ ] **Step 1: Write failing tests** for each endpoint: 403 for each role that lacks the permission, 405 for other methods, escaping, the
      event header, and the audit event. Also:

| Test                                                   | Expected                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------ |
| `access/set` with `grantee=group:everyone`, `tier=pro` | saved; `team:<uuid>` and `user:<uuid>` work the same way           |
| `access/set` with an unknown prefix or group           | 400                                                                |
| `quantities/accept` by an admin without billing        | 403, Stripe not called                                             |
| `quantities/read` for an admin                         | shows the shortfall, no accept button                              |
| `quantities/read` when 52 people are listed            | contains `52 people have access`, and the month's metered estimate |
| `quantities/accept` with `1.5`, `-1` or `1000001`      | 400                                                                |
| `status` while no subscription exists after checkout   | polls every 5 seconds, stops once live or after 2 minutes          |
| `subscribe` with a declined or unreachable Stripe      | message shown, nothing stored                                      |
| `budget/set` by an admin without billing               | 403, nothing stored                                                |
| `billing/summary`                                      | app name, each tier's accepted quantity, any shortfall             |

- [ ] **Step 2: Implement.** `subscribe` reads `quantity:<tier>` fields and returns to the app page with `?checkout=done` or
      `?checkout=canceled`. Accepting and buying ask for confirmation with the price. `cancel` sends `billingChanged`.
- [ ] **Step 3: Run** `npx vitest run test/api && npm run lint && npm run build`; expect PASS. Commit `Add organisation app endpoints.`

### Task 10: Pages

**Files:**

- Create: `functions/organisations/[org_uuid]/apps.ts`, `functions/organisations/[org_uuid]/apps/[app_uuid].ts`,
  `test/api/org-pages.test.ts`
- Modify: `src/utilities/admin-page.ts` (rename the shell to `signedInPage`, shared by both page sets),
  `functions/api/organisations/list.ts`, `functions/api/organisations/[org_uuid]/read.ts`

- [ ] **Step 1: Write failing tests:** both pages redirect to `/login` without a session and return afterwards, load every fragment, and
      escape path values. The Apps link appears only with `org:entitlements:read`.
- [ ] **Step 2: Implement** the layout in the spec. Message areas use `role="status"`, and each control has a label.
- [ ] **Step 3: Run** `npx vitest run test/api && npm run lint && npm run build`; expect PASS. Commit `Add the organisation Apps pages.`

### Task 11: Documentation and checks

**Files:**

- Modify: `docs/{Architecture,Deployment,Hierarchy,Operations}.md`, `CLAUDE.md`,
  `.github/instructions/{architecture,database,security}.instructions.md`, `docs/plans/phase-9-billing.md`

- [ ] **Step 1: Update the docs:** import order, replacing the Stripe Billing Meter setup, the new tables, the app types in the spec's
      words, sign-in rules, warnings, and accepting seats, budgets, and a guide for app developers on checking and enforcing limits. Remove
      `license:tier` and `isLicensed`. Tick the Subscribe item in Phase 9.
- [ ] **Step 2: Run** `npm run lint && npm run build && npx vitest run --coverage`; expect PASS with thresholds met.
- [ ] **Step 3: Run the Worker over HTTP** against a throwaway CockroachDB with a local fake Stripe. Import every SQL file in documented
      order. Cover: build an access list, buy, webhook, sign in by group, team and person, go over, accept, remove access and refresh,
      cancel, buy again, charge a month of storage, and reach a trial allowance and a hard limit. Send two simultaneous sign-ins for the
      last floating place; expect one refusal.
- [ ] **Step 4: Commit** `Document organisation apps and per-seat billing.`
- [ ] **Step 5: Review** the whole branch with one fresh reviewer, fix what matters, and rerun Step 2.

**Manual checks before release:** a real Stripe test-mode checkout with two tiers, accepting more seats across a price band, a metered
charge on an invoice, a declined card while accepting, and a click-through of both pages in a browser.
