import { SidebarItem, SidebarItemChannelIcon, SidebarItemContent, SidebarItemCount, SidebarItemIndicator, SidebarItemMeta, SidebarItemMetaIcon, SidebarItemTitle, Status } from "@botiverse/raft-ui";
import Tooltip from "../../../components/ui/Tooltip";
import { useCallback, useLayoutEffect, useRef, useState, memo } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import { Pencil, AtSign } from "lucide-react";
import type { Channel } from "../../../store/channelStore";
import { ChannelBridgeSyncBadge } from "../../channel/ChannelBridgeSyncBadge";
import { bridgeSyncHeaderState } from "../../../components/channel/bridgeSyncHeaderState";
import { useMessageStore } from "../../../store/messageStore";
import { ChannelIcon } from "../../../components/channel/channelKindIcon";
import { getChannelUnreadIndicatorState, shouldShowActivityMutedIcon } from "../../../utils/channelUnreadIndicator";
import { useScopeMarkedUnread } from "../../../store/markedUnreadStore";
import { QuietUnreadDot } from "../../../components/layout/QuietUnreadDot";
import { useParentThreadUnread } from "../../../hooks/useParentThreadUnread";
import type { SidebarCtxKind, SidebarLongPress } from "../sidebarContextMenu";
import { SidebarRowCheckbox } from "./SidebarRowCheckbox";
import { sidebarRowSelectionProps } from "./sidebarRowSelection";
import type { SidebarRowSelectionChecked } from "./sidebarRowSelection";
import { sidebarItemClass } from "./sidebarRowClasses";
import { useRowIntentPrefetch } from "./useRowIntentPrefetch";
import { ChannelUnreadSegments } from "./ChannelUnreadSegments";
import { SidebarActivityMutedMark } from "./SidebarActivityMutedMark";
import { SidebarBrowserInUseMark } from "./SidebarBrowserInUseMark";
import type { SidebarBrowserInUse } from "./SidebarBrowserInUseMark";
import { channelDisplayName } from "../../../components/agent/channelDisplayName";
import { useToAnswerWaitingInChannel } from "../../../store/toAnswerWaiting";

