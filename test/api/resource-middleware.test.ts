import { describe, expect, it } from "vitest"
import * as apps from "../../functions/api/organisations/[org_uuid]/apps/[app_uuid]/_middleware.js"
import * as teams from "../../functions/api/organisations/[org_uuid]/teams/[team_uuid]/_middleware.js"
import { fakeContext } from "../helpers/fake-context.js"
import { FakeDb } from "../helpers/fake-db.js"

// Pages runs a `[param]/_middleware.ts` for its sibling files too, with the file's name as the parameter.
describe.each([
  ["apps", "app_uuid", apps],
  ["teams", "team_uuid", teams],
])("the middleware for one of an organisation's %s", (collection, param, middleware) => {
  const visit = async (name: string, rest = "") => {
    const context = fakeContext({
      params: { org_uuid: "o1", [param]: name },
      data: { user_uuid: "u1", orgRoles: ["owner"], dbClient: new FakeDb().on(/./, { rows: [] }).client },
      request: new Request(`https://puff.example/api/organisations/o1/${collection}/${name}${rest}`),
    })
    context.next = async () => new Response("reached")
    return await (middleware.onRequest[0] as (context: never) => Promise<Response>)(context as never)
  }

  it.each(["list", "create"])("lets %s through", async (name) => {
    expect(await (await visit(name)).text()).toBe("reached")
  })

  it("still refuses one that does not exist", async () => {
    expect((await visit("nope", "/read")).status).toBe(404)
    expect((await visit("list", "/read")).status).toBe(404)
  })
})
