import { escapeHtml } from "../../../src/utilities/escape.js"
import { methodNotAllowed } from "../../../src/utilities/responses.js"
import { signedInPage } from "../../../src/utilities/signed-in-page.js"

/** `/organisations/:org_uuid/apps` — the apps an organisation can use or buy. */
export const onRequestGet: Handler<"org_uuid"> = async (context) => {
  const path = escapeHtml(`/organisations/${encodeURIComponent(String(context.params.org_uuid))}`)
  return await signedInPage(
    context,
    "Apps",
    `<p><a href="${path}">&larr; Back to organisation</a></p>
        <div hx-get="/api${path}/apps/list" hx-trigger="load" hx-swap="innerHTML">
          <p>Loading apps...</p>
        </div>`
  )
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
