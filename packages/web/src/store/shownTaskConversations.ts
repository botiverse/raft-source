/**
 * Task conversations shown by a task surface of their own (a task tab,
 * features/thread/taskTabSurface.ts), and a message's thread shown in a tab
 * of its own (features/thread/threadTab), beside the task dialog's one slot
 * (`threadStore.taskModal`), which keeps feeding its readers as before.
 *
 * Every reader that asks "which task conversation is in front of the person"
 * or "is this channel a task conversation I know" reads the slot and this
 * registry together: what is on screen and read (threadUnreadLocal,
 * visibleConversations: the heartbeat, Activity's in-place unread), the
 * sub-conversation guard, the Lounge's follow listing, and a deleted task
 * (taskRealtimeSync's applyTaskDeleted).
 *
 * Not reactive: readers ask when they need to, as they read the slot through
 * `getState()`. No imports, so any store may read it without a cycle.
 */

/** What a surface shows now. */
export interface ShownTaskConversationState {
  /** The task; null for a message's thread shown in a surface of its own (a thread tab, #proj-workspace:#487). */
  taskId: string | null;
  /** The (local) channel the task belongs to. */
  parentChannelId: string | null;
  /** The task's conversation as this server sees it; null until known or created. */
  threadChannelId: string | null;
  /** On screen (a tab: in front, its pane neither folded nor hidden). A hidden one is still known, but not read. */
  visible: boolean;
}

export interface ShownTaskConversation {
  /** Read again at every question, so it follows the surface's anchor. */
  current: () => ShownTaskConversationState;
  /** `task:deleted` named its task or its conversation. */
  onDeleted: () => void;
}

const shown = new Set<ShownTaskConversation>();

/** A surface showing a task conversation; returns its unregister. The same entry registered twice is one. */
export function registerShownTaskConversation(entry: ShownTaskConversation): () => void {
  shown.add(entry);
  return () => {
    shown.delete(entry);
  };
}

/** What every registered surface shows now. */
export function shownTaskConversations(): ShownTaskConversationState[] {
  return [...shown].map((entry) => entry.current());
}

/** The conversations of the registered surfaces on screen. */
export function shownTaskConversationsOnScreen(): string[] {
  const ids: string[] = [];
  for (const state of shownTaskConversations()) {
    if (state.visible && state.threadChannelId) ids.push(state.threadChannelId);
  }
  return ids;
}

/** A registered surface shows this conversation, on screen or not. */
export function isShownTaskConversation(channelId: string): boolean {
  return shownTaskConversations().some((state) => state.threadChannelId === channelId);
}

/** The channel of the task whose conversation `channelId` is, where a registered surface shows it. */
export function shownTaskConversationParent(channelId: string): string | null {
  return shownTaskConversations().find((state) => state.taskId !== null && state.threadChannelId === channelId && state.parentChannelId)?.parentChannelId ?? null;
}

/** A deleted task: every surface showing it, or its conversation, hears it. */
export function dropShownTaskConversation({ taskId, conversationChannelId }: { taskId: string; conversationChannelId: string | null }): void {
  for (const entry of [...shown]) {
    const state = entry.current();
    if ((state.taskId !== null && state.taskId === taskId) || (conversationChannelId !== null && state.threadChannelId === conversationChannelId)) entry.onDeleted();
  }
}
