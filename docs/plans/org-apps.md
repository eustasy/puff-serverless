# Organisation Apps pages

Status: approved.

## Why

Operators can register, license and price apps, but an organisation cannot buy one or decide who uses it. This adds the pages to do both,
and makes sign-in enforce the result.

**It has failed if** someone can use a paid app without a live subscription and a place on the access list, or if an organisation's bill
goes up without a billing admin accepting it, or it uses more than it pays for without them being told.

## Goals

- An organisation can see the available apps with their tiers and prices, subscribe, cancel, and subscribe again.
- An organisation can give an app to groups, teams and individual people, choosing a tier for each.
- An organisation pays for the quantity its billing admins have accepted. Using more is allowed, and warns them that they are
  under-licensed.
- Seats limit unique users in a month. Floating licences limit users at the same time. One app can offer both.
- An app can also charge for metered use, such as storage, with cheaper blocks applied automatically.
- Every sign-in and token refresh checks the subscription and the access list.

## Non-goals

- Custom groups. Teams already cover this.
- A page for fine-grained app permissions (`perm:*`). The endpoints stay as they are. A permission granted to a person in one organisation
  still applies in their others.
- A fixed price for a whole organisation. Having enough seats and giving access to Everyone does the same job.
- Charging for, or cutting off, organisations that stay under-licensed. That comes later; this records what it will need.
- Failed-payment and renewal emails, and the Phase 11 redesign.
- Discount codes, negotiated prices, and bundles across apps.
- Restricting free apps. They stay open to anyone.

## Approaches

### Storing access

|                | Approach                                  | Trade-off                                                                           |
| -------------- | ----------------------------------------- | ----------------------------------------------------------------------------------- |
| **A (chosen)** | New assignments table                     | Changes the sign-in check, but entries belong to one organisation and are countable |
| B              | Reuse the `license:tier` key-value grants | Less to change, but personal grants cross organisations and seats are hard to count |

### Charging for seats

|                | Approach                                      | Trade-off                                                                         |
| -------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| **A (chosen)** | Allow more, bill once a billing admin accepts | Nobody is locked out or billed by surprise, but extra seats are unpaid until then |
| B              | Bill for whoever has access                   | Always paid for, but team managers can raise the bill                             |
| C              | Refuse access beyond the seats bought         | Always paid for, but people are blocked until someone buys more                   |

## Who can be given access

| Kind   | Who it covers                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------- |
| Group  | Built in and always up to date: Everyone in _Org name_, Owners, Admins, Members, Billing contacts, Guests |
| Team   | Everyone in the team, including guests                                                                    |
| Person | One person in the organisation                                                                            |

- Groups are worked out from organisation roles, not stored as teams. They cannot be edited or deleted, and "Everyone in …" follows the
  organisation's name.
- Everyone does not include guests. They are added through Guests, a team, or by name.
- A person who leaves the organisation or team loses the access that came from it.

## Tiers and charges

An app is either free or licensed. A licensed app has one or more **tiers**, and any number of **metered charges**.

### Tiers

Each tier has a kind, so one app can offer "Pro" and "Pro Floating" side by side. This replaces the single licensing mode on the app.

| Kind       | What is limited         | What the organisation pays                                |
| ---------- | ----------------------- | --------------------------------------------------------- |
| `seat`     | Unique users in a month | Price for the accepted number of seats                    |
| `floating` | Users at the same time  | Price for the accepted pool size                          |
| `usage`    | Nothing                 | A fixed price, which can be zero for apps that only meter |

- Every entry on the access list has a tier. Tiers can be mixed, and each is a separate line on one subscription.
- A person is on one tier per app. A personal entry beats a team, and a team beats a group. Between two of the same kind of entry, the tier
  with the higher price for one unit wins.
- An app's tiers must share a currency and billing interval, so that they fit on one subscription.

#### Price bands

A tier's price can change with quantity, for example $10 each for seats 1 to 10 and $9 each for 11 to 100. The operator sets this up in
Stripe and pastes the price ID. Puff reads the amount, bands, currency and interval from Stripe, so they cannot disagree. Each band is
charged at its own rate, so 25 seats cost 10 x $10 + 15 x $9 = $235. Prices that charge every seat at the last band's rate (Stripe's
"volume" pricing) are refused, because buying 11 seats would cost less than 10.

### Seats

- A person uses a seat the first time they are issued a token for the app in a calendar month (UTC). Being on the access list does not use
  one.
- Each person counts once a month. If they change tier during the month, they count on the one with the higher price.
- Removing someone does not free their seat until the next month. Counts start again each month, on yearly plans too.

### Floating

- The organisation sets a pool size per tier, starting from the operator's default for that tier. A full pool refuses new sign-ins.
- Owners and admins can raise the pool at once. That leaves it under-licensed until a billing admin accepts the new size.

### Metered charges

A metered charge belongs to the app, not to a tier, so mixing tiers never charges twice. The operator enters the metric name, label, unit,
price per unit and, optionally, a block size and block price.

