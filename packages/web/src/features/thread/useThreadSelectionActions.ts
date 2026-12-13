import { useCallback, useEffect, useRef, useState } from "react";
import type { IntlShape } from "react-intl";
import { toast } from "@botiverse/raft-ui";
import type { Channel } from "../../store/channelStore";
import { useMessageStore } from "../../store/messageStore";
import type { Message } from "../../store/messageStore";
import { useSelectionStore } from "../../store/selectionStore";
import { useExitSelectionReturningFocus } from "../../components/message/selectModeHelpers";
import type { ForwardDelivery } from "../../components/message/ForwardComposerDialog";
import { gatherSelectedMessagesWithMeta, useSelectionShareHandlers } from "../../components/message/useSelectionShareHandlers";
import { formatCopyLinksToast, formatForwardSelectionBlockedMessage, getForwardableMessages } from "../../components/message/forwardSelectionUtils";
import { isRangeSelectableMessage } from "../../components/message/messageRangeSelection";
import { forwardToast } from "../../components/message/forwardToast";
import { buildMessagePermalink } from "../../hooks/useAppNavigate";
import { useCurrentDay } from "../../hooks/useCurrentDay";
import { useShortcutLayer } from "../../features/shortcuts/useShortcutLayer";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { isHTMLElementNode, useOwnerWindow } from "../../utils/ownerDocument";

const SELECTION_TOAST_OPTIONS = { icon: false, dismissible: false } as const;

/**
 * What a thread's select-all checkbox selects: its parent and every loaded
 * reply that can be forwarded (not system updates, action cards or forwarded
 * bundles) and is not retracted (isRangeSelectableMessage, what a range takes).
 */
export function threadSelectableIds(parent: Message | null, replies: readonly Message[]): string[] {
  return (parent ? [parent, ...replies] : replies).filter(isRangeSelectableMessage).map((message) => message.id);
}

/**
 * Whether the active selection belongs to this thread panel: a thread-mode
 * select anchored at its root message, or, in a task v2 conversation (no root
 * message), the channel-mode select its rows enter on the conversation's channel.
 */
export function isThreadSelectScopedHere(
  selection: { active: boolean; threadRootId: string | null; channelId: string | null },
  parentMessageId: string | null,
  threadChannelId: string | null,
): boolean {
  if (!selection.active) return false;
  if (parentMessageId) return selection.threadRootId === parentMessageId;
  return selection.threadRootId === null && threadChannelId !== null && selection.channelId === threadChannelId;
}

/**
 * Thread-mode select: the select-share handlers, the Escape paths of the
 * panel, the forward composer (a selection or one row) and Copy
 * Links. Scoped to this thread root, as ChatPanel's is to its channel.
 */
