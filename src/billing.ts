// Billing domain module. Provider-agnostic entry points over the
// `billing_customers`, `subscriptions`, `invoices` and `billing_pricing`
// tables. Every function takes `dbClient` first and returns the canonical
// envelope — none throw.
//
// Split of responsibility:
//   - This module owns the DATABASE side: it reads/writes the local billing
//     rows and is the source of truth for entitlement state.
//   - A `BillingProvider` adapter (see `billing-stripe.ts`) owns the PAYMENT
//     RAIL: customer/subscription/checkout objects at Stripe. The adapter is
//     injected as a parameter so the provider is swappable and so tests can
//     pass a fake. Adapter methods THROW on failure; the domain functions here
//     catch and map to a `502` error envelope. The webhook handler
//     (`billing-webhook.ts`) is the layer that synchronises provider state
//     back into these rows.

import { isTierSubscribed, tierUse } from "./app-tiers.js"
import { costOf, type PriceBand } from "./pricing.js"
import { Rollback, runInTransaction } from "./utilities/transaction.js"

export const SUBSCRIPTION_STATUSES = ["trialing", "active", "past_due", "canceled", "paused", "incomplete"] as const
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number]

// Statuses under which an app counts as licensed. Payment-up-front, zero
// grace: only `active` and `trialing` are entitled. See `entitlements.ts`.
export const ENTITLED_STATUSES: readonly SubscriptionStatus[] = ["active", "trialing"]

/** Whether a subscription is over, or never started, so that another can take its place. */
export function isClosedSubscription(status: SubscriptionStatus): boolean {
  return status === "canceled" || status === "incomplete"
}

// --- Provider adapter interface -------------------------------------------

export interface ProviderCustomer {
  id: string
}

export interface ProviderSubscription {
  id: string
  status: SubscriptionStatus
  current_period_start: Date
  current_period_end: Date
  trial_end: Date | null
  cancel_at: Date | null
  /** When it was asked to end, or once it has ended, when that was. */
  canceled_at: Date | null
  /** When the provider created it, which tells an old subscription from its replacement. */
  created_at: Date | null
  items: { id: string; price_id: string; quantity: number }[]
}

/** An amount to bill once. The provider ignores a repeat with the same key. */
export interface ProviderCharge {
  amountCents: number
  currency: string
  description: string
  idempotencyKey: string
}

/** A price as the provider holds it. */
export interface ProviderPrice {
  currency: string
  /** Empty for a one-off price. */
  interval: string
  interval_count: number
  active: boolean
  /** Billed from usage reported to the provider, not from a quantity. */
  metered: boolean
  tiers_mode: "graduated" | "volume" | null
  /** Charged per group of units, so a band price is not the price of one. */
  packaged: boolean
  /** Empty when the price has no fixed amount. */
  bands: PriceBand[]
}

export interface ProviderCheckoutSession {
  id: string
  url: string
}

export type ProrationBehavior = "create_prorations" | "always_invoice" | "none"

/**
 * The payment-rail operations the billing domain needs. Implemented by a
 * concrete adapter (`createStripeProvider(env)`); methods throw on transport
 * or provider error and the domain layer maps that to an error envelope.
 */
export interface BillingProvider {
  /** Stored verbatim in the `provider` column (e.g. `"stripe"`). */
  readonly name: string

  createCustomer(input: {
    email: string | null
    name: string | null
    locale: string | null
    metadata?: Record<string, string>
    idempotencyKey?: string
  }): Promise<ProviderCustomer>

  /** Updates mutable fields on an existing provider customer (e.g. the email). */
  updateCustomer(providerCustomerId: string, input: { email: string | null }): Promise<void>

  /**
   * Sets the quantity of one line, adding the line when `itemId` is null. Throws
   * without changing the subscription when a payment it needs is declined.
   */
  setItemQuantity(
    providerSubscriptionId: string,
    input: { itemId: string | null; priceId: string; quantity: number; prorationBehavior: ProrationBehavior }
  ): Promise<ProviderSubscription>

  getSubscription(providerSubscriptionId: string): Promise<ProviderSubscription>

  /** Cancels at the end of the current period. */
  cancelSubscription(providerSubscriptionId: string): Promise<ProviderSubscription>

