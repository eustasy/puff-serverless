import { describe, it, expect, vi, beforeEach } from "vitest"
import { FakeDb } from "../helpers/fake-db.js"
import { fakeEnv } from "../helpers/fake-env.js"
import { generatePkcePair } from "../../src/utilities/oauth-state-cookie.js"

// The grant handlers orchestrate real PKCE verification + token serialisation
// over mocked grant storage, floating-seat allocation, and token minting.
const mocks = vi.hoisted(() => ({
  consumeAuthorizationCode: vi.fn(),
  consumeRefreshToken: vi.fn(),
  createRefreshToken: vi.fn(),
  revokeRefreshTokenChain: vi.fn(),
  checkoutFloatingSeat: vi.fn(),
  releaseFloatingSeat: vi.fn(),
  checkAppAccess: vi.fn(),
  recordSeatUse: vi.fn(),
  findRefreshToken: vi.fn(),
  buildAccessToken: vi.fn(),
  buildIdToken: vi.fn(),
}))
vi.mock("../../src/oauth-grants.js", () => ({
  consumeAuthorizationCode: mocks.consumeAuthorizationCode,
  consumeRefreshToken: mocks.consumeRefreshToken,
  findRefreshToken: mocks.findRefreshToken,
  createRefreshToken: mocks.createRefreshToken,
  revokeRefreshTokenChain: mocks.revokeRefreshTokenChain,
}))
vi.mock("../../src/app-access.js", () => ({ checkAppAccess: mocks.checkAppAccess }))
vi.mock("../../src/seats.js", () => ({ recordSeatUse: mocks.recordSeatUse }))
vi.mock("../../src/app-floating-sessions.js", () => ({
  checkoutFloatingSeat: mocks.checkoutFloatingSeat,
  releaseFloatingSeat: mocks.releaseFloatingSeat,
}))
// Keep tokenResponse + ACCESS_TOKEN_TTL_SECONDS real; only stub the JWT builders.
vi.mock("../../src/utilities/oauth-token.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/utilities/oauth-token.js")>()
  return { ...actual, buildAccessToken: mocks.buildAccessToken, buildIdToken: mocks.buildIdToken }
})

const { handleAuthorizationCodeGrant, handleRefreshTokenGrant } = await import("../../src/utilities/oauth-token-grants.js")

const env = fakeEnv()
const issuer = "https://issuer.example"
const appWith = (kind: "free" | "paid") => ({ app_uuid: "a1", client_id: "client-1", app_free: kind === "free" }) as AppRow
const onSeatUsed = vi.fn()
const withAccess = (kind: "seat" | "floating" | "usage") =>
  mocks.checkAppAccess.mockResolvedValue({ success: true, allowed: true, tier: "pro", kind, status: 200 })
const noAccess = { success: true, allowed: false, tier: null, kind: null, status: 200 }
const db = () => new FakeDb().client

beforeEach(() => {
  vi.clearAllMocks()
  withAccess("seat")
  mocks.recordSeatUse.mockResolvedValue({ success: true, changed: false, status: 200 })
  mocks.buildAccessToken.mockResolvedValue("access-token")
  mocks.buildIdToken.mockResolvedValue("id-token")
})

