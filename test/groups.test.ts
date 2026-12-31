import { describe, it, expect } from "vitest"
import { groupLabel, GROUPS, isGroupName } from "../src/groups.js"

describe("groups", () => {
  it("labels each group, naming the organisation for everyone", () => {
    expect(GROUPS.map((group) => groupLabel(group, "Acme"))).toEqual([
      "Everyone in Acme",
      "Owners",
      "Admins",
      "Members",
      "Billing contacts",
      "Guests",
    ])
  })

  it("recognises group names only", () => {
    expect(["everyone", "guest", "lead", ""].map(isGroupName)).toEqual([true, true, false, false])
  })
})