  createCheckoutSession(input: {
    customerId: string
    lines: { priceId: string; quantity: number }[]
    trialDays?: number | null
    successUrl: string
    cancelUrl: string
    metadata?: Record<string, string>
  }): Promise<ProviderCheckoutSession>

  /**
   * Creates a provider-hosted customer portal session for self-serve payment
   * method / billing management, returning the URL to redirect the user to.
   */
  createBillingPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>

  /** Reads a price, or null when the provider has no such price. */
  getPrice(priceId: string): Promise<ProviderPrice | null>

  /** Adds an amount to a subscription's next invoice. */
  createInvoiceItem(input: { customerId: string; subscriptionId: string } & ProviderCharge): Promise<{ id: string }>

  /**
   * Invoices amounts on their own, now. Nothing else the customer owes is
   * included. The subscription's payment method pays. Safe to repeat: the
   * customer is not charged until the last step.
   */
  createInvoice(input: {
    customerId: string
    subscriptionId: string
    idempotencyKey: string
    charges: ProviderCharge[]
  }): Promise<{ id: string; itemIds: string[] }>

  /**
   * Verifies a webhook payload against the signature header using the signing
   * secret. Returns a boolean only; the caller parses the (now-trusted) JSON.
   */
  verifyWebhookSignature(input: {
    payload: string
    signatureHeader: string | null
    signingSecret: string
    toleranceSeconds?: number
  }): Promise<boolean>
}

// --- Column lists ----------------------------------------------------------

const CUSTOMER_COLUMNS = "org_uuid, provider, provider_customer_id, default_payment_method_id, tax_id, billing_email, synced_email"

const SUBSCRIPTION_COLUMNS =
  "subscription_uuid, org_uuid, app_uuid, provider, provider_subscription_id, status, current_period_start, current_period_end, cancel_at, canceled_at, trial_end, created_at"

const INVOICE_COLUMNS =
  "invoice_uuid, org_uuid, subscription_uuid, provider, provider_invoice_id, status, amount_cents, currency, period_start, period_end, due_at, paid_at, hosted_invoice_url, created_at"

const PRICING_COLUMNS = "pricing_uuid, app_uuid, tier, price_cents, currency, billing_interval, provider_price_id, price_bands"

// The error-only envelope variant, assignable to any `Envelope<T>`.
type ErrorEnvelope = {
  error: true
  message: string
  details?: unknown
  status: number
}

/** Maps a thrown adapter error to the canonical 502 envelope. Only a declined card's reason is written for the customer to read. */
export function providerError(fn: string, error: unknown): ErrorEnvelope {
  console.error(`Error in ${fn} (provider):`, error)
  const declined = error instanceof Error && "type" in error && error.type === "card_error"
  return {
    error: true,
    message: declined ? error.message : "The payment provider could not complete the request.",
    details: error instanceof Error ? error.message : String(error),
    status: 502,
  }
}

// Read primitives shared by the row/list getters below. Each runs the SELECT and
// returns the success envelope keyed by the caller's domain field (`key`), so a
// getter collapses to a one-line delegate that still returns `{ customer }`,
// `{ subscription }`, `{ invoices }`, etc. `key` is a compile-time literal, never
// caller input. A DB error maps to the 500 envelope.

