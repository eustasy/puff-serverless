import { beforeEach, describe, expect, it, vi } from "vitest"
import { FakeDb, pgError } from "./helpers/fake-db.js"
import { fakeEnv } from "./helpers/fake-env.js"

const mocks = vi.hoisted(() => ({ sendUnderLicensedEmail: vi.fn(), emit: vi.fn() }))
vi.mock("../src/mailer.js", () => ({ sendUnderLicensedEmail: mocks.sendUnderLicensedEmail }))
vi.mock("../src/hooks/dispatch.js", () => ({ emit: mocks.emit }))
const { checkAllShortfalls, checkShortfalls, listShortfalls } = await import("../src/shortfalls.js")

const app = { app_uuid: "a1", app_name: "Demo" }
const env = fakeEnv()
const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const broken = () => new FakeDb().on(/./, pgError("08006"))

interface State {
  status?: string
  in_use?: number
  accepted?: number | null
  warned_over?: number
  /** Whether the database lets this check send the warning. */
  claimed?: boolean
  recipients?: string[]
  max?: number | null
}

function dbWith(state: State = {}): FakeDb {
  const { accepted = 10, in_use = 13, warned_over = 0 } = state
  return new FakeDb()
    .on(/INSERT INTO subscription_items/, { rowCount: 1 })
    .on(/INSERT INTO seat_shortfalls/, { rowCount: 1 })
    .on(/UPDATE subscription_items SET warned_at = \$/, { rows: (state.claimed ?? true) ? [{ tier: "pro" }] : [] })
    .on(/UPDATE subscription_items/, { rowCount: 1 })
    .on(/FROM organisation_members/, { rows: (state.recipients ?? ["own@x.example"]).map((email_address) => ({ email_address })) })
    .on(/FROM organisations/, { rows: [{ org_name: "Acme" }] })
    .on(/FROM subscription_items/, {
      rows:
        accepted === null
          ? []
          : [{ subscription_uuid: "s1", tier: "pro", accepted_quantity: String(accepted), warned_over: String(warned_over) }],
    })
    .on(/FROM subscriptions/, { rows: state.status === "none" ? [] : [{ subscription_uuid: "s1", status: state.status ?? "active" }] })
    .on(/FROM billing_pricing/, {
      rows: [
        {
          tier: "pro",
          price_cents: "1000",
          currency: "usd",
          billing_interval: "month",
          price_bands: [{ up_to: state.max ?? null, unit_cents: "1000", flat_cents: "0" }],
        },
      ],
    })
    .on(/AS in_use/, { rows: [{ tier: "pro", in_use: String(in_use) }] })
    .on(/FROM app_tiers/, { rows: [{ tier: "pro", label: "Pro", kind: "seat", default_pool: null }] })
}
const check = (db: FakeDb) => checkShortfalls(db.client, env, app, "o1", new Date("2027-01-15T10:00:00Z"))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendUnderLicensedEmail.mockResolvedValue({ success: true, status: 200 })
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("listShortfalls", () => {
  it("lists tiers with more in use than accepted, and what accepting would add", async () => {
    expect(await listShortfalls(dbWith().client, "a1", "o1")).toEqual({
      success: true,
      shortfalls: [
        { tier: "pro", label: "Pro", in_use: 13, accepted: 10, over: 3, extra: { cents: 3000, currency: "usd", interval: "month" } },
      ],
      status: 200,
    })
  })

  it("counts a tier first used after subscribing as having nothing accepted", async () => {
    expect(await listShortfalls(dbWith({ accepted: null }).client, "a1", "o1")).toMatchObject({ shortfalls: [{ accepted: 0, over: 13 }] })
  })

  it("leaves the cost out when the price does not go that high", async () => {
    expect(await listShortfalls(dbWith({ max: 12 }).client, "a1", "o1")).toMatchObject({ shortfalls: [{ over: 3, extra: null }] })
  })

  it.each([{ in_use: 10 }, { in_use: 4 }, { status: "canceled" }, { status: "none" }])("lists nothing for %j", async (state) => {
    expect(await listShortfalls(dbWith(state).client, "a1", "o1")).toMatchObject({ success: true, shortfalls: [] })
  })

  it("maps a DB error to 500", async () => {
    expect((await listShortfalls(broken().client, "a1", "o1")).status).toBe(500)
  })
})

