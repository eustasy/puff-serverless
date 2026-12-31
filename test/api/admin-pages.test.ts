import { describe, it, expect } from "vitest"
import * as directory from "../../functions/admin/apps.js"
import * as detail from "../../functions/admin/apps/[app_uuid].js"
import { fakeContext } from "../helpers/fake-context.js"

const visit = async (handler: unknown, path: string, opts: { app_uuid?: string; cookie?: string } = {}) => {
  const context = fakeContext({
    params: opts.app_uuid === undefined ? {} : { app_uuid: opts.app_uuid },
    request: new Request(`https://puff.example${path}`, { headers: opts.cookie ? { Cookie: opts.cookie } : {} }),
  })
  return await (handler as (context: never) => Promise<Response>)(context as never)
}

const cookie = "session_token=abc"

describe.each([
  ["/admin/apps", directory, undefined],
  ["/admin/apps/a1", detail, "a1"],
])("%s", (path, page, app_uuid) => {
  it("sends a signed-out visitor to log in and remembers the page", async () => {
    const response = await visit(page.onRequestGet, path, { app_uuid })
    expect(response.status).toBe(302)
    expect(response.headers.get("Location")).toBe("/login")
    expect(decodeURIComponent(response.headers.get("Set-Cookie") ?? "")).toContain(path)
  })

  it("is never stored, because a secret may be shown on it", async () => {
    const response = await visit(page.onRequestGet, path, { app_uuid, cookie })
    expect(response.headers.get("Cache-Control")).toBe("no-store")
  })

  it("returns 405 for other methods", async () => {
    const response = await visit(page.onRequest, path, { app_uuid })
    expect(response.status).toBe(405)
    expect(response.headers.get("Allow")).toBe("GET")
  })
})

describe("GET /admin/apps", () => {
  it("loads the app list and offers registration", async () => {
    const response = await visit(directory.onRequestGet, "/admin/apps", { cookie })
    const body = await response.text()
    expect(response.headers.get("Content-Type")).toBe("text/html")
    expect(body).toContain('hx-get="/api/admin/apps/list"')
    expect(body).toContain('hx-trigger="load, appsChanged from:body"')
    expect(body).toContain('hx-post="/api/admin/apps/create"')
    expect(body).toContain('name="client_id"')
    expect(body).toMatch(/hx-target="#apps-message"\s+hx-swap="afterbegin"/)
  })
})

describe("GET /admin/apps/:app_uuid", () => {
  it.each([
    ["read", "load, appChanged from:body"],
    ["secrets/list", "load, appSecretsChanged from:body"],
    ["licensing/read", "load, appLicensingChanged from:body, appChanged from:body"],
    ["meters/list", "load, appMetersChanged from:body, appPricingChanged from:body"],
    ["pricing/list", "load, appPricingChanged from:body, appLicensingChanged from:body"],
  ])("loads %s and refreshes it when it changes", async (fragment, trigger) => {
    const body = await (await visit(detail.onRequestGet, "/admin/apps/a1", { app_uuid: "a1", cookie })).text()
    const loader = body.slice(body.indexOf(`hx-get="/api/admin/apps/a1/${fragment}"`))
    expect(loader).toMatch(/^hx-get/)
    expect(loader.slice(0, loader.indexOf(">"))).toContain(`hx-trigger="${trigger}"`)
  })

  it("has every message area the fragments target", async () => {
    const body = await (await visit(detail.onRequestGet, "/admin/apps/a1", { app_uuid: "a1", cookie })).text()
    for (const id of ["app-details-message", "app-secrets-message", "app-licensing-message", "app-pricing-message", "app-meters-message"]) {
      expect(body).toContain(`id="${id}"`)
    }
  })

  it("shows a new secret where row actions cannot overwrite it", async () => {
    const body = await (await visit(detail.onRequestGet, "/admin/apps/a1", { app_uuid: "a1", cookie })).text()
    expect(body).toMatch(/hx-post="\/api\/admin\/apps\/a1\/secrets\/create"\s+hx-target="#app-new-secret"\s+hx-swap="afterbegin"/)
    expect(body).toContain('id="app-new-secret"')
  })

  it("encodes the app ID", async () => {
    const body = await (await visit(detail.onRequestGet, "/admin/apps/x", { app_uuid: 'a"b', cookie })).text()
    expect(body).toContain("a%22b")
    expect(body).not.toContain('a"b')
  })
})
