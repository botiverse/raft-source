import { openLegacyTaskPanel, useLegacyTaskPanelStore } from "../../store/legacyTaskPanelStore";
import { useProfileStore } from "../../store/profileStore";
import { useTaskStore } from "../../store/taskStore";
import type { Task } from "../../store/taskStore";
import { openTaskConversationSlot, useThreadStore } from "../../store/threadStore";
import { directTaskConversationChannelId } from "../../utils/taskConversation";
import { findKnownTaskById } from "./useTaskConversationTask";
import { registerLegacyOpener } from "../../workspace/openObject";
import type { OpenOptions, TaskObjectRef } from "../../workspace/openObject";

/**
 * A task as openObject knows it (#proj-workspace:#474). Every place that opens
 * a task builds its ref here, so importing this module is what registers the
 * task's opener: no caller can reach openObject with a task ref before it is
 * in place, in the app or in a test.
 */
export function taskObjectRef(fields: {
  taskId: string;
  channelId: string;
  conversationChannelId?: string | null;
  focusedMessageId?: string | null;
  legacy?: boolean;
}): TaskObjectRef {
  const ref: TaskObjectRef = { kind: "task", taskId: fields.taskId, channelId: fields.channelId };
  if (fields.conversationChannelId) ref.conversationChannelId = fields.conversationChannelId;
  if (fields.focusedMessageId) ref.focusedMessageId = fields.focusedMessageId;
  if (fields.legacy) ref.legacy = true;
  return ref;
}

/** The ref of a task already in hand (a list row, a chip, a resolved `#7`). */
export function taskObjectRefOf(task: Task, focusedMessageId?: string | null): TaskObjectRef {
  return taskObjectRef({
    taskId: task.id,
    channelId: task.channelId,
    conversationChannelId: directTaskConversationChannelId(task),
    focusedMessageId,
    legacy: task.isLegacy,
  });
}

/**
 * The read-only legacy task panel, by id: the panel shows the whole task, so
 * one the app does not hold yet (a resolved `#7` ref) is read with its
 * channel's task list first (as the address's `legacyTask=` cold start does).
 */
function openLegacyTaskById(ref: TaskObjectRef): void {
  const open = (task: Task | null) => {
    if (task?.isLegacy) openLegacyTaskPanel(task);
  };
  const known = findKnownTaskById(useTaskStore.getState(), ref.taskId);
  if (known) {
    open(known);
    return;
  }
  void useTaskStore.getState().loadTasks(ref.channelId).then(() => open(findKnownTaskById(useTaskStore.getState(), ref.taskId)));
}

/**
 * Opens a task the way the app does today: the task dialog on the task's own
 * conversation (threadStore's openTaskConversationSlot), focused on
 * `focusedMessageId` when given; a legacy orphan (`legacy`), its read-only
 * panel.
 *
 * Opened from a message, a channel panel or the new tab, it first does what
 * useOpenTask did: what covers the slot closes: a profile, and the
 * legacy task panel (a v2 task) or the side thread (a legacy one). A list row
 * (Activity, Search, the Tasks page) and an address (`from: "url"`) open the
 * task only: what those surfaces do around the open (their detail slot,
 * closing a side thread, read bookkeeping) stays with them until Phase 2, as
 * for threads (workspace/legacyOpeners/threadOpener.ts).
 */
export function openTaskLegacy(ref: TaskObjectRef, opts: OpenOptions): boolean {
  const fromHere = opts.from === "conversation" || opts.from === "panel" || opts.from === "newTab";
  if (fromHere) useProfileStore.getState().closeProfile();
  if (ref.legacy) {
    if (fromHere) useThreadStore.getState().closeThread();
    openLegacyTaskById(ref);
    return true;
  }
  if (fromHere) useLegacyTaskPanelStore.getState().closeLegacyTask();
  openTaskConversationSlot({
    taskId: ref.taskId,
    parentChannelId: ref.channelId,
    conversationChannelId: ref.conversationChannelId ?? null,
    focusedMessageId: ref.focusedMessageId ?? null,
  });
  return true;
}

registerLegacyOpener("task", openTaskLegacy);
