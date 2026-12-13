import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubmenu,
  DropdownMenuSubmenuTrigger,
  DropdownMenuTrigger,
} from "@botiverse/raft-ui";
import {
  DropdownMenuPinnedFooter,
  SelectionToolbar,
  SelectionToolbarAction,
  SelectionToolbarActions,
  SelectionToolbarClose,
  SelectionToolbarCount,
  SelectionToolbarCountValue,
  SelectionToolbarDock,
  SelectionToolbarMore,
  SelectionToolbarMoreItems,
} from "@botiverse/raft-ui/wip";
import { Check, DoorOpen, FolderInput, FolderPlus, MessageSquareCheck, Pin, PinOff } from "lucide-react";
import { useCallback } from "react";
import ConfirmDialog from "../../../components/ConfirmDialog";
import type { SidebarBulkMoveTarget } from "../../../store/sidebarSections";
import type { SidebarData } from "../hooks/useSidebarData";
import type { SidebarSelection, SidebarSelectionMoveTarget } from "../hooks/useSidebarSelection";
import { channelDisplayName } from "../../../components/agent/channelDisplayName";

/** How many channel names Leave's confirmation spells out before "and N more". */
const LEAVE_NAMES_SHOWN = 5;

/**
 * The bar at the bottom of the sidebar while it is selecting (raft-ui
 * SelectionToolbar in its Dock, as the Tasks page's): N selected, Move to ▾,
 * then Mark as read, Pin / Unpin and Leave, More, ×. The last three actions are
 * `secondary`: in the sidebar's narrow column they are in More, and Move to
 * shows its icon alone; a phone's width shows every action as an icon. Menus
 * open upward. With nothing ticked the actions are disabled and the bar stays
 * until × or Escape. Leave asks first (it stays mounted through the answer,
 * after the mode has ended).
 */
