import { describe, it, expect } from "vitest"
import { removeAppPermission, setAppPermission } from "../src/app-licensing.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

describe("setAppPermission", () => {
  it("stores the permission as the app's own key/value", async () => {
    const db = new FakeDb()
      .on(/SELECT 1 FROM app_key_values/, { rows: [] })
      .on(/count\(\*\)/, { rows: [{ count: 0 }] })
      .on(/INSERT INTO app_key_values/, { rowCount: 1 })
    expect(await setAppPermission(db.client, "a1", "read", " Read access ")).toEqual({ success: true, created: true, status: 201 })
    expect(issued(db, /INSERT/)[0]!.values).toEqual(["a1", "license:perms:read", "Read access", null, null, "a1"])
  })

  it.each([
    ["", "Read"],
    ["Read", "Read"],
    ["read", "  "],
  ])("rejects %j = %j without querying", async (name, label) => {
    const db = new FakeDb()
    expect((await setAppPermission(db.client, "a1", name, label)).status).toBe(400)
    expect(db.calls).toEqual([])
  })
})

describe("removeAppPermission", () => {
  it("removes the permission", async () => {
    const db = new FakeDb().on(/DELETE FROM app_key_values/, { rowCount: 1 })
    expect((await removeAppPermission(db.client, "a1", "read")).status).toBe(200)
    expect(issued(db, /DELETE/)[0]!.values).toEqual(["a1", "license:perms:read"])
  })

  it("returns 404 for a missing permission and 500 for a DB error", async () => {
    expect((await removeAppPermission(new FakeDb().on(/DELETE/, { rowCount: 0 }).client, "a1", "read")).status).toBe(404)
    expect((await removeAppPermission(new FakeDb().on(/DELETE/, pgError("08006")).client, "a1", "read")).status).toBe(500)
  })
})