describe("handleAuthorizationCodeGrant", () => {
  async function codeGrant(over: { scopes?: string[]; org_uuid?: string | null } = {}) {
    const pair = await generatePkcePair()
    mocks.consumeAuthorizationCode.mockResolvedValue({
      success: true,
      grant: {
        code_challenge: pair.challenge,
        code_challenge_method: "S256",
        scopes: over.scopes ?? ["openid"],
        org_uuid: over.org_uuid ?? null,
        user_uuid: "u1",
        nonce: "n1",
      },
    })
    const form = new URLSearchParams({ code: "the-code", redirect_uri: "https://app/cb", code_verifier: pair.verifier })
    return { pair, form }
  }

  it("400s when code, redirect_uri or code_verifier is missing", async () => {
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), new URLSearchParams(), issuer, onSeatUsed)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: "invalid_request" })
  })

  it("500s on a DB error consuming the code", async () => {
    mocks.consumeAuthorizationCode.mockResolvedValue({ error: true, message: "db" })
    const form = new URLSearchParams({ code: "c", redirect_uri: "r", code_verifier: "v" })
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: "server_error" })
  })

  it("rejects an unredeemable code as invalid_grant", async () => {
    mocks.consumeAuthorizationCode.mockResolvedValue({ success: false, message: "expired" })
    const form = new URLSearchParams({ code: "c", redirect_uri: "r", code_verifier: "v" })
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
  })

  it("rejects a code with no stored PKCE challenge", async () => {
    mocks.consumeAuthorizationCode.mockResolvedValue({
      success: true,
      grant: { code_challenge: null, code_challenge_method: null, scopes: ["openid"], org_uuid: null, user_uuid: "u1", nonce: null },
    })
    const form = new URLSearchParams({ code: "c", redirect_uri: "r", code_verifier: "v" })
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
  })

  it("rejects a mismatched PKCE verifier", async () => {
    const { form } = await codeGrant()
    form.set("code_verifier", (await generatePkcePair()).verifier) // wrong verifier
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
  })

  it("mints an access + id token on success without a refresh token", async () => {
    const { form } = await codeGrant()
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      access_token: "access-token",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid",
      id_token: "id-token",
    })
    expect(body).not.toHaveProperty("refresh_token")
    expect(mocks.createRefreshToken).not.toHaveBeenCalled()
  })

  it("omits id_token when the grant yields none (no openid scope)", async () => {
    mocks.buildIdToken.mockResolvedValue(null)
    const { form } = await codeGrant({ scopes: ["profile"] })
    const body = await (await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).json()
    expect(body).not.toHaveProperty("id_token")
    expect(body).toMatchObject({ access_token: "access-token" })
  })

  it("issues a refresh token when offline_access is granted", async () => {
    mocks.createRefreshToken.mockResolvedValue({ success: true, token: "refresh-1" })
    const { form } = await codeGrant({ scopes: ["openid", "offline_access"] })
    const body = await (await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).json()
    expect(body).toMatchObject({ refresh_token: "refresh-1" })
  })

  it("tolerates a refresh-token mint failure", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.createRefreshToken.mockResolvedValue({ success: false, message: "nope" })
    const { form } = await codeGrant({ scopes: ["openid", "offline_access"] })
    const body = await (await handleAuthorizationCodeGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).json()
    expect(body).not.toHaveProperty("refresh_token")
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  const exchange = async (org_uuid: string | null = "o1") => {
    const { form } = await codeGrant({ org_uuid, scopes: ["openid", "offline_access"] })
    mocks.createRefreshToken.mockResolvedValue({ success: true, token: "refresh-1" })
    const response = await handleAuthorizationCodeGrant(env, db(), appWith("paid"), form, issuer, onSeatUsed)
    return { status: response.status, body: await response.json() }
  }

  it.each([
    [noAccess, 400, "invalid_grant"],
    [{ error: true, message: "db", status: 500 }, 500, "server_error"],
  ])("issues nothing when access is refused or cannot be checked", async (access, status, error) => {
    mocks.checkAppAccess.mockResolvedValue(access)
    expect(await exchange()).toMatchObject({ status, body: { error } })
    expect(mocks.buildAccessToken).not.toHaveBeenCalled()
    expect(mocks.createRefreshToken).not.toHaveBeenCalled()
  })

  it("counts a seat, and reports it only when the count changed", async () => {
    expect((await exchange()).status).toBe(200)
    expect(mocks.recordSeatUse).toHaveBeenCalledWith(expect.anything(), "o1", "a1", "u1", "pro")
    expect(mocks.checkoutFloatingSeat).not.toHaveBeenCalled()
    expect(onSeatUsed).not.toHaveBeenCalled()
    mocks.recordSeatUse.mockResolvedValue({ success: true, changed: true, status: 200 })
    await exchange()
    expect(onSeatUsed).toHaveBeenCalledWith("o1", "pro")
  })

  it("still issues tokens when the seat cannot be counted", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.recordSeatUse.mockResolvedValue({ error: true, message: "db", status: 500 })
    expect((await exchange()).status).toBe(200)
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("does not count or hold a seat for a fixed-price tier", async () => {
    withAccess("usage")
    expect((await exchange()).status).toBe(200)
    expect(mocks.recordSeatUse).not.toHaveBeenCalled()
    expect(mocks.checkoutFloatingSeat).not.toHaveBeenCalled()
  })

  it.each([
    [{ success: true }, 200, undefined],
    [{ success: false, message: "pool full", status: 409 }, 400, "access_denied"],
    [{ error: true, message: "db", status: 500 }, 500, "server_error"],
  ])("needs a place in the tier's pool for a floating tier", async (seat, status, error) => {
    withAccess("floating")
    mocks.checkoutFloatingSeat.mockResolvedValue(seat)
    const result = await exchange()
    expect(result.status).toBe(status)
    expect((result.body as { error?: string }).error).toBe(error)
    expect(mocks.checkoutFloatingSeat).toHaveBeenCalledWith(expect.anything(), "a1", "o1", "u1", "pro", 3600)
    expect(mocks.recordSeatUse).not.toHaveBeenCalled()
  })
})

