import { createContext, useContext, useSyncExternalStore } from "react";
import { useThreadStore } from "../../store/threadStore";
import type { TaskModalAnchor } from "../../store/threadStore";

/** What a task surface shows: the task (or a pre-v2 task's host message), its
 *  conversation once known, the reply to jump to, and its lookup state. */
export type TaskSurfaceAnchor = TaskModalAnchor;

/**
 * A layer's Escape on a task surface with its own (taskSurface.registerEscape),
 * as the shell's (tabModule.ts (8)): true when it closed its layer. The host
 * never asks for a key already taken (`defaultPrevented`) or part of an IME
 * composition.
 */
export type TaskEscapeHandler = (event: KeyboardEvent) => boolean;

/**
 * A task conversation surface: the task dialog, its frameless page (Activity,
 * Search, Tasks), and later a task tab. The conversation (TaskConversationView
 * and the ThreadPanel in it) reads its anchor and runs its commands here, never
 * on `threadStore.taskModal` directly, so two surfaces can each hold their own
 * task, conversation, focus and first send.
 *
 * Without a provider this is `taskModalSurface`: the one task dialog slot,
 * exactly as before. A surface that holds its own task renders
 * `<TaskSurfaceContext value={…}>` around the view. Its contract:
 * - The surface object stays the same while the surface shows that task
 *   (memoize it): the view's effects depend on its methods, and a new object
 *   every render would run them every render (the joint task's bind posts).
 * - `getAnchor` returns the same object until `subscribe` reports a change
 *   (useSyncExternalStore's cached snapshot).
 * - `focusNonce` is a plain field: a new value on every open with a focus,
 *   from the surface's own counter (the slot uses nextFocusNonce).
 * - `bindConversationChannel` binds only while the anchor's task is the one
 *   named: a late answer for another task (sent in A, the surface since on B)
 *   is ignored, never bound to the task now shown.
 * - `registerEscape`, when given, takes the conversation's own layers (a
 *   profile, the pulled-down head, the in-task search) instead of the
 *   dialog's paths (taskConversationDialogChunk's interceptTaskConversationDismiss,
 *   a phone's or a window's keydown).
 * - ThreadPanel takes its conversation from the surface only in a dialog
 *   presentation (`modal` / `mobile-modal`, as the view renders it), outside
 *   an object window; a `side` panel is the side thread's.
 */
export interface TaskSurface {
  /** The anchor now (for event handlers and async checks); null when nothing is open. */
  getAnchor: () => TaskSurfaceAnchor | null;
  /** Calls `onChange` whenever the anchor may have changed (useSyncExternalStore). */
  subscribe: (onChange: () => void) => () => void;
  /** Task v2: the surface's task has its (local) conversation channel. Ignored
   *  unless the anchor's `taskId` is `taskId` (a late answer for another task). */
  bindConversationChannel: (taskId: string, conversationChannelId: string) => void;
  /** Pre-v2: the host message's thread was created on the first send. Ignored
   *  unless the anchor is still that message's, on that server. */
  bindThreadChannel: (expected: { parentMessageId: string; serverSlug: string | null }, threadChannelId: string) => void;
  /** Resolve the conversation, creating it on the first durable send (ensureTaskAnchorThreadChannel). */
  ensureConversationChannel: () => Promise<string>;
  /** The jump to `focusedMessageId` is done. */
  clearFocusedMessage: () => void;
  /** Retry a failed pre-v2 thread lookup. */
  retry: () => Promise<void>;
  /** Leave the surface (Source, View in Channel, Earlier discussion). */
  close: () => void;
  /**
   * Escape for the conversation's own layers, where the surface's host runs
   * it (a task tab: the shell's registerEscape). A handler closes its layer
   * and returns true, or returns false when it isn't open; the last
   * registered is asked first. It gets the key's event (where focus was)
   * and may ignore it. Returns the unregister. Absent (the dialog's slot):
   * each layer keeps today's path.
   */
  registerEscape?: (handler: TaskEscapeHandler) => () => void;
  /**
   * Whether the surface is in front of the person now. Absent: always (the
   * dialog's slot). A task tab kept mounted while hidden answers false, and
   * its conversation's own read paths (ThreadPanel's open read, a reply
   * landing at the bottom) wait: hidden is not seen. Another surface showing
   * the same conversation reads it as usual.
   */
  isShown?: () => boolean;
}

/** The task dialog's slot (`threadStore.taskModal`) as a task surface. */
export const taskModalSurface: TaskSurface = {
  getAnchor: () => useThreadStore.getState().taskModal,
  subscribe: (onChange) => useThreadStore.subscribe(onChange),
  bindConversationChannel: (taskId, conversationChannelId) => useThreadStore.getState().bindTaskConversationChannel(taskId, conversationChannelId),
  // task #750: the durable accept binds the slot, so the panel's identity (and
  // composer) rebinds to the real channel. Anchor-checked so a stale accept
  // can't clobber a newer modal; the server slug takes part in the guard like
  // every other anchor comparison in the store (#750 follow-up).
  bindThreadChannel: ({ parentMessageId, serverSlug }, threadChannelId) => useThreadStore.setState((prev) => (
    prev.taskModal && prev.taskModal.parentMessageId === parentMessageId && prev.taskModal.serverSlug === serverSlug
      ? { taskModal: { ...prev.taskModal, threadChannelId } }
      : {}
  )),
  ensureConversationChannel: () => useThreadStore.getState().ensureTaskModalThreadChannel(),
  clearFocusedMessage: () => useThreadStore.getState().clearTaskModalFocusedMessage(),
  retry: () => useThreadStore.getState().retryTaskModal(),
  close: () => useThreadStore.getState().closeTaskModal(),
};

export const TaskSurfaceContext = createContext<TaskSurface>(taskModalSurface);

/** The task surface this conversation is shown in. */
export function useTaskSurface(): TaskSurface {
  return useContext(TaskSurfaceContext);
}

const wholeAnchor = (anchor: TaskSurfaceAnchor | null) => anchor;

/**
 * `select`'s answers for one anchor are the same value (Object.is): a new
 * object each time would make useSyncExternalStore render forever. Checked in
 * development only; returns what it was given.
 */
export function checkedAnchorSelection<T>(select: (anchor: TaskSurfaceAnchor | null) => T, anchor: TaskSurfaceAnchor | null, picked: T): T {
  if (!Object.is(picked, select(anchor))) {
    console.error("useTaskSurfaceAnchor: the selector returned a new value for the same anchor; return a primitive or a part of the anchor");
  }
  return picked;
}

/** The surface's anchor, or what `select` takes from it (return a stable value: a primitive or a part of the anchor). */
export function useTaskSurfaceAnchor(): TaskSurfaceAnchor | null;
export function useTaskSurfaceAnchor<T>(select: (anchor: TaskSurfaceAnchor | null) => T): T;
export function useTaskSurfaceAnchor<T>(select?: (anchor: TaskSurfaceAnchor | null) => T): T | TaskSurfaceAnchor | null {
  const surface = useTaskSurface();
  const pick = select ?? wholeAnchor;
  return useSyncExternalStore(surface.subscribe, () => {
    const anchor = surface.getAnchor();
    const picked = pick(anchor);
    return import.meta.env.DEV && select ? checkedAnchorSelection(select, anchor, picked) : picked;
  });
}
