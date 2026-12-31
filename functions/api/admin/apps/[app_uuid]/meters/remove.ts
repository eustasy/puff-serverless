import { EVENTS } from "../../../../../../src/hooks/events.js"
import { removeMeter } from "../../../../../../src/metering.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Removes one of the app's metered charges. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const metric = field(form, "metric")
  if (!metric) return resultNegative("Choose a metered charge.", 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await removeMeter(context.data.dbClient!, app.app_uuid, metric)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_METER_REMOVED, app, { metric })
  return resultPositive("Metered charge removed.", 200, { "HX-Trigger": "appMetersChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
