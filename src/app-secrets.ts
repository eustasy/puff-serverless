// Client secrets for registered apps (`app_secrets`). An app may hold several
// live secrets at once so credentials can be rotated without an outage: add a
// new one, deploy it to the app, then expire or revoke the old one.
//
// Only the salted hash is stored. The plaintext exists in the return value of
// the create path and nowhere else — never log it or put it in audit metadata.

import { encodeBytes } from "./utilities/base64url.js"
import { hashWithAlgo, puff_hashing_password } from "./utilities/hashing.js"
import { Rollback, runInTransaction } from "./utilities/transaction.js"
import { validateDisplayName } from "./utilities/validation.js"

export const MAX_LIVE_APP_SECRETS = 5
const MAX_SECRET_NAME_LENGTH = 100
const MAX_EXPIRY_DAYS = 365
const SECRET_BYTES = 32

// SQL condition for a secret that still authenticates. An expired row lingers
// until its TTL passes, so every "is it usable" query must include this.
const IS_LIVE = "(secret_expires_at IS NULL OR secret_expires_at > NOW())"

export interface NewAppSecret {
  app_secret_uuid: string
  plaintext: string
  /** `hash:salt`, as persisted in `secret_value`. */
  stored: string
  algo: string
}

/** Generates a random client secret together with the hash to store for it. */
export async function generateAppSecret(): Promise<NewAppSecret> {
  const plaintext = encodeBytes(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))
  const { hash, salt, algo } = await puff_hashing_password(plaintext)
  return { app_secret_uuid: crypto.randomUUID(), plaintext, stored: `${hash}:${salt}`, algo }
}

/** Inserts a generated secret. Throws on failure; call it inside a transaction. */
export async function insertAppSecret(dbClient: DbClient, app_uuid: string, secret_name: string, secret: NewAppSecret): Promise<void> {
  await dbClient.query(
    `INSERT INTO app_secrets (app_secret_uuid, app_uuid, secret_name, secret_value, secret_algo)
     VALUES ($1, $2, $3, $4, $5)`,
    [secret.app_secret_uuid, app_uuid, secret_name, secret.stored, secret.algo]
  )
}

/** Creates a secret for an app. The returned `plaintext` cannot be read again. */
export async function createAppSecret(
  dbClient: DbClient,
  app_uuid: string,
  secret_name: string
): Promise<Envelope<{ app_secret_uuid: string; plaintext: string }>> {
  const invalid = validateDisplayName(secret_name, "A secret name is required.", MAX_SECRET_NAME_LENGTH)
  if (invalid) return { success: false, message: invalid, status: 400 }

  try {
    type Result = Envelope<{ app_secret_uuid: string; plaintext: string }>
    const secret = await generateAppSecret()
    return await runInTransaction(dbClient, async (): Promise<Result> => {
      const app = await dbClient.query("SELECT app_uuid FROM apps WHERE app_uuid = $1", [app_uuid])
      if (app.rows.length === 0) {
        throw new Rollback<Result>({ success: false, message: "App not found.", status: 404 })
      }
      const live = await dbClient.query(`SELECT count(*)::INT AS count FROM app_secrets WHERE app_uuid = $1 AND ${IS_LIVE}`, [app_uuid])
      if (live.rows[0].count >= MAX_LIVE_APP_SECRETS) {
        throw new Rollback<Result>({
          success: false,
          message: `An app can have at most ${MAX_LIVE_APP_SECRETS} active secrets. Revoke one before adding another.`,
          status: 409,
        })
      }
      await insertAppSecret(dbClient, app_uuid, secret_name.trim(), secret)
      return { success: true, app_secret_uuid: secret.app_secret_uuid, plaintext: secret.plaintext, status: 201 }
    })
  } catch (error) {
    return dbError("createAppSecret", "Could not create the secret.", error)
  }
}

