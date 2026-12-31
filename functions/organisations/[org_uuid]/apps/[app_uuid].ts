import { escapeHtml } from "../../../../src/utilities/escape.js"
import { orgAppPage } from "../../../../src/utilities/org-apps.js"
import { methodNotAllowed } from "../../../../src/utilities/responses.js"
import { signedInPage } from "../../../../src/utilities/signed-in-page.js"

/**
 * `/organisations/:org_uuid/apps/:app_uuid` — one app for one organisation: its
 * subscription, who has access, what is used and paid for, and the budget for
 * metered use. Each section reloads on the events that change it. Checkout
 * returns here with `?checkout=done` or `?checkout=canceled`.
 */
export const onRequestGet: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  const org_uuid = String(context.params.org_uuid)
  const api = escapeHtml(`/api${orgAppPage(org_uuid, String(context.params.app_uuid))}`)
  const billing = escapeHtml(`/organisations/${encodeURIComponent(org_uuid)}/billing`)
  const apps = escapeHtml(`/organisations/${encodeURIComponent(org_uuid)}/apps`)
  const checkout = new URL(context.request.url).searchParams.get("checkout")
  const status = checkout === "done" || checkout === "canceled" ? `status?checkout=${checkout}` : "status"
  return await signedInPage(
    context,
    "App access and billing",
    `<p><a href="${apps}">&larr; Back to apps</a> | <a href="${billing}">Billing</a></p>
        <div hx-get="${api}/${status}" hx-trigger="load, billingChanged from:body" hx-swap="innerHTML">
          <p>Loading subscription...</p>
        </div>
        <div id="app-status-message" class="result-area" role="status"></div>

        <h2>Access</h2>
        <div hx-get="${api}/access/list" hx-trigger="load, appAccessChanged from:body" hx-swap="innerHTML">
          <p>Loading access...</p>
        </div>
        <div id="app-access-message" class="result-area" role="status"></div>

        <h2>Use and cost</h2>
        <div hx-get="${api}/quantities/read" hx-trigger="load, appAccessChanged from:body, appQuantitiesChanged from:body, billingChanged from:body" hx-swap="innerHTML">
          <p>Loading use...</p>
        </div>
        <div id="app-quantities-message" class="result-area" role="status"></div>

        <div hx-get="${api}/budget/read" hx-trigger="load, appQuantitiesChanged from:body, billingChanged from:body" hx-swap="innerHTML"></div>
        <div id="app-budget-message" class="result-area" role="status"></div>`
  )
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
