import { EVENTS } from "../../../../../../src/hooks/events.js"
import { type MeterInput, setMeter } from "../../../../../../src/metering.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Adds or replaces one of the app's metered charges. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const input: MeterInput = {
    metric: field(form, "metric"),
    label: field(form, "label"),
    unit: field(form, "unit"),
    meter_type: field(form, "meter_type"),
    unit_cents: field(form, "unit_cents"),
    block_size: field(form, "block_size"),
    block_cents: field(form, "block_cents"),
    trial_allowance: field(form, "trial_allowance"),
  }

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await setMeter(context.data.dbClient!, app.app_uuid, input)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_METER_SET, app, { ...input })
  return resultPositive("Metered charge saved.", 200, { "HX-Trigger": "appMetersChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
