// Sync horizon: message catch-up that does not skip out-of-order commits.
//
// messages.seq is a bigserial allocated at INSERT, but transactions commit in
// another order. A catch-up read (`GET /messages/sync`, socket `sync:resume`)
// returns `seq > since`, and the client moves its cursor to the largest seq it
// saw; a message whose (smaller) seq was allocated by a transaction that
// committed after that read was never fetched.
//
// Every message row records its inserting transaction (messages.insert_xid,
// set by a BEFORE INSERT trigger). A read takes, in the same statement, the
// horizon H = pg_snapshot_xmin(pg_current_snapshot()): every transaction below
// H had finished when the rows were read, so a committed row with
// insert_xid < H was visible to that read. A client that sends the horizon of
// its previous round back (since_horizon S) gets:
//   - the page: seq > since_seq, only rows whose transaction finished
//     (insert_xid IS NULL OR insert_xid < H), ORDER BY seq LIMIT n;
//   - the late rows: seq <= since_seq AND S <= insert_xid < H, the rows that
//     finished after the previous round passed their seq. Unpaged, at most
//     SYNC_LATE_CAP; more than that returns none of them and a reset signal
//     (the client refetches its visible scope instead of paging this arm).
// Both arms apply the same visibility and history-cutoff filters.
//
// Paging rule (clients): send since_horizon only on a round's FIRST page. The
// next round's since_horizon is the horizon returned by this round's first
// page; later pages of a round omit it (and ignore the horizon they return).
// Late rows sit at or below since_seq: a client's cursor is
// max(since_seq, largest seq returned), and only rows above since_seq count
// toward "has more". On a reset (X-Sync-Horizon-Reset: 1 / horizonReset: true)
// the client refetches its visible scope and starts the next round with this
// response's horizon.
// Requests without since_horizon behave exactly as before (no finished-
// transaction filter, no late rows); they still get the horizon, so a client
// can start using it from its next round.
//
// Held ids (socket `sync:resume` only, #triage:#553): with since_horizon, a
// client may also send the ids of the messages it received live (`message:new`)
// since it adopted that horizon, at most SYNC_HELD_IDS_CAP. The late arm leaves
// exactly those rows out (it would only send them back); the page (seq >
// since_seq) is unaffected, and held rows never count toward the late cap. A
// client with more than the cap sends none and gets the full late arm. An
// invalid list (not an array of UUIDs, or over the cap) is ignored as a whole;
// held ids without since_horizon mean nothing and are ignored.
//
// Refresh ids (socket `sync:resume` only, #triage:#853;
// ./syncResumeRefresh): with since_horizon, the ids of messages the client
// holds; the response's `updated` brings those whose change_log `message` row
// has since_horizon <= xid < H, rebuilt for the viewer, or
// `refreshUnavailable` when since_horizon predates the log's retention.
//
// Bounded catch-up (socket `sync:resume` only, #proj-o11y:#61; gate in
// ./syncResumeCatchUp): a resume far behind on a server with many channels,
// from a client that sent `catchUp: "refresh"` or a valid since_horizon, runs
// the same statement without the page arm. It returns the late rows as above,
// the horizon, and the largest seq its own snapshot sees; the cursor moves to
// that seq (never below since_seq), and `hasMore: true` with
// `horizonReset: true` sends the client to refetch its visible scope. So a
// reset may also come with an empty page and its late rows, not only when the
// late arm overflowed. A row at or below that seq whose transaction had not
// finished has insert_xid >= H, so the next round's late arm returns it, as
// for any page.

import { sql, type SQL } from "drizzle-orm";
import { getDb } from "../db/index";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { UUID_RE } from "../lib/messageId";

/** The most late rows one sync read returns; above it the read signals a reset. */
export const SYNC_LATE_CAP = 500;

let lateCapOverrideForTests: number | null = null;

export function syncLateCap(): number {
  return lateCapOverrideForTests ?? SYNC_LATE_CAP;
}

/** Tests only: a small cap so the reset path needs few rows. null restores SYNC_LATE_CAP. */
export function __setSyncLateCapForTests(cap: number | null): void {
  lateCapOverrideForTests = cap;
}

