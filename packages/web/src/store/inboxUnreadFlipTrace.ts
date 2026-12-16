// Watches the Activity list for rows whose unread state flips without the
// person asking for it on that row, and says what flipped it
// (utils/activityUnreadTrace.ts, #proj-o11y:#53). Tracing only: it reads the
// store, never writes it.
//
// What changed the store is tagged where the change is made, around the
// synchronous code that makes it (withInboxUnreadSource): the store's actions
// are wrapped here (installInboxUnreadFlipTrace), and the paths that set the
// store after an await (a list load, a row re-read, a Mark as Unread's
// answer) wrap their own set. A change nobody tagged is `unknown`.
import { currentTimeMs } from "@botiverse/raft-shared";
import type { InboxScopeReadFrontier } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { reportInboxDoneRowsReappeared } from "./inboxDoneRows";
import type { InboxDoneRowChange } from "./inboxDoneRows";
import { getInboxItemKey } from "./inboxItem";
import { isJointActivityRow } from "./inboxJointLiveKeep";
import type { InboxItem, InboxState } from "./inboxStore";
import { reportActivityUnreadFlipped } from "../utils/activityUnreadTrace";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import type { ActivityUnreadFlipCause, ActivityUnreadFlipSource, ActivityUnreadSeqChange } from "../utils/activityUnreadTrace";

type ConversationRow = Extract<InboxItem, { kind: "channel" | "dm" | "thread" }>;
type StoreApi = {
  getState: () => InboxState;
  setState: (partial: Partial<InboxState>) => void;
  subscribe: (listener: (state: InboxState, previous: InboxState) => void) => () => void;
};

/** `user_action`: the person's own Mark as Read / Unread / Read all; not reported. */
export type InboxUnreadSource = ActivityUnreadFlipSource | "user_action";

const MAX_OPENS = 200;

let scopedSource: InboxUnreadSource | null = null;
/**
 * The newest seq the read-state projection being applied counted (its
 * `throughSeq`), while it is applied. A live message re-counts its
 * conversation (messageStore.addMessage) before the row's own patch moves its
 * latestActivitySeq, so the row alone would show a new message as a revert
 * (#triage:#682).
 */
let scopedCountedThroughSeq: string | null = null;
/**
 * The rows a server answer listed, as it served them (before this tab's holds
 * and keeps), by inbox key, while that answer is applied: a clear (`to_read`)
 * it caused says what the answer itself had (#raft-architecture:#67, Tenny
 * 23926322).
 */
let scopedAnsweredRows: ReadonlyMap<string, AnsweredRow> | null = null;
/**
 * Rows a stored read-state projection lowered (projectInboxItem), by the row
 * object it produced: that projection's covered-through seq (`throughSeq`),
 * so a clear says which projection made it (#raft-architecture:#67, Tenny
 * d0ba0b12). By object, so nothing outlives the row.
 */
const loweredByProjection = new WeakMap<InboxItem, string>();
/** One change can flip many rows (a read-all elsewhere): at most this many events for it, each saying how many flipped. */
export const MAX_FLIP_EVENTS_PER_CHANGE = 20;
/**
 * A row an answer listed, as served, with the read state (cursor) it was
 * served with and the answer's `X-Raft-Inbox-Backend`.
 */
type AnsweredRow = { row: ConversationRow; readState: InboxScopeReadFrontier | undefined; backend: string | null };
const opens = new Map<string, { atMs: number; latestActivitySeq: string | null }>();

const isConversation = (item: InboxItem): item is ConversationRow => item.kind === "channel" || item.kind === "dm" || item.kind === "thread";
const isUnread = (row: ConversationRow) => row.unreadCount > 0;
/** A row's latest message id: a thread's latest activity message, a channel or DM's last message. */
const rowMessageId = (row: ConversationRow): string | null => (row.kind === "thread" ? row.latestActivityMessageId : row.lastMessageId) ?? null;

/**
 * Run `work`, tagging the store changes it makes synchronously. The innermost
 * tag wins, except inside the person's own act (`user_action`), which no
 * action it calls re-tags (Mark as Unread's answer goes through the
 * read-state projection, itself tagged realtime_event).
 */
export function withInboxUnreadSource<T>(source: InboxUnreadSource, work: () => T): T {
  const outer = scopedSource;
  scopedSource = outer === "user_action" ? outer : source;
  try {
    return work();
  } finally {
    scopedSource = outer;
  }
}

/**
 * Run `work` (a store change applying a server answer: a list load, a row
 * re-read) with the rows that answer listed, as served, so a clear it causes
 * can carry them. Rows, the read state each was served with (by index), and
 * the answer's backend header; no other state.
 */
