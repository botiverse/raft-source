// The rail's destinations (raft-design navigation.md, "The person's places";
// AppRail): the fixed tab (Search, without the web top bar), then the
// person's places on this server in their order (railPlacesStore; Chat and
// Activity among them, first unless the person moved them), as many as the
// window's height allows, then More, always last, holding the places that
// don't fit, the places not on the list, and Edit navigation bar.
//
// A place is dragged to reorder (a mouse's drag starts only past a short
// distance, a finger's after a still hold, so a click still opens it; Esc
// only cancels the drag, even with More's menu open, which never hears it;
// Space picks up, arrows move, Space drops, Enter opens). Once a drag has started, letting go never clicks, not
// even where it started. A drag over Search is refused: "Search stays first",
// and while a place is dragged no rail tooltip shows (railDrag). With a
// pointer, one rule makes the room and the drop, wherever the drag started:
// over a place's upper half it stands before it, over its lower half after
// it, in the gap between two places between them, over its own slot it stays
// (railSlotAt); the rail makes room there as the hand moves, and that is where
// it lands. The keyboard's arrows step through the rail as the sortable list
// does. With a pointer (raft-design #1438), a place also goes to and comes
// from More:
//
// - held on More for a moment, More opens; let go on the open menu or on More
//   and the place is removed (with Undo, as Remove). Let go on More before it
//   opens and it only moves to the rail's last spot. Chat and Activity are
//   refused there ("Chat and Activity stay on the rail"): More doesn't open.
// - a place in the open More menu is dragged out onto the rail, which makes
//   room as the hand moves; let go there and it is added at that spot (moved,
//   for a place that only didn't fit), by the same rule. On a full
//   rail the last place shown makes room, and goes into More once the place
//   is let go: the menu itself doesn't change during the drag, the place's row
//   dimmed where it was.
//   Back into the menu, it is put back.
// - let go anywhere else (off the rail and the menu) and nothing changes.
//
// Right-click on a place opens its menu, the same on the rail and in More;
// every action in it is also in Edit navigation bar, the keyboard's and the
// screen reader's path (a keyboard drag stays on the rail). Chat and Activity
// have no Remove (isRailKeptPlaceId): the desktop rail has no other way to them.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HTMLAttributes, MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { DndContext, MeasuringStrategy, closestCenter } from "@dnd-kit/core";
import type { CollisionDetection, DragEndEvent, DragMoveEvent, DragOverEvent, DragStartEvent, MeasuringConfiguration } from "@dnd-kit/core";
import { SortableContext, defaultAnimateLayoutChanges, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { AnimateLayoutChanges, SortingStrategy } from "@dnd-kit/sortable";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS, getEventCoordinates } from "@dnd-kit/utilities";
import { DragLift, DragRefusalHint, DragRemeasure, useDragSensors } from "@botiverse/raft-ui/wip";
import { isRailKeptPlaceId } from "@botiverse/raft-shared";
import type { RailBuiltInPlaceId, RailPlace, RailPlaceKey, RailTabId } from "@botiverse/raft-shared";
import { useServerStore } from "../../store/serverStore";
import { useRailPlaceUnavailableOn } from "../../store/railPlacesStore";
import { RailTabButton } from "./RailTabButton";
import { appsNotOnList, builtInsNotOnList, movePlace, movePlaceTo, placeKeys, placeNextTo, railSlots, visiblePlaceCount } from "./railPlaceList";
import { useRailPlaces } from "./railPlaces";
import { useRailAppOnScreen, useRailPlaceActions } from "./railPlaceActions";
import { setRailDragging } from "./railDrag";
import { MENU_ID, MORE_DWELL_MS, MORE_ID, RAIL_SOURCE, centreOnPointer, isKeyboardEvent, isMoreTarget, measureRailDragged, pinAnchor, railSlotAt, standingPlaces, useClickBlock, within } from "./railPlaceDrag";
import type { DragSource, PinnedAnchor } from "./railPlaceDrag";
import { AppPlaceButton, RailAppIcon } from "./RailAppPlace";
import { PlaceMenu } from "./RailPlaceMenu";
import { RailMore } from "./RailMore";
import { deferredDialog } from "../../boot/deferredUi";
import { longPressOwnerProps } from "../../lib/longPressOwner";

const EditNavigationBarDialog = deferredDialog(() => import("./EditNavigationBarDialog").then((mod) => ({ default: mod.EditNavigationBarDialog })));

