import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel, ContextMenuSeparator } from "@botiverse/raft-ui";
import { Plus, FolderPlus } from "lucide-react";
import { ExternalChannelIcon } from "../../../components/channel/channelKindIcon";
import { ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenCloseRef } from "../../../components/ui/useAnchorHiddenClose";
import DismissBackdrop from "../../../components/ui/DismissBackdrop";
import { stopSidebarContextMenuPropagation } from "../sidebarContextMenu";
import type { SidebarData } from "../hooks/useSidebarData";
import type { SidebarViewState } from "../hooks/useSidebarViewState";
import type { SidebarSync } from "../hooks/useSidebarSync";
import type { SidebarMenuActions } from "../hooks/useSidebarMenuActions";

/**
 * The context menu of the Chat list's empty surface: create a channel, a joint
 * channel or a section.
 */
export function SidebarSurfaceContextMenu({ data, view, sync, menuActions }: {
  data: SidebarData;
  view: SidebarViewState;
  sync: SidebarSync;
  menuActions: SidebarMenuActions;
}) {
  const { formatMessage } = data;
  const { sidebarSurfaceCtxMenu, canManageServer, canCreateJointChannel } = view;
  const { closeSidebarSurfaceCtx } = sync;
  const {
    createChannelFromSurfaceMenu, createJointChannelFromSurfaceMenu, createSectionFromSurfaceMenu,
  } = menuActions;
  const anchorHiddenRef = useAnchorHiddenCloseRef(sidebarSurfaceCtxMenu?.anchor, closeSidebarSurfaceCtx);
  return (
    <>
      {sidebarSurfaceCtxMenu && (
        <>
          <DismissBackdrop onDismiss={closeSidebarSurfaceCtx} trapContextMenu />
          <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
            <ContextMenuContent
              ref={anchorHiddenRef}
              anchor={sidebarSurfaceCtxMenu.anchor}
              aria-label={formatMessage({ id: "layout.sidebar.sidebarOptionsAria" })}
              data-testid="sidebar-surface-context-menu"
              className={`min-w-60 max-w-(--available-width) ${ANCHORED_MENU_CLASS}`}
              onMouseDown={stopSidebarContextMenuPropagation}
            >
              {canManageServer && (
                <ContextMenuItem onClick={createChannelFromSurfaceMenu}>
                  <Plus />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.createChannel" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              )}
              {canCreateJointChannel && (
                <ContextMenuItem onClick={createJointChannelFromSurfaceMenu}>
                  <ExternalChannelIcon />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.createExternalChannel" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              )}
              {(canManageServer || canCreateJointChannel) && <ContextMenuSeparator />}
              <ContextMenuItem onClick={createSectionFromSurfaceMenu}>
                <FolderPlus />
                <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.newSectionMenu" })}</ContextMenuItemLabel>
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </>
      )}
    </>
  );
}
