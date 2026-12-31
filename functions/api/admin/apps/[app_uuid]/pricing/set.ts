import { pricingProblem, setPricing } from "../../../../../../src/billing.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { parseWholeNumber } from "../../../../../../src/utilities/app-validation.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Adds or replaces the price of one of the app's tiers. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const input = {
    tier: field(form, "tier"),
    // Anything that is not whole cents becomes NaN, which pricingProblem rejects.
    price_cents: parseWholeNumber(field(form, "price_cents"), 0) ?? Number.NaN,
    currency: field(form, "currency"),
    billing_interval: field(form, "billing_interval"),
    provider_price_id: field(form, "provider_price_id"),
  }
  const invalid = pricingProblem(input)
  if (invalid) return resultNegative(invalid, 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await setPricing(context.data.dbClient!, app.app_uuid, input)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_PRICING_SET, app, input)
  return resultPositive("Price saved.", 200, { "HX-Trigger": "appPricingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
