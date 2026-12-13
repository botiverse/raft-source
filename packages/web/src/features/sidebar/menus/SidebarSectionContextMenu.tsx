import {
  ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuItemLabel, ContextMenuLabel,
  ContextMenuRadioGroup, ContextMenuSeparator,
} from "@botiverse/raft-ui";
import { Plus, Trash2, Pencil, FolderPlus, ListChecks, ListPlus, Hash } from "lucide-react";
import { ExternalChannelIcon } from "../../../components/channel/channelKindIcon";
import { ANCHORED_MENU_CLASS, cancelUnmanagedPopoverDismiss, useAnchorHiddenCloseRef } from "../../../components/ui/useAnchorHiddenClose";
import DismissBackdrop from "../../../components/ui/DismissBackdrop";
import { SectionSortModeMenuItem } from "../../../components/layout/SectionSortModeMenuItem";
import { stopSidebarContextMenuPropagation } from "../sidebarContextMenu";
import { SIDEBAR_SORT_MODES, SIDEBAR_SORT_SECTION_LABEL_ID } from "../sections/sidebarSortSections";
import type { SidebarSortSection } from "../sections/sidebarSortSections";
import type { SidebarData } from "../hooks/useSidebarData";
import type { SidebarViewState } from "../hooks/useSidebarViewState";
import type { SidebarSync } from "../hooks/useSidebarSync";
import type { SidebarCreateActions } from "../hooks/useSidebarCreateActions";
import type { SidebarItems } from "../hooks/useSidebarItems";
import type { SidebarMenuActions } from "../hooks/useSidebarMenuActions";

/**
 * A section header's context menu: create, sort, display choices and the
 * custom-section actions.
 */
