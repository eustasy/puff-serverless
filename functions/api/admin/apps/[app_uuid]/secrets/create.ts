import { createAppSecret } from "../../../../../../src/app-secrets.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditIssuedSecret, field, loadApp, readForm, secretOnceFragment } from "../../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

/** Adds a client secret and shows it, once. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const secret_name = field(form, "secret_name")
  if (!secret_name) return resultNegative("A secret name is required.", 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await createAppSecret(context.data.dbClient!, app.app_uuid, secret_name)
  if (!result.success) return resultNegative(result.message, result.status)

  const audited = await auditIssuedSecret(context, EVENTS.APP_SECRET_CREATED, app, { app_secret_uuid: result.app_secret_uuid, secret_name })
  return secretOnceFragment(result.plaintext, app, { audited, trigger: "appSecretsChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
