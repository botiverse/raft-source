import { create } from "zustand";

import { localStorageOrNull, onUserLocalStoreForgotten, pruneTimedEntries } from "../../store/userLocalStore";
import type { PaneObjectKind, PaneObjectRef } from "../openObject";
import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import { tabKeyOf, tabModuleFor } from "../tabModule";
import type { TabAvailability, TabKey, TabLabel, TabNew } from "../tabModule";
import { columnOf, columnsOf, dropChangesNothing, dropRefusal, maximizedPaneOf, neighbourDrop, newTabDropRefusal, placeOf, WORKSPACE_MAX_COLUMNS } from "./paneLayout";
import type { PaneDrop } from "./paneLayout";
import { seenAfterPublish, withSeen } from "./seenObjects";
import type { SeenObject, SeenTab } from "./seenObjects";

export { columnOf, columnsOf, dropChangesNothing, dropRefusal, keyPaneOf, maximizedPaneOf, neighbourDrop, newTabDropRefusal, placeOf, tabMenuStateOf, WORKSPACE_MAX_COLUMNS, WORKSPACE_PANE_MIN_HEIGHT } from "./paneLayout";
export type { DropRefusal, PaneDrop, ShellColumn, TabMenuState, TabPlace } from "./paneLayout";
export type { SeenObject } from "./seenObjects";

/**
 * The workspace tabs shell's state (WorkspaceShellEntry): which tabs are open
 * beside each main anchor, in which pane, which one is in front, which pane is
 * focused, and what each tab's module last said about it (for the tab bar).
 *
 * - Per person and server (`scope`), per main anchor: a channel, a DM, or
 *   another main route (the Tasks page, Activity, an App's page…; anchorOf.ts).
 *   Switching channels swaps the whole set.
 * - A list of panes per anchor, so splitting can add one later; PR 1 only ever
 *   makes the one side pane (`side`).
 * - One tab per object per anchor: a tab's `key` is `tabKeyOf(ref)`.
 * - TabIds are made only here (`asTabId(crypto.randomUUID())`) and survive a
 *   reload: the page module keys its browser owner off them.
 * - Kept on this device per person and server, under
 *   `raft:workspace-tabs:v0:<person>:<server>` (the pattern of
 *   store/besideMemory.ts): each anchor's panes, their tabs in order (refs,
 *   without where an open landed in the object), each pane's
 *   front tab and column, and the sizes people dragged (each column's width,
 *   each stacked pane's height); at most WORKSPACE_TABS_MAX_ANCHORS
 *   anchors, the least recently written dropped first. New tabs are kept too
 *   (by their id, without what was typed), as a browser keeps them. Not openSeq, not the
 *   focused or last-used pane, not the maximized pane, not the closed tabs. Sign-out removes it
 *   (store/userLocalStore.ts LEGACY_USER_PREFIXES).
 */

export const WORKSPACE_TABS_STORAGE_PREFIX = "raft:workspace-tabs:v0:";
export const WORKSPACE_TABS_MAX_ANCHORS = 200;
/** Reopen closed tab goes back this many closes per anchor. */
export const WORKSPACE_TABS_MAX_CLOSED = 20;

const VERSION = 0;
const ID = /^[0-9A-Za-z_-]{1,128}$/;
const PANE_OBJECT_KINDS: ReadonlySet<PaneObjectKind> = new Set(["task", "artifact", "file", "page", "thread", "panel", "newTab"]);

export interface ShellPane {
  id: string;
  /** The side column's pane: where `pane: "side"` and opens from a channel panel go. */
  side: boolean;
  /** Its tabs, left to right. */
  tabIds: TabId[];
  front: TabId | null;
  /** Its column: panes of one column stand top to bottom, in the anchor's `panes` order. Absent: a column of its own. */
  column?: string;
}

/** What people dragged, in px: a column's width by its id, a stacked pane's height by its id. */
export interface PaneSizes {
  columns: Record<string, number>;
  panes: Record<string, number>;
}

export interface ClosedTab {
  /** Reopen closed tab brings the tab back under its own id. */
  tabId: TabId;
  ref: PaneObjectRef;
  paneId: string;
  index: number;
}

export interface AnchorTabs {
  panes: ShellPane[];
  /** The pane the keyboard acts on (Escape): the last one pressed or focused in; null after a press elsewhere. */
  focusedPane: string | null;
  /** Most recent last. */
  closed: ClosedTab[];
  /** The sizes people dragged; absent: none. Kept. */
  sizes?: PaneSizes;
  /** The maximized pane (tabs-and-panes.md, Maximize); absent or null: none. Not kept. */
  maximized?: string | null;
  /** The pane the person last interacted with, which the tab keys act on; a press elsewhere keeps it. Not kept. */
  lastPane?: string | null;
}

