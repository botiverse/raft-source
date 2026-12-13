import { SidebarItemContent, SidebarItemCount, SidebarItemIndicator, SidebarItemMeta, SidebarItemMetaIcon, SidebarItemSubtitle, SidebarItemTitle } from "@botiverse/raft-ui";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { AtSign, Pencil } from "lucide-react";
import { PrivateIcon } from "@botiverse/ricons";
import { AgentLoungeIcon } from "../../../components/agent/agentLounge";
import Tooltip from "../../../components/ui/Tooltip";
import { getDmUnreadIndicatorState } from "../../../utils/channelUnreadIndicator";
import { useAppearanceStore } from "../../../store/appearanceStore";
import { QuietUnreadDot } from "../../../components/layout/QuietUnreadDot";
import { SIDEBAR_ROW_CONTENT_CLASS, SIDEBAR_ROW_DESCRIPTION_CLASS, SIDEBAR_ROW_MARKS_CLASS, SIDEBAR_ROW_TRAILING_CLASS } from "./sidebarRowClasses";
import { SidebarActivityMutedMark } from "./SidebarActivityMutedMark";
import { SidebarBrowserInUseMark } from "./SidebarBrowserInUseMark";
import type { SidebarBrowserInUse } from "./SidebarBrowserInUseMark";

/**
 * What every person or agent conversation row shows, in whichever section it
 * is listed (Direct Messages, Pinned, a custom section): the identity sticker,
 * then raft-ui's row content (the name on one line with an ellipsis, its
 * description after it, the name capped at 70% so the description still
 * shows), then the unread count, or the draft mark and the agent's meta. DmRow
 * and AgentDmRow differ only in what they subscribe to and draw through this,
 * so the same conversation cannot look different from one section to another.
 * An App's row carries the App badge right after its name (`nameBadge`):
 * beside the title, not inside it, so a long name truncates and the badge stays. It runs on no runtime, so its
 * caller passes no agent meta. The name wins over the description: the
 * description (raft-ui: flex-1 from no basis, shrink-1000) only takes the room
 * the name leaves, and with a badge the name keeps at least 3ch, so the badge
 * can never squeeze it to nothing. A muted DM (only one with an App bot can be
 * muted) carries a muted channel row's bell-off and grey count. An agent's
 * row that also stands for its Lounge (Agent Lounge v0) shows the Lounge's @
 * (`mentioned`) before the count, as the Lounge's own row did. Settings ›
 * Appearance › Show member descriptions off hides the description here too,
 * as it does beside a message's author (#triage:#621).
 * Such a row's count says where its unread is (`dmSideUnread` / `loungeSideUnread`, #proj-desktop:#59):
 * one count per side that has any, the DM's after a lock and the Lounge's
 * after the Lounge's sofa; both have unread, two counts side by side. Unread
 * that belongs to neither side shows as the plain total with no icon. In the
 * conversation, the head's switcher carries the other side's count.
 */
