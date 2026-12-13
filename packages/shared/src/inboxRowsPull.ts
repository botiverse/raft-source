// inbox_row.v2 (#raft-architecture:#67, #68): what a GET /api/sync/changes
// answer and an inbox first-window snapshot do to the client's cursor, its
// held Activity rows and its next request. Pure: no IO, no clock (the caller
// schedules `next`). Each client keeps its own store and runs this rule or an
// equivalent; the contract cases (contract-cases/activity-row/, rule
// `sync_inbox_pull`) are the reference both runners pass.
//
// Per row it reuses applySyncInboxRowChange (an upsert is an answer, a delete
// applies at a null position or at or past the shown one). How a first window
// merges with rows it leaves out is the list rule (`left_out`), not this one:
// here a snapshot's rows are applied as answers and nothing is removed.
//
// Totals (inboxTotals, contract §4, Tenny 547281f9 option (i)): an answer that
// carries them replaces the client's, as they are; one without them keeps the
// client's. A held answer changes nothing; in list mode the list reads own them.

import {
  activityRowFromAnswer,
  applySyncInboxRowChange,
  type ActivityRowAnswer,
  type ActivityRowState,
} from "./activityRowPosition";
import type { SyncChangesCursor, SyncInboxRowsExcluded, SyncInboxRowsServed, SyncInboxTotals } from "./syncChanges";

/**
 * A failed bootstrap after an inboxReset `rows_unavailable` is tried again
 * after these delays in turn (the first at once), the last repeating: the
 * snapshot reads the same read model, so the client must not loop on it. A
 * successful bootstrap starts the sequence over.
 */
export const INBOX_ROWS_BOOTSTRAP_BACKOFF_MS = [0, 5_000, 15_000, 60_000] as const;

/** A held answer, or a snapshot with no cursor, that leaves `retryAfterMs` out: ask again after this. */
export const INBOX_ROWS_DEFAULT_RETRY_MS = 5_000;

/**
 * In list mode (the server said `off`) the client asks with the capability
 * again on every bootstrap (cold start, manual refresh, reconnect) and
 * otherwise no more often than this, so an open client picks up the flag
 * turning on for its server.
 */
export const INBOX_ROWS_LIST_MODE_RECHECK_MS = 600_000;

export type InboxPullRow = {
  /** The row's id, as GET /api/channels/inbox?ids= takes it. */
  id: string;
  /** A row a v2 pull may not speak for (SyncInboxRowsExcluded). Absent: a conversation row the pull covers. */
  kind?: SyncInboxRowsExcluded;
  /** The row's latest activity time (ISO 8601), compared with `historyCutoff`. */
  activityAt: string;
  row: ActivityRowState;
};

export type InboxPullServedRow = Omit<InboxPullRow, "row"> & { row: ActivityRowAnswer };

export type InboxPullChange =
  | ({ op: "upsert" } & InboxPullServedRow)
  | { op: "delete"; id: string; position: string | null; reason: "done" | "left" | "not_listed" };

export type InboxPullAnswer = {
  cursor: SyncChangesCursor;
  inboxRows?: SyncInboxRowsServed;
  /** The answer's `inbox_row` changes, in order. */
  changes: readonly InboxPullChange[];
  /** Any reason retakes the inbox snapshot; `rows_unavailable` with the bootstrap backoff. */
  inboxReset?: { reason: string } | null;
  retryAfterMs?: number;
  historyCutoff?: string | null;
  /** The totals at this answer: replace the client's (no arithmetic). Absent: keep them. */
  inboxTotals?: SyncInboxTotals;
};

export type InboxPullEvent =
  | { type: "pull"; answer: InboxPullAnswer }
  /** A first-window inbox answer (a bootstrap) arrived. */
  | { type: "snapshot"; syncCursor: SyncChangesCursor | null; retryAfterMs?: number; rows: readonly InboxPullServedRow[]; totals?: SyncInboxTotals }
  /** A bootstrap's first-window read failed. */
  | { type: "snapshotFailed" };

/**
 * What the client asks next, `afterMs` from now. `none`: wait for an event (a
 * live trigger, the usual pull schedule).
 * - `snapshot`: the bootstrap's first-window inbox read, with `since=` the
 *   cursor the client holds (`since`; absent on a cold start, no cursor). The
 *   client then takes the answer's `syncCursor` as it is: the server answers
 *   the older of `since` and its own position (SyncInboxSnapshotCursor).
 * - `pull`: in list mode, the one pull that asks the capability again
 *   (`INBOX_ROWS_LIST_MODE_RECHECK_MS`); the client's other pulls in list mode
 *   leave the capability out.
 */
export type InboxPullNext = { request: "pull" | "snapshot" | "none"; afterMs: number; since?: SyncChangesCursor };

export type InboxPullState = {
  /**
   * `list`: the server said `off`; the client keeps its rows from list reads and
   * asks the capability only on a bootstrap or every INBOX_ROWS_LIST_MODE_RECHECK_MS.
   * An `ok` answer brings it back to `sync` with a snapshot.
   */
  mode: "sync" | "list";
  cursor: SyncChangesCursor | null;
  rows: Readonly<Record<string, InboxPullRow>>;
  /** The rows the last v2 answer said nothing about: still kept from list reads. */
  excludes: readonly SyncInboxRowsExcluded[];
  /** The index into INBOX_ROWS_BOOTSTRAP_BACKOFF_MS of the next bootstrap try; null: no bootstrap backing off. */
  backoffStep: number | null;
  /** The Activity totals shown (All): the last ones an answer carried, as they came. null: none yet. */
  totals: SyncInboxTotals | null;
};

