import { quoteCheckout, startSubscriptionCheckout } from "../../../../../../src/app-subscriptions.js"
import { ensureCustomer } from "../../../../../../src/billing.js"
import { createStripeProvider } from "../../../../../../src/billing-stripe.js"
import { readOrganisation } from "../../../../../../src/organisations.js"
import { can } from "../../../../../../src/permissions.js"
import { field, readForm } from "../../../../../../src/utilities/admin-apps.js"
import { parseWholeNumber } from "../../../../../../src/utilities/app-validation.js"
import { confirmPrice, costPer, orgApp, orgAppPage } from "../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

const QUANTITY_PREFIX = "quantity:"

/**
 * Starts a subscription: first answers with the total to confirm, then, given
 * that total back in `confirm_cents`, creates (or reuses) the organisation's
 * billing customer and redirects to a Stripe-hosted checkout. The subscription
 * itself is stored when its webhook arrives.
 *
 * Form fields:
 *   quantity:<tier> — how many of each tier on the access list to pay for.
 *   confirm_cents   — the total that was shown.
 */
export const onRequestPost: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  if (!can(context.data.orgRoles ?? [], "org:billing:write")) {
    return resultNegative("You do not have permission to manage billing.", 403)
  }
  const form = await readForm(context.request)
  if (form instanceof Response) return form
  // Anything that is not a whole number becomes NaN, which the quote rejects by tier name.
  const quantities = Object.fromEntries(
    [...form.entries()]
      .filter(([name]) => name.startsWith(QUANTITY_PREFIX))
      .map(([name, value]) => [name.slice(QUANTITY_PREFIX.length), parseWholeNumber(String(value), 0) ?? Number.NaN])
  )

  const dbClient = context.data.dbClient!
  const { org_uuid, app, api } = orgApp(context)
  const quote = await quoteCheckout(dbClient, { org_uuid, app, quantities })
  if (!quote.success) return resultNegative(quote.message, quote.status)
  const { lines, cents, currency, interval, trialDays } = quote
  if (field(form, "confirm_cents") !== String(cents)) {
    const total = `${costPer(cents, currency, interval)}, before any tax`
    return htmlResponse(
      confirmPrice({
        url: `${api}/subscribe`,
        target: "#app-quantities-message",
        lines: [
          ...lines.map((line) => `${line.label}: ${line.quantity} for ${costPer(line.cents, currency, interval)}`),
          trialDays ? `Free for ${trialDays} days, then ${total}.` : `Total: ${total}.`,
        ],
        cents,
        label: "Continue to payment",
        fields: Object.fromEntries(Object.entries(quantities).map(([tier, quantity]) => [`${QUANTITY_PREFIX}${tier}`, String(quantity)])),
      })
    )
  }

  const org = await readOrganisation(dbClient, org_uuid)
  if (!org.success) return resultNegative(org.message, org.status)
  let provider
  try {
    provider = createStripeProvider(context.env)
  } catch {
    return resultNegative("Billing is not configured.", 500)
  }
  const customer = await ensureCustomer(dbClient, provider, {
    org_uuid,
    org_name: org.organisation.org_name,
    locale: org.organisation.org_locale ?? null,
  })
  if (!customer.success) return resultNegative(customer.message, customer.status)

  const page = `${(context.env.APP_URL ?? "").replace(/\/+$/, "")}${orgAppPage(org_uuid, app.app_uuid)}`
  const checkout = await startSubscriptionCheckout(dbClient, provider, {
    org_uuid,
    app,
    quantities,
    customerId: customer.customer.provider_customer_id,
    successUrl: `${page}?checkout=done`,
    cancelUrl: `${page}?checkout=canceled`,
  })
  if (!checkout.success) return resultNegative(checkout.message, checkout.status)
  const isHtmx = context.request.headers.get("HX-Request") === "true"
  return new Response(null, {
    status: 303,
    headers: isHtmx ? { "HX-Redirect": checkout.checkoutUrl } : { Location: checkout.checkoutUrl },
  })
}

export const onRequest: Handler = async () => methodNotAllowed("POST")
