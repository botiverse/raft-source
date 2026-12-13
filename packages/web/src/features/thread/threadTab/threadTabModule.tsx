/**
 * The thread's module for the workspace tabs shell (#proj-workspace:#487; rules: raft-design tabs-and-panes.md,
 * Opening an object; the thread module's table in the prototype, v9.2; contract: workspace/tabModule.ts). The
 * shell's list of modules registers it (registerThreadTabModule, in the shell's lazy chunk only): nothing imports
 * this file at startup, and the module never reads the flag.
 *
 * - Identity: the thread's parent message. What an open adds (a reply to land on) follows the latest open, named by
 *   `TabState.openSeq` so the same reply jumps and highlights again.
 * - Where: the pane beside the conversation (the thread column), as today: a click on a message's replies opens it
 *   there, the next replacing it. It is a tab only where the person asks for one (`opts.asTab`: Open as tab in the
 *   thread column's head); once it is a tab, a click on the same thread's replies brings that tab to the front
 *   (routeOpen).
 * - Label: the thread icon, "Thread" and the first line of the message it started from, live; a deleted message keeps
 *   the title it had (its replies stay).
 * - Row: today's thread head (the followers and its ⋯), without its title, Expand, Close and the column's moves, at
 *   the top of the body: the panel's own head (ThreadPanel `inTab`).
 * - New: the thread's unread replies (its followed row, else its summary), read once the tab is on screen; while it
 *   is hidden the panel's read paths wait (its surface's `isShown`), and the conversation counts as on screen only
 *   while the tab is (shownTaskConversations).
 * - Can't open: a thread the person can't reach (its lookup says unavailable, or its channel is no longer theirs:
 *   tabChannelAccess, live on a removal and after a reload) shows the one look.
 * - Background: inline. Moving it to another pane moves its body, never mounts it again: the composer's draft and the
 *   scroll position stay. Escape: the composer's completion, the panel's own.
 */
import { useLocalMessageDeletes } from "../../../components/message/localMessageDeletes";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { ThreadIcon } from "@botiverse/ricons";

import { PanelLoading } from "../../../components/layout/PanelLoading";
import { isRetractedMessage } from "../../../components/message/delegatedMessage";
import { isAutoReadHeld } from "../../../store/autoReadHold";
import { useMessageStore } from "../../../store/messageStore";
import { registerShownTaskConversation } from "../../../store/shownTaskConversations";
import { useThreadStore } from "../../../store/threadStore";
import type { ThreadLookupError } from "../../../store/threadChannelLookup";
import type { ThreadObjectRef } from "../../../workspace/openObject";
import { useTabChannelAccessWatch, useTabChannelLost } from "../../../workspace/tabChannelAccess";
import { registerTabModule } from "../../../workspace/tabModule";
import type { TabAvailability, TabContentProps, TabLabel, TabModule, TabNew, TabProviderProps, TabState } from "../../../workspace/tabModule";
import { ThreadPanel } from "../DeferredThreadPanel";
import { TaskSurfaceContext } from "../taskSurface";
import type { TaskSurface } from "../taskSurface";
import { threadOriginalFirstLine } from "../threadHeaderTitle";
import { useIndependentThreadChannel } from "../useIndependentThreadChannel";

const READY: TabAvailability = { state: "ready" };

interface ThreadTabValue {
  threadChannelId: string | null;
  resolving: boolean;
  resolveError: ThreadLookupError | null;
  /** Its channel's access mark (tabChannelAccess): the person can't read the thread's channel any more. */
  channelLost: boolean;
  focus: { messageId: string | null; seq: number };
  consumeFocus: () => void;
}

const ThreadTabContext = createContext<ThreadTabValue | null>(null);

function useThreadTab(): ThreadTabValue {
  const value = useContext(ThreadTabContext);
  if (!value) throw new Error("useThreadTab outside a thread tab");
  return value;
}

/**
 * The tab's conversation surface for the panel's read paths (taskSurface.ts): no task and no dialog slot, only
 * whether the tab is on screen (`isShown`), so a hidden tab's panel doesn't read what arrives.
 */
interface ThreadTabSurface extends TaskSurface {
  setShown: (shown: boolean) => void;
}

