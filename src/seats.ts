// How much of each tier an organisation is using: people who used a seat this
// calendar month, and the size of its floating pools. What it has agreed to pay
// for is in `subscription_items`.

import { dbError } from "./utilities/db-error.js"

const MAX_POOL_SIZE = 1_000_000

/** The first day of the UTC month `now` is in, as `YYYY-MM-01`. */
export function monthOf(now: Date): string {
  return `${now.toISOString().slice(0, 7)}-01`
}

/**
 * Counts a person as using a seat this month. Each person counts once, on the
 * most expensive tier they have used. `changed` is false when they were
 * already counted.
 */
export async function recordSeatUse(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string,
  user_uuid: string,
  tier: string,
  now: Date = new Date()
): Promise<Envelope<{ changed: boolean }>> {
  const key = [org_uuid, app_uuid, monthOf(now), user_uuid]
  try {
    const { rows } = await dbClient.query(
      "SELECT tier FROM app_seat_usage WHERE org_uuid = $1 AND app_uuid = $2 AND usage_month = $3 AND user_uuid = $4",
      key
    )
    const counted = (rows[0] as { tier: string } | undefined)?.tier
    if (counted === tier) return { success: true, changed: false, status: 200 }
    const { rowCount } = counted
      ? await dbClient.query(
          `UPDATE app_seat_usage SET tier = $5
            WHERE org_uuid = $1 AND app_uuid = $2 AND usage_month = $3 AND user_uuid = $4 AND tier = $6
              AND COALESCE((SELECT price_cents FROM billing_pricing WHERE app_uuid = $2 AND tier = $5), -1)
                > COALESCE((SELECT price_cents FROM billing_pricing WHERE app_uuid = $2 AND tier = $6), -1)`,
          [...key, tier, counted]
        )
      : await dbClient.query(
          `INSERT INTO app_seat_usage (org_uuid, app_uuid, usage_month, user_uuid, tier) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_uuid, app_uuid, usage_month, user_uuid) DO NOTHING`,
          [...key, tier]
        )
    return { success: true, changed: Boolean(rowCount), status: 200 }
  } catch (error) {
    return dbError("recordSeatUse", "Could not count the seat.", error)
  }
}

/**
 * How many of each of an app's tiers an organisation is using: people this month
 * for `seat`, the pool size for `floating`, and 1 for `usage`. Floating and
 * usage tiers count only while they are on the access list.
 */
export async function quantitiesInUse(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ in_use: Record<string, number> }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT t.tier,
              CASE
                WHEN t.kind = 'seat' THEN (
                  SELECT count(*) FROM app_seat_usage s
                   WHERE s.org_uuid = $2 AND s.app_uuid = $1 AND s.usage_month = $3 AND s.tier = t.tier)
                WHEN NOT EXISTS (
                  SELECT 1 FROM app_assignments a WHERE a.org_uuid = $2 AND a.app_uuid = $1 AND a.tier = t.tier) THEN 0
                WHEN t.kind = 'floating' THEN COALESCE(p.pool_size, t.default_pool)
                ELSE 1
              END AS in_use
         FROM app_tiers t
         LEFT JOIN app_pools p ON p.org_uuid = $2 AND p.app_uuid = t.app_uuid AND p.tier = t.tier
        WHERE t.app_uuid = $1 ORDER BY t.tier ASC`,
      [app_uuid, org_uuid, monthOf(now)]
    )
    return { success: true, in_use: Object.fromEntries(rows.map((row) => [row.tier, Number(row.in_use)])), status: 200 }
  } catch (error) {
    return dbError("quantitiesInUse", "Could not count what is in use.", error)
  }
}

/** The size of an organisation's pool for a floating tier: its own, or the tier's default. */
export async function getPool(dbClient: DbClient, app_uuid: string, org_uuid: string, tier: string): Promise<Envelope<{ size: number }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT COALESCE(p.pool_size, t.default_pool) AS pool_size FROM app_tiers t
         LEFT JOIN app_pools p ON p.org_uuid = $2 AND p.app_uuid = t.app_uuid AND p.tier = t.tier
        WHERE t.app_uuid = $1 AND t.tier = $3 AND t.kind = 'floating'`,
      [app_uuid, org_uuid, tier]
    )
    if (!rows[0]) return { success: false, message: "That is not a floating tier of this app.", status: 404 }
    return { success: true, size: Number(rows[0].pool_size), status: 200 }
  } catch (error) {
    return dbError("getPool", "Could not read the pool size.", error)
  }
}

/** Sets the size of an organisation's pool for a floating tier. Takes effect at once. */
export async function setPool(dbClient: DbClient, app_uuid: string, org_uuid: string, tier: string, size: number): Promise<Envelope> {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_POOL_SIZE) {
    return { success: false, message: "The pool size must be a whole number from 1 to 1,000,000.", status: 400 }
  }
  try {
    const { rowCount } = await dbClient.query(
      `INSERT INTO app_pools (org_uuid, app_uuid, tier, pool_size)
       SELECT $1, app_uuid, tier, $4 FROM app_tiers WHERE app_uuid = $2 AND tier = $3 AND kind = 'floating'
       ON CONFLICT (org_uuid, app_uuid, tier) DO UPDATE SET pool_size = excluded.pool_size`,
      [org_uuid, app_uuid, tier, size]
    )
    return rowCount ? { success: true, status: 200 } : { success: false, message: "That is not a floating tier of this app.", status: 404 }
  } catch (error) {
    return dbError("setPool", "Could not save the pool size.", error)
  }
}
