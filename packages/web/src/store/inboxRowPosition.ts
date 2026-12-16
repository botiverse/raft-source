/**
 * #244 (inbox redesign, step 2; formerly flag `inbox_row_position_v1`, now always on):
 * each listed Activity row is kept by the per-row position rule, the shared
 * `reduceActivityRow` and `activityLiveUnread` (packages/shared,
 * activityRowPosition.ts / activityUnreadPredicate.ts, pinned by the
 * contract cases in contract-cases/activity-row/).
 *
 * - A live message on a listed row (inboxStore receiveThreadReply /
 *   receiveChannelMessage, socketBridge) is applied, ignored as a repeat, or
 *   ambiguous: then that one row is re-read, never the list.
 * - An answer (a list read, or a row re-read) merges per row: one older than
 *   the row's delivered position leaves the row; otherwise the row takes it
 *   and the live seqs applied above it count again (mergeAnswerByPosition).
 *   A row shown at a newer message than the answer keeps what it shows.
 * - A persisted read of a listed row clears it, or re-reads the row when the
 *   read cannot be split here (readPersistedByPosition).
 *
 * Per row (by its conversation: the channel, DM, thread or task conversation)
 * the client keeps what the reducer needs beyond the row the store shows: the
 * position its last answer delivered, the seqs applied above it since, and
 * whether a commit-order inversion was seen. It is valid only while the row
 * still shows the position it implies (another path moved the row: start
 * again from the row as shown). Its read seq and Mark as Unread ceiling are about
 * reads, not the position: kept either way (foldLedgerReadByPosition, markUnreadByPosition).
 *
 * Row re-reads (`GET /api/channels/inbox?ids=`, `X-Raft-Fetch-Reason:
 * position_reread`, the trigger in `X-Raft-Fetch-Trigger`): at most one in
 * flight per row; rows asked for meanwhile wait and go together in one read.
 * Each waits ROW_REREAD_DELAY_MS first, so a row the view is a moment behind
 * on (RisingWave lags the write by ~1-2 s) comes back with the message, and
 * the two deliveries of one reply (message:new, thread:updated) ask once.
 * A row read's answer judges its rows (the drift check, `inbox.inplace.scope`
 * = `row`, trigger = why it was read); an asked-for row it leaves out is no
 * longer the list's: the list is re-read (`row_missing`). One live message in
 * POSITION_AUDIT_EVERY applied with no re-read is audited the same way
 * (`position_audit`), Tenny's acceptance number. Every audit scheduled ends
 * in exactly one check: judged (noop / conflict), or `result=not_judged` with
 * its cause (AuditNotJudgedCause), so the audits' denominator is known.
 *
 * A mention of me in a muted conversation's range is judged here too (#244
 * contract case muted_mention_lights_without_moving): RisingWave keeps the row
 * at its last message before the mute (the verdict's `moves: false`), so the
 * mention lights the @ without counting or moving the row; a mention-only row
 * moves with it. Any other message there does not reach Activity at all
 * (socketBridge isMessageActivitySuppressedByMute; muted_message_leaves_row).
 *
 * A thread not listed whose `thread:updated` carries its whole row is
 * inserted by inboxThreadInsert.ts, with its state here (keepRowState).
 *
 * A row not listed that a `dm:new`, a live message or a reply asks for (inboxUnlistedRow.ts) is re-read
 * alone and inserted from the answer (requestRowInsert, inboxRowInsert.ts).
 *
 * Not handled here (the list re-read stays): any other row not listed, a joint conversation (global
 * messages.seq, but its display pair can name another message than the storage-latest one), and the
 * thread-replies rebaseline. #triage:#645: my own message with mentions is
 * handled like any other: the server produces no mention_action rows.
 */