/** The most held ids (messages the client already got live) one resume may send. */
export const SYNC_HELD_IDS_CAP = 200;

/**
 * A client-supplied held-id list: an array of at most SYNC_HELD_IDS_CAP
 * message ids (UUID shape), deduplicated. Anything else is null (ignore the
 * field as a whole).
 */
export function parseSyncHeldIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > SYNC_HELD_IDS_CAP) return null;
  if (!value.every((id) => typeof id === "string" && UUID_RE.test(id))) return null;
  return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
}

/** HTTP response header carrying the horizon (decimal xid8). */
export const SYNC_HORIZON_HEADER = "X-Sync-Horizon";
/**
 * HTTP response header carrying the seq the latest page's horizon goes with
 * (decimal; readSyncStart `seq`): a client whose first history read this is
 * starts its first catch-up at (this seq, that horizon).
 */
export const SYNC_SEQ_HEADER = "X-Sync-Seq";
/** HTTP response header set to "1" when the late rows exceeded the cap and were dropped. */
export const SYNC_HORIZON_RESET_HEADER = "X-Sync-Horizon-Reset";

/** A horizon as the client echoes it: the decimal text of an xid8. */
export type SyncHorizon = string & { readonly __brand: "SyncHorizon" };

const XID8_MAX = (1n << 64n) - 1n;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,19})$/;

/**
 * A client-supplied horizon: the decimal string of a non-negative integer that
 * fits xid8 (unsigned 64-bit). Anything else (signs, spaces, leading zeros,
 * exponents, numbers, arrays) is null.
 */
export function parseSyncHorizon(value: unknown): SyncHorizon | null {
  if (typeof value !== "string" || !DECIMAL_RE.test(value)) return null;
  if (BigInt(value) > XID8_MAX) return null;
  return value as SyncHorizon;
}

/** The producing adapter: a horizon PostgreSQL printed (xid8::text). */
export function syncHorizonFromDatabase(value: unknown): SyncHorizon {
  const parsed = parseSyncHorizon(typeof value === "bigint" || typeof value === "number" ? String(value) : value);
  if (!parsed) throw new Error("sync_horizon_invalid_from_database");
  return parsed;
}

/**
 * xmax - xmin of the read's snapshot, a lag proxy for tracing. pg_snapshot_xmax is
 * latestCompletedXid + 1 (not the next xid to be assigned), so this counts the
 * transaction ids between the oldest still in flight and the newest completed one;
 * it is 0 when the oldest in-flight transaction is also the newest (or none is in
 * flight). It grows while a long transaction holds the horizon back.
 */
export function snapshotXidSpan(xmin: SyncHorizon, xmax: unknown): number | null {
  const parsedXmax = typeof xmax === "string" ? parseSyncHorizon(xmax) : null;
  if (!parsedXmax) return null;
  const span = BigInt(parsedXmax) - BigInt(xmin);
  return span < 0n ? null : Number(span);
}

export type SyncHorizonSnapshot = { horizon: SyncHorizon; snapshotXidSpan: number | null };

/** The current horizon alone (socket `sync:horizon`, and reads that return no rows): no message access. */
export async function readSyncHorizon(): Promise<SyncHorizonSnapshot> {
  // PRIMARY ONLY: the horizon statement runs on getDb(), never the search/read
  // replica (DATABASE_URL_READ_REPLICA -> getSearchDb()). On a standby,
  // pg_current_snapshot()/pg_snapshot_xmin describe the replica's replay
  // state, not the writer's in-flight transactions, so the horizon would be
  // wrong for rows a primary transaction has not committed yet.
  const result = await getDb().execute(sql`
    SELECT pg_snapshot_xmin(s.snap)::text AS "horizon", pg_snapshot_xmax(s.snap)::text AS "xmax"
    FROM (SELECT pg_current_snapshot() AS snap) s
  `);
  const row = result.rows[0] as { horizon?: unknown; xmax?: unknown } | undefined;
  const horizon = syncHorizonFromDatabase(row?.horizon);
  return { horizon, snapshotXidSpan: snapshotXidSpan(horizon, row?.xmax) };
}

