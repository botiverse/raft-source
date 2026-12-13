import { isPrimaryProbe } from "./primaryAvailability";
import { sql } from "drizzle-orm";
import type { Database } from "./ambientTransaction";
import { getBoundedRedis } from "../redis";

export class HistoryCommitClock {
  private offsetMicros: bigint | null = null;
  private maximum: bigint | null = null;

  observePrimaryClock(databaseMicros: bigint, sentAtMs: number, receivedAtMs: number): void {
    if (receivedAtMs < sentAtMs) throw new Error("Primary probe clock moved backward");
    // Anchor to send time, rounding conservatively: network delay can move
    // the estimate later but cannot enlarge the accepted 300 ms window.
    this.offsetMicros = databaseMicros - BigInt(Math.floor(sentAtMs * 1000));
  }

  committed(atMs: number): void {
    if (this.offsetMicros === null) return;
    const estimate = BigInt(Math.ceil(atMs * 1000)) + this.offsetMicros;
    if (this.maximum === null || estimate > this.maximum) this.maximum = estimate;
  }

  lastCommitMicros(): bigint | null {
    return this.maximum;
  }
}

// Healthy tasks contend for one beat per two-second window. A lost lease
// may conservatively cause an extra beat; the Redis watermark only increases.
export async function writeHistoryHeartbeat(taskId: string, primary: Database, clock: HistoryCommitClock) {
  const redis = getBoundedRedis(250);
  if (!redis || !await redis.set("{r5:staging:history}:beat-lease", taskId, "PX", 2000, "NX")) return null;
  const beat = await primary.execute(sql`
    UPDATE raft_primary_heartbeat SET beat_at = clock_timestamp() WHERE id = 1
    RETURNING (extract(epoch from beat_at) * 1000000)::bigint::text AS beat_us
  `);
  if (beat.rows.length !== 1) throw new Error("Missing history heartbeat row");
  const completedAtMs = performance.now();
  // A separate autocommit statement: this is an upper bound on WAL position
  // after the heartbeat commit, not the heartbeat's own commit LSN/time.
  const sentAtMs = performance.now();
  const after = await primary.execute(sql`
    SELECT pg_current_wal_insert_lsn()::text AS wal_upper_bound,
      (extract(epoch from clock_timestamp()) * 1000000)::bigint::text AS clock_us
  `);
  const row = after.rows[0];
  if (typeof row?.clock_us !== "string" || typeof row.wal_upper_bound !== "string") {
    throw new Error("Missing post-commit heartbeat evidence");
  }
  clock.observePrimaryClock(BigInt(row.clock_us), sentAtMs, performance.now());
  clock.committed(completedAtMs);
  return { beatMicros: beat.rows[0]?.beat_us, walUpperBound: row.wal_upper_bound, commitMicros: clock.lastCommitMicros() };
}

// Installed only for an explicitly enabled staging process.
let activeClock: HistoryCommitClock | undefined;
export function installHistoryClock(clock: HistoryCommitClock | undefined) { activeClock = clock; }
export function historyClock() { return activeClock; }

export function recordSuccessfulPrimaryStatement(label: string) {
  // A SELECT or WITH can call a writing function. Observing extra statements
  // raises the lower bound conservatively and covers implicit commits too.
  if (activeClock && !isPrimaryProbe() && (label === "primary" || label === "auth")) activeClock.committed(performance.now());
}