import {
  INBOX_BACKEND_HEADER,
  INBOX_REFRESH_COALESCED_HEADER,
  INBOX_REFRESH_TRIGGER_HEADER,
  activityLiveUnread,
  activityRowDisplayPosition,
  activityRowLeftOut,
  compareActivityRowSeq,
  currentTimeMs,
  isCanonicalActivitySeq,
  reduceActivityRow,
} from "@botiverse/raft-shared";
import type {
  ActivityRowAppliedSeq,
  InboxInsertRefusal,
  InboxRefreshRefusal,
  ActivityRowRereadReason,
  ActivityRowState,
  ActivityUnreadMessage,
  ActivityUnreadScope,
  ActivityUnreadVerdict,
  InboxRefreshTrigger,
  InboxScopeReadFrontier,
} from "@botiverse/raft-shared";
import type { StoreApi } from "zustand";
import api from "../api/client";
import { isTaskConversationItem, normalizeTaskConversationRow } from "../utils/taskConversation";
import { withServedTaskWaiting } from "../utils/taskWaiting";
import { isPageHidden } from "../utils/visiblePoll";
import { getActivityReadStateRevision, hasActivityReadHold } from "./activityReadState";
import { CHANNEL_DETAIL_REASON_HEADER } from "./channelDetailReason";
import { isMessageInMutedActivityRange } from "./channelRealtimeSync";
import { safeSeqToDecimalString } from "./activitySeq";
import { decrementInboxGroupCounts, touchInboxGroupActivity } from "./inboxGroups";
import { inboxRowPlaceAt } from "./inboxInsertedThreadRow";
import { advancedRow, movedFrontiers, unreadFields } from "./inboxRowAdvance";
import { insertAnsweredRows } from "./inboxRowInsert";
import { checkRowAnswerDrift, noteInPlaceRow, readPersistedSkipsReread, recordAuditNotJudged } from "./inboxInPlaceUnread";
import type { AuditNotJudgedCause, InboxLiveUnread } from "./inboxInPlaceUnread";
import { auditFollowupsNotJudged, clearAuditFollowups, followupDetail, scheduleAuditFollowup } from "./inboxAuditFollowup";
import type { AuditFollowup, AuditFollowupOrigin } from "./inboxAuditFollowup";
import { getInboxItemKey } from "./inboxItem";
import { isJointActivityRow } from "./inboxJointLiveKeep";
import { withInboxAnsweredRows, withInboxUnreadSource } from "./inboxUnreadFlipTrace";
import { clearLedgerReadFolds, takeLedgerReadEvents } from "./inboxRowReadSeq";
import { canonicalOrNull, clearRowStates, forgetRowReadFields, forgetRowState, keepRowState, leftOutStateOf, rowPositionStateOf, rowStateOf, scopeOf } from "./inboxRowState";
import type { RowReadEvent } from "./inboxRowReadSeq";
import { inPlaceUnreadTotals } from "./inboxLivePatch";
import type { RowInsertPort } from "./inboxRowInsert";
import type { InboxItem, InboxState } from "./inboxStore";
import { getPendingReadSeq, useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { consumeReadStateSnapshotRows, getAcceptedReadState, getReadStateLedgerGeneration } from "./readStateSync";
import { peopleActivityRowsOn } from "./quietLine";
import { registerServerReset } from "./serverResetRegistry";
import { responseHeader } from "./responseHeader";
import { useServerStore } from "./serverStore";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

// Per-row client state (the reducer's state beyond the row shown, live moves included): inboxRowState.ts.
export { isLiveMovedRow, keepRowState, LIVE_MOVED_KEEP_MS, rowPositionStateOf } from "./inboxRowState";

/** The rows' read/Done holds of a list answer (inboxStore), for a row re-read's rows. */
/** `sentAt`: the open-read clock when the read was sent (a row opened here since holds read against it). */
type ServedRowHolds = (serverId: string | null, items: InboxItem[], frontiers: readonly (InboxScopeReadFrontier | undefined)[], sentAt: number) => InboxItem[];

/** What the inbox store hands this module (it imports this one, so it registers rather than being imported). */
type InboxStorePort = {
  store: StoreApi<InboxState>;
  holds: ServedRowHolds;
  /** The open-read clock (currentInboxOpenReadClock): a row read captures it when sent. */
  openReadClock: () => number;
  /** #67: a joint row's answer (a task_waiting / row_undone re-read too) through the list's live keeps (preserveNewer*Activity), by message id. */
  jointKeep: (current: ConversationRow, served: ConversationRow) => ConversationRow;
  /** The throttled list re-read (requestInboxBackgroundRefresh): a hidden page owes it, a failed row read falls back to it. */
  listReread: (trigger: InboxRefreshTrigger, refused?: InboxRefreshRefusal, detail?: InboxInsertRefusal) => void;
} & RowInsertPort;

let port: InboxStorePort | null = null;

export function registerInboxRowPositionStore(next: InboxStorePort): void {
  port = next;
}

/**
 * What only this screen knows of a read the reducer has not been given: a
 * read hold on the scope (`all`), or a read still queued here (its seq). The
 * reducer's own read event (shared applyRead) takes the applied seqs a read
 * covers out of the count; a read made here but not yet persisted is not a
 * reducer event yet, so the applied seqs it covers do not count again on an
 * answer.
 *
 * Seqs are exact decimal strings everywhere in this module except here and in
 * readPersistedByPosition: the queued read and the accepted read state are
 * stored as Numbers (messageStore, readStateSync). This is the one non-exact
 * place: a seq past 2^53 would compare wrongly.
 */
function readThrough(scopeId: string): bigint | "all" | null {
  const serverId = useServerStore.getState().current?.id ?? null;
  if (hasActivityReadHold({ serverId, principalId: useMessageStore.getState().currentUserId }, scopeId)) return "all";
  const pending = getPendingReadSeq(scopeId);
  return pending > 0 ? BigInt(pending) : null;
}

function withReadApplied(scopeId: string, row: ActivityRowState): ActivityRowState {
  if (row.applied.length === 0) return row;
  const read = readThrough(scopeId);
  if (read === null) return row;
  const covered = (entry: ActivityRowAppliedSeq) => read === "all" || BigInt(entry.seq) <= read;
  if (!row.applied.some((entry) => covered(entry) && (entry.counts || entry.mention))) return row;
  return { ...row, applied: row.applied.map((entry) => (covered(entry) ? { ...entry, counts: false, mention: false } : entry)) };
}

// ---- Live messages --------------------------------------------------------------

const REREAD_TRIGGER: Record<ActivityRowRereadReason, InboxRefreshTrigger> = {
  ambiguous_seq: "ambiguous_seq",
  inversion: "row_inversion",
  null_position: "row_null_position",
  unjudged: "row_unjudged",
  partial_read: "row_partial_read",
  live_moved: "catch_up_retry",
};

function isOwn(message: Message): boolean {
  const viewer = useMessageStore.getState().currentUserId;
  return message.senderType === "user" && !!viewer && message.senderId === viewer;
}

/**
 * The shared predicate's verdict for `message` on `row`. `live` brings what
 * only the screen knows: it does not count (`live.counts` false) because it is
 * read as it arrives (the open conversation at its bottom, a queued read, a
 * read hold) or is the person's own; `live.loaded`: the loaded messages'
 * read-state projection already set the row's unread, so it adds nothing
 * (receiveLiveByPosition asks with `loaded: false` and keeps the projected
 * count instead, so the record still says whether the message counts).
 */
export function rowPositionVerdict(row: ConversationRow, message: Message, live: Pick<InboxLiveUnread, "counts" | "loaded">): ActivityUnreadVerdict {
  if (live.loaded) return { counts: false, mention: false, moves: true };
  const viewer = useMessageStore.getState().currentUserId;
  if (!viewer) return { counts: null, mention: false, moves: true };
  const scope: ActivityUnreadScope = row.kind === "thread"
    ? { rowKind: isTaskConversationItem(row) ? "task" : "thread", threadFollowed: row.isFollowing !== false, readOnArrival: !live.counts }
    : { rowKind: row.kind, activityMuted: isMessageInMutedActivityRange(message), readOnArrival: !live.counts };
  // people_activity_rows_v0 for the reader's server, as the server reads it for this row (#324).
  return activityLiveUnread(message as unknown as ActivityUnreadMessage, { type: "user", id: viewer }, scope, { peopleActivityRows: peopleActivityRowsOn() });
}


/**
 * A live message for a listed row, by the per-row rule. True: taken
 * (applied, a repeat, or its row re-read): no list re-read. False: not this
 * path's (no live verdict, the row not listed or not handled here,
 * see the header); the caller goes on as before.
 */
export function receiveLiveByPosition(message: Message, live: InboxLiveUnread | undefined, kind: "thread" | "channel"): boolean {
  if (!port || !live) return false;
  const { store } = port;
  const state = store.getState();
  const existing = state.items.find((item): item is ConversationRow => kind === "thread"
    ? item.kind === "thread" && item.threadChannelId === message.channelId
    : (item.kind === "channel" || item.kind === "dm") && item.channelId === message.channelId);
  if (!existing || isJointActivityRow(existing)) return false;
  const scopeId = scopeOf(existing);
  const seq = canonicalOrNull(safeSeqToDecimalString(message.seq));
  // A message the loaded messages' read-state projection already counted
  // (`live.loaded`: addMessage set the row's unread first) is recorded with
  // its real verdict, so a later answer behind it adds it back; only this
  // patch does not add it again (#triage:#244: recorded as not counting, a
  // lagging answer's merge dropped it, 4 of 4 on staging).
  const preCounted = live.loaded;
  const verdict = rowPositionVerdict(existing, message, { counts: live.counts, loaded: false });
  foldLedgerReadByPosition(scopeId); // A read accepted before this message (another device's) makes it read (#67).
  const before = rowPositionStateOf(existing);
  const applied = reduceActivityRow(before, { type: "live", seq: seq ?? "", counts: verdict.counts, mentionsViewer: verdict.mention, moves: verdict.moves });
  if (applied.reread) {
    requestRowReread(scopeId, REREAD_TRIGGER[applied.rereadReason ?? "ambiguous_seq"]);
    return true;
  }
  let after = preCounted ? { ...applied.row, unreadCount: before.unreadCount, hasMention: before.hasMention, mentionOnly: before.mentionOnly } : applied.row;
  let rereadAsked = false;
  // My own send reads the conversation on the server, and no read state comes to say so.
  if (seq && isOwn(message) && (after.unreadCount > 0 || after.hasMention)) {
    const read = reduceActivityRow(after, { type: "read", seq });
    rereadAsked = read.reread;
    if (read.reread) requestRowReread(scopeId, REREAD_TRIGGER[read.rereadReason ?? "partial_read"]);
    else after = read.row;
  }
  if (after === before) return true;
  // A live move starts from the unread the row had before it (what the server's totals count for it until
  // they catch up); one already outstanding keeps its own.
  keepRowState(scopeId, after, before.liveMovedSeq === undefined ? before.unreadCount : undefined);
  const shown = existing.latestActivitySeq;
  // Not past a mute, or a mention-only row: the row's shown position is now this message.
  const advances = seq !== null && activityRowDisplayPosition(applied.row) === seq && (shown == null || !isCanonicalActivitySeq(shown) || compareActivityRowSeq(seq, shown) > 0);
  const next = {
    ...(advances ? { ...advancedRow(existing, message, seq), ...movedFrontiers(existing, seq) } : existing),
    ...unreadFields(existing, after, message.id),
  } as ConversationRow;
  noteInPlaceRow(next, live, message, "position", !advances);
  withInboxUnreadSource("in_place_patch", () => store.setState((current) => {
    const listed = current.items.find((item) => item === existing);
    if (!listed) return current;
    const others = current.items.filter((item) => item !== existing);
    const toTop = advances && (kind === "thread" || current.sortDirection === "desc");
    return {
      items: toTop ? [next, ...others] : current.items.map((item) => (item === existing ? next : item)),
      ...inPlaceUnreadTotals(current, next, next.unreadCount - existing.unreadCount),
      ...(advances ? { groups: touchInboxGroupActivity(current.groups, next, message.createdAt) } : {}),
    };
  }));
  if (!rereadAsked && store.getState().items.includes(next)) auditLiveApplied(scopeId, next);
  return true;
}

// ---- Persisted reads --------------------------------------------------------------

/**
 * A persisted read of a listed row (`row`). The read already cleared
 * the row here (inboxStore clearReadForChannel); one that still shows unread
 * or an @ (a reply past the read, a mention-only row) re-reads that row when
 * the read cannot be split (the reducer's partial_read), else is cleared.
 * Always taken: no list re-read.
 */
export function readPersistedByPosition(row: ConversationRow): void {
  const scopeId = scopeOf(row);
  foldLedgerReadByPosition(scopeId);
  const before = withReadApplied(scopeId, rowPositionStateOf(row));
  // A Number (readStateSync): see readThrough on the one non-exact place.
  const accepted = getAcceptedReadState(useServerStore.getState().current?.id ?? null, scopeId)?.maxReadSeq;
  if (!accepted) {
    if (before.unreadCount === 0 && !before.hasMention) keepRowState(scopeId, before);
    // Its seq not known here: the read cannot be placed against the row.
    else requestRowReread(scopeId, "row_partial_read");
    return;
  }
  const result = reduceActivityRow(before, { type: "read", seq: String(accepted) });
  if (result.reread) {
    requestRowReread(scopeId, REREAD_TRIGGER[result.rereadReason ?? "partial_read"]);
    return;
  }
  keepRowState(scopeId, result.row);
  if (result.row.unreadCount === row.unreadCount && result.row.hasMention === row.hasMention) return;
  withInboxUnreadSource("local_read", () => port?.store.setState((current) => ({
    items: current.items.map((item) => (item === row ? { ...row, ...unreadFields(row, result.row, "") } as ConversationRow : item)),
  })));
}

/** A read or Mark as Unread event for the scope's kept state (the listed row's, else the state kept for it). */
function reduceRowRead(scopeId: string, event: RowReadEvent): void {
  const listed = port?.store.getState().items.find((item): item is ConversationRow => isConversation(item) && scopeOf(item) === scopeId && !isJointActivityRow(item));
  const kept = rowStateOf(scopeId);
  const state = listed ? rowPositionStateOf(listed) : kept && { ...kept, unreadCount: 0, hasMention: false, mentionOnly: false };
  if (state) keepRowState(scopeId, reduceActivityRow(state, event).row);
}

/** The read state the ledger accepted since the last fold, by any path (inboxRowReadSeq.ts), into the read seq; before every answer merge too. */
export function foldLedgerReadByPosition(scopeId: string): void {
  const kept = rowStateOf(scopeId);
  const events = takeLedgerReadEvents(useServerStore.getState().current?.id ?? null, scopeId, kept?.readSeq);
  if (events !== "forget") for (const event of events) reduceRowRead(scopeId, event);
  else forgetRowReadFields(scopeId);
}

/** Mark as Unread here (inboxStore markScopeUnread): a late ack of a read before it (folded first if accepted unfolded) does not raise the read seq again. */
export function markUnreadByPosition(scopeId: string): void {
  foldLedgerReadByPosition(scopeId);
  reduceRowRead(scopeId, { type: "markUnread" });
}

/**
 * The persisted-read listener's decision (inboxStore): a listed row
 * is the reducer's (readPersistedByPosition), noted for the drift check with
 * `inbox.inplace.reread=position`, and no list re-read. A row not listed (or
 * a joint one): step 3a's readPersistedSkipsReread (an unlisted row re-reads the list).
 */
export function readPersistedSkipsListReread(items: readonly InboxItem[], scopeId: string, listSettled: boolean): boolean {
  const row = items.find((item): item is ConversationRow => isConversation(item) && scopeOf(item) === scopeId);
  if (!row || isJointActivityRow(row)) return readPersistedSkipsReread(items, scopeId, listSettled);
  noteInPlaceRow(row, "read_persisted", undefined, "position");
  readPersistedByPosition(row);
  return true;
}

// ---- Answers ------------------------------------------------------------------------

/**
 * One answered row (`served`, after the store's read and Done holds) against
 * the row shown (`current`): the row to show, by the reducer's merge. `pa`:
 * the position the answer delivered (its own latestActivitySeq). Null: the
 * answer is older than the row's delivered position, keep `current` whole.
 */
function mergeServedRow(current: ConversationRow, served: ConversationRow, pa: string | null): { row: ConversationRow; kept: boolean; note: string } {
  const scopeId = scopeOf(current);
  foldLedgerReadByPosition(scopeId);
  const state = rowPositionStateOf(current);
  const before = withReadApplied(scopeId, state);
  // #triage:#244 (a lagging answer merged one short, 2 of 2 on staging): what the merge started from, for the audit detail.
  const read = readThrough(scopeId);
  const above = (row: ActivityRowState) => (pa === null ? [] : row.applied.filter((entry) => isCanonicalActivitySeq(entry.seq) && compareActivityRowSeq(entry.seq, pa) > 0));
  const note = `;kept_state=${rowStateOf(scopeId)?.applied === state.applied ? 1 : 0};row_position=${state.position ?? "-"};applied=${state.applied.length};above=${above(state).length};above_counts=${above(state).filter((entry) => entry.counts).length}/${above(before).filter((entry) => entry.counts).length};read_through=${read === null ? "-" : String(read)}`;
  const answer = { unreadCount: served.unreadCount, hasMention: served.hasMention, position: pa, mentionOnly: served.unreadCount === 0 && served.hasMention };
  const result = reduceActivityRow(before, { type: "answer", row: answer });
  if (result.reread) requestRowReread(scopeId, REREAD_TRIGGER[result.rereadReason ?? "inversion"]);
  // A task's `waiting` is state, read fresh with every answer: the row shown takes it either way (utils/taskWaiting.ts).
  if (result.row === before) return { row: withServedTaskWaiting(current, served), kept: true, note };
  keepRowState(scopeId, result.row);
  // A row shown at a newer message than the answer keeps what it shows (preview, order, frontiers).
  const shown = canonicalOrNull(current.latestActivitySeq);
  const newer = shown !== null && pa !== null && compareActivityRowSeq(shown, pa) > 0;
  const base = newer ? withServedTaskWaiting(current, served) : served;
  const extra = result.row.unreadCount !== served.unreadCount || result.row.hasMention !== served.hasMention;
  return {
    kept: newer,
    note,
    row: {
      ...base,
      unreadCount: result.row.unreadCount,
      hasMention: result.row.hasMention,
      firstUnreadMessageId: result.row.unreadCount === 0 ? null : extra ? served.firstUnreadMessageId ?? current.firstUnreadMessageId : served.firstUnreadMessageId,
      firstMentionMessageId: !result.row.hasMention ? null : extra ? served.firstMentionMessageId ?? current.firstMentionMessageId : served.firstMentionMessageId,
    } as ConversationRow,
  };
}

const activityAt = inboxRowPlaceAt;

/** Newest first: rows kept at a newer message than the answer go back to their place by time. */
function placeKeptRows(items: InboxItem[], kept: ReadonlySet<InboxItem>, newestFirst: boolean): InboxItem[] {
  if (!newestFirst || kept.size === 0) return items;
  const merged = items.filter((item) => !kept.has(item));
  for (const row of [...kept].sort((a, b) => activityAt(a) - activityAt(b))) {
    const before = merged.findIndex((other) => activityAt(other) < activityAt(row));
    merged.splice(before < 0 ? merged.length : before, 0, row);
  }
  return merged;
}

/**
 * A list answer accepted by loadInbox (`merged`: its rows after the
 * store's holds, and the rows kept from before), against the rows shown
 * (`current`) and as served (`served`, for each row's delivered position).
 * Each answered row that is listed merges by the reducer; one first listed
 * by this answer starts its client state. `readBehind`: rows whose answer is
 * from an older read than the one accepted here (inboxServedReadBehind),
 * left as the store kept them. A row a live message moved forward (inserted
 * from `thread:updated` or lifted by receiveLiveByPosition) that the
 * first-window answer (`firstWindow`) leaves out is one it says nothing about
 * (shared activityRowLeftOut, #raft-architecture:#66): kept as shown, at its
 * place by time, and that row re-read (`catch_up_retry`); its row read
 * decides. A later page never has it, so it keeps nothing.
 */
export function mergeAnswerByPosition<T extends { items: InboxItem[]; totalUnreadDelta: number }>(
  merged: T,
  current: readonly InboxItem[],
  served: readonly InboxItem[],
  newestFirst: boolean,
  firstWindow: boolean,
  readBehind: ReadonlySet<string> = new Set(),
): T {
  const servedSeq = new Map(served.filter(isConversation).map((row) => [getInboxItemKey(row), canonicalOrNull(row.latestActivitySeq)]));
  const shown = new Map(current.filter(isConversation).map((row) => [getInboxItemKey(row), row]));
  let delta = 0;
  const kept = new Set<InboxItem>();
  const items = merged.items.map((item) => {
    if (!isConversation(item)) return item;
    // #67: a joint row's served seq is in another space than its live messages': not merged by position
    // (its live messages are not taken by it either); the legacy keeps judge it by message id.
    if (isJointActivityRow(item)) return item;
    const key = getInboxItemKey(item);
    if (!servedSeq.has(key)) return item;
    const pa = servedSeq.get(key) ?? null;
    const before = shown.get(key);
    const scopeId = scopeOf(item);
    if (!before) {
      keepRowState(scopeId, { position: pa, applied: [], inversionObserved: false, unreadCount: 0, hasMention: false, mentionOnly: false });
      foldLedgerReadByPosition(scopeId);
      return item;
    }
    if (readBehind.has(scopeId)) return item;
    const next = mergeServedRow(before, item, pa);
    delta += next.row.unreadCount - item.unreadCount;
    if (next.kept) kept.add(next.row);
    return next.row;
  });
  // A row a live message moved forward that the answer does not have yet (the read model lags the write):
  // the answer is silent on it. Kept as shown, by time, and re-read; the row read decides (a row read that
  // leaves it out removes it, applyRowAnswer). With more rows to follow, the store's loaded tail already
  // carries it in its old order: it is taken out of the tail. Only a first window answers for the top of
  // the list: a later page (load more) leaves out every shown row.
  for (const row of firstWindow ? current : []) {
    if (!isConversation(row) || servedSeq.has(getInboxItemKey(row))) continue;
    const scopeId = scopeOf(row);
    const left = activityRowLeftOut(leftOutStateOf(row), "first_window");
    if (!left.row) continue;
    const inTail = items.findIndex((item) => getInboxItemKey(item) === getInboxItemKey(row));
    if (inTail >= 0) items.splice(inTail, 1);
    items.push(row);
    kept.add(row);
    delta += row.unreadCount - (rowStateOf(scopeId)?.liveMovedBaseline ?? 0);
    if (left.reread) requestRowReread(scopeId, REREAD_TRIGGER[left.rereadReason ?? "live_moved"]);
  }
  return { ...merged, items: placeKeptRows(items, kept, newestFirst), totalUnreadDelta: merged.totalUnreadDelta + delta };
}

function isConversation(item: InboxItem): item is ConversationRow {
  return item.kind !== "mention_action" && item.kind !== "object";
}

// ---- Row re-reads -------------------------------------------------------------------

/** How long a row asked for waits before its read (the view's lag behind the write; a batch window). */
export const ROW_REREAD_DELAY_MS = 1_500;
// The route's `ids` limit.
const ROW_IDS_MAX = 50;

/**
 * Rows waiting for a read: the first trigger each was asked for with, how
 * many asks it stands for, and for an audit the row as the patch left it.
 */
type PendingRow = { trigger: InboxRefreshTrigger; asks: number; audit?: ConversationRow; followup?: AuditFollowupOrigin; insert?: RowInsertAsk; leftOut?: number };
/** A row asked for with requestRowInsert: inserted if answered and not listed; `retries`: answers that left it out so far. */
type RowInsertAsk = { retries: number };
/** Answers that may leave an insert ask's row, or a live-moved row (`leftOut`), out (the view behind the write) first. */
export const ROW_INSERT_RETRIES = 2;
const pendingRows = new Map<string, PendingRow>();
/** The rows of each read in flight, as they were asked for (the answer judges them). */
const inFlightRows = new Set<string>();

// One live message in this many applied in place with no re-read is audited (Tenny's acceptance number).
export const POSITION_AUDIT_EVERY = 20;
let liveAppliedCount = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;

/** Re-read this one row (`?ids=`), never the list: batched with the rows waiting, never twice in flight. */
export function requestRowReread(scopeId: string, trigger: InboxRefreshTrigger): void {
  const pending = pendingRows.get(scopeId);
  // A re-read supersedes an audit waiting for the row (the row is no longer as the patch left it).
  if (pending?.audit) {
    recordAuditNotJudged(pending.audit, "superseded_by_reread");
    pendingRows.set(scopeId, { trigger, asks: 1 });
  } else if (pending) {
    pending.asks += 1;
    // A follow-unknown ask keeps its trigger (the read says why it was asked).
    if (trigger === "row_follow_unknown") pending.trigger = trigger;
  } else pendingRows.set(scopeId, { trigger, asks: 1 });
  scheduleFlush();
}

/**
 * #triage:#618: re-read this one row (requestRowReread) and, when the answer
 * has it and the loaded list does not, insert it at its place instead of
 * re-reading the whole list (insertAnsweredRows). An answer without it is
 * asked again, up to ROW_INSERT_RETRIES times (the read model lags the write
 * by ~1-2 s); left out each time, it is not this person's row and nothing
 * more is read. A row that cannot be
 * inserted re-reads the list (`X-Raft-Fetch-Refused: not_listed` with the
 * cause in the detail header), as the list read this replaces did.
 */
export function requestRowInsert(scopeId: string, trigger: InboxRefreshTrigger, retries = 0): void {
  const prior = pendingRows.get(scopeId)?.insert;
  requestRowReread(scopeId, trigger);
  pendingRows.get(scopeId)!.insert = { retries: Math.max(retries, prior?.retries ?? 0) };
}

/** #raft-architecture:#66: re-ask a live-moved row `omitted` row reads left out (the view may be behind; applyRowAnswer). */
function requestLeftOutReread(scopeId: string, trigger: InboxRefreshTrigger, omitted: number): void {
  const prior = pendingRows.get(scopeId)?.leftOut;
  requestRowReread(scopeId, trigger);
  pendingRows.get(scopeId)!.leftOut = Math.max(omitted, prior ?? 0);
}

/**
 * A live message applied in place with no re-read while the page is visible:
 * one in POSITION_AUDIT_EVERY (a counter of those: the 20th, the 40th, ...) reads its row once
 * after the usual delay (`X-Raft-Fetch-Reason: position_audit`, trigger
 * `position_audit`) and the answer judges `row` (the row as the patch left
 * it): scope=row. One that cannot be judged is recorded `not_judged` with its
 * cause (notJudged). Not when the row already waits for a read.
 */
export function auditLiveApplied(scopeId: string, row: ConversationRow): void {
  // Visible only (#raft-architecture:#67): a message applied while the page is hidden is not part of the
  // sample (it does not count toward the 20th), so no audit is scheduled only to end `page_hidden`.
  if (isPageHidden()) return;
  if (++liveAppliedCount % POSITION_AUDIT_EVERY !== 0 || pendingRows.has(scopeId)) return;
  pendingRows.set(scopeId, { trigger: "position_audit", asks: 1, audit: row });
  scheduleFlush();
}

/** The audits among `rows` end not judged, for `cause` (one check each). */
function notJudged(rows: Iterable<readonly [string, PendingRow]>, cause: AuditNotJudgedCause, backend: string | null = null): void {
  for (const [, entry] of rows) if (entry.audit) recordAuditNotJudged(entry.audit, cause, backend, followupDetail(entry.followup));
}

/**
 * A follow-up audit due (scheduleAuditFollowup): the row read once more, as
 * an audit of the row as listed now, unless it is gone or already waits.
 */
function auditFollowupDue(scopeId: string, row: ConversationRow, origin: AuditFollowupOrigin): void {
  const current = port?.store.getState().items.find((item) => isConversation(item) && scopeOf(item) === scopeId) as ConversationRow | undefined;
  if (!current) {
    recordAuditNotJudged(row, "row_unlisted", null, followupDetail(origin));
    return;
  }
  // A re-read already waiting for the row stands in for the follow-up.
  if (pendingRows.has(scopeId)) {
    recordAuditNotJudged(current, "superseded_by_reread", null, followupDetail(origin));
    return;
  }
  pendingRows.set(scopeId, { trigger: "position_audit", asks: 1, audit: current, followup: origin });
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushRowRereads();
  }, ROW_REREAD_DELAY_MS);
}

