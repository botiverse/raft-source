// inbox_row.v2 (#raft-architecture:#67, #68): what a GET /api/sync/changes
// answer and an inbox first-window snapshot do to the client's cursor, its
// held Activity rows and its next request. Pure: no IO, no clock (the caller
// schedules `next`; stream-only's time-bound rules take the time passed as a
// `wait` event). Each client keeps its own store and runs this rule or an
// equivalent; the contract cases (contract-cases/activity-row/, rules
// `sync_inbox_pull` and `sync_inbox_stream_only`) are the reference both
// runners pass.
//
// Per row it reuses applySyncInboxRowChange (an upsert is an answer, a delete
// applies at a null position or at or past the shown one). How a first window
// merges with rows it leaves out is the list rule (`left_out`), not this one:
// here a snapshot's rows are applied as answers and nothing is removed
// (stream-only: a bootstrap keeps only the first window, §6.2c (b)).
//
// Totals (inboxTotals, contract §4, Tenny 547281f9 option (i)): an answer that
// carries them replaces the client's, as they are; one without them keeps the
// client's. A held answer changes nothing; in list mode the list reads own them.
//
// Stream-only (contract §6, server flag activity_stream_only_v0, stated on
// every v2 answer as `inboxRows.streamOnly`): while the latest answer says
// true and the rows are in sync mode, the list read is a bootstrap only (plus
// paging and a filtered view's own list). The client pulls on every trigger
// (socket event, reconnect, foreground) and at least every
// INBOX_STREAM_ONLY_FLOOR_PULL_MS; a null first-window cursor re-reads the
// first window on the backoff while pulls go on; a page answer never
// overwrites or brings back a row received since the last bootstrap; a row
// beyond the loaded pages is held but not shown; the shown totals move
// locally only by a live message's nudge and the viewer's own actions (rolled
// back on failure); no pull answer at all for longer than
// INBOX_ROWS_HELD_BOUND_MS is rows_unavailable; a filtered view re-reads its
// list (at most every INBOX_FILTERED_VIEW_REREAD_MS) when the stream brings a
// row it does not show.

import {
  activityRowDisplayPosition,
  activityRowFromAnswer,
  applySyncInboxRowChange,
  reduceActivityRow,
  type ActivityRowAnswer,
  type ActivityRowState,
} from "./activityRowPosition";
import type { SyncChangesCursor, SyncInboxRowsExcluded, SyncInboxRowsServed, SyncInboxTotals } from "./syncChanges";

/**
 * A failed bootstrap after an inboxReset `rows_unavailable` is tried again
 * after these delays in turn (the first at once), the last repeating: the
 * snapshot reads the same read model, so the client must not loop on it. A
 * successful bootstrap starts the sequence over. Stream-only: a first window
 * answering `syncCursor: null` takes the next step too (§6.1).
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

/**
 * Stream-only (§6.0): while Activity data is live the client pulls at least
 * this often without a socket event, so a flag turned off reaches every open
 * client within this plus one pull. The app runs it only in the foreground
 * with Activity visible, and pulls at once on returning.
 */
export const INBOX_STREAM_ONLY_FLOOR_PULL_MS = 60_000;

/**
 * The server's held bound (§2): past it a held pull becomes inboxReset
 * `rows_unavailable`. Stream-only (§6.0): a client that gets no pull answer at
 * all (network error, timeout, 5xx) for longer than this treats it the same
 * way. A held answer is an answer (§6.2c (d)).
 */
export const INBOX_ROWS_HELD_BOUND_MS = 30_000;

/** Stream-only (§6.2c (e)): a filtered view re-reads its list at most this often when the stream brings a row it does not show. */
export const INBOX_FILTERED_VIEW_REREAD_MS = 5_000;

/**
 * Stream-only (§6.5 (15)): an `ok` pull answer that does not yet reflect a socket message's seq for its conversation
 * is pulled again after these delays in turn (three tries, separate from the §2 backoff); then the client stops and
 * leaves it to the next socket event or the floor pull.
 */