/** Lists an app's secrets, newest first, including expired rows not yet purged. Never returns the hash. */
export async function listAppSecrets(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ secrets: AppSecretRow[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT app_secret_uuid, app_uuid, secret_name, secret_created_at, secret_last_used, secret_expires_at
       FROM app_secrets WHERE app_uuid = $1 ORDER BY secret_created_at DESC`,
      [app_uuid]
    )
    return { success: true, secrets: rows, status: 200 }
  } catch (error) {
    return dbError("listAppSecrets", "Could not list secrets.", error)
  }
}

/** Sets a live secret to stop working in `days` days. */
export async function expireAppSecret(
  dbClient: DbClient,
  app_uuid: string,
  app_secret_uuid: string,
  days: number
): Promise<Envelope<{ secret_name: string }>> {
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    return { success: false, message: `Expiry must be between 1 and ${MAX_EXPIRY_DAYS} days.`, status: 400 }
  }
  try {
    const { rows } = await dbClient.query(
      `UPDATE app_secrets SET secret_expires_at = NOW()::TIMESTAMP + $3::INT * INTERVAL '1 day'
       WHERE app_uuid = $1 AND app_secret_uuid = $2 AND ${IS_LIVE}
       RETURNING secret_name`,
      [app_uuid, app_secret_uuid, days]
    )
    return secretResult(rows)
  } catch (error) {
    return dbError("expireAppSecret", "Could not set the secret's expiry.", error)
  }
}

/** Deletes a secret, so it stops working immediately. */
export async function revokeAppSecret(
  dbClient: DbClient,
  app_uuid: string,
  app_secret_uuid: string
): Promise<Envelope<{ secret_name: string }>> {
  try {
    const { rows } = await dbClient.query("DELETE FROM app_secrets WHERE app_uuid = $1 AND app_secret_uuid = $2 RETURNING secret_name", [
      app_uuid,
      app_secret_uuid,
    ])
    return secretResult(rows)
  } catch (error) {
    return dbError("revokeAppSecret", "Could not revoke the secret.", error)
  }
}

/**
 * Whether `candidate` is one of the app's live secrets. Throws if the secrets
 * cannot be read. A match records `secret_last_used`, at most every 5 minutes;
 * failing to record it never fails the match.
 */
export async function matchAppSecret(dbClient: DbClient, app_uuid: string, candidate: string): Promise<boolean> {
  const { rows } = await dbClient.query(
    `SELECT app_secret_uuid, secret_value, secret_algo FROM app_secrets WHERE app_uuid = $1 AND ${IS_LIVE}`,
    [app_uuid]
  )
  for (const row of rows) {
    // Split at the first colon only: a salt made by hand may contain more.
    const sep = row.secret_value.indexOf(":")
    if (sep < 0) continue
    const hash = row.secret_value.slice(0, sep)
    const salt = row.secret_value.slice(sep + 1)
    if ((await hashWithAlgo(candidate + salt, row.secret_algo)) !== hash) continue
    await recordUse(dbClient, row.app_secret_uuid)
    return true
  }
  return false
}

async function recordUse(dbClient: DbClient, app_secret_uuid: string): Promise<void> {
  try {
    await dbClient.query(
      `UPDATE app_secrets SET secret_last_used = NOW()
       WHERE app_secret_uuid = $1 AND (secret_last_used IS NULL OR secret_last_used < NOW() - INTERVAL '5 minutes')`,
      [app_secret_uuid]
    )
  } catch (error) {
    console.error("Error recording app secret use:", error)
  }
}

/** Maps a `RETURNING secret_name` result to an envelope; no row means the secret isn't this app's. */
function secretResult(rows: { secret_name: string }[]): Envelope<{ secret_name: string }> {
  const row = rows[0]
  if (!row) return { success: false, message: "Secret not found.", status: 404 }
  return { success: true, secret_name: row.secret_name, status: 200 }
}

function dbError(label: string, message: string, error: unknown): { error: true; message: string; details: string; status: 500 } {
  console.error(`Error in ${label}:`, error)
  return { error: true, message, details: error instanceof Error ? error.message : String(error), status: 500 }
}
