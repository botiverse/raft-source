import { asChannelId } from "@botiverse/raft-shared";
import api from "../api/client";
import type { Task } from "../store/taskStore";
import { taskObjectRefOf } from "../components/task/openTaskObject";
import { openObject } from "../workspace/openObject";

/**
 * Open the task dialog for task `taskNumber` of channel `channelId` (a local
 * channel id; a joint channel's local surface resolves to the shared task on
 * the server). Shared by message refs (`task #7`, `#channel/7`) and the
 * Activity log, so every ref opens a task the same way.
 */
export interface OpenTaskRefDeps {
  closeProfile: () => void;
  /** Legacy (pre-message) tasks open in their channel's Tasks tab. */
  toChannelTasks: (channelId: string) => void;
  /** The conversation the ref was clicked in, when known (openObject's `conversationId`). */
  conversationId?: string | null;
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
    // A legacy orphan's panel sits in its channel's Tasks tab: go there first.
    if (task.isLegacy) deps.toChannelTasks(task.channelId);
    openObject(taskObjectRefOf(task), deps.conversationId
      ? { from: "conversation", conversationId: asChannelId(deps.conversationId) }
      : { from: "conversation" });
  } catch (err) {
    console.error(`Failed to resolve task #${taskNumber}:`, err);
  }
}
