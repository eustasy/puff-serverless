// Who in an organisation can use an app, and on which tier. An access list is
// made of `app_assignments`: each gives a tier to a built-in group, a team or a
// person.

import type { TierKind } from "./app-tiers.js"
import { ENTITLED_STATUSES } from "./billing.js"
import { assertGranteeInOrg } from "./entitlements.js"
import { type GroupName, groupLabel } from "./groups.js"
import { dbError } from "./utilities/db-error.js"
import { Rollback, runInTransaction } from "./utilities/transaction.js"

export type Grantee = { type: "group"; group: GroupName } | { type: "team"; team_uuid: string } | { type: "user"; user_uuid: string }

export interface AssignmentView {
  app_assignment_uuid: string
  tier: string
  type: "group" | "team" | "person"
  /** `group:<name>`, `team:<uuid>` or `user:<uuid>`. */
  grantee: string
  /** Not escaped. */
  label: string
  /** How many people the entry covers, including any covered by another entry too. */
  people: number
}

// Everyone the access list covers, once per entry that covers them, for the
// organisation in $1 and the app in $2. WINNER then picks one entry per person.
const COVERED = `covered AS (
  SELECT om.user_uuid, a.tier, 3 AS rank FROM app_assignments a
    JOIN organisation_members om ON om.org_uuid = a.org_uuid
     AND ((a.group_name = 'everyone' AND om.role <> 'guest') OR a.group_name = om.role)
   WHERE a.org_uuid = $1 AND a.app_uuid = $2
  UNION ALL
  SELECT tm.user_uuid, a.tier, 2 AS rank FROM app_assignments a
    JOIN teams t ON t.team_uuid = a.team_uuid AND t.org_uuid = a.org_uuid
    JOIN team_members tm ON tm.team_uuid = t.team_uuid
   WHERE EXISTS (SELECT 1 FROM organisation_members om WHERE om.org_uuid = a.org_uuid AND om.user_uuid = tm.user_uuid)
     AND a.org_uuid = $1 AND a.app_uuid = $2
  UNION ALL
  SELECT a.user_uuid, a.tier, 1 AS rank FROM app_assignments a
   WHERE a.org_uuid = $1 AND a.app_uuid = $2 AND a.user_uuid IS NOT NULL
     AND EXISTS (SELECT 1 FROM organisation_members om WHERE om.org_uuid = a.org_uuid AND om.user_uuid = a.user_uuid)
), priced AS (
  SELECT c.user_uuid, c.tier, c.rank, p.price_cents
    FROM covered c LEFT JOIN billing_pricing p ON p.app_uuid = $2 AND p.tier = c.tier
)`
const WINNER = "rank ASC, price_cents DESC NULLS LAST, tier ASC"

export interface AppAccess {
  allowed: boolean
  /** Null for a free app, or when access is refused. */
  tier: string | null
  kind: TierKind | null
}

/** The tier a person has the app on, or null when nothing on the access list covers them. */
export async function resolveTier(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string,
  user_uuid: string
): Promise<Envelope<{ tier: string | null; kind: TierKind | null }>> {
  try {
    const { rows } = await dbClient.query(
      `WITH ${COVERED}
       SELECT tier, (SELECT t.kind FROM app_tiers t WHERE t.app_uuid = $2 AND t.tier = priced.tier) AS kind
         FROM priced WHERE user_uuid = $3 ORDER BY ${WINNER} LIMIT 1`,
      [org_uuid, app_uuid, user_uuid]
    )
    return { success: true, tier: rows[0]?.tier ?? null, kind: rows[0]?.kind ?? null, status: 200 }
  } catch (error) {
    return dbError("resolveTier", "Could not check app access.", error)
  }
}

const REFUSED = { success: true, allowed: false, tier: null, kind: null, status: 200 } as const

/**
 * Whether a person can use an app through an organisation: the one check that
 * every sign-in and token refresh makes. A free app is open to anyone. Any
 * other needs an active organisation with an active or trialing subscription,
 * and a place on its access list. Using more than has been paid for does not
 * matter here; see src/seats.ts.
 */
export async function checkAppAccess(
  dbClient: DbClient,
  app: { app_uuid: string; app_free: boolean },
  org_uuid: string | null,
  user_uuid: string
): Promise<Envelope<AppAccess>> {
  if (app.app_free) return { success: true, allowed: true, tier: null, kind: null, status: 200 }
  if (!org_uuid) return REFUSED
  try {
    const { rowCount } = await dbClient.query(
      `SELECT 1 FROM organisations o
        WHERE o.org_uuid = $1 AND o.org_active = TRUE
          AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.org_uuid = o.org_uuid AND s.app_uuid = $2 AND s.status = ANY($3))`,
      [org_uuid, app.app_uuid, ENTITLED_STATUSES]
    )
    if (!rowCount) return REFUSED
  } catch (error) {
    return dbError("checkAppAccess", "Could not check app access.", error)
  }
  const found = await resolveTier(dbClient, org_uuid, app.app_uuid, user_uuid)
  if (!found.success) return found
  return found.tier ? { success: true, allowed: true, tier: found.tier, kind: found.kind, status: 200 } : REFUSED
}

