import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeContext, type FakeContext } from "../helpers/fake-context.js"
import { FakeDb } from "../helpers/fake-db.js"
import { fakeEnv } from "../helpers/fake-env.js"

const mocks = vi.hoisted(() => ({
  emitFromContext: vi.fn(),
  withOwnConnection: vi.fn(),
  createCheckoutSession: vi.fn(),
  setItemQuantity: vi.fn(),
  cancelSubscription: vi.fn(),
}))
vi.mock("../../src/hooks/dispatch.js", () => ({ emitFromContext: mocks.emitFromContext, emit: vi.fn() }))
vi.mock("../../src/utilities/own-connection.js", () => ({ withOwnConnection: mocks.withOwnConnection }))
vi.mock("../../src/billing-stripe.js", () => ({
  createStripeProvider: () => ({
    createCheckoutSession: mocks.createCheckoutSession,
    setItemQuantity: mocks.setItemQuantity,
    cancelSubscription: mocks.cancelSubscription,
  }),
}))

const base = "../../functions/api/organisations/[org_uuid]"
const list = await import(`${base}/apps/list.js`)
const status = await import(`${base}/apps/[app_uuid]/status.js`)
const accessList = await import(`${base}/apps/[app_uuid]/access/list.js`)
const accessSet = await import(`${base}/apps/[app_uuid]/access/set.js`)
const accessRemove = await import(`${base}/apps/[app_uuid]/access/remove.js`)
const quantitiesRead = await import(`${base}/apps/[app_uuid]/quantities/read.js`)
const quantitiesAccept = await import(`${base}/apps/[app_uuid]/quantities/accept.js`)
const budgetRead = await import(`${base}/apps/[app_uuid]/budget/read.js`)
const budgetSet = await import(`${base}/apps/[app_uuid]/budget/set.js`)
const poolSet = await import(`${base}/apps/[app_uuid]/pool/set.js`)
const subscribe = await import(`${base}/apps/[app_uuid]/subscribe.js`)
const summary = await import(`${base}/billing/summary.js`)
const cancel = await import(`${base}/billing/subscriptions/[subscription_uuid]/cancel.js`)

const app: AppRow = {
  app_uuid: "a1",
  app_name: "<b>Wiki</b>",
  client_id: "wiki",
  redirect_uris: [],
  app_active: true,
  app_free: false,
  app_default_trial_days: null,
  app_created_at: new Date(0),
}
const subscription = (over = {}) => ({
  subscription_uuid: "s1",
  org_uuid: "o1",
  app_uuid: "a1",
  app_name: app.app_name,
  provider_subscription_id: "sub_1",
  status: "active",
  current_period_start: new Date("2027-01-01T00:00:00Z"),
  current_period_end: new Date("2027-01-31T00:00:00Z"),
  cancel_at: null,
  canceled_at: null,
  trial_end: null,
  created_at: new Date(0),
  lines: "basic x 40, pro x 10",
  ...over,
})
const price = (tier: string, cents: string) => ({
  app_uuid: "a1",
  tier,
  price_cents: cents,
  currency: "usd",
  billing_interval: "month",
  provider_price_id: `price_${tier}`,
  price_bands: [{ up_to: null, unit_cents: cents, flat_cents: "0" }],
})
const tier = (name: string, kind: string, over = {}) => ({
  app_uuid: "a1",
  tier: name,
  label: `<i>${name}</i>`,
  kind,
  default_pool: null,
  ...over,
})
const meter = {
  app_uuid: "a1",
  metric: "gb",
  label: "<i>Storage</i>",
  unit: "GB",
  meter_type: "level",
  unit_cents: "20",
  block_size: null,
  block_cents: null,
  trial_allowance: "2",
  created_day: "2020-01-01",
}