export interface ShellTab {
  tabId: TabId;
  kind: PaneObjectKind;
  key: TabKey;
  anchor: string;
  /** The latest ref opened into the tab. */
  ref: PaneObjectRef;
  /** Up by one on every open that lands on the tab. A tab restored from storage starts at 1, as of its last open. */
  openSeq: number;
  /** When it was last on screen (ms); null: not yet this session. */
  lastSeenAt: number | null;
  /**
   * The New tab it was opened from in the background (⌥↩, a ⌘ click, a middle click): the next one opened from that
   * New tab goes after it, so several open in order, as in a browser. Not kept.
   */
  opener?: TabId;
}

/** What a tab's module last answered, published by its host for the tab bar. */
export interface PublishedTab {
  label: TabLabel;
  fresh: TabNew;
  availability: TabAvailability["state"];
  /** On screen (TabState.visible), as the host last rendered it. */
  visible: boolean;
}

export interface WorkspaceTabsState {
  scope: { userId: string; serverId: string } | null;
  /** The main anchor on screen; null where the route has none. */
  anchor: string | null;
  anchors: Record<string, AnchorTabs>;
  tabs: Record<TabId, ShellTab>;
  /** The anchors whose tabs' Providers are mounted: each one visited this session (only the current one at boot). */
  mounted: Record<string, true>;
  published: Record<TabId, PublishedTab>;
  /** Recently seen, newest first (SeenObject). */
  seen: SeenObject[];
}

const EMPTY: Pick<WorkspaceTabsState, "anchors" | "tabs" | "mounted" | "published" | "seen"> = { anchors: {}, tabs: {}, mounted: {}, published: {}, seen: [] };

export const useWorkspaceTabsStore = create<WorkspaceTabsState>(() => ({ scope: null, anchor: null, ...EMPTY }));

export const newId = () => crypto.randomUUID();

// ---------------------------------------------------------------- reads

/** The open tab of `key` in `anchor`, if any. */
export function tabOfKey(state: WorkspaceTabsState, anchor: string, key: TabKey): TabId | null {
  for (const pane of state.anchors[anchor]?.panes ?? []) {
    for (const tabId of pane.tabIds) if (state.tabs[tabId]?.key === key) return tabId;
  }
  return null;
}

// ---------------------------------------------------------------- persistence

interface StoredTab {
  id: string;
  ref: PaneObjectRef;
}

interface StoredPane {
  id: string;
  side?: true;
  tabs: StoredTab[];
  front: string | null;
  /** Its column's id; absent: a column of its own. */
  column?: string;
}

interface StoredAnchor {
  at: number;
  panes: StoredPane[];
  /** The sizes people dragged (PaneSizes); absent: none. */
  sizes?: { columns?: Record<string, number>; panes?: Record<string, number> };
}

interface Stored {
  v: typeof VERSION;
  anchors: Record<string, StoredAnchor>;
}

export function workspaceTabsStorageKey(userId: string, serverId: string): string | null {
  if (!ID.test(userId) || !ID.test(serverId)) return null;
  return `${WORKSPACE_TABS_STORAGE_PREFIX}${userId}:${serverId}`;
}

function readStored(store: Storage, key: string): Stored {
  const empty: Stored = { v: VERSION, anchors: {} };
  let parsed: unknown;
  try {
    const raw = store.getItem(key);
    if (!raw) return empty;
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const { v, anchors } = parsed as { v?: unknown; anchors?: unknown };
  if (v !== VERSION || !anchors || typeof anchors !== "object" || Array.isArray(anchors)) return empty;
  return { v: VERSION, anchors: anchors as Record<string, StoredAnchor> };
}

/**
 * A stored ref the shell can still open: a known kind whose module is registered, gives it a key, and lets it come
 * back (`restores`).
 */
function restoredKey(ref: unknown): TabKey | null {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return null;
  const kind = (ref as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !PANE_OBJECT_KINDS.has(kind as PaneObjectKind)) return null;
  // A New tab is kept as its own id only.
  if (kind === "newTab" && !(typeof (ref as { id?: unknown }).id === "string" && ID.test((ref as { id: string }).id))) return null;
  try {
    const restores = tabModuleFor(kind as PaneObjectKind)?.restores as ((ref: PaneObjectRef) => boolean) | undefined;
    if (restores && !restores(ref as PaneObjectRef)) return null;
    return tabKeyOf(ref as PaneObjectRef) ?? null;
  } catch {
    return null;
  }
}

/** What was kept for `scope`, as the store's anchors and tabs; anything that doesn't read back is left out. */
export function hydrate(userId: string, serverId: string): Pick<WorkspaceTabsState, "anchors" | "tabs"> {
  const key = workspaceTabsStorageKey(userId, serverId);
  const store = localStorageOrNull();
  const anchors: Record<string, AnchorTabs> = {};
  const tabs: Record<TabId, ShellTab> = {};
  if (!key || !store) return { anchors, tabs };
  for (const [anchor, entry] of Object.entries(readStored(store, key).anchors)) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.panes)) continue;
    const keys = new Set<TabKey>();
    const panes: ShellPane[] = [];
    for (const stored of entry.panes) {
      if (!stored || typeof stored !== "object" || typeof stored.id !== "string" || !ID.test(stored.id) || !Array.isArray(stored.tabs)) continue;
      const tabIds: TabId[] = [];
      // A tab kept as `pinned: true` (written while the shell had Pin tab, #proj-workspace:#489) reads back as any
      // other, at its stored place: the field is ignored.
      for (const each of stored.tabs) {
        if (!each || typeof each !== "object" || typeof each.id !== "string" || !ID.test(each.id)) continue;
        const tabId = asTabId(each.id);
        const tabKey = restoredKey(each.ref);
        if (!tabKey || keys.has(tabKey) || tabs[tabId]) continue;
        keys.add(tabKey);
        tabs[tabId] = { tabId, kind: each.ref.kind, key: tabKey, anchor, ref: each.ref, openSeq: 1, lastSeenAt: null };
        tabIds.push(tabId);
      }
      if (tabIds.length === 0) continue;
      const front = tabIds.find((tabId) => tabId === stored.front) ?? tabIds[0]!;
      const column = typeof stored.column === "string" && ID.test(stored.column) ? stored.column : undefined;
      panes.push({ id: stored.id, side: stored.side === true, tabIds, front, ...(column ? { column } : {}) });
    }
    if (panes.length === 0) continue;
    const ordered = columnsOf(panes).slice(0, WORKSPACE_MAX_COLUMNS).flatMap((column) => column.panes);
    // A column past the limit doesn't come back, nor its tabs.
    for (const pane of panes) if (!ordered.includes(pane)) for (const tabId of pane.tabIds) delete tabs[tabId];
    const sizes = restoredSizes(entry.sizes, ordered);
    anchors[anchor] = { panes: ordered, focusedPane: null, closed: [], ...(sizes ? { sizes } : {}) };
  }
  return { anchors, tabs };
}

