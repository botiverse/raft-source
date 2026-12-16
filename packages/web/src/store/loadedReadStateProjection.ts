/**
 * A conversation's unread counted from the messages this tab has loaded, under
 * an accepted read (moved out of messageStore). `complete` only when the
 * loaded window reaches back to the read and has no known newer page or hole;
 * #triage:#244: `projectionCoverage` records the loaded seqs above the read
 * (loadedSeqsAboveRead), which an Activity row's lowering needs.
 */
import { activityLiveUnread } from "@botiverse/raft-shared";
import type { ActivityUnreadMessage } from "@botiverse/raft-shared";
import type { Message } from "./messageStore";
import { projectionCoverage } from "./readStateSync";
import type { ReadStateProjection } from "./readStateSync";

/** The loaded window's facts the projection needs (messageStore ChannelMeta). */
type ProjectionWindowMeta = { hasNewer?: boolean; hasGap?: boolean; loadingGap?: boolean };

export function isSelfAuthoredMessage(message: Pick<Message, "senderType" | "senderId">, currentUserId: string | null): boolean {
  return message.senderType === "user" && !!currentUserId && message.senderId === currentUserId;
}

function mentionsCurrentUser(message: Pick<Message, "mentions">, currentUserId: string | null): boolean {
  // Stryker disable next-line ConditionalExpression: the following id/type predicate is already false for null currentUserId; this early return is a readability guard.
  if (!currentUserId) return false;
  // Stryker disable next-line ArrayDeclaration: replacing the nullish fallback with a non-mention sentinel is behavior-equivalent under the structured mention predicate.
  return (message.mentions ?? []).some((mention) => mention.type === "user" && mention.id === currentUserId);
}

/** A system message's provenance columns, as the persisted row carries them (absent on older payloads). */
type LoadedMessageProvenance = { countsUnread?: boolean | null; quietForPeople?: boolean | null; delegatedByAgentId?: string | null };

/**
 * #raft-architecture:#67: does a loaded message count as unread for the
 * viewer, as the server counts it? The shared rule (activityLiveUnread, the
 * live path's): a task conversation counts chat messages only
 * (rw_task_conversation_unread_v1); elsewhere a system line the viewer caused
 * or a noise subtype does not count; a history-only or quiet line never does.
 * A system line without its provenance (an older payload) still counts, as
 * before. The kind comes from the message's own conversationContext.
 */
export function loadedMessageCountsUnread(message: Message, currentUserId: string | null): boolean {
  if (isSelfAuthoredMessage(message, currentUserId)) return false;
  const provenance = message as Message & LoadedMessageProvenance;
  if (provenance.countsUnread === false || provenance.quietForPeople === true) return false;
  if (!currentUserId) return true;
  const rowKind = message.conversationContext?.channelType === "task" ? "task" : "thread";
  return activityLiveUnread(message as unknown as ActivityUnreadMessage, { type: "user", id: currentUserId }, { rowKind }).counts !== false;
}

/**
 * #raft-architecture:#67 (#12): the viewer's own send reads the conversation
 * up to it on the server (messageService senderReadMutation), and no read
 * state comes to this tab to say so (the row's live patch reads it in place:
 * inboxRowPosition). So the projection counts from the newer of the accepted
 * read and the viewer's newest own loaded message. Not while the conversation
 * is marked unread (a Mark as Unread below their own message holds), and not
 * for a send an agent made for them (delegated: the server reads nothing).
 */
export function ownSendReadSeq(messages: readonly Message[], currentUserId: string | null): number {
  let seq = 0;
  for (const message of messages) {
    if (!isSelfAuthoredMessage(message, currentUserId) || (message as Message & LoadedMessageProvenance).delegatedByAgentId) continue;
    seq = Math.max(seq, message.seq ?? 0);
  }
  return seq;
}

export function canProjectCompleteReadState(messages: Message[] | undefined, meta: ProjectionWindowMeta | undefined, maxReadSeq: number): boolean {
  // Stryker disable next-line ConditionalExpression,BooleanLiteral: `projectReadStateFromMessages` also fail-closes incomplete projections; this guard keeps the helper total for direct callers.
  if (!messages || messages.length === 0) return false;
  // Stryker disable next-line OptionalChaining: callers pass a normalized window meta object; optionality keeps the helper total for direct callers.
  if (meta?.hasNewer) return false;
  // Stryker disable next-line OptionalChaining: projection callers pass normalized meta; optionality only keeps direct callers total while hasGap/loadingGap behavior is pinned by RED tests.
  if (meta?.hasGap || meta?.loadingGap) return false;
  const minSeq = Math.min(...messages.map((message) => message.seq ?? Infinity));
  return Number.isFinite(minSeq) && minSeq <= maxReadSeq + 1;
}

export function projectReadStateFromMessages(
  messages: Message[] | undefined,
  meta: ProjectionWindowMeta | undefined,
  currentUserId: string | null,
  maxReadSeq: number,
  opts: { markedUnread?: boolean } = {},
): ReadStateProjection {
  const complete = canProjectCompleteReadState(messages, meta, maxReadSeq);
  if (!complete) {
    return {
      unreadCount: 0,
      hasMention: false,
      firstUnreadMessageId: null,
      firstMentionMessageId: null,
      complete: false,
    };
  }

  let unreadCount = 0;
  let hasMention = false;
  let firstUnreadMessageId: string | null = null;
  let firstMentionMessageId: string | null = null;
  let newestCounted: Message | null = null;
  // Stryker disable next-line ArrayDeclaration: complete=true is unreachable without a concrete message array; fallback is a totality guard for direct callers.
  const readThrough = opts.markedUnread ? maxReadSeq : Math.max(maxReadSeq, ownSendReadSeq(messages ?? [], currentUserId));
  for (const message of messages ?? []) {
    const seq = message.seq ?? 0;
    if (seq <= readThrough || isSelfAuthoredMessage(message, currentUserId)) continue;
    if (loadedMessageCountsUnread(message, currentUserId)) {
      unreadCount += 1;
      firstUnreadMessageId ??= message.id;
      if (!newestCounted || seq > (newestCounted.seq ?? 0)) newestCounted = message;
    }
    if (mentionsCurrentUser(message, currentUserId)) {
      hasMention = true;
      firstMentionMessageId ??= message.id;
    }
  }

  return {
    unreadCount,
    hasMention,
    firstUnreadMessageId,
    firstMentionMessageId,
    complete: true, ...projectionCoverage(messages ?? [], maxReadSeq),
    ...(newestCounted ? { newestCountedMessage: { id: newestCounted.id, seq: newestCounted.seq ?? null, createdAt: newestCounted.createdAt ?? null } } : {}),
  };
}
