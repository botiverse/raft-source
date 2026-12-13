import type { Message } from "./messageStore";
import { loadedProjectionCountsMessage } from "./messageStore";
import { quietLineLeavesRow } from "./quietLine";
import { useTaskStore } from "./taskStore";
import { useThreadStore } from "./threadStore";
import { liveReplyUnread, replyMentionsCurrentUser } from "./visibleConversations";
import { isTaskConversationMessage, taskIdOfConversationMessage } from "../utils/taskConversation";

/**
 * Task v2: a message in a task's own conversation. The server sends no
 * `thread:updated` for it (that frame is keyed by a parent message, which a
 * task conversation does not have), so its `message:new` frame is what moves
 * the followed-conversation unread — the sidebar mark of its channel and the
 * reply-count pixel and activity time of the task's row. Only followers get
 * the frame; a conversation not in the local list reloads the list
 * (`reloadFollowedThreads`: socketBridge's coalesced reload).
 */
export function applyTaskConversationReplyTo(msg: Message, reloadFollowedThreads: () => void): void {
  if (!isTaskConversationMessage(msg)) return;
  // Every surface counts the same thing: replies by people and agents, not
  // the lifecycle lines (the task DTO's conversationReplyCount).
  const countsAsReply = msg.messageType !== "system";
  const taskId = taskIdOfConversationMessage(msg);
  if (taskId && countsAsReply) useTaskStore.getState().bumpTaskConversationReplyCount(taskId, typeof msg.createdAt === "string" ? msg.createdAt : undefined);
  const threadState = useThreadStore.getState();
  const followed = threadState.followedThreads.find((t) => t.threadChannelId === msg.channelId);
  if (!followed) {
    reloadFollowedThreads();
    return;
  }
  const counts = liveReplyUnread(msg.channelId, msg) === "unread";
  // A conversation read here counts from its loaded messages: storing this one (addMessage) projected the accepted
  // read state over them and set the row's count, this reply included (loadedProjectionCountsMessage, as the Lounge's
  // applyLoungeThreadReply asks). Adding one on top kept the row one above the server's from the first reply on.
  const adds = counts && countsAsReply && !loadedProjectionCountsMessage(msg);
  const lastReplyAt = typeof msg.createdAt === "string" && !quietLineLeavesRow(msg, "task") ? msg.createdAt : followed.lastReplyAt;
  threadState.updateFollowedThread(msg.channelId, {
    replyCount: followed.replyCount + (countsAsReply ? 1 : 0),
    lastReplyAt,
    // Unread is on the reply basis too: a lifecycle line is not "new" (a
    // mention on one, the assignment notice, still lights the @ mark).
    ...(adds ? { unreadCount: followed.unreadCount + 1 } : {}),
    ...(counts && replyMentionsCurrentUser(msg) ? { hasMention: true } : {}),
    ...(adds && followed.unreadCount === 0 ? { firstUnreadMessageId: msg.id } : {}),
  });
}
