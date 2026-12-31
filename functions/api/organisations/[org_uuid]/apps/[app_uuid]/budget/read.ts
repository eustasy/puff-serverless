import { budgetFor, projectedCost, usageState } from "../../../../../../../src/budgets.js"
import { appCurrency, formatQuantity, listMeters } from "../../../../../../../src/metering.js"
import { can } from "../../../../../../../src/permissions.js"
import { formatMoney, moneyInput } from "../../../../../../../src/pricing.js"
import { monthOf } from "../../../../../../../src/seats.js"
import { dbError } from "../../../../../../../src/utilities/db-error.js"
import { escapeHtml } from "../../../../../../../src/utilities/escape.js"
import { orgApp, refuseReader } from "../../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../../src/utilities/responses.js"

/** The monthly budget for metered use, and how close it is. Empty for an app with no metered charges. */
export const onRequestGet: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  const refused = refuseReader(context)
  if (refused) return refused
  const dbClient = context.data.dbClient!
  const { org_uuid, app, api } = orgApp(context)
  const now = new Date()
  const meters = await listMeters(dbClient, app.app_uuid)
  if (!meters.success) return resultNegative(meters.message, meters.status)
  if (meters.meters.length === 0) return htmlResponse("")

  let currency: string | null
  try {
    currency = await appCurrency(dbClient, app.app_uuid)
  } catch (error) {
    const failed = dbError("budget/read", "Could not read the budget.", error)
    return resultNegative(failed.message, failed.status)
  }
  if (!currency) return htmlResponse("")
  const found = await budgetFor(dbClient, org_uuid, app.app_uuid, monthOf(now))
  if (!found.success) return resultNegative(found.message, found.status)
  const projected = await projectedCost(dbClient, app, org_uuid, now)
  if (!projected.success) return resultNegative(projected.message, projected.status)
  const warn = found.budget?.warn_cents ?? null
  const limit = found.budget?.limit_cents ?? null

  const notices: string[] = []
  for (const meter of meters.meters) {
    const result = await usageState(dbClient, app, org_uuid, meter.metric, now)
    if (!result.success) return resultNegative(result.message, result.status)
    const used = `${formatQuantity(result.used)} ${meter.unit}`
    if (result.reason === "trial") notices.push(`${meter.label}: the free trial's allowance is used up (${used}).`)
    else if (result.state === "blocked" && result.reason === "budget") {
      notices.push(`${meter.label}: this month's limit has been reached (${used}). The app has been told to stop adding more.`)
    }
  }
  if (notices.length === 0 && warn !== null && projected.cents >= warn) notices.push("This month's warning amount has been reached.")

  const summary = `<h2>Budget for metered use</h2>${notices.map((notice) => `<p><strong>${escapeHtml(notice)}</strong></p>`).join("")}
    <p>Metered use is due to cost ${escapeHtml(formatMoney(projected.cents, currency))} this month if nothing changes.</p>`
  const amount = (cents: number | null) => (cents === null ? "not set" : escapeHtml(formatMoney(cents, currency)))
  if (!can(context.data.orgRoles ?? [], "org:billing:write")) {
    return htmlResponse(`${summary}<p>Warning: ${amount(warn)}. Limit: ${amount(limit)}.</p>`)
  }
  const value = (cents: number | null) => (cents === null ? "" : moneyInput(cents, currency))
  const unit = escapeHtml(currency.toUpperCase())
  return htmlResponse(`${summary}
    <form hx-post="${escapeHtml(api)}/budget/set" hx-target="#app-budget-message" hx-swap="innerHTML">
      <div class="form-group">
        <label for="budget-warn">Email us when a month's metered use is due to cost (${unit})</label>
        <input type="text" id="budget-warn" name="warn" inputmode="decimal" value="${value(warn)}">
      </div>
      <div class="form-group">
        <label for="budget-limit">Never charge more than this for a month's metered use (${unit})</label>
        <input type="text" id="budget-limit" name="limit" inputmode="decimal" value="${value(limit)}">
        <small>The app is told to stop adding more at the limit. Nobody loses access. Leave either blank for none.</small>
      </div>
      <button type="submit" class="btn-save">Save budget</button>
    </form>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
