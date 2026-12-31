import { listTiers } from "../../../../../../src/app-tiers.js"
import { listPricing } from "../../../../../../src/billing.js"
import { describeBands } from "../../../../../../src/pricing.js"
import { actionButton, apiBase, loadApp } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

/** An app's prices, with a form to add or replace one. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const dbClient = context.data.dbClient!
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const tiers = await listTiers(dbClient, app.app_uuid)
  if (!tiers.success) return resultNegative(tiers.message, tiers.status)
  const prices = await listPricing(dbClient, app.app_uuid)
  if (!prices.success) return resultNegative(prices.message, prices.status)

  const base = apiBase(app.app_uuid)
  const target = "#app-pricing-message"
  const rows = prices.pricing
    .map(
      (price) => `<tr>
        <td>${escapeHtml(price.tier)}</td>
        <td>${escapeHtml(describeBands(price.price_bands, price.currency))}, every ${escapeHtml(price.billing_interval)}</td>
        <td><code>${escapeHtml(price.provider_price_id)}</code></td>
        <td>${actionButton({
          url: `${base}/pricing/remove`,
          target,
          label: "Remove",
          describedAs: `Remove the price for ${price.tier}`,
          confirm: `Remove the price for ${price.tier}?`,
          className: "btn-danger",
          fields: { tier: price.tier },
        })}</td>
      </tr>`
    )
    .join("")
  const table = rows
    ? `<table>
        <thead><tr>
          <th scope="col">Tier</th><th scope="col">Price</th><th scope="col">Stripe price ID</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`
    : "<p>No prices yet.</p>"
  if (tiers.tiers.length === 0) return htmlResponse(`${table}<p>Add a tier before setting a price.</p>`)

  const options = tiers.tiers.map(({ tier }) => `<option value="${escapeHtml(tier)}">${escapeHtml(tier)}</option>`).join("")
  return htmlResponse(`${table}
    <p>Saving a tier that already has a price replaces it. A price cannot be replaced while a subscription uses it.</p>
    <form hx-post="${base}/pricing/set" hx-target="${target}" hx-swap="innerHTML">
      <div class="form-group">
        <label for="pricing-tier">Tier</label>
        <select id="pricing-tier" name="tier">${options}</select>
      </div>
      <div class="form-group">
        <label for="pricing-id">Stripe price ID</label>
        <input type="text" id="pricing-id" name="provider_price_id" placeholder="price_…" required>
        <small>The amount, currency and billing period are read from Stripe.</small>
      </div>
      <button type="submit" class="btn-save">Save price</button>
    </form>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
