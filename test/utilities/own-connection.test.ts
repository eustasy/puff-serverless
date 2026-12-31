import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeEnv } from "../helpers/fake-env.js"

const pg = vi.hoisted(() => ({ connect: vi.fn(), end: vi.fn() }))
vi.mock("pg", () => ({
  Client: class {
    connect = pg.connect
    end = pg.end
  },
}))
const { withOwnConnection } = await import("../../src/utilities/own-connection.js")
const env = fakeEnv({ HYPERDRIVE: { connectionString: "postgres://localhost/test" } } as Partial<Env>)
const work = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("withOwnConnection", () => {
  it("runs the work on its own connection and closes it", async () => {
    await withOwnConnection(env, "Test", work)
    expect(work).toHaveBeenCalledTimes(1)
    expect(pg.end).toHaveBeenCalledTimes(1)
  })

  it("does nothing without a database binding", async () => {
    await withOwnConnection(fakeEnv(), "Test", work)
    expect(work).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("HYPERDRIVE binding missing"))
  })

  it("never throws, and still closes the connection", async () => {
    work.mockRejectedValue(new Error("work"))
    pg.end.mockRejectedValue(new Error("close"))
    await expect(withOwnConnection(env, "Test", work)).resolves.toBeUndefined()
    expect(pg.end).toHaveBeenCalledTimes(1)
  })
})
