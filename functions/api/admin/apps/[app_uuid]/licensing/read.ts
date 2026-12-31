import { type LicensingKind, readAppLicensing } from "../../../../../../src/app-licensing.js"
import { actionButton, apiBase, loadApp } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

const TARGET = "#app-licensing-message"

/** One table of declared names and labels, with a form to add or relabel an entry. */
function section(base: string, kind: LicensingKind, heading: string, noun: string, entries: { name: string; label: string }[]): string {
  const rows = entries
    .map(
      (entry) => `<tr>
        <td><code>${escapeHtml(entry.name)}</code></td>
        <td>${escapeHtml(entry.label)}</td>
        <td>${actionButton({
          url: `${base}/licensing/remove`,
          target: TARGET,
          label: "Remove",
          describedAs: `Remove the ${noun} ${entry.name}`,
          confirm: `Remove the ${noun} ${entry.name}?`,
          className: "btn-danger",
          fields: { kind, name: entry.name },
        })}</td>
      </tr>`
    )
    .join("")
  const table = rows
    ? `<table>
        <thead><tr><th scope="col">Name</th><th scope="col">Label</th><th scope="col">Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`
    : `<p>No ${noun}s yet.</p>`
  return `<h3>${heading}</h3>
    ${table}
    <form hx-post="${base}/licensing/set" hx-target="${TARGET}" hx-swap="innerHTML">
      <input type="hidden" name="kind" value="${kind}">
      <div class="form-group">
        <label for="licensing-${kind}-name">Name</label>
        <input type="text" id="licensing-${kind}-name" name="name" maxlength="64" required>
      </div>
      <div class="form-group">
        <label for="licensing-${kind}-value">Label</label>
        <input type="text" id="licensing-${kind}-value" name="value" required>
      </div>
      <button type="submit" class="btn-save">Save ${noun}</button>
    </form>`
}

function poolSection(base: string, pool: number | null): string {
  const remove = actionButton({
    url: `${base}/licensing/remove`,
    target: TARGET,
    label: "Remove",
    describedAs: "Remove the default pool size",
    confirm: "Remove the default pool size?",
    className: "btn-danger",
    fields: { kind: "pool" },
  })
  return `<h3>Default pool size</h3>
    <form hx-post="${base}/licensing/set" hx-target="${TARGET}" hx-swap="innerHTML">
      <input type="hidden" name="kind" value="pool">
      <div class="form-group">
        <label for="licensing-pool-value">People who can use the app at once, per organisation</label>
        <input type="text" id="licensing-pool-value" name="value" inputmode="numeric" value="${escapeHtml(pool)}" required>
      </div>
      <button type="submit" class="btn-save">Save pool size</button>
    </form>
    ${pool === null ? "" : remove}`
}

/** The tiers, permissions and default pool size an app declares. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await readAppLicensing(context.data.dbClient!, app.app_uuid)
  if (!result.success) return resultNegative(result.message, result.status)

  const base = apiBase(app.app_uuid)
  return htmlResponse(
    section(base, "tier", "Tiers", "tier", result.tiers) +
      section(base, "perm", "Permissions", "permission", result.perms) +
      (app.app_licensing_mode === "floating" ? poolSection(base, result.pool) : "")
  )
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