export const INBOX_STREAM_ONLY_REPULL_MS = [1_000, 2_000, 4_000] as const;

export type InboxPullRow = {
  /** The row's id, as GET /api/channels/inbox?ids= takes it. */
  id: string;
  /** A row a v2 pull may not speak for (SyncInboxRowsExcluded). Absent: a conversation row the pull covers. */
  kind?: SyncInboxRowsExcluded;
  /** The row's latest activity time (ISO 8601), compared with `historyCutoff`. */
  activityAt: string;
  /** The totals group the row counts in (SyncInboxTotals `groups[].key`); absent: none. Stream-only own actions adjust it. */
  group?: string;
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

/** What asks for a pull: a socket event, a reconnect, the app back in the foreground. */
export type InboxPullTrigger = "socket" | "reconnect" | "foreground";

/** The viewer's own actions the stream-only cases drive (§6.2 exception 2, §6.2c (a)). */
export type InboxOwnAction = "markRead" | "done" | "markAllRead";

export type InboxPullEvent =
  | { type: "pull"; answer: InboxPullAnswer }
  /**
   * A first-window inbox answer (a bootstrap) arrived. `hasMore`: the list goes
   * on past it (stream-only: a row sorting after its last row is held, not
   * shown, until a page reaches it); absent = the list ends here.
   */
  | { type: "snapshot"; syncCursor: SyncChangesCursor | null; retryAfterMs?: number; rows: readonly InboxPullServedRow[]; totals?: SyncInboxTotals; hasMore?: boolean }
  /** A bootstrap's first-window read failed. */
  | { type: "snapshotFailed" }
  /** A later page (offset > 0) of the All list arrived. `hasMore` as on a snapshot. */
  | { type: "page"; rows: readonly InboxPullServedRow[]; hasMore?: boolean }
  | { type: "trigger"; trigger: InboxPullTrigger }
  /** Time passes with nothing else happening (the stream-only watchdog and the filtered view's 5 s bound read it). */
  | { type: "wait"; ms: number }
  /** A pull got no answer at all (network error, timeout, 5xx). */
  | { type: "pullFailed" }
  /**
   * A live message the unread predicate counts arrived for row `id`: it may nudge the shown unread count by one.
   * `seq` (stream-only, §6.5 (15)): the message's seq, as the socket event carries it; the client then expects a
   * pull answer to reflect it for that conversation, and keeps the nudge until one does or the tries run out.
   * `kind`: the conversation is one the pull excludes (a joint one: the socket event's conversation says so), held
   * or not; it never sets an expected seq.
   */
  | { type: "liveUnread"; id: string; seq?: string; kind?: SyncInboxRowsExcluded }
  /** The viewer's own action (on row `id`; none for markAllRead), applied at once. */
  | { type: "ownAction"; action: InboxOwnAction; id?: string }
  /** That action failed: what it changed goes back to what it was before it. No list read. */
  | { type: "ownActionFailed"; action: InboxOwnAction; id?: string }
  /** A filtered view's own list answer (its entry read or a re-read): the row ids it shows. */
  | { type: "filteredList"; ids: readonly string[] }
  /** Back to All from a filtered view. */
  | { type: "leaveFilteredView" };

/**
 * What the client asks next, `afterMs` from now. `none`: this step asks nothing
 * new (an event, the pull schedule already set, or the usual schedule pulls).
 * - `snapshot`: the bootstrap's first-window inbox read, with `since=` the
 *   cursor the client holds (`since`; absent on a cold start, no cursor). The
 *   client then takes the answer's `syncCursor` as it is: the server answers
 *   the older of `since` and its own position (SyncInboxSnapshotCursor).
 * - `pull`: in list mode, the one pull that asks the capability again
 *   (`INBOX_ROWS_LIST_MODE_RECHECK_MS`); the client's other pulls in list mode
 *   leave the capability out. Stream-only: also the floor pull.
 */
export type InboxPullNext = { request: "pull" | "snapshot" | "none"; afterMs: number; since?: SyncChangesCursor };

/**
 * What an own action changed, as it was before it. A row the stream brought since is dropped from `rows` (the
 * stream's version is newer); totals that arrived since leave `totals` undefined (the server's are newer).
 */
type OwnActionBefore = { rows: Readonly<Record<string, InboxPullRow | null>>; totals?: SyncInboxTotals | null };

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
  /** The latest v2 answer's `inboxRows.streamOnly` (absent: false). It applies only in sync mode: inboxStreamOnly. */
  streamOnly: boolean;
  /**
   * Stream-only (§6.2c (c)): a first window answered `syncCursor: null`. Pulls
   * go on from the cursor held, but the client is not caught up and re-reads
   * the first window on the backoff until a non-null `syncCursor` arrives.
   */
  awaitingSyncCursor: boolean;
  /**
   * Stream-only (§6.2b): the activity time of the last row the loaded pages
   * reach (the list sorts newest activity first); a held row older than it is
   * not shown until a page reaches it. null: the loaded pages reach the end.
   */
  loadedThrough: string | null;
  /** Stream-only (§6.2b): the row ids received (upserted or deleted) from the stream or the bootstrap since the last bootstrap. */
  received: readonly string[];
  /** Stream-only (§6.2): own actions not settled yet (key: row id, or `*` for markAllRead), with what they changed as it was. */
  ownActions: Readonly<Record<string, OwnActionBefore>>;
  /** Time passed in `wait` events, and when the last pull answer (held included) or bootstrap answer came. */
  nowMs: number;
  lastAnswerAtMs: number;
  /** Stream-only (§6.2c (e)): the filtered view open (null: All), the ids it shows, when its list was last read, a re-read due. */
  filteredView: { ids: readonly string[]; readAtMs: number; rereadAtMs: number | null } | null;
  /**
   * Stream-only (§6.5 (15)), per conversation (row id): the highest socket message seq not yet reflected by a pull
   * answer, the repulls spent on it (INBOX_STREAM_ONLY_REPULL_MS), and the live nudges kept on top of the totals.
   */
  expected: Readonly<Record<string, InboxPullExpected>>;
};

