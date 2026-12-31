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
- An organisation pays for the seats its billing admins have accepted. Using more is allowed, and warns them that they are under-licensed.
- A price is either per seat or for the whole organisation.
- Every sign-in and token refresh checks the subscription and the access list.

## Non-goals

- Custom groups. Teams already cover this.
- A page for fine-grained app permissions (`perm:*`). The endpoints stay as they are. A permission granted to a person in one organisation
  still applies in their others.
- Charging for, or cutting off, organisations that stay under-licensed. That comes later; this records what it will need.
- Failed-payment and renewal emails, and the Phase 11 redesign.
- Restricting free (`none`) apps. They stay open to anyone.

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

## Tiers and prices

Each price has a unit: `seat` or `org`. The unit cannot change while a live subscription uses the price.

| App mode   | What the organisation controls             | What it pays                                                                   |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| `seat`     | The access list, with a tier on each entry | `seat` price: the accepted number of people. `org` price: once, for any number |
| `floating` | The access list, and a pool size per tier  | `seat` price only: the accepted pool size                                      |
| `usage`    | The access list, on one tier               | The metered price, from the usage the app reports                              |

- Tiers can be mixed freely on `seat` and `floating` apps. Each tier is a separate line on one subscription.
- A person is on one tier and counted once per app, however many entries cover them. A personal entry beats a team, and a team beats a
  group. Between two of the same kind, the more expensive tier wins.
- A full floating pool still refuses new sign-ins. The organisation can raise the pool at once, which leaves it under-licensed until a
  billing admin accepts the new size. The operator's default pool is the starting size.
- Usage apps have one tier per organisation. Usage is reported for the whole organisation, so two tiers would both charge for all of it.
- An app's prices must share a currency and billing interval, so that they fit on one subscription.

## Accepted seats and warnings

Each tier has an **accepted quantity**, which is what Stripe bills. Only an owner or billing member (`org:billing:write`) can change it. It
starts as the number in use at checkout.

- **In use** is the number of people on the tier, or the pool size for floating apps. It is always worked out from the current access list.
- When more are in use than accepted, everyone keeps their access and the tier is **under-licensed**. The bill does not change.
- Accepting the higher number updates Stripe and is charged pro rata from that moment: on the next invoice for monthly prices, and straight
  away for yearly ones. Earlier use is not charged.
- If Stripe refuses or cannot be reached, nothing is accepted and the page says so.
- Removing people does not lower the bill. A billing admin can lower the accepted number, but not below the number in use.
- A tier first used after subscribing starts with nothing accepted. A whole-organisation price needs accepting once. Metered prices need no
  accepting.

### Warnings

- Going under-licensed warns everyone with the owner or billing role, by email and with a notice on the app and billing pages.
- The warning names the app and tier, the accepted and actual numbers, and what accepting would add to the bill. It links to the app page,
  where they can accept the higher number or remove access.
- One email is sent when a tier first goes over, then at most one a day while the number keeps rising. The notice stays until the tier is
  back in balance.
- Use is rechecked after any change to the access list, pool sizes, roles, or organisation and team membership. The existing hourly job
  rechecks every live subscription and sends any warning still due.
- A failed check or email never blocks the change that caused it.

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

Seats                 In use   Accepted   Per month
  Basic               40       40         $400.00
  Pro                 13       10         $300.00    3 over   [Accept 13 for $390.00]
```

- Before subscribing, the organisation builds its access list and sees the number of people on each tier and the cost. **Subscribe** then
  opens Stripe checkout with those quantities. Nobody gets access until payment is confirmed.
- Owners and billing members can subscribe, cancel and accept seats (`org:billing:write`).
- Owners and admins can change the access list and pool sizes (`org:entitlements:write`). They, and anyone who can add people to a listed
  team, can take a tier over what is accepted.
- Admins and billing members can see everything on the page. Members and guests cannot.
- After checkout, the page shows that payment is being confirmed until Stripe's webhook arrives.
- An app with no prices is listed as not available to buy. A subscription to an app that is later disabled can still be cancelled from
  Billing.

## Data

- `app_assignments`: organisation, app, tier, and exactly one of group, team or person; who added it and when. Unique per organisation, app
  and grantee.
- `subscription_items`: subscription, tier, Stripe item ID, accepted quantity, and when and at what number the last warning was sent.
  Replaces `subscriptions.tier`.
- `seat_shortfalls`: subscription, tier, day, and the highest number over that day.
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
- The webhook matches lines to tiers by Stripe price ID. A quantity changed in Stripe becomes the accepted quantity, because it is what is
  being paid for.
- An organisation whose subscription is cancelled or incomplete can subscribe again. The access list is kept.
- A late event from an old subscription cannot overwrite a newer one. If two checkouts are both paid, the second is logged for the operator
  to refund.
- Emptying the access list does not end the subscription or its bill. The page says so and offers to cancel.
- The billing page shows app names instead of UUIDs, each tier's accepted quantity, and any shortfall.

## Testing

- Unit tests for each grantee kind, overlapping entries, mixed tiers, team growth, going under-licensed (the bill is unchanged, who is
  warned, how often, and a failed email), accepting and lowering, a failed Stripe call, resubscribing, late webhooks, and each role's
  permissions.
- A test for each sign-in gap above, written to fail first.
- An HTTP run against a local CockroachDB with Stripe faked. A real test-mode checkout, and accepting more seats on a mixed-tier
  subscription are manual steps before release.

## Left to the builder

File layout, query shape, wording of messages, and audit event names, following existing conventions.
