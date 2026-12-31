import { createApp } from "../../../../src/apps.js"
import { EVENTS } from "../../../../src/hooks/events.js"
import { auditIssuedSecret, field, parseAppDetails, readForm, secretOnceFragment } from "../../../../src/utilities/admin-apps.js"
import { validateClientId } from "../../../../src/utilities/app-validation.js"
import { methodNotAllowed, resultNegative } from "../../../../src/utilities/responses.js"

/** Registers an app and shows its first client secret, once. */
export const onRequestPost: Handler = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form

  const client_id = field(form, "client_id")
  const invalidClientId = validateClientId(client_id)
  if (invalidClientId) return resultNegative(invalidClientId, 400)
  const details = parseAppDetails(form)
  if ("error" in details) return resultNegative(details.error, 400)

  const result = await createApp(context.data.dbClient!, client_id, details)
  if (!result.success) return resultNegative(result.message, result.status)

  const { app_uuid, plaintext } = result
  const audited = await auditIssuedSecret(context, EVENTS.APP_CREATED, { app_uuid, app_name: details.app_name }, { client_id })
  return secretOnceFragment(plaintext, { app_uuid, client_id }, { audited, trigger: "appsChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
