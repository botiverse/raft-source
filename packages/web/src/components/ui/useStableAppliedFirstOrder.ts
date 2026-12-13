import { useEffect, useLayoutEffect, useState } from "react";

/**
 * Whether a pointer gesture is under way anywhere on the page (window
 * capture): from its first pointerdown until, once its last pointer is up,
 * just after its click (the click's own handlers run first), a cancel, or a
 * while after the lift when no click comes; at most a while after its last
 * pointerdown, should a press never end (a lost pointerup). A menu that closes
 * inside one (a touch closes a Popover by the time the compatibility
 * mousedown comes, before the click) waits for it to end.
 */
let gesture = false;
const pressedPointers = new Set<number>();
let gestureTimer: number | undefined;
let gestureCapTimer: number | undefined;
let gestureWatchers = 0;
const gestureEnders = new Set<() => void>();
/** After the last pointerup, how long a click may take to follow before the gesture counts as over without one. */
const CLICK_AFTER_LIFT_MS = 400;
/** The longest a gesture lasts from its last pointerdown, so one whose end never comes does not hold the filters for good. */
const GESTURE_CAP_MS = 2000;

function endGesture() {
  window.clearTimeout(gestureTimer);
  window.clearTimeout(gestureCapTimer);
  gesture = false;
  pressedPointers.clear();
  for (const ender of [...gestureEnders]) ender();
}
function endGestureIn(ms: number) {
  window.clearTimeout(gestureTimer);
  gestureTimer = window.setTimeout(endGesture, ms);
}
const pointerDown = (event: PointerEvent) => {
  window.clearTimeout(gestureTimer);
  window.clearTimeout(gestureCapTimer);
  gestureCapTimer = window.setTimeout(endGesture, GESTURE_CAP_MS);
  pressedPointers.add(event.pointerId);
  gesture = true;
};
const pointerUp = (event: PointerEvent) => {
  pressedPointers.delete(event.pointerId);
  if (gesture && pressedPointers.size === 0) endGestureIn(CLICK_AFTER_LIFT_MS);
};
const pointerCancel = (event: PointerEvent) => {
  pressedPointers.delete(event.pointerId);
  if (gesture && pressedPointers.size === 0) endGestureIn(0);
};
const clicked = () => {
  if (gesture && pressedPointers.size === 0) endGestureIn(0);
};
const GESTURE_LISTENERS = [["pointerdown", pointerDown], ["pointerup", pointerUp], ["pointercancel", pointerCancel], ["click", clicked]] as const;

function watchGestures() {
  if (gestureWatchers++ === 0) for (const [type, listener] of GESTURE_LISTENERS) window.addEventListener(type, listener, true);
  return () => {
    if (--gestureWatchers > 0) return;
    for (const [type, listener] of GESTURE_LISTENERS) window.removeEventListener(type, listener, true);
    window.clearTimeout(gestureTimer);
    window.clearTimeout(gestureCapTimer);
    gesture = false;
    pressedPointers.clear();
  };
}

/**
 * Whether a list toolbar holds its filters (order, Clear all): while a filter
 * menu is open and, when a pointer gesture closed it, until that gesture is
 * over. Otherwise the chips would move under the finger and the tap would
 * land on the chip that moved into its place. Escape and the like release at
 * once, in the render that closes the menu.
 */
export function useFilterMenuHold(menuOpen: boolean): boolean {
  const [wasOpen, setWasOpen] = useState(menuOpen);
  const [lingering, setLingering] = useState(false);
  if (wasOpen !== menuOpen) {
    setWasOpen(menuOpen);
    setLingering(!menuOpen && gesture);
  }
  useEffect(watchGestures, []);
  useEffect(() => {
    if (!lingering) return;
    const release = () => setLingering(false);
    if (!gesture) {
      release();
      return;
    }
    gestureEnders.add(release);
    return () => {
      gestureEnders.delete(release);
    };
  }, [lingering]);
  return menuOpen || lingering;
}

/**
 * `value` as it was when `held` last was false, for as long as `held` is
 * true; `value` itself otherwise. A list toolbar holds what a filter changes
 * around it (the filters' order, Clear all) while that filter's menu is open,
 * and lets it all change at once on close. `value` should compare by
 * `Object.is` (a string, a boolean), or it is never kept.
 */
export function useHeldWhile<T>(value: T, held: boolean): T {
  const [kept, setKept] = useState(value);
  // Kept in step after each committed render while not held (before paint), never from a render React throws away
  // (useFilterMenuHold's own catch-up pass would otherwise keep the value it had not yet held). The render that lets
  // go already shows `value` itself.
  useLayoutEffect(() => {
    if (!held) setKept(value);
  }, [held, value]);
  return held ? kept : value;
}

const KEY_SEPARATOR = "\u0000";

/**
 * A list toolbar's filters, the applied first, so they are in view before any
 * scrolling (Raft DS › FitToolbar). The order is only worked out again while
 * the toolbar does not hold its filters (`held` false, useFilterMenuHold): picking or removing values in an
 * open menu changes that chip's own count and look, never where it or the
 * others stand; closing the menu reorders them once.
 */
export function useStableAppliedFirstOrder<T extends { key: string; applied: boolean }>(items: readonly T[], held: boolean): T[] {
  const appliedFirst = [...items.filter((item) => item.applied), ...items.filter((item) => !item.applied)];
  const order = useHeldWhile(appliedFirst.map((item) => item.key).join(KEY_SEPARATOR), held);
  const rank = new Map(order.split(KEY_SEPARATOR).map((key, index) => [key, index]));
  // A filter that came while the menu was open (none held for it) goes after the held ones, in applied-first order.
  const rankOf = (item: T) => rank.get(item.key) ?? rank.size + appliedFirst.indexOf(item);
  return [...items].sort((a, b) => rankOf(a) - rankOf(b));
}