export function SidebarPeerRowBody({ avatar, displayName, nameBadge, description, unread, dmSideUnread, loungeSideUnread, markedUnread = false, mentioned = false, hasDraft, agentMeta, activityMuted = false, browserInUse = null }: {
  avatar: ReactNode;
  displayName: ReactNode;
  nameBadge?: ReactNode;
  description: string | null | undefined;
  unread: number;
  /** The row stands for the agent's DM and its Lounge (both given): `unread` split by side, one count each. */
  dmSideUnread?: number;
  loungeSideUnread?: number;
  /** Marked unread with nothing countable: the quiet pixel in place of a count. */
  markedUnread?: boolean;
  /** You were mentioned in the agent's Lounge this row also stands for: the @ marker. */
  mentioned?: boolean;
  hasDraft: boolean;
  agentMeta: ReactNode;
  activityMuted?: boolean;
  /** The built-in browser's kept pages of this conversation use a device or play sound (SidebarBrowserInUseMark). */
  browserInUse?: SidebarBrowserInUse | null;
}) {
  const { formatMessage } = useIntl();
  const showDescription = useAppearanceStore((s) => s.showSenderDescription);
  // Muted unread is a grey mono number (`.rf-count`), not the pink badge.
  const { showQuietUnreadCount, showMarkedUnreadDot } = getDmUnreadIndicatorState({ unread, markedUnread, activityMuted });
  const UnreadCount = showQuietUnreadCount ? SidebarItemMeta : SidebarItemCount;
  // No count and no dot: the agent's meta, after the draft pencil.
  const showsMeta = unread <= 0 && !showMarkedUnreadDot;
  // First in the trailing column: before the count / dot / pencil and the agent meta.
  const marks = (
    <>
      <SidebarBrowserInUseMark inUse={browserInUse} />
      {mentioned && (
        <Tooltip content={formatMessage({ id: "layout.sidebar.mentionedYouTitle" })}>
          <SidebarItemIndicator
            data-slot="sidebar-item-indicator"
            role="img"
            data-testid="sidebar-agent-mention-marker"
            aria-label={formatMessage({ id: "layout.sidebar.mentionedYouAria" })}
          >
            <AtSign />
          </SidebarItemIndicator>
        </Tooltip>
      )}
    </>
  );
  return (
    <>
      {avatar}
      <SidebarItemContent className={SIDEBAR_ROW_CONTENT_CLASS}>
        {/* Unread is the row's `tone="unread"` (raft-ui SidebarItem): a 700 name. */}
        <SidebarItemTitle className={nameBadge ? "min-w-[3ch]" : undefined}>{displayName}</SidebarItemTitle>
        {nameBadge}
        {activityMuted && <SidebarActivityMutedMark />}
        {showDescription && description ? <SidebarItemSubtitle className={SIDEBAR_ROW_DESCRIPTION_CLASS} data-sidebar-row-description="">{description}</SidebarItemSubtitle> : null}
      </SidebarItemContent>
      {showsMeta ? (
        <>
          {/* The marks beside the meta never shrink: the meta (an agent's status) gives way, never them. */}
          <span className={SIDEBAR_ROW_MARKS_CLASS}>
            {marks}
            {hasDraft && <SidebarItemMetaIcon><Pencil /></SidebarItemMetaIcon>}
          </span>
          <span className={SIDEBAR_ROW_TRAILING_CLASS}>{agentMeta}</span>
        </>
      ) : (
        <span className={SIDEBAR_ROW_TRAILING_CLASS}>
          {marks}
          {unread > 0 && dmSideUnread !== undefined && loungeSideUnread !== undefined ? (
            dmSideUnread > 0 || loungeSideUnread > 0 ? (
              <>
                {dmSideUnread > 0 && <SideCount Count={UnreadCount} side="private" count={dmSideUnread} />}
                {loungeSideUnread > 0 && <SideCount Count={SidebarItemCount} side="lounge" count={loungeSideUnread} />}
              </>
            ) : (
              <NoSideCount Count={UnreadCount} count={unread} />
            )
          ) : unread > 0 ? (
            <UnreadCount>
              {/* Stryker disable all: pre-existing unread cap is outside the workspace mutation corpus. */}
              {unread > 99 ? "99+" : unread}
              {/* Stryker restore all */}
            </UnreadCount>
          ) : (
            <QuietUnreadDot
              data-testid="sidebar-marked-unread-dot"
              aria-label={formatMessage({ id: "layout.sidebar.markedUnreadAria" })}
            />
          )}
        </span>
      )}
    </>
  );
}

const capUnread = (count: number) => (count > 99 ? "99+" : count);

/**
 * One side's count on an agent's row (#proj-desktop:#59): the side's icon, then its number (raft-ui
 * SidebarItemThreadCount's shape: a 12px icon before the count), the side named for a screen reader.
 */
function SideCount({ Count, side, count }: { Count: typeof SidebarItemCount; side: "private" | "lounge"; count: number }) {
  const { formatMessage } = useIntl();
  const Icon = side === "private" ? PrivateIcon : AgentLoungeIcon;
  return (
    <Count data-testid={`sidebar-agent-unread-${side}`}>
      <span className="inline-flex items-center gap-0.5 [&>svg]:size-3 [&>svg]:shrink-0">
        <Icon aria-hidden strokeWidth={1.75} />
        <span aria-hidden>{capUnread(count)}</span>
        <span className="sr-only">{formatMessage({ id: side === "private" ? "agent.lounge.switch.trigger.privateUnread" : "agent.lounge.switch.trigger.loungeUnread" }, { count })}</span>
      </span>
    </Count>
  );
}

/** Unread on an agent's row that belongs to neither side: the plain total, no icon, never nothing. */
function NoSideCount({ Count, count }: { Count: typeof SidebarItemCount; count: number }) {
  const { formatMessage } = useIntl();
  return (
    <Count data-testid="sidebar-agent-unread-total">
      <span aria-hidden>{capUnread(count)}</span>
      <span className="sr-only">{formatMessage({ id: "agent.lounge.switch.unread" }, { count })}</span>
    </Count>
  );
}
