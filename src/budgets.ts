// Limits on metered use: the allowance during a free trial, and the monthly
// budget an organisation's billing admins set. Puff cannot stop the use itself,
// so it tells the app where the organisation stands. It never charges more than
// the budget's limit, whatever the app does: see `settleMonths`.

import { emailBillingAdmins } from "./billing-recipients.js"
import { ENTITLED_STATUSES } from "./billing.js"
import { emit } from "./hooks/dispatch.js"
import { EVENTS } from "./hooks/events.js"
import { sendBudgetEmail } from "./mailer.js"
import {
  addMonths,
  appCurrency,
  chargedWindow,
  dayOf,
  daysOfMonth,
  type MeteredSubscription,
  meterCost,
  meterCostExact,
  quantityOver,
  readBudget,
  readDays,
  readMeteredSubscription,
  readMeters,
  readMonthCharges,
} from "./metering.js"
import { dbError } from "./utilities/db-error.js"
import { fromScaled, ONE, toScaled } from "./utilities/decimal.js"

type AppName = { app_uuid: string; app_name: string }

export interface UsageState {
  metric: string
  state: "ok" | "warning" | "blocked"
  reason: "trial" | "budget" | "subscription" | null
  /** The amount held now for a level, or used so far for a total. */
  used: string
  /** How much more fits, or null when there is no limit. */
  remaining: string | null
}

interface MeterStanding {
  meter: AppMeterRow
  used: string
  /** The month's quantity if a level stays as it is until the end. */
  projected: string
  cents: number
}

interface Standing {
  sub: MeteredSubscription | null
  budget: AppBudgetRow | null
  /** Already charged this month to an earlier subscription. */
  billed: number
  meters: MeterStanding[]
  /** What the month is due to cost, before any limit. Nothing during a free trial. */
  projected_cents: number
}

const isLive = (sub: MeteredSubscription | null): sub is MeteredSubscription => sub !== null && ENTITLED_STATUSES.includes(sub.status)

/** Throws on a DB error. */
async function readStanding(dbClient: DbClient, app_uuid: string, org_uuid: string, now: Date): Promise<Standing> {
  const today = dayOf(now)
  const month = addMonths(today, 0)
  const sub = await readMeteredSubscription(dbClient, app_uuid, org_uuid)
  const budget = await readBudget(dbClient, org_uuid, app_uuid, month)
  const charges = await readMonthCharges(dbClient, org_uuid, app_uuid, month)
  const billed = charges
    .filter((row) => row.charge_month === month && row.provider_subscription_id !== sub?.provider_subscription_id)
    .reduce((sum, row) => sum + row.amount_cents, 0)
  const meters: MeterStanding[] = []
  if (sub && sub.status !== "incomplete") {
    for (const meter of await readMeters(dbClient, app_uuid)) {
      const window = chargedWindow(sub, meter)
      const days = await readDays(dbClient, app_uuid, org_uuid, meter.metric, month)
      const held = days.filter((row) => row.day <= today).at(-1)?.last ?? "0"
      const projected = quantityOver(meter.meter_type, month, days, window)
      const used = meter.meter_type === "level" ? fromScaled(toScaled(held)) : projected
      meters.push({ meter, used, projected, cents: sub.status === "trialing" ? 0 : meterCost(meter, projected) })
    }
  }
  return { sub, budget, billed, meters, projected_cents: meters.reduce((sum, row) => sum + row.cents, billed) }
}

const floorTo3 = (value: bigint): bigint => value - (value % (ONE / 1000n))

/** Far more than any app will report. */
const MOST = ONE * 10n ** 18n

/** The largest quantity costing no more than `cents`, up to {@link MOST}. */
function affordable(meter: AppMeterRow, cents: bigint): bigint {
  const fits = (quantity: bigint) => meterCostExact(meter, quantity) <= cents
  let high = ONE
  while (high < MOST && fits(high)) high *= 2n
  let low = 0n
  while (high - low > 1n) {
    const middle = (low + high) / 2n
    if (fits(middle)) low = middle
    else high = middle
  }
  return low
}

/** How much more of a metric fits under the budget's limit, or null without one. Other metrics' cost comes off first. */
function budgetRoom(standing: Standing, row: MeterStanding, now: Date): bigint | null {
  const limit = standing.budget?.limit_cents ?? null
  if (limit === null) return null
  const left = BigInt(limit - (standing.projected_cents - row.cents))
  if (left < 0n) return 0n
  const room = affordable(row.meter, left * ONE) - toScaled(row.projected)
  if (room <= 0n) return 0n
  if (row.meter.meter_type === "total") return floorTo3(room)
  // A level is averaged over the month, so anything added now counts only for the days left.
  const days = daysOfMonth(addMonths(dayOf(now), 0))
  return floorTo3((room * BigInt(days.length)) / BigInt(days.filter((day) => day >= dayOf(now)).length))
}

const overWarning = ({ budget, projected_cents }: Standing): boolean =>
  budget !== null && budget.warn_cents !== null && projected_cents >= budget.warn_cents

