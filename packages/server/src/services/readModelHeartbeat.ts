// The read model's position (#raft-architecture:#70; contract
// #raft-architecture:#67 §1; Ray's design answer #70 msg 7411d4d7).
//
// Writer: about once a second each server instance with RisingWave configured
// adds a read_model_heartbeats row, skipped while the newest row is under
// READ_MODEL_HEARTBEAT_MIN_GAP_MS old (several instances may still add one
// each: every row is valid by itself). The row is the sync cursor a pull
// without `since` mints (change_log and messages sequences, plus the horizon),
// built inside the INSERT ... SELECT, not in the app, so two instances cannot
// write positions out of order. The horizon is that statement's snapshot xmin:
// every transaction below it had finished before the snapshot, so before the
// heartbeat commits, and so before it in WAL order. A seq allocated by a
// transaction still in flight then has xid >= horizon, so the cursor does not
// cover it: the sync late-row path (./syncChanges, ./syncInboxRows) delivers
// it. The row also keeps that whole snapshot (pg_current_snapshot()::text,
// the same one): the inbox_row.v2 gate counts a change_log row as in the read
// model when its xid is visible in it (heartbeatCovers; Tenny #70 msg
// 68af37cf), so one long transaction delays only its own rows, where an
// xmin-only test would leave every change after it uncovered while it lives.
// Rows older than READ_MODEL_HEARTBEAT_RETENTION are pruned once a minute.
//
// RisingWave ingests the table on the same CDC source (one slot, WAL order) as
// the Activity tables; READ_MODEL_HEARTBEAT_VIEW holds the latest row (max
// id). A read that sees heartbeat H in the same statement as its rows (one
// statement, one epoch) has ingested every commit before H's, so H's cursor is
// never ahead of those rows. Readers:
// - GET /api/channels/inbox, first window of All: `syncCursor` (routes/channels.ts);
// - inbox_row.v2 log-arm re-reads: a re-read is valid only for the changes H
//   covers (./syncInboxRows gates them).
// A heartbeat older than READ_MODEL_HEARTBEAT_MAX_AGE_MS counts as none
// (writer down, CDC stalled, a primary stall): no cursor, retry.
//
// Until RisingWave has the view (Ray's side lands after this table exists),
// a read that names it fails with "not found": that is remembered for a
// minute and the read runs again without it (heartbeat null), as the
// unified-chain transition does for a missing view generation. So does any
// other failure but an overload (a view of another shape): the heartbeat
// never fails the read it rides on. The view's columns are the contract:
// id, log_seq, message_seq, horizon (bigint), snapshot (text: 'xmin:xmax:xip,...'),
// created_at (timestamptz).

import { sql } from "drizzle-orm";
import type { SyncChangesCursor } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { getRisingWavePool, isMissingRelationError, queryRisingWave, RisingWaveOverloadedError } from "../db/risingwave";
import { addTraceEvent } from "../tracing/semanticTrace";
import { observeMetricSafely, readModelHeartbeatAgeSeconds, readModelHeartbeatWriteFailuresTotal } from "../metrics";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { formatSyncChangesCursor, type ParsedSyncCursor } from "./syncChanges";
import { syncHorizonFromDatabase, type SyncHorizon } from "./syncHorizon";

/** RisingWave's latest heartbeat (Ray's MV over the CDC table): at most one row, the max id. */
export const READ_MODEL_HEARTBEAT_VIEW = "rw_read_model_heartbeat_latest";
export const READ_MODEL_HEARTBEAT_INTERVAL_MS = 1_000;
/** A newer row than this: the tick writes nothing (instances deduplicate). */
export const READ_MODEL_HEARTBEAT_MIN_GAP_MS = 900;
/**
 * An older heartbeat answers no cursor (contract §1 condition 3; start at
 * 15 s, then set from the measured p99 of the age metric on staging, always
 * below the 30 s hold bound SYNC_INBOX_HOLD_MS).
 */
export const READ_MODEL_HEARTBEAT_MAX_AGE_MS = 15_000;
/** A first-window answer without a cursor: read it again after this long. */
export const READ_MODEL_SNAPSHOT_RETRY_MS = 2_000;
/** Rows older than this are pruned. */
export const READ_MODEL_HEARTBEAT_RETENTION_MS = 60 * 60_000;
/** Ticks between prunes (about a minute), and the age probe's period in ticks (about 5 s, its own timer). */
const PRUNE_EVERY_TICKS = 60;
const PROBE_EVERY_TICKS = 5;
/** The age probe's own bound (it never holds up the writes). */
const PROBE_TIMEOUT_MS = 3_000;
/** A missing (or unreadable) view is remembered for this long (a failed round-trip a minute, not one per read). */
const MISSING_VIEW_MEMO_MS = 60_000;

