import { describe, it, expect } from "vitest"
import { costOf, describeBands, flatBands, formatMoney, moneyInput, parseMoney, type PriceBand } from "../src/pricing.js"

const tiered: PriceBand[] = [
  { up_to: 10, unit_cents: "1000", flat_cents: "0" },
  { up_to: 100, unit_cents: "900", flat_cents: "0" },
]

describe("costOf", () => {
  it.each([
    [0, 0],
    [1, 1000],
    [10, 10000],
    [11, 10900],
    [25, 23500],
    [100, 91000],
  ])("charges each band at its own rate for %i", (quantity, cents) => {
    expect(costOf(tiered, quantity)).toBe(cents)
  })

  it("multiplies a flat price", () => {
    expect(costOf(flatBands("3000"), 7)).toBe(21000)
  })

  it("adds a band's flat fee once, only when the band is reached", () => {
    const bands = [
      { up_to: 5, unit_cents: "0", flat_cents: "2000" },
      { up_to: null, unit_cents: "100", flat_cents: "500" },
    ]
    expect(costOf(bands, 5)).toBe(2000)
    expect(costOf(bands, 7)).toBe(2700)
  })

  it("rounds fractions of a cent once, at the end", () => {
    expect(costOf(flatBands("0.4"), 3)).toBe(1)
    expect(costOf(flatBands("0.1"), 3)).toBe(0)
  })

  it.each([101, -1, 1.5])("refuses a quantity the bands do not cover: %d", (quantity) => {
    expect(() => costOf(tiered, quantity)).toThrow(RangeError)
  })
})

describe("display", () => {
  it.each([
    [123456, "usd", "$1,234.56"],
    [500, "jpy", "¥500"],
  ])("formats %i %s", (cents, currency, text) => {
    expect(formatMoney(cents, currency)).toBe(text)
  })

  it("describes a single price and price bands", () => {
    expect(describeBands(flatBands("3000"), "usd")).toBe("$30.00 each")
    expect(describeBands(tiered, "usd")).toBe("1 to 10: $10.00 each; 11 to 100: $9.00 each")
    expect(
      describeBands(
        [
          { up_to: 1, unit_cents: "0", flat_cents: "500" },
          { up_to: null, unit_cents: "0.25", flat_cents: "0" },
        ],
        "usd"
      )
    ).toBe("1: $5.00 fixed; over 1: $0.0025 each")
  })
})

describe("parseMoney and moneyInput", () => {
  it.each([
    ["150", "usd", 15000],
    ["150.5", "usd", 15050],
    ["0.05", "usd", 5],
    ["150", "jpy", 150],
    ["150.5", "jpy", null],
    ["1.555", "usd", null],
    ["-1", "usd", null],
    ["1e3", "usd", null],
    ["", "usd", null],
  ])("reads %j %s as %s", (raw, currency, expected) => {
    expect(parseMoney(raw, currency)).toBe(expected)
  })

  it("writes an amount back for editing", () => {
    expect(moneyInput(15050, "usd")).toBe("150.50")
    expect(moneyInput(150, "jpy")).toBe("150")
  })
})
