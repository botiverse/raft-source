/**
 * Agent Lounge v0: what a reply in a thread of a Lounge does to its
 * follower's unread, the Lounge row's count.
 *
 * The server sends a reply's summary (`thread:updated`) to the room of the
 * channel its thread hangs off, and a person is in that room by membership.
 * A Lounge has no people among its members: only someone who has the Lounge
 * or one of its threads open on this connection is in its room. What every
 * follower of the thread does get is the reply's own `message:new` (the
 * server puts the followers' sockets in the thread's room). So for a Lounge
 * thread that frame is the one owner of the live count: it counts here, and
 * `thread:updated` never counts it too.
 *
 * Whether `thread:updated` adds one is asked in one place, for any thread,
 * a Lounge's or not (replyAlreadyCounted, asked by socketBridge's
 * threadUpdated): a reply is counted once.
 */
import { threadParentPlace } from "./loungeFollowListing";
import { loadedProjectionCountsMessage } from "./messageStore";
import type { Message } from "./messageStore";
import { useThreadStore } from "./threadStore";
import { liveReplyUnread, replyMentionsCurrentUser } from "./visibleConversations";

/**
 * A live message, after it was stored (socketBridge's messageNew): a reply in
 * a Lounge thread this person follows is one more unread, unless it is their
 * own or read where it is on screen (liveReplyUnread), or the thread was read
 * here and counts from its loaded replies, this one included
 * (loadedProjectionCountsMessage: that projection has set the count).
 *
 * A reply that would count is never dropped: where it cannot be counted
 * here, the list is read again (`reloadFollowedThreads`, socketBridge's
 * coalesced reload), and its answer is the count.
 * - A thread the local list does not have: the list holds unread threads, so
 *   it lacks one read before, and one the server followed for this person
 *   (they were mentioned there, or it hangs off their message). The answer
 *   also lists the Lounge (loungeFollowListing).
 * - A thread, in the list or not, whose channel none of this person's lists
 *   has (threadParentPlace's `unplaced`): it may be a Lounge they hold nothing
 *   of yet, where no `thread:updated` will come to count the reply. Each
 *   reply reads the list until something names the Lounge.
 */
export function applyLoungeThreadReply(msg: Message, reloadFollowedThreads: () => void): void {
  const context = msg.conversationContext;
  if (context?.channelType !== "thread") return;
  const threadState = useThreadStore.getState();
  const followed = threadState.followedThreads.find((thread) => thread.threadChannelId === msg.channelId);
  const place = threadParentPlace(followed?.parentChannelId ?? context.parentChannelId, context.parentChannelType);
  const counts = liveReplyUnread(msg.channelId, msg) === "unread";
  if (place === "other") return;
  if (!followed || place === "unplaced") {
    if (counts) reloadFollowedThreads();
    return;
  }
  const adds = counts && !loadedProjectionCountsMessage(msg);
  threadState.updateFollowedThread(msg.channelId, {
    lastReplyAt: typeof msg.createdAt === "string" ? msg.createdAt : followed.lastReplyAt,
    ...(adds ? { unreadCount: followed.unreadCount + 1 } : {}),
    ...(counts && replyMentionsCurrentUser(msg) ? { hasMention: true } : {}),
    // A reply into a fully read thread is its first unread one.
    ...(adds && followed.unreadCount === 0 ? { firstUnreadMessageId: msg.id } : {}),
  });
  // The parent message's own count keeps up, whichever of the reply's two frames came first (raised, never lowered).
  if (adds) threadState.applyThreadMarkedUnread(msg.channelId, followed.unreadCount + 1);
}

/**
 * Whether a reply's unread is already counted when its `thread:updated`
 * arrives, so that frame adds nothing: the one answer to "does this frame
 * add" for both paths of socketBridge's threadUpdated. One reply, one count.
 *
 * - Its thread hangs off a Lounge: the reply's own `message:new` is what
 *   counts it (applyLoungeThreadReply), whichever frame comes first.
 * - Its thread was read here and counts from its loaded replies, this one
 *   among them: storing the reply's `message:new` projected the accepted read
 *   state over them and set the count (messageStore's addMessage, threadStore's
 *   applyReadStateProjection; loadedProjectionCountsMessage, which the
 *   Activity row asks for the same reason). When `thread:updated` comes first
 *   the reply is not loaded yet, so this is false and the frame counts it;
 *   the projection that follows sets the same number, it does not add.
 *
 * False for everything else: a thread never read here counts from
 * `thread:updated` alone.
 */
export function replyAlreadyCounted(followed: { parentChannelId: string } | undefined, reply: Message | undefined): boolean {
  if (threadParentPlace(followed?.parentChannelId ?? reply?.conversationContext?.parentChannelId) === "lounge") return true;
  return !!reply && loadedProjectionCountsMessage(reply);
}
