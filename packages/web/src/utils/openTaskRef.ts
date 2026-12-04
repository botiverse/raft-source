import api from "../api/client";
import type { Task } from "../store/taskStore";

/**
 * Open the task dialog for task `taskNumber` of channel `channelId` (a local
 * channel id; a joint channel's local surface resolves to the shared task on
 * the server). Shared by message refs (`task #7`, `#channel/7`) and the
 * Activity log, so every ref opens a task the same way.
 */
export interface OpenTaskRefDeps {
  closeProfile: () => void;
  closeThread: () => void;
  /** Legacy (pre-message) tasks open in their channel's Tasks tab. */
  toChannelTasks: (channelId: string) => void;
  openLegacyTask: (task: Task) => void;
  /** Task v2: the task dialog keyed by the task, on its own conversation
   *  (every non-legacy task). */
  openTaskConversation: (task: Task) => void;
}

export async function openTaskByChannelNumber(
  deps: OpenTaskRefDeps,
  channelId: string,
  taskNumber: number,
): Promise<void> {
  try {
    const { data } = await api.get(`/tasks/channel/${channelId}/number/${taskNumber}`);
    const task = (data as { task: Task }).task;
    deps.closeProfile();
    if (task.isLegacy) {
      deps.closeThread();
      deps.toChannelTasks(task.channelId);
      deps.openLegacyTask(task);
      return;
    }
    deps.openTaskConversation(task);
  } catch (err) {
    console.error(`Failed to resolve task #${taskNumber}:`, err);
  }
}
