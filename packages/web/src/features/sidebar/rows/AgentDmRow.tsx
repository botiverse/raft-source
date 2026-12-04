import { SidebarItem } from "@botiverse/raft-ui";
import { useCallback, memo } from "react";
import type { Agent } from "../../../store/agentStore";
import { useMessageStore } from "../../../store/messageStore";
import AppBadge from "../../../components/agent/AppBadge";
import AvatarSlot from "../../../components/ui/AvatarSlot";
import { resolveAgentDmProfileSource } from "../../../components/layout/agentDmProfileSource";
import { getDmUnreadIndicatorState } from "../../../utils/channelUnreadIndicator";
import { useScopeMarkedUnread } from "../../../store/markedUnreadStore";
import { isExternalAgentRuntime } from "@botiverse/raft-shared";
import type { SidebarCtxKind, SidebarLongPress } from "../sidebarContextMenu";
import { SidebarRowCheckbox } from "./SidebarRowCheckbox";
import { sidebarRowSelectionProps } from "./sidebarRowSelection";
import type { SidebarRowSelectionChecked } from "./sidebarRowSelection";
import { sidebarItemClass } from "./sidebarRowClasses";
import { useRowIntentPrefetch } from "./useRowIntentPrefetch";
import { SidebarAgentActivityBadge } from "./SidebarAgentActivityBadge";
import { SidebarAgentMeta } from "./SidebarAgentMeta";
import { SidebarPeerRowBody } from "./SidebarPeerRowBody";
import type { SidebarBrowserInUse } from "./SidebarBrowserInUseMark";
import type { SidebarAgentLounge } from "../sidebarDisplayItems";
import { useAgentLoungeRowUnread } from "./useAgentLoungeRowUnread";

// Pinned agent DM row — keyed off the agent entity; subscribes to the agent's
// DM channel unread (if a DM channel exists yet).
// Agent Lounge v0, default entry: with `lounge` it stands for the agent's
// Lounge too (a click reopens the side last open, the Lounge by default;
// unread and @ add the Lounge's). Drawn
// for a Lounge that has no DM row to stand in (a Lounge row's place), it
// carries the Lounge's menu (`ctxType`/`ctxId` "lounge") and channel id.
export const AgentDmRow = memo(function AgentDmRow({
  agent,
  dmId,
  activityMuted = false,
  selected,
  menuOpen,
  onSelect,
  onContextMenu,
  makeLongPress,
  browserInUse = null,
  selectionChecked = null,
  lounge = null,
  onSelectLounge,
  ctxType = "agent",
  ctxId,
  channelId,
}: {
  agent: Agent;
  dmId: string | undefined;
  /** The DM's Activity is muted (primitive, so memo holds). */
  activityMuted?: boolean;
  selected: boolean;
  menuOpen: boolean;
  onSelect: (agent: Agent, dmId: string | undefined, clickCount: number, event?: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: React.MouseEvent, type: SidebarCtxKind, id: string) => void;
  makeLongPress: (type: SidebarCtxKind, id: string) => SidebarLongPress;
  /** The built-in browser's kept pages of this conversation use a device or play sound (stable object: memo). */
  browserInUse?: SidebarBrowserInUse | null;
  /** Multi-select mode: ticked or not while the sidebar is selecting; null otherwise. */
  selectionChecked?: SidebarRowSelectionChecked;
  /** The agent's row also stands for its Lounge (stable object from useSidebarItems: memo). */
  lounge?: SidebarAgentLounge | null;
  /** `dmId`: the agent's DM, which the row reopens when it was the side last open (handleSelectAgentLounge). */
  onSelectLounge?: (lounge: SidebarAgentLounge, event?: React.MouseEvent<HTMLButtonElement>, dmId?: string) => void;
  /** The menu's target; default the agent. */
  ctxType?: SidebarCtxKind;
  ctxId?: string;
  /** The row's channel id when not the DM's (a Lounge drawn as its agent's row). */
  channelId?: string;
}) {
  // Stryker disable all: visual class-token mutations are equivalent in the DOM oracle; agent DM profile/source, unread and pin-menu behavior are covered by behavior tests.
  const dmUnread = useMessageStore((s) => (dmId ? s.unreadCounts[dmId] || 0 : 0));
  const dmMarkedUnread = useScopeMarkedUnread(dmId);
  const loungeUnread = useAgentLoungeRowUnread(lounge);
  const unread = dmUnread + loungeUnread.unread;
  const markedUnread = dmMarkedUnread || loungeUnread.markedUnread;
  const menuId = ctxId ?? agent.id;
  const hasDraft = useMessageStore((s) => (dmId ? !!s.drafts[dmId] : false));
  const { displayName, description, avatarUrl } = resolveAgentDmProfileSource(agent);
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (lounge && onSelectLounge) onSelectLounge(lounge, event, dmId);
      else onSelect(agent, dmId, event.detail, event);
    },
    [agent, dmId, lounge, onSelect, onSelectLounge],
  );
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => onContextMenu(event, ctxType, menuId),
    [ctxType, menuId, onContextMenu],
  );
  // A first visit's read goes out while the mouse rests on the row; not before the DM exists, nor for a lounge row.
  const intentPrefetch = useRowIntentPrefetch("dm", lounge ? null : dmId ?? null);
  return (
    <SidebarItem
      // The ordinary DM row publishes this too. Without it, the same pinned
      // conversation would gain or lose its channel identity purely from whether
      // the agent is still in the client's agent list — `pinnedItems` picks this
      // renderer on a cache hit and the DM renderer on a miss. Omitted when the
      // agent has no DM channel yet, since there is no channel to name.
      data-sidebar-channel-id={channelId ?? dmId}
      data-slot="sidebar-item"
      active={selected}
      tone={activityMuted ? "muted" : getDmUnreadIndicatorState({ unread, markedUnread, activityMuted }).unreadTone ? "unread" : "default"}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      {...intentPrefetch}
      {...makeLongPress(ctxType, menuId)}
      className={sidebarItemClass(selected, menuOpen, selectionChecked === true)}
      {...sidebarRowSelectionProps(selectionChecked)}
    >
      <SidebarRowCheckbox checked={selectionChecked} />
      <SidebarPeerRowBody
        avatar={(
          <AvatarSlot
            context="sidebar-list"
            type="agent"
            agentAvatarUrl={avatarUrl}
            badge={agent.managedByAppInstallId ? undefined : <SidebarAgentActivityBadge agentId={agent.id} />}
          />
        )}
        displayName={displayName}
        nameBadge={agent.managedByAppInstallId
          ? <AppBadge className="shrink-0" appName={agent.managedByApp?.name} botName={displayName} compactInNarrowSidebar />
          : null}
        description={description}
        unread={unread}
        dmSideUnread={lounge ? dmUnread : undefined}
        loungeSideUnread={lounge ? loungeUnread.unread : undefined}
        markedUnread={markedUnread}
        mentioned={loungeUnread.mentioned}
        hasDraft={hasDraft}
        activityMuted={activityMuted}
        browserInUse={browserInUse}
        agentMeta={agent.managedByAppInstallId
          ? null
          : <SidebarAgentMeta agentId={agent.id} runtime={agent.runtime} external={agent.external === true || isExternalAgentRuntime(agent.runtime)} />}
      />
    </SidebarItem>
  );
  // Stryker restore all
});
