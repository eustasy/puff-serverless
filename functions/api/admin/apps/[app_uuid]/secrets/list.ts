import { listAppSecrets } from "../../../../../../src/app-secrets.js"
import { actionButton, apiBase, formatTime, loadApp } from "../../../../../../src/utilities/admin-apps.js"
import { escapeHtml } from "../../../../../../src/utilities/escape.js"
import { htmlResponse, methodNotAllowed, resultNegative } from "../../../../../../src/utilities/responses.js"

const isLive = (secret: AppSecretRow): boolean =>
  secret.secret_expires_at === null || new Date(secret.secret_expires_at).getTime() > Date.now()

function statusText(secret: AppSecretRow): string {
  if (secret.secret_expires_at === null) return "Active"
  return `${isLive(secret) ? "Expires" : "Expired"} ${formatTime(secret.secret_expires_at)}`
}

/** An app's client secrets. The values themselves are never available here. */
export const onRequestGet: Handler<"app_uuid"> = async (context) => {
  const app = await loadApp(context)
  if (app instanceof Response) return app
  const result = await listAppSecrets(context.data.dbClient!, app.app_uuid)
  if (!result.success) return resultNegative(result.message, result.status)
  if (result.secrets.length === 0) return htmlResponse("<p>This app has no secrets, so it cannot sign anyone in.</p>")

  const onlyOneLive = result.secrets.filter(isLive).length === 1
  const warning = onlyOneLive ? ` It is the only active secret, so ${app.app_name} will stop working` : ""

  const actions = (secret: AppSecretRow): string => {
    if (!isLive(secret)) return ""
    const shared = {
      target: "#app-secrets-message",
      className: "btn-danger" as const,
      fields: { app_secret_uuid: secret.app_secret_uuid },
    }
    const expire = actionButton({
      ...shared,
      url: `${apiBase(app.app_uuid)}/secrets/expire`,
      label: "Expire in 7 days",
      describedAs: `Expire ${secret.secret_name} in 7 days`,
      confirm: `Expire the secret ${secret.secret_name} in 7 days?${warning && `${warning} then unless you add another.`}`,
    })
    const revoke = actionButton({
      ...shared,
      url: `${apiBase(app.app_uuid)}/secrets/revoke`,
      label: "Revoke",
      describedAs: `Revoke ${secret.secret_name}`,
      confirm: `Revoke the secret ${secret.secret_name} now?${warning && `${warning} immediately.`}`,
    })
    return `${secret.secret_expires_at === null ? expire : ""}${revoke}`
  }

  const rows = result.secrets
    .map(
      (secret) => `<tr>
        <td>${escapeHtml(secret.secret_name)}</td>
        <td>${formatTime(secret.secret_created_at)}</td>
        <td>${secret.secret_last_used ? formatTime(secret.secret_last_used) : "Never"}</td>
        <td>${statusText(secret)}</td>
        <td>${actions(secret)}</td>
      </tr>`
    )
    .join("")
  return htmlResponse(`<table>
    <thead><tr>
      <th scope="col">Name</th>
      <th scope="col">Created</th>
      <th scope="col">Last used</th>
      <th scope="col">Status</th>
      <th scope="col">Actions</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`)
}

export const onRequest: Handler = async () => methodNotAllowed("GET")
