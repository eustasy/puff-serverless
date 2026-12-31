// Metered charges: use of an app, such as storage or API calls, priced per unit
// with cheaper blocks applied automatically. Puff works out each calendar month
// itself and adds the amount to the organisation's bill at the provider.

import { type BillingProvider, ENTITLED_STATUSES } from "./billing.js"
import { emit } from "./hooks/dispatch.js"
import { EVENTS } from "./hooks/events.js"
import { formatMoney, formatUnitPrice } from "./pricing.js"
import { validateLicenseName } from "./utilities/app-validation.js"
import { dbError } from "./utilities/db-error.js"
import { fromScaled, multiply, ONE, toScaled, toWhole } from "./utilities/decimal.js"
import { validateDisplayName } from "./utilities/validation.js"

const DECIMAL = /^\d{1,9}(\.\d{1,12})?$/
const MAX_TEXT_LENGTH = 60

type MeterPrice = Pick<AppMeterRow, "unit_cents" | "block_size" | "block_cents">

/** Days from `from` up to but not including `to`, as `YYYY-MM-DD`. A null `to` has no end. */
export interface DayWindow {
  from: string
  to: string | null
}

/** What one day's reports came to. `max` is the highest single report, and `last` the latest. */
export interface DayUse {
  day: string
  quantity: string
  max: string
  last: string
}

// --- Dates ------------------------------------------------------------------

/** The UTC day of a time, as `YYYY-MM-DD`. */
export const dayOf = (date: Date): string => date.toISOString().slice(0, 10)

/** The first day of the month `count` months after the one `day` is in. */
export function addMonths(day: string, count: number): string {
  return dayOf(new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + count, 1)))
}

/** Every day of the month beginning `month`. */
export function daysOfMonth(month: string): string[] {
  const days: string[] = []
  const date = new Date(`${month}T00:00:00Z`)
  for (; dayOf(date) < addMonths(month, 1); date.setUTCDate(date.getUTCDate() + 1)) days.push(dayOf(date))
  return days
}

/** The day after `date`, in UTC. */
export function dayAfter(date: Date): string {
  return dayOf(new Date(date.getTime() + 24 * 60 * 60 * 1000))
}

// --- Prices and quantities --------------------------------------------------

/**
 * The cost in whole cents: whole blocks at the block price, and the rest per
 * unit but never more than one more block. Never falls as the quantity rises.
 */
export function meterCost(meter: MeterPrice, quantity: string): number {
  return toWhole(meterCostExact(meter, toScaled(quantity)))
}

/** The same before rounding to whole cents, with both amounts scaled. */
export function meterCostExact(meter: MeterPrice, used: bigint): bigint {
  const unit = toScaled(meter.unit_cents)
  if (meter.block_size === null || meter.block_cents === null) return multiply(used, unit)
  const block = toScaled(meter.block_size)
  const blockCost = BigInt(meter.block_cents) * ONE
  const rest = multiply(used % block, unit)
  return (used / block) * blockCost + (rest < blockCost ? rest : blockCost)
}

/** A quantity for display, e.g. `1,200` or `0.5`. */
export function formatQuantity(quantity: string): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(Number(quantity))
}

/** A meter's price in words, e.g. `$0.20 per GB, or $100.00 per 1,000 GB`. Not escaped. */
export function describeMeter(meter: MeterPrice & { unit: string }, currency: string): string {
  const single = `${formatUnitPrice(meter.unit_cents, currency)} per ${meter.unit}`
  if (meter.block_size === null || meter.block_cents === null) return single
  return `${single}, or ${formatMoney(meter.block_cents, currency)} per ${formatQuantity(meter.block_size)} ${meter.unit}`
}

/**
 * The quantity to charge for in a month. A total is everything reported on the
 * days in the window. A level is the daily average over the whole month: each
 * day in the window counts its highest report, or when there was none, the last
 * report before it. `days` is in date order and may start with one from an earlier
 * month, which is the level the month began at.
 */
