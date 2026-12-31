import { listTiers, TIER_KINDS } from "../../../../../../src/app-tiers.js"
import { listAppPermissions } from "../../../../../../src/apps.js"
import { actionButton, apiBase, loadApp, TIER_KIND_LABELS } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

const TARGET = "#app-licensing-message"

function removeButton(base: string, kind: "tier" | "perm", noun: string, name: string): string {
  return actionButton({
    url: `${base}/licensing/remove`,
    target: TARGET,
    label: "Remove",
    describedAs: `Remove the ${noun} ${name}`,
    confirm: `Remove the ${noun} ${name}?`,
    className: "btn-danger",
    fields: { kind, name },
  })
}

function table(columns: string[], rows: string[][], empty: string): string {
  if (rows.length === 0) return `<p>${empty}</p>`
  return `<table>
      <thead><tr>${columns.map((column) => `<th scope="col">${column}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody>
    </table>`
}

function nameAndLabelFields(kind: "tier" | "perm"): string {
  return `<input type="hidden" name="kind" value="${kind}">
      <div class="form-group">
        <label for="licensing-${kind}-name">Name</label>
        <input type="text" id="licensing-${kind}-name" name="name" maxlength="64" required>
      </div>
      <div class="form-group">
        <label for="licensing-${kind}-value">Label</label>
        <input type="text" id="licensing-${kind}-value" name="value" required>
      </div>`
}

function tierSection(base: string, tiers: AppTierRow[]): string {
  const rows = tiers.map((tier) => [
    `<code>${escapeHtml(tier.tier)}</code>`,
    escapeHtml(tier.label),
    tier.kind === "floating" ? `${TIER_KIND_LABELS.floating}, ${escapeHtml(tier.default_pool)} to start` : TIER_KIND_LABELS[tier.kind],
    removeButton(base, "tier", "tier", tier.tier),
  ])
  const options = TIER_KINDS.map((kind) => `<option value="${kind}">${TIER_KIND_LABELS[kind]}</option>`).join("")
  return `<h3>Tiers</h3>
    ${table(["Name", "Label", "Kind", "Actions"], rows, "No tiers yet.")}
    <form hx-post="${base}/licensing/set" hx-target="${TARGET}" hx-swap="innerHTML">
      ${nameAndLabelFields("tier")}
      <div class="form-group">
        <label for="licensing-tier-kind">Kind</label>
        <select id="licensing-tier-kind" name="tier_kind">${options}</select>
        <small>Named seats count each person who uses the app in a month. Floating counts people using it at the same time.</small>
      </div>
      <div class="form-group">
        <label for="licensing-tier-pool">Starting pool size (floating only)</label>
        <input type="text" id="licensing-tier-pool" name="default_pool" inputmode="numeric">
      </div>
      <button type="submit" class="btn-save">Save tier</button>
    </form>`
}

function permissionSection(base: string, perms: { name: string; label: string }[]): string {
  const rows = perms.map((perm) => [
    `<code>${escapeHtml(perm.name)}</code>`,
    escapeHtml(perm.label),
    removeButton(base, "perm", "permission", perm.name),
  ])
  return `<h3>Permissions</h3>
    ${table(["Name", "Label", "Actions"], rows, "No permissions yet.")}
    <form hx-post="${base}/licensing/set" hx-target="${TARGET}" hx-swap="innerHTML">
      ${nameAndLabelFields("perm")}
      <button type="submit" class="btn-save">Save permission</button>
    </form>`
}

/** The tiers an app sells and the permissions it declares. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const dbClient = context.data.dbClient!
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const tiers = await listTiers(dbClient, app.app_uuid)
  if (!tiers.success) return resultNegative(tiers.message, tiers.status)
  const perms = await listAppPermissions(dbClient, app.app_uuid)
  if (!perms.success) return resultNegative(perms.message, perms.status)

  const base = apiBase(app.app_uuid)
  return htmlResponse(tierSection(base, tiers.tiers) + permissionSection(base, perms.perms))
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