/**
 * A pg_snapshot, parsed: xids below xmin had finished, xids at or above xmax
 * had not started, and between them those in `xip` were in progress.
 */
export type XidSnapshot = { xmin: bigint; xmax: bigint; xip: ReadonlySet<bigint> };

/**
 * One heartbeat as a reader sees it. `snapshot`: its statement's snapshot
 * (null: missing or malformed, which covers nothing).
 */
export type ReadModelHeartbeat = { logSeq: bigint; messageSeq: bigint; horizon: SyncHorizon; snapshot: XidSnapshot | null; createdAt: Date };

const XID_TEXT = /^(0|[1-9][0-9]{0,19})$/;
const INT8_MAX = 9223372036854775807n;

/**
 * Parses pg_snapshot's text form `xmin:xmax:xip1,xip2,...` (the xip list may
 * be empty). Anything else, or values out of order (xmin > xmax, an xip
 * outside [xmin, xmax)), is null: a snapshot we cannot read proves nothing.
 */
export function parseXidSnapshot(text: unknown): XidSnapshot | null {
  if (typeof text !== "string") return null;
  const parts = text.split(":");
  if (parts.length !== 3) return null;
  const [xminText, xmaxText, xipText] = parts as [string, string, string];
  if (!XID_TEXT.test(xminText) || !XID_TEXT.test(xmaxText)) return null;
  const xmin = BigInt(xminText);
  const xmax = BigInt(xmaxText);
  if (xmax > INT8_MAX || xmin > xmax) return null;
  const xip = new Set<bigint>();
  if (xipText !== "") {
    for (const item of xipText.split(",")) {
      if (!XID_TEXT.test(item)) return null;
      const xid = BigInt(item);
      if (xid < xmin || xid >= xmax) return null;
      xip.add(xid);
    }
  }
  return { xmin, xmax, xip };
}

/**
 * Whether a transaction is visible in the snapshot (pg_visible_in_snapshot):
 * below xmin, or below xmax and not in progress. Visible means it had
 * finished before the snapshot was taken.
 */
export function visibleInSnapshot(snapshot: XidSnapshot, xid: bigint): boolean {
  if (xid < snapshot.xmin) return true;
  if (xid >= snapshot.xmax) return false;
  return !snapshot.xip.has(xid);
}

/**
 * One tick's write: the cursor built in the INSERT ... SELECT itself, unless
 * the newest row is younger than READ_MODEL_HEARTBEAT_MIN_GAP_MS. The
 * sequences are read after the statement's snapshot, so a seq they include
 * may belong to a transaction in flight then: its xid is >= the horizon (in
 * the snapshot's running set, or assigned after it), so the cursor does not
 * cover it. The horizon and the snapshot column come from one
 * pg_current_snapshot() call, so they cannot disagree. PRIMARY ONLY
 * (getDb()), like every horizon (./syncHorizon).
 * Returns whether a row was written. `minGapMs`: tests only (0: always write).
 */
export async function writeReadModelHeartbeat(options: { minGapMs?: number } = {}): Promise<boolean> {
  const minGapMs = options.minGapMs ?? READ_MODEL_HEARTBEAT_MIN_GAP_MS;
  const result = await getDb().execute(sql`
    INSERT INTO read_model_heartbeats (log_seq, message_seq, horizon, snapshot)
    SELECT
      (SELECT CASE WHEN s.is_called THEN s.last_value ELSE 0 END FROM public.change_log_seq_seq s),
      (SELECT CASE WHEN s.is_called THEN s.last_value ELSE 0 END FROM public.messages_seq_seq s),
      pg_snapshot_xmin(snap.s)::text::bigint,
      snap.s::text
    FROM (SELECT pg_current_snapshot() AS s) snap
    WHERE NOT EXISTS (
      SELECT 1 FROM (SELECT h.created_at FROM read_model_heartbeats h ORDER BY h.id DESC LIMIT 1) newest
      WHERE newest.created_at > now() - ${`${minGapMs} milliseconds`}::interval
    )
    RETURNING id
  `);
  return result.rows.length > 0;
}

