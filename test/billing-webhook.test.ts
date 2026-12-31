import { describe, it, expect, vi } from "vitest"
import { handleStripeWebhookEvent, type StripeEvent } from "../src/billing-webhook.js"
import { mapStripeSubscription } from "../src/billing-stripe.js"
import { FakeDb } from "./helpers/fake-db.js"

/** Delivers an event. The provider says the same as the event unless `current` is given. */
const deliver = (db: DbClient, ctx: null, event: StripeEvent, current?: Record<string, unknown> | Error) =>
  handleStripeWebhookEvent(db, ctx, event, {
    getSubscription: async () => {
      if (current instanceof Error) throw current
      return mapStripeSubscription(current ?? event.data?.object ?? {})
    },
  })

const PERIOD_START = 1_746_057_600 // 2025-05-01 unix
const PERIOD_END = 1_748_736_000

function subscriptionEvent(type: string, over: Record<string, unknown> = {}): StripeEvent {
  return {
    id: "evt_1",
    type,
    data: {
      object: {
        id: "sub_ext",
        status: "active",
        current_period_start: PERIOD_START,
        current_period_end: PERIOD_END,
        created: PERIOD_START,
        metadata: { org_uuid: "org-1", app_uuid: "app-1" },
        ...over,
      },
    },
  }
}

const meter = {
  metric: "gb",
  meter_type: "level",
  unit_cents: "10",
  block_size: null,
  block_cents: null,
  trial_allowance: null,
  created_day: "2025-01-01",
}
const endedSubscription = (status: string) => ({
  org_uuid: "org-1",
  app_uuid: "app-1",
  app_name: "Demo",
  provider_subscription_id: "sub_other",
  status,
  start_day: "2025-04-01",
  from_day: "2025-04-01",
  to_day: status === "canceled" ? "2025-04-11" : null,
})

