/** The per-row position rule's row edits for a live message applied in place (inboxRowPosition.ts receiveLiveByPosition). */
import type { ActivityRowState } from "@botiverse/raft-shared";
import { isRetractedMessage } from "../components/message/delegatedMessage";
import type { DelegatedByWire } from "../components/message/delegatedMessage";
import type { ChannelInboxItem, InboxItem, ThreadInboxItem } from "./inboxStore";
import type { Message } from "./messageStore";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

/** The row at a newer message: its preview, sender and seq (not its unread). */
export function advancedRow(row: ConversationRow, message: Message, seq: string): ConversationRow {
  const delegatedBy = (message as { delegatedBy?: DelegatedByWire | null }).delegatedBy ?? null;
  if (row.kind === "thread") {
    const sameSender = message.senderId === row.latestActivitySenderId && message.senderType === row.latestActivitySenderType;
    return {
      ...row,
      latestActivityPreview: message.content,
      latestActivitySenderType: message.senderType,
      latestActivitySenderId: message.senderId,
      latestActivitySenderName: sameSender ? row.latestActivitySenderName : message.senderName ?? null,
      latestActivityMessageId: message.id,
      senderAvatarUrl: sameSender ? row.senderAvatarUrl : null,
      latestDelegatedBy: delegatedBy,
      latestRetracted: isRetractedMessage(message),
      latestActivitySeq: seq,
      replyCount: row.replyCount + 1,
      lastActivityAt: message.createdAt,
      lastReplyAt: message.createdAt,
    } satisfies ThreadInboxItem;
  }
  return {
    ...row,
    lastMessageId: message.id,
    latestActivitySeq: seq,
    lastMessageAt: message.createdAt,
    lastMessagePreview: message.content,
    lastMessageSenderType: message.senderType,
    lastMessageSenderId: message.senderId,
    lastMessageSenderName: message.senderName ?? null,
    latestDelegatedBy: delegatedBy,
    latestRetracted: isRetractedMessage(message),
    senderAvatarUrl: message.senderId === row.lastMessageSenderId ? row.senderAvatarUrl : null,
  } satisfies ChannelInboxItem;
}

/** The frontiers move with the display seq when they were at it, so a Done or a read hold covers the new message, as after a re-read. */
export function movedFrontiers(row: ConversationRow, seq: string): Partial<ConversationRow> {
  const shown = row.latestActivitySeq;
  if (row.readStateLatestActivitySeq !== shown || (row.doneFrontierSeq !== undefined && row.doneFrontierSeq !== shown)) return {};
  return { readStateLatestActivitySeq: seq, ...(row.doneFrontierSeq !== undefined ? { doneFrontierSeq: seq } : {}) };
}

export function unreadFields(before: ConversationRow, after: ActivityRowState, messageId: string): Partial<ConversationRow> {
  return {
    unreadCount: after.unreadCount,
    hasMention: after.hasMention,
    firstUnreadMessageId: after.unreadCount === 0 ? null : before.unreadCount === 0 ? messageId : before.firstUnreadMessageId,
    firstMentionMessageId: !after.hasMention ? null : before.hasMention ? before.firstMentionMessageId : messageId,
  };
}