interface State {
  sub?: object | null
  meters?: object[]
  budget?: object | null
  listed?: object[]
  prices?: object[]
  usage?: string
}
function dbWith(state: State = {}): FakeDb {
  const { sub = subscription() } = state
  const today = new Date().toISOString().slice(0, 10)
  return new FakeDb()
    .on(/INSERT INTO|UPDATE /, { rows: [subscription()], rowCount: 1 })
    .on(/DELETE FROM app_assignments/, { rows: [{ grantee_id: "everyone", tier: "pro" }] })
    .on(/AS in_use/, {
      rows: [
        { tier: "basic", in_use: "31" },
        { tier: "pro", in_use: "13" },
        { tier: "pool", in_use: "5" },
      ],
    })
    .on(/SELECT listed\.tier/, {
      rows: state.listed ?? [
        { tier: "basic", people: "39" },
        { tier: "pro", people: "13" },
      ],
    })
    .on(/SELECT 1 FROM app_tiers/, (values) => ({ rows: ["basic", "pro"].includes(String(values[1])) ? [{}] : [] }))
    .on(/FROM app_tiers t\s+LEFT JOIN billing_pricing/, {
      rows: [
        { ...tier("basic", "seat"), ...price("basic", "1000") },
        { ...tier("free", "seat"), app_uuid: "a3", price_bands: null, currency: null, billing_interval: null },
      ],
    })
    .on(/SELECT 1 FROM (teams|organisation_members)/, (values) => ({ rows: values.includes("other") ? [] : [{}] }))
    .on(/SELECT 1 FROM app_assignments/, { rows: [] })
    .on(/FROM app_assignments a\s+JOIN organisations/, {
      rows: [
        {
          app_assignment_uuid: "x1",
          tier: "basic",
          group_name: "everyone",
          team_uuid: null,
          user_uuid: null,
          org_name: "<u>Acme</u>",
          people: "39",
        },
        {
          app_assignment_uuid: "x2",
          tier: "pro",
          group_name: null,
          team_uuid: "t1",
          user_uuid: null,
          org_name: "Acme",
          name: "<s>Design</s>",
          people: "13",
        },
      ],
    })
    .on(/FROM app_tiers/, { rows: [tier("basic", "seat"), tier("pro", "seat"), tier("pool", "floating", { default_pool: "5" })] })
    .on(/SELECT currency FROM billing_pricing/, { rows: [{ currency: "usd" }] })
    .on(/FROM billing_pricing/, { rows: state.prices ?? [price("basic", "1000"), price("pro", "3000"), price("pool", "500")] })
    .on(/FROM app_meters/, { rows: state.meters ?? [] })
    .on(/FROM app_budgets/, { rows: state.budget ? [state.budget] : [] })
    .on(/FROM usage_charges/, { rows: [] })
    .on(/FROM usage_rollups/, {
      rows: [{ day: `${today.slice(0, 7)}-01`, quantity: "0", max: state.usage ?? "0", last: state.usage ?? "0" }],
    })
    .on(/SELECT s\.org_uuid, s\.app_uuid, a\.app_name, s\.provider_subscription_id/, {
      rows: sub
        ? [
            {
              org_uuid: "o1",
              app_uuid: "a1",
              provider_subscription_id: "sub_1",
              status: "active",
              start_day: "2020-01-01",
              from_day: "2020-01-01",
              to_day: null,
              ...sub,
            },
          ]
        : [],
    })
    .on(/FROM subscription_items i/, { rows: sub ? [sub] : [] })
    .on(/FROM subscription_items/, {
      rows: [
        { subscription_uuid: "s1", tier: "basic", provider_item_id: "si_b", accepted_quantity: "40", warned_over: "0" },
        { subscription_uuid: "s1", tier: "pro", provider_item_id: "si_p", accepted_quantity: "10", warned_over: "0" },
      ],
    })
    .on(/FROM subscriptions/, { rows: sub ? [sub] : [] })
    .on(/FROM billing_customers/, { rows: [{ org_uuid: "o1", provider_customer_id: "cus_1" }] })
    .on(/FROM organisation_members/, { rows: [{ user_uuid: "u1", user_name: "Sam", email_address: "<sam>@x.example" }] })
    .on(/FROM teams/, {
      rows: [
        { team_uuid: "t1", team_name: "<s>Design</s>" },
        { team_uuid: "t2", team_name: "Sales" },
      ],
    })
    .on(/FROM organisations/, { rows: [{ org_uuid: "o1", org_name: "<u>Acme</u>" }] })
    .on(/FROM apps/, {
      rows: [
        app,
        { ...app, app_uuid: "a2", app_name: "Off", app_active: false },
        { ...app, app_uuid: "a3", app_name: "New" },
        { ...app, app_uuid: "a4", app_name: "Open", app_free: true },
      ],
    })
}