export function quantityOver(type: AppMeterRow["meter_type"], month: string, days: DayUse[], window: DayWindow): string {
  const reports = new Map(days.map((row) => [row.day, row]))
  const inMonth = daysOfMonth(month)
  let level = days
    .filter((row) => row.day < month)
    .map((row) => toScaled(row.last))
    .at(-1)
  let sum = 0n
  for (const day of inMonth) {
    const report = reports.get(day)
    const highest = report ? toScaled(report.max) : (level ?? 0n)
    if (report) level = toScaled(report.last)
    if (day < window.from || (window.to !== null && day >= window.to)) continue
    if (type === "level") sum += highest
    else if (report) sum += toScaled(report.quantity)
  }
  if (type === "total") return fromScaled(sum)
  const count = BigInt(inMonth.length)
  return fromScaled((sum + count / 2n) / count)
}

/** Reads a month's use of a metric, with the last report before it. Throws on a DB error. */
export async function readDays(dbClient: DbClient, app_uuid: string, org_uuid: string, metric: string, month: string): Promise<DayUse[]> {
  // Rounded so that no quantity is returned in exponent form or with more digits than can be held.
  const { rows } = await dbClient.query(
    `SELECT day::STRING AS day, round(quantity, 12)::STRING AS quantity, round(max_quantity, 12)::STRING AS max,
            round(last_quantity, 12)::STRING AS last FROM usage_rollups
      WHERE app_uuid = $1 AND org_uuid = $2 AND metric = $3 AND day < $5::DATE
        AND day >= COALESCE((SELECT max(day) FROM usage_rollups
                              WHERE app_uuid = $1 AND org_uuid = $2 AND metric = $3 AND day < $4::DATE), $4::DATE)
      ORDER BY day ASC`,
    [app_uuid, org_uuid, metric, month, addMonths(month, 1)]
  )
  return rows
}

/** The quantity of one metric to charge an organisation for in a month. */
export async function monthlyQuantity(
  dbClient: DbClient,
  meter: Pick<AppMeterRow, "app_uuid" | "metric" | "meter_type">,
  org_uuid: string,
  month: string,
  window: DayWindow
): Promise<Envelope<{ quantity: string }>> {
  try {
    const days = await readDays(dbClient, meter.app_uuid, org_uuid, meter.metric, month)
    return { success: true, quantity: quantityOver(meter.meter_type, month, days, window), status: 200 }
  } catch (error) {
    return dbError("monthlyQuantity", "Could not work out metered use.", error)
  }
}

// --- Meters -----------------------------------------------------------------

const METER_COLUMNS = `app_uuid, metric, label, unit, meter_type, round(unit_cents, 12)::STRING AS unit_cents,
  round(block_size, 12)::STRING AS block_size, block_cents, round(trial_allowance, 12)::STRING AS trial_allowance, created_at::DATE::STRING AS created_day`

const plain = (value: string): string => fromScaled(toScaled(value))

/** An app's metered charges, by metric. Throws on a DB error. */
export async function readMeters(dbClient: DbClient, app_uuid: string): Promise<AppMeterRow[]> {
  const { rows } = await dbClient.query(`SELECT ${METER_COLUMNS} FROM app_meters WHERE app_uuid = $1 ORDER BY metric ASC`, [app_uuid])
  return (rows as AppMeterRow[]).map((row) => ({
    ...row,
    unit_cents: plain(row.unit_cents),
    block_size: row.block_size === null ? null : plain(row.block_size),
    block_cents: row.block_cents === null ? null : Number(row.block_cents),
    trial_allowance: row.trial_allowance === null ? null : plain(row.trial_allowance),
  }))
}

/** An app's metered charges, by metric. */
export async function listMeters(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ meters: AppMeterRow[] }>> {
  try {
    return { success: true, meters: await readMeters(dbClient, app_uuid), status: 200 }
  } catch (error) {
    return dbError("listMeters", "Could not list metered charges.", error)
  }
}

/** The currency an app is sold in, which its metered charges share, or null before it has a price. Throws on a DB error. */
export async function appCurrency(dbClient: DbClient, app_uuid: string): Promise<string | null> {
  const { rows } = await dbClient.query("SELECT currency FROM billing_pricing WHERE app_uuid = $1 LIMIT 1", [app_uuid])
  return rows[0]?.currency ?? null
}

