import { describe, it, expect, vi, beforeEach } from "vitest"
import { fakeContext, type FakeContext } from "../helpers/fake-context.js"
import { FakeDb } from "../helpers/fake-db.js"
import { fakeEnv } from "../helpers/fake-env.js"

const mocks = vi.hoisted(() => ({ emitFromContext: vi.fn(), getPrice: vi.fn() }))
vi.mock("../../src/hooks/dispatch.js", () => ({ emitFromContext: mocks.emitFromContext }))
vi.mock("../../src/billing-stripe.js", () => ({
  createStripeProvider: (env: Env) => {
    if (!env.STRIPE_SECRET_KEY) throw new Error("not configured")
    return { getPrice: mocks.getPrice }
  },
}))

const { policyFor } = await import("../../functions/api/_middleware.js")
const list = await import("../../functions/api/admin/apps/list.js")
const create = await import("../../functions/api/admin/apps/create.js")
const read = await import("../../functions/api/admin/apps/[app_uuid]/read.js")
const update = await import("../../functions/api/admin/apps/[app_uuid]/update.js")
const enable = await import("../../functions/api/admin/apps/[app_uuid]/enable.js")
const disable = await import("../../functions/api/admin/apps/[app_uuid]/disable.js")
const secretsList = await import("../../functions/api/admin/apps/[app_uuid]/secrets/list.js")
const secretsCreate = await import("../../functions/api/admin/apps/[app_uuid]/secrets/create.js")
const secretsExpire = await import("../../functions/api/admin/apps/[app_uuid]/secrets/expire.js")
const secretsRevoke = await import("../../functions/api/admin/apps/[app_uuid]/secrets/revoke.js")
const metersList = await import("../../functions/api/admin/apps/[app_uuid]/meters/list.js")
const metersSet = await import("../../functions/api/admin/apps/[app_uuid]/meters/set.js")
const metersRemove = await import("../../functions/api/admin/apps/[app_uuid]/meters/remove.js")
const licensingRead = await import("../../functions/api/admin/apps/[app_uuid]/licensing/read.js")
const licensingSet = await import("../../functions/api/admin/apps/[app_uuid]/licensing/set.js")
const licensingRemove = await import("../../functions/api/admin/apps/[app_uuid]/licensing/remove.js")
const pricingList = await import("../../functions/api/admin/apps/[app_uuid]/pricing/list.js")
const pricingSet = await import("../../functions/api/admin/apps/[app_uuid]/pricing/set.js")
const pricingRemove = await import("../../functions/api/admin/apps/[app_uuid]/pricing/remove.js")

const app: AppRow = {
  app_uuid: "a1",
  app_name: "My App",
  client_id: "my-app",
  redirect_uris: ["https://a.example/cb"],
  app_active: true,
  app_free: true,
  app_default_trial_days: null,
  app_created_at: new Date("2026-05-01T00:00:00Z"),
}
const details = { name: "My App", redirect_uris: "https://a.example/cb", licensing: "free", trial_days: "" }

const secret = (over: Partial<AppSecretRow> = {}): AppSecretRow => ({
  app_secret_uuid: "s1",
  app_uuid: "a1",
  secret_name: "Original",
  secret_created_at: new Date("2026-05-01T00:00:00Z"),
  secret_last_used: null,
  secret_expires_at: null,
  ...over,
})

type AnyHandler = (context: never) => Response | Promise<Response>

const run = async (handler: unknown, db: FakeDb, form?: Record<string, string>, env: Env = fakeEnv({ STRIPE_SECRET_KEY: "sk_test" })) => {
  const context: FakeContext = fakeContext({
    env,
    data: { dbClient: db.client, user_uuid: "op1" },
    params: { app_uuid: "a1" },
    request: new Request("https://puff.example/x", form ? { method: "POST", body: new URLSearchParams(form) } : {}),
  })
  const response = await (handler as AnyHandler)(context as never)
  return { response, status: response.status, body: await response.text() }
}

