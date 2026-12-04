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
import { compareActivitySeq } from "./activitySeq";
import { reportInboxDoneRowsReappeared } from "./inboxDoneRows";
import type { InboxDoneRowChange } from "./inboxDoneRows";
import { getInboxItemKey } from "./inboxItem";
import type { InboxItem, InboxState } from "./inboxStore";
import { reportActivityUnreadFlipped } from "../utils/activityUnreadTrace";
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
/** One change can flip many rows (a read-all elsewhere): at most this many events for it, each saying how many flipped. */
export const MAX_FLIP_EVENTS_PER_CHANGE = 20;
const opens = new Map<string, { atMs: number; latestActivitySeq: string | null }>();

const isConversation = (item: InboxItem): item is ConversationRow => item.kind === "channel" || item.kind === "dm" || item.kind === "thread";
const isUnread = (row: ConversationRow) => row.unreadCount > 0;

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
export function reportInboxUnreadFlips(previous: readonly InboxItem[], next: readonly InboxItem[], source: InboxUnreadSource, countedThroughSeq: string | null = null): void {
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
    reportActivityUnreadFlipped({
      direction: toUnread ? "to_unread" : "to_read",
      source,
      cause,
      rowKind: row.kind,
      msSinceOpen: open ? currentTimeMs() - open.atMs : null,
      seqChanged: seqChange(old, row),
      unreadBefore: old.unreadCount,
      unreadAfter: row.unreadCount,
      flipsInChange: flips.length,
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
    reportInboxUnreadFlips(previous.items, next.items, source, scopedCountedThroughSeq);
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
  opens.clear();
}
