import { useCallback, useMemo, useState } from "react";
import { isTaskConversationFollowed, useThreadStore } from "../../store/threadStore";
import type { Task } from "../../store/taskStore";
import { useTaskSurface } from "../../features/thread/taskSurface";
import type { ConversationFollowCommand } from "../message/ThreadOverflowMenu";

/**
 * Follow the task's conversation, as one follows a thread — the More menu's
 * Follow / Unfollow command. The task DTO says whether the reader follows it
 * (`conversationFollowed`, through this surface's local conversation); a
 * follow or unfollow done here wins until the next load.
 *
 * A task's conversation is created lazily, like a thread before its first
 * reply, and the command is there before it exists, as the thread panel's
 * Follow is. Following or unfollowing creates it first (POST
 * /tasks/:id/conversation, as the first send does, through the task surface):
 * its creator and assignee follow it from creation, so their Unfollow leaves
 * that follow.
 */
export function useTaskConversationFollow(task: Task, conversationChannelId: string | null): ConversationFollowCommand {
  const followTaskConversation = useThreadStore((s) => s.followTaskConversation);
  const unfollowTaskConversation = useThreadStore((s) => s.unfollowTaskConversation);
  const surface = useTaskSurface();
  const followed = useThreadStore((s) => isTaskConversationFollowed(s, conversationChannelId, task.conversationFollowed));
  const [busy, setBusy] = useState(false);

  const onFollowAction = useCallback(() => {
    if (busy) return;
    setBusy(true);
    const run = async () => {
      let channelId = conversationChannelId;
      if (!channelId) {
        channelId = await surface.ensureConversationChannel();
        surface.bindConversationChannel(task.id, channelId);
      }
      if (followed) await unfollowTaskConversation(channelId);
      else await followTaskConversation(channelId);
    };
    void run().catch(() => {}).finally(() => setBusy(false));
  }, [busy, conversationChannelId, followTaskConversation, followed, surface, task.id, unfollowTaskConversation]);

  return useMemo(() => ({ followed, disabled: busy, onFollowAction }), [busy, followed, onFollowAction]);
}
