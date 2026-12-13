import { asChannelId } from "@botiverse/raft-shared";
import { useCallback } from "react";

import type { Task } from "../../store/taskStore";
import { useObjectWindow } from "../../features/objectWindows/objectWindowContext";
import { raiseMainWindow } from "../../features/objectWindows/raiseMainWindow";
import { openObject } from "../../workspace/openObject";
import { taskObjectRefOf } from "./openTaskObject";

/**
 * Open a task in hand from a message (`from: "conversation"`: a chip, a task
 * list under a message, an action card, a thread's original) or a channel
 * panel (`from: "panel"`: its task list), through openObject: the task's own
 * conversation (a pre-v2 task gets one on its first send), or a legacy
 * orphan's read-only panel.
 *
 * `conversationId`: the conversation the task was clicked in, when there is
 * one. Its callers hand over the task only (no click), so in an object
 * window the main window is raised here.
 */
export function useOpenTask(from: "conversation" | "panel" = "conversation", conversationId?: string | null) {
  const isObjectWindow = useObjectWindow() !== null;
  return useCallback((task: Task) => {
    if (isObjectWindow) void raiseMainWindow();
    openObject(taskObjectRefOf(task), conversationId ? { from, conversationId: asChannelId(conversationId) } : { from });
  }, [conversationId, from, isObjectWindow]);
}
