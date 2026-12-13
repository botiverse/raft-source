/**
 * #244 (step 2 of the inbox refetch cut): a live message patches its existing
 * Activity row's unread count and mention flag in place, and a persisted read
 * leaves its row as the read already made it. The realtime re-read still runs
 * (step 3 removes it behind a flag); until then each first-window answer is
 * checked against the rows patched in place, so the drift step 3 would leave
 * on screen is measured first.
 *
 * The check is a `slock.state.transition` (domain inbox, event
 * `activity:inplace_check`), one per patched row the answer can judge:
 * outcome `noop` when the answer agrees, `conflict` when it does not, with
 * flat attributes `inbox.inplace.trigger` (message_new / thread_reply /
 * read_persisted), `inbox.inplace.row_existed` (was the row in the list when
 * the event came), `inbox.inplace.result` and `inbox.inplace.sample_rate`
 * (every conflict is sent; one `noop` in 20, so weight noops by 20). An answer still behind the
 * patched row (the RisingWave lag) judges nothing: the row waits for the next
 * answer, up to the stale-list bound; past it the check is `result=expired`
 * (emitExpired).
 *
 * Step 3a (inbox_read_inplace_v1, default off): a persisted read of a listed
 * row that still shows the read sends no re-read (readPersistedSkipsReread).
 * Its row is still noted, so the next first-window answer of the plain All
 * list (another event's re-read, a visibility read) judges it. Such a read is
 * checked with `inbox.inplace.reread` = `skipped` (flag on) or `eligible_sent`
 * (flag off: the same rows, judged by their own re-read), so the two compare.
 *
 * Step 3b (inbox_message_inplace_v1, the same for a live message) is retired:
 * the per-row position rule below takes every listed live message it could have.
 *
 * Step 2 of the inbox redesign (inboxRowPosition.ts; its flag
 * inbox_row_position_v1 is retired, always on): rows the per-row position rule patched are checked
 * the same way, with `inbox.inplace.reread` = `position`. Every check also
 * carries `inbox.inplace.backend`: the judging answer's X-Raft-Inbox-Backend
 * (`risingwave` / `postgres`), copied unchanged; absent when it had none.
 *
 * #raft-architecture:#67 (stage 2 reading, as mobile#6626): an answer ahead of
 * the row (a newer message than the row was judged at) that differs is not a
 * conflict but `result=served_ahead` (noop), with `inbox.inplace.field` and a
 * random `inbox.inplace.check_id`; the next answer that covers the row judges
 * whether the row converged (`served_ahead_followup`, `inbox.inplace.converged`,
 * conflict when not), or, none within 5 minutes or the page hidden first,
 * `served_ahead_expired` (`not_judged_cause=followup_missing`). Every ordinary
 * conflict carries `inbox.inplace.field` (position / unread / both).
 */