const bands = [{ up_to: null, unit_cents: "3000", flat_cents: "0" }]
const price = {
  tier: "pro",
  price_cents: "3000",
  currency: "usd",
  billing_interval: "month",
  provider_price_id: "price_1",
  price_bands: bands,
}
const priceForm = { tier: "pro", provider_price_id: "price_1" }
const meterForm = {
  metric: "storage_gb",
  label: "Storage",
  unit: "GB",
  meter_type: "level",
  unit_cents: "20",
  block_size: "1000",
  block_cents: "10000",
  trial_allowance: "2",
}
const tierForm = { kind: "tier", name: "pro", value: "Pro", tier_kind: "seat", default_pool: "" }
const tierRow = { app_uuid: "a1", tier: "pro", label: "Pro", kind: "seat", default_pool: null }

const appDb = (row: AppRow = app) =>
  new FakeDb()
    .on(/SELECT kind FROM app_tiers/, { rows: [] })
    .on(/FROM app_tiers/, { rows: [tierRow], rowCount: 1 })
    .on(/kv_key LIKE/, { rows: [] })
    .on(/DELETE FROM app_meters/, { rowCount: 1 })
    .on(/FROM app_meters/, { rows: [{ ...meterForm, label: "<b>Storage</b>" }] })
    .on(/SELECT 1 FROM app_key_values/, { rows: [{}] })
    .on(/SELECT 1 FROM (billing_pricing|subscriptions|subscription_items|app_assignments)/, { rows: [] })
    .on(/SELECT currency FROM billing_pricing/, { rows: [{ currency: "usd" }] })
    .on(/SELECT [\s\S]*FROM billing_pricing\s+WHERE app_uuid = \$1/, { rows: [price] })
    .on(/DELETE FROM (app_key_values|billing_pricing)/, { rowCount: 1 })
    .on(/FROM apps/, { rows: [row] })
    .on(/UPDATE apps/, { rowCount: 1 })
    .on(/count\(\*\)/, { rows: [{ count: 1 }] })
    .on(/INSERT INTO/, { rowCount: 1 })
    .on(/FROM app_secrets[\s\S]*ORDER BY/, { rows: [secret()] })
    .on(/UPDATE app_secrets|DELETE FROM app_secrets/, { rows: [{ secret_name: "Original" }] })

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

const plaintextIn = (body: string) => body.match(/<code class="app-secret">([A-Za-z0-9_-]{43})<\/code>/)?.[1]

// Braces matter: Vitest calls whatever beforeEach returns as a cleanup, and a mock is callable.
beforeEach(() => {
  mocks.emitFromContext.mockReset().mockResolvedValue(undefined)
  mocks.getPrice.mockReset().mockResolvedValue({
    currency: "usd",
    interval: "month",
    interval_count: 1,
    active: true,
    metered: false,
    tiers_mode: null,
    packaged: false,
    bands,
  })
})

describe("route policy", () => {
  it("puts the app endpoints behind the operator gate", () => {
    for (const path of ["/api/admin/apps/list", "/api/admin/apps/x/secrets/create", "/api/admin/apps/x/pricing/set"]) {
      expect(policyFor(path)).toEqual({ db: true, auth: true, operator: true, cors: "internal" })
    }
  })
})

describe("GET list", () => {
  it("escapes names and shows disabled apps", async () => {
    const db = new FakeDb().on(/FROM apps/, { rows: [{ ...app, app_name: "<script>x</script>", app_active: false }] })
    const { status, body } = await run(list.onRequestGet, db)
    expect(status).toBe(200)
    expect(body).toContain("&lt;script&gt;")
    expect(body).not.toContain("<script>")
    expect(body).toContain("Disabled")
    expect(body).toContain('href="/admin/apps/a1"')
  })

  it("says when there are no apps", async () => {
    expect((await run(list.onRequestGet, new FakeDb().on(/FROM apps/, { rows: [] }))).body).toContain("No apps registered yet.")
  })
})

