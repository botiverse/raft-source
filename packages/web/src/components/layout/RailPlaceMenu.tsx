import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowDown, ArrowUp, PanelTop, Plus, X } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@botiverse/raft-ui";
import type { RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import { AppPlaceMenuItems } from "./AppPlaceMenuItems";
import { useCloseOnRailDrag } from "./railDrag";

/**
 * A place's right-click menu (AppRail rules), the same on the rail and in
 * More: an App's own actions first (AppPlaceMenuItems: Reload where it opens
 * in the main area, Copy link, App details), then, for a place on the list, Move up,
 * Move down and Remove from navigation bar (not for Chat and Activity, which
 * stay on the list), or, for one that isn't (More places), Add to navigation
 * bar; then Edit navigation bar. Search, which is fixed, has Edit navigation
 * bar alone. An action left undefined is shown disabled (Move up on the
 * first place, everything before the list is read).
 *
 * A finger's still hold (500ms) opens it, as a phone's home screen does; if
 * the finger then moves on, the place is dragged and the menu closes as the
 * drag starts. A hold that doesn't move stays the menu.
 */
export function PlaceMenu({ label, app, placeKey, onList = true, removable = true, canMoveUp = false, canMoveDown = false, onMove, onRemove, onAdd, onEdit, children }: {
  label: string;
  app?: RailPlaceApp;
  /** A place (not a fixed tab): on the list it has Move up, Move down and Remove; off it, Add. */
  placeKey?: RailPlaceKey;
  onList?: boolean;
  /** False for Chat and Activity: no Remove at all. */
  removable?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMove?: (key: RailPlaceKey, direction: -1 | 1) => void;
  onRemove?: (key: RailPlaceKey, name: string) => void;
  onAdd?: (key: RailPlaceKey) => void;
  onEdit?: () => void;
  children: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const moveUp = useCallback(() => { if (placeKey) onMove?.(placeKey, -1); }, [onMove, placeKey]);
  const moveDown = useCallback(() => { if (placeKey) onMove?.(placeKey, 1); }, [onMove, placeKey]);
  const remove = useCallback(() => { if (placeKey) onRemove?.(placeKey, label); }, [label, onRemove, placeKey]);
  const addToBar = useCallback(() => { if (placeKey) onAdd?.(placeKey); }, [onAdd, placeKey]);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useCloseOnRailDrag(close);
  return (
    <ContextMenu open={open} onOpenChange={setOpen}>
      <ContextMenuTrigger render={<div className="contents" />}>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label={label} data-testid="rail-place-menu">
        {app ? <AppPlaceMenuItems app={app} /> : null}
        {placeKey !== undefined && onList ? (
          <>
            <ContextMenuItem onClick={moveUp} disabled={!onMove || !canMoveUp} data-testid="rail-place-menu-move-up">
              <ArrowUp aria-hidden />
              <span>{formatMessage({ id: "layout.railPlaces.moveUp" })}</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={moveDown} disabled={!onMove || !canMoveDown} data-testid="rail-place-menu-move-down">
              <ArrowDown aria-hidden />
              <span>{formatMessage({ id: "layout.railPlaces.moveDown" })}</span>
            </ContextMenuItem>
            {removable ? (
              <ContextMenuItem onClick={remove} disabled={!onRemove} data-testid="rail-place-menu-remove">
                <X aria-hidden />
                <span>{formatMessage({ id: "layout.railPlaces.remove" })}</span>
              </ContextMenuItem>
            ) : null}
            <ContextMenuSeparator />
          </>
        ) : null}
        {placeKey !== undefined && !onList ? (
          <>
            <ContextMenuItem onClick={addToBar} disabled={!onAdd} data-testid="rail-place-menu-add">
              <Plus aria-hidden />
              <span>{formatMessage({ id: "layout.railPlaces.add" })}</span>
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuItem onClick={onEdit} disabled={!onEdit} data-testid="rail-place-menu-edit">
          <PanelTop aria-hidden />
          <span>{formatMessage({ id: "layout.railPlaces.edit" })}</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
