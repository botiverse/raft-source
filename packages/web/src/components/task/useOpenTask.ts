import { useCallback } from "react";

import type { Task } from "../../store/taskStore";
import { useThreadStore } from "../../store/threadStore";
import { useLegacyTaskPanelStore } from "../../store/legacyTaskPanelStore";
import { useProfileStore } from "../../store/profileStore";
import { directTaskConversationChannelId } from "../../utils/taskConversation";
import { useObjectWindow } from "../../features/objectWindows/objectWindowContext";
import { raiseMainWindow } from "../../features/objectWindows/raiseMainWindow";

/**
 * Task v2: open the task dialog on the task's own conversation, keyed by the
 * task (the conversation has no parent message). A task with no conversation
 * yet (pre-v2) opens empty, and its first send creates one.
 */
export function openTaskConversationDialog(task: Task): void {
  useThreadStore.getState().openTaskConversation({
    taskId: task.id,
    parentChannelId: task.channelId,
    conversationChannelId: directTaskConversationChannelId(task),
  });
}

/**
 * Open a task's details: the centered task dialog for a task with a
 * conversation (a pre-v2 task gets one on its first send), the read-only
 * legacy panel for a pre-thread orphan.
 *
 * Shared by the Tasks page and the channel Tasks panel so a task opens in the
 * same container wherever it is clicked.
 */
export function useOpenTask() {
  const isObjectWindow = useObjectWindow() !== null;
  const closeThread = useThreadStore((s) => s.closeThread);
  const closeProfile = useProfileStore((s) => s.closeProfile);
  const openLegacyTask = useLegacyTaskPanelStore((s) => s.openLegacyTask);
  const closeLegacyTask = useLegacyTaskPanelStore((s) => s.closeLegacyTask);
  return useCallback((task: Task) => {
    if (isObjectWindow) void raiseMainWindow();
    closeProfile();
    if (task.isLegacy) {
      closeThread();
      openLegacyTask(task);
      return;
    }
    closeLegacyTask();
    openTaskConversationDialog(task);
  }, [closeProfile, closeThread, closeLegacyTask, isObjectWindow, openLegacyTask]);
}
