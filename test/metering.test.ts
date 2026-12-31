import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BillingProvider } from "../src/billing.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const mocks = vi.hoisted(() => ({ emit: vi.fn() }))
vi.mock("../src/hooks/dispatch.js", () => ({ emit: mocks.emit }))
const {
  chargeCompletedMonths,
  describeMeter,
  estimateCharges,
  listMeters,
  meterCost,
  monthlyQuantity,
  quantityOver,
  removeMeter,
  setMeter,
} = await import("../src/metering.js")

const storage: AppMeterRow = {
  app_uuid: "a1",
  metric: "storage_gb",
  label: "Storage",
  unit: "GB",
  meter_type: "level",
  unit_cents: "20",
  block_size: "1000",
  block_cents: 10000,
  trial_allowance: "2",
  created_day: "2026-01-01",
}
const calls: AppMeterRow = {
  ...storage,
  metric: "api_calls",
  label: "API calls",
  unit: "call",
  meter_type: "total",
  block_size: null,
  block_cents: null,
}
const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const broken = () => new FakeDb().on(/./, pgError("08006"))
const always = { from: "2026-01-01", to: null }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("meterCost", () => {
  it.each([
    ["0", 0],
    ["300", 6000],
    ["500", 10000],
    ["700", 10000],
    ["1000", 10000],
    ["1200", 14000],
    ["1700", 20000],
  ])("charges %s GB the cheapest mix of blocks and units", (quantity, cents) => {
    expect(meterCost(storage, quantity)).toBe(cents)
  })

  it("charges per unit without a block, rounding once at the end", () => {
    expect(meterCost({ ...calls, unit_cents: "2.5" }, "3")).toBe(8)
    expect(meterCost({ ...calls, unit_cents: "0.1" }, "3")).toBe(0)
    expect(meterCost({ ...calls, unit_cents: "0.1" }, "1000000")).toBe(100000)
  })
})

describe("quantityOver", () => {
  const day = (n: number, quantity: string, max = quantity, last = max) => ({
    day: `2027-04-${String(n).padStart(2, "0")}`,
    quantity,
    max,
    last,
  })
  const april = (type: "total" | "level", days: ReturnType<typeof day>[], window: { from: string; to: string | null } = always) =>
    quantityOver(type, "2027-04-01", days, window)
  const everyDay = (quantity: string) => Array.from({ length: 30 }, (_, i) => day(i + 1, quantity))

  it("adds up a total", () => {
    expect(april("total", everyDay("10"))).toBe("300")
  })

  it("averages a level over the whole month", () => {
    expect(april("level", everyDay("50"))).toBe("50")
    expect(april("level", [day(16, "100")])).toBe("50")
  })

  it("keeps a level from the month before until it changes", () => {
    const earlier = { day: "2027-02-10", quantity: "80", max: "80", last: "80" }
    expect(april("level", [earlier])).toBe("80")
    expect(april("level", [earlier, day(16, "20")])).toBe("50")
    expect(april("total", [earlier])).toBe("0")
  })

  it("counts the highest level reported in a day", () => {
    expect(april("level", [day(1, "90", "60")])).toBe("60")
  })

  it("carries on from the last level of a day, not the highest", () => {
    // 60 GB for one day, all deleted that evening.
    expect(april("level", [day(1, "60", "60", "0")])).toBe("2")
    expect(april("level", [{ day: "2027-03-31", quantity: "60", max: "60", last: "0" }])).toBe("0")
  })

  it("counts only days inside the window, whose last day is left out", () => {
    const window = { from: "2027-04-11", to: "2027-04-21" }
    expect(april("total", everyDay("10"), window)).toBe("100")
    expect(april("level", everyDay("60"), window)).toBe("20")
  })
})

describe("monthlyQuantity", () => {
  it("reads the month and the last report before it", async () => {
    const db = new FakeDb().on(/FROM usage_rollups/, {
      rows: [{ day: "2027-01-20", quantity: "5.000000000000", max: "5.000000000000", last: "5" }],
    })
    expect(await monthlyQuantity(db.client, storage, "o1", "2027-02-01", always)).toEqual({ success: true, quantity: "5", status: 200 })
    expect(db.calls[0]!.values).toEqual(["a1", "o1", "storage_gb", "2027-02-01", "2027-03-01"])
    expect((await monthlyQuantity(broken().client, storage, "o1", "2027-02-01", always)).status).toBe(500)
  })
})

