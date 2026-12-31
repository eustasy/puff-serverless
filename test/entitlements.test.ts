import { describe, it, expect } from "vitest"
import { assertGranteeInOrg, isTeamInOrg, isUserInOrg, listEntitlementsForToken } from "../src/entitlements.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

describe("isUserInOrg / isTeamInOrg", () => {
  it("isUserInOrg returns true when a row exists", async () => {
    const db = new FakeDb()
    db.on(/FROM organisation_members/, { rows: [{ x: 1 }], rowCount: 1 })
    const r = await isUserInOrg(db.client, "o-1", "u-1")
    expect(r).toEqual({ success: true, member: true, status: 200 })
  })

  it("isTeamInOrg returns false when the team does not belong", async () => {
    const db = new FakeDb()
    db.on(/FROM teams WHERE team_uuid/, { rows: [], rowCount: 0 })
    const r = await isTeamInOrg(db.client, "o-1", "t-1")
    expect(r).toEqual({ success: true, belongs: false, status: 200 })
  })

  it("returns 500 when the existence query throws", async () => {
    const db = new FakeDb()
    db.on(/FROM organisation_members/, pgError("08006"))
    expect((await isUserInOrg(db.client, "o-1", "u-1")).status).toBe(500)
  })
})

describe("assertGranteeInOrg", () => {
  it("404s a non-member user grantee", async () => {
    const db = new FakeDb()
    db.on(/FROM organisation_members/, { rows: [], rowCount: 0 })
    const r = await assertGranteeInOrg(db.client, "o-1", {
      type: "user",
      user_uuid: "u-1",
    })
    expect(r.success).toBe(false)
    if (!r.success && !r.error) expect(r.status).toBe(404)
  })

  it("passes a team grantee that belongs", async () => {
    const db = new FakeDb()
    db.on(/FROM teams WHERE team_uuid/, { rows: [{ x: 1 }], rowCount: 1 })
    const r = await assertGranteeInOrg(db.client, "o-1", {
      type: "team",
      team_uuid: "t-1",
    })
    expect(r.success).toBe(true)
  })

  it("passes a user grantee that is a member", async () => {
    const db = new FakeDb()
    db.on(/FROM organisation_members/, { rows: [{ x: 1 }], rowCount: 1 })
    const r = await assertGranteeInOrg(db.client, "o-1", { type: "user", user_uuid: "u-1" })
    expect(r).toMatchObject({ success: true, status: 200 })
  })

  it("404s a team grantee that does not belong", async () => {
    const db = new FakeDb()
    db.on(/FROM teams WHERE team_uuid/, { rows: [], rowCount: 0 })
    const r = await assertGranteeInOrg(db.client, "o-1", { type: "team", team_uuid: "t-1" })
    expect(r.success).toBe(false)
    if (!r.success && !r.error) expect(r.status).toBe(404)
  })

  it("propagates a DB error from the user membership check", async () => {
    const db = new FakeDb()
    db.on(/FROM organisation_members/, pgError("08006"))
    expect(await assertGranteeInOrg(db.client, "o-1", { type: "user", user_uuid: "u-1" })).toMatchObject({ error: true, status: 500 })
  })

  it("propagates a DB error from the team membership check", async () => {
    const db = new FakeDb()
    db.on(/FROM teams WHERE team_uuid/, pgError("08006"))
    expect(await assertGranteeInOrg(db.client, "o-1", { type: "team", team_uuid: "t-1" })).toMatchObject({ error: true, status: 500 })
  })
})

describe("listEntitlementsForToken", () => {
  it("emits the declared perms when they resolve, omits the rest", async () => {
    const db = new FakeDb()
    // listAppPermissions
    db.on(/FROM app_key_values WHERE app_uuid = \$1 AND owner_app_uuid = \$1/, {
      rows: [
        { kv_key: "license:perms:export", kv_value: "Export" },
        { kv_key: "license:perms:admin", kv_value: "Admin" },
      ],
    })
    // Each perm runs through the resolver — first walks user, then role tiers
    // etc. We script just the user-tier matches: "export" → granted, "admin"
    // → no hit.
    db.on(/SELECT kv_value FROM user_key_values WHERE user_uuid = \$1 AND owner_app_uuid = \$2 AND kv_key = \$3 LIMIT 1/, (values) => ({
      rows: values[2] === "perm:export" ? [{ kv_value: "granted" }] : [],
    }))
    db.on(/FROM org_role_key_values/, { rows: [] })
    db.on(/FROM organisation_key_values/, { rows: [] })
    db.on(/FROM app_key_values WHERE app_uuid = \$1 AND/, { rows: [] })

    const r = await listEntitlementsForToken(db.client, "a-1", "u-1", "o-1", { tier: "pro", kind: "seat" })
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.claim.perms).toEqual({ export: "granted" })
      expect(r.claim).toMatchObject({ app_uuid: "a-1", org_uuid: "o-1", tier: "pro", licensing_mode: "seat" })
    }
  })

  it("propagates a listAppPermissions DB error", async () => {
    const db = new FakeDb()
    db.on(/FROM app_key_values WHERE app_uuid = \$1 AND owner_app_uuid = \$1/, pgError("08006"))
    expect(await listEntitlementsForToken(db.client, "a-1", "u-1", "o-1", { tier: "pro", kind: "seat" })).toMatchObject({
      error: true,
    })
  })

  it("propagates a resolver error while building perms", async () => {
    const db = new FakeDb()
    db.on(/FROM app_key_values WHERE app_uuid = \$1 AND owner_app_uuid = \$1/, {
      rows: [{ kv_key: "license:perms:export", kv_value: "Export" }],
    })
    db.on(/SELECT kv_value FROM user_key_values WHERE user_uuid = \$1 AND owner_app_uuid = \$2 AND kv_key = \$3 LIMIT 1/, pgError("08006"))
    expect(await listEntitlementsForToken(db.client, "a-1", "u-1", "o-1", { tier: "pro", kind: "seat" })).toMatchObject({
      error: true,
    })
  })
})