type AnyHandler = (context: never) => Response | Promise<Response>
interface Options {
  role?: string
  form?: Record<string, string> | undefined
  query?: string
  db?: FakeDb
}
async function run(handler: unknown, options: Options = {}) {
  const { role = "owner", form, query = "", db = dbWith() } = options
  const context: FakeContext = fakeContext({
    env: fakeEnv({ APP_URL: "https://puff.example" } as unknown as Partial<Env>),
    data: { dbClient: db.client, user_uuid: "u9", orgRoles: [role], app },
    params: { org_uuid: "o1", app_uuid: "a1", subscription_uuid: "s1" },
    request: new Request(`https://puff.example/x${query}`, form ? { method: "POST", body: new URLSearchParams(form) } : {}),
  })
  const response = await (handler as AnyHandler)(context as never)
  return { db, context, response, status: response.status, body: await response.text(), trigger: response.headers.get("HX-Trigger") }
}
const wrote = (db: FakeDb) => db.calls.filter((call) => /^\s*(INSERT|UPDATE|DELETE)/.test(call.text))

beforeEach(() => {
  vi.resetAllMocks()
  mocks.emitFromContext.mockResolvedValue(undefined)
  mocks.createCheckoutSession.mockResolvedValue({ id: "cs", url: "https://checkout.example/1" })
  mocks.setItemQuantity.mockResolvedValue({ items: [] })
  mocks.cancelSubscription.mockResolvedValue({ status: "active", cancel_at: null, canceled_at: null })
  vi.spyOn(console, "error").mockImplementation(() => {})
})

const access = { grantee: "group:everyone", tier: "pro" }
const accept = { tier: "pro", quantity: "13", confirm_cents: "39000" }
const quantities = { "quantity:basic": "40", "quantity:pro": "13", "confirm_cents": "79000" }

describe("permissions", () => {
  it.each([
    ["apps/list", list.onRequestGet, undefined, ["member", "guest"]],
    ["status", status.onRequestGet, undefined, ["member", "guest"]],
    ["access/list", accessList.onRequestGet, undefined, ["member", "guest"]],
    ["access/set", accessSet.onRequestPost, access, ["billing", "member", "guest"]],
    ["access/remove", accessRemove.onRequestPost, { app_assignment_uuid: "x1" }, ["billing", "member", "guest"]],
    ["quantities/read", quantitiesRead.onRequestGet, undefined, ["member", "guest"]],
    ["quantities/accept", quantitiesAccept.onRequestPost, accept, ["admin", "member", "guest"]],
    ["budget/read", budgetRead.onRequestGet, undefined, ["member", "guest"]],
    ["budget/set", budgetSet.onRequestPost, { warn: "1", limit: "" }, ["admin", "member", "guest"]],
    ["pool/set", poolSet.onRequestPost, { tier: "pool", size: "9" }, ["billing", "member", "guest"]],
    ["subscribe", subscribe.onRequestPost, quantities, ["admin", "member", "guest"]],
    ["billing/summary", summary.onRequestGet, undefined, ["member", "guest"]],
    ["cancel", cancel.onRequestPost, {}, ["admin", "member", "guest"]],
  ])("%s refuses roles without the permission and reads nothing", async (_name, handler, form, roles) => {
    for (const role of roles) {
      const { status: code, db } = await run(handler, { role, form })
      expect([role, code]).toEqual([role, 403])
      expect(db.calls).toEqual([])
    }
    expect(mocks.setItemQuantity).not.toHaveBeenCalled()
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled()
  })

  it.each([
    [list, "GET"],
    [status, "GET"],
    [accessList, "GET"],
    [accessSet, "POST"],
    [accessRemove, "POST"],
    [quantitiesRead, "GET"],
    [quantitiesAccept, "POST"],
    [budgetRead, "GET"],
    [budgetSet, "POST"],
    [poolSet, "POST"],
    [subscribe, "POST"],
    [summary, "GET"],
    [cancel, "POST"],
  ])("answers other methods with 405", async (endpoint, allow) => {
    const { response } = await run(endpoint.onRequest)
    expect([response.status, response.headers.get("Allow")]).toEqual([405, allow])
  })

  it.each([list, status, accessList, quantitiesRead, summary])("shows a message for a DB error", async (endpoint) => {
    const { status: code, body } = await run(endpoint.onRequestGet, { db: new FakeDb().on(/./, new Error("down")) })
    expect(code).toBe(500)
    expect(body).toContain("result-negative")
  })
})

