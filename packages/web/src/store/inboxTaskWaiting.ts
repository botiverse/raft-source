import { TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { liveTaskWaitsOn } from "../utils/taskWaiting";
import type { TaskWaitingLiveTask } from "../utils/taskWaiting";
import { requestRowReread, rowPositionOn } from "./inboxRowPosition";
import { requestInboxBackgroundRefresh, useInboxStore } from "./inboxStore";
import { useMessageStore } from "./messageStore";
import type { ThreadInboxItem } from "./inboxStore";
import { readServerFeatureFlag } from "./serverFeatureFlags";
import { useServerStore } from "./serverStore";

/** The task fields a hand-over is judged by. */
export type TaskWaitingHoldTask = TaskWaitingLiveTask & { id: string; claimedAt?: string | null };

/**
 * "Waiting on you" (utils/taskWaiting.ts): a task's row says who handed it
 * over, when and why, and only the server knows that, from the task's events,
 * with the row (GET /channels/inbox; docs/contracts/notifications.md: a
 * reassignment shows on the next read of the row). The live task
 * (`task:updated`) takes a mark off in place; a new hand-over to the reader
 * puts one on with a read: when the task now waits on the reader, its row is
 * listed, and the row has no `waiting`, or the task came to them since the one
 * it shows (it waited on someone else, or was claimed again), that one row is
 * re-read (`?ids=`, trigger `task_waiting`) where `inbox_row_position_v1` is
 * on, else the list, throttled as every realtime read. Nothing is read where
 * `task_waiting_on_you_v0` is off, or for a row the list doesn't show (its
 * own read brings `waiting`). True when it asks for a read.
 */
export function askTaskWaitingRow(previous: TaskWaitingHoldTask | null, task: TaskWaitingHoldTask): boolean {
  const serverId = useServerStore.getState().current?.id ?? null;
  if (!serverId || !readServerFeatureFlag(serverId, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY)) return false;
  // The signed-in person (signedInUser.ts keeps it here; the auth store reads storage when first loaded).
  const userId = useMessageStore.getState().currentUserId;
  if (!liveTaskWaitsOn(task, userId)) return false;
  const row = useInboxStore.getState().items.find((item): item is ThreadInboxItem =>
    item.kind === "thread" && item.conversationKind === "task" && item.taskId === task.id);
  if (!row) return false;
  const newHold = !row.waiting
    || (previous !== null && (!liveTaskWaitsOn(previous, userId) || (previous.claimedAt ?? null) !== (task.claimedAt ?? null)));
  if (!newHold) return false;
  if (rowPositionOn(serverId)) requestRowReread(row.threadChannelId, "task_waiting");
  else requestInboxBackgroundRefresh("task_waiting");
  return true;
}
