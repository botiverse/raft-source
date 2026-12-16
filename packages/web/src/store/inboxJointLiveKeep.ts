/**
 * #raft-architecture:#67: a joint row's live count against a list answer.
 *
 * The per-row position rule does not take a joint conversation's live
 * message (inboxRowPosition.ts: its seqs are the global messages.seq, but its
 * served display pair can name another message than the storage-latest one),
 * so the row is patched in place and its newer message and count are
 * kept over a lagging answer by the high-water keeps (inboxStore
 * preserveNewerChannelActivity / preserveNewerThreadActivity). Those judge
 * "the answer has caught up" by seq, and a joint row's served display seq
 * need not be its latest message's: a served row still without the
 * message (the read model a moment behind) could compare as caught up, and
 * its count (0) replaced the live one (artin's unread → read → unread flip,
 * `background_reread` then `local_projection`).
 *
 * For a joint row the answer has caught up only when it carries the live
 * message itself (by id); until then the row keeps what the live message
 * showed. A live message is placed by id, then by the server-stored
 * `createdAt` against the row's latest message time, never by seq (Tenny #67
 * 9959d843): same id is a repeat; strictly newer is applied and kept; same
 * time, older or unknown leaves the row to a re-read (placeJointLive). The stale-list bound (INBOX_LOCAL_MUTATION_HOLD_MS, 90 s from the
 * live message: shared JOINT_LIVE_KEEP_MS) still ends the keep. Pinned by the
 * shared contract case joint_row_keeps_live_unread_until_answer_carries_message_id.
 */
import { placeJointLive } from "@botiverse/raft-shared";
import type { JointLivePlacement } from "@botiverse/raft-shared";
import type { InboxItem } from "./inboxStore";
import { getInboxItemKey, inboxItemChannelId, inboxRowActivityAt, readInboxItem } from "./inboxItem";
import { withServedTaskWaiting } from "../utils/taskWaiting";
import { registerServerReset } from "./serverResetRegistry";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

const latestMessageIdOf = (row: ConversationRow) => (row.kind === "thread" ? row.latestActivityMessageId : row.lastMessageId);

/** A row of a joint conversation (a channel or DM row, or a thread under a joint channel). */
export function isJointActivityRow(row: ConversationRow): boolean {
  return (row.kind === "thread" ? row.parentChannelType : row.channelType) === "joint";
}

/**
 * Does the served joint row carry the live message `liveMessageId` the row
 * was patched to? By id (a thread: or a reply count past the one it showed
 * with it), never by seq: a joint row's served seq is in another space than
 * the message's, and its time cannot say the read model has the message.
 */
export function jointAnswerCaughtUp(served: ConversationRow, liveMessageId: string | null, liveReplyCount?: number): boolean {
  const servedMessageId = served.kind === "thread" ? served.latestActivityMessageId : served.lastMessageId;
  if (liveMessageId !== null && servedMessageId === liveMessageId) return true;
  // A thread's other anchor (as the app's): more replies than the row showed with the live one.
  return served.kind === "thread" && liveReplyCount !== undefined && served.replyCount > liveReplyCount;
}

/**
 * Where a live message for a joint row goes (Tenny 9959d843, shared
 * placeJointLive, the one rule web and the app share): `duplicate` (the id
 * the row shows: dropped), `apply` (a different id whose createdAt is
 * strictly after the row's latest message's: patched, the unread predicate
 * decides the count, kept by id above), else `reread` (the same time or
 * older, or a time missing: not patched, the list read decides). Both times
 * are the server's createdAt: a channel or DM row's lastMessageAt, a thread
 * row's lastActivityAt (its latest activity message's). Never by seq: a joint
 * row's served seq is in another space than its live messages'.
 */
export function placeJointLiveMessage(row: ConversationRow, message: { id: string; createdAt?: string | null }): JointLivePlacement {
  return placeJointLive({ messageId: latestMessageIdOf(row) ?? null, messageAt: row.kind === "thread" ? row.lastActivityAt : row.lastMessageAt }, { id: message.id, createdAt: message.createdAt });
}

/** The store's refusal for a live message on `row`: undefined, not a joint row (the seq gate); null, applied; else not patched, re-read. */
export function jointLiveRefusal(row: ConversationRow, message: { id: string; createdAt?: string | null }): "repeat" | "not_newer" | null | undefined {
  if (!isJointActivityRow(row)) return undefined;
  const placed = placeJointLiveMessage(row, message);
  return placed === "apply" ? null : placed === "duplicate" ? "repeat" : "not_newer";
}

type ThreadRow = Extract<ConversationRow, { kind: "thread" }>;

