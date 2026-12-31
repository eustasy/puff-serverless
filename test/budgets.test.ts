import { beforeEach, describe, expect, it, vi } from "vitest"
import { FakeDb, pgError } from "./helpers/fake-db.js"
import { fakeEnv } from "./helpers/fake-env.js"

const mocks = vi.hoisted(() => ({ sendBudgetEmail: vi.fn(), emit: vi.fn() }))
vi.mock("../src/mailer.js", () => ({ sendBudgetEmail: mocks.sendBudgetEmail }))
vi.mock("../src/hooks/dispatch.js", () => ({ emit: mocks.emit }))
const { budgetFor, projectedCost, sendAllBudgetWarnings, sendBudgetWarnings, setBudget, usageState } = await import("../src/budgets.js")

const app = { app_uuid: "a1", app_name: "Demo" }
const env = fakeEnv()
const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const broken = () => new FakeDb().on(/./, pgError("08006"))
const onThe = (day: string) => new Date(`${day}T10:00:00Z`)
const first = onThe("2027-01-01")

const storage = {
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
const calls = { ...storage, metric: "api_calls", meter_type: "total", unit_cents: "10", block_size: null, block_cents: null }

interface State {
  status?: string
  /** What was reported on 1 January, by metric. */
  use?: Record<string, string>
  days?: object[]
  meters?: object[]
  budget?: { warn_cents?: number | null; limit_cents?: number | null; budget_month?: string } | null
  billed?: string
  since_start?: string
  claimed?: boolean
}
function dbWith(state: State = {}): FakeDb {
  const { status = "active", budget = null } = state
  return new FakeDb()
    .on(/INSERT INTO app_budgets/, { rowCount: 1 })
    .on(/UPDATE app_budgets SET (warned_at|limit_reached_at) = \$/, { rows: (state.claimed ?? true) ? [{ app_uuid: "a1" }] : [] })
    .on(/UPDATE app_budgets/, { rowCount: 1 })
    .on(/FROM app_budgets b/, {
      rows: [
        { org_uuid: "bad", ...app },
        { org_uuid: "o1", ...app },
      ],
    })
    .on(/FROM app_budgets/, { rows: budget ? [{ budget_month: "2027-01-01", warn_cents: null, limit_cents: null, ...budget }] : [] })
    .on(/FROM subscriptions s/, {
      rows:
        status === "none"
          ? []
          : [
              {
                org_uuid: "o1",
                app_uuid: "a1",
                provider_subscription_id: "sub_1",
                status,
                start_day: "2026-12-20",
                from_day: status === "trialing" ? "2027-01-11" : "2026-12-20",
                to_day: status === "canceled" ? "2027-01-01" : null,
              },
            ],
    })
    .on(/FROM app_meters/, { rows: state.meters ?? [storage] })
    .on(/FROM billing_pricing/, { rows: [{ currency: "usd" }] })
    .on(/FROM usage_charges/, {
      rows: state.billed
        ? [{ metric: "storage_gb", charge_month: "2027-01-01", provider_subscription_id: "sub_0", amount_cents: state.billed }]
        : [],
    })
    .on(/sum\(quantity\)/, { rows: [{ quantity: state.since_start ?? "0" }] })
    .on(/FROM usage_rollups/, (values) => {
      if (state.days) return { rows: state.days }
      const quantity = state.use?.[String(values[2])]
      return { rows: quantity ? [{ day: "2027-01-01", quantity, max: quantity, last: quantity }] : [] }
    })
    .on(/FROM organisation_members/, { rows: [{ email_address: "own@x.example" }, { email_address: "bill@x.example" }] })
    .on(/FROM organisations/, { rows: [{ org_name: "Acme" }] })
}
const stateOf = async (state: State, metric = "storage_gb", now = first) => usageState(dbWith(state).client, app, "o1", metric, now)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendBudgetEmail.mockResolvedValue({ success: true, status: 200 })
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("usageState during a free trial", () => {
  it.each([
    ["1.5", { state: "ok", reason: null, used: "1.5", remaining: "0.5" }],
    ["2", { state: "blocked", reason: "trial", used: "2", remaining: "0" }],
    ["5", { state: "blocked", reason: "trial", used: "5", remaining: "0" }],
  ])("limits a level of %s GB to what is held", async (held, expected) => {
    expect(await stateOf({ status: "trialing", use: { storage_gb: held } })).toMatchObject({ success: true, ...expected })
  })

  it("counts a total since the subscription began, across months", async () => {
    const db = dbWith({ status: "trialing", meters: [calls], since_start: "1.25" })
    expect(await usageState(db.client, app, "o1", "api_calls", first)).toMatchObject({ used: "1.25", remaining: "0.75" })
    expect(issued(db, /sum\(quantity\)/)[0]!.values).toEqual(["a1", "o1", "api_calls", "2026-12-20"])
  })

  it("has no limit when none is set, or once the trial is over", async () => {
    const meters = [{ ...storage, trial_allowance: null }]
    expect(await stateOf({ status: "trialing", meters, use: { storage_gb: "5" } })).toMatchObject({ state: "ok", remaining: null })
    expect(await stateOf({ status: "active", use: { storage_gb: "5" } })).toMatchObject({ state: "ok", remaining: null })
  })

  it("frees the space at once when a later report that day is lower", async () => {
    const days = [{ day: "2027-01-01", quantity: "3", max: "2", last: "1" }]
    expect(await stateOf({ status: "trialing", days })).toMatchObject({ state: "ok", used: "1", remaining: "1" })
  })
})

describe("usageState against a budget", () => {
  it.each([
    [6000, "200", { state: "ok", reason: null, used: "200", remaining: "100" }],
    [6000, "300", { state: "blocked", reason: "budget", used: "300", remaining: "0" }],
    [6000, "900", { state: "blocked", reason: "budget", used: "900", remaining: "0" }],
    // 300 GB costs 6000, but a block caps everything up to 1,000 GB at 10000.
    [10000, "300", { state: "ok", reason: null, used: "300", remaining: "700" }],
  ])("limit %s with %s GB held from the 1st", async (limit_cents, held, expected) => {
    expect(await stateOf({ budget: { limit_cents }, use: { storage_gb: held } })).toMatchObject({ success: true, ...expected })
  })

  it("lets more be held when there is less of the month left to pay for", async () => {
    // 200 GB costs 4000 for the month. The 2000 left buys 100 GB all month, or 100 x 31 / 10 for the last 10 days.
    const result = await stateOf({ budget: { limit_cents: 6000 }, use: { storage_gb: "200" } }, "storage_gb", onThe("2027-01-22"))
    expect(result).toMatchObject({ remaining: "310" })
  })

  it("takes the other metrics' cost off first", async () => {
    const shared = { meters: [calls, storage], use: { api_calls: "100", storage_gb: "200" }, budget: { limit_cents: 6000 } }
    // 1000 for calls and 4000 for storage leaves 1000: 50 GB, or 100 calls.
    expect(await stateOf(shared)).toMatchObject({ remaining: "50" })
    expect(await stateOf(shared, "api_calls")).toMatchObject({ used: "100", remaining: "100" })
  })

  it("counts what an earlier subscription was charged this month", async () => {
    const state = { budget: { limit_cents: 6000 }, use: { storage_gb: "200" }, billed: "1000" }
    expect(await stateOf(state)).toMatchObject({ remaining: "50" })
  })

  it("warns from the warning amount, without blocking", async () => {
    const state = { budget: { warn_cents: 5000 } }
    expect(await stateOf({ ...state, use: { storage_gb: "250" } })).toMatchObject({ state: "warning", reason: "budget", remaining: null })
    expect(await stateOf({ ...state, use: { storage_gb: "249" } })).toMatchObject({ state: "ok" })
  })

  it.each(["canceled", "paused", "none"])("is blocked without a live subscription: %s", async (status) => {
    expect(await stateOf({ status })).toMatchObject({ state: "blocked", reason: "subscription", remaining: "0" })
  })

  it("does not know a metric with no charge, and maps a DB error to 500", async () => {
    expect(await stateOf({}, "other")).toMatchObject({ success: false, status: 404 })
    expect((await usageState(broken().client, app, "o1", "storage_gb")).status).toBe(500)
  })
})

describe("projectedCost and budgetFor", () => {
  it("adds up every metric as if today's levels were kept", async () => {
    const db = dbWith({ meters: [calls, storage], use: { api_calls: "100", storage_gb: "200" }, billed: "7" })
    expect(await projectedCost(db.client, app, "o1", first)).toEqual({ success: true, cents: 5007, status: 200 })
    expect(await projectedCost(dbWith({ status: "trialing", use: { storage_gb: "2" } }).client, app, "o1", first)).toMatchObject({
      cents: 0,
    })
    expect((await projectedCost(broken().client, app, "o1")).status).toBe(500)
  })

  it("reads the newest budget on or before a month", async () => {
    const db = dbWith({ budget: { limit_cents: 5, budget_month: "2026-11-01" } })
    expect(await budgetFor(db.client, "o1", "a1", "2027-01-01")).toMatchObject({ budget: { limit_cents: 5, warn_cents: null } })
    expect(db.calls[0]!.text).toMatch(/budget_month <= \$3[\s\S]*ORDER BY budget_month DESC LIMIT 1/)
    expect(await budgetFor(dbWith().client, "o1", "a1", "2027-01-01")).toMatchObject({ budget: null })
    expect((await budgetFor(broken().client, "o1", "a1", "2027-01-01")).status).toBe(500)
  })
})

describe("setBudget", () => {
  const set = async (state: State, warn_cents: number | null, limit_cents: number | null) => {
    const db = dbWith(state)
    const { status } = await setBudget(db.client, app, "o1", { warn_cents, limit_cents }, first)
    return { status, stored: issued(db, /INSERT INTO app_budgets/).map((call) => call.values) }
  }

  it("stores it for this month onwards", async () => {
    expect(await set({}, 5000, 6000)).toEqual({ status: 200, stored: [["o1", "a1", "2027-01-01", 5000, 6000]] })
    // Removing one is stored too, so that earlier months keep theirs.
    expect((await set({}, null, null)).stored).toEqual([["o1", "a1", "2027-01-01", null, null]])
    expect((await set({ status: "none" }, null, 0)).status).toBe(200)
  })

  it.each([
    [7000, 6000],
    [0, null],
    [-1, null],
    [1.5, null],
    [null, -1],
    [null, Number.NaN],
  ])("rejects a warning of %s with a limit of %s", async (warn, limit) => {
    expect(await set({}, warn, limit)).toEqual({ status: 400, stored: [] })
  })

  it("does not let the limit go below what the month is due to cost", async () => {
    const use = { storage_gb: "200" }
    expect(await set({ use }, null, 3999)).toEqual({ status: 409, stored: [] })
    expect((await set({ use }, null, 4000)).status).toBe(200)
    expect((await set({ use, status: "trialing" }, null, 1)).status).toBe(200)
    // Already over a lower limit, which is all that will be charged: raising it is always allowed.
    expect((await set({ use, budget: { limit_cents: 1000 } }, null, 2000)).status).toBe(200)
    expect((await set({ use, budget: { limit_cents: 1000 } }, null, 999)).status).toBe(409)
  })

  it("maps a DB error to 500", async () => {
    expect((await setBudget(broken().client, app, "o1", { warn_cents: null, limit_cents: 1 })).status).toBe(500)
  })
})

describe("sendBudgetWarnings", () => {
  const send = async (state: State) => {
    const db = dbWith(state)
    return { db, result: await sendBudgetWarnings(db.client, env, app, "o1", first) }
  }
  const due = { budget: { warn_cents: 5000 }, use: { storage_gb: "250" } }

  it("emails each owner and billing member once the projected cost reaches the warning", async () => {
    const { result } = await send(due)
    expect(result).toEqual({ success: true, sent: ["warning"], status: 200 })
    expect(mocks.sendBudgetEmail.mock.calls.map((call) => call[1])).toEqual(["own@x.example", "bill@x.example"])
    expect(mocks.sendBudgetEmail.mock.calls[0]![2]).toMatchObject({
      org_name: "Acme",
      app_name: "Demo",
      kind: "warning",
      amount_cents: 5000,
      projected_cents: 5000,
      currency: "usd",
    })
    expect(mocks.emit).toHaveBeenCalledTimes(1)
    expect(mocks.emit.mock.calls[0]![2]).toMatchObject({
      event_type: "billing.budget.reached",
      target_org_uuid: "o1",
      target_app_uuid: "a1",
    })
  })

  it("sends one email, about the limit, when both are reached", async () => {
    const { db, result } = await send({ budget: { warn_cents: 5000, limit_cents: 6000 }, use: { storage_gb: "400" } })
    expect(result).toMatchObject({ sent: ["limit"] })
    expect(mocks.sendBudgetEmail.mock.calls[0]![2]).toMatchObject({ kind: "limit", amount_cents: 6000 })
    expect(issued(db, /SET limit_reached_at = \$/)[0]!.text).toMatch(/warned_at = COALESCE/)
  })

  it("claims each email once a month, and starts again with the month", async () => {
    const again = await send({ ...due, claimed: false })
    expect(again.result).toMatchObject({ sent: [] })
    expect(mocks.sendBudgetEmail).not.toHaveBeenCalled()
    expect(issued(again.db, /SET warned_at = \$/)[0]!.text).toMatch(/warned_at IS NULL/)
    expect(issued(again.db, /INSERT/)).toEqual([])
    // Carried over from an earlier month: this month gets a row of its own to claim.
    const { db } = await send({ ...due, budget: { warn_cents: 5000, budget_month: "2026-12-01" } })
    expect(issued(db, /INSERT INTO app_budgets/)[0]!.values).toEqual(["o1", "a1", "2027-01-01", 5000, null])
    expect(issued(db, /INSERT INTO app_budgets/)[0]!.text).toMatch(/DO NOTHING/)
  })

  it("gives the claim back when no email could be sent", async () => {
    mocks.sendBudgetEmail.mockResolvedValue({ error: true, message: "down", status: 502 })
    const { db, result } = await send(due)
    expect(result).toMatchObject({ sent: [] })
    expect(issued(db, /SET warned_at = NULL/)).toHaveLength(1)
    expect(mocks.emit).not.toHaveBeenCalled()
  })

  it.each([
    { ...due, use: { storage_gb: "249" } },
    { ...due, budget: null },
    { ...due, status: "trialing" },
    { ...due, status: "canceled" },
    // A limit of nothing is a choice, not news.
    { budget: { limit_cents: 0 } },
  ])("sends nothing for %j", async (state) => {
    expect((await send(state)).result).toMatchObject({ success: true, sent: [] })
    expect(mocks.sendBudgetEmail).not.toHaveBeenCalled()
  })

  it("maps a DB error to 500", async () => {
    expect((await sendBudgetWarnings(broken().client, env, app, "o1")).status).toBe(500)
  })

  it("checks every organisation with a budget, even after one fails", async () => {
    const db = dbWith(due)
    const query = async (text: string, values: unknown[] = []) => {
      if (values[0] === "bad") throw new Error("one failed")
      return db.client.query(text, values)
    }
    expect(await sendAllBudgetWarnings({ query } as unknown as DbClient, env)).toEqual({ success: true, checked: 1, status: 200 })
    expect((await sendAllBudgetWarnings(broken().client, env)).status).toBe(500)
  })
})

it("finishes even if a block costs nothing", async () => {
  const free = { ...storage, block_size: "1000", block_cents: 0 }
  expect(await stateOf({ meters: [free], budget: { limit_cents: 6000 }, use: { storage_gb: "1" } })).toMatchObject({ state: "ok" })
})
