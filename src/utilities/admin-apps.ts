// Shared pieces of the operator app-management endpoints
// (functions/api/admin/apps/): form parsing, app lookup, auditing, and the
// HTML fragments more than one of them renders.

import { type AppDetails, LICENSING_MODES, isAppLicensingMode, readAppForOperator } from "../apps.js"
import type { TierKind } from "../app-tiers.js"
import { emitFromContext } from "../hooks/dispatch.js"
import type { EventType } from "../hooks/events.js"
import type { EmitContext } from "../hooks/types.js"
import { parseRedirectUris, parseTrialDays } from "./app-validation.js"
import { escapeHtml } from "./escape.js"
import { htmlResponse, resultNegative } from "./responses.js"
import { validateDisplayName } from "./validation.js"

const MAX_APP_NAME_LENGTH = 100

/** How each kind of tier is described to people. */
export const TIER_KIND_LABELS: Record<TierKind, string> = { seat: "Named seats", floating: "Floating", usage: "Fixed price" }

/** Reads the form body, or returns the 400 fragment to send back. */
export async function readForm(request: Request): Promise<FormData | Response> {
  try {
    return await request.formData()
  } catch {
    return resultNegative("Invalid request format. Expected form data.", 400)
  }
}

/** A form field as a trimmed string; missing fields are empty. */
export function field(form: FormData, name: string): string {
  return String(form.get(name) ?? "").trim()
}

/** Resolves the `[app_uuid]` path segment, including disabled apps, or returns the error fragment. */
export async function loadApp(context: { data: RequestData; params: Record<string, string | string[]> }): Promise<AppRow | Response> {
  const result = await readAppForOperator(context.data.dbClient!, String(context.params["app_uuid"]))
  return result.success ? result.app : resultNegative(result.message, result.status)
}

/** Validates the editable app settings from a submitted form. */
export function parseAppDetails(form: FormData): AppDetails | { error: string } {
  const app_name = field(form, "name")
  const invalidName = validateDisplayName(app_name, "An app name is required.", MAX_APP_NAME_LENGTH)
  if (invalidName) return { error: invalidName }
  const redirects = parseRedirectUris(field(form, "redirect_uris"))
  if ("error" in redirects) return redirects
  const app_licensing_mode = field(form, "licensing_mode")
  if (!isAppLicensingMode(app_licensing_mode)) return { error: "Choose a licensing mode." }
  const trial = parseTrialDays(field(form, "trial_days"))
  if ("error" in trial) return trial
  return { app_name, redirect_uris: redirects.uris, app_licensing_mode, app_default_trial_days: trial.days }
}

/** Records an operator's change to an app. Never pass a secret or its hash in `metadata`. */
export async function auditApp(
  context: EmitContext,
  event_type: EventType,
  app: { app_uuid: string; app_name: string },
  metadata?: Record<string, unknown>
): Promise<void> {
  await emitFromContext(context, {
    event_type,
    target_app_uuid: app.app_uuid,
    target_label: app.app_name,
    ...(metadata ? { event_metadata: metadata } : {}),
  })
}

/**
 * Records that a secret was issued. Unlike {@link auditApp} it never throws:
 * the secret is already stored and its plaintext cannot be read again, so the
 * operator must still be shown it. Returns whether the entry was written.
 */
export async function auditIssuedSecret(...args: Parameters<typeof auditApp>): Promise<boolean> {
  try {
    await auditApp(...args)
    return true
  } catch (error) {
    console.error(`Could not audit ${args[1]} for app ${args[2].app_uuid}:`, error)
    return false
  }
}

export const apiBase = (app_uuid: string): string => `/api/admin/apps/${encodeURIComponent(app_uuid)}`
export const pageUrl = (app_uuid: string): string => `/admin/apps/${encodeURIComponent(app_uuid)}`

/** The one response that shows a plaintext secret. Never cached. */
export function secretOnceFragment(
  plaintext: string,
  app: { app_uuid: string; client_id: string },
  opts: { audited: boolean; trigger: string }
): Response {
  const warning = opts.audited ? "" : "<p><strong>This change could not be recorded in the audit log.</strong></p>"
  return htmlResponse(
    `<div class="result-positive">
      <p><strong>Copy this now. You won't be able to see it again.</strong></p>
      <p>Client ID: <code>${escapeHtml(app.client_id)}</code></p>
      <p>Client secret: <code class="app-secret">${escapeHtml(plaintext)}</code></p>
      ${warning}
      <p><a href="${escapeHtml(pageUrl(app.app_uuid))}">Manage this app</a></p>
    </div>`,
    201,
    { "HX-Trigger": opts.trigger, "Cache-Control": "no-store" }
  )
}

/** The form fields shared by registration and editing. */
export function appDetailsFields(app?: AppRow): string {
  const mode = app?.app_licensing_mode ?? "none"
  const options = LICENSING_MODES.map((value) => `<option value="${value}"${value === mode ? " selected" : ""}>${value}</option>`).join("")
  return `<div class="form-group">
      <label for="app-name">Name</label>
      <input type="text" id="app-name" name="name" maxlength="${MAX_APP_NAME_LENGTH}" value="${escapeHtml(app?.app_name)}" required>
    </div>
    <div class="form-group">
      <label for="app-redirect-uris">Redirect URIs, one per line</label>
      <textarea id="app-redirect-uris" name="redirect_uris" rows="4" required>
${escapeHtml(app?.redirect_uris.join("\n"))}</textarea>
    </div>
    <div class="form-group">
      <label for="app-licensing-mode">Licensing mode</label>
      <select id="app-licensing-mode" name="licensing_mode">${options}</select>
    </div>
    <div class="form-group">
      <label for="app-trial-days">Trial days (blank for no trial)</label>
      <input type="text" id="app-trial-days" name="trial_days" inputmode="numeric" value="${escapeHtml(app?.app_default_trial_days)}">
    </div>`
}

/** A one-button form for a row action. `label` and `describedAs` are escaped here. */
export function actionButton(opts: {
  url: string
  target: string
  label: string
  /** Accessible name, naming the thing acted on. */
  describedAs: string
  confirm: string
  className: "btn-danger" | "btn-save"
  fields?: Record<string, string>
}): string {
  const inputs = Object.entries(opts.fields ?? {})
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("")
  return `<form hx-post="${escapeHtml(opts.url)}" hx-target="${escapeHtml(opts.target)}" hx-swap="innerHTML" hx-confirm="${escapeHtml(opts.confirm)}">
      ${inputs}<button type="submit" class="${opts.className}" aria-label="${escapeHtml(opts.describedAs)}">${escapeHtml(opts.label)}</button>
    </form>`
}

/** Formats a timestamp for operators, in UTC to the minute. */
export function formatTime(value: Date | string): string {
  return `${new Date(value).toISOString().slice(0, 16).replace("T", " ")} UTC`
}
