// Shared pieces of the organisation app endpoints
// (functions/api/organisations/[org_uuid]/apps/): paths, auditing, background
// checks, and the wording more than one of them uses.

import { ENTITLED_STATUSES } from "../billing.js"
import { sendBudgetWarnings } from "../budgets.js"
import { emitFromContext } from "../hooks/dispatch.js"
import type { EventType } from "../hooks/events.js"
import { can } from "../permissions.js"
import { formatMoney } from "../pricing.js"
import { checkShortfalls } from "../shortfalls.js"
import { actionButton } from "./admin-apps.js"
import { escapeHtml } from "./escape.js"
import { withOwnConnection } from "./own-connection.js"
import { resultNegative } from "./responses.js"

type OrgAppContext = Parameters<Handler<"org_uuid" | "app_uuid">>[0]

export const orgAppPage = (org_uuid: string, app_uuid: string): string =>
  `/organisations/${encodeURIComponent(org_uuid)}/apps/${encodeURIComponent(app_uuid)}`

/** The organisation and active app in the path, with the base of its API paths. The app comes from the subtree's middleware. */
export function orgApp(context: OrgAppContext): { org_uuid: string; app: AppRow; api: string } {
  const org_uuid = String(context.params.org_uuid)
  const app = context.data.app!
  return { org_uuid, app, api: `/api${orgAppPage(org_uuid, app.app_uuid)}` }
}

/** The 403 for someone who cannot see the app pages, or null when they can. */
export function refuseReader(context: { data: RequestData }): Response | null {
  return can(context.data.orgRoles ?? [], "org:entitlements:read")
    ? null
    : resultNegative("You do not have permission to view this organisation's apps.", 403)
}

/** Records a change that has already been made, so a failure is logged and not shown. */
export async function auditOrgApp(context: OrgAppContext, event_type: EventType, event_metadata: Record<string, unknown>): Promise<void> {
  const { org_uuid, app } = orgApp(context)
  try {
    await emitFromContext(context, {
      event_type,
      target_org_uuid: org_uuid,
      target_app_uuid: app.app_uuid,
      target_label: app.app_name,
      event_metadata,
    })
  } catch (error) {
    console.error(`Could not audit ${event_type} for organisation ${org_uuid}, app ${app.app_uuid}:`, error)
  }
}

/** After the response, warns the organisation if a change left it under-licensed, or records that it no longer is. */
export function recheckLicences(context: OrgAppContext): void {
  const { org_uuid, app } = orgApp(context)
  const { env } = context
  context.waitUntil(
    withOwnConnection(env, "Under-licensed check", async (dbClient) => {
      await checkShortfalls(dbClient, env, app, org_uuid)
    })
  )
}

/** After the response, emails the organisation if its metered use has already reached a new budget. */
export function recheckBudget(context: OrgAppContext): void {
  const { org_uuid, app } = orgApp(context)
  const { env } = context
  context.waitUntil(
    withOwnConnection(env, "Budget check", async (dbClient) => {
      await sendBudgetWarnings(dbClient, env, app, org_uuid)
    })
  )
}

/** A date for people, in UTC, e.g. `31 Jan 2027`. */
export function formatDate(value: Date): string {
  return value.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
}

/** e.g. `$30.00 a month`. */
export const costPer = (cents: number, currency: string, interval: "month" | "year"): string =>
  `${formatMoney(cents, currency)} a ${interval}`

export const isLive = (subscription: SubscriptionRow | null): subscription is SubscriptionRow =>
  subscription !== null && ENTITLED_STATUSES.includes(subscription.status)

/** A subscription's status in words. */
export function describeSubscription(subscription: SubscriptionRow): string {
  const { status, cancel_at, canceled_at, trial_end, current_period_end } = subscription
  switch (status) {
    case "active":
      return cancel_at ? `Active until ${formatDate(cancel_at)}` : `Active, renews ${formatDate(current_period_end)}`
    case "trialing":
      return `Free trial until ${formatDate(trial_end ?? current_period_end)}${cancel_at ? ", then ends" : ""}`
    case "past_due":
      return "Payment overdue: nobody can use the app until the bill is paid"
    case "paused":
      return "Paused: nobody can use the app"
    case "incomplete":
      return "Payment was not completed"
    case "canceled":
      return canceled_at ? `Ended ${formatDate(canceled_at)}` : "Ended"
  }
}

/** A button to cancel at the end of the period, or nothing when there is nothing left to cancel. */
export function cancelButton(subscription: SubscriptionRow, app_name: string, target: string): string {
  if (subscription.status === "canceled" || subscription.status === "incomplete" || subscription.cancel_at) return ""
  const { org_uuid, subscription_uuid } = subscription
  return actionButton({
    url: `/api/organisations/${encodeURIComponent(org_uuid)}/billing/subscriptions/${encodeURIComponent(subscription_uuid)}/cancel`,
    target,
    label: "Cancel",
    describedAs: `Cancel the subscription to ${app_name}`,
    confirm: `Cancel the subscription to ${app_name}? Everyone keeps access until the end of the period already paid for.`,
    className: "btn-danger",
  })
}

/**
 * Shows what something will cost, with a button that sends the same request
 * again carrying the price shown. The endpoint acts only when that price is
 * still right. `lines` and `fields` are escaped here.
 */
export function confirmPrice(opts: {
  url: string
  target: string
  lines: string[]
  cents: number
  label: string
  fields: Record<string, string>
}): string {
  const inputs = Object.entries({ ...opts.fields, confirm_cents: String(opts.cents) })
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("")
  return `${opts.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("")}
    <form hx-post="${escapeHtml(opts.url)}" hx-target="${escapeHtml(opts.target)}" hx-swap="innerHTML">
      ${inputs}<button type="submit" class="btn-save">${escapeHtml(opts.label)}</button>
    </form>`
}
