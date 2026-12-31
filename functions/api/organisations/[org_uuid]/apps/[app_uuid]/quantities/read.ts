import { countPeopleByTier } from "../../../../../../../src/app-access.js"
import { listSubscriptionItems } from "../../../../../../../src/app-subscriptions.js"
import { listTiers } from "../../../../../../../src/app-tiers.js"
import { getSubscriptionForApp, isClosedSubscription, listPricing } from "../../../../../../../src/billing.js"
import { estimateCharges, formatQuantity } from "../../../../../../../src/metering.js"
import { can } from "../../../../../../../src/permissions.js"
import { costOrNull, describeBands, formatMoney } from "../../../../../../../src/pricing.js"
import { quantitiesInUse } from "../../../../../../../src/seats.js"
import { actionButton } from "../../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../../src/utilities/escape.js"
import { cancelButton, costPer, isLive, orgApp, refuseReader } from "../../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../../src/utilities/responses.js"

const TARGET = "#app-quantities-message"

interface TierUse {
  tier: AppTierRow
  price: BillingPricingRow | undefined
  listed: boolean
  people: number
  in_use: number
  accepted: number
}

/** What the organisation uses and pays for, or the form to subscribe. */
export const onRequestGet: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  const refused = refuseReader(context)
  if (refused) return refused
  const dbClient = context.data.dbClient!
  const roles = context.data.orgRoles ?? []
  const pays = can(roles, "org:billing:write")
  const manages = can(roles, "org:entitlements:write")
  const { org_uuid, app, api } = orgApp(context)
  const { app_uuid } = app

  const current = await getSubscriptionForApp(dbClient, org_uuid, app_uuid)
  if (!current.success) return resultNegative(current.message, current.status)
  const tiers = await listTiers(dbClient, app_uuid)
  if (!tiers.success) return resultNegative(tiers.message, tiers.status)
  const pricing = await listPricing(dbClient, app_uuid)
  if (!pricing.success) return resultNegative(pricing.message, pricing.status)
  const covered = await countPeopleByTier(dbClient, org_uuid, app_uuid)
  if (!covered.success) return resultNegative(covered.message, covered.status)
  const use = await quantitiesInUse(dbClient, app_uuid, org_uuid)
  if (!use.success) return resultNegative(use.message, use.status)

  const subscription = current.subscription && !isClosedSubscription(current.subscription.status) ? current.subscription : null
  let items: SubscriptionItemRow[] = []
  if (subscription) {
    const lines = await listSubscriptionItems(dbClient, subscription.subscription_uuid)
    if (!lines.success) return resultNegative(lines.message, lines.status)
    items = lines.items
  }
  const rows = tiers.tiers
    .map(
      (tier): TierUse => ({
        tier,
        price: pricing.pricing.find((row) => row.tier === tier.tier),
        listed: tier.tier in covered.people,
        people: covered.people[tier.tier] ?? 0,
        in_use: use.in_use[tier.tier] ?? 0,
        accepted: items.find((item) => item.tier === tier.tier)?.accepted_quantity ?? 0,
      })
    )
    .filter((row) => row.listed || (subscription !== null && (row.in_use > 0 || row.accepted > 0)))

  const poolForms = manages ? rows.filter((row) => row.tier.kind === "floating" && row.listed).map((row) => poolForm(api, row)) : []
  const total = Object.values(covered.people).reduce((sum, count) => sum + count, 0)
  const people = `<p>${total} ${total === 1 ? "person has" : "people have"} ${subscription ? "access" : "been chosen"}.</p>`
  if (!subscription) return htmlResponse(`${subscribeForm(api, rows, pays, pricing.pricing.length > 0)}${people}${poolForms.join("")}`)

  const unused =
    total === 0 && isLive(subscription) && !subscription.cancel_at
      ? `<p><strong>Nobody has access, but the subscription is still being billed.</strong></p>${pays ? cancelButton(subscription, app.app_name, TARGET) : ""}`
      : ""
  const estimate = await estimateCharges(dbClient, app_uuid, org_uuid)
  if (!estimate.success) return resultNegative(estimate.message, estimate.status)
  const { currency } = estimate
  const metered =
    currency && estimate.charges.length > 0
      ? `<h3>Metered so far this month</h3>
        <table>
          <thead><tr><th scope="col">Charge</th><th scope="col">Used</th><th scope="col">Cost</th></tr></thead>
          <tbody>${estimate.charges
            .map(
              (charge) => `<tr>
              <td>${escapeHtml(charge.label)}</td>
              <td>${escapeHtml(`${formatQuantity(charge.quantity)} ${charge.unit}`)}</td>
              <td>${escapeHtml(formatMoney(charge.cents, currency))}</td>
            </tr>`
            )
            .join("")}</tbody>
        </table>`
      : ""
  return htmlResponse(`${unused}<table>
      <thead><tr>
        <th scope="col">Tier</th><th scope="col">Used</th><th scope="col">Accepted</th><th scope="col">Cost</th><th scope="col">Status</th>
        ${pays ? '<th scope="col">Change what you pay for</th>' : ""}
      </tr></thead>
      <tbody>${rows.map((row) => tierRow(api, row, pays)).join("")}</tbody>
    </table>
    <p><small>Seats count everyone who has signed in this month. Your bill only changes when an owner or billing member accepts a new number.</small></p>
    ${people}${poolForms.join("")}${metered}`)
}

