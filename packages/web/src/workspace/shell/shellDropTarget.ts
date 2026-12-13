import { create } from "zustand";
import { paneDropZone } from "@botiverse/raft-ui/wip";
import type { PaneDropRect, PaneDropZone } from "@botiverse/raft-ui/wip";

import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import type { ObjectDragSource } from "../objectDragSource";
import type { TabKey } from "../tabModule";
import { dropChangesNothing, dropRefusal, newTabDropRefusal, placeOf } from "./paneLayout";
import type { DropRefusal, PaneDrop } from "./paneLayout";
import { ROW_SELECTOR } from "../../components/task/sideCardsLayout";
import type { WorkspaceTabsState } from "./tabsStore";

/** Where a dragged tab will land (shellDrag.tsx), read from the pointer and the panes as laid out. */

/**
 * Where the line is in a bar: before this visible tab of the bar's own (TabBar `insertAt`), or of its merged ones
 * (`mergedInsertAt`, a drop into the merged column). Exactly one is set.
 */
export type BarLine = { barIndex: number; mergedIndex: null } | { barIndex: null; mergedIndex: number };

export type DropTarget =
  | ({
      kind: "bar";
      /** The pane whose tab bar it is over (in a narrow window, the drop may go to a column merged into it). */
      paneId: string;
      /** The tab it lands before (not the dragged one); null at the end of its group. */
      next: TabId | null;
      drop: { into: string; index: number };
      refusal: DropRefusal | null;
    } & BarLine)
  | { kind: "zone"; rect: PaneDropRect; zone: PaneDropZone; conversation: boolean; drop: PaneDrop; refusal: DropRefusal | null };

/** An object dragged in from a message (shellDrag.tsx): what it opens, its tab key, and what the hand holds. */
export interface DraggedObject {
  source: ObjectDragSource;
  key: TabKey;
}

interface ShellDragState {
  /** The dragged tab; for an object from a message, its tab already open in the anchor on screen, else null. */
  tabId: TabId | null;
  /** An object dragged in from a message; null while a tab is dragged, or nothing. */
  object: DraggedObject | null;
  target: DropTarget | null;
}

export const useShellDrag = create<ShellDragState>(() => ({ tabId: null, object: null, target: null }));

/**
 * What is dragged: a tab, or an object from a message (`existing`: its tab already open in the anchor on screen,
 * where one is; one tab per object, so the drop goes to that tab).
 */
export type DragSubject = TabId | { existing: TabId | null };

const PANE_SELECTOR = "[data-workspace-pane]";

function contains(rect: PaneDropRect, x: number, y: number): boolean {
  return rect.width > 0 && rect.height > 0 && x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height;
}

function middleOf(element: Element): number {
  const box = element.getBoundingClientRect();
  return box.left + box.width / 2;
}