describe("POST create", () => {
  const form = { ...details, client_id: "my-app" }

  it("registers the app and shows its secret once", async () => {
    const db = new FakeDb().on(/INSERT INTO/, { rowCount: 1 })
    const { response, status, body } = await run(create.onRequestPost, db, form)
    expect(status).toBe(201)
    expect(plaintextIn(body)).toBeDefined()
    expect(body).toContain("Copy this now. You won't be able to see it again.")
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(response.headers.get("HX-Trigger")).toBe("appsChanged")
  })

  it("audits the registration without the secret or its hash", async () => {
    const db = new FakeDb().on(/INSERT INTO/, { rowCount: 1 })
    const { body } = await run(create.onRequestPost, db, form)
    const emitted = JSON.stringify(mocks.emitFromContext.mock.calls.map((call) => call[1]))
    expect(emitted).toContain("app.created")
    expect(emitted).not.toContain(plaintextIn(body))
    expect(emitted).not.toContain(issued(db, /INTO app_secrets/)[0]!.values[3])
  })

  it.each([{ client_id: "Bad ID" }, { name: " " }, { redirect_uris: "http://a.example" }, { licensing: "seat" }, { trial_days: "0" }])(
    "rejects %j without querying",
    async (bad) => {
      const db = new FakeDb()
      expect((await run(create.onRequestPost, db, { ...form, ...bad })).status).toBe(400)
      expect(db.calls).toEqual([])
      expect(mocks.emitFromContext).not.toHaveBeenCalled()
    }
  )
})

const APP_ENDPOINTS: [string, unknown, Record<string, string> | undefined][] = [
  ["read", read.onRequestGet, undefined],
  ["update", update.onRequestPost, details],
  ["enable", enable.onRequestPost, {}],
  ["disable", disable.onRequestPost, {}],
  ["secrets/list", secretsList.onRequestGet, undefined],
  ["secrets/create", secretsCreate.onRequestPost, { secret_name: "New" }],
  ["secrets/expire", secretsExpire.onRequestPost, { app_secret_uuid: "s1" }],
  ["secrets/revoke", secretsRevoke.onRequestPost, { app_secret_uuid: "s1" }],
  ["licensing/read", licensingRead.onRequestGet, undefined],
  ["licensing/set", licensingSet.onRequestPost, tierForm],
  ["licensing/remove", licensingRemove.onRequestPost, { kind: "tier", name: "pro" }],
  ["pricing/list", pricingList.onRequestGet, undefined],
  ["pricing/set", pricingSet.onRequestPost, priceForm],
  ["pricing/remove", pricingRemove.onRequestPost, { tier: "pro" }],
  ["meters/list", metersList.onRequestGet, undefined],
  ["meters/set", metersSet.onRequestPost, meterForm],
  ["meters/remove", metersRemove.onRequestPost, { metric: "storage_gb" }],
]

describe("every app endpoint", () => {
  it.each(APP_ENDPOINTS)("%s returns 404 for an unknown app", async (_name, handler, form) => {
    const { status } = await run(handler, new FakeDb().on(/FROM apps/, { rows: [] }), form)
    expect(status).toBe(404)
    expect(mocks.emitFromContext).not.toHaveBeenCalled()
  })

  it.each(APP_ENDPOINTS)("%s works on a disabled app", async (_name, handler, form) => {
    const { response } = await run(handler, appDb({ ...app, app_active: false }), form)
    expect(response.ok).toBe(true)
  })
})

describe("GET read", () => {
  it("escapes values and asks for confirmation before licensing a free app", async () => {
    const { body } = await run(read.onRequestGet, appDb({ ...app, app_name: '"><script>x</script>' }))
    expect(body).not.toContain("<script>")
    expect(body).toContain("I understand that organisations without a subscription will lose access.")
  })

  it("drops that confirmation once the app is licensed", async () => {
    const { body } = await run(read.onRequestGet, appDb({ ...app, app_free: false }))
    expect(body).not.toContain("confirm_licensing")
  })
})

