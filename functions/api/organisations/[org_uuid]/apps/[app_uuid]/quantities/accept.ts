import { acceptQuantity, quoteQuantity } from "../../../../../../../src/app-subscriptions.js"
import { createStripeProvider } from "../../../../../../../src/billing-stripe.js"
import { EVENTS } from "../../../../../../../src/hooks/events.js"
import { can } from "../../../../../../../src/permissions.js"
import { quantitiesInUse } from "../../../../../../../src/seats.js"
import { field, readForm } from "../../../../../../../src/utilities/admin-apps.js"
import { parseWholeNumber } from "../../../../../../../src/utilities/app-validation.js"
import { auditOrgApp, confirmPrice, costPer, orgApp, recheckLicences } from "../../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

const MAX_QUANTITY = 1_000_000

/**
 * Changes how many of a tier the organisation pays for. Without the price in
 * `confirm_cents`, or if it has changed, answers with the price to confirm.
 */
export const onRequestPost: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:billing:write")) {
    return resultNegative("You do not have permission to manage billing.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const tier = field(form, "tier")
  const quantity = parseWholeNumber(field(form, "quantity"), 0)
  if (!tier) return resultNegative("Choose one of this app's tiers.", 400)
  if (quantity === null || quantity > MAX_QUANTITY) {
    return resultNegative("The number to pay for must be a whole number from 0 to 1,000,000.", 400)
  }

  const dbClient = context.data.dbClient!
  const { org_uuid, app, api } = orgApp(context)
  const use = await quantitiesInUse(dbClient, app.app_uuid, org_uuid)
  if (!use.success) return resultNegative(use.message, use.status)
  const input = { org_uuid, app_uuid: app.app_uuid, tier, quantity, in_use: use.in_use[tier] ?? 0 }
  const quote = await quoteQuantity(dbClient, input)
  if (!quote.success) return resultNegative(quote.message, quote.status)
  const { cents, current_cents, currency, interval, label, previous } = quote

  if (field(form, "confirm_cents") !== String(cents)) {
    const settled =
      interval === "year"
        ? "Any difference for the rest of this year is charged now."
        : "Any difference for the rest of this month goes on your next bill."
    return htmlResponse(
      confirmPrice({
        url: `${api}/quantities/accept`,
        target: "#app-quantities-message",
        lines: [
          `${quantity} on ${label} costs ${costPer(cents, currency, interval)}, before any tax. You pay ${costPer(current_cents, currency, interval)} for ${previous} now.`,
          settled,
        ],
        cents,
        label: `Pay for ${quantity}`,
        fields: { tier, quantity: String(quantity) },
      })
    )
  }

  let provider
  try {
    provider = createStripeProvider(context.env)
  } catch {
    return resultNegative("Billing is not configured.", 500)
  }
  const result = await acceptQuantity(dbClient, provider, input)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditOrgApp(context, EVENTS.BILLING_QUANTITY_ACCEPTED, { tier, previous: result.previous, quantity })
  recheckLicences(context)
  return resultPositive(`You now pay for ${quantity} on ${label}.`, 200, { "HX-Trigger": "appQuantitiesChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
