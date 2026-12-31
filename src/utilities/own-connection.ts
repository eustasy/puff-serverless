import { Client } from "pg"

/**
 * Runs `work` on a database connection of its own, for anything that outlives a
 * request (`waitUntil`) or has none (cron): the request's connection is closed
 * as soon as the response is ready. Never throws; failures are logged under
 * `label`.
 */
export async function withOwnConnection(env: Env, label: string, work: (dbClient: DbClient) => Promise<void>): Promise<void> {
  if (!env.HYPERDRIVE?.connectionString) {
    console.error(`${label}: HYPERDRIVE binding missing; skipping.`)
    return
  }
  const client = new Client(env.HYPERDRIVE.connectionString)
  try {
    await client.connect()
    await work(client)
  } catch (error) {
    console.error(`${label}: unexpected error:`, error)
  } finally {
    try {
      await client.end()
    } catch (endError) {
      console.error(`${label}: error closing DB client:`, endError)
    }
  }
}
