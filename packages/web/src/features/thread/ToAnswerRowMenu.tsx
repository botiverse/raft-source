// A "To answer" row's menu (ToAnswerList), opened as the other Activity rows
// open theirs: a right-click (or the keyboard's context-menu key) on desktop,
// a long press on a touch screen. The same raft-ui ContextMenu as
// InboxContextMenu, anchored where it was opened: Open (the row's press),
// Open in new window (Raft Desktop's chat/thread windows, where the other rows
// offer it), Copy link (the card's message permalink, as a message's Copy
// link builds it) and, for a question card, Close card (its Undo waits in the
// row: ToAnswerList).
import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Link, MessageSquare, X } from "lucide-react";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel, ContextMenuSeparator, ContextMenuShortcut, toast,
} from "@botiverse/raft-ui";
import { OpenInNewWindowIcon } from "@botiverse/ricons";

import { chatNewWindowShortcutMessageId, useChatObjectWindowEnabled } from "../objectWindows";
import { useServerStore } from "../../store/serverStore";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { formatCopyLinksToast } from "../../components/message/forwardSelectionUtils";
import { ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenCloseRef } from "../../components/ui/useAnchorHiddenClose";
import { useShortcutLayer } from "../shortcuts/useShortcutLayer";
import type { PopupAnchorTarget } from "../../components/ui/popupAnchor";
import { canOpenToAnswerItemInWindow, openToAnswerItemInWindow, toAnswerMessageLink } from "./toAnswerRowActions";

export function ToAnswerRowMenu({ item, anchor, onClose, onOpen, onCloseCard }: {
  item: ToAnswerItem;
  anchor: PopupAnchorTarget;
  onClose: () => void;
  /** The row's press: the conversation at the card. */
  onOpen: () => void;
  /** Starts closing the card (with the row's Undo); absent when the viewer may not close it. */
  onCloseCard?: () => void;
}) {
  const { formatMessage } = useIntl();
  const serverSlug = useServerStore((s) => s.current?.slug);
  const chatWindowEnabled = useChatObjectWindowEnabled();
  const showOpenInNewWindow = chatWindowEnabled && canOpenToAnswerItemInWindow(item);

  const handleOpen = useCallback(() => {
    onClose();
    onOpen();
  }, [onClose, onOpen]);

  const handleOpenInNewWindow = useCallback(() => {
    // Focus comes back to the row's trigger: from the row (a right-click) or from the element a long press held.
    const anchorEl = anchor instanceof Element ? anchor : (anchor.contextElement ?? null);
    const row = anchorEl instanceof Element ? anchorEl.closest('[data-testid="to-answer-row"]') : null;
    const from = row?.querySelector<HTMLElement>('[data-testid="to-answer-open"]') ?? null;
    onClose();
    openToAnswerItemInWindow(item, from, formatMessage);
  }, [anchor, formatMessage, item, onClose]);

  const handleCopyLink = useCallback(() => {
    onClose();
    if (!serverSlug) return;
    void copyTextToClipboard(toAnswerMessageLink(serverSlug, item), formatMessage)
      .then(() => { toast.success(formatCopyLinksToast(1, formatMessage)); })
      .catch(() => { toast.error(formatMessage({ id: "message.chatPanel.clipboardBlocked" })); });
  }, [formatMessage, item, onClose, serverSlug]);

  const handleCloseCard = useCallback(() => {
    onClose();
    onCloseCard?.();
  }, [onClose, onCloseCard]);

  const anchorHiddenRef = useAnchorHiddenCloseRef(anchor, onClose);
  // Esc closes the menu first: a "menu" layer on the shortcut registry, above what is under it.
  useShortcutLayer("menu", true, { ignoreDefaultPrevented: true, onEscape: () => { onClose(); } });

  return (
    <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
      <ContextMenuContent
        ref={anchorHiddenRef}
        anchor={anchor}
        className={`${showOpenInNewWindow ? "min-w-72 max-w-(--available-width)" : "min-w-[184px] max-w-(--available-width)"} ${ANCHORED_MENU_CLASS}`}
        data-testid="to-answer-context-menu"
      >
        <ContextMenuItem onClick={handleOpen} data-testid="to-answer-ctx-open">
          <MessageSquare />
          <ContextMenuItemLabel>{formatMessage({ id: "thread.toAnswer.menu.open" })}</ContextMenuItemLabel>
        </ContextMenuItem>
        {showOpenInNewWindow ? (
          <ContextMenuItem onClick={handleOpenInNewWindow} data-testid="to-answer-ctx-open-in-new-window">
            <OpenInNewWindowIcon />
            <ContextMenuItemLabel>{formatMessage({ id: "objectWindow.openInNewWindow" })}</ContextMenuItemLabel>
            <ContextMenuShortcut aria-hidden="true">{formatMessage({ id: chatNewWindowShortcutMessageId() })}</ContextMenuShortcut>
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem onClick={handleCopyLink} data-testid="to-answer-ctx-copy-link">
          <Link />
          <ContextMenuItemLabel>{formatMessage({ id: "message.messageItem.copyLink" })}</ContextMenuItemLabel>
        </ContextMenuItem>
        {onCloseCard ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={handleCloseCard} data-testid="to-answer-ctx-close-card">
              <X />
              <ContextMenuItemLabel>{formatMessage({ id: "thread.toAnswer.menu.closeCard" })}</ContextMenuItemLabel>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
