// Stripe adapter for the billing domain. Implements `BillingProvider`
// from `billing.ts` against the Stripe REST API using the native `fetch`
// (same rationale as `mailer.ts`: a plain HTTPS client bundles cleanly for
// Workers with no Node-oriented SDK dependency). Configuration:
//   STRIPE_SECRET_KEY               (secret) — API key, sent as a Bearer token.
//   STRIPE_WEBHOOK_SIGNING_SECRET   (secret) — used by the webhook verifier.
//
// Adapter methods THROW on error (transport failure or a non-2xx response);
// the domain layer in `billing.ts` catches and maps to an error envelope. This
// keeps the provider interface returning plain DTOs and makes a fake provider
// trivial to write in tests.

import type {
  BillingProvider,
  ProviderCharge,
  ProviderCheckoutSession,
  ProviderCustomer,
  ProviderPrice,
  ProviderSubscription,
  SubscriptionStatus,
} from "./billing.js"

const STRIPE_API_BASE = "https://api.stripe.com"
// Pin the API version so response shapes are stable across Stripe upgrades.
const STRIPE_API_VERSION = "2024-06-20"
const REQUEST_TIMEOUT_MS = 15000

export class StripeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly type?: string
  ) {
    super(message)
    this.name = "StripeError"
  }
}

// Flattens an object into Stripe's bracketed form-encoding, e.g.
// { items: [{ price: "p" }], metadata: { a: "b" } } ->
// items[0][price]=p&metadata[a]=b. null/undefined values are dropped.
// Exported for unit testing the encoding.
export function encodeForm(data: Record<string, unknown>): string {
  const params = new URLSearchParams()
  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return
    if (Array.isArray(value)) {
      value.forEach((item, index) => add(`${key}[${index}]`, item))
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        add(`${key}[${k}]`, v)
      }
    } else {
      params.append(key, String(value))
    }
  }
  for (const [k, v] of Object.entries(data)) add(k, v)
  return params.toString()
}