/** A metered charge as typed by an operator. Blank means none. */
export interface MeterInput {
  metric: string
  label: string
  unit: string
  meter_type: string
  unit_cents: string
  block_size: string
  block_cents: string
  trial_allowance: string
}

function meterProblem(input: MeterInput): string | null {
  const badText =
    validateLicenseName(input.metric) ??
    validateDisplayName(input.label, "A label is required.", MAX_TEXT_LENGTH) ??
    validateDisplayName(input.unit, "A unit is required.", MAX_TEXT_LENGTH)
  if (badText) return badText
  if (input.meter_type !== "total" && input.meter_type !== "level") return "Choose whether the metric is a total or a level."
  if (!DECIMAL.test(input.unit_cents) || Number(input.unit_cents) === 0) return "The price per unit must be a number of cents above 0."
  if (input.trial_allowance && !DECIMAL.test(input.trial_allowance)) return "The trial allowance must be blank or a number."
  if (!input.block_size && !input.block_cents) return null
  if (!DECIMAL.test(input.block_size) || Number(input.block_size) === 0) return "The block size must be a number above 0."
  if (!/^\d{1,12}$/.test(input.block_cents) || Number(input.block_cents) === 0) {
    return "The block price must be a whole number of cents above 0."
  }
  const single = toScaled(input.block_size) * toScaled(input.unit_cents)
  if (BigInt(input.block_cents) * ONE * ONE >= single) return "A block must cost less than the same number of single units."
  return null
}

/** Adds a metered charge, or replaces its details. A new price applies to every month not yet charged. */
export async function setMeter(dbClient: DbClient, app_uuid: string, input: MeterInput): Promise<Envelope> {
  const problem = meterProblem(input)
  if (problem) return { success: false, message: problem, status: 400 }
  try {
    if (!(await appCurrency(dbClient, app_uuid))) {
      return { success: false, message: "Set a price for one of the app's tiers first, so the currency is known.", status: 409 }
    }
    await dbClient.query(
      `INSERT INTO app_meters (app_uuid, metric, label, unit, meter_type, unit_cents, block_size, block_cents, trial_allowance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (app_uuid, metric) DO UPDATE SET
         label = excluded.label, unit = excluded.unit, meter_type = excluded.meter_type, unit_cents = excluded.unit_cents,
         block_size = excluded.block_size, block_cents = excluded.block_cents, trial_allowance = excluded.trial_allowance`,
      [
        app_uuid,
        input.metric,
        input.label,
        input.unit,
        input.meter_type,
        input.unit_cents,
        input.block_size || null,
        input.block_cents ? Number(input.block_cents) : null,
        input.trial_allowance || null,
      ]
    )
    return { success: true, status: 200 }
  } catch (error) {
    return dbError("setMeter", "Could not save the metered charge.", error)
  }
}

/** Removes a metered charge. Months not yet charged are never charged; earlier charges are kept. */
export async function removeMeter(dbClient: DbClient, app_uuid: string, metric: string): Promise<Envelope> {
  try {
    const { rowCount } = await dbClient.query("DELETE FROM app_meters WHERE app_uuid = $1 AND metric = $2", [app_uuid, metric])
    return rowCount ? { success: true, status: 200 } : { success: false, message: "Metered charge not found.", status: 404 }
  } catch (error) {
    return dbError("removeMeter", "Could not remove the metered charge.", error)
  }
}

// --- Charging ---------------------------------------------------------------

/** A subscription as metering sees it: which days of it are charged for. */
export interface MeteredSubscription {
  org_uuid: string
  app_uuid: string
  app_name: string
  provider_subscription_id: string
  status: SubscriptionRow["status"]
  /** The day it began. */
  start_day: string
  /** The first day charged for: when it began, or the day after a free trial ended. */
  from_day: string
  /** The day it ended, which is not charged for. Null while it continues. */
  to_day: string | null
}

const METERED_SUBSCRIPTIONS = `SELECT s.org_uuid, s.app_uuid, a.app_name, s.provider_subscription_id, s.status,
    s.created_at::DATE::STRING AS start_day,
    COALESCE(s.trial_end::DATE + 1, s.created_at::DATE)::STRING AS from_day,
    CASE WHEN s.status = 'canceled' THEN COALESCE(s.canceled_at, now()::TIMESTAMP)::DATE::STRING END AS to_day
  FROM subscriptions s JOIN apps a ON a.app_uuid = s.app_uuid`

