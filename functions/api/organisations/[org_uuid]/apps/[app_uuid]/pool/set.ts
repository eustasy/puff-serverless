import { EVENTS } from "../../../../../../../src/hooks/events.js"
import { can } from "../../../../../../../src/permissions.js"
import { setPool } from "../../../../../../../src/seats.js"
import { field, readForm } from "../../../../../../../src/utilities/admin-apps.js"
import { parseWholeNumber } from "../../../../../../../src/utilities/app-validation.js"
import { auditOrgApp, orgApp, recheckLicences } from "../../../../../../../src/utilities/org-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

/** Sets how many people can use a floating tier at the same time. */
export const onRequestPost: Handler<"app_uuid" | "org_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:entitlements:write")) {
    return resultNegative("You do not have permission to change pool sizes.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const tier = field(form, "tier")
  const size = parseWholeNumber(field(form, "size"), 1) ?? Number.NaN
  const { org_uuid, app } = orgApp(context)
  const result = await setPool(context.data.dbClient!, app.app_uuid, org_uuid, tier, size)
  if (!result.success) return resultNegative(result.message, result.status)

  await auditOrgApp(context, EVENTS.ORG_APP_POOL_SET, { tier, size })
  recheckLicences(context)
  return resultPositive(`Pool size set to ${size}.`, 200, { "HX-Trigger": "appQuantitiesChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
