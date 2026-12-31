import { setAppPermission } from "../../../../../../src/app-licensing.js"
import { isTierKind, setTier, type TierInput } from "../../../../../../src/app-tiers.js"
import { EVENTS } from "../../../../../../src/hooks/events.js"
import { auditApp, field, loadApp, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { parseWholeNumber } from "../../../../../../src/utilities/app-validation.js"
import { methodNotAllowed, resultNegative, resultPositive } from "../../../../../../src/utilities/responses.js"

function parseTier(form: FormData): TierInput | { error: string } {
  const kind = field(form, "tier_kind")
  if (!isTierKind(kind)) return { error: "Choose what kind of tier this is." }
  const pool = field(form, "default_pool")
  const default_pool = pool === "" ? null : parseWholeNumber(pool, 1)
  if (pool !== "" && default_pool === null) return { error: "The pool size must be a whole number of 1 or more." }
  return { tier: field(form, "name"), label: field(form, "value"), kind, default_pool }
}

/** Adds or changes a tier or a permission. */
export const onRequestPost: Handler<"app_uuid"> = async (context) => {
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  const kind = field(form, "kind")
  if (kind !== "tier" && kind !== "perm") return resultNegative("Unknown licensing setting.", 400)
  const name = field(form, "name")
  const value = field(form, "value")
  const tier = kind === "tier" ? parseTier(form) : null
  if (tier && "error" in tier) return resultNegative(tier.error, 400)

  const app = await loadApp(context)
  if (app instanceof Response) return app
  const dbClient = context.data.dbClient!
  const result = tier ? await setTier(dbClient, app.app_uuid, tier) : await setAppPermission(dbClient, app.app_uuid, name, value)
  if (!result.success) return resultNegative(result.message, result.status)

  const settings = tier ? { tier_kind: tier.kind, default_pool: tier.default_pool } : {}
  await auditApp(context, EVENTS.APP_LICENSING_SET, app, { kind, name, value, ...settings })
  return resultPositive("Licensing saved.", 200, { "HX-Trigger": "appLicensingChanged" })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
