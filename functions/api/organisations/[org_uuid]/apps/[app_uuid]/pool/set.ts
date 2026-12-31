import { can } from "../../../../../../../src/permissions.js"
import { setPool } from "../../../../../../../src/seats.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../../src/utilities/responses.js"

/** Sets how many people can use a floating tier at the same time. */
export const onRequestPost: Handler<"app_uuid" | "org_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:entitlements:write")) return resultNegative("You cannot modify this data.", 403)
  let form: FormData
  try {
    form = await context.request.formData()
  } catch {
    return resultNegative("Invalid request format. Expected form data.", 400)
  }
  const tier = String(form.get("tier") ?? "").trim()
  const size = Number(String(form.get("size") ?? "").trim() || Number.NaN)
  const result = await setPool(context.data.dbClient!, context.data.app!.app_uuid, String(context.params.org_uuid), tier, size)
  if (!result.success) return resultNegative(result.message, result.status)
  return resultPositive(`Pool size set to ${size}.`, 200, { "HX-Trigger": "appQuantitiesChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