function tierRow(api: string, row: TierUse, pays: boolean): string {
  const { tier, price, in_use, accepted } = row
  const label = escapeHtml(tier.label)
  const cost = price ? costOrNull(price.price_bands, accepted) : null
  const over = in_use - accepted
  return `<tr>
      <td>${label}</td>
      <td>${in_use}</td>
      <td>${accepted}</td>
      <td>${price && cost !== null ? escapeHtml(costPer(cost, price.currency, price.billing_interval)) : "No price"}</td>
      <td>${over > 0 ? `<strong>${over} over</strong>` : "Covered"}</td>
      ${pays ? `<td>${acceptForms(api, row, over)}</td>` : ""}
    </tr>`
}

function acceptForms(api: string, { tier, price, in_use }: TierUse, over: number): string {
  if (!price) return ""
  const label = escapeHtml(tier.label)
  const cents = costOrNull(price.price_bands, in_use)
  const fix =
    over > 0 && cents !== null
      ? actionButton({
          url: `${api}/quantities/accept`,
          target: TARGET,
          label: `Accept ${in_use} for ${costPer(cents, price.currency, price.billing_interval)}`,
          describedAs: `Accept ${in_use} for ${tier.label}, for ${costPer(cents, price.currency, price.billing_interval)}`,
          confirm: `Pay for ${in_use} on ${tier.label}? It will cost ${costPer(cents, price.currency, price.billing_interval)} before any tax.`,
          className: "btn-save",
          fields: { tier: tier.tier, quantity: String(in_use), confirm_cents: String(cents) },
        })
      : ""
  // A fixed price is either on the bill once or not at all.
  if (tier.kind === "usage") return fix
  return `${fix}<form hx-post="${escapeHtml(api)}/quantities/accept" hx-target="${TARGET}" hx-swap="innerHTML">
      <input type="hidden" name="tier" value="${escapeHtml(tier.tier)}">
      <input type="text" name="quantity" inputmode="numeric" size="7" aria-label="Number to pay for on ${label}" required>
      <button type="submit" class="btn-safe" aria-label="See the price for ${label}">See price</button>
    </form>`
}

function poolForm(api: string, { tier, in_use }: TierUse): string {
  const id = escapeHtml(`pool-${tier.tier}`)
  return `<form hx-post="${escapeHtml(api)}/pool/set" hx-target="${TARGET}" hx-swap="innerHTML">
      <input type="hidden" name="tier" value="${escapeHtml(tier.tier)}">
      <div class="form-group">
        <label for="${id}">People who can use ${escapeHtml(tier.label)} at the same time</label>
        <input type="text" id="${id}" name="size" inputmode="numeric" value="${in_use}" required>
      </div>
      <button type="submit" class="btn-save">Set the pool size for ${escapeHtml(tier.label)}</button>
    </form>`
}

function subscribeForm(api: string, rows: TierUse[], pays: boolean, sold: boolean): string {
  if (!sold) return "<p>This app is not available to buy yet.</p>"
  if (rows.length === 0) return "<p>Choose who can use the app before subscribing.</p>"
  const missing = rows.find((row) => !row.price)
  if (missing) return `<p>${escapeHtml(missing.tier.label)} is not available to buy yet. Move everyone on it to another tier.</p>`
  if (!pays) return "<p>An owner or billing member can now subscribe.</p>"
  const fields = rows
    .map((row) => {
      const price = escapeHtml(`${describeBands(row.price!.price_bands, row.price!.currency)} a ${row.price!.billing_interval}`)
      if (row.tier.kind === "usage") return `<p>${escapeHtml(row.tier.label)}: ${price}</p>`
      const id = escapeHtml(`quantity-${row.tier.tier}`)
      const suggested = Math.max(1, row.tier.kind === "floating" ? row.in_use : row.people)
      return `<div class="form-group">
          <label for="${id}">${escapeHtml(row.tier.label)}: how many to pay for</label>
          <input type="text" id="${id}" name="${escapeHtml(`quantity:${row.tier.tier}`)}" inputmode="numeric" value="${suggested}" required>
          <small>${price}</small>
        </div>`
    })
    .join("")
  return `<form hx-post="${escapeHtml(api)}/subscribe" hx-target="${TARGET}" hx-swap="innerHTML">
      ${fields}
      <button type="submit" class="btn-safe">See the total</button>
    </form>`
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
