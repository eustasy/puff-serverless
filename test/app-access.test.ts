import { describe, it, expect } from "vitest"
import {
  checkAppAccess,
  countPeopleByTier,
  type Grantee,
  listAccessibleOrgs,
  listAssignments,
  removeAssignment,
  resolveTier,
  setAssignment,
} from "../src/app-access.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))
const broken = () => new FakeDb().on(/./, pgError("08006"))

describe("resolveTier", () => {
  it("returns the tier of the entry that wins, for this organisation, app and person", async () => {
    const db = new FakeDb().on(/FROM app_assignments/, { rows: [{ tier: "pro", kind: "seat" }] })
    expect(await resolveTier(db.client, "o1", "a1", "u1")).toEqual({ success: true, tier: "pro", kind: "seat", status: 200 })
    expect(db.calls[0]!.values).toEqual(["o1", "a1", "u1"])
    expect(db.calls[0]!.text).toMatch(/rank ASC, price_cents DESC NULLS LAST, tier ASC/)
    expect(db.calls[0]!.text).toMatch(/'everyone' AND om\.role <> 'guest'/)
  })

  it("returns null for someone who is not covered, and 500 for a DB error", async () => {
    expect(await resolveTier(new FakeDb().on(/./, { rows: [] }).client, "o1", "a1", "u1")).toMatchObject({ success: true, tier: null })
    expect((await resolveTier(broken().client, "o1", "a1", "u1")).status).toBe(500)
  })
})

describe("checkAppAccess", () => {
  const paid = { app_uuid: "a1", app_free: false }
  const dbWith = (live: boolean, tier: string | null) =>
    new FakeDb()
      .on(/FROM app_assignments/, { rows: tier ? [{ tier, kind: "seat" }] : [] })
      .on(/FROM organisations o/, { rowCount: live ? 1 : 0 })
  const refused = { success: true, allowed: false, tier: null, kind: null, status: 200 }

  it("allows anyone to use a free app, without a query", async () => {
    const db = new FakeDb()
    expect(await checkAppAccess(db.client, { app_uuid: "a1", app_free: true }, null, "u1")).toMatchObject({ allowed: true, tier: null })
    expect(db.calls).toEqual([])
  })

  it("allows someone on the access list of a subscribed organisation", async () => {
    const db = dbWith(true, "pro")
    expect(await checkAppAccess(db.client, paid, "o1", "u1")).toEqual({
      success: true,
      allowed: true,
      tier: "pro",
      kind: "seat",
      status: 200,
    })
    expect(db.calls[0]!.text).toMatch(/org_active = TRUE/)
    expect(db.calls[0]!.values).toEqual(["o1", "a1", ["active", "trialing"]])
  })

  it("refuses without an organisation, a live subscription in an active organisation, or a place on the list", async () => {
    expect(await checkAppAccess(new FakeDb().client, paid, null, "u1")).toEqual(refused)
    expect(await checkAppAccess(dbWith(false, "pro").client, paid, "o1", "u1")).toEqual(refused)
    expect(await checkAppAccess(dbWith(true, null).client, paid, "o1", "u1")).toEqual(refused)
  })

  it("maps a DB error in either query to 500", async () => {
    expect((await checkAppAccess(broken().client, paid, "o1", "u1")).status).toBe(500)
    const db = new FakeDb().on(/FROM app_assignments/, pgError("08006")).on(/FROM organisations o/, { rowCount: 1 })
    expect((await checkAppAccess(db.client, paid, "o1", "u1")).status).toBe(500)
  })
})

describe("listAccessibleOrgs", () => {
  const orgs = [
    { org_uuid: "o1", org_name: "Acme" },
    { org_uuid: "o2", org_name: "Beta" },
    { org_uuid: "o3", org_name: "Gamma" },
  ]

  it("lists only the subscribed organisations whose access list covers the person", async () => {
    const db = new FakeDb()
      .on(/FROM app_assignments/, (values) => ({ rows: values[0] === "o2" ? [] : [{ tier: "pro", kind: "seat" }] }))
      .on(/FROM organisations o/, { rows: orgs })
    expect(await listAccessibleOrgs(db.client, "a1", "u1")).toEqual({ success: true, orgs: [orgs[0], orgs[2]], status: 200 })
    expect(issued(db, /FROM organisations o/)[0]!.values).toEqual(["u1", "a1", ["active", "trialing"]])
  })

  it("maps a DB error in either query to 500", async () => {
    expect((await listAccessibleOrgs(broken().client, "a1", "u1")).status).toBe(500)
    const db = new FakeDb().on(/FROM app_assignments/, pgError("08006")).on(/FROM organisations o/, { rows: orgs })
    expect((await listAccessibleOrgs(db.client, "a1", "u1")).status).toBe(500)
  })
})