/** Sizes that read back: a positive number of px per column and pane still there. */
function restoredSizes(stored: unknown, panes: readonly ShellPane[]): PaneSizes | null {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const { columns, panes: heights } = stored as { columns?: unknown; panes?: unknown };
  const pick = (from: unknown, ids: ReadonlySet<string>): Record<string, number> => {
    const kept: Record<string, number> = {};
    if (!from || typeof from !== "object" || Array.isArray(from)) return kept;
    for (const [id, value] of Object.entries(from)) {
      if (ids.has(id) && typeof value === "number" && Number.isFinite(value) && value > 0) kept[id] = Math.round(value);
    }
    return kept;
  };
  const sizes = { columns: pick(columns, new Set(panes.map(columnOf))), panes: pick(heights, new Set(panes.map((pane) => pane.id))) };
  return Object.keys(sizes.columns).length + Object.keys(sizes.panes).length > 0 ? sizes : null;
}

/**
 * What an open adds to a ref that isn't the object (tabModule.ts TabState `ref`): where to land in it this once (a
 * message, a comment, the comment list). Not kept: a restored tab opens on the object itself, not on that spot again.
 */
const TRANSIENT_REF_FIELDS = ["focusedMessageId", "commentId", "openComments"] as const;

/** What Recently seen keeps of a tab: its object as kept on this device, and where it was. */
function seenTabOf(tab: ShellTab): SeenTab {
  return { key: tab.key, ref: keptRef(tab.ref), anchor: tab.anchor };
}

function keptRef(ref: PaneObjectRef): PaneObjectRef {
  const kept: Record<string, unknown> = { ...ref };
  for (const field of TRANSIENT_REF_FIELDS) delete kept[field];
  return kept as PaneObjectRef;
}

function storedAnchor(state: WorkspaceTabsState, anchor: string, now: number): StoredAnchor | null {
  const entry = state.anchors[anchor];
  const panes = (entry?.panes ?? [])
    .map((pane): StoredPane => ({
      id: pane.id,
      ...(pane.side ? { side: true as const } : {}),
      ...(pane.column ? { column: pane.column } : {}),
      tabs: pane.tabIds.flatMap((tabId): StoredTab[] => {
        const tab = state.tabs[tabId];
        return tab ? [{ id: tabId, ref: keptRef(tab.ref) }] : [];
      }),
      front: pane.front,
    }))
    .filter((pane) => pane.tabs.length > 0);
  if (panes.length === 0) return null;
  const sizes = entry?.sizes;
  const kept = sizes && Object.keys(sizes.columns).length + Object.keys(sizes.panes).length > 0 ? { sizes: { columns: sizes.columns, panes: sizes.panes } } : {};
  return { at: now, panes, ...kept };
}

/** Writes `anchor`'s tabs for the current scope (none open: forgets it), and keeps the entry within its bound. */
function persistAnchor(state: WorkspaceTabsState, anchor: string, now: number = Date.now()): void {
  const scope = state.scope;
  const key = scope ? workspaceTabsStorageKey(scope.userId, scope.serverId) : null;
  const store = localStorageOrNull();
  if (!key || !store) return;
  try {
    const stored = readStored(store, key);
    const next = storedAnchor(state, anchor, now);
    if (next) stored.anchors[anchor] = next;
    else if (anchor in stored.anchors) delete stored.anchors[anchor];
    else return;
    const anchors = pruneTimedEntries(stored.anchors, WORKSPACE_TABS_MAX_ANCHORS);
    if (Object.keys(anchors).length === 0) store.removeItem(key);
    else store.setItem(key, JSON.stringify({ v: VERSION, anchors } satisfies Stored));
  } catch {
    // Storage full or blocked: nothing is kept; what is open stays open.
  }
}

