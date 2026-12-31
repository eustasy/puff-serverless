import { describe, expect, it } from "vitest"
import * as orgRead from "../../functions/api/organisations/[org_uuid]/read.js"
import * as orgList from "../../functions/api/organisations/list.js"
import * as directory from "../../functions/organisations/[org_uuid]/apps.js"
import * as detail from "../../functions/organisations/[org_uuid]/apps/[app_uuid].js"
import { fakeContext } from "../helpers/fake-context.js"
import { FakeDb } from "../helpers/fake-db.js"

const call = async (
  handler: unknown,
  path: string,
  opts: { cookie?: string; org?: string; app?: string; roles?: string[]; db?: FakeDb } = {}
) => {
  const context = fakeContext({
    params: { org_uuid: opts.org ?? "o1", app_uuid: opts.app ?? "a1" },
    data: { user_uuid: "u1", orgRoles: opts.roles ?? [], ...(opts.db ? { dbClient: opts.db.client } : {}) },
    request: new Request(`https://puff.example${path}`, { headers: opts.cookie ? { Cookie: opts.cookie } : {} }),
  })
  const response = await (handler as (context: never) => Promise<Response>)(context as never)
  return { response, body: await response.text() }
}
const cookie = "session_token=abc"

describe.each([
  ["/organisations/o1/apps", directory],
  ["/organisations/o1/apps/a1", detail],
])("%s", (path, page) => {
  it("sends a signed-out visitor to log in and brings them back", async () => {
    const { response } = await call(page.onRequestGet, path)
    expect([response.status, response.headers.get("Location")]).toEqual([302, "/login"])
    expect(decodeURIComponent(response.headers.get("Set-Cookie") ?? "")).toContain(path)
  })

  it("escapes the path, and returns 405 for other methods", async () => {
    const { body } = await call(page.onRequestGet, path, { cookie, org: '"><script>', app: '"><img>' })
    expect(body).not.toMatch(/"><(script|img)>/)
    const { response } = await call(page.onRequest, path)
    expect([response.status, response.headers.get("Allow")]).toEqual([405, "GET"])
  })
})

describe("the organisation's Apps page", () => {
  it("loads the list", async () => {
    expect((await call(directory.onRequestGet, "/organisations/o1/apps", { cookie })).body).toContain(
      'hx-get="/api/organisations/o1/apps/list"'
    )
  })
})

describe("the page for one app", () => {
  const visit = async (query = "") => (await call(detail.onRequestGet, `/organisations/o1/apps/a1${query}`, { cookie })).body

  it.each([
    ["status", "load, billingChanged from:body"],
    ["access/list", "load, appAccessChanged from:body"],
    ["quantities/read", "load, appAccessChanged from:body, appQuantitiesChanged from:body, billingChanged from:body"],
    ["budget/read", "load, appQuantitiesChanged from:body, billingChanged from:body"],
  ])("loads %s and refreshes it when it changes", async (fragment, trigger) => {
    expect(await visit()).toContain(`hx-get="/api/organisations/o1/apps/a1/${fragment}" hx-trigger="${trigger}"`)
  })

  it("has an announced message area for each section that can change", async () => {
    const body = await visit()
    for (const id of ["app-status-message", "app-access-message", "app-quantities-message", "app-budget-message"]) {
      expect(body).toMatch(new RegExp(`id="${id}"[^>]*role="status"`))
    }
  })

  it("passes on the result of checkout, and nothing else", async () => {
    expect(await visit("?checkout=done")).toContain("/apps/a1/status?checkout=done")
    expect(await visit("?checkout=canceled")).toContain("/apps/a1/status?checkout=canceled")
    expect(await visit("?checkout=%22%3E%3Cscript%3E")).toContain('/apps/a1/status"')
  })
})

describe("links to the Apps page", () => {
  const org = { org_uuid: "o1", org_name: "Acme", org_active: true }
  it.each([
    ["owner", true],
    ["admin", true],
    ["billing", true],
    ["member", false],
    ["guest", false],
  ])("for %s: %s", async (role, shown) => {
    const db = new FakeDb().on(/FROM organisations/, { rows: [{ ...org, roles: [role] }] })
    const pages = [await call(orgList.onRequestGet, "/x", { db }), await call(orgRead.onRequestGet, "/x", { db, roles: [role] })]
    for (const { body } of pages) expect(body.includes('href="/organisations/o1/apps"')).toBe(shown)
  })
})
