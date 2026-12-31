import { getCookie } from "./headers.js"
import { setNextCookie } from "./next.js"

/**
 * Renders the shell of a page for signed-in people. Presence-only auth: with no
 * `session_token` cookie the visitor is sent to `/login` and returned here
 * afterwards. The shell holds no data; permissions are checked by the
 * `/api/*` fragments it loads. Sent with `no-store` because a new client
 * secret may be displayed on an operator page. `main` must already be safe HTML.
 */
export async function signedInPage(context: { request: Request; env: Env }, title: string, main: string): Promise<Response> {
  const sessionToken = await getCookie(context.request.headers.get("Cookie"), "session_token")
  if (!sessionToken) {
    const headers = new Headers({ Location: "/login" })
    headers.append("Set-Cookie", setNextCookie(context.env, new URL(context.request.url).pathname))
    return new Response(null, { status: 302, headers })
  }

  const body = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <link rel="stylesheet" href="/assets/main.css" />
    <script src="/assets/htmx_4.0.0.min.js"></script>
  </head>
  <body>
    <div class="container wide">
      <header><h1>${title}</h1></header>
      <main>
${main}
      </main>
    </div>
  </body>
</html>`
  return new Response(body, { status: 200, headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } })
}