export function SidebarSectionContextMenu({ data, view, sync, createActions, items, menuActions }: {
  data: SidebarData;
  view: SidebarViewState;
  sync: SidebarSync;
  createActions: SidebarCreateActions;
  items: SidebarItems;
  menuActions: SidebarMenuActions;
}) {
  const { formatMessage } = data;
  const {
    sectionCtxMenu, canCreateChannel, canCreateJointChannel, channelSortMode,
    jointChannelSortMode, dmSortMode, pinnedSortMode, joinedChannelsOnly, hideEmptySections,
  } = view;
  const { closeSectionCtx } = sync;
  const { openCreateChannelFromSectionMenu, openCreateJointChannelDialog, addToContextSection, createChannelInContextSection } = createActions;
  const { jointSectionLabelId } = items;
  const {
    contextCustomSection, selectSectionSortMode, toggleJoinedChannelsOnlyFromMenu,
    toggleHideEmptySectionsFromMenu, renameContextSection, createSectionFromSectionMenu,
    deleteContextSection, sidebarSelecting, selectConversationsInContextSection,
  } = menuActions;

  const sectionContextLabel = contextCustomSection?.name
    ?? (
      sectionCtxMenu && !sectionCtxMenu.section.startsWith("custom:")
        ? formatMessage({ id: sectionCtxMenu.section === "jointChannels" ? jointSectionLabelId : SIDEBAR_SORT_SECTION_LABEL_ID[sectionCtxMenu.section as SidebarSortSection] })
        : "Section"
    );
  const anchorHiddenRef = useAnchorHiddenCloseRef(sectionCtxMenu?.anchor, closeSectionCtx);
  return (
    <>
      {sectionCtxMenu && (
        <>
          <DismissBackdrop onDismiss={closeSectionCtx} trapContextMenu />
          <ContextMenu open onOpenChange={cancelUnmanagedPopoverDismiss}>
            <ContextMenuContent
              ref={anchorHiddenRef}
              anchor={sectionCtxMenu.anchor}
              aria-label={formatMessage(
                { id: "layout.sidebar.sectionOptionsAria" },
                { section: sectionContextLabel },
              )}
              data-testid={`sidebar-section-context-menu-${sectionCtxMenu.section}`}
              className={`min-w-60 max-w-(--available-width) ${ANCHORED_MENU_CLASS}`}
              onMouseDown={stopSidebarContextMenuPropagation}
            >
              {/* A custom section's + menu, first (task #589). */}
              {contextCustomSection && (
                <>
                  <ContextMenuItem onClick={addToContextSection} data-testid="sidebar-section-menu-add-conversations">
                    <ListPlus />
                    <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.addConversationsMenu" })}</ContextMenuItemLabel>
                  </ContextMenuItem>
                  {canCreateChannel && (
                    <ContextMenuItem onClick={createChannelInContextSection} data-testid="sidebar-section-menu-create-channel">
                      <Hash />
                      <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.createChannelMenu" })}</ContextMenuItemLabel>
                    </ContextMenuItem>
                  )}
                  <ContextMenuSeparator />
                </>
              )}
              <ContextMenuLabel>
                {formatMessage({ id: "layout.sidebar.sortMenuTitle" })}
              </ContextMenuLabel>
              <ContextMenuRadioGroup
                value={contextCustomSection?.sortMode ?? (sectionCtxMenu.section === "pinned" ? pinnedSortMode
                  : sectionCtxMenu.section === "jointChannels" ? jointChannelSortMode
                    : sectionCtxMenu.section === "channels" ? channelSortMode
                      : dmSortMode)}
              >
                {SIDEBAR_SORT_MODES.map((mode) => (
                  <SectionSortModeMenuItem key={mode} mode={mode} onSelect={selectSectionSortMode} />
                ))}
              </ContextMenuRadioGroup>
              <ContextMenuSeparator />
              <ContextMenuLabel>
                {formatMessage({ id: "layout.sidebar.displaySection" })}
              </ContextMenuLabel>
              {sectionCtxMenu.section === "channels" && (
                <ContextMenuCheckboxItem checked={joinedChannelsOnly} onClick={toggleJoinedChannelsOnlyFromMenu}>
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.showJoinedChannelsOnly" })}</ContextMenuItemLabel>
                </ContextMenuCheckboxItem>
              )}
              <ContextMenuCheckboxItem checked={hideEmptySections} onClick={toggleHideEmptySectionsFromMenu}>
                <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.hideEmptySections" })}</ContextMenuItemLabel>
              </ContextMenuCheckboxItem>
              <ContextMenuSeparator />
              {sectionCtxMenu.section === "channels" && canCreateChannel && (
                <>
                  <ContextMenuItem onClick={openCreateChannelFromSectionMenu}>
                    <Plus />
                    <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.createChannel" })}</ContextMenuItemLabel>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              )}
              {sectionCtxMenu.section === "jointChannels" && canCreateJointChannel && (
                <>
                  <ContextMenuItem onClick={openCreateJointChannelDialog}>
                    <ExternalChannelIcon />
                    <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.createExternalChannel" })}</ContextMenuItemLabel>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              )}
              {contextCustomSection && (
                <ContextMenuItem onClick={renameContextSection}>
                  <Pencil />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.renameSection" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              )}
              <ContextMenuItem onClick={createSectionFromSectionMenu}>
                <FolderPlus />
                <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.newSectionMenu" })}</ContextMenuItemLabel>
              </ContextMenuItem>
              {/* Multi-select mode's entry from a section: nothing ticked yet. */}
              {!sidebarSelecting && (
                <ContextMenuItem onClick={selectConversationsInContextSection} data-testid="sidebar-section-select-conversations">
                  <ListChecks />
                  <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.selection.selectInSection" })}</ContextMenuItemLabel>
                </ContextMenuItem>
              )}
              {contextCustomSection && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem className="text-danger-strong" onClick={deleteContextSection}>
                    <Trash2 />
                    <ContextMenuItemLabel>{formatMessage({ id: "layout.sidebar.deleteSection" })}</ContextMenuItemLabel>
                  </ContextMenuItem>
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
        </>
      )}
    </>
  );
}
