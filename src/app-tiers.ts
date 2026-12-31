// The tiers an app sells. Each has its own kind, so one app can offer named
// seats and floating licences side by side. The price of a tier is in
// `billing_pricing`; who is on it is in `app_assignments`.

import { validateLicenseName } from "./utilities/app-validation.js"
import type { PriceBand } from "./pricing.js"
import { dbError } from "./utilities/db-error.js"
import { Rollback, runInTransaction } from "./utilities/transaction.js"

/**
 * What a tier limits: `seat` is unique users in a month, `floating` is users at
 * the same time, and `usage` limits neither.
 */
export const TIER_KINDS = ["seat", "floating", "usage"] as const
export type TierKind = (typeof TIER_KINDS)[number]

/** Type guard for user-supplied kinds. */
export function isTierKind(value: string): value is TierKind {
  return (TIER_KINDS as readonly string[]).includes(value)
}

export interface TierInput {
  tier: string
  label: string
  kind: TierKind
  /** Starting pool size for each organisation. Floating tiers only. */
  default_pool: number | null
}

export interface TierPrice {
  app_uuid: string
  tier: string
  /** Not escaped. */
  label: string
  /** Null, like the two below, for a tier with no price yet. */
  price_bands: PriceBand[] | null
  currency: string | null
  billing_interval: "month" | "year" | null
}

/** Every app's tiers and prices, for a list of apps. */
export async function listTierPrices(dbClient: DbClient): Promise<Envelope<{ tiers: TierPrice[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT t.app_uuid, t.tier, t.label, p.price_bands, p.currency, p.billing_interval FROM app_tiers t
         LEFT JOIN billing_pricing p ON p.app_uuid = t.app_uuid AND p.tier = t.tier
        ORDER BY t.app_uuid ASC, p.price_cents ASC, t.tier ASC`
    )
    return { success: true, tiers: rows, status: 200 }
  } catch (error) {
    return dbError("listTierPrices", "Could not list prices.", error)
  }
}

/** All tiers an app sells, by name. */
export async function listTiers(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ tiers: AppTierRow[] }>> {
  try {
    const { rows } = await dbClient.query(
      "SELECT app_uuid, tier, label, kind, default_pool FROM app_tiers WHERE app_uuid = $1 ORDER BY tier ASC",
      [app_uuid]
    )
    const tiers = (rows as AppTierRow[]).map((row) => ({
      ...row,
      default_pool: row.default_pool === null ? null : Number(row.default_pool),
    }))
    return { success: true, tiers, status: 200 }
  } catch (error) {
    return dbError("listTiers", "Could not list tiers.", error)
  }
}

/** Whether a current subscription pays for the tier. Throws on a DB error. */
export async function isTierSubscribed(dbClient: DbClient, app_uuid: string, tier: string): Promise<boolean> {
  const { rows } = await dbClient.query(
    `SELECT 1 FROM subscription_items i JOIN subscriptions s ON s.subscription_uuid = i.subscription_uuid
      WHERE s.app_uuid = $1 AND i.tier = $2 AND i.provider_item_id IS NOT NULL AND s.status NOT IN ('canceled', 'incomplete') LIMIT 1`,
    [app_uuid, tier]
  )
  return rows.length > 0
}

/** Why a tier or its price cannot be removed, or null when nothing uses it. Throws on a DB error. */
export async function tierUse(dbClient: DbClient, app_uuid: string, tier: string): Promise<string | null> {
  const assigned = await dbClient.query("SELECT 1 FROM app_assignments WHERE app_uuid = $1 AND tier = $2 LIMIT 1", [app_uuid, tier])
  if (assigned.rows.length > 0) return "An organisation has given people access on this tier, so it cannot be changed or removed."
  const subscribed = await isTierSubscribed(dbClient, app_uuid, tier)
  return subscribed ? "A current subscription uses this tier, so it cannot be changed or removed." : null
}

function tierProblem(input: TierInput): string | null {
  const invalidName = validateLicenseName(input.tier)
  if (invalidName) return invalidName
  if (input.label.trim() === "") return "A label is required."
  const validPool = Number.isSafeInteger(input.default_pool) && input.default_pool! >= 1
  if (input.kind === "floating" && !validPool) return "Floating tiers need a default pool size of 1 or more."
  if (input.kind !== "floating" && input.default_pool !== null) return "Only floating tiers have a pool size."
  return null
}

/** Adds a tier, or changes its label, default pool or kind. The kind is fixed while the tier is in use. */
export async function setTier(dbClient: DbClient, app_uuid: string, input: TierInput): Promise<Envelope<{ created: boolean }>> {
  type Result = Envelope<{ created: boolean }>
  const invalid = tierProblem(input)
  if (invalid) return { success: false, message: invalid, status: 400 }
  try {
    return await runInTransaction(dbClient, async (): Promise<Result> => {
      const { rows } = await dbClient.query("SELECT kind FROM app_tiers WHERE app_uuid = $1 AND tier = $2 FOR UPDATE", [
        app_uuid,
        input.tier,
      ])
      const existing = rows[0] as { kind: TierKind } | undefined
      if (existing && existing.kind !== input.kind) {
        const use = await tierUse(dbClient, app_uuid, input.tier)
        if (use) throw new Rollback<Result>({ success: false, message: use, status: 409 })
      }
      await dbClient.query(
        `INSERT INTO app_tiers (app_uuid, tier, label, kind, default_pool) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (app_uuid, tier) DO UPDATE SET
           label = excluded.label, kind = excluded.kind, default_pool = excluded.default_pool`,
        [app_uuid, input.tier, input.label.trim(), input.kind, input.default_pool]
      )
      return { success: true, created: !existing, status: existing ? 200 : 201 }
    })
  } catch (error) {
    return dbError("setTier", "Could not save the tier.", error)
  }
}

/** Removes a tier that has no price and that nothing uses. */
export async function removeTier(dbClient: DbClient, app_uuid: string, tier: string): Promise<Envelope> {
  try {
    return await runInTransaction(dbClient, async (): Promise<Envelope> => {
      const priced = await dbClient.query("SELECT 1 FROM billing_pricing WHERE app_uuid = $1 AND tier = $2 LIMIT 1", [app_uuid, tier])
      const problem =
        priced.rows.length > 0 ? "Remove this tier's price before removing the tier." : await tierUse(dbClient, app_uuid, tier)
      if (problem) throw new Rollback<Envelope>({ success: false, message: problem, status: 409 })
      const { rowCount } = await dbClient.query("DELETE FROM app_tiers WHERE app_uuid = $1 AND tier = $2", [app_uuid, tier])
      if (!rowCount) throw new Rollback<Envelope>({ success: false, message: "Tier not found.", status: 404 })
      return { success: true, status: 200 }
    })
  } catch (error) {
    return dbError("removeTier", "Could not remove the tier.", error)
  }
}