// A keyboard drag stays on the rail: vertical, clamped to it (More and its menu take no keyboard drop).
const KEYBOARD_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];
const KEYBOARD_LIFT_MODIFIERS = [restrictToVerticalAxis];
// A pointer's copy follows the hand anywhere (drag-and-drop.md: never clamped, never held to one axis), so it reaches More and its menu.
const POINTER_MODIFIERS: never[] = [];
// raft-ui's one sensor set (drag-and-drop.md#starting-a-drag): a mouse or pen after 6px, a finger after a 500ms
// hold, Space picks up / drops, Enter stays "open this place", and Esc during a drag only puts the place back,
// taken on the window before anything else hears it (the open More menu would close on it, and keep the drag).
// The arrows step through the rail as dnd-kit's sortable list does.
const SENSOR_OPTIONS = { coordinateGetter: sortableKeyboardCoordinates };
// From More the copy is a rail tile on the row's icon (measureRailDragged), held centred on the pointer.
const MENU_LIFT_MODIFIERS = [centreOnPointer];
// A place brought in from More, or one that folds into it, changes what is on the rail mid-drag: measure again each time.
const DROPPABLE_MEASURING = { strategy: MeasuringStrategy.Always };
// A fixed tab takes no item, but stays a place a drag can be over (to refuse it).
const FIXED_SORTABLE_DISABLED = { draggable: true, droppable: false } as const;
// A place held by a pointer moving along the rail moves the others in the list itself (the preview), not by the
// sortable's transforms: they glide to where they now stand, as the sortable's own room-making does.
const GLIDE_WHILE_HELD: AnimateLayoutChanges = (args) => (args.isSorting && !args.isDragging) || defaultAnimateLayoutChanges(args);

interface LiveDrag {
  key: RailPlaceKey;
  source: DragSource;
  /** A pointer's drag (mouse, pen, finger), not the keyboard's. */
  pointer: boolean;
}

type DragId = { id: unknown };

/** dnd-kit's attributes and listeners, without the props a rail button sets itself. */
export type RailTabDragProps = Omit<
  HTMLAttributes<HTMLElement>,
  "children" | "onClick" | "onDoubleClick" | "aria-label" | "aria-haspopup" | "aria-expanded" | "aria-pressed" | "aria-roledescription" | "aria-disabled"
>;

/** One of Raft's own destinations as the rail draws it: the fixed Search and the built-in places. */
export interface RailBuiltInTab {
  id: RailTabId;
  label: string;
  icon: ReactNode;
  active: boolean;
  showDot?: boolean;
  dotTooltip?: string;
  onSelect: (event: MouseEvent) => void;
  onDoubleClick?: () => void;
  /** Loads the destination's code on pointer down. */
  warm?: () => Promise<unknown>;
  testId: string;
}

interface RailPlacesNavProps {
  fixed: readonly RailBuiltInTab[];
  /** The built-in places this viewer can see now (flags, a guest's): a place on the list without one here isn't drawn. */
  builtIns: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>>;
  /** After the places, before More (a guest's Saved). */
  trailing?: ReactNode;
  trailingCount?: number;
}

function placeLabel(place: RailPlace, builtIns: RailPlacesNavProps["builtIns"]): string {
  return place.kind === "app" ? place.app.name : builtIns[place.key]?.label ?? place.key;
}