function createThreadTabSurface(initiallyShown: boolean): ThreadTabSurface {
  let shown = initiallyShown;
  return {
    getAnchor: () => null,
    subscribe: () => () => {},
    bindConversationChannel: () => {},
    bindThreadChannel: () => {},
    ensureConversationChannel: () => Promise.reject(new Error("a thread tab holds no task")),
    clearFocusedMessage: () => {},
    retry: () => Promise.resolve(),
    close: () => {},
    isShown: () => shown,
    setShown: (next) => {
      shown = next;
    },
  };
}

/** The thread's unread conversation, if it has unread replies: its followed row's, else its parent's summary. */
function useUnreadThreadChannel(parentMessageId: string, threadChannelId: string | null): { channelId: string | null; count: number } {
  const followed = useThreadStore((s) => (threadChannelId ? s.followedThreads.find((row) => row.threadChannelId === threadChannelId)?.unreadCount ?? null : null));
  const summary = useThreadStore((s) => s.summaries[parentMessageId]?.unreadCount ?? 0);
  const count = followed ?? summary;
  return { channelId: threadChannelId && count > 0 ? threadChannelId : null, count };
}

/** One per tab, for its life: the thread's conversation (resolved here, never the side thread's slot), its surface, its focus. */
function ThreadTabProvider({ tab, children }: TabProviderProps<"thread">) {
  const { ref, visible, openSeq } = tab;
  // oxlint-disable-next-line react-doctor/no-event-handler -- TabState.visible is how the shell tells a module it is seen
  const [surface] = useState(() => createThreadTabSurface(visible));
  useLayoutEffect(() => {
    surface.setShown(visible);
  }, [surface, visible]);

  const summaryChannelId = useThreadStore((s) => s.summaries[ref.parentMessageId]?.threadChannelId ?? null);
  // Once known, the thread's conversation stays known: a later open whose ref doesn't name it (a click on its replies)
  // never resolves it again, so the panel isn't swapped for a loading look and keeps its draft and scroll.
  const [known, setKnown] = useState<string | null>(ref.threadChannelId ?? null);
  const resolved = useIndependentThreadChannel({
    enabled: true,
    parentChannelId: ref.channelId,
    parentMessageId: ref.parentMessageId,
    knownThreadChannelId: ref.threadChannelId ?? summaryChannelId ?? known,
  });
  const threadChannelId = resolved.resolvedThreadChannelId;
  if (threadChannelId && threadChannelId !== known) setKnown(threadChannelId);
  // Its channel no longer the person's (removed from a private channel): the one can't-open look, live, as a task's.
  useTabChannelAccessWatch(ref.channelId, visible, openSeq);
  const channelLost = useTabChannelLost(ref.channelId);

  // On screen it is read where the person sees it (visibleConversations), as the side thread and a task tab are.
  const shownState = useRef({ threadChannelId, visible });
  useLayoutEffect(() => {
    shownState.current = { threadChannelId, visible };
  });
  useLayoutEffect(() => registerShownTaskConversation({
    current: () => ({ taskId: null, parentChannelId: ref.channelId, threadChannelId: shownState.current.threadChannelId, visible: shownState.current.visible }),
    // A thread isn't deleted by a task's delete.
    onDeleted: () => {},
  }), [ref.channelId]);

  // On screen, what's new is read: when it comes into view, when it is opened again, when it turns unread.
  const unread = useUnreadThreadChannel(ref.parentMessageId, threadChannelId).channelId;
  useEffect(() => {
    if (!visible || !unread || isAutoReadHeld(unread)) return;
    useThreadStore.getState().clearThreadUnread(unread);
  }, [openSeq, unread, visible]);

  // The reply to land on, from the latest open; named by its openSeq so the same reply jumps again.
  const [focus, setFocus] = useState(() => ({ messageId: ref.focusedMessageId ?? null, seq: openSeq }));
  if (focus.seq !== openSeq) setFocus({ messageId: ref.focusedMessageId ?? null, seq: openSeq });
  const consumeFocus = useCallback(() => {
    setFocus((current) => (current.messageId === null ? current : { ...current, messageId: null }));
  }, []);

  const value = useMemo<ThreadTabValue>(() => ({
    threadChannelId,
    resolving: resolved.resolving,
    resolveError: resolved.resolveError,
    channelLost,
    focus,
    consumeFocus,
  }), [channelLost, consumeFocus, focus, resolved.resolveError, resolved.resolving, threadChannelId]);
  return (
    <ThreadTabContext value={value}>
      <TaskSurfaceContext value={surface}>{children}</TaskSurfaceContext>
    </ThreadTabContext>
  );
}

