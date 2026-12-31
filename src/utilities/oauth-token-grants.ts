// Grant-flow orchestration for the OAuth token endpoint. Kept separate from
// oauth-token.ts (which holds the token *primitives* — JWT building, basic-auth
// parsing, response serialisation): this module is the per-grant-type control
// flow the `/oauth/token` controller dispatches into.

import { oauthErrorResponse, verifyPkce } from "../oauth.js"
import {
  consumeAuthorizationCode,
  consumeRefreshToken,
  createRefreshToken,
  findRefreshToken,
  revokeRefreshTokenChain,
} from "../oauth-grants.js"
import { checkAppAccess } from "../app-access.js"
import { checkoutFloatingSeat, releaseFloatingSeat } from "../app-floating-sessions.js"
import { recordSeatUse } from "../seats.js"
import { ACCESS_TOKEN_TTL_SECONDS, buildAccessToken, buildIdToken, tokenResponse, type TokenResponse } from "./oauth-token.js"

/** Told when a person starts counting towards a tier this month, so the organisation can be warned if it is now over. */
export type OnSeatUsed = (org_uuid: string, tier: string) => void

/**
 * Checks that a person can still use the app, and takes the place or counts the
 * seat that their tier needs. Returns null to go ahead, or the OAuth error to
 * send back; `revoked` marks the case where access has ended rather than failed
 * for now.
 */
async function admit(
  dbClient: DbClient,
  app: AppRow,
  grant: { org_uuid: string | null; user_uuid: string },
  onSeatUsed: OnSeatUsed
): Promise<{ response: Response; revoked: boolean } | null> {
  const access = await checkAppAccess(dbClient, app, grant.org_uuid, grant.user_uuid)
  if (!access.success) return { response: oauthErrorResponse("server_error", "Could not check access", 500), revoked: false }
  if (!access.allowed) return { response: oauthErrorResponse("invalid_grant", "Access to this app has ended."), revoked: true }
  const { org_uuid, user_uuid } = grant
  if (!org_uuid || !access.tier) return null

  if (access.kind === "floating") {
    const place = await checkoutFloatingSeat(dbClient, app.app_uuid, org_uuid, user_uuid, access.tier, ACCESS_TOKEN_TTL_SECONDS)
    if (place.success) return null
    const response = place.error
      ? oauthErrorResponse("server_error", "Could not take a floating licence", 500)
      : oauthErrorResponse("access_denied", place.message)
    return { response, revoked: false }
  }
  if (access.kind === "seat") {
    // Never a reason to refuse: an uncounted seat costs less than locking someone out.
    const seat = await recordSeatUse(dbClient, org_uuid, app.app_uuid, user_uuid, access.tier)
    if (!seat.success) console.error("token: seat not counted:", seat.message)
    else if (seat.changed) onSeatUsed(org_uuid, access.tier)
  }
  return null
}

/**
 * Mints the access token and (when `openid` is requested) the ID token that both
 * grant flows return. The only per-flow difference is `nonce` — present on the
 * initial code exchange, null on refresh per OIDC §12.1.
 */
async function mintTokens(
  env: Env,
  dbClient: DbClient,
  ctx: { app: AppRow; issuer: string; user_uuid: string; scopes: string[]; org_uuid: string | null; nonce: string | null }
): Promise<{ access_token: string; id_token: string | null }> {
  const access_token = await buildAccessToken(env, {
    user_uuid: ctx.user_uuid,
    client_id: ctx.app.client_id,
    issuer: ctx.issuer,
    scopes: ctx.scopes,
    org_uuid: ctx.org_uuid,
  })
  const id_token = await buildIdToken(env, dbClient, {
    user_uuid: ctx.user_uuid,
    client_id: ctx.app.client_id,
    issuer: ctx.issuer,
    scopes: ctx.scopes,
    nonce: ctx.nonce,
    app: ctx.app,
    org_uuid: ctx.org_uuid,
  })
  return { access_token, id_token }
}

/**
 * `authorization_code` grant: validates PKCE against the consumed code, checks
 * access, then mints tokens. A refresh token is
 * issued only when `offline_access` was granted, and a mint failure there is
 * tolerated (logged) rather than failing the exchange.
 */
