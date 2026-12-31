import { describe, it, expect } from "vitest"
import {
  checkoutFloatingSeat,
  heartbeatFloatingSeat,
  reapStaleFloatingSessions,
  releaseFloatingSeat,
} from "../src/app-floating-sessions.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

describe("checkoutFloatingSeat", () => {
  const dbWith = (opts: { held?: string; pool?: number | null; others?: number } = {}) =>
    new FakeDb()
      .on(/SELECT tier FROM app_floating_sessions/, { rows: opts.held ? [{ tier: opts.held }] : [] })
      .on(/FROM app_tiers/, { rows: opts.pool === null ? [] : [{ pool_size: String(opts.pool ?? 2) }] })
      .on(/count\(\*\)/, { rows: [{ count: String(opts.others ?? 0) }] })
      .on(/INSERT INTO app_floating_sessions/, { rows: [{ expires_at: new Date("2030-01-01") }] })
  const checkout = (db: FakeDb, tier = "pro") => checkoutFloatingSeat(db.client, "a-1", "o-1", "u-1", tier)
  const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

  it("extends a place the person already holds, even when the pool is full", async () => {
    const db = dbWith({ held: "pro", others: 5 })
    expect(await checkout(db)).toMatchObject({ success: true, allocated: "existing" })
    expect(issued(db, /count/)).toEqual([])
    expect(issued(db, /SELECT tier/)[0]!.text).toMatch(/expires_at > NOW\(\)/)
  })

  it("takes a free place in the tier's pool, not counting the person's own", async () => {
    const db = dbWith({ others: 1 })
    expect(await checkout(db)).toMatchObject({ success: true, allocated: "new" })
    expect(issued(db, /count/)[0]!.text).toMatch(/tier = \$3 AND user_uuid <> \$4 AND expires_at > NOW\(\)/)
    expect(issued(db, /count/)[0]!.values).toEqual(["a-1", "o-1", "pro", "u-1"])
    expect(issued(db, /INSERT/)[0]!.values.slice(0, 4)).toEqual(["a-1", "o-1", "u-1", "pro"])
  })

  it.each([{ others: 2 }, { held: "basic", others: 2 }])("refuses when the tier's pool is full: %j", async (state) => {
    const db = dbWith(state)
    expect(await checkout(db)).toMatchObject({ success: false, status: 409 })
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it("refuses a tier with no pool, and maps a DB error to 500", async () => {
    expect((await checkout(dbWith({ pool: null }))).success).toBeFalsy()
    expect((await checkout(new FakeDb().on(/./, pgError("08006")))).status).toBe(500)
  })
})

describe("heartbeatFloatingSeat", () => {
  it("reports existing: false when no row matches", async () => {
    const db = new FakeDb()
    db.on(/UPDATE app_floating_sessions/, { rows: [], rowCount: 0 })
    const result = await heartbeatFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toEqual({ success: true, existing: false, status: 200 })
  })

  it("reports existing: true when a row was updated", async () => {
    const db = new FakeDb()
    db.on(/UPDATE app_floating_sessions/, { rows: [], rowCount: 1 })
    const result = await heartbeatFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toEqual({ success: true, existing: true, status: 200 })
  })

  it("returns a 500 envelope when the update throws", async () => {
    const db = new FakeDb()
    db.on(/UPDATE app_floating_sessions/, pgError("08006"))
    const result = await heartbeatFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toMatchObject({ error: true, status: 500 })
  })
})

describe("releaseFloatingSeat", () => {
  it("returns released: true when a row was deleted", async () => {
    const db = new FakeDb()
    db.on(/DELETE FROM app_floating_sessions/, { rows: [], rowCount: 1 })
    const result = await releaseFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toEqual({ success: true, released: true, status: 200 })
  })

  it("is idempotent — released: false when nothing matched", async () => {
    const db = new FakeDb()
    db.on(/DELETE FROM app_floating_sessions/, { rows: [], rowCount: 0 })
    const result = await releaseFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toEqual({ success: true, released: false, status: 200 })
  })

  it("returns a 500 envelope when the delete throws", async () => {
    const db = new FakeDb()
    db.on(/DELETE FROM app_floating_sessions/, pgError("08006"))
    const result = await releaseFloatingSeat(db.client, "a-1", "o-1", "u-1")
    expect(result).toMatchObject({ error: true, status: 500 })
  })
})

describe("reapStaleFloatingSessions", () => {
  it("reports how many expired rows were deleted", async () => {
    const db = new FakeDb()
    db.on(/DELETE FROM app_floating_sessions/, { rows: [], rowCount: 4 })
    const result = await reapStaleFloatingSessions(db.client)
    expect(result).toEqual({ success: true, reaped: 4, status: 200 })
  })

  it("returns a 500 envelope when the delete throws", async () => {
    const db = new FakeDb()
    db.on(/DELETE FROM app_floating_sessions/, pgError("08006"))
    const result = await reapStaleFloatingSessions(db.client)
    expect(result).toMatchObject({ error: true, status: 500 })
  })
})