function useThreadTabUnavailable(): boolean {
  const { resolveError, channelLost } = useThreadTab();
  return resolveError?.unavailable === true || channelLost;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** "Thread" and the first line of the message it started from; the title it had once that message is deleted. */
function useThreadTabLabel(tab: TabState<"thread">): TabLabel {
  const { formatMessage } = useIntl();
  const { channelId, parentMessageId } = tab.ref;
  const parent = useMessageStore((s) => s.channelMessages[channelId]?.find((message) => message.id === parentMessageId) ?? null);
  const preview = useThreadStore((s) => s.followedThreads.find((row) => row.parentMessageId === parentMessageId)?.parentMessagePreview ?? null);
  const unavailable = useThreadTabUnavailable();
  // Delete for me (#proj-chat:#65): a thread whose root this person hid is titled by the muted line's words.
  const followedHidden = useThreadStore((s) => s.followedThreads.find((row) => row.parentMessageId === parentMessageId)?.hiddenForMe === true);
  const locallyHidden = useLocalMessageDeletes((state) => state.hiddenForMe[parentMessageId] === true);
  const hiddenForMe = parent?.hiddenForMe === true || followedHidden || locallyHidden;
  const live = hiddenForMe
    ? formatMessage({ id: "message.deleted.forMeOnly" })
    : parent && !isRetractedMessage(parent) ? threadOriginalFirstLine(parent, formatMessage) : preview ? oneLine(preview) || null : null;
  // The last line it had: a deleted message keeps its title.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- a latch (the last known line), not a copy of a prop
  const [kept, setKept] = useState<string | null>(live);
  if (live && live !== kept) setKept(live);
  const line = live ?? kept;
  const thread = formatMessage({ id: "message.threadPanel.thread" });
  return useMemo<TabLabel>(() => {
    if (unavailable) return { source: "object", icon: <ThreadIcon />, title: null };
    return line ? { source: "object", icon: <ThreadIcon />, prefix: thread, title: line } : { source: "object", icon: <ThreadIcon />, title: thread };
  }, [line, thread, unavailable]);
}

function useThreadTabNew(tab: TabState<"thread">): TabNew {
  const { threadChannelId } = useThreadTab();
  const { count } = useUnreadThreadChannel(tab.ref.parentMessageId, threadChannelId);
  return useMemo<TabNew>(() => (count > 0 ? { count } : null), [count]);
}

function useThreadTabAvailability(): TabAvailability {
  const { formatMessage } = useIntl();
  const unavailable = useThreadTabUnavailable();
  const look = useMemo<TabAvailability>(() => ({ state: "unavailable", message: formatMessage({ id: "workspace.tabs.threadUnavailable" }) }), [formatMessage]);
  return unavailable ? look : READY;
}

/** The thread as the thread column shows it, holding its own conversation (ThreadPanel `inTab`). */
function ThreadTabContent({ tab, closeTab }: TabContentProps<"thread">) {
  const { formatMessage } = useIntl();
  const { threadChannelId, resolving, focus, consumeFocus } = useThreadTab();
  const { channelId, parentMessageId } = tab.ref;
  const identity = useMemo(() => ({
    parentMessageId,
    parentChannelId: channelId,
    threadChannelId,
    focusedMessageId: focus.messageId,
    focusNonce: focus.seq,
    parentTaskId: null,
  }), [channelId, focus.messageId, focus.seq, parentMessageId, threadChannelId]);
  if (resolving) return <PanelLoading label={formatMessage({ id: "common.loadingLabel" })} testId="thread-tab-loading" />;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="thread-tab-body">
      <ThreadPanel inTab presentation="side" edge="inset" threadIdentity={identity} onFocusedMessageConsumed={consumeFocus} onClose={closeTab} />
    </div>
  );
}

/** The thread's module (workspace/tabModule.ts). Registered by the shell's list of modules, never at startup. */
export const threadTabModule: TabModule<"thread"> = {
  key: (ref: ThreadObjectRef) => ref.parentMessageId,
  useLabel: useThreadTabLabel,
  useNew: useThreadTabNew,
  useAvailability: useThreadTabAvailability,
  // The pane beside the conversation, as today; a tab where the person asked for one.
  placeOpen: (_ref, opts) => (opts.asTab ? { at: "tab" } : { at: "beside" }),
  Provider: ThreadTabProvider,
  Content: ThreadTabContent,
};

/** Register the thread's module (the shell's moduleList.ts calls it); returns the unregister. */
export function registerThreadTabModule(): () => void {
  return registerTabModule("thread", threadTabModule);
}
