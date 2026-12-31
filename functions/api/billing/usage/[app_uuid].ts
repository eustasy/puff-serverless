// Usage ingest endpoint for `usage`-mode apps. Apps POST metered events here,
// authenticated by their OAuth app credentials (HTTP Basic, same as
// /oauth/token) — NOT by a user session. The authenticated app may only report
// usage for itself (path `[app_uuid]` must match the credentialed app) and only
// for an org it has a subscription with. Idempotency is enforced downstream by
// the unique `(app_uuid, idempotency_key)` constraint, so retries are safe.
//
// The reply says where the organisation stands on that metric, and GET asks the
// same without reporting anything. The app is expected to stop when `blocked`;
// Puff keeps recording, so the figures stay true.
//
// JSON in / JSON out (machine endpoint):
//   GET  ?org_uuid=&metric=
//     200  { metric, state, reason, used, remaining }
//   POST { org_uuid, user_uuid?, metric, quantity, occurred_at, idempotency_key }
//     200  { recorded: true, event_uuid, metric, state, reason, used, remaining }
//          without the last five when the app has no charge for the metric, or
//          they could not be worked out
//   4xx  { error: "..." }

import { parseBasicAuth } from "../../../../src/utilities/oauth-token.js"
import { verifyAppCredentials } from "../../../../src/apps.js"
import { getSubscriptionForApp } from "../../../../src/billing.js"
import { sendBudgetWarnings, usageState, type UsageState } from "../../../../src/budgets.js"
import { withOwnConnection } from "../../../../src/utilities/own-connection.js"
import { recordUsageEvent } from "../../../../src/usage.js"
import { emitFromContext } from "../../../../src/hooks/dispatch.js"
import { EVENTS } from "../../../../src/hooks/events.js"

function json(body: unknown, status: number, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

/** The app whose credentials (HTTP Basic) were sent, which may only ask about itself. */
async function authenticate(context: Parameters<Handler<"app_uuid">>[0]): Promise<AppRow | Response> {
  const refused = (error: string) => json({ error }, 401, { "WWW-Authenticate": 'Basic realm="billing"' })
  const basic = parseBasicAuth(context.request.headers.get("Authorization"))
  if (!basic) return refused("client credentials required")
  const creds = await verifyAppCredentials(context.data.dbClient!, basic.client_id, basic.client_secret)
  if (creds.error || !creds.success || !creds.verified || !creds.app) return refused("invalid client credentials")
  if (creds.app.app_uuid !== String(context.params.app_uuid)) return json({ error: "credentials do not match this app" }, 403)
  return creds.app
}

const stateFields = ({ metric, state, reason, used, remaining }: UsageState): UsageState => ({ metric, state, reason, used, remaining })

export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const app = await authenticate(context)
  if (app instanceof Response) return app
  const { searchParams } = new URL(context.request.url)
  const org_uuid = searchParams.get("org_uuid")
  const metric = searchParams.get("metric")
  if (!org_uuid) return json({ error: "org_uuid is required" }, 400)
  if (!metric) return json({ error: "metric is required" }, 400)
  const result = await usageState(context.data.dbClient!, app, org_uuid, metric)
  return result.success ? json(stateFields(result), 200) : json({ error: result.message }, result.status)
}

export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const dbClient = context.data.dbClient!
  const app = await authenticate(context)
  if (app instanceof Response) return app
  const { app_uuid } = app

  // --- Parse + validate body ---
  let body: Record<string, unknown>
  try {
    body = (await context.request.json()) as Record<string, unknown>
  } catch {
    return json({ error: "invalid JSON body" }, 400)
  }

  const org_uuid = typeof body.org_uuid === "string" ? body.org_uuid : ""
  const metric = typeof body.metric === "string" ? body.metric : ""
  const idempotency_key = typeof body.idempotency_key === "string" ? body.idempotency_key : ""
  const quantity = typeof body.quantity === "number" ? body.quantity : Number(body.quantity)
  const occurred_at = typeof body.occurred_at === "string" ? body.occurred_at : ""
  const user_uuid = typeof body.user_uuid === "string" ? body.user_uuid : null

  if (!org_uuid) return json({ error: "org_uuid is required" }, 400)
  if (!metric) return json({ error: "metric is required" }, 400)
  if (!idempotency_key) return json({ error: "idempotency_key is required" }, 400)
  if (!occurred_at) return json({ error: "occurred_at is required" }, 400)

  // --- The org must have a subscription for this app ---
  const sub = await getSubscriptionForApp(dbClient, org_uuid, app_uuid)
  if (sub.error) {
    return json({ error: "could not verify subscription" }, 500)
  }
  if (!sub.success || !sub.subscription) {
    return json({ error: "no subscription for this org and app" }, 403)
  }

  // --- Record (idempotent on (app_uuid, idempotency_key)) ---
  const result = await recordUsageEvent(dbClient, {
    app_uuid,
    org_uuid,
    user_uuid,
    metric,
    quantity,
    occurred_at,
    idempotency_key,
  })
  if (result.error) {
    return json({ error: "could not record usage event" }, 500)
  }
  if (!result.success) {
    return json({ error: result.message }, result.status)
  }

  await emitFromContext(context, {
    event_type: EVENTS.BILLING_USAGE_RECORDED,
    actor_user_uuid: null,
    target_org_uuid: org_uuid,
    target_app_uuid: app_uuid,
    event_metadata: { metric, idempotency_key },
  })

  const recorded = { recorded: true, event_uuid: result.event_uuid }
  const standing = await usageState(dbClient, app, org_uuid, metric)
  // The report is stored either way, so a failure here must not make the app send it again.
  if (!standing.success) return json(recorded, result.status)
  if (standing.reason === "budget") {
    const { env } = context
    context.waitUntil(
      withOwnConnection(env, "Budget check", async (ownClient) => {
        await sendBudgetWarnings(ownClient, env, app, org_uuid)
      })
    )
  }
  return json({ ...recorded, ...stateFields(standing) }, result.status)
}

export const onRequest: Handler = async () =>
  new Response(JSON.stringify({ error: "method not allowed" }), {
    status: 405,
    headers: { "Content-Type": "application/json", "Allow": "GET, POST" },
  })
