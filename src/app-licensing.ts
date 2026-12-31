// The permissions an app declares that it recognises. They are
// `app_key_values` rows where the app is both subject and owner — see
// src/apps.ts for the reserved keys. The tiers an app sells are in
// src/app-tiers.ts.

import { setKeyValue } from "./app-keyvalues.js"
import { LICENSE_PERMS_PREFIX } from "./apps.js"
import { validateLicenseName } from "./utilities/app-validation.js"

/** Adds or relabels a permission. */
export async function setAppPermission(
  dbClient: DbClient,
  app_uuid: string,
  name: string,
  value: string
): Promise<Envelope<{ created: boolean }>> {
  const label = value.trim()
  const invalid = validateLicenseName(name) ?? (label === "" ? "A label is required." : null)
  if (invalid) return { success: false, message: invalid, status: 400 }
  return await setKeyValue(dbClient, app_uuid, { type: "app", app_uuid }, `${LICENSE_PERMS_PREFIX}${name}`, label)
}

/** Removes a permission. */
export async function removeAppPermission(dbClient: DbClient, app_uuid: string, name: string): Promise<Envelope> {
  try {
    const { rowCount } = await dbClient.query("DELETE FROM app_key_values WHERE app_uuid = $1 AND owner_app_uuid = $1 AND kv_key = $2", [
      app_uuid,
      `${LICENSE_PERMS_PREFIX}${name}`,
    ])
    return rowCount ? { success: true, status: 200 } : { success: false, message: "Permission not found.", status: 404 }
  } catch (error) {
    console.error("Error in removeAppPermission:", error)
    return {
      error: true,
      message: "Could not remove the permission.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}