describe("POST update", () => {
  it("refuses to start licensing an app without confirmation", async () => {
    const db = appDb()
    expect((await run(update.onRequestPost, db, { ...details, licensing: "licensed" })).status).toBe(409)
    expect(issued(db, /UPDATE/)).toEqual([])
  })

  it("accepts the change once confirmed", async () => {
    const { response, status } = await run(update.onRequestPost, appDb(), { ...details, licensing: "licensed", confirm_licensing: "yes" })
    expect(status).toBe(200)
    expect(response.headers.get("HX-Trigger")).toBe("appChanged")
  })

  it("audits which fields changed", async () => {
    await run(update.onRequestPost, appDb(), { ...details, name: "Renamed" })
    expect(mocks.emitFromContext.mock.calls[0]![1]).toEqual({
      event_type: "app.updated",
      target_app_uuid: "a1",
      target_label: "Renamed",
      event_metadata: { changed: ["app_name"] },
    })
  })
})

describe("POST update with an unchanged trial", () => {
  it("does not report a change when the driver returns the integer as a string", async () => {
    const stored = { ...app, app_default_trial_days: "14" as unknown as number }
    await run(update.onRequestPost, appDb(stored), { ...details, trial_days: "14" })
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_metadata: { changed: [] } })
  })
})

describe("enable and disable", () => {
  it.each([
    [enable.onRequestPost, true, "app.enabled"],
    [disable.onRequestPost, false, "app.disabled"],
  ])("sets the state and audits it", async (handler, active, event_type) => {
    const db = appDb()
    const { response } = await run(handler, db, {})
    expect(issued(db, /UPDATE apps/)[0]!.values).toEqual([active, "a1"])
    expect(response.headers.get("HX-Trigger")).toBe("appChanged")
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, target_app_uuid: "a1" })
  })
})

describe("secrets", () => {
  const listWith = async (...rows: AppSecretRow[]) =>
    (await run(secretsList.onRequestGet, new FakeDb().on(/FROM apps/, { rows: [app] }).on(/FROM app_secrets/, { rows }))).body

  it("shows a new secret once and never caches it", async () => {
    const { response, status, body } = await run(secretsCreate.onRequestPost, appDb(), { secret_name: "New" })
    expect(status).toBe(201)
    expect(plaintextIn(body)).toBeDefined()
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(response.headers.get("HX-Trigger")).toBe("appSecretsChanged")
    expect(JSON.stringify(mocks.emitFromContext.mock.calls[0]![1])).not.toContain(plaintextIn(body))
  })

  it("warns when revoking the only live secret", async () => {
    const expired = secret({ app_secret_uuid: "s0", secret_expires_at: new Date("2026-01-01T00:00:00Z") })
    expect(await listWith(secret(), expired)).toContain("will stop working")
  })

  it("does not warn when another secret is live", async () => {
    expect(await listWith(secret(), secret({ app_secret_uuid: "s2" }))).not.toContain("will stop working")
  })

  it("escapes names and offers no actions on an expired secret", async () => {
    const body = await listWith(secret({ secret_name: '"><script>', secret_expires_at: new Date("2026-01-01T00:00:00Z") }))
    expect(body).not.toContain("<script>")
    expect(body).toContain("Expired")
    expect(body).not.toContain("<button")
  })

  it("expires a secret in seven days", async () => {
    const db = appDb()
    const { status } = await run(secretsExpire.onRequestPost, db, { app_secret_uuid: "s1" })
    expect(status).toBe(200)
    expect(issued(db, /UPDATE app_secrets/)[0]!.values).toEqual(["a1", "s1", 7])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({
      event_type: "app.secret.expiry_set",
      event_metadata: { app_secret_uuid: "s1", secret_name: "Original", days: 7 },
    })
  })

  it("revokes a secret and audits it", async () => {
    const db = appDb()
    expect((await run(secretsRevoke.onRequestPost, db, { app_secret_uuid: "s1" })).status).toBe(200)
    expect(issued(db, /DELETE FROM app_secrets/)[0]!.values).toEqual(["a1", "s1"])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type: "app.secret.revoked" })
  })

  it.each([secretsExpire.onRequestPost, secretsRevoke.onRequestPost])("requires a secret ID", async (handler) => {
    const db = new FakeDb()
    expect((await run(handler, db, {})).status).toBe(400)
    expect(db.calls).toEqual([])
  })
})

