import type { ActivityPersistedItem, InboxItem } from "./inboxStore";

/** Pure helpers on one Activity row, shared by the inbox store and the kept open row. */

export function getInboxItemKey(item: InboxItem): string {
  if (item.kind === "mention_action") return `mention_action:${item.id}`;
  if (item.kind === "object") return `object:${item.objectKind}:${item.objectId}`;
  return item.kind === "thread" ? `thread:${item.threadChannelId}` : `${item.kind}:${item.channelId}`;
}

/** The conversation the row is: a thread's own channel. An object row is none. */
export function inboxItemChannelId(item: InboxItem): string | null {
  if (item.kind === "mention_action" || item.kind === "object") return null;
  return item.kind === "thread" ? item.threadChannelId : item.channelId;
}

/** The channel (or DM) the row sits in: a thread's parent. An object row is in no channel group. */
export function inboxItemGroupChannelId(item: InboxItem): string | null {
  if (item.kind === "mention_action" || item.kind === "object") return null;
  return item.kind === "thread" ? item.parentChannelId : item.channelId;
}

/**
 * The reply a thread row (or a task conversation's) opens on for its unread:
 * the first unread one, else none, and the thread opens at its latest
 * replies. Never `latestActivityMessageId`: it is the thread's newest row of
 * any kind (the server's max seq), which may be one people can't read, like
 * an agent's "stopped following this thread" line. Focused, the thread asks
 * for it, every lookup misses, and "Message not found" shows on opening the
 * row, again on every reopen (#triage:#555, context `wrong_channel`).
 */
export function activityThreadUnreadFocusId(item: { unreadCount: number; firstUnreadMessageId: string | null }): string | null {
  return item.unreadCount > 0 ? item.firstUnreadMessageId : null;
}

/** The row once read: nothing unread, no unread mention. */
export function readInboxItem(item: InboxItem): InboxItem {
  if (item.kind === "object") return { ...item, unreadCount: 0, hasMention: false };
  return { ...item, unreadCount: 0, firstUnreadMessageId: null, hasMention: false } as InboxItem;
}

/**
 * An @ on a message the unread does not count (a task conversation's
 * lifecycle line): the row has no unread, and a read still has it to clear.
 * Not a mention-only row (not a member), whose first unread is the @ itself.
 */
export function hasUncountedMention(item: InboxItem): boolean {
  if (item.kind === "mention_action" || item.kind === "object") return false;
  return item.hasMention && item.unreadCount <= 0 && item.firstUnreadMessageId === null;
}

/**
 * A channel or DM row whose only unread is such an @: opening it sends a read
 * (inboxStore markRead, a read-all), as opening an unread row does. Without
 * one the @ waits on the opened view's own read, which only reaches the
 * newest message it loaded. A thread's panel reads all of it on opening.
 */
export function mentionNeedsReadOnOpen(item: InboxItem): boolean {
  return (item.kind === "channel" || item.kind === "dm") && hasUncountedMention(item);
}

/**
 * A conversation row once its conversation is read here (inboxStore
 * clearReadForChannel), or null when the read leaves it as it is. The read
 * covers every mention up to it, also one on a message the unread does not
 * count (a task conversation's lifecycle line, a thread line the person
 * caused: the server's @ is any mention past the cursor, its count is not),
 * so a row with an @ and no unread loses the @ too, and the jump target with
 * it: a persisted read leaves the row as this makes it (#244 step 3a). A
 * mention-only row (not a member: no count, its first unread is the @) keeps
 * its @ through a read, as the server keeps it until Done.
 *
 * `mentionCovered` false: the read that was sent stops below the @'s message
 * (inboxReadProjection readCoversMention), where the server still shows the @.
 * The count is cleared as before; the @ and its jump target stay until a read
 * that covers them, or the server's answer, clears them.
 */
export function conversationReadInboxItem(item: InboxItem, mentionCovered = true): InboxItem | null {
  if (item.kind === "mention_action" || item.kind === "object") return null;
  if (item.unreadCount <= 0 && !hasUncountedMention(item)) return null;
  if (!mentionCovered && item.hasMention) {
    return item.unreadCount <= 0 ? null : { ...item, unreadCount: 0, firstUnreadMessageId: null } as InboxItem;
  }
  return { ...readInboxItem(item), firstMentionMessageId: null } as InboxItem;
}