import { currentTimeMs, messageCountsAsUnreadActivity } from "@botiverse/raft-shared";
import type { InboxInsertRefusal, InboxRefreshRefusal, InboxRefreshTrigger } from "@botiverse/raft-shared";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { hasActivityReadHold } from "./activityReadState";
import { compareActivitySeq, safeSeqToDecimalString } from "./activitySeq";
import { isLateUncounted, noteInboxCounted } from "./inboxCountedIds";
import { getInboxItemKey, inboxItemChannelId } from "./inboxItem";
import type { InboxItem } from "./inboxStore";
import { getPendingReadSeq, loadedProjectionCountsMessage, useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { INBOX_READ_INPLACE_FLAG_KEY, readServerFeatureFlag } from "./serverFeatureFlags";
import { registerServerReset } from "./serverResetRegistry";
import { getAcceptedReadState } from "./readStateSync";
import { useServerStore } from "./serverStore";
import { isOpenThreadReadSaved } from "./openThreadReadSaved";
import { isOwnMessage, liveReplyUnread, threadConversationsOnScreen } from "./visibleConversations";
import { isTaskConversationItem } from "../utils/taskConversation";
import { expireServedAheadFollowups, hasServedAheadFollowups, inPlaceDriftField, recordServedAhead, resetServedAheadForTests, servedAheadScopes, settleServedAhead } from "./inboxServedAhead";
import type { InPlaceDriftField } from "./inboxServedAhead";
export { inPlaceDriftField, SERVED_AHEAD_FOLLOWUP_TTL_MS } from "./inboxServedAhead";
export type { InPlaceDriftField } from "./inboxServedAhead";

export type InPlaceTrigger = Extract<InboxRefreshTrigger, "message_new" | "thread_reply" | "read_persisted">;

/** What a live message does to its row's unread, decided where it arrives (socketBridge). */
export type InboxLiveUnread = {
  trigger: Extract<InPlaceTrigger, "message_new" | "thread_reply">;
  /** One more unread: not the person's own, not read on screen, not under a read hold. */
  counts: boolean;
  /** It counts and @-mentions the person. */
  mention: boolean;
  /**
   * The scope's loaded messages, with this one, gave a complete accepted
   * read-state projection (messageStore addMessage, which runs first): the
   * projection already set the row's unread, so the patch leaves it.
   */
  loaded: boolean;
  /**
   * `sync`: the store already had the message when `message:new` came, from a
   * catch-up (`/messages/sync`, `sync:resume`) or, for my own send, its HTTP
   * answer, so this is its first live patch. `live` otherwise.
   */
  via?: "live" | "sync";
  /** The socket event it came on (`;event=`): `message:new`, or `thread:updated` for a thread reply. */
  event: LiveSocketEvent;
  /** When it came, its scope (the row's channel, DM or thread) was the one on screen (`;open=1`). */
  open: boolean;
};

export type LiveSocketEvent = "message:new" | "thread:updated";

/** The scope on screen: the current channel or DM, or an open thread (panel or task modal). */
function scopeOnScreen(channelId: string): boolean {
  return useMessageStore.getState().currentChannelId === channelId || threadConversationsOnScreen().includes(channelId);
}

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;
type UnreadFields = Pick<ConversationRow, "unreadCount" | "hasMention" | "firstUnreadMessageId" | "firstMentionMessageId">;

/**
 * The same guards the followed-thread list counts a live reply with
 * (liveReplyUnread: a thread read on screen, own message), plus a read hold
 * still covering the scope, and a read already queued up to the message: the
 * open channel or DM at its bottom auto-reads a live append (messageStore
 * addMessage, which runs first), and that read is what decides it. Call after
 * the hold is released for the message. A message the server marks history
 * only (`countsUnread: false`) never counts.
 */
export function liveActivityUnread(
  msg: Message,
  trigger: InboxLiveUnread["trigger"],
  event: LiveSocketEvent = trigger === "thread_reply" ? "thread:updated" : "message:new",
): InboxLiveUnread {
  const principalId = useMessageStore.getState().currentUserId;
  const identity = { serverId: useServerStore.getState().current?.id ?? null, principalId };
  const readQueued = typeof msg.seq === "number" && getPendingReadSeq(msg.channelId) >= msg.seq;
  // A conversation shown read counts only while its read will be saved (in use, at the bottom):
  // otherwise it stays unread here until the read is persisted (read_persisted clears it).
  const shown = liveReplyUnread(msg.channelId, msg);
  const unread = shown === "unread" || (shown === "read" && !isOwnMessage(msg) && !isOpenThreadReadSaved(msg.channelId));
  const attended = unread && !readQueued && !hasActivityReadHold(identity, msg.channelId);
  const counts = attended && (msg as Message & SystemMessageProvenance).countsUnread !== false;
  // A mention of the viewer lights the @ even on a history-only row (as shared activityLiveUnread).
  const mention = attended && !!principalId
    && (msg.mentions ?? []).some((mention) => mention.type === "user" && mention.id === principalId);
  return { trigger, counts, mention, loaded: loadedProjectionCountsMessage(msg), event, open: scopeOnScreen(msg.channelId) };
}

/** A system message's provenance columns, on `message:new` as the persisted row carries them. */
type SystemMessageProvenance = { causalActorType?: string | null; causalActorId?: string | null; systemSubtype?: string | null; countsUnread?: boolean; quietForPeople?: boolean };

/**
 * Does a system message count on a thread row? As the server counts it: yes,
 * unless the person caused it or it is not unread activity (the shared
 * messageCountsAsUnreadActivity: history only, or a noise subtype); never on
 * a task conversation's row (its count is chat replies only,
 * rw_task_conversation_unread_v1). A message without its provenance
 * (`systemSubtype` absent, not null) cannot be judged, and does not count (the
 * re-read brings the server's count). The provenance is on `message:new` as
 * the persisted row's columns; it is not yet a declared field of the event.
 */
function threadSystemMessageCounts(row: ConversationRow, message: Message): boolean {
  if (isTaskConversationItem(row as Parameters<typeof isTaskConversationItem>[0])) return false;
  const provenance = message as Message & SystemMessageProvenance;
  if (!("systemSubtype" in provenance)) return false;
  if (!messageCountsAsUnreadActivity(provenance, "user")) return false;
  const viewer = useMessageStore.getState().currentUserId;
  return !(provenance.causalActorType === "user" && !!viewer && provenance.causalActorId === viewer);
}

/**
 * The unread fields of a row a live message advanced. A thread row counts a
 * system line only as the server does (threadSystemMessageCounts); a mention
 * on one still lights the @. An unfollowed thread row counts nothing (the
 * server counts none for it), and a thread row or reply without a seq is left
 * to the re-read: its recency guard is by message id only, so a late older
 * reply would count twice. A message the loaded messages' read-state
 * projection already counted (`live.loaded`) is not counted again.
 */
export function liveUnreadFields(row: ConversationRow, message: Message, live: InboxLiveUnread | undefined): Partial<UnreadFields> {
  if (!live || (!live.counts && !live.mention) || live.loaded) return {};
  if (row.kind === "thread" && (row.isFollowing === false || row.latestActivitySeq == null || typeof message.seq !== "number")) return {};
  // A quiet line counts on no row for a person (the server's people count: counts_unread AND NOT quiet_for_people).
  const quiet = (message as Message & SystemMessageProvenance).quietForPeople === true;
  const counts = live.counts && !quiet && !(row.kind === "thread" && message.messageType === "system" && !threadSystemMessageCounts(row, message));
  return {
    ...(counts ? { unreadCount: row.unreadCount + 1 } : {}),
    ...(counts && row.unreadCount === 0 ? { firstUnreadMessageId: message.id } : {}),
    ...(live.mention ? { hasMention: true } : {}),
    ...(live.mention && !row.hasMention ? { firstMentionMessageId: message.id } : {}),
  };
}

/**
 * #244: a live message at or below its row's seq (it came after a newer one,
 * or the row moved past it without counting it): the unread fields to apply
 * when the row has not counted it since its last served answer
 * (inboxCountedIds), else null. Only the unread fields: the row's preview,
 * order and seq stay. A message the loaded projection counted is left to it,
 * and one at or below the scope's accepted read cursor is read.
 */
export function lateLiveUnreadFields(row: ConversationRow, message: Message, live: InboxLiveUnread | undefined): Partial<UnreadFields> | null {
  const scopeId = inboxItemChannelId(row);
  const seq = safeSeqToDecimalString(message.seq);
  if (!live || live.loaded || !scopeId || seq == null || !isLateUncounted(scopeId, message.id, seq)) return null;
  // Read already (another device's read, accepted here): the row's count does not include it.
  const read = getAcceptedReadState(useServerStore.getState().current?.id, scopeId);
  if (read && typeof message.seq === "number" && message.seq <= read.maxReadSeq) return null;
  const fields = liveUnreadFields(row, message, live);
  return Object.keys(fields).length > 0 ? fields : null;
}

/** A live message applied to its row; false when the row's counted set is full (ask for a re-read). */
export function noteLiveApplied(row: ConversationRow, message: Message, live: InboxLiveUnread | undefined): boolean {
  const scopeId = inboxItemChannelId(row);
  const seq = safeSeqToDecimalString(message.seq);
  if (!live || !scopeId || seq == null) return true;
  return noteInboxCounted(scopeId, message.id, seq);
}

/**
 * `skipped` / `eligible_sent`: step 3a (flag on / off). `position`: the
 * per-row position rule took it (inbox_row_position_v1, inboxRowPosition.ts):
 * no list re-read, at most a re-read of its row. `inserted`: a thread the list
 * did not show, inserted from its `thread:updated` (inboxThreadInsert.ts), no
 * re-read; its checks say `row_existed=false`, and its row checks and audits
 * say `inserted` while the row is still at the inserted reply. `unfollowed`:
 * a thread not followed and not listed, whose re-read was skipped
 * (inboxUnfollowedThreadReply.ts): a later answer that shows it is a conflict.
 */
export type RereadOutcome = "skipped" | "eligible_sent" | "position" | "inserted" | "unfollowed";

/**
 * Rows inserted, by scope: the inserted reply's seq, so a row check of one
 * still at it says `inserted` (telemetry only). Whether a first-window answer
 * that leaves such a row out keeps it is the per-row rule's (a live move,
 * inboxRowPosition.ts mergeAnswerByPosition, #raft-architecture:#66).
 */
const insertedRowSeqs = new Map<string, string>();

export function noteInsertedRowSeq(scopeId: string, seq: string): void {
  insertedRowSeqs.delete(scopeId);
  insertedRowSeqs.set(scopeId, seq);
  while (insertedRowSeqs.size > IN_PLACE_EXPECTATIONS_CAP) insertedRowSeqs.delete(insertedRowSeqs.keys().next().value!);
}

type InPlaceExpectation = {
  /** What patched the row (a list check); for a row check, the trigger of the row re-read. */
  trigger: InboxRefreshTrigger;
  existed: boolean;
  /** The row's seq once patched; the answer is judged only at this seq. */
  seq: string | null;
  /** A persisted read a listed row settled (read_persisted, step 3a): `skipped` its re-read (flag on), or `eligible_sent` (flag off). */
  reread: RereadOutcome | null;
  until: number;
  /** When the event came (`age_ms` at the check). */
  at: number;
  /** What the event was, for outcomeDetail (causeDetail); empty for a read. */
  cause: string;
  /** A read state for the scope arrived after the event (`read_state=1`). */
  readState: boolean;
  /** Answers not judged on: their read cursor was behind the accepted read (`read_behind=`, inboxServedReadBehind). */
  readBehind: number;
  /**
   * A live message's `loaded` (`loaded=1`: the loaded messages' read-state
   * projection had already counted it, so the patch left the unread as
   * projected); null for a read.
   */
  loaded: boolean | null;
  /** A live message's counts / late / via / open / event (`;counts=`, `;late=`, `;via=`, `;open=`, `;event=`); null for a read. */
  live: { counts: boolean; late: boolean; via: "live" | "sync"; open: boolean; event: LiveSocketEvent } | null;
};

// The stale-list bound (inboxStore INBOX_LOCAL_MUTATION_HOLD_MS): an answer
// later than this is not lag any more, and the row is not judged.
const IN_PLACE_CHECK_TTL_MS = 90_000;
// A page whose list is never re-read (Activity not loaded) still notes rows:
// past this many, expired notes go, then the oldest.
const IN_PLACE_EXPECTATIONS_CAP = 200;
const expectations = new Map<string, InPlaceExpectation>();
// Agreements are most checks (~150k-450k a day at full rate): one in this many is sent.
const IN_PLACE_NOOP_SAMPLE = 20;
let noopChecks = 0;
let expiredAbsentChecks = 0;
registerServerReset(() => { expectations.clear(); insertedRowSeqs.clear(); expireServedAheadFollowups(); });

function remember(scopeId: string, expected: Omit<InPlaceExpectation, "until" | "at" | "readState" | "readBehind">): void {
  const now = currentTimeMs();
  expectations.delete(scopeId);
  expectations.set(scopeId, { ...expected, until: now + IN_PLACE_CHECK_TTL_MS, at: now, readState: false, readBehind: 0 });
  if (expectations.size <= IN_PLACE_EXPECTATIONS_CAP) return;
  for (const [key, known] of expectations) if (now > known.until) expectations.delete(key);
  while (expectations.size > IN_PLACE_EXPECTATIONS_CAP) expectations.delete(expectations.keys().next().value!);
}

/**
 * The event, for classifying a drift: `own` (the person sent it),
 * `sender_type`, `message_type`, and on a thread row `following` (as listed
 * here: 1, 0, or - when the row does not say).
 */
function causeDetail(message: Message | undefined, row: ConversationRow | undefined): string {
  if (!message) return "";
  const viewer = useMessageStore.getState().currentUserId;
  const own = message.senderType === "user" && !!viewer && message.senderId === viewer;
  const following = row?.kind !== "thread" ? "" : `;following=${row.isFollowing === undefined ? "-" : row.isFollowing ? 1 : 0}`;
  return `;own=${own ? 1 : 0};sender_type=${message.senderType};message_type=${message.messageType ?? "chat"}${following}`;
}

/** A row patched in place (live message: its `live`), or left as the read made it (read_persisted). */
export function noteInPlaceRow(
  row: ConversationRow,
  event: InboxLiveUnread | "read_persisted",
  message?: Message,
  reread: RereadOutcome | null = null,
  late = false,
): void {
  const scopeId = inboxItemChannelId(row);
  if (!scopeId) return;
  const live = event === "read_persisted" ? undefined : event;
  const trigger = live ? live.trigger : "read_persisted";
  remember(scopeId, { trigger, existed: true, seq: row.latestActivitySeq ?? null, reread, cause: causeDetail(message, row), loaded: live ? live.loaded : null, live: liveDetail(live, late) });
}

/** An unlisted row's re-read skipped (unfollowed thread): its absent note says so. */
export function noteAbsentRereadSkipped(scopeId: string): void {
  const expected = expectations.get(scopeId);
  if (expected && !expected.existed) expected.reread = "unfollowed";
}

function noteAbsent(scopeId: string, trigger: InPlaceTrigger, seq: string | null, message?: Message, live?: InboxLiveUnread): void {
  if (expectations.get(scopeId)?.existed) return;
  remember(scopeId, { trigger, existed: false, seq, reread: null, cause: causeDetail(message, undefined), loaded: live ? live.loaded : null, live: liveDetail(live, false) });
}

function liveDetail(live: InboxLiveUnread | undefined, late: boolean): InPlaceExpectation["live"] {
  return live ? { counts: live.counts, late, via: live.via ?? "live", open: live.open, event: live.event } : null;
}

/** A read state for the scope arrived (read_state:updated): the next check says so. */
export function noteInPlaceReadState(scopeId: string): void {
  const expected = expectations.get(scopeId);
  if (expected) expected.readState = true;
}

/**
 * A live message for a row the list does not show: nothing changes (the
 * re-read brings the row); the check notes whether it came. Every message
 * also goes past the thread rows (receiveThreadReply), so there only a thread
 * or task conversation's own reply is noted.
 */
export function noteInPlaceRowAbsent(message: Message, live: InboxLiveUnread, row: "thread" | "channel"): void {
  const channelType = message.conversationContext?.channelType;
  const subConversation = live.trigger === "thread_reply" || channelType === "thread" || channelType === "task";
  if (row === "thread" && !subConversation) return;
  noteAbsent(message.channelId, live.trigger, safeSeqToDecimalString(message.seq), message, live);
}

/**
 * read_persisted: the read already cleared its row here (inboxStore
 * clearReadForChannel); a reply past the read's boundary may count again, so
 * the row stays as it is and is only noted for the check.
 *
 * Step 3a (#244): returns whether the re-read can be skipped, which needs
 * inbox_read_inplace_v1 on for the read's server, a settled list
 * (`listSettled`: a first window accepted and not the saved page from the
 * last session, and no Activity read in flight: a read-state change drops an
 * answer in flight, and one sent before the read may carry the old count) and
 * the row listed and showing the read (no unread, no @). A row not listed
 * (the Unread filter took it away, or it never was), or one showing unread or
 * an @ again (a reply past the read, or an answer from before it), re-reads
 * as before.
 */
export function readPersistedSkipsReread(
  items: readonly InboxItem[],
  scopeId: string,
  serverId: string | null,
  listSettled: boolean,
): boolean {
  const row = items.find((item): item is ConversationRow => isConversationRow(item) && inboxItemChannelId(item) === scopeId);
  if (!row) {
    noteAbsent(scopeId, "read_persisted", null);
    return false;
  }
  // Showing the read: nothing unread and no @ (a mention-only row keeps its
  // @ through a read: the server's answer is what shows it).
  const eligible = listSettled && row.unreadCount === 0 && !row.hasMention;
  const skip = eligible && readServerFeatureFlag(serverId, INBOX_READ_INPLACE_FLAG_KEY);
  noteInPlaceRow(row, "read_persisted", undefined, skip ? "skipped" : eligible ? "eligible_sent" : null);
  return skip;
}

/**
 * What a live message did to its listed row (inboxStore receiveThreadReply /
 * receiveChannelMessage): `skipped` its re-read, or not, and why not
 * (`refused`, sent as `X-Raft-Fetch-Refused` with the re-read it asks for).
 */
export type LiveRowReceipt =
  | { skipped: true }
  /** `detail`: why a `not_listed` thread reply was not inserted (inboxThreadInsert.ts, `X-Raft-Fetch-Refused-Detail`). */
  | { skipped: false; refused: InboxRefreshRefusal; detail?: InboxInsertRefusal };

export const LIVE_ROW_SKIPPED: LiveRowReceipt = { skipped: true };

export function liveRowRefused(refused: InboxRefreshRefusal): LiveRowReceipt {
  return { skipped: false, refused };
}

/** A live message's re-read is skipped only if its patch skipped it and the row kept counting; else the first reason it was not. */
export function liveRowReceipt(skipsReread: boolean, kept: boolean, refused: InboxRefreshRefusal | undefined): LiveRowReceipt {
  if (skipsReread && kept) return LIVE_ROW_SKIPPED;
  return liveRowRefused(skipsReread ? "counted_cap" : (refused ?? "patch_incomplete"));
}

/** `message:new` tries the message's thread row and its channel or DM row; at most one is listed, the other says not_listed. */
export function liveMessageReceipt(thread: LiveRowReceipt, channel: LiveRowReceipt): LiveRowReceipt {
  if (thread.skipped || channel.skipped) return LIVE_ROW_SKIPPED;
  return channel.refused === "not_listed" ? thread : channel;
}

/**
 * Why a live message the per-row position rule did not take (a joint row, an
 * unlisted or revived one) re-reads: `not_settled` when the list (or the row's
 * facet) is not settled, else `patch_incomplete`.
 */
export function liveRereadRefusal(live: InboxLiveUnread | undefined, listSettled: boolean): InboxRefreshRefusal {
  return live && !listSettled ? "not_settled" : "patch_incomplete";
}

/** The unread fields of a row, for a served row still behind one patched in place. */
export function inPlaceUnreadOf(row: ConversationRow): UnreadFields {
  return {
    unreadCount: row.unreadCount,
    hasMention: row.hasMention,
    firstUnreadMessageId: row.firstUnreadMessageId,
    firstMentionMessageId: row.firstMentionMessageId,
  };
}

function isConversationRow(item: InboxItem): item is ConversationRow {
  return item.kind !== "mention_action" && item.kind !== "object";
}

/** Index of `key` among the rows both lists have, so a row only one side lists does not shift it. */
function sharedIndex(rows: readonly InboxItem[], others: ReadonlySet<string>, key: string): number {
  return rows.map(getInboxItemKey).filter((other) => others.has(other)).indexOf(key);
}

/**
 * Keys of the rows listed here at a newer message than the answer has (a live
 * message the view has not caught up with). The answer still sorts them at
 * their old place, so they are left out of the order comparison: a lagging
 * neighbour does not move the judged row.
 */
function aheadOfServed(local: readonly InboxItem[], served: readonly InboxItem[]): Set<string> {
  const servedSeq = new Map(served.filter(isConversationRow).map((row) => [getInboxItemKey(row), row.latestActivitySeq]));
  return new Set(local.filter(isConversationRow)
    .filter((row) => {
      const key = getInboxItemKey(row);
      return servedSeq.has(key) && compareActivitySeq(row.latestActivitySeq, servedSeq.get(key)) > 0;
    })
    .map(getInboxItemKey));
}

/**
 * A first-window answer of the plain All list, newest first: judge each row
 * patched in place against what the answer puts on screen (`served`, after
 * the store's local holds) and the list shown now (`local`). A row of a
 * `readBehind` scope (the answer's read cursor is behind the accepted read,
 * inboxServedReadBehind) is not judged on it: its count is from the older cursor.
 * A row the answer leaves out that the per-row rule keeps (`liveMoved`: a live
 * message moved it forward, the answer has not delivered that position,
 * #raft-architecture:#66) is `result=absent` with `;keep=live_moved`: the
 * view's lag, kept and re-read, not drift.
 */
export function checkInPlaceDrift(
  local: readonly InboxItem[],
  served: readonly InboxItem[],
  readBehind: ReadonlySet<string> = new Set(),
  backend: string | null = null,
  liveMoved: (row: ConversationRow) => boolean = () => false,
): void {
  if (expectations.size === 0 && !hasServedAheadFollowups()) return;
  const now = currentTimeMs();
  const ahead = aheadOfServed(local, served);
  const localKeys = new Set(local.map(getInboxItemKey).filter((key) => !ahead.has(key)));
  const servedKeys = new Set(served.map(getInboxItemKey).filter((key) => !ahead.has(key)));
  const rowsOf = (scopeId: string) => {
    const ofScope = (item: InboxItem): item is ConversationRow => isConversationRow(item) && inboxItemChannelId(item) === scopeId;
    return { servedRow: served.find(ofScope), localRow: local.find(ofScope) };
  };
  // First the rows a served_ahead waits on (before this answer's own checks, so one it finds waits for the next answer).
  for (const [scopeId, waitingEntityId] of servedAheadScopes()) {
    const { servedRow, localRow } = rowsOf(scopeId);
    const entityId = localRow ? getInboxItemKey(localRow) : servedRow ? getInboxItemKey(servedRow) : waitingEntityId;
    let drift: string[] | null;
    let detail = "";
    if (!servedRow) {
      // Gone from both: they agree. Listed here only: a first window that leaves it out does not cover it
      // (it may be further down the list): wait for an answer that has it, or the expiry.
      drift = !localRow ? [] : null;
      detail = ";both_absent=1";
    } else if (readBehind.has(scopeId)) {
      drift = null;
    } else if (!localRow) {
      drift = ["absent"];
      detail = ";absent=1";
    } else {
      const key = getInboxItemKey(localRow);
      const localIndex = sharedIndex(local, servedKeys, key);
      const servedIndex = sharedIndex(served, localKeys, key);
      drift = [
        ...(servedRow.unreadCount !== localRow.unreadCount ? ["unread"] : []),
        ...(servedRow.hasMention !== localRow.hasMention ? ["mention"] : []),
        ...(localIndex !== servedIndex ? ["order"] : []),
        ...(localRow.latestActivitySeq !== servedRow.latestActivitySeq ? ["position"] : []),
      ];
      detail = `;unread=${localRow.unreadCount}/${servedRow.unreadCount};mention=${localRow.hasMention ? 1 : 0}/${servedRow.hasMention ? 1 : 0};order=${localIndex}/${servedIndex};position=${localRow.latestActivitySeq ?? "-"}/${servedRow.latestActivitySeq ?? "-"};ahead=${ahead.size}`;
    }
    settleServedAhead(emitCheck, scopeId, drift, servedRow?.latestActivitySeq, entityId, { detail, backend, scope: "list" });
  }
  for (const [scopeId, expected] of expectations) {
    const { servedRow, localRow } = rowsOf(scopeId);
    if (now > expected.until) {
      expectations.delete(scopeId);
      // Done, read away or moved on since: nothing patched in place was left to judge.
      if (expected.existed && (!localRow || localRow.latestActivitySeq !== expected.seq)) continue;
      emitExpired(localRow ? getInboxItemKey(localRow) : scopeId, expected, now, backend);
      continue;
    }
    let result: string;
    let detail = "";
    // What differs, for `inbox.inplace.field`.
    let drift: string[];
    let servedAhead = false;
    if (!expected.existed) {
      // Still absent: maybe the lag; wait. Arrived: the re-read was what showed it.
      if (!servedRow) continue;
      result = "appeared";
      drift = ["appeared"];
      detail = `;served_unread=${servedRow.unreadCount}`;
    } else if (!localRow || localRow.latestActivitySeq !== expected.seq) {
      // Done, read away, or moved on since: nothing patched in place to judge.
      expectations.delete(scopeId);
      continue;
    } else if (!servedRow) {
      result = "absent";
      drift = ["absent"];
      if (liveMoved(localRow)) detail = ";keep=live_moved";
    } else {
      const seqOrder = compareActivitySeq(servedRow.latestActivitySeq, expected.seq);
      if (seqOrder < 0) continue;
      if (readBehind.has(scopeId)) {
        expected.readBehind += 1;
        continue;
      }
      const key = getInboxItemKey(localRow);
      const localIndex = sharedIndex(local, servedKeys, key);
      const servedIndex = sharedIndex(served, localKeys, key);
      drift = [
        ...(servedRow.unreadCount !== localRow.unreadCount ? ["unread"] : []),
        ...(servedRow.hasMention !== localRow.hasMention ? ["mention"] : []),
        ...(localIndex !== servedIndex ? ["order"] : []),
      ];
      // An answer at a newer message than the patched row, that agrees on
      // the unread, the @ and the order (no row ahead of it here), shows
      // nothing the patch got wrong: a match (`;served_ahead=1`), not drift.
      const servedAheadOnly = seqOrder > 0 && drift.length === 0 && ahead.size === 0;
      // One that differs is the view ahead of the row, not a conflict: `served_ahead`, followed up (#raft-architecture:#67).
      servedAhead = seqOrder > 0 && !servedAheadOnly;
      result = servedAhead ? "served_ahead" : drift.length > 0 ? drift.join("+") : "match";
      detail = `;unread=${localRow.unreadCount}/${servedRow.unreadCount};mention=${localRow.hasMention ? 1 : 0}/${servedRow.hasMention ? 1 : 0};order=${localIndex}/${servedIndex};ahead=${ahead.size}${servedAheadOnly ? ";served_ahead=1" : ""}`;
    }
    expectations.delete(scopeId);
    const entityId = localRow ? getInboxItemKey(localRow) : servedRow ? getInboxItemKey(servedRow) : scopeId;
    if (servedAhead) {
      // As the conflict it was: always sent (sample_rate 1); its follow-up and expiry carry the same.
      recordServedAhead(emitCheck, scopeId, expected, now, entityId, drift, servedRow?.latestActivitySeq ?? null, { detail, sampleRate: 1, backend, scope: "list" }, IN_PLACE_EXPECTATIONS_CAP);
      continue;
    }
    // A row whose re-read was skipped as unfollowed must not appear: that skip was wrong.
    const agrees = result === "match" || (result === "appeared" && expected.reread !== "unfollowed");
    // Every conflict; one agreement in IN_PLACE_NOOP_SAMPLE (counted, so it is exact over a session).
    if (agrees && noopChecks++ % IN_PLACE_NOOP_SAMPLE !== 0) continue;
    emitCheck(expected, now, entityId, {
      outcome: agrees ? "noop" : "conflict", result, detail, sampleRate: agrees ? IN_PLACE_NOOP_SAMPLE : 1, backend,
      field: agrees ? undefined : inPlaceDriftField(drift) ?? undefined,
    });
  }
}

/**
 * A check no answer judged within the stale-list bound (only answers behind
 * the patched row or behind the accepted read, or none): `result=expired`,
 * with `read_behind=N` always (0: no answer behind the read), so fewer
 * conflicts are not just fewer checks. Said on the first answer past the
 * bound (a note the cap drops, on a page whose Activity is not re-read, says
 * nothing). Every patched row's (`existed=1`); one unlisted row's in
 * IN_PLACE_NOOP_SAMPLE (an unfollowed thread's replies never list it).
 */
function emitExpired(entityId: string, expected: InPlaceExpectation, now: number, backend: string | null): void {
  if (!expected.existed && expiredAbsentChecks++ % IN_PLACE_NOOP_SAMPLE !== 0) return;
  emitCheck(expected, now, entityId, {
    outcome: "noop", result: "expired", detail: "", sampleRate: expected.existed ? 1 : IN_PLACE_NOOP_SAMPLE, readBehindAlways: true, backend,
  });
}

function emitCheck(
  expected: InPlaceExpectation,
  now: number,
  entityId: string,
  check: {
    outcome: "noop" | "conflict";
    result: string;
    detail: string;
    sampleRate: number;
    readBehindAlways?: boolean;
    backend: string | null;
    scope?: "list" | "row";
    notJudgedCause?: AuditNotJudgedCause;
    /** A conflict's, and a served_ahead's (and its follow-up / expiry): what differs. */
    field?: InPlaceDriftField;
    /** A served_ahead and its follow-up / expiry. */
    checkId?: string;
    /** A served_ahead_followup: did the row converge to the answer. */
    converged?: boolean;
  },
): void {
  const served = `${check.field ? `;field=${check.field}` : ""}${check.checkId ? `;check_id=${check.checkId}` : ""}${check.converged === undefined ? "" : `;converged=${check.converged}`}`;
  const readBehind = expected.readBehind > 0 || check.readBehindAlways ? `;read_behind=${expected.readBehind}` : "";
  // An inserted row is judged as a patched one, but was not listed when its event came.
  const existed = expected.existed && expected.reread !== "inserted";
  emitStateTransitionTrace({
    domain: "inbox",
    event: "activity:inplace_check",
    entityId,
    outcome: check.outcome,
    // As before step 3a, then `;reread=<outcome>` for a read that could skip its re-read, then the
    // event's cause, its age, whether a read state arrived meanwhile, and for a live message
    // whether the loaded messages' projection had already counted it, whether it counted, came
    // late (below the row's seq) and was first stored by a catch-up (#244 diagnostics).
    outcomeDetail: `trigger=${expected.trigger};existed=${existed ? 1 : 0};result=${check.result}${check.detail}${served}${expected.reread ? `;reread=${expected.reread}` : ""}${expected.cause};age_ms=${now - expected.at};read_state=${expected.readState ? 1 : 0}${readBehind}${expected.loaded === null ? "" : `;loaded=${expected.loaded ? 1 : 0}`}${expected.live ? `;counts=${expected.live.counts ? 1 : 0};late=${expected.live.late ? 1 : 0};via=${expected.live.via};open=${expected.live.open ? 1 : 0};event=${expected.live.event}` : ""}`,
    touched: 1,
    timestamp: now,
  }, {
    "inbox.inplace.trigger": expected.trigger,
    "inbox.inplace.row_existed": existed ? "true" : "false",
    "inbox.inplace.result": check.result,
    "inbox.inplace.sample_rate": String(check.sampleRate),
    // `list`: judged by a list answer (order included); `row`: by a row re-read's answer (no order).
    "inbox.inplace.scope": check.scope ?? "list",
    ...(expected.reread ? { "inbox.inplace.reread": expected.reread } : {}),
    // The answer's X-Raft-Inbox-Backend (risingwave / postgres), as the server sent it.
    ...(check.backend ? { "inbox.inplace.backend": check.backend } : {}),
    // Why an audit was not judged (result=not_judged): see AuditNotJudgedCause.
    ...(check.notJudgedCause ? { "inbox.inplace.not_judged_cause": check.notJudgedCause } : {}),
    // #raft-architecture:#67: position / unread / both, so the two conflict rates are read apart.
    ...(check.field ? { "inbox.inplace.field": check.field } : {}),
    // A served_ahead, its follow-up and its expiry share one random id.
    ...(check.checkId ? { "inbox.inplace.check_id": check.checkId } : {}),
    ...(check.converged === undefined ? {} : { "inbox.inplace.converged": check.converged ? "true" : "false" }),
  });
}

/**
 * #244 step 2 (inbox_row_position_v1): a row re-read's answer judges its own
 * rows. For each answered row (`served`, after the store's holds) against the
 * row shown when it came (`local`): unread count, @ and position (its
 * latestActivitySeq), no order. Same event and sampling as the list check
 * (every conflict, one agreement in IN_PLACE_NOOP_SAMPLE), with
 * `inbox.inplace.trigger` = the trigger the row was re-read for
 * (`ambiguous_seq`, `row_inversion`, ...), `inbox.inplace.scope` = `row` and
 * the answer's `inbox.inplace.backend`.
 *
 * An audit (`audit` set, trigger `position_audit`) is always sent, agreement
 * or not, so every audit scheduled is one check; one whose row moved again
 * before its answer (`audit.moved`) is `result=not_judged` with cause `moved`
 * (recordAuditNotJudged).
 *
 * An audit answer behind the row (its position below the one the patch left:
 * the view a moment behind the live message) cannot judge the messages above
 * it. It judges `merged`, the row once the answer is taken (the answer plus
 * the live messages above its position), against the patched row: verified
 * only up to the answer's position, so its result says so
 * (`match_up_to_answer`, or the drift with `_up_to_answer`), with
 * `answer_behind=1` (Tenny, #triage:#244). It then returns true: the caller
 * reads the row once more a few seconds later (`audit.followup`), judged in
 * full; a follow-up whose answer is still behind is `not_judged` with cause
 * `answer_behind`.
 */
export function checkRowAnswerDrift(
  local: ConversationRow,
  served: ConversationRow,
  trigger: InboxRefreshTrigger,
  backend: string | null,
  audit: { moved: boolean; followup?: boolean } | null = null,
  merged: ConversationRow | null = null,
  mergeNote = "",
): boolean {
  const localSeq = local.latestActivitySeq ?? null;
  const servedSeq = served.latestActivitySeq ?? null;
  const followup = audit?.followup ? ";followup=1" : "";
  const detail = `;unread=${local.unreadCount}/${served.unreadCount};mention=${local.hasMention ? 1 : 0}/${served.hasMention ? 1 : 0};position=${localSeq ?? "-"}/${servedSeq ?? "-"}${followup}`;
  const scopeId = inboxItemChannelId(local) ?? getInboxItemKey(local);
  // A served_ahead waiting on this row: this answer covers it (unless behind what it saw).
  settleServedAhead(emitCheck, scopeId, [
    ...(served.unreadCount !== local.unreadCount ? ["unread"] : []),
    ...(served.hasMention !== local.hasMention ? ["mention"] : []),
    ...(localSeq !== servedSeq ? ["position"] : []),
  ], servedSeq, getInboxItemKey(local), { detail, backend, scope: "row" });
  // An audited row that moved again before the answer (a newer live message, an answer) is not judged.
  if (audit?.moved) {
    recordAuditNotJudged(local, "moved", backend, detail);
    return false;
  }
  const behind = audit !== null && localSeq !== null && servedSeq !== null && compareActivitySeq(servedSeq, localSeq) < 0;
  if (behind && audit.followup) {
    recordAuditNotJudged(local, "answer_behind", backend, detail);
    return false;
  }
  const judged = behind && merged ? merged : served;
  const judgedSeq = judged.latestActivitySeq ?? null;
  const now = currentTimeMs();
  const drift = [
    ...(judged.unreadCount !== local.unreadCount ? ["unread"] : []),
    ...(judged.hasMention !== local.hasMention ? ["mention"] : []),
    ...(localSeq !== judgedSeq ? ["position"] : []),
  ];
  const agrees = drift.length === 0;
  // An answer at a newer message than the row that differs: the view ahead, not a conflict (#raft-architecture:#67).
  if (!agrees && localSeq !== null && servedSeq !== null && compareActivitySeq(servedSeq, localSeq) > 0) {
    // As the conflict it was: always sent (sample_rate 1); its follow-up and expiry carry the same.
    recordServedAhead(emitCheck, scopeId, rowCheckExpectation(trigger, local, now), now, getInboxItemKey(local), drift, servedSeq, { detail, sampleRate: 1, backend, scope: "row" }, IN_PLACE_EXPECTATIONS_CAP);
    return false;
  }
  const sampled = agrees && !audit;
  if (sampled && noopChecks++ % IN_PLACE_NOOP_SAMPLE !== 0) return false;
  const upToAnswer = behind && merged !== null;
  emitCheck(rowCheckExpectation(trigger, local, now), now, getInboxItemKey(local), {
    outcome: agrees ? "noop" : "conflict",
    result: `${agrees ? "match" : drift.join("+")}${upToAnswer ? "_up_to_answer" : ""}`,
    detail: `${detail}${upToAnswer ? `;answer_behind=1;merged=${judged.unreadCount}/${judgedSeq ?? "-"}${mergeNote}` : ""}`,
    sampleRate: sampled ? IN_PLACE_NOOP_SAMPLE : 1,
    backend,
    scope: "row",
    field: inPlaceDriftField(drift) ?? undefined,
  });
  return upToAnswer;
}

/**
 * Why a scheduled audit (`position_audit`) was not judged. Each is the one
 * check its audit ends in, so audits scheduled = checks with trigger
 * `position_audit`:
 * - `moved`: the row moved again before the answer (a newer live message, an answer).
 * - `superseded_by_reread`: a re-read of the row was asked for while the audit waited; it takes the audit's place.
 * - `page_hidden`: the page was hidden when the audit's read was due (a hidden page reads nothing).
 * - `read_changed`: a read changed while the audit's read was in flight (the answer may predate it).
 * - `request_failed`: the audit's read failed.
 * - `row_missing`: the answer left the row out (no longer the viewer's Activity row).
 * - `row_unlisted`: the answer had the row, but it is no longer listed here (taken off meanwhile, or a local Done holds it out).
 * - `server_switched`: the server changed before the audit's read or its answer.
 * - `answer_behind`: a follow-up read (after an audit's answer was behind the row) whose answer is still behind it.
 * - `followup_missing`: not an audit's: a `served_ahead` no answer covered within 5 minutes, or the page hid first (`served_ahead_expired`).
 */
export type AuditNotJudgedCause =
  | "moved"
  | "superseded_by_reread"
  | "page_hidden"
  | "read_changed"
  | "request_failed"
  | "row_missing"
  | "row_unlisted"
  | "server_switched"
  | "answer_behind"
  | "followup_missing";

/**
 * An audit that ends without a judgment: `activity:inplace_check`, outcome
 * noop, `result=not_judged`, `inbox.inplace.not_judged_cause` = `cause`,
 * trigger `position_audit`, scope=row, the answer's backend when there was
 * one; always sent (sample_rate 1). `row`: the row as the patch left it.
 */
export function recordAuditNotJudged(row: ConversationRow, cause: AuditNotJudgedCause, backend: string | null = null, detail = ""): void {
  const now = currentTimeMs();
  emitCheck(rowCheckExpectation("position_audit", row, now), now, getInboxItemKey(row), {
    outcome: "noop",
    result: "not_judged",
    detail: `;cause=${cause}${detail}`,
    sampleRate: 1,
    backend,
    scope: "row",
    notJudgedCause: cause,
  });
}

function rowCheckExpectation(trigger: InboxRefreshTrigger, row: ConversationRow, now: number): InPlaceExpectation {
  const seq = row.latestActivitySeq ?? null;
  const scopeId = inboxItemChannelId(row);
  const inserted = seq !== null && !!scopeId && insertedRowSeqs.get(scopeId) === seq;
  return { trigger, existed: true, seq, reread: inserted ? "inserted" : "position", until: now, at: now, cause: "", readState: false, readBehind: 0, loaded: null, live: null };
}

export function resetInPlaceDriftForTests(): void {
  resetServedAheadForTests();
  expectations.clear();
  insertedRowSeqs.clear();
  noopChecks = 0;
  expiredAbsentChecks = 0;
}
