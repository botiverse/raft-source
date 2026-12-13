import pg from "pg";
import { sql } from "drizzle-orm";
import { getBoundedAuthDb } from "./index";
import {
  dbActivityCheckErrorsTotal,
  pgActivityMonitorCoverage,
  dbLockWaitingBackends,
  dbOldestXactAgeSeconds,
} from "../metrics";
import { attachPoolClientErrorHandler } from "./pgPoolErrorHandler";

// Reads pg_stat_activity on the primary every 30 s and reports the oldest
// non-idle client transaction age and the count of active client backends
// waiting on a heavyweight lock for over 5 s. Added after the 2026-11-19
// channel-conversion incident (#proj-deploy:1f630e47), where a background job
// held FOR KEY SHARE on users rows inside a multi-minute transaction and
// stalled POST /api/auth/refresh into 15 s statement_timeout HTTP 500s.
//
// Every task reads the same database; alert rules take max() across tasks.
//
// Isolated like replicationSlotMonitor: its own pg.Pool with max 1, outside
// the app pools, so it never takes a connect permit or an app connection, and
// idleTimeoutMillis releases the pooled connection between checks.

export const PG_ACTIVITY_CHECK_INTERVAL_MS = 30_000;
export const PG_ACTIVITY_CHECK_TIMEOUT_MS = 5_000;

export const PG_ACTIVITY_QUERY = `
SELECT GREATEST(
         COALESCE(
           MAX(EXTRACT(EPOCH FROM (clock_timestamp() - xact_start)))
             FILTER (WHERE xact_start IS NOT NULL AND state <> 'idle'),
           0
         ),
         0
       )::float8 AS oldest_xact_age_seconds,
       COUNT(*) FILTER (
         WHERE state = 'active'
           AND wait_event_type = 'Lock'
           AND state_change IS NOT NULL
           AND clock_timestamp() - state_change > interval '5 seconds'
       )::int AS lock_waiting_backends
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND backend_type = 'client backend'`;

export interface PgActivityRow {
  oldest_xact_age_seconds: number | string | null;
  lock_waiting_backends: number | string | null;
}

export interface PgActivityClient {
  query(sql: string): Promise<PgActivityRow[]>;
  end(): Promise<void>;
}

export interface PgActivityMonitorOptions {
  intervalMs?: number;
  timeoutMs?: number;
  createClient?: (connectionString: string, timeoutMs: number) => PgActivityClient;
}

/**
 * DB_ACTIVITY_MONITOR=1/true/on or 0/false/off decides; unset means on only in
 * production (DEPLOYMENT_ENV=production), matching replicationSlotMonitor and
 * latencyProbe so staging or preview Neon computes can still auto-suspend.
 * PGlite never checks.
 */