describe("licensing", () => {
  it("shows each tier with its kind and pool, and escapes labels", async () => {
    const rows = [
      { ...tierRow, label: '"><script>' },
      { ...tierRow, tier: "pro-floating", kind: "floating", default_pool: 5 },
    ]
    const db = new FakeDb()
      .on(/FROM apps/, { rows: [app] })
      .on(/FROM app_tiers/, { rows })
      .on(/kv_key LIKE/, { rows: [{ kv_key: "license:perms:read", kv_value: "Read" }] })
    const { body } = await run(licensingRead.onRequestGet, db)
    expect(body).toContain("&lt;script&gt;")
    expect(body).not.toContain("<script>")
    expect(body).toContain("Named seats")
    expect(body).toContain("Floating, 5 to start")
    expect(body).toContain("<code>read</code>")
  })

  it.each([licensingSet.onRequestPost, licensingRemove.onRequestPost])("rejects an unknown kind without querying", async (handler) => {
    const db = new FakeDb()
    expect((await run(handler, db, { ...tierForm, kind: "role" })).status).toBe(400)
    expect(db.calls).toEqual([])
  })

  it.each([{ tier_kind: "none" }, { tier_kind: "floating", default_pool: "" }, { default_pool: "x" }])(
    "rejects a tier with %j",
    async (bad) => {
      expect((await run(licensingSet.onRequestPost, appDb(), { ...tierForm, ...bad })).status).toBe(400)
      expect(mocks.emitFromContext).not.toHaveBeenCalled()
    }
  )

  it.each([
    [licensingSet.onRequestPost, "app.licensing.set", tierForm],
    [licensingRemove.onRequestPost, "app.licensing.removed", tierForm],
    [licensingSet.onRequestPost, "app.licensing.set", { kind: "perm", name: "read", value: "Read" }],
    [licensingRemove.onRequestPost, "app.licensing.removed", { kind: "perm", name: "read" }],
  ])("saves, audits and refreshes", async (handler, event_type, form) => {
    const { response } = await run(handler, appDb(), form)
    expect(response.headers.get("HX-Trigger")).toBe("appLicensingChanged")
    const event_metadata = { kind: form.kind, name: form.name }
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, event_metadata })
  })

  it("passes a refusal through", async () => {
    const db = new FakeDb().on(/FROM apps/, { rows: [app] }).on(/SELECT 1 FROM billing_pricing/, { rows: [{}] })
    const { status, body } = await run(licensingRemove.onRequestPost, db, { kind: "tier", name: "pro" })
    expect(status).toBe(409)
    expect(body).toContain("result-negative")
    expect(mocks.emitFromContext).not.toHaveBeenCalled()
  })
})

describe("pricing", () => {
  it("shows prices read from Stripe and says when they are fixed", async () => {
    const { body } = await run(pricingList.onRequestGet, appDb())
    expect(body).toContain("$30.00 each")
    expect(body).toContain("A price cannot be replaced while a subscription uses it.")
    expect(body).toContain('<option value="pro">')
  })

  it("asks for a tier first when none is declared", async () => {
    const db = new FakeDb()
      .on(/FROM apps/, { rows: [app] })
      .on(/FROM app_tiers/, { rows: [] })
      .on(/FROM billing_pricing/, { rows: [] })
    const { body } = await run(pricingList.onRequestGet, db)
    expect(body).toContain("Add a tier before setting a price.")
    expect(body).not.toContain("<form")
  })

  it("rejects a price ID that is not one without asking Stripe", async () => {
    expect((await run(pricingSet.onRequestPost, appDb(), { ...priceForm, provider_price_id: "30.00" })).status).toBe(400)
    expect(mocks.getPrice).not.toHaveBeenCalled()
  })

  it("says when Stripe is not configured", async () => {
    const { status, body } = await run(pricingSet.onRequestPost, appDb(), priceForm, fakeEnv())
    expect(status).toBe(500)
    expect(body).toContain("Billing is not configured.")
  })

  it.each([
    [pricingSet.onRequestPost, "app.pricing.set"],
    [pricingRemove.onRequestPost, "app.pricing.removed"],
  ])("saves, audits and refreshes", async (handler, event_type) => {
    const { response } = await run(handler, appDb(), priceForm)
    expect(response.headers.get("HX-Trigger")).toBe("appPricingChanged")
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, event_metadata: { tier: "pro" } })
  })

  it("passes a refusal through", async () => {
    const db = new FakeDb().on(/FROM apps/, { rows: [app] }).on(/FROM app_assignments/, { rows: [{}] })
    expect((await run(pricingRemove.onRequestPost, db, { tier: "pro" })).status).toBe(409)
  })
})