describe("handleRefreshTokenGrant", () => {
  const okGrant = { scopes: ["openid"], org_uuid: null as string | null, user_uuid: "u1", grant_value: "gv-1" }

  it("400s without a refresh_token", async () => {
    const response = await handleRefreshTokenGrant(env, db(), appWith("free"), new URLSearchParams(), issuer, onSeatUsed)
    expect(await response.json()).toMatchObject({ error: "invalid_request" })
  })

  it("500s on a DB error consuming the token", async () => {
    mocks.consumeRefreshToken.mockResolvedValue({ error: true, message: "db" })
    const form = new URLSearchParams({ refresh_token: "rt" })
    expect((await handleRefreshTokenGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).status).toBe(500)
  })

  it("revokes the whole chain on a failed consume (suspected reuse)", async () => {
    mocks.consumeRefreshToken.mockResolvedValue({ success: false, message: "already used" })
    const form = new URLSearchParams({ refresh_token: "leaked" })
    const response = await handleRefreshTokenGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)
    expect(await response.json()).toMatchObject({ error: "invalid_grant" })
    expect(mocks.revokeRefreshTokenChain).toHaveBeenCalledWith(expect.anything(), "leaked")
  })

  it("rotates the refresh token and mints fresh access/id tokens", async () => {
    mocks.consumeRefreshToken.mockResolvedValue({ success: true, grant: okGrant })
    mocks.createRefreshToken.mockResolvedValue({ success: true, token: "rotated-1" })
    const form = new URLSearchParams({ refresh_token: "rt" })
    const body = await (await handleRefreshTokenGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).json()
    expect(body).toMatchObject({ access_token: "access-token", refresh_token: "rotated-1", id_token: "id-token" })
  })

  it("omits id_token when the refreshed grant has no openid scope", async () => {
    mocks.buildIdToken.mockResolvedValue(null)
    mocks.consumeRefreshToken.mockResolvedValue({ success: true, grant: { ...okGrant, scopes: ["profile"] } })
    mocks.createRefreshToken.mockResolvedValue({ success: true, token: "rotated-1" })
    const form = new URLSearchParams({ refresh_token: "rt" })
    const body = await (await handleRefreshTokenGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).json()
    expect(body).not.toHaveProperty("id_token")
    expect(body).toMatchObject({ refresh_token: "rotated-1" })
  })

  it("500s when rotation fails", async () => {
    mocks.consumeRefreshToken.mockResolvedValue({ success: true, grant: okGrant })
    mocks.createRefreshToken.mockResolvedValue({ error: true, message: "nope" })
    const form = new URLSearchParams({ refresh_token: "rt" })
    expect((await handleRefreshTokenGrant(env, db(), appWith("free"), form, issuer, onSeatUsed)).status).toBe(500)
  })

  describe("for a licensed app", () => {
    const refresh = async () => {
      mocks.findRefreshToken.mockResolvedValue({ success: true, grant: { ...okGrant, org_uuid: "o1" }, status: 200 })
      mocks.consumeRefreshToken.mockResolvedValue({ success: true, grant: { ...okGrant, org_uuid: "o1" } })
      mocks.createRefreshToken.mockResolvedValue({ success: true, token: "rotated-1" })
      const response = await handleRefreshTokenGrant(
        env,
        db(),
        appWith("paid"),
        new URLSearchParams({ refresh_token: "rt" }),
        issuer,
        onSeatUsed
      )
      return { status: response.status, body: (await response.json()) as { error?: string } }
    }

    it("rotates the token and counts the seat while access lasts", async () => {
      mocks.recordSeatUse.mockResolvedValue({ success: true, changed: true, status: 200 })
      expect((await refresh()).body).toMatchObject({ refresh_token: "rotated-1" })
      expect(onSeatUsed).toHaveBeenCalledWith("o1", "pro")
    })

    it("revokes the chain and frees the floating place once access is removed", async () => {
      mocks.checkAppAccess.mockResolvedValue(noAccess)
      expect((await refresh()).body.error).toBe("invalid_grant")
      expect(mocks.revokeRefreshTokenChain).toHaveBeenCalledWith(expect.anything(), "rt")
      expect(mocks.releaseFloatingSeat).toHaveBeenCalledWith(expect.anything(), "a1", "o1", "u1")
      expect(mocks.buildAccessToken).not.toHaveBeenCalled()
      expect(mocks.createRefreshToken).not.toHaveBeenCalled()
    })

    it("leaves the token usable when the check fails or the pool is full, so the app can try again", async () => {
      mocks.checkAppAccess.mockResolvedValue({ error: true, message: "db", status: 500 })
      expect((await refresh()).body.error).toBe("server_error")
      withAccess("floating")
      mocks.checkoutFloatingSeat.mockResolvedValue({ success: false, message: "pool full", status: 409 })
      expect((await refresh()).body.error).toBe("access_denied")
      expect(mocks.consumeRefreshToken).not.toHaveBeenCalled()
      expect(mocks.revokeRefreshTokenChain).not.toHaveBeenCalled()
    })

    it("does not count a seat for a token that is not current", async () => {
      mocks.findRefreshToken.mockResolvedValue({ success: true, grant: null, status: 200 })
      mocks.consumeRefreshToken.mockResolvedValue({ success: false, message: "already used" })
      const form = new URLSearchParams({ refresh_token: "old" })
      const response = await handleRefreshTokenGrant(env, db(), appWith("paid"), form, issuer, onSeatUsed)
      expect(await response.json()).toMatchObject({ error: "invalid_grant" })
      expect(mocks.recordSeatUse).not.toHaveBeenCalled()
      expect(mocks.revokeRefreshTokenChain).toHaveBeenCalledWith(expect.anything(), "old")
    })

    it("returns server_error when the token cannot be read", async () => {
      mocks.findRefreshToken.mockResolvedValue({ error: true, message: "db", status: 500 })
      const form = new URLSearchParams({ refresh_token: "rt" })
      expect((await handleRefreshTokenGrant(env, db(), appWith("paid"), form, issuer, onSeatUsed)).status).toBe(500)
    })
  })
})
