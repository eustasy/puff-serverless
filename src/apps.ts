// Domain module for the `apps` table — registered OAuth clients. Apps are
// globally registered by the operator (no org FK). The OAuth endpoints use the
// active-only reads; the operator pages (functions/api/admin/apps/) use the
// writes and `readAppForOperator`, which also sees disabled apps.
//
// Client secrets live in `app_secrets` — see src/app-secrets.ts.

import { generateAppSecret, insertAppSecret, matchAppSecret } from "./app-secrets.js";
import { runInTransaction } from "./utilities/transaction.js";

/**
 * The four licensing modes an app can declare. `none` skips all license
 * checks; `seat` requires each user/team/org to hold a `license:tier` KV
 * entitlement; `usage` lets any org member through (the app meters usage out
 * of band, the count of users with at least one entitlement row drives the
 * bill); `floating` allocates from a per-org pool of concurrent seats tracked
 * in `app_floating_sessions`.
 */
export const LICENSING_MODES = ["none", "seat", "usage", "floating"] as const;
export type AppLicensingMode = (typeof LICENSING_MODES)[number];

/**
 * Type guard for user-supplied licensing mode strings.
 */
export function isAppLicensingMode(value: unknown): value is AppLicensingMode {
  return typeof value === "string" && (LICENSING_MODES as readonly string[]).includes(value);
}

/**
 * Reserved KV keys the licensing layer reads. Apps may use any other key
 * freely; the namespace `license:*` and `perm:*` are conventions enforced by
 * the entitlement layer, not the database.
 */
export const LICENSE_TIER_KEY = "license:tier";
export const LICENSE_FLOATING_MAX_KEY = "license:floating:max";
export const LICENSE_TIERS_PREFIX = "license:tiers:";
export const LICENSE_PERMS_PREFIX = "license:perms:";
export const PERM_PREFIX = "perm:";

const APP_COLUMNS = "app_uuid, app_name, client_id, redirect_uris, app_active, app_licensing_mode, app_default_trial_days, app_created_at";

/**
 * Shared body of {@link readApp} and {@link readAppByClientId}: reads one active
 * app by a fixed lookup column. `column` is a compile-time literal union, never
 * caller input, so interpolating it into the WHERE clause is safe.
 */
