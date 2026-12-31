// What a quantity costs under a price's bands, and how prices are shown. Pure:
// no database and no provider calls.

import { multiply, ONE, toScaled, toWhole } from "./utilities/decimal.js"

/** Units up to and including `up_to` (null = no upper limit), each at `unit_cents`, plus `flat_cents` once if reached. */
export interface PriceBand {
  up_to: number | null
  unit_cents: string
  flat_cents: string
}

/** The bands of a price that does not vary with quantity. */
export function flatBands(unit_cents: string): PriceBand[] {
  return [{ up_to: null, unit_cents, flat_cents: "0" }]
}

/** The largest quantity the bands cover, or null when there is no limit. */
export function maxQuantity(bands: PriceBand[]): number | null {
  return bands.at(-1)?.up_to ?? null
}

/**
 * The cost in whole cents, charging each band at its own rate. Throws a
 * RangeError for a quantity that is not a whole number the bands cover.
 */
export function costOf(bands: PriceBand[], quantity: number): number {
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new RangeError(`Invalid quantity: ${quantity}`)
  let total = 0n
  let counted = 0
  for (const band of bands) {
    if (counted === quantity) break
    const upTo = band.up_to === null ? quantity : Math.min(band.up_to, quantity)
    total += multiply(BigInt(upTo - counted) * ONE, toScaled(band.unit_cents)) + toScaled(band.flat_cents)
    counted = upTo
  }
  if (counted < quantity) throw new RangeError(`No price for a quantity of ${quantity}`)
  return toWhole(total)
}

/** The same, or null when the bands do not cover that many. */
export function costOrNull(bands: PriceBand[], quantity: number): number | null {
  try {
    return costOf(bands, quantity)
  } catch {
    return null
  }
}

const digitsOf = (currency: string): number =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).resolvedOptions().maximumFractionDigits ?? 2

/** Reads an amount as people type it, e.g. `150.50`, in minor units. Null when it is not one. */
export function parseMoney(raw: string, currency: string): number | null {
  const digits = digitsOf(currency)
  const match = /^(\d{1,9})(?:\.(\d+))?$/.exec(raw.trim())
  const fraction = match?.[2] ?? ""
  if (!match || fraction.length > digits) return null
  return Number(match[1]! + fraction.padEnd(digits, "0"))
}

/** The opposite of {@link parseMoney}, for a form field. */
export function moneyInput(cents: number, currency: string): string {
  const digits = digitsOf(currency)
  return (cents / 10 ** digits).toFixed(digits)
}

function money(minorUnits: number, currency: string, extraDigits: number): string {
  const options = { style: "currency", currency: currency.toUpperCase() } as const
  const digits = digitsOf(currency)
  return new Intl.NumberFormat("en-US", { ...options, maximumFractionDigits: digits + extraDigits }).format(minorUnits / 10 ** digits)
}

/** Formats an amount in minor units, e.g. 3000 usd as $30.00. */
export function formatMoney(cents: number, currency: string): string {
  return money(cents, currency, 0)
}

/** Formats a unit price, which may be a fraction of a cent. Display only. */
export function formatUnitPrice(unit_cents: string, currency: string): string {
  return money(Number(unit_cents), currency, 6)
}

/** Describes a price in words, e.g. `1 to 10: $10.00 each; 11 to 100: $9.00 each`. */
export function describeBands(bands: PriceBand[], currency: string): string {
  let from = 1
  return bands
    .map((band) => {
      const parts: string[] = []
      if (Number(band.flat_cents) > 0) parts.push(`${formatUnitPrice(band.flat_cents, currency)} fixed`)
      if (Number(band.unit_cents) > 0 || parts.length === 0) parts.push(`${formatUnitPrice(band.unit_cents, currency)} each`)
      const amount = parts.join(" plus ")
      let range = band.up_to === null ? `over ${from - 1}` : from === band.up_to ? `${from}` : `${from} to ${band.up_to}`
      if (bands.length === 1) range = ""
      from = (band.up_to ?? 0) + 1
      return range ? `${range}: ${amount}` : amount
    })
    .join("; ")
}