export type SyncStartSnapshot = SyncHorizonSnapshot & {
  /**
   * The last value handed out by messages.seq's sequence, read in the same
   * statement just after the horizon was taken; null when it is not known
   * (none handed out yet, no privilege to read it, a value that does not
   * parse, or the statement failed). With the horizon H it is a start
   * position (S, H) for a client that already holds what it needs of the rows
   * committed before H (a fresh page load: its open channel's latest page was
   * read after H):
   *   - a row with seq > S was allocated after this statement, so after H: the
   *     page arm (seq > S) returns it once its transaction finishes;
   *   - a row with seq <= S whose transaction had not finished at H has
   *     insert_xid >= H (every xid below H had finished, and a transaction
   *     that had none yet gets a later one): the late arm (seq <= S,
   *     insert_xid >= H) returns it;
   *   - a row with seq <= S and insert_xid < H (or NULL) had committed before
   *     H, so a later read of its channel sees it. Other channels' rows of
   *     that kind are exactly the old messages the catch-up must not replay.
   * The argument holds for any S. messages_seq_seq has no CACHE clause
   * (CACHE 1), so its last value is the newest seq handed out, and the first
   * catch-up replays nothing committed before H; with a larger cache, values
   * another session holds could still be handed out at or below S, which the
   * late arm covers the same way. messages.seq is one bigserial for all
   * servers, and a client's lastSeq is compared with seqs of every channel it
   * receives (joint channels' rows included, whose server_id is another
   * server's), so a global value is the scope that matches: a per-server
   * max(seq) would be smaller (more replay) and needs a scan on joint rows.
   */
  seq: number | null;
};

// messages.seq's sequence and its last value (text), NULL when the sequence
// is missing or the role may not read it (pg_sequence_last_value needs SELECT
// or USAGE; nextval alone can run on UPDATE). One catalog lookup and the
// sequence's own page, no index or table read.
const MESSAGES_SEQ_SOURCE = sql`(SELECT pg_get_serial_sequence('messages', 'seq')::regclass AS seq)`;
const MESSAGES_SEQ_LAST_VALUE = sql`CASE WHEN q.seq IS NOT NULL AND has_sequence_privilege(q.seq, 'SELECT,USAGE')
          THEN pg_sequence_last_value(q.seq)::text END`;

/**
 * The latest page's starting horizon and, in the same statement, the seq it
 * goes with (SyncStartSnapshot.seq). The seq is an optimization: reading it
 * never fails the horizon. pg_sequence_last_value needs SELECT or USAGE on
 * the sequence (nextval alone can run on UPDATE), so it is evaluated only
 * under has_sequence_privilege; a statement that fails anyway falls back to
 * the horizon alone. Primary only (see readSyncHorizon).
 *
 * Load-bearing outside this file (Tenny, #triage:#553): a fresh page starts
 * its resume at (S, H), so a row with seq <= S that committed before H is
 * never replayed. That is safe only while both of these hold; moving either
 * read breaks it:
 * 1. The latest page itself is read from the PRIMARY after this statement
 *    (routes/messages.ts -> messageService.listMessagesWithCoverage uses
 *    getDb), so the open channel's rows committed before H are in the page.
 *    Moving that read to a replica could miss them.
 * 2. Unread counts and the inbox are loaded at `rooms:joined` (web
 *    socketBridge.ts), not at boot, so other channels' rows committed before
 *    H are counted by that later read, not by the resume. Moving those loads
 *    to boot (before the page's snapshot) would drop them from both.
 */
export async function readSyncStart(): Promise<SyncStartSnapshot> {
  try {
    const result = await getDb().execute(sql`
      SELECT pg_snapshot_xmin(s.snap)::text AS "horizon", pg_snapshot_xmax(s.snap)::text AS "xmax",
        ${MESSAGES_SEQ_LAST_VALUE} AS "seq"
      FROM (SELECT pg_current_snapshot() AS snap) s,
        ${MESSAGES_SEQ_SOURCE} q
    `);
    const row = result.rows[0] as { horizon?: unknown; xmax?: unknown; seq?: unknown } | undefined;
    const horizon = syncHorizonFromDatabase(row?.horizon);
    return { horizon, seq: syncSeqFromDatabase(row?.seq), snapshotXidSpan: snapshotXidSpan(horizon, row?.xmax) };
  } catch (err) {
    console.warn("[syncHorizon] sync start seq unavailable:", serializeErrorForLog(err));
    return { ...(await readSyncHorizon()), seq: null };
  }
}