/**
 * A joint thread row kept at its live reply over a served one
 * (preserveNewerThreadActivity), or null once the answer has the reply (the
 * keep ends: only a live reply arms it again). Kept: the live reply's
 * preview and order, the served task `waiting`, and its count only where the
 * reply patched the unread in place (`counts`, as channel rows); otherwise
 * the answer's unread fields.
 */
export function jointThreadKept(current: ThreadRow, served: ThreadRow, live: { messageId: string; replyCount: number; counts?: boolean }): ThreadRow | null {
  if (jointAnswerCaughtUp(served, live.messageId, live.replyCount)) return null;
  const shown = withServedTaskWaiting(current, served);
  if (live.counts) return shown;
  const { unreadCount, hasMention, firstUnreadMessageId, firstMentionMessageId } = served;
  return { ...shown, unreadCount, hasMention, firstUnreadMessageId, firstMentionMessageId };
}

/**
 * #67 (AndyLok ac9589e7): a joint conversation read here (the open
 * conversation, clearReadForChannel) is not held by the open-read holds
 * (inboxOpenReadHolds.ts): their marker is the row's read-state seq, which a
 * joint row does not have (inboxItemLatestMarker: null, so no hold), and the
 * read-state ledger has no served frontier to judge it by either. A list
 * answer the read model sent before it had the read (often the read the live
 * message itself asked for) then showed the row unread again, until the read
 * state's echo read it once more (local_read 1→0, background_reread 0→1,
 * realtime_event 1→0).
 *
 * So a joint row read here is held read by the message it was read at, by id,
 * not by seq: an answer whose latest message is that one, or an older one,
 * shows read. The hold ends when an answer shows the row read at that message
 * (the server has the read), when an answer has a newer message (taken as
 * served: its count is the server's), or after the stale-list bound.
 */
type JointReadHold = { messageId: string; at: number; until: number };
const jointReadHolds = new Map<string, JointReadHold>();

/** Conversation `channelId` was read here, now: its joint rows among `rows` showing unread or an @. */
export function rememberJointOpenReads(rows: readonly InboxItem[], channelId: string, holdMs: number, nowMs: number): void {
  for (const [key, hold] of jointReadHolds) if (nowMs > hold.until) jointReadHolds.delete(key);
  for (const row of rows) {
    if (row.kind === "mention_action" || row.kind === "object" || !isJointActivityRow(row)) continue;
    if (inboxItemChannelId(row) !== channelId || (row.unreadCount === 0 && !row.hasMention)) continue;
    const messageId = latestMessageIdOf(row);
    if (messageId) jointReadHolds.set(getInboxItemKey(row), { messageId, at: inboxRowActivityAt(row), until: nowMs + holdMs });
  }
}

type Applied = { items: InboxItem[]; suppressedCount: number; suppressedUnreadCount: number };

/** An answer's joint rows read here since: shown read (left out outside the "all" filter) up to the message read. */
export function applyJointOpenReadHolds(previous: Applied, allFilter: boolean, nowMs: number): Applied {
  if (jointReadHolds.size === 0) return previous;
  let { suppressedCount, suppressedUnreadCount } = previous;
  const items: InboxItem[] = [];
  for (const item of previous.items) {
    const key = item.kind === "mention_action" || item.kind === "object" ? null : getInboxItemKey(item);
    const hold = key === null ? undefined : jointReadHolds.get(key);
    if (!hold || key === null || (item.kind !== "mention_action" && item.kind !== "object" && !isJointActivityRow(item))) {
      items.push(item);
      continue;
    }
    const row = item as ConversationRow;
    const atRead = latestMessageIdOf(row) === hold.messageId;
    // Shared rule (activityJointRow jointMessageNewer): an unknown time on either side is not newer.
    const rowAt = inboxRowActivityAt(row);
    const newer = !atRead && Number.isFinite(hold.at) && Number.isFinite(rowAt) && rowAt > hold.at;
    const servedRead = atRead && row.unreadCount === 0 && !row.hasMention;
    if (nowMs > hold.until || newer || servedRead) {
      jointReadHolds.delete(key);
      items.push(item);
      continue;
    }
    suppressedUnreadCount += row.unreadCount;
    if (allFilter) items.push(readInboxItem(row));
    else suppressedCount += 1;
  }
  return { items, suppressedCount, suppressedUnreadCount };
}

registerServerReset(() => {
  jointReadHolds.clear();
});

export function resetJointReadHoldsForTests(): void {
  jointReadHolds.clear();
}

/** TEST-ONLY: the message a joint row (by its inbox key) is held read at, if it is. */
export const jointReadHoldForTests = (key: string): string | null => jointReadHolds.get(key)?.messageId ?? null;