async function stripeRequest(
  secret: string,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  idempotencyKey?: string
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${secret}`,
    "Stripe-Version": STRIPE_API_VERSION,
  }
  let encoded: string | undefined
  if (body && method !== "GET") {
    headers["Content-Type"] = "application/x-www-form-urlencoded"
    encoded = encodeForm(body)
  }
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey

  // body is attached only when set, so a GET never carries one. Passing
  // `body: undefined` is harmless at runtime but oxlint cannot prove `method`
  // is not "GET" at the call site.
  const init: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }
  if (encoded !== undefined) init.body = encoded

  const response = await fetch(`${STRIPE_API_BASE}${path}`, init)

  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const err = (json.error ?? {}) as { message?: string; type?: string }
    throw new StripeError(err.message ?? `Stripe HTTP ${response.status}`, response.status, err.type)
  }
  return json
}

// Stripe subscription statuses -> our constrained set. `unpaid` is treated as
// past_due (still recoverable); `incomplete_expired` collapses to incomplete.
function mapStatus(stripeStatus: unknown): SubscriptionStatus {
  switch (stripeStatus) {
    case "trialing":
    case "active":
    case "past_due":
    case "canceled":
    case "paused":
    case "incomplete":
      return stripeStatus
    case "unpaid":
      return "past_due"
    case "incomplete_expired":
      return "incomplete"
    default:
      return "incomplete"
  }
}

function unixToDate(value: unknown): Date | null {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000) : null
}

// Maps a raw Stripe Subscription object to our normalised shape. Exported so
// the webhook handler can reuse the same field mapping.
export function mapStripeSubscription(raw: Record<string, unknown>): ProviderSubscription {
  const items = raw.items as { data?: { id: string; price: { id: string }; quantity?: number }[] } | undefined
  return {
    id: String(raw.id),
    status: mapStatus(raw.status),
    current_period_start: unixToDate(raw.current_period_start) ?? new Date(0),
    current_period_end: unixToDate(raw.current_period_end) ?? new Date(0),
    trial_end: unixToDate(raw.trial_end),
    cancel_at: unixToDate(raw.cancel_at),
    // Stripe sets `canceled_at` when cancelling is requested, which may be long before the end.
    canceled_at: unixToDate(raw.ended_at) ?? unixToDate(raw.canceled_at),
    created_at: unixToDate(raw.created),
    items: (items?.data ?? []).map((item) => ({ id: item.id, price_id: item.price.id, quantity: item.quantity ?? 1 })),
  }
}

interface StripePrice {
  active: boolean
  currency: string
  recurring: { interval: string; interval_count: number; usage_type: string } | null
  tiers_mode?: "graduated" | "volume" | null
  tiers?: { up_to: number | null; unit_amount_decimal: string | null; flat_amount_decimal: string | null }[]
  transform_quantity?: unknown
  unit_amount_decimal: string | null
}

function mapStripePrice(price: StripePrice): ProviderPrice {
  const flat = price.unit_amount_decimal ? [{ up_to: null, unit_cents: price.unit_amount_decimal, flat_cents: "0" }] : []
  return {
    currency: price.currency,
    interval: price.recurring?.interval ?? "",
    interval_count: price.recurring?.interval_count ?? 0,
    active: price.active,
    metered: price.recurring?.usage_type === "metered",
    tiers_mode: price.tiers_mode ?? null,
    packaged: Boolean(price.transform_quantity),
    bands: price.tiers_mode
      ? (price.tiers ?? []).map((band) => ({
          up_to: band.up_to,
          unit_cents: band.unit_amount_decimal ?? "0",
          flat_cents: band.flat_amount_decimal ?? "0",
        }))
      : flat,
  }
}

// --- Webhook signature verification ---------------------------------------

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

// Constant-time comparison of two equal-purpose hex strings.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

/**
 * Verifies a Stripe webhook signature header of the form
 * `t=<unix>,v1=<hex>[,v1=<hex>...]`. Recomputes HMAC-SHA256 over
 * `${t}.${payload}` with the signing secret and compares (constant-time)
 * against each provided `v1`, rejecting if the timestamp is outside tolerance.
 */
export async function verifyStripeSignature(input: {
  payload: string
  signatureHeader: string | null
  signingSecret: string
  toleranceSeconds?: number
}): Promise<boolean> {
  const { payload, signatureHeader, signingSecret } = input
  const tolerance = input.toleranceSeconds ?? 300
  if (!signatureHeader || !signingSecret) return false

  let timestamp: string | null = null
  const signatures: string[] = []
  for (const part of signatureHeader.split(",")) {
    const eq = part.indexOf("=")
    if (eq < 0) continue
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key === "t") timestamp = value
    else if (key === "v1") signatures.push(value)
  }
  if (!timestamp || signatures.length === 0) return false

  const ts = Number.parseInt(timestamp, 10)
  if (!Number.isFinite(ts)) return false
  if (Math.abs(Date.now() / 1000 - ts) > tolerance) return false

  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`))
  const expected = bufferToHex(signed)
  return signatures.some((sig) => timingSafeEqual(expected, sig))
}

/**
 * Builds a `BillingProvider` backed by Stripe. Throws if the secret key is not
 * configured, so the caller fails fast rather than making unauthenticated
 * requests.
 */