export function initialInboxPullState(cursor: SyncChangesCursor | null = null, rows: readonly InboxPullRow[] = [], totals: SyncInboxTotals | null = null): InboxPullState {
  return { mode: "sync", cursor, rows: Object.fromEntries(rows.map((row) => [row.id, row])), excludes: [], backoffStep: null, totals };
}

export function reduceInboxRowsPull(state: InboxPullState, event: InboxPullEvent): { state: InboxPullState; next: InboxPullNext } {
  switch (event.type) {
    case "pull": return applyPull(state, event.answer);
    case "snapshot": return applySnapshot(state, event);
    case "snapshotFailed": {
      const step = Math.min((state.backoffStep ?? 0) + 1, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS.length - 1);
      return { state: { ...state, backoffStep: step }, next: snapshotNext(state, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[step]!) };
    }
  }
}

function applyPull(state: InboxPullState, answer: InboxPullAnswer): { state: InboxPullState; next: InboxPullNext } {
  const served = answer.inboxRows?.state;
  if (served === "off") {
    return { state: { ...state, mode: "list", cursor: answer.cursor, excludes: [] }, next: { request: "pull", afterMs: INBOX_ROWS_LIST_MODE_RECHECK_MS } };
  }
  // Held: nothing was read. Keep the cursor the client held, even if the answer's differs (the server returns
  // `since` unchanged); ask again, read no list.
  if (served === "held") return { state, next: { request: "pull", afterMs: answer.retryAfterMs ?? INBOX_ROWS_DEFAULT_RETRY_MS } };

  let rows = { ...state.rows };
  for (const change of answer.changes) rows = applyChange(rows, change);
  const excludes = answer.inboxRows?.excludes ?? [];
  if (answer.historyCutoff) rows = dropOlderThan(rows, answer.historyCutoff);
  // Totals as they came (newer than the cursor is fine); none: keep the client's.
  const next: InboxPullState = { ...state, cursor: answer.cursor, rows, excludes, totals: answer.inboxTotals ?? state.totals };

  // Back from list mode (the flag turned on): the rows came from list reads, so take a snapshot.
  if (state.mode === "list" && served === "ok") return { state: { ...next, mode: "sync" }, next: snapshotNext(next, 0) };
  if (answer.inboxReset) {
    // Keep showing the rows held; bootstrap. rows_unavailable starts the backoff (at once, or after retryAfterMs if longer).
    if (answer.inboxReset.reason === "rows_unavailable") {
      return { state: { ...next, backoffStep: 0 }, next: snapshotNext(next, Math.max(INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[0], answer.retryAfterMs ?? 0)) };
    }
    return { state: next, next: snapshotNext(next, answer.retryAfterMs ?? 0) };
  }
  if (answer.retryAfterMs !== undefined) return { state: next, next: { request: "pull", afterMs: answer.retryAfterMs } };
  return { state: next, next: none() };
}

function applySnapshot(
  state: InboxPullState,
  snapshot: Extract<InboxPullEvent, { type: "snapshot" }>,
): { state: InboxPullState; next: InboxPullNext } {
  let rows = { ...state.rows };
  for (const served of snapshot.rows) rows = applyChange(rows, { op: "upsert", ...served });
  const read: InboxPullState = { ...state, rows, backoffStep: null, totals: snapshot.totals ?? state.totals };
  // A bootstrap in list mode asks the capability again (the flag may have turned on).
  if (state.mode === "list") return { state: read, next: { request: "pull", afterMs: 0 } };
  // The cursor came with the content (never newer than it, never newer than the `since` sent): take it as is, pull at once.
  if (snapshot.syncCursor !== null) return { state: { ...read, cursor: snapshot.syncCursor }, next: { request: "pull", afterMs: 0 } };
  // No cursor for this content: read the first window again later; never take a cursor first and read the list second.
  return { state: read, next: snapshotNext(read, snapshot.retryAfterMs ?? INBOX_ROWS_DEFAULT_RETRY_MS) };
}

/** A bootstrap read sends the cursor the client holds as `since` (none on a cold start). */
function snapshotNext(state: InboxPullState, afterMs: number): InboxPullNext {
  return { request: "snapshot", afterMs, ...(state.cursor === null ? {} : { since: state.cursor }) };
}

function applyChange(rows: Record<string, InboxPullRow>, change: InboxPullChange): Record<string, InboxPullRow> {
  const held = rows[change.id];
  if (change.op === "delete") {
    const result = applySyncInboxRowChange(held?.row ?? null, { op: "delete", position: change.position });
    if (result.row) return rows;
    const { [change.id]: _removed, ...rest } = rows;
    return rest;
  }
  const { op: _op, row: answer, ...served } = change;
  if (!held) return { ...rows, [change.id]: { ...served, row: activityRowFromAnswer(answer) } };
  // The row's activity time only moves forward (an older upsert is ignored by the answer merge too).
  const row = applySyncInboxRowChange(held.row, { op: "upsert", row: answer }).row!;
  return { ...rows, [change.id]: { ...held, activityAt: later(held.activityAt, served.activityAt), row } };
}

/** The window applies to the rows the answer speaks for, not to `kind` rows (kept from list reads). */
function dropOlderThan(rows: Record<string, InboxPullRow>, cutoff: string): Record<string, InboxPullRow> {
  const cutoffMs = Date.parse(cutoff);
  if (Number.isNaN(cutoffMs)) return rows;
  return Object.fromEntries(Object.entries(rows).filter(([, row]) => row.kind !== undefined || !(Date.parse(row.activityAt) < cutoffMs)));
}

function later(a: string, b: string): string {
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function none(): InboxPullNext {
  return { request: "none", afterMs: 0 };
}
