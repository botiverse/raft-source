import { create } from "zustand";

import type { TabId } from "../tabId";
import { WORKSPACE_PANE_MIN_HEIGHT } from "./paneLayout";
import type { ShellPane } from "./tabsStore";
import { frontWorkspaceTab, maximizedPaneOf, placeOf, toggleWorkspacePaneMaximized, useWorkspaceTabsStore } from "./tabsStore";

/**
 * Squeezed panes (raft-design tabs-and-panes.md, Squeezed panes keep their titles): how the shell shows its panes in a
 * row too narrow or a column too short for them. Presentation only: nothing here is written to tabsStore or kept, so
 * the stored layout (the columns, each pane's tabs, the sizes people dragged) never changes because of the window's
 * width or height, and comes back as it was when the room does. What a person chooses is stored as anywhere else:
 * a merged tab chosen is its own pane's front tab (tabsStore), as if chosen in its own column.
 *
 * - Merged: at the row's last step (rowPlan `workspaceShellHosts`) a shell column's panes' tabs join its left
 *   neighbour's top pane's tab bar after a divider (TabBar `merged`: whole tabs of that bar, its ×, menu and drag;
 *   dimmed `squeezed` tabs are only for maximize). The merged column stays mounted, hidden, its tabs' elements where
 *   they are.
 * - Shown: the merged tab chosen in a host pane shows there, as its front, in its body (`chooseMergedTab`). Choosing
 *   it is choosing it in its own pane: it is that pane's front tab, and that pane is the one used now, so it is open
 *   (not folded) in its column when the column comes back. A tab of the host's own chosen, or the host's own front
 *   tab changing, shows the host's own again; a merged pane's tab coming to its front (an open, a move into it) shows
 *   there. A host merged anew shows the tab chosen last among its own pane and the panes merged into it: the front
 *   tab of the one used most recently (a narrow window again, a pane restored).
 * - Folded: in a column split top and bottom too short to give every pane its 200px, the panes used longest ago fold
 *   to their tab bars (PaneGrid `fixed`).
 * - Used: the panes, the one used longest ago first: the pane the person last interacted with as it changes (tabsStore
 *   `lastPane`, which F6 and ⌘W act on), and a pane where a tab comes to the front (an open landing there).
 */
export interface SqueezeState {
  /** Host pane (a column's top pane) → the merged columns' tabs after its divider, in their order. */
  merged: Record<string, readonly TabId[]>;
  /** A merged pane → the host pane that shows its tabs. */
  hostOf: Record<string, string>;
  /** Host pane → the merged tab chosen to show there. */
  shown: Record<string, TabId>;
  /** Folded panes. */
  folded: Record<string, true>;
  /** Pane ids, the one used longest ago first. */
  used: readonly string[];
}

/** How many panes `used` remembers (pane ids are never reused, so the oldest only fall off). */
const USED_KEPT = 64;

const initial = (): SqueezeState => ({ merged: {}, hostOf: {}, shown: {}, folded: {}, used: [] });

export const useSqueezeStore = create<SqueezeState>(initial);

export function resetSqueezeForTests(): void {
  useSqueezeStore.setState(initial(), true);
}

function bump(used: readonly string[], paneId: string): readonly string[] {
  if (used.at(-1) === paneId) return used;
  return [...used.filter((each) => each !== paneId), paneId].slice(-USED_KEPT);
}

/**
 * The merges as the shell lays them out now; a chosen tab no longer merged into its host shows the host's own again.
 * A host merged anew shows the tab chosen last there: the front tab of the pane used most recently of its own and
 * those merged into it.
 */
export function publishMerges(merged: Record<string, readonly TabId[]>, hostOf: Record<string, string>): void {
  const now = useSqueezeStore.getState();
  const shown: Record<string, TabId> = {};
  for (const [host, tabId] of Object.entries(now.shown)) {
    if (merged[host]?.includes(tabId)) shown[host] = tabId;
  }
  for (const [host, tabIds] of Object.entries(merged)) {
    if (shown[host] !== undefined || now.merged[host] !== undefined) continue;
    const group = [host, ...Object.keys(hostOf).filter((paneId) => hostOf[paneId] === host)];
    const latest = latestUsed(group, now.used);
    const front = latest && latest !== host ? frontOfPane(latest) : null;
    if (front && tabIds.includes(front)) shown[host] = front;
  }
  if (sameLists(now.merged, merged) && sameRecord(now.hostOf, hostOf) && sameRecord(now.shown, shown)) return;
  useSqueezeStore.setState({ merged, hostOf, shown });
}

