// The workspace tabs shell's panes, PR 2 (#proj-workspace:#479; workspace/shell/tabsStore.ts, paneLayout.ts,
// shellDropTarget.ts; raft-design tabs-and-panes.md, Panes and columns, Two menus, Dragging, Maximize):
// - Split right and Split down through the store's handlers (the tab's menu calls the same), up to 4 columns;
// - each disabled-in-place rule of the tab's menu (tabMenuStateOf);
// - the drops a drag makes, driven at the store-level handler the overlay calls (moveWorkspaceTab) and through
//   dropTargetAt with laid-out boxes (jsdom has no layout: the boxes are given), since pointer simulation of
//   dnd-kit's sensors in jsdom is impractical;
// - maximize: one pane, not kept; an open into a hidden pane restores;
// - what is kept: each pane's column and the sizes people dragged, with the same TabIds.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

import type { PaneObjectRef } from "../src/workspace/openObject";
import type { TabId } from "../src/workspace/tabId";
import { registerTabModule, tabKeyOf } from "../src/workspace/tabModule";
import type { TabKey, TabModule } from "../src/workspace/tabModule";
import { dropTargetAt } from "../src/workspace/shell/shellDropTarget";
import { foldedPanes } from "../src/workspace/shell/squeeze";
import {
  closeWorkspacePane,
  columnsOf,
  dropChangesNothing,
  dropRefusal,
  focusWorkspacePane,
  keyPaneOf,
  moveWorkspaceTab,
  moveWorkspaceTabToNeighbour,
  openWorkspaceTab,
  reopenClosedWorkspaceTab,
  resetWorkspaceTabsForTests,
  setWorkspaceAnchor,
  setWorkspaceColumnWidth,
  setWorkspacePaneHeights,
  setWorkspacePaneMaximized,
  setWorkspaceTabsScope,
  splitWorkspaceTab,
  tabMenuStateOf,
  toggleWorkspacePaneMaximized,
  useWorkspaceTabsStore,
  workspaceTabsStorageKey,
} from "../src/workspace/shell/tabsStore";

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(key: string) { return this.items.get(key) ?? null; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  removeItem(key: string) { this.items.delete(key); }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
}

const USER = "user-1";
const SERVER = "server-1";
const CHANNEL = "channel:ch-1";

function fakeModule(): TabModule<"artifact"> {
  return {
    key: (ref) => ref.artifactId,
    useLabel: () => ({ source: "object", icon: null, title: "t" }),
    useAvailability: () => ({ state: "ready" }),
    Content: () => null,
  };
}

const cleanups: Array<() => void> = [];
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  cleanups.push(registerTabModule("artifact", fakeModule()));
  resetWorkspaceTabsForTests();
  setWorkspaceTabsScope(USER, SERVER);
  setWorkspaceAnchor(CHANNEL);
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  resetWorkspaceTabsForTests();
  vi.unstubAllGlobals();
});

const artifact = (id: string): PaneObjectRef => ({ kind: "artifact", artifactId: id });
const open = (id: string) => openWorkspaceTab(CHANNEL, "side", artifact(id), tabKeyOf(artifact(id)) as TabKey).tabId;
const state = () => useWorkspaceTabsStore.getState();
const entry = () => state().anchors[CHANNEL]!;
const columns = () => columnsOf(entry().panes).map((column) => column.panes.map((pane) => pane.tabIds));
const paneOf = (tabId: TabId) => entry().panes.find((pane) => pane.tabIds.includes(tabId))!;
const menu = (tabId: TabId) => tabMenuStateOf(state(), tabId)!;

test("Split right puts the tab in a new column right of its own, in front and focused; Split down stacks it under its pane", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  const right = splitWorkspaceTab(c, "right")!;
  assert.deepEqual(columns(), [[[a, b]], [[c]]]);
  assert.equal(paneOf(c).id, right);
  assert.equal(paneOf(c).front, c);
  assert.equal(entry().focusedPane, right);
  assert.equal(paneOf(a).front, b, "the pane it left fronts its neighbour");

  splitWorkspaceTab(b, "down");
  assert.deepEqual(columns(), [[[a], [b]], [[c]]]);
});

