# Organisation Apps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to
> implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let organisations buy apps and choose who uses them, and make sign-in enforce it.

**Architecture:** An `app_assignments` table holds each organisation's access list. `src/app-access.ts` resolves a person to a tier from it,
and every OAuth path uses that one check. Subscriptions gain one line per tier with an accepted quantity, which is what Stripe bills.
`src/seats.ts` counts use, records shortfalls and warns billing admins.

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
- An organisation, team, person or subscription ID from another organisation returns 404 and changes nothing.

---

### Task 1: Access lists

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

| Test                                            | Expected                                                    |
| ----------------------------------------------- | ----------------------------------------------------------- |
| `groupLabel("everyone", "Acme")`                | `Everyone in Acme`                                          |
| `groupLabel("billing", "Acme")`                 | `Billing contacts`                                          |
| `resolveTier` with no row                       | `tier: null`                                                |
| `resolveTier` query                             | bound to organisation, app and person; ordered as in Step 3 |
| `setAssignment` with a tier the app lacks       | 400, no insert                                              |
| `setAssignment` with an outside team or person  | 404 from `assertGranteeInOrg`, no insert                    |
| `setAssignment` twice for one grantee           | second call updates the tier, `created: false`              |
| `setAssignment` with a second tier, `usage` app | 409 `This app uses one tier for the whole organisation.`    |
| `removeAssignment` for another organisation     | 404                                                         |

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

### Task 2: One subscription line per tier

**Files:**

- Create: `sql/subscription_items.sql`
- Modify: `sql/subscriptions.sql` (drop `tier`), `types.d.ts`, `src/billing.ts`, `src/billing-stripe.ts`, `src/billing-webhook.ts`,
  `src/app-licensing.ts`, `functions/api/admin/billing/subscriptions.ts`, and their tests
- Delete: `functions/api/organisations/[org_uuid]/billing/subscriptions/[subscription_uuid]/update.ts`, and `createSubscription` and
  `updateSubscription` in `src/billing.ts` with their provider methods

**Interfaces:**

- Consumes: `app_assignments` from Task 1
- Produces:
  - `ProviderSubscription.items: { id: string; price_id: string; quantity: number | null }[]`
  - Provider method
    `setItemQuantity(providerSubscriptionId, { itemId: string | null; priceId: string; quantity: number; prorationBehavior: ProrationBehavior }): Promise<ProviderSubscription>`
  - `createCheckoutSession` takes `lines: { priceId: string; quantity: number | null }[]` instead of `priceId`
  - `startSubscriptionCheckout(dbClient, provider, { org_uuid, app, quantities: Record<string, number>, customerId, successUrl, cancelUrl })`
  - `listSubscriptionItems(dbClient, subscription_uuid): Promise<Envelope<{ items: SubscriptionItemRow[] }>>`
  - `acceptQuantity(dbClient, provider, { org_uuid, app_uuid, tier, quantity, in_use }): Promise<Envelope<{ previous: number }>>`

- [ ] **Step 1: Write the table.** PK `(subscription_uuid, tier)`; `provider_item_id`, `accepted_quantity INT NULL` (null for metered),
      `warned_at TIMESTAMP NULL`, `warned_over INT NOT NULL DEFAULT 0`. Cascade from `subscriptions`.
- [ ] **Step 2: Write failing tests.**

| Test                                                                    | Expected                                                                      |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| checkout with `{ basic: 40, pro: 10 }`                                  | two line items with those quantities                                          |
| checkout for a `usage` app                                              | one line item, no `quantity` sent                                             |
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

### Task 3: Seat use and floating pools

**Files:**

- Create: `sql/app_seat_usage.sql`, `sql/app_pools.sql`, `sql/seat_shortfalls.sql`, `src/seats.ts`, `test/seats.test.ts`
- Modify: `sql/app_floating_sessions.sql` (add `tier`), `sql/schedules.sql`, `types.d.ts`, `src/app-floating-sessions.ts` and its test

**Interfaces:**

- Consumes: `SubscriptionItemRow`, `countPeopleByTier`
- Produces:
  - `recordSeatUse(dbClient, org_uuid, app_uuid, user_uuid, tier, now?: Date): Promise<Envelope<{ first: boolean }>>`
  - `quantitiesInUse(dbClient, app, org_uuid, now?: Date): Promise<Envelope<{ in_use: Record<string, number> }>>`: people this month for
    `seat`, pool sizes for `floating`, empty for `usage`
  - `getPool(dbClient, app_uuid, org_uuid, tier)` and `setPool(dbClient, app_uuid, org_uuid, tier, size)`; `getPool` falls back to the app's
    default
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

### Task 4: Enforce access at sign-in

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
- Removes: `isLicensed`, `findEligibleOrgs`, `summariseLicensing`, `LICENSE_TIER_KEY`

- [ ] **Step 1: Write failing tests**, starting with the three gaps in the spec.

| Test                                                            | Expected                                 |
| --------------------------------------------------------------- | ---------------------------------------- |
| authorise, no organisation named, one listed but not subscribed | `access_denied`                          |
| authorise, floating app, organisation named, no subscription    | `access_denied`                          |
| refresh after access is removed                                 | `invalid_grant`, no new tokens           |
| code exchange after access is removed                           | `invalid_grant`, no new tokens           |
| `past_due`, `paused`, `canceled` or `incomplete` subscription   | not allowed                              |
| disabled organisation                                           | not allowed                              |
| `none` app                                                      | allowed with no organisation, no queries |
| two accessible organisations                                    | picker lists exactly those two           |
| `seat` app over its accepted quantity                           | allowed                                  |
| `recordSeatUse` fails                                           | token still issued, error logged         |
| `puff:entitlements` claim                                       | `tier` is the resolved tier in all modes |
| setting `license:tier` through an entitlement endpoint          | 400                                      |

