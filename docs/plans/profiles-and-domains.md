# Organisation profiles and verified domains

**Status:** design, for review. Nothing here is built.

One Puff account can belong to several organisations. This gives it a separate **profile** in each one: the name and email address that organisation, and the apps used through it, see. An organisation can prove it owns an email domain, add people on that domain automatically, and lock the profiles of its own staff. A lock never reaches the rest of the person's account or their other profiles.

## Goals

- Someone who works with two organisations uses one account, and each organisation sees only the name and address meant for it.
- An organisation controls how its own staff appear, without owning their account.
- A web address that depends on the organisation names it, so a bookmark always opens the right profile.

## Not goals

- Organisations owning, taking over, disabling or deleting accounts.
- Stopping people from joining other organisations.
- Single sign-on from an organisation's own identity provider (SAML, SCIM).

## Approaches considered

| Approach                                  | Why not, or why                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts owned by an organisation         | Existing accounts would need converting, and someone with two such employers would need two accounts                                    |
| Locks on the whole account, set by domain | One organisation's rules would limit the person's other organisations and personal sign-in                                              |
| **A profile per organisation (chosen)**   | One account, and each lock stays inside the organisation that set it. The cost is that every place showing a name must choose a profile |

## Profiles

Everyone in an organisation, guests included, has one profile there.

| Belongs to the profile              | Belongs to the account                                      |
| ----------------------------------- | ----------------------------------------------------------- |
| Name shown to the organisation      | Personal name                                               |
| Email address shown to it           | All email addresses, and which one is primary               |
| Roles, teams and app access (today) | Password, 2FA, passkeys, linked sign-in providers, sessions |

- **The address** must be one the account has verified. Joining sets it to the invited address if the account has verified it, and otherwise to the primary address. The join page shows which name and address will be used before the person agrees.
- **An address used by a profile** cannot be removed from the account until that profile uses another one. If the profile is locked, the person has to leave the organisation first.
- **Leaving or being removed** deletes the profile. The account, its addresses and its other profiles stay.
- **The personal profile** is the account's own name and primary address. It is used for pages and apps with no organisation.

### Where each profile is used

| Place                                                           | Profile                            |
| --------------------------------------------------------------- | ---------------------------------- |
| An organisation's People, Teams and app access lists            | That organisation's                |
| Emails about an organisation's bills                            | That organisation's                |
| `name` and `email` given to an app used through an organisation | The organisation chosen at sign-in |
| `name` and `email` given to a free app                          | Personal                           |

Access tokens already carry the chosen `org_uuid`, so `/oauth/userinfo` can pick the profile without a new claim.

- **`sub` stays the same in every organisation.** An app that stores people by `sub` alone would mix up a person's profiles, so `docs/Operations.md` must tell app developers to use `sub` together with the organisation.
- **`puff:memberships` and `puff:roles` list every organisation a person is in today.** For a token tied to an organisation, limit both to that organisation. Otherwise one employer's app could read about another.

## Verified domains

Owners and admins manage domains in Settings.

1. Add a domain. Puff shows a TXT record: name `_puff.acme.com`, value `puff-verification=<random value>`.
2. Press Check. Puff looks the record up over DNS-over-HTTPS from the Worker.
3. Puff looks again every day. If the record is missing for 7 days in a row, the domain lapses and owners and admins are emailed.

- **A domain belongs to one organisation at a time.** Several may be waiting to verify the same one, and the first to succeed gets it. Another organisation can take it only after it has lapsed.
- **Only exact matches count.** `acme.com` does not cover `eu.acme.com`, which can be added separately.
- **Public email domains need no block list,** because nobody can add the DNS record to `gmail.com`.
- **When a domain lapses,** automatic joining and automatic verification stop. Locks stay as they are, so a DNS mistake does not unlock anyone.

## Domain settings

```text
acme.com                                          Verified
[ ] Add people with an acme.com address automatically
```

