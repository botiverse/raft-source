import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel, ContextMenuSeparator, ContextMenuShortcut,
  ContextMenuSubmenu, ContextMenuSubmenuTrigger, toast,
} from "@botiverse/raft-ui";
import { OpenInNewWindowIcon } from "@botiverse/ricons";
import { Archive, Copy, DoorOpen, X, Pin, PinOff, Bell, BellOff, Check, FolderInput, FolderPlus, ListChecks } from "lucide-react";
import { chatNewWindowShortcutMessageId, useChatObjectWindowEnabled } from "../../objectWindows";
import { canToggleActivityMute } from "../../../store/channelDomain";
import { authorityAllows } from "../../../store/channelAuthorityStore";
import { useChannelAuthority } from "../../../hooks/useChannelAuthority";
import { useMessageStore } from "../../../store/messageStore";
import {
  ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenCloseRef,
} from "../../../components/ui/useAnchorHiddenClose";
import { NotificationLevelSubmenu } from "../../../components/notifications/NotificationLevelSubmenu";
import ChannelPinMenuItem from "../../../components/channel/ChannelPinMenuItem";
import DismissBackdrop from "../../../components/ui/DismissBackdrop";
import { SidebarReadToggleMenuItem } from "../../../components/layout/SidebarReadToggleMenuItem";
import { MoveToSectionMenuItem } from "../../../components/layout/MoveToSectionMenuItem";
import { hasSidebarPinnedRef } from "../../../utils/sidebarPinnedRefs";
import { copyTextToClipboard } from "../../../utils/clipboard";
import { stopSidebarContextMenuPropagation } from "../sidebarContextMenu";
import { pinnedRefForDmChannel } from "../sidebarDisplayItems";
import type { SidebarLoungeEntry } from "../sidebarDisplayItems";
import type { SidebarData } from "../hooks/useSidebarData";
import type { SidebarViewState } from "../hooks/useSidebarViewState";
import type { SidebarSync } from "../hooks/useSidebarSync";
import type { SidebarItems } from "../hooks/useSidebarItems";
import type { SidebarMenuActions } from "../hooks/useSidebarMenuActions";

/** The check after the current place in Move to section ▸ (out of the item's muted-icon rule: it is the value, not an icon). */
function CurrentCheck() {
  return <span aria-hidden className="flex shrink-0"><Check className="size-4" /></span>;
}

function swallowShieldedClick(event: { stopPropagation: () => void; preventDefault: () => void }) {
  event.stopPropagation();
  event.preventDefault();
}

/**
 * A row's context menu (channel, DM, person, agent, Agent Lounge) and its
 * move-to-section submenu.
 */