async function flushRowRereads(): Promise<void> {
  const waiting = [...pendingRows].filter(([scopeId]) => !inFlightRows.has(scopeId));
  // Audits and re-reads go in reads of their own, so each read's reason says which.
  const audit = waiting[0]?.[1].audit !== undefined;
  const ready = waiting.filter(([, entry]) => (entry.audit !== undefined) === audit).slice(0, ROW_IDS_MAX);
  if (ready.length === 0 || !port) return;
  for (const [scopeId] of ready) pendingRows.delete(scopeId);
  const trigger = ready[0]![1].trigger;
  const asks = ready.reduce((sum, [, entry]) => sum + entry.asks, 0);
  // A hidden page reads nothing: the list read it owes on show stands for these rows (an audit is not judged).
  if (isPageHidden()) {
    if (audit) notJudged(ready, "page_hidden");
    else port.listReread(trigger);
    if (pendingRows.size > 0) scheduleFlush();
    return;
  }
  if ([...pendingRows.keys()].some((scopeId) => !inFlightRows.has(scopeId))) scheduleFlush();
  const ids = ready.map(([scopeId]) => scopeId);
  for (const scopeId of ids) inFlightRows.add(scopeId);
  const requestGeneration = generation;
  const serverId = useServerStore.getState().current?.id ?? null;
  const serverEpoch = useServerStore.getState().serverEpoch;
  const revision = getActivityReadStateRevision();
  const ledgerGeneration = getReadStateLedgerGeneration();
  const sentAt = port.openReadClock();
  try {
    const response = await api.get<{ items?: unknown[] }>("/channels/inbox", {
      params: { ids: ids.join(",") },
      headers: { [CHANNEL_DETAIL_REASON_HEADER]: audit ? "position_audit" : "position_reread", [INBOX_REFRESH_TRIGGER_HEADER]: trigger, [INBOX_REFRESH_COALESCED_HEADER]: String(asks) },
    });
    const backend = responseHeader(response?.headers, INBOX_BACKEND_HEADER.toLowerCase());
    if (requestGeneration !== generation || useServerStore.getState().serverEpoch !== serverEpoch) {
      notJudged(ready, "server_switched", backend);
      return;
    }
    // A read changed under it: the answer may predate it; ask again (an audit is not judged).
    if (revision !== getActivityReadStateRevision()) {
      if (audit) notJudged(ready, "read_changed", backend);
      else for (const [scopeId, entry] of ready) {
        if (entry.insert) requestRowInsert(scopeId, entry.trigger, entry.insert.retries);
        else if (entry.leftOut !== undefined) requestLeftOutReread(scopeId, entry.trigger, entry.leftOut);
        else requestRowReread(scopeId, entry.trigger);
      }
      return;
    }
    applyRowAnswer(serverId, response?.data?.items ?? [], ledgerGeneration, sentAt, new Map(ready), backend);
  } catch {
    if (audit) notJudged(ready, "request_failed");
    else if (requestGeneration === generation) port.listReread(trigger);
  } finally {
    if (requestGeneration === generation) {
      for (const scopeId of ids) inFlightRows.delete(scopeId);
      if (pendingRows.size > 0) scheduleFlush();
    }
  }
}