test("up to 4 columns: Split right and a drop on an edge or the conversation are refused at 4", () => {
  const tabs = ["a1", "a2", "a3", "a4", "a5"].map(open);
  splitWorkspaceTab(tabs[1]!, "right");
  splitWorkspaceTab(tabs[2]!, "right");
  splitWorkspaceTab(tabs[3]!, "right");
  assert.equal(columnsOf(entry().panes).length, 4);
  assert.equal(splitWorkspaceTab(tabs[4]!, "right"), null);
  assert.equal(columnsOf(entry().panes).length, 4);
  assert.equal(dropRefusal(state(), tabs[4]!, { split: "conversation" }), "columns");
  assert.equal(dropRefusal(state(), tabs[4]!, { split: "left", of: paneOf(tabs[1]!).id }), "columns");
  assert.equal(menu(tabs[4]!).disabled.splitRight, true);
  // Splitting top and bottom still works at 4 columns; so does moving into a pane.
  assert.equal(dropRefusal(state(), tabs[4]!, { split: "bottom", of: paneOf(tabs[1]!).id }), null);
  assert.equal(dropRefusal(state(), tabs[4]!, { into: paneOf(tabs[1]!).id }), null);
  // A column's only tab leaving it frees its place: that split keeps 4 columns, so it is taken.
  assert.equal(dropRefusal(state(), tabs[3]!, { split: "conversation" }), null);
});

test("the tab's menu disables in place what the tab can't do", () => {
  const a = open("a1");
  // One tab: Close pane, Split right and Split down; Move to the left pane in the first column; no other tab to
  // close; none closed yet.
  let state1 = menu(a);
  assert.deepEqual(state1.disabled, { move: false, moveLeft: true, moveRight: true, splitRight: true, splitDown: true, closePane: true });
  assert.equal(state1.others, 0);
  assert.equal(state1.right, 0);
  assert.equal(state1.closed, 0);

  const b = open("a2");
  const c = open("a3");
  state1 = menu(a);
  assert.equal(state1.disabled.splitRight, false);
  assert.equal(state1.disabled.splitDown, false);
  assert.equal(state1.disabled.closePane, false);
  assert.equal(state1.disabled.moveRight, true, "the last column: Move to the right pane is disabled (a new column is Split right)");
  assert.equal(state1.others, 2);
  assert.equal(state1.right, 2);

  // Every tab counts for Close others and Close to the right: no tab is kept back (no Pin, #489).
  assert.equal(menu(b).others, 2);
  assert.equal(menu(b).right, 1);
  assert.equal(menu(c).others, 2);
  assert.equal(menu(c).right, 0);

  splitWorkspaceTab(b, "right");
  assert.equal(menu(b).disabled.moveLeft, false, "a column to its left");
  assert.equal(menu(b).disabled.moveRight, true, "the last column");
  assert.equal(menu(a).disabled.moveRight, false, "a column to its right");
  assert.equal(menu(a).disabled.moveLeft, true, "the first column");

  // Maximized: Move to another pane is disabled, and Maximize reads Restore.
  setWorkspacePaneMaximized(CHANNEL, paneOf(a).id);
  assert.equal(menu(a).disabled.move, true);
  assert.equal(menu(a).maximized, true);

  setWorkspacePaneMaximized(CHANNEL, null);
  closeWorkspacePane(paneOf(b).id);
  assert.equal(menu(a).closed, 1);
});

test("Move to the left pane goes into the neighbouring column's top pane; the pane it leaves goes with its last tab", () => {
  const a = open("a1");
  const b = open("a2");
  splitWorkspaceTab(b, "right");
  assert.equal(moveWorkspaceTabToNeighbour(b, "left"), paneOf(a).id);
  assert.deepEqual(columns(), [[[a, b]]]);
  assert.equal(moveWorkspaceTabToNeighbour(a, "left"), null);
});