export type InboxPullExpected = { seq: string; tries: number; nudges: number };

export type InboxPullStreamOptions = { streamOnly?: boolean; loadedThrough?: string | null; received?: readonly string[] };

export function initialInboxPullState(
  cursor: SyncChangesCursor | null = null,
  rows: readonly InboxPullRow[] = [],
  totals: SyncInboxTotals | null = null,
  stream: InboxPullStreamOptions = {},
): InboxPullState {
  return {
    mode: "sync", cursor, rows: Object.fromEntries(rows.map((row) => [row.id, row])), excludes: [], backoffStep: null, totals,
    streamOnly: stream.streamOnly ?? false, awaitingSyncCursor: false, loadedThrough: stream.loadedThrough ?? null, received: stream.received ?? [],
    ownActions: {}, nowMs: 0, lastAnswerAtMs: 0, filteredView: null, expected: {},
  };
}

/** The client follows the stream-only rule: the latest answer said `streamOnly` and the rows are in sync mode (not `off`). */
export function inboxStreamOnly(state: InboxPullState): boolean {
  return state.mode === "sync" && state.streamOnly;
}

/** Caught up (§6.1): the client holds a cursor and is not waiting for a first window's non-null `syncCursor`. */
export function inboxPullCaughtUp(state: InboxPullState): boolean {
  return state.cursor !== null && !state.awaitingSyncCursor;
}

/** Stream-only (§6.2b): whether a held row is shown (within the loaded pages). Outside stream-only every held row is. */
export function inboxPullRowShown(state: InboxPullState, row: InboxPullRow): boolean {
  if (!inboxStreamOnly(state) || state.loadedThrough === null) return true;
  return !(Date.parse(row.activityAt) < Date.parse(state.loadedThrough));
}