/** Where an organisation stands on one metric, for the app to act on. */
export async function usageState(
  dbClient: DbClient,
  app: { app_uuid: string },
  org_uuid: string,
  metric: string,
  now: Date = new Date()
): Promise<Envelope<UsageState>> {
  try {
    const standing = await readStanding(dbClient, app.app_uuid, org_uuid, now)
    const { sub } = standing
    const row = standing.meters.find((entry) => entry.meter.metric === metric)
    const answer = (state: UsageState["state"], reason: UsageState["reason"], used: string, remaining: string | null) =>
      ({ success: true, metric, state, reason, used, remaining, status: 200 }) as const
    if (!isLive(sub)) return answer("blocked", "subscription", row?.used ?? "0", "0")
    if (!row) return { success: false, message: "This app has no metered charge for that metric.", status: 404 }

    if (sub.status === "trialing") {
      const allowance = row.meter.trial_allowance
      const used = row.meter.meter_type === "level" ? row.used : await usedSince(dbClient, sub, metric)
      if (allowance === null) return answer("ok", null, used, null)
      const left = toScaled(allowance) - toScaled(used)
      return left > 0n ? answer("ok", null, used, fromScaled(left)) : answer("blocked", "trial", used, "0")
    }

    const room = budgetRoom(standing, row, now)
    if (room === 0n) return answer("blocked", "budget", row.used, "0")
    const remaining = room === null ? null : fromScaled(room)
    return overWarning(standing) ? answer("warning", "budget", row.used, remaining) : answer("ok", null, row.used, remaining)
  } catch (error) {
    return dbError("usageState", "Could not work out metered use.", error)
  }
}

/** Everything reported since the subscription began. */
async function usedSince(dbClient: DbClient, sub: MeteredSubscription, metric: string): Promise<string> {
  const { rows } = await dbClient.query(
    `SELECT COALESCE(round(sum(quantity), 12), 0)::STRING AS quantity FROM usage_rollups
      WHERE app_uuid = $1 AND org_uuid = $2 AND metric = $3 AND day >= $4::DATE`,
    [sub.app_uuid, sub.org_uuid, metric, sub.start_day]
  )
  return fromScaled(toScaled(rows[0].quantity))
}

/** What this month's metered use is due to cost if levels stay as they are, before any limit. Nothing during a free trial. */
export async function projectedCost(
  dbClient: DbClient,
  app: { app_uuid: string },
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ cents: number }>> {
  try {
    const standing = await readStanding(dbClient, app.app_uuid, org_uuid, now)
    return { success: true, cents: standing.projected_cents, status: 200 }
  } catch (error) {
    return dbError("projectedCost", "Could not work out metered use.", error)
  }
}

/** The budget that applies in a month (`YYYY-MM-01`): the newest set in or before it. */
export async function budgetFor(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string,
  month: string
): Promise<Envelope<{ budget: AppBudgetRow | null }>> {
  try {
    return { success: true, budget: await readBudget(dbClient, org_uuid, app_uuid, month), status: 200 }
  } catch (error) {
    return dbError("budgetFor", "Could not read the budget.", error)
  }
}

/** Sets the budget from this month on. Null means none. Earlier months keep the one they had. */
export async function setBudget(
  dbClient: DbClient,
  app: { app_uuid: string },
  org_uuid: string,
  input: { warn_cents: number | null; limit_cents: number | null },
  now: Date = new Date()
): Promise<Envelope> {
  const { warn_cents, limit_cents } = input
  const refused = (message: string, status: number) => ({ success: false, message, status }) as const
  if (warn_cents !== null && (!Number.isSafeInteger(warn_cents) || warn_cents < 1)) {
    return refused("The warning amount must be more than 0.", 400)
  }
  if (limit_cents !== null && (!Number.isSafeInteger(limit_cents) || limit_cents < 0)) {
    return refused("The limit must be 0 or more.", 400)
  }
  if (warn_cents !== null && limit_cents !== null && warn_cents > limit_cents) {
    return refused("The warning amount cannot be higher than the limit.", 400)
  }
  try {
    if (limit_cents !== null) {
      const { projected_cents, budget } = await readStanding(dbClient, app.app_uuid, org_uuid, now)
      // Use past the current limit is not charged for, so only what is under it is owed.
      const owed = Math.min(projected_cents, budget?.limit_cents ?? projected_cents)
      if (limit_cents < owed) {
        return refused("The limit cannot be lower than this month's metered use is already due to cost.", 409)
      }
    }
    // A changed amount has not been warned about yet.
    await dbClient.query(
      `INSERT INTO app_budgets (org_uuid, app_uuid, budget_month, warn_cents, limit_cents) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_uuid, app_uuid, budget_month) DO UPDATE SET
         warned_at = CASE WHEN app_budgets.warn_cents IS NOT DISTINCT FROM excluded.warn_cents THEN app_budgets.warned_at END,
         limit_reached_at = CASE WHEN app_budgets.limit_cents IS NOT DISTINCT FROM excluded.limit_cents THEN app_budgets.limit_reached_at END,
         warn_cents = excluded.warn_cents, limit_cents = excluded.limit_cents`,
      [org_uuid, app.app_uuid, addMonths(dayOf(now), 0), warn_cents, limit_cents]
    )
    return { success: true, status: 200 }
  } catch (error) {
    return dbError("setBudget", "Could not save the budget.", error)
  }
}

