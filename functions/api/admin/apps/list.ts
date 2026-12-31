import { listApps } from "../../../../src/apps.js"
import { pageUrl } from "../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../src/utilities/responses.js"

/** Every registered app, including disabled ones. Operator-only, like the rest of /api/admin. */
export const onRequestGet: Handler = async (context) => {
  const result = await listApps(context.data.dbClient!)
  if (!result.success) return resultNegative(result.message, result.status)
  if (result.apps.length === 0) return htmlResponse("<p>No apps registered yet.</p>")

  const rows = result.apps
    .map(
      (app) => `<tr>
        <td>${escapeHtml(app.app_name)}</td>
        <td><code>${escapeHtml(app.client_id)}</code></td>
        <td>${app.app_free ? "Free" : "Licensed"}</td>
        <td>${app.app_active ? "Active" : "Disabled"}</td>
        <td><a href="${escapeHtml(pageUrl(app.app_uuid))}" aria-label="Manage ${escapeHtml(app.app_name)}">Manage</a></td>
      </tr>`
    )
    .join("")
  return htmlResponse(`<table>
    <thead><tr>
      <th scope="col">Name</th>
      <th scope="col">Client ID</th>
      <th scope="col">Licensing</th>
      <th scope="col">Status</th>
      <th scope="col">Actions</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