/** Deletes the rows older than READ_MODEL_HEARTBEAT_RETENTION_MS (a few thousand rows an hour: no index needed). */
export async function pruneReadModelHeartbeats(): Promise<number> {
  const result = await getDb().execute(sql`
    DELETE FROM read_model_heartbeats
    WHERE created_at < now() - ${`${READ_MODEL_HEARTBEAT_RETENTION_MS} milliseconds`}::interval
  `);
  return result.rowCount ?? 0;
}

/** The newest heartbeat in Postgres (the test stand-in for RisingWave's view reads it: Postgres is never behind itself). */
export async function readLatestPostgresHeartbeat(): Promise<ReadModelHeartbeat | null> {
  const result = await getDb().execute(sql`
    SELECT h.log_seq::text AS "heartbeatLogSeq", h.message_seq::text AS "heartbeatMessageSeq",
      h.horizon::text AS "heartbeatHorizon", h.snapshot AS "heartbeatSnapshot", h.created_at AS "heartbeatAt"
    FROM read_model_heartbeats h ORDER BY h.id DESC LIMIT 1
  `);
  return heartbeatFromRow(result.rows[0]);
}

/**
 * The CTE a RisingWave read adds (named `heartbeat`, at most one row, no
 * trailing comma; join it LEFT ... ON true so an empty view keeps the read's
 * rows), and the columns heartbeatFromRow reads.
 */
export function readModelHeartbeatCte(timestampText: (expr: string) => string): string {
  return `heartbeat AS (
      SELECT
        hb.log_seq::text AS "heartbeatLogSeq",
        hb.message_seq::text AS "heartbeatMessageSeq",
        hb.horizon::text AS "heartbeatHorizon",
        hb.snapshot::text AS "heartbeatSnapshot",
        ${timestampText("hb.created_at")} AS "heartbeatAt"
      FROM ${READ_MODEL_HEARTBEAT_VIEW} hb
      ORDER BY hb.id DESC
      LIMIT 1
    )`;
}

export const READ_MODEL_HEARTBEAT_COLUMNS = `heartbeat."heartbeatLogSeq", heartbeat."heartbeatMessageSeq", heartbeat."heartbeatHorizon", heartbeat."heartbeatSnapshot", heartbeat."heartbeatAt",`;

/** A read's heartbeat columns (null: the view had no row, or the read did not ask). */
export function heartbeatFromRow(row: Record<string, unknown> | undefined): ReadModelHeartbeat | null {
  if (!row) return null;
  const { heartbeatLogSeq: logSeq, heartbeatMessageSeq: messageSeq, heartbeatHorizon: horizon, heartbeatSnapshot: snapshot, heartbeatAt: at } = row;
  if (logSeq === null || logSeq === undefined || messageSeq === null || messageSeq === undefined || horizon === null || horizon === undefined) return null;
  const createdAt = at instanceof Date ? at : new Date(String(at));
  if (Number.isNaN(createdAt.getTime())) return null;
  return {
    logSeq: BigInt(String(logSeq)),
    messageSeq: BigInt(String(messageSeq)),
    horizon: syncHorizonFromDatabase(String(horizon)),
    // Parsed once per read; a malformed one covers nothing (the cursor, from the horizon, still holds).
    snapshot: parseXidSnapshot(snapshot),
    createdAt,
  };
}

/** The heartbeat if it is fresh enough to stand for the read model's position, else null. */
export function freshHeartbeat(heartbeat: ReadModelHeartbeat | null | undefined, now: Date): ReadModelHeartbeat | null {
  if (!heartbeat) return null;
  return now.getTime() - heartbeat.createdAt.getTime() > READ_MODEL_HEARTBEAT_MAX_AGE_MS ? null : heartbeat;
}