describe("setMeter", () => {
  const input = {
    metric: "storage_gb",
    label: "Storage",
    unit: "GB",
    meter_type: "level",
    unit_cents: "20",
    block_size: "1000",
    block_cents: "10000",
    trial_allowance: "2",
  }
  const dbWith = (priced = true) =>
    new FakeDb().on(/FROM billing_pricing/, { rows: priced ? [{ currency: "usd" }] : [] }).on(/INSERT INTO app_meters/, { rowCount: 1 })

  it("saves a meter, with or without a block and a trial allowance", async () => {
    const db = dbWith()
    expect(await setMeter(db.client, "a1", input)).toEqual({ success: true, status: 200 })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["a1", "storage_gb", "Storage", "GB", "level", "20", "1000", 10000, "2"])
    expect(issued(db, /INSERT/)[0]!.text).not.toMatch(/created_at = /)
    const plain = dbWith()
    await setMeter(plain.client, "a1", { ...input, block_size: "", block_cents: "", trial_allowance: "" })
    expect(issued(plain, /INSERT/)[0]!.values.slice(6)).toEqual([null, null, null])
  })

  it.each([
    [{ metric: "Storage GB" }],
    [{ label: " " }],
    [{ unit: "" }],
    [{ meter_type: "average" }],
    [{ unit_cents: "0" }],
    [{ unit_cents: "-1" }],
    [{ unit_cents: "1e3" }],
    [{ block_size: "" }],
    [{ block_cents: "" }],
    [{ block_size: "0" }],
    [{ block_cents: "99.5" }],
    [{ trial_allowance: "two" }],
    // No cheaper than 1,000 single units.
    [{ block_cents: "20000" }],
  ])("rejects %j without storing anything", async (bad) => {
    const db = dbWith()
    expect((await setMeter(db.client, "a1", { ...input, ...bad })).status).toBe(400)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it("needs the app to have a price first, for the currency", async () => {
    expect((await setMeter(dbWith(false).client, "a1", input)).status).toBe(409)
    expect((await setMeter(broken().client, "a1", input)).status).toBe(500)
  })
})

describe("listMeters and removeMeter", () => {
  it("lists the app's meters", async () => {
    const db = new FakeDb().on(/FROM app_meters/, { rows: [{ ...storage, block_cents: "10000" }] })
    expect(await listMeters(db.client, "a1")).toEqual({ success: true, meters: [storage], status: 200 })
    expect((await listMeters(broken().client, "a1")).status).toBe(500)
  })

  it("removes one", async () => {
    expect((await removeMeter(new FakeDb().on(/DELETE FROM app_meters/, { rowCount: 1 }).client, "a1", "x")).status).toBe(200)
    expect((await removeMeter(new FakeDb().on(/DELETE FROM app_meters/, { rowCount: 0 }).client, "a1", "x")).status).toBe(404)
    expect((await removeMeter(broken().client, "a1", "x")).status).toBe(500)
  })

  it("describes a price in words", () => {
    expect(describeMeter(storage, "usd")).toBe("$0.20 per GB, or $100.00 per 1,000 GB")
    expect(describeMeter(calls, "usd")).toBe("$0.20 per call")
  })
})

const sub = {
  org_uuid: "o1",
  app_uuid: "a1",
  app_name: "Demo",
  provider_subscription_id: "sub_1",
  status: "active",
  start_day: "2026-06-01",
  from_day: "2026-06-01",
  to_day: null as string | null,
}
const pending = {
  org_uuid: "o1",
  app_uuid: "a1",
  metric: "storage_gb",
  charge_month: "2027-01-01",
  provider_subscription_id: "sub_1",
  amount_cents: "6000",
  currency: "usd",
  description: "Storage",
  provider_customer_id: "cus_1",
  invoice_now: false,
}

function chargeDb(
  opts: { subs?: object[]; charged?: object[]; pending?: object[]; level?: string; limit?: number; meters?: object[] } = {}
): FakeDb {
  return new FakeDb()
    .on(/INSERT INTO usage_charges/, { rowCount: 1 })
    .on(/UPDATE usage_charges/, { rowCount: 1 })
    .on(/FROM usage_charges c/, { rows: opts.pending ?? [] })
    .on(/FROM usage_charges/, { rows: opts.charged ?? [] })
    .on(/FROM subscriptions s/, { rows: opts.subs ?? [sub] })
    .on(/FROM app_meters/, { rows: opts.meters ?? [storage] })
    .on(/FROM app_budgets/, (values) => ({
      // The limit was raised in February.
      rows:
        opts.limit === undefined
          ? []
          : [{ budget_month: values[2], warn_cents: null, limit_cents: String(values[2]) < "2027-02-01" ? opts.limit : 999999 }],
    }))
    .on(/FROM billing_pricing/, { rows: [{ currency: "usd" }] })
    .on(/FROM usage_rollups/, {
      rows: [{ day: "2026-12-01", quantity: opts.level ?? "300", max: opts.level ?? "300", last: opts.level ?? "300" }],
    })
}
const fakeProvider = () => {
  const provider = {
    createInvoiceItem: vi.fn(async (_input: object) => ({ id: "ii_1" })),
    createInvoice: vi.fn(async (_input: object) => ({ id: "in_1", itemIds: ["ii_a", "ii_b"] })),
  }
  return { ...provider, asProvider: provider as unknown as BillingProvider }
}
const onThe = (day: string) => new Date(`${day}T00:00:00Z`)

describe("chargeCompletedMonths: working out charges", () => {
  const stored = async (db: FakeDb, day: string) => {
    await chargeCompletedMonths(db.client, fakeProvider().asProvider, onThe(day))
    return issued(db, /INSERT INTO usage_charges/).map((call) => call.values.slice(2, 7))
  }

  it("waits until the 2nd, and catches up when a run was missed", async () => {
    expect(await stored(chargeDb(), "2027-02-01")).toEqual([])
    const january = [["storage_gb", "2027-01-01", "sub_1", "300", 6000]]
    expect(await stored(chargeDb(), "2027-02-02")).toEqual(january)
    expect(await stored(chargeDb(), "2027-02-09")).toEqual(january)
  })

  it("charges each month once", async () => {
    expect(
      await stored(
        chargeDb({ charged: [{ metric: "storage_gb", charge_month: "2027-01-01", provider_subscription_id: "sub_1" }] }),
        "2027-02-02"
      )
    ).toEqual([])
  })

  it("does not count a free trial, or time before the subscription", async () => {
    // The first counted day is the 17th, so 15 of 31 days.
    expect(await stored(chargeDb({ subs: [{ ...sub, from_day: "2027-01-17" }], level: "310" }), "2027-02-02")).toEqual([
      ["storage_gb", "2027-01-01", "sub_1", "150", 3000],
    ])
    expect(await stored(chargeDb({ subs: [{ ...sub, from_day: "2027-02-01" }] }), "2027-02-02")).toEqual([])
  })

  it("charges a cancelled subscription at once, up to the day before it ended", async () => {
    const ended = { ...sub, status: "canceled", to_day: "2027-02-15" }
    const rows = await stored(chargeDb({ subs: [ended], level: "28" }), "2027-02-15")
    expect(rows).toEqual([
      ["storage_gb", "2027-01-01", "sub_1", "28", 560],
      ["storage_gb", "2027-02-01", "sub_1", "14", 280],
    ])
  })

  it("never charges more than the limit the month had, even if it was raised since", async () => {
    expect(await stored(chargeDb({ limit: 5000 }), "2027-02-02")).toEqual([["storage_gb", "2027-01-01", "sub_1", "300", 5000]])
    const db = chargeDb({ limit: 5000 })
    await chargeCompletedMonths(db.client, fakeProvider().asProvider, onThe("2027-02-02"))
    expect(issued(db, /INSERT INTO usage_charges/)[0]!.values.at(-1)).toContain("held to your limit")
  })

  it("shares the limit between metrics in name order, and with an earlier subscription that month", async () => {
    const meters = [calls, storage]
    const amounts = async (opts: object) => (await stored(chargeDb({ meters, ...opts }), "2027-02-02")).map((row) => row[4])
    // Neither is reported in January: storage carries on from December at 6000, and calls come to nothing.
    expect(await amounts({ limit: 5000 })).toEqual([0, 5000])
    const earlier = { metric: "storage_gb", charge_month: "2027-01-01", provider_subscription_id: "sub_0", amount_cents: "3000" }
    expect(await amounts({ limit: 5000, charged: [earlier] })).toEqual([0, 2000])
    expect(await amounts({ limit: 5000, charged: [{ ...earlier, amount_cents: "9000" }] })).toEqual([0, 0])
  })

  it("carries on when one subscription fails", async () => {
    const db = chargeDb({ subs: [{ ...sub, app_uuid: "bad" }, sub] })
    const query = async (text: string, values: unknown[] = []) => {
      if (/FROM app_meters/.test(text) && values[0] === "bad") throw new Error("one failed")
      return db.client.query(text, values)
    }
    const result = await chargeCompletedMonths({ query } as unknown as DbClient, fakeProvider().asProvider, onThe("2027-02-02"))
    expect(result.success).toBe(true)
    expect(issued(db, /INSERT INTO usage_charges/)).toHaveLength(1)
  })

  it("maps a DB error to 500", async () => {
    expect((await chargeCompletedMonths(broken().client, fakeProvider().asProvider, onThe("2027-02-02"))).status).toBe(500)
  })
})

describe("chargeCompletedMonths: sending charges", () => {
  const send = async (rows: object[], provider = fakeProvider()) => {
    const db = chargeDb({ subs: [], pending: rows })
    const result = await chargeCompletedMonths(db.client, provider.asProvider, onThe("2027-02-02"))
    return { result, provider, updates: issued(db, /UPDATE usage_charges/) }
  }

  it("adds a monthly plan's charge to its next invoice", async () => {
    const { result, provider, updates } = await send([pending])
    expect(result).toMatchObject({ success: true, charged: 1 })
    expect(provider.createInvoiceItem).toHaveBeenCalledWith({
      customerId: "cus_1",
      subscriptionId: "sub_1",
      amountCents: 6000,
      currency: "usd",
      description: "Storage",
      idempotencyKey: "usage:o1:a1:storage_gb:2027-01-01:sub_1",
    })
    expect(provider.createInvoice).not.toHaveBeenCalled()
    expect(updates).toHaveLength(1)
    expect(updates[0]!.text).toMatch(/invoiced_at = /)
    expect(updates[0]!.values.at(-1)).toBe("ii_1")
    expect(mocks.emit.mock.calls[0]![2]).toMatchObject({
      event_type: "billing.usage.charged",
      target_org_uuid: "o1",
      target_app_uuid: "a1",
    })
  })

  it("invoices a yearly plan or an ended subscription now, with every charge on one invoice", async () => {
    const now = { ...pending, invoice_now: true }
    const { result, provider, updates } = await send([now, { ...now, metric: "api_calls", amount_cents: "50" }])
    expect(result).toMatchObject({ charged: 2 })
    expect(provider.createInvoiceItem).not.toHaveBeenCalled()
    expect(provider.createInvoice).toHaveBeenCalledTimes(1)
    expect(provider.createInvoice).toHaveBeenCalledWith({
      subscriptionId: "sub_1",
      customerId: "cus_1",
      idempotencyKey: "usage-invoice:o1:a1:2027-01-01:sub_1",
      charges: [
        { amountCents: 6000, currency: "usd", description: "Storage", idempotencyKey: "usage:o1:a1:storage_gb:2027-01-01:sub_1" },
        { amountCents: 50, currency: "usd", description: "Storage", idempotencyKey: "usage:o1:a1:api_calls:2027-01-01:sub_1" },
      ],
    })
    expect(updates.map((call) => call.values.at(-1))).toEqual(["ii_a", "ii_b"])
  })

  it("leaves a failed charge for the next run, with the same key, and sends the rest", async () => {
    const provider = fakeProvider()
    provider.createInvoiceItem.mockRejectedValueOnce(new Error("stripe down"))
    const first = await send([pending, { ...pending, org_uuid: "o2" }], provider)
    expect(first.result).toMatchObject({ success: true, charged: 1 })
    expect(first.updates).toHaveLength(1)
    await send([pending], provider)
    const keys = provider.createInvoiceItem.mock.calls.map(([input]) => (input as { idempotencyKey: string }).idempotencyKey)
    expect(keys[2]).toBe(keys[0])
  })

  it("marks nothing as sent when the invoice fails", async () => {
    const provider = fakeProvider()
    provider.createInvoice.mockRejectedValueOnce(new Error("stripe down"))
    const { result, updates } = await send([{ ...pending, invoice_now: true }], provider)
    expect(result).toMatchObject({ success: true, charged: 0 })
    expect(updates).toEqual([])
  })
})

describe("estimateCharges", () => {
  it("works out this month so far", async () => {
    // 310 GB for the first 10 of 31 days.
    const result = await estimateCharges(chargeDb({ level: "310" }).client, "a1", "o1", onThe("2027-01-10"))
    expect(result).toMatchObject({ success: true, currency: "usd", charges: [{ metric: "storage_gb", quantity: "100", cents: 2000 }] })
    expect(await estimateCharges(chargeDb({ level: "310", limit: 500 }).client, "a1", "o1", onThe("2027-01-10"))).toMatchObject({
      charges: [{ cents: 500 }],
    })
  })

  it("is empty without a live subscription, and 500 for a DB error", async () => {
    expect(await estimateCharges(chargeDb({ subs: [] }).client, "a1", "o1")).toMatchObject({ success: true, charges: [] })
    expect((await estimateCharges(broken().client, "a1", "o1")).status).toBe(500)
  })
})

describe("a free block", () => {
  it("is refused", async () => {
    const free = {
      metric: "gb",
      label: "GB",
      unit: "GB",
      meter_type: "level",
      unit_cents: "20",
      block_size: "10",
      block_cents: "0",
      trial_allowance: "",
    }
    expect(await setMeter(new FakeDb().client, "a1", free)).toMatchObject({ success: false, status: 400 })
  })
})

it("invoices at once when a cancellation is already booked, as there may be no next invoice", async () => {
  const db = new FakeDb().on(/./, { rows: [] })
  await chargeCompletedMonths(db.client, {} as never)
  expect(db.calls.find((c) => /AS invoice_now/.test(c.text))!.text).toMatch(/cancel_at IS NOT NULL/)
})
