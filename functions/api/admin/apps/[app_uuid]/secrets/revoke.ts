import { revokeAppSecret } from "../../../../../../src/app-secrets.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

/** Revokes a client secret immediately. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const app_secret_uuid = field(form, "app_secret_uuid")
  if (!app_secret_uuid) return resultNegative("Choose a secret.", 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await revokeAppSecret(context.data.dbClient!, app.app_uuid, app_secret_uuid)
  if (!result.success) return resultNegative(result.message, result.status)

  const { secret_name } = result
  await auditApp(context, EVENTS.APP_SECRET_REVOKED, app, { app_secret_uuid, secret_name })
  return resultPositive(`${secret_name} has been revoked.`, 200, { "HX-Trigger": "appSecretsChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
