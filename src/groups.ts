// The built-in groups an organisation can give app access to. They are worked
// out from organisation roles, so they are always up to date and are never
// stored or edited.

import type { OrgRole } from "./permissions.js"

/** `everyone` is every role except guest; the others match the organisation role of the same name. */
export const GROUPS = ["everyone", "owner", "admin", "member", "billing", "guest"] as const satisfies readonly ("everyone" | OrgRole)[]
export type GroupName = (typeof GROUPS)[number]

const LABELS: Record<Exclude<GroupName, "everyone">, string> = {
  owner: "Owners",
  admin: "Admins",
  member: "Members",
  billing: "Billing contacts",
  guest: "Guests",
}

/** Type guard for user-supplied group names. */
export function isGroupName(value: string): value is GroupName {
  return (GROUPS as readonly string[]).includes(value)
}

/** What people call the group. Not escaped. */
export function groupLabel(group: GroupName, org_name: string): string {
  return group === "everyone" ? `Everyone in ${org_name}` : LABELS[group]
}