export function reduceInboxRowsPull(state: InboxPullState, event: InboxPullEvent): { state: InboxPullState; next: InboxPullNext } {
  switch (event.type) {
    case "pull": return applyPull({ ...state, lastAnswerAtMs: state.nowMs }, event.answer);
    case "snapshot": return applySnapshot({ ...state, lastAnswerAtMs: state.nowMs }, event);
    case "snapshotFailed": {
      const step = nextBackoffStep(state);
      return { state: { ...state, backoffStep: step }, next: snapshotNext(state, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[step]!) };
    }
    case "page": return { state: applyPage(state, event), next: none() };
    case "trigger": return applyTrigger(state, event.trigger);
    case "wait": return { state: { ...state, nowMs: state.nowMs + event.ms }, next: none() };
    case "pullFailed": {
      // §6.0, §6.2c (d): an unreachable server never leaves a stream-only client silently frozen. With no answer at all
      // (a held one counts as an answer) for longer than the held bound, it is rows_unavailable: keep showing the
      // rows and bootstrap with the §2 backoff, the first try at once.
      if (inboxStreamOnly(state) && state.nowMs - state.lastAnswerAtMs > INBOX_ROWS_HELD_BOUND_MS) {
        return { state: { ...state, backoffStep: 0 }, next: snapshotNext(state, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[0]) };
      }
      return { state, next: { request: "pull", afterMs: INBOX_ROWS_DEFAULT_RETRY_MS } };
    }
    case "liveUnread": {
      // §4, §6.2 (1): a counted live message may nudge the shown unread count up by one; the next totals overwrite
      // it. The rows themselves change only through the stream.
      const nudged = state.totals ? { ...state.totals, totalUnreadCount: state.totals.totalUnreadCount + 1 } : state.totals;
      return { state: { ...state, totals: nudged, expected: expectLive(state, event, nudged !== state.totals) }, next: none() };
    }
    case "ownAction": return { state: applyOwnAction(state, event.action, event.id), next: none() };
    case "ownActionFailed": {
      const key = ownActionKey(event.action, event.id);
      const before = state.ownActions[key];
      if (!before) return { state, next: none() };
      const { [key]: _settled, ...ownActions } = state.ownActions;
      const rows: Record<string, InboxPullRow> = { ...state.rows };
      for (const [id, row] of Object.entries(before.rows)) {
        if (row) rows[id] = row;
        else delete rows[id];
      }
      return { state: { ...state, rows, totals: before.totals === undefined ? state.totals : before.totals, ownActions }, next: none() };
    }
    case "filteredList": return { state: { ...state, filteredView: { ids: [...event.ids], readAtMs: state.nowMs, rereadAtMs: null } }, next: none() };
    // The All list kept following the stream: returning to it reads nothing.
    case "leaveFilteredView": return { state: { ...state, filteredView: null }, next: none() };
  }
}