For the organisation as a whole, once it has a verified domain:

```text
[ ] Staff profiles must use one of our verified domains
[ ] Only admins can change staff names
[ ] Staff cannot use a linked sign-in provider to open this organisation
```

"Staff" means everyone who is not a guest. Someone holding `guest` alongside another role is staff. Contractors are invited as guests. All settings start off.

### Adding people automatically

- It happens when an account **verifies** an address on the domain. An unverified address does nothing, or anyone could register `ceo@acme.com` and walk in.
- They join as `member`, never with a higher role. They are told which organisation they joined and what it can see.
- Someone whose address was verified before the setting was turned on is offered the organisation on their Organisations page, and is not added silently.
- Someone who leaves or is removed is not added or offered again. They can still be invited.
- The setting warns that new people can use paid seats when an app is open to everyone in the organisation. The bill still changes only when someone accepts a higher number.

### Locks

- **Address:** the profile's address must be on one of the organisation's verified domains, and only changes between those. The account can have any other addresses.
- **Name:** the person sees the name but cannot edit it. Owners and admins edit it on the People page.
- **Linked sign-in:** the organisation's pages, and apps opened through it, need a session started with a password or passkey. A session started with GitHub or Google is asked to sign in again, and still works everywhere else.
- **Staff who do not fit when a lock is turned on keep their access.** If they have one verified address on the domain, their profile switches to it and they are told. The rest are marked on the People page, so that an admin can ask them to add a work address or make them a guest. New staff must fit before they join.

### Invitations

An invited address is verified automatically only if the organisation inviting it has verified its domain and the domain has not lapsed. Accepting then adds the address to the account that accepts and uses it for the profile.

- Without a verified domain, the address must be verified by email as it is today. The invitations list puts each token in its HTML, so an admin could otherwise mark an address they do not control as verified.
- If the address already belongs to another account, refuse and say so without naming the account.

## Account recovery

This must ship with profiles. An organisation controls the mailboxes on its domain, and today a password reset can be sent to any address on an account, even an unverified one. Without a change, a former employer could reset the password and reach the person's other organisations.

- An address on an organisation's verified domain works for password resets and 2FA bypass **only if it is the account's primary address**.
- Any other address must be verified before it works for either. A new account's own primary address is the exception for password resets, as today.
- Someone whose only address is a work address is asked to add a personal one and make it primary, when they join and on their Emails page. It is advice, not a requirement.

A lock is not proof that someone still has their work mailbox. Removing them from the organisation is what ends their access.

## Pages

Every page that changes with the organisation has the organisation in its address.

| Page                                | Change                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `/organisations/:org_uuid/profile`  | New. Your name and address in this organisation, what is locked, and Leave       |
| `/organisations/:org_uuid/people`   | Shows profile names and addresses; admins edit names; marks staff who do not fit |
| `/organisations/:org_uuid/settings` | Domains and locks                                                                |
| `/account/emails`                   | Personal name, and which profile uses each address                               |
| `/organisations`                    | Offers from verified domains, with Join and No thanks                            |
| `/invite`                           | Shows the name and address the organisation will see                             |

The sidebar's organisation section gains **My profile**, shown to everyone in the organisation, guests included.

The last owner cannot leave, by the rule that already stops them being removed.

## Data

| Table                        | Columns                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `organisation_profiles`      | `org_uuid`, `user_uuid` (together the key), `profile_name`, `email_address`, `updated_at`                                                  |
| `organisation_domains`       | `org_uuid`, `domain` (together the key), `verification_value`, `verified_at`, `last_checked_at`, `failing_since`, `lapsed_at`, `auto_join` |
| `organisation_join_refusals` | `org_uuid`, `user_uuid` (together the key), `created_at`                                                                                   |
| `organisations`              | Three new flags, one for each lock                                                                                                         |
| `sessions`                   | `sign_in_method`: `password`, `passkey` or `provider`                                                                                      |

