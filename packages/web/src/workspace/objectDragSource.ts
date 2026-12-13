import { useCallback, useLayoutEffect, useRef } from "react";

import type { PaneObjectRef } from "./openObject";

/**
 * Something in a message a person can drag into the workspace tabs shell's panes (#proj-workspace:#486;
 * raft-design tabs-and-panes.md, Dragging and Opening an object): the object its click opens through openObject,
 * so a drop opens the same object a click would.
 *
 * The element only registers what it opens; nothing here makes it draggable. The shell (workspace/shell/
 * shellDrag.tsx, in its lazy chunk, mounted only with `workspace_tabs_v0` on) watches presses in messages and asks
 * this registry; with the shell not mounted nobody asks, so a registered element is exactly what it was: no
 * attribute, no listener, no change. A marked web link (webLinkRouting.ts) needs no registration: the shell reads
 * its address, as WebLinkRouter does on a click.
 */
export interface ObjectDragSource {
  /** What the element's click opens (its openObject ref). */
  ref: PaneObjectRef;
  /** What the hand holds while it is dragged: the object's name as the element shows it. */
  title: string;
  /**
   * What the element's own open does around openObject, done around the drop too (an Artifact card keeps its card
   * and its title for the tab: artifactLegacyOpener.ts).
   */
  around?: (land: () => void) => void;
}

const sources = new WeakMap<Element, () => ObjectDragSource | null>();

/**
 * Registers the element the returned ref is put on as a drag source for `source` (null: none, as now). The ref
 * callback is stable; the source is read at the press, so it is always the latest render's.
 */
export function useObjectDragSource(source: ObjectDragSource | null): (element: HTMLElement | null) => void {
  const latest = useRef(source);
  useLayoutEffect(() => {
    latest.current = source;
  });
  return useCallback((element: HTMLElement | null) => {
    if (element) sources.set(element, () => latest.current);
  }, []);
}

/** What `element` registered (useObjectDragSource), or null. */
export function registeredObjectDragSource(element: Element): ObjectDragSource | null {
  return sources.get(element)?.() ?? null;
}
