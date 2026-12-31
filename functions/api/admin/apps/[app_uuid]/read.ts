import { actionButton, apiBase, appDetailsFields, loadApp } from "../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed } from "../../../../../src/utilities/responses.js"

/** The details form for one app, with its enable/disable control. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const app = await loadApp(context)
  if (app instanceof Response) return app

  const base = apiBase(app.app_uuid)
  const target = "#app-details-message"
  const confirmMode =
    app.app_licensing_mode === "none"
      ? `<div class="form-group">
          <label><input type="checkbox" name="confirm_mode" value="yes"> I understand that organisations without a subscription will lose access.</label>
          <small>Needed only when changing the licensing mode from none.</small>
        </div>`
      : ""
  const toggle = app.app_active
    ? actionButton({
        url: `${base}/disable`,
        target,
        label: "Disable",
        describedAs: `Disable ${app.app_name}`,
        confirm: `Disable ${app.app_name}? People will not be able to sign in to it.`,
        className: "btn-danger",
      })
    : actionButton({
        url: `${base}/enable`,
        target,
        label: "Enable",
        describedAs: `Enable ${app.app_name}`,
        confirm: `Enable ${app.app_name}?`,
        className: "btn-save",
      })

  return htmlResponse(`<h2>${escapeHtml(app.app_name)}</h2>
    <p>Status: ${app.app_active ? "Active" : "Disabled"}</p>
    <p>Client ID: <code>${escapeHtml(app.client_id)}</code></p>
    <form hx-post="${base}/update" hx-target="${target}" hx-swap="innerHTML">
      ${appDetailsFields(app)}
      ${confirmMode}
      <button type="submit" class="btn-save">Save</button>
    </form>
    ${toggle}`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
