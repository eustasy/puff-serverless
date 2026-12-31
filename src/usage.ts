// Domain module for `usage_events` and `usage_rollups` — records per-event
// usage and aggregates it into daily rollups for billing reconciliation.
//
// `recordUsageEvent` is idempotency-safe: duplicate calls with the same
// (app_uuid, idempotency_key) pair are accepted as success rather than
// errors — the original event already landed.
//
// Each new event is added to its day's rollup in the same statement, so rollups
// are always up to date, including for reports that arrive late.
// `recomputeUsageRollups` rebuilds a day from its events and changes nothing
// when they already agree.

interface RecordUsageEventInput {
  app_uuid: string
  org_uuid: string
  /** Optional — events can be app-level with no authenticated user. */
  user_uuid?: string | null
  metric: string
  quantity: number
  occurred_at: Date | string
  idempotency_key: string
}

/**
 * Insert one usage event into `usage_events`. Generates `event_uuid`
 * internally. Idempotency-safe: a duplicate `(app_uuid, idempotency_key)` is
 * silently treated as success — the caller already recorded the event.
 *
 * Does not emit audit events; the ingest endpoint handles that.
 */
export async function recordUsageEvent(dbClient: DbClient, input: RecordUsageEventInput): Promise<Envelope<{ event_uuid: string }>> {
  const { app_uuid, org_uuid, user_uuid, metric, quantity, idempotency_key } = input

  // --- Input validation ---
  if (!app_uuid) {
    return { success: false, message: "app_uuid is required.", status: 400 }
  }
  if (!org_uuid) {
    return { success: false, message: "org_uuid is required.", status: 400 }
  }
  if (!metric || metric.trim() === "") {
    return {
      success: false,
      message: "metric must be a non-empty string.",
      status: 400,
    }
  }
  if (!Number.isFinite(quantity) || quantity < 0) {
    return {
      success: false,
      message: "quantity must be a finite non-negative number.",
      status: 400,
    }
  }
  if (!idempotency_key) {
    return {
      success: false,
      message: "idempotency_key is required.",
      status: 400,
    }
  }

  let occurred_at_parsed: Date
  if (input.occurred_at instanceof Date) {
    occurred_at_parsed = input.occurred_at
  } else {
    occurred_at_parsed = new Date(input.occurred_at)
  }
  if (isNaN(occurred_at_parsed.getTime())) {
    return {
      success: false,
      message: "occurred_at must be a valid date.",
      status: 400,
    }
  }

  try {
    const event_uuid = crypto.randomUUID()
    const query = `
      WITH event AS (
        INSERT INTO usage_events (
          event_uuid, app_uuid, org_uuid, user_uuid,
          metric, quantity, occurred_at, idempotency_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (app_uuid, idempotency_key) DO NOTHING
        RETURNING event_uuid, app_uuid, org_uuid, metric, quantity, occurred_at
      ), rollup AS (
        INSERT INTO usage_rollups (app_uuid, org_uuid, metric, day, quantity, max_quantity, last_quantity, last_at)
        SELECT app_uuid, org_uuid, metric, occurred_at::DATE, quantity, quantity, quantity, occurred_at FROM event
        ON CONFLICT (app_uuid, org_uuid, metric, day) DO UPDATE SET
          quantity = usage_rollups.quantity + excluded.quantity,
          max_quantity = greatest(usage_rollups.max_quantity, excluded.max_quantity),
          last_quantity = CASE WHEN excluded.last_at >= usage_rollups.last_at THEN excluded.last_quantity ELSE usage_rollups.last_quantity END,
          last_at = greatest(usage_rollups.last_at, excluded.last_at)
        RETURNING 1
      )
      SELECT event_uuid FROM event
    `
    const values = [event_uuid, app_uuid, org_uuid, user_uuid ?? null, metric, quantity, occurred_at_parsed, idempotency_key]

    const result = await dbClient.query(query, values)

    if ((result.rowCount ?? 0) === 0) {
      // Conflict: the event was already recorded on a previous attempt. Treat
      // as success and return the existing event's uuid (a one-off lookup on
      // the rare duplicate path) rather than a misleading placeholder.
      const existing = await dbClient.query(
        `SELECT event_uuid FROM usage_events
          WHERE app_uuid = $1 AND idempotency_key = $2 LIMIT 1`,
        [app_uuid, idempotency_key]
      )
      return {
        success: true,
        event_uuid: existing.rows[0]?.event_uuid ?? "",
        status: 200,
      }
    }

    return { success: true, event_uuid: result.rows[0].event_uuid, status: 201 }
  } catch (error) {
    console.error("Error in recordUsageEvent:", error)
    return {
      error: true,
      message: "Could not record usage event.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Aggregate `usage_events` for a single UTC calendar day into `usage_rollups`.
 * Grouped by `(app_uuid, org_uuid, metric)`, summing `quantity`.
 *
 * Fully idempotent: rerunning for the same day overwrites existing rows.
 *
 * @param dbClient - Injected pg client from middleware.
 * @param day - The UTC date to aggregate. Accepts a `Date` or ISO date string
 *              (`"YYYY-MM-DD"`). Normalised to midnight UTC.
 */
export async function recomputeUsageRollups(dbClient: DbClient, day: Date | string): Promise<Envelope<{ upserted: number }>> {
  // Normalise to a UTC-date string ("YYYY-MM-DD") so CockroachDB's DATE
  // arithmetic is unambiguous regardless of JS's local timezone.
  let dayStr: string
  if (typeof day === "string") {
    // Accept "YYYY-MM-DD" or any ISO string; extract the date part only.
    dayStr = day.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) {
      return {
        success: false,
        message: "day must be a valid ISO date string (YYYY-MM-DD).",
        status: 400,
      }
    }
  } else {
    if (isNaN(day.getTime())) {
      return {
        success: false,
        message: "day must be a valid Date.",
        status: 400,
      }
    }
    // Format as YYYY-MM-DD in UTC.
    dayStr = day.toISOString().slice(0, 10)
  }

  try {
    // Aggregate events for the day window [dayStr 00:00:00 UTC, nextDay 00:00:00 UTC).
    const query = `
      INSERT INTO usage_rollups (app_uuid, org_uuid, metric, day, quantity, max_quantity, last_quantity, last_at)
      SELECT
        app_uuid,
        org_uuid,
        metric,
        $1::DATE AS day,
        SUM(quantity) AS quantity,
        MAX(quantity) AS max_quantity,
        (array_agg(quantity ORDER BY occurred_at DESC, received_at DESC))[1] AS last_quantity,
        MAX(occurred_at) AS last_at
      FROM usage_events
      WHERE occurred_at >= $1::DATE
        AND occurred_at <  $1::DATE + INTERVAL '1 day'
      GROUP BY app_uuid, org_uuid, metric
      ON CONFLICT (app_uuid, org_uuid, metric, day) DO UPDATE
        SET quantity = excluded.quantity, max_quantity = excluded.max_quantity,
            last_quantity = excluded.last_quantity, last_at = excluded.last_at
    `

    const result = await dbClient.query(query, [dayStr])
    return { success: true, upserted: result.rowCount ?? 0, status: 200 }
  } catch (error) {
    console.error("Error in recomputeUsageRollups:", error)
    return {
      error: true,
      message: "Could not recompute usage rollups.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}

/**
 * Operator view: recent usage rollups across all orgs/apps, most recent day
 * first. Optionally filtered by org. For the admin usage dashboard.
 */
export async function listUsageRollups(
  dbClient: DbClient,
  opts: { limit?: number; org_uuid?: string } = {}
): Promise<Envelope<{ rollups: UsageRollupRow[] }>> {
  const limit = opts.limit ?? 500
  try {
    const { rows } = opts.org_uuid
      ? await dbClient.query(
          `SELECT app_uuid, org_uuid, metric, day, quantity, max_quantity
             FROM usage_rollups WHERE org_uuid = $1
            ORDER BY day DESC, app_uuid ASC LIMIT $2`,
          [opts.org_uuid, limit]
        )
      : await dbClient.query(
          `SELECT app_uuid, org_uuid, metric, day, quantity, max_quantity
             FROM usage_rollups
            ORDER BY day DESC, app_uuid ASC LIMIT $1`,
          [limit]
        )
    return { success: true, rollups: rows, status: 200 }
  } catch (error) {
    console.error("Error in listUsageRollups:", error)
    return {
      error: true,
      message: "Could not list usage rollups.",
      details: error instanceof Error ? error.message : String(error),
      status: 500,
    }
  }
}
