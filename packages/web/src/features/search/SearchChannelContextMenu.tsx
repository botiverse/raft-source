import { useCallback, useEffect, useState } from "react";
import type { FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { FolderOpen } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel } from "@botiverse/raft-ui";
import DismissBackdrop from "../../components/ui/DismissBackdrop";
import { ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenClose } from "../../components/ui/useAnchorHiddenClose";
import { focusFirstMenuItem, stopMouseDownPropagation } from "./searchMenuEvents";
import type { SearchChannelContextMenuState } from "./useSearchResultActions";
import { useChannelDisplayNameOf } from "../../components/agent/channelDisplayName";

/** A channel result's context menu (right click): Open, in the conversation. */
export function SearchChannelContextMenu({
  menu,
  onClose,
  onOpen,
}: {
  menu: SearchChannelContextMenuState;
  onClose: () => void;
  onOpen: () => void;
}) {
  const { formatMessage } = useIntl();
  const menuPlace = useChannelDisplayNameOf(menu.result.type === "channel" ? { id: menu.result.channelId, name: menu.result.title } : null);
  const [menuNode, setMenuNode] = useState<HTMLDivElement | null>(null);
  useAnchorHiddenClose(menuNode, menu.anchor, onClose);
  // The first item takes the focus once the menu is mounted (and its items known to Base UI, so it shows highlighted).
  useEffect(() => {
    focusFirstMenuItem(menuNode);
  }, [menuNode]);
  // Base UI's own focus on opening lands on the menu: the first item keeps it, as when it mounts.
  const handleMenuFocus = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.target.getAttribute("role") === "menuitem") return;
    focusFirstMenuItem(event.currentTarget);
  }, []);
  const handleChannelContextMenuKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }, [onClose]);
  return (
    <>
      <DismissBackdrop onDismiss={onClose} trapContextMenu />
      <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
        <ContextMenuContent
          ref={setMenuNode}
          anchor={menu.anchor}
          aria-label={formatMessage({ id: "search.channelMenuAria" }, { channel: menuPlace?.label ?? menu.result.title })}
          className={`min-w-48 max-w-(--available-width) ${ANCHORED_MENU_CLASS}`}
          onMouseDown={stopMouseDownPropagation}
          onKeyDown={handleChannelContextMenuKeyDown}
          onFocus={handleMenuFocus}
        >
          <ContextMenuItem onClick={onOpen}>
            <FolderOpen />
            <ContextMenuItemLabel>{formatMessage({ id: "search.open" })}</ContextMenuItemLabel>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </>
  );
}