describe("subscription events against the stored subscription", () => {
  const items = { data: [{ id: "si_1", price: { id: "price_pro" }, quantity: 12 }] }
  const dbWith = (stored?: { provider_subscription_id: string; status: string; created_at?: Date }) =>
    new FakeDb()
      .on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
      .on(/FROM subscriptions[\s\S]*FOR UPDATE/, {
        rows: stored ? [{ subscription_uuid: "s1", created_at: new Date((PERIOD_START - 60) * 1000), ...stored }] : [],
      })
      .on(/FROM subscriptions s JOIN apps/, { rows: stored ? [endedSubscription(stored.status)] : [] })
      .on(/FROM app_meters/, { rows: [meter] })
      .on(/FROM usage_charges/, { rows: [] })
      .on(/FROM app_budgets/, { rows: [] })
      .on(/FROM usage_rollups/, { rows: [{ day: "2025-04-01", quantity: "9", max: "9", last: "9" }] })
      .on(/INSERT INTO usage_charges/, { rowCount: 1 })
      .on(/SELECT currency FROM billing_pricing/, { rows: [{ currency: "usd" }] })
      .on(/INSERT INTO subscriptions/, { rowCount: 1 })
      .on(/FROM billing_pricing/, { rows: [{ tier: "pro", provider_price_id: "price_pro" }] })
      .on(/(INSERT INTO|DELETE FROM|UPDATE) subscription_items/, { rowCount: 1 })
      .on(/INSERT INTO audit_events/, { rowCount: 1 })
  const send = async (db: FakeDb, over = {}) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.updated", { items, ...over }))
    const logged = log.mock.calls.flat().map(String).join(" ")
    log.mockRestore()
    const wrote = db.calls.filter((c) => /INSERT INTO subscriptions/.test(c.text))
    const lines = db.calls.filter((c) => /INSERT INTO subscription_items/.test(c.text))
    return { result, logged, wrote, lines }
  }

  it("stores the lines of the stored subscription", async () => {
    const { wrote, lines } = await send(dbWith({ provider_subscription_id: "sub_ext", status: "active" }))
    expect(wrote[0]!.values[0]).toBe("s1")
    expect(lines[0]!.values).toEqual(["s1", "pro", "si_1", 12])
  })

  it("stores what the provider says now, not what a late event says", async () => {
    const db = dbWith({ provider_subscription_id: "sub_ext", status: "active" })
    const late = subscriptionEvent("customer.subscription.created", { items, status: "incomplete" })
    const current = { ...late.data!.object, status: "active", items: { data: [{ ...items.data[0], quantity: 13 }] } }
    expect(await deliver(db.client, null, late, current)).toEqual({ status: 200 })
    expect(db.calls.find((c) => /INSERT INTO subscriptions/.test(c.text))!.values).toContain("active")
    expect(db.calls.find((c) => /INSERT INTO subscription_items/.test(c.text))!.values).toEqual(["s1", "pro", "si_1", 13])
  })

  it("does not store an ended subscription as live when its end was delivered first", async () => {
    const db = dbWith()
    const late = subscriptionEvent("customer.subscription.updated", { items })
    await deliver(db.client, null, late, { ...late.data!.object, status: "canceled" })
    expect(db.calls.find((c) => /INSERT INTO subscriptions/.test(c.text))!.values).toContain("canceled")
  })

  it("stores nothing and asks for a retry when the provider cannot be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const db = dbWith({ provider_subscription_id: "sub_ext", status: "active" })
    const event = subscriptionEvent("customer.subscription.updated", { items })
    expect(await deliver(db.client, null, event, new Error("stripe down"))).toEqual({ status: 500 })
    expect(db.calls.some((c) => /INSERT INTO subscriptions/.test(c.text))).toBe(false)
    log.mockRestore()
  })

  it("stores a first subscription with its lines", async () => {
    const { wrote, lines } = await send(dbWith())
    expect(lines[0]!.values[0]).toBe(wrote[0]!.values[0])
  })

  it.each(["active", "past_due", "paused"])("ignores another subscription while a %s one exists, and logs both", async (status) => {
    const { result, logged, wrote, lines } = await send(dbWith({ provider_subscription_id: "sub_other", status }))
    expect(result).toEqual({ status: 200 })
    expect([...wrote, ...lines]).toEqual([])
    expect(logged).toContain("sub_ext")
    expect(logged).toContain("sub_other")
  })

  it.each(["canceled", "incomplete"])("replaces a %s subscription and its lines with a newer one", async (status) => {
    const db = dbWith({ provider_subscription_id: "sub_other", status })
    const { wrote, lines } = await send(db)
    expect(wrote).toHaveLength(1)
    expect(lines).toHaveLength(1)
    expect(db.calls.some((c) => /UPDATE subscription_items/.test(c.text))).toBe(true)
  })

  it("first works out what a replaced subscription owes for metered use", async () => {
    const db = dbWith({ provider_subscription_id: "sub_other", status: "canceled" })
    const { wrote } = await send(db)
    const charge = db.calls.findIndex((call) => /INSERT INTO usage_charges/.test(call.text))
    // 9 GB for 10 of April's 30 days.
    expect(db.calls[charge]!.values.slice(2, 7)).toEqual(["gb", "2025-04-01", "sub_other", "3", 30])
    expect(charge).toBeLessThan(db.calls.indexOf(wrote[0]!))
  })

  it("ignores a late event from a subscription older than the stored one", async () => {
    const created_at = new Date((PERIOD_START + 60) * 1000)
    expect((await send(dbWith({ provider_subscription_id: "sub_other", status: "canceled", created_at }))).wrote).toEqual([])
  })

  it("does not revive a cancelled subscription from a late event", async () => {
    expect((await send(dbWith({ provider_subscription_id: "sub_ext", status: "canceled" }))).wrote).toEqual([])
  })

  it("does not replace a closed subscription with one that is not paid for", async () => {
    const db = dbWith({ provider_subscription_id: "sub_other", status: "canceled" })
    expect((await send(db, { status: "incomplete" })).wrote).toEqual([])
  })
})

