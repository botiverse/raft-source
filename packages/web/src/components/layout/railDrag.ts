import { useEffect, useSyncExternalStore } from "react";

/**
 * Whether a rail place is being dragged (RailPlacesNav). While one is, no
 * rail item shows its hover tooltip: the only words beside the rail are the
 * drag's own refusal ("Search stays first", "Chat and Activity stay on the rail"; raft-ui
 * drag-and-drop: nothing else floats over the hand).
 */
let dragging = false;
const listeners = new Set<() => void>();

export function setRailDragging(next: boolean): void {
  if (dragging === next) return;
  dragging = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => dragging;
const readServer = () => false;

export function useRailDragging(): boolean {
  return useSyncExternalStore(subscribe, read, readServer);
}

/**
 * Calls `close` the moment a rail drag starts: a place's menu that a finger's
 * long press opened closes as the same finger moves on and picks the place up
 * (a phone's home screen; raft-ui touch-drag: whoever owns the menu closes it).
 */
export function useCloseOnRailDrag(close: () => void): void {
  useEffect(() => subscribe(() => {
    if (dragging) close();
  }), [close]);
}
