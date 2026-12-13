import { ensureTaskAnchorThreadChannel } from "../../store/taskAnchorThreadChannel";
import { useThreadStore } from "../../store/threadStore";
import type { TaskEscapeHandler, TaskSurface, TaskSurfaceAnchor } from "./taskSurface";

/** What a task tab opens: its task, and what the latest open adds (taskObjectRef's fields). */
export interface TaskTabOpen {
  taskId: string;
  /** The (local) channel the task belongs to. */
  parentChannelId: string;
  conversationChannelId?: string | null;
  focusedMessageId?: string | null;
}

/**
 * Why the tab's task no longer opens: `deleted`, `task:deleted` named it
 * (anyone's delete, this person's elsewhere too: the one can't-open look);
 * `closed`, the person deleted it here, from this tab's ⋯ (the shell closes
 * the tab).
 */
export type TaskTabGone = "deleted" | "closed" | null;

/**
 * The channel's task list failed to load (taskStore keeps no status), so the
 * tab asks again itself: `refused` (403 / 404: not this person's to see, or
 * gone), `failed` (offline, 5xx: Try again), `asking` while it asks, `ok`
 * once it answered and the list is loading again, `unknown` before.
 */
export type TaskTabListRead = "unknown" | "asking" | "refused" | "failed" | "ok";

/**
 * A task tab's own task surface (taskSurface.ts): one per tab, for its life
 * (the module's Provider makes it once). Its anchor is its task's, never the
 * dialog's slot, so a tab and the dialog, or two tabs, each hold their own
 * conversation, focus and first send.
 */
export interface TaskTabSurface extends TaskSurface {
  /** Never empty: a tab always holds its task. */
  getAnchor: () => TaskSurfaceAnchor;
  /** Escape always goes to the tab's host. */
  registerEscape: (handler: TaskEscapeHandler) => () => void;
  /**
   * The shell's registerEscape (TabContentProps), from the tab's Content
   * while it is mounted: the handlers registered before it (the row's
   * pulled-down head) and after it go there. Returns the detach.
   */
  attachEscape: (register: EscapeRegistrar) => () => void;
  /**
   * The same task opened again (`TabState.openSeq` moved on): its message to
   * land on, named by `openSeq` so the same message jumps and highlights
   * again; a conversation the open knows binds if the tab has none yet.
   */
  reopen: (open: TaskTabOpen, openSeq: number) => void;
  /** Whether the tab is on screen (`TabState.visible`), from its Provider. */
  isShown: () => boolean;
  setShown: (shown: boolean) => void;
  /** What a refused or failed read of the task's channel list said (the tab's own look at it, taskTabModule.tsx). */
  getListRead: () => TaskTabListRead;
  setListRead: (read: TaskTabListRead) => void;
  getGone: () => TaskTabGone;
  /** `task:deleted` named the task (shownTaskConversations). */
  markDeleted: () => void;
  /** The person deleted the task here: the tab closes. */
  markClosed: () => void;
}

type EscapeRegistrar = (handler: TaskEscapeHandler) => () => void;

/**
 * Escape handlers held until the shell's registrar is there, and handed to it
 * in the order they were registered (the shell asks the last first).
 */
function escapeRelay() {
  let registrar: EscapeRegistrar | null = null;
  const handlers = new Map<object, { handler: TaskEscapeHandler; release: (() => void) | null }>();
  return {
    register(handler: TaskEscapeHandler): () => void {
      const key = {};
      handlers.set(key, { handler, release: registrar ? registrar(handler) : null });
      return () => {
        handlers.get(key)?.release?.();
        handlers.delete(key);
      };
    },
    attach(next: EscapeRegistrar): () => void {
      for (const entry of handlers.values()) entry.release?.();
      registrar = next;
      for (const entry of handlers.values()) entry.release = next(entry.handler);
      return () => {
        if (registrar !== next) return;
        registrar = null;
        for (const entry of handlers.values()) {
          entry.release?.();
          entry.release = null;
        }
      };
    },
  };
}

/** Make a task tab's surface for its first open; `openSeq` is the tab's (TabState.openSeq). */
export function createTaskTabSurface(open: TaskTabOpen, openSeq: number, serverSlug: string | null, shown = true): TaskTabSurface {
  let anchor: TaskSurfaceAnchor = {
    parentMessageId: null,
    taskId: open.taskId,
    parentChannelId: open.parentChannelId,
    threadChannelId: open.conversationChannelId ?? null,
    serverSlug,
    focusedMessageId: open.focusedMessageId ?? null,
    focusNonce: openSeq,
    loading: false,
    error: null,
  };
  let gone: TaskTabGone = null;
  let listRead: TaskTabListRead = "unknown";
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const update = (next: Partial<TaskSurfaceAnchor>) => {
    anchor = { ...anchor, ...next };
    emit();
  };
  const escape = escapeRelay();
  return {
    getAnchor: () => anchor,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    bindConversationChannel: (taskId, conversationChannelId) => {
      if (anchor.taskId !== taskId || anchor.threadChannelId === conversationChannelId) return;
      update({ threadChannelId: conversationChannelId });
    },
    // A tab holds a task v2 task (keyed by its id, never a message): a pre-v2 accept has no anchor to land on.
    bindThreadChannel: ({ parentMessageId, serverSlug: expectedSlug }, threadChannelId) => {
      if (!anchor.parentMessageId || anchor.parentMessageId !== parentMessageId || anchor.serverSlug !== expectedSlug) return;
      update({ threadChannelId });
    },
    ensureConversationChannel: () => ensureTaskAnchorThreadChannel(() => anchor, () => useThreadStore.getState()),
    clearFocusedMessage: () => {
      if (anchor.focusedMessageId) update({ focusedMessageId: null });
    },
    // A task v2 conversation comes with its task: there is no lookup to retry (as the slot's retryTaskModal).
    retry: () => Promise.resolve(),
    // Leaving for a message (Source, View in Channel, Earlier discussion) moves
    // the main area; the tab stays where it is, as any tab does when its
    // object links elsewhere.
    close: () => {},
    registerEscape: escape.register,
    attachEscape: escape.attach,
    reopen: (next, seq) => {
      if (next.taskId !== anchor.taskId) return;
      update({
        focusedMessageId: next.focusedMessageId ?? null,
        focusNonce: seq,
        ...(!anchor.threadChannelId && next.conversationChannelId ? { threadChannelId: next.conversationChannelId } : {}),
      });
    },
    isShown: () => shown,
    // Not a change of the anchor: read when a read path asks.
    setShown: (next) => {
      shown = next;
    },
    getListRead: () => listRead,
    setListRead: (next) => {
      if (listRead === next) return;
      listRead = next;
      emit();
    },
    getGone: () => gone,
    markDeleted: () => {
      if (gone) return;
      gone = "deleted";
      emit();
    },
    markClosed: () => {
      if (gone === "closed") return;
      gone = "closed";
      emit();
    },
  };
}