test("drops: an edge splits that side, the middle moves into the pane, a bar index reorders", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  const first = paneOf(a).id;
  // Into its own bar: a reorder.
  moveWorkspaceTab(c, { into: first, index: 0 });
  assert.deepEqual(paneOf(a).tabIds, [c, a, b]);
  // To the left edge of its pane: a new column before it.
  const left = moveWorkspaceTab(a, { split: "left", of: first })!;
  assert.deepEqual(columns(), [[[a]], [[c, b]]]);
  // To the top edge: stacked above.
  moveWorkspaceTab(b, { split: "top", of: left });
  assert.deepEqual(columns(), [[[b], [a]], [[c]]]);
  // The middle of another pane: into it, at the end, in front.
  moveWorkspaceTab(c, { into: left });
  assert.deepEqual(columns(), [[[b], [a, c]]]);
  assert.equal(paneOf(c).front, c);
  // A split of its own pane where it is the only tab changes nothing: refused.
  assert.equal(dropRefusal(state(), b, { split: "right", of: paneOf(b).id }), "alone");
});

test("drops onto the conversation: a new first column right of it", () => {
  const a = open("a1");
  const b = open("a2");
  const landed = moveWorkspaceTab(b, { split: "conversation" })!;
  assert.deepEqual(columns(), [[[b]], [[a]]]);
  assert.equal(columnsOf(entry().panes)[0]!.panes[0]!.id, landed);
});

test("maximized: only the pane itself takes a drop; a split needs a restore; not kept across a reload", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  splitWorkspaceTab(c, "right");
  const pane = paneOf(a).id;
  toggleWorkspacePaneMaximized(pane);
  assert.equal(entry().maximized, pane);
  assert.equal(dropRefusal(state(), b, { into: pane, index: 0 }), null);
  assert.equal(dropRefusal(state(), b, { split: "bottom", of: pane }), "maximized");
  assert.equal(dropRefusal(state(), c, { into: pane }), null, "a hidden pane's tab may come into the maximized pane");
  assert.equal(dropRefusal(state(), a, { into: paneOf(c).id }), "maximized");
  assert.equal(dropRefusal(state(), a, { split: "conversation" }), "maximized");
  // The keys act on it.
  assert.equal(keyPaneOf(entry())!.id, pane);

  setWorkspaceTabsScope(USER, "server-2");
  setWorkspaceTabsScope(USER, SERVER);
  assert.equal(entry().maximized ?? null, null);
});

test("an open into a pane another pane's maximize hides restores the layout; a background one doesn't", () => {
  const a = open("a1");
  const b = open("a2");
  splitWorkspaceTab(b, "right");
  const left = paneOf(a).id;
  const right = paneOf(b).id;
  setWorkspacePaneMaximized(CHANNEL, left);
  openWorkspaceTab(CHANNEL, { pane: right }, artifact("a3"), tabKeyOf(artifact("a3")) as TabKey, true);
  assert.equal(entry().maximized, left);
  openWorkspaceTab(CHANNEL, { pane: right }, artifact("a4"), tabKeyOf(artifact("a4")) as TabKey);
  assert.equal(entry().maximized, null);
});

test("closing the maximized pane's last tab restores; Close pane closes all its tabs, each reopenable", () => {
  const a = open("a1");
  const b = open("a2");
  const pane = paneOf(a).id;
  setWorkspacePaneMaximized(CHANNEL, pane);
  closeWorkspacePane(pane);
  assert.equal(state().anchors[CHANNEL]?.panes.length ?? 0, 0);
  // Each went onto the closed stack in bar order (a, b): the last closed comes back first.
  assert.equal(reopenClosedWorkspaceTab(CHANNEL), b);
  assert.equal(reopenClosedWorkspaceTab(CHANNEL), a);
});