/** The subscription of an organisation to an app, whatever its status. Throws on a DB error. */
export async function readMeteredSubscription(dbClient: DbClient, app_uuid: string, org_uuid: string): Promise<MeteredSubscription | null> {
  const { rows } = await dbClient.query(`${METERED_SUBSCRIPTIONS} WHERE s.org_uuid = $1 AND s.app_uuid = $2`, [org_uuid, app_uuid])
  return rows[0] ?? null
}

/** The days a meter charges a subscription for. A meter never charges for days before it was added. */
export function chargedWindow(sub: MeteredSubscription, meter: AppMeterRow): DayWindow {
  return { from: sub.from_day > meter.created_day ? sub.from_day : meter.created_day, to: sub.to_day }
}

/** The budget that applies in a month: the newest set in or before it. Throws on a DB error. */
export async function readBudget(dbClient: DbClient, org_uuid: string, app_uuid: string, month: string): Promise<AppBudgetRow | null> {
  const { rows } = await dbClient.query(
    `SELECT budget_month::STRING AS budget_month, warn_cents, limit_cents FROM app_budgets
      WHERE org_uuid = $1 AND app_uuid = $2 AND budget_month <= $3::DATE ORDER BY budget_month DESC LIMIT 1`,
    [org_uuid, app_uuid, month]
  )
  if (!rows[0]) return null
  const cents = (value: string | number | null) => (value === null ? null : Number(value))
  return { budget_month: rows[0].budget_month, warn_cents: cents(rows[0].warn_cents), limit_cents: cents(rows[0].limit_cents) }
}

type MonthCharge = Pick<PendingCharge, "metric" | "charge_month" | "provider_subscription_id"> & { amount_cents: number }

/** What an organisation has been charged for an app since a month began, whichever subscription it was for. Throws on a DB error. */
export async function readMonthCharges(dbClient: DbClient, org_uuid: string, app_uuid: string, since: string): Promise<MonthCharge[]> {
  const { rows } = await dbClient.query(
    `SELECT metric, charge_month::STRING AS charge_month, provider_subscription_id, amount_cents FROM usage_charges
      WHERE org_uuid = $1 AND app_uuid = $2 AND charge_month >= $3::DATE`,
    [org_uuid, app_uuid, since]
  )
  return rows.map((row) => ({ ...row, amount_cents: Number(row.amount_cents) }))
}

const sumFor = (charges: MonthCharge[], month: string): number =>
  charges.filter((row) => row.charge_month === month).reduce((sum, row) => sum + row.amount_cents, 0)

/**
 * Stores what a subscription owes for each month that is over: from the 2nd of
 * the next month, so that late reports count, or at once when the subscription
 * has ended. Metrics share the budget's limit in name order, and use past it is
 * not charged for. Does not call the provider. Throws on a DB error.
 */
