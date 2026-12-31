// Exact arithmetic for money and metered quantities. A decimal string becomes a
// BigInt scaled by 10^SCALE, so nothing is ever held in floating point.

const SCALE = 12
export const ONE = 10n ** BigInt(SCALE)

/** Parses a non-negative decimal such as "0.25". Throws on anything else, or on more than 12 decimal places. */
export function toScaled(value: string): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value)
  const fraction = (match?.[2] ?? "").replace(/0+$/, "")
  if (!match || fraction.length > SCALE) throw new RangeError(`Not a supported decimal: ${value}`)
  return BigInt(match[1]!) * ONE + BigInt(fraction.padEnd(SCALE, "0"))
}

/** Formats a scaled value as a plain decimal, without trailing zeros. */
export function fromScaled(value: bigint): string {
  const fraction = (value % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "")
  return `${value / ONE}${fraction ? `.${fraction}` : ""}`
}

/** Multiplies two scaled values, rounding half up. */
export function multiply(a: bigint, b: bigint): bigint {
  return (a * b + ONE / 2n) / ONE
}

/** Rounds a scaled value to a whole number, half up. */
export function toWhole(value: bigint): number {
  return Number((value + ONE / 2n) / ONE)
}