function applyPull(state: InboxPullState, answer: InboxPullAnswer): { state: InboxPullState; next: InboxPullNext } {
  const served = answer.inboxRows?.state;
  const wasStreamOnly = inboxStreamOnly(state);
  const streamOnly = answer.inboxRows?.streamOnly === true;
  if (served === "off") {
    const listed: InboxPullState = { ...state, mode: "list", cursor: answer.cursor, excludes: [], streamOnly, awaitingSyncCursor: false, filteredView: null };
    // Stream-only and the rows turned off: back to list mode at once, with one first-window read (a bootstrap).
    if (wasStreamOnly) return { state: listed, next: snapshotNext(listed, 0) };
    return { state: listed, next: { request: "pull", afterMs: INBOX_ROWS_LIST_MODE_RECHECK_MS } };
  }
  // Held: nothing was read. Keep the cursor the client held, even if the answer's differs (the server returns
  // `since` unchanged); ask again, read no list. Stream-only turned off is the exception: back to list mode at once.
  if (served === "held") {
    const held: InboxPullState = { ...state, streamOnly };
    if (wasStreamOnly && !streamOnly) return { state: { ...held, awaitingSyncCursor: false, filteredView: null }, next: snapshotNext(held, 0) };
    return { state: held, next: { request: "pull", afterMs: answer.retryAfterMs ?? INBOX_ROWS_DEFAULT_RETRY_MS } };
  }

  let rows = { ...state.rows };
  for (const change of answer.changes) rows = applyChange(rows, change);
  const excludes = answer.inboxRows?.excludes ?? [];
  if (answer.historyCutoff) rows = dropOlderThan(rows, answer.historyCutoff);
  const ids = answer.changes.map((change) => change.id);
  // Totals as they came (newer than the cursor is fine); none: keep the client's. What came also replaces what a
  // pending own action would roll back: the rows the stream brought, and the totals.
  const read: InboxPullState = {
    ...state, cursor: answer.cursor, rows, excludes, totals: answer.inboxTotals ?? state.totals, streamOnly,
    received: wasStreamOnly ? withIds(state.received, ids) : state.received,
    ownActions: supersedeOwnActions(state.ownActions, ids, answer.inboxTotals !== undefined),
    filteredView: wasStreamOnly ? followFilteredView(state, answer.changes) : state.filteredView,
  };

  // Back from list mode (the flag turned on): the rows came from list reads, so take a snapshot.
  if (state.mode === "list" && served === "ok") return { state: { ...read, mode: "sync" }, next: snapshotNext(read, 0) };
  // Stream-only turned off: back to list mode at once with one first-window read; turned on: take a snapshot, then follow.
  if (wasStreamOnly !== inboxStreamOnly(read)) {
    const switched = inboxStreamOnly(read) ? read : { ...read, awaitingSyncCursor: false, filteredView: null, expected: {} };
    return { state: switched, next: snapshotNext(switched, 0) };
  }
  // §6.5 (15). A reset bootstraps, reading the rows and totals afresh: what the socket led the client to expect starts over.
  const { repullMs, ...followed } = answer.inboxReset ? { expected: {}, totals: read.totals, repullMs: null } : followExpected(read, state.expected, answer);
  const next: InboxPullState = { ...read, ...followed };
  if (answer.inboxReset) {
    // Keep showing the rows held; bootstrap. rows_unavailable starts the backoff (at once, or after retryAfterMs if longer).
    if (answer.inboxReset.reason === "rows_unavailable") {
      return { state: { ...next, backoffStep: 0 }, next: snapshotNext(next, Math.max(INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[0], answer.retryAfterMs ?? 0)) };
    }
    return { state: next, next: snapshotNext(next, answer.retryAfterMs ?? 0) };
  }
  if (answer.retryAfterMs !== undefined) return { state: next, next: { request: "pull", afterMs: answer.retryAfterMs } };
  // Stream-only (§6.5 (15)): the answer does not reflect a socket message yet: pull again on the repull steps.
  if (repullMs !== null) return { state: next, next: { request: "pull", afterMs: repullMs } };
  // Stream-only: pull again at least every INBOX_STREAM_ONLY_FLOOR_PULL_MS without a socket event.
  if (inboxStreamOnly(next)) return { state: next, next: { request: "pull", afterMs: INBOX_STREAM_ONLY_FLOOR_PULL_MS } };
  return { state: next, next: none() };
}

/**
 * §6.5 (15): a socket message for a conversation the shown row has not reached yet is expected (the highest such
 * seq; a higher one starts the tries over). Only while stream-only, and only with a seq. Never for a conversation the
 * pull excludes (joint, object), whether its row is held (with a `kind`) or not yet (the event's `kind`, from the
 * socket message's conversation): the stream never brings it, and its position and the message's seq are in two
 * sequences (Tenny, #67 03bfa492). An event without a kind for a row not held is a covered conversation's first
 * message: expected as before.
 */