/**
 * The newest seq handed out to any message, on any server (messages_seq_seq
 * has CACHE 1, so this is the global max seq allocated, committed or not);
 * null when it is not known. Telemetry only (socket resume's seq_gap): it
 * never throws, and a failed read is just null. Primary (getDb), like the
 * sync statement it is read next to; on the replica it was 0.08 ms against
 * 0.5-1 ms for SELECT max(seq) FROM messages, and the two agreed.
 */
export async function readMessagesSeqLastValue(): Promise<number | null> {
  try {
    const result = await getDb().execute(sql`SELECT ${MESSAGES_SEQ_LAST_VALUE} AS "seq" FROM ${MESSAGES_SEQ_SOURCE} q`);
    return syncSeqFromDatabase((result.rows[0] as { seq?: unknown } | undefined)?.seq);
  } catch {
    return null;
  }
}

/** The producing adapter for SyncStartSnapshot.seq: a positive safe integer PostgreSQL printed, else null. */
export function syncSeqFromDatabase(value: unknown): number | null {
  const seq = typeof value === "string" && DECIMAL_RE.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

/**
 * A server-side reader's version of the read above (the WeChat bridge's
 * outbound mirror walks a DM this way): one statement takes the horizon H,
 * the page (rows matching `where` with seq > afterSeq whose transaction
 * finished: insert_xid IS NULL OR insert_xid < H, ORDER BY seq LIMIT
 * pageLimit) and, with the previous read's horizon S, the late rows (seq <=
 * afterSeq AND S <= insert_xid < H, ORDER BY seq LIMIT lateLimit + 1, so the
 * caller can tell it hit the cap). `where` and `columns` are the caller's,
 * over "messages"; insert_xid stays in this module. Primary only (see
 * readSyncHorizon).
 */
export async function readMessagesAcrossSyncHorizon(input: {
  where: SQL;
  columns: SQL;
  afterSeq: number;
  sinceHorizon: SyncHorizon | null;
  pageLimit: number;
  lateLimit: number;
}): Promise<{ horizon: SyncHorizon; rows: Array<Record<string, unknown> & { late: boolean }> }> {
  const insertXid = sql.raw(`"messages"."insert_xid"`);
  const lateArm = input.sinceHorizon
    ? sql`,
    late AS (
      SELECT ${input.columns}, TRUE AS "late" FROM "messages"
      WHERE (${input.where})
        AND "messages"."seq" <= ${input.afterSeq}
        AND ${insertXid} >= ${input.sinceHorizon}::xid8
        AND ${insertXid} < (SELECT xmin FROM horizon)
      ORDER BY "messages"."seq"
      LIMIT ${input.lateLimit + 1}
    )`
    : sql``;
  const lateRows = input.sinceHorizon ? sql`UNION ALL SELECT * FROM late` : sql``;
  const result = await getDb().execute(sql`
    WITH horizon AS MATERIALIZED (
      SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin
    ),
    page AS (
      SELECT ${input.columns}, FALSE AS "late" FROM "messages"
      WHERE (${input.where})
        AND "messages"."seq" > ${input.afterSeq}
        AND (${insertXid} IS NULL OR ${insertXid} < (SELECT xmin FROM horizon))
      ORDER BY "messages"."seq"
      LIMIT ${input.pageLimit}
    )${lateArm}
    SELECT h.xmin::text AS "__horizon", r.* FROM horizon h
    LEFT JOIN (SELECT * FROM page ${lateRows}) r ON TRUE
  `);
  const all = result.rows as Array<Record<string, unknown>>;
  const horizon = syncHorizonFromDatabase(all[0]?.__horizon);
  const rows: Array<Record<string, unknown> & { late: boolean }> = [];
  for (const row of all) {
    if (row.late === null || row.late === undefined) continue; // the horizon row of an empty read
    const { __horizon: _horizon, ...rest } = row;
    rows.push({ ...rest, late: row.late === true || row.late === "t" });
  }
  return { horizon, rows };
}