describe("metered charges", () => {
  it("shows prices in words, escaped", async () => {
    const { body } = await run(metersList.onRequestGet, appDb())
    expect(body).toContain("$0.20 per GB, or $100.00 per 1,000 GB")
    expect(body).toContain("&lt;b&gt;Storage&lt;/b&gt;")
    expect(body).not.toContain("<b>Storage")
  })

  it("needs a price first", async () => {
    const db = new FakeDb()
      .on(/FROM apps/, { rows: [app] })
      .on(/FROM app_meters/, { rows: [] })
      .on(/FROM billing_pricing/, { rows: [] })
    const { body } = await run(metersList.onRequestGet, db)
    expect(body).toContain("Set a price for a tier before adding a metered charge.")
    expect(body).not.toContain("<form")
    expect((await run(metersSet.onRequestPost, db, meterForm)).status).toBe(409)
  })

  it.each([
    [metersSet.onRequestPost, "app.meter.set"],
    [metersRemove.onRequestPost, "app.meter.removed"],
  ])("saves, audits and refreshes", async (handler, event_type) => {
    const { response } = await run(handler, appDb(), meterForm)
    expect(response.headers.get("HX-Trigger")).toBe("appMetersChanged")
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, event_metadata: { metric: "storage_gb" } })
  })

  it("rejects a block that is not cheaper, and a removal that names nothing", async () => {
    expect((await run(metersSet.onRequestPost, appDb(), { ...meterForm, block_cents: "20000" })).status).toBe(400)
    expect((await run(metersRemove.onRequestPost, appDb(), {})).status).toBe(400)
  })
})

describe("when the audit entry for a new secret cannot be written", () => {
  it.each([
    ["create", create.onRequestPost, { ...details, client_id: "my-app" }, "appsChanged"],
    ["secrets/create", secretsCreate.onRequestPost, { secret_name: "New" }, "appSecretsChanged"],
  ])("%s still shows the secret, with a warning, and logs no secret", async (_name, handler, form, trigger) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.emitFromContext.mockRejectedValue(new Error("connection lost"))
    const { response, status, body } = await run(handler, appDb(), form)
    const logged = log.mock.calls.flat().map(String).join(" ")
    log.mockRestore()
    expect(status).toBe(201)
    expect(plaintextIn(body)).toBeDefined()
    expect(body).toContain("This change could not be recorded in the audit log.")
    expect(response.headers.get("HX-Trigger")).toBe(trigger)
    expect(logged).toContain("connection lost")
    expect(logged).not.toContain(plaintextIn(body))
  })
})

describe("unsupported methods", () => {
  it.each([
    [list, "GET"],
    [create, "POST"],
    [read, "GET"],
    [update, "POST"],
    [enable, "POST"],
    [disable, "POST"],
    [secretsList, "GET"],
    [secretsCreate, "POST"],
    [secretsExpire, "POST"],
    [secretsRevoke, "POST"],
    [licensingRead, "GET"],
    [licensingSet, "POST"],
    [licensingRemove, "POST"],
    [pricingList, "GET"],
    [pricingSet, "POST"],
    [pricingRemove, "POST"],
    [metersList, "GET"],
    [metersSet, "POST"],
    [metersRemove, "POST"],
  ])("returns 405 with the allowed method", async (module, allow) => {
    const { response, status } = await run(module.onRequest, new FakeDb())
    expect(status).toBe(405)
    expect(response.headers.get("Allow")).toBe(allow)
  })
})
