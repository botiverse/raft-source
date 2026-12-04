import { useCallback, useEffect, useMemo, useRef } from "react";
import type { PointerEventHandler, TouchEventHandler } from "react";
import { getClientRect } from "@dnd-kit/core";
import type { ClientRect, Modifier } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";

/**
 * What the rail's drag (RailPlacesNav) and More (RailMore) share: More and
 * its open menu as drop targets, where a dragged place came from, and the
 * guard that keeps a drag's release from clicking.
 */

/** The More button and its open menu as drop targets (a pointer drag only). */
export const MORE_ID = "rail:more";
export const MENU_ID = "rail:more-menu";
/** How long a place is held on More before its menu opens. */
export const MORE_DWELL_MS = 500;
/** How long after a drag's release a click is still the drag's own (dnd-kit's sensor keeps its own click guard as long). */
const CLICK_AFTER_DROP_MS = 50;

export type DragSource = "rail" | "menu";
export const RAIL_SOURCE = { source: "rail" as DragSource };
export const MENU_SOURCE = { source: "menu" as DragSource };

/** What a place in the More menu needs to be dragged out of it: its node, the presses that pick it up, and whether it is the one held. */
export interface MoreItemDrag {
  setNodeRef: (node: HTMLElement | null) => void;
  /** A mouse's or a pen's press. */
  onPointerDown?: PointerEventHandler<HTMLElement>;
  /** A finger's: it picks the place up on the first move after a still hold (raft-ui's useDragSensors). */
  onTouchStart?: TouchEventHandler<HTMLElement>;
  dragging: boolean;
}

export function isMoreTarget(id: unknown): boolean {
  return id === MORE_ID || id === MENU_ID;
}

export function isKeyboardEvent(event: Event | null | undefined): boolean {
  return typeof KeyboardEvent !== "undefined" && event instanceof KeyboardEvent;
}

export function within(rect: DOMRect, point: { x: number; y: number }): boolean {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
}

/** A place on the rail where it stands: its slot's top and bottom, without any transform laid over it. */
export interface StandingPlace {
  key: string;
  top: number;
  bottom: number;
}

/** The places on the rail `nav` in order, where they stand (the fixed tabs, `fixed`, left out). */
export function standingPlaces(nav: HTMLElement, fixed: ReadonlySet<unknown>): StandingPlace[] {
  return [...nav.querySelectorAll<HTMLElement>("[data-rail-tab-id]")].flatMap((slot) => {
    const key = slot.dataset.railTabId;
    if (!key || fixed.has(key)) return [];
    const box = getClientRect(slot, { ignoreTransform: true });
    return [{ key, top: box.top, bottom: box.bottom }];
  });
}

/**
 * The one rule for where a place held by a pointer stands on the rail, dragged
 * along it or out of More alike, for a pointer at height `y` over the rail's
 * places as they now stand (`places`, in order; `held`, the dragged place,
 * among them once it stands there): the
 * rail makes room there while it is held, and that is where it lands when let
 * go. Over a place, its upper half is before it and its lower half after it;
 * in the gap between two places it is between them; above the first, before
 * it; below the last, after it. Over the held place itself, or in a gap
 * beside it, it is already there: null, it stays.
 */
export function railSlotAt(places: readonly StandingPlace[], held: string, y: number): { target: string; after: boolean } | null {
  for (let i = 0; i < places.length; i++) {
    const place = places[i]!;
    if (y < place.top) {
      if (place.key === held || places[i - 1]?.key === held) return null;
      return { target: place.key, after: false };
    }
    if (y <= place.bottom) {
      if (place.key === held) return null;
      return { target: place.key, after: y > (place.top + place.bottom) / 2 };
    }
  }
  const last = places.at(-1);
  if (!last || last.key === held) return null;
  return { target: last.key, after: true };
}

/** Set on a place's row in More's menu (`data-rail-more-place` on MoreAppItem, MoreBuiltInItem): the rail measures it as a tile. */
export const MORE_PLACE_ATTR = "data-rail-more-place";

