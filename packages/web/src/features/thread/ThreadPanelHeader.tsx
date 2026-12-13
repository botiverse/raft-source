import { useCallback, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useShortcutLayer } from "../shortcuts/useShortcutLayer";
import { useIntl } from "react-intl";
import { ChevronDown, Users, X } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator, PanelAction, PanelMeta, PanelTitle, TextLink } from "@botiverse/raft-ui";
import type { SideSectionHead } from "../../components/task/sideSectionDrag";
import Tooltip from "../../components/ui/Tooltip";
import PanelHeader from "../../components/ui/PanelHeader";
import ThreadOverflowMenu from "../../components/message/ThreadOverflowMenu";
import { RowExpandAction } from "../../components/layout/RowExpandAction";
import ThreadAgentFollowers from "../../components/thread/ThreadAgentFollowers";
import { RowTabs } from "../../components/layout/RowTabs";
import { useRowExpand, useRowPlanStore, useRowTabs } from "../../components/layout/rowPlanStore";
import { useThreadRowState } from "../../components/layout/threadRowState";
import { FOLLOWERS_HEAD_WIDTH, shownOwnActions, useHeadWidth } from "../../components/layout/headFit";
import { useThreadAgentFollowerStore } from "../../store/threadAgentFollowerStore";
import type { Channel } from "../../store/channelStore";
import { LoungeAvatar } from "../../components/agent/LoungeAvatar";
import type { HiddenHistory } from "../../store/hiddenHistoryStore";
import type { Message } from "../../store/messageStore";
import type { ThreadSummary } from "../../store/threadStore";
import { THREAD_HEADER_CONTAINER_CLASS_NAME, THREAD_HEADER_SUBTITLE_CLASS_NAME, THREAD_MOBILE_BACK_PROPS } from "./threadPanelChrome";
import { ColumnMoveMenuItems } from "../../components/layout/ColumnMoveMenu";
import { useMessageOutlineStore } from "../../store/messageOutlineStore";
import { hasOutline, openOutlineList } from "../conversation-outline/outlineListStore";
import { openThreadInWindowOrWarn, useChatObjectWindowEnabled, useObjectWindow } from "../objectWindows";
import { ObjectWindowOpenInMainAction } from "../objectWindows/ObjectWindowOpenInMainAction";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import type { ThreadHeaderOriginal } from "./threadHeaderTitle";
import { trackConversationHeaderAction } from "../../analytics/entries";
import type { ThreadOverflowEntry } from "../../components/message/ThreadOverflowMenu";
import type { ThreadWindowChrome } from "./threadPanelTypes";
import type { Task } from "../../store/taskStore";
import { useOpenTask } from "../../components/task/useOpenTask";
import { ThreadOriginalPullDown, ThreadTaskSummaryText } from "./ThreadOriginalPullDown";
import { ThreadHeadTabMenu } from "./ThreadHeadTabMenu";
import type { ThreadOriginalSender } from "./ThreadOriginalPullDown";
import type { ThreadTaskSummary } from "./threadTaskSummary";
import { useChannelDisplayNameOf } from "../../components/agent/channelDisplayName";

/** The subtitle's channel name: its own width, at most the subtitle's, ellipsized there. */
const THREAD_SUBTITLE_LEAD_CLASS_NAME = "max-w-full shrink-0 truncate";
/** The title's face not shown now: laid over the shown one, out of the layout, so the head keeps its height. */
const TITLE_FACE_HIDDEN_CLASS_NAME = "pointer-events-none absolute inset-x-0 top-0 opacity-0";
/** The title's two faces cross-fade (#proj-chat:#31 v3, 140ms, no movement); reduced motion swaps them at once. */
const TITLE_FACE_FADE_CLASS_NAME = "transition-opacity duration-140 ease-out motion-reduce:transition-none";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
/**
 * The head's title and subtitle on two lines where its column is narrow (a phone, a desktop side column under
 * 32rem), on one from there (#triage:#659): the subtitle's task summary needs the line's room. Measured on the head's
 * own width, not the window's, so a 400px thread column beside its channel stacks as a phone's does; the head's
 * height stays.
 */
const THREAD_HEAD_ONE_LINE = "@min-[32rem]/thread-head";

