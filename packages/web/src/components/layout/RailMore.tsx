import { useCallback, useMemo } from "react";
import type { MouseEvent, PointerEventHandler, ReactNode, RefObject, TouchEventHandler } from "react";
import { useIntl } from "react-intl";
import { Ellipsis, PanelTop } from "lucide-react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@botiverse/raft-ui";
import { DragRemeasure, DropdownMenuPinnedFooter } from "@botiverse/raft-ui/wip";
import { isRailKeptPlaceId } from "@botiverse/raft-shared";
import type { RailBuiltInPlaceId, RailPlace, RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import { RailTabButton } from "./RailTabButton";
import { MoreAppItem } from "./RailAppPlace";
import { PlaceMenu } from "./RailPlaceMenu";
import { MENU_ID, MENU_SOURCE, MORE_ID } from "./railPlaceDrag";
import type { MoreItemDrag, PinnedAnchor } from "./railPlaceDrag";
import type { RailBuiltInTab } from "./RailPlacesNav";
import { longPressOwnerProps } from "../../lib/longPressOwner";

/**
 * More, the rail's last item: the places that don't fit the window (in
 * order, at the top), More places (Raft's own and installed Apps that aren't
 * on the list; choosing one opens it), and Edit navigation bar. It takes the
 * selected sticker when the place on screen is in it, and the dot when a
 * place in it has one. Each place in it has the right-click menu it has on
 * the rail (PlaceMenu): a place that only didn't fit moves and is removed
 * there (Chat and Activity only move), one under More places is added; a
 * click still opens it. With a pointer, a place is dragged out of it onto the
 * rail, and More and its open menu take a place dragged off the rail
 * (RailPlacesNav): `open` is the nav's, which a drag opens and keeps open.
 * Choosing a place closes More (`choose`): Base UI's own close on an item's
 * click doesn't reach it, since each place sits inside its PlaceMenu's
 * ContextMenu, whose menu is the one the item's click closes. Left open, More
 * would cover the page the place opened (an App's page in Raft Desktop hides
 * while a popup overlaps it, useNativeViewPlaceholder).
 * The places scroll inside the menu when they don't fit the window's height
 * (the popup is capped at its available height), with Edit navigation bar
 * kept below them.
 */
export function RailMore({
  overflow, firstOverflowIndex, lastIndex, held, triggerRef, anchor, builtIns, notOnListBuiltIns, notOnListApps, selectedApp, ready, open, onOpenChange, dropTarget, onMove, onRemove, onAdd, onEdit,
}: {
  overflow: readonly RailPlace[];
  /** The first overflowed place's index among the places drawn, for Move up and Move down. */
  firstOverflowIndex: number;
  lastIndex: number;
  /**
   * The place dragged out of More while it stands on the rail. Its row stays where it is, dimmed, as the drag's
   * origin, but isn't draggable: there the rail's slot is the place dnd-kit drags, and one id has one node.
   */
  held: RailPlaceKey | null;
  /** More's button, which the nav pins the menu's place to when a drag from More starts. */
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** Where the menu is placed from: More as it stood when a drag from it started; More itself otherwise. */
  anchor: PinnedAnchor | null;
  builtIns: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>>;
  notOnListBuiltIns: readonly RailBuiltInTab[];
  notOnListApps: readonly RailPlaceApp[];
  /** The App whose page fills the main area: More is selected while it is one of More's. */
  selectedApp: string | null;
  ready: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A pointer drag is live: More and its open menu take drops (a keyboard drag stays on the rail). */
  dropTarget: boolean;
  onMove: (key: RailPlaceKey, direction: -1 | 1) => void;
  onRemove: (key: RailPlaceKey, name: string) => void;
  onAdd: (key: RailPlaceKey) => void;
  onEdit?: () => void;
}) {
  const { formatMessage } = useIntl();
  const { setNodeRef: setMoreRef } = useDroppable({ id: MORE_ID, disabled: !dropTarget });
  const { setNodeRef: setMenuRef } = useDroppable({ id: MENU_ID, disabled: !dropTarget });
  const inside = [
    ...overflow.flatMap((place) => (place.kind === "built_in" && builtIns[place.key] ? [builtIns[place.key]!] : [])),
    ...notOnListBuiltIns,
  ];
  const isSelectedApp = (app: RailPlaceApp) => app.clientId === selectedApp;
  const active = inside.some((tab) => tab.active)
    || overflow.some((place) => place.kind === "app" && isSelectedApp(place.app))
    || notOnListApps.some(isSelectedApp);
  const dot = inside.some((tab) => tab.showDot && !tab.active);
  const label = formatMessage({ id: "layout.railPlaces.more" });
  const morePlaces = notOnListBuiltIns.length > 0 || notOnListApps.length > 0;
  const menuProps = { onEdit, onAdd: ready ? onAdd : undefined };
  const choose = useCallback(() => onOpenChange(false), [onOpenChange]);
  // Below the places, kept in view however many there are; with none, the menu's one item, with no separator.
  const places = overflow.length > 0 || morePlaces;
  const edit = (
    <DropdownMenuItem onClick={onEdit} disabled={!onEdit} data-testid="left-rail-more-edit">
      <PanelTop aria-hidden />
      <span>{formatMessage({ id: "layout.railPlaces.edit" })}</span>
    </DropdownMenuItem>
  );
  return (
    <div ref={setMoreRef} className="relative flex justify-center" data-rail-more="">
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger
          ref={triggerRef}
          render={(
            <RailTabButton
              icon={<Ellipsis size={18} />}
              label={label}
              active={active}
              showDot={dot}
              dotInactiveOnly
              onClick={noop}
              ariaHasPopup="menu"
              ariaExpanded={open}
              showTooltip={!open}
              testId="left-rail-more"
            />
          )}
        />
        <DropdownMenuContent
          ref={setMenuRef}
          anchor={anchor ?? undefined}
          side="right"
          align="start"
          sideOffset={8}
          aria-label={label}
          data-testid="left-rail-more-menu"
        >
          {/* Opened mid-drag (a place held on More), the menu is measured as a drop target once it is there:
              dnd-kit measured its target when it registered, while the menu was closed. */}
          <DragRemeasure version={MENU_ID} />
          {overflow.map((place, offset) => {
            const index = firstOverflowIndex + offset;
            const tab = place.kind === "built_in" ? builtIns[place.key] : undefined;
            if (place.kind === "built_in" && !tab) return null;
            return (
              <PlaceMenu
                key={place.key}
                label={place.kind === "app" ? place.app.name : tab!.label}
                app={place.kind === "app" ? place.app : undefined}
                placeKey={place.key}
                canMoveUp={ready && index > 0}
                canMoveDown={ready && index < lastIndex}
                onMove={ready ? onMove : undefined}
                onRemove={ready && !isRailKeptPlaceId(place.key) ? onRemove : undefined}
                removable={!isRailKeptPlaceId(place.key)}
                onEdit={onEdit}
              >
                <MoreDragItem id={place.key} disabled={!ready} held={held === place.key}>
                  {(drag) => (place.kind === "app"
                    ? <MoreAppItem app={place.app} selected={isSelectedApp(place.app)} drag={drag} onChosen={choose} />
                    : <MoreBuiltInItem tab={tab!} drag={drag} onChosen={choose} />)}
                </MoreDragItem>
              </PlaceMenu>
            );
          })}
          {overflow.length > 0 && morePlaces ? <DropdownMenuSeparator /> : null}
          {morePlaces ? (
            <>
              <DropdownMenuLabel>{formatMessage({ id: "layout.railPlaces.morePlaces" })}</DropdownMenuLabel>
              {notOnListBuiltIns.map((tab) => (
                <PlaceMenu key={tab.id} label={tab.label} placeKey={tab.id as RailBuiltInPlaceId} onList={false} {...menuProps}>
                  <MoreDragItem id={tab.id as RailBuiltInPlaceId} disabled={!ready} held={held === tab.id}>
                    {(drag) => <MoreBuiltInItem tab={tab} drag={drag} onChosen={choose} />}
                  </MoreDragItem>
                </PlaceMenu>
              ))}
              {notOnListApps.map((app) => (
                <PlaceMenu key={app.clientId} label={app.name} app={app} placeKey={`app:${app.clientId}`} onList={false} {...menuProps}>
                  <MoreDragItem id={`app:${app.clientId}`} disabled={!ready} held={held === `app:${app.clientId}`}>
                    {(drag) => <MoreAppItem app={app} selected={isSelectedApp(app)} drag={drag} onChosen={choose} />}
                  </MoreDragItem>
                </PlaceMenu>
              ))}
            </>
          ) : null}
          {places ? <DropdownMenuPinnedFooter>{edit}</DropdownMenuPinnedFooter> : edit}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function noop() {}

/**
 * A place in More as something a pointer drags out onto the rail: only a press (a mouse's or a pen's, or a finger's
 * hold) picks it up (the keyboard's path is Edit navigation bar, and a menu item's Space chooses it), and it keeps
 * its menu item's role.
 */
function MoreDragItem({ held, ...props }: { id: RailPlaceKey; disabled: boolean; held: boolean; children: (drag: MoreItemDrag) => ReactNode }) {
  return held ? <>{props.children(HELD_ORIGIN)}</> : <DraggableMoreItem {...props} />;
}

/** The row of a place dragged out of More while it stands on the rail: dimmed where it was, not a draggable. */
const HELD_ORIGIN: MoreItemDrag = { setNodeRef: noop, dragging: true };

function DraggableMoreItem({ id, disabled, children }: { id: RailPlaceKey; disabled: boolean; children: (drag: MoreItemDrag) => ReactNode }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id, disabled, data: MENU_SOURCE });
  const onPointerDown = listeners?.onPointerDown as PointerEventHandler<HTMLElement> | undefined;
  const onTouchStart = listeners?.onTouchStart as TouchEventHandler<HTMLElement> | undefined;
  const drag = useMemo<MoreItemDrag>(
    () => ({ setNodeRef, onPointerDown, onTouchStart, dragging: isDragging }),
    [isDragging, onPointerDown, onTouchStart, setNodeRef],
  );
  return <>{children(drag)}</>;
}

function MoreBuiltInItem({ tab, drag, onChosen }: { tab: RailBuiltInTab; drag?: MoreItemDrag; onChosen: () => void }) {
  const { onSelect } = tab;
  const onClick = useCallback((event: MouseEvent) => {
    onSelect(event);
    onChosen();
  }, [onChosen, onSelect]);
  return (
    <DropdownMenuItem
      ref={drag?.setNodeRef}
      onPointerDown={drag?.onPointerDown}
      onTouchStart={drag?.onTouchStart}
      onClick={onClick}
      data-testid={`left-rail-more-${tab.id}`}
      data-rail-more-place=""
      data-selected={tab.active ? "true" : undefined}
      // A finger's hold drags the place out onto the rail: the hold is the drag's (DS Tooltip › Touch screens).
      {...longPressOwnerProps(drag?.onTouchStart !== undefined)}
      // raft-ui drag-and-drop: the place a drag came from stays at 40% while the copy follows the hand.
      data-drag-origin={drag?.dragging ? "" : undefined}
    >
      {tab.icon}
      <span>{tab.label}</span>
    </DropdownMenuItem>
  );
}
