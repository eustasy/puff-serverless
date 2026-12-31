// An organisation's subscription to an app, line by line: one line per tier,
// each with the quantity its billing admins have accepted. That quantity is
// what the provider bills. It is changed here only by accepting a new one, or by
// the webhook when it is changed at the provider.

import { countPeopleByTier } from "./app-access.js"
import { listTiers } from "./app-tiers.js"
import {
  type BillingProvider,
  ENTITLED_STATUSES,
  getSubscriptionForApp,
  isClosedSubscription,
  listPricing,
  type ProviderCheckoutSession,
  providerError,
  type ProviderSubscription,
} from "./billing.js"
import { listMeters } from "./metering.js"
import { costOf, costOrNull, maxQuantity } from "./pricing.js"
import { dbError } from "./utilities/db-error.js"

/** The lines of a subscription, by tier. */
export async function listSubscriptionItems(
  dbClient: DbClient,
  subscription_uuid: string
): Promise<Envelope<{ items: SubscriptionItemRow[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT subscription_uuid, tier, provider_item_id, accepted_quantity, warned_at, warned_over
         FROM subscription_items WHERE subscription_uuid = $1 ORDER BY tier ASC`,
      [subscription_uuid]
    )
    const items = (rows as SubscriptionItemRow[]).map((row) => ({
      ...row,
      accepted_quantity: Number(row.accepted_quantity),
      warned_over: Number(row.warned_over),
    }))
    return { success: true, items, status: 200 }
  } catch (error) {
    return dbError("listSubscriptionItems", "Could not read the subscription.", error)
  }
}

async function saveItem(
  dbClient: DbClient,
  subscription_uuid: string,
  item: { tier: string; provider_item_id: string; quantity: number }
): Promise<void> {
  await dbClient.query(
    `INSERT INTO subscription_items (subscription_uuid, tier, provider_item_id, accepted_quantity) VALUES ($1, $2, $3, $4)
     ON CONFLICT (subscription_uuid, tier) DO UPDATE SET
       provider_item_id = excluded.provider_item_id, accepted_quantity = excluded.accepted_quantity`,
    [subscription_uuid, item.tier, item.provider_item_id, item.quantity]
  )
}

/**
 * Makes the stored lines match the provider's, matching each to a tier by its
 * price. Runs inside the webhook's transaction and throws on a DB error.
 */
export async function syncSubscriptionItems(
  dbClient: DbClient,
  subscription_uuid: string,
  app_uuid: string,
  items: ProviderSubscription["items"]
): Promise<void> {
  const { rows } = await dbClient.query("SELECT tier, provider_price_id FROM billing_pricing WHERE app_uuid = $1", [app_uuid])
  const tierOf = new Map((rows as BillingPricingRow[]).map((row) => [row.provider_price_id, row.tier]))
  const tiers: string[] = []
  for (const item of items) {
    const tier = tierOf.get(item.price_id)
    if (!tier) {
      console.error(`syncSubscriptionItems: app ${app_uuid} has no tier with the price ${item.price_id}; skipping that line.`)
      continue
    }
    tiers.push(tier)
    await saveItem(dbClient, subscription_uuid, { tier, provider_item_id: item.id, quantity: item.quantity })
  }
  // Kept with nothing accepted, not deleted, so that when the tier was last warned about is not lost.
  await dbClient.query(
    `UPDATE subscription_items SET provider_item_id = NULL, accepted_quantity = 0
      WHERE subscription_uuid = $1 AND provider_item_id IS NOT NULL AND NOT (tier = ANY($2))`,
    [subscription_uuid, tiers]
  )
}

/** Why a quantity of a tier cannot be bought, or null when it can. */
function quantityProblem(tier: AppTierRow, price: BillingPricingRow | undefined, quantity: number, min: number): string | null {
  if (!price) return `${tier.label} has no price yet.`
  if (!Number.isSafeInteger(quantity) || quantity < min) return `The quantity for ${tier.label} must be a whole number of ${min} or more.`
  if (tier.kind === "usage" && quantity > 1) return `${tier.label} is a fixed price, so its quantity is always 1.`
  const max = maxQuantity(price.price_bands)
  return max !== null && quantity > max ? `${tier.label} can be bought for up to ${max}.` : null
}

const refused = (message: string, status: number) => ({ success: false, message, status }) as const

export interface CheckoutQuote {
  lines: { tier: string; label: string; priceId: string; quantity: number; cents: number }[]
  /** The total for each period, before tax. */
  cents: number
  currency: string
  interval: "month" | "year"
  trialDays: number | null
}

interface CheckoutInput {
  org_uuid: string
  app: { app_uuid: string; app_default_trial_days: number | null }
  quantities: Record<string, number>
}

/**
 * Works out what subscribing would cost, with one line for each tier on the
 * access list, or why the organisation cannot. It can subscribe again once an
 * earlier subscription has ended, without another trial.
 */
export async function quoteCheckout(dbClient: DbClient, input: CheckoutInput): Promise<Envelope<CheckoutQuote>> {
  const { org_uuid, quantities } = input
  const { app_uuid } = input.app
  const existing = await getSubscriptionForApp(dbClient, org_uuid, app_uuid)
  if (!existing.success) return existing
  const previous = existing.subscription
  if (previous && !isClosedSubscription(previous.status)) return refused("This organisation already has a subscription for that app.", 409)

  const access = await countPeopleByTier(dbClient, org_uuid, app_uuid)
  if (!access.success) return access
  const listed = Object.keys(access.people)
  if (listed.length === 0) return refused("Choose who can use the app before subscribing.", 400)
  if (Object.keys(quantities).some((tier) => !listed.includes(tier))) return refused("Only tiers on the access list can be bought.", 400)
  const tiers = await listTiers(dbClient, app_uuid)
  if (!tiers.success) return tiers
  const pricing = await listPricing(dbClient, app_uuid)
  if (!pricing.success) return pricing

  const lines: CheckoutQuote["lines"] = []
  for (const tier of tiers.tiers.filter((row) => listed.includes(row.tier))) {
    const price = pricing.pricing.find((row) => row.tier === tier.tier)
    const quantity = tier.kind === "usage" ? 1 : (quantities[tier.tier] ?? Number.NaN)
    const problem = quantityProblem(tier, price, quantity, 1)
    if (!price || problem) return refused(problem ?? "No price.", 400)
    const cents = costOf(price.price_bands, quantity)
    lines.push({ tier: tier.tier, label: tier.label, priceId: price.provider_price_id, quantity, cents })
  }

  const trialDays = previous && previous.status !== "incomplete" ? null : input.app.app_default_trial_days
  if (trialDays) {
    const meters = await listMeters(dbClient, app_uuid)
    if (!meters.success) return meters
    if (meters.meters.some((meter) => meter.trial_allowance === null)) {
      return refused("This app is not ready to buy: its free trial has no limit on metered use yet.", 409)
    }
  }

  const { currency, billing_interval: interval } = pricing.pricing[0]!
  return { success: true, lines, cents: lines.reduce((sum, line) => sum + line.cents, 0), currency, interval, trialDays, status: 200 }
}

/** Starts a provider-hosted checkout. The subscription is stored later, by the webhook. */
export async function startSubscriptionCheckout(
  dbClient: DbClient,
  provider: BillingProvider,
  input: CheckoutInput & { customerId: string; successUrl: string; cancelUrl: string }
): Promise<Envelope<{ checkoutUrl: string; sessionId: string }>> {
  const quote = await quoteCheckout(dbClient, input)
  if (!quote.success) return quote
  let session: ProviderCheckoutSession
  try {
    session = await provider.createCheckoutSession({
      customerId: input.customerId,
      lines: quote.lines.map(({ priceId, quantity }) => ({ priceId, quantity })),
      trialDays: quote.trialDays,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
      metadata: { org_uuid: input.org_uuid, app_uuid: input.app.app_uuid },
    })
  } catch (error) {
    return providerError("startSubscriptionCheckout", error)
  }
  return { success: true, checkoutUrl: session.url, sessionId: session.id, status: 200 }
}

interface QuantityInput {
  org_uuid: string
  app_uuid: string
  tier: string
  quantity: number
  /** The lowest quantity allowed. */
  in_use: number
}

interface QuantityQuote {
  subscription: SubscriptionRow
  price: BillingPricingRow
  item: SubscriptionItemRow | undefined
  label: string
  /** The quantity accepted now. */
  previous: number
  /** What the quantity would cost each period, before tax, and what the accepted one costs now. */
  cents: number
  current_cents: number
  currency: string
  interval: "month" | "year"
}

/** Works out what paying for a quantity of a tier would cost, or why the organisation cannot. */
export async function quoteQuantity(dbClient: DbClient, input: QuantityInput): Promise<Envelope<QuantityQuote>> {
  const { org_uuid, app_uuid, quantity, in_use } = input
  const current = await getSubscriptionForApp(dbClient, org_uuid, app_uuid)
  if (!current.success) return current
  const subscription = current.subscription
  if (!subscription || !ENTITLED_STATUSES.includes(subscription.status)) {
    return refused("This organisation has no active subscription for that app.", 409)
  }
  const tiers = await listTiers(dbClient, app_uuid)
  if (!tiers.success) return tiers
  const tier = tiers.tiers.find((row) => row.tier === input.tier)
  if (!tier) return refused("Choose one of this app's tiers.", 400)
  const pricing = await listPricing(dbClient, app_uuid)
  if (!pricing.success) return pricing
  const price = pricing.pricing.find((row) => row.tier === tier.tier)
  const problem = quantityProblem(tier, price, quantity, in_use)
  if (!price || problem) return refused(problem ?? "No price.", 400)
  const items = await listSubscriptionItems(dbClient, subscription.subscription_uuid)
  if (!items.success) return items
  const item = items.items.find((row) => row.tier === tier.tier)

  const previous = item?.accepted_quantity ?? 0
  return {
    success: true,
    subscription,
    price,
    item,
    label: tier.label,
    previous,
    cents: costOf(price.price_bands, quantity),
    current_cents: costOrNull(price.price_bands, previous) ?? 0,
    currency: price.currency,
    interval: price.billing_interval,
    status: 200,
  }
}

/**
 * Changes the quantity of a tier an organisation pays for. The provider is
 * asked first, so nothing is accepted that it did not agree to bill.
 */
export async function acceptQuantity(
  dbClient: DbClient,
  provider: BillingProvider,
  input: QuantityInput
): Promise<Envelope<{ previous: number }>> {
  const quote = await quoteQuantity(dbClient, input)
  if (!quote.success) return quote
  const { subscription, price, item, previous } = quote
  const { tier, quantity } = input

  let updated: ProviderSubscription
  try {
    updated = await provider.setItemQuantity(subscription.provider_subscription_id, {
      itemId: item?.provider_item_id ?? null,
      priceId: price.provider_price_id,
      quantity,
      // A yearly plan's next invoice may be months away, so charge it now.
      prorationBehavior: price.billing_interval === "year" ? "always_invoice" : "create_prorations",
    })
  } catch (error) {
    return providerError("acceptQuantity", error)
  }

  try {
    const provider_item_id = item?.provider_item_id ?? updated.items.find((line) => line.price_id === price.provider_price_id)?.id
    // Without an item ID the webhook that follows stores the line instead.
    if (provider_item_id) await saveItem(dbClient, subscription.subscription_uuid, { tier, provider_item_id, quantity })
    return { success: true, previous, status: 200 }
  } catch (error) {
    return dbError("acceptQuantity", "The payment provider was updated, but the change could not be saved here yet.", error)
  }
}
