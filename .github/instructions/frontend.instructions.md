---
applyTo: "public/**"
---

# Frontend Instructions

The frontend is static HTML served by the Cloudflare Worker via [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/) — the `public/` directory is the assets root. All interactivity is driven by HTMX; the only custom client-side JavaScript is the passkey helper `assets/webauthn.js`.

## HTMX Conventions

### Response Handling

HTMX 4 swaps every response except `204`/`304` by default, which is exactly the behaviour this app wants (error fragments render like success fragments). Do **not** add an `htmx-config` meta tag for response handling — HTMX 4 has no `responseHandling` config.

### Attribute Inheritance

HTMX 4 does not inherit `hx-*` attributes implicitly. Every element that issues a request must carry its own complete attribute set (`hx-target`, `hx-include`, etc.) — do not rely on a parent `<form>`'s attributes reaching a descendant, and do not use the `:inherited` suffix (the codebase avoids it deliberately).

### Form Patterns

Forms use these HTMX attributes:

- `hx-post="/api/..."` or `hx-get="/api/..."` — the API endpoint.
- `hx-target="#result-id"` — where to swap the response HTML.
- `hx-validate="true"` — enable HTML5 validation before submission.
- `hx-disable=".btn-safe"` — disable the submit button during the request.
- `hx-include="[name='field1'], [name='field2']"` — explicitly include fields.

```html
<form hx-validate="true" hx-post="/api/user/login" hx-target="#login-result" hx-disable=".btn-safe">
  <div class="form-group">
    <label for="email">Email:</label>
    <input type="email" id="email" name="email" required />
  </div>
  <button type="submit" class="btn-safe">Log In <img class="htmx-indicator" src="/assets/bars.svg" /></button>
</form>
<div id="login-result" class="result-area"></div>
```

### Auto-Loading Sections

Sections that load content on page load and refresh on server-triggered events:

```html
<div id="email-list-container" hx-get="/api/email/list" hx-trigger="load, emailListChanged from:body" hx-swap="innerHTML">
  <p>Loading email addresses...</p>
</div>
```

Key event names used with `HX-Trigger`:

- Account: `emailListChanged`, `sessionListChanged`, `tfaStatusChanged`, `passkeysChanged`, `externalIdentitiesChanged`.
- Organisations & teams: `organisationsChanged`, `organisationChanged`, `organisationMembersChanged`, `teamsChanged`, `teamMembersChanged`, `organisationInvitationsChanged`.
- App entitlements: `appEntitlementsChanged`.
- Organisation apps: `appAccessChanged`, `appQuantitiesChanged`, `billingChanged`.

### Real-Time Validation

Password and email fields use delayed keyup triggers for live feedback:

```html
<input
  type="password"
  name="pw"
  hx-post="/api/password-requirements"
  hx-sync="closest form:abort"
  hx-trigger="keyup changed delay:500ms"
  hx-target="#password-requirements-output"
  minlength="12"
  maxlength="512"
/>
<div id="password-requirements-output" class="result-area"></div>
```

### Confirmations

- `hx-confirm="Are you sure?"` — browser confirm dialog before submission.

(HTMX 4 has no `hx-prompt`; controls that need a typed value use a real `<input>` + submit button.)

## CSS Classes

### Buttons

- `.btn-safe` — Blue. Primary/safe actions (login, submit).
- `.btn-danger` — Red. Destructive actions (logout, terminate, remove).
- `.btn-save` — Green. Constructive actions (register, save).
- `.float-right` — Floats a button right with auto width.

### Results and Messages

- `.result-area` — Container for response messages. Padded, bordered, gray background. **Hidden when empty** via `.result-area:empty { display: none; }`.
- `.result-positive` — Dark green text for success messages.
- `.result-negative` — Dark red text for error messages.

### Layout

- `.container` — Centered card, max-width 500px.
- `.container.wide` — Wider variant, max-width 80rem (used for account dashboard).
- `.form-group` — Wraps a label + input pair with bottom margin.
- `.grid-container` — CSS Grid with auto-fit columns (min 200px).
- `.grid-container.grid-header` — Three-column grid for section headers: first column takes remaining space (left-aligned), subsequent columns auto-width (right-aligned).
- `.centered-link` / `.centered-link-secondary` — Centered navigation links below forms.

