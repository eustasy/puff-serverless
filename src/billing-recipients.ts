// Who hears about an organisation's bills: its owners and billing members.

/** One verified address for each owner and billing member. */
async function billingRecipients(dbClient: DbClient, org_uuid: string): Promise<string[]> {
  const { rows } = await dbClient.query(
    `SELECT DISTINCT ON (om.user_uuid) om.user_uuid, e.email_address
       FROM organisation_members om
       JOIN emails e ON e.user_uuid = om.user_uuid AND e.is_verified = TRUE
      WHERE om.org_uuid = $1 AND om.role IN ('owner', 'billing')
      ORDER BY om.user_uuid, e.is_primary DESC, e.email_address ASC`,
    [org_uuid]
  )
  return rows.map((row) => row.email_address)
}

/** Emails each of them with `send`. Returns whether at least one was sent. Never throws. */
export async function emailBillingAdmins(
  dbClient: DbClient,
  org_uuid: string,
  send: (to: string, org_name: string) => Promise<Envelope>
): Promise<boolean> {
  let sent = false
  try {
    const org = await dbClient.query("SELECT org_name FROM organisations WHERE org_uuid = $1", [org_uuid])
    for (const to of await billingRecipients(dbClient, org_uuid)) {
      if ((await send(to, org.rows[0]?.org_name ?? "")).success) sent = true
    }
  } catch (error) {
    console.error(`emailBillingAdmins: failed for organisation ${org_uuid}:`, error)
  }
  return sent
}
