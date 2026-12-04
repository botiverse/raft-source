import { memo, useCallback } from "react";
import { useIntl } from "react-intl";
import { AtSign } from "lucide-react";
import {
  SidebarItem,
  SidebarItemContent,
  SidebarItemCount,
  SidebarItemIndicator,
  SidebarItemMeta,
  SidebarItemTitle,
} from "@botiverse/raft-ui";
import Tooltip from "../ui/Tooltip";
import { useScopeMarkedUnread } from "../../store/markedUnreadStore";
import { getDmUnreadIndicatorState } from "../../utils/channelUnreadIndicator";
import { useAgentLoungeUnread } from "../agent/agentLounge";
import { LoungeAvatar } from "../agent/LoungeAvatar";
import { QuietUnreadDot } from "./QuietUnreadDot";
import { SidebarActivityMutedMark } from "../../features/sidebar/rows/SidebarActivityMutedMark";
import { SidebarBrowserInUseMark } from "../../features/sidebar/rows/SidebarBrowserInUseMark";
import type { SidebarBrowserInUse } from "../../features/sidebar/rows/SidebarBrowserInUseMark";
import { SidebarRowCheckbox } from "../../features/sidebar/rows/SidebarRowCheckbox";
import { sidebarRowSelectionProps } from "../../features/sidebar/rows/sidebarRowSelection";
import type { SidebarRowSelectionChecked } from "../../features/sidebar/rows/sidebarRowSelection";
import type { SidebarCtxKind, SidebarLongPress } from "../../features/sidebar/sidebarContextMenu";

/**
 * Agent Lounge v0: the Lounge's own row, in Direct Messages (sorted with the
 * DMs) or in Pinned once pinned, whether or not its agent's DM row is shown.
 * Listed in Direct Messages only where the server lists it (you follow a
 * thread there) or you were mentioned there; the caller decides that
 * (isAgentLoungeListed).
 *
 * It leads with the Lounge's face: its agent's, with the Lounge mark in the
 * corner (LoungeAvatar), as everywhere the Lounge is shown, and is titled
 * "{Name}'s Lounge". Its menu is a DM row's (right-click or long-press, the
 * `lounge` menu): Mark all as read (while something is unread), Pin, Close.
 * No Mark as unread: what is unread in a Lounge is a thread. No Mute: a
 * Lounge has no unread of its own to hold back (one muted before keeps its
 * Unmute).
 *
 * Unread: that of the threads you follow there, live once the client has
 * them (a reply raises it, reading the thread lowers it), until then what the
 * DM row's `lounge` summary said; from an older server, the Lounge channel's
 * own count (agentLoungeUnread, which the props below feed).
 */
/** The sidebar caps a count at 99+, like the other rows (a plain expression, not a JSX literal). */
const capUnread = (count: number) => (count > 99 ? "99+" : count);

export const AgentLoungeRow = memo(function AgentLoungeRow({
  channelId,
  agentId,
  title,
  fallbackAvatarUrl = null,
  summaryUnread,
  summaryMentioned,
  listedByServer,
  member,
  activityMuted,
  selected,
  className,
  onSelect,
  onContextMenu,
  makeLongPress,
  browserInUse = null,
  selectionChecked = null,
}: {
  channelId: string;
  agentId: string;
  /** "{Name}'s Lounge". */
  title: string;
  /** The agent's face as the DM list gave it, drawn while the directory does not have the agent. */
  fallbackAvatarUrl?: string | null;
  summaryUnread: number;
  summaryMentioned: boolean;
  listedByServer: boolean;
  member: boolean;
  activityMuted: boolean;
  selected: boolean;
  className?: string;
  onSelect: (channelId: string, event?: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: React.MouseEvent, type: SidebarCtxKind, id: string) => void;
  makeLongPress: (type: SidebarCtxKind, id: string) => SidebarLongPress;
  /** The built-in browser's kept pages of this Lounge use a device or play sound; never for the one on screen (stable object: memo). */
  browserInUse?: SidebarBrowserInUse | null;
  /** Multi-select mode: ticked or not while the sidebar is selecting; null otherwise. */
  selectionChecked?: SidebarRowSelectionChecked;
}) {
  const { formatMessage } = useIntl();
  const { unread, mentioned } = useAgentLoungeUnread({ channelId, summaryUnread, summaryMentioned, listedByServer, member });
  const markedUnread = useScopeMarkedUnread(channelId);
  const { showQuietUnreadCount, showMarkedUnreadDot, unreadTone } = getDmUnreadIndicatorState({ unread, markedUnread, activityMuted });
  const UnreadCount = showQuietUnreadCount ? SidebarItemMeta : SidebarItemCount;
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => onSelect(channelId, event),
    [channelId, onSelect],
  );
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => onContextMenu(event, "lounge", channelId),
    [channelId, onContextMenu],
  );
  return (
    <SidebarItem
      data-sidebar-channel-id={channelId}
      data-sidebar-lounge-row=""
      data-slot="sidebar-item"
      active={selected}
      tone={activityMuted ? "muted" : unreadTone ? "unread" : "default"}
      aria-label={title}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      {...makeLongPress("lounge", channelId)}
      className={className}
      {...sidebarRowSelectionProps(selectionChecked)}
    >
      <SidebarRowCheckbox checked={selectionChecked} />
      <LoungeAvatar agentId={agentId} fallbackAvatarUrl={fallbackAvatarUrl} context="sidebar-list" />
      <SidebarItemContent className="items-center">
        <SidebarItemTitle>{title}</SidebarItemTitle>
        {activityMuted && <SidebarActivityMutedMark />}
      </SidebarItemContent>
      {mentioned && (
        <Tooltip content={formatMessage({ id: "layout.sidebar.mentionedYouTitle" })}>
          <SidebarItemIndicator
            className="ml-1"
            data-slot="sidebar-item-indicator"
            role="img"
            data-testid="sidebar-lounge-mention-marker"
            aria-label={formatMessage({ id: "layout.sidebar.mentionedYouAria" })}
          >
            <AtSign />
          </SidebarItemIndicator>
        </Tooltip>
      )}
      {/* After the name and the @, before the count / dot: as a channel row's. */}
      <SidebarBrowserInUseMark inUse={browserInUse} />
      {unread > 0 ? (
        <UnreadCount className="ml-auto" data-testid="sidebar-lounge-unread">
          {capUnread(unread)}
        </UnreadCount>
      ) : showMarkedUnreadDot ? (
        <QuietUnreadDot
          className="ml-auto"
          data-testid="sidebar-marked-unread-dot"
          aria-label={formatMessage({ id: "layout.sidebar.markedUnreadAria" })}
        />
      ) : null}
    </SidebarItem>
  );
});