describe("checkShortfalls", () => {
  it("records today's shortfall and emails each owner and billing member once", async () => {
    const db = dbWith({ recipients: ["own@x.example", "bill@x.example"] })
    expect(await check(db)).toEqual({ success: true, warned: ["pro"], status: 200 })
    expect(issued(db, /seat_shortfalls/)[0]!.values).toEqual(["s1", "pro", "2027-01-15", 3])
    expect(issued(db, /seat_shortfalls/)[0]!.text).toMatch(/greatest\(/i)
    expect(mocks.sendUnderLicensedEmail.mock.calls.map((call) => call[1])).toEqual(["own@x.example", "bill@x.example"])
    expect(mocks.sendUnderLicensedEmail.mock.calls[0]![2]).toMatchObject({ org_name: "Acme", app_name: "Demo", in_use: 13, accepted: 10 })
    const members = issued(db, /FROM organisation_members/)[0]!.text
    expect(members).toMatch(/DISTINCT ON \(om\.user_uuid\)/)
    expect(members).toMatch(/is_verified = TRUE/)
    expect(mocks.emit).toHaveBeenCalledTimes(1)
    expect(mocks.emit.mock.calls[0]![2]).toMatchObject({
      event_type: "billing.under_licensed",
      target_org_uuid: "o1",
      target_app_uuid: "a1",
    })
  })

  it("claims the warning only for a higher number, a day after the last one", async () => {
    const db = dbWith({ claimed: false })
    expect(await check(db)).toMatchObject({ warned: [] })
    const claim = issued(db, /SET warned_at = \$/)[0]!
    expect(claim.text).toMatch(/warned_over < \$3/)
    expect(claim.text).toMatch(/warned_at IS NULL OR warned_at <= \$4::TIMESTAMP - INTERVAL '1 day'/)
    expect(claim.values).toEqual(["s1", "pro", 3, "2027-01-15T10:00:00.000Z"])
    expect(issued(db, /seat_shortfalls/)).toHaveLength(1)
    expect(mocks.sendUnderLicensedEmail).not.toHaveBeenCalled()
    expect(mocks.emit).not.toHaveBeenCalled()
  })

  it("lets go of the claim when every email fails or nobody can be emailed", async () => {
    mocks.sendUnderLicensedEmail.mockResolvedValue({ error: true, message: "down", status: 502 })
    for (const state of [{ warned_over: 2 }, { warned_over: 2, recipients: [] }]) {
      const db = dbWith(state)
      expect(await check(db)).toMatchObject({ warned: [] })
      expect(issued(db, /SET warned_at = NULL/)[0]!.values).toEqual(["s1", "pro", 2])
    }
    expect(mocks.emit).not.toHaveBeenCalled()
  })

  it("keeps the claim when one of the emails is sent", async () => {
    mocks.sendUnderLicensedEmail.mockResolvedValueOnce({ error: true, message: "down", status: 502 })
    const db = dbWith({ recipients: ["a@x.example", "b@x.example"] })
    expect(await check(db)).toMatchObject({ warned: ["pro"] })
    expect(issued(db, /SET warned_at = NULL/)).toEqual([])
  })

  it("starts again from zero once back in balance, keeping the time of the last email", async () => {
    const db = dbWith({ in_use: 10, warned_over: 3 })
    expect(await check(db)).toMatchObject({ warned: [] })
    const [reset] = issued(db, /UPDATE subscription_items/)
    expect(reset!.text).toMatch(/SET warned_over = 0/)
    expect(reset!.text).not.toMatch(/warned_at/)
    expect(issued(db, /seat_shortfalls/)).toEqual([])
  })

  it("still counts as warned when the audit entry fails, and maps a DB error to 500", async () => {
    mocks.emit.mockRejectedValue(new Error("audit"))
    expect(await check(dbWith())).toMatchObject({ warned: ["pro"] })
    expect((await check(broken())).status).toBe(500)
  })
})

describe("checkAllShortfalls", () => {
  const subscriptions = [
    { org_uuid: "bad", app_uuid: "a1", app_name: "Demo" },
    { org_uuid: "o1", app_uuid: "a1", app_name: "Demo" },
  ]

  it("checks every live subscription, whatever happens to the others", async () => {
    const db = dbWith()
    const query = async (text: string, values: unknown[] = []) => {
      if (/JOIN apps/.test(text)) return { rows: subscriptions }
      if (values.includes("bad")) throw new Error("one organisation failed")
      return db.client.query(text, values)
    }
    const live = { client: { query } as unknown as DbClient }
    expect(await checkAllShortfalls(live.client, env)).toEqual({ success: true, checked: 1, status: 200 })
    expect(mocks.sendUnderLicensedEmail).toHaveBeenCalledTimes(1)
  })

  it("maps a DB error to 500", async () => {
    expect((await checkAllShortfalls(broken().client, env)).status).toBe(500)
  })
})
