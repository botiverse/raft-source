import type { TabId } from "../tabId";
import type { AnchorTabs, ShellPane, WorkspaceTabsState } from "./tabsStore";

/**
 * The shell's layout, read from its state (tabsStore.ts): where a tab is, the anchor's columns, the maximized pane,
 * the pane the keys act on, which drops a tab takes and what its menu offers (raft-design tabs-and-panes.md, Panes
 * and columns, Two menus, Dragging, Maximize). Pure functions of the state, so the menu, the drag and the store's
 * writes ask the same questions; tabsStore.ts re-exports them.
 */

/** Panes side by side right of the conversation, at most (tabs-and-panes.md, Panes and columns). */
export const WORKSPACE_MAX_COLUMNS = 4;
/** A pane split top and bottom is at least this tall. */
export const WORKSPACE_PANE_MIN_HEIGHT = 200;

export interface TabPlace {
  anchor: string;
  pane: ShellPane;
  index: number;
}

/** Where `tabId` is: its anchor, its pane and its index there. */
export function placeOf(state: WorkspaceTabsState, tabId: TabId): TabPlace | null {
  const tab = state.tabs[tabId];
  if (!tab) return null;
  const panes = state.anchors[tab.anchor]?.panes ?? [];
  for (const pane of panes) {
    const index = pane.tabIds.indexOf(tabId);
    if (index >= 0) return { anchor: tab.anchor, pane, index };
  }
  return null;
}

/** A pane's column id. */
export function columnOf(pane: ShellPane): string {
  return pane.column ?? pane.id;
}

export interface ShellColumn {
  id: string;
  /** Top to bottom. */
  panes: ShellPane[];
}

/** The anchor's columns, left to right, in the order their first pane comes in `panes`. */
export function columnsOf(panes: readonly ShellPane[]): ShellColumn[] {
  const columns: ShellColumn[] = [];
  const byId = new Map<string, ShellColumn>();
  for (const pane of panes) {
    const id = columnOf(pane);
    let column = byId.get(id);
    if (!column) {
      column = { id, panes: [] };
      byId.set(id, column);
      columns.push(column);
    }
    column.panes.push(pane);
  }
  return columns;
}

/** The anchor's maximized pane, where it still is. */
export function maximizedPaneOf(entry: AnchorTabs | undefined): string | null {
  const id = entry?.maximized ?? null;
  return id && entry!.panes.some((pane) => pane.id === id) ? id : null;
}

/** The pane the tab keys act on: the last one used, else the focused one, else the first. */
export function keyPaneOf(entry: AnchorTabs | undefined): ShellPane | null {
  if (!entry) return null;
  const maximized = maximizedPaneOf(entry);
  const id = maximized ?? entry.lastPane ?? entry.focusedPane;
  return entry.panes.find((pane) => pane.id === id) ?? entry.panes[0] ?? null;
}

/**
 * Where a dragged or moved tab lands (tabs-and-panes.md, Two menus and Dragging):
 * - `into`: a pane of the anchor, before its tab at `index` (its tabs as they are, without the moved one; absent:
 *   at the end). Into its own pane, that reorders;
 * - `split`: a new pane at that side of pane `of`: left or right, a new column beside `of`'s; top or bottom, in
 *   `of`'s column;
 * - `conversation`: a new pane in a new first column, right of the conversation.
 */
export type PaneDrop =
  | { into: string; index?: number }
  | { split: "left" | "right" | "top" | "bottom"; of: string }
  | { split: "conversation" };

/**
 * Why a place won't take a tab: a fifth column (`columns`); anything but the maximized pane itself while one is
 * (`maximized`); a split of its own pane where it is the only tab, which would change nothing (`alone`).
 */
export type DropRefusal = "columns" | "maximized" | "alone";

/** Whether `drop` takes `tabId`: null when it does, else why not. A tab or pane that is gone: `alone` (nothing to do). */
export function dropRefusal(state: WorkspaceTabsState, tabId: TabId, drop: PaneDrop): DropRefusal | null {
  const place = placeOf(state, tabId);
  const entry = place ? state.anchors[place.anchor] : undefined;
  if (!place || !entry) return "alone";
  return refusalOf(entry, place.pane, drop);
}

/**
 * Whether `drop` takes a new tab of `anchor` (an object dragged in from a message, not open there yet): the same
 * rules as a tab's, with no pane it leaves. An anchor with no panes yet takes only the conversation.
 */
export function newTabDropRefusal(state: WorkspaceTabsState, anchor: string, drop: PaneDrop): DropRefusal | null {
  return refusalOf(state.anchors[anchor] ?? { panes: [], focusedPane: null, closed: [] }, null, drop);
}

