# Account switching

**Status:** design, for review. Nothing here is built.

Lets one browser stay signed in to several separate Puff accounts and move between them without signing in again.

This is not how someone works with several organisations: one account has a profile in each, as described in [Organisation profiles and verified domains](profiles-and-domains.md). Account switching is for people who keep accounts apart on purpose, such as an operator with a separate admin account. **Build it after profiles,** which remove most of the need for it.

## Switching account and switching organisation

|              | Organisation                            | Account                                   |
| ------------ | --------------------------------------- | ----------------------------------------- |
| What changes | Which profile you use                   | Who you are                               |
| Kept in      | The web address, so two tabs can differ | A cookie, so every tab changes            |
| Control      | Switcher at the top of the sidebar      | Account menu at the bottom of the sidebar |

## Behaviour

- **The account menu,** at the bottom of the sidebar, holds only Switch account, Sign in to another account, and Log out. Personal pages stay in the sidebar's You section.
- **Sign in to another account** opens `/login` and needs a full sign-in, including 2FA. A browser holds up to five accounts.
- **Switching** opens `/apps` as the other account. An expired session is shown as signed out, and choosing it opens `/login` with its address filled in.
- **Log out** ends the current session and shows the remaining accounts to choose from. It never moves to another account by itself. **Log out of all** ends every session in this browser.
- **Bookmarks:** if the current account is not in the organisation in the address but another signed-in account is, the page offers to switch. It does not switch by itself.
- **Signing in to an app** asks which account to use when more than one is signed in. The OIDC parameter `prompt=select_account` always asks.

## Approaches considered

| Approach                                  | Why not, or why                                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| An account number in every address        | Tabs could use different accounts, but every link, page and endpoint would have to carry it    |
| One session that owns several accounts    | Changes what a session is throughout the code, and one stolen session would open every account |
| **Separate sessions in cookies (chosen)** | Existing session checks do not change. The cost is that old tabs need the protection below     |

## How it works

- `session_token` stays the current account's session, so nothing that reads it changes.
- A second `HttpOnly` cookie, `other_sessions`, holds up to four more session IDs, with the same `Secure` and `SameSite` settings.
- `POST /api/session/switch` takes an account's `user_uuid`, finds its session among the cookies, verifies it, then swaps the two. Session IDs are never put in a page.
- Every way of signing in must keep the previous session in `other_sessions`: password, 2FA, 2FA bypass, passkey, password upgrade, linked provider and new federated account. Signing in to an account that is already held replaces its old session.

### Endpoints

| Endpoint                       | State  | What it does                                                                        |
| ------------------------------ | ------ | ----------------------------------------------------------------------------------- |
| `GET /api/session/accounts`    | New    | The account menu's list: each signed-in account's address, and which are signed out |
| `POST /api/session/switch`     | New    | Switches account, then opens `/apps` or a checked page on this site                 |
| `POST /api/session/logout-all` | New    | Ends every session held by this browser                                             |
| `POST /api/user/logout`        | Change | Ends the current session and opens the account chooser if others remain             |
| `/login`                       | Change | Lets someone who is signed in add another account; today it sends them away         |
| `/oauth/authorize`             | Change | Asks which account to use, and supports `prompt=select_account`                     |

### Old tabs

After a switch, a page opened as one account could submit a form as another.

- Each signed-in page carries a short hash of the session it was opened with, and sends it with every HTMX request. The consent form carries it as a hidden field.
- If the hash does not match the current session, the server refuses before doing anything, and the page says "You switched account in another tab" with a Reload button.
- Signing in to the same account again also changes the hash, so old tabs ask for a reload then too.

## Stages

- [ ] **1. Old-tab protection.** Useful already, because signing out and in as someone else has the same problem today.
- [ ] **2. Several sessions.** The cookie, switching, adding, and both kinds of log out.
- [ ] **3. Choosing an account.** At app sign-in, and for a bookmark that belongs to another account.

No database change is needed.

## Must be tested

- A form opened as one account is refused after switching to another.
- Every way of signing in keeps the other accounts.
- Switching to an expired, ended or disabled account's session fails and removes it.
- Log out leaves the other sessions working, and Log out of all ends each one in the database, not only in the browser.
- An operator's admin pages are refused after switching to an ordinary account.