// ---------------------------------------------------------------- writes

/** Applies `recipe` to the store, and keeps `anchor` on this device unless `persist` is false. For the shell's own store files (newTabStore.ts). */
export function update(anchor: string, recipe: (state: WorkspaceTabsState) => Partial<WorkspaceTabsState> | null, persist = true): void {
  const before = useWorkspaceTabsStore.getState();
  const patch = recipe(before);
  if (!patch) return;
  useWorkspaceTabsStore.setState(patch);
  if (persist) persistAnchor(useWorkspaceTabsStore.getState(), anchor);
}

/**
 * The entry kept consistent after a change: each column's panes together (in the order the columns first come),
 * and what names a pane or a column that is gone forgotten (the focused, last-used and maximized pane, sizes).
 */
function tidy(entry: AnchorTabs): AnchorTabs {
  const panes = columnsOf(entry.panes).flatMap((column) => column.panes);
  const paneIds = new Set(panes.map((pane) => pane.id));
  const columnIds = new Set(panes.map(columnOf));
  const still = (id: string | null | undefined) => (id && paneIds.has(id) ? id : null);
  const next: AnchorTabs = { ...entry, panes, focusedPane: still(entry.focusedPane), maximized: still(entry.maximized), lastPane: still(entry.lastPane) };
  if (entry.sizes) {
    const keep = (from: Record<string, number>, ids: ReadonlySet<string>) => Object.fromEntries(Object.entries(from).filter(([id]) => ids.has(id)));
    next.sizes = { columns: keep(entry.sizes.columns, columnIds), panes: keep(entry.sizes.panes, paneIds) };
  }
  return next;
}

export function withAnchor(state: WorkspaceTabsState, anchor: string, raw: AnchorTabs | null): Record<string, AnchorTabs> {
  const anchors = { ...state.anchors };
  const next = raw ? tidy(raw) : null;
  if (next && next.panes.length > 0) anchors[anchor] = next;
  else if (next && next.closed.length > 0) anchors[anchor] = { ...next, focusedPane: null };
  else delete anchors[anchor];
  return anchors;
}

export function anchorOf(state: WorkspaceTabsState, anchor: string): AnchorTabs {
  return state.anchors[anchor] ?? { panes: [], focusedPane: null, closed: [] };
}

/** The person and server whose tabs are shown: switching loads that scope's kept tabs, and unmounts the others'. */
export function setWorkspaceTabsScope(userId: string | null, serverId: string | null): void {
  const current = useWorkspaceTabsStore.getState().scope;
  if (current?.userId === userId && current?.serverId === serverId) return;
  if (!userId || !serverId) {
    clearScope();
    return;
  }
  const { anchors, tabs } = hydrate(userId, serverId);
  const anchor = useWorkspaceTabsStore.getState().anchor;
  useWorkspaceTabsStore.setState({ scope: { userId, serverId }, anchors, tabs, published: {}, seen: [], mounted: anchor ? { [anchor]: true } : {} });
}

/** The main anchor on screen; its tabs' Providers mount now and stay mounted for the session. */
export function setWorkspaceAnchor(anchor: string | null): void {
  const state = useWorkspaceTabsStore.getState();
  if (state.anchor === anchor) return;
  useWorkspaceTabsStore.setState({ anchor, mounted: anchor && !state.mounted[anchor] ? { ...state.mounted, [anchor]: true } : state.mounted });
}

/** An open into a pane another pane's maximize hides restores the layout, so the tab shows; a background one doesn't. */
function shownAfterOpen(entry: AnchorTabs, paneId: string, background: boolean): string | null {
  const maximized = maximizedPaneOf(entry);
  return maximized && maximized !== paneId && !background ? null : maximized;
}

/** Where an open lands: a pane of the anchor by id, its side pane (made if there is none). */
export type PaneTarget = { pane: string } | "side";

export interface OpenTabResult {
  tabId: TabId;
  /** A tab of this object was already open: it was brought to the front instead. */
  existing: boolean;
}

/**
 * Opens `ref` (whose key is `key`) as a tab of `anchor`. A tab of that key
 * already open there gets the ref and its openSeq goes up; it comes to the
 * front of its pane unless the open is a `background` one. Otherwise a new
 * tab goes at the end of `target`'s pane, in front unless `background` (and
 * the pane has a front tab already), under `reuseId` when it is given
 * (Reopen closed tab), else a new TabId.
 */
