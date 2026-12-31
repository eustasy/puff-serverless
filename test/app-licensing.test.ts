import { describe, it, expect } from "vitest"
import { readAppLicensing, removeAppLicensing, setAppLicensing, type LicensingKind } from "../src/app-licensing.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

const KEYS: [LicensingKind, string, string, string][] = [
  ["tier", "pro", "Pro", "license:tiers:pro"],
  ["perm", "read", "Read access", "license:perms:read"],
  ["pool", "", "10", "license:floating:max"],
]

describe("setAppLicensing", () => {
  it.each(KEYS)("stores a %s as the app's own key/value", async (kind, name, value, key) => {
    const db = new FakeDb()
      .on(/SELECT 1 FROM app_key_values/, { rows: [] })
      .on(/count\(\*\)/, { rows: [{ count: 0 }] })
      .on(/INSERT INTO app_key_values/, { rowCount: 1 })
    const result = await setAppLicensing(db.client, "a1", kind, name, value)
    expect(result).toEqual({ success: true, created: true, status: 201 })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["a1", key, value, null, null, "a1"])
  })

  it.each<[LicensingKind, string, string]>([
    ["tier", "Pro", "Pro"],
    ["tier", "pro", "  "],
    ["perm", "", "Read"],
    ["pool", "", "0"],
    ["pool", "", "1.5"],
  ])("rejects %s %j = %j without querying", async (kind, name, value) => {
    const db = new FakeDb()
    expect((await setAppLicensing(db.client, "a1", kind, name, value)).status).toBe(400)
    expect(db.calls).toEqual([])
  })
})

describe("removeAppLicensing", () => {
  const dbWith = (prices: number, subscriptions: number, deleted: number) =>
    new FakeDb()
      .on(/FROM billing_pricing/, { rows: Array(prices).fill({}) })
      .on(/FROM subscriptions/, { rows: Array(subscriptions).fill({}) })
      .on(/DELETE FROM app_key_values/, { rowCount: deleted })

  it("refuses to remove a tier that still has a price", async () => {
    const db = dbWith(1, 0, 1)
    expect((await removeAppLicensing(db.client, "a1", "tier", "pro")).status).toBe(409)
    expect(issued(db, /DELETE/)).toEqual([])
  })

  it("refuses to remove a tier with a live subscription", async () => {
    const db = dbWith(0, 1, 1)
    expect((await removeAppLicensing(db.client, "a1", "tier", "pro")).status).toBe(409)
    expect(issued(db, /FROM subscriptions/)[0]!.text).toMatch(/status <> 'canceled'/)
    expect(issued(db, /DELETE/)).toEqual([])
  })

  it.each(KEYS)("removes an unused %s", async (kind, name, _value, key) => {
    const db = dbWith(0, 0, 1)
    expect((await removeAppLicensing(db.client, "a1", kind, name)).status).toBe(200)
    expect(issued(db, /DELETE/)[0]!.values).toEqual(["a1", key])
  })

  it("returns 404 for a missing entry", async () => {
    expect((await removeAppLicensing(dbWith(0, 0, 0).client, "a1", "perm", "read")).status).toBe(404)
  })

  it("maps a DB error to 500", async () => {
    const db = new FakeDb().on(/DELETE/, pgError("08006"))
    expect((await removeAppLicensing(db.client, "a1", "perm", "read")).status).toBe(500)
  })
})

describe("readAppLicensing", () => {
  const dbWith = (pool: unknown[]) =>
    new FakeDb()
      .on(/kv_key LIKE/, (values) => ({ rows: [{ kv_key: `${String(values[1]).slice(0, -1)}x`, kv_value: "Label" }] }))
      .on(/kv_key = /, { rows: pool })

  it("reads tiers, permissions and the default pool size", async () => {
    expect(await readAppLicensing(dbWith([{ kv_value: "10" }]).client, "a1")).toEqual({
      success: true,
      tiers: [{ name: "x", label: "Label" }],
      perms: [{ name: "x", label: "Label" }],
      pool: 10,
      status: 200,
    })
  })

  it("reports an unset pool size as null", async () => {
    expect(await readAppLicensing(dbWith([]).client, "a1")).toMatchObject({ success: true, pool: null })
  })

  it.each([/license:tiers:/, /license:perms:/, /license:floating:max/])("maps a DB error reading %s to 500", async (failing) => {
    const respond = (values: unknown[]) => (failing.test(String(values.at(-1))) ? pgError("08006") : { rows: [] })
    expect((await readAppLicensing(new FakeDb().on(/FROM app_key_values/, respond).client, "a1")).status).toBe(500)
  })
})
