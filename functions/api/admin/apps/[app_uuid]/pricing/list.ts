import { listAppTiers } from "../../../../../../src/apps.js"
import { listPricing } from "../../../../../../src/billing.js"
import { actionButton, apiBase, loadApp } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

/** An app's prices, with a form to add or replace one. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const dbClient = context.data.dbClient!
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const tiers = await listAppTiers(dbClient, app.app_uuid)
  if (!tiers.success) return resultNegative(tiers.message, tiers.status)
  const prices = await listPricing(dbClient, app.app_uuid)
  if (!prices.success) return resultNegative(prices.message, prices.status)

  const base = apiBase(app.app_uuid)
  const target = "#app-pricing-message"
  const rows = prices.pricing
    .map(
      (price) => `<tr>
        <td>${escapeHtml(price.tier)}</td>
        <td>${(Number(price.price_cents) / 100).toFixed(2)} ${escapeHtml(price.currency)} / ${escapeHtml(price.billing_interval)}</td>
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

  const options = tiers.tiers.map(({ name }) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("")
  return htmlResponse(`${table}
    <p>Saving a tier that already has a price replaces it. Existing subscriptions keep their current Stripe price.</p>
    <form hx-post="${base}/pricing/set" hx-target="${target}" hx-swap="innerHTML">
      <div class="form-group">
        <label for="pricing-tier">Tier</label>
        <select id="pricing-tier" name="tier">${options}</select>
      </div>
      <div class="form-group">
        <label for="pricing-cents">Price in cents</label>
        <input type="text" id="pricing-cents" name="price_cents" inputmode="numeric" placeholder="3000" required>
      </div>
      <div class="form-group">
        <label for="pricing-currency">Currency</label>
        <input type="text" id="pricing-currency" name="currency" maxlength="3" placeholder="usd" required>
      </div>
      <div class="form-group">
        <label for="pricing-interval">Billed every</label>
        <select id="pricing-interval" name="billing_interval"><option value="month">month</option><option value="year">year</option></select>
      </div>
      <div class="form-group">
        <label for="pricing-id">Stripe price ID</label>
        <input type="text" id="pricing-id" name="provider_price_id" placeholder="price_…" required>
      </div>
      <button type="submit" class="btn-save">Save price</button>
    </form>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
