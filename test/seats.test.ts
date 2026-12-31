import { describe, it, expect } from "vitest"
import { getPool, quantitiesInUse, recordSeatUse, setPool } from "../src/seats.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const broken = () => new FakeDb().on(/./, pgError("08006"))

describe("recordSeatUse", () => {
  const now = new Date("2027-01-31T23:59:59Z")
  const dbWith = (tier: string | null, changed = 1) =>
    new FakeDb()
      .on(/SELECT tier FROM app_seat_usage/, { rows: tier ? [{ tier }] : [] })
      .on(/INSERT INTO app_seat_usage/, { rowCount: changed })
      .on(/UPDATE app_seat_usage/, { rowCount: changed })

  it("counts the first use in a month", async () => {
    const db = dbWith(null)
    expect(await recordSeatUse(db.client, "o1", "a1", "u1", "pro", now)).toEqual({ success: true, changed: true, status: 200 })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["o1", "a1", "2027-01-01", "u1", "pro"])
  })

  it("does not count a second use", async () => {
    const db = dbWith("pro")
    expect(await recordSeatUse(db.client, "o1", "a1", "u1", "pro", now)).toMatchObject({ changed: false })
    expect(db.calls).toHaveLength(1)
  })

  it("starts again at midnight UTC on the first", async () => {
    const db = dbWith(null)
    await recordSeatUse(db.client, "o1", "a1", "u1", "pro", new Date("2027-02-01T00:00:00Z"))
    expect(issued(db, /INSERT/)[0]!.values[2]).toBe("2027-02-01")
  })

  it.each([
    [1, true],
    [0, false],
  ])("moves to another tier only when it costs more", async (rows, changed) => {
    const db = dbWith("basic", rows)
    expect(await recordSeatUse(db.client, "o1", "a1", "u1", "pro", now)).toMatchObject({ changed })
    expect(issued(db, /UPDATE/)[0]!.values).toEqual(["o1", "a1", "2027-01-01", "u1", "pro", "basic"])
  })

  it("maps a DB error to 500", async () => {
    expect((await recordSeatUse(broken().client, "o1", "a1", "u1", "pro", now)).status).toBe(500)
  })
})

describe("quantitiesInUse", () => {
  it("returns a number for every tier", async () => {
    const rows = [
      { tier: "basic", in_use: "31" },
      { tier: "pro", in_use: "0" },
    ]
    const db = new FakeDb().on(/FROM app_tiers/, { rows })
    expect(await quantitiesInUse(db.client, "a1", "o1", new Date("2027-01-15T00:00:00Z"))).toEqual({
      success: true,
      in_use: { basic: 31, pro: 0 },
      status: 200,
    })
    expect(db.calls[0]!.values).toEqual(["a1", "o1", "2027-01-01"])
    expect((await quantitiesInUse(broken().client, "a1", "o1")).status).toBe(500)
  })
})

describe("pools", () => {
  it("reads the organisation's size, or the tier's default", async () => {
    const db = new FakeDb().on(/COALESCE\(p\.pool_size, t\.default_pool\)/, { rows: [{ pool_size: "8" }] })
    expect(await getPool(db.client, "a1", "o1", "pro")).toEqual({ success: true, size: 8, status: 200 })
  })

  it("returns 404 for a tier that is not floating, and 500 for a DB error", async () => {
    const db = new FakeDb().on(/FROM app_tiers/, { rows: [] })
    expect((await getPool(db.client, "a1", "o1", "pro")).status).toBe(404)
    expect((await getPool(broken().client, "a1", "o1", "pro")).status).toBe(500)
  })

  it("stores a size for a floating tier only", async () => {
    const db = new FakeDb().on(/INSERT INTO app_pools/, { rowCount: 1 })
    expect((await setPool(db.client, "a1", "o1", "pro", 12)).status).toBe(200)
    expect(db.calls[0]!.values).toEqual(["o1", "a1", "pro", 12])
    expect(db.calls[0]!.text).toMatch(/kind = 'floating'/)
    expect((await setPool(new FakeDb().on(/INSERT/, { rowCount: 0 }).client, "a1", "o1", "pro", 12)).status).toBe(404)
    expect((await setPool(broken().client, "a1", "o1", "pro", 12)).status).toBe(500)
  })

  it.each([0, -1, 1.5, Number.NaN, 1_000_001])("rejects a size of %d without querying", async (size) => {
    const db = new FakeDb()
    expect((await setPool(db.client, "a1", "o1", "pro", size)).status).toBe(400)
    expect(db.calls).toEqual([])
  })
})
