import { setPricing } from "../../../../../../src/billing.js"
import { createStripeProvider } from "../../../../../../src/billing-stripe.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Adds or replaces the price of one of the app's tiers, reading the amounts from Stripe. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const input = { tier: field(form, "tier"), provider_price_id: field(form, "provider_price_id") }

  const app = await loadApp(context)
  if (app instanceof Response) return app
  let provider
  try {
    provider = createStripeProvider(context.env)
  } catch {
    return resultNegative("Billing is not configured.", 500)
  }
  const result = await setPricing(context.data.dbClient!, provider, app.app_uuid, input)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_PRICING_SET, app, input)
  return resultPositive("Price saved.", 200, { "HX-Trigger": "appPricingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