// Per-row leaf components. Two properties make them the fix for the
// channel-switch freeze:
//
//  1. They subscribe to ONLY their own unread/draft slice, so an incoming
//     `message:new` (which rebuilds the whole `unreadCounts` Record with a new
//     reference) re-renders just the one affected row, not the whole Sidebar.
//
//  2. They are `memo`'d with STABLE props — `channel`/`dm`/`agent` (structurally
//     shared by the stores), primitive `selected`/`menuOpen`, and parent
//     callbacks that are `useCallback`-stable. So when the parent DOES re-render
//     (every `message:new` rebuilds `channels`/`dmChannels` via
//     `touchChannelActivity`, bumping `lastMessageAt`), the 100s of unaffected
//     rows skip reconciliation instead of all re-rendering. Without stable props
//     memo is a no-op and the parent's re-render still walks every row — which is
//     exactly the ~80ms-of-children cost the profiler caught.
//
// The row builds its own event-handler closures from the stable callbacks; those
// inner closures are irrelevant to memo (memo compares the incoming props).
// Mirrors the <ComputerRow> machine-status isolation above. (broad-subscription sweep P0-B)
// Stryker disable all: ChannelRow changed lines here are visual class-token/default-prop variants; pinned/channel row identity, wrapping, dim/mute/unread behavior are covered by behavior tests.
export const ChannelRow = memo(function ChannelRow({
  channel,
  selected,
  menuOpen,
  onSelect,
  onContextMenu,
  makeLongPress,
  serverPublicPageLive = false,
  browserInUse = null,
  selectionChecked = null,
}: {
  channel: Channel;
  /** The current server's public page is live; with a Guest-visible channel, anyone can read it there. */
  serverPublicPageLive?: boolean;
  /** The built-in browser's kept pages of this conversation use a device or play sound; never for the one on screen. */
  browserInUse?: SidebarBrowserInUse | null;
  /** Multi-select mode: ticked or not while the sidebar is selecting; null otherwise. */
  selectionChecked?: SidebarRowSelectionChecked;
  selected: boolean;
  menuOpen: boolean;
  onSelect: (channel: Channel, clickCount: number, event?: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: React.MouseEvent, type: SidebarCtxKind, id: string) => void;
  makeLongPress: (type: SidebarCtxKind, id: string) => SidebarLongPress;
}) {
  const unread = useMessageStore((s) => s.unreadCounts[channel.id] || 0);
  const mentionMarked = useMessageStore((s) => s.mentionFlags[channel.id] === true);
  const hasNew = useMessageStore((s) => s.newFlags[channel.id] === true);
  const markedUnread = useScopeMarkedUnread(channel.id);
  const hasDraft = useMessageStore((s) => !!s.drafts[channel.id]);
  // Not joined: no scan, no thread-unread mark.
  const threadUnread = useParentThreadUnread(channel.joined ? channel.id : null);
  // Cards in the channel, its threads or its tasks still waiting on the person (To answer, #raft-architecture:#65).
  const toAnswerWaiting = useToAnswerWaitingInChannel(channel.id);
  // Display-language (react-intl) — the row owns its own marker copy so the
  // memoized leaf does not need a new prop from the parent.
  const { formatMessage } = useIntl();
  const dimmed = !selected && !channel.joined;
  const activityMuted = channel.activityMuted === true;
  const showMutedIcon = shouldShowActivityMutedIcon({ activityMuted, joined: channel.joined });
  const { showLoudUnreadBadge, showQuietUnreadCount, showQuietNewDot, showMarkedUnreadDot, unreadTone } = getChannelUnreadIndicatorState({
    unread,
    joined: channel.joined === true,
    showMutedIcon,
    hasNew,
    threadUnread: threadUnread.count,
    markedUnread,
  });
  const showMentionMarker = (mentionMarked || threadUnread.hasMention) && channel.joined;
  const unreadSegments = (
    <ChannelUnreadSegments
      unread={unread}
      threads={threadUnread.count}
      threadLabel={formatMessage({ id: "layout.sidebar.threadUnreadLabel" }, { count: threadUnread.count })}
    />
  );
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => onSelect(channel, event.detail, event),
    [channel, onSelect],
  );
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => onContextMenu(event, "channel", channel.id),
    [channel.id, onContextMenu],
  );
  // DS `rf-srow--away/--muted/--unread`: not joined = ink-3 name, muted = ink-2
  // name, unread = 700 name. raft-ui SidebarItem's `tone` draws them and keeps
  // the selected row's sticker ink. The three never meet: a loud unread badge
  // needs a joined, unmuted channel, and an unjoined row is dimmed only while
  // it is not selected.
  const tone = dimmed ? "away" : activityMuted ? "muted" : unreadTone ? "unread" : "default";
  // A first visit's read goes out while the mouse rests on the row (useRowIntentPrefetch).
  const intentPrefetch = useRowIntentPrefetch("channel", channel.id);
  // A stopped sync's Badge sits at the row's end, in the count's column; what follows it keeps close to it.
  const syncStopped = bridgeSyncHeaderState(channel) !== null;
  const toEnd = syncStopped ? "ml-1" : "ml-auto";
  const titleRef = useRef<HTMLSpanElement>(null);
  return (
    <SidebarItem
      data-sidebar-channel-id={channel.id}
      data-slot="sidebar-item"
      active={selected}
      tone={tone}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      {...intentPrefetch}
      {...makeLongPress("channel", channel.id)}
      className={sidebarItemClass(selected, menuOpen, selectionChecked === true)}
      {...sidebarRowSelectionProps(selectionChecked)}
    >
      <SidebarRowCheckbox checked={selectionChecked} />
      {/* `.rf-srow__icon`: a bare # (private: lock) in the 19px ink-3 box —
          never a coloured tile; the recipe turns it sticker-ink when selected. */}
      <SidebarItemChannelIcon>
        <ChannelIcon channel={channel} size={16} serverPublicPageLive={serverPublicPageLive} />
      </SidebarItemChannelIcon>
      <SidebarItemContent className="items-center">
        {/* One line with an ellipsis, as every sidebar row (DS `rf-srow__name`).
            The row's tone sets its ink and weight (raft-ui SidebarItem `tone`). */}
        <SidebarItemTitle ref={titleRef}>{channelDisplayName(channel, { formatMessage }).text}</SidebarItemTitle>
        {showMutedIcon && <SidebarActivityMutedMark />}
      </SidebarItemContent>
      {/* @you is the yellow @ sticker (Badge `rf-badge--mention`), drawn by raft-ui. */}
      {showMentionMarker && (
        <Tooltip content={formatMessage({ id: "layout.sidebar.mentionedYouTitle" })}>
        <SidebarItemIndicator
          className="ml-1"
          data-slot="sidebar-item-indicator"
          role="img"
          data-testid="sidebar-mention-marker"
          aria-label={formatMessage({ id: "layout.sidebar.mentionedYouAria" })}
        >
          <AtSign />
        </SidebarItemIndicator>
        </Tooltip>
      )}
      {/* Waiting on you: the square status light in the information colour, after the name and the @. */}
      {toAnswerWaiting > 0 && (
        <Tooltip content={formatMessage({ id: "thread.toAnswer.waitingTag" }, { count: toAnswerWaiting })}>
          <Status
            variant="information"
            size="sm"
            className="ml-1.5"
            role="img"
            data-testid="sidebar-to-answer-marker"
            aria-label={formatMessage({ id: "thread.toAnswer.waitingTag" }, { count: toAnswerWaiting })}
          />
        </Tooltip>
      )}
      {/* After the name and the @, before the count / dot / pencil. */}
      <SidebarBrowserInUseMark inUse={browserInUse} />
      {/* The icon says which chat app; the row shows only a stopped sync, with the header's warning Badge
          (raft-design channel.md), at the row's end. */}
      {syncStopped && <RowSyncBadge channel={channel} titleRef={titleRef} />}
      {showLoudUnreadBadge ? (
        <SidebarItemCount className={toEnd}>
          {unreadSegments}
        </SidebarItemCount>
      ) : showQuietUnreadCount ? (
        // Muted / not-joined unread is a grey mono number (`.rf-count`), not the pink badge.
        <SidebarItemMeta className={`${showMutedIcon || showMentionMarker ? "ml-1" : ""}${threadUnread.count > 0 ? " inline-flex items-center" : ""}`}>
          {unreadSegments}
        </SidebarItemMeta>
      ) : showQuietNewDot ? (
        <QuietUnreadDot
          className={toEnd}
          data-testid="sidebar-quiet-new-dot"
          aria-label={formatMessage({ id: "layout.sidebar.newMessagesAria" })}
        />
      ) : showMarkedUnreadDot ? (
        <QuietUnreadDot
          className={showMutedIcon || showMentionMarker ? "ml-1" : toEnd}
          data-testid="sidebar-marked-unread-dot"
          aria-label={formatMessage({ id: "layout.sidebar.markedUnreadAria" })}
        />
      ) : hasDraft && (
        <SidebarItemMetaIcon className={showMutedIcon ? "ml-1" : toEnd}><Pencil /></SidebarItemMetaIcon>
      )}
    </SidebarItem>
  );
});
// Stryker restore all