export function withInboxAnsweredRows<T>(
  answered: readonly InboxItem[],
  readStates: readonly (InboxScopeReadFrontier | undefined)[],
  backend: string | null,
  work: () => T,
): T {
  const outer = scopedAnsweredRows;
  const rows = new Map<string, AnsweredRow>();
  answered.forEach((item, index) => {
    if (isConversation(item)) rows.set(getInboxItemKey(item), { row: item, readState: readStates[index], backend });
  });
  scopedAnsweredRows = rows;
  try {
    return work();
  } finally {
    scopedAnsweredRows = outer;
  }
}

/**
 * A clear's answered row, for slock.state.transition (ids and seqs only, no
 * content; field names shared with the App's event): the served row's
 * `answered_unread_count`, `answered_seq` (its latestActivitySeq) and
 * `answered_last_message_id` (a thread's latest activity message, a channel or
 * DM's last message), its served read cursor: `answered_max_read_seq` and
 * `answered_read_state_version` (`-` when the row was served without one:
 * no cursor row, a corrupt one, or no read state at all), the cursor its count
 * used, `answered_materialized_read_seq` (the row's `materializedLastReadSeq`;
 * `-` when the answer leaves it out, as the list answer does today), and
 * `answered_backend` (the answer's `X-Raft-Inbox-Backend`); `-` for a null.
 * Absent when the change applied no answer listing the row.
 */
function answeredDetail(answered: AnsweredRow | undefined): string {
  if (!answered) return "";
  const { row, readState, backend } = answered;
  const cursor = readState?.kind === "present" ? readState : null;
  return `;answered_unread_count=${row.unreadCount};answered_seq=${row.latestActivitySeq ?? "-"};answered_last_message_id=${rowMessageId(row) ?? "-"}`
    + `;answered_max_read_seq=${cursor?.maxReadSeq ?? "-"};answered_read_state_version=${cursor?.readStateVersion ?? "-"}`
    + `;answered_materialized_read_seq=${materializedReadSeq(row)};answered_backend=${backend ? backend.replace(/[^\w.-]/g, "_") : "-"}`;
}

/** The served row's `materializedLastReadSeq` as a decimal seq, or `-` (not served, or not a seq). */
function materializedReadSeq(row: ConversationRow): string {
  const value = (row as { materializedLastReadSeq?: string | number | null }).materializedLastReadSeq;
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return "-";
}

/** A stored projection lowered `row` (the row it produced): its covered-through seq goes on the row's clear. */
export function noteProjectionLowered(row: InboxItem, coveredThroughSeq: number | null | undefined): void {
  loweredByProjection.set(row, coveredThroughSeq == null ? "-" : String(coveredThroughSeq));
}

/** The person opened this row (Activity's list): a later flip back to unread is measured from here. */
export function noteActivityRowOpened(item: InboxItem): void {
  if (!isConversation(item)) return;
  const key = getInboxItemKey(item);
  opens.delete(key);
  opens.set(key, { atMs: currentTimeMs(), latestActivitySeq: item.latestActivitySeq });
  if (opens.size > MAX_OPENS) opens.delete(opens.keys().next().value!);
}

function seqChange(before: ConversationRow, after: ConversationRow): ActivityUnreadSeqChange {
  const latest = before.latestActivitySeq !== after.latestActivitySeq;
  const marker = (before.readStateLatestActivitySeq ?? null) !== (after.readStateLatestActivitySeq ?? null);
  return latest && marker ? "both" : latest ? "latest" : marker ? "marker" : "none";
}

/** Opening the row reads it: `read` is that read (markRead), tagged open_read. */
export function readActivityRowOnOpen<T>(item: InboxItem, read: () => T): T {
  noteActivityRowOpened(item);
  return withInboxUnreadSource("open_read", read);
}

