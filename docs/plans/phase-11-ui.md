# Phase 11 — UI

A redesign brief, not a recreation checklist. The current pages grew up as development harnesses — `index.html` is a workflow index, `account.html` exposes "Refresh" buttons, the password-reset token is an editable text field — and the styling is leftover Bootstrap-4-ish colours with almost no accessibility affordances. This phase rethinks each surface around its **job**, with two non-negotiable goals: **maximum accessibility** (WCAG 2.2 AA as the floor) and **minimum friction** (count the interactions on every happy path). This document is a **planning document only** — it audits the current UI, fixes the information architecture, and writes the per-surface briefs and design-system requirements that a later design/execution pass (Claude Design) will implement. No code is touched here.

## Table of Contents

- [How to use this document](#how-to-use-this-document)
- [Goals](#goals)
- [Fixed constraints](#fixed-constraints)
- [Current-state inventory](#current-state-inventory)
- [UX audit — friction findings](#ux-audit--friction-findings)
- [Accessibility audit — findings](#accessibility-audit--findings)
- [Target information architecture](#target-information-architecture)
- [Per-surface briefs](#per-surface-briefs)
- [Endpoints the pages need](#endpoints-the-pages-need)
- [Design-system requirements](#design-system-requirements)
- [Accessibility requirements (normative)](#accessibility-requirements-normative)
- [The fragment class contract](#the-fragment-class-contract)
- [Staging (future execution phase)](#staging-future-execution-phase)
- [Verification](#verification)
- [Open questions / decisions for the design phase](#open-questions--decisions-for-the-design-phase)
- [Out of scope](#out-of-scope)

## How to use this document

The audience is the design/execution agent. Findings are numbered (`F#` friction, `A#` accessibility) so the per-surface briefs and stages can reference them. "MUST" items are acceptance criteria; "SHOULD" items are strong defaults the designer may overrule with a written reason in this file. Deliverables of the execution phase:

1. A rewritten `public/assets/main.css` (design tokens + components).
2. Rewritten signed-out pages under `public/`.
3. A shared sidebar shell for every signed-in page, and updated markup in the server-rendered pages and HTML fragments (`functions/**.ts`, `src/utilities/`), kept in lockstep with the CSS per [the fragment class contract](#the-fragment-class-contract).
4. The My apps page and the two app addresses it needs.
5. The [Verification](#verification) checklists, completed.

## Goals

- **Good UX over parity.** Redesign each surface around what the user is trying to do; do not transcribe the existing pages into new CSS.
- **WCAG 2.2 AA** on every page and fragment, including the server-rendered ones.
- **Minimum friction**: fewest fields, fewest clicks, no exposed machinery, no dead ends. Every flow's happy path is counted in interactions and justified.
- **Coherence**: one design system, one voice, one navigation model across static pages, server-rendered shells, and HTMX fragments.

## Fixed constraints

These are decisions, not open questions:

- [x] **Signed-out pages, CSS and JS live in `public/`; signed-in pages are rendered by `functions/`** through `signedInPage` (`src/utilities/signed-in-page.ts`), so the sidebar exists in one place. Plain HTML, CSS, and minimal **vanilla** client-side JS. No frameworks, no build step, no preprocessor. `webauthn.js` stays as the model for what client JS should look like (self-contained module, loaded only where needed).
- [x] **Dynamic content stays HTMX**: API endpoints return HTML fragments, not JSON. The HTMX 4 conventions in `.github/instructions/frontend.instructions.md` (explicit attribute sets, no implicit inheritance, `hx-disable`, `HX-Trigger` refresh events) carry over unchanged.
- [x] **No key-value UI.** The "Stored Data" section on `account.html` is removed, not redesigned. The `/api/keyvalues/*` endpoints remain (programmatic/API surface) — only the page section goes.
- [x] **Navigation is a sidebar**, grouped by what is being managed (you, an organisation, Puff itself), not by role. Roles only decide which items are shown.
- [x] **Personal, organisation and operator pages are separate surfaces.** `/account/*` is personal (identity, security, sessions); `/organisations/:org_uuid/*` is one organisation; `/admin/*` is the Puff install.
- [x] **Billing is managed per-organisation**, at `/organisations/:org_uuid/billing`. No account-level billing surface.
- [x] **CSP-safe**: no inline event handlers, no `eval`-adjacent patterns. Small inline `<script>` blocks of the existing style (DOM-only, CSP-safe) are acceptable; anything bigger becomes a module in `public/assets/`.
- [x] **Reflected user input goes through `escapeHtml`** (`src/utilities/escape.ts`) — unchanged.
- [x] **English only** (`lang="en"`); i18n is out of scope.

## Current-state inventory

Static pages (`public/`): `index.html` (workflow index), `login.html`, `register.html`, `account.html` (dashboard: emails, password, 2FA, passkeys, linked accounts, sessions, stored data, organisations), `2fa.html`, `password-upgrade.html`, `logout.html`, `reset/request.html`, `reset/set.html`.

Server-rendered shells (`functions/`): `/organisations/:org_uuid` (panel shell → `read` fragment: details, lifecycle, teams, members, invitations), `/organisations/:org_uuid/apps` and `/organisations/:org_uuid/apps/:app_uuid` (subscribing, access, seats and pools, budgets), `/organisations/:org_uuid/billing` (subscriptions, payment-method portal, invoices), `/admin/apps` and `/admin/apps/:app_uuid` (operator only), `/invite?token=…`, `/federated-signup?token=…`, and the **OAuth consent screen** built by `src/utilities/oauth-authorize.ts` (`buildConsentPage` / the error page).

Fragments: ~50 `.ts` files under `functions/api/` (plus helpers in `src/utilities/`) emit classed HTML — lists (emails, sessions, passkeys, external identities, organisations, teams, members, invitations, billing), status panels (2FA), result messages, and the providers button row.

Styling: one stylesheet, `public/assets/main.css` — Bootstrap-4-era palette (`#007bff`/`#28a745`/`#dc3545`), centered 500px card (`.container`), 80rem dashboard (`.container.wide`), auto-fit grid, table styles, result areas, HTMX indicator (`bars.svg`).

## UX audit — friction findings

- **F1 — `index.html` is a developer index, not a landing page.** An `<h3>`-headed nested list of workflows, half of them not links. The root URL should route: signed-in → `/apps` (My apps), signed-out → `/login`. The root `functions/_middleware.ts` already does presence-only cookie redirects for page groups, so this can be a server-side redirect rather than a JS sniff.
- **F2 — Logout is a destination, not an action.** Today: navigate to `/logout`, then click a button. Logout should be a sidebar action (`hx-post` + `hx-confirm`) available on every signed-in page; `/logout` survives only as the post-logout confirmation/fallback page.
- **F3 — `account.html` is a monolith with no orientation.** No identity context ("signed in as …"), no in-page navigation, a bare "Log Out" link buried between Linked accounts and Sessions, and section order that buries security controls. Needs grouping and an explicit order (see brief).
- **F4 — Manual "Refresh" buttons expose machinery.** Emails, Sessions, Stored Data, and Organisations all carry refresh buttons, but every mutation already refreshes its list via `HX-Trigger` events. Remove the buttons.
- **F5 — The reset token is an editable text field** on `reset/set.html`, populated from the URL by inline script. When the token is in the URL it should be a hidden input; show a visible field only as the no-token fallback.
- **F6 — The 2FA challenge has mid-flow distractions and mobile friction.** A "Don't have an account? Register" link in the middle of a login, and the OTP input lacks `inputmode="numeric"` (no numeric keypad on mobile). The single-purpose page should autofocus the code field.
- **F7 — Passkey sign-in reads as a separate, second-class flow.** "Sign in with a passkey for the email above" + a button below an `<hr>`. The email field already has `autocomplete="email webauthn"` (conditional UI); the page should present one sign-in surface with passkey, password, and providers as peer methods.
- **F8 — Feedback lands far from the action.** Add-email errors render in `#email-message-area` above the list while the form sits in the section header; password-change messages render above the form. Co-locate each result area with its control.
- **F9 — Undefined classes render as plain text.** `functions/api/email/list.ts` emits `badge bg-primary`/`bg-success`/`bg-warning` (Bootstrap leftovers — no CSS exists), and the pages use `form-input`, also undefined. Define real `.badge` variants; delete or define `form-input`.
- **F10 — The OAuth consent screen is completely unstyled.** `buildConsentPage` emits no stylesheet and no viewport meta. For an SSO product this is the page third-party users see most; it must join the design system (link `/assets/main.css` — same origin) and get the consent-screen brief below.
- **F11 — The organisation page lacks hierarchy and guardrails.** Generic `<h1>Organisation</h1>` with the org name in an `<h3>` (skipping `h2`); raw role strings (`owner`, `billing`…) in `<select>`s with no explanation; Disable/Delete sitting inline next to Save. Org name belongs in the `h1`; roles need one-line descriptions; lifecycle actions belong in a separated danger zone.
- **F12 — Confirmation and message conventions are inconsistent.** `hx-confirm` native dialogs are fine (accessible, zero JS) and stay, but wording must name the object being acted on ("Remove `bob@example.com`?" not "Are you sure?"). Result areas mix roles — some targets receive lists, others messages; transient successes persist forever. Standardise: lists swap into list containers, messages into live-region message areas (see A1).
- **F13 — Page titles don't orient.** `reset/request` and `reset/set` share the title "Reset Password"; the 2FA page is "Login - 2 Factor Authentication". Titles must be unique and front-loaded (WCAG 2.4.2).

## Accessibility audit — findings

The current frontend contains **one** ARIA attribute in total (an `aria-describedby` on the account page's password field). Concretely:

- **A1 — HTMX swaps are silent to assistive technology.** Result messages (login errors, success confirmations) swap into plain `<div>`s. Fix: every message-area `.result-area` is a **pre-existing live region** — `role="status"` (polite) as the default, with error fragments announced via a `role="alert"` element _inside_ the swapped fragment where immediate announcement matters. Because the target `div`s already exist in the DOM before the swap, `innerHTML` swaps into them announce correctly. The single place to standardise message markup is `src/utilities/responses.ts` (`resultPositive`/`resultNegative` helpers) plus the handful of endpoints that hand-roll message HTML.
- **A2 — No landmarks on most pages.** Only `account.html` and the org shells have `<header>`/`<main>`; everything else is a bare `div.container`. Every page gets `<main>`; signed-in pages also get a labelled `<nav>` for the sidebar.
- **A3 — No skip link.** Required once the sidebar lands (WCAG 2.4.1).
- **A4 — State is conveyed by colour alone** (WCAG 1.4.1). `.result-positive`/`.result-negative` differ only in green vs red text. Add a non-colour signal — an icon or a visible "Success:"/"Error:" prefix — emitted by the response helpers so all ~50 fragment files inherit it.
- **A5 — Button contrast fails AA** (WCAG 1.4.3). White text on `#28a745` ≈ 3.1:1 and on `#007bff` ≈ 4.0:1 (both fail 4.5:1); `#dc3545` ≈ 4.5:1 (borderline). The token palette must use AA-passing pairs, and meet 1.4.11 (3:1 non-text) for input borders and focus rings.
- **A6 — No visible focus styling.** Browser default only. Design a `:focus-visible` ring as a token (offset + colour) applied to every interactive element (WCAG 2.4.7, 2.4.13 awareness).
- **A7 — Motion ignores user preference.** The `bars.svg` loading indicator animates unconditionally; SMIL inside an `<img>` cannot be paused by page CSS. Replace with a CSS-animated indicator element wrapped in `@media (prefers-reduced-motion: no-preference)`, with a static/text fallback otherwise.
- **A8 — Loading and busy states are unannounced.** Keep the "Loading…" placeholder text pattern for initial loads (it is honest and simple); add `aria-busy="true"` styling hooks via HTMX's `htmx-request` class. Do **not** announce routine list refreshes — only user-initiated outcomes (A1).
- **A9 — Tables lack captions and header scope.** List tables (emails, sessions, members…) get `<caption>` (visually hidden is fine) and `scope="col"`.
- **A10 — Action buttons don't name their object.** A row's "Remove" button must be accessible as "Remove `bob@example.com`" (visible text or `aria-label` composed in the fragment). Also satisfies F12's confirm wording.
- **A11 — Small targets.** Row-action buttons must meet the 24×24 CSS px minimum (WCAG 2.5.8); the design system sets button min-height globally.
- **A12 — Indicator images are inconsistently hidden.** Most carry `alt=""`; the billing shell's omits `alt` entirely. The replacement indicator (A7) must be `aria-hidden="true"` and decorative by construction.
- **A13 — Form hints aren't programmatically associated.** Password-requirements panels and inline hints need `aria-describedby` from the input (today only one site has it). Placeholders are never the only label (labels already exist everywhere — keep that).
- **A14 — Autofocus discipline.** Autofocus only on true single-purpose pages (2FA code, reset/set password when token is hidden). Never autofocus on pages with content above the form.

## Target information architecture

```text
Signed out
  /                  → redirect to /login (or /apps when a session cookie is present)
  /login             one sign-in surface: password + passkey + federated providers
  /register          create account
  /reset/request     request reset link
  /reset/set         set new password (token from URL)
  /2fa               TOTP challenge mid-login (+ bypass)
  /password-upgrade  forced password upgrade mid-login
  /invite            invitation preview/accept
  /federated-signup  confirm account creation from a federated identity
  /oauth/authorize   consent screen (third-party app authorisation)

Signed in: you
  /apps                                     My apps; where sign-in lands
  /account/emails                           Emails
  /account/security                         Password, 2FA, passkeys, linked accounts, sessions
  /organisations                            Your organisations, and create one

Signed in: one organisation
  /organisations/:org_uuid                  Overview
  /organisations/:org_uuid/people           Members and invitations
  /organisations/:org_uuid/teams            Teams
  /organisations/:org_uuid/apps             Apps
  /organisations/:org_uuid/apps/:app_uuid   One app: subscription, access, seats, budget
  /organisations/:org_uuid/apps/:app_uuid/open   Opens the app as a member of this organisation
  /organisations/:org_uuid/billing          Subscriptions, payment methods, invoices
  /organisations/:org_uuid/settings         Rename, disable, delete

Signed in: operators
  /admin/apps                               Apps and pricing
  /admin/apps/:app_uuid                     One app: details, secrets, tiers, metered charges
  /admin/billing                            Subscriptions and usage across organisations
  /admin/system                             Signing keys and scheduled jobs

/logout                                     post-logout confirmation / fallback
```

### Sidebar

Every signed-in page has the same sidebar. Signed-out pages, `/invite`, `/federated-signup` and the consent screen keep the centred card with no sidebar.

```text
Puff

[ Acme                    ▾ ]   Acme / Beta / Create organisation

YOU
  My apps
  Emails
  Security
  Organisations

ACME
  Overview
  People
  Teams
  Apps
  Billing
  Settings

PUFF ADMIN
  Apps & pricing
  Subscriptions & usage
  System

[ you@example.com         ▴ ]   Switch account / Sign in to another account / Log out
```

| Item                                     | Shown to                                       | Checked with            |
| ---------------------------------------- | ---------------------------------------------- | ----------------------- |
| My apps, Emails, Security, Organisations | Everyone                                       | Signed in               |
| Overview, Teams                          | Everyone in the organisation, including guests | `org:view`              |
| People                                   | `owner`, `admin`, `member`                     | `org:members:view`      |
| Apps                                     | `owner`, `admin`, `billing`                    | `org:entitlements:read` |
| Billing                                  | `owner`, `admin` (view only), `billing`        | `org:billing:read`      |
| Settings                                 | `owner`, `admin`                               | `org:update`            |
| Puff Admin                               | Operators                                      | `OPERATOR_USER_UUIDS`   |

- **Hiding a link is not access control.** Every page's fragments keep their own permission checks, so a typed URL is still refused.
- **Roles add up.** Someone who is both `member` and `billing` sees each item that either role allows, once.
- **Team leads have no section of their own.** They use Teams, where the teams they lead can be edited.
- **The address decides the organisation.** A page whose contents change with the organisation has `:org_uuid` in its address, and nothing else chooses it: no cookie, session or "last used" setting. A bookmark therefore always opens the right organisation, and two tabs can show two.
- **Organisation switcher.** A `<details>` list of links. Switching keeps the same kind of page if the person may see it there, such as Billing to Billing, and otherwise opens Overview. From an app's page it opens the other organisation's app list.
- **Pages with no organisation in the address** show the same contents whichever organisation was open before. Their sidebar shows the organisation section only for someone with exactly one organisation. With more, the switcher reads "Choose an organisation". With none, it offers Create organisation.
- **Account menu.** Only for the account itself: switch account, sign in to another account, and log out. Personal pages stay in the You section. Until [account switching](account-switching.md) is built, it holds only Log out.
- **Puff Admin looks different.** Being an operator gives no access to organisations, so the section must not look like part of one.
- **Loading.** The page shell has no database access, so it renders the You section and Log out itself, and loads the rest from a new fragment, `GET /api/navigation`. The page passes its own path, so the fragment can mark the current item with `aria-current="page"` and knows which organisation to show. Reserve the space so that the page does not jump, and if the fragment fails, the You section still works.
- **Small screens.** The sidebar becomes a menu behind a labelled Menu button in a top bar. It must work without custom JavaScript (for example the native `popover` attribute), close with Escape, and return focus to the button.
- **Accessibility.** One `<nav aria-label="Main">`, a heading for each section with its links in a list, a skip link before it, and a current item that is not marked by colour alone.

## Per-surface briefs

Each brief: the job, what changes, and the findings it must resolve.

### Root (`/`)

Job: get the visitor to the right place. Server-side redirect via the root middleware (F1). `index.html`'s workflow list is deleted — if a human-readable index is wanted for development, it moves to `docs/`.

### Login (`/login`)

Job: sign in, in one screen, by any supported method. One card presenting the methods as peers (F7): email + password with submit; a passkey button (conditional-UI autofill already wired via `autocomplete="email webauthn"`); federated provider buttons (HTMX-loaded from `/api/providers`). The `/api/messages` banner (post-redirect notices) renders at the top in a live region (A1). Links: register, reset — as quiet footer links, not competing actions. Resolves F7, A1, A2; title per F13.

### Register (`/register`)

Job: create an account with confidence the password will be accepted. Keep the live email-exists and password-requirements checks (genuinely good UX — they prevent dead-end submits). The requirements panel becomes a checklist associated to the field via `aria-describedby` (A13), updating politely, with non-colour pass/fail markers (A4). No "confirm password" field (modern practice; `autocomplete="new-password"` + visibility toggle is the safety net — toggle is an Open question).

### 2FA challenge (`/2fa`)

Job: enter the code and finish signing in. Single-purpose: code field (`inputmode="numeric"`, `autocomplete="one-time-code"`, autofocused — A14), submit, and the bypass `<details>` (keep — good pattern). Remove the register link (F6). Bypass copy stays neutral about which emails exist.

### Password reset (`/reset/request`, `/reset/set`)

Request: one email field; the response is deliberately non-enumerating ("if an account exists…") — the design must present that neutrally, not as an error. Set: token hidden when present in the URL (F5); the page is just "choose a new password" with the live requirements checklist; visible token field only as the no-token fallback. Unique titles (F13).

### Forced password upgrade (`/password-upgrade`)

Same skeleton as reset/set with the explanatory paragraph. Tone matters: this interrupts a sign-in, so the copy must say why, what happens next, and nothing else.

### Logout (`/logout`)

Becomes the _post-logout_ page ("You're signed out" + sign-in link) and the no-JS fallback for triggering logout. The primary logout affordance moves to the sidebar (F2).

### My apps (`/apps`)

Job: open an app. This is where sign-in lands unless the person was on their way somewhere else, and the product name in the sidebar links to it.

- **What is listed:** every active app the person can use, once each. That is every free app, and each licensed app they can use through at least one organisation. The rules must be the ones sign-in uses (`checkAppAccess` and `listAccessibleOrgs` in `src/app-access.ts`), so that the page never offers an app that then refuses them.
- **What each app shows:** its name, an **Open** link and an **About** link to its homepage. A licensed app has one Open link for each organisation they can use it through, named "Open as Acme". Leave out a link that is not set, so an app with neither still appears by name.
- **Opening through an organisation:** the link is `/organisations/:org_uuid/apps/:app_uuid/open`, so it can be bookmarked. It checks access, remembers the organisation for that app in a short-lived cookie, and redirects to the app link. When the app then asks Puff to sign the person in, `/oauth/authorize` uses that organisation without asking. An `org_uuid` sent by the app wins over the cookie, and either is used only if the person can still use the app through it. This route needs a database connection, unlike the page shells.
- **The page is the same whichever organisation was open before,** so its address has no organisation.
- **Empty state:** say that there are no apps yet, and that an organisation's admins give access to licensed ones.

Each app stores two new addresses, both optional and set by the operator at `/admin/apps`:

| Column         | Label    | Used for                                                                                                              |
| -------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `app_link`     | App link | Where **Open** goes: the address where a person starts using the app, which then signs them in through Puff           |
| `app_homepage` | Homepage | Where **About** goes: a public page about the app. Also linked from an organisation's app list and the consent screen |

- Both are nullable `STRING` columns on `apps`. An empty field clears the address.
- Only `https://` addresses are accepted, plus `http://localhost` for development. Anything else, `javascript:` in particular, is refused when saved, and both go through `escapeHtml` when shown.
- The app link is not a redirect URI and is never used as one, so it plays no part in deciding where sign-in codes are sent.

### Your pages (`/account/emails`, `/account/security`, `/organisations`)

Job: manage the personal account. `public/account.html` is replaced by pages rendered in `functions/`. Remove: Stored Data section (fixed constraint), all Refresh buttons (F4), the stray mid-page Log Out link (F2, F3).

#### Emails (`/account/emails`)

- Each address, marked Primary, Verified or Unverified (F9), with named actions (A10): Make primary (verified addresses only), Remove (not the primary) and Resend verification (unverified only).
- Add an email address, with its feedback beside the form (F8).

#### Security (`/account/security`)

- Password: current and new, with the live requirements checklist.
- Two-factor authentication: on or off, set up, and remove using a code.
- Passkeys: name, date added, last used, Remove and Add.
- Linked accounts: connected providers with Unlink, and the providers that can be added.
- Sessions: device, location, created, expires and End session, with this session marked. "End all other sessions" is danger-styled, with a named confirm.

#### Organisations (`/organisations`)

- Each organisation's name, your roles, and whether it is disabled. The name links to its Overview.
- Create an organisation.

Every list keeps its `HX-Trigger`-driven auto-refresh.

### Organisation pages (`/organisations/:org_uuid/*`)

Job: run one organisation. Today's single page and its `read` fragment are split up. The Overview `h1` is the organisation's name (F11), loaded with the page's content. The other pages' `h1` and title name the page (F13), because the shell does not know the organisation's name; the sidebar shows it. Controls stay capability-gated with `can()`.

#### Overview

The only page some guests need, so it must make sense with nothing else on it.

- The organisation's name, its status and your roles in it.
- The teams you are in, with your role in each. _New query._
- "Needs attention", listing only what the person can act on: apps over their paid seats, budget warnings, failed payments and pending invitations. Left out when empty. _New summary of existing data._

#### People

- Members: name, email address and roles. Owners and admins can change roles, each with a one-line description (F11), and remove people. Others see a read-only list. _The email address is new here. Until profiles exist it is the person's primary address, so only owners and admins see it._
- One "Add someone" form with an email address and role, which adds a person who has an account and invites one who does not. _Today these are two forms, and the wrong one fails with an error._ The result says which of the two happened, as the forms already do.
- Pending invitations, for those who can invite: email address, roles, expiry and Revoke.

#### Teams

- Every team by name. Only teams the person belongs to or manages can be opened. _Today everyone sees a Manage button, which is refused for the others._
- Create a team (owners and admins).
- An open team shows its members and their roles. Its leads, and owners and admins, can also rename or delete it, add and remove people, and change roles.

#### Settings

- Rename.
- Danger zone, visually separate and for owners only: Disable or Enable, and Delete, with confirms naming the organisation (F12).

### Organisation Apps (`/organisations/:org_uuid/apps`, `/organisations/:org_uuid/apps/:app_uuid`)

Already built; this phase restyles them. Replace the "Back to organisation" links with the sidebar, but keep a link from an app to the app list. Buttons that change the bill state the new cost before confirming.

- **The list** has three groups: needs attention, in use, and available. Each app shows its price and status.
- **One app** keeps its order:
  - Subscription: status and Cancel.
  - Access: the groups, teams and people who have it, with their tiers.
  - Use and cost: used against paid for, accept a higher number, pool sizes, and metered use so far this month.
  - Budget: warning amount and hard limit.

### Organisation Billing (`/organisations/:org_uuid/billing`)

Admins see everything here without the controls. Empty states get real copy ("No invoices yet"), not bare tables. Indicator/alt fix (A12).

- Subscriptions: app, tiers, anything over what is paid for, status and Cancel.
- Payment methods: a button to Stripe's portal. Hide it from people who cannot use it.
- Billing email: see and change where Stripe sends invoices. _New form; `/api/organisations/:org_uuid/billing/email` exists but no page uses it, and nothing shows the current address._
- Invoices: status, amount, period and a link to view each one.

### Operator pages (`/admin/*`)

Job: run the Puff install. The endpoints exist, so new pages only present them.

#### Apps & pricing (`/admin/apps`, `/admin/apps/:app_uuid`)

Already built; restyle.

- Each app's name, client ID, free or licensed, and active or disabled. Register an app.
- One app: details (with the new App link and Homepage), secrets, licensing, prices and metered charges. A new client secret is shown once, so it must be hard to miss and easy to copy.

#### Subscriptions & usage (`/admin/billing`)

A new page over `/api/admin/billing/subscriptions` and `/api/admin/billing/usage`. Completes the "Operator billing dashboard" item in [billing-backlog.md](billing-backlog.md).

- Subscriptions: organisation, app, tiers, status, period end and Stripe ID. _New: problem ones first, and a status filter._
- Daily usage: organisation, app, metric, quantity and highest report, filtered by organisation. _New: names, because today it shows only UUIDs._

#### System (`/admin/system`)

A new page over `/api/admin/schedules` and `/api/admin/oauth-keys/rotate`.

- Signing key: the current key's ID, its age and when it is next due to rotate, and Rotate now, danger-styled with a confirm that says what will happen. _The details are new; only the action exists._
- Scheduled jobs: name, status, how often each runs and its next run.
- Leave out `/api/admin/oauth-keys/promote-retired`. Rotation keeps only the public half of the old key, so a button would nearly always fail.

### Invite accept (`/invite`) and federated signup (`/federated-signup`)

Both are "preview, then one affirmative action" pages — keep them that way. One card stating exactly what will happen ("Join _Acme_ as _member_" / "Create an account for _name, email_ from _GitHub_"), one primary button, one decline path. These pages are entered from emails/providers, so they must stand alone: full design-system styling, clear titles, no assumed context.

### OAuth consent (`/oauth/authorize`)

The highest-leverage redesign in the phase (F10). Adopt the design system (stylesheet + viewport). Content: which app, the scopes in plain language (`SCOPE_DESCRIPTIONS` already exists — render the descriptions as the primary text, the raw scope as secondary `<code>`), the org picker as a proper `fieldset`/`legend` radio group (already is — style it), and **Approve / Deny with equal visual weight, Deny not styled as a ghost** — consent must be a real choice. The error page (`buildConsentPage`'s sibling) gets the same treatment.

### Fragments (all list/status endpoints)

Shared rules, enforced by the [class contract](#the-fragment-class-contract): tables with captions and `scope` (A9); row actions named (A10) and sized (A11); badges from the defined set (F9); messages through the standard helpers with non-colour state (A4) into live-region areas (A1); destructive actions always `hx-confirm` with the object named (F12); empty states are sentences, not empty tables.

## Endpoints the pages need

What the server must provide before each page can be connected. `:org` stands for `/api/organisations/:org_uuid`. Every endpoint returns an HTML fragment, checks permission itself, and is signed-in-only by default through `policyFor`; `/api/admin/*` is operators-only.

### Rules for all of them

- **The shell knows no roles.** A form that only some people may use must come from a fragment, never the page shell.
- **Forms and lists are separate fragments,** so refreshing a list does not erase what someone is typing.
- **An optional section returns an empty `200`** to someone who may not use it, so that the page shows no error. The page's main fragment returns `403`.
- **Message areas keep their IDs.** Existing fragments write to `#org-message-area` and `#team-message-area`, so each page that loads them must contain that element.

### Ready to use

Only markup changes are needed:

| Page            | Endpoints                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| Emails          | `/api/email/*`                                                                                                      |
| Security        | `/api/password/change`, `/api/password-requirements`, `/api/2fa/*`, `/api/passkeys/*`, `/api/external-identities/*` |
| Teams, one team | `:org/teams/:team_uuid/read`, `update`, `members/*`                                                                 |
| One app         | `:org/apps/:app_uuid/status`, `access/*`, `quantities/*`, `pool/set`, `budget/*`, `subscribe`                       |
| Billing         | `:org/billing/summary`, `invoices/*`, `payment-methods/portal`, `subscriptions/:subscription_uuid/cancel`           |
| Apps & pricing  | `/api/admin/apps/*`, apart from the two new addresses                                                               |
| System          | `/api/admin/schedules`                                                                                              |

### Stage 4: sidebar and your pages

| Endpoint                          | State  | What it must do                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/navigation?path=`       | New    | The organisation switcher, the organisation section, Puff Admin, and the primary email address for the account menu. Uses `listOrganisationsForUser` and `can()`. `path` only chooses what to highlight: an organisation the person is not in is treated as none. Reloads on `organisationsChanged`, `organisationChanged` and `emailListChanged` |
| `GET /api/organisations/list`     | Change | Add the person's roles; link only to Overview                                                                                                                                                                                                                                                                                                     |
| `POST /api/organisations/create`  | Change | `HX-Redirect` to the new organisation's Overview                                                                                                                                                                                                                                                                                                  |
| `GET /api/session/list`           | Change | Stop putting session IDs in the page. A session ID is the sign-in cookie's value, so today the page exposes a working login for every device. Send a SHA-256 hash of it instead                                                                                                                                                                   |
| `POST /api/session/terminate/one` | Change | Take that hash in the form body, not a session ID in the address, and match it against the person's own sessions                                                                                                                                                                                                                                  |

The page to open after signing in is written as `/account` in several files. Move it to one constant beside `readNext` in `src/utilities/next.ts` first, so that stages 4 and 5 each change one line.

### Stage 5: My apps

| Endpoint                                           | State  | What it must do                                                                                                                                                       |
| -------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/apps/list`                               | New    | The My apps list, from a new `listAppsForUser(dbClient, user_uuid)` in `src/app-access.ts`: each active app with the organisations it can be used through             |
| `GET /organisations/:org_uuid/apps/:app_uuid/open` | New    | Opens an app through an organisation, as described in the My apps brief. Refuses with an error page if `checkAppAccess` does or the app has no app link               |
| `GET /oauth/authorize`                             | Change | When the app sends no `org_uuid`, use the one remembered by the route above, if it is for this app and still allowed. The consent form then carries it as it does now |
| `/api/admin/apps/create`, `update`, `read`         | Change | Accept, check and show `app_link` and `app_homepage`, in `parseAppDetails`, `createApp` and `updateApp`                                                               |

### Stage 6: organisation pages

`GET :org/read` returns the whole of today's page. Replace it with the fragments below, then delete it.

| Endpoint                                    | State  | Who                      | What it must do                                                                                                                                                                                                              |
| ------------------------------------------- | ------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET :org/overview`                         | New    | `org:view`               | Name as the `h1`, status, your roles, and your teams with your role in each                                                                                                                                                  |
| `GET :org/attention`                        | New    | Each item checks its own | For `org:billing:write`: `listShortfalls` and budget warnings for each subscription, and subscriptions that are `past_due`. For `org:members:invite`: how many invitations are pending. Its own fragment, because it is slow |
| `GET :org/members/manage`                   | New    | `org:members:invite`     | The "Add someone" form and the place where pending invitations load                                                                                                                                                          |
| `GET :org/members/list`                     | Change | `org:members:view`       | Add email addresses, for `org:members:invite` only                                                                                                                                                                           |
| `POST :org/members/add`                     | Change | `org:members:invite`     | Invite when no account has the address, and say which happened. `members/invite` is then removed                                                                                                                             |
| `GET :org/teams/manage`                     | New    | `org:teams:create`       | The "Create team" form                                                                                                                                                                                                       |
| `GET :org/teams/list`                       | Change | `org:view`               | Offer Open only for teams the person is in or manages                                                                                                                                                                        |
| `POST :org/teams/:team_uuid/delete`         | Change | Unchanged                | Also clear the open team from the page                                                                                                                                                                                       |
| `GET :org/settings`                         | New    | `org:update`             | The rename form, and the danger zone for owners                                                                                                                                                                              |
| `POST :org/delete`                          | Change | Unchanged                | `HX-Redirect` to `/organisations`, because the page no longer exists                                                                                                                                                         |
| `GET :org/apps/list`                        | Change | Unchanged                | Group into needs attention, in use and available                                                                                                                                                                             |
| `GET :org/billing/email`                    | New    | `org:billing:read`       | The address in use and whether it was set or chosen automatically, with the form for `org:billing:write`. Says so when billing is not set up yet                                                                             |
| `POST :org/billing/email`                   | Change | Unchanged                | Check that the address is valid, which it does not do today, and refresh the fragment above                                                                                                                                  |
| `GET :org/billing/payment-methods/read`     | New    | `org:billing:write`      | The button to Stripe's portal, which is shown to everyone today                                                                                                                                                              |
| `POST /api/organisations/invitation/accept` | Change | Unchanged                | `HX-Redirect` to the organisation's Overview                                                                                                                                                                                 |

### Stage 7: operator pages

| Endpoint                               | State  | What it must do                                                                                                                                                      |
| -------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/billing/subscriptions` | Change | Problem statuses first, a `status` filter, and pages. It stops at the newest 200 today, without saying so                                                            |
| `GET /api/admin/billing/usage`         | Change | Organisation and app names, a list of organisations to filter by, and pages. It stops at 500 rows today                                                              |
| `GET /api/admin/oauth-keys/status`     | New    | The current key's ID, when it was made and when it is due to rotate, from a new function in `src/oauth-keys-rotation.ts`. Never return the stored key: it is private |
| `POST /api/admin/oauth-keys/rotate`    | Change | Refresh the fragment above                                                                                                                                           |

### Tests

For each endpoint: every role that may use it and one that may not, the empty state, and escaping of names. Also check that `/api/navigation` never names an organisation the person is not in, and that no page contains a session ID.

## Design-system requirements

All in `public/assets/main.css`, as CSS custom properties + plain selectors. No preprocessor, no utility framework.

- **Tokens**: colour (background, surface, text, muted text, border, accent, success, danger, warning — every text/background pair ≥ 4.5:1, every control border/focus ring ≥ 3:1 per A5), a 4px-base spacing scale, a small type scale (system font stack stays), radius, shadow, focus-ring (A6).
- **Components** (each with default / hover / focus-visible / disabled / busy states):
  - Buttons — keep the three semantic variants and **keep the class names** `.btn-safe` / `.btn-danger` / `.btn-save` (the rename cost across ~50 fragment files outweighs nicer names; see contract). Add a quiet/secondary variant for non-primary actions (e.g. Deny, Cancel, row actions that aren't destructive). Min target size per A11. Full-width only inside narrow auth cards; auto-width in dashboards.
  - Inputs + `.form-group` — labels above, hint/error slots wired for `aria-describedby` (A13), `:user-invalid` styling.
  - Status messages — `.result-area` as live region (A1) with `.result-positive` / `.result-negative` keeping their class names, gaining icon/prefix (A4).
  - Badges — define `.badge` + semantic variants to replace the dead Bootstrap classes (F9).
  - Tables/lists — responsive behaviour on narrow screens (decision: horizontal scroll wrapper vs stacked rows — designer's call, applied consistently).
  - Sidebar (sections, current item, organisation switcher, small-screen menu), cards (org directory), section headers (replacing the `grid-header` float-ish layout), danger zone, `<details>/<summary>`, skip link, visually-hidden utility.
  - Loading indicator — CSS-based, reduced-motion-aware (A7), decorative (A12).
- **Dark mode** via `prefers-color-scheme` is cheap once tokens exist — SHOULD, decided in the design phase (Open question).
- **Print/no-JS**: pages must render readable, properly labelled forms before HTMX loads; HTMX progressively enhances.

## Accessibility requirements (normative)

The execution phase MUST satisfy, on every page and fragment:

1. **Landmarks & headings** — `<main>` everywhere; logical heading order, no skips (A2, F11).
2. **Skip link** on pages with the sidebar (A3).
3. **Status messages** announced via pre-existing live regions; errors perceivable without colour (A1, A4 — WCAG 4.1.3, 1.4.1).
4. **Contrast** — 4.5:1 text, 3:1 non-text (A5 — 1.4.3, 1.4.11).
5. **Visible focus** on all interactive elements (A6 — 2.4.7).
6. **Reduced motion** respected by every animation (A7).
7. **Forms** — persistent labels, programmatic hint/error association, correct `autocomplete`/`inputmode` everywhere (A13, F6 — 1.3.5, 3.3.1–3.3.3).
8. **Named actions** — every row action and confirm identifies its object (A10, F12 — 2.4.6).
9. **Target size** ≥ 24×24 CSS px (A11 — 2.5.8).
10. **Unique, front-loaded page titles** (F13 — 2.4.2).
11. **Keyboard-only completion** of every flow in the [Verification](#verification) matrix (2.1.1, no traps).
12. **Tables** with captions and header scope (A9 — 1.3.1).

## The fragment class contract

The CSS classes are a contract between `main.css` and **~50 TypeScript files** that emit HTML (every `functions/api/**` list/status endpoint, the page shells in `functions/`, and helpers in `src/utilities/` — notably `responses.ts`, `members-endpoint.ts`, `login-response.ts`, `oauth-authorize.ts`, `error-page.ts`). Rules for the execution phase:

- **Keep existing class names working** (`.btn-*`, `.result-*`, `.container`, `.grid-container`, `.form-group`, `.spacer-*`, `.tfa-*`): restyle behind the names. New classes are **additive**.
- A rename or removal is allowed only with a lockstep sweep of all emitters in the same stage, verified by grep (the HTMX-4 migration's lesson: fragments are easy to miss — its execution notes found 10 stragglers).
- Centralise message markup in `src/utilities/responses.ts` so A1/A4 land in one place; hand-rolled `result-positive`/`result-negative` strings in endpoints migrate to the helpers as they're touched.
- Fragment markup changes (captions, `aria-label`s, badges) count as UI work and belong to this phase; fragment _behaviour_ (status codes, envelopes, auth) does not.

## Staging (future execution phase)

Each stage ships independently, building its part of [Endpoints the pages need](#endpoints-the-pages-need) before the pages that use it; `npm run lint && npm run build && npm test` green at every step.

- [ ] **Stage 1 — Design system.** Rewrite `main.css` (tokens + components) keeping all existing class names rendering sensibly; define `.badge` variants and resolve `form-input` (F9); new loading indicator (A7, A12); focus styles (A6); palette (A5). Add the stylesheet + viewport to the consent screen and error page (F10) — markup otherwise untouched. Lowest-risk, highest-coverage stage.
- [ ] **Stage 2 — Message + fragment groundwork.** `responses.ts` helpers gain live-region/non-colour state (A1, A4); fragment sweep for captions, scope, named actions, confirms, empty states (A9–A11, F12).
- [ ] **Stage 3 — Signed-out flow.** Root redirect (F1, deletes `index.html`'s index); rebuild login, register, 2FA, reset ×2, password-upgrade, logout-as-confirmation (F2, F5–F7, F13, A13, A14).
- [ ] **Stage 4 — Sidebar and your pages.** `/api/navigation` with tests for each role, the sidebar, organisation switcher, account menu and skip link in `signedInPage`, then Emails, Security and Organisations: remove Stored Data + Refresh buttons (F2–F4, F8, A2, A3). Delete `public/account.html` and remove the `/account` entries from `functions/_middleware.ts` and `run_worker_first`. Sign-in lands on `/account/emails` until stage 5.
- [ ] **Stage 5 — My apps.** Add `app_link` and `app_homepage` to `sql/apps.sql`, `src/apps.ts` and the operator's app forms; a function that lists a person's apps, with tests that it agrees with `checkAppAccess`; its fragment and the `/apps` page; and the route that opens an app through an organisation, with the consent screen's use of it. Then change the default destination after sign-in, and for signed-in visitors to `/`, `/login` and `/register`, from `/account/emails` to `/apps`.
- [ ] **Stage 6 — Organisation surfaces.** Split the org page into Overview, People, Teams and Settings (h1, role descriptions, danger zone — F11); restyle Apps and Billing; invite, federated-signup, consent-screen content polish.
- [ ] **Stage 7 — Operator pages.** Restyle Apps & pricing; add Subscriptions & usage, and System.
- [ ] **Stage 8 — Verification pass.** The full matrix below; fix-forward.

## Verification

Unit tests cover none of this (they run in Node, no browser); several fragment tests assert emitted HTML and **will** need updating alongside markup changes. Manual gates per stage:

- [ ] **Keyboard-only walkthrough** of every flow: register → verify email → login (password / passkey / provider) → 2FA (+ bypass) → my apps (open one) → sidebar and small-screen menu → your pages → org create/manage → invite accept → apps → billing → operator pages → consent approve+deny → logout → reset → password-upgrade.
- [ ] **Sidebar per role**: guest, member, team lead, billing, admin, owner, operator, and someone in two organisations each see the right items, and a typed URL for a hidden page is refused. Two tabs showing two organisations never affect each other.
- [ ] **Screen reader smoke test** (NVDA/Firefox and VoiceOver/Safari): every form submission's outcome is announced; lists are navigable tables; headings/landmarks navigate sensibly.
- [ ] **axe-core (or Lighthouse a11y) clean** on every page incl. server-rendered ones and the consent screen.
- [ ] **Reduced-motion, 200% zoom, and 320px-wide** checks.
- [ ] **Dark mode contrast re-check** (if adopted).
- [ ] `npm run lint && npm run build && npm test` after each stage; grep-sweep for orphaned class names after any rename.

## Open questions / decisions for the design phase

- **Dark mode** now (tokens make it cheap) or as a follow-up?
- **Password visibility toggle** on password fields (small vanilla-JS module) — include or skip?
- **Table responsive strategy**: scroll wrapper vs stacked rows.
- **`/api/user/exists` live check on register** intentionally reveals account existence while reset/request hides it. Existing, deliberate behaviour — the UI phase only needs consistent copy; flag if the designer thinks it reads as contradictory.

## Out of scope

- Backend behaviour: endpoints, auth tiers, envelopes, status codes, enumeration posture. The exceptions are the read-only `/api/navigation` fragment and everything listed in [Endpoints the pages need](#endpoints-the-pages-need).
- Key-value UI (excluded by decision, not deferred).
- New operator features beyond the pages listed above.
- Organisation profiles, verified domains and locks ([profiles-and-domains.md](profiles-and-domains.md)), and several signed-in accounts ([account-switching.md](account-switching.md)). Each is its own project, built after this sidebar.
- Email templates and actual email delivery (separate production blocker).
- New features (account deletion UI, org transfer, etc.) — IA leaves room; this phase doesn't build them.
- i18n / translations.
- HTMX version work (Phase 10) and any JS framework adoption (excluded by constraint).
