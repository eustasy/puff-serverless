import { describe, it, expect, vi } from "vitest"
import { acceptQuantity, listSubscriptionItems, startSubscriptionCheckout, syncSubscriptionItems } from "../src/app-subscriptions.js"
import type { BillingProvider, ProviderSubscription } from "../src/billing.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const bands = (unit_cents: string, up_to: number | null = null) => [{ up_to, unit_cents, flat_cents: "0" }]
const price = (tier: string, over = {}) => ({
  tier,
  provider_price_id: `price_${tier}`,
  billing_interval: "month",
  currency: "usd",
  price_bands: bands("1000"),
  ...over,
})

const providerSub = (over: Partial<ProviderSubscription> = {}): ProviderSubscription => ({
  id: "sub_ext",
  status: "active",
  current_period_start: new Date(0),
  current_period_end: new Date(0),
  trial_end: null,
  cancel_at: null,
  canceled_at: null,
  created_at: new Date(0),
  items: [
    { id: "si_basic", price_id: "price_basic", quantity: 40 },
    { id: "si_pro", price_id: "price_pro", quantity: 13 },
  ],
  ...over,
})

const fakeProvider = (over: Partial<BillingProvider> = {}) =>
  ({
    createCheckoutSession: vi.fn(async () => ({ id: "cs_1", url: "https://checkout.example/cs_1" })),
    setItemQuantity: vi.fn(async () => providerSub()),
    ...over,
  }) as unknown as BillingProvider
const throwing = () =>
  vi.fn(async () => {
    throw new Error("card declined")
  })