function expectLive(state: InboxPullState, event: Extract<InboxPullEvent, { type: "liveUnread" }>, nudged: boolean): InboxPullState["expected"] {
  const shown = state.rows[event.id];
  if (event.seq === undefined || !inboxStreamOnly(state) || event.kind !== undefined || shown?.kind !== undefined || reached(shown?.row.position ?? null, event.seq)) return state.expected;
  const held = state.expected[event.id];
  const seq = held && reached(held.seq, event.seq) ? held.seq : event.seq;
  const tries = held && seq === held.seq ? held.tries : 0;
  return { ...state.expected, [event.id]: { seq, tries, nudges: (held?.nudges ?? 0) + (nudged ? 1 : 0) } };
}

/**
 * §6.5 (15), on a stream-only `ok` answer (a held one never comes here): an expected seq is reflected when the
 * answer carries an upsert for its conversation at or past it, or the row held has reached it; then it, and its
 * nudge, clear. One not reflected spends a try, and the client pulls again after the step; once the three are spent it
 * clears too. While the first window owes a `syncCursor` (§6.2c (c)) no try is spent. The totals the answer brought get
 * the nudges still expected on top, so older totals do not take the badge back down. `repullMs`: the next try, or null.
 */
function followExpected(
  next: InboxPullState,
  before: InboxPullState["expected"],
  answer: InboxPullAnswer,
): Pick<InboxPullState, "expected" | "totals"> & { repullMs: number | null } {
  if (!inboxStreamOnly(next) || Object.keys(before).length === 0) return { expected: before, totals: next.totals, repullMs: null };
  const expected: Record<string, InboxPullExpected> = {};
  let repullMs: number | null = null;
  for (const [id, held] of Object.entries(before)) {
    const carried = answer.changes.some((change) => change.op === "upsert" && change.id === id && reached(change.row.position, held.seq));
    if (carried || reached(next.rows[id]?.row.position ?? null, held.seq)) continue;
    if (next.awaitingSyncCursor) {
      expected[id] = held;
      continue;
    }
    const step = INBOX_STREAM_ONLY_REPULL_MS[held.tries];
    if (step === undefined) continue;
    expected[id] = { ...held, tries: held.tries + 1 };
    repullMs = repullMs === null ? step : Math.min(repullMs, step);
  }
  const nudges = Object.values(expected).reduce((sum, held) => sum + held.nudges, 0);
  const totals = answer.inboxTotals && next.totals && nudges > 0 ? { ...next.totals, totalUnreadCount: next.totals.totalUnreadCount + nudges } : next.totals;
  return { expected, totals, repullMs };
}

/** A position (a decimal seq, or null: none) at or past `seq`, compared exactly. */
function reached(position: string | null, seq: string): boolean {
  return position !== null && BigInt(position) >= BigInt(seq);
}

/**
 * §6.2c (e): the filtered view follows the stream for the rows it shows (a delete takes one out); a row it does not
 * show re-reads its list, at most once every INBOX_FILTERED_VIEW_REREAD_MS from its last read.
 */
function followFilteredView(state: InboxPullState, changes: readonly InboxPullChange[]): InboxPullState["filteredView"] {
  const view = state.filteredView;
  if (!view) return view;
  const shown = new Set(view.ids);
  for (const change of changes) if (change.op === "delete") shown.delete(change.id);
  const unseen = changes.some((change) => change.op === "upsert" && !view.ids.includes(change.id));
  const rereadAtMs = unseen && view.rereadAtMs === null ? Math.max(state.nowMs, view.readAtMs + INBOX_FILTERED_VIEW_REREAD_MS) : view.rereadAtMs;
  return { ...view, ids: view.ids.filter((id) => shown.has(id)), rereadAtMs };
}