export async function handleAuthorizationCodeGrant(
  env: Env,
  dbClient: DbClient,
  app: AppRow,
  form: URLSearchParams,
  issuer: string,
  onSeatUsed: OnSeatUsed
): Promise<Response> {
  const code = form.get("code") || ""
  const redirect_uri = form.get("redirect_uri") || ""
  const code_verifier = form.get("code_verifier") || ""
  if (!code || !redirect_uri || !code_verifier) {
    return oauthErrorResponse("invalid_request", "code, redirect_uri and code_verifier are required")
  }

  const consumed = await consumeAuthorizationCode(dbClient, code, app.app_uuid, redirect_uri)
  if (consumed.error) {
    return oauthErrorResponse("server_error", "DB error", 500)
  }
  if (!consumed.success) {
    return oauthErrorResponse("invalid_grant", consumed.message)
  }
  const grant = consumed.grant

  if (!grant.code_challenge || !grant.code_challenge_method) {
    return oauthErrorResponse("invalid_grant", "Authorization code is missing PKCE challenge")
  }
  const pkceOk = await verifyPkce(code_verifier, grant.code_challenge, grant.code_challenge_method)
  if (!pkceOk) {
    return oauthErrorResponse("invalid_grant", "PKCE verification failed")
  }

  const scopes = grant.scopes
  const grant_org_uuid = grant.org_uuid

  const refused = await admit(dbClient, app, grant, onSeatUsed)
  if (refused) return refused.response

  const { access_token, id_token } = await mintTokens(env, dbClient, {
    app,
    issuer,
    user_uuid: grant.user_uuid,
    scopes,
    org_uuid: grant_org_uuid,
    nonce: grant.nonce,
  })

  let refresh_token: string | undefined
  if (scopes.includes("offline_access")) {
    const refresh = await createRefreshToken(dbClient, {
      user_uuid: grant.user_uuid,
      app_uuid: app.app_uuid,
      org_uuid: grant_org_uuid,
      scopes,
      parent_grant_value: null,
    })
    if (refresh.success) {
      refresh_token = refresh.token
    } else {
      console.error("token: refresh token mint failed:", refresh.message)
    }
  }

  const body: TokenResponse = {
    access_token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    scope: scopes.join(" "),
  }
  if (refresh_token) body.refresh_token = refresh_token
  if (id_token) body.id_token = id_token
  return tokenResponse(body)
}

/**
 * `refresh_token` grant: consumes (rotates) the presented token. A consume
 * failure is treated as suspected reuse and revokes the whole chain. The
 * access check runs first; if access has ended, the chain is revoked too. Rotation always issues a new refresh token; a rotation failure is a hard
 * 500.
 */
export async function handleRefreshTokenGrant(
  env: Env,
  dbClient: DbClient,
  app: AppRow,
  form: URLSearchParams,
  issuer: string,
  onSeatUsed: OnSeatUsed
): Promise<Response> {
  const presented = form.get("refresh_token") || ""
  if (!presented) {
    return oauthErrorResponse("invalid_request", "refresh_token is required")
  }

  // Before the token is used up, so that a full pool or a failed check leaves it
  // valid for the app to try again. A free app has nothing to check.
  if (!app.app_free) {
    const current = await findRefreshToken(dbClient, presented, app.app_uuid)
    if (!current.success) return oauthErrorResponse("server_error", "DB error", 500)
    const refused = current.grant && (await admit(dbClient, app, current.grant, onSeatUsed))
    if (refused) {
      if (refused.revoked) {
        await revokeRefreshTokenChain(dbClient, presented)
        if (current.grant?.org_uuid) await releaseFloatingSeat(dbClient, app.app_uuid, current.grant.org_uuid, current.grant.user_uuid)
      }
      return refused.response
    }
  }

  const consumed = await consumeRefreshToken(dbClient, presented, app.app_uuid)
  if (consumed.error) {
    return oauthErrorResponse("server_error", "DB error", 500)
  }
  if (!consumed.success) {
    // Could be expired, wrong app, or already used. The last is suspected reuse —
    // invalidate the chain so a leaked token can't keep being exchanged.
    await revokeRefreshTokenChain(dbClient, presented)
    return oauthErrorResponse("invalid_grant", consumed.message)
  }
  const grant = consumed.grant
  const scopes = grant.scopes
  const grant_org_uuid = grant.org_uuid

  const { access_token, id_token } = await mintTokens(env, dbClient, {
    app,
    issuer,
    user_uuid: grant.user_uuid,
    scopes,
    org_uuid: grant_org_uuid,
    nonce: null, // OIDC §12.1 — nonce is not re-issued during refresh.
  })

  const rotated = await createRefreshToken(dbClient, {
    user_uuid: grant.user_uuid,
    app_uuid: app.app_uuid,
    org_uuid: grant_org_uuid,
    scopes,
    parent_grant_value: grant.grant_value,
  })
  if (rotated.error || !rotated.success) {
    return oauthErrorResponse("server_error", "Could not rotate token", 500)
  }

  const body: TokenResponse = {
    access_token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    scope: scopes.join(" "),
    refresh_token: rotated.token,
  }
  if (id_token) body.id_token = id_token
  return tokenResponse(body)
}