export function resolvePgActivityMonitorTarget(env: NodeJS.ProcessEnv): string | null {
  const flag = (env.DB_ACTIVITY_MONITOR ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return null;
  const forced = flag === "1" || flag === "true" || flag === "on";
  if (!forced && !env.MONITOR_DATABASE_URL && env.DEPLOYMENT_ENV?.trim() !== "production") return null;
  const url = (env.MONITOR_DATABASE_URL || env.DATABASE_URL)?.trim();
  if (!url || url.startsWith("pglite")) return null;
  return url;
}

const lockEdgesQuery = `SELECT w.pid AS "waiterPid", b.pid AS "blockerPid", b.state, b.usename AS "user",
             b.wait_event_type AS "waitEventType", b.wait_event AS "waitEvent",
             round(extract(epoch FROM now() - b.xact_start))::int AS "transactionAgeSeconds",
             left(md5(coalesce(b.query, '')), 16) AS "queryHash"
      FROM pg_stat_activity w
      CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS bp(pid)
      JOIN pg_stat_activity b ON b.pid = bp.pid
      WHERE w.datname = current_database() AND b.datname = current_database() AND w.wait_event_type = 'Lock' AND w.pid <> pg_backend_pid()
      ORDER BY "transactionAgeSeconds" DESC NULLS LAST
      LIMIT 10`;

function coverage(scope: "all_sessions" | "own_sessions" | "degraded") {
  for (const candidate of ["all_sessions", "own_sessions", "degraded"]) {
    pgActivityMonitorCoverage.set({ scope: candidate }, candidate === scope ? 1 : 0);
  }
}

function samePrimaryEndpoint(primary: string | undefined, monitor: string): boolean {
  if (!primary) return false;
  const a = new URL(primary), b = new URL(monitor);
  const host = (u: URL) => (u.searchParams.get("host") || u.hostname).replace(/-pooler(?=\.)/, "");
  return host(a) === host(b) && a.pathname === b.pathname && (a.port || "5432") === (b.port || "5432");
}

let sharedPool: pg.Pool | undefined;
function statsPool(url: string, timeoutMs: number) {
  if (!sharedPool) {
    sharedPool = new pg.Pool({
      connectionString: url,
      // Existing Neon URLs may omit sslmode. Require TLS there as well.
      ssl: new URL(url).hostname.endsWith(".neon.tech") && !new URL(url).searchParams.has("sslmode")
        ? { rejectUnauthorized: true } : undefined,
      max: 1, connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs, idleTimeoutMillis: 5000,
      allowExitOnIdle: true, application_name: "raft-session-stats",
    });
    sharedPool.on("error", () => coverage("degraded"));
    attachPoolClientErrorHandler(sharedPool, "pg-activity-monitor");
  }
  return sharedPool;
}

async function readStats<Row extends pg.QueryResultRow>(url: string, timeoutMs: number, query: string): Promise<Row[]> {
  const dedicated = Boolean(process.env.MONITOR_DATABASE_URL);
  try {
    if (dedicated && !samePrimaryEndpoint(process.env.DATABASE_URL, url)) throw new Error("Monitoring endpoint mismatch");
    const client = await statsPool(url, timeoutMs).connect();
    try {
      if (dedicated) {
        const check = await client.query<{ ok: boolean }>(`SELECT NOT pg_is_in_recovery()
          AND current_user = 'slock_monitor' AND session_user = current_user
          AND pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS ok`);
        if (!check.rows[0]?.ok) throw new Error("Monitoring login or primary verification failed");
      }
      const queryConfig = { text: query, query_timeout: timeoutMs };
      const result = await client.query<Row>(queryConfig);
      coverage(dedicated ? "all_sessions" : "own_sessions");
      return result.rows;
    } finally { client.release(); }
  } catch (error) {
    coverage("degraded");
    throw error;
  }
}

// Both fixed queries use the same max-one pool. The caller cannot submit SQL
// or use the monitoring login to read an application table.
export async function readSequencerLockEdges(): Promise<Record<string, unknown>[]> {
  const url = process.env.MONITOR_DATABASE_URL;
  if (!url) {
    coverage("own_sessions");
    const side = getBoundedAuthDb(1000);
    if (!side) return [];
    return (await side.execute(sql.raw(lockEdgesQuery))).rows as Record<string, unknown>[];
  }
  return readStats(url, 1000, lockEdgesQuery);
}

function createPgActivityClient(connectionString: string, timeoutMs: number): PgActivityClient {
  return {
    query: () => readStats<PgActivityRow>(connectionString, timeoutMs, PG_ACTIVITY_QUERY),
    async end() {
      const pool = sharedPool;
      sharedPool = undefined;
      if (pool) await pool.end();
    },
  };
}

export function recordPgActivity(rows: PgActivityRow[]): void {
  const row = rows[0];
  if (!row) return;
  const oldestAge = Number(row.oldest_xact_age_seconds ?? 0);
  if (Number.isFinite(oldestAge) && oldestAge >= 0) {
    dbOldestXactAgeSeconds.set(oldestAge);
  }
  const lockWaiting = Number(row.lock_waiting_backends ?? 0);
  if (Number.isFinite(lockWaiting) && lockWaiting >= 0) {
    dbLockWaitingBackends.set(lockWaiting);
  }
}

export function startPgActivityMonitor(
  connectionString: string | null = resolvePgActivityMonitorTarget(process.env),
  options: PgActivityMonitorOptions = {},
): () => void {
  if (!connectionString) return () => undefined;
  const intervalMs = options.intervalMs ?? PG_ACTIVITY_CHECK_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? PG_ACTIVITY_CHECK_TIMEOUT_MS;
  const client = (options.createClient ?? createPgActivityClient)(connectionString, timeoutMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    try {
      const rows = await client.query(PG_ACTIVITY_QUERY);
      if (!stopped) recordPgActivity(rows);
    } catch {
      // Keep the last values rather than reporting 0 during a check timeout;
      // the error counter signals that the reading is stale.
      if (!stopped) dbActivityCheckErrorsTotal.inc();
    }
    if (stopped) return;
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };

  timer = setTimeout(tick, 0);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    dbOldestXactAgeSeconds.reset();
    dbLockWaitingBackends.reset();
    void client.end().catch(() => undefined);
  };
}