export function createStripeProvider(env: Env): BillingProvider {
  const secret = env.STRIPE_SECRET_KEY
  if (!secret) {
    throw new StripeError("STRIPE_SECRET_KEY is not configured.", 500)
  }
  const signingSecret = env.STRIPE_WEBHOOK_SIGNING_SECRET ?? ""

  const readSubscription = (id: string) => stripeRequest(secret, "GET", `/v1/subscriptions/${encodeURIComponent(id)}`)

  const addInvoiceItem = async (target: Record<string, string>, charge: ProviderCharge): Promise<{ id: string }> => {
    const body = { ...target, amount: charge.amountCents, currency: charge.currency, description: charge.description }
    const raw = await stripeRequest(secret, "POST", "/v1/invoiceitems", body, charge.idempotencyKey)
    return { id: String(raw.id) }
  }

  return {
    name: "stripe",

    async createCustomer(input): Promise<ProviderCustomer> {
      const body: Record<string, unknown> = { metadata: input.metadata }
      if (input.email) body.email = input.email
      if (input.name) body.name = input.name
      if (input.locale) body.preferred_locales = [input.locale]
      const raw = await stripeRequest(secret, "POST", "/v1/customers", body, input.idempotencyKey)
      return { id: String(raw.id) }
    },

    async updateCustomer(providerCustomerId, input): Promise<void> {
      // Stripe clears the email when sent empty; send a space-collapsed value
      // or empty string explicitly so a cleared override propagates.
      await stripeRequest(secret, "POST", `/v1/customers/${encodeURIComponent(providerCustomerId)}`, { email: input.email ?? "" })
    },

    async setItemQuantity(providerSubscriptionId, input): Promise<ProviderSubscription> {
      const line = input.itemId ? { id: input.itemId } : { price: input.priceId }
      const raw = await stripeRequest(secret, "POST", `/v1/subscriptions/${encodeURIComponent(providerSubscriptionId)}`, {
        items: [{ ...line, quantity: input.quantity }],
        proration_behavior: input.prorationBehavior,
        // A declined charge then fails this request instead of putting the subscription into arrears.
        payment_behavior: "error_if_incomplete",
      })
      return mapStripeSubscription(raw)
    },

    async getSubscription(providerSubscriptionId): Promise<ProviderSubscription> {
      return mapStripeSubscription(await readSubscription(providerSubscriptionId))
    },

    async cancelSubscription(providerSubscriptionId): Promise<ProviderSubscription> {
      const path = `/v1/subscriptions/${encodeURIComponent(providerSubscriptionId)}`
      return mapStripeSubscription(await stripeRequest(secret, "POST", path, { cancel_at_period_end: true }))
    },

    async createCheckoutSession(input): Promise<ProviderCheckoutSession> {
      // Mirror the metadata onto `subscription_data` so the subscription
      // object created by checkout carries org_uuid/app_uuid — the
      // webhook reads it from the subscription, not the checkout session.
      const subscriptionData: Record<string, unknown> = {
        metadata: input.metadata,
      }
      if (input.trialDays && input.trialDays > 0) {
        subscriptionData.trial_period_days = input.trialDays
      }
      const body: Record<string, unknown> = {
        mode: "subscription",
        customer: input.customerId,
        line_items: input.lines.map((line) => ({ price: line.priceId, quantity: line.quantity })),
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        metadata: input.metadata,
        subscription_data: subscriptionData,
      }
      const raw = await stripeRequest(secret, "POST", "/v1/checkout/sessions", body)
      return { id: String(raw.id), url: String(raw.url) }
    },

    async createBillingPortalSession(input): Promise<{ url: string }> {
      const raw = await stripeRequest(secret, "POST", "/v1/billing_portal/sessions", {
        customer: input.customerId,
        return_url: input.returnUrl,
      })
      return { url: String(raw.url) }
    },

    async getPrice(priceId): Promise<ProviderPrice | null> {
      try {
        const raw = await stripeRequest(secret, "GET", `/v1/prices/${encodeURIComponent(priceId)}?expand[]=tiers`)
        return mapStripePrice(raw as unknown as StripePrice)
      } catch (error) {
        if (error instanceof StripeError && error.status === 404) return null
        throw error
      }
    },

    async createInvoiceItem(input): Promise<{ id: string }> {
      return await addInvoiceItem({ customer: input.customerId, subscription: input.subscriptionId }, input)
    },

    async createInvoice(input): Promise<{ id: string; itemIds: string[] }> {
      // Checkout saves the card on the subscription. An invoice of its own would only try the customer's default.
      const { default_payment_method } = await readSubscription(input.subscriptionId)
      // Each charge names the draft, so nothing depends on which pending items Stripe would pick up.
      const draft = await stripeRequest(
        secret,
        "POST",
        "/v1/invoices",
        {
          customer: input.customerId,
          currency: input.charges[0]?.currency,
          default_payment_method,
          auto_advance: false,
          pending_invoice_items_behavior: "exclude",
        },
        input.idempotencyKey
      )
      const id = String(draft.id)
      const itemIds: string[] = []
      for (const charge of input.charges) {
        itemIds.push((await addInvoiceItem({ customer: input.customerId, invoice: id }, charge)).id)
      }
      const path = `/v1/invoices/${encodeURIComponent(id)}/finalize`
      await stripeRequest(secret, "POST", path, { auto_advance: true }, `${input.idempotencyKey}:finalize`)
      return { id, itemIds }
    },

    verifyWebhookSignature(input) {
      return verifyStripeSignature({
        ...input,
        signingSecret: input.signingSecret || signingSecret,
      })
    },
  }
}
