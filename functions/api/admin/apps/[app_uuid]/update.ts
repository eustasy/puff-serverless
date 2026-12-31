import { type AppDetails, updateApp } from "../../../../../src/apps.js"
import { EVENTS } from "../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, parseAppDetails, readForm } from "../../../../../src/utilities/admin-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../src/utilities/responses.js"

/**
 * The names of the settings that differ between the stored app and the
 * submitted form. Compared as text because `pg` returns INT8 as a string.
 */
function changedFields(app: AppRow, details: AppDetails): string[] {
  return (Object.keys(details) as (keyof AppDetails)[]).filter((key) => String(app[key]) !== String(details[key]))
}

/** Saves an app's name, redirect URIs, licensing mode and trial length. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const details = parseAppDetails(form)
  if ("error" in details) return resultNegative(details.error, 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const startsLicensing = app.app_licensing_mode === "none" && details.app_licensing_mode !== "none"
  if (startsLicensing && field(form, "confirm_mode") !== "yes") {
    return resultNegative("Organisations without a subscription will lose access. Tick the confirmation to change the licensing mode.", 409)
  }

  const result = await updateApp(context.data.dbClient!, app.app_uuid, details)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditApp(
    context,
    EVENTS.APP_UPDATED,
    { app_uuid: app.app_uuid, app_name: details.app_name },
    { changed: changedFields(app, details) }
  )
  return resultPositive("App updated.", 200, { "HX-Trigger": "appChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
