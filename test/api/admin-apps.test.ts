import { describe, it, expect, vi, beforeEach } from "vitest"
import { fakeContext, type FakeContext } from "../helpers/fake-context.js"
import { FakeDb } from "../helpers/fake-db.js"

const mocks = vi.hoisted(() => ({ emitFromContext: vi.fn() }))
vi.mock("../../src/hooks/dispatch.js", () => ({ emitFromContext: mocks.emitFromContext }))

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
  app_licensing_mode: "none",
  app_default_trial_days: null,
  app_created_at: new Date("2026-05-01T00:00:00Z"),
}
const details = { name: "My App", redirect_uris: "https://a.example/cb", licensing_mode: "none", trial_days: "" }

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

const run = async (handler: unknown, db: FakeDb, form?: Record<string, string>) => {
  const context: FakeContext = fakeContext({
    data: { dbClient: db.client, user_uuid: "op1" },
    params: { app_uuid: "a1" },
    request: new Request("https://puff.example/x", form ? { method: "POST", body: new URLSearchParams(form) } : {}),
  })
  const response = await (handler as AnyHandler)(context as never)
  return { response, status: response.status, body: await response.text() }
}

const price = { tier: "pro", price_cents: "3000", currency: "usd", billing_interval: "month", provider_price_id: "price_1" }
const tierRows =
  (label = "Pro") =>
  (values: unknown[]) => ({
    rows: values[1] === "license:tiers:%" ? [{ kv_key: "license:tiers:pro", kv_value: label }] : [],
  })

const appDb = (row: AppRow = app) =>
  new FakeDb()
    .on(/kv_key LIKE/, tierRows())
    .on(/SELECT 1 FROM app_key_values/, { rows: [{}] })
    .on(/SELECT kv_value FROM app_key_values/, { rows: [] })
    .on(/SELECT 1 FROM (billing_pricing|subscriptions)/, { rows: [] })
    .on(/FROM billing_pricing\s+WHERE app_uuid = \$1 ORDER BY/, { rows: [{ ...price, price_cents: "3000" }] })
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

  it.each([{ client_id: "Bad ID" }, { name: " " }, { redirect_uris: "http://a.example" }, { licensing_mode: "free" }, { trial_days: "0" }])(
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
  ["licensing/set", licensingSet.onRequestPost, { kind: "tier", name: "pro", value: "Pro" }],
  ["licensing/remove", licensingRemove.onRequestPost, { kind: "tier", name: "pro" }],
  ["pricing/list", pricingList.onRequestGet, undefined],
  ["pricing/set", pricingSet.onRequestPost, price],
  ["pricing/remove", pricingRemove.onRequestPost, { tier: "pro" }],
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
  it("escapes values and asks for confirmation before leaving the none mode", async () => {
    const { body } = await run(read.onRequestGet, appDb({ ...app, app_name: '"><script>x</script>' }))
    expect(body).not.toContain("<script>")
    expect(body).toContain("I understand that organisations without a subscription will lose access.")
  })

  it("drops that confirmation once a mode is set", async () => {
    const { body } = await run(read.onRequestGet, appDb({ ...app, app_licensing_mode: "seat" }))
    expect(body).not.toContain("confirm_mode")
  })
})

describe("POST update", () => {
  it("refuses to start licensing an app without confirmation", async () => {
    const db = appDb()
    expect((await run(update.onRequestPost, db, { ...details, licensing_mode: "seat" })).status).toBe(409)
    expect(issued(db, /UPDATE/)).toEqual([])
  })

  it("accepts the change once confirmed", async () => {
    const { response, status } = await run(update.onRequestPost, appDb(), { ...details, licensing_mode: "seat", confirm_mode: "yes" })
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
  it("offers the pool size only for floating apps", async () => {
    expect((await run(licensingRead.onRequestGet, appDb({ ...app, app_licensing_mode: "seat" }))).body).not.toContain('value="pool"')
    expect((await run(licensingRead.onRequestGet, appDb({ ...app, app_licensing_mode: "floating" }))).body).toContain('value="pool"')
  })

  it("escapes labels", async () => {
    const db = new FakeDb()
      .on(/FROM apps/, { rows: [app] })
      .on(/kv_key LIKE/, tierRows('"><script>'))
      .on(/SELECT kv_value/, { rows: [] })
    const { body } = await run(licensingRead.onRequestGet, db)
    expect(body).toContain("&lt;script&gt;")
    expect(body).not.toContain("<script>")
  })

  it.each([licensingSet.onRequestPost, licensingRemove.onRequestPost])("rejects an unknown kind without querying", async (handler) => {
    const db = new FakeDb()
    expect((await run(handler, db, { kind: "role", name: "pro", value: "Pro" })).status).toBe(400)
    expect(db.calls).toEqual([])
  })

  it.each([
    [licensingSet.onRequestPost, "app.licensing.set"],
    [licensingRemove.onRequestPost, "app.licensing.removed"],
  ])("saves, audits and refreshes", async (handler, event_type) => {
    const { response } = await run(handler, appDb(), { kind: "tier", name: "pro", value: "Pro" })
    expect(response.headers.get("HX-Trigger")).toBe("appLicensingChanged")
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, event_metadata: { kind: "tier", name: "pro" } })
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
  it("shows prices in major units and says existing subscriptions are unaffected", async () => {
    const { body } = await run(pricingList.onRequestGet, appDb())
    expect(body).toContain("30.00 usd / month")
    expect(body).toContain("Existing subscriptions keep their current Stripe price.")
    expect(body).toContain('<option value="pro">')
  })

  it("asks for a tier first when none is declared", async () => {
    const db = new FakeDb()
      .on(/FROM apps/, { rows: [app] })
      .on(/kv_key LIKE/, { rows: [] })
      .on(/FROM billing_pricing/, { rows: [] })
    const { body } = await run(pricingList.onRequestGet, db)
    expect(body).toContain("Add a tier before setting a price.")
    expect(body).not.toContain("<form")
  })

  it("rejects a price that is not whole cents without querying", async () => {
    const db = new FakeDb()
    const { status, body } = await run(pricingSet.onRequestPost, db, { ...price, price_cents: "30.00" })
    expect(status).toBe(400)
    expect(body).toContain("Enter the price in cents as a whole number, for example 3000.")
    expect(db.calls).toEqual([])
  })

  it.each([
    [pricingSet.onRequestPost, "app.pricing.set"],
    [pricingRemove.onRequestPost, "app.pricing.removed"],
  ])("saves, audits and refreshes", async (handler, event_type) => {
    const { response } = await run(handler, appDb(), price)
    expect(response.headers.get("HX-Trigger")).toBe("appPricingChanged")
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type, event_metadata: { tier: "pro" } })
  })

  it("passes a refusal through", async () => {
    const db = new FakeDb().on(/FROM apps/, { rows: [app] }).on(/FROM subscriptions/, { rows: [{}] })
    expect((await run(pricingRemove.onRequestPost, db, { tier: "pro" })).status).toBe(409)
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
  ])("returns 405 with the allowed method", async (module, allow) => {
    const { response, status } = await run(module.onRequest, new FakeDb())
    expect(status).toBe(405)
    expect(response.headers.get("Allow")).toBe(allow)
  })
})