test("the keys act on the pane last used: a press elsewhere keeps it", () => {
  const a = open("a1");
  const b = open("a2");
  const right = splitWorkspaceTab(b, "right")!;
  focusWorkspacePane(CHANNEL, paneOf(a).id);
  focusWorkspacePane(CHANNEL, null);
  assert.equal(keyPaneOf(entry())!.id, paneOf(a).id);
  focusWorkspacePane(CHANNEL, right);
  assert.equal(keyPaneOf(entry())!.id, right);
});

test("kept: each pane's column and the sizes people dragged, with the same TabIds; a column that went drops its width", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  // [a, c] | [b], then c stacked under a: [a] / [c] | [b].
  splitWorkspaceTab(b, "right");
  splitWorkspaceTab(c, "down");
  assert.deepEqual(columns(), [[[a], [c]], [[b]]]);
  const [left, right] = columnsOf(entry().panes);
  setWorkspaceColumnWidth(CHANNEL, left!.id, 520);
  setWorkspaceColumnWidth(CHANNEL, right!.id, 610.4);
  setWorkspacePaneHeights(CHANNEL, { [paneOf(a).id]: 300, [paneOf(c).id]: 420 });
  const stored = JSON.parse(storage.getItem(workspaceTabsStorageKey(USER, SERVER)!)!);
  assert.equal(stored.v, 0, "the version stays");

  setWorkspaceTabsScope(USER, "server-2");
  setWorkspaceTabsScope(USER, SERVER);
  assert.deepEqual(columns(), [[[a], [c]], [[b]]]);
  assert.deepEqual(entry().sizes!.columns, { [left!.id]: 520, [right!.id]: 610 });
  assert.deepEqual(entry().sizes!.panes, { [paneOf(a).id]: 300, [paneOf(c).id]: 420 });

  // b's column goes with its only tab: its width is forgotten; the pane b went into keeps its height.
  moveWorkspaceTab(b, { into: paneOf(a).id });
  assert.equal(entry().sizes!.columns[right!.id], undefined);
  assert.equal(entry().sizes!.columns[left!.id], 520);
  assert.equal(entry().sizes!.panes[paneOf(a).id], 300);
});

test("a preview of a column's width shows without being kept; its release keeps it", () => {
  open("a1");
  const column = columnsOf(entry().panes)[0]!.id;
  const keptWidth = () => JSON.parse(storage.getItem(workspaceTabsStorageKey(USER, SERVER)!)!).anchors[CHANNEL].sizes?.columns?.[column];
  setWorkspaceColumnWidth(CHANNEL, column, 480, false);
  assert.equal(entry().sizes!.columns[column], 480);
  assert.equal(keptWidth(), undefined);
  setWorkspaceColumnWidth(CHANNEL, column, 500, true);
  assert.equal(keptWidth(), 500);
});

/** A laid-out element: jsdom does no layout, so each box is given. */
function boxed<T extends HTMLElement>(element: T, left: number, top: number, width: number, height: number): T {
  element.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  return element;
}

