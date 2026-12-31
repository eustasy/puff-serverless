// Under-licensing: when an organisation uses more of a tier than its billing
// admins have accepted. Nobody loses access and the bill does not change; the
// people who can fix it are warned, and each day's shortfall is recorded.

import { listSubscriptionItems } from "./app-subscriptions.js"
import { listTiers } from "./app-tiers.js"
import { ENTITLED_STATUSES, getSubscriptionForApp, listPricing } from "./billing.js"
import { emit } from "./hooks/dispatch.js"
import { EVENTS } from "./hooks/events.js"
import { sendUnderLicensedEmail } from "./mailer.js"
import { costOf } from "./pricing.js"
import { quantitiesInUse } from "./seats.js"
import { dbError } from "./utilities/db-error.js"

export interface Shortfall {
  tier: string
  /** Not escaped. */
  label: string
  in_use: number
  accepted: number
  over: number
  /** What accepting everything in use would add to each bill, or null when the price does not cover that many. */
  extra: { cents: number; currency: string; interval: "month" | "year" } | null
}

interface Standing {
  subscription_uuid: string
  items: SubscriptionItemRow[]
  shortfalls: Shortfall[]
}

function extraCost(price: BillingPricingRow | undefined, accepted: number, in_use: number): Shortfall["extra"] {
  if (!price) return null
  try {
    const cents = costOf(price.price_bands, in_use) - costOf(price.price_bands, accepted)
    return { cents, currency: price.currency, interval: price.billing_interval }
  } catch {
    return null
  }
}

/** Null when the organisation has no live subscription to the app. */
async function readStanding(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  now: Date
): Promise<Envelope<{ standing: Standing | null }>> {
  const current = await getSubscriptionForApp(dbClient, org_uuid, app_uuid)
  if (!current.success) return current
  const subscription = current.subscription
  if (!subscription || !ENTITLED_STATUSES.includes(subscription.status)) return { success: true, standing: null, status: 200 }
  const lines = await listSubscriptionItems(dbClient, subscription.subscription_uuid)
  if (!lines.success) return lines
  const use = await quantitiesInUse(dbClient, app_uuid, org_uuid, now)
  if (!use.success) return use

  const acceptedOf = (tier: string): number => lines.items.find((item) => item.tier === tier)?.accepted_quantity ?? 0
  const over = Object.entries(use.in_use).filter(([tier, in_use]) => in_use > acceptedOf(tier))
  const standing: Standing = { subscription_uuid: subscription.subscription_uuid, items: lines.items, shortfalls: [] }
  if (over.length === 0) return { success: true, standing, status: 200 }

  const tiers = await listTiers(dbClient, app_uuid)
  if (!tiers.success) return tiers
  const pricing = await listPricing(dbClient, app_uuid)
  if (!pricing.success) return pricing
  standing.shortfalls = over.map(([tier, in_use]) => {
    const accepted = acceptedOf(tier)
    return {
      tier,
      label: tiers.tiers.find((row) => row.tier === tier)?.label ?? tier,
      in_use,
      accepted,
      over: in_use - accepted,
      extra: extraCost(
        pricing.pricing.find((row) => row.tier === tier),
        accepted,
        in_use
      ),
    }
  })
  return { success: true, standing, status: 200 }
}

/** The tiers an organisation is using more of than it has accepted. Empty without a live subscription. */
export async function listShortfalls(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ shortfalls: Shortfall[] }>> {
  const result = await readStanding(dbClient, app_uuid, org_uuid, now)
  if (!result.success) return result
  return { success: true, shortfalls: result.standing?.shortfalls ?? [], status: 200 }
}

/** One verified address for each owner and billing member. */
async function billingRecipients(dbClient: DbClient, org_uuid: string): Promise<string[]> {
  const { rows } = await dbClient.query(
    `SELECT DISTINCT ON (om.user_uuid) om.user_uuid, e.email_address
       FROM organisation_members om
       JOIN emails e ON e.user_uuid = om.user_uuid AND e.is_verified = TRUE
      WHERE om.org_uuid = $1 AND om.role IN ('owner', 'billing')
      ORDER BY om.user_uuid, e.is_primary DESC, e.email_address ASC`,
    [org_uuid]
  )
  return rows.map((row) => row.email_address)
}

/**
 * Records today's shortfalls and emails the organisation's owners and billing
 * members about any that are due: at most once a day for each tier, and only
 * when it is further over than last time. Returns the tiers warned about.
 */