/** One column's folded panes (`panes`: all of that column's), replacing what it published before. */
export function publishFolds(panes: readonly string[], folded: readonly string[]): void {
  const now = useSqueezeStore.getState().folded;
  const next: Record<string, true> = {};
  for (const [id, value] of Object.entries(now)) if (!panes.includes(id)) next[id] = value;
  for (const id of folded) next[id] = true;
  if (sameRecord(now, next)) return;
  useSqueezeStore.setState({ folded: next });
}

/** The pane of `panes` used most recently (`used`), if any was. */
function latestUsed(panes: readonly string[], used: readonly string[]): string | null {
  let latest: string | null = null;
  let rank = -1;
  for (const paneId of panes) {
    const at = used.indexOf(paneId);
    if (at > rank) {
      rank = at;
      latest = paneId;
    }
  }
  return latest;
}

function frontOfPane(paneId: string): TabId | null {
  const { anchor, anchors } = useWorkspaceTabsStore.getState();
  return (anchor ? anchors[anchor]?.panes.find((pane) => pane.id === paneId)?.front : null) ?? null;
}

/**
 * Shows `tabId`, a tab merged into `hostPane`, there (`chooseMergedTab` is the person's choice); null shows the
 * host's own front tab again, the host then being the pane of its group used last.
 */
export function showMergedTab(hostPane: string, tabId: TabId | null): void {
  const { shown, used } = useSqueezeStore.getState();
  if ((shown[hostPane] ?? null) === tabId) return;
  const next = { ...shown };
  if (tabId) next[hostPane] = tabId;
  else delete next[hostPane];
  useSqueezeStore.setState({ shown: next, ...(tabId ? {} : { used: bump(used, hostPane) }) });
}

/**
 * `tabId`, a tab merged into `hostPane`, chosen there (its tab in the merged bar, All tabs): as if chosen in its own
 * column, it is its pane's front tab (tabsStore) and that pane the one used now, after the host (so it doesn't fold
 * in its column, and the host shows it again when merged anew); it shows in the host.
 */
export function chooseMergedTab(hostPane: string, tabId: TabId): void {
  frontWorkspaceTab(tabId);
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  const { shown, used } = useSqueezeStore.getState();
  const next = place ? bump(bump(used, hostPane), place.pane.id) : used;
  if (shown[hostPane] === tabId && next === used) return;
  useSqueezeStore.setState({ shown: { ...shown, [hostPane]: tabId }, used: next });
}

/** The tab `pane` shows in front: the merged tab chosen there, else its own front tab. */
export function shownFrontOf(pane: ShellPane, state: SqueezeState = useSqueezeStore.getState()): TabId | null {
  return state.shown[pane.id] ?? pane.front;
}

/** The pane on screen for `pane`: the one it is merged into, where it is (the tab keys act there), else itself. */
export function onScreenPane(pane: ShellPane | null, panes: readonly ShellPane[], state: SqueezeState = useSqueezeStore.getState()): ShellPane | null {
  const host = pane ? state.hostOf[pane.id] : undefined;
  return (host ? panes.find((each) => each.id === host) : undefined) ?? pane;
}

/** The merged tab `paneId` shows and its own pane, where Maximize from `paneId` maximizes that pane instead. */
function maximizedInstead(paneId: string): { tabId: TabId; paneId: string } | null {
  const state = useWorkspaceTabsStore.getState();
  const chosen = useSqueezeStore.getState().shown[paneId];
  const place = chosen ? placeOf(state, chosen) : null;
  return place && chosen && maximizedPaneOf(state.anchors[place.anchor]) === null ? { tabId: chosen, paneId: place.pane.id } : null;
}

