import pg from "pg";
import {
  dbReplicationSlotActive,
  dbReplicationSlotCheckErrorsTotal,
  dbReplicationSlotRetainedWalBytes,
  dbReplicationSlotWalStatus,
  dbReplicationWalsenders,
} from "../metrics";
import { attachPoolClientErrorHandler } from "./pgPoolErrorHandler";

// Reads pg_replication_slots on the primary once a minute and reports, per
// slot, how much WAL it holds back, whether a consumer is attached and its
// wal_status. A logical slot whose consumer stalls (RisingWave CDC today, the
// slock-dist CDC source next) makes the primary keep WAL without limit, and
// Neon's own metric export has no per-slot data, so nothing else would say so.
//
// Every task reports the same slots; alert rules take max by (slot_name).
// Each slot also carries its output plugin (plugin="" for physical slots,
// which have none) and temporary="true"/"false".
//
// The same check also counts WAL senders in pg_stat_replication by usename and
// application_name, so a replication consumer other than the RisingWave CDC
// role (or Neon's own) shows up. The two queries fail independently: a failed
// one bumps slock_db_replication_slot_check_errors_total{query=...} and keeps
// its own last values without touching the other's gauges.
//
// Same isolation as the latency probe: its own pg.Pool with max 1, outside
// the app pools, so it never takes a connect permit or an app connection.

export const REPLICATION_SLOT_CHECK_INTERVAL_MS = 60_000;
export const REPLICATION_SLOT_CHECK_TIMEOUT_MS = 10_000;

// restart_lsn is the oldest WAL the slot still needs. wal_status (PG 13+) is
// reserved/extended/unreserved/lost; "lost" means the slot can no longer be
// used and its consumer must be rebuilt.
export const REPLICATION_SLOT_QUERY = `
SELECT slot_name,
       slot_type,
       plugin,
       temporary,
       active,
       wal_status,
       CASE WHEN restart_lsn IS NULL THEN NULL
            ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::float8
       END AS retained_wal_bytes
FROM pg_replication_slots`;

// One row per walsender. On Neon a non-superuser may see NULL in most columns
// of other roles' rows; usename stays visible. Counted in recordWalsenders.
export const WALSENDER_QUERY = `
SELECT usename, application_name
FROM pg_stat_replication`;

export const WALSENDER_APPLICATION_NAME_MAX_LENGTH = 64;

export interface ReplicationSlotRow {
  slot_name: string;
  slot_type: string;
  plugin: string | null;
  temporary: boolean | null;
  active: boolean;
  wal_status: string | null;
  retained_wal_bytes: number | string | null;
}

export interface WalsenderRow {
  usename: string | null;
  application_name: string | null;
}

export interface ReplicationSlotClient {
  query<Row extends object>(sql: string): Promise<Row[]>;
  end(): Promise<void>;
}

export interface ReplicationSlotMonitorOptions {
  intervalMs?: number;
  timeoutMs?: number;
  createClient?: (connectionString: string, timeoutMs: number) => ReplicationSlotClient;
}

/**
 * DB_REPLICATION_SLOT_MONITOR=1/true/on or 0/false/off decides; unset means on
 * only in production (DEPLOYMENT_ENV=production), like the latency probe, so a
 * staging or preview Neon compute can still auto-suspend. PGlite never checks.
 */
export function resolveReplicationSlotMonitorTarget(env: NodeJS.ProcessEnv): string | null {
  const flag = (env.DB_REPLICATION_SLOT_MONITOR ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return null;
  const forced = flag === "1" || flag === "true" || flag === "on";
  if (!forced && env.DEPLOYMENT_ENV?.trim() !== "production") return null;
  const url = env.DATABASE_URL?.trim();
  if (!url || url.startsWith("pglite")) return null;
  return url;
}

function createPgSlotClient(connectionString: string, timeoutMs: number): ReplicationSlotClient {
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    // One query a minute: do not hold a pooler connection in between.
    idleTimeoutMillis: 5_000,
    ssl: connectionString.includes("neon.tech") ? { rejectUnauthorized: false } : undefined,
  });
  pool.on("error", () => {
    // An idle connection dropped; the next check reconnects.
  });
  attachPoolClientErrorHandler(pool, "replication-slot-monitor");
  return {
    async query<Row extends object>(sql: string) {
      const result = await pool.query<Row & pg.QueryResultRow>(sql);
      return result.rows;
    },
    end: () => pool.end(),
  };
}

/**
 * Replace the gauges with the slots that exist now, so a dropped slot (or one
 * whose plugin/temporary labels changed) leaves no stale series.
 */
export function recordReplicationSlots(rows: ReplicationSlotRow[]): void {
  dbReplicationSlotRetainedWalBytes.reset();
  dbReplicationSlotActive.reset();
  dbReplicationSlotWalStatus.reset();
  for (const row of rows) {
    const slot = {
      slot_name: row.slot_name,
      slot_type: row.slot_type,
      plugin: row.plugin ?? "",
      temporary: row.temporary ? "true" : "false",
    };
    dbReplicationSlotActive.set(slot, row.active ? 1 : 0);
    if (row.retained_wal_bytes !== null) {
      const bytes = Number(row.retained_wal_bytes);
      if (Number.isFinite(bytes)) dbReplicationSlotRetainedWalBytes.set(slot, bytes);
    }
    dbReplicationSlotWalStatus.set({ ...slot, wal_status: row.wal_status ?? "unknown" }, 1);
  }
}

/** Replace the walsender gauge with the counts per (usename, application_name) now. */
export function recordWalsenders(rows: WalsenderRow[]): void {
  const counts = new Map<string, { usename: string; application_name: string; count: number }>();
  for (const row of rows) {
    const usename = row.usename ?? "";
    const applicationName = (row.application_name ?? "").slice(0, WALSENDER_APPLICATION_NAME_MAX_LENGTH);
    const key = JSON.stringify([usename, applicationName]);
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { usename, application_name: applicationName, count: 1 });
  }
  dbReplicationWalsenders.reset();
  for (const { count, ...labels } of counts.values()) dbReplicationWalsenders.set(labels, count);
}

export function startReplicationSlotMonitor(
  connectionString: string | null = resolveReplicationSlotMonitorTarget(process.env),
  options: ReplicationSlotMonitorOptions = {},
): () => void {
  if (!connectionString) return () => undefined;
  const intervalMs = options.intervalMs ?? REPLICATION_SLOT_CHECK_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? REPLICATION_SLOT_CHECK_TIMEOUT_MS;
  const client = (options.createClient ?? createPgSlotClient)(connectionString, timeoutMs);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Export both error series at 0 so increase() sees the first failure.
  dbReplicationSlotCheckErrorsTotal.inc({ query: "slots" }, 0);
  dbReplicationSlotCheckErrorsTotal.inc({ query: "walsenders" }, 0);

  const tick = async () => {
    // Sequential: the pool has one connection. Each query keeps its own last
    // values on failure rather than reporting "none"; the error counter says
    // that reading is stale.
    try {
      recordReplicationSlots(await client.query<ReplicationSlotRow>(REPLICATION_SLOT_QUERY));
    } catch {
      dbReplicationSlotCheckErrorsTotal.inc({ query: "slots" });
    }
    try {
      recordWalsenders(await client.query<WalsenderRow>(WALSENDER_QUERY));
    } catch {
      dbReplicationSlotCheckErrorsTotal.inc({ query: "walsenders" });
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
    void client.end().catch(() => undefined);
  };
}
