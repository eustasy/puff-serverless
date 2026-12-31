declare global {
  type DbClient = import("pg").Client

  // OAuth/OIDC signing-key bindings. Active material lives in the
  // `KV_OAUTH_KEYS` KV namespace so the rotation cron can write a fresh
  // keypair at runtime (Wrangler secrets are immutable to the running
  // Worker). The Wrangler-secret pair (`OAUTH_SIGNING_KEY_PRIVATE` /
  // `OAUTH_SIGNING_KEY_PREVIOUS_PUBLIC`) is the migration fallback —
  // `src/oauth-keys.ts` reads KV first and falls back to the env vars when
  // KV is empty (local dev, post-provision seed). After ≥ one successful
  // rotation in production the env-var path can be removed.
  //
  // `OPERATOR_USER_UUIDS` (comma- or whitespace-separated) gates the
  // `/api/admin/*` endpoints — see `functions/api/admin/`.
  // `OAUTH_KEY_ROTATION_INTERVAL_DAYS` (default 7) bounds the minimum age
  // before the daily cron rotates again — see `src/oauth-keys-rotation.ts`.
  //
  // Declared here so the codebase typechecks regardless of whether the
  // bindings exist in the current Wrangler deployment.
  interface Env {
    KV_OAUTH_KEYS?: KVNamespace
    OAUTH_SIGNING_KEY_PRIVATE?: string
    OAUTH_SIGNING_KEY_PREVIOUS_PUBLIC?: string
    OAUTH_KEY_ROTATION_INTERVAL_DAYS?: string
    OPERATOR_USER_UUIDS?: string
    // Billing. Both are Wrangler secrets, declared optional so the
    // codebase typechecks whether or not the binding is present in a given
    // deployment (e.g. local dev without billing configured).
    STRIPE_SECRET_KEY?: string
    STRIPE_WEBHOOK_SIGNING_SECRET?: string
  }

  interface RequestData extends Record<string, unknown> {
    dbClient?: DbClient
    user_uuid?: string
    // Set by the organisation / team `_middleware.ts` for the matching route
    // depth: the caller's roles in the `[org_uuid]` / `[team_uuid]` of the path.
    orgRoles?: string[]
    teamRoles?: string[]
    // Set by `apps/[app_uuid]/_middleware.ts`: the resolved app row for the
    // entitlement endpoints under that tree.
    app?: AppRow
  }

  type Handler<P extends string = string> = PagesFunction<Env, P, RequestData>

  // Canonical return shape for src/* helpers. Three discriminated variants:
  //   { success: true, status, ...T }              -- ran successfully
  //   { success: false, message, status }          -- validation / business-rule failure
  //   { error: true, message, details?, status }   -- DB / system error
  //
  // The `error?: undefined` / `success?: undefined` markers let callers
  // narrow with `if (result.error)` and `if (result.success)` patterns
  // without needing `"error" in result` checks.
  type Envelope<T = {}> =
    | ({ success: true; error?: never; status: number } & T)
    | { success: false; error?: never; message: string; status: number }
    | {
        success?: never
        error: true
        message: string
        details?: unknown
        status: number
      }

  // Variant used by the src/tokens.ts helpers: same shape as Envelope, without a `status` field.
  type TokenEnvelope<T = {}> =
    | ({ success: true; error?: never } & T)
    | {
        success?: never
        error: true
        message: string
        details?: unknown
      }

  // DB row shapes — source of truth: sql/*.sql schema files.

  interface UserRow {
    user_uuid: string
    user_name: string
    user_created_at: Date
    user_last_login: Date | null
  }

  interface EmailRow {
    user_uuid: string
    email_address: string
    is_primary: boolean
    is_verified: boolean
    verified_at: Date | null
  }

  interface TwoFactorRow {
    user_uuid: string
    secret_type: string
    secret_value: string
    secret_name: string | null
    is_enabled: boolean
    secret_created_at: Date
    secret_last_used: Date | null
  }

  interface SessionRow {
    session_id: string
    created_at: Date
    expires_at: Date
    is_active: boolean
    user_agent: string | null
    ip_address: string | null
    ip_country: string | null
  }

  interface TokenRow {
    user_uuid: string
    email_address: string | null
    token_type: string
    expires_at: Date
    is_used: boolean
  }

  interface PasswordSecretRow {
    secret_value: string
    secret_type: string
  }

  interface PasskeyRow {
    passkey_uuid: string
    user_uuid: string
    credential_id: string
    public_key: string
    counter: number
    transports: string[] | null
    passkey_name: string | null
    created_at: Date
    last_used_at: Date | null
    is_enabled: boolean
  }

  // Shared columns for every *_key_values table.
  interface KeyValueRowCommon {
    kv_key: string
    kv_value: string
    owner_user_uuid: string | null
    owner_org_uuid: string | null
    owner_app_uuid: string | null
    owner_id: string
    created_at: Date
    updated_at: Date
  }

  interface UserKeyValueRow extends KeyValueRowCommon {
    user_uuid: string
  }

  interface TeamKeyValueRow extends KeyValueRowCommon {
    team_uuid: string
  }

  interface OrganisationKeyValueRow extends KeyValueRowCommon {
    org_uuid: string
  }

  interface OrgRoleKeyValueRow extends KeyValueRowCommon {
    org_uuid: string
    role: string
  }

  interface TeamRoleKeyValueRow extends KeyValueRowCommon {
    team_uuid: string
    role: string
  }

  interface AppKeyValueRow extends KeyValueRowCommon {
    app_uuid: string
  }

  interface OrganisationRow {
    org_uuid: string
    org_name: string
    org_active: boolean
    org_locale: string | null
    org_created_at: Date
    org_created_by: string | null
  }

  interface TeamRow {
    team_uuid: string
    org_uuid: string
    team_name: string
    team_created_at: Date
  }

  interface OrganisationMemberRow {
    org_uuid: string
    user_uuid: string
    role: string
    added_at: Date
    added_by: string | null
  }

  interface TeamMemberRow {
    team_uuid: string
    user_uuid: string
    role: string
    added_at: Date
    added_by: string | null
  }

  interface OrganisationInvitationRow {
    invitation_token: string
    org_uuid: string
    email_address: string
    roles: string[]
    invited_by: string | null
    created_at: Date
    expires_at: Date
    is_used: boolean
  }

  interface AppRow {
    app_uuid: string
    app_name: string
    client_id: string
    redirect_uris: string[]
    app_active: boolean
    /** Open to anyone, with no organisation or subscription needed. */
    app_free: boolean
    // Default trial length (days) applied when an org first subscribes to a
    // billed app. NULL = no trial. Read by the subscribe flow.
    app_default_trial_days: number | null
    app_created_at: Date
  }

  // `default_pool` is set only for floating tiers.
  interface AppTierRow {
    app_uuid: string
    tier: string
    label: string
    kind: "seat" | "floating" | "usage"
    default_pool: number | null
  }

  // Exactly one of `group_name`, `team_uuid` and `user_uuid` is set.
  interface AppAssignmentRow {
    app_assignment_uuid: string
    org_uuid: string
    app_uuid: string
    tier: string
    group_name: "everyone" | "owner" | "admin" | "member" | "billing" | "guest" | null
    team_uuid: string | null
    user_uuid: string | null
    grantee_id: string
    added_by: string | null
    added_at: Date
  }

  // `secret_value` is deliberately absent: only src/app-secrets.ts reads it.
  interface AppSecretRow {
    app_secret_uuid: string
    app_uuid: string
    secret_name: string
    secret_created_at: Date
    secret_last_used: Date | null
    secret_expires_at: Date | null
  }

  interface OAuthGrantRow {
    grant_value: string
    grant_type: "authorization_code" | "refresh_token"
    user_uuid: string
    app_uuid: string
    org_uuid: string | null
    scopes: string[]
    redirect_uri: string | null
    code_challenge: string | null
    code_challenge_method: string | null
    nonce: string | null
    parent_grant_value: string | null
    expires_at: Date
    created_at: Date
    is_used: boolean
  }

  interface AppFloatingSessionRow {
    app_uuid: string
    org_uuid: string
    user_uuid: string
    heartbeat_at: Date
    expires_at: Date
    created_at: Date
  }

  interface ExternalIdentityRow {
    user_uuid: string
    provider: string
    provider_user_id: string
    email: string | null
    display_name: string | null
    linked_at: Date
    last_used_at: Date | null
  }

  interface FederatedSignupTokenRow {
    token_value: string
    provider: string
    provider_user_id: string
    email: string | null
    email_verified: boolean
    display_name: string | null
    expires_at: Date
    created_at: Date
    is_used: boolean
  }

  interface OAuthConsentRow {
    user_uuid: string
    app_uuid: string
    scopes: string[]
    granted_at: Date
  }

  // Billing — source of truth: sql/billing_*.sql, sql/subscriptions.sql,
  // sql/invoices.sql, sql/usage_*.sql. `pg` decodes DECIMAL as a string and INT
  // as a number, hence `quantity: string` but `amount_cents: number`.

  interface BillingCustomerRow {
    org_uuid: string
    provider: string
    provider_customer_id: string
    default_payment_method_id: string | null
    tax_id: string | null
    // Operator-set override for the billing contact email.
    billing_email: string | null
    // Last effective email pushed to the provider — for cheap drift detection
    // by the hourly reconcile. `effective = billing_email ?? resolveBillingEmail`.
    synced_email: string | null
  }

  interface SubscriptionRow {
    subscription_uuid: string
    org_uuid: string
    app_uuid: string
    provider: string
    provider_subscription_id: string
    status: "trialing" | "active" | "past_due" | "canceled" | "paused" | "incomplete"
    current_period_start: Date
    current_period_end: Date
    cancel_at: Date | null
    canceled_at: Date | null
    trial_end: Date | null
    created_at: Date
  }

  // One line of a subscription. `accepted_quantity` is what the provider bills;
  // `warned_*` record the last under-licensed email.
  interface SubscriptionItemRow {
    subscription_uuid: string
    tier: string
    /** Null until the provider has a line for the tier, with nothing accepted. */
    provider_item_id: string | null
    accepted_quantity: number
    warned_at: Date | null
    warned_over: number
  }

  interface InvoiceRow {
    invoice_uuid: string
    org_uuid: string
    subscription_uuid: string | null
    provider: string
    provider_invoice_id: string
    status: "draft" | "open" | "paid" | "void" | "uncollectible"
    amount_cents: number
    currency: string
    period_start: Date
    period_end: Date
    due_at: Date | null
    paid_at: Date | null
    hosted_invoice_url: string | null
    created_at: Date
  }

  interface BillingPricingRow {
    pricing_uuid: string
    app_uuid: string
    tier: string
    price_cents: number
    currency: string
    billing_interval: "month" | "year"
    provider_price_id: string
    // Read from the provider, never typed in. See src/pricing.ts.
    price_bands: { up_to: number | null; unit_cents: string; flat_cents: string }[]
  }

  interface AppMeterRow {
    app_uuid: string
    metric: string
    label: string
    unit: string
    /** `total` adds up a month's reports; `level` averages each day's highest. */
    meter_type: "total" | "level"
    unit_cents: string
    block_size: string | null
    block_cents: number | null
    /** How much a free trial may use, or null when none is set. */
    trial_allowance: string | null
    /** `YYYY-MM-DD`. Nothing before this day is charged for. */
    created_day: string
  }

  interface AppBudgetRow {
    /** The first month it applies to, as `YYYY-MM-01`. */
    budget_month: string
    warn_cents: number | null
    limit_cents: number | null
  }

  interface UsageEventRow {
    event_uuid: string
    app_uuid: string
    org_uuid: string
    user_uuid: string | null
    metric: string
    quantity: string
    occurred_at: Date
    received_at: Date
    idempotency_key: string
  }

  interface UsageRollupRow {
    app_uuid: string
    org_uuid: string
    metric: string
    day: Date
    quantity: string
    /** The highest single report that day. */
    max_quantity: string
  }

  interface AuditEventRow {
    event_uuid: string
    event_type: string
    event_severity: "debug" | "info" | "notice" | "warning" | "alert" | "critical"
    event_outcome: "success" | "failure" | "attempt"
    actor_user_uuid: string | null
    actor_ip: string | null
    actor_user_agent: string | null
    target_user_uuid: string | null
    target_org_uuid: string | null
    target_team_uuid: string | null
    target_app_uuid: string | null
    target_label: string | null
    event_metadata: string | null
    created_at: Date
  }
}

export {}