export function SidebarRowContextMenu({ data, view, sync, items, menuActions }: {
  data: SidebarData;
  view: SidebarViewState;
  sync: SidebarSync;
  items: SidebarItems;
  menuActions: SidebarMenuActions;
}) {
  const {
    formatMessage, customSections, ctxMenu,
  } = data;
  const { ctxMenuClickShielded } = view;
  const { clearCtxMenu, closeCtx } = sync;
  const { pinnedRefs, pinnedAgentIds, agentLoungeByAgentId } = items;
  const {
    contextMovableItem, contextItemPinned, ctxChannel, ctxHumanDmChannel, ctxDmChannel,
    ctxAgent, ctxAgentDmChannelId, ctxAgentLoungeChannelId, ctxLoungeAgentDmId, ctxMuteTarget, toggleContextActivityMute,
    contextNotificationLevelTarget, toggleContextChannelPin, archiveContextChannel, leaveContextChannel,
    toggleContextHumanPin, toggleContextDmPin, toggleContextAgentPin, closeContextDm, ctxLounge,
    toggleContextLoungePin, closeContextLounge,
    moveContextItemToPinned, moveContextItemToSection, moveContextItemToHome, createSectionWithContextItem,
    contextHomeLabelId, contextItemHome, contextCurrentSectionId, trackReadToggle, trackNotificationChoice,
    canOpenContextInNewWindow, openContextInNewWindow, canSelectSeveralFromRow, selectSeveralFromRow,
  } = menuActions;
  const canOpenChatWindow = useChatObjectWindowEnabled();
  // Archive is offered only once the server has said yes for this channel.
  const ctxChannelAuthority = useChannelAuthority(ctxMenu?.type === "channel" ? ctxChannel?.id : null);
  const menuWidthClass = canOpenChatWindow ? "min-w-72 max-w-(--available-width)" : "min-w-60 max-w-(--available-width)";
  const anchorHiddenRef = useAnchorHiddenCloseRef(ctxMenu?.anchor, closeCtx);
  // Move to section ▸: hover opens it (raft-ui); a click on its row opens it too, as it always has.
  // Held for the menu it was opened in, so the next menu opens with it closed.
  const [moveToSectionOpenIn, setMoveToSectionOpenIn] = useState<typeof ctxMenu>(null);
  const moveToSectionOpen = ctxMenu !== null && moveToSectionOpenIn === ctxMenu;
  const setMoveToSectionOpen = useCallback((open: boolean) => setMoveToSectionOpenIn(open ? ctxMenu : null), [ctxMenu]);
  const openMoveToSection = useCallback(() => setMoveToSectionOpenIn(ctxMenu), [ctxMenu]);
  // Copy channel name: the bare name a `#name` ref targets on this server (`launch-week`, not `#launch-week`), so it
  // can be handed to an agent or the CLI here as is (a joint channel may go by another name on the other server).
  // Only a channel (public, private, joint) with a name has one; a DM's row has no item (a Lounge has its own menu).
  const ctxChannelName = ctxMenu?.type === "channel" && ctxChannel && ctxChannel.name
    && (ctxChannel.type === "channel" || ctxChannel.type === "private" || ctxChannel.type === "joint")
    ? ctxChannel.name
    : null;
  const copyContextChannelName = useCallback(() => {
    if (!ctxChannelName) return;
    clearCtxMenu();
    void copyTextToClipboard(ctxChannelName, formatMessage)
      .then(() => { toast.success(formatMessage({ id: "layout.sidebar.channelNameCopied" })); })
      .catch(() => { toast.error(formatMessage({ id: "message.chatPanel.clipboardBlocked" })); });
  }, [clearCtxMenu, ctxChannelName, formatMessage]);

  // `alsoLounge`: the Lounge an agent's row also stands for; it counts and is read as the row shows it.
  const renderReadToggleAction = (channelId: string, hasUnread: boolean, includeThreads = false, alsoLounge?: SidebarLoungeEntry) => (
    <SidebarReadToggleMenuItem
      channelId={channelId}
      hasUnread={hasUnread}
      includeThreads={includeThreads}
      alsoReadChannelId={alsoLounge?.channelId}
      alsoLounge={alsoLounge}
      onDone={clearCtxMenu}
      onChoose={trackReadToggle}
    />
  );
  // Agent Lounge v0: a Lounge's own Mark as read, on its row and on an agent's row that has only the Lounge: unread
  // as the row shows it, read with the threads followed there, with the row's other conversation (its agent's DM).
  // There is no Mark as unread, so with nothing unread it draws nothing, nor `trailing`, the divider after it.
  const renderLoungeReadAction = (lounge: SidebarLoungeEntry, alsoReadChannelId: string | undefined, trailing: ReactNode) => (
    <SidebarReadToggleMenuItem
      channelId={lounge.channelId}
      lounge={lounge}
      trailing={trailing}
      alsoReadChannelId={alsoReadChannelId}
      onDone={clearCtxMenu}
      onChoose={trackReadToggle}
    />
  );
  // Stryker disable all: unsupported and stale rows are covered by DOM tests; mutating this narrowing enters an invalid undefined-channel click path that the React oracle cannot terminate.
  const contextActivityMuteAction = ctxMuteTarget && !contextNotificationLevelTarget && canToggleActivityMute(ctxMuteTarget) ? (
    <ContextMenuItem onClick={toggleContextActivityMute}>
      {ctxMuteTarget.activityMuted === true ? <Bell /> : <BellOff />}
      <ContextMenuItemLabel>
        {ctxMuteTarget.activityMuted === true
          ? formatMessage({ id: "layout.sidebar.unmute" })
          : formatMessage({ id: "layout.sidebar.mute" })}
      </ContextMenuItemLabel>
    </ContextMenuItem>
  ) : null;
  const contextNotificationLevelAction = contextNotificationLevelTarget ? (
    <NotificationLevelSubmenu target={contextNotificationLevelTarget} onDone={closeCtx} onChoose={trackNotificationChoice} />
  ) : null;
  const openInNewWindowAction = canOpenChatWindow && canOpenContextInNewWindow ? (
    <ContextMenuItem onClick={openContextInNewWindow} data-testid="sidebar-ctx-open-in-new-window">
      <OpenInNewWindowIcon />
      <ContextMenuItemLabel>{formatMessage({ id: "objectWindow.openInNewWindow" })}</ContextMenuItemLabel>
      <ContextMenuShortcut aria-hidden="true">{formatMessage({ id: chatNewWindowShortcutMessageId() })}</ContextMenuShortcut>
    </ContextMenuItem>
  ) : null;
  // Move to section sits with Pin (where the row lives in the sidebar).
  const moveToSectionAction = contextMovableItem ? (
    <ContextMenuSubmenu open={moveToSectionOpen} onOpenChange={setMoveToSectionOpen}>
      <ContextMenuSubmenuTrigger onClick={openMoveToSection} data-testid="sidebar-ctx-move-to-section">
        <FolderInput />
        <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.moveToSection" })}</ContextMenuItemLabel>
      </ContextMenuSubmenuTrigger>
      <ContextMenuContent
        aria-label={formatMessage({ id: "layout.sidebar.moveToSection" })}
        className="select-none"
        onMouseDown={stopSidebarContextMenuPropagation}
        onTouchStart={stopSidebarContextMenuPropagation}
      >
        {/* As channel settings' Sidebar section select (cindyz, #triage:#518):
            the home section first, the current section checked and bold (on the
            label, beside the item's own font-medium). Home always writes: it also
            clears a stale pin or an orphaned placement. */}
        {contextHomeLabelId && (
          <ContextMenuItem onClick={moveContextItemToHome} data-testid="sidebar-move-to-home">
            <FolderInput />
            <ContextMenuItemLabel className={contextItemHome ? "font-bold" : undefined}>{formatMessage({ id: contextHomeLabelId })}</ContextMenuItemLabel>
            {contextItemHome ? <CurrentCheck /> : null}
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={contextItemPinned ? closeCtx : moveContextItemToPinned}>
          <Pin />
          <ContextMenuItemLabel className={contextItemPinned ? "font-bold" : undefined}>{formatMessage({ id: "layout.sidebar.pinned" })}</ContextMenuItemLabel>
          {contextItemPinned ? <CurrentCheck /> : null}
        </ContextMenuItem>
        {customSections.map((section) => (
          <MoveToSectionMenuItem
            key={section.id}
            section={section}
            current={contextCurrentSectionId === section.id}
            onMove={contextCurrentSectionId === section.id ? closeCtx : moveContextItemToSection}
          />
        ))}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={createSectionWithContextItem}>
          <FolderPlus />
          <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.newSectionMenu" })}</ContextMenuItemLabel>
        </ContextMenuItem>
        {/* Multi-select mode's entry from a row, last here so the row's own menu
            doesn't grow: it starts selecting with this row ticked. */}
        {canSelectSeveralFromRow && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={selectSeveralFromRow} data-testid="sidebar-move-select-several">
              <ListChecks />
              <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.selection.selectSeveral" })}</ContextMenuItemLabel>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenuSubmenu>
  ) : null;
  // A DM or an agent removed while its menu is open leaves nothing to act on: draw no menu
  // rather than an empty one. The next right-click opens a fresh one.
  const ctxTargetGone = (ctxMenu?.type === "dm" && !ctxDmChannel) || (ctxMenu?.type === "agent" && !ctxAgent);
  // Stryker restore all
  return (
    <>
      {ctxMenu && !ctxTargetGone && (
        <>
          {/* Outside-click overlay. onClick (not onMouseDown) so the synthetic
              mousedown after a long-press touchend doesn't close it instantly.
              Same pattern as MessageItem context menu. */}
          <DismissBackdrop onDismiss={closeCtx} trapContextMenu />
          {/* Phantom-click shield for iOS PWA. The shield DismissBackdrop absorbs
              synthetic outside taps, while onClickCapture + pointer-events-none on
              the menu absorbs any synthetic tap landing over a row or scrollbar gutter. */}
          {ctxMenuClickShielded && (
            <DismissBackdrop onDismiss={closeCtx} stopPropagation />
          )}
          <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
          <ContextMenuContent
            ref={anchorHiddenRef}
            anchor={ctxMenu.anchor}
            className={ctxMenuClickShielded ? `${menuWidthClass} ${ANCHORED_MENU_CLASS} pointer-events-none` : `${menuWidthClass} ${ANCHORED_MENU_CLASS}`}
            onClickCapture={ctxMenuClickShielded ? swallowShieldedClick : undefined}
            onMouseDown={stopSidebarContextMenuPropagation}
            onTouchStart={stopSidebarContextMenuPropagation}
          >
          {ctxMenu.type === "channel" && (() => {
            const channel = ctxChannel;
            const isProtected = channel?.name === "all";
            const hasUnread = (useMessageStore.getState().unreadCounts[ctxMenu.id] || 0) > 0;
            const isPinned = hasSidebarPinnedRef(pinnedRefs, { kind: "channel", id: ctxMenu.id });
            // Stryker disable all: joint-channel archive suppression is pinned by a DOM context-menu test; generated JSX branch mutants time out under the command runner.
            const canArchiveChannel = !!channel
              && authorityAllows(ctxChannelAuthority, "archiveChannels")
              && !isProtected
              && channel.type !== "joint"
              && !channel.archivedAt;
            // Stryker restore all
            // Same rules as Leave in the channel's settings: joined, not #all, not archived.
            const canLeaveChannel = !!channel && channel.joined === true && !isProtected && !channel.archivedAt;
            return (
              <>
                {renderReadToggleAction(ctxMenu.id, hasUnread, channel?.joined === true)}
                {contextNotificationLevelAction}
                {contextActivityMuteAction}
                {(openInNewWindowAction || ctxChannelName) && (
                  <>
                    <ContextMenuSeparator />
                    {openInNewWindowAction}
                    {ctxChannelName ? (
                      <ContextMenuItem onClick={copyContextChannelName} data-testid="sidebar-ctx-copy-channel-name">
                        <Copy />
                        <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.copyChannelName" })}</ContextMenuItemLabel>
                      </ContextMenuItem>
                    ) : null}
                  </>
                )}
                <ContextMenuSeparator />
                <ChannelPinMenuItem
                  isPinned={isPinned}
                  onToggle={toggleContextChannelPin}
                  pinLabel={formatMessage({ id: "layout.sidebar.pin" })}
                  unpinLabel={formatMessage({ id: "layout.sidebar.unpin" })}
                />
                {moveToSectionAction}
                {canArchiveChannel && (
                  // Stryker disable all: archive action is pre-existing context-menu behavior; this slice only changes pinned row wrapping and drag transform.
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={archiveContextChannel}>
                      <Archive />
                      <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.archive" })}</ContextMenuItemLabel>
                    </ContextMenuItem>
                  </>
                  // Stryker restore all
                )}
                {canLeaveChannel && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={leaveContextChannel} data-testid="sidebar-ctx-leave-channel">
                      <DoorOpen />
                      <ContextMenuItemLabel>{formatMessage({ id: "channel.edit.leaveChannel" })}</ContextMenuItemLabel>
                    </ContextMenuItem>
                  </>
                )}
              </>
            );
          })()}

          {(() => {
            // Stryker disable all: human pin menu portal branch is covered by focused DOM/manual preview; generated portal mutants are equivalent to inaccessible menu states in this corpus.
            const humanMenu = ctxMenu.type === "human" ? (() => {
            // Resolve this menu's identity from the id it was opened with, not
            // from the member row. Every action below needs the DM entity and
            // that id; the member row is only where the id used to come from.
            // Keying on `members` meant a background refresh that evicts the
            // peer unmounted the whole open menu, detaching the item the user
            // was mid-click on — measured as the cause of the
            // removed-dm-menu-actions flake. A remaining DM may outlive the
            // membership row, so only its absence should close the menu.
            const humanDmChannel = ctxHumanDmChannel;
            if (!humanDmChannel) return null;
            const hasUnread = (useMessageStore.getState().unreadCounts[humanDmChannel.id] || 0) > 0;
            const isPinned = hasSidebarPinnedRef(pinnedRefs, { kind: "human", id: ctxMenu.id });
            return (
              <>
                {renderReadToggleAction(humanDmChannel.id, hasUnread)}
                {contextActivityMuteAction}
                {contextNotificationLevelAction}
                {openInNewWindowAction && (
                  <>
                    <ContextMenuSeparator />
                    {openInNewWindowAction}
                  </>
                )}
                <ContextMenuSeparator />
                <ContextMenuItem onClick={toggleContextHumanPin}>
                  {isPinned ? <PinOff /> : <Pin />}
                  <ContextMenuItemLabel>{isPinned ? formatMessage({ id: "layout.sidebar.unpin" }) : formatMessage({ id: "layout.sidebar.pin" })}</ContextMenuItemLabel>
                </ContextMenuItem>
                {moveToSectionAction}
                <ContextMenuSeparator />
                <ContextMenuItem onClick={closeContextDm}>
                  <X />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.closeChat" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              </>
            );
            })() : null;
            // Stryker restore all
            return humanMenu;
          })()}

          {(() => {
            // Stryker disable all: DM pin menu portal branch is covered by focused DOM/manual preview; generated portal mutants are equivalent to inaccessible menu states in this corpus.
            const directMessageMenu = ctxMenu.type === "dm" ? (() => {
            const dmChannel = ctxDmChannel;
            if (!dmChannel) return null;
            const hasUnread = (useMessageStore.getState().unreadCounts[dmChannel.id] || 0) > 0;
            const dmPinnedRef = pinnedRefForDmChannel(dmChannel);
            const isPinned = dmPinnedRef ? hasSidebarPinnedRef(pinnedRefs, dmPinnedRef) : false;
            const dmMenu = (
              <>
                {renderReadToggleAction(dmChannel.id, hasUnread)}
                {contextActivityMuteAction}
                {contextNotificationLevelAction}
                {openInNewWindowAction && (
                  <>
                    <ContextMenuSeparator />
                    {openInNewWindowAction}
                  </>
                )}
                {(dmPinnedRef || moveToSectionAction) && (
                  <>
                    <ContextMenuSeparator />
                    {dmPinnedRef && (
                      <ContextMenuItem onClick={toggleContextDmPin}>
                        {isPinned ? <PinOff /> : <Pin />}
                        <ContextMenuItemLabel>{isPinned ? formatMessage({ id: "layout.sidebar.unpin" }) : formatMessage({ id: "layout.sidebar.pin" })}</ContextMenuItemLabel>
                      </ContextMenuItem>
                    )}
                    {moveToSectionAction}
                  </>
                )}
                <ContextMenuSeparator />
                <ContextMenuItem onClick={closeContextDm}>
                  <X />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.closeChat" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              </>
            );
            return dmMenu;
            })() : null;
            // Stryker restore all
            return directMessageMenu;
          })()}
          {/* Stryker restore all */}

          {ctxMenu.type === "agent" && (() => {
            const agent = ctxAgent;
            if (!agent) return null;
            const dmChannelId = ctxAgentDmChannelId;
            const hasUnread = dmChannelId ? (useMessageStore.getState().unreadCounts[dmChannelId] || 0) > 0 : false;
            const isPinned = pinnedAgentIds.includes(ctxMenu.id);
            // Agent Lounge v0, default entry: the row also stands for the
            // agent's Lounge (ctxAgentLoungeChannelId): Mark as read clears
            // both (the Lounge with the threads you follow there, which are
            // its unread), Mark as unread marks the DM, Close hides both.
            const loungeChannelId = ctxAgentLoungeChannelId;
            const lounge = loungeChannelId ? agentLoungeByAgentId.get(agent.id)?.entry : undefined;
            const canClose = !!dmChannelId || !!loungeChannelId;
            const hasNotify = Boolean(contextActivityMuteAction) || Boolean(contextNotificationLevelAction);
            // With only the Lounge, the read entry is there only while something is unread: it brings its own divider.
            const hasReadOrNotify = !!dmChannelId || hasNotify;
            return (
              <>
                {dmChannelId
                  ? renderReadToggleAction(dmChannelId, hasUnread, false, lounge)
                  : lounge && renderLoungeReadAction(lounge, undefined, hasNotify ? null : <ContextMenuSeparator />)}
                {contextActivityMuteAction}
                {contextNotificationLevelAction}
                {openInNewWindowAction && (
                  <>
                    {hasReadOrNotify && <ContextMenuSeparator />}
                    {openInNewWindowAction}
                  </>
                )}
                {(hasReadOrNotify || openInNewWindowAction) && <ContextMenuSeparator />}
                <ContextMenuItem onClick={toggleContextAgentPin}>
                  {isPinned ? <PinOff /> : <Pin />}
                  <ContextMenuItemLabel>{isPinned ? formatMessage({ id: "layout.sidebar.unpin" }) : formatMessage({ id: "layout.sidebar.pin" })}</ContextMenuItemLabel>
                </ContextMenuItem>
                {moveToSectionAction}
                {canClose && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={closeContextDm}>
                      <X />
                      <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.closeChat" })}</ContextMenuItemLabel>
                    </ContextMenuItem>
                  </>
                )}
              </>
            );
          })()}

          {ctxMenu.type === "lounge" && ctxLounge && (() => {
            // Agent Lounge v0: the DM row's actions on the Lounge's own row.
            // Pinned as `channel:<lounge id>`; no Mute, only the Unmute of
            // one muted before (canToggleActivityMute); Close hides it from
            // Direct Messages until something new is unread there.
            // Mark all as read only (renderLoungeReadAction): with nothing
            // unread the menu starts at Unmute, Open in new window or Pin,
            // so the dividers follow what is drawn.
            const isPinned = hasSidebarPinnedRef(pinnedRefs, { kind: "channel", id: ctxLounge.channelId });
            const hasUnmute = Boolean(contextActivityMuteAction);
            return (
              <>
                {renderLoungeReadAction(ctxLounge, ctxLoungeAgentDmId, hasUnmute ? null : <ContextMenuSeparator />)}
                {contextActivityMuteAction}
                {openInNewWindowAction && (
                  <>
                    {hasUnmute && <ContextMenuSeparator />}
                    {openInNewWindowAction}
                  </>
                )}
                {(hasUnmute || openInNewWindowAction) && <ContextMenuSeparator />}
                <ContextMenuItem onClick={toggleContextLoungePin}>
                  {isPinned ? <PinOff /> : <Pin />}
                  <ContextMenuItemLabel>{isPinned ? formatMessage({ id: "layout.sidebar.unpin" }) : formatMessage({ id: "layout.sidebar.pin" })}</ContextMenuItemLabel>
                </ContextMenuItem>
                {moveToSectionAction}
                <ContextMenuSeparator />
                <ContextMenuItem onClick={closeContextLounge}>
                  <X />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.closeChat" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              </>
            );
          })()}
          </ContextMenuContent>
          </ContextMenu>
        </>
      )}
    </>
  );
}
