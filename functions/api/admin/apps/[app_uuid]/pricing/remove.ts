import { removePricing } from "../../../../../../src/billing.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Removes a tier's price, once no live subscription uses it. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const tier = field(form, "tier")
  if (!tier) return resultNegative("Choose a tier.", 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await removePricing(context.data.dbClient!, app.app_uuid, tier)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_PRICING_REMOVED, app, { tier })
  return resultPositive("Price removed.", 200, { "HX-Trigger": "appPricingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
