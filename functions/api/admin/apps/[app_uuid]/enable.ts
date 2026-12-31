import { setAppActive } from "../../../../../src/apps.js"
import { EVENTS } from "../../../../../src/hooks/events.js"
import { auditApp, loadApp } from "../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../src/utilities/responses.js"

export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const app = await loadApp(context)
  if (app instanceof Response) return app

  const result = await setAppActive(context.data.dbClient!, app.app_uuid, true)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_ENABLED, app)
  return resultPositive("App enabled.", 200, { "HX-Trigger": "appChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
