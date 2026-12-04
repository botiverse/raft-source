import type { IntlShape } from "react-intl";
import type { InboxItem } from "../../store/inboxStore";
import { activityThreadUnreadFocusId } from "../../store/inboxItem";
import { useSearchContentStore } from "../../store/searchContentStore";
import { useServerStore } from "../../store/serverStore";
import { useThreadStore } from "../../store/threadStore";
import { isTaskConversationItem } from "../../utils/taskConversation";
import { canUseChatObjectWindow } from "./chatObjectWindowFlag";
import { openChatInWindowOrWarn, warnIfObjectWindowLimitReached } from "./chatWindowOpening";
import type { OpenChatWindowResult } from "./chatWindowOpening";
import { canOpenObjectWindows, openObjectWindowDetailed } from "./objectWindowStore";

/**
 * Thread object windows (`chat_object_window_v0`, #proj-workspace:#377 PR 3):
 * Standalone Thread windows in Raft Desktop, keyed one window per
 * `${parentChannelId}:${parentMessageId}`. Re-opening raises the existing window.
 */
export const THREAD_OBJECT_WINDOW_KIND = "thread";

export interface ThreadWindowPayload {
  parentChannelId: string;
  parentMessageId: string;
  threadChannelId?: string | null;
  focusedMessageId?: string | null;
  parentRouteKind?: "channel" | "dm";
}

export interface OpenThreadWindowOptions {
  /** The element the window was opened from, so focus returns there on close. */
  from?: Element | null;
  /** Initial OS window title until the panel resolves the parent conversation name. */
  title?: string;
  /** Server whose `chat_object_window_v0` flag governs the click (defaults to active server). */
  serverId?: string | null;
  threadChannelId?: string | null;
  focusedMessageId?: string | null;
  parentRouteKind?: "channel" | "dm";
}

export function threadWindowKey(parentChannelId: string, parentMessageId: string): string {
  return `${parentChannelId}:${parentMessageId}`;
}

/** Read a `"thread"` object window payload defensively from unknown store data. */
export function threadWindowPayloadOf(payload: unknown): ThreadWindowPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const candidate = payload as Partial<ThreadWindowPayload>;
  if (typeof candidate.parentChannelId !== "string" || candidate.parentChannelId.length === 0) return null;
  if (typeof candidate.parentMessageId !== "string" || candidate.parentMessageId.length === 0) return null;
  return {
    parentChannelId: candidate.parentChannelId,
    parentMessageId: candidate.parentMessageId,
    threadChannelId: typeof candidate.threadChannelId === "string" && candidate.threadChannelId.length > 0
      ? candidate.threadChannelId
      : null,
    focusedMessageId: typeof candidate.focusedMessageId === "string" && candidate.focusedMessageId.length > 0
      ? candidate.focusedMessageId
      : null,
    parentRouteKind: candidate.parentRouteKind === "dm"
      ? "dm"
      : candidate.parentRouteKind === "channel"
        ? "channel"
        : undefined,
  };
}

type ThreadWindowOpenedListener = (parentChannelId: string, parentMessageId: string) => void;
const threadWindowOpenedListeners = new Set<ThreadWindowOpenedListener>();

/**
 * Subscribe to standalone Thread window openings so Chat object windows
 * hosting a local side thread for the same parent message can close it instead
 * of keeping two live composers sharing one draft.
 */
export function onThreadWindowOpened(listener: ThreadWindowOpenedListener): () => void {
  threadWindowOpenedListeners.add(listener);
  return () => {
    threadWindowOpenedListeners.delete(listener);
  };
}

function closeMatchingInAppThread(
  parentChannelId: string,
  parentMessageId: string,
  threadChannelId?: string | null,
): void {
  const threadState = useThreadStore.getState();
  const matchesThreadStore = threadState.openParentMessageId === parentMessageId
    && (!threadState.openParentChannelId || threadState.openParentChannelId === parentChannelId);
  const resolvedThreadChannelId = threadChannelId
    ?? (matchesThreadStore ? threadState.openThreadChannelId : null)
    ?? threadState.summaries[parentMessageId]?.threadChannelId
    ?? null;
  if (matchesThreadStore) {
    threadState.closeThread();
  }
  const contentState = useSearchContentStore.getState();
  if (
    contentState.slot?.kind === "thread"
    && (matchesThreadStore || (resolvedThreadChannelId !== null && contentState.slot.id === resolvedThreadChannelId))
  ) {
    contentState.close();
  }
  for (const listener of threadWindowOpenedListeners) {
    listener(parentChannelId, parentMessageId);
  }
}