/** The organisations a person can use a licensed app through, by the same rules as {@link checkAppAccess}. */
export async function listAccessibleOrgs(
  dbClient: DbClient,
  app_uuid: string,
  user_uuid: string
): Promise<Envelope<{ orgs: { org_uuid: string; org_name: string }[] }>> {
  let candidates: { org_uuid: string; org_name: string }[]
  try {
    const { rows } = await dbClient.query(
      `SELECT DISTINCT o.org_uuid, o.org_name FROM organisations o
         JOIN organisation_members om ON om.org_uuid = o.org_uuid AND om.user_uuid = $1
        WHERE o.org_active = TRUE
          AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.org_uuid = o.org_uuid AND s.app_uuid = $2 AND s.status = ANY($3))
        ORDER BY o.org_name ASC, o.org_uuid ASC`,
      [user_uuid, app_uuid, ENTITLED_STATUSES]
    )
    candidates = rows
  } catch (error) {
    return dbError("listAccessibleOrgs", "Could not list organisations.", error)
  }
  const orgs: typeof candidates = []
  for (const org of candidates) {
    const found = await resolveTier(dbClient, org.org_uuid, app_uuid, user_uuid)
    if (!found.success) return found
    if (found.tier) orgs.push(org)
  }
  return { success: true, orgs, status: 200 }
}

/** How many people are on each tier of the access list. Tiers that cover nobody are included as 0. */
export async function countPeopleByTier(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string
): Promise<Envelope<{ people: Record<string, number> }>> {
  try {
    const { rows } = await dbClient.query(
      `WITH ${COVERED}, chosen AS (
         SELECT DISTINCT ON (user_uuid) user_uuid, tier FROM priced ORDER BY user_uuid, ${WINNER}
       )
       SELECT listed.tier, count(chosen.user_uuid) AS people
         FROM (SELECT DISTINCT tier FROM app_assignments WHERE org_uuid = $1 AND app_uuid = $2) listed
         LEFT JOIN chosen ON chosen.tier = listed.tier
        GROUP BY listed.tier ORDER BY listed.tier ASC`,
      [org_uuid, app_uuid]
    )
    return { success: true, people: Object.fromEntries(rows.map((row) => [row.tier, Number(row.people)])), status: 200 }
  } catch (error) {
    return dbError("countPeopleByTier", "Could not count people with access.", error)
  }
}

