import { listTierPrices } from "../../../../../src/app-tiers.js"
import { listApps } from "../../../../../src/apps.js"
import { listSubscriptions } from "../../../../../src/billing.js"
import { describeBands } from "../../../../../src/pricing.js"
import { escapeHtml } from "../../../../../src/utilities/escape.js"
import { describeSubscription, orgAppPage, refuseReader } from "../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../src/utilities/responses.js"

/** Every active app, with its prices and whether this organisation has it. */
export const onRequestGet: Handler<"org_uuid"> = async (context) => {
  const refused = refuseReader(context)
  if (refused) return refused
  const dbClient = context.data.dbClient!
  const org_uuid = String(context.params.org_uuid)
  const apps = await listApps(dbClient)
  if (!apps.success) return resultNegative(apps.message, apps.status)
  const prices = await listTierPrices(dbClient)
  if (!prices.success) return resultNegative(prices.message, prices.status)
  const subscriptions = await listSubscriptions(dbClient, org_uuid)
  if (!subscriptions.success) return resultNegative(subscriptions.message, subscriptions.status)

  const active = apps.apps.filter((app) => app.app_active)
  if (active.length === 0) return htmlResponse("<p>No apps are available yet.</p>")
  const rows = active
    .map((app) => {
      const name = escapeHtml(app.app_name)
      if (app.app_free) return `<tr><td>${name}</td><td>Free: anyone can sign in</td><td>No subscription needed</td></tr>`
      const tiers = prices.tiers
        .filter((tier) => tier.app_uuid === app.app_uuid && tier.price_bands !== null)
        .map((tier) => `${tier.label}: ${describeBands(tier.price_bands!, tier.currency!)} a ${tier.billing_interval}`)
      const subscription = subscriptions.subscriptions.find((row) => row.app_uuid === app.app_uuid)
      return `<tr>
        <td><a href="${escapeHtml(orgAppPage(org_uuid, app.app_uuid))}">${name}</a></td>
        <td>${tiers.length > 0 ? tiers.map(escapeHtml).join("<br>") : "Not available to buy"}</td>
        <td>${subscription ? escapeHtml(describeSubscription(subscription)) : "Not subscribed"}</td>
      </tr>`
    })
    .join("")
  return htmlResponse(`<table>
      <thead><tr><th scope="col">App</th><th scope="col">Price</th><th scope="col">Status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