- A profile is its own table because `organisation_members` has one row for each role.
- A unique index on `domain`, covering only rows that are verified and not lapsed, keeps each domain with one organisation.
- Every way of joining creates the profile, so nothing falls back to the person's own name or address.
- Joining, leaving, profile changes, domain changes and lock changes are all recorded as audit events.

## Endpoints

`:org` stands for `/api/organisations/:org_uuid`. The rules in [Phase 11](phase-11-ui.md#endpoints-the-pages-need) apply.

| Endpoint                                           | Stage | Who                 | What it does                                                                          |
| -------------------------------------------------- | ----- | ------------------- | ------------------------------------------------------------------------------------- |
| `GET :org/profile/read`                            | 2     | `org:view`          | Your name and address here, the addresses you could use, and what is locked           |
| `POST :org/profile/update`                         | 2     | `org:view`          | Changes your own profile, within the locks                                            |
| `POST :org/leave`                                  | 2     | `org:view`          | Removes you and your profile, then opens `/organisations`. Refused for the last owner |
| `POST :org/members/name`                           | 2     | `org:members:roles` | Changes someone's profile name                                                        |
| `POST /api/user/name`                              | 2     | Signed in           | Changes your personal name. Nothing can do this today                                 |
| `GET :org/domains/list`                            | 3     | `org:update`        | Each domain, its state, and the DNS record to add                                     |
| `POST :org/domains/add`, `check`, `remove`         | 3     | `org:update`        | Adds a domain, looks up its record now, or gives it up                                |
| `POST :org/domains/auto-join`                      | 4     | `org:update`        | Turns automatic joining on or off for a domain                                        |
| `GET :org/locks/read`, `POST :org/locks/set`       | 4     | `org:update`        | The three locks, and how many staff would not fit each one                            |
| `GET /api/organisations/offers/list`               | 4     | Signed in           | Organisations your verified addresses let you join                                    |
| `POST /api/organisations/offers/accept`, `decline` | 4     | Signed in           | Joins, or stops offering                                                              |

These also change:

- **Stage 1:** every endpoint that starts a session records how; `/api/password/request` and `/api/2fa/bypass/request` follow the recovery rules.
- **Stage 2:** member, team and app access lists, billing emails, `/oauth/userinfo` and the invitation page use profiles; `/api/email/remove` refuses an address a profile uses, and `/api/email/list` says which.
- **Stage 3:** accepting an invitation can verify its address; the daily cron checks domains again.
- **Stage 4:** `/api/email/verify` can add someone to an organisation; `members/list` marks staff who do not fit; organisation pages, `/oauth/authorize` and the route that opens an app apply the linked sign-in lock.

## Stages

- [ ] **1. Recovery rules and sign-in method.** Limit which addresses can reset a password or bypass 2FA, and record how each session started.
- [ ] **2. Profiles.** The table, the profile page, Leave, and every place that shows a name or address, including what apps are told.
- [ ] **3. Domains.** Verify, recheck daily and lapse; verify invited addresses automatically.
- [ ] **4. Joining and locks.** Automatic joining, offers, and the three locks.

Stage 1 comes first because the domain rule in it has no effect until stage 3, and must already be there when domains arrive.

## Must be tested

- A lock in one organisation changes nothing in the person's other profiles or account.
- An app used through one organisation never receives another's name, address, membership or roles.
- Registering an unverified address on a verified domain does not join anyone.
- An invitation from an organisation without the verified domain verifies nothing.
- A work address that is not primary cannot reset the password or bypass 2FA.
- Two organisations cannot both hold a domain, including when both check at the same moment.
- A failed DNS lookup is not treated as a missing record.

## Open questions

- Should free apps be able to use an organisation's profile, or always the personal one? This design uses the personal one.
- Should an organisation be able to require 2FA for its staff? It would fit beside these locks, but is not included.