function applySnapshot(
  state: InboxPullState,
  snapshot: Extract<InboxPullEvent, { type: "snapshot" }>,
): { state: InboxPullState; next: InboxPullNext } {
  const streamOnly = inboxStreamOnly(state);
  // Stream-only (§6.2c (b)): a bootstrap keeps only the first window; the pages beyond it are read again when
  // scrolled to, and the received keys start over with what it delivered. Otherwise nothing is removed here.
  let rows: Record<string, InboxPullRow> = streamOnly ? {} : { ...state.rows };
  for (const served of snapshot.rows) rows = applyChange(rows, { op: "upsert", ...served });
  const read: InboxPullState = {
    ...state, rows, backoffStep: null, totals: snapshot.totals ?? state.totals,
    ...(streamOnly ? { received: snapshot.rows.map((row) => row.id), loadedThrough: pagesEnd(null, snapshot.rows, snapshot.hasMore), ownActions: {}, expected: {} } : {}),
  };
  // A bootstrap in list mode asks the capability again (the flag may have turned on).
  if (state.mode === "list") return { state: read, next: { request: "pull", afterMs: 0 } };
  // The cursor came with the content (never newer than it, never newer than the `since` sent): take it as is, pull at once.
  if (snapshot.syncCursor !== null) return { state: { ...read, cursor: snapshot.syncCursor, awaitingSyncCursor: false }, next: { request: "pull", afterMs: 0 } };
  // No cursor for this content: read the first window again later; never take a cursor first and read the list second.
  // Stream-only (§6.1, §6.2c (c)): after the longer of retryAfterMs and the backoff step (5 s, 15 s, 60 s, capped;
  // reset on a non-null answer), sending the cursor held then; pulls go on meanwhile, the client is not caught up.
  if (streamOnly) {
    const step = nextBackoffStep(state);
    return {
      state: { ...read, backoffStep: step, awaitingSyncCursor: true },
      next: snapshotNext(read, Math.max(snapshot.retryAfterMs ?? 0, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS[step]!)),
    };
  }
  return { state: read, next: snapshotNext(read, snapshot.retryAfterMs ?? INBOX_ROWS_DEFAULT_RETRY_MS) };
}

/**
 * Stream-only (§6.2b): the stream wins over a page. A page row whose id the client received from the stream or the
 * bootstrap since the last bootstrap keeps the client's version (or stays deleted); any other is added.
 */
function applyPage(state: InboxPullState, page: Extract<InboxPullEvent, { type: "page" }>): InboxPullState {
  const streamOnly = inboxStreamOnly(state);
  const received = new Set(state.received);
  let rows = { ...state.rows };
  for (const served of page.rows) {
    if (streamOnly && received.has(served.id)) continue;
    rows = applyChange(rows, { op: "upsert", ...served });
  }
  return streamOnly ? { ...state, rows, loadedThrough: pagesEnd(state.loadedThrough, page.rows, page.hasMore) } : { ...state, rows };
}

/** Where the loaded pages end after an answer: at its last (oldest) row while the list goes on; null at the list's end. */
function pagesEnd(before: string | null, rows: readonly InboxPullServedRow[], hasMore: boolean | undefined): string | null {
  if (hasMore !== true) return null;
  let end = before;
  for (const row of rows) if (end === null || Date.parse(row.activityAt) < Date.parse(end)) end = row.activityAt;
  return end;
}

function applyTrigger(state: InboxPullState, trigger: InboxPullTrigger): { state: InboxPullState; next: InboxPullNext } {
  // Stream-only (§6.1): a socket event, a reconnect or the foreground only triggers a pull, never a list read.
  if (inboxStreamOnly(state) || trigger === "socket") return { state, next: { request: "pull", afterMs: 0 } };
  // Otherwise a reconnect or the foreground is a bootstrap, as today (in list mode it asks the capability again after it).
  return { state, next: snapshotNext(state, 0) };
}

function ownActionKey(action: InboxOwnAction, id: string | undefined): string {
  return action === "markAllRead" ? "*" : id ?? "";
}