type ServedConversationRow = ConversationRow & { readState?: InboxScopeReadFrontier };

/**
 * An audited row moved before its answer only if what the audit judges
 * changed: its position, unread count or @. A refresh that rebuilds the row
 * with the same values (`thread:updated` setting the reply count and last
 * activity of the reply the patch already counted) is not a move
 * (#triage:#244: 6 of 7 set-aside audits in run 4 were that, on thread rows).
 */
function auditRowMoved(audited: ConversationRow, current: ConversationRow): boolean {
  return audited.latestActivitySeq !== current.latestActivitySeq
    || audited.unreadCount !== current.unreadCount
    || audited.hasMention !== current.hasMention;
}

/**
 * A row re-read's answer: each row still listed merges by the reducer (never
 * added, never moved off the list), judged first (the drift check,
 * scope=row). The route answers an `ids` read with only the rows that still
 * qualify for the viewer's Activity All list (`GET /api/channels/inbox?ids=`:
 * rows it cannot see, Done, archived or gone are left out, with no error), so
 * an asked-for row missing from the answer is one the list no longer has:
 * the list is re-read (`row_missing`) rather than keep a row that is stale.
 * A live-moved row (#raft-architecture:#66) is asked again ROW_INSERT_RETRIES
 * times instead (the view may be behind), then removed (removeLeftOutRows).
 * A row asked for with requestRowInsert (a `row_follow_unknown` thread too)
 * answered but not listed here is inserted (inboxRowInsert.ts).
 * An audited row the answer does not judge is recorded not judged
 * (`row_missing`: left out; `row_unlisted`: answered, no longer listed here).
 */