async function readAppBy(dbClient: DbClient, column: "app_uuid" | "client_id", value: string): Promise<Envelope<{ app: AppRow }>> {
  try {
    const query = `
      SELECT ${APP_COLUMNS}
      FROM apps
      WHERE ${column} = $1 AND app_active = TRUE
      LIMIT 1
    `;
    const { rows } = await dbClient.query(query, [value]);
    if (rows.length > 0) {
      return { success: true, app: rows[0], status: 200 };
    }
    return { success: false, message: "App not found.", status: 404 };
  } catch (error) {
    console.error(`Error in readAppBy (${column}):`, error);
    return {
      error: true,
      message: "Could not read app.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    };
  }
}

/**
 * Read a single app by its app_uuid. The app must be active (`app_active` is
 * TRUE); a disabled app is treated as not found from the OAuth layer's point
 * of view — its tokens are rejected without leaking that the registration
 * still exists.
 */
export async function readApp(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ app: AppRow }>> {
  return await readAppBy(dbClient, "app_uuid", app_uuid);
}

/**
 * Read a single app by its public `client_id`. Used as the very first step of
 * /oauth/authorize and /oauth/token to resolve the request to a registered
 * app. Same active-only filter as readApp.
 */
export async function readAppByClientId(dbClient: DbClient, client_id: string): Promise<Envelope<{ app: AppRow }>> {
  return await readAppBy(dbClient, "client_id", client_id);
}

/**
 * Verify a candidate client_secret against every live secret the app holds.
 *
 * Returns `verified: false` (not an error) for an unknown app or a wrong
 * secret, so the caller decides whether to surface a 401 or a generic
 * invalid-client OAuth error.
 */
export async function verifyAppCredentials(
  dbClient: DbClient,
  client_id: string,
  client_secret: string,
): Promise<Envelope<{ verified: boolean; app: AppRow | null }>> {
  try {
    const lookup = await readAppByClientId(dbClient, client_id);
    if (lookup.error) {
      return { error: true, message: lookup.message, status: 500 };
    }
    const verified = lookup.success && (await matchAppSecret(dbClient, lookup.app.app_uuid, client_secret));
    return { success: true, verified, app: verified ? lookup.app : null, status: 200 };
  } catch (error) {
    return dbError("verifyAppCredentials", "Could not verify app credentials.", error);
  }
}

/**
 * List all apps (active and disabled), for the operator pages.
 */
export async function listApps(dbClient: DbClient): Promise<Envelope<{ apps: AppRow[] }>> {
  try {
    const query = `
      SELECT ${APP_COLUMNS}
      FROM apps
      ORDER BY app_created_at DESC
    `;
    const { rows } = await dbClient.query(query);
    return { success: true, apps: rows, status: 200 };
  } catch (error) {
    console.error("Error in listApps:", error);
    return {
      error: true,
      message: "Could not list apps.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    };
  }
}

/** The settings an operator can change after registration. */
export interface AppDetails {
  app_name: string;
  redirect_uris: string[];
  app_licensing_mode: AppLicensingMode;
  app_default_trial_days: number | null;
}

/**
 * Register an app together with its first client secret. `details` must already
 * be validated. The returned `plaintext` secret cannot be read again.
 */
export async function createApp(
  dbClient: DbClient,
  client_id: string,
  details: AppDetails,
): Promise<Envelope<{ app_uuid: string; plaintext: string }>> {
  const app_uuid = crypto.randomUUID();
  try {
    const secret = await generateAppSecret();
    await runInTransaction(dbClient, async () => {
      await dbClient.query(
        `INSERT INTO apps (app_uuid, app_name, client_id, redirect_uris, app_licensing_mode, app_default_trial_days)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [app_uuid, details.app_name, client_id, details.redirect_uris, details.app_licensing_mode, details.app_default_trial_days],
      );
      await insertAppSecret(dbClient, app_uuid, "Initial", secret);
    });
    return { success: true, app_uuid, plaintext: secret.plaintext, status: 201 };
  } catch (error) {
    if ((error as { code?: unknown }).code === "23505") {
      return { success: false, message: "That client ID is already in use.", status: 409 };
    }
    return dbError("createApp", "Could not register the app.", error);
  }
}

/** Read an app whether or not it is active. Operator pages only: OAuth must use {@link readApp}. */
export async function readAppForOperator(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ app: AppRow }>> {
  try {
    const { rows } = await dbClient.query(`SELECT ${APP_COLUMNS} FROM apps WHERE app_uuid = $1 LIMIT 1`, [app_uuid]);
    if (rows.length === 0) return APP_NOT_FOUND;
    return { success: true, app: rows[0], status: 200 };
  } catch (error) {
    return dbError("readAppForOperator", "Could not read app.", error);
  }
}

/** Replace an app's editable details. `client_id` is fixed at registration. */
export async function updateApp(dbClient: DbClient, app_uuid: string, details: AppDetails): Promise<Envelope> {
  return await updateAppRow(
    dbClient,
    "updateApp",
    `UPDATE apps SET app_name = $2, redirect_uris = $3, app_licensing_mode = $4, app_default_trial_days = $5
     WHERE app_uuid = $1`,
    [app_uuid, details.app_name, details.redirect_uris, details.app_licensing_mode, details.app_default_trial_days],
  );
}

/** Enable or disable an app. A disabled app cannot authenticate or start new authorizations. */
export async function setAppActive(dbClient: DbClient, app_uuid: string, active: boolean): Promise<Envelope> {
  return await updateAppRow(dbClient, "setAppActive", "UPDATE apps SET app_active = $1 WHERE app_uuid = $2", [active, app_uuid]);
}

const APP_NOT_FOUND = { success: false, message: "App not found.", status: 404 } as const;

async function updateAppRow(dbClient: DbClient, label: string, sql: string, values: unknown[]): Promise<Envelope> {
  try {
    const { rowCount } = await dbClient.query(sql, values);
    return rowCount ? { success: true, status: 200 } : APP_NOT_FOUND;
  } catch (error) {
    return dbError(label, "Could not update the app.", error);
  }
}

function dbError(label: string, message: string, error: unknown): { error: true; message: string; details: string; status: 500 } {
  console.error(`Error in ${label}:`, error);
  return { error: true, message, details: error instanceof Error ? error.message : String(error), status: 500 };
}

/**
 * Shared body of {@link listAppTiers} and {@link listAppPermissions}: reads the
 * `app_key_values` rows an app declares for itself (subject = owner = app) whose
 * key starts with `prefix`, returning each as `{ name, label }` where `name` is
 * the key suffix after the prefix and `label` is the stored value.
 */
async function listAppLicenseEntries(
  dbClient: DbClient,
  app_uuid: string,
  prefix: string,
  errorLabel: string,
  errorMessage: string,
): Promise<Envelope<{ entries: { name: string; label: string }[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT kv_key, kv_value FROM app_key_values WHERE app_uuid = $1 AND owner_app_uuid = $1 AND kv_key LIKE $2 ESCAPE '\\' ORDER BY kv_key ASC`,
      [app_uuid, `${prefix}%`],
    );
    const entries = rows.map((row) => ({
      name: row.kv_key.slice(prefix.length),
      label: row.kv_value,
    }));
    return { success: true, entries, status: 200 };
  } catch (error) {
    console.error(`Error in ${errorLabel}:`, error);
    return {
      error: true,
      message: errorMessage,
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    };
  }
}

/**
 * Reads the tiers an app declares for itself. Tiers live in `app_key_values`
 * with the app as both subject and owner, under the `license:tiers:<name>` key
 * convention — the key suffix is the tier identifier (the value users get
 * granted in `license:tier`), the value is the human-readable label or
 * description. Returns an empty list when the app has not declared any.
 */
export async function listAppTiers(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ tiers: { name: string; label: string }[] }>> {
  const result = await listAppLicenseEntries(dbClient, app_uuid, LICENSE_TIERS_PREFIX, "listAppTiers", "Could not list app tiers.");
  if (result.success) {
    return { success: true, tiers: result.entries, status: 200 };
  }
  return result;
}

/**
 * Reads the permission keys an app declares for itself. Apps may publish the
 * full set of `perm:*` keys they recognise so an operator UI can offer them as
 * a checklist when an org grants entitlements. Stored in `app_key_values`
 * (subject = owner = app) under `license:perms:<name>` keys; the key suffix
 * is the permission identifier and the value is the display label.
 */
export async function listAppPermissions(
  dbClient: DbClient,
  app_uuid: string,
): Promise<Envelope<{ perms: { name: string; label: string }[] }>> {
  const result = await listAppLicenseEntries(
    dbClient,
    app_uuid,
    LICENSE_PERMS_PREFIX,
    "listAppPermissions",
    "Could not list app permissions.",
  );
  if (result.success) {
    return { success: true, perms: result.entries, status: 200 };
  }
  return result;
}