/** Compare two store states row by row and report each listed row whose unread state flipped. */
export function reportInboxUnreadFlips(
  previous: readonly InboxItem[],
  next: readonly InboxItem[],
  source: InboxUnreadSource,
  countedThroughSeq: string | null = null,
  answeredRows: ReadonlyMap<string, AnsweredRow> | null = null,
): void {
  if (previous === next || source === "user_action") return;
  const before = new Map<string, ConversationRow>();
  for (const item of previous) if (isConversation(item)) before.set(getInboxItemKey(item), item);
  const flips: Array<[ConversationRow, ConversationRow]> = [];
  for (const row of next) {
    if (!isConversation(row)) continue;
    const old = before.get(getInboxItemKey(row));
    if (old && isUnread(old) !== isUnread(row)) flips.push([old, row]);
  }
  for (const [old, row] of flips.slice(0, MAX_FLIP_EVENTS_PER_CHANGE)) {
    const key = getInboxItemKey(row);
    const open = opens.get(key);
    const toUnread = isUnread(row);
    // The re-count that raised it counted a message past the row's activity: a new message, not a revert.
    const countedPast = toUnread && countedThroughSeq !== null && compareActivitySeq(countedThroughSeq, old.latestActivitySeq) > 0;
    const newer = countedPast || compareActivitySeq(row.latestActivitySeq, old.latestActivitySeq) > 0;
    let cause: ActivityUnreadFlipCause = newer ? "newer_activity" : "none";
    if (toUnread && open && !countedPast && compareActivitySeq(row.latestActivitySeq, open.latestActivitySeq) <= 0) cause = "open_read_reverted";
    const direction = toUnread ? "to_unread" : "to_read";
    const seqChanged = seqChange(old, row);
    const joint = isJointActivityRow(row);
    reportActivityUnreadFlipped({
      direction,
      source,
      cause,
      rowKind: row.kind,
      msSinceOpen: open ? currentTimeMs() - open.atMs : null,
      seqChanged,
      unreadBefore: old.unreadCount,
      unreadAfter: row.unreadCount,
      flipsInChange: flips.length,
      joint,
    });
    // The same flip with its row (#raft-architecture:#67, AndyLok 1148112b): on the bisect-tier family,
    // entityId the inbox key as activity:inplace_check (position_audit) carries it, so a flip joins that
    // row's checks and its channel's activity:touch (entityId the channel id) by row.
    emitStateTransitionTrace({
      domain: "inbox",
      event: "activity:unread_flip",
      entityId: key,
      outcome: "applied",
      outcomeDetail: `direction=${direction};source=${source};cause=${cause};joint=${joint ? 1 : 0};row_kind=${row.kind};seq_changed=${seqChanged}${toUnread ? "" : `;lowered_by_projection_covered_seq=${loweredByProjection.get(row) ?? "-"}${answeredDetail(answeredRows?.get(key))}`}`,
      touched: 1,
      timestamp: currentTimeMs(),
    });
  }
}

const ACTION_SOURCES = {
  receiveChannelMessage: "in_place_patch",
  receiveThreadReply: "in_place_patch",
  updateThreadActivityMeta: "realtime_event",
  clearReadForChannel: "local_read",
  applyRemoteDone: "realtime_event",
  markUnread: "user_action",
  markThreadUnread: "user_action",
  markAllRead: "user_action",
} as const satisfies Partial<Record<keyof InboxState, InboxUnreadSource>>;

function doneRowChange(source: InboxUnreadSource): InboxDoneRowChange {
  if (source === "background_reread" || source === "list_refresh") return "list_read";
  return source === "user_action" ? "user_action" : "other";
}

let installed: (() => void) | null = null;

/** Start watching (once per store; the returned stop is for tests). */
export function installInboxUnreadFlipTrace(store: StoreApi): () => void {
  installed?.();
  const state = store.getState();
  const wrapped: Partial<InboxState> = {};
  for (const [name, source] of Object.entries(ACTION_SOURCES) as Array<[keyof typeof ACTION_SOURCES, InboxUnreadSource]>) {
    const action = state[name] as (...args: unknown[]) => unknown;
    (wrapped as Record<string, unknown>)[name] = (...args: unknown[]) => withInboxUnreadSource(source, () => action(...args));
  }
  // markRead: an open's read when the open tags it (readActivityRowOnOpen), else the person's own Mark as Read.
  const markRead = state.markRead;
  wrapped.markRead = (item, options) => withInboxUnreadSource(scopedSource ?? "user_action", () => markRead(item, options));
  // applyReadStateProjection: a read-state event or sync tags itself
  // (applyReadStateUpdate, realtime_event); untagged, it is this tab
  // re-counting from its loaded messages (#triage:#682).
  const applyReadStateProjection = state.applyReadStateProjection;
  wrapped.applyReadStateProjection = (channelId, projection) => {
    const outer = scopedCountedThroughSeq;
    scopedCountedThroughSeq = projection.throughSeq == null ? null : String(projection.throughSeq);
    try {
      return withInboxUnreadSource(scopedSource ?? "local_projection", () => applyReadStateProjection(channelId, projection));
    } finally {
      scopedCountedThroughSeq = outer;
    }
  };
  store.setState(wrapped);
  const unsubscribe = store.subscribe((next, previous) => {
    const source = scopedSource ?? "unknown";
    reportInboxUnreadFlips(previous.items, next.items, source, scopedCountedThroughSeq, scopedAnsweredRows);
    // A row this tab wrote a Done for, listed again (#triage:#656).
    reportInboxDoneRowsReappeared(previous.items, next.items, doneRowChange(source));
  });
  installed = () => {
    unsubscribe();
    store.setState(Object.fromEntries(Object.keys(wrapped).map((name) => [name, state[name as keyof InboxState]])) as Partial<InboxState>);
    installed = null;
  };
  return installed;
}

/** TEST-ONLY. */
export function resetInboxUnreadFlipTraceForTests(): void {
  scopedSource = null;
  scopedCountedThroughSeq = null;
  scopedAnsweredRows = null;
  opens.clear();
}