function boxOf(element: Element): PaneDropRect {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

/**
 * Where a tab dragged to (x, y) would land in the anchor on screen, or null over no place and over a place that
 * would leave it where it is (`dropChangesNothing`: its own pane's middle; its own pane's edge, or the conversation
 * from the first column, as a pane's only tab): no shade, no hint, and a release there puts it back.
 *
 * An object dragged in from a message lands by the same places and refusals: a new tab by `newTabDropRefusal` (no
 * pane it leaves), an object already open as the drag of its tab would. Where that drag would put it back, the
 * object's tab is brought to the front where it is instead (it is an open): its whole pane is shaded.
 */
export function dropTargetAt(state: WorkspaceTabsState, subject: DragSubject, x: number, y: number, doc: Document = document): DropTarget | null {
  const object = typeof subject !== "string";
  const tabId = object ? subject.existing : subject;
  const place = tabId ? placeOf(state, tabId) : null;
  const anchor = place?.anchor ?? (object && !tabId ? state.anchor : null);
  if (!anchor || state.anchor !== anchor) return null;
  const entry = state.anchors[anchor];
  const refusal = (drop: PaneDrop) => (tabId ? dropRefusal(state, tabId, drop) : newTabDropRefusal(state, anchor, drop));
  // A place that would leave the tab where it is: nothing for a tab; for an object already open, its own pane (where
  // its own pane is seen: with another pane maximized, the place's own refusal).
  const stays = (drop: PaneDrop): DropTarget | null | undefined => {
    if (!tabId || !place || !dropChangesNothing(state, tabId, drop)) return undefined;
    if (!object) return null;
    if (dropRefusal(state, tabId, { into: place.pane.id }) !== null) return undefined;
    const own = doc.querySelector(`[data-workspace-pane="${place.pane.id}"]`);
    return own ? { kind: "zone", rect: boxOf(own), zone: "center", conversation: false, drop: { into: place.pane.id, index: place.index }, refusal: null } : null;
  };
  for (const element of doc.querySelectorAll<HTMLElement>(PANE_SELECTOR)) {
    const paneId = element.getAttribute("data-workspace-pane");
    const pane = entry?.panes.find((each) => each.id === paneId);
    // A merged column (squeeze.ts) keeps a box, unseen: it takes no drop.
    if (!pane || element.closest("[data-workspace-merged]")) continue;
    const rect = boxOf(element);
    if (!contains(rect, x, y)) continue;
    const bar = element.querySelector<HTMLElement>("[data-slot=tab-bar]");
    if (bar && contains(boxOf(bar), x, y)) {
      const shown = [...bar.querySelectorAll<HTMLElement>("[data-slot=tab]:not([data-squeezed])")].filter((slot) => slot.style.display !== "none");
      const own = shown.filter((slot) => !slot.hasAttribute("data-merged"));
      // In a narrow window the merged column's tabs follow the bar's own after a divider (TabBar `merged`): a drop
      // among them goes into their own pane. The divider's middle parts the two (it never slides with a gap); raft-ui
      // draws it whenever both groups have a tab in the bar. With every tab of one group in All tabs the whole bar is
      // the other's (a drop into that pane still has its body). A merged column split top and bottom reads as one
      // group: the line between its panes' tabs is the start of the lower pane.
      const merged = shown.filter((slot) => slot.hasAttribute("data-merged"));
      const divider = bar.querySelector<HTMLElement>("[data-slot=tab-bar-divider][data-merged]");
      const parting = merged.length === 0 || !divider ? Infinity : own.length === 0 ? -Infinity : middleOf(divider);
      const intoMerged = x >= parting;
      const slots = intoMerged ? merged : own;
      let at = slots.length;
      for (let index = 0; index < slots.length; index += 1) {
        if (x < middleOf(slots[index]!)) {
          at = index;
          break;
        }
      }
      // Its place among the pane's other tabs: before the first one at or after the line that isn't the dragged tab.
      const value = slots.slice(at).map((slot) => slot.getAttribute("data-tab-value")).find((each) => each !== tabId);
      const next = value ? asTabId(value) : null;
      // Among the merged tabs, the pane is the one of the tab it lands before, or of the last one at the end.
      const into = intoMerged ? placeOf(state, next ?? asTabId(merged.at(-1)!.getAttribute("data-tab-value") ?? ""))?.pane : pane;
      if (!into) return null;
      const others = into.tabIds.filter((each) => each !== tabId);
      const index = next ? others.indexOf(next) : -1;
      const drop = { into: into.id, index: index >= 0 ? index : others.length };
      const line: BarLine = intoMerged ? { barIndex: null, mergedIndex: at } : { barIndex: at, mergedIndex: null };
      return { kind: "bar", paneId: pane.id, ...line, next, drop, refusal: refusal(drop) };
    }
    const zone = paneDropZone(rect, x, y);
    let drop: PaneDrop;
    if (zone !== "center") drop = { split: zone, of: pane.id };
    // Its own pane's middle: where it is.
    else if (pane.id === place?.pane.id) drop = { into: pane.id, index: place.index };
    else drop = { into: pane.id };
    const kept = stays(drop);
    if (kept !== undefined) return kept;
    return { kind: "zone", rect, zone, conversation: false, drop, refusal: refusal(drop) };
  }
  // The conversation or the thread column: a new pane right of the conversation (the row's, with no pane yet too).
  const row = doc.querySelector("[data-workspace-shell]")?.parentElement ?? doc.querySelector(ROW_SELECTOR);
  for (const selector of [":scope > .thread-main-column", ":scope > .thread-side-column"]) {
    const column = row?.querySelector(selector);
    if (!column) continue;
    const rect = boxOf(column);
    if (!contains(rect, x, y)) continue;
    const drop: PaneDrop = { split: "conversation" };
    const kept = stays(drop);
    if (kept !== undefined) return kept;
    return { kind: "zone", rect, zone: "right", conversation: true, drop, refusal: refusal(drop) };
  }
  return null;
}