describe("apps/list", () => {
  it("lists active apps with their prices and this organisation's status, escaped", async () => {
    const { body } = await run(list.onRequestGet)
    expect(body).toContain("&lt;b&gt;Wiki&lt;/b&gt;")
    expect(body).not.toMatch(/<b>Wiki|<i>basic/)
    expect(body).toContain('href="/organisations/o1/apps/a1"')
    expect(body).toContain("$10.00 each a month")
    expect(body).toContain("Active, renews 31 Jan 2027")
    expect(body).not.toContain("Off")
    expect(body).toContain("Not available to buy")
    expect(body).toContain("Free: anyone can sign in")
  })
})

describe("status", () => {
  it("shows the subscription, with Cancel for billing roles only", async () => {
    const owner = await run(status.onRequestGet)
    expect(owner.body).toContain("Active, renews 31 Jan 2027")
    expect(owner.body).toContain("/billing/subscriptions/s1/cancel")
    expect((await run(status.onRequestGet, { role: "admin" })).body).not.toContain("cancel")
  })

  it.each([
    [{ cancel_at: new Date("2027-01-31T00:00:00Z") }, "Active until 31 Jan 2027"],
    [{ status: "trialing", trial_end: new Date("2027-01-14T00:00:00Z") }, "Free trial until 14 Jan 2027"],
    [{ status: "past_due" }, "Payment overdue"],
    [{ status: "canceled", canceled_at: new Date("2027-01-05T00:00:00Z") }, "Ended 5 Jan 2027"],
  ])("describes %j", async (over, expected) => {
    expect((await run(status.onRequestGet, { db: dbWith({ sub: subscription(over) }) })).body).toContain(expected)
  })

  it.each([null, subscription({ status: "canceled" })])(
    "polls after checkout until the subscription is live, for two minutes",
    async (sub) => {
      const poll = (attempt: string) => run(status.onRequestGet, { db: dbWith({ sub }), query: `?checkout=done${attempt}` })
      const first = await poll("")
      expect(first.body).toContain('hx-trigger="load delay:5s"')
      expect(first.body).toContain("checkout=done&amp;attempt=1")
      expect(first.body).toContain("being confirmed")
      expect((await poll("&attempt=23")).body).toContain("attempt=24")
      expect((await poll("&attempt=24")).body).not.toContain("hx-trigger")
      expect((await poll("&attempt=junk")).body).toContain("attempt=1")
    }
  )

  it("stops polling and refreshes the page once live, and does not poll otherwise", async () => {
    const done = await run(status.onRequestGet, { query: "?checkout=done&attempt=3" })
    expect(done.trigger).toBe("billingChanged")
    expect(done.body).not.toContain("hx-trigger")
    expect((await run(status.onRequestGet, { query: "?checkout=done" })).trigger).toBeNull()
    const canceled = await run(status.onRequestGet, { db: dbWith({ sub: null }), query: "?checkout=canceled" })
    expect(canceled.body).toContain("nothing was charged")
    expect(canceled.body).not.toContain("hx-trigger")
  })
})