export async function checkShortfalls(
  dbClient: DbClient,
  env: Env,
  app: { app_uuid: string; app_name: string },
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ warned: string[] }>> {
  const result = await readStanding(dbClient, app.app_uuid, org_uuid, now)
  if (!result.success) return result
  if (!result.standing) return { success: true, warned: [], status: 200 }
  const { subscription_uuid, items, shortfalls } = result.standing
  const warned: string[] = []
  try {
    for (const item of items) {
      if (item.warned_over > 0 && !shortfalls.some((row) => row.tier === item.tier)) {
        await dbClient.query("UPDATE subscription_items SET warned_over = 0 WHERE subscription_uuid = $1 AND tier = $2", [
          subscription_uuid,
          item.tier,
        ])
      }
    }
    for (const shortfall of shortfalls) {
      const { tier, over } = shortfall
      await dbClient.query(
        `INSERT INTO seat_shortfalls (subscription_uuid, tier, day, quantity_over) VALUES ($1, $2, $3, $4)
         ON CONFLICT (subscription_uuid, tier, day) DO UPDATE SET
           quantity_over = greatest(seat_shortfalls.quantity_over, excluded.quantity_over)`,
        [subscription_uuid, tier, now.toISOString().slice(0, 10), over]
      )
      const item = items.find((row) => row.tier === tier)
      if (!item) {
        // A tier first used after subscribing has no line yet, and the claim below needs one.
        await dbClient.query(
          `INSERT INTO subscription_items (subscription_uuid, tier, provider_item_id, accepted_quantity) VALUES ($1, $2, NULL, 0)
           ON CONFLICT (subscription_uuid, tier) DO NOTHING`,
          [subscription_uuid, tier]
        )
      }
      // Claiming in one conditional statement means that of two checks at once, one sends.
      const claim = await dbClient.query(
        `UPDATE subscription_items SET warned_at = $4::TIMESTAMP, warned_over = $3
          WHERE subscription_uuid = $1 AND tier = $2 AND warned_over < $3
            AND (warned_at IS NULL OR warned_at <= $4::TIMESTAMP - INTERVAL '1 day')
          RETURNING tier`,
        [subscription_uuid, tier, over, now.toISOString()]
      )
      if (claim.rows.length === 0) continue
      if (await sendWarning(dbClient, env, app, org_uuid, shortfall)) {
        warned.push(tier)
      } else {
        await dbClient.query("UPDATE subscription_items SET warned_at = NULL, warned_over = $3 WHERE subscription_uuid = $1 AND tier = $2", [
          subscription_uuid,
          tier,
          item?.warned_over ?? 0,
        ])
      }
    }
    return { success: true, warned, status: 200 }
  } catch (error) {
    return dbError("checkShortfalls", "Could not check for under-licensing.", error)
  }
}

/** Returns whether at least one email was sent. */
async function sendWarning(
  dbClient: DbClient,
  env: Env,
  app: { app_uuid: string; app_name: string },
  org_uuid: string,
  shortfall: Shortfall
): Promise<boolean> {
  let sent = 0
  try {
    const org = await dbClient.query("SELECT org_name FROM organisations WHERE org_uuid = $1", [org_uuid])
    for (const to of await billingRecipients(dbClient, org_uuid)) {
      const result = await sendUnderLicensedEmail(env, to, { ...shortfall, ...app, org_uuid, org_name: org.rows[0]?.org_name ?? "" })
      if (result.success) sent++
    }
  } catch (error) {
    console.error(`checkShortfalls: could not warn organisation ${org_uuid}:`, error)
  }
  if (sent === 0) return false
  try {
    const { tier, in_use, accepted } = shortfall
    await emit(dbClient, null, {
      event_type: EVENTS.BILLING_UNDER_LICENSED,
      target_org_uuid: org_uuid,
      target_app_uuid: app.app_uuid,
      target_label: app.app_name,
      event_metadata: { tier, in_use, accepted },
    })
  } catch (error) {
    console.error(`checkShortfalls: could not audit the warning to organisation ${org_uuid}:`, error)
  }
  return true
}

/** Checks every live subscription. One that fails is logged, and the rest are still checked. */
export async function checkAllShortfalls(dbClient: DbClient, env: Env): Promise<Envelope<{ checked: number }>> {
  let subscriptions: { org_uuid: string; app_uuid: string; app_name: string }[]
  try {
    const { rows } = await dbClient.query(
      `SELECT s.org_uuid, a.app_uuid, a.app_name FROM subscriptions s JOIN apps a ON a.app_uuid = s.app_uuid
        WHERE s.status = ANY($1) ORDER BY s.subscription_uuid ASC`,
      [ENTITLED_STATUSES]
    )
    subscriptions = rows
  } catch (error) {
    return dbError("checkAllShortfalls", "Could not list subscriptions.", error)
  }
  let checked = 0
  for (const { org_uuid, app_uuid, app_name } of subscriptions) {
    const result = await checkShortfalls(dbClient, env, { app_uuid, app_name }, org_uuid)
    if (result.success) checked++
    else console.error(`checkAllShortfalls: failed for organisation ${org_uuid}, app ${app_uuid}:`, result.message)
  }
  return { success: true, checked, status: 200 }
}
