import { isAutoReadHeld } from "./autoReadHold";
import { useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { focusedCompanionThreadChannelIds } from "./openThreadReadSaved";
import { useThreadStore } from "./threadStore";
import { isShownReadIn, threadConversationsOnScreenIn } from "./threadUnreadLocal";

/**
 * Which thread-like conversations are in front of the person, and what a live
 * reply in one does to its unread (#triage:#157). Every place outside the
 * thread store that counts a live reply asks here, so they agree: "if I can
 * see it, it's read". Includes focused companion object-window thread panels (#377)
 * and the task tabs on screen (shownTaskConversations, through threadUnreadLocal).
 */
export function threadConversationsOnScreen(): string[] {
  const base = threadConversationsOnScreenIn(useThreadStore.getState());
  const companion = focusedCompanionThreadChannelIds();
  if (companion.length === 0) return base;
  return [...new Set([...base, ...companion])];
}

/**
 * On screen and not held unread. A held conversation (Mark as Unread, or one
 * Activity reopened on its own) is shown but stays unread until the person
 * acts in it, so its replies count like anywhere else.
 */
export function isConversationShownRead(channelId: string): boolean {
  if (isAutoReadHeld(channelId)) return false;
  if (isShownReadIn(useThreadStore.getState(), channelId)) return true;
  return focusedCompanionThreadChannelIds().includes(channelId);
}

export function isOwnMessage(message: Pick<Message, "senderType" | "senderId"> | null | undefined): boolean {
  const currentUserId = useMessageStore.getState().currentUserId;
  return !!message && message.senderType === "user" && !!currentUserId && message.senderId === currentUserId;
}

/** A live reply that mentions the person: it lights the @ of its thread, and of the row that counts the thread. */
export function replyMentionsCurrentUser(reply: Pick<Message, "mentions"> | null | undefined): boolean {
  const currentUserId = useMessageStore.getState().currentUserId;
  if (!reply || !currentUserId) return false;
  return (reply.mentions ?? []).some((mention) => mention.type === "user" && mention.id === currentUserId);
}

/**
 * What a live reply does to its conversation's unread: read where the person
 * is reading it, unchanged when it is their own (sent from this or another
 * device or window), one more otherwise.
 */
export type LiveReplyUnread = "read" | "unchanged" | "unread";

export function liveReplyUnread(channelId: string, reply: Pick<Message, "senderType" | "senderId"> | null | undefined): LiveReplyUnread {
  if (isConversationShownRead(channelId)) return "read";
  return isOwnMessage(reply) ? "unchanged" : "unread";
}