describe("access", () => {
  it("lists entries with a tier choice, and who can be added, escaped", async () => {
    const { body } = await run(accessList.onRequestGet)
    expect(body).toContain("Everyone in &lt;u&gt;Acme&lt;/u&gt;")
    expect(body).toContain('value="team:t2"')
    expect(body).toContain('value="user:u1"')
    expect(body).toContain("&lt;sam&gt;@x.example")
    expect(body).toContain('value="group:guest"')
    // Already listed, so changed in their own row.
    expect(body.match(/value="team:t1"/g)).toHaveLength(1)
    expect(body).not.toMatch(/<(s|u|i|sam)>/)
  })

  it("is read-only for billing members", async () => {
    const { body } = await run(accessList.onRequestGet, { role: "billing" })
    expect(body).toContain("Everyone in")
    expect(body).not.toMatch(/<form|<select/)
  })

  it.each(["group:everyone", "team:t1", "user:u1"])("saves %s", async (grantee) => {
    const { status: code, trigger, db, context } = await run(accessSet.onRequestPost, { form: { grantee, tier: "pro" } })
    expect(code).toBe(201)
    expect(trigger).toBe("appAccessChanged")
    expect(wrote(db)[0]!.values).toContain(grantee.split(":")[1])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({
      event_type: "org.app.access.set",
      target_org_uuid: "o1",
      target_app_uuid: "a1",
      event_metadata: { grantee, tier: "pro" },
    })
    expect(context.waited).toHaveLength(1)
  })

  it.each([
    [{ grantee: "robot:x", tier: "pro" }, 400],
    [{ grantee: "group:robots", tier: "pro" }, 400],
    [{ grantee: "team:", tier: "pro" }, 400],
    [{ grantee: "", tier: "pro" }, 400],
    [{ grantee: "group:everyone", tier: "gold" }, 400],
    [{ grantee: "team:other", tier: "pro" }, 404],
  ])("refuses %j", async (form, code) => {
    const result = await run(accessSet.onRequestPost, { form })
    expect(result.status).toBe(code)
    expect(wrote(result.db)).toEqual([])
    expect(mocks.emitFromContext).not.toHaveBeenCalled()
  })

  it("removes an entry of this organisation and app only", async () => {
    const { status: code, trigger, db } = await run(accessRemove.onRequestPost, { form: { app_assignment_uuid: "x1" } })
    expect([code, trigger]).toEqual([200, "appAccessChanged"])
    expect(wrote(db)[0]!.values).toEqual(["x1", "o1", "a1"])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({ event_type: "org.app.access.removed" })
    expect((await run(accessRemove.onRequestPost, { form: {} })).status).toBe(400)
  })

  it("still succeeds when the audit entry cannot be written", async () => {
    mocks.emitFromContext.mockRejectedValue(new Error("audit down"))
    expect((await run(accessSet.onRequestPost, { form: access })).status).toBe(201)
  })
})

