import { setBudget } from "../../../../../../../src/budgets.js"
import { EVENTS } from "../../../../../../../src/hooks/events.js"
import { appCurrency } from "../../../../../../../src/metering.js"
import { can } from "../../../../../../../src/permissions.js"
import { parseMoney } from "../../../../../../../src/pricing.js"
import { field, readForm } from "../../../../../../../src/utilities/admin-apps.js"
import { dbError } from "../../../../../../../src/utilities/db-error.js"
import { auditOrgApp, orgApp, recheckBudget } from "../../../../../../../src/utilities/org-apps.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

/** Sets the monthly warning amount and limit for metered use. Blank means none. */
export const onRequestPost: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:billing:write")) {
    return resultNegative("You do not have permission to manage billing.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const warn = field(form, "warn")
  const limit = field(form, "limit")

  const dbClient = context.data.dbClient!
  const { org_uuid, app } = orgApp(context)
  let currency: string | null
  try {
    currency = await appCurrency(dbClient, app.app_uuid)
  } catch (error) {
    const failed = dbError("budget/set", "Could not save the budget.", error)
    return resultNegative(failed.message, failed.status)
  }
  if (!currency) return resultNegative("This app has no prices yet, so it has no budget to set.", 409)
  const warn_cents = warn ? parseMoney(warn, currency) : null
  const limit_cents = limit ? parseMoney(limit, currency) : null
  if ((warn && warn_cents === null) || (limit && limit_cents === null)) {
    return resultNegative("Enter each amount as a number, such as 150 or 150.50, or leave it blank.", 400)
  }

  const result = await setBudget(dbClient, app, org_uuid, { warn_cents, limit_cents })
  if (!result.success) return resultNegative(result.message, result.status)

  await auditOrgApp(context, EVENTS.BILLING_BUDGET_SET, { warn_cents, limit_cents, currency })
  recheckBudget(context)
  return resultPositive("Budget saved.", 200, { "HX-Trigger": "appQuantitiesChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
