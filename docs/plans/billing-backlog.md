# Billing backlog

Billing work that is not built yet. Nothing here is designed: each item needs its own plan first. Remove an item when it ships.

## Next

- [ ] **Taxes.** Puff never asks Stripe to apply Stripe Tax at checkout or on a subscription, and nothing fills in or reads
      `billing_customers.tax_id`. Needed before charging anyone who owes VAT or sales tax.
- [ ] **Payment emails.** Email everyone with the `billing` role when a payment fails or a renewal is coming up. A failed payment ends
      access at once, and today only Stripe's own emails, sent to the one billing address, can say so.
- [ ] **Operator billing dashboard.** A page for `/api/admin/billing/subscriptions` and `/api/admin/billing/usage`, which exist but are not
      used by any page. Planned as part of [Phase 11](phase-11-ui.md).

## Later

- [ ] **Under-licensed organisations.** Charge or cut off organisations that stay over their accepted seats or floating pool. Today their
      billing admins are only warned. `seat_shortfalls` already records the highest number over for each day.
- [ ] **Discount codes.** Let an organisation enter a Stripe coupon or promotion code when it subscribes.
- [ ] **Bundles and negotiated prices.** Several apps under one deal. The intended model is separate subscriptions that share a
      discount, not a new kind of subscription.
- [ ] **Usage breakdowns.** Show organisations what makes up their metered use, for example by day or by person.
- [ ] **Automatic refunds.** Refunds are made in the Stripe Dashboard and do not change access.
- [ ] **Multiple currencies.** A tier has one price in one currency, and all of an app's tiers must share it.
- [ ] **In-app upgrade prompts.** Tell apps about an organisation's billing status, for example in a `puff:billing-status` OIDC claim, so
      that they can suggest an upgrade.
- [ ] **Resellers.** Partners who sell Puff licences to their own customers. Needs a layer above organisations.
