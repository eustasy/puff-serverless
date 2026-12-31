import { listSubscriptions } from "../../../../../src/billing.js"
import { can } from "../../../../../src/permissions.js"
import { listShortfalls } from "../../../../../src/shortfalls.js"
import { escapeHtml } from "../../../../../src/utilities/escape.js"
import { cancelButton, describeSubscription, orgAppPage } from "../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../src/utilities/responses.js"

/**
 * Returns an HTML fragment summarising all subscriptions for this organisation:
 * one row per subscription showing the app, what is accepted on each tier and any
 * shortfall, and its status. Disabled apps are included, so they can be cancelled.
 */
export const onRequestGet: Handler<"org_uuid"> = async (context) => {
  const orgRoles = context.data.orgRoles ?? []
  if (!can(orgRoles, "org:billing:read")) {
    return resultNegative("You do not have permission to view billing.", 403)
  }

  const dbClient = context.data.dbClient!
  const org_uuid = String(context.params.org_uuid)

  const result = await listSubscriptions(dbClient, org_uuid)
  if (result.error) {
    return resultNegative("Could not load subscriptions.", 500)
  }
  if (!result.success) {
    return resultNegative(result.message, result.status)
  }

  const { subscriptions } = result

  if (subscriptions.length === 0) {
    return htmlResponse(`<p class="result-neutral">No subscriptions found for this organisation.</p>`)
  }

  const pays = can(orgRoles, "org:billing:write")
  const rows: string[] = []
  for (const sub of subscriptions) {
    const over = await listShortfalls(dbClient, sub.app_uuid, org_uuid)
    if (!over.success) return resultNegative(over.message, over.status)
    const warnings = over.shortfalls.map((row) => `${row.over} over on ${row.label}`).join(", ")
    rows.push(`<tr>
          <td><a href="${escapeHtml(orgAppPage(org_uuid, sub.app_uuid))}">${escapeHtml(sub.app_name)}</a></td>
          <td>${escapeHtml(sub.lines)}${warnings ? `<br><strong>${escapeHtml(warnings)}</strong>` : ""}</td>
          <td>${escapeHtml(describeSubscription(sub))}</td>
          ${pays ? `<td>${cancelButton(sub, sub.app_name, "#billing-message-area")}</td>` : ""}
        </tr>`)
  }

  return htmlResponse(
    `<table class="billing-summary">
      <thead>
        <tr>
          <th scope="col">App</th>
          <th scope="col">Tiers</th>
          <th scope="col">Status</th>
          ${pays ? '<th scope="col">Actions</th>' : ""}
        </tr>
      </thead>
      <tbody>${rows.join("")}</tbody>
    </table>`
  )
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