/**
 * §6.2 (2): the viewer's own action applies to the row at once, and the shown totals and its group's counts move by
 * that row's own contribution (its unread count; Done: also its place in the count). §6.2c (a): Mark all read sets
 * All's unread counts and every group's to 0 and reads every row the stream covers (excluded rows stay as they
 * are). What it changed is kept until it settles: a failure puts it back. A later action of the same key (the same
 * row, or Mark all read again) records afresh: it rolls back to what was shown just before it.
 */
function applyOwnAction(state: InboxPullState, action: InboxOwnAction, id: string | undefined): InboxPullState {
  const key = ownActionKey(action, id);
  if (action === "markAllRead") {
    const rows: Record<string, InboxPullRow> = { ...state.rows };
    const before: Record<string, InboxPullRow | null> = {};
    for (const held of Object.values(state.rows)) {
      if (held.kind !== undefined) continue;
      before[held.id] = held;
      rows[held.id] = { ...held, row: readRow(held.row) };
    }
    const totals = state.totals && {
      ...state.totals, totalUnreadCount: 0, activeUnreadCount: 0, groups: state.totals.groups.map((group) => ({ ...group, unreadCount: 0 })),
    };
    return { ...state, rows, totals, ownActions: { ...state.ownActions, [key]: { rows: before, totals: state.totals } } };
  }
  const held = id === undefined ? undefined : state.rows[id];
  if (!held) return state;
  const ownActions = { ...state.ownActions, [key]: { rows: { [held.id]: held }, totals: state.totals } };
  const unread = held.row.unreadCount;
  if (action === "markRead") {
    return { ...state, rows: { ...state.rows, [held.id]: { ...held, row: readRow(held.row) } }, totals: adjustTotals(state.totals, held, { count: 0, unread: -unread }), ownActions };
  }
  const { [held.id]: _done, ...rows } = state.rows;
  return { ...state, rows, totals: adjustTotals(state.totals, held, { count: -1, unread: -unread }), received: withIds(state.received, [held.id]), ownActions };
}

/** The row read up to what it shows: no unread, no @. */
function readRow(row: ActivityRowState): ActivityRowState {
  const position = activityRowDisplayPosition(row);
  if (position === null) return { ...row, unreadCount: 0, hasMention: false, mentionOnly: false };
  return reduceActivityRow(row, { type: "read", seq: position }).row;
}

function adjustTotals(totals: SyncInboxTotals | null, row: InboxPullRow, by: { count: number; unread: number }): SyncInboxTotals | null {
  if (!totals) return totals;
  const object = row.kind === "object";
  return {
    ...totals,
    totalCount: totals.totalCount + by.count,
    totalUnreadCount: totals.totalUnreadCount + by.unread,
    activeUnreadCount: totals.activeUnreadCount + by.unread,
    groups: totals.groups.map((group) => (group.key === row.group ? { ...group, count: group.count + by.count, unreadCount: group.unreadCount + by.unread } : group)),
    objectCount: totals.objectCount + (object ? by.count : 0),
    objectUnreadCount: totals.objectUnreadCount + (object ? by.unread : 0),
  };
}

function supersedeOwnActions(actions: InboxPullState["ownActions"], ids: readonly string[], totals: boolean): InboxPullState["ownActions"] {
  if (ids.length === 0 && !totals) return actions;
  return Object.fromEntries(Object.entries(actions).map(([key, before]) => {
    const rows = Object.fromEntries(Object.entries(before.rows).filter(([id]) => !ids.includes(id)));
    return [key, totals ? { rows } : { ...before, rows }];
  }));
}

function withIds(ids: readonly string[], more: readonly string[]): readonly string[] {
  const set = new Set(ids);
  for (const id of more) set.add(id);
  return [...set];
}

function nextBackoffStep(state: InboxPullState): number {
  return Math.min((state.backoffStep ?? 0) + 1, INBOX_ROWS_BOOTSTRAP_BACKOFF_MS.length - 1);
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
  return { ...rows, [change.id]: { ...held, ...(served.group === undefined ? {} : { group: served.group }), activityAt: later(held.activityAt, served.activityAt), row } };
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
