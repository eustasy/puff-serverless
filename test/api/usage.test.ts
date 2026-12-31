import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeContext } from "../helpers/fake-context.js"

const mocks = vi.hoisted(() => ({
  verifyAppCredentials: vi.fn(),
  getSubscriptionForApp: vi.fn(),
  recordUsageEvent: vi.fn(),
  usageState: vi.fn(),
  sendBudgetWarnings: vi.fn(),
  emitFromContext: vi.fn(),
  withOwnConnection: vi.fn(),
}))
vi.mock("../../src/apps.js", () => ({ verifyAppCredentials: mocks.verifyAppCredentials }))
vi.mock("../../src/billing.js", () => ({ getSubscriptionForApp: mocks.getSubscriptionForApp }))
vi.mock("../../src/usage.js", () => ({ recordUsageEvent: mocks.recordUsageEvent }))
vi.mock("../../src/budgets.js", () => ({ usageState: mocks.usageState, sendBudgetWarnings: mocks.sendBudgetWarnings }))
vi.mock("../../src/hooks/dispatch.js", () => ({ emitFromContext: mocks.emitFromContext }))
vi.mock("../../src/utilities/own-connection.js", () => ({ withOwnConnection: mocks.withOwnConnection }))
const { onRequest, onRequestGet, onRequestPost } = await import("../../functions/api/billing/usage/[app_uuid].js")

const blocked = { metric: "gb", state: "blocked", reason: "budget", used: "1200", remaining: "0" }
const report = { org_uuid: "o1", metric: "gb", quantity: 5, occurred_at: "2027-01-01T00:00:00Z", idempotency_key: "k" }

interface Options {
  auth?: string | null
  body?: object
  query?: string
}
async function call(handler: Handler<"app_uuid">, options: Options = {}) {
  const { auth = `Basic ${btoa("client:secret")}`, body, query = "" } = options
  const headers: Record<string, string> = auth ? { Authorization: auth } : {}
  const context = fakeContext({
    request: new Request(`https://x.example/api/billing/usage/a1${query}`, {
      method: body ? "POST" : "GET",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    params: { app_uuid: "a1" },
    data: { dbClient: {} as DbClient },
  })
  const response = await handler(context as unknown as Parameters<typeof handler>[0])
  return { status: response.status, body: await response.json(), context }
}
const get = (options: Options = {}) => call(onRequestGet, { query: "?org_uuid=o1&metric=gb", ...options })
const post = (options: Options = {}) => call(onRequestPost, { body: report, ...options })

beforeEach(() => {
  vi.resetAllMocks()
  mocks.verifyAppCredentials.mockResolvedValue({ success: true, verified: true, app: { app_uuid: "a1", app_name: "Demo" } })
  mocks.getSubscriptionForApp.mockResolvedValue({ success: true, subscription: { status: "active" } })
  mocks.recordUsageEvent.mockResolvedValue({ success: true, event_uuid: "e1", status: 201 })
  mocks.usageState.mockResolvedValue({ success: true, ...blocked, status: 200 })
})

describe.each([
  ["GET", get],
  ["POST", post],
])("%s credentials", (_method, send) => {
  it("refuses none, wrong ones, and another app's", async () => {
    expect((await send({ auth: null })).status).toBe(401)
    mocks.verifyAppCredentials.mockResolvedValueOnce({ success: true, verified: false })
    expect((await send()).status).toBe(401)
    mocks.verifyAppCredentials.mockResolvedValueOnce({ success: true, verified: true, app: { app_uuid: "a2" } })
    expect((await send()).status).toBe(403)
    expect(mocks.usageState).not.toHaveBeenCalled()
    expect(mocks.recordUsageEvent).not.toHaveBeenCalled()
  })
})

describe("GET", () => {
  it("answers where the organisation stands", async () => {
    expect(await get()).toMatchObject({ status: 200, body: blocked })
    expect(mocks.usageState).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ app_uuid: "a1" }), "o1", "gb")
  })

  it("needs an organisation and a metric, and passes failures on", async () => {
    expect((await get({ query: "?metric=gb" })).status).toBe(400)
    expect((await get({ query: "?org_uuid=o1" })).status).toBe(400)
    mocks.usageState.mockResolvedValue({ success: false, message: "Unknown metric.", status: 404 })
    expect(await get()).toMatchObject({ status: 404, body: { error: "Unknown metric." } })
  })
})

describe("POST", () => {
  it("adds the state to the reply, and checks the budget in the background", async () => {
    const { status, body, context } = await post()
    expect(status).toBe(201)
    expect(body).toEqual({ recorded: true, event_uuid: "e1", ...blocked })
    expect(context.waited).toHaveLength(1)
    await mocks.withOwnConnection.mock.calls[0]![2]("own")
    expect(mocks.sendBudgetWarnings).toHaveBeenCalledWith("own", expect.anything(), expect.objectContaining({ app_name: "Demo" }), "o1")
  })

  it.each([
    ["ok", null],
    ["blocked", "trial"],
    ["blocked", "subscription"],
  ])("has no budget to check when the state is %s for %s", async (state, reason) => {
    mocks.usageState.mockResolvedValue({ success: true, ...blocked, state, reason, status: 200 })
    expect((await post()).context.waited).toEqual([])
  })

  it("still succeeds when the state cannot be worked out", async () => {
    mocks.recordUsageEvent.mockResolvedValue({ success: true, event_uuid: "e1", status: 200 })
    mocks.usageState.mockResolvedValue({ error: true, message: "nope", status: 500 })
    expect(await post()).toMatchObject({ status: 200, body: { recorded: true, event_uuid: "e1" } })
    expect((await post()).body).not.toHaveProperty("state")
  })

  it("refuses an organisation that never subscribed", async () => {
    mocks.getSubscriptionForApp.mockResolvedValue({ success: true, subscription: null })
    expect((await post()).status).toBe(403)
  })
})

it("names both methods for any other", async () => {
  const response = await onRequest({} as Parameters<typeof onRequest>[0])
  expect(response.status).toBe(405)
  expect(response.headers.get("Allow")).toBe("GET, POST")
})