describe("quantities/read", () => {
  it("shows use, what is accepted, the cost and a one-step fix for a shortfall", async () => {
    const { body } = await run(quantitiesRead.onRequestGet, { db: dbWith({ meters: [meter], usage: "100" }) })
    expect(body).toContain("52 people have access")
    expect(body).toContain("$400.00")
    expect(body).toContain("3 over")
    expect(body).toContain("Accept 13 for $390.00 a month")
    expect(body).toContain('name="confirm_cents" value="39000"')
    expect(body).toContain("&lt;i&gt;Storage&lt;/i&gt;")
    expect(body).toMatch(/100 GB|\d+(\.\d+)? GB/)
    expect(body).not.toContain("<i>")
  })

  it("shows an admin the shortfall and pool sizes, without anything to accept", async () => {
    const listed = ["basic", "pro", "pool"].map((name) => ({ tier: name, people: "3" }))
    const { body } = await run(quantitiesRead.onRequestGet, { role: "admin", db: dbWith({ listed }) })
    expect(body).toContain("3 over")
    expect(body).not.toContain("quantities/accept")
    expect(body).toContain("pool/set")
    expect((await run(quantitiesRead.onRequestGet, { role: "billing", db: dbWith({ listed }) })).body).not.toContain("pool/set")
  })

  it("offers to subscribe, with a quantity for each listed tier", async () => {
    const { body } = await run(quantitiesRead.onRequestGet, { db: dbWith({ sub: null }) })
    expect(body).toContain('hx-post="/api/organisations/o1/apps/a1/subscribe"')
    expect(body).toMatch(/name="quantity:basic"[^>]*value="39"/)
    expect(body).toMatch(/name="quantity:pro"[^>]*value="13"/)
    expect(body).not.toContain("quantity:pool")
    expect((await run(quantitiesRead.onRequestGet, { role: "admin", db: dbWith({ sub: null }) })).body).toContain("owner or billing")
  })

  it("says an unused subscription is still being paid for, and offers to cancel it", async () => {
    const empty = async (sub: object, role = "billing") =>
      (await run(quantitiesRead.onRequestGet, { role, db: dbWith({ sub: { ...subscription(), ...sub }, listed: [] }) })).body
    expect(await empty({})).toMatch(/still being billed[\s\S]*\/cancel"/)
    expect(await empty({}, "admin")).toContain("still being billed")
    expect(await empty({}, "admin")).not.toContain('/cancel"')
    expect(await empty({ cancel_at: new Date("2027-01-31") })).not.toContain("still being billed")
    expect((await run(quantitiesRead.onRequestGet)).body).not.toContain("still being billed")
  })

  it("says what is missing before an organisation can subscribe", async () => {
    expect((await run(quantitiesRead.onRequestGet, { db: dbWith({ sub: null, listed: [] }) })).body).toContain("Choose who can use the app")
    expect((await run(quantitiesRead.onRequestGet, { db: dbWith({ sub: null, prices: [] }) })).body).toContain("not available to buy")
  })
})

describe("quantities/accept", () => {
  it("asks for confirmation with the price first", async () => {
    const { body, status: code } = await run(quantitiesAccept.onRequestPost, { form: { tier: "pro", quantity: "13" } })
    expect(code).toBe(200)
    expect(body).toContain("$390.00 a month")
    expect(body).toContain("$300.00")
    expect(body).toContain('name="confirm_cents" value="39000"')
    expect(body).not.toContain("<i>")
    expect(mocks.setItemQuantity).not.toHaveBeenCalled()
    // The price changed since the button was shown.
    await run(quantitiesAccept.onRequestPost, { form: { ...accept, confirm_cents: "1" } })
    expect(mocks.setItemQuantity).not.toHaveBeenCalled()
  })

  it("accepts a confirmed quantity, audits it and checks again for shortfalls", async () => {
    const { status: code, trigger, context } = await run(quantitiesAccept.onRequestPost, { role: "billing", form: accept })
    expect([code, trigger]).toEqual([200, "appQuantitiesChanged"])
    expect(mocks.setItemQuantity).toHaveBeenCalledWith("sub_1", expect.objectContaining({ itemId: "si_p", quantity: 13 }))
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({
      event_type: "billing.quantity.accepted",
      event_metadata: { tier: "pro", previous: 10, quantity: 13 },
    })
    expect(context.waited).toHaveLength(1)
  })

  it.each(["1.5", "-1", "1000001", "", "12"])("refuses a quantity of %j", async (quantity) => {
    expect((await run(quantitiesAccept.onRequestPost, { form: { ...accept, quantity } })).status).toBe(400)
    expect(mocks.setItemQuantity).not.toHaveBeenCalled()
  })

  it("says so when the payment provider refuses, and changes nothing", async () => {
    mocks.setItemQuantity.mockRejectedValue(new Error("declined"))
    const { status: code, body, db } = await run(quantitiesAccept.onRequestPost, { form: accept })
    expect(code).toBe(502)
    expect(body).toContain("payment provider")
    expect(wrote(db)).toEqual([])
    expect(mocks.emitFromContext).not.toHaveBeenCalled()
  })
})

describe("pool/set", () => {
  it("saves, audits and checks for shortfalls", async () => {
    const { status: code, trigger, context } = await run(poolSet.onRequestPost, { form: { tier: "pool", size: "9" } })
    expect([code, trigger]).toEqual([200, "appQuantitiesChanged"])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({
      event_type: "org.app.pool.set",
      event_metadata: { tier: "pool", size: 9 },
    })
    expect(context.waited).toHaveLength(1)
    expect((await run(poolSet.onRequestPost, { form: { tier: "pool", size: "x" } })).status).toBe(400)
  })
})

describe("subscribe", () => {
  const db = () => dbWith({ sub: null })

  it("shows the cost first, and nothing is created", async () => {
    const form = { "quantity:basic": "40", "quantity:pro": "13" }
    const { body } = await run(subscribe.onRequestPost, { form, db: db() })
    expect(body).toContain("$790.00 a month")
    expect(body).toContain('name="quantity:pro" value="13"')
    expect(body).toContain('name="confirm_cents" value="79000"')
    expect(body).not.toContain("<i>")
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled()
  })

  it("then goes to checkout, and comes back to the app page", async () => {
    const { response } = await run(subscribe.onRequestPost, { form: quantities, db: db() })
    expect(response.headers.get("Location")).toBe("https://checkout.example/1")
    expect(mocks.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        successUrl: "https://puff.example/organisations/o1/apps/a1?checkout=done",
        cancelUrl: "https://puff.example/organisations/o1/apps/a1?checkout=canceled",
      })
    )
  })

  it("shows a message when the provider fails, and stores nothing", async () => {
    mocks.createCheckoutSession.mockRejectedValue(new Error("unreachable"))
    const result = await run(subscribe.onRequestPost, { form: quantities, db: db() })
    expect(result.status).toBe(502)
    expect(result.body).toContain("payment provider")
    expect(wrote(result.db)).toEqual([])
  })

  it.each(["1.5", "0", "-1", "x"])("refuses a quantity of %s", async (bad) => {
    expect((await run(subscribe.onRequestPost, { form: { ...quantities, "quantity:pro": bad }, db: db() })).status).toBe(400)
  })
})