- [ ] **Step 2: Implement.** `checkAppAccess` checks the active organisation and live subscription in one query, then calls `resolveTier`. A
      refused refresh releases any floating place and revokes the token chain. A database error returns `server_error` and does not revoke
      anything.
- [ ] **Step 3: Run** `npx vitest run test/entitlements.test.ts test/oauth-claims.test.ts test/utilities && npm run lint`; expect PASS.
      Commit `Check subscription and access on every OAuth path.`

### Task 5: Under-licensed warnings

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

### Task 6: Endpoints

**Files:**

- Create, under `functions/api/organisations/[org_uuid]/apps/`: `list.ts`, and in `[app_uuid]/`: `status.ts`, `access/{list,set,remove}.ts`,
  `quantities/{read,accept}.ts`
- Create: `src/utilities/org-apps.ts` (shared rendering and `formatPrice(price_cents, currency)`), `test/api/org-apps.test.ts`
- Modify: `subscribe.ts`, `pool/set.ts`, `billing/summary.ts`, `billing/subscriptions/[subscription_uuid]/cancel.ts`
- Delete: `[app_uuid]/summary.ts`, `pool/remove.ts`

**Interfaces:**

- Consumes: everything above
- Produces: fragments that refresh on `appAccessChanged`, `appQuantitiesChanged` and `billingChanged`

- [ ] **Step 1: Write failing tests** for each endpoint: 403 for each role that lacks the permission, 405 for other methods, escaping, the
      event header, and the audit event. Also:

| Test                                                   | Expected                                                  |
| ------------------------------------------------------ | --------------------------------------------------------- |
| `access/set` with `grantee=group:everyone`, `tier=pro` | saved; `team:<uuid>` and `user:<uuid>` work the same way  |
| `access/set` with an unknown prefix or group           | 400                                                       |
| `quantities/accept` by an admin without billing        | 403, Stripe not called                                    |
| `quantities/read` for an admin                         | shows the shortfall, no accept button                     |
| `quantities/read` when 52 people are listed            | contains `52 people have access`                          |
| `quantities/accept` with `1.5`, `-1` or `1000001`      | 400                                                       |
| `status` while no subscription exists after checkout   | polls every 5 seconds, stops once live or after 2 minutes |
| `subscribe` with a declined or unreachable Stripe      | message shown, nothing stored                             |
| `billing/summary`                                      | app name, each tier's accepted quantity, any shortfall    |

- [ ] **Step 2: Implement.** `subscribe` reads `quantity:<tier>` fields and returns to the app page with `?checkout=done` or
      `?checkout=canceled`. Accepting and buying ask for confirmation with the price. `cancel` sends `billingChanged`.
- [ ] **Step 3: Run** `npx vitest run test/api && npm run lint && npm run build`; expect PASS. Commit `Add organisation app endpoints.`

### Task 7: Pages

**Files:**

- Create: `functions/organisations/[org_uuid]/apps.ts`, `functions/organisations/[org_uuid]/apps/[app_uuid].ts`,
  `test/api/org-pages.test.ts`
- Modify: `src/utilities/admin-page.ts` (rename the shell to `signedInPage`, shared by both page sets),
  `functions/api/organisations/list.ts`, `functions/api/organisations/[org_uuid]/read.ts`

- [ ] **Step 1: Write failing tests:** both pages redirect to `/login` without a session and return afterwards, load every fragment, and
      escape path values. The Apps link appears only with `org:entitlements:read`.
- [ ] **Step 2: Implement** the layout in the spec. Message areas use `role="status"`, and each control has a label.
- [ ] **Step 3: Run** `npx vitest run test/api && npm run lint && npm run build`; expect PASS. Commit `Add the organisation Apps pages.`

### Task 8: Documentation and checks

**Files:**

- Modify: `docs/{Architecture,Deployment,Hierarchy,Operations}.md`, `CLAUDE.md`,
  `.github/instructions/{architecture,database,security}.instructions.md`, `docs/plans/phase-9-billing.md`

- [ ] **Step 1: Update the docs:** import order, the new tables, the app types in the spec's words, sign-in rules, warnings, and accepting
      seats. Remove `license:tier` and `isLicensed`. Tick the Subscribe item in Phase 9.
- [ ] **Step 2: Run** `npm run lint && npm run build && npx vitest run --coverage`; expect PASS with thresholds met.
- [ ] **Step 3: Run the Worker over HTTP** against a throwaway CockroachDB with a local fake Stripe. Import every SQL file in documented
      order. Cover: build an access list, buy, webhook, sign in by group, team and person, go over, accept, remove access and refresh,
      cancel, buy again. Send two simultaneous sign-ins for the last floating place; expect one refusal.
- [ ] **Step 4: Commit** `Document organisation apps and per-seat billing.`
- [ ] **Step 5: Review** the whole branch with one fresh reviewer, fix what matters, and rerun Step 2.

**Manual checks before release:** a real Stripe test-mode checkout with two tiers, accepting more seats, a declined card while accepting,
and a click-through of both pages in a browser.
