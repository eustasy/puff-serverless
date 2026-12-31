import { type AssignmentView, listAssignments, listPeople } from "../../../../../../../src/app-access.js"
import { listTiers } from "../../../../../../../src/app-tiers.js"
import { groupLabel, GROUPS } from "../../../../../../../src/groups.js"
import { readOrganisation } from "../../../../../../../src/organisations.js"
import { can } from "../../../../../../../src/permissions.js"
import { listTeams } from "../../../../../../../src/teams.js"
import { actionButton } from "../../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../../src/utilities/escape.js"
import { orgApp, refuseReader } from "../../../../../../../src/utilities/org-apps.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../../src/utilities/responses.js"

const TARGET = "#app-access-message"

const option = (value: string, label: string, selected = false): string =>
  `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(label)}</option>`

/** Who can use the app and on which tier, with forms to change it for those who may. */
export const onRequestGet: Handler<"org_uuid" | "app_uuid"> = async (context) => {
  const refused = refuseReader(context)
  if (refused) return refused
  const dbClient = context.data.dbClient!
  const { org_uuid, app, api } = orgApp(context)
  const access = await listAssignments(dbClient, org_uuid, app.app_uuid)
  if (!access.success) return resultNegative(access.message, access.status)
  const tiers = await listTiers(dbClient, app.app_uuid)
  if (!tiers.success) return resultNegative(tiers.message, tiers.status)
  const editable = can(context.data.orgRoles ?? [], "org:entitlements:write")

  const tierOptions = (chosen?: string) => tiers.tiers.map((tier) => option(tier.tier, tier.label, tier.tier === chosen)).join("")
  const row = (entry: AssignmentView): string => {
    const label = escapeHtml(entry.label)
    const tierLabel = escapeHtml(tiers.tiers.find((tier) => tier.tier === entry.tier)?.label ?? entry.tier)
    const people = entry.type === "person" && entry.people > 0 ? "" : `${entry.people} ${entry.people === 1 ? "person" : "people"}`
    const actions = editable
      ? `<td>
          <form hx-post="${escapeHtml(api)}/access/set" hx-target="${TARGET}" hx-swap="innerHTML">
            <input type="hidden" name="grantee" value="${escapeHtml(entry.grantee)}">
            <select name="tier" aria-label="Tier for ${label}">${tierOptions(entry.tier)}</select>
            <button type="submit" class="btn-save" aria-label="Save the tier for ${label}">Save</button>
          </form>
        </td>
        <td>${actionButton({
          url: `${api}/access/remove`,
          target: TARGET,
          label: "Remove",
          describedAs: `Remove access for ${entry.label}`,
          confirm: `Remove access for ${entry.label}? Anyone not covered by another entry loses the app within an hour.`,
          className: "btn-danger",
          fields: { app_assignment_uuid: entry.app_assignment_uuid },
        })}</td>`
      : `<td>${tierLabel}</td>`
    return `<tr><td>${label}</td><td>${entry.type}</td><td>${people}</td>${actions}</tr>`
  }
  const table =
    access.assignments.length > 0
      ? `<table>
          <thead><tr>
            <th scope="col">Who</th><th scope="col">Type</th><th scope="col">People</th><th scope="col">Tier</th>
            ${editable ? '<th scope="col">Actions</th>' : ""}
          </tr></thead>
          <tbody>${access.assignments.map(row).join("")}</tbody>
        </table>`
      : "<p>Nobody has access yet.</p>"
  if (!editable) return htmlResponse(table)
  if (tiers.tiers.length === 0) return htmlResponse(`${table}<p>This app has no tiers to give people yet.</p>`)

  const org = await readOrganisation(dbClient, org_uuid)
  if (!org.success) return resultNegative(org.message, org.status)
  const teams = await listTeams(dbClient, org_uuid)
  if (!teams.success) return resultNegative(teams.message, teams.status)
  const people = await listPeople(dbClient, org_uuid)
  if (!people.success) return resultNegative(people.message, people.status)
  const listed = new Set(access.assignments.map((entry) => entry.grantee))
  const choices = (heading: string, all: [value: string, label: string][]): string => {
    const left = all.filter(([value]) => !listed.has(value))
    return left.length > 0 ? `<optgroup label="${heading}">${left.map(([value, label]) => option(value, label)).join("")}</optgroup>` : ""
  }
  return htmlResponse(`${table}
    <form hx-post="${escapeHtml(api)}/access/set" hx-target="${TARGET}" hx-swap="innerHTML">
      <div class="form-group">
        <label for="access-grantee">Give access to</label>
        <select id="access-grantee" name="grantee" required>
          <option value="">Choose a group, team or person</option>
          ${choices(
            "Groups",
            GROUPS.map((group) => [`group:${group}`, groupLabel(group, org.organisation.org_name)])
          )}
          ${choices(
            "Teams",
            teams.teams.map((team) => [`team:${team.team_uuid}`, team.team_name])
          )}
          ${choices(
            "People",
            people.people.map((person) => [`user:${person.user_uuid}`, person.label])
          )}
        </select>
      </div>
      <div class="form-group">
        <label for="access-tier">Tier</label>
        <select id="access-tier" name="tier">${tierOptions()}</select>
      </div>
      <button type="submit" class="btn-save">Add</button>
    </form>
    <p><small>Someone listed more than once gets the tier of their own entry, then their team's, then their group's.</small></p>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