/**
 * Try to open (or raise) a standalone Thread object window for
 * `(parentChannelId, parentMessageId)`. Returns `"opened"`, `"limit"` when
 * `MAX_OBJECT_WINDOWS` is reached, or `"disabled"` outside Desktop / when flag is off.
 * When opened, closes any matching open side/detail thread so two composers do
 * not overwrite each other's draft.
 */
export function tryOpenThreadInWindow(
  parentChannelId: string,
  parentMessageId: string,
  options?: OpenThreadWindowOptions,
): OpenChatWindowResult {
  if (!parentChannelId || !parentMessageId || !canOpenObjectWindows()) return "disabled";
  const { current, servers } = useServerStore.getState();
  const serverId = options?.serverId === undefined ? (current?.id ?? null) : options.serverId;
  if (!canUseChatObjectWindow(serverId)) return "disabled";
  const ownerServer = serverId
    ? (current?.id === serverId ? current : servers.find((candidate) => candidate.id === serverId) ?? null)
    : null;
  const payload: ThreadWindowPayload = {
    parentChannelId,
    parentMessageId,
    ...(options?.threadChannelId ? { threadChannelId: options.threadChannelId } : {}),
    ...(options?.focusedMessageId ? { focusedMessageId: options.focusedMessageId } : {}),
    ...(options?.parentRouteKind ? { parentRouteKind: options.parentRouteKind } : {}),
  };
  const result = openObjectWindowDetailed(THREAD_OBJECT_WINDOW_KIND, payload, {
    key: threadWindowKey(parentChannelId, parentMessageId),
    from: options?.from ?? null,
    title: options?.title,
    server: ownerServer ? { id: ownerServer.id, name: ownerServer.name, slug: ownerServer.slug } : null,
  });
  if (result === "opened") {
    closeMatchingInAppThread(parentChannelId, parentMessageId, options?.threadChannelId);
    return "opened";
  }
  if (result === "limit") return "limit";
  return "disabled";
}

/** Open (or raise) a Thread object window, returning `true` when shown. */
export function openThreadInWindow(
  parentChannelId: string,
  parentMessageId: string,
  options?: OpenThreadWindowOptions,
): boolean {
  return tryOpenThreadInWindow(parentChannelId, parentMessageId, options) === "opened";
}

/** Open (or raise) a Thread object window, showing the limit toast when capped at `MAX_OBJECT_WINDOWS`. */
export function openThreadInWindowOrWarn(
  parentChannelId: string,
  parentMessageId: string,
  options: OpenThreadWindowOptions | undefined,
  formatMessage: IntlShape["formatMessage"],
): OpenChatWindowResult {
  return warnIfObjectWindowLimitReached(tryOpenThreadInWindow(parentChannelId, parentMessageId, options), formatMessage);
}

/** Whether an Activity row represents a Channel, DM, or regular Thread that can open in a Chat/Thread window. */
export function canOpenActivityItemInNewWindow(item: InboxItem): boolean {
  if (item.kind === "channel" || item.kind === "dm") return true;
  if (item.kind === "thread" && !isTaskConversationItem(item)) return true;
  return false;
}

/**
 * Open an Activity row (thread, channel, or DM) in its own Chat or Thread window.
 * Task-conversation rows, object rows, and mention-action rows return `"disabled"`.
 */
export function tryOpenActivityItemInWindow(
  item: InboxItem,
  options: { from?: Element | null },
  formatMessage: IntlShape["formatMessage"],
): OpenChatWindowResult {
  if (item.kind === "thread" && !isTaskConversationItem(item)) {
    const focusedMessageId = item.firstMentionMessageId ?? activityThreadUnreadFocusId(item);
    return openThreadInWindowOrWarn(
      item.parentChannelId,
      item.parentMessageId,
      {
        from: options.from ?? null,
        threadChannelId: item.threadChannelId,
        focusedMessageId,
        parentRouteKind: item.parentChannelType === "dm" ? "dm" : "channel",
      },
      formatMessage,
    );
  }
  if (item.kind === "channel" || item.kind === "dm") {
    return openChatInWindowOrWarn(item.channelId, { from: options.from ?? null }, formatMessage);
  }
  return "disabled";
}
