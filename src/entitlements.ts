// App permissions: what an organisation has granted (`perm:<name>` key-value
// rows under the app's owner namespace), and the claim that tells an app about
// them. Who can use an app at all, and on which tier, is in src/app-access.ts.

import type { AppAccess } from "./app-access.js"
import type { TierKind } from "./app-tiers.js"
import { listAppPermissions, PERM_PREFIX } from "./apps.js"
import { resolveKeyValue } from "./keyvalues-resolver.js"

// --- Grantee-in-org constraint --------------------------------------------

/**
 * Runs an existence SELECT (`SELECT 1 … LIMIT 1`) and returns the success
 * envelope keyed by `key` with whether any row matched. `key` is a compile-time
 * literal, never caller input; a DB error maps to the 500 envelope.
 */
async function queryExists<K extends string>(
  dbClient: DbClient,
  key: K,
  sql: string,
  params: unknown[],
  errorLabel: string,
  errorMessage: string
): Promise<Envelope<{ [P in K]: boolean }>> {
  try {
    const { rowCount } = await dbClient.query(sql, params)
    const data = { [key]: (rowCount ?? 0) > 0 } as { [P in K]: boolean }
    return { success: true, status: 200, ...data }
  } catch (error) {
    console.error(`Error in ${errorLabel}:`, error)
    return {
      error: true,
      message: errorMessage,
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * True if the user holds at least one `organisation_members` row in this org.
 * The role does not matter — a guest still counts; this is the
 * "are they attached to this org at all" check.
 */
export async function isUserInOrg(dbClient: DbClient, org_uuid: string, user_uuid: string): Promise<Envelope<{ member: boolean }>> {
  return queryExists<"member">(
    dbClient,
    "member",
    `SELECT 1 FROM organisation_members
        WHERE org_uuid = $1 AND user_uuid = $2 LIMIT 1`,
    [org_uuid, user_uuid],
    "isUserInOrg",
    "Could not check organisation membership."
  )
}

/** True if `team_uuid` belongs to `org_uuid`. */
export async function isTeamInOrg(dbClient: DbClient, org_uuid: string, team_uuid: string): Promise<Envelope<{ belongs: boolean }>> {
  return queryExists<"belongs">(
    dbClient,
    "belongs",
    `SELECT 1 FROM teams WHERE team_uuid = $1 AND org_uuid = $2 LIMIT 1`,
    [team_uuid, org_uuid],
    "isTeamInOrg",
    "Could not check team membership."
  )
}

/**
 * Asserts the grantee subject (a user or team) belongs to the granting org.
 * Apps are global, so the constraint is "grantee belongs to the org the
 * admin is acting within" — never "grantee belongs to the app". Returns a
 * not-found envelope on a violation so the caller can map it to a 404.
 */
export async function assertGranteeInOrg(
  dbClient: DbClient,
  org_uuid: string,
  grantee: { type: "user"; user_uuid: string } | { type: "team"; team_uuid: string }
): Promise<Envelope> {
  if (grantee.type === "user") {
    const check = await isUserInOrg(dbClient, org_uuid, grantee.user_uuid)
    if (!check.success) return check
    if (!check.member) {
      return {
        success: false,
        message: "That user is not a member of this organisation.",
        status: 404,
      }
    }
    return { success: true, status: 200 }
  }
  const check = await isTeamInOrg(dbClient, org_uuid, grantee.team_uuid)
  if (!check.success) return check
  if (!check.belongs) {
    return {
      success: false,
      message: "That team does not belong to this organisation.",
      status: 404,
    }
  }
  return { success: true, status: 200 }
}

// --- Token-time entitlement read ------------------------------------------

export interface EntitlementClaim {
  app_uuid: string
  org_uuid: string
  /** The kind of the tier. */
  licensing_mode: TierKind | null
  tier: string | null
  perms: Record<string, string>
}

/**
 * Builds the entitlement payload baked into the OIDC `puff:entitlements`
 * claim: the tier from the access check, and every permission the app declares
 * (`perm:<name>`) that resolves to a value for this person.
 *
 * Missing perms are simply omitted from the result rather than emitted with
 * a null value; the consuming app can treat absence as "not granted".
 */
export async function listEntitlementsForToken(
  dbClient: DbClient,
  app_uuid: string,
  user_uuid: string,
  org_uuid: string,
  access: Pick<AppAccess, "tier" | "kind">
): Promise<Envelope<{ claim: EntitlementClaim }>> {
  try {
    const owner = { type: "app" as const, app_uuid }

    const declared = await listAppPermissions(dbClient, app_uuid)
    if (!declared.success) return declared

    const perms: Record<string, string> = {}
    for (const perm of declared.perms) {
      const key = `${PERM_PREFIX}${perm.name}`
      const resolved = await resolveKeyValue(dbClient, {
        owner,
        key,
        user_uuid,
        org_uuid,
      })
      if (!resolved.success) return resolved
      if (resolved.values.length > 0) {
        perms[perm.name] = resolved.values[0] ?? ""
      }
    }

    return {
      success: true,
      claim: {
        app_uuid,
        org_uuid,
        licensing_mode: access.kind,
        tier: access.tier,
        perms,
      },
      status: 200,
    }
    /* v8 ignore start -- defensive: listAppPermissions and resolveKeyValue both
       catch internally and return error envelopes (handled by the `!success`
       checks above), so no DB error propagates to this outer catch. Kept as a
       belt-and-suspenders guard against an unforeseen throw. */
  } catch (error) {
    console.error("Error in listEntitlementsForToken:", error)
    return {
      error: true,
      message: "Could not build entitlement claim.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
    /* v8 ignore stop */
  }
}
