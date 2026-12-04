// The sidebar's multi-select mode, as data: which rows are ticked, where a
// Shift-click's run starts, and which row the selection started from. A row's
// key is its drag id (`channel:<id>`, `agent:<id>`, dnd/sidebarDragIds.ts): a
// row is in one section at a time, so the key names one row on screen.
//
// Pure: the Sidebar keeps one of these in state (hooks/useSidebarData) and
// reads it per server, so a selection never outlives the server it was made on.

export interface SidebarSelectionState {
  /** The server the selection was started on; null: not selecting. */
  serverId: string | null;
  keys: ReadonlySet<string>;
  /** The row ticked or cleared last by hand: a Shift-click's run starts there. */
  anchor: string | null;
  /** The row the selection started from: focus goes back to it when selecting ends. */
  origin: string | null;
}

const NO_KEYS: ReadonlySet<string> = new Set();

export const SIDEBAR_SELECTION_OFF: SidebarSelectionState = { serverId: null, keys: NO_KEYS, anchor: null, origin: null };

/** The selection as `serverId` sees it: one made on another server is no selection. */
export function sidebarSelectionForServer(state: SidebarSelectionState, serverId: string | null | undefined): SidebarSelectionState {
  return state.serverId !== null && state.serverId === (serverId ?? null) ? state : SIDEBAR_SELECTION_OFF;
}

export function isSidebarSelecting(state: SidebarSelectionState): boolean {
  return state.serverId !== null;
}

/** Start selecting on `serverId`, with `key` ticked (a row's menu, a Shift-click) or nothing ticked (a section's menu). */
export function startSidebarSelection(serverId: string, key: string | null, origin: string | null = key): SidebarSelectionState {
  return { serverId, keys: key === null ? NO_KEYS : new Set([key]), anchor: key, origin };
}

/** Tick or clear one row; it becomes where the next Shift-click's run starts. */
export function toggleSidebarSelectionKey(state: SidebarSelectionState, key: string): SidebarSelectionState {
  if (!isSidebarSelecting(state)) return state;
  const keys = new Set(state.keys);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  return { ...state, keys, anchor: key, origin: state.origin ?? key };
}

/** Tick one row (Shift+↑ / ↓ lands on it); it becomes where the next Shift-click's run starts. */
export function addSidebarSelectionKey(state: SidebarSelectionState, key: string): SidebarSelectionState {
  if (!isSidebarSelecting(state)) return state;
  return { ...state, keys: state.keys.has(key) ? state.keys : new Set([...state.keys, key]), anchor: key, origin: state.origin ?? key };
}

/** The keys from `from` to `to` (either order) in `order`, both included; just `to` when either is not there. */
export function sidebarSelectionRun(order: readonly string[], from: string | null, to: string): string[] {
  const end = order.indexOf(to);
  const start = from === null ? -1 : order.indexOf(from);
  if (start < 0 || end < 0) return [to];
  return order.slice(Math.min(start, end), Math.max(start, end) + 1);
}

/**
 * A Shift-click on `key`: tick the run from the row toggled last to it, in
 * the order the rows are shown (`order`: folded sections' rows are not in
 * it). Rows already ticked stay ticked.
 */
export function extendSidebarSelection(state: SidebarSelectionState, order: readonly string[], key: string): SidebarSelectionState {
  if (!isSidebarSelecting(state)) return state;
  const keys = new Set(state.keys);
  for (const each of sidebarSelectionRun(order, state.anchor, key)) keys.add(each);
  return { ...state, keys, anchor: key, origin: state.origin ?? key };
}

export type SidebarSectionSelection = "none" | "some" | "all";

/** What a section's own box shows for its rows. */
export function sidebarSectionSelection(keys: ReadonlySet<string>, sectionKeys: readonly string[]): SidebarSectionSelection {
  let ticked = 0;
  for (const key of sectionKeys) if (keys.has(key)) ticked += 1;
  if (ticked === 0) return "none";
  return ticked === sectionKeys.length ? "all" : "some";
}

/**
 * A section's box pressed: from nothing ticked it ticks every row of the
 * section, from some or all it clears them, so it never swaps a partial
 * selection for everything by surprise (raft-design, Toolbar for selected
 * items). The run's start is left where it was.
 */
export function toggleSidebarSectionSelection(state: SidebarSelectionState, sectionKeys: readonly string[]): SidebarSelectionState {
  if (!isSidebarSelecting(state) || sectionKeys.length === 0) return state;
  const keys = new Set(state.keys);
  if (sidebarSectionSelection(keys, sectionKeys) === "none") for (const key of sectionKeys) keys.add(key);
  else for (const key of sectionKeys) keys.delete(key);
  return { ...state, keys };
}

export interface SidebarSelectionSection {
  /** The section's rows, top to bottom. */
  rows: readonly string[];
  /** Folded: its rows are not on screen. */
  collapsed: boolean;
}

/** The rows on screen, top to bottom across the sections in their order: what a Shift-click's run and the arrow keys walk. */
export function sidebarVisibleRowOrder(sections: readonly SidebarSelectionSection[]): string[] {
  return sections.flatMap((section) => (section.collapsed ? [] : section.rows));
}

/** The ticked rows in the sidebar's order, folded sections' included: the order an action moves them in. */
export function orderedSidebarSelection(keys: ReadonlySet<string>, sections: readonly SidebarSelectionSection[]): string[] {
  return sections.flatMap((section) => section.rows.filter((key) => keys.has(key)));
}

export type SidebarRowClickIntent =
  /** The row's own click: open it (in a new window, for that click). */
  | "open"
  /** Not selecting: start, with this row ticked. */
  | "enter"
  | "toggle"
  | "range"
  /** Selecting: a click that neither ticks nor opens. */
  | "ignore";

/**
 * What a click on a row means. ⌘/Ctrl-click belongs to "Open in new window"
 * (features/objectWindows `isChatNewWindowClick`) and never ticks a row, with
 * or without ⌥; `newWindow` says this click really opens one. While
 * selecting, no other click opens a row.
 */
export function sidebarRowClickIntent(
  event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  selecting: boolean,
  newWindow: boolean,
): SidebarRowClickIntent {
  const reserved = event.metaKey || event.ctrlKey;
  if (!selecting) return !reserved && !event.altKey && event.shiftKey && event.button === 0 ? "enter" : "open";
  if (reserved) return newWindow ? "open" : "ignore";
  return event.shiftKey ? "range" : "toggle";
}