/** The nav's height in rail items, measured as the window changes (railSlots); unmeasured, everything fits. */
function useRailSlots(nav: HTMLElement | null): number {
  const [slots, setSlots] = useState(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    if (!nav) return;
    const measure = () => {
      const style = window.getComputedStyle(nav);
      const available = nav.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
      const item = (nav.querySelector("[data-rail-tab-id]") as HTMLElement | null)?.offsetHeight ?? 0;
      const gap = parseFloat(style.rowGap) || 0;
      setSlots(railSlots(available, item, gap));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [nav]);
  return slots;
}

export function RailPlacesNav({ fixed, builtIns, trailing = null, trailingCount = 0 }: RailPlacesNavProps) {
  const { formatMessage } = useIntl();
  const view = useRailPlaces();
  const actions = useRailPlaceActions();
  // The App whose page fills the main area (step 3): its item is selected, unless its empty state covers it.
  const appOnScreen = useRailAppOnScreen();
  const serverId = useServerStore((s) => s.current?.id);
  const unavailableShown = useRailPlaceUnavailableOn(serverId);
  const selectedApp = unavailableShown ? null : appOnScreen;
  const [navEl, setNavEl] = useState<HTMLElement | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const openEdit = useCallback(() => setEditOpen(true), []);
  const closeEdit = useCallback(() => setEditOpen(false), []);

  // While a place from More is over the rail, the list as it would be with it there: the rail and More draw it.
  const [preview, setPreview] = useState<RailPlaceKey[] | null>(null);
  const placeFor = useCallback((key: RailPlaceKey): RailPlace | null => {
    const onList = view.places.find((place) => place.key === key);
    if (onList) return onList;
    if (key.startsWith("app:")) {
      const app = view.placeableApps.find((one) => `app:${one.clientId}` === key);
      return app ? { kind: "app", key: key as `app:${string}`, app } : null;
    }
    return { kind: "built_in", key: key as RailBuiltInPlaceId };
  }, [view.placeableApps, view.places]);
  const places = useMemo(
    () => (preview ? preview.flatMap((key) => placeFor(key) ?? []) : view.places),
    [placeFor, preview, view.places],
  );

  const keys = useMemo(() => placeKeys(view.places), [view.places]);
  const isDrawn = useCallback((place: RailPlace) => place.kind === "app" || builtIns[place.key] !== undefined, [builtIns]);
  const drawable = useMemo(() => places.filter(isDrawn), [isDrawn, places]);
  const drawableKeys = useMemo(() => placeKeys(view.places.filter(isDrawn)), [isDrawn, view.places]);
  const slots = useRailSlots(navEl);
  const shownCount = visiblePlaceCount(drawable.length, slots, fixed.length, trailingCount);
  const shown = useMemo(() => drawable.slice(0, shownCount), [drawable, shownCount]);
  // More doesn't change while a place is dragged (drag-and-drop.md: the origin stays, dimmed): it is drawn from
  // the list as it is, not as the drag would make it. A place dragged out of it stays in it, and one the rail's
  // room folds into it appears there only once the place is let go. Otherwise the menu would reflow and move
  // mid-drag, and a cancel would glide back to where the row stood for a moment, not where it was.
  const settled = useMemo(() => view.places.filter(isDrawn), [isDrawn, view.places]);
  const settledShownCount = visiblePlaceCount(settled.length, slots, fixed.length, trailingCount);
  const overflow = useMemo(() => settled.slice(settledShownCount), [settled, settledShownCount]);
  const notOnListBuiltIns = useMemo(
    () => builtInsNotOnList(keys, (key) => builtIns[key] !== undefined).map((key) => builtIns[key]!),
    [builtIns, keys],
  );
  const notOnListApps = useMemo(() => appsNotOnList(keys, view.placeableApps), [keys, view.placeableApps]);

  const { save, remove, add } = actions;
  const move = useCallback((key: RailPlaceKey, direction: -1 | 1) => {
    const next = movePlace(keys, drawableKeys, key, direction);
    if (next) void save(next);
  }, [drawableKeys, keys, save]);

  // What the drag handlers read of this render (they are called between renders).
  const latest = useRef<{ keys: RailPlaceKey[]; shown: RailPlaceKey[]; fitsOnRail: (next: RailPlaceKey[], key: RailPlaceKey) => boolean }>({
    keys, shown: [], fitsOnRail: () => true,
  });
  const shownKeys = useMemo(() => placeKeys(shown), [shown]);
  useLayoutEffect(() => {
    latest.current = {
      keys,
      shown: shownKeys,
      // Whether `key` would be on the rail (not folded into More) were the list `next`.
      fitsOnRail: (next, key) => {
        const drawn = next.flatMap((k) => placeFor(k) ?? []).filter(isDrawn);
        const count = visiblePlaceCount(drawn.length, slots, fixed.length, trailingCount);
        return drawn.findIndex((place) => place.key === key) < count;
      },
    };
  }, [fixed.length, isDrawn, keys, placeFor, shownKeys, slots, trailingCount]);

  // A drag that ends over a tab can be followed by that tab's click; ignore
  // clicks for the rest of that event turn only. While a drag is live (incl.
  // the Space keyup that picked it up), clicks never open a tab.
  const dragging = useRef(false);
  const justDragged = useRef(false);
  const clicks = useClickBlock();
  const [refusal, setRefusal] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drag, setDrag] = useState<LiveDrag | null>(null);
  const dragRef = useRef<LiveDrag | null>(null);
  const previewRef = useRef<RailPlaceKey[] | null>(null);
  const showPreview = useCallback((next: RailPlaceKey[] | null) => {
    previewRef.current = next;
    setPreview(next);
  }, []);
  // More's menu: opened by a click, or by a place held on More (then closed again when that drag ends).
  const [moreOpen, setMoreOpenState] = useState(false);
  const moreOpenRef = useRef(false);
  const setMoreOpen = useCallback((open: boolean) => {
    moreOpenRef.current = open;
    setMoreOpenState(open);
  }, []);
  const openedByDrag = useRef(false);
  // While a place from More is dragged, its menu stays where it was opened (pinAnchor), however the rail makes room.
  const moreTrigger = useRef<HTMLButtonElement | null>(null);
  const [moreAnchor, setMoreAnchor] = useState<PinnedAnchor | null>(null);
  const dwell = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopDwell = useCallback(() => {
    if (dwell.current) clearTimeout(dwell.current);
    dwell.current = null;
  }, []);
  // What the drop did, for its announcement (dnd-kit announces after onDragEnd runs).
  const outcome = useRef<string | null>(null);

  const fixedIds = useMemo(() => new Set<unknown>(fixed.map((tab) => tab.id)), [fixed]);
  const sensors = useDragSensors(SENSOR_OPTIONS);

  const navRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { navRef.current = navEl; }, [navEl]);
  // A place in More is measured as the rail tile it is dragged as (a rail slot's size, on its row's icon).
  const measuring = useMemo<MeasuringConfiguration>(() => {
    const slot = () => navRef.current?.querySelector<HTMLElement>("[data-rail-tab-id]") ?? null;
    return { droppable: DROPPABLE_MEASURING, draggable: { measure: (node) => measureRailDragged(node, slot) } };
  }, []);
  // A keyboard drag: the nearest place on the rail. A pointer's: the open menu or More under the hand, else the
  // place on the rail nearest to it, else (off the rail) nothing, which is a cancel.
  const railCollision = useCallback<CollisionDetection>((args) => {
    const railTargets = args.droppableContainers.filter((entry) => entry.id !== MORE_ID && entry.id !== MENU_ID);
    const point = args.pointerCoordinates;
    if (!dragRef.current?.pointer || !point) return closestCenter({ ...args, droppableContainers: railTargets });
    for (const id of [MENU_ID, MORE_ID]) {
      const node = args.droppableContainers.find((entry) => entry.id === id)?.node.current;
      if (node && within(node.getBoundingClientRect(), point)) return [{ id }];
    }
    const nav = navRef.current;
    if (!nav || !within(nav.getBoundingClientRect(), point)) return [];
    const at = { top: point.y, bottom: point.y, left: point.x, right: point.x, width: 0, height: 0 };
    return closestCenter({ ...args, collisionRect: at, droppableContainers: railTargets });
  }, []);

  const keptRefusal = formatMessage({ id: "layout.railPlaces.keptStayOnRail" });
  const fixedRefusal = formatMessage({ id: "layout.railPlaces.searchStaysFirst" });

  const onDragStart = useCallback((event: DragStartEvent) => {
    const key = event.active.id as RailPlaceKey;
    const source: DragSource = (event.active.data.current as { source?: DragSource } | undefined)?.source === "menu" ? "menu" : "rail";
    const live = { key, source, pointer: !isKeyboardEvent(event.activatorEvent) };
    dragRef.current = live;
    if (source === "menu" && moreTrigger.current) setMoreAnchor(pinAnchor(moreTrigger.current));
    outcome.current = null;
    dragging.current = true;
    clicks.block();
    setRailDragging(true);
    setDrag(live);
    setActiveId(String(key));
  }, [clicks]);

  // A pointer's drag, as the hand moves, from the rail or from More alike: one rule (railSlotAt, the halves of the
  // places it is over) decides where the place stands on the rail. The rail makes room there by drawing the list
  // with it there (the preview), with nothing of the sortable's own nearest-centre sorting on top (strategy), and a
  // release saves that same list (onDragEnd). The keyboard's drag keeps the sortable's steps.
  const followHand = useCallback((event: DragMoveEvent) => {
    const live = dragRef.current;
    if (!live?.pointer) return;
    // What the hand is over now (dnd-kit's `over` is a render behind on a move).
    const overId = event.collisions?.[0]?.id ?? null;
    const hand = event.activatorEvent ? getEventCoordinates(event.activatorEvent) : null;
    const point = hand && { x: hand.x + event.delta.x, y: hand.y + event.delta.y };
    const nav = navRef.current;
    // On More or in its menu, off the rail, or over Search (refused: nothing makes room), it is where it was, as a
    // release there leaves it (moved by More's own rules, or put back).
    if (isMoreTarget(overId) || !point || !nav || !within(nav.getBoundingClientRect(), point) || (overId !== null && fixedIds.has(overId))) {
      if (previewRef.current) showPreview(null);
      return;
    }
    const slot = railSlotAt(standingPlaces(nav, fixedIds), live.key, point.y);
    if (!slot) return;
    const { keys: list, fitsOnRail } = latest.current;
    const target = slot.target as RailPlaceKey;
    let next = placeNextTo(list, live.key, target, slot.after);
    // On a full rail, past the last place shown is More: it stands before that place instead.
    if (next && slot.after && !fitsOnRail(next, live.key)) next = placeNextTo(list, live.key, target, false);
    if (!next) return;
    // A place from the rail back in its own slot is where it was: nothing to save.
    if (live.source === "rail" && next.join("\n") === list.join("\n")) {
      if (previewRef.current) showPreview(null);
      return;
    }
    if (next.join("\n") !== previewRef.current?.join("\n")) showPreview(next);
  }, [fixedIds, showPreview]);

  const onDragMove = useCallback((event: DragMoveEvent) => {
    followHand(event);
  }, [followHand]);

  const onDragOver = useCallback((event: DragOverEvent) => {
    const live = dragRef.current;
    const overId = event.over?.id ?? null;
    const overFixed = overId !== null && fixedIds.has(overId);
    if (!live || live.source === "rail") {
      const kept = isRailKeptPlaceId(event.active.id);
      setRefusal(overFixed ? fixedRefusal : kept && isMoreTarget(overId) ? keptRefusal : null);
      // Held on More for a moment, More opens (never for Chat and Activity, which it won't take).
      if (overId === MORE_ID && !kept && live?.pointer) {
        if (!moreOpenRef.current && !dwell.current) {
          dwell.current = setTimeout(() => {
            dwell.current = null;
            if (!dragRef.current) return;
            openedByDrag.current = true;
            setMoreOpen(true);
          }, MORE_DWELL_MS);
        }
      } else {
        stopDwell();
      }
    } else {
      // A place from More.
      setRefusal(overFixed ? fixedRefusal : null);
    }
    followHand(event);
  }, [fixedIds, fixedRefusal, followHand, keptRefusal, setMoreOpen, stopDwell]);

  const finishDrag = useCallback(() => {
    dragRef.current = null;
    dragging.current = false;
    setRailDragging(false);
    justDragged.current = true;
    clicks.release();
    stopDwell();
    setRefusal(null);
    setActiveId(null);
    setDrag(null);
    setMoreAnchor(null);
    showPreview(null);
    // More opened by the drag closes with it; a menu the person opened (and dragged out of) stays.
    if (openedByDrag.current) {
      openedByDrag.current = false;
      setMoreOpen(false);
    }
    setTimeout(() => { justDragged.current = false; }, 0);
  }, [clicks, setMoreOpen, showPreview, stopDwell]);

  const nameOf = useCallback((id: unknown): string => {
    if (isMoreTarget(id)) return formatMessage({ id: "layout.railPlaces.more" });
    const tab = fixed.find((one) => one.id === id);
    if (tab) return tab.label;
    const place = typeof id === "string" ? placeFor(id as RailPlaceKey) : null;
    return place ? placeLabel(place, builtIns) : "";
  }, [builtIns, fixed, formatMessage, placeFor]);

  // Where a pointer's drop put the place, for a screen reader: after the place now above it on the rail (`onRail`),
  // or before the one below it when it is first. `added`: it wasn't on the list before.
  const landedAnnouncement = useCallback((key: RailPlaceKey, onRail: readonly RailPlaceKey[], added: boolean): string => {
    const name = nameOf(key);
    const at = onRail.indexOf(key);
    const above = at > 0 ? onRail[at - 1] : undefined;
    const below = at >= 0 ? onRail[at + 1] : undefined;
    const neighbour = above ?? below;
    if (!neighbour) {
      return formatMessage({ id: added ? "layout.railPlaces.dragAdded" : "layout.leftRail.dragDropped" }, { name });
    }
    const values = { name, target: nameOf(neighbour), side: above ? "after" : "before" };
    return formatMessage({ id: added ? "layout.railPlaces.dragAddedNextTo" : "layout.railPlaces.dragDroppedNextTo" }, values);
  }, [formatMessage, nameOf]);

  const onDragEnd = useCallback((event: DragEndEvent) => {
    const live = dragRef.current;
    const menuOpen = moreOpenRef.current;
    const staged = previewRef.current;
    const { keys: list, shown: onRail } = latest.current;
    finishDrag();
    const key = event.active.id as RailPlaceKey;
    const over = event.over?.id ?? null;
    const name = nameOf(key);
    const cancelled = () => { outcome.current = formatMessage({ id: "layout.leftRail.dragCancelled" }, { name }); };
    if (live?.source === "rail" && isMoreTarget(over)) {
      if (isRailKeptPlaceId(key)) {
        cancelled();
        return;
      }
      // On the open menu, or on More once it opened: removed, with Undo.
      if (menuOpen) {
        remove(key, name);
        outcome.current = formatMessage({ id: "layout.railPlaces.removed" }, { name });
        return;
      }
      // On More before it opened: only to the rail's last spot.
      const last = onRail.at(-1);
      const next = last && last !== key ? movePlaceTo(list, key, last) : null;
      if (next) void save(next);
      outcome.current = last && last !== key
        ? formatMessage({ id: "layout.leftRail.dragDroppedAt" }, { name, target: nameOf(last) })
        : formatMessage({ id: "layout.leftRail.dragDropped" }, { name });
      return;
    }
    if (live?.pointer) {
      const hand = event.activatorEvent ? getEventCoordinates(event.activatorEvent) : null;
      const onNav = hand !== null && navRef.current !== null
        && within(navRef.current.getBoundingClientRect(), { x: hand.x + event.delta.x, y: hand.y + event.delta.y });
      // Let go on the rail: it lands where it stands, the slot the rail made room at (moved, or added from More);
      // let go on Search, back in More's menu or anywhere else, it goes back.
      if ((over === null && !onNav) || (over !== null && (fixedIds.has(over) || isMoreTarget(over)))) {
        cancelled();
        return;
      }
      if (!staged || !onRail.includes(key)) {
        // A place from the rail let go in its own slot stays; one from More that never stood on the rail goes back.
        if (live.source === "menu") cancelled();
        else outcome.current = formatMessage({ id: "layout.leftRail.dragDropped" }, { name });
        return;
      }
      void save(staged);
      outcome.current = landedAnnouncement(key, onRail, !list.includes(key));
      return;
    }
    // The keyboard's drop on a refused place (Search), or in place, changes nothing.
    if (over === null || over === key || fixedIds.has(over)) return;
    // Moved within the whole list, so places this person can't see keep their spot.
    const next = movePlaceTo(list, key, over as RailPlaceKey);
    if (next) void save(next);
  }, [finishDrag, fixedIds, formatMessage, landedAnnouncement, nameOf, remove, save]);

  const onDragCancel = useCallback(() => {
    finishDrag();
  }, [finishDrag]);

  const guardClick = useCallback((onClick: (event: MouseEvent) => void) => (event: MouseEvent) => {
    if (dragging.current || justDragged.current) {
      event.preventDefault();
      return;
    }
    onClick(event);
  }, []);
  // Over Search nothing makes way: the place is refused, not offered. Nothing moves for a place not on the rail,
  // nor by sorting for a pointer's drag: the list drawn with it where it stands (followHand) is its room. The
  // keyboard's steps are the sortable's.
  const fromMenu = drag?.source === "menu";
  const pointerDrag = drag?.pointer ?? false;
  const strategy = useCallback<SortingStrategy>((args) => (
    pointerDrag || args.activeIndex < 0 || (args.overIndex >= 0 && args.overIndex < fixed.length) ? null : verticalListSortingStrategy(args)
  ), [fixed.length, pointerDrag]);

  // A rail taken away mid-drag (a server switch) doesn't leave the tooltips off.
  useEffect(() => () => {
    setRailDragging(false);
    if (dwell.current) clearTimeout(dwell.current);
  }, []);

  const onMoreOpenChange = useCallback((open: boolean) => {
    // A drag keeps More as it is: open while a place is dragged out of it or held on it.
    if (!open && dragRef.current) return;
    openedByDrag.current = false;
    setMoreOpen(open);
  }, [setMoreOpen]);

  const accessibility = useMemo(() => ({
    screenReaderInstructions: { draggable: formatMessage({ id: "layout.leftRail.dragInstructions" }) },
    announcements: {
      onDragStart: ({ active }: { active: DragId }) =>
        formatMessage({ id: "layout.leftRail.dragPickedUp" }, { name: nameOf(active.id) }),
      onDragOver: ({ active, over }: { active: DragId; over: DragId | null }) => {
        if (over && fixedIds.has(over.id)) return fixedRefusal;
        if (over && isRailKeptPlaceId(active.id) && isMoreTarget(over.id)) return keptRefusal;
        return over
          ? formatMessage({ id: "layout.leftRail.dragOver" }, { name: nameOf(active.id), target: nameOf(over.id) })
          : formatMessage({ id: "layout.leftRail.dragNotOver" }, { name: nameOf(active.id) });
      },
      onDragEnd: ({ active, over }: { active: DragId; over: DragId | null }) => {
        if (outcome.current) return outcome.current;
        if (!over) return formatMessage({ id: "layout.leftRail.dragDropped" }, { name: nameOf(active.id) });
        // A drop on Search is a cancel.
        if (fixedIds.has(over.id)) return formatMessage({ id: "layout.leftRail.dragCancelled" }, { name: nameOf(active.id) });
        return formatMessage({ id: "layout.leftRail.dragDroppedAt" }, { name: nameOf(active.id), target: nameOf(over.id) });
      },
      onDragCancel: ({ active }: { active: DragId }) =>
        formatMessage({ id: "layout.leftRail.dragCancelled" }, { name: nameOf(active.id) }),
    },
  }), [fixedIds, fixedRefusal, formatMessage, keptRefusal, nameOf]);

  const ids = useMemo(() => [...fixed.map((tab) => tab.id as string), ...shown.map((place) => place.key as string)], [fixed, shown]);
  const lastIndex = drawable.length - 1;
  // The place from More standing on the rail: there it is the rail's (its slot is what dnd-kit drags), and its row
  // in More is only its dimmed origin.
  const heldInMore = fromMenu && drag && shownKeys.includes(drag.key) ? drag.key : null;

  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={railCollision}
        modifiers={pointerDrag ? POINTER_MODIFIERS : KEYBOARD_MODIFIERS}
        measuring={measuring}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={onDragCancel}
        accessibility={accessibility}
        autoScroll={false}
      >
        <SortableContext items={ids} strategy={strategy}>
          {fixed.map((tab) => (
            <SortableSlot key={tab.id} id={tab.id} disabled={FIXED_SORTABLE_DISABLED}>
              {(dragProps) => (
                <PlaceMenu label={tab.label} onEdit={view.ready ? openEdit : undefined}>
                  <BuiltInButton tab={tab} dragProps={dragProps} guardClick={guardClick} />
                </PlaceMenu>
              )}
            </SortableSlot>
          ))}
          {shown.map((place, index) => (
            <SortableSlot key={place.key} id={place.key} disabled={!view.ready} glide={pointerDrag}>
              {(dragProps) => (
                <PlaceMenu
                  label={placeLabel(place, builtIns)}
                  app={place.kind === "app" ? place.app : undefined}
                  placeKey={place.key}
                  canMoveUp={view.ready && index > 0}
                  canMoveDown={view.ready && index < lastIndex}
                  onMove={view.ready ? move : undefined}
                  onRemove={view.ready && !isRailKeptPlaceId(place.key) ? remove : undefined}
                  removable={!isRailKeptPlaceId(place.key)}
                  onEdit={view.ready ? openEdit : undefined}
                >
                  {place.kind === "app"
                    ? <AppPlaceButton app={place.app} selected={place.app.clientId === selectedApp} dragProps={dragProps} guardClick={guardClick} />
                    : <BuiltInButton tab={builtIns[place.key]!} dragProps={dragProps} guardClick={guardClick} />}
                </PlaceMenu>
              )}
            </SortableSlot>
          ))}
        </SortableContext>
        {trailing}
        <RailMore
          overflow={overflow}
          firstOverflowIndex={settledShownCount}
          lastIndex={settled.length - 1}
          held={heldInMore}
          triggerRef={moreTrigger}
          anchor={moreAnchor}
          builtIns={builtIns}
          notOnListBuiltIns={notOnListBuiltIns}
          notOnListApps={notOnListApps}
          selectedApp={selectedApp}
          ready={view.ready}
          open={moreOpen}
          onOpenChange={onMoreOpenChange}
          dropTarget={pointerDrag}
          onMove={move}
          onRemove={remove}
          onAdd={add}
          onEdit={view.ready ? openEdit : undefined}
        />
        {/* What the hand holds: a copy of the place's icon on the popover surface (DragLift's lift look), the
            size of a rail tile: dnd-kit sizes it as the dragged node's measure, a rail slot, or for a place in More
            a slot-sized tile on its row's icon (measureRailDragged). A drop glides it onto the place's rail slot,
            a cancel back onto the icon it came from. */}
        <DragLift
          modifiers={fromMenu ? MENU_LIFT_MODIFIERS : pointerDrag ? POINTER_MODIFIERS : KEYBOARD_LIFT_MODIFIERS}
          autoScroll={false}
          className="flex items-center justify-center text-foreground [&_svg]:size-5"
        >
          {activeId ? liftIcon(placeFor(activeId as RailPlaceKey), builtIns) : null}
        </DragLift>
        {refusal ? <DragRefusalHint>{refusal}</DragRefusalHint> : null}
        {/* A place from More standing on the rail moves the others: measure them where they now are. */}
        <DragRemeasure version={preview} />
      </DndContext>
      {editOpen ? (
        <EditNavigationBarDialog fixed={fixed} builtIns={builtIns} onClose={closeEdit} />
      ) : null}
      {/* The nav these items sit in, measured for how many fit. */}
      <NavMeasureProbe onNav={setNavEl} />
    </>
  );
}