export function openWorkspaceTab(anchor: string, target: PaneTarget, ref: PaneObjectRef, key: TabKey, background = false, reuseId?: TabId): OpenTabResult {
  const state = useWorkspaceTabsStore.getState();
  const existing = tabOfKey(state, anchor, key);
  if (existing) {
    update(anchor, (s) => {
      const tab = s.tabs[existing]!;
      const place = placeOf(s, existing)!;
      const entry = anchorOf(s, anchor);
      const panes = background ? entry.panes : entry.panes.map((pane) => (pane.id === place.pane.id ? { ...pane, front: existing } : pane));
      return { tabs: { ...s.tabs, [existing]: { ...tab, ref, openSeq: tab.openSeq + 1 } }, anchors: withAnchor(s, anchor, { ...entry, panes, maximized: shownAfterOpen(entry, place.pane.id, background) }) };
    });
    return { tabId: existing, existing: true };
  }
  const tabId = reuseId && !state.tabs[reuseId] ? reuseId : asTabId(newId());
  update(anchor, (s) => {
    const entry = anchorOf(s, anchor);
    let panes = entry.panes;
    let pane = typeof target === "object" ? panes.find((each) => each.id === target.pane) : panes.find((each) => each.side);
    if (!pane) {
      // No side pane: one is split off as the first column right of the conversation; with every column taken, the
      // first column's top pane becomes it.
      const columns = columnsOf(panes);
      const first = columns[0]?.panes[0];
      if (first && columns.length >= WORKSPACE_MAX_COLUMNS) {
        pane = { ...first, side: true };
        panes = panes.map((each) => (each.id === first.id ? pane! : each));
      } else {
        pane = { id: newId(), side: true, tabIds: [], front: null, column: newId() };
        panes = [pane, ...panes];
      }
    }
    const tab: ShellTab = { tabId, kind: ref.kind, key, anchor, ref, openSeq: 1, lastSeenAt: null };
    const next: ShellPane = { ...pane, tabIds: [...pane.tabIds, tabId], front: background && pane.front ? pane.front : tabId };
    return { tabs: { ...s.tabs, [tabId]: tab }, anchors: withAnchor(s, anchor, { ...entry, panes: panes.map((each) => (each.id === pane!.id ? next : each)), maximized: shownAfterOpen(entry, pane!.id, background) }) };
  });
  return { tabId, existing: false };
}

/** Brings `tabId` to the front of its pane. */
export function frontWorkspaceTab(tabId: TabId): void {
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  if (!place || place.pane.front === tabId) return;
  update(place.anchor, (s) => {
    const entry = anchorOf(s, place.anchor);
    return { anchors: withAnchor(s, place.anchor, { ...entry, panes: entry.panes.map((pane) => (pane.id === place.pane.id ? { ...pane, front: tabId } : pane)) }) };
  });
}

/**
 * Closes the tabs `closing` of one pane (Close, Close others, Close to the
 * right). Each goes on the anchor's closed stack; the front tab, if it went,
 * is replaced by the next one to its right, else to its left. A pane left with
 * no tab goes.
 */
function closeTabsOfPane(anchor: string, paneId: string, closing: ReadonlySet<TabId>): void {
  if (closing.size === 0) return;
  update(anchor, (s) => {
    const entry = anchorOf(s, anchor);
    const pane = entry.panes.find((each) => each.id === paneId);
    if (!pane) return null;
    const tabs = { ...s.tabs };
    const published = { ...s.published };
    const closed = [...entry.closed];
    let seen = s.seen;
    const now = Date.now();
    pane.tabIds.forEach((tabId, index) => {
      if (!closing.has(tabId)) return;
      const tab = tabs[tabId];
      // A New tab holds nothing: closing it isn't remembered (tabs-and-panes.md, New tab).
      if (tab && tab.kind !== "newTab") {
        closed.push({ tabId, ref: tab.ref, paneId, index });
        seen = withSeen(seen, seenTabOf(tab), s.published[tabId], now);
      }
      delete tabs[tabId];
      delete published[tabId];
    });
    const tabIds = pane.tabIds.filter((tabId) => !closing.has(tabId));
    let front = pane.front;
    if (front && closing.has(front)) {
      const at = pane.tabIds.indexOf(front);
      front = pane.tabIds.slice(at + 1).find((tabId) => !closing.has(tabId))
        ?? [...pane.tabIds.slice(0, at)].reverse().find((tabId) => !closing.has(tabId))
        ?? null;
    }
    const panes = tabIds.length > 0
      ? entry.panes.map((each) => (each.id === paneId ? { ...pane, tabIds, front } : each))
      : entry.panes.filter((each) => each.id !== paneId);
    const focusedPane = panes.some((each) => each.id === entry.focusedPane) ? entry.focusedPane : null;
    return { tabs, published, seen, anchors: withAnchor(s, anchor, { ...entry, panes, focusedPane, closed: closed.slice(-WORKSPACE_TABS_MAX_CLOSED) }) };
  });
}

export function closeWorkspaceTab(tabId: TabId): void {
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  if (place) closeTabsOfPane(place.anchor, place.pane.id, new Set([tabId]));
}

/** Close others: every other tab of the pane. */
export function closeOtherWorkspaceTabs(tabId: TabId): void {
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  if (!place) return;
  closeTabsOfPane(place.anchor, place.pane.id, new Set(place.pane.tabIds.filter((each) => each !== tabId)));
}

