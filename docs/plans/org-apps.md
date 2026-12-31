# Organisation Apps pages

Status: awaiting approval.

## Why

Operators can register, license and price apps, but an organisation cannot buy one or decide who uses it. This adds the pages to do both,
and makes sign-in enforce the result.

**It has failed if** someone can use a paid app without a live subscription and a place on the access list, or if an organisation's bill
does not match the access it has given.

## Goals

- An organisation can see the available apps with their tiers and prices, subscribe, cancel, and subscribe again.
- An organisation can give an app to groups, teams and individual people, choosing a tier for each.
- Seats are billed like usage. Billing admins agree a number of seats for each tier; going over it is allowed and billed, and they are
  warned.
- A price is either per seat or for the whole organisation.
- Every sign-in and token refresh checks the subscription and the access list.

## Non-goals

- Custom groups. Teams already cover this.
- A page for fine-grained app permissions (`perm:*`). The endpoints stay as they are. A permission granted to a person in one organisation
  still applies in their others.
- Hard limits that refuse access, failed-payment and renewal emails, and the Phase 11 redesign.
- Restricting free (`none`) apps. They stay open to anyone.

## Approaches

### Storing access

|                | Approach                                  | Trade-off                                                                           |
| -------------- | ----------------------------------------- | ----------------------------------------------------------------------------------- |
| **A (chosen)** | New assignments table                     | Changes the sign-in check, but entries belong to one organisation and are countable |
| B              | Reuse the `license:tier` key-value grants | Less to change, but personal grants cross organisations and seats are hard to count |

### Charging for seats

|                | Approach                         | Trade-off                                                              |
| -------------- | -------------------------------- | ---------------------------------------------------------------------- |
| **A (chosen)** | Bill for whoever has access      | Nobody is locked out, but adding people raises the bill                |
| B              | Buy a number of seats in advance | Predictable bill, but people are refused until someone buys more seats |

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

## Tiers and prices

Each price has a unit: `seat` or `org`. The unit cannot change while a live subscription uses the price.

| App mode   | What the organisation controls             | What it pays                                                         |
| ---------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `seat`     | The access list, with a tier on each entry | `seat` price: people on that tier. `org` price: once, for any number |
| `floating` | The access list, and a pool size per tier  | `seat` price only: the pool size it sets for each tier               |
| `usage`    | The access list, on one tier               | The metered price, from the usage the app reports                    |

- Tiers can be mixed freely on `seat` and `floating` apps. Each tier is a separate line on one subscription.
- A person is on one tier and billed once per app, however many entries cover them. A personal entry beats a team, and a team beats a group.
  Between two of the same kind, the more expensive tier wins.
- A full floating pool still refuses new sign-ins. The organisation can raise the pool, which raises the bill. The operator's default pool
  is the starting size.
- Usage apps have one tier per organisation. Usage is reported for the whole organisation, so two tiers would both charge for all of it.
- An app's prices must share a currency and billing interval, so that they fit on one subscription.

## Agreed seats and warnings

Each per-seat tier on a subscription has an **agreed number of seats**, set by an owner or billing member (`org:billing:write`). For
floating apps it is the agreed pool size. It starts as the number in use at checkout. Whole-organisation and metered prices have none.

- Anyone who can give access or add people to a team can go over it. Nobody is refused, and the extra seats are billed.
- Going over warns everyone in the organisation with the owner or billing role, by email and with a notice on the app and billing pages.
- The warning names the app and tier, the agreed and actual numbers, the extra cost, and who made the change. It links to the app page,
  where they can agree the higher number or remove access.
- One email is sent when a tier first goes over, then at most one a day while the number keeps rising. The notice stays until the tier is
  back within the agreed number.
- A failed email never blocks the change. The hourly job sends any warning that is still due.
- Raising or lowering the agreed number does not change the bill, which always follows actual use.

## Keeping the bill in step

The number of people on each tier can change without anyone opening the app page, for example when someone joins a listed team. So
quantities are always worked out from the current access list, never adjusted up or down.