/**
 * Emails an organisation's owners and billing members when its metered use
 * reaches the warning amount or the limit, once a month for each amount.
 */
export async function sendBudgetWarnings(
  dbClient: DbClient,
  env: Env,
  app: AppName,
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ sent: ("warning" | "limit")[] }>> {
  const none: Envelope<{ sent: ("warning" | "limit")[] }> = { success: true, sent: [], status: 200 }
  try {
    const { app_uuid, app_name } = app
    const standing = await readStanding(dbClient, app_uuid, org_uuid, now)
    const { sub, budget, projected_cents } = standing
    if (!isLive(sub) || sub.status === "trialing" || !budget) return none
    const atLimit = Boolean(budget.limit_cents) && standing.meters.some((row) => budgetRoom(standing, row, now) === 0n)
    if (!atLimit && !overWarning(standing)) return none
    const kind = atLimit ? "limit" : "warning"
    const amount_cents = (atLimit ? budget.limit_cents : budget.warn_cents)!
    const currency = await appCurrency(dbClient, app_uuid)
    if (!currency) return none

    const month = addMonths(dayOf(now), 0)
    if (budget.budget_month !== month) {
      await dbClient.query(
        `INSERT INTO app_budgets (org_uuid, app_uuid, budget_month, warn_cents, limit_cents) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_uuid, app_uuid, budget_month) DO NOTHING`,
        [org_uuid, app_uuid, month, budget.warn_cents, budget.limit_cents]
      )
    }
    // Claiming in one conditional statement means that of two checks at once, one sends.
    // Reaching the limit says more than the warning, so it stands in for it.
    const key = "org_uuid = $1 AND app_uuid = $2 AND budget_month = $3"
    const claim = await dbClient.query(
      atLimit
        ? `UPDATE app_budgets SET limit_reached_at = $4::TIMESTAMP, warned_at = COALESCE(warned_at, $4::TIMESTAMP)
            WHERE ${key} AND limit_reached_at IS NULL AND limit_cents = $5 RETURNING app_uuid`
        : `UPDATE app_budgets SET warned_at = $4::TIMESTAMP
            WHERE ${key} AND warned_at IS NULL AND warn_cents = $5 RETURNING app_uuid`,
      [org_uuid, app_uuid, month, now.toISOString(), amount_cents]
    )
    if (claim.rows.length === 0) return none
    const emailed = await emailBillingAdmins(dbClient, org_uuid, (to, org_name) =>
      sendBudgetEmail(env, to, { org_name, app_name, app_uuid, org_uuid, kind, amount_cents, projected_cents, currency })
    )
    if (!emailed) {
      await dbClient.query(`UPDATE app_budgets SET ${atLimit ? "limit_reached_at" : "warned_at"} = NULL WHERE ${key}`, [
        org_uuid,
        app_uuid,
        month,
      ])
      return none
    }
    await auditReached(dbClient, app, org_uuid, { kind, amount_cents, projected_cents, currency })
    return { success: true, sent: [kind], status: 200 }
  } catch (error) {
    return dbError("sendBudgetWarnings", "Could not check the budget.", error)
  }
}

async function auditReached(dbClient: DbClient, app: AppName, org_uuid: string, event_metadata: Record<string, unknown>): Promise<void> {
  try {
    await emit(dbClient, null, {
      event_type: EVENTS.BILLING_BUDGET_REACHED,
      target_org_uuid: org_uuid,
      target_app_uuid: app.app_uuid,
      target_label: app.app_name,
      event_metadata,
    })
  } catch (error) {
    console.error(`sendBudgetWarnings: could not audit the email to organisation ${org_uuid}:`, error)
  }
}

/** Checks every organisation with a budget. One that fails is logged, and the rest are still checked. */
export async function sendAllBudgetWarnings(dbClient: DbClient, env: Env): Promise<Envelope<{ checked: number }>> {
  let budgets: (AppName & { org_uuid: string })[]
  try {
    const { rows } = await dbClient.query(
      `SELECT DISTINCT b.org_uuid, b.app_uuid, a.app_name FROM app_budgets b JOIN apps a ON a.app_uuid = b.app_uuid
        ORDER BY b.org_uuid, b.app_uuid`
    )
    budgets = rows
  } catch (error) {
    return dbError("sendAllBudgetWarnings", "Could not list budgets.", error)
  }
  let checked = 0
  for (const { org_uuid, app_uuid, app_name } of budgets) {
    const result = await sendBudgetWarnings(dbClient, env, { app_uuid, app_name }, org_uuid)
    if (result.success) checked++
    else console.error(`sendAllBudgetWarnings: failed for organisation ${org_uuid}, app ${app_uuid}:`, result.message)
  }
  return { success: true, checked, status: 200 }
}
