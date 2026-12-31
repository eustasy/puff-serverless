import { getSubscriptionForApp } from "../../../../../../src/billing.js"
import { can } from "../../../../../../src/permissions.js"
import { parseWholeNumber } from "../../../../../../src/utilities/app-validation.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { cancelButton, describeSubscription, isLive, orgApp, refuseReader } from "../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

// Every 5 seconds for 2 minutes.
const MAX_ATTEMPTS = 24

/**
 * The state of this organisation's subscription. After checkout
 * (`?checkout=done`) it asks again until the provider's webhook has arrived,
 * then refreshes the rest of the page.
 */
export const onRequestGet: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  const refused = refuseReader(context)
  if (refused) return refused
  const { org_uuid, app, api } = orgApp(context)
  const { searchParams } = new URL(context.request.url)
  const checkout = searchParams.get("checkout")
  const attempt = parseWholeNumber(searchParams.get("attempt") ?? "", 0) ?? 0

  const result = await getSubscriptionForApp(context.data.dbClient!, org_uuid, app.app_uuid)
  if (!result.success) return resultNegative(result.message, result.status)
  const { subscription } = result

  const heading = `<h2>${escapeHtml(app.app_name)}</h2>`
  if (checkout === "done" && !isLive(subscription)) {
    if (attempt >= MAX_ATTEMPTS) {
      return htmlResponse(`${heading}<p>Your payment has not been confirmed yet. Reload this page in a few minutes.</p>`)
    }
    const next = escapeHtml(`${api}/status?checkout=done&attempt=${attempt + 1}`)
    return htmlResponse(
      `<div hx-get="${next}" hx-trigger="load delay:5s" hx-target="this" hx-swap="outerHTML">${heading}<p>Your payment is being confirmed. Nobody has access until it is.</p></div>`
    )
  }

  const notice = checkout === "canceled" && !isLive(subscription) ? "<p>You left checkout, so nothing was charged.</p>" : ""
  if (!subscription) return htmlResponse(`${heading}${notice}<p>Not subscribed.</p>`)
  const cancel = can(context.data.orgRoles ?? [], "org:billing:write")
    ? cancelButton(subscription, app.app_name, "#app-status-message")
    : ""
  const headers: Record<string, string> = attempt > 0 ? { "HX-Trigger": "billingChanged" } : {}
  return htmlResponse(`${heading}${notice}<p>${escapeHtml(describeSubscription(subscription))}</p>${cancel}`, 200, headers)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
