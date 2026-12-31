import { appDetailsFields } from "../../src/utilities/admin-apps.js"
import { signedInPage } from "../../src/utilities/signed-in-page.js"
import { methodNotAllowed } from "../../src/utilities/responses.js"

/**
 * `/admin/apps` — the operator's directory of registered apps, with registration.
 * Results are added above earlier ones, so a second submission cannot erase a
 * secret that has not been copied yet.
 */
export const onRequestGet: Handler = async (context) =>
  signedInPage(
    context,
    "Apps",
    `<p><a href="/account">&larr; Back to account</a></p>
        <div hx-get="/api/admin/apps/list" hx-trigger="load, appsChanged from:body" hx-swap="innerHTML">
          <p>Loading apps...</p>
        </div>

        <h2>Register an app</h2>
        <form hx-post="/api/admin/apps/create" hx-target="#apps-message" hx-swap="afterbegin" hx-disable=".btn-safe">
          <div class="form-group">
            <label for="app-client-id">Client ID</label>
            <input type="text" id="app-client-id" name="client_id" minlength="3" maxlength="64" aria-describedby="app-client-id-hint" required>
            <small id="app-client-id-hint">Lowercase letters, numbers, dots, underscores and hyphens. It cannot be changed later.</small>
          </div>
          ${appDetailsFields()}
          <button type="submit" class="btn-safe">Register app</button>
        </form>
        <div id="apps-message" class="result-area"></div>`
  )

export const onRequest: Handler = async () => methodNotAllowed("GET")