/** Close to the right: the pane's tabs after this one. */
export function closeWorkspaceTabsToRight(tabId: TabId): void {
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  if (!place) return;
  closeTabsOfPane(place.anchor, place.pane.id, new Set(place.pane.tabIds.slice(place.index + 1)));
}

/**
 * Reopen closed tab: the anchor's last closed tab, back under its own TabId,
 * in front, in the pane it was closed from where it still is (at its place there), else the
 * side pane. An object open again since is brought to the front as it is.
 */
export function reopenClosedWorkspaceTab(anchor: string): TabId | null {
  const state = useWorkspaceTabsStore.getState();
  const entry = state.anchors[anchor];
  const last = entry?.closed.at(-1);
  if (!entry || !last) return null;
  update(anchor, (s) => ({ anchors: withAnchor(s, anchor, { ...anchorOf(s, anchor), closed: anchorOf(s, anchor).closed.slice(0, -1) }) }), false);
  let key: TabKey | null = null;
  try {
    key = tabKeyOf(last.ref) ?? null;
  } catch {
    key = null;
  }
  if (!key) return null;
  // Open again since: brought to the front as it is (its current ref stays).
  const open = tabOfKey(useWorkspaceTabsStore.getState(), anchor, key);
  if (open) {
    frontWorkspaceTab(open);
    return open;
  }
  const paneStill = entry.panes.some((pane) => pane.id === last.paneId);
  const { tabId, existing } = openWorkspaceTab(anchor, paneStill ? { pane: last.paneId } : "side", last.ref, key, false, last.tabId);
  if (!existing) {
    update(anchor, (s) => {
      const place = placeOf(s, tabId);
      if (!place) return null;
      const rest = place.pane.tabIds.filter((each) => each !== tabId);
      const order = [...rest.slice(0, last.index), tabId, ...rest.slice(last.index)];
      const current = anchorOf(s, anchor);
      return { anchors: withAnchor(s, anchor, { ...current, panes: current.panes.map((pane) => (pane.id === place.pane.id ? { ...pane, tabIds: order } : pane)) }) };
    });
  }
  return tabId;
}

/**
 * Marks `paneId` of `anchor` focused (null: none, after a press outside every pane), and the last used (which a
 * press elsewhere keeps). Not kept across a reload.
 */
export function focusWorkspacePane(anchor: string, paneId: string | null): void {
  const entry = useWorkspaceTabsStore.getState().anchors[anchor];
  if (!entry || (entry.focusedPane === paneId && (paneId === null || entry.lastPane === paneId))) return;
  if (paneId !== null && !entry.panes.some((pane) => pane.id === paneId)) return;
  update(anchor, (s) => {
    const current = anchorOf(s, anchor);
    return { anchors: withAnchor(s, anchor, { ...current, focusedPane: paneId, lastPane: paneId ?? current.lastPane ?? null }) };
  }, false);
}

// ---------------------------------------------------------------- moving, splitting, maximizing (PR 2)

/**
 * Moves `tabId` to `drop` (the tab's menu's Move to another pane, a drop): it lands in front there, keeps its
 * TabId (its Provider and Content stay mounted, a fixed frame only has its slot moved), its pane is focused, and the
 * pane it left goes with its last tab. Returns the pane it landed in, or null where the drop is refused.
 */
export function moveWorkspaceTab(tabId: TabId, drop: PaneDrop): string | null {
  const state = useWorkspaceTabsStore.getState();
  if (dropRefusal(state, tabId, drop) !== null) return null;
  const place = placeOf(state, tabId)!;
  const anchor = place.anchor;
  let landed: string | null = null;
  update(anchor, (s) => {
    const entry = anchorOf(s, anchor);
    const source = entry.panes.find((pane) => pane.id === place.pane.id)!;
    const rest = source.tabIds.filter((each) => each !== tabId);
    let front = source.front;
    if (front === tabId) {
      const at = source.tabIds.indexOf(tabId);
      front = source.tabIds.slice(at + 1)[0] ?? source.tabIds.slice(0, at).at(-1) ?? null;
    }
    const placed = landTab(entry.panes.map((pane) => (pane.id === source.id ? { ...pane, tabIds: rest, front } : pane)), tabId, drop);
    landed = placed.landed;
    const panes = placed.panes.filter((pane) => pane.tabIds.length > 0);
    return { anchors: withAnchor(s, anchor, { ...entry, panes, focusedPane: landed, lastPane: landed }) };
  });
  return landed;
}

/**
 * `panes` with `tabId` (in none of them) landed at `drop`, in front there: `into` a pane at an index (absent: at the
 * end), or a new pane at a side of one, or right of the conversation. The drop is one `dropRefusal` (or
 * `newTabDropRefusal`) takes. Moving a tab and dropping an object in from a message land alike.
 */
