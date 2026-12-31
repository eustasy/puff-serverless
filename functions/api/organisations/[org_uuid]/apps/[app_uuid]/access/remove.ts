import { removeAssignment } from "../../../../../../../src/app-access.js"
import { EVENTS } from "../../../../../../../src/hooks/events.js"
import { can } from "../../../../../../../src/permissions.js"
import { field, readForm } from "../../../../../../../src/utilities/admin-apps.js"
import { auditOrgApp, orgApp, recheckLicences } from "../../../../../../../src/utilities/org-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

/** Removes an entry from the access list. */
export const onRequestPost: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:entitlements:write")) {
    return resultNegative("You do not have permission to change who can use apps.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const app_assignment_uuid = field(form, "app_assignment_uuid")
  if (!app_assignment_uuid) return resultNegative("Choose an entry to remove.", 400)

  const { org_uuid, app } = orgApp(context)
  const result = await removeAssignment(context.data.dbClient!, org_uuid, app.app_uuid, app_assignment_uuid)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditOrgApp(context, EVENTS.ORG_APP_ACCESS_REMOVED, { grantee_id: result.grantee_id, tier: result.tier })
  recheckLicences(context)
  return resultPositive("Access removed.", 200, { "HX-Trigger": "appAccessChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