test("dropTargetAt: a tab bar takes it at the line (over the bar, before the edges); a pane's edge, measured on the whole pane, splits; its middle moves; the conversation splits right of it", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  splitWorkspaceTab(c, "right");
  const left = paneOf(a);
  const right = paneOf(c);
  const doc = document.implementation.createHTMLDocument("drag");
  const row = doc.createElement("div");
  doc.body.append(row);
  const conversation = boxed(doc.createElement("div"), 0, 0, 400, 800);
  conversation.className = "thread-main-column";
  row.append(conversation);
  const makePane = (paneId: string, x: number, tabIds: TabId[]) => {
    const column = doc.createElement("div");
    column.setAttribute("data-workspace-shell", "");
    const pane = boxed(doc.createElement("div"), x, 0, 400, 800);
    pane.setAttribute("data-workspace-pane", paneId);
    const bar = boxed(doc.createElement("div"), x, 0, 400, 40);
    bar.setAttribute("data-slot", "tab-bar");
    tabIds.forEach((tabId, index) => {
      const slot = boxed(doc.createElement("span"), x + index * 100, 0, 100, 40);
      slot.setAttribute("data-slot", "tab");
      slot.setAttribute("data-tab-value", tabId);
      bar.append(slot);
    });
    pane.append(bar);
    column.append(pane);
    row.append(column);
  };
  makePane(left.id, 400, left.tabIds);
  makePane(right.id, 800, right.tabIds);

  // Over b's right half in the left pane's bar: after b.
  const bar = dropTargetAt(state(), c, 560, 20, doc);
  assert.equal(bar?.kind, "bar");
  assert.deepEqual(bar?.kind === "bar" ? bar.drop : null, { into: left.id, index: 2 });
  assert.equal(bar?.kind === "bar" ? bar.barIndex : null, 2);
  // Over a's left half: before a.
  const before = dropTargetAt(state(), c, 420, 20, doc);
  assert.deepEqual(before?.kind === "bar" ? before.drop : null, { into: left.id, index: 0 });

  // The left pane's right edge: split right.
  const edge = dropTargetAt(state(), c, 780, 400, doc);
  assert.equal(edge?.kind === "zone" ? edge.zone : null, "right");
  assert.deepEqual(edge?.drop, { split: "right", of: left.id });
  assert.equal(edge?.refusal, null);
  // The bottom edge: split down.
  assert.deepEqual(dropTargetAt(state(), c, 600, 780, doc)?.drop, { split: "bottom", of: left.id });
  // The middle: into the pane.
  assert.deepEqual(dropTargetAt(state(), c, 600, 400, doc)?.drop, { into: left.id });
  // Its own pane's edge, as its only tab, and its own pane's middle: where it is, so nothing (no shade, no hint).
  assert.equal(dropTargetAt(state(), c, 1180, 400, doc), null);
  assert.equal(dropTargetAt(state(), c, 1000, 400, doc), null);
  // The conversation: its right half, a new pane right of it.
  const onConversation = dropTargetAt(state(), c, 100, 400, doc);
  assert.equal(onConversation?.kind === "zone" ? onConversation.conversation : null, true);
  assert.deepEqual(onConversation?.drop, { split: "conversation" });
  // Nowhere: nothing.
  assert.equal(dropTargetAt(state(), c, 2000, 400, doc), null);

  // With two tabs in its own pane: its middle is still where it is; its edges split it off, as before.
  assert.equal(dropTargetAt(state(), b, 600, 400, doc), null);
  assert.deepEqual(dropTargetAt(state(), b, 780, 400, doc)?.drop, { split: "right", of: left.id });
  assert.equal(dropTargetAt(state(), b, 780, 400, doc)?.refusal, null);
  assert.deepEqual(dropTargetAt(state(), b, 600, 780, doc)?.drop, { split: "bottom", of: left.id });
  assert.deepEqual(dropTargetAt(state(), b, 420, 400, doc)?.drop, { split: "left", of: left.id });
  // Its own bar: a reorder, as before.
  assert.deepEqual(dropTargetAt(state(), b, 420, 20, doc)?.drop, { into: left.id, index: 0 });
});