describe("countPeopleByTier", () => {
  it("counts each person once and lists tiers that cover nobody", async () => {
    const db = new FakeDb().on(/DISTINCT ON \(user_uuid\)/, {
      rows: [
        { tier: "basic", people: "2" },
        { tier: "pro", people: "0" },
      ],
    })
    expect(await countPeopleByTier(db.client, "o1", "a1")).toEqual({ success: true, people: { basic: 2, pro: 0 }, status: 200 })
    expect((await countPeopleByTier(broken().client, "o1", "a1")).status).toBe(500)
  })
})

describe("listAssignments", () => {
  it("labels groups, teams and people", async () => {
    const row = { app_assignment_uuid: "x", tier: "pro", group_name: null, team_uuid: null, user_uuid: null, org_name: "Acme", name: null }
    const rows = [
      { ...row, group_name: "everyone", people: "7" },
      { ...row, team_uuid: "t1", name: "Design", people: "12" },
      { ...row, user_uuid: "u1", name: "sam@example.com", people: "1" },
    ]
    const result = await listAssignments(new FakeDb().on(/FROM app_assignments/, { rows }).client, "o1", "a1")
    if (!result.success) throw new Error("expected success")
    expect(result.assignments.map(({ grantee, type, label, people }) => [grantee, type, label, people])).toEqual([
      ["group:everyone", "group", "Everyone in Acme", 7],
      ["team:t1", "team", "Design", 12],
      ["user:u1", "person", "sam@example.com", 1],
    ])
    expect((await listAssignments(broken().client, "o1", "a1")).status).toBe(500)
  })
})

describe("setAssignment", () => {
  const dbWith = (opts: { tier?: boolean; existing?: boolean; inOrg?: boolean } = {}) =>
    new FakeDb()
      .on(/FROM app_tiers/, { rows: opts.tier === false ? [] : [{}] })
      .on(/SELECT 1 FROM app_assignments/, { rows: opts.existing ? [{}] : [] })
      .on(/FROM (organisation_members|teams)/, { rowCount: opts.inOrg === false ? 0 : 1 })
      .on(/INSERT INTO app_assignments/, { rowCount: 1 })

  it.each<[Grantee, unknown[]]>([
    [{ type: "group", group: "everyone" }, ["everyone", null, null]],
    [{ type: "team", team_uuid: "t1" }, [null, "t1", null]],
    [{ type: "user", user_uuid: "u1" }, [null, null, "u1"]],
  ])("gives %j access", async (grantee, columns) => {
    const db = dbWith()
    expect(await setAssignment(db.client, "a1", "o1", grantee, "pro", "u9")).toEqual({ success: true, created: true, status: 201 })
    const insert = issued(db, /INSERT/)[0]!
    expect(insert.values.slice(1)).toEqual(["o1", "a1", "pro", ...columns, "u9"])
    expect(insert.text).toMatch(/ON CONFLICT \(org_uuid, app_uuid, grantee_id\) DO UPDATE SET tier = excluded\.tier/)
  })

  it("changes the tier of an existing entry", async () => {
    const db = dbWith({ existing: true })
    expect(await setAssignment(db.client, "a1", "o1", { type: "group", group: "guest" }, "pro", "u9")).toMatchObject({ created: false })
    expect(issued(db, /SELECT 1 FROM app_assignments/)[0]!.values).toEqual(["o1", "a1", "guest"])
  })

  it("rejects a tier the app does not have", async () => {
    const db = dbWith({ tier: false })
    expect((await setAssignment(db.client, "a1", "o1", { type: "group", group: "guest" }, "pro", "u9")).status).toBe(400)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it.each<Grantee>([
    { type: "team", team_uuid: "t9" },
    { type: "user", user_uuid: "u9" },
  ])("returns 404 for %j from outside the organisation", async (grantee) => {
    const db = dbWith({ inOrg: false })
    expect((await setAssignment(db.client, "a1", "o1", grantee, "pro", "u9")).status).toBe(404)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it("maps a DB error to 500", async () => {
    expect((await setAssignment(broken().client, "a1", "o1", { type: "group", group: "guest" }, "pro", "u9")).status).toBe(500)
  })
})

describe("removeAssignment", () => {
  it("removes an entry of this organisation and app only", async () => {
    const db = new FakeDb().on(/DELETE FROM app_assignments/, { rows: [{ grantee_id: "guest", tier: "pro" }] })
    expect(await removeAssignment(db.client, "o1", "a1", "x1")).toEqual({ success: true, grantee_id: "guest", tier: "pro", status: 200 })
    expect(db.calls[0]!.values).toEqual(["x1", "o1", "a1"])
  })

  it("returns 404 when there is no such entry, and 500 for a DB error", async () => {
    expect((await removeAssignment(new FakeDb().on(/DELETE/, { rows: [] }).client, "o1", "a1", "x1")).status).toBe(404)
    expect((await removeAssignment(broken().client, "o1", "a1", "x1")).status).toBe(500)
  })
})