function landTab(from: ShellPane[], tabId: TabId, drop: PaneDrop): { panes: ShellPane[]; landed: string } {
  if ("into" in drop) {
    const panes = from.map((pane) => {
      if (pane.id !== drop.into) return pane;
      const index = Math.max(0, Math.min(drop.index ?? pane.tabIds.length, pane.tabIds.length));
      const order = [...pane.tabIds.slice(0, index), tabId, ...pane.tabIds.slice(index)];
      return { ...pane, tabIds: order, front: tabId };
    });
    return { panes, landed: drop.into };
  }
  const created: ShellPane = { id: newId(), side: false, tabIds: [tabId], front: tabId };
  if (drop.split === "conversation") return { panes: [{ ...created, column: newId() }, ...from], landed: created.id };
  const of = from.find((pane) => pane.id === drop.of)!;
  const ofColumn = columnOf(of);
  if (drop.split === "top" || drop.split === "bottom") {
    // A pane without a column of its own name gets one now, so the new pane shares it.
    const panes = from.map((pane) => (pane.id === of.id ? { ...pane, column: ofColumn } : pane));
    const at = panes.findIndex((pane) => pane.id === of.id) + (drop.split === "bottom" ? 1 : 0);
    return { panes: [...panes.slice(0, at), { ...created, column: ofColumn }, ...panes.slice(at)], landed: created.id };
  }
  const columnPanes = from.map((pane, index) => ({ pane, index })).filter(({ pane }) => columnOf(pane) === ofColumn);
  const at = drop.split === "left" ? columnPanes[0]!.index : columnPanes.at(-1)!.index + 1;
  return { panes: [...from.slice(0, at), { ...created, column: newId() }, ...from.slice(at)], landed: created.id };
}

/**
 * Drops an object dragged in from a message (shellDrag.tsx; tabs-and-panes.md, Dragging and Opening an object) at
 * `drop` in the anchor on screen: what openObject's open does, at the place the drop names. Returns its tab, or null
 * where the drop is refused (or nothing anchors the tabs).
 * - One tab per object: a tab of `key` already open there is the one the drop goes to. It takes the ref and its
 *   openSeq goes up (the located highlight, once), as an open again does, then it moves to `drop` as a dragged tab
 *   would (a bar: at that line; a pane's middle: to the end of that pane; an edge: a new pane there; the
 *   conversation: a new first column). Where that move would leave it where it is (`dropChangesNothing`: its own
 *   pane's middle; its own pane's edge, or the conversation from the first column, as its pane's only tab), it is
 *   brought to the front where it is (while another pane is maximized, such a place is refused, as any but that
 *   pane is). Never a second tab.
 * - Else a new tab lands at `drop`, in front, its pane focused (`newTabDropRefusal`'s rules).
 */
export function dropWorkspaceObject(ref: PaneObjectRef, key: TabKey, drop: PaneDrop): TabId | null {
  const state = useWorkspaceTabsStore.getState();
  const anchor = state.anchor;
  if (!state.scope || !anchor) return null;
  const existing = tabOfKey(state, anchor, key);
  if (existing) {
    // Where it is (and its pane seen: not while another pane is maximized, which refuses the drop instead).
    const own = placeOf(state, existing);
    const stays = own !== null && dropChangesNothing(state, existing, drop) && dropRefusal(state, existing, { into: own.pane.id }) === null;
    if (!stays && dropRefusal(state, existing, drop) !== null) return null;
    update(anchor, (s) => {
      const tab = s.tabs[existing];
      return tab ? { tabs: { ...s.tabs, [existing]: { ...tab, ref, openSeq: tab.openSeq + 1 } } } : null;
    });
    if (!stays) {
      moveWorkspaceTab(existing, drop);
      return existing;
    }
    frontWorkspaceTab(existing);
    const place = placeOf(useWorkspaceTabsStore.getState(), existing);
    if (place) focusWorkspacePane(anchor, place.pane.id);
    return existing;
  }
  if (newTabDropRefusal(state, anchor, drop) !== null) return null;
  const tabId = asTabId(newId());
  update(anchor, (s) => {
    const entry = anchorOf(s, anchor);
    const tabs: Record<TabId, ShellTab> = { ...s.tabs, [tabId]: { tabId, kind: ref.kind, key, anchor, ref, openSeq: 1, lastSeenAt: null } };
    const { panes, landed } = landTab(entry.panes, tabId, drop);
    return { tabs, anchors: withAnchor(s, anchor, { ...entry, panes, focusedPane: landed, lastPane: landed }) };
  });
  return tabId;
}

/** The tab's menu's Split right and Split down: a new pane beside its own, holding it. */
export function splitWorkspaceTab(tabId: TabId, side: "right" | "down"): string | null {
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  return place ? moveWorkspaceTab(tabId, { split: side === "right" ? "right" : "bottom", of: place.pane.id }) : null;
}

export function moveWorkspaceTabToNeighbour(tabId: TabId, side: "left" | "right"): string | null {
  const drop = neighbourDrop(useWorkspaceTabsStore.getState(), tabId, side);
  return drop ? moveWorkspaceTab(tabId, drop) : null;
}