/** Single-row SELECT → `{ [key]: row | null }`. */
async function readRow<K extends string, T>(
  dbClient: DbClient,
  key: K,
  sql: string,
  params: unknown[],
  errorLabel: string,
  errorMessage: string
): Promise<Envelope<{ [P in K]: T | null }>> {
  try {
    const { rows } = await dbClient.query(sql, params)
    const data = { [key]: (rows[0] ?? null) as T | null } as { [P in K]: T | null }
    return { success: true, status: 200, ...data }
  } catch (error) {
    console.error(`Error in ${errorLabel}:`, error)
    return {
      error: true,
      message: errorMessage,
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/** List SELECT → `{ [key]: rows }`. */
async function readList<K extends string, T>(
  dbClient: DbClient,
  key: K,
  sql: string,
  params: unknown[],
  errorLabel: string,
  errorMessage: string
): Promise<Envelope<{ [P in K]: T[] }>> {
  try {
    const { rows } = await dbClient.query(sql, params)
    const data = { [key]: rows as T[] } as { [P in K]: T[] }
    return { success: true, status: 200, ...data }
  } catch (error) {
    console.error(`Error in ${errorLabel}:`, error)
    return {
      error: true,
      message: errorMessage,
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

// --- Pricing catalog -------------------------------------------------------

/**
 * All pricing rows for an app, cheapest interval first then tier name.
 */
export async function listPricing(dbClient: DbClient, app_uuid: string): Promise<Envelope<{ pricing: BillingPricingRow[] }>> {
  return readList<"pricing", BillingPricingRow>(
    dbClient,
    "pricing",
    `SELECT ${PRICING_COLUMNS} FROM billing_pricing
        WHERE app_uuid = $1 ORDER BY tier ASC`,
    [app_uuid],
    "listPricing",
    "Could not list pricing."
  )
}

/** The pricing row for a single `(app, tier)`, or null when none is defined. */
export async function getPricing(
  dbClient: DbClient,
  app_uuid: string,
  tier: string
): Promise<Envelope<{ pricing: BillingPricingRow | null }>> {
  return readRow<"pricing", BillingPricingRow>(
    dbClient,
    "pricing",
    `SELECT ${PRICING_COLUMNS} FROM billing_pricing
        WHERE app_uuid = $1 AND tier = $2 LIMIT 1`,
    [app_uuid, tier],
    "getPricing",
    "Could not read pricing."
  )
}

/** Why a provider price cannot be sold, as a message for the operator, or null when it can. */
function priceProblem(price: ProviderPrice | null): string | null {
  if (!price) return "Stripe has no price with that ID."
  if (!price.active) return "That Stripe price is archived."
  if (price.metered) return "That is a metered price. Set up metered charges on the app instead."
  if (!price.interval) return "That is a one-off price. Use a recurring one."
  if ((price.interval !== "month" && price.interval !== "year") || price.interval_count !== 1) {
    return "The price must be billed every month or every year."
  }
  if (price.tiers_mode === "volume") return "That price uses volume bands. Use graduated bands, where each band has its own rate."
  if (price.packaged) return "That price is charged per package of units. Use a price per unit."
  if (price.bands.length === 0) return "That price has no fixed amount."
  return null
}

/**
 * Creates or replaces the price of one of the app's tiers. Everything but the
 * ID is read from the provider, so what Puff shows is what is charged.
 */
export async function setPricing(
  dbClient: DbClient,
  provider: BillingProvider,
  app_uuid: string,
  input: { tier: string; provider_price_id: string }
): Promise<Envelope> {
  if (!/^price_\w+$/.test(input.provider_price_id)) {
    return { success: false, message: "The Stripe price ID must start with price_.", status: 400 }
  }
  let price: ProviderPrice | null
  try {
    price = await provider.getPrice(input.provider_price_id)
  } catch (error) {
    return providerError("setPricing", error)
  }
  const problem = priceProblem(price)
  if (!price || problem) return { success: false, message: problem ?? "Unknown price.", status: 400 }
  const { currency, interval, bands } = price
  try {
    return await runInTransaction(dbClient, async (): Promise<Envelope> => {
      const declared = await dbClient.query("SELECT 1 FROM app_tiers WHERE app_uuid = $1 AND tier = $2 LIMIT 1", [app_uuid, input.tier])
      if (declared.rows.length === 0) {
        throw new Rollback<Envelope>({ success: false, message: "Choose one of this app's tiers.", status: 400 })
      }
      const { rows } = await dbClient.query(
        "SELECT tier, currency, billing_interval, provider_price_id FROM billing_pricing WHERE app_uuid = $1",
        [app_uuid]
      )
      const prices = rows as Pick<BillingPricingRow, "tier" | "currency" | "billing_interval" | "provider_price_id">[]
      const others = prices.filter((row) => row.tier !== input.tier)
      if (others.some((row) => row.currency !== currency || row.billing_interval !== interval)) {
        const message = "All of an app's prices must use the same currency and billing interval."
        throw new Rollback<Envelope>({ success: false, message, status: 409 })
      }
      // Subscription lines are matched to tiers by price ID, so tiers cannot share one, and replacing one loses its lines.
      if (others.some((row) => row.provider_price_id === input.provider_price_id)) {
        const message = "Another tier already uses that Stripe price. Create a separate price for this tier."
        throw new Rollback<Envelope>({ success: false, message, status: 409 })
      }
      const replaced = prices.some((row) => row.tier === input.tier && row.provider_price_id !== input.provider_price_id)
      if (replaced && (await isTierSubscribed(dbClient, app_uuid, input.tier))) {
        const message = "A current subscription uses this tier's price, so it cannot be replaced. Add a new tier instead."
        throw new Rollback<Envelope>({ success: false, message, status: 409 })
      }
      await dbClient.query(
        `INSERT INTO billing_pricing (${PRICING_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (app_uuid, tier) DO UPDATE SET
           price_cents = excluded.price_cents,
           currency = excluded.currency,
           billing_interval = excluded.billing_interval,
           provider_price_id = excluded.provider_price_id,
           price_bands = excluded.price_bands`,
        // price_cents is the price of one unit, used to put tiers in order.
        [crypto.randomUUID(), app_uuid, input.tier, costOf(bands, 1), currency, interval, input.provider_price_id, JSON.stringify(bands)]
      )
      return { success: true, status: 200 }
    })
  } catch (error) {
    console.error("Error in setPricing:", error)
    return {
      error: true,
      message: "Could not save the price.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/** Removes a tier's price. Refused while an access list or a current subscription uses the tier. */
export async function removePricing(dbClient: DbClient, app_uuid: string, tier: string): Promise<Envelope> {
  try {
    return await runInTransaction(dbClient, async (): Promise<Envelope> => {
      const use = await tierUse(dbClient, app_uuid, tier)
      if (use) throw new Rollback<Envelope>({ success: false, message: use, status: 409 })
      const { rowCount } = await dbClient.query("DELETE FROM billing_pricing WHERE app_uuid = $1 AND tier = $2", [app_uuid, tier])
      if (!rowCount) throw new Rollback<Envelope>({ success: false, message: "Price not found.", status: 404 })
      return { success: true, status: 200 }
    })
  } catch (error) {
    console.error("Error in removePricing:", error)
    return {
      error: true,
      message: "Could not remove the price.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

// --- Customers -------------------------------------------------------------

/**
 * Resolves the org's billing-contact email from its membership, used when no
 * explicit `billing_customers.billing_email` override is set. Ranks members
 * who hold a verified primary email by role:
 *   1. billing only (the dedicated finance contact)
 *   2. billing + owner
 *   3. billing + admin
 *   4. any billing-role holder
 *   5. owner (final fallback, even without the billing role)
 * Tiebreak: earliest membership, then email. Returns null if nobody qualifies.
 * Members without a verified primary email are skipped so the result is always
 * a deliverable address.
 */
export async function resolveBillingEmail(dbClient: DbClient, org_uuid: string): Promise<Envelope<{ email: string | null }>> {
  try {
    const { rows } = await dbClient.query(
      `WITH member_roles AS (
         SELECT user_uuid, array_agg(role) AS roles, min(added_at) AS first_added
           FROM organisation_members
          WHERE org_uuid = $1
          GROUP BY user_uuid
       ),
       ranked AS (
         SELECT user_uuid, first_added,
           CASE
             WHEN 'billing' = ALL(roles) THEN 1
             WHEN 'billing' = ANY(roles) AND 'owner' = ANY(roles) THEN 2
             WHEN 'billing' = ANY(roles) AND 'admin' = ANY(roles) THEN 3
             WHEN 'billing' = ANY(roles) THEN 4
             WHEN 'owner' = ANY(roles) THEN 5
             ELSE NULL
           END AS tier
           FROM member_roles
       )
       SELECT e.email_address
         FROM ranked r
         JOIN emails e ON e.user_uuid = r.user_uuid
                      AND e.is_primary = TRUE AND e.is_verified = TRUE
        WHERE r.tier IS NOT NULL
        ORDER BY r.tier ASC, r.first_added ASC, e.email_address ASC
        LIMIT 1`,
      [org_uuid]
    )
    return { success: true, email: rows[0]?.email_address ?? null, status: 200 }
  } catch (error) {
    console.error("Error in resolveBillingEmail:", error)
    return {
      error: true,
      message: "Could not resolve billing email.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/** The billing-customer row for an org, or null if the org has none yet. */
export async function getCustomer(dbClient: DbClient, org_uuid: string): Promise<Envelope<{ customer: BillingCustomerRow | null }>> {
  return readRow<"customer", BillingCustomerRow>(
    dbClient,
    "customer",
    `SELECT ${CUSTOMER_COLUMNS} FROM billing_customers
        WHERE org_uuid = $1 LIMIT 1`,
    [org_uuid],
    "getCustomer",
    "Could not read billing customer."
  )
}

/**
 * Returns the org's billing customer, creating one at the provider (and the
 * local row) if it does not exist. Idempotent: a concurrent insert is resolved
 * by re-reading the winning row. A lost race can leave an orphaned provider
 * customer — logged for operator cleanup, never surfaced as an error.
 */
export async function ensureCustomer(
  dbClient: DbClient,
  provider: BillingProvider,
  input: {
    org_uuid: string
    org_name: string | null
    locale: string | null
  }
): Promise<Envelope<{ customer: BillingCustomerRow }>> {
  try {
    const existing = await getCustomer(dbClient, input.org_uuid)
    if (!existing.success) return existing
    if (existing.customer) {
      return { success: true, customer: existing.customer, status: 200 }
    }

    // No override exists before the row does, so the effective email is the
    // resolved billing-contact from membership.
    const resolved = await resolveBillingEmail(dbClient, input.org_uuid)
    if (!resolved.success) return resolved
    const effective = resolved.email

    let created: ProviderCustomer
    try {
      created = await provider.createCustomer({
        email: effective,
        name: input.org_name,
        locale: input.locale,
        metadata: { org_uuid: input.org_uuid },
        idempotencyKey: `customer:${input.org_uuid}`,
      })
    } catch (error) {
      return providerError("ensureCustomer", error)
    }

    const { rows } = await dbClient.query(
      `INSERT INTO billing_customers
         (org_uuid, provider, provider_customer_id, synced_email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_uuid) DO NOTHING
       RETURNING ${CUSTOMER_COLUMNS}`,
      [input.org_uuid, provider.name, created.id, effective]
    )
    if (rows.length > 0) {
      return { success: true, customer: rows[0], status: 201 }
    }

    // Lost a race: another request inserted first. Our provider customer is
    // now orphaned — log it and return the row that won.
    console.error(`ensureCustomer: race for org ${input.org_uuid}; orphaned provider customer ${created.id}.`)
    const winner = await getCustomer(dbClient, input.org_uuid)
    if (!winner.success) return winner
    if (!winner.customer) {
      return {
        error: true,
        message: "Could not load billing customer after insert.",
        status: 500,
      }
    }
    return { success: true, customer: winner.customer, status: 200 }
  } catch (error) {
    console.error("Error in ensureCustomer:", error)
    return {
      error: true,
      message: "Could not ensure billing customer.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Sets (or clears) the operator override for an org's billing email and syncs
 * the effective address to the provider. Pass `null`/empty to clear the
 * override and fall back to `resolveBillingEmail`. Requires an existing billing
 * customer. Pushes to the provider only when the effective email drifts from
 * `synced_email`.
 */
export async function setBillingEmailOverride(
  dbClient: DbClient,
  provider: BillingProvider,
  input: { org_uuid: string; email: string | null }
): Promise<Envelope<{ email: string | null }>> {
  try {
    const customerRes = await getCustomer(dbClient, input.org_uuid)
    if (!customerRes.success) return customerRes
    if (!customerRes.customer) {
      return {
        success: false,
        message: "This organisation has no billing set up yet.",
        status: 400,
      }
    }
    const customer = customerRes.customer
    const override = input.email && input.email.trim() ? input.email.trim() : null

    let effective: string | null = override
    if (!effective) {
      const resolved = await resolveBillingEmail(dbClient, input.org_uuid)
      if (!resolved.success) return resolved
      effective = resolved.email
    }

    await dbClient.query(`UPDATE billing_customers SET billing_email = $2 WHERE org_uuid = $1`, [input.org_uuid, override])

    if (effective !== customer.synced_email) {
      try {
        await provider.updateCustomer(customer.provider_customer_id, {
          email: effective,
        })
      } catch (error) {
        return providerError("setBillingEmailOverride", error)
      }
      await dbClient.query(`UPDATE billing_customers SET synced_email = $2 WHERE org_uuid = $1`, [input.org_uuid, effective])
    }

    return { success: true, email: effective, status: 200 }
  } catch (error) {
    console.error("Error in setBillingEmailOverride:", error)
    return {
      error: true,
      message: "Could not set billing email.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Reconciles every billing customer's provider email against the current
 * effective address (`billing_email` override ?? `resolveBillingEmail`),
 * pushing to the provider only on drift and recording the new `synced_email`.
 * Run hourly from `src/cron.ts`. A single customer's failure is logged and
 * skipped so the rest still reconcile. Returns the count actually updated.
 */
export async function reconcileBillingEmails(
  dbClient: DbClient,
  provider: BillingProvider,
  opts: { limit?: number } = {}
): Promise<Envelope<{ reconciled: number }>> {
  const limit = opts.limit ?? 1000
  try {
    const { rows } = await dbClient.query(
      `SELECT ${CUSTOMER_COLUMNS} FROM billing_customers
        ORDER BY org_uuid ASC LIMIT $1`,
      [limit]
    )
    let reconciled = 0
    for (const customer of rows as BillingCustomerRow[]) {
      let effective: string | null = customer.billing_email
      if (!effective) {
        const resolved = await resolveBillingEmail(dbClient, customer.org_uuid)
        if (!resolved.success) continue
        effective = resolved.email
      }
      if (effective === customer.synced_email) continue
      try {
        await provider.updateCustomer(customer.provider_customer_id, {
          email: effective,
        })
        await dbClient.query(`UPDATE billing_customers SET synced_email = $2 WHERE org_uuid = $1`, [customer.org_uuid, effective])
        reconciled++
      } catch (error) {
        console.error(`reconcileBillingEmails: failed for org ${customer.org_uuid}:`, error)
      }
    }
    return { success: true, reconciled, status: 200 }
  } catch (error) {
    console.error("Error in reconcileBillingEmails:", error)
    return {
      error: true,
      message: "Could not reconcile billing emails.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

// --- Subscriptions ---------------------------------------------------------

// The columns of a subscription `s` of app `a` for display, with its lines in words, e.g. `basic x 40, pro x 10`.
const LISTED_COLUMNS = `${SUBSCRIPTION_COLUMNS.split(", ")
  .map((column) => `s.${column}`)
  .join(", ")}, a.app_name,
  COALESCE((SELECT string_agg(i.tier || ' x ' || i.accepted_quantity::STRING, ', ' ORDER BY i.tier)
              FROM subscription_items i WHERE i.subscription_uuid = s.subscription_uuid AND i.accepted_quantity > 0), '') AS lines`

export type ListedSubscriptionRow = SubscriptionRow & { app_name: string; lines: string }

/** All subscriptions for an org, newest first. */
export async function listSubscriptions(
  dbClient: DbClient,
  org_uuid: string
): Promise<Envelope<{ subscriptions: ListedSubscriptionRow[] }>> {
  return readList<"subscriptions", ListedSubscriptionRow>(
    dbClient,
    "subscriptions",
    `SELECT ${LISTED_COLUMNS} FROM subscriptions s JOIN apps a ON a.app_uuid = s.app_uuid
        WHERE s.org_uuid = $1 ORDER BY s.created_at DESC`,
    [org_uuid],
    "listSubscriptions",
    "Could not list subscriptions."
  )
}

export type OperatorSubscriptionRow = ListedSubscriptionRow & { org_name: string }

/**
 * Operator view: every subscription across all orgs, newest first, with the
 * org and app names joined in for display. Paged. For the admin dashboard.
 */
export async function listAllSubscriptions(
  dbClient: DbClient,
  opts: { limit?: number; offset?: number } = {}
): Promise<Envelope<{ subscriptions: OperatorSubscriptionRow[] }>> {
  return readList<"subscriptions", OperatorSubscriptionRow>(
    dbClient,
    "subscriptions",
    `SELECT ${LISTED_COLUMNS}, o.org_name FROM subscriptions s
         JOIN organisations o ON o.org_uuid = s.org_uuid
         JOIN apps a ON a.app_uuid = s.app_uuid
        ORDER BY s.created_at DESC
        LIMIT $1 OFFSET $2`,
    [opts.limit ?? 200, opts.offset ?? 0],
    "listAllSubscriptions",
    "Could not list subscriptions."
  )
}

/** A single subscription by uuid, or null. */
export async function getSubscription(
  dbClient: DbClient,
  subscription_uuid: string
): Promise<Envelope<{ subscription: SubscriptionRow | null }>> {
  return readRow<"subscription", SubscriptionRow>(
    dbClient,
    "subscription",
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions
        WHERE subscription_uuid = $1 LIMIT 1`,
    [subscription_uuid],
    "getSubscription",
    "Could not read subscription."
  )
}

/**
 * The org's subscription for one app (there is at most one — UNIQUE on
 * `(org_uuid, app_uuid)`), or null. This is the row the access check reads.
 */
export async function getSubscriptionForApp(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string
): Promise<Envelope<{ subscription: SubscriptionRow | null }>> {
  return readRow<"subscription", SubscriptionRow>(
    dbClient,
    "subscription",
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions
        WHERE org_uuid = $1 AND app_uuid = $2 LIMIT 1`,
    [org_uuid, app_uuid],
    "getSubscriptionForApp",
    "Could not read subscription."
  )
}

/**
 * Cancels a subscription at the end of the period already paid for. It stays
 * active with `cancel_at` set until the webhook says it has ended.
 */
export async function cancelSubscription(
  dbClient: DbClient,
  provider: BillingProvider,
  input: { subscription_uuid: string }
): Promise<Envelope<{ subscription: SubscriptionRow }>> {
  try {
    const current = await getSubscription(dbClient, input.subscription_uuid)
    if (!current.success) return current
    if (!current.subscription) {
      return { success: false, message: "Subscription not found.", status: 404 }
    }
    const row = current.subscription

    let sub: ProviderSubscription
    try {
      sub = await provider.cancelSubscription(row.provider_subscription_id)
    } catch (error) {
      return providerError("cancelSubscription", error)
    }

    const { rows } = await dbClient.query(
      `UPDATE subscriptions
          SET status = $1, cancel_at = $2, canceled_at = $3
        WHERE subscription_uuid = $4
        RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [sub.status, sub.cancel_at, sub.canceled_at, input.subscription_uuid]
    )
    return { success: true, subscription: rows[0], status: 200 }
  } catch (error) {
    console.error("Error in cancelSubscription:", error)
    return {
      error: true,
      message: "Could not cancel subscription.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Returns a provider-hosted billing-portal URL for an org to manage its
 * payment methods and billing details. Requires an existing billing customer —
 * there is nothing to manage before the org has subscribed.
 */
export async function openBillingPortal(
  dbClient: DbClient,
  provider: BillingProvider,
  input: { org_uuid: string; returnUrl: string }
): Promise<Envelope<{ portalUrl: string }>> {
  try {
    const customer = await getCustomer(dbClient, input.org_uuid)
    if (!customer.success) return customer
    if (!customer.customer) {
      return {
        success: false,
        message: "This organisation has no billing set up yet.",
        status: 400,
      }
    }

    let session: { url: string }
    try {
      session = await provider.createBillingPortalSession({
        customerId: customer.customer.provider_customer_id,
        returnUrl: input.returnUrl,
      })
    } catch (error) {
      return providerError("openBillingPortal", error)
    }

    return { success: true, portalUrl: session.url, status: 200 }
    /* v8 ignore start -- defensive: the awaited getCustomer read catches
       internally and returns an envelope, and the only throwing call (the
       provider) has its own try/catch, so this outer catch cannot be reached
       in unit context. Kept as a belt-and-suspenders guard. */
  } catch (error) {
    console.error("Error in openBillingPortal:", error)
    return {
      error: true,
      message: "Could not open billing portal.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
    /* v8 ignore stop */
  }
}

// --- Invoices --------------------------------------------------------------

/** All invoices for an org, newest first. */
export async function listInvoices(dbClient: DbClient, org_uuid: string): Promise<Envelope<{ invoices: InvoiceRow[] }>> {
  return readList<"invoices", InvoiceRow>(
    dbClient,
    "invoices",
    `SELECT ${INVOICE_COLUMNS} FROM invoices
        WHERE org_uuid = $1 ORDER BY created_at DESC`,
    [org_uuid],
    "listInvoices",
    "Could not list invoices."
  )
}

/** A single invoice by uuid scoped to an org, or null. */
export async function getInvoice(
  dbClient: DbClient,
  org_uuid: string,
  invoice_uuid: string
): Promise<Envelope<{ invoice: InvoiceRow | null }>> {
  return readRow<"invoice", InvoiceRow>(
    dbClient,
    "invoice",
    `SELECT ${INVOICE_COLUMNS} FROM invoices
        WHERE org_uuid = $1 AND invoice_uuid = $2 LIMIT 1`,
    [org_uuid, invoice_uuid],
    "getInvoice",
    "Could not read invoice."
  )
}
