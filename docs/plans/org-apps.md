# Organisation Apps pages

Status: awaiting approval.

## Why

Operators can register, license and price apps, but an organisation cannot buy one or decide who uses it. This adds the pages to do both,
and makes sign-in enforce what was bought.

**It has failed if** someone can use a paid app without a live subscription and a place on the access list, or if an organisation can use
more seats than it pays for.

## Goals

- An organisation can see the available apps with their tiers and prices, subscribe, change plan, cancel, and subscribe again.
- An organisation can give an app to groups, teams and individual people.
- A price is either per seat or for the whole organisation.
- Every sign-in and token refresh checks the subscription and the access list.

## Non-goals

- Custom groups. Teams already cover this.
- A page for fine-grained app permissions (`perm:*`). The endpoints stay as they are. A permission granted to a person in one organisation
  still applies in their others.
- Payment warning emails, and the Phase 11 redesign.
- Restricting free (`none`) apps. They stay open to anyone.

## Approaches

|                | Approach                                  | Trade-off                                                                           |
| -------------- | ----------------------------------------- | ----------------------------------------------------------------------------------- |
| **A (chosen)** | New assignments table                     | Changes the sign-in check, but entries belong to one organisation and are countable |
| B              | Reuse the `license:tier` key-value grants | Less to change, but personal grants cross organisations and seats are hard to count |

## Who can be given access

| Kind   | Who it covers                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------- |
| Group  | Built in and always up to date: Everyone in _Org name_, Owners, Admins, Members, Billing contacts, Guests |
| Team   | Everyone in the team, including guests                                                                    |
| Person | One person in the organisation                                                                            |

- Groups are worked out from organisation roles, not stored as teams. They cannot be edited or deleted, and "Everyone in …" follows the
  organisation's name.
- **Everyone does not include guests.** Guests are outside collaborators and would use paid seats, so they are added through Guests, a team,
  or by name.
- A person who leaves the organisation or team loses the access that came from it.

## Prices and seats

Each price has a unit: `seat` or `org`. The unit cannot change while a live subscription uses the price.

| App mode   | Per-seat price                                  | Whole-organisation price                      |
| ---------- | ----------------------------------------------- | --------------------------------------------- |
| `seat`     | Up to N people from the access list             | Everyone on the access list                   |
| `floating` | N people at the same time, from the access list | The app's default pool, set by the operator   |
| `usage`    | Not offered                                     | Everyone on the access list; usage is metered |

- A person uses one seat however many entries cover them. Everyone gets the tier the organisation pays for.
- Adding an entry that would need more seats than are free is refused, and the message says how many are needed.
- If a group or team grows past the limit, people with seats keep them. New people are shown as waiting, and get a seat at sign-in once one
  is free.
- Seats cannot be reduced below the number in use. If Stripe reports a lower number anyway, the earliest-assigned seats are honoured.
- Organisations can no longer set their own floating pool size, because it was not tied to payment.

## Pages

Both are linked from the account page's organisation list and the organisation page.

`/organisations/:org_uuid/apps` lists active apps with their tiers, prices and this organisation's status.

`/organisations/:org_uuid/apps/:app_uuid`:

```text
Acme Wiki
Plan      Pro, 20 seats, $30.00 per seat per month    Renews 31 Jan 2027
          [Change plan]  [Cancel]
Access    17 of 20 seats used
          Everyone in Acme      group                   [Remove]
          Design                team    12 people       [Remove]
          sam@example.com       person                  [Remove]
          [Choose a group, team or person v]  [Add]
```

- Owners and billing members can buy, change and cancel (`org:billing:write`).
- Owners and admins can change the access list (`org:entitlements:write`).
- Admins can see the plan and billing members can see the list, but neither can change it. Members and guests cannot open either page's
  data.
- After checkout, the app page shows that payment is being confirmed until Stripe's webhook arrives.
- An app with no prices is listed as not available to buy. A subscription to an app that is later disabled can still be cancelled from
  Billing.

## Data

- `app_assignments`: organisation, app, and exactly one of group, team or person; who added it and when. Unique per organisation, app and
  grantee.
- `app_seats`: organisation, app, person, and when the seat was assigned. Used only for per-seat prices on `seat` apps. A seat counts only
  while its holder is still covered by the access list.
- `billing_pricing.price_unit`: `seat` or `org`.
- `subscriptions.seat_count`: null for a whole-organisation price.
- `license:tier` grants are no longer read or accepted.

Seat changes run in a transaction, so two requests cannot take the last seat. There is no migration: Puff is in alpha.

## Sign-in

One access check replaces the current ones. It requires an active organisation, membership, an active or trialing subscription, cover from
the access list, and a seat where seats are limited.

It runs on every authorisation path, on code exchange, and on refresh. This closes existing gaps:

- When an app does not name an organisation and the person has exactly one eligible, the subscription is never checked.
- Floating apps never check the subscription.
- Refreshing a token does not check that access is still allowed.

After access is removed, an access token already issued works until it expires, at most an hour later.

## Billing changes

- Checkout sends the seat count for per-seat prices, and no quantity for metered ones.
- Changing plan updates the tier, price, seat count and metadata in Stripe together. Today the metadata keeps the old tier, so the next
  webhook undoes the change.
- The webhook takes the tier from the Stripe price ID, falling back to metadata, and stores the seat count.
- An organisation whose subscription is cancelled or incomplete can subscribe again. The access list is kept.
- A late event from an old subscription cannot overwrite a newer one. If two checkouts are both paid, the second is logged for the operator
  to refund.
- The billing page shows app names instead of UUIDs.

## Testing

- Unit tests for each grantee kind, overlapping entries, full seats, team growth, seat reduction, resubscribing, late webhooks, and each
  role's permissions.
- A test for each sign-in gap above, written to fail first.
- An HTTP run against a local CockroachDB, including two simultaneous requests for the last seat. Stripe is faked, so a real test-mode
  checkout is a manual step before release.

## Left to the builder

File layout, query shape, wording of messages, and audit event names, following existing conventions.
