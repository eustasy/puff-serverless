import { isLicensingKind, setAppLicensing } from "../../../../../../src/app-licensing.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Adds or relabels a tier or permission, or sets the default pool size. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const kind = field(form, "kind")
  if (!isLicensingKind(kind)) return resultNegative("Unknown licensing setting.", 400)
  const name = field(form, "name")
  const value = field(form, "value")

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await setAppLicensing(context.data.dbClient!, app.app_uuid, kind, name, value)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_LICENSING_SET, app, { kind, name, value })
  return resultPositive("Licensing saved.", 200, { "HX-Trigger": "appLicensingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
