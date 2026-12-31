import { describe, it, expect } from "vitest"
import { isTierKind, listTiers, removeTier, setTier, tierUse } from "../src/app-tiers.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const pro = { tier: "pro", label: "Pro", kind: "seat", default_pool: null } as const
const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

const dbWith = (opts: { existing?: string; assigned?: boolean; subscribed?: boolean; priced?: boolean; deleted?: number } = {}) =>
  new FakeDb()
    .on(/SELECT kind FROM app_tiers/, { rows: opts.existing ? [{ kind: opts.existing }] : [] })
    .on(/FROM app_assignments/, { rows: opts.assigned ? [{}] : [] })
    .on(/FROM subscription_items/, { rows: opts.subscribed ? [{}] : [] })
    .on(/FROM billing_pricing/, { rows: opts.priced ? [{}] : [] })
    .on(/INSERT INTO app_tiers/, { rowCount: 1 })
    .on(/DELETE FROM app_tiers/, { rowCount: opts.deleted ?? 1 })

describe("isTierKind", () => {
  it("accepts the three kinds only", () => {
    expect(["seat", "floating", "usage", "none", ""].map(isTierKind)).toEqual([true, true, true, false, false])
  })
})

describe("listTiers", () => {
  it("returns an app's tiers with numeric pools", async () => {
    const rows = [
      { app_uuid: "a1", tier: "pro", label: "Pro", kind: "seat", default_pool: null },
      { app_uuid: "a1", tier: "pro-floating", label: "Pro Floating", kind: "floating", default_pool: "5" },
    ]
    const result = await listTiers(new FakeDb().on(/FROM app_tiers/, { rows }).client, "a1")
    expect(result).toEqual({ success: true, tiers: [rows[0], { ...rows[1], default_pool: 5 }], status: 200 })
  })

  it("maps a DB error to 500", async () => {
    expect((await listTiers(new FakeDb().on(/app_tiers/, pgError("08006")).client, "a1")).status).toBe(500)
  })
})

describe("setTier", () => {
  it("creates a tier", async () => {
    const db = dbWith()
    expect(await setTier(db.client, "a1", pro)).toEqual({ success: true, created: true, status: 201 })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["a1", "pro", "Pro", "seat", null])
  })

  it("relabels a tier that is in use", async () => {
    const db = dbWith({ existing: "seat", assigned: true })
    expect(await setTier(db.client, "a1", pro)).toMatchObject({ success: true, created: false })
  })

  it.each([{ assigned: true }, { subscribed: true }])("refuses to change the kind while in use: %j", async (use) => {
    const db = dbWith({ existing: "floating", ...use })
    expect((await setTier(db.client, "a1", pro)).status).toBe(409)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it("changes the kind of an unused tier", async () => {
    expect((await setTier(dbWith({ existing: "floating" }).client, "a1", pro)).status).toBe(200)
  })

  it.each([
    { tier: "Pro" },
    { label: " " },
    { kind: "floating", default_pool: null },
    { kind: "floating", default_pool: 0 },
    { kind: "seat", default_pool: 5 },
  ] as const)("rejects %j without querying", async (bad) => {
    const db = new FakeDb()
    expect((await setTier(db.client, "a1", { ...pro, ...bad })).status).toBe(400)
    expect(db.calls).toEqual([])
  })

  it("maps a DB error to 500", async () => {
    expect((await setTier(new FakeDb().on(/app_tiers/, pgError("08006")).client, "a1", pro)).status).toBe(500)
  })
})

describe("removeTier", () => {
  it("removes an unused tier", async () => {
    expect((await removeTier(dbWith().client, "a1", "pro")).status).toBe(200)
  })

  it.each([{ priced: true }, { assigned: true }, { subscribed: true }])("refuses while in use: %j", async (use) => {
    const db = dbWith(use)
    expect((await removeTier(db.client, "a1", "pro")).status).toBe(409)
    expect(issued(db, /DELETE/)).toEqual([])
  })

  it("returns 404 for a missing tier and 500 for a DB error", async () => {
    expect((await removeTier(dbWith({ deleted: 0 }).client, "a1", "pro")).status).toBe(404)
    expect((await removeTier(new FakeDb().on(/./, pgError("08006")).client, "a1", "pro")).status).toBe(500)
  })
})

describe("tierUse", () => {
  it("ignores canceled and incomplete subscriptions", async () => {
    const db = dbWith()
    expect(await tierUse(db.client, "a1", "pro")).toBeNull()
    expect(issued(db, /subscription_items/)[0]!.text).toMatch(/status NOT IN \('canceled', 'incomplete'\)/)
  })
})