describe("startSubscriptionCheckout", () => {
  const input = {
    org_uuid: "o1",
    app: { app_uuid: "a1", app_default_trial_days: 14 },
    quantities: { basic: 40, pro: 10 },
    customerId: "cus_1",
    successUrl: "https://ok",
    cancelUrl: "https://no",
  }
  const tiers = [
    { tier: "basic", kind: "seat" },
    { tier: "pro", kind: "floating" },
  ]
  const dbWith = (opts: { status?: string; people?: object[]; tiers?: object[]; prices?: object[]; meters?: object[] } = {}) =>
    new FakeDb()
      .on(/DISTINCT ON/, {
        rows: opts.people ?? [
          { tier: "basic", people: 40 },
          { tier: "pro", people: 10 },
        ],
      })
      .on(/FROM subscriptions/, { rows: opts.status ? [{ status: opts.status }] : [] })
      .on(/FROM app_meters/, { rows: opts.meters ?? [] })
      .on(/FROM app_tiers/, { rows: opts.tiers ?? tiers })
      .on(/FROM billing_pricing/, { rows: opts.prices ?? [price("basic"), price("pro")] })

  it("sends one line per tier", async () => {
    const provider = fakeProvider()
    expect(await startSubscriptionCheckout(dbWith().client, provider, input)).toMatchObject({
      success: true,
      checkoutUrl: "https://checkout.example/cs_1",
    })
    expect(provider.createCheckoutSession).toHaveBeenCalledWith({
      customerId: "cus_1",
      lines: [
        { priceId: "price_basic", quantity: 40 },
        { priceId: "price_pro", quantity: 10 },
      ],
      trialDays: 14,
      successUrl: "https://ok",
      cancelUrl: "https://no",
      metadata: { org_uuid: "o1", app_uuid: "a1" },
    })
  })

  it("needs a trial limit on every metered charge before starting a free trial", async () => {
    const meter = (trial_allowance: string | null) => ({
      metric: "gb",
      unit_cents: "20",
      block_size: null,
      block_cents: null,
      trial_allowance,
    })
    const attempt = async (meters: object[], days: number | null = 14) => {
      const provider = fakeProvider()
      const app = { ...input.app, app_default_trial_days: days }
      const { status } = await startSubscriptionCheckout(dbWith({ meters }).client, provider, { ...input, app })
      return { status, asked: vi.mocked(provider.createCheckoutSession).mock.calls.length }
    }
    expect(await attempt([meter("2"), meter(null)])).toEqual({ status: 409, asked: 0 })
    expect(await attempt([meter("2")])).toEqual({ status: 200, asked: 1 })
    expect(await attempt([meter(null)], null)).toEqual({ status: 200, asked: 1 })
  })

  it("always sends a quantity of 1 for a fixed-price tier", async () => {
    const provider = fakeProvider()
    const db = dbWith({ people: [{ tier: "basic", people: 9 }], tiers: [{ tier: "basic", kind: "usage" }] })
    await startSubscriptionCheckout(db.client, provider, { ...input, quantities: { basic: 9 } })
    expect(provider.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ lines: [{ priceId: "price_basic", quantity: 1 }] })
    )
  })

  it.each<[string, Parameters<typeof dbWith>[0], Record<string, number>]>([
    ["nobody is on the access list", { people: [] }, {}],
    ["a listed tier has no quantity", {}, { basic: 40 }],
    ["a quantity is below 1", {}, { basic: 40, pro: 0 }],
    ["a quantity is not whole", {}, { basic: 40, pro: 1.5 }],
    ["a tier is not listed", {}, { basic: 40, pro: 10, gold: 1 }],
    ["a tier has no price", { prices: [price("basic")] }, { basic: 40, pro: 10 }],
    [
      "the price does not cover the quantity",
      { prices: [price("basic"), price("pro", { price_bands: bands("900", 5) })] },
      { basic: 40, pro: 10 },
    ],
  ])("returns 400 when %s", async (_name, state, quantities) => {
    const provider = fakeProvider()
    expect((await startSubscriptionCheckout(dbWith(state).client, provider, { ...input, quantities })).status).toBe(400)
    expect(provider.createCheckoutSession).not.toHaveBeenCalled()
  })

  it.each([
    ["canceled", 200],
    ["incomplete", 200],
    ["past_due", 409],
    ["paused", 409],
    ["active", 409],
  ])("with a %s subscription returns %i", async (status, expected) => {
    expect((await startSubscriptionCheckout(dbWith({ status }).client, fakeProvider(), input)).status).toBe(expected)
  })

  it("does not give a second free trial", async () => {
    const provider = fakeProvider()
    await startSubscriptionCheckout(dbWith({ status: "canceled" }).client, provider, input)
    expect(provider.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({ trialDays: null }))
  })

  it("maps a provider error to 502 and a DB error to 500", async () => {
    const provider = fakeProvider({ createCheckoutSession: throwing() })
    expect((await startSubscriptionCheckout(dbWith().client, provider, input)).status).toBe(502)
    for (const table of [/FROM subscriptions/, /DISTINCT ON/, /FROM app_tiers/, /FROM billing_pricing/]) {
      const db = new FakeDb().on(table, pgError("08006")).on(/DISTINCT ON/, { rows: [{ tier: "basic", people: 1 }] })
      db.on(/FROM subscriptions/, { rows: [] }).on(/FROM app_tiers/, { rows: tiers })
      expect((await startSubscriptionCheckout(db.client, fakeProvider(), { ...input, quantities: { basic: 1 } })).status).toBe(500)
    }
  })
})

