// The licensing settings an app declares for itself: the tiers it sells, the
// permissions it recognises, and the default floating-pool size. All three are
// `app_key_values` rows where the app is both subject and owner — see
// src/apps.ts for the reserved keys and docs/Hierarchy.md for how they resolve.

import { readKeyValue, setKeyValue } from "./app-keyvalues.js"
import { LICENSE_FLOATING_MAX_KEY, LICENSE_PERMS_PREFIX, LICENSE_TIERS_PREFIX, listAppPermissions, listAppTiers } from "./apps.js"
import { hasLiveSubscriptionOnTier } from "./billing.js"
import { parseWholeNumber, validateLicenseName } from "./utilities/app-validation.js"
import { Rollback, runInTransaction } from "./utilities/transaction.js"

const LICENSING_KINDS = ["tier", "perm", "pool"] as const
export type LicensingKind = (typeof LICENSING_KINDS)[number]

/** Type guard for user-supplied kinds. */
export function isLicensingKind(value: string): value is LicensingKind {
  return (LICENSING_KINDS as readonly string[]).includes(value)
}

/** The storage key for an entry. The pool size is a single value, so `name` is ignored for it. */
function keyFor(kind: LicensingKind, name: string): string {
  if (kind === "pool") return LICENSE_FLOATING_MAX_KEY
  return `${kind === "tier" ? LICENSE_TIERS_PREFIX : LICENSE_PERMS_PREFIX}${name}`
}

/** Reads everything an app declares. `pool` is null when no default is set. */
export async function readAppLicensing(
  dbClient: DbClient,
  app_uuid: string
): Promise<Envelope<{ tiers: { name: string; label: string }[]; perms: { name: string; label: string }[]; pool: number | null }>> {
  const tiers = await listAppTiers(dbClient, app_uuid)
  if (!tiers.success) return tiers
  const perms = await listAppPermissions(dbClient, app_uuid)
  if (!perms.success) return perms
  const pool = await readKeyValue(dbClient, app_uuid, { type: "app", app_uuid }, LICENSE_FLOATING_MAX_KEY)
  if (pool.error) return pool
  return {
    success: true,
    tiers: tiers.tiers,
    perms: perms.perms,
    pool: pool.success ? parseWholeNumber(pool.value, 1) : null,
    status: 200,
  }
}

/** Adds or relabels a tier or permission, or sets the default pool size. */
export async function setAppLicensing(
  dbClient: DbClient,
  app_uuid: string,
  kind: LicensingKind,
  name: string,
  value: string
): Promise<Envelope<{ created: boolean }>> {
  const label = value.trim()
  let invalid: string | null
  if (kind === "pool") {
    invalid = parseWholeNumber(label, 1) === null ? "The pool size must be a whole number of 1 or more." : null
  } else {
    invalid = validateLicenseName(name) ?? (label === "" ? "A label is required." : null)
  }
  if (invalid) return { success: false, message: invalid, status: 400 }
  return await setKeyValue(dbClient, app_uuid, { type: "app", app_uuid }, keyFor(kind, name), label)
}

/** Removes an entry. A tier must have no price and no live subscription first. */
export async function removeAppLicensing(dbClient: DbClient, app_uuid: string, kind: LicensingKind, name: string): Promise<Envelope> {
  try {
    return await runInTransaction(dbClient, async (): Promise<Envelope> => {
      const problem = kind === "tier" ? await tierInUse(dbClient, app_uuid, name) : null
      if (problem) throw new Rollback<Envelope>({ success: false, message: problem, status: 409 })
      const { rowCount } = await dbClient.query("DELETE FROM app_key_values WHERE app_uuid = $1 AND owner_app_uuid = $1 AND kv_key = $2", [
        app_uuid,
        keyFor(kind, name),
      ])
      if (!rowCount) throw new Rollback<Envelope>({ success: false, message: "Licensing entry not found.", status: 404 })
      return { success: true, status: 200 }
    })
  } catch (error) {
    console.error("Error in removeAppLicensing:", error)
    return {
      error: true,
      message: "Could not remove the licensing entry.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

async function tierInUse(dbClient: DbClient, app_uuid: string, tier: string): Promise<string | null> {
  const priced = await dbClient.query("SELECT 1 FROM billing_pricing WHERE app_uuid = $1 AND tier = $2 LIMIT 1", [app_uuid, tier])
  if (priced.rows.length > 0) return "Remove this tier's price before removing the tier."
  if (await hasLiveSubscriptionOnTier(dbClient, app_uuid, tier)) {
    return "This tier is in use by a current subscription, so it cannot be removed."
  }
  return null
}