test("dropTargetAt: in a narrow window, a drop among a bar's merged tabs goes into their own pane (mergedIndex), one among its own tabs into the bar's pane (barIndex)", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  const d = open("a4");
  splitWorkspaceTab(c, "right");
  const right = paneOf(c);
  moveWorkspaceTab(d, { into: right.id });
  const left = paneOf(a);
  assert.deepEqual(left.tabIds, [a, b]);
  assert.deepEqual(paneOf(d).tabIds, [c, d]);
  // The right column merged into the left one's bar: a and b, the divider, then c and d (TabBar `merged`); the
  // merged column's own pane is laid out but hidden (`data-workspace-merged`).
  const doc = document.implementation.createHTMLDocument("drag");
  const row = doc.createElement("div");
  doc.body.append(row);
  const column = doc.createElement("div");
  column.setAttribute("data-workspace-shell", "");
  const pane = boxed(doc.createElement("div"), 400, 0, 600, 800);
  pane.setAttribute("data-workspace-pane", left.id);
  const bar = boxed(doc.createElement("div"), 400, 0, 600, 40);
  bar.setAttribute("data-slot", "tab-bar");
  const tab = (tabId: TabId, x: number, merged: boolean) => {
    const slot = boxed(doc.createElement("span"), x, 0, 100, 40);
    slot.setAttribute("data-slot", "tab");
    slot.setAttribute("data-tab-value", tabId);
    if (merged) slot.setAttribute("data-merged", "");
    bar.append(slot);
  };
  tab(a, 400, false);
  tab(b, 500, false);
  const divider = boxed(doc.createElement("span"), 600, 0, 10, 40);
  divider.setAttribute("data-slot", "tab-bar-divider");
  divider.setAttribute("data-merged", "");
  bar.append(divider);
  tab(c, 610, true);
  tab(d, 710, true);
  pane.append(bar);
  column.append(pane);
  row.append(column);
  const hidden = doc.createElement("div");
  hidden.setAttribute("data-workspace-shell", "");
  hidden.setAttribute("data-workspace-merged", "");
  const hiddenPane = boxed(doc.createElement("div"), 400, 0, 600, 800);
  hiddenPane.setAttribute("data-workspace-pane", right.id);
  hidden.append(hiddenPane);
  row.append(hidden);
  const at = (tabId: TabId, x: number) => {
    const target = dropTargetAt(state(), tabId, x, 20, doc);
    assert.equal(target?.kind, "bar");
    return target?.kind === "bar" ? { paneId: target.paneId, barIndex: target.barIndex, mergedIndex: target.mergedIndex, next: target.next, drop: target.drop } : null;
  };

  // a over c's left half: into the merged column's pane, before c; the line among the merged tabs, none among the own.
  assert.deepEqual(at(a, 620), { paneId: left.id, barIndex: null, mergedIndex: 0, next: c, drop: { into: right.id, index: 0 } });
  // Past d: the end of the merged column's pane.
  assert.deepEqual(at(a, 790), { paneId: left.id, barIndex: null, mergedIndex: 2, next: null, drop: { into: right.id, index: 2 } });
  // Between b's middle and the divider's: the end of the bar's own tabs, not the merged column.
  assert.deepEqual(at(d, 580), { paneId: left.id, barIndex: 2, mergedIndex: null, next: null, drop: { into: left.id, index: 2 } });
  // d over a's left half: before a, in the bar's own pane.
  assert.deepEqual(at(d, 410), { paneId: left.id, barIndex: 0, mergedIndex: null, next: a, drop: { into: left.id, index: 0 } });
  // d over c's left half: a reorder in its own (merged) pane, before c.
  assert.deepEqual(at(d, 615), { paneId: left.id, barIndex: null, mergedIndex: 0, next: c, drop: { into: right.id, index: 0 } });
  // Every merged tab in All tabs (none shown, the divider hidden): the bar's own tabs only.
  for (const slot of bar.querySelectorAll<HTMLElement>("[data-slot=tab][data-merged]")) slot.style.display = "none";
  divider.style.display = "none";
  assert.deepEqual(at(a, 790), { paneId: left.id, barIndex: 2, mergedIndex: null, next: null, drop: { into: left.id, index: 1 } });
});