| Setting        | Example           |
| -------------- | ----------------- |
| Price per unit | $0.20 per GB      |
| Block          | 1,000 GB for $100 |

**The cheapest mix is applied automatically.** Nobody buys a block in advance. Whole blocks are charged at the block price, and the rest is
charged per unit, but never more than one more block.

| Used     | Charge                                   | Total |
| -------- | ---------------------------------------- | ----- |
| 300 GB   | 300 x $0.20                              | $60   |
| 700 GB   | capped at one block                      | $100  |
| 1,200 GB | one block + 200 x $0.20                  | $140  |
| 1,700 GB | one block + the rest capped at one block | $200  |

Each metric is one of two types:

- **Total**, such as API calls: everything reported in the month is added up.
- **Level**, such as storage: the month's daily average. Each day counts the highest amount reported, and a day with no report repeats the
  day before. Holding 50 GB all month is 50 GB, not 1,500.

Metered use is worked out by Puff for each calendar month and charged on the 2nd of the next, so late reports for the last day still count.
It needs no accepting. It goes on the next invoice for monthly plans, and is invoiced straight away for yearly or cancelled ones. Use during
a free trial is not charged, but it is limited (see below).

### Limits on metered use

Two limits apply, and the app has to enforce both, because Puff never handles the storage or calls themselves. Puff works out where an
organisation stands and tells the app.

#### Trial allowance

Each metered charge has a trial allowance set by the operator, such as 2 GB. An app with a free trial cannot be sold until every metered
charge has one. It covers the whole trial for a total, and the amount held at any time for a level. It ends when the paid subscription
starts.

#### Monthly budget

For each app, a billing admin (`org:billing:write`) can set either or both of:

- **A warning amount.** Reaching it emails everyone with the owner or billing role, once a month, and shows a notice.
- **A hard limit.** Reaching it tells the app to stop, emails the same people, and shows a notice. **Puff never charges metered use above
  the hard limit**, even if the app does not stop.

Budgets cover metered charges only, because seat costs already need accepting. There is none until someone sets one; checkout offers it for
apps with metered charges.

- For a level, the budget is compared with the cost if today's amount is kept until the end of the month. Storage that would go over is
  stopped when it is added, not weeks later.
- Raising or removing a hard limit takes effect at once. It cannot be set below the month's projected cost, or it could be used to avoid
  paying.
- Reaching a limit blocks more use. It does not end access or delete anything.

#### What the app receives

The reply to every usage report, and a new `GET` on the same endpoint for checking first, include:

```json
{ "metric": "storage_gb", "state": "blocked", "reason": "budget", "used": "1200", "remaining": "0" }
```

`state` is `ok`, `warning` or `blocked`. `reason` is `trial`, `budget` or `subscription`. `remaining` is how much more fits, or null when
there is no limit. Reports are still recorded while blocked, so the figures stay true.

## Accepted quantities and warnings

Each tier has an **accepted quantity**, which is what Stripe bills. Only an owner or billing member (`org:billing:write`) can change it.
They choose the first one at checkout, where it is filled in with the number of people on the access list, or the pool size.

- **In use** is the unique users this month for `seat` tiers, the pool size for `floating` tiers, and one for a `usage` tier that is on the
  access list.
- When more are in use than accepted, everyone keeps their access and the tier is **under-licensed**. The bill does not change.
- Accepting a higher number updates Stripe and is charged pro rata from that moment: on the next invoice for monthly prices, and straight
  away for yearly ones. Earlier use is not charged.
- If Stripe refuses, the payment fails or Stripe cannot be reached, nothing is accepted and the page says so. The existing subscription is
  not affected.
- A billing admin can lower the accepted number, but not below the number in use. Nothing lowers it automatically.
- A tier first used after subscribing starts with nothing accepted. Metered charges need no accepting.

### Warnings

- Going under-licensed warns everyone with the owner or billing role, by email and with a notice on the app and billing pages.
- The warning names the app and tier, the accepted and actual numbers, and what accepting would add to the bill. It links to the app page,
  where they can accept the higher number or remove access.
- At most one email a day is sent for each tier, and only when the number over is higher than last time. The notice stays until the tier is
  back in balance.
- Use is checked when a new seat is used and when a pool size or accepted quantity changes. The existing hourly job rechecks every live
  subscription and sends any warning still due.
- A failed check or email never blocks the sign-in or change that caused it.

### For cutting off arrears later

Each day a tier is under-licensed, the highest number over is recorded. That gives a later feature the length and size of the shortfall.
Nothing acts on it yet. A failed payment still ends access at once, as it does today.

## Pages

Both are linked from the account page's organisation list and the organisation page.

`/organisations/:org_uuid/apps` lists active apps with their tiers, prices and this organisation's status.

`/organisations/:org_uuid/apps/:app_uuid`:

