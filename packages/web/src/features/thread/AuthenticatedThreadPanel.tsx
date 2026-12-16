import { deferredDialog } from "../../boot/deferredUi";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { ThreadPanelContent, ThreadPanelRoot } from "@botiverse/raft-ui";
import { useRowHeadOnly } from "../../components/layout/rowPlanStore";
import { useThreadStore } from "../../store/threadStore";
import { useAgentStore } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import { useLoungeTitle } from "../../components/agent/agentLounge";
import { useMessageStore } from "../../store/messageStore";
import { isOptimisticRow } from "../../store/failedSendRows";
import { coerceWireMessageSeqs } from "../../store/wireMessageSeq";
import type { Message } from "../../store/messageStore";
import { useServerStore } from "../../store/serverStore";
import { useAuthStore } from "../../store/authStore";
import { useTaskMetadataForMessage } from "../../store/taskStore";
import { useChannelRoom } from "../../hooks/useChannelRoom";
import { useHiddenHistory } from "../../store/hiddenHistoryStore";
import { useThreadUnreadHoldRelease } from "../../components/message/threadUnreadHold";
import { useToastViewportFloor } from "../../components/toastViewportBottom";
import { SelectShareLightbox } from "../../components/message/DeferredSelectShareLightbox";
import { useSelectShareErrorToast } from "../../components/message/useSelectShareErrorToast";
import { useLocation, useNavigate } from "react-router-dom";
import { usePaywallUpgrade } from "../../hooks/usePaywallUpgrade";
import { useThreadHeaderTitle } from "./useThreadHeaderTitle";
import { VisibleMessageTranslations, useVisibleMessageWindowStore } from "../../components/message/VisibleMessageTranslations";
import { EMPTY_MESSAGES } from "./threadMessages";
import { threadSelectableIds, useThreadSelectionActions } from "./useThreadSelectionActions";
import { useThreadParentChannel } from "./useThreadParentChannel";
import { useThreadMentionMaps } from "./useThreadMentionMaps";
import { useThreadPanelBack } from "./useThreadPanelBack";
import { useThreadTimeline } from "./useThreadTimeline";
import { useThreadParent } from "./useThreadParent";
import { useThreadFocus } from "./useThreadFocus";
import { useOutlineFocus, useThreadOutlineRail } from "./useThreadOutlineRail";
import { useThreadSearch } from "./useThreadSearch";
import { useThreadTimelineRows } from "./useThreadTimelineRows";
import { ThreadPanelResolvingShell } from "./ThreadPanelResolvingShell";
import { ThreadPanelHeader } from "./ThreadPanelHeader";
import type { ThreadOriginalPull } from "./ThreadPanelHeader";
import { useThreadOriginalPanel } from "./useThreadOriginalPanel";
import { useThreadTaskSummary } from "./threadTaskSummary";
import { ThreadSearchBar } from "./ThreadSearchBar";
import { ThreadPanelReplies } from "./ThreadPanelReplies";
import type { WorkerConversationTarget } from "../../components/message/conversationWorkerState";
import { MessageSelectIntentProvider } from "../../components/message/MessageSelectIntentProvider";
import { QuotedMessageLocalJumpContext, useThreadLocalQuoteJump } from "../../components/message/useJumpToQuotedMessage";
import { ThreadPanelComposer } from "./ThreadPanelComposer";
import { useOwnerDocument } from "../../utils/ownerDocument";
import { useObjectWindow } from "../objectWindows";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useIndependentThreadChannel } from "./useIndependentThreadChannel";
import { useTaskSurface, useTaskSurfaceAnchor } from "./taskSurface";
import type { ThreadPanelProps } from "./threadPanelTypes";

/** A stable empty Lounge list for a store state written without the slice. */
const NO_LOUNGES: Channel[] = [];
const ForwardComposerDialog = deferredDialog(() => import("../../components/message/ForwardComposerDialog"));