/** The heartbeat's cursor, in the format of GET /api/sync/changes (as a pull without `since` mints it). */
export function heartbeatCursor(heartbeat: ReadModelHeartbeat): SyncChangesCursor {
  return formatSyncChangesCursor(heartbeat.logSeq, heartbeat.horizon, false, { seq: heartbeat.messageSeq, horizon: heartbeat.horizon });
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
const minHorizon = (a: SyncHorizon, b: SyncHorizon) => (BigInt(a) < BigInt(b) ? a : b);

/**
 * The first-window answer's cursor with a client's `since` (contract §1, #68):
 * the older of the two, part by part (each part's set of rows is then inside
 * both). `own` is the answer's own cursor (heartbeatCursor, parsed back: a
 * remembered answer keeps only its text). A `since` without a message part
 * takes the own one (the snapshot holds the rows up to it). Never the `.k`
 * mark: the next pull is a new one.
 */
export function olderSnapshotCursor(own: ParsedSyncCursor, since: ParsedSyncCursor): SyncChangesCursor {
  const messages = own.messages && since.messages
    ? { seq: minBig(since.messages.seq, own.messages.seq), horizon: minHorizon(since.messages.horizon, own.messages.horizon) }
    : own.messages ?? since.messages;
  return formatSyncChangesCursor(minBig(since.seq, own.seq), minHorizon(since.horizon, own.horizon), false, messages);
}

/**
 * Whether a change_log row (its seq and transaction) is covered by the
 * heartbeat, so in RisingWave at its epoch: its seq is at or below the
 * heartbeat's log seq and its transaction is visible in the heartbeat's
 * snapshot (it had committed before the heartbeat's statement, so before the
 * heartbeat in WAL order). Not xid < horizon: a transaction open for long
 * pins the horizon, and every change committed after it began would stay
 * uncovered while it lives (Tenny, #raft-architecture:#70 msg 68af37cf).
 * The seq test is implied by visibility (a visible transaction took its seq
 * before the sequence was read) and kept as defense in depth.
 * No (or a malformed) snapshot covers nothing; a row without its xid
 * (INT8_MAX, ./syncChanges) is at or above any xmax.
 */
export function heartbeatCovers(heartbeat: ReadModelHeartbeat, row: { seq: bigint; xid: bigint }): boolean {
  return heartbeat.snapshot !== null && row.seq <= heartbeat.logSeq && visibleInSnapshot(heartbeat.snapshot, row.xid);
}

let viewMissingUntil = 0;

/**
 * SQLSTATEs the heartbeat itself can cause when its view has another shape
 * than the agreed id, log_seq, message_seq, horizon, snapshot, created_at: undefined
 * column, datatype mismatch, and the cast/parse errors of its values.
 */
const HEARTBEAT_SHAPE_SQLSTATES = new Set(["42703", "42804", "22P02", "22003"]);
/** RisingWave's binder reports these as internal errors (XX000) with only a message. */
const HEARTBEAT_SHAPE_MESSAGE = /column .*not found|cannot cast|invalid input syntax|out of range/i;

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let e: unknown = error; e && chain.length < 4; e = (e as { cause?: unknown }).cause) chain.push(e);
  return chain;
}

/** Whether a failed read failed because of the heartbeat view (missing, or another shape), not because RisingWave is slow or gone. */
export function isHeartbeatViewError(error: unknown): boolean {
  return errorChain(error).some((e) => {
    if (isMissingRelationError(e, READ_MODEL_HEARTBEAT_VIEW)) return true;
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && HEARTBEAT_SHAPE_SQLSTATES.has(code)) return true;
    const message = e instanceof Error ? e.message : "";
    return (code === undefined || code === "XX000") && HEARTBEAT_SHAPE_MESSAGE.test(message);
  });
}

/**
 * Runs a RisingWave read with the heartbeat view (`include` true) unless it is
 * remembered unusable. Only a failure the heartbeat itself causes (the view
 * missing, or of another shape) is remembered for a minute and run again
 * without it. Anything else (overload, statement timeout 57014, a dropped
 * connection) fails the read as is: a second query would double the load on a
 * slow RisingWave, and the memo is process-wide (Ray, #raft-architecture:#70
 * msg d2543467).
 */