/** What the title pulls down once the message has scrolled away (ThreadOriginalPullDown). */
export interface ThreadOriginalPull {
  message: Message;
  sender: ThreadOriginalSender;
  tasks: readonly Task[];
  summary: ThreadTaskSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The thread head's title: Thread, or, once the message the thread started from has scrolled out of view, its sender
 * and first line on one line (raft-design conversation.md, Threads). Only the words change; the face not shown is
 * aria-hidden. The button's accessible name is the words shown (threadTitleLabel).
 */
/**
 * The title button's accessible name. Naming the original, it is the words shown with Thread before them ("Thread:
 * Juno: Can we ship…"), so a person using voice control can say what they see (WCAG 2.5.3); spelled out rather than
 * read from the faces, whose separate pieces a browser may join without their spaces. The head is no live region:
 * the changed name isn't announced (focus is in the replies while they scroll). Deleted or out of reach, the title
 * stays Thread and the name says why; otherwise it is Thread, the word shown.
 */
function threadTitleLabel(original: ThreadHeaderOriginal | null, swapped: boolean, formatMessage: ReturnType<typeof useIntl>["formatMessage"]): string | undefined {
  if (original?.state === "deleted") return formatMessage({ id: "message.threadPanel.titleOriginalDeleted" });
  if (original?.state === "unavailable") return formatMessage({ id: "message.threadPanel.titleOriginalUnavailable" });
  if (original?.state !== "shown" || !swapped) return undefined;
  return `${formatMessage({ id: "message.threadPanel.titleOriginalPrefix" })} ${original.sender}${formatMessage({ id: "message.threadPanel.titleOriginalSeparator" })}${original.text}`;
}

function ThreadHeaderTitleText({ original, swapped }: { original: ThreadHeaderOriginal | null; swapped: boolean }) {
  const { formatMessage } = useIntl();
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  const fade = reducedMotion ? "" : TITLE_FACE_FADE_CLASS_NAME;
  const shown = original?.state === "shown" ? original : null;
  const showOriginal = !!shown && swapped;
  return (
    <span className="relative block min-w-0" data-title-swapped={showOriginal ? "true" : "false"} data-title-motion={reducedMotion ? "reduce" : "fade"}>
      <span aria-hidden={showOriginal || undefined} className={`block truncate ${fade} ${showOriginal ? TITLE_FACE_HIDDEN_CLASS_NAME : ""}`} data-testid="thread-title-default">
        {formatMessage({ id: "message.threadPanel.thread" })}
      </span>
      {shown ? (
        <span aria-hidden={!showOriginal || undefined} className={`flex min-w-0 items-baseline ${fade} ${showOriginal ? "" : TITLE_FACE_HIDDEN_CLASS_NAME}`} data-testid="thread-title-original">
          <span className="max-w-full shrink-0 truncate">{shown.sender}</span>
          <span className="shrink-0 whitespace-pre">{formatMessage({ id: "message.threadPanel.titleOriginalSeparator" })}</span>
          <span className="min-w-0 truncate font-medium">{shown.text}</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * The thread panel's head: its title (a jump to the first reply), the parent
 * channel and reply count, the agents following it, the thread menu, and
 * Back / Close as the presentation calls for.
 */
export function ThreadPanelHeader({
  headerLeading,
  headerDrag,
  presentation,
  mobileBackHandler,
  handleClose,
  closeButtonClassName,
  jumpToThreadStart,
  parentChannelId,
  parentMessageId,
  threadChannelId,
  parentChannel,
  parentLoungeTitle,
  messages,
  historyLimited,
  hiddenThreadHistory,
  displayedParentThreadSummary,
  loading,
  repliesLoadFailed,
  handleOpenParentChannelAction,
  handleOpenThreadSearch,
  allowExpand,
  original = null,
  originalOutOfView = false,
  focusedMessageId = null,
  inWindow,
  inTab = false,
  originalPull = null,
}: {
  headerLeading: ReactNode;
  headerDrag: SideSectionHead | undefined;
  presentation: "side" | "modal" | "mobile-modal";
  mobileBackHandler: () => void;
  handleClose: () => void;
  closeButtonClassName: string;
  jumpToThreadStart: () => Promise<void>;
  parentChannelId: string | null;
  parentMessageId: string | null;
  threadChannelId: string | null;
  /** The parent conversation's stored row, from any slice (useThreadParentChannel). */
  parentChannel: Channel | null;
  /** "{Name}'s Lounge" when the parent is a Lounge. */
  parentLoungeTitle?: string;
  messages: Message[];
  historyLimited: boolean;
  hiddenThreadHistory: HiddenHistory | null;
  displayedParentThreadSummary: ThreadSummary | undefined;
  loading: boolean;
  repliesLoadFailed: boolean;
  handleOpenParentChannelAction: () => void;
  handleOpenThreadSearch: () => void;
  allowExpand: boolean;
  /** What the title can say about the message the thread started from (resolveThreadHeaderOriginal). */
  original?: ThreadHeaderOriginal | null;
  /** That message has scrolled fully out of view (useThreadParentOutOfView): the title names it. */
  originalOutOfView?: boolean;
  focusedMessageId?: string | null;
  inWindow?: ThreadWindowChrome;
  /** A workspace tab's thread (ThreadPanelProps `inTab`): no title, Expand, Close or column moves (the tab has them). */
  inTab?: boolean;
  /** The message and its tasks, to pull down from the title once it names the message; null where it can't. */
  originalPull?: ThreadOriginalPull | null;
}) {
  const { formatMessage } = useIntl();
  // The parent channel as channelDisplayName names it: also a Lounge known only by its slug.
  const parentNamed = useChannelDisplayNameOf(parentChannel && parentChannel.type !== "dm" ? parentChannel : null);
  const isObjectWindow = useObjectWindow() !== null;
  // Its column holds the columns the row couldn't give 160 (#189 rule 4): their tabs in place of its title.
  const storeRowTabs = useRowTabs("thread");
  const rowTabs = isObjectWindow || inTab ? null : storeRowTabs;
  // The head always fits (#189 rule 6): its own action, the followers, folds into ⋯ where it doesn't; ⋯, Expand and
  // Close never fold. Folded over the conversation it has Back at its start and no Close.
  const [measure, headWidth, headElement] = useHeadWidth();
  const roster = useThreadAgentFollowerStore((state) => (threadChannelId ? state.rosters[threadChannelId] : undefined));
  const hasFollowers = !!threadChannelId && !!roster && (roster.error || (roster.loaded && roster.agents.length > 0));
  const rowFolded = useRowPlanStore((s) => !!s.plan?.fold);
  const folded = !isObjectWindow && !inTab && rowFolded;
  const expand = useRowExpand("thread");
  // Its Expand is Focus Mode, which the row applies only to a thread beside its own conversation, the one open
  // (useThreadRowState): shown exactly where pressing it works, as every other head's (#189 rule 5).
  const focusApplies = useThreadRowState().focusApplies;
  const expandShown = !isObjectWindow && !inTab && presentation === "side" && allowExpand && expand.shown && focusApplies;
  const followersShown = shownOwnActions({
    width: presentation === "side" ? headWidth : 0,
    lead: (folded ? 1 : 0) + (headerLeading ? 1 : 0),
    own: hasFollowers ? [FOLLOWERS_HEAD_WIDTH] : [],
    controls: (expandShown ? 1 : 0) + (folded ? 0 : 1),
    menuItems: 1,
    tabs: !!rowTabs,
  }) > 0;
  // conversation_header_action_selected (conversation `thread`): `compact` is a phone's width or the followers folded into ⋯.
  const phoneLayout = useMediaQuery("(max-width: 767px)");
  const compact = phoneLayout || (hasFollowers && !followersShown);
  const track = useCallback((action: Parameters<typeof trackConversationHeaderAction>[0], surface: Parameters<typeof trackConversationHeaderAction>[1]) => {
    trackConversationHeaderAction(action, surface, "thread", compact);
  }, [compact]);
  const trackMenuEntry = useCallback((entry: ThreadOverflowEntry) => track(entry, entry === "open_menu" ? "header" : "more_menu"), [track]);
  const trackMove = useCallback((direction: "left" | "right") => track(direction === "left" ? "move_left" : "move_right", "more_menu"), [track]);
  const followersTracking = useMemo(() => ({ compact }), [compact]);
  const [followersOpen, setFollowersOpen] = useState(false);
  const openFollowers = useCallback(() => {
    track("open_followers", "more_menu");
    setFollowersOpen(true);
  }, [track]);
  const scrollToStart = useCallback(() => {
    track("scroll_to_start", "title");
    void jumpToThreadStart();
  }, [jumpToThreadStart, track]);
  const viewInChannelFromTitle = useCallback(() => {
    track("view_in_channel", "title");
    handleOpenParentChannelAction();
  }, [handleOpenParentChannelAction, track]);
  const closeThread = useCallback(() => {
    track("close", "header");
    handleClose();
  }, [handleClose, track]);
  const foldedFollowers = useMemo(
    () => (followersShown ? undefined : { open: followersOpen, onOpenChange: setFollowersOpen, anchor: headElement }),
    [followersOpen, followersShown, headElement],
  );
  // Timeline: the outline as a list, on every device, once the thread has one (ConversationOutline).
  const timelineShown = useMessageOutlineStore((s) => !!threadChannelId && hasOutline(s.byChannel[threadChannelId]?.items ?? [], parentMessageId));
  const openTimeline = useCallback((trigger: HTMLElement | null) => {
    if (threadChannelId) openOutlineList(threadChannelId, trigger ?? headElement);
  }, [headElement, threadChannelId]);

  // Stryker disable all: header action wiring is browser-smoke verified.
  // Thread commands live in the menu; structural Back and Close stay in the header.
  const openParentChannelLabel = formatMessage({ id: "message.threadPanel.viewInChannel" });
  // A place the person can't see offers no way in: no View in channel, a place name that is plain text.
  const parentReachable = !!parentMessageId && original?.state !== "unavailable" && (Boolean(inWindow?.onViewInChannel) || !(isObjectWindow && presentation === "side"));
  const titleSwapped = original?.state === "shown" && originalOutOfView;
  const titleLabel = threadTitleLabel(original, titleSwapped, formatMessage);
  // The title names the message: a tap pulls it down with its tasks (#triage:#659), instead of scrolling back to it
  // (that is the panel's Jump to this message).
  const pullable = titleSwapped && !!originalPull;
  const pullOpen = pullable && !!originalPull?.open;
  const pullId = useId();
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const onPullOpenChange = originalPull?.onOpenChange;
  const closePull = useCallback(() => onPullOpenChange?.(false), [onPullOpenChange]);
  const onTitleClick = useCallback(() => {
    if (pullable) onPullOpenChange?.(!pullOpen);
    else scrollToStart();
  }, [onPullOpenChange, pullOpen, pullable, scrollToStart]);
  // Esc closes the pull-down, and only it: a layer on the shortcut stack over the panel's own (which closes the
  // thread on Esc, in the capture phase, before any element's handler could stop it), so the innermost goes first.
  useShortcutLayer("menu", pullOpen, { phase: "capture", onEscape: () => void closePull() });
  const jumpFromPull = useCallback(() => {
    closePull();
    scrollToStart();
  }, [closePull, scrollToStart]);
  // With its pull-down open the head rises from the chrome layer to the cover layer: the search bar and the composer
  // share z-chrome and come later, so they would paint over the panel hanging from it (on a phone too, where the
  // head is sticky on z-chrome).
  const headLayerClassName = pullOpen ? `${THREAD_HEADER_CONTAINER_CLASS_NAME.replace("z-chrome", "z-cover")} max-md:z-cover` : THREAD_HEADER_CONTAINER_CLASS_NAME;
  const threadContainerProps = useMemo(() => (headerDrag
    ? { ...headerDrag.props, ref: measure, className: `${headLayerClassName} ${headerDrag.props.className ?? ""}` }
    : { ref: measure, className: headLayerClassName }), [headLayerClassName, headerDrag, measure]);
  const titleTooltip = formatMessage({ id: pullable ? "message.threadPanel.showOriginal" : "message.threadPanel.scrollToFirst" });
  const titleButtonProps = {
    ref: titleButtonRef,
    type: "button" as const,
    onClick: onTitleClick,
    "aria-label": titleLabel,
    "aria-expanded": pullable ? pullOpen : undefined,
    "aria-controls": pullOpen ? pullId : undefined,
    "data-testid": "thread-scroll-to-top",
  };
  const titleChevron = pullable ? (
    // Once the title pulls the message down: it turns with the panel (220ms ease-slide, as the task bar's).
    <ChevronDown
      aria-hidden
      className={`size-3.5 shrink-0 self-center text-foreground-hint motion-safe:transition-transform motion-safe:duration-220 motion-safe:ease-slide ${pullOpen ? "rotate-180" : ""}`}
      data-testid="thread-title-chevron"
    />
  ) : null;
  // "N waiting on you" goes to what waits (#triage:#818): the one task's conversation, as its row in the list opens it;
  // several, the pull-down with the message's tasks (the list the title opens; there is no list of only those).
  const openTask = useOpenTask("conversation", originalPull?.message.channelId);
  const waitingTasks = originalPull?.summary.waitingTasks;
  const openWaiting = useCallback(() => {
    if (!waitingTasks || waitingTasks.length === 0) return;
    if (waitingTasks.length === 1) openTask(waitingTasks[0]!);
    else onPullOpenChange?.(true);
  }, [onPullOpenChange, openTask, waitingTasks]);
  const taskSummary = titleSwapped && originalPull ? <ThreadTaskSummaryText summary={originalPull.summary} onOpenWaiting={openWaiting} /> : null;
  const canOpenChatWindow = useChatObjectWindowEnabled();
  const canPopOutThread = canOpenChatWindow && !inWindow && presentation === "side" && Boolean(parentChannelId && parentMessageId);
  const handlePopOutThread = useCallback(() => {
    if (!parentChannelId || !parentMessageId) return;
    const result = openThreadInWindowOrWarn(parentChannelId, parentMessageId, {
      threadChannelId,
      focusedMessageId,
      parentRouteKind: parentChannel?.type === "dm" ? "dm" : "channel",
    }, formatMessage);
    if (result === "opened") handleClose();
  }, [focusedMessageId, formatMessage, handleClose, parentChannel?.type, parentChannelId, parentMessageId, threadChannelId]);
  const handleViewInChannel = useCallback(() => {
    if (inWindow?.onViewInChannel) inWindow.onViewInChannel(original?.state !== "deleted");
    else handleOpenParentChannelAction();
  }, [handleOpenParentChannelAction, inWindow, original?.state]);

  const threadContextActions = (
    <>
    <ThreadOverflowMenu
      threadChannelId={threadChannelId}
      parentMessageId={parentMessageId}
      viewInChannelLabel={openParentChannelLabel}
      onViewInChannel={parentReachable ? handleViewInChannel : undefined}
      onSearch={handleOpenThreadSearch}
      onTimeline={timelineShown ? openTimeline : undefined}
      onOpenInNewWindow={canPopOutThread ? handlePopOutThread : undefined}
      onEntry={trackMenuEntry}
      foldedItems={hasFollowers && !followersShown ? (
        <DropdownMenuItem onClick={openFollowers} data-testid="thread-overflow-followers">
          <Users />
          {formatMessage({ id: "thread.followers.title" })}
        </DropdownMenuItem>
      ) : undefined}
      // Move Left / Move Right where it stands in the row and can move (#189 rule 7), their own group.
      trailingItems={!isObjectWindow && !inTab && presentation === "side" ? <ColumnMoveMenuItems region="thread" lead={<DropdownMenuSeparator />} onMove={trackMove} /> : undefined}
    />
    {/* Its Expand (Focus Mode; #189 rule 5), a window control right before Close, after ⋯ and never in it (stdrc, 2026-11-03).
        Shown where the row's plan shows it (RowExpandAction) and Focus Mode applies, whatever the channel lists hold
        (an Agent Lounge's thread, one still loading) or the route (stdrc, 2026-11-04). `allowExpand`: the panel is the
        row's thread column. */}
    {expandShown ? <RowExpandAction region="thread" testId="thread-focus-mode" conversation="thread" compact={compact} /> : null}
    </>
  );
  const showCloseButton = !inWindow && !inTab && presentation !== "mobile-modal";
  const replyCount = Math.max(messages.length + (historyLimited ? hiddenThreadHistory?.hiddenCount ?? 0 : 0), displayedParentThreadSummary?.replyCount ?? 0);
  // Until the replies are read, a count we don't know isn't "0 replies".
  const replyCountUnknown = replyCount === 0 && (loading || repliesLoadFailed);
  const showWindowOriginal = titleSwapped && original?.state === "shown";
  // Stryker restore all

  return (
    <ThreadHeadTabMenu
      enabled={!isObjectWindow && !inTab && presentation === "side"}
      parentChannelId={parentChannelId}
      parentMessageId={parentMessageId}
      threadChannelId={threadChannelId}
      expandShown={expandShown}
      onClose={closeThread}
    >
    <PanelHeader
      leading={headerLeading}
      onMobileBack={isObjectWindow || inTab ? undefined : mobileBackHandler}
      mobileBackProps={THREAD_MOBILE_BACK_PROPS}
      containerProps={threadContainerProps}
      // In modal presentation the back chevron is the close affordance, so
      // it should hide once the Rail kicks in (md+, centered card). In side
      // presentation the chevron stays through to lg- (mobile full-screen).
      mobileBreakpoint={presentation === "side" ? "lg" : "md"}
      titleSlot={inTab ? <div className="min-w-0 flex-1" data-testid="thread-tab-head-spacer" /> : rowTabs ? <><RowTabs region="thread" />{headerDrag?.grip}</> : inWindow ? (
        <div className="flex min-w-0 items-baseline gap-2">
          {showWindowOriginal ? (
            <Tooltip content={titleTooltip}>
              <PanelTitle
                render={<button {...titleButtonProps} />}
                className="flex min-w-0 max-w-full shrink items-baseline gap-1 rounded-sticker text-left decoration-[1.5px] underline-offset-[3px] outline-none hover:underline focus-visible:shadow-focus"
              >
                <span className="flex min-w-0 items-baseline" data-testid="thread-title-original">
                  <span className="max-w-full shrink-0 truncate">{original.sender}</span>
                  <span className="shrink-0 whitespace-pre">{formatMessage({ id: "message.threadPanel.titleOriginalSeparator" })}</span>
                  <span className="min-w-0 truncate font-medium">{original.text}</span>
                </span>
                {titleChevron}
              </PanelTitle>
            </Tooltip>
          ) : null}
          {!replyCountUnknown ? (
            <PanelMeta render={<p />} className={THREAD_HEADER_SUBTITLE_CLASS_NAME} data-testid="thread-header-reply-count">
              {formatMessage({ id: "message.inlineThreadReplies.replyCount" }, { count: replyCount })}
              {taskSummary}
            </PanelMeta>
          ) : null}
        </div>
      ) : (
        // One line where the head is 32rem wide or more, with a mouse or by touch: "Thread  #all · 2 replies", the
        // subtitle giving up its room first; two lines on a phone and in a narrow column (THREAD_HEAD_ONE_LINE).
        <>
        {/* Absolute along the head's top edge (task v2's side columns): not one of the head's first or last controls.
            Outside the container below, whose containment would make it the grip's containing block. */}
        {headerDrag?.grip}
        <div className="@container/thread-head min-w-0 flex-1">
        <div className={`flex min-w-0 flex-col ${THREAD_HEAD_ONE_LINE}:flex-row ${THREAD_HEAD_ONE_LINE}:items-baseline ${THREAD_HEAD_ONE_LINE}:gap-2`}>
          <Tooltip content={titleTooltip}>
          <PanelTitle
            render={<button {...titleButtonProps} />}
            // A text-only control outside prose: no underline at rest, the
            // underline on hover (clickable-affordance contract). It hugs its
            // word, so the head's empty room isn't hovering it (Expand moves
            // the head's buttons out from under the pointer; #189 rule 5).
            // Naming the message, it gives up its room before the place and count do (they stay as they were).
            className={`flex min-w-0 max-w-full items-baseline gap-1 self-start ${titleSwapped ? `${THREAD_HEAD_ONE_LINE}:pointer-fine:shrink` : `${THREAD_HEAD_ONE_LINE}:pointer-fine:shrink-0`} ${THREAD_HEAD_ONE_LINE}:pointer-fine:self-auto rounded-sticker text-left decoration-[1.5px] underline-offset-[3px] outline-none hover:underline focus-visible:shadow-focus`}
          >
            <ThreadHeaderTitleText original={original} swapped={titleSwapped} />
            {titleChevron}
          </PanelTitle>
          </Tooltip>
          {parentChannelId && (() => {
            // Stryker disable all: pre-existing parent label resolution is outside the workspace mutation corpus.
            const ch = parentChannel;
            if (!ch) return null;
            const label = ch.type === "dm"
              ? `@${ch.peerDisplayName || ch.peerName || ch.name}`
              : ch.loungeAgentId
                ? parentLoungeTitle ?? formatMessage({ id: "agent.lounge.label" })
                : formatMessage({ id: "message.threadPanel.channelContext" }, { channel: parentNamed?.label ?? "" });
            // Stryker restore all
            return (
              // A row whose end ellipsizes, as a title does (#189 rule 6): the channel name first, a link (a
              // button, which a line's ellipsis can't cut into), ellipsizing itself where it is all there is room for;
              // the count after it in what is left.
              <PanelMeta render={<p />} className={`${THREAD_HEADER_SUBTITLE_CLASS_NAME} flex ${titleSwapped ? `${THREAD_HEAD_ONE_LINE}:pointer-fine:max-w-[50%] ${THREAD_HEAD_ONE_LINE}:pointer-fine:flex-none` : ""}`} data-testid="thread-header-subtitle">
                {/* A Lounge's thread names its place with the Lounge's face too (LoungeAvatar). */}
                {/* Decorative: the name after it says which Lounge (an agent's image carries alt text). */}
                {ch.loungeAgentId ? (
                  <span aria-hidden="true" className="mr-1.5 inline-flex shrink-0 self-center" data-testid="thread-header-lounge-face">
                    <LoungeAvatar agentId={ch.loungeAgentId} context="sidebar-list" />
                  </span>
                ) : null}
                {/* The channel name does what View in Channel does. */}
                {/* Not in a sentence: the channel name underlines on hover only,
                    like the forwarded "from #channel" source and the sender name. */}
                {parentReachable ? (
                  <Tooltip content={openParentChannelLabel}>
                    <TextLink onClick={viewInChannelFromTitle} className={THREAD_SUBTITLE_LEAD_CLASS_NAME} data-testid="thread-header-channel-link">
                      {label}
                    </TextLink>
                  </Tooltip>
                ) : <span className={THREAD_SUBTITLE_LEAD_CLASS_NAME}>{label}</span>}
                {/* Every reply, the ones behind the history window too, so it agrees with the paywall's count. */}
                {replyCountUnknown ? null : (
                  <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre" data-testid="thread-header-reply-count">
                    {" · "}
                    {formatMessage({ id: "message.inlineThreadReplies.replyCount" }, { count: replyCount })}
                  </span>
                )}
                {taskSummary}
              </PanelMeta>
            );
          })()}
        </div>
        </div>
        </>
      )}
      actions={
        <>
          {threadChannelId && (
            <ThreadAgentFollowers
              threadChannelId={threadChannelId}
              variant="header"
              folded={foldedFollowers}
              tracking={followersTracking}
            />
          )}
          {threadContextActions}
          {inWindow ? (
            <ObjectWindowOpenInMainAction onClick={inWindow.onOpenInMain} testId="thread-window-open-in-main" />
          ) : showCloseButton ? (
            /*
              X close button.
              - modal (centered card): X is the standard dialog close.
              - mobile-modal (full-screen overlay): NO X — back chevron is
                the close affordance.
              - side: X on desktop (lg+), back chevron on mobile.
              Per stdrc 2026-05-21 #proj-task:287f18ce msg=804c045d.
            */
            <Tooltip content={formatMessage({ id: "message.threadPanel.closeThread" })}>
            <PanelAction
              onClick={closeThread}
              className={closeButtonClassName}
              aria-label={formatMessage({ id: "common.close" })}
              data-testid="thread-close"
            >
              <X />
            </PanelAction>
            </Tooltip>
          ) : null}
          {/* Inside the head (positioned: relative, sticky on a phone), so the panel hangs from its bottom edge and is
              part of it: a clipped or folded column treats what follows the head, not the head's own panel. */}
          {pullOpen && originalPull ? (
            <ThreadOriginalPullDown
              id={pullId}
              message={originalPull.message}
              sender={originalPull.sender}
              tasks={originalPull.tasks}
              barRef={titleButtonRef}
              onClose={closePull}
              onJump={jumpFromPull}
            />
          ) : null}
        </>
      }
    />
    </ThreadHeadTabMenu>
  );
}