/** Close pane: every tab of the pane, each onto the closed stack. */
export function closeWorkspacePane(paneId: string): void {
  const state = useWorkspaceTabsStore.getState();
  for (const [anchor, entry] of Object.entries(state.anchors)) {
    const pane = entry.panes.find((each) => each.id === paneId);
    if (pane) closeTabsOfPane(anchor, paneId, new Set(pane.tabIds));
  }
}

/** Maximizes `paneId` of `anchor`, or restores the layout (null). Not kept across a reload. */
export function setWorkspacePaneMaximized(anchor: string, paneId: string | null): void {
  const entry = useWorkspaceTabsStore.getState().anchors[anchor];
  if (!entry || maximizedPaneOf(entry) === paneId) return;
  if (paneId !== null && !entry.panes.some((pane) => pane.id === paneId)) return;
  update(anchor, (s) => ({ anchors: withAnchor(s, anchor, { ...anchorOf(s, anchor), maximized: paneId, ...(paneId ? { focusedPane: paneId, lastPane: paneId } : {}) }) }), false);
}

/** Maximize or Restore for the pane `paneId` (⤢, the menu's item, a double click on the bar, ⌘↩). */
export function toggleWorkspacePaneMaximized(paneId: string): void {
  const state = useWorkspaceTabsStore.getState();
  for (const [anchor, entry] of Object.entries(state.anchors)) {
    if (!entry.panes.some((pane) => pane.id === paneId)) continue;
    setWorkspacePaneMaximized(anchor, maximizedPaneOf(entry) === paneId ? null : paneId);
    return;
  }
}

/** A column's width as dragged: shown at once, kept on this device when `keep` (a drag's release, a key). */
export function setWorkspaceColumnWidth(anchor: string, columnId: string, width: number | null, keep = true): void {
  const entry = useWorkspaceTabsStore.getState().anchors[anchor];
  if (!entry || !entry.panes.some((pane) => columnOf(pane) === columnId)) return;
  update(anchor, (s) => {
    const current = anchorOf(s, anchor);
    const columns = { ...current.sizes?.columns };
    if (width === null) delete columns[columnId];
    else columns[columnId] = Math.round(width);
    return { anchors: withAnchor(s, anchor, { ...current, sizes: { columns, panes: { ...current.sizes?.panes } } }) };
  }, keep);
}

/** The stacked panes' heights as a seam was dragged (PaneGrid `onResize`), kept on this device. */
export function setWorkspacePaneHeights(anchor: string, heights: Record<string, number>): void {
  const entry = useWorkspaceTabsStore.getState().anchors[anchor];
  if (!entry) return;
  update(anchor, (s) => {
    const current = anchorOf(s, anchor);
    const panes = { ...current.sizes?.panes };
    for (const [id, height] of Object.entries(heights)) {
      if (Number.isFinite(height) && height > 0 && current.panes.some((pane) => pane.id === id)) panes[id] = Math.round(height);
    }
    return { anchors: withAnchor(s, anchor, { ...current, sizes: { columns: { ...current.sizes?.columns }, panes } }) };
  });
}

/**
 * What the tab's module answered, for the tab bar; never kept. A tab whose
 * module answers `closed` (the person deleted the object here) is closed; one
 * coming on screen notes when (`lastSeenAt`).
 */
export function publishWorkspaceTab(tabId: TabId, published: PublishedTab, now: number = Date.now()): void {
  const state = useWorkspaceTabsStore.getState();
  const tab = state.tabs[tabId];
  if (!tab) return;
  if (published.availability === "closed") {
    // Said before it closes, so Recently seen leaves the object out (the close reads what the tab last said).
    useWorkspaceTabsStore.setState((s) => ({ published: { ...s.published, [tabId]: published } }));
    closeWorkspaceTab(tabId);
    return;
  }
  const before = state.published[tabId];
  const seen = published.visible && !before?.visible;
  if (!seen && before && before.label === published.label && before.fresh === published.fresh && before.availability === published.availability && before.visible === published.visible) return;
  useWorkspaceTabsStore.setState((s) => ({
    published: { ...s.published, [tabId]: published },
    ...(seen ? { tabs: { ...s.tabs, [tabId]: { ...tab, lastSeenAt: now } } } : {}),
    ...(tab.kind === "newTab" ? null : seenAfterPublish(s.seen, seenTabOf(tab), published, seen, now)),
  }));
}

/** No scope: no tabs. The anchor stays: it is the route's, and the next scope's tabs mount for it. */
function clearScope(): void {
  const { anchor } = useWorkspaceTabsStore.getState();
  useWorkspaceTabsStore.setState({ scope: null, ...EMPTY, mounted: anchor ? { [anchor]: true } : {} });
}

// Sign-out sweeps the stored tabs (userLocalStore); what is open in memory goes with them.
onUserLocalStoreForgotten((userId) => {
  if (useWorkspaceTabsStore.getState().scope?.userId === userId) clearScope();
});

/** Tests only. */
export function resetWorkspaceTabsForTests(): void {
  useWorkspaceTabsStore.setState({ scope: null, anchor: null, ...EMPTY });
}