function liftIcon(place: RailPlace | null, builtIns: RailPlacesNavProps["builtIns"]): ReactNode {
  if (place?.kind === "app") return <RailAppIcon app={place.app} />;
  return place ? builtIns[place.key]?.icon ?? null : null;
}

/** Hands the nav element (this probe's parent) to the slot measurement. */
function NavMeasureProbe({ onNav }: { onNav: (nav: HTMLElement | null) => void }) {
  const ref = useCallback((node: HTMLSpanElement | null) => {
    onNav(node?.parentElement?.closest("nav") ?? null);
  }, [onNav]);
  return <span ref={ref} hidden aria-hidden="true" />;
}

function SortableSlot({ id, disabled, glide = false, children }: {
  id: string;
  disabled: boolean | { draggable: boolean; droppable: boolean };
  /** A place is held by a pointer: this slot glides to where the list drawn with it where it stands puts it. */
  glide?: boolean;
  children: (dragProps: RailTabDragProps) => ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id, disabled, data: RAIL_SOURCE, animateLayoutChanges: glide ? GLIDE_WHILE_HELD : defaultAnimateLayoutChanges,
  });
  const dragProps = useMemo<RailTabDragProps>(() => {
    // dnd-kit's attributes carry `aria-pressed`, `aria-roledescription="sortable"` and, for a sortable that
    // cannot be dragged (the fixed Search tab, or any place before the layout is ready),
    // `aria-disabled="true"`: the item's own selected state owns aria-pressed, the item stays a button (or
    // link) to a screen reader, and whether the button can be clicked comes only from its own state — a
    // place that cannot move is still a place you can open. The drag instructions still reach it through
    // `aria-describedby`.
    const {
      "aria-pressed": _dragPressed,
      "aria-roledescription": _dragRoleDescription,
      "aria-disabled": _dragDisabled,
      ...dragAttributes
    } = attributes;
    return { ...dragAttributes, ...listeners };
  }, [attributes, listeners]);
  const style = useMemo(() => ({ transform: CSS.Translate.toString(transform), transition }), [transform, transition]);
  const content = useMemo(() => children(dragProps), [children, dragProps]);
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="relative flex justify-center"
      // raft-ui drag-and-drop: the place a drag came from stays at 40% while the copy follows the hand.
      data-drag-origin={isDragging ? "" : undefined}
      data-rail-tab-id={id}
      // A hold here arms the drag: the place's tooltip leaves it alone (DS Tooltip › Touch screens).
      {...longPressOwnerProps(!(disabled === true || (typeof disabled === "object" && disabled.draggable)))}
    >
      {content}
    </div>
  );
}

export function BuiltInButton({ tab, dragProps, guardClick }: {
  tab: RailBuiltInTab;
  dragProps: RailTabDragProps;
  guardClick: (onClick: (event: MouseEvent) => void) => (event: MouseEvent) => void;
}) {
  const props = useMemo(() => (tab.warm ? {
    ...dragProps,
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      void tab.warm?.().catch(() => {});
      dragProps.onPointerDown?.(event);
    },
  } : dragProps), [dragProps, tab]);
  return (
    <RailTabButton
      {...(props as HTMLAttributes<HTMLButtonElement>)}
      icon={tab.icon}
      label={tab.label}
      active={tab.active}
      showDot={tab.showDot}
      dotInactiveOnly
      dotTooltip={tab.dotTooltip}
      onClick={guardClick(tab.onSelect)}
      onDoubleClick={tab.onDoubleClick}
      testId={tab.testId}
    />
  );
}

