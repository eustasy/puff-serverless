// Floating licences: each floating tier has a pool of places per organisation,
// taken when someone signs in and freed when their access token expires. Each
// row in `app_floating_sessions` is one person currently holding a place. Pool
// sizes are in src/seats.ts.

import { runInTransaction, Rollback } from "./utilities/transaction.js"
import { getPool } from "./seats.js"
import { dbError } from "./utilities/db-error.js"

/** Default seat lifetime — aligned with the OAuth access-token TTL (1 hour). */
export const DEFAULT_FLOATING_SEAT_TTL_SECONDS = 60 * 60

/**
 * Takes, or extends, a place in a tier's pool for `(app, org, user)`. A person
 * holds at most one place per organisation and app, however many devices they
 * use. One who already holds a current place on this tier keeps it; anyone
 * else, including a person moving from another tier or whose place has expired,
 * needs a free one. A full pool returns 409, which callers map to
 * `access_denied`.
 *
 * SERIALIZABLE: the count-then-insert is in a transaction, so two people cannot
 * both take the last place.
 */
export async function checkoutFloatingSeat(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  user_uuid: string,
  tier: string,
  ttl_seconds: number = DEFAULT_FLOATING_SEAT_TTL_SECONDS
): Promise<Envelope<{ allocated: "new" | "existing"; expires_at: Date }>> {
  type Result = Envelope<{ allocated: "new" | "existing"; expires_at: Date }>
  try {
    return await runInTransaction(dbClient, async (): Promise<Result> => {
      const held = await dbClient.query(
        `SELECT tier FROM app_floating_sessions
          WHERE app_uuid = $1 AND org_uuid = $2 AND user_uuid = $3 AND expires_at > NOW()`,
        [app_uuid, org_uuid, user_uuid]
      )
      const isExisting = held.rows[0]?.tier === tier

      if (!isExisting) {
        const pool = await getPool(dbClient, app_uuid, org_uuid, tier)
        if (!pool.success) throw new Rollback<Result>(pool)
        const others = await dbClient.query(
          `SELECT count(*) AS count FROM app_floating_sessions
            WHERE app_uuid = $1 AND org_uuid = $2 AND tier = $3 AND user_uuid <> $4 AND expires_at > NOW()`,
          [app_uuid, org_uuid, tier, user_uuid]
        )
        if (Number(others.rows[0]?.count) >= pool.size) {
          throw new Rollback<Result>({ success: false, message: "Every floating licence for this app is in use.", status: 409 })
        }
      }

      const upsert = await dbClient.query(
        `INSERT INTO app_floating_sessions (app_uuid, org_uuid, user_uuid, tier, heartbeat_at, expires_at)
          VALUES ($1, $2, $3, $4, NOW(), NOW() + ($5 || ' seconds')::INTERVAL)
          ON CONFLICT (app_uuid, org_uuid, user_uuid) DO UPDATE
            SET tier = excluded.tier, heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at
          RETURNING expires_at`,
        [app_uuid, org_uuid, user_uuid, tier, ttl_seconds]
      )
      return { success: true, allocated: isExisting ? "existing" : "new", expires_at: upsert.rows[0].expires_at, status: 200 }
    })
  } catch (error) {
    return dbError("checkoutFloatingSeat", "Could not take a floating licence.", error)
  }
}

/**
 * Bumps `heartbeat_at` / `expires_at` for an already-allocated seat. Does
 * nothing (returns `existing: false`) if no row matches — the caller can
 * decide whether that is a problem or just race with a cleanup.
 */
export async function heartbeatFloatingSeat(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  user_uuid: string,
  ttl_seconds: number = DEFAULT_FLOATING_SEAT_TTL_SECONDS
): Promise<Envelope<{ existing: boolean }>> {
  try {
    const result = await dbClient.query(
      `UPDATE app_floating_sessions
          SET heartbeat_at = NOW(),
              expires_at = NOW() + ($4 || ' seconds')::INTERVAL
        WHERE app_uuid = $1 AND org_uuid = $2 AND user_uuid = $3`,
      [app_uuid, org_uuid, user_uuid, ttl_seconds]
    )
    return {
      success: true,
      existing: (result.rowCount ?? 0) > 0,
      status: 200,
    }
  } catch (error) {
    console.error("Error in heartbeatFloatingSeat:", error)
    return {
      error: true,
      message: "Could not heartbeat floating seat.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/** Removes any seat the user holds in `(app, org)`. Idempotent. */
export async function releaseFloatingSeat(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  user_uuid: string
): Promise<Envelope<{ released: boolean }>> {
  try {
    const result = await dbClient.query(
      `DELETE FROM app_floating_sessions
        WHERE app_uuid = $1 AND org_uuid = $2 AND user_uuid = $3`,
      [app_uuid, org_uuid, user_uuid]
    )
    return {
      success: true,
      released: (result.rowCount ?? 0) > 0,
      status: 200,
    }
  } catch (error) {
    console.error("Error in releaseFloatingSeat:", error)
    return {
      error: true,
      message: "Could not release floating seat.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Deletes every seat whose `expires_at` has passed. Called from the
 * scheduled cleanup job to free orphan allocations whose access tokens have
 * expired without being explicitly released.
 */
export async function reapStaleFloatingSessions(dbClient: DbClient): Promise<Envelope<{ reaped: number }>> {
  try {
    const result = await dbClient.query(`DELETE FROM app_floating_sessions WHERE expires_at <= NOW()`)
    return { success: true, reaped: result.rowCount ?? 0, status: 200 }
  } catch (error) {
    console.error("Error in reapStaleFloatingSessions:", error)
    return {
      error: true,
      message: "Could not reap floating sessions.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}