/** The text width of an element's content, whatever width its box flexes to. */
function contentWidth(element: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect().width;
}

/**
 * The row's sync Badge, at its end. When the channel's whole name and the full Badge don't both fit, the
 * name wins and the Badge shrinks to its warning pixel (tooltip and accessible name unchanged; Kirby #74,
 * the InboxItem rule). Measured against an unseen full Badge, so the choice doesn't flip with itself.
 */
function RowSyncBadge({ channel, titleRef }: { channel: Channel; titleRef: RefObject<HTMLSpanElement | null> }) {
  const [compact, setCompact] = useState(false);
  const shownRef = useRef<HTMLSpanElement>(null);
  const fullRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!title) return;
    const measure = () => {
      const shown = shownRef.current;
      const full = fullRef.current;
      if (!shown || !full) return;
      // The room the name and the Badge share now, against what the whole name and the full Badge need.
      const available = title.clientWidth + shown.offsetWidth;
      const needed = contentWidth(title) + full.offsetWidth;
      setCompact(needed > available + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(title);
    return () => observer.disconnect();
  }, [channel.name, titleRef]);
  return (
    <span className="relative ml-auto flex shrink-0 items-center" data-testid="sidebar-sync-badge">
      <ChannelBridgeSyncBadge ref={shownRef} channel={channel} compact={compact} />
      <span aria-hidden className="pointer-events-none invisible absolute right-0 top-0">
        <ChannelBridgeSyncBadge ref={fullRef} channel={channel} />
      </span>
    </span>
  );
}
