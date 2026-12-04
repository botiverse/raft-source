import { SidebarItem } from "@botiverse/raft-ui";
import { useCallback, memo } from "react";
import type { Channel } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import AppBadge from "../../../components/agent/AppBadge";
import { DmPeerAvatarSlot } from "../../../components/layout/DmPeerAvatarSlot";
import { getDmUnreadIndicatorState } from "../../../utils/channelUnreadIndicator";
import { useScopeMarkedUnread } from "../../../store/markedUnreadStore";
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

// DM row (handles both human and agent peers). Used by the DM list and pinned
// human DMs. The context-menu target (`ctxType`/`ctxId`) can differ from the DM
// channel id (e.g. agent DMs target the agent), so it is passed explicitly.
// Agent Lounge v0, default entry: an agent DM's row with `lounge` stands for
// the agent's Lounge too: a click reopens the side last open, the Lounge by
// default (`onSelectLounge`), and its
// unread and @ add the Lounge's (useAgentLoungeRowUnread). Its menu stays the DM's.
export const DmRow = memo(function DmRow({
  dm,
  isAgent,
  peerId,
  displayName,
  description,
  selected,
  menuOpen,
  ctxType,
  ctxId,
  onSelect,
  onContextMenu,
  makeLongPress,
  agentRuntime = null,
  agentExternal = false,
  appBot = false,
  appBotAppName = null,
  browserInUse = null,
  selectionChecked = null,
  lounge = null,
  onSelectLounge,
}: {
  dm: Channel;
  isAgent: boolean;
  peerId: string | null;
  displayName: string;
  description: string | null;
  /** Agent DMs: the agent's runtime id for the row's mono meta (primitive, so memo holds). */
  agentRuntime?: string | null;
  agentExternal?: boolean;
  /** The peer is an App bot (`managedByAppInstallId`): the App badge, no presence light. */
  appBot?: boolean;
  /** Its App's name, for the badge's label and tooltip. */
  appBotAppName?: string | null;
  selected: boolean;
  menuOpen: boolean;
  ctxType: SidebarCtxKind;
  ctxId: string;
  onSelect: (dmId: string, clickCount: number, event?: React.MouseEvent<HTMLButtonElement>) => void;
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
}) {
  // Stryker disable all: visual class-token mutations are equivalent in the DOM oracle; pinned DM profile/source, unread and pin-menu behavior are covered by behavior tests.
  const dmUnread = useMessageStore((s) => s.unreadCounts[dm.id] || 0);
  const dmMarkedUnread = useScopeMarkedUnread(dm.id);
  const loungeUnread = useAgentLoungeRowUnread(lounge);
  const unread = dmUnread + loungeUnread.unread;
  const markedUnread = dmMarkedUnread || loungeUnread.markedUnread;
  // Stryker disable next-line all: pre-existing draft badge logic is outside the workspace mutation corpus.
  const hasDraft = useMessageStore((s) => !!s.drafts[dm.id]);
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (lounge && onSelectLounge) onSelectLounge(lounge, event, dm.id);
      else onSelect(dm.id, event.detail, event);
    },
    [dm.id, lounge, onSelect, onSelectLounge],
  );
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => onContextMenu(event, ctxType, ctxId),
    [ctxId, ctxType, onContextMenu],
  );
  const activityMuted = dm.activityMuted === true;
  // A first visit's read goes out while the mouse rests on the row; a lounge row opens another conversation, so not it.
  const intentPrefetch = useRowIntentPrefetch("dm", lounge ? null : dm.id);
  return (
    <SidebarItem
      data-sidebar-channel-id={dm.id}
      data-slot="sidebar-item"
      active={selected}
      tone={activityMuted ? "muted" : getDmUnreadIndicatorState({ unread, markedUnread, activityMuted }).unreadTone ? "unread" : "default"}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      {...intentPrefetch}
      {...makeLongPress(ctxType, ctxId)}
      className={sidebarItemClass(selected, menuOpen, selectionChecked === true)}
      {...sidebarRowSelectionProps(selectionChecked)}
    >
      <SidebarRowCheckbox checked={selectionChecked} />
      <SidebarPeerRowBody
        // The peer's face is read live (agent directory / member list), so a
        // changed or reset avatar shows at once; the DM's snapshot is the fallback.
        avatar={(
          <DmPeerAvatarSlot
            context="sidebar-list"
            peerType={dm.peerType}
            peerId={dm.peerId}
            peerAvatarUrl={dm.peerAvatarUrl}
            badge={isAgent && peerId && !appBot ? <SidebarAgentActivityBadge agentId={peerId} /> : undefined}
          />
        )}
        displayName={displayName}
        nameBadge={isAgent && appBot ? <AppBadge className="shrink-0" appName={appBotAppName} botName={displayName} compactInNarrowSidebar /> : null}
        description={description}
        unread={unread}
        dmSideUnread={lounge ? dmUnread : undefined}
        loungeSideUnread={lounge ? loungeUnread.unread : undefined}
        markedUnread={markedUnread}
        mentioned={loungeUnread.mentioned}
        hasDraft={hasDraft}
        activityMuted={activityMuted}
        browserInUse={browserInUse}
        // An App bot runs on no runtime: no "External agent" label.
        agentMeta={isAgent && peerId && !appBot ? <SidebarAgentMeta agentId={peerId} runtime={agentRuntime} external={agentExternal} /> : null}
      />
    </SidebarItem>
  );
  // Stryker restore all
});