function applyRowAnswer(
  serverId: string | null,
  raw: readonly unknown[],
  ledgerGeneration: number,
  sentAt: number,
  asked: ReadonlyMap<string, PendingRow>,
  backend: string | null,
): void {
  if (!port) return;
  const rows = raw
    .filter((row): row is ServedConversationRow => !!row && typeof row === "object" && (row as InboxItem).kind !== "object")
    .map((row) => normalizeTaskConversationRow(row) as ServedConversationRow);
  const returned = new Set(rows.map(scopeOf));
  const { store, jointKeep } = port;
  const listedRows = new Map(store.getState().items.filter(isConversation).map((row) => [scopeOf(row), row]));
  const listed = new Set(listedRows.keys());
  // An asked-for listed row the answer leaves out: one a live message moved forward is asked again while
  // the view may be behind the write (ROW_INSERT_RETRIES), then removed (the decisive row read, shared
  // activityRowLeftOut, #raft-architecture:#66); any other re-reads the list.
  const missing = [...asked.keys()].filter((scopeId) => !returned.has(scopeId) && listed.has(scopeId));
  const removed = new Set<string>();
  const moved = missing.filter((scopeId) => rowPositionStateOf(listedRows.get(scopeId)!).liveMovedSeq !== undefined);
  for (const scopeId of moved) {
    const { trigger, leftOut = 0 } = asked.get(scopeId)!;
    if (leftOut < ROW_INSERT_RETRIES) requestLeftOutReread(scopeId, trigger, leftOut + 1);
    else if (activityRowLeftOut(rowPositionStateOf(listedRows.get(scopeId)!), "row_read").row === null) removed.add(scopeId);
  }
  if (moved.length < missing.length) port.listReread("row_missing");
  if (removed.size > 0) removeLeftOutRows(removed);
  // An insert ask the answer left out: the view may be behind the write; again, then it is not this person's row.
  for (const [scopeId, entry] of asked) {
    if (entry.insert && entry.insert.retries < ROW_INSERT_RETRIES && !returned.has(scopeId) && !listed.has(scopeId)) requestRowInsert(scopeId, entry.trigger, entry.insert.retries + 1);
  }
  const outcomes = consumeReadStateSnapshotRows(serverId, rows.map((row) => ({ scopeId: scopeOf(row), readState: row.readState })), { ledgerGenerationAtRequest: ledgerGeneration });
  const items = rows.map(({ readState: _readState, ...row }, index) => ({ ...row, readStateLatestActivitySeq: outcomes[index]?.latestActivitySeq ?? null }) as InboxItem);
  const held = port.holds(serverId, items, rows.map((row) => row.readState), sentAt);
  const servedSeq = new Map(rows.map((row) => [getInboxItemKey(row), canonicalOrNull(row.latestActivitySeq)]));
  const judged = new Set<string>();
  const followups: Array<{ scopeId: string; row: ConversationRow; audited: ConversationRow; asked: AuditFollowup }> = [];
  withInboxAnsweredRows(items, rows.map((row) => row.readState), backend, () => withInboxUnreadSource("background_reread", () => store.setState((state) => {
    let delta = 0;
    const kept = new Set<InboxItem>();
    const answered = new Map(held.filter(isConversation).map((row) => [getInboxItemKey(row), row]));
    const items = state.items.map((item) => {
      const served = isConversation(item) ? answered.get(getInboxItemKey(item)) : undefined;
      if (!served || !isConversation(item)) return item;
      // The answer judges the row as shown when it came (AndyLok's drift check, scope=row); an audit, the row the patch left.
      // An audit answer behind the row judges the row once the answer is taken (`merged`).
      const entry = asked.get(scopeOf(item));
      if (entry) judged.add(scopeOf(item));
      // #67: a joint row (seqs in another space) by the list's live keeps, never merged by position.
      const next = isJointActivityRow(item) ? { row: jointKeep(item, served as ConversationRow), kept: false, note: ";joint_keep=1" } : mergeServedRow(item, served, servedSeq.get(getInboxItemKey(item)) ?? null);
      const audit = entry?.audit ? { moved: auditRowMoved(entry.audit, item), followup: entry.followup } : null;
      const asks = checkRowAnswerDrift(item, served as ConversationRow, entry?.trigger ?? "ambiguous_seq", backend, audit, next.row, next.note);
      if (asks) followups.push({ scopeId: scopeOf(item), row: next.row, audited: item, asked: asks });
      delta += next.row.unreadCount - item.unreadCount;
      // A served row at a newer message than shown moves to its place by time too.
      if (next.row !== item && !next.kept && activityAt(next.row) !== activityAt(item)) kept.add(next.row);
      return next.row;
    });
    if (items.every((item, index) => item === state.items[index])) return state;
    return {
      items: placeKeptRows(items, kept, state.sortDirection === "desc"),
      totalUnreadCount: Math.max(0, state.totalUnreadCount + delta),
      activeUnreadCount: Math.max(0, state.activeUnreadCount + delta),
    };
  })));
  insertAnsweredRows(port, held.filter((row): row is ConversationRow => isConversation(row) && !listed.has(scopeOf(row)) && asked.get(scopeOf(row))?.insert !== undefined).map((row) => [row, asked.get(scopeOf(row))!.trigger]));
  for (const [scopeId, entry] of asked) {
    if (entry.audit && !judged.has(scopeId)) recordAuditNotJudged(entry.audit, returned.has(scopeId) ? "row_unlisted" : "row_missing", backend, followupDetail(entry.followup));
  }
  // A follow-up already waiting for the row (an earlier audit's): a moved audit, which sent nothing yet, ends
  // not judged now so it is still one check; a behind one has already sent its check.
  for (const { scopeId, row, audited, asked: { origin, detail } } of followups) {
    if (!scheduleAuditFollowup(scopeId, row, origin, auditFollowupDue) && origin === "moved") recordAuditNotJudged(audited, "moved", backend, `${detail};followup_dropped=1`);
  }
}

