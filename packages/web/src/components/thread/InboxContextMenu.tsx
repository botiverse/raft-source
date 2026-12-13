import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Bell, BellOff, Check, MessageSquareCheck, MessageSquareDot } from "lucide-react";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel, ContextMenuSeparator, ContextMenuShortcut,
} from "@botiverse/raft-ui";
import { FollowThreadIcon, OpenInNewWindowIcon, UnfollowThreadIcon } from "@botiverse/ricons";
import {
  canOpenActivityItemInNewWindow,
  chatNewWindowShortcutMessageId,
  tryOpenActivityItemInWindow,
  useChatObjectWindowEnabled,
} from "../../features/objectWindows";
import { canToggleActivityMute } from "../../store/channelDomain";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import type { InboxItem } from "../../store/inboxStore";
import { inboxItemChannelId } from "../../store/inboxItem";
import { useScopeMarkedUnread } from "../../store/markedUnreadStore";
import { canToggleActivityRowRead, followActivityThread, toggleActivityMuteReporting, toggleActivityRowRead } from "./inboxRowActions";
import type { ThreadInboxItem } from "./inboxRowActions";
import { itemFilterChannelLabel } from "./inboxChannelFilter";
import { loungeTitleNow } from "../agent/agentLounge";
import { ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenCloseRef } from "../ui/useAnchorHiddenClose";
import { useShortcutLayer } from "../../features/shortcuts/useShortcutLayer";
import type { PopupAnchorTarget } from "../ui/popupAnchor";
import { trackActivityAction } from "../../analytics/entries";

export interface InboxContextMenuState {
  anchor: PopupAnchorTarget;
  item: InboxItem;
}