// oxlint-disable react-doctor/no-adjust-state-on-prop-change, react-doctor/no-derived-state, react-doctor/no-event-handler
export function useThreadSelectionActions({
  parentMessageId,
  parentChannelId,
  threadChannelId,
  messages,
  parentChannel,
  serverSlug,
  formatMessage,
  closeThread,
  onClose,
  disableEscapeClose = false,
}: {
  parentMessageId: string | null;
  parentChannelId: string | null;
  threadChannelId: string | null;
  messages: Message[];
  parentChannel: Channel | null;
  serverSlug: string | undefined;
  formatMessage: IntlShape["formatMessage"];
  closeThread: () => void;
  onClose: (() => void) | undefined;
  disableEscapeClose?: boolean;
}) {
  // Keep locale-bound formatMessage out of effect/handler deps (render + memos use
  // it directly); toasts/handlers read formatMessageRef.current.
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;

  // Selection / share state. The hook wraps capture / download / clipboard
  // plumbing so ChatPanel and ThreadPanel stay in lock-step. ThreadPanel
  // only renders the toolbar when select mode is anchored at *this* thread
  // root — channel-mode select stays scoped to ChatPanel. A task v2
  // conversation has no root message (parentMessageId null): its rows enter
  // a channel-mode select on the conversation's own channel (MessageItem's
  // Select Message), and that selection is this panel's.
  const selectModeActive = useSelectionStore((s) => s.isActive);
  const selectModeThreadRootId = useSelectionStore((s) => s.threadRootId);
  const selectModeChannel = useSelectionStore((s) => s.channelId);
  const threadSelectScopedHere = isThreadSelectScopedHere({
    active: selectModeActive,
    threadRootId: selectModeThreadRootId,
    channelId: selectModeChannel,
  }, parentMessageId, threadChannelId);
  const [forwardComposer, setForwardComposer] = useState<{
    messages: Message[];
    skippedCount: number;
    nestedForwardCount: number;
  } | null>(null);
  const threadParentMessageRef = useRef<Message | null>(null);
  // Stryker disable all: thread selection forward/copy wiring is covered by focused DOM behavior tests; defensive no-context guards are intentionally no-op.
  const showUnresolvedSelectionToast = useCallback((unresolvedCount: number) => {
    toast.info(
      formatMessageRef.current({ id: "message.chatPanel.unresolvedMessages" }, { count: unresolvedCount }),
      SELECTION_TOAST_OPTIONS,
    );
  }, []);
  // Stryker restore all
  const ownerWindow = useOwnerWindow();
  const panelRef = useRef<HTMLDivElement>(null);
  const exitSelectionReturningFocus = useExitSelectionReturningFocus(panelRef);
  // An exported picture's filename carries today's date (UTC), kept current while the thread stays open.
  const picFilename = `raft-thread-${useCurrentDay("UTC")}.png`;
  const {
    picCapturing,
    picCaptureProgress,
    cancelPicCapture,
    picPreview,
    setPicPreview,
    picError,
    setPicError,
    copiedMd,
    onSavePic,
    onCopyMd,
  } = useSelectionShareHandlers({
    threadReplyMessages: messages,
    threadParentMessageRef,
    captureScopeRef: panelRef,
    onUnresolvedSelection: showUnresolvedSelectionToast,
  });
  // Closing the thread or the panel unmounting should always exit a thread
  // select that was anchored here, otherwise the toolbar lingers in the
  // ChatPanel below. (ChatPanel only renders the toolbar in channel mode,
  // but other surfaces could observe stale state.)
  useEffect(() => {
    if (!parentMessageId) {
      // A task conversation: its select is a channel-mode one on its channel.
      if (!threadChannelId) return;
      const conversationChannelId = threadChannelId;
      return () => {
        const s = useSelectionStore.getState();
        if (s.threadRootId === null && s.channelId === conversationChannelId) s.exit();
      };
    }
    const anchorId = parentMessageId;
    return () => {
      const s = useSelectionStore.getState();
      if (s.threadRootId === anchorId) s.exit();
    };
  }, [parentMessageId, threadChannelId]);
  // ESC out of thread select.
  // A layer on the registry's stack while selecting here. Focus goes back into this thread (its reply composer, the
  // message the selection started on, or its replies), not to <body>; the share preview owns Esc while it is up.
  useShortcutLayer("selection", threadSelectScopedHere, {
    ignoreDefaultPrevented: true,
    onEscape: () => (picPreview ? false : void exitSelectionReturningFocus()),
  });

  // Esc with the focus in the panel (not in a field) closes the thread: a docked panel layer on the registry's stack,
  // so one Esc closes one thing, the innermost open: a menu or picker opened over the panel (they take no focus, so
  // their Esc is typed in the panel) or the channel's select mode, if opened after the thread, goes first. Capture
  // phase: Base UI's tooltip takes Escape at the document, and a focused control in the panel with a tooltip open
  // must still close the thread on its first Esc. Thread select and its share preview own Esc while they are up.
  useShortcutLayer("panel", !disableEscapeClose && !!parentMessageId, {
    phase: "capture",
    onEscape: (event) => {
      if (threadSelectScopedHere || picPreview) return false;
      const target = event.target;
      const isNodeInOwner = ownerWindow.Node ? target instanceof ownerWindow.Node : false;
      if (!isNodeInOwner && !(target instanceof Node)) return false;
      if (!panelRef.current?.contains(target as Node)) return false;
      const isInput = ownerWindow.HTMLInputElement ? target instanceof ownerWindow.HTMLInputElement : target instanceof HTMLInputElement;
      const isTextArea = ownerWindow.HTMLTextAreaElement ? target instanceof ownerWindow.HTMLTextAreaElement : target instanceof HTMLTextAreaElement;
      if (isInput || isTextArea || (isHTMLElementNode(target) && target.isContentEditable)) return false;
      // Keep Escape on the same host-aware path as the visible close button
      // instead of only clearing threadStore.
      (onClose ?? closeThread)();
    },
  });

  const gatherThreadSourceSelection = useCallback(() => {
    // Stryker disable next-line ConditionalExpression: the select toolbar only renders when scoped to a concrete thread channel; this is a stale-callback guard.
    if (!threadChannelId) return null;
    const { messages: selected, unresolvedCount } = gatherSelectedMessagesWithMeta({
      threadReplyMessages: messages,
      threadParentMessageRef,
    });
    if (unresolvedCount > 0) {
      showUnresolvedSelectionToast(unresolvedCount);
      return null;
    }
    return selected.filter((message) => {
      if (message.channelId === threadChannelId) return true;
      if (message.id === parentMessageId) {
        // Stryker disable next-line ConditionalExpression: message ids are globally unique; the channel check is defense-in-depth for stale mixed-channel state.
        return message.channelId === parentChannelId;
      }
      return false;
    });
  }, [messages, parentChannelId, parentMessageId, showUnresolvedSelectionToast, threadChannelId]);

  const openForwardComposer = useCallback(() => {
    const selectedThreadSources = gatherThreadSourceSelection();
    // Stryker disable next-line ConditionalExpression: null only comes from stale/no-channel or already-toasted unresolved selection paths.
    if (!selectedThreadSources) return;
    const {
      messages: forwardable,
      skippedCount,
      nestedForwardCount,
      actionCardCount,
      systemMessageCount,
    } = getForwardableMessages(selectedThreadSources);
    if (skippedCount > 0 || forwardable.length === 0) {
      forwardToast.info(formatForwardSelectionBlockedMessage(formatMessage, {
        forwardableCount: forwardable.length,
        nestedForwardCount,
        actionCardCount,
        systemMessageCount,
      }));
      return;
    }
    setForwardComposer({
      messages: forwardable,
      skippedCount: skippedCount + useSelectionStore.getState().selectedIds.size - selectedThreadSources.length,
      nestedForwardCount,
    });
  }, [formatMessage, gatherThreadSourceSelection]);

  // One message, straight from its row (task #35): same composer, no select mode.
  const forwardSingleMessage = useCallback((message: Message) => {
    const { messages: forwardable, nestedForwardCount } = getForwardableMessages([message]);
    if (forwardable.length === 0) return;
    setForwardComposer({ messages: forwardable, skippedCount: 0, nestedForwardCount });
  }, []);

  const copySelectedLinks = useCallback((): Promise<boolean> => {
    // Stryker disable next-line ConditionalExpression: this guard is a stale parent-channel resolution no-op; the visible behavior is no clipboard side effect.
    if (!parentChannel) return Promise.resolve(false);
    if (!serverSlug) return Promise.resolve(false);
    const { messages: selected, unresolvedCount } = gatherSelectedMessagesWithMeta({
      threadReplyMessages: messages,
      threadParentMessageRef,
    });
    if (unresolvedCount > 0) {
      showUnresolvedSelectionToast(unresolvedCount);
      return Promise.resolve(false);
    }
    const routeKind = parentChannel.type === "dm" ? "dm" : "channel";
    const links = selected.map((selectedMessage) =>
      buildMessagePermalink(serverSlug, parentChannel.id, selectedMessage.id, {
        routeKind,
        // A task conversation has no root message: its links name the task's
        // channel alone, as a row's Copy link does (MessageItem handleCopyLink).
        threadParentMessageId: selectedMessage.channelId === threadChannelId ? parentMessageId : null,
      })
    );
    return copyTextToClipboard(links.join("\n"), formatMessageRef.current).then(() => {
      toast.success(formatCopyLinksToast(links.length, formatMessageRef.current), SELECTION_TOAST_OPTIONS);
      return true;
    }).catch(() => {
      toast.error(formatMessageRef.current({ id: "message.chatPanel.clipboardBlocked" }), SELECTION_TOAST_OPTIONS);
      return false;
    });
  }, [messages, parentChannel, parentMessageId, serverSlug, showUnresolvedSelectionToast, threadChannelId]);
  // Stryker disable next-line StringLiteral: select-mode only renders while scoped to a known thread; this is a defensive child-prop fallback.
  const selectModeChannelId = threadChannelId ?? "";

  const handleClosePicPreview = useCallback(() => {
    cancelPicCapture();
    setPicPreview(null);
  }, [cancelPicCapture, setPicPreview]);
  const handleRetryPicCapture = useCallback(() => {
    setPicError(null);
    void onSavePic();
  }, [onSavePic, setPicError]);
  const handlePicPreviewSaved = useCallback(() => {
    setPicPreview(null);
    useSelectionStore.getState().exit();
  }, [setPicPreview]);
  const handleCloseForwardComposer = useCallback(() => setForwardComposer(null), []);
  const handleForwardComposerSent = useCallback((deliveries: ForwardDelivery[]) => {
    for (const delivery of deliveries) useMessageStore.getState().addMessage(delivery.message);
    useSelectionStore.getState().exit();
  }, []);

  return {
    threadSelectScopedHere,
    forwardComposer,
    threadParentMessageRef,
    panelRef,
    picCapturing,
    picCaptureProgress,
    cancelPicCapture,
    picPreview,
    picFilename,
    picError,
    setPicError,
    copiedMd,
    onSavePic,
    onCopyMd,
    openForwardComposer,
    forwardSingleMessage,
    copySelectedLinks,
    selectModeChannelId,
    handleClosePicPreview,
    handleRetryPicCapture,
    handlePicPreviewSaved,
    handleCloseForwardComposer,
    handleForwardComposerSent,
  };
}
// oxlint-enable react-doctor/no-adjust-state-on-prop-change, react-doctor/no-derived-state, react-doctor/no-event-handler