/** dropRefusal's rules, for a tab leaving `source` (null: a new tab, which leaves none). */
function refusalOf(entry: AnchorTabs, source: ShellPane | null, drop: PaneDrop): DropRefusal | null {
  const maximized = maximizedPaneOf(entry);
  const columns = columnsOf(entry.panes);
  const sourceColumn = source ? columns.find((column) => column.id === columnOf(source)) : undefined;
  // The pane the tab leaves goes with it when it was its only tab; its column too when that was the column's only pane.
  const sourceGoes = source !== null && source.tabIds.length === 1;
  if ("into" in drop) {
    if (!entry.panes.some((pane) => pane.id === drop.into)) return "alone";
    if (maximized && drop.into !== maximized) return "maximized";
    return null;
  }
  if (maximized) return "maximized";
  if (drop.split !== "conversation") {
    const of = entry.panes.find((pane) => pane.id === drop.of);
    if (!of) return "alone";
    if (of.id === source?.id && sourceGoes) return "alone";
  }
  if (drop.split === "top" || drop.split === "bottom") return null;
  const after = columns.length + 1 - (sourceGoes && sourceColumn?.panes.length === 1 ? 1 : 0);
  return after > WORKSPACE_MAX_COLUMNS ? "columns" : null;
}

/**
 * Whether a drag that would drop `tabId` at `drop` over a pane or the conversation lands it where it already is, so
 * it shows nothing there (no shade, no refusal hint) and a release there puts it back (tabs-and-panes.md, Dragging):
 * - its own pane's middle (`into` its own pane at its own index);
 * - an edge of its own pane where it is the only tab (that new pane would be the one it leaves);
 * - the conversation (`split: "conversation"`) where it is the only tab of the only pane of the first column (a new
 *   first column would be the one it leaves).
 * Its own tab bar is a reorder, asked of `dropRefusal` alone; other places that come to the same layout aren't
 * named here.
 */
export function dropChangesNothing(state: WorkspaceTabsState, tabId: TabId, drop: PaneDrop): boolean {
  const place = placeOf(state, tabId);
  const entry = place ? state.anchors[place.anchor] : undefined;
  if (!place || !entry) return false;
  const source = place.pane;
  if ("into" in drop) return drop.into === source.id && drop.index === place.index;
  if (source.tabIds.length !== 1) return false;
  if (drop.split !== "conversation") return drop.of === source.id;
  const first = columnsOf(entry.panes)[0];
  return first !== undefined && first.panes.length === 1 && first.panes[0]!.id === source.id;
}

/**
 * The drop Move to the left pane or Move to the right pane makes: into the neighbouring column's top pane. Null
 * where there is none: left from the first column, right from the last (a new column there is Split right's).
 */
export function neighbourDrop(state: WorkspaceTabsState, tabId: TabId, side: "left" | "right"): PaneDrop | null {
  const place = placeOf(state, tabId);
  if (!place) return null;
  const columns = columnsOf(state.anchors[place.anchor]?.panes ?? []);
  const at = columns.findIndex((column) => column.id === columnOf(place.pane));
  const neighbour = columns[side === "left" ? at - 1 : at + 1];
  if (neighbour) return { into: neighbour.panes[0]!.id };
  return null;
}

/**
 * What the tab's menu offers `tabId` (tabs-and-panes.md, Two menus): each item a tab can't do stays in its place,
 * disabled. Close others with no other tab to close; Close to the right with none after it; Close pane, Split right
 * and Split down with one tab; Move to the left pane in the first column (and Move to the right pane in the last,
 * the same rule mirrored: a new column there is Split right); Split right with 4 columns; Move to another pane while
 * maximized; Reopen closed tab when
 * none was closed.
 */
export interface TabMenuState {
  others: number;
  right: number;
  closed: number;
  /** Its pane is maximized. */
  maximized: boolean;
  disabled: {
    move: boolean;
    moveLeft: boolean;
    moveRight: boolean;
    splitRight: boolean;
    splitDown: boolean;
    closePane: boolean;
  };
}

export function tabMenuStateOf(state: WorkspaceTabsState, tabId: TabId): TabMenuState | null {
  const place = placeOf(state, tabId);
  const entry = place ? state.anchors[place.anchor] : undefined;
  if (!place || !entry) return null;
  const maximized = maximizedPaneOf(entry);
  const splitRight = dropRefusal(state, tabId, { split: "right", of: place.pane.id }) !== null;
  const left = neighbourDrop(state, tabId, "left");
  const right = neighbourDrop(state, tabId, "right");
  return {
    others: place.pane.tabIds.length - 1,
    right: place.pane.tabIds.length - 1 - place.index,
    closed: entry.closed.length,
    maximized: maximized === place.pane.id,
    disabled: {
      move: maximized !== null,
      moveLeft: !left || dropRefusal(state, tabId, left) !== null,
      moveRight: !right || dropRefusal(state, tabId, right) !== null,
      splitRight,
      splitDown: dropRefusal(state, tabId, { split: "bottom", of: place.pane.id }) !== null,
      closePane: place.pane.tabIds.length <= 1,
    },
  };
}

