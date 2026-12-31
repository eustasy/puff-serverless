import { apiBase } from "../../../src/utilities/admin-apps.js"
import { signedInPage } from "../../../src/utilities/signed-in-page.js"
import { methodNotAllowed } from "../../../src/utilities/responses.js"

/**
 * `/admin/apps/:app_uuid` — one app's details, secrets, licensing, pricing and
 * metered charges.
 * Each section is a fragment that reloads on its own event. A new secret is
 * added to its own area, so neither a refresh nor a row action can erase it.
 */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const base = apiBase(String(context.params.app_uuid))
  return await signedInPage(
    context,
    "Manage app",
    `<p><a href="/admin/apps">&larr; Back to apps</a></p>
        <div hx-get="${base}/read" hx-trigger="load, appChanged from:body" hx-swap="innerHTML">
          <p>Loading details...</p>
        </div>
        <div id="app-details-message" class="result-area"></div>

        <h2>Secrets</h2>
        <div hx-get="${base}/secrets/list" hx-trigger="load, appSecretsChanged from:body" hx-swap="innerHTML">
          <p>Loading secrets...</p>
        </div>
        <form hx-post="${base}/secrets/create" hx-target="#app-new-secret" hx-swap="afterbegin" hx-disable=".btn-safe">
          <div class="form-group">
            <label for="app-secret-name">New secret name</label>
            <input type="text" id="app-secret-name" name="secret_name" maxlength="100" required>
          </div>
          <button type="submit" class="btn-safe">Add secret</button>
        </form>
        <div id="app-new-secret" class="result-area"></div>
        <div id="app-secrets-message" class="result-area"></div>

        <h2>Licensing</h2>
        <div hx-get="${base}/licensing/read" hx-trigger="load, appLicensingChanged from:body, appChanged from:body" hx-swap="innerHTML">
          <p>Loading licensing...</p>
        </div>
        <div id="app-licensing-message" class="result-area"></div>

        <h2>Pricing</h2>
        <div hx-get="${base}/pricing/list" hx-trigger="load, appPricingChanged from:body, appLicensingChanged from:body" hx-swap="innerHTML">
          <p>Loading prices...</p>
        </div>
        <div id="app-pricing-message" class="result-area"></div>

        <h2>Metered charges</h2>
        <div hx-get="${base}/meters/list" hx-trigger="load, appMetersChanged from:body, appPricingChanged from:body" hx-swap="innerHTML">
          <p>Loading metered charges...</p>
        </div>
        <div id="app-meters-message" class="result-area"></div>`
  )
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