/**
 * Rows a decisive row read left out after a live message moved them forward:
 * not listed for this viewer any more (Done, read away, access lost). They
 * leave the list, the totals lose what keeping them added (unread above the
 * move's baseline), and their client state goes.
 */
function removeLeftOutRows(scopes: ReadonlySet<string>): void {
  if (!port) return;
  const baselines = new Map([...scopes].map((scopeId) => [scopeId, rowStateOf(scopeId)?.liveMovedBaseline ?? 0]));
  for (const scopeId of scopes) forgetRowState(scopeId);
  withInboxUnreadSource("background_reread", () => port!.store.setState((state) => {
    const gone = state.items.filter((item): item is ConversationRow => isConversation(item) && scopes.has(scopeOf(item)));
    if (gone.length === 0) return state;
    const unread = gone.reduce((sum, row) => sum + Math.max(0, row.unreadCount - (baselines.get(scopeOf(row)) ?? 0)), 0);
    return {
      items: state.items.filter((item) => !gone.includes(item as ConversationRow)),
      groups: decrementInboxGroupCounts(state.groups, gone, state.channelFilterId),
      totalCount: Math.max(0, state.totalCount - gone.length),
      allCount: state.allCount === null ? null : Math.max(0, state.allCount - gone.length),
      totalUnreadCount: Math.max(0, state.totalUnreadCount - unread),
      activeUnreadCount: Math.max(0, state.activeUnreadCount - unread),
    };
  }));
}

/** A server switch: the audits still waiting are not judged (one in flight records itself on its answer). */
function resetRowPosition(): void {
  notJudged(pendingRows, "server_switched");
  auditFollowupsNotJudged("server_switched");
  clearRowPosition();
}

function clearRowPosition(): void {
  generation += 1;
  clearRowStates();
  clearLedgerReadFolds();
  pendingRows.clear();
  inFlightRows.clear();
  liveAppliedCount = 0;
  clearAuditFollowups();
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
}

registerServerReset(resetRowPosition);

export function resetInboxRowPositionForTests(): void {
  clearRowPosition();
}

/** For tests: what the row re-read machinery holds now. */
export function inboxRowRereadsForTests(): { pending: string[]; inFlight: string[]; at: number } {
  return { pending: [...pendingRows.keys()], inFlight: [...inFlightRows], at: currentTimeMs() };
}