describe("acceptQuantity", () => {
  const input = { org_uuid: "o1", app_uuid: "a1", tier: "pro", quantity: 13, in_use: 12 }
  const item = { tier: "pro", provider_item_id: "si_pro", accepted_quantity: 10 }
  const dbWith = (opts: { items?: object[]; status?: string; prices?: object[]; kind?: string } = {}) =>
    new FakeDb()
      .on(/FROM subscriptions/, {
        rows: [{ subscription_uuid: "s1", provider_subscription_id: "sub_ext", status: opts.status ?? "active" }],
      })
      .on(/FROM app_tiers/, { rows: [{ tier: "pro", kind: opts.kind ?? "seat" }] })
      .on(/FROM billing_pricing/, { rows: opts.prices ?? [price("pro")] })
      .on(/FROM subscription_items/, { rows: opts.items ?? [item] })
      .on(/INSERT INTO subscription_items/, { rowCount: 1 })

  it("updates the existing line at the provider, then the row", async () => {
    const db = dbWith()
    const provider = fakeProvider()
    expect(await acceptQuantity(db.client, provider, input)).toEqual({ success: true, previous: 10, status: 200 })
    expect(provider.setItemQuantity).toHaveBeenCalledWith("sub_ext", {
      itemId: "si_pro",
      priceId: "price_pro",
      quantity: 13,
      prorationBehavior: "create_prorations",
    })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["s1", "pro", "si_pro", 13])
  })

  it("adds a line for a tier that has none, billing a yearly price at once", async () => {
    const db = dbWith({ items: [], prices: [price("pro", { billing_interval: "year" })] })
    const provider = fakeProvider()
    expect(await acceptQuantity(db.client, provider, input)).toMatchObject({ success: true, previous: 0 })
    expect(provider.setItemQuantity).toHaveBeenCalledWith("sub_ext", {
      itemId: null,
      priceId: "price_pro",
      quantity: 13,
      prorationBehavior: "always_invoice",
    })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["s1", "pro", "si_pro", 13])
  })

  it("stores nothing when the provider refuses", async () => {
    const db = dbWith()
    expect((await acceptQuantity(db.client, fakeProvider({ setItemQuantity: throwing() }), input)).status).toBe(502)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it.each([
    [{ quantity: 11 }, {}, 400],
    [{ quantity: -1, in_use: 0 }, {}, 400],
    [{ quantity: 12.5 }, {}, 400],
    [{ quantity: 2, in_use: 1 }, { kind: "usage" }, 400],
    [{}, { prices: [] }, 400],
    [{}, { prices: [price("pro", { price_bands: bands("1000", 12) })] }, 400],
    [{}, { status: "past_due" }, 409],
    [{}, { status: "canceled" }, 409],
  ])("refuses %j with %j", async (over, state, status) => {
    const provider = fakeProvider()
    expect((await acceptQuantity(dbWith(state).client, provider, { ...input, ...over })).status).toBe(status)
    expect(provider.setItemQuantity).not.toHaveBeenCalled()
  })

  it("can be lowered to nothing when nobody is using the tier", async () => {
    expect((await acceptQuantity(dbWith().client, fakeProvider(), { ...input, quantity: 0, in_use: 0 })).status).toBe(200)
  })

  it("maps a DB error to 500", async () => {
    expect((await acceptQuantity(new FakeDb().on(/./, pgError("08006")).client, fakeProvider(), input)).status).toBe(500)
  })
})

describe("syncSubscriptionItems", () => {
  const prices = [
    { tier: "basic", provider_price_id: "price_basic" },
    { tier: "pro", provider_price_id: "price_pro" },
  ]
  const dbWith = (rows: object[]) =>
    new FakeDb()
      .on(/FROM billing_pricing/, { rows })
      .on(/INSERT INTO subscription_items/, { rowCount: 1 })
      .on(/UPDATE subscription_items/, { rowCount: 0 })

  it("stores each line under the tier with that price and drops the rest", async () => {
    const db = dbWith(prices)
    await syncSubscriptionItems(db.client, "s1", "a1", providerSub().items)
    expect(issued(db, /INSERT/).map((call) => call.values)).toEqual([
      ["s1", "basic", "si_basic", 40],
      ["s1", "pro", "si_pro", 13],
    ])
    expect(issued(db, /UPDATE subscription_items/)[0]!.values).toEqual(["s1", ["basic", "pro"]])
  })

  it("logs and skips a line with an unknown price", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const db = dbWith(prices.slice(0, 1))
    await syncSubscriptionItems(db.client, "s1", "a1", providerSub().items)
    expect(log.mock.calls.flat().join(" ")).toContain("price_pro")
    log.mockRestore()
    expect(issued(db, /INSERT/)).toHaveLength(1)
  })
})

describe("listSubscriptionItems", () => {
  it("returns numeric quantities, and 500 for a DB error", async () => {
    const row = { subscription_uuid: "s1", tier: "pro", provider_item_id: "si", accepted_quantity: "10", warned_at: null, warned_over: "2" }
    const db = new FakeDb().on(/FROM subscription_items/, { rows: [row] })
    expect(await listSubscriptionItems(db.client, "s1")).toEqual({
      success: true,
      items: [{ ...row, accepted_quantity: 10, warned_over: 2 }],
      status: 200,
    })
    expect((await listSubscriptionItems(new FakeDb().on(/./, pgError("08006")).client, "s1")).status).toBe(500)
  })
})