export function InboxContextMenu({ ctxMenu, onClose, onDone, onUnfollow }: {
  ctxMenu: InboxContextMenuState;
  onClose: () => void;
  /** The row's Mark as Done handler (with its Undo toast), so the menu, the row's button and the swipe do the same thing. */
  onDone: (item: InboxItem) => void;
  /** The swipe's Unfollow (with its Undo toast); `conversation` names where the thread is. */
  onUnfollow: (item: ThreadInboxItem, conversation: string) => void;
}) {
  const { formatMessage } = useIntl();
  const item = ctxMenu.item;
  // A channel row "stops being followed" the way a thread row's Unfollow
  // does: Activity mute. The design system puts it in every device's row
  // menu, and among a phone's swipe buttons (raft-design #785).
  // `channel` and `dm` rows: only a DM with an App bot can be muted (the
  // server's `activityMuteSupported`), and a `mention_action` row is a
  // direct mention, which a mute does not hold back. The state comes from
  // the channel and DM lists the sidebar already loaded; an unjoined or
  // unknown conversation gets no item rather than a guess.
  const muteChannel = useChannelStore((s) => (
    item.kind === "channel" ? findStoredChannel(s, item.channelId)
      : item.kind === "dm" ? s.dmChannels.find((dm) => dm.id === item.channelId)
        : undefined
  ));
  const canMute = canToggleActivityMute(muteChannel);

  // Marked unread with no count is unread too: its item is Mark as Read.
  const markedUnread = useScopeMarkedUnread(inboxItemChannelId(item));
  const showsUnread = item.unreadCount > 0 || markedUnread;

  // The same action as a phone's right swipe (inboxRowActions). The menu
  // closes at once, as every other item's does: the row already shows the
  // change, and the save (with its reload) can take seconds (xxchan,
  // #triage:#101: "I click it and the menu doesn't go away").
  // Each item records activity_action_selected (row_menu) on choosing it; activity_mark still records the outcome.
  const handleToggleRead = useCallback(() => {
    trackActivityAction(showsUnread ? "mark_read" : "mark_unread", "row_menu");
    onClose();
    void toggleActivityRowRead(item, showsUnread, formatMessage);
  }, [formatMessage, item, onClose, showsUnread]);

  const handleDone = useCallback(() => {
    trackActivityAction("done", "row_menu");
    onDone(item);
    onClose();
  }, [item, onClose, onDone]);

  // The row leaves the list, so it waits out an Undo toast as the swipe's does.
  const handleUnfollow = useCallback(() => {
    trackActivityAction("unfollow", "row_menu");
    onClose();
    if (item.kind !== "thread") return;
    const { channels, dmChannels } = useChannelStore.getState();
    // A thread in an agent's Lounge is labelled with the Lounge's name, as its row is.
    onUnfollow(item, loungeTitleNow(formatMessage, item.parentChannelId)
      ?? itemFilterChannelLabel(item, channels, dmChannels, formatMessage));
  }, [formatMessage, item, onClose, onUnfollow]);

  const handleFollow = useCallback(async () => {
    trackActivityAction("follow", "row_menu");
    onClose();
    if (item.kind === "thread") await followActivityThread(item);
  }, [item, onClose]);

  const handleToggleMute = useCallback(async () => {
    onClose();
    if (!muteChannel) return;
    trackActivityAction(muteChannel.activityMuted === true ? "unmute" : "mute", "row_menu");
    await toggleActivityMuteReporting(muteChannel, formatMessage);
  }, [formatMessage, muteChannel, onClose]);

  const chatWindowEnabled = useChatObjectWindowEnabled();
  const showOpenInNewWindow = chatWindowEnabled && canOpenActivityItemInNewWindow(item);
  const handleOpenInNewWindow = useCallback(() => {
    const anchorEl = ctxMenu.anchor instanceof Element ? ctxMenu.anchor : (ctxMenu.anchor.contextElement ?? null);
    const from = anchorEl?.querySelector<HTMLElement>('[data-testid="inbox-row-open"]')
      ?? anchorEl?.closest<HTMLElement>("button, [tabindex]")
      ?? anchorEl;
    onClose();
    tryOpenActivityItemInWindow(item, { from }, formatMessage);
  }, [ctxMenu.anchor, formatMessage, item, onClose]);

  const anchorHiddenRef = useAnchorHiddenCloseRef(ctxMenu.anchor, onClose);
  // Esc closes the menu first: a "menu" layer on the shortcut registry, above what is under it.
  useShortcutLayer("menu", true, { ignoreDefaultPrevented: true, onEscape: () => { onClose(); } });

  return (
    <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
      <ContextMenuContent
        ref={anchorHiddenRef}
        anchor={ctxMenu.anchor}
        className={`${chatWindowEnabled ? "min-w-72 max-w-(--available-width)" : "min-w-[184px] max-w-(--available-width)"} ${ANCHORED_MENU_CLASS}`}
        data-testid="activity-context-menu"
      >
        {/* An object row has no Mark as unread (the contract has no such route). */}
        {canToggleActivityRowRead(ctxMenu.item) && (
          <ContextMenuItem onClick={handleToggleRead}>
            {showsUnread ? <MessageSquareCheck /> : <MessageSquareDot />}
            <ContextMenuItemLabel>
              {showsUnread ? formatMessage({ id: "thread.contextMenu.markAsRead" }) : formatMessage({ id: "thread.contextMenu.markAsUnread" })}
            </ContextMenuItemLabel>
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={handleDone}>
          <Check />
          <ContextMenuItemLabel>{formatMessage({ id: "thread.row.markAsDone" })}</ContextMenuItemLabel>
        </ContextMenuItem>
        {ctxMenu.item.kind === "thread" && ctxMenu.item.isFollowing !== false && (
          // The message menu's Unfollow/Follow icons: bell is Mute's, and the
          // swipe shows the menu's icon (raft-design responsive.md, #782).
          <ContextMenuItem onClick={handleUnfollow}>
            <UnfollowThreadIcon />
            <ContextMenuItemLabel>{formatMessage({ id: "thread.contextMenu.unfollow" })}</ContextMenuItemLabel>
          </ContextMenuItem>
        )}
        {ctxMenu.item.kind === "thread" && ctxMenu.item.isFollowing === false && (
          <ContextMenuItem onClick={handleFollow}>
            <FollowThreadIcon />
            <ContextMenuItemLabel>{formatMessage({ id: "thread.contextMenu.follow" })}</ContextMenuItemLabel>
          </ContextMenuItem>
        )}
        {/* Mute Activity: its own group, after the row's read / done / follow. */}
        {canMute && muteChannel && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={handleToggleMute}>
              {muteChannel.activityMuted === true ? <Bell /> : <BellOff />}
              <ContextMenuItemLabel>
                {muteChannel.activityMuted === true
                  ? formatMessage({ id: "thread.contextMenu.unmuteActivity" })
                  : formatMessage({ id: "thread.contextMenu.muteActivity" })}
              </ContextMenuItemLabel>
            </ContextMenuItem>
          </>
        )}
        {showOpenInNewWindow ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={handleOpenInNewWindow} data-testid="activity-ctx-open-in-new-window">
              <OpenInNewWindowIcon />
              <ContextMenuItemLabel>{formatMessage({ id: "objectWindow.openInNewWindow" })}</ContextMenuItemLabel>
              <ContextMenuShortcut aria-hidden="true">{formatMessage({ id: chatNewWindowShortcutMessageId() })}</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
