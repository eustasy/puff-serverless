import { type Grantee, setAssignment } from "../../../../../../../src/app-access.js"
import { isGroupName } from "../../../../../../../src/groups.js"
import { EVENTS } from "../../../../../../../src/hooks/events.js"
import { can } from "../../../../../../../src/permissions.js"
import { field, readForm } from "../../../../../../../src/utilities/admin-apps.js"
import { auditOrgApp, orgApp, recheckLicences } from "../../../../../../../src/utilities/org-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

/** Parses `group:<name>`, `team:<uuid>` or `user:<uuid>`. */
function parseGrantee(raw: string): Grantee | null {
  const split = raw.indexOf(":")
  const type = raw.slice(0, split)
  const id = raw.slice(split + 1)
  if (!id) return null
  if (type === "group") return isGroupName(id) ? { type, group: id } : null
  if (type === "team") return { type, team_uuid: id }
  return type === "user" ? { type, user_uuid: id } : null
}

/** Gives a group, team or person the app on a tier, or changes their tier. Never changes the bill. */
export const onRequestPost: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:entitlements:write")) {
    return resultNegative("You do not have permission to change who can use apps.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const raw = field(form, "grantee")
  const tier = field(form, "tier")
  const grantee = parseGrantee(raw)
  if (!grantee) return resultNegative("Choose a group, team or person.", 400)
  if (!tier) return resultNegative("Choose one of this app's tiers.", 400)

  const { org_uuid, app } = orgApp(context)
  const result = await setAssignment(context.data.dbClient!, app.app_uuid, org_uuid, grantee, tier, context.data.user_uuid!)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditOrgApp(context, EVENTS.ORG_APP_ACCESS_SET, { grantee: raw, tier })
  recheckLicences(context)
  return resultPositive(result.created ? "Access given." : "Tier changed.", result.status, { "HX-Trigger": "appAccessChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