/** The pane Maximize from `paneId` maximizes or restores (`toggleMaximizeShowing`). */
export function maximizeTargetOf(paneId: string): string {
  return maximizedInstead(paneId)?.paneId ?? paneId;
}

/**
 * Maximize or restore `paneId` (its ⤢, ⌘↩, a double click on its bar, its tab's menu). Showing a merged tab, the
 * maximized pane is that tab's own, with it in front: the pane and its page grow together (tabs-and-panes.md,
 * Maximize).
 */
export function toggleMaximizeShowing(paneId: string): void {
  const instead = maximizedInstead(paneId);
  if (instead) frontWorkspaceTab(instead.tabId);
  toggleWorkspacePaneMaximized(instead?.paneId ?? paneId);
}

/** `pane` is merged into another column's top pane: its column is hidden. */
export function isMergedPane(paneId: string, state: SqueezeState = useSqueezeStore.getState()): boolean {
  return state.hostOf[paneId] !== undefined;
}

/**
 * Which of a column's panes fold (tabs-and-panes.md, Squeezed panes keep their titles): while the column's `height`
 * can't give every open pane its 200px, with a folded one at `bar` (its tab bar) and a 1px seam between two panes, the
 * pane used longest ago folds, then the next. The pane used most recently never folds. A pane never used counts as
 * older than any used one; of two never used, the lower folds first. `height` 0 (not measured): none.
 */
export function foldedPanes(panes: readonly string[], height: number, used: readonly string[], bar: number): string[] {
  if (height <= 0 || panes.length < 2) return [];
  const byAge = panes
    .map((id, index) => ({ id, index, rank: used.indexOf(id) }))
    .sort((a, b) => a.rank - b.rank || b.index - a.index);
  const seams = panes.length - 1;
  const folded: string[] = [];
  for (const { id } of byAge.slice(0, -1)) {
    const open = panes.length - folded.length;
    if (open * WORKSPACE_PANE_MIN_HEIGHT + folded.length * bar + seams <= height) break;
    folded.push(id);
  }
  return folded;
}

// The panes used, and a merged pane's tab coming to its front, as the shell's state changes (a module-level
// subscription, as rowPlanStore's: the shell's store is written outside React too).
useWorkspaceTabsStore.subscribe((state, previous) => {
  const anchor = state.anchor;
  const entry = anchor ? state.anchors[anchor] : undefined;
  const before = anchor ? previous.anchors[anchor] : undefined;
  if (!entry || entry === before) return;
  const squeeze = useSqueezeStore.getState();
  let used = squeeze.used;
  let shown = squeeze.shown;
  if (entry.lastPane && entry.lastPane !== before?.lastPane) {
    used = bump(used, entry.lastPane);
    // A host showing a merged tab: using it uses that tab's own pane too, after it (the tab stays the one chosen last).
    const chosen = shown[entry.lastPane];
    const own = chosen ? entry.panes.find((pane) => pane.tabIds.includes(chosen)) : undefined;
    if (own) used = bump(used, own.id);
  }
  for (const pane of entry.panes) {
    const was = before?.panes.find((each) => each.id === pane.id);
    // Brought to the front (an open, ⌃Tab, a move into it), not left in front by a close (the tab it had is gone).
    const wasFront = was?.front ?? null;
    if (!pane.front || pane.front === wasFront || (wasFront !== null && !pane.tabIds.includes(wasFront))) continue;
    if (shown[pane.id] !== undefined) {
      shown = { ...shown };
      delete shown[pane.id];
    }
    const host = squeeze.hostOf[pane.id];
    if (host && was) shown = { ...shown, [host]: pane.front };
    if (squeeze.folded[pane.id]) used = bump(used, pane.id);
  }
  if (used !== squeeze.used || shown !== squeeze.shown) useSqueezeStore.setState({ used, shown });
});

function sameRecord<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function sameLists(a: Record<string, readonly TabId[]>, b: Record<string, readonly TabId[]>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => {
    const x = a[key]!;
    const y = b[key];
    return !!y && x.length === y.length && x.every((each, index) => each === y[index]);
  });
}