type ThreadRow = Extract<InboxItem, { kind: "thread" }>;

/**
 * The saved thread rows, for a first load to compare with what it served. A
 * saved row's counts can be a session old, so it stays only for what a live
 * reply writes; its unread shows on the next read, as for a channel row.
 */
export function savedThreadRowsOverServed(saved: readonly InboxItem[], served: readonly InboxItem[]): InboxItem[] {
  const servedThreads = new Map(served
    .filter((row): row is ThreadRow => row.kind === "thread")
    .map((row) => [row.threadChannelId, row]));
  return saved.map((row) => {
    const incoming = row.kind === "thread" ? servedThreads.get(row.threadChannelId) : undefined;
    if (row.kind !== "thread" || !incoming) return row;
    // Delete for me (slock#18123): the answer's latest is not the saved one
    // because this person hid it, on any device: its words and sender gone
    // (`latestHiddenForMe`), or the message before it in its place at the
    // same position. The saved words are the hidden message's: the answer's.
    if (incoming.latestHiddenForMe === true || (
      incoming.latestActivitySeq != null && incoming.latestActivitySeq === row.latestActivitySeq
      && incoming.latestActivityMessageId !== row.latestActivityMessageId
    )) return incoming;
    return {
      ...incoming,
      latestActivityPreview: row.latestActivityPreview,
      latestActivitySenderType: row.latestActivitySenderType,
      latestActivitySenderId: row.latestActivitySenderId,
      latestActivityMessageId: row.latestActivityMessageId,
      senderAvatarUrl: row.senderAvatarUrl,
      latestDelegatedBy: row.latestDelegatedBy,
      latestRetracted: row.latestRetracted,
      latestActivitySeq: row.latestActivitySeq,
      replyCount: row.replyCount,
      lastActivityAt: row.lastActivityAt,
      lastReplyAt: row.lastReplyAt,
    };
  });
}

/** RFC 077: the row with a retracted message's placeholder in place of its text. */
export function retractInboxItemPreview(item: InboxItem, messageId: string, placeholder: string): InboxItem {
  if ((item.kind === "channel" || item.kind === "dm") && item.lastMessageId === messageId) {
    return { ...item, lastMessagePreview: placeholder, latestRetracted: true };
  }
  if (item.kind === "thread" && (item.latestActivityMessageId === messageId || item.parentMessageId === messageId)) {
    return {
      ...item,
      ...(item.latestActivityMessageId === messageId ? { latestActivityPreview: placeholder, latestRetracted: true } : {}),
      ...(item.parentMessageId === messageId ? { parentMessagePreview: placeholder, parentRetracted: true } : {}),
    };
  }
  return item;
}

/** A reset that keeps the loaded window: the rows past the refreshed first page stay, once each. */
export function preserveLoadedInboxTail(
  refreshedItems: InboxItem[],
  currentItems: InboxItem[],
  hasMore: boolean,
  canPreserveTail: boolean,
): InboxItem[] {
  if (!canPreserveTail || !hasMore || currentItems.length <= refreshedItems.length) return refreshedItems;

  const seen = new Set(refreshedItems.map(getInboxItemKey));
  const tail = currentItems.filter((item) => {
    const key = getInboxItemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...refreshedItems, ...tail];
}

/** The row as Mark as Unread leaves it: unread from its latest message, as the server marks it. */
export function unreadInboxItem(item: ActivityPersistedItem): ActivityPersistedItem {
  if (item.unreadCount > 0) return item;
  const latest = item.kind === "thread" ? item.latestActivityMessageId : item.lastMessageId;
  return { ...item, unreadCount: 1, firstUnreadMessageId: latest };
}

/** The latest activity time of a conversation row (its sort key in the list). */
export function inboxRowActivityAt(item: ActivityPersistedItem): number {
  const at = Date.parse(item.kind === "thread" ? item.lastActivityAt : item.lastMessageAt);
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}