// ThreadPanel renders the thread *content surface*: header + parent message
// pinned + replies timeline + composer. It is presentation-agnostic about the
// column container — sizing/border/positioning/resize are owned by the host
// (chat-side col-4 wrapper, modal wrapper, mobile-modal wrapper, /search
// col-3 mount). Per stdrc 2026-05-28 #proj-uiux:c2313b1d msg=138867ba: page
// object lives in a column container; the same ThreadPanel renders identically
// in every host, with small surface-intrinsic differences (X close
// visibility, back-chevron breakpoint) flowing through props.
// Explicit thread identity makes the original stateful surface reusable across independently mounted hosts.
// oxlint-disable react-doctor/no-adjust-state-on-prop-change, react-doctor/no-derived-state, react-doctor/no-event-handler
export function AuthenticatedThreadPanel({
  allowExpand = false,
  presentation = "side",
  edge = "attached",
  onClose,
  inWindow,
  inTab = false,
  threadIdentity,
  onFocusedMessageConsumed,
  onOpenProfile,
  // Stryker disable all: host defaults are exercised by browser smoke.
  showComposer = true,
  readOnlyComposerNotice,
  overlayComposer = false,
  mobilePage = false,
  composerAutoFocus = true,
  hideHeader = false,
  hideParentMessage = false,
  parentSlot,
  emptyState,
  searchCommandRef,
  startCommandRef,
  backCommandRef,
  headerLeading,
  headerDrag,
  // Stryker restore all
}: Omit<ThreadPanelProps, "readOnlyData">) {
  // A toast sits above this panel's footer: the composer or the bar in its place (toastViewportBottom.ts).
  const toastFloorRef = useToastViewportFloor();
  const ownerDocument = useOwnerDocument();
  // One host node for `parentSlot` in this window's document; see ParentSlotMount.
  const parentSlotHost = useMemo(() => {
    const host = ownerDocument.createElement("div");
    host.style.display = "contents";
    return host;
  }, [ownerDocument]);
  const { formatMessage } = useIntl();
  // Stryker disable all: explicit identity projection is contract-pinned and browser-smoke verified.
  const storeParentMessageId = useThreadStore((s) => s.openParentMessageId);
  const storeThreadChannelId = useThreadStore((s) => s.openThreadChannelId);
  const storeParentChannelId = useThreadStore((s) => s.openParentChannelId);
  const storeFocusedMessageId = useThreadStore((s) => s.focusedMessageId);
  const storeFocusNonce = useThreadStore((s) => s.focusNonce);
  const parentMessageId = threadIdentity?.parentMessageId ?? storeParentMessageId;
  const parentChannelId = threadIdentity?.parentChannelId ?? storeParentChannelId;
  const parentTaskId = threadIdentity?.parentTaskId ?? null;
  // The task surface this panel is shown in (the task dialog's slot unless one provides its own; taskSurface.ts).
  const taskSurface = useTaskSurface();
  const taskModalSlot = useTaskSurfaceAnchor();
  const isObjectWindow = useObjectWindow() !== null;
  const isTaskModalSurface = !isObjectWindow && presentation !== "side" && taskModalSlot !== null && threadIdentity !== undefined;
  const isIndependentThreadSurface = (isObjectWindow || inTab) && threadIdentity !== undefined && parentTaskId === null;
  const threadSummaries = useThreadStore((s) => s.summaries);
  const summaryThreadChannelId = parentMessageId ? (threadSummaries[parentMessageId]?.threadChannelId ?? null) : null;
  const independentThread = useIndependentThreadChannel({
    enabled: isIndependentThreadSurface,
    parentChannelId,
    parentMessageId,
    knownThreadChannelId: threadIdentity?.threadChannelId ?? summaryThreadChannelId,
  });
  const threadChannelId = isIndependentThreadSurface
    ? independentThread.resolvedThreadChannelId
    : (threadIdentity ? threadIdentity.threadChannelId : storeThreadChannelId);
  const { focusedMessageId, focusNonce, jumpToReply, clearOutlineFocus } = useOutlineFocus(threadChannelId, threadIdentity ? { messageId: threadIdentity.focusedMessageId ?? null, nonce: threadIdentity.focusNonce ?? 0 } : { messageId: storeFocusedMessageId, nonce: storeFocusNonce });
  useThreadUnreadHoldRelease(threadChannelId);
  const openThread = useMemo(() => ({ threadChannelId, parentMessageId }), [threadChannelId, parentMessageId]);
  const conversationKey = parentMessageId ?? (parentTaskId ? `task:${parentTaskId}` : null);
  const typingChannelId = parentTaskId ? threadChannelId : parentChannelId;
  // Worker v1: the conversation as the server names its Worker state: a task conversation by its channel and
  // task, a thread by its parent channel and root message.
  const workerConversation = useMemo<WorkerConversationTarget | null>(() => (
    parentTaskId
      ? (threadChannelId ? { channelId: threadChannelId, taskId: parentTaskId } : null)
      : (parentChannelId && parentMessageId ? { channelId: parentChannelId, parentMessageId } : null)
  ), [parentChannelId, parentMessageId, parentTaskId, threadChannelId]);
  const showHeader = !hideHeader;
  // Stryker restore all
  const followedThreads = useThreadStore((s) => s.followedThreads);
  const realtimeParentTaskUpdate = useTaskMetadataForMessage(parentMessageId);
  const closeThread = useThreadStore((s) => s.closeThread);
  const storeOpenThreadError = useThreadStore((s) => s.openThreadError);
  const storeOpenThreadLoading = useThreadStore((s) => s.openThreadLoading);
  const openThreadError = isTaskModalSurface ? taskModalSlot.error : isIndependentThreadSurface ? independentThread.resolveError : storeOpenThreadError;
  const openThreadLoading = isTaskModalSurface ? taskModalSlot.loading : isIndependentThreadSurface ? independentThread.resolving : storeOpenThreadLoading;
  const retryOpenThreadFromStore = useThreadStore((s) => s.retryOpenThread);
  const retryOpenThread = useCallback(async () => {
    if (isTaskModalSurface) { await taskSurface.retry(); return; }
    if (isIndependentThreadSurface) { independentThread.retryResolve(); return; }
    await retryOpenThreadFromStore();
  }, [independentThread, isIndependentThreadSurface, isTaskModalSurface, retryOpenThreadFromStore, taskSurface]);
  const ensureOpenThreadChannel = useThreadStore((s) => s.ensureOpenThreadChannel);
  const ensureThreadChannelForParent = useThreadStore((s) => s.ensureThreadChannelForParent);
  const ensureSurfaceThreadChannel = useCallback(() => {
    if (isTaskModalSurface) return taskSurface.ensureConversationChannel();
    if (isIndependentThreadSurface && parentChannelId && parentMessageId) {
      return ensureThreadChannelForParent(parentChannelId, parentMessageId);
    }
    return ensureOpenThreadChannel();
  }, [ensureOpenThreadChannel, ensureThreadChannelForParent, isIndependentThreadSurface, isTaskModalSurface, parentChannelId, parentMessageId, taskSurface]);
  const clearFocusedMessage = useThreadStore((s) => s.clearFocusedMessage);
  const consumeFocusedMessage = useCallback(() => {
    clearOutlineFocus();
    if (isTaskModalSurface) taskSurface.clearFocusedMessage();
    else if (!isIndependentThreadSurface) clearFocusedMessage();
    onFocusedMessageConsumed?.();
  }, [clearFocusedMessage, clearOutlineFocus, isIndependentThreadSurface, isTaskModalSurface, onFocusedMessageConsumed, taskSurface]);
  const threadBucket = useMessageStore((s) =>
    threadChannelId ? (s.channelMessages[threadChannelId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  );
  const parentChannelBucket = useMessageStore((s) =>
    parentChannelId ? (s.channelMessages[parentChannelId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  );
  const currentUser = useAuthStore((s) => s.user);

  const agents = useAgentStore((s) => s.agents);
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels ?? NO_LOUNGES);
  const joinChannel = useChannelStore((s) => s.joinChannel);
  const joiningParentChannel = useChannelStore((s) => parentChannelId !== undefined && parentChannelId !== null && s.joiningChannelIds[parentChannelId] === true);
  const currentServer = useServerStore((s) => s.current);
  const serverSlug = currentServer?.slug;
  // A thread in an agent's Lounge is named after the Lounge ("{Name}'s Lounge"), as its channel is.
  const parentLoungeRow = useMemo(
    () => (parentChannelId ? loungeChannels.find((c) => c.id === parentChannelId) ?? null : null),
    [loungeChannels, parentChannelId],
  );
  const parentLoungeTitle = useLoungeTitle(parentLoungeRow?.loungeAgentId) ?? undefined;
  const {
    parentRouteKind,
    parentChannel,
    threadSourceChannel,
    parentJointFeatureLocked,
    parentDmAgent,
    parentDmAppBotRemoved,
    isGuest,
    showForwardAction,
    forwardState,
    threadSourceLabel,
    parentJoined,
    parentLoungeReadOnly,
    canReactToThread: parentAllowsReactions,
  } = useThreadParentChannel({ parentChannelId, threadChannelId, channels, dmChannels, loungeChannels, agents, currentServer, formatMessage, loungeTitle: parentLoungeTitle });
  // A read-only conversation (readOnlyComposerNotice) takes no reactions either.
  const canReactToThread = parentAllowsReactions && !readOnlyComposerNotice;

  // A thread opened where its parent was never loaded this session (Activity,
  // Search, Drafts: no channel route ran MainLayout's ensureChannel) would not
  // know its parent, and so not whether you may reply: an agent's Lounge is
  // listed nowhere until opened. Load the parent once (the store puts a Lounge
  // in its own slice).
  const ensureChannel = useChannelStore((s) => s.ensureChannel);
  const parentKnown = parentChannel !== null;
  useEffect(() => {
    if (!parentChannelId || parentKnown) return;
    void ensureChannel(parentChannelId);
  }, [ensureChannel, parentChannelId, parentKnown]);

  // ThreadPanel keeps its replies in local state (NOT messageStore.channelMessages),
  // so we declare `messages` here BEFORE the share-handlers hook can read it.
  // huxijin 2026-05-02 #proj-mobile a8748fc2: select-share in thread was
  // dropping all children because messageStore doesn't bucket replies for
  // the thread channel — ThreadPanel keeps them in local state and now
  // feeds them into useSelectionShareHandlers via the threadReplyMessages opt.
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const {
    threadSelectScopedHere,
    forwardComposer,
    threadParentMessageRef,
    panelRef,
    picCapturing,
    picCaptureProgress,
    cancelPicCapture,
    picPreview, picFilename,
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
  } = useThreadSelectionActions({ parentMessageId, parentChannelId, threadChannelId, messages, parentChannel, serverSlug, formatMessage, closeThread, onClose, disableEscapeClose: Boolean(inWindow) || inTab });

  const { mentionMap, agentById, memberById, externalById } = useThreadMentionMaps({ parentChannelId, threadChannelId, agents });
  const routeNavigate = useNavigate();
  const location = useLocation();

  const coerceThreadIngress = useCallback((
    incoming: readonly Message[],
  ): Message[] => [...coerceWireMessageSeqs(incoming)], []);
  const paywallUpgrade = usePaywallUpgrade();
  const openJointUpgrade = useCallback(() => paywallUpgrade("external_channel_frozen", "channel_banner"), [paywallUpgrade]);

  // The parent channel's room, for a reader who is not in it by membership.
  useChannelRoom(parentChannelId);

  const { handleClose, mobileBackHandler } = useThreadPanelBack({ serverSlug, parentChannelId, parentRouteKind, location, presentation, onClose, closeThread });
  const foldedByExpand = useRowHeadOnly("thread") && !isObjectWindow && !inTab;

  // Visible replies feed translation through a store read by
  // <VisibleMessageTranslations>, so scrolling never re-renders this panel.
  const translationWindow = useVisibleMessageWindowStore();

  // Column-layout (width / resize / desktop-or-overlay) is owned by the host
  // wrapper (SideThreadColumn / ModalThreadColumn / MobileModalThreadColumn /
  // direct mount in /search col-3). ThreadPanel itself renders as a plain
  // `flex h-full min-h-0 w-full flex-col` so each host fills it as the host
  // sees fit.
  //
  // `isDesktop` (lg breakpoint) stays here only to decide View-in-channel
  // navigation semantics (mobile = route push, desktop = in-place nav). It
  // is content-behavior, not column-layout.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const resolveRegionRef = useRef<HTMLDivElement>(null);
  const {
    resolvedFocus,
    loading,
    repliesLoadFailed,
    replyRegionRef,
    repliesLoadingSince,
    loadingOlder,
    loadingNewer,
    olderPages,
    hasMore,
    hasNewer,
    historyLimited,
    focusTargetMissing,
    showsHiddenTarget,
    newMessageCount,
    atBottom,
    timelineRef,
    setHasMore,
    setHasNewer,
    setHistoryLimited,
    setLoadingOlder,
    setLoadingNewer,
    setSearchContextAutoLoadBlockKey,
    isCurrentThread,
    loadLatestThreadMessages,
    loadOlderPage,
    jumpToThreadStart,
    handleAtBottomStateChange,
    scrollToBottom,
    handleBackToBottom,
    handleWillSend,
    threadSource,
    handleRetryRepliesLoad,
  } = useThreadTimeline({ threadChannelId, explicitThreadChannelId: isIndependentThreadSurface ? threadChannelId : undefined, resolving: isIndependentThreadSurface ? openThreadLoading : undefined, resolveFailed: isIndependentThreadSurface ? openThreadError !== null : undefined, parentChannelId, parentMessageId, parentTaskId, focusedMessageId, isTaskModalSurface, threadBucket, messages, setMessages, coerceThreadIngress, consumeFocusedMessage, formatMessage });
  const outlineRail = useThreadOutlineRail(jumpToReply, jumpToThreadStart, { parentChannelId, parentMessageId, parentRouteKind, parentTaskId, serverSlug });
  const handleLocalThreadQuoteJump = useThreadLocalQuoteJump(parentMessageId, messages, outlineRail.onJump);

  const {
    parentMessage,
    parentHistoryGlimpse,
    parentUnavailable,
    displayedParentMessageWithThreadId,
    displayedParentTask,
    displayedParentThreadSummary,
    parentSourceTasks,
  } = useThreadParent({
    parentMessageId, parentChannelId, threadChannelId, hideParentMessage, parentChannelBucket, followedThreads, threadSummaries,
    agentById, memberById, currentUser, realtimeParentTaskUpdate, coerceThreadIngress, messages,
  });
  threadParentMessageRef.current = displayedParentMessageWithThreadId;
  // What select-all takes is what the panel shows: no parent where it is
  // hidden (the task dialog shows it above the thread).
  const selectableIds = useMemo(
    () => threadSelectableIds(hideParentMessage ? null : displayedParentMessageWithThreadId, messages),
    [displayedParentMessageWithThreadId, hideParentMessage, messages],
  );
  // Every reply is loaded: none older, none newer, none behind the plan's limit.
  const selectableComplete = !hasMore && !hasNewer && !historyLimited;
  const translationLeadingMessage = parentMessage && !hideParentMessage ? parentMessage : null;
  const hiddenThreadHistory = useHiddenHistory(threadChannelId);

  const { effectiveFocusId, focusedMessageLoaded, locatedReplyId } = useThreadFocus({ focusedMessageId, resolvedFocus, messages, focusNonce, timelineRef, consumeFocusedMessage });

  // Upgraded while this thread was cut (server:plan-updated): page back past
  // the old window (or load the replies at all); the answer drops the paywall.
  // Once per thread and plan: a failed request or an answer that is still cut
  // (the plan written in two steps) must not ask again in a loop.
  const historyPlan = useServerStore((s) => s.billing?.plan || s.current?.plan);
  const historyReopenedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!historyPlan || historyPlan === "free" || !historyLimited || !threadChannelId) return;
    const key = `${threadChannelId}:${historyPlan}`;
    if (historyReopenedForRef.current === key) return;
    historyReopenedForRef.current = key;
    if (messages.length > 0) {
      olderPages.reset();
      void loadOlderPage(true);
    }
    else void loadLatestThreadMessages(threadChannelId).catch(() => undefined);
  }, [historyLimited, historyPlan, loadLatestThreadMessages, loadOlderPage, messages.length, olderPages, threadChannelId]);

  const handleThreadChannelResolved = useCallback((resolvedThreadChannelId: string, outcome?: { sent: boolean }) => {
    if (!parentMessageId) {
      // Task v2: the first send created the task's conversation; bind the
      // dialog to it so the panel loads and the composer posts there.
      if (parentTaskId) taskSurface.bindConversationChannel(parentTaskId, resolvedThreadChannelId);
      return;
    }
    const existing = useThreadStore.getState().summaries[parentMessageId];
    useThreadStore.getState().updateSummary(parentMessageId, {
      threadChannelId: resolvedThreadChannelId,
      // Replies on the server: a failed first send (sent: false) is not one, nor is a row still being sent.
      replyCount: Math.max(existing?.replyCount ?? 0, messagesRef.current.filter((message) => !isOptimisticRow(message)).length + (outcome?.sent === false ? 0 : 1)),
      lastReplyAt: existing?.lastReplyAt ?? null,
      participantIds: existing?.participantIds ?? [],
      unreadCount: existing?.unreadCount ?? 0,
      firstUnreadMessageId: existing?.firstUnreadMessageId ?? null,
      ...(existing?.latestReplies ? { latestReplies: existing.latestReplies } : {}),
    });
    // task #750: on a task surface the durable accept also binds the
    // surface's anchor, so the panel's identity (and composer) rebinds to the
    // real channel (anchor-checked: taskSurface.ts).
    if (isTaskModalSurface) {
      taskSurface.bindThreadChannel({ parentMessageId, serverSlug: taskModalSlot?.serverSlug ?? null }, resolvedThreadChannelId);
    }
  }, [parentMessageId, parentTaskId, isTaskModalSurface, taskModalSlot?.serverSlug, taskSurface]);

  const {
    threadSearchInputRef,
    setThreadSearchState,
    threadSearchOpen,
    threadSearchQuery,
    threadSearchLoading,
    threadSearchMatches,
    threadSearchActiveIndex,
    activeThreadSearchMessageId,
    closeThreadSearch,
    goToThreadSearchMatch,
    handleOpenThreadSearch,
    markThreadSearchScopeActive,
    handlePrevThreadSearchMatch,
    handleNextThreadSearchMatch,
  } = useThreadSearch({
    threadChannelId, conversationKey, messages, hasMore, hasNewer, isCurrentThread, coerceThreadIngress, displayedParentMessageWithThreadId, picPreview, panelRef,
    messagesRef, timelineRef,
    replySetters: { setMessages, setHasMore, setHasNewer, setHistoryLimited, setLoadingOlder, setLoadingNewer, setSearchContextAutoLoadBlockKey },
    replyFocus: { messageId: effectiveFocusId, nonce: focusNonce, loaded: focusedMessageLoaded, ready: !loading && !focusTargetMissing && messages.length > 0 },
  });

  const handleJoinParentChannel = useCallback(() => {
    if (!parentChannelId) return;
    void joinChannel(parentChannelId, "thread_panel");
  }, [joinChannel, parentChannelId]);

  const {
    threadPaywallScope,
    threadFoldedMessageIds,
    getPreviewSenderAgent,
    getPreviewSenderMember,
    threadMentionComposerChannelId,
    parentReactionParentScopeKey,
    renderThreadItem,
    threadLeadingRows,
    renderThreadLeadingRow,
    selectModeListEnd,
    threadFooter,
  } = useThreadTimelineRows({
    messages, formatMessage, agentById, memberById, currentUser, currentServer, threadChannelId, conversationKey, parentChannelId, parentMessageId, parentRouteKind,
    hasMore, hasNewer, historyLimited, loadingOlder, loadingNewer, showsHiddenTarget, activeThreadSearchMessageId, threadSearchQuery,
    canReactToThread, channels, externalById, mentionMap, locatedReplyId: outlineRail.locatedParentId ?? locatedReplyId, onOpenProfile, parentSlot, parentSlotHost,
    displayedParentMessageWithThreadId, displayedParentTask, parentSourceTasks, displayedParentThreadSummary,
    showComposer, typingChannelId, workerConversation, threadSelectScopedHere,
  });

  // Memoized JSX handlers (react-perf): declared above the early returns so
  // hook order stays stable regardless of loading/error branches below.
  const handleRetryOpenThread = useCallback(() => { void retryOpenThread(); }, [retryOpenThread]);
  const handleRetryOpenThreadFocused = useCallback(() => {
    resolveRegionRef.current?.focus({ preventScroll: true });
    handleRetryOpenThread();
  }, [handleRetryOpenThread]);
  useSelectShareErrorToast({ picError, setPicError, onRetry: handleRetryPicCapture });
  // The head's title names the message the thread started from once it scrolls out of view (#proj-chat:#31 v3);
  // its place name and View in channel locate that message in its conversation.
  const { headerOriginal, parentOutOfView, handleOpenParentChannelAction, originalSender } = useThreadHeaderTitle({
    parentMessage: displayedParentMessageWithThreadId, parentHistoryGlimpse, parentUnavailable, hideParentMessage, showHeader, conversationKey, replyRegionRef,
    agentById, memberById, currentUser, formatMessage, isDesktop, presentation, pathname: location.pathname,
    parentChannelId, parentMessageId, parentRouteKind, serverSlug, navigate: routeNavigate,
  });
  // The title pulls the message down with its tasks once it names it (#triage:#659). Closed when the message is back
  // in view, in another thread, and when the reader starts scrolling the replies.
  const [originalPanelOpen, setOriginalPanelOpen] = useThreadOriginalPanel(conversationKey, parentOutOfView, replyRegionRef);
  const threadTaskSummary = useThreadTaskSummary(parentSourceTasks, currentUser?.id);
  const originalPull = useMemo<ThreadOriginalPull | null>(() => (displayedParentMessageWithThreadId && originalSender ? {
    message: displayedParentMessageWithThreadId,
    sender: originalSender,
    tasks: parentSourceTasks,
    summary: threadTaskSummary,
    open: originalPanelOpen,
    onOpenChange: setOriginalPanelOpen,
  } : null), [displayedParentMessageWithThreadId, originalPanelOpen, originalSender, parentSourceTasks, setOriginalPanelOpen, threadTaskSummary]);
  // A host-drawn header's More menu (the task dialog) runs the same command.
  useEffect(() => {
    if (!searchCommandRef) return;
    searchCommandRef.current = handleOpenThreadSearch;
    return () => {
      if (searchCommandRef.current === handleOpenThreadSearch) searchCommandRef.current = null;
    };
  }, [handleOpenThreadSearch, searchCommandRef]);
  // A task surface with its own Escape (a task tab) closes the open in-task search with it (taskSurface.ts).
  const registerSurfaceEscape = isTaskModalSurface ? taskSurface.registerEscape : undefined;
  useEffect(() => (threadSearchOpen && registerSurfaceEscape ? registerSurfaceEscape(() => {
    closeThreadSearch();
    return true;
  }) : undefined), [closeThreadSearch, registerSurfaceEscape, threadSearchOpen]);
  // A host-drawn pull-down's Back to the top (the task dialog) scrolls to where the title's tap does.
  useEffect(() => {
    if (!startCommandRef) return;
    const command = () => void jumpToThreadStart();
    startCommandRef.current = command;
    return () => {
      if (startCommandRef.current === command) startCommandRef.current = null;
    };
  }, [jumpToThreadStart, startCommandRef]);
  // A host-drawn Back (task v2's covering column with tabs) does what the head's Back does.
  useEffect(() => {
    if (!backCommandRef) return;
    backCommandRef.current = mobileBackHandler;
    return () => {
      if (backCommandRef.current === mobileBackHandler) backCommandRef.current = null;
    };
  }, [backCommandRef, mobileBackHandler]);

  const threadContentLayerClassName = mobilePage
    ? "relative z-base min-h-0 flex-1 overflow-hidden"
    : "relative z-base min-h-0 flex-1 overflow-hidden";
  // Restored from 4afe5677e (lost in the #7347 revert merge, e8765efaf): the
  // chrome layer the header/composer sit in, above the z-base content layer.
  const threadChromeLayerClassName = "relative z-chrome shrink-0";

  if (!conversationKey) return null;
  const showBottomButton = hasNewer || !atBottom || newMessageCount > 0;
  const handleBottomButton = hasNewer ? handleBackToBottom : scrollToBottom;
  // Outer always fills its host's flex column. Column-layout (border/width/
  // resize/positioning/z-stack) lives on the host wrapper; ThreadPanel only
  // owns the surface content per stdrc msg=138867ba.
  // iPad Safari can keep the momentum scroller's composited hit-test layer
  // above adjacent flex siblings after history scroll; keep thread chrome in
  // explicit stack layers so back/input remain reachable.
  const panelClassName = "isolate flex h-full min-h-0 w-full flex-col bg-layer-canvas";
  // Inside the task sheet the modal frame (or the screen edge) already bounds
  // the panel, so the root's attached left edge would sit right beside the
  // frame's and read as a doubled line (task #741). Only the side column uses
  // that edge as its divider.
  const panelEdgeClassName = presentation === "modal" || presentation === "mobile-modal" || edge === "inset" ? " border-l-0" : "";
  // X close button visibility, per stdrc 2026-05-21 #proj-task:287f18ce
  // msg=804c045d: "它作为弹窗就需要叉；如果它是直接覆盖整个页面，就是返回."
  //   modal        — X (centered card with backdrop, X is the dialog close)
  //   mobile-modal — NO X (full-screen overlay, back chevron handles close)
  //   side         — X on desktop (lg+) only; mobile uses back chevron
  const closeButtonClassName = presentation === "modal" || isObjectWindow
    ? "flex"
    : "hidden lg:flex";

  // Show a loading shell while threadChannelId is being fetched (first-open
  // case). If resolution actually failed for *this* parent (e.g. the permalink
  // was opened mid private→public conversion, or any transient error), show an
  // actionable error + Retry instead of an unbounded spinner — see
  // threadStore.openThreadError (#engineering task #417).
  if (!threadChannelId) {
    // Stryker disable all: pre-existing retry-state matching is outside the workspace mutation corpus.
    const resolveFailed =
      !!openThreadError &&
      openThreadError.parentChannelId === parentChannelId &&
      openThreadError.parentMessageId === parentMessageId;
    // Stryker restore all
    if (resolveFailed || openThreadLoading) return (
      <ThreadPanelResolvingShell
        panelClassName={panelClassName}
        showHeader={showHeader && !inTab}
        mobileBackHandler={mobileBackHandler}
        handleClose={handleClose}
        closeButtonClassName={closeButtonClassName}
        resolveRegionRef={resolveRegionRef}
        resolveFailed={resolveFailed}
        handleRetryOpenThreadFocused={handleRetryOpenThreadFocused}
        openThreadError={openThreadError}
        currentServer={currentServer}
        repliesLoadingSince={repliesLoadingSince}
        inWindow={inWindow}
      />
    );
  }
  // Stryker disable all: select-share lightbox rendering predates this forward
  // change and is covered by share-lightbox behavior outside the forward mutation
  // corpus.
  const selectShareLightbox = picPreview ? (
    <SelectShareLightbox
      images={picPreview}
      filename={picFilename}
      onClose={handleClosePicPreview}
      onSaved={handlePicPreviewSaved}
    />
  ) : null;
  // Stryker restore all

  return (
    <ThreadPanelRoot
      ref={panelRef}
      className={panelClassName + panelEdgeClassName}
      data-shortcut-scope="thread"
      onPointerDownCapture={markThreadSearchScopeActive}
      onFocusCapture={markThreadSearchScopeActive}
    >
      <VisibleMessageTranslations store={translationWindow} messages={messages} leading={translationLeadingMessage} />
      {/* Stryker disable all: header ownership is browser-smoke verified. */}
      {showHeader && <ThreadPanelHeader
        headerLeading={headerLeading}
        headerDrag={headerDrag}
        presentation={presentation}
        mobileBackHandler={mobileBackHandler}
        handleClose={handleClose}
        closeButtonClassName={closeButtonClassName}
        jumpToThreadStart={jumpToThreadStart}
        parentChannelId={parentChannelId}
        parentMessageId={parentMessageId}
        threadChannelId={threadChannelId}
        parentChannel={parentChannel}
        parentLoungeTitle={parentLoungeTitle}
        messages={messages}
        historyLimited={historyLimited}
        hiddenThreadHistory={hiddenThreadHistory}
        displayedParentThreadSummary={displayedParentThreadSummary}
        loading={loading}
        repliesLoadFailed={repliesLoadFailed}
        handleOpenParentChannelAction={handleOpenParentChannelAction}
        handleOpenThreadSearch={handleOpenThreadSearch}
        original={headerOriginal}
        originalOutOfView={parentOutOfView}
        allowExpand={allowExpand}
        focusedMessageId={focusedMessageId}
        inWindow={inWindow}
        inTab={inTab}
        originalPull={originalPull}
      />}
      {/* Folded to its head by a region expanded in its column (#189 rule 5), its content stays laid out out of sight
          (index.css `data-thread-collapsed="expand"`), and out of reach: inert, whenever it mounts. */}
      <ThreadPanelContent inert={(presentation === "side" && foldedByExpand) || undefined}>
      {/* Stryker restore all */}
      {threadSearchOpen && (
        <ThreadSearchBar
          threadChromeLayerClassName={threadChromeLayerClassName}
          threadSearchInputRef={threadSearchInputRef}
          threadSearchQuery={threadSearchQuery}
          setThreadSearchState={setThreadSearchState}
          threadChannelId={threadChannelId}
          parentTaskId={parentTaskId}
          threadSearchLoading={threadSearchLoading}
          threadSearchMatches={threadSearchMatches}
          threadSearchActiveIndex={threadSearchActiveIndex}
          closeThreadSearch={closeThreadSearch}
          goToThreadSearchMatch={goToThreadSearchMatch}
          handlePrevThreadSearchMatch={handlePrevThreadSearchMatch}
          handleNextThreadSearchMatch={handleNextThreadSearchMatch}
        />
      )}

      {/* Thread replies (parent message scrolls with replies via Header) */}
      {/* The reply region stays from the first frame: busy while the
          replies load (DS Feedback), and where Retry leaves focus. */}
      {/* The replies' agent read progress (null: off here), and their select intent: a range takes what select-all would. */}
      <QuotedMessageLocalJumpContext.Provider value={handleLocalThreadQuoteJump}>
      <MessageSelectIntentProvider timelineRef={timelineRef} selectableIds={selectableIds}>
      <ThreadPanelReplies
        replyRegionRef={replyRegionRef}
        threadContentLayerClassName={threadContentLayerClassName}
        selectModeListEnd={selectModeListEnd}
        selectableIds={selectableIds}
        showForwardAction={showForwardAction}
        forwardSingleMessage={forwardSingleMessage}
        openThread={openThread}
        parentSlot={parentSlot}
        parentSlotHost={parentSlotHost}
        loading={loading}
        messages={messages}
        displayedParentMessageWithThreadId={displayedParentMessageWithThreadId}
        mentionMap={mentionMap}
        channels={channels}
        displayedParentThreadSummary={displayedParentThreadSummary}
        displayedParentTask={displayedParentTask}
        parentSourceTasks={parentSourceTasks}
        getPreviewSenderAgent={getPreviewSenderAgent}
        getPreviewSenderMember={getPreviewSenderMember}
        threadMentionComposerChannelId={threadMentionComposerChannelId}
        parentReactionParentScopeKey={parentReactionParentScopeKey}
        canReactToThread={canReactToThread}
        onOpenProfile={onOpenProfile}
        activeThreadSearchMessageId={activeThreadSearchMessageId}
        threadSearchQuery={threadSearchQuery}
        repliesLoadingSince={repliesLoadingSince}
        repliesLoadFailed={repliesLoadFailed}
        handleRetryRepliesLoad={handleRetryRepliesLoad}
        historyLimited={historyLimited}
        threadChannelId={threadChannelId}
        focusTargetMissing={focusTargetMissing}
        showsHiddenTarget={showsHiddenTarget}
        threadPaywallScope={threadPaywallScope}
        emptyState={emptyState}
        timelineRef={timelineRef}
        threadSource={threadSource}
        renderThreadItem={renderThreadItem}
        threadFoldedMessageIds={threadFoldedMessageIds}
        threadLeadingRows={threadLeadingRows}
        renderThreadLeadingRow={renderThreadLeadingRow}
        threadFooter={threadFooter}
        handleAtBottomStateChange={handleAtBottomStateChange}
        translationWindow={translationWindow}
        showComposer={showComposer}
        typingChannelId={typingChannelId}
        workerConversation={workerConversation}
        workerAgents={agentById}
        parentMessageId={parentMessageId}
        showBottomButton={showBottomButton}
        handleBottomButton={handleBottomButton}
        newMessageCount={newMessageCount}
        outlineRail={outlineRail}
        focusTargetId={effectiveFocusId}
      />
      </MessageSelectIntentProvider>

      {/* In thread-mode select, the toolbar replaces the input. */}
      {/* Stryker disable all: composer ownership and chrome are browser-smoke verified. */}
      {showComposer ? (
      <ThreadPanelComposer
        toastFloorRef={toastFloorRef}
        overlayComposer={overlayComposer}
        mobilePage={mobilePage}
        threadChromeLayerClassName={threadChromeLayerClassName}
        isGuest={isGuest}
        parentJoined={parentJoined}
        parentChannelId={parentChannelId}
        parentChannel={parentChannel}
        parentLoungeReadOnly={parentLoungeReadOnly}
        threadSelectScopedHere={threadSelectScopedHere}
        selectModeChannelId={selectModeChannelId}
        panelRef={panelRef}
        picCapturing={picCapturing}
        cancelPicCapture={cancelPicCapture}
        picCaptureProgress={picCaptureProgress}
        copiedMd={copiedMd}
        forwardState={forwardState}
        openForwardComposer={openForwardComposer}
        copySelectedLinks={copySelectedLinks}
        onSavePic={onSavePic}
        onCopyMd={onCopyMd}
        selectableIds={selectableIds}
        selectableComplete={selectableComplete}
        parentJointFeatureLocked={parentJointFeatureLocked}
        openJointUpgrade={openJointUpgrade}
        currentServer={currentServer}
        parentDmAppBotRemoved={parentDmAppBotRemoved}
        parentDmAgent={parentDmAgent}
        threadChannelId={threadChannelId}
        conversationKey={conversationKey}
        hideParentMessage={hideParentMessage}
        handleWillSend={handleWillSend}
        ensureSurfaceThreadChannel={ensureSurfaceThreadChannel}
        handleThreadChannelResolved={handleThreadChannelResolved}
        composerAutoFocus={composerAutoFocus}
        messages={messages}
        handleJoinParentChannel={handleJoinParentChannel}
        joiningParentChannel={joiningParentChannel}
        readOnlyComposerNotice={readOnlyComposerNotice}
      />
      ) : null}
      </QuotedMessageLocalJumpContext.Provider>
      </ThreadPanelContent>
      {/* Stryker restore all */}
      {selectShareLightbox}
      {!isGuest && forwardComposer && parentChannel && threadSourceChannel && (
        <ForwardComposerDialog
          sourceMessages={forwardComposer.messages}
          sourceChannel={threadSourceChannel}
          sourceLabel={threadSourceLabel}
          sourceParentChannelId={parentChannelId}
          skippedCount={forwardComposer.skippedCount}
          nestedForwardCount={forwardComposer.nestedForwardCount}
          onClose={handleCloseForwardComposer}
          onSent={handleForwardComposerSent}
        />
      )}
      {/* Stryker restore all */}
    </ThreadPanelRoot>
  );
}
// oxlint-enable react-doctor/no-adjust-state-on-prop-change, react-doctor/no-derived-state, react-doctor/no-event-handler