```text
Acme Wiki                                   Active, renews 31 Jan 2027   [Cancel]

Access
  Everyone in Acme      group                 [Basic v]   [Remove]
  Design                team    12 people     [Pro v]     [Remove]
  sam@example.com       person                [Pro v]     [Remove]
  [Choose a group, team or person v]  [Basic v]  [Add]

Seats this month      Used   Accepted   Per month
  Basic               31     40         $400.00
  Pro                 13     10         $300.00    3 over   [Accept 13 for $390.00]

  52 people have access.

Metered so far this month
  Storage             1,200 GB            $140.00
  Warn at [$150]   Stop at [$200]         [Save]
```

- Before subscribing, the organisation builds its access list. **Subscribe** asks for a quantity for each tier, shows the cost, then opens
  Stripe checkout. Nobody gets access until payment is confirmed.
- Owners and billing members can subscribe, cancel, accept seats and set budgets (`org:billing:write`).
- Owners and admins can change the access list and pool sizes (`org:entitlements:write`).
- People added to a listed team get access with it, so a team manager can take a tier over what is accepted.
- Admins and billing members can see everything on the page. Members and guests cannot.
- After checkout, the page shows that payment is being confirmed until Stripe's webhook arrives.
- An app with no prices is listed as not available to buy. A subscription to an app that is later disabled can still be cancelled from
  Billing.

## Data

- `app_assignments`: organisation, app, tier, and exactly one of group, team or person; who added it and when. Unique per organisation, app
  and grantee.
- `subscription_items`: subscription, tier, Stripe item ID, accepted quantity, and when and at what number the last warning was sent.
  Replaces `subscriptions.tier`.
- `app_seat_usage`: organisation, app, person, month and tier. Kept for 400 days.
- `seat_shortfalls`: subscription, tier, day, and the highest number over that day.
- `app_tiers`: app, tier name, label, kind and default pool size. Replaces the `license:tiers:*` settings, `license:floating:max` and
  `apps.app_licensing_mode`, which becomes a free or licensed flag.
- `app_meters`: app, metric, label, unit, type, price per unit, block size, block price and trial allowance.
- `app_budgets`: organisation, app and the month it applies from, with the warning amount, hard limit, and when each email was sent. Keeping
  each month's setting means a later change cannot alter an earlier bill.
- `usage_charges`: organisation, app, metric and month, with the quantity, amount and Stripe invoice item. One row per month, so nothing is
  charged twice.
- `billing_pricing` gains the price bands read from Stripe.
- `app_pools`: organisation, app, tier and pool size. Replaces the `license:floating:max` setting on organisations.
- `app_floating_sessions.tier`: which pool a session is using.
- `license:tier` grants are no longer read or accepted.

A tier or price cannot be removed, and a tier's kind cannot change, while an access list or live subscription uses it. There is no
migration: Puff is in alpha.

## Sign-in

One access check replaces the current ones. It requires an active organisation, membership, an active or trialing subscription, and cover
from the access list. The tier in the token is that person's tier. `floating` tiers then also need a free place in that tier's pool.

It runs on every authorisation path, on code exchange, and on refresh. This closes existing gaps:

- When an app does not name an organisation and the person has exactly one eligible, the subscription is never checked.
- Floating apps never check the subscription.
- Refreshing a token does not check that access is still allowed.

After access is removed, an access token already issued works until it expires, at most an hour later.

## Billing changes

- Checkout sends one line per tier in use.
- Metered charges are sent to Stripe as invoice items with the amount already worked out. Stripe's own metering cannot cap at the next
  block, so the Billing Meter sync and its setup steps are removed.
- The endpoint that changes a subscription's tier is removed, because tiers are now set on the access list. This also removes a bug where
  the next webhook undid the change.
- The webhook matches lines to tiers by Stripe price ID. A quantity changed in Stripe becomes the accepted quantity, because it is what is
  being paid for.
- An organisation whose subscription is cancelled or incomplete can subscribe again. The access list is kept.
- A late event from an old subscription cannot overwrite a newer one. If two checkouts are both paid, the second is logged for the operator
  to refund.
- Changing quantities uses Stripe's `error_if_incomplete`, so a declined charge cannot push a paid-up subscription into arrears.
- Emptying the access list does not end the subscription or its bill. The page says so and offers to cancel.
- The billing page shows app names instead of UUIDs, each tier's accepted quantity, and any shortfall.

## Testing

- Unit tests for each grantee kind, overlapping entries, mixed tiers, unique users across a month end, a tier change mid-month, price bands,
  every row of the metered table, levels with missing days, a charge retried after a failure, trial allowances, budgets, going
  under-licensed (the bill is unchanged, who is warned, how often, and a failed email), accepting and lowering, a failed Stripe call,
  resubscribing, late webhooks, and each role's permissions.
- A test for each sign-in gap above, written to fail first.
- An HTTP run against a local CockroachDB with Stripe faked. A real test-mode checkout, and accepting more seats on a mixed-tier
  subscription are manual steps before release.

## Left to the builder

File layout, query shape, wording of messages, and audit event names, following existing conventions.