export async function settleMonths(dbClient: DbClient, sub: MeteredSubscription, now: Date): Promise<void> {
  if (sub.status === "incomplete") return
  let months: string[] = []
  if (sub.to_day) months = [addMonths(sub.to_day, -1), addMonths(sub.to_day, 0)]
  else if (now.getUTCDate() >= 2) months = [addMonths(dayOf(now), -1)]
  if (months.length === 0) return
  const meters = await readMeters(dbClient, sub.app_uuid)
  if (meters.length === 0) return
  const charged = await readMonthCharges(dbClient, sub.org_uuid, sub.app_uuid, months[0]!)
  const done = new Set(
    charged.filter((row) => row.provider_subscription_id === sub.provider_subscription_id).map((row) => `${row.metric} ${row.charge_month}`)
  )
  const currency = await appCurrency(dbClient, sub.app_uuid)
  if (!currency) {
    console.error(`settleMonths: app ${sub.app_uuid} has metered charges but no price, so its currency is not known.`)
    return
  }
  for (const month of months) {
    const limit = (await readBudget(dbClient, sub.org_uuid, sub.app_uuid, month))?.limit_cents ?? null
    let left = limit === null ? Number.POSITIVE_INFINITY : Math.max(0, limit - sumFor(charged, month))
    for (const meter of meters) {
      const window = chargedWindow(sub, meter)
      const empty = window.from >= addMonths(month, 1) || (window.to !== null && (window.to <= month || window.to <= window.from))
      if (empty || done.has(`${meter.metric} ${month}`)) continue
      const days = await readDays(dbClient, sub.app_uuid, sub.org_uuid, meter.metric, month)
      const quantity = quantityOver(meter.meter_type, month, days, window)
      const cost = meterCost(meter, quantity)
      const amount = Math.min(cost, left)
      left -= amount
      const name = new Date(`${month}T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })
      await dbClient.query(
        `INSERT INTO usage_charges
           (org_uuid, app_uuid, metric, charge_month, provider_subscription_id, quantity, amount_cents, currency, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (org_uuid, app_uuid, metric, charge_month, provider_subscription_id) DO NOTHING`,
        [
          sub.org_uuid,
          sub.app_uuid,
          meter.metric,
          month,
          sub.provider_subscription_id,
          quantity,
          amount,
          currency,
          `${sub.app_name}: ${meter.label}, ${name} (${formatQuantity(quantity)} ${meter.unit}${amount < cost ? ", held to your limit" : ""})`,
        ]
      )
    }
  }
}

interface PendingCharge {
  org_uuid: string
  app_uuid: string
  metric: string
  charge_month: string
  provider_subscription_id: string
  amount_cents: string
  currency: string
  description: string
  provider_customer_id: string
  /** The subscription has ended or is about to, or its next invoice may be a year away. */
  invoice_now: boolean
}

const CHARGE_KEY = "org_uuid = $1 AND app_uuid = $2 AND metric = $3 AND charge_month = $4 AND provider_subscription_id = $5"
const keyOf = (row: PendingCharge) => [row.org_uuid, row.app_uuid, row.metric, row.charge_month, row.provider_subscription_id]

/** Sends stored charges to the provider. Any that fail stay for the next run. Throws on a DB error. */
async function sendCharges(dbClient: DbClient, provider: BillingProvider): Promise<number> {
  const { rows } = await dbClient.query(
    `SELECT c.org_uuid, c.app_uuid, c.metric, c.charge_month::STRING AS charge_month, c.provider_subscription_id, c.amount_cents,
            c.currency, c.description, bc.provider_customer_id,
            (s.status IS NULL OR s.status = 'canceled' OR s.cancel_at IS NOT NULL
              OR EXISTS (SELECT 1 FROM billing_pricing p WHERE p.app_uuid = c.app_uuid AND p.billing_interval = 'year')) AS invoice_now
       FROM usage_charges c
       JOIN billing_customers bc ON bc.org_uuid = c.org_uuid
       LEFT JOIN subscriptions s ON s.provider_subscription_id = c.provider_subscription_id
      WHERE c.invoiced_at IS NULL AND c.amount_cents > 0
      ORDER BY c.org_uuid, c.app_uuid, c.charge_month, c.provider_subscription_id, c.metric`
  )
  const groups = new Map<string, PendingCharge[]>()
  for (const row of rows as PendingCharge[]) {
    const key = `${row.org_uuid}:${row.app_uuid}:${row.charge_month}:${row.provider_subscription_id}`
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const asSent = (charge: PendingCharge) => ({
    amountCents: Number(charge.amount_cents),
    currency: charge.currency,
    description: charge.description,
    idempotencyKey: `usage:${keyOf(charge).join(":")}`,
  })
  const markSent = async (charge: PendingCharge, itemId: string | undefined): Promise<void> => {
    await dbClient.query(`UPDATE usage_charges SET provider_invoice_item_id = $6, invoiced_at = now() WHERE ${CHARGE_KEY}`, [
      ...keyOf(charge),
      itemId ?? null,
    ])
    sent++
    await auditCharge(dbClient, charge)
  }
  let sent = 0
  for (const [key, charges] of groups) {
    const { provider_customer_id: customerId, provider_subscription_id: subscriptionId, invoice_now } = charges[0]!
    try {
      if (invoice_now) {
        const invoice = await provider.createInvoice({
          customerId,
          subscriptionId,
          idempotencyKey: `usage-invoice:${key}`,
          charges: charges.map(asSent),
        })
        for (const [index, charge] of charges.entries()) await markSent(charge, invoice.itemIds[index])
      } else {
        for (const charge of charges) {
          const item = await provider.createInvoiceItem({ customerId, subscriptionId, ...asSent(charge) })
          await markSent(charge, item.id)
        }
      }
    } catch (error) {
      console.error(`sendCharges: ${key} failed and will be tried again:`, error)
    }
  }
  return sent
}

async function auditCharge(dbClient: DbClient, charge: PendingCharge): Promise<void> {
  try {
    const { metric, charge_month, amount_cents, currency } = charge
    await emit(dbClient, null, {
      event_type: EVENTS.BILLING_USAGE_CHARGED,
      target_org_uuid: charge.org_uuid,
      target_app_uuid: charge.app_uuid,
      event_metadata: { metric, charge_month, amount_cents: Number(amount_cents), currency },
    })
  } catch (error) {
    console.error("sendCharges: could not audit a charge:", error)
  }
}

/**
 * Works out and sends every metered charge that is due. Safe to run as often as
 * wanted: a month is stored once, and sent with a key the provider uses to
 * ignore repeats. Run hourly, because the provider forgets those keys after a day.
 */
export async function chargeCompletedMonths(
  dbClient: DbClient,
  provider: BillingProvider,
  now: Date = new Date()
): Promise<Envelope<{ charged: number }>> {
  try {
    const { rows } = await dbClient.query(
      `${METERED_SUBSCRIPTIONS}
        WHERE EXISTS (SELECT 1 FROM app_meters m WHERE m.app_uuid = s.app_uuid)
          AND (s.status <> 'canceled' OR s.canceled_at > now()::TIMESTAMP - INTERVAL '40 days')
        ORDER BY s.subscription_uuid ASC`
    )
    for (const sub of rows as MeteredSubscription[]) {
      try {
        await settleMonths(dbClient, sub, now)
      } catch (error) {
        console.error(`chargeCompletedMonths: failed for organisation ${sub.org_uuid}, app ${sub.app_uuid}:`, error)
      }
    }
    return { success: true, charged: await sendCharges(dbClient, provider), status: 200 }
  } catch (error) {
    return dbError("chargeCompletedMonths", "Could not charge metered use.", error)
  }
}

export interface ChargeEstimate {
  metric: string
  label: string
  unit: string
  quantity: string
  cents: number
}

/** What an organisation will be charged for its metered use so far this month. */
export async function estimateCharges(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  now: Date = new Date()
): Promise<Envelope<{ currency: string | null; charges: ChargeEstimate[] }>> {
  try {
    const sub = await readMeteredSubscription(dbClient, app_uuid, org_uuid)
    if (!sub || !ENTITLED_STATUSES.includes(sub.status)) return { success: true, currency: null, charges: [], status: 200 }
    const month = addMonths(dayOf(now), 0)
    const limit = (await readBudget(dbClient, org_uuid, app_uuid, month))?.limit_cents ?? null
    const billed = sumFor(await readMonthCharges(dbClient, org_uuid, app_uuid, month), month)
    let left = limit === null ? Number.POSITIVE_INFINITY : Math.max(0, limit - billed)
    const charges: ChargeEstimate[] = []
    for (const meter of await readMeters(dbClient, app_uuid)) {
      const days = await readDays(dbClient, app_uuid, org_uuid, meter.metric, month)
      const quantity = quantityOver(meter.meter_type, month, days, { ...chargedWindow(sub, meter), to: dayAfter(now) })
      const cents = Math.min(meterCost(meter, quantity), left)
      left -= cents
      charges.push({ metric: meter.metric, label: meter.label, unit: meter.unit, quantity, cents })
    }
    return { success: true, currency: await appCurrency(dbClient, app_uuid), charges, status: 200 }
  } catch (error) {
    return dbError("estimateCharges", "Could not work out this month's metered use.", error)
  }
}
