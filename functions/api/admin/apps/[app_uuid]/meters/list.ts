import { listPricing } from "../../../../../../src/billing.js"
import { describeMeter, formatQuantity, listMeters } from "../../../../../../src/metering.js"
import { actionButton, apiBase, loadApp } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

function textField(id: string, name: string, label: string, opts: { hint?: string; numeric?: boolean; optional?: boolean } = {}): string {
  return `<div class="form-group">
        <label for="${id}">${label}</label>
        <input type="text" id="${id}" name="${name}"${opts.numeric ? ' inputmode="decimal"' : ""}${opts.optional ? "" : " required"}>
        ${opts.hint ? `<small>${opts.hint}</small>` : ""}
      </div>`
}

/** An app's metered charges, with a form to add or replace one. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const dbClient = context.data.dbClient!
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const meters = await listMeters(dbClient, app.app_uuid)
  if (!meters.success) return resultNegative(meters.message, meters.status)
  const prices = await listPricing(dbClient, app.app_uuid)
  if (!prices.success) return resultNegative(prices.message, prices.status)
  const currency = prices.pricing[0]?.currency

  const base = apiBase(app.app_uuid)
  const target = "#app-meters-message"
  const rows = meters.meters
    .map(
      (meter) => `<tr>
        <td>${escapeHtml(meter.label)}</td>
        <td><code>${escapeHtml(meter.metric)}</code></td>
        <td>${meter.meter_type === "level" ? "Level" : "Total"}</td>
        <td>${currency ? escapeHtml(describeMeter(meter, currency)) : "No currency until a tier has a price"}</td>
        <td>${meter.trial_allowance === null ? "Not set" : escapeHtml(`${formatQuantity(meter.trial_allowance)} ${meter.unit}`)}</td>
        <td>${actionButton({
          url: `${base}/meters/remove`,
          target,
          label: "Remove",
          describedAs: `Remove the charge for ${meter.label}`,
          confirm: `Remove the charge for ${meter.label}? Use not charged for yet will never be charged.`,
          className: "btn-danger",
          fields: { metric: meter.metric },
        })}</td>
      </tr>`
    )
    .join("")
  const table = rows
    ? `<table>
        <thead><tr>
          <th scope="col">Label</th><th scope="col">Metric</th><th scope="col">Type</th><th scope="col">Price</th>
          <th scope="col">Trial allowance</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`
    : "<p>No metered charges.</p>"
  if (!currency) return htmlResponse(`${table}<p>Set a price for a tier before adding a metered charge.</p>`)

  return htmlResponse(`${table}
    <p>Saving a metric that is already listed replaces it. A new price applies to every month not yet charged.</p>
    <form hx-post="${base}/meters/set" hx-target="${target}" hx-swap="innerHTML">
      ${textField("meter-metric", "metric", "Metric", { hint: "The name the app reports, such as storage_gb." })}
      ${textField("meter-label", "label", "Label", { hint: "Shown to customers, such as Storage." })}
      ${textField("meter-unit", "unit", "Unit", { hint: "Such as GB." })}
      <div class="form-group">
        <label for="meter-type">Type</label>
        <select id="meter-type" name="meter_type">
          <option value="total">Total: everything reported in the month, such as API calls</option>
          <option value="level">Level: the month's daily average, such as storage</option>
        </select>
      </div>
      ${textField("meter-unit-cents", "unit_cents", `Price per unit, in cents (${escapeHtml(currency.toUpperCase())})`, { numeric: true })}
      ${textField("meter-block-size", "block_size", "Units in a block (blank for no blocks)", { numeric: true, optional: true })}
      ${textField("meter-block-cents", "block_cents", "Price per block, in cents", { numeric: true, optional: true })}
      ${textField("meter-trial", "trial_allowance", "Units a free trial may use", {
        numeric: true,
        optional: true,
        hint: "Needed before an app with a free trial can be sold.",
      })}
      <button type="submit" class="btn-save">Save metered charge</button>
    </form>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