test("dropTargetAt: no target where a drop would leave the tab where it is; a release there changes nothing", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  splitWorkspaceTab(c, "right");
  moveWorkspaceTab(b, { into: paneOf(c).id });
  // a alone in the first column; b and c in the second.
  assert.deepEqual(columns(), [[[a]], [[c, b]]]);
  const left = paneOf(a);
  const right = paneOf(c);
  const doc = document.implementation.createHTMLDocument("drag");
  const row = doc.createElement("div");
  doc.body.append(row);
  const conversation = boxed(doc.createElement("div"), 0, 0, 400, 800);
  conversation.className = "thread-main-column";
  row.append(conversation);
  for (const [paneId, x] of [[left.id, 400], [right.id, 800]] as const) {
    const column = doc.createElement("div");
    column.setAttribute("data-workspace-shell", "");
    const pane = boxed(doc.createElement("div"), x, 0, 400, 800);
    pane.setAttribute("data-workspace-pane", paneId);
    column.append(pane);
    row.append(column);
  }
  const release = (tabId: TabId, x: number, y: number) => {
    // ShellDrag's release: it moves the tab only onto a target that takes it.
    const target = dropTargetAt(state(), tabId, x, y, doc);
    if (target && !target.refusal) moveWorkspaceTab(tabId, target.drop);
    return target;
  };
  const before = state();
  // a, its pane's only tab: its pane's middle and each edge, and the conversation (it is the first column already).
  for (const [x, y] of [[600, 400], [420, 400], [780, 400], [600, 20], [600, 780], [100, 400]] as const) {
    assert.equal(release(a, x, y), null, `${x},${y}`);
  }
  // b, one of two tabs: its pane's middle only.
  assert.equal(release(b, 1000, 400), null);
  assert.equal(state(), before, "nothing was written");
  assert.equal(dropChangesNothing(state(), a, { split: "conversation" }), true);
  assert.equal(dropChangesNothing(state(), b, { split: "conversation" }), false);
  assert.equal(dropChangesNothing(state(), b, { split: "right", of: right.id }), false);
  assert.equal(dropChangesNothing(state(), b, { into: right.id, index: 1 }), true);
  assert.equal(dropChangesNothing(state(), b, { into: right.id, index: 0 }), false, "a reorder in its own pane");
  assert.equal(dropChangesNothing(state(), a, { into: right.id }), false);

  // Other places still take them: b to the conversation, a new first column; a into the second pane.
  assert.deepEqual(dropTargetAt(state(), b, 100, 400, doc)?.drop, { split: "conversation" });
  assert.deepEqual(dropTargetAt(state(), b, 1180, 400, doc)?.drop, { split: "right", of: right.id });
  assert.deepEqual(dropTargetAt(state(), a, 1000, 400, doc)?.drop, { into: right.id });

  // Stacked under another pane in the first column, a alone in its pane still moves to a new first column.
  moveWorkspaceTab(c, { split: "top", of: left.id });
  assert.deepEqual(columns(), [[[c], [a]], [[b]]]);
  assert.equal(dropChangesNothing(state(), a, { split: "conversation" }), false);
});

test("foldedPanes: a column too short for every pane's 200px folds the panes used longest ago, never the last used", () => {
  const bar = 44;
  // Two panes need 200 + 200 + a 1px seam.
  assert.deepEqual(foldedPanes(["p1", "p2"], 401, ["p1", "p2"], bar), []);
  assert.deepEqual(foldedPanes(["p1", "p2"], 400, ["p1", "p2"], bar), ["p1"]);
  assert.deepEqual(foldedPanes(["p1", "p2"], 400, ["p2", "p1"], bar), ["p2"]);
  // Three panes: one folded is enough at 445 (200 + 200 + 44 + 2 seams = 446 > 445: two fold).
  assert.deepEqual(foldedPanes(["p1", "p2", "p3"], 446, ["p3", "p1", "p2"], bar), ["p3"]);
  assert.deepEqual(foldedPanes(["p1", "p2", "p3"], 445, ["p3", "p1", "p2"], bar), ["p3", "p1"]);
  // Never used counts as older than used; of two never used, the lower folds first.
  assert.deepEqual(foldedPanes(["p1", "p2", "p3"], 445, ["p1"], bar), ["p3", "p2"]);
  // Unmeasured, or a single pane: none.
  assert.deepEqual(foldedPanes(["p1", "p2"], 0, [], bar), []);
  assert.deepEqual(foldedPanes(["p1"], 100, [], bar), []);
});