export function SidebarSelectionBar({ mobileInline, data, selection }: {
  mobileInline?: boolean;
  data: SidebarData;
  selection: SidebarSelection;
}) {
  const { formatMessage } = data;
  const {
    selecting, selectedCount, endSelection, moveTargets, moveSelectionTo, allPinned, togglePinSelection,
    createSectionWithSelection, markSelectionRead, leaveCount, askLeaveSelection, leaveConfirm, closeLeaveConfirm,
    confirmLeaveSelection,
  } = selection;
  const none = selectedCount === 0;
  const moveLabel = formatMessage({ id: "layout.sidebar.moveToSection" });
  const moveMenuLabel = formatMessage({ id: "layout.sidebar.moveToSection" });
  const moreLabel = formatMessage({ id: "layout.sidebar.selection.more" });
  const endLabel = formatMessage({ id: "layout.sidebar.selection.end" });
  const leaveLabel = formatMessage({ id: "channel.edit.leaveAction" });
  // The sections scroll; New section stays below them (the menus' pinned footer), however many there are.
  const moveItems = moveTargets.map((target) => <MoveTargetItem key={target.key} target={target} onMove={moveSelectionTo} />);
  const newSectionItem = (
    <DropdownMenuPinnedFooter>
      <DropdownMenuItem onClick={createSectionWithSelection} data-testid="sidebar-selection-move-new-section">
        <FolderPlus aria-hidden />
        {formatMessage({ id: "layout.sidebar.newSectionMenu" })}
      </DropdownMenuItem>
    </DropdownMenuPinnedFooter>
  );
  const leaveNames = leaveConfirm
    ? leaveConfirm.channels.slice(0, LEAVE_NAMES_SHOWN).map((channel) => channelDisplayName(channel, { formatMessage }).label).join(formatMessage({ id: "message.system.summary.listSeparator" }))
    : "";
  return (
    <>
      {selecting ? (
        // The dock keeps 20px from a conversation's sides; the sidebar's column is narrow, so
        // on a desktop it sits on the rows' 8px inset as well.
        <SelectionToolbarDock className={mobileInline ? undefined : "inset-x-2"} data-testid="sidebar-selection-dock">
          <SelectionToolbar aria-label={formatMessage({ id: "layout.sidebar.selection.toolbarAria" })} data-testid="sidebar-selection-bar">
            <SelectionToolbarCount data-testid="sidebar-selection-count">
              {formatMessage(
                { id: "ui.selectionToolbar.count" },
                { count: selectedCount, number: <SelectionToolbarCountValue key="n">{selectedCount}</SelectionToolbarCountValue> },
              )}
            </SelectionToolbarCount>
            <SelectionToolbarActions>
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={none}
                  render={(
                    <SelectionToolbarAction
                      menu
                      icon={<FolderInput aria-hidden />}
                      disabled={none}
                      data-testid="sidebar-selection-move"
                      moreItem={(
                        <DropdownMenuSubmenu>
                          <DropdownMenuSubmenuTrigger disabled={none}>
                            <FolderInput aria-hidden />
                            {moveMenuLabel}
                          </DropdownMenuSubmenuTrigger>
                          <DropdownMenuContent aria-label={moveMenuLabel}>{moveItems}{newSectionItem}</DropdownMenuContent>
                        </DropdownMenuSubmenu>
                      )}
                    >
                      {moveLabel}
                    </SelectionToolbarAction>
                  )}
                />
                {/* The person's own sections: as many as they made, so it scrolls inside the window. */}
                <DropdownMenuContent side="top" align="start" sideOffset={8} aria-label={moveMenuLabel} data-testid="sidebar-selection-move-menu">
                  {moveItems}
                  {newSectionItem}
                </DropdownMenuContent>
              </DropdownMenu>
              <SelectionToolbarAction secondary icon={<MessageSquareCheck aria-hidden />} disabled={none} onClick={markSelectionRead} data-testid="sidebar-selection-mark-read">
                {formatMessage({ id: "layout.sidebar.markAsRead" })}
              </SelectionToolbarAction>
              <SelectionToolbarAction secondary icon={allPinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} disabled={none} onClick={togglePinSelection} data-testid="sidebar-selection-pin">
                {formatMessage({ id: allPinned ? "layout.sidebar.unpin" : "layout.sidebar.pin" })}
              </SelectionToolbarAction>
              {leaveCount > 0 ? (
                <SelectionToolbarAction
                  secondary
                  icon={<DoorOpen aria-hidden />}
                  onClick={askLeaveSelection}
                  data-testid="sidebar-selection-leave"
                  moreItem={(
                    <DropdownMenuItem onClick={askLeaveSelection} data-testid="sidebar-selection-more-leave">
                      <DoorOpen aria-hidden />
                      {leaveLabel}
                    </DropdownMenuItem>
                  )}
                >
                  {leaveLabel}
                </SelectionToolbarAction>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={none}
                  render={<SelectionToolbarMore aria-label={moreLabel} title={moreLabel} disabled={none} data-testid="sidebar-selection-more" />}
                />
                <DropdownMenuContent side="top" align="end" sideOffset={8} aria-label={moreLabel} data-testid="sidebar-selection-more-menu">
                  <SelectionToolbarMoreItems />
                </DropdownMenuContent>
              </DropdownMenu>
            </SelectionToolbarActions>
            <SelectionToolbarClose aria-label={endLabel} title={endLabel} onClick={endSelection} data-testid="sidebar-selection-end" />
          </SelectionToolbar>
        </SelectionToolbarDock>
      ) : null}
      {leaveConfirm ? (
        <ConfirmDialog
          chromeLocale="active"
          title={formatMessage({ id: "layout.sidebar.selection.leaveTitle" }, { count: leaveConfirm.channels.length })}
          message={(
            <>
              {formatMessage(
                { id: "layout.sidebar.selection.leaveMessage" },
                { names: leaveNames, more: Math.max(0, leaveConfirm.channels.length - LEAVE_NAMES_SHOWN) },
              )}
              {leaveConfirm.skipped > 0 ? (
                <span className="mt-1 block">
                  {formatMessage({ id: "layout.sidebar.selection.leaveSkipped" }, { count: leaveConfirm.skipped })}
                </span>
              ) : null}
            </>
          )}
          confirmLabel={formatMessage({ id: "layout.sidebar.selection.leaveConfirm" }, { count: leaveConfirm.channels.length })}
          loadingLabel={formatMessage({ id: "channel.edit.leaving" })}
          confirmVariant="warning"
          confirmTestId="sidebar-selection-leave-confirm"
          onConfirm={confirmLeaveSelection}
          onClose={closeLeaveConfirm}
        />
      ) : null}
    </>
  );
}

/** One section of Move to: checked when every ticked row is in it already (choosing it then moves nothing). */
function MoveTargetItem({ target, onMove }: {
  target: SidebarSelectionMoveTarget;
  onMove: (target: SidebarBulkMoveTarget) => void;
}) {
  const move = useCallback(() => onMove(target.target), [onMove, target.target]);
  return (
    <DropdownMenuItem onClick={move} data-testid={`sidebar-selection-move-to-${target.key}`}>
      {target.target.kind === "pinned" ? <Pin aria-hidden /> : <FolderInput aria-hidden />}
      <span className={target.current ? "flex min-w-0 items-center gap-1 font-bold" : "flex min-w-0 items-center gap-1"}>
        {target.emoji ? <span aria-hidden>{target.emoji}</span> : null}
        <span className="truncate">{target.label}</span>
      </span>
      {target.current ? <Check aria-hidden className="ml-auto" /> : null}
    </DropdownMenuItem>
  );
}