describe("budget", () => {
  const month = `${new Date().toISOString().slice(0, 7)}-01`

  it("shows the amounts in the app's currency, and a notice at the limit", async () => {
    const budget = { budget_month: month, warn_cents: "1500", limit_cents: "2000" }
    const { body } = await run(budgetRead.onRequestGet, { db: dbWith({ meters: [meter], budget, usage: "100" }) })
    expect(body).toMatch(/name="warn"[^>]*value="15\.00"/)
    expect(body).toMatch(/name="limit"[^>]*value="20\.00"/)
    expect(body).toContain("limit has been reached")
    const admin = await run(budgetRead.onRequestGet, { role: "admin", db: dbWith({ meters: [meter], budget }) })
    expect(admin.body).toContain("$20.00")
    expect(admin.body).not.toContain("<form")
  })

  it("shows nothing for an app with no metered charges", async () => {
    expect((await run(budgetRead.onRequestGet)).body).toBe("")
  })

  it("saves amounts, and blank as none", async () => {
    const saved = await run(budgetSet.onRequestPost, {
      role: "billing",
      form: { warn: "15.5", limit: "" },
      db: dbWith({ meters: [meter] }),
    })
    expect([saved.status, saved.trigger]).toEqual([200, "appQuantitiesChanged"])
    expect(wrote(saved.db)[0]!.values).toEqual(["o1", "a1", month, 1550, null])
    expect(mocks.emitFromContext.mock.calls[0]![1]).toMatchObject({
      event_type: "billing.budget.set",
      event_metadata: { warn_cents: 1550, limit_cents: null, currency: "usd" },
    })
    expect(saved.context.waited).toHaveLength(1)
  })

  it.each([
    { warn: "1.555", limit: "" },
    { warn: "-1", limit: "" },
    { warn: "", limit: "lots" },
    { warn: "20", limit: "10" },
  ])("refuses %j", async (form) => {
    const { status: code, db } = await run(budgetSet.onRequestPost, { form })
    expect(code).toBe(400)
    expect(wrote(db)).toEqual([])
  })
})

describe("billing", () => {
  it("summarises each app with what is accepted, any shortfall, and Cancel for billing roles", async () => {
    const { body } = await run(summary.onRequestGet)
    expect(body).toContain("&lt;b&gt;Wiki&lt;/b&gt;")
    expect(body).toContain("pro x 10")
    expect(body).toContain("3 over on &lt;i&gt;pro&lt;/i&gt;")
    expect(body).toContain("/billing/subscriptions/s1/cancel")
    expect((await run(summary.onRequestGet, { role: "admin" })).body).not.toContain("/cancel")
  })

  it("refreshes the page after cancelling, and refuses another organisation's subscription", async () => {
    expect((await run(cancel.onRequestPost, { form: {} })).trigger).toBe("billingChanged")
    const other = await run(cancel.onRequestPost, { form: {}, db: dbWith({ sub: subscription({ org_uuid: "o2" }) }) })
    expect(other.status).toBe(404)
    expect(mocks.cancelSubscription).toHaveBeenCalledTimes(1)
  })
})