/** The access list, groups first, then teams, then people. */
export async function listAssignments(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string
): Promise<Envelope<{ assignments: AssignmentView[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT a.app_assignment_uuid, a.tier, a.group_name, a.team_uuid, a.user_uuid, o.org_name,
              COALESCE(t.team_name, e.email_address, u.user_name) AS name,
              CASE
                WHEN a.group_name IS NOT NULL THEN (
                  SELECT count(DISTINCT om.user_uuid) FROM organisation_members om
                   WHERE om.org_uuid = a.org_uuid
                     AND ((a.group_name = 'everyone' AND om.role <> 'guest') OR a.group_name = om.role))
                WHEN a.team_uuid IS NOT NULL THEN (
                  SELECT count(DISTINCT tm.user_uuid) FROM team_members tm
                    JOIN organisation_members om ON om.org_uuid = a.org_uuid AND om.user_uuid = tm.user_uuid
                   WHERE tm.team_uuid = a.team_uuid)
                ELSE (
                  SELECT count(DISTINCT om.user_uuid) FROM organisation_members om
                   WHERE om.org_uuid = a.org_uuid AND om.user_uuid = a.user_uuid)
              END AS people
         FROM app_assignments a
         JOIN organisations o ON o.org_uuid = a.org_uuid
         LEFT JOIN teams t ON t.team_uuid = a.team_uuid
         LEFT JOIN users u ON u.user_uuid = a.user_uuid
         LEFT JOIN emails e ON e.user_uuid = a.user_uuid AND e.is_primary = TRUE
        WHERE a.org_uuid = $1 AND a.app_uuid = $2
        ORDER BY a.group_name IS NULL, a.team_uuid IS NULL, name ASC, a.group_name ASC`,
      [org_uuid, app_uuid]
    )
    const assignments = (rows as (AppAssignmentRow & { org_name: string; name: string | null; people: string })[]).map(
      (row): AssignmentView => ({
        app_assignment_uuid: row.app_assignment_uuid,
        tier: row.tier,
        type: row.group_name ? "group" : row.team_uuid ? "team" : "person",
        grantee: row.group_name ? `group:${row.group_name}` : row.team_uuid ? `team:${row.team_uuid}` : `user:${row.user_uuid}`,
        label: row.group_name ? groupLabel(row.group_name, row.org_name) : (row.name ?? "Unknown"),
        people: Number(row.people),
      })
    )
    return { success: true, assignments, status: 200 }
  } catch (error) {
    return dbError("listAssignments", "Could not list app access.", error)
  }
}

/** Everyone in an organisation, guests included, to choose from. Labels are not escaped. */
export async function listPeople(
  dbClient: DbClient,
  org_uuid: string
): Promise<Envelope<{ people: { user_uuid: string; label: string }[] }>> {
  try {
    const { rows } = await dbClient.query(
      `SELECT DISTINCT om.user_uuid, u.user_name, e.email_address FROM organisation_members om
         JOIN users u ON u.user_uuid = om.user_uuid
         LEFT JOIN emails e ON e.user_uuid = om.user_uuid AND e.is_primary = TRUE
        WHERE om.org_uuid = $1 ORDER BY u.user_name ASC, om.user_uuid ASC`,
      [org_uuid]
    )
    const people = rows.map((row) => ({
      user_uuid: row.user_uuid,
      label: row.email_address ? `${row.user_name} (${row.email_address})` : row.user_name,
    }))
    return { success: true, people, status: 200 }
  } catch (error) {
    return dbError("listPeople", "Could not list the organisation's people.", error)
  }
}

/** Gives a group, team or person the app on a tier, or changes the tier they are listed with. */
export async function setAssignment(
  dbClient: DbClient,
  app_uuid: string,
  org_uuid: string,
  grantee: Grantee,
  tier: string,
  added_by: string
): Promise<Envelope<{ created: boolean }>> {
  type Result = Envelope<{ created: boolean }>
  const group = grantee.type === "group" ? grantee.group : null
  const team_uuid = grantee.type === "team" ? grantee.team_uuid : null
  const user_uuid = grantee.type === "user" ? grantee.user_uuid : null
  try {
    return await runInTransaction(dbClient, async (): Promise<Result> => {
      const declared = await dbClient.query("SELECT 1 FROM app_tiers WHERE app_uuid = $1 AND tier = $2 LIMIT 1", [app_uuid, tier])
      if (declared.rows.length === 0) {
        throw new Rollback<Result>({ success: false, message: "Choose one of this app's tiers.", status: 400 })
      }
      if (grantee.type !== "group") {
        const inOrg = await assertGranteeInOrg(dbClient, org_uuid, grantee)
        if (!inOrg.success) throw new Rollback<Result>(inOrg)
      }
      const existing = await dbClient.query(
        "SELECT 1 FROM app_assignments WHERE org_uuid = $1 AND app_uuid = $2 AND grantee_id = $3 LIMIT 1",
        [org_uuid, app_uuid, group ?? team_uuid ?? user_uuid]
      )
      await dbClient.query(
        `INSERT INTO app_assignments (app_assignment_uuid, org_uuid, app_uuid, tier, group_name, team_uuid, user_uuid, added_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (org_uuid, app_uuid, grantee_id) DO UPDATE SET tier = excluded.tier`,
        [crypto.randomUUID(), org_uuid, app_uuid, tier, group, team_uuid, user_uuid, added_by]
      )
      const created = existing.rows.length === 0
      return { success: true, created, status: created ? 201 : 200 }
    })
  } catch (error) {
    return dbError("setAssignment", "Could not save app access.", error)
  }
}

/** Removes an entry. One that belongs to another organisation or app is not found. */
export async function removeAssignment(
  dbClient: DbClient,
  org_uuid: string,
  app_uuid: string,
  app_assignment_uuid: string
): Promise<Envelope<{ grantee_id: string; tier: string }>> {
  try {
    const { rows } = await dbClient.query(
      `DELETE FROM app_assignments WHERE app_assignment_uuid = $1 AND org_uuid = $2 AND app_uuid = $3
       RETURNING grantee_id, tier`,
      [app_assignment_uuid, org_uuid, app_uuid]
    )
    const removed = rows[0] as { grantee_id: string; tier: string } | undefined
    if (!removed) return { success: false, message: "Access entry not found.", status: 404 }
    return { success: true, grantee_id: removed.grantee_id, tier: removed.tier, status: 200 }
  } catch (error) {
    return dbError("removeAssignment", "Could not remove app access.", error)
  }
}
