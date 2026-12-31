import { removeAppPermission } from "../../../../../../src/app-licensing.js"
import { removeTier } from "../../../../../../src/app-tiers.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Removes a tier or a permission. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const kind = field(form, "kind")
  if (kind !== "tier" && kind !== "perm") return resultNegative("Unknown licensing setting.", 400)
  const name = field(form, "name")

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const remove = kind === "tier" ? removeTier : removeAppPermission
  const result = await remove(context.data.dbClient!, app.app_uuid, name)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(context, EVENTS.APP_LICENSING_REMOVED, app, { kind, name })
  return resultPositive("Licensing entry removed.", 200, { "HX-Trigger": "appLicensingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