export async function withReadModelHeartbeatView<T>(run: (include: boolean) => Promise<T>, now: () => number = Date.now): Promise<T> {
  if (viewMissingUntil > now()) return run(false);
  try {
    return await run(true);
  } catch (error) {
    if (error instanceof RisingWaveOverloadedError || !isHeartbeatViewError(error)) throw error;
    viewMissingUntil = now() + MISSING_VIEW_MEMO_MS;
    if (!isMissingRelationError(error, READ_MODEL_HEARTBEAT_VIEW)) {
      addTraceEvent("read_model_heartbeat.read_failed", { error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
    }
    return run(false);
  }
}

/**
 * Only badge reconciliation requests this diagnostic. The latest heartbeat
 * view has at most one row. A LEFT JOIN preserves every totals arm even
 * with no heartbeat. Shadow comparison already ignores heartbeatMessageSeq.
 */
export async function withBadgeProgress<T extends { result: { rows: Record<string, unknown>[] } }>(
  sql: string,
  observe: ((seq: number) => void) | undefined,
  query: (text: string) => Promise<T>,
): Promise<T> {
  if (!observe) return query(sql);
  return withReadModelHeartbeatView(async (include) => {
    if (!include) return query(sql);
    const read = await query(`SELECT totals.*, hb.message_seq AS "heartbeatMessageSeq"
      FROM (${sql}) AS totals
      LEFT JOIN ${READ_MODEL_HEARTBEAT_VIEW} AS hb ON true`);
    const value = read.result.rows[0]?.heartbeatMessageSeq;
    if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
      const seq = Number(value);
      if (Number.isSafeInteger(seq) && seq >= 0) observe(seq);
    }
    return read;
  });
}

/** Tests only. */
export const __testReadModelHeartbeat = {
  resetViewMemo() { viewMissingUntil = 0; },
};

/** A timestamptz as text both RisingWave and Postgres print alike (the serving query's own form). */
export const utcTimestampText = (expr: string) => `to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;

/** RisingWave's latest heartbeat alone (the age probe). */
async function probeRisingWaveHeartbeat(): Promise<ReadModelHeartbeat | null> {
  const pool = getRisingWavePool();
  if (!pool) return null;
  return withReadModelHeartbeatView(async (include) => {
    if (!include) return null;
    const read = await queryRisingWave(pool, `WITH ${readModelHeartbeatCte(utcTimestampText)} SELECT * FROM heartbeat`);
    return heartbeatFromRow(read.result.rows[0]);
  });
}

/**
 * Exports the heartbeat's age as RisingWave shows it (now minus its created_at;
 * the #triage:#798 CDC lag signal). No row: the gauge is left as it was and
 * the age keeps growing on the next probe that finds one.
 */
export function observeReadModelHeartbeatAge(heartbeat: ReadModelHeartbeat | null, now: Date = new Date()): void {
  if (!heartbeat) return;
  observeMetricSafely(() => readModelHeartbeatAgeSeconds.set(Math.max(0, (now.getTime() - heartbeat.createdAt.getTime()) / 1000)));
}

/**
 * The writer of this instance (server.ts, only with RisingWave configured):
 * every READ_MODEL_HEARTBEAT_INTERVAL_MS a write, every minute a prune, every
 * 5 s an age probe of RisingWave's view. A failed tick is logged (at most once
 * a minute) and counted; the next tick tries again. Returns the stop.
 */
export function startReadModelHeartbeatWriter(log: Pick<Console, "error"> = console): () => void {
  let stopped = false;
  let tick = 0;
  let running = false;
  let lastLoggedAt = 0;
  const fail = (site: string, error: unknown) => {
    observeMetricSafely(() => readModelHeartbeatWriteFailuresTotal.inc({ site }));
    if (Date.now() - lastLoggedAt < 60_000) return;
    lastLoggedAt = Date.now();
    log.error(`[Slock] read model heartbeat ${site} failed:`, serializeErrorForLog(error));
  };
  // Writes (Postgres) and the age probe (RisingWave) run on their own
  // timers: a slow or hung RisingWave never stops the heartbeat itself (it
  // would go stale while CDC is fine, and the lag alert would blame CDC).
  let probing = false;
  const timer = setInterval(() => {
    if (stopped || running) return;
    running = true;
    tick += 1;
    const work = async () => {
      await writeReadModelHeartbeat().catch((error) => fail("write", error));
      if (tick % PRUNE_EVERY_TICKS === 0) await pruneReadModelHeartbeats().catch((error) => fail("prune", error));
    };
    void work().finally(() => { running = false; });
  }, READ_MODEL_HEARTBEAT_INTERVAL_MS);
  const probeTimer = setInterval(() => {
    if (stopped || probing) return;
    probing = true;
    // A probe past its bound counts as failed; while it is still in flight no
    // new one starts (they never pile up on a hung RisingWave).
    const probe = probeRisingWaveHeartbeat();
    void probe.catch(() => {}).finally(() => { probing = false; });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("read model heartbeat probe timed out")), PROBE_TIMEOUT_MS);
      timeout.unref?.();
    });
    void Promise.race([probe, bounded])
      .then((heartbeat) => observeReadModelHeartbeatAge(heartbeat))
      .catch((error) => fail("probe", error))
      .finally(() => clearTimeout(timeout));
  }, READ_MODEL_HEARTBEAT_INTERVAL_MS * PROBE_EVERY_TICKS);
  timer.unref?.();
  probeTimer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
    clearInterval(probeTimer);
  };
}