- They are recalculated after any change to the access list, pool sizes, roles, or organisation and team membership.
- The existing hourly job recalculates every live subscription, to catch missed changes and failed Stripe calls.
- Access changes at once. If Stripe cannot be reached, the change stands and the hourly job bills it.
- Changes are charged or credited pro rata: on the next invoice for monthly prices, and straight away for yearly ones.
- The app page shows the change in people and price, and asks for confirmation, before saving an entry or pool size. Adding someone to a
  listed team does not ask, which is why going over sends a warning.
- Every change to a billed quantity is written to the audit log.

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

Cost per month
  Basic    40 people x $10.00    $400.00    40 agreed
  Pro      13 people x $30.00    $390.00    10 agreed, 3 over   [Agree to 13]
  Total                          $790.00
```

- Before subscribing, the organisation builds its access list and sees the cost. **Subscribe** then opens Stripe checkout with those
  quantities. Nobody gets access until payment is confirmed.
- Owners and billing members can subscribe, cancel and set the agreed seats (`org:billing:write`).
- Owners and admins can change the access list and pool sizes (`org:entitlements:write`), so **admins can raise the bill** without the
  billing role. So can anyone who can add people to a listed team.
- Admins and billing members can see everything on the page. Members and guests cannot.
- After checkout, the page shows that payment is being confirmed until Stripe's webhook arrives.
- An app with no prices is listed as not available to buy. A subscription to an app that is later disabled can still be cancelled from
  Billing.

## Data

- `app_assignments`: organisation, app, tier, and exactly one of group, team or person; who added it and when. Unique per organisation, app
  and grantee.
- `subscription_items`: subscription, tier, Stripe item ID, the quantity last billed, the agreed quantity, and when and at what number the
  last warning was sent. Replaces `subscriptions.tier`.
- `app_pools`: organisation, app, tier and pool size. Replaces the `license:floating:max` setting on organisations.
- `app_floating_sessions.tier`: which pool a session is using.
- `billing_pricing.price_unit`: `seat` or `org`.
- `license:tier` grants are no longer read or accepted.

A tier or price cannot be removed while an access list or live subscription uses it. There is no migration: Puff is in alpha.

## Sign-in

One access check replaces the current ones. It requires an active organisation, membership, an active or trialing subscription, and cover
from the access list. The tier in the token is that person's tier. Floating apps then also need a free place in that tier's pool.

It runs on every authorisation path, on code exchange, and on refresh. This closes existing gaps:

- When an app does not name an organisation and the person has exactly one eligible, the subscription is never checked.
- Floating apps never check the subscription.
- Refreshing a token does not check that access is still allowed.

After access is removed, an access token already issued works until it expires, at most an hour later.

## Billing changes

- Checkout sends one line per tier in use, with no quantity for metered prices.
- The endpoint that changes a subscription's tier is removed, because tiers are now set on the access list. This also removes a bug where
  the next webhook undid the change.
- The webhook matches lines to tiers by Stripe price ID. Puff decides the quantities, so one changed in Stripe is put back by the hourly
  job.
- An organisation whose subscription is cancelled or incomplete can subscribe again. The access list is kept.
- A late event from an old subscription cannot overwrite a newer one. If two checkouts are both paid, the second is logged for the operator
  to refund.
- If the access list becomes empty, the subscription stays at zero people until it is cancelled.
- The billing page shows app names instead of UUIDs, and each tier's quantity.

## Testing

- Unit tests for each grantee kind, overlapping entries, mixed tiers, team growth, going over the agreed seats (who is warned, how often,
  and a failed email), a failed Stripe call, resubscribing, late webhooks, and each role's permissions.
- A test for each sign-in gap above, written to fail first.
- An HTTP run against a local CockroachDB with Stripe faked. A real test-mode checkout, a mixed-tier change and a drop to zero people are
  manual steps before release.

## Left to the builder

File layout, query shape, wording of messages, and audit event names, following existing conventions.