/**
 * dnd-kit's measure of a dragged node (DndContext `measuring.draggable`). A
 * place's row in More is measured as the rail tile it is dragged as: a rail
 * slot's size (`slot`, the first one on the rail), centred on the row's icon
 * (its first element). dnd-kit draws the lifted copy in a frame of that
 * measure and glides it back there on a cancel, so the copy is a tile and
 * returns to the icon it came from; on a drop onto the rail the dragged node
 * is the place's rail slot, measured as itself, so the tile glides exactly
 * onto it, as a drag from the rail does. Anything else, or a row with nothing
 * to measure, is measured as dnd-kit does (ignoring transforms).
 */
export function measureRailDragged(node: HTMLElement, slot: () => HTMLElement | null): ClientRect {
  const own = getClientRect(node, { ignoreTransform: true });
  if (!node.hasAttribute(MORE_PLACE_ATTR)) return own;
  const icon = node.firstElementChild?.getBoundingClientRect();
  const size = slot()?.getBoundingClientRect();
  if (!icon || !size || (icon.width === 0 && icon.height === 0) || size.width === 0 || size.height === 0) return own;
  const left = icon.left + icon.width / 2 - size.width / 2;
  const top = icon.top + icon.height / 2 - size.height / 2;
  return { left, top, width: size.width, height: size.height, right: left + size.width, bottom: top + size.height };
}

/** Where More's menu is placed from while a place is dragged out of it: More as it stood when the drag started. */
export interface PinnedAnchor {
  getBoundingClientRect: () => DOMRect;
  contextElement: Element;
}

/**
 * More's button where it is now, as a fixed anchor for its menu. While a place
 * from More stands on the rail, the rail makes room and pushes More down; a
 * menu anchored to the button would follow it, move under the hand, and a
 * cancel would glide back to where the row stood for a moment, not where it
 * was. Pinned here, the menu stays put for the whole drag.
 */
export function pinAnchor(element: Element): PinnedAnchor {
  const rect = element.getBoundingClientRect();
  return { getBoundingClientRect: () => rect, contextElement: element };
}

/** Each drag's frame for the copy: the dragged node's rect when the drag started, keyed by the press that started it. */
const liftFrames = new WeakMap<Event, ClientRect>();

/**
 * Keeps the middle of the lifted copy's frame on the pointer. dnd-kit draws
 * the copy in its frame where the dragged node was and moves it 1:1 from the
 * grab point; a place picked up from a row of More's menu (232px wide) is a
 * tile on the row's icon (measureRailDragged), maybe far from where the row
 * was pressed. The frame is the node's first measure (dnd-kit's own overlay
 * keeps that one too, while the node itself may leave the menu mid-drag).
 */
export const centreOnPointer: Modifier = ({ activatorEvent, activeNodeRect, transform }) => {
  if (!activatorEvent) return transform;
  let frame = liftFrames.get(activatorEvent);
  if (!frame && activeNodeRect) {
    frame = activeNodeRect;
    liftFrames.set(activatorEvent, frame);
  }
  const start = getEventCoordinates(activatorEvent);
  if (!frame || !start) return transform;
  return {
    ...transform,
    x: transform.x + start.x - (frame.left + frame.width / 2),
    y: transform.y + start.y - (frame.top + frame.height / 2),
  };
};

/**
 * Once a drag has started, letting go never clicks (not even where it
 * started). dnd-kit's pointer sensor only stops the click's propagation on the
 * document, so React's handlers never hear it, but the browser still follows
 * a link: an App's place (an `<a>`) opened its App on a drop in place. This
 * cancels every click from the window's capture phase, before anything else
 * hears it, for the whole drag and a moment after the release.
 */
export function useClickBlock() {
  const off = useRef<(() => void) | null>(null);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unblock = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    off.current?.();
    off.current = null;
  }, []);
  const block = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    if (off.current) return;
    const stop = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", stop, true);
    off.current = () => window.removeEventListener("click", stop, true);
  }, []);
  const release = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = setTimeout(unblock, CLICK_AFTER_DROP_MS);
  }, [unblock]);
  // Taken away (a server switch): nothing is left on the window.
  useEffect(() => unblock, [unblock]);
  return useMemo(() => ({ block, release }), [block, release]);
}