describe("handleStripeWebhookEvent", () => {
  it("returns 400 for a malformed event with no id/type", async () => {
    const db = new FakeDb()
    const result = await deliver(db.client, null, {
      data: { object: {} },
    })
    expect(result).toEqual({ status: 400 })
  })

  it("acks a replayed event without dispatching", async () => {
    const db = new FakeDb()
    // Dedup insert hits the unique constraint -> rowCount 0 -> already handled.
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 0 })
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.updated"))
    expect(result).toEqual({ status: 200 })
    // No subscription upsert should have been attempted.
    expect(db.calls.some((c) => /INSERT INTO subscriptions/.test(c.text))).toBe(false)
  })

  it("upserts a subscription and emits created on subscription.created", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/FROM (subscriptions|billing_pricing)/, { rows: [] })
    db.on(/INSERT INTO subscriptions/, { rows: [], rowCount: 1 })
    db.on(/UPDATE subscription_items/, { rowCount: 0 })
    db.on(/INSERT INTO audit_events/, { rows: [], rowCount: 1 })

    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.created"))
    expect(result).toEqual({ status: 200 })

    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[1]).toBe("billing.subscription.created")
    // target_org_uuid is the 9th column.
    expect(audit?.values[8]).toBe("org-1")
  })

  it("emits resumed on customer.subscription.resumed", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/FROM (subscriptions|billing_pricing)/, { rows: [] })
    db.on(/INSERT INTO subscriptions/, { rows: [], rowCount: 1 })
    db.on(/UPDATE subscription_items/, { rowCount: 0 })
    db.on(/INSERT INTO audit_events/, { rows: [], rowCount: 1 })

    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.resumed"))
    expect(result).toEqual({ status: 200 })
    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[1]).toBe("billing.subscription.resumed")
  })

  it("emits paused on customer.subscription.paused", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/FROM (subscriptions|billing_pricing)/, { rows: [] })
    db.on(/INSERT INTO subscriptions/, { rows: [], rowCount: 1 })
    db.on(/UPDATE subscription_items/, { rowCount: 0 })
    db.on(/INSERT INTO audit_events/, { rows: [], rowCount: 1 })

    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.paused", { status: "paused" }))
    expect(result).toEqual({ status: 200 })
    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[1]).toBe("billing.subscription.paused")
  })

  it("skips a subscription event missing org/app metadata", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.updated", { metadata: {} }))
    expect(result).toEqual({ status: 200 })
    expect(db.calls.some((c) => /INSERT INTO subscriptions/.test(c.text))).toBe(false)
  })

  it("records a paid invoice attributed via its subscription", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/SELECT subscription_uuid, org_uuid FROM subscriptions/, {
      rows: [{ subscription_uuid: "s-1", org_uuid: "org-1" }],
    })
    db.on(/INSERT INTO invoices/, { rows: [], rowCount: 1 })
    db.on(/INSERT INTO audit_events/, { rows: [], rowCount: 1 })

    const event: StripeEvent = {
      id: "evt_2",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_ext",
          status: "paid",
          total: 1000,
          currency: "usd",
          subscription: "sub_ext",
          period_start: PERIOD_START,
          period_end: PERIOD_END,
          hosted_invoice_url: "https://invoice.example/in_ext",
        },
      },
    }
    const result = await deliver(db.client, null, event)
    expect(result).toEqual({ status: 200 })

    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[1]).toBe("billing.invoice.paid")
  })

  it("attributes a subscription-less invoice via the customer fallback", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/SELECT org_uuid FROM billing_customers/, {
      rows: [{ org_uuid: "org-1" }],
    })
    db.on(/INSERT INTO invoices/, { rows: [], rowCount: 1 })
    db.on(/INSERT INTO audit_events/, { rows: [], rowCount: 1 })

    const event: StripeEvent = {
      id: "evt_4",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_oneoff",
          status: "paid",
          total: 5000,
          currency: "usd",
          customer: "cus_ext",
        },
      },
    }
    const result = await deliver(db.client, null, event)
    expect(result).toEqual({ status: 200 })
    // subscription_uuid (3rd insert column) should be null for a one-off.
    const insert = db.calls.find((c) => /INSERT INTO invoices/.test(c.text))
    expect(insert?.values[2]).toBeNull()
  })

  it("skips an invoice that resolves to no local subscription or customer", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/SELECT subscription_uuid, org_uuid FROM subscriptions/, { rows: [] })
    const event: StripeEvent = {
      id: "evt_3",
      type: "invoice.paid",
      data: { object: { id: "in_orphan", subscription: "sub_unknown" } },
    }
    const result = await deliver(db.client, null, event)
    expect(result).toEqual({ status: 200 })
    expect(db.calls.some((c) => /INSERT INTO invoices/.test(c.text))).toBe(false)
  })

  it("returns 500 when a dispatch query fails (so the provider retries)", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rows: [], rowCount: 1 })
    db.on(/FROM subscriptions/, { rows: [] })
    db.on(/INSERT INTO subscriptions/, new Error("boom"))
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.created"))
    expect(result).toEqual({ status: 500 })
  })

  it("marks a subscription canceled on customer.subscription.deleted", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
    db.on(/UPDATE subscriptions/, { rows: [{ org_uuid: "org-1", app_uuid: "app-1" }] })
    db.on(/INSERT INTO audit_events/, { rowCount: 1 })
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.deleted", { canceled_at: PERIOD_END }))
    expect(result).toEqual({ status: 200 })
    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[1]).toBe("billing.subscription.canceled")
    expect(audit?.values[8]).toBe("org-1")
  })

  it("falls back to metadata for the org when the cancel UPDATE matches no row", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
    db.on(/UPDATE subscriptions/, { rows: [] }) // no local row matched
    db.on(/INSERT INTO audit_events/, { rowCount: 1 })
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.deleted"))
    expect(result).toEqual({ status: 200 })
    const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
    expect(audit?.values[8]).toBe("org-1") // from metadata fallback
  })

  it("ignores a subscription.deleted event with no subscription id", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
    const result = await deliver(db.client, null, subscriptionEvent("customer.subscription.deleted", { id: undefined }))
    expect(result).toEqual({ status: 200 })
    expect(db.calls.some((c) => /UPDATE subscriptions/.test(c.text))).toBe(false)
  })

  it("records the invoice and emits the matching event for each invoice type", async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ["invoice.finalized", "billing.invoice.issued", {}],
      ["invoice.payment_succeeded", "billing.payment.succeeded", {}],
      ["invoice.payment_failed", "billing.payment.failed", {}],
      ["invoice.voided", "billing.invoice.voided", {}],
    ]
    for (const [type, expected, over] of cases) {
      const db = new FakeDb()
      db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
      db.on(/SELECT subscription_uuid, org_uuid FROM subscriptions/, { rows: [{ subscription_uuid: "s-1", org_uuid: "org-1" }] })
      db.on(/INSERT INTO invoices/, { rowCount: 1 })
      db.on(/INSERT INTO audit_events/, { rowCount: 1 })
      const event: StripeEvent = {
        id: `evt_${type}`,
        type,
        data: { object: { id: "in_ext", status: "open", total: 1000, currency: "usd", subscription: "sub_ext", ...over } },
      }
      const result = await deliver(db.client, null, event)
      expect(result, type).toEqual({ status: 200 })
      const audit = db.calls.find((c) => /INSERT INTO audit_events/.test(c.text))
      expect(audit?.values[1], type).toBe(expected)
    }
  })

  it("acks but does nothing for an unhandled event type", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
    const event: StripeEvent = { id: "evt_x", type: "customer.created", data: { object: { id: "cus_1" } } }
    const result = await deliver(db.client, null, event)
    expect(result).toEqual({ status: 200 })
    // Recorded for dedup, but no subscription/invoice writes.
    expect(db.calls.some((c) => /INSERT INTO (subscriptions|invoices)/.test(c.text))).toBe(false)
  })

  it("ignores an invoice event with no invoice id", async () => {
    const db = new FakeDb()
    db.on(/INSERT INTO billing_webhook_events/, { rowCount: 1 })
    const event: StripeEvent = { id: "evt_noid", type: "invoice.paid", data: { object: { subscription: "sub_ext" } } }
    const result = await deliver(db.client, null, event)
    expect(result).toEqual({ status: 200 })
    expect(db.calls.some((c) => /INSERT INTO invoices/.test(c.text))).toBe(false)
  })
})