### HTMX Indicator

- `.htmx-indicator` — Hidden by default; shown as inline-block during `htmx-request`.
- Used with the `bars.svg` loading animation inside submit buttons.

### Utility Spacers

Single-property helpers used on `.result-area` containers and standalone controls. Prefer these over inline `style=""` attributes.

- `.spacer-bottom` — `margin-bottom: 1em`.
- `.spacer-top` — `margin-top: 1em`.
- `.spacer-top-small` — `margin-top: 0.5em`.

### 2FA Setup

Used by server-rendered HTML for the TOTP setup flow (`functions/api/2fa/setup/start.ts`):

- `.tfa-qr-layout` — Flex container holding the QR image + manual-entry secret side-by-side; wraps on narrow screens.
- `.tfa-qr-code` — Sizing constraint for the embedded QR image (`max-width: 200px; height: auto`).
- `.tfa-secret-display` — Monospace font with `word-break: break-all` for the displayed base32 secret.

## Page Structure

Every HTML page follows this structure:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Page Title</title>
    <link rel="stylesheet" href="/assets/main.css" />
    <script src="/assets/htmx_4.0.0.min.js"></script>
  </head>
  <body>
    <div class="container">
      <h1>Page Title</h1>
      <!-- Content -->
    </div>
  </body>
</html>
```

## Pages

### Static (`public/`)

| Page                    | Purpose                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `index.html`            | Navigation index of all workflows                                                                                  |
| `login.html`            | Email/password login form, passkey login form, and federated-provider buttons (HTMX-loaded from `/api/providers`). |
| `register.html`         | Registration with live email-exists and password-requirements checks                                               |
| `account.html`          | Dashboard: emails, sessions, password change, 2FA status, passkeys, linked accounts, organisations, stored data    |
| `2fa.html`              | TOTP code entry during 2FA-gated login. Includes a `<details>` "lost authenticator?" section for the bypass flow.  |
| `password-upgrade.html` | Forced password upgrade — shown when `MIN_PASSWORD_LENGTH` was raised above the user's current length              |
| `logout.html`           | Logout confirmation                                                                                                |
| `reset/request.html`    | Password reset request (email input)                                                                               |
| `reset/set.html`        | Password reset completion (token + new password)                                                                   |

### Server-rendered (`functions/`)

| Route                                     | Renderer                                                | Purpose                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `/organisations/:org_uuid`                | `functions/organisations/[org_uuid].ts`                 | Org management shell; HTMX-loads the `[org_uuid]/read` fragment for the management panel (teams, members, invitations, entitlements). |
| `/organisations/:org_uuid/apps`           | `functions/organisations/[org_uuid]/apps.ts`            | Apps an organisation can use or buy.                                                                                                  |
| `/organisations/:org_uuid/apps/:app_uuid` | `functions/organisations/[org_uuid]/apps/[app_uuid].ts` | One app: subscription, access list, use and cost, metered budget.                                                                     |
| `/invite?token=…`                         | `functions/invite.ts`                                   | Invitation accept page (unauthenticated preview + signed-in accept).                                                                  |
| `/federated-signup?token=…`               | `functions/federated-signup.ts`                         | Confirmation page after a federated provider sent an unknown identity; previews the proposed account before creation.                 |
| `/sitemap.xml`                            | `functions/sitemap.xml.ts`                              | Dynamic sitemap from `APP_URL`.                                                                                                       |

Pages-Function-rendered HTML follows the same head/CSS conventions as the static pages; the renderer just composes the markup inside the handler.

### Assets

- `assets/main.css` — global styles for every page.
- `assets/htmx_4.0.0.min.js` — bundled HTMX client (the readable `htmx_4.0.0.js` is kept alongside for debugging).
- `assets/webauthn.js` — small ES module wrapping `navigator.credentials` for passkey registration and login. Imported only on pages that need it (`login.html`, `account.html`).
- `assets/bars.svg` — HTMX loading-indicator graphic.
