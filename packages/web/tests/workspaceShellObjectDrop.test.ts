// An object dragged from a message into the workspace tabs shell's panes (#proj-workspace:#486; raft-design
// tabs-and-panes.md, Dragging and Opening an object), driven at the store-level drop handler the drag calls
// (dropWorkspaceObject) and through dropTargetAt with laid-out boxes (jsdom has no layout: the boxes are given):
// - a new object: each place a tab takes (a bar's line, a pane's middle, each edge, the conversation, with no pane
//   yet too), in front, its pane focused;
// - an object already open: the drop goes to its tab (one tab per object), which takes the ref and the located
//   highlight and moves as a dragged tab would; where that would leave it where it is, it is brought to the front;
// - the refused places (a fifth column; while maximized, anything but the maximized pane);
// - what a press may pick up: only what a plain click would open as a tab here.
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

import type { PaneObjectRef } from "../src/workspace/openObject";
import type { TabId } from "../src/workspace/tabId";
import { registerTabModule, tabKeyOf } from "../src/workspace/tabModule";
import type { TabKey, TabModule } from "../src/workspace/tabModule";
import { draggedObjectTabKey } from "../src/workspace/shell/routeOpen";
import { messageObjectSourceAt } from "../src/workspace/shell/messageObjectSource";
import { dropTargetAt } from "../src/workspace/shell/shellDropTarget";
import {
  columnsOf,
  dropWorkspaceObject,
  frontWorkspaceTab,
  newTabDropRefusal,
  openWorkspaceTab,
  resetWorkspaceTabsForTests,
  setWorkspaceAnchor,
  setWorkspacePaneMaximized,
  setWorkspaceTabsScope,
  splitWorkspaceTab,
  useWorkspaceTabsStore,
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
const placement = vi.hoisted(() => ({ artifact: null as { at: "elsewhere" } | null }));

function fakeModule(): TabModule<"artifact"> {
  return {
    key: (ref) => ref.artifactId,
    useLabel: () => ({ source: "object", icon: null, title: "t" }),
    useAvailability: () => ({ state: "ready" }),
    placeOpen: () => placement.artifact,
    Content: () => null,
  };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
  cleanups.push(registerTabModule("artifact", fakeModule()));
  resetWorkspaceTabsForTests();
  setWorkspaceTabsScope(USER, SERVER);
  setWorkspaceAnchor(CHANNEL);
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  placement.artifact = null;
  resetWorkspaceTabsForTests();
  vi.unstubAllGlobals();
});

const artifact = (id: string, extra: Partial<Extract<PaneObjectRef, { kind: "artifact" }>> = {}): PaneObjectRef => ({ kind: "artifact", artifactId: id, ...extra });
const keyOf = (id: string) => tabKeyOf(artifact(id)) as TabKey;
const open = (id: string) => openWorkspaceTab(CHANNEL, "side", artifact(id), keyOf(id)).tabId;
const drop = (id: string, at: Parameters<typeof dropWorkspaceObject>[2], extra: Partial<Extract<PaneObjectRef, { kind: "artifact" }>> = {}) => dropWorkspaceObject(artifact(id, extra), keyOf(id), at);
const state = () => useWorkspaceTabsStore.getState();
const entry = () => state().anchors[CHANNEL]!;
const columns = () => columnsOf(entry().panes).map((column) => column.panes.map((pane) => pane.tabIds));
const paneOf = (tabId: TabId) => entry().panes.find((pane) => pane.tabIds.includes(tabId))!;
const tabCount = () => Object.keys(state().tabs).length;

test("a new object: a bar's line takes it at that index, a pane's middle at its end, in front, the pane focused", () => {
  const a = open("a1");
  const b = open("a2");
  const pane = paneOf(a).id;
  const atLine = drop("n1", { into: pane, index: 1 })!;
  assert.deepEqual(paneOf(a).tabIds, [a, atLine, b]);
  assert.equal(paneOf(a).front, atLine);
  assert.equal(entry().focusedPane, pane);
  assert.equal(state().tabs[atLine]!.openSeq, 1);
  assert.deepEqual(state().tabs[atLine]!.ref, artifact("n1"));

  const atEnd = drop("n2", { into: pane })!;
  assert.deepEqual(paneOf(a).tabIds, [a, atLine, b, atEnd]);
  assert.equal(paneOf(a).front, atEnd);
});

test("a new object: each edge of a pane splits that side, and the conversation makes a new first column", () => {
  const a = open("a1");
  const pane = paneOf(a).id;
  const right = drop("r", { split: "right", of: pane })!;
  assert.deepEqual(columns(), [[[a]], [[right]]]);
  assert.equal(entry().focusedPane, paneOf(right).id);
  const left = drop("l", { split: "left", of: pane })!;
  assert.deepEqual(columns(), [[[left]], [[a]], [[right]]]);
  const below = drop("b", { split: "bottom", of: pane })!;
  const above = drop("t", { split: "top", of: pane })!;
  assert.deepEqual(columns(), [[[left]], [[above], [a], [below]], [[right]]]);
  const first = drop("c", { split: "conversation" })!;
  assert.deepEqual(columns(), [[[first]], [[left]], [[above], [a], [below]], [[right]]]);
});

test("a new object with no pane yet: the conversation takes it as the first column; no pane to go into", () => {
  assert.equal(state().anchors[CHANNEL], undefined);
  assert.equal(newTabDropRefusal(state(), CHANNEL, { into: "nowhere" }), "alone");
  const tab = drop("n1", { split: "conversation" })!;
  assert.deepEqual(columns(), [[[tab]]]);
  assert.equal(entry().focusedPane, paneOf(tab).id);
});

test("an object already open goes to its tab: never a second tab; it takes the ref and the located highlight, and moves as a dragged tab", () => {
  const a = open("a1");
  const b = open("a2");
  const c = open("a3");
  splitWorkspaceTab(c, "right");
  const left = paneOf(a).id;
  const right = paneOf(c).id;
  const count = tabCount();

  // Another pane's middle: moved there, at its end, in front; the same TabId.
  assert.equal(drop("a1", { into: right }, { commentId: "c-1" }), a);
  assert.equal(tabCount(), count);
  assert.deepEqual(columns(), [[[b]], [[c, a]]]);
  assert.equal(paneOf(a).front, a);
  assert.equal(entry().focusedPane, right);
  assert.equal(state().tabs[a]!.openSeq, 2);
  assert.deepEqual(state().tabs[a]!.ref, artifact("a1", { commentId: "c-1" }));

  // Its own bar's line: a reorder.
  assert.equal(drop("a1", { into: right, index: 0 }), a);
  assert.deepEqual(paneOf(a).tabIds, [a, c]);

  // An edge: split off.
  assert.equal(drop("a1", { split: "bottom", of: right }), a);
  assert.deepEqual(columns(), [[[b]], [[c], [a]]]);
  assert.equal(tabCount(), count);
  assert.equal(left, paneOf(b).id);
});

test("an object already open, dropped where its tab would stay: brought to the front where it is", () => {
  const a = open("a1");
  const b = open("a2");
  const pane = paneOf(a).id;
  frontWorkspaceTab(b);
  // Its own pane's middle (the drop dropTargetAt gives there: its own place).
  assert.equal(drop("a1", { into: pane, index: 0 }), a);
  assert.deepEqual(paneOf(a).tabIds, [a, b]);
  assert.equal(paneOf(a).front, a);
  assert.equal(entry().focusedPane, pane);
  assert.equal(state().tabs[a]!.openSeq, 2);

  // As its pane's only tab: its own pane's edge, and the conversation from the first column.
  const c = open("a3");
  splitWorkspaceTab(c, "right");
  const own = paneOf(c).id;
  assert.equal(drop("a3", { split: "right", of: own }), c);
  assert.deepEqual(columns(), [[[a, b]], [[c]]]);
  assert.equal(paneOf(c).front, c);
  // a joins c: the first column's only pane holds b alone; the conversation would make that same first column.
  drop("a1", { into: own });
  const before = columns();
  assert.deepEqual(before, [[[b]], [[c, a]]]);
  assert.equal(drop("a2", { split: "conversation" }), b);
  assert.deepEqual(columns(), before);
  assert.equal(state().tabs[b]!.openSeq, 2);
});

test("refused: a fifth column for a new object; while maximized, anything but the maximized pane", () => {
  const tabs = ["a1", "a2", "a3", "a4"].map(open);
  for (const tabId of tabs.slice(1)) splitWorkspaceTab(tabId, "right");
  assert.equal(columns().length, 4);
  const first = paneOf(tabs[0]!).id;
  const before = JSON.stringify(entry().panes);
  assert.equal(newTabDropRefusal(state(), CHANNEL, { split: "right", of: first }), "columns");
  assert.equal(drop("n1", { split: "right", of: first }), null);
  assert.equal(drop("n1", { split: "conversation" }), null);
  assert.equal(JSON.stringify(entry().panes), before);
  assert.equal(Object.values(state().tabs).some((tab) => tab.key === keyOf("n1")), false);
  // Top and bottom stay in the column: taken.
  assert.notEqual(drop("n1", { split: "bottom", of: first }), null);

  setWorkspacePaneMaximized(CHANNEL, first);
  const other = paneOf(tabs[1]!).id;
  assert.equal(newTabDropRefusal(state(), CHANNEL, { into: other }), "maximized");
  assert.equal(drop("n2", { into: other }), null);
  assert.equal(drop("n2", { split: "bottom", of: first }), null);
  // An object already open in a hidden pane: refused there too.
  assert.equal(drop("a2", { into: paneOf(tabs[2]!).id }), null);
  assert.equal(state().tabs[tabs[1]!]!.openSeq, 1, "a refused drop leaves the open tab as it was");
  // The maximized pane itself takes it.
  const into = drop("n2", { into: first })!;
  assert.equal(paneOf(into).id, first);
});

test("an object already open in a pane hidden by a maximized one: where its tab would stay is refused, not fronted unseen", () => {
  const a = open("a1");
  const b = open("a2");
  splitWorkspaceTab(b, "right");
  assert.deepEqual(columns(), [[[a]], [[b]]]);
  setWorkspacePaneMaximized(CHANNEL, paneOf(b).id);
  // a is the first column's only tab: the conversation would leave it where it is, in a pane not on screen.
  const doc = document.implementation.createHTMLDocument("drag");
  const row = doc.createElement("div");
  row.setAttribute("data-testid", "thread-layout-container");
  const conversation = boxed(doc.createElement("div"), 0, 0, 400, 800);
  conversation.className = "thread-main-column";
  row.append(conversation);
  doc.body.append(row);
  assert.equal(dropTargetAt(state(), { existing: a }, 100, 400, doc)?.refusal, "maximized");
  assert.equal(drop("a1", { split: "conversation" }), null);
  assert.equal(state().tabs[a]!.openSeq, 1);
  assert.equal(entry().maximized, paneOf(b).id);
});

function boxed<T extends HTMLElement>(element: T, left: number, top: number, width: number, height: number): T {
  element.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  return element;
}

test("dropTargetAt for an object: a new one by the tab's places and refusals; one already open by its tab's, with its own place shading its pane", () => {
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
  const fresh = { existing: null };

  // A new object: the line between a and b, a pane's middle, an edge, the conversation.
  assert.deepEqual(dropTargetAt(state(), fresh, 470, 20, doc)?.drop, { into: left.id, index: 1 });
  assert.deepEqual(dropTargetAt(state(), fresh, 1000, 400, doc)?.drop, { into: right.id });
  assert.deepEqual(dropTargetAt(state(), fresh, 1180, 400, doc)?.drop, { split: "right", of: right.id });
  assert.equal(dropTargetAt(state(), fresh, 1180, 400, doc)?.refusal, null);
  const onConversation = dropTargetAt(state(), fresh, 100, 400, doc);
  assert.equal(onConversation?.kind === "zone" ? onConversation.conversation : null, true);
  assert.equal(dropTargetAt(state(), fresh, 2000, 400, doc), null);

  // One already open (c, the right pane's only tab): another pane's middle moves it; its own pane's middle and edge,
  // where a dragged tab shows nothing, shade its own pane (it will be fronted there).
  const open1 = { existing: c };
  assert.deepEqual(dropTargetAt(state(), open1, 600, 400, doc)?.drop, { into: left.id });
  const own = dropTargetAt(state(), open1, 1000, 400, doc);
  assert.equal(own?.kind === "zone" ? own.zone : null, "center");
  assert.deepEqual(own?.drop, { into: right.id, index: 0 });
  assert.equal(own?.refusal, null);
  assert.deepEqual(dropTargetAt(state(), open1, 1180, 400, doc)?.drop, { into: right.id, index: 0 });
  // Its pane's other tab's bar slot excluded from the line, as for a dragged tab: b's bar, after b.
  assert.deepEqual(dropTargetAt(state(), { existing: b }, 560, 20, doc)?.drop, { into: left.id, index: 1 });

  // Maximized: a new object over another pane is refused (the hint), over the maximized pane taken.
  setWorkspacePaneMaximized(CHANNEL, left.id);
  assert.equal(dropTargetAt(state(), fresh, 1000, 400, doc)?.refusal, "maximized");
  assert.equal(dropTargetAt(state(), fresh, 600, 400, doc)?.refusal, null);
  assert.equal(dropTargetAt(state(), fresh, 100, 400, doc)?.refusal, "maximized");
});

test("a marked link to Raft's own address is never a page: an Artifact's page is that Artifact, any other isn't picked up (#proj-workspace:#493 A1)", () => {
  const message = document.createElement("div");
  message.setAttribute("data-message-id", "m1");
  const link = (href: string) => {
    const anchor = document.createElement("a");
    anchor.setAttribute("data-web-link", "");
    anchor.href = href;
    anchor.textContent = href;
    message.append(anchor);
    return anchor;
  };
  document.body.append(message);
  try {
    const artifactLink = messageObjectSourceAt(link("https://app.raft.build/artifacts/APPsrGRy4Pmoz3D6n7xmaw/v/1"));
    assert.equal(artifactLink?.source.ref.kind, "artifact");
    assert.equal(messageObjectSourceAt(link("https://app.raft.build/s/raft/channel/0b7c5e8e-0000-4000-8000-000000000000")), null);
    assert.equal(messageObjectSourceAt(link("https://example.com/wiki"))?.source.ref.kind, "page");
  } finally {
    message.remove();
  }
});

test("what a press may pick up: only what a plain click from a conversation would open as a tab here", () => {
  assert.equal(draggedObjectTabKey(artifact("a1")), keyOf("a1"));
  // Its module says it opens elsewhere (an App on the web opens in a new browser tab): not picked up.
  placement.artifact = { at: "elsewhere" };
  assert.equal(draggedObjectTabKey(artifact("a1")), null);
  // A kind with no module (a file, today): not picked up.
  assert.equal(draggedObjectTabKey({ kind: "file", fileId: "f1", file: { filename: "x.txt", mimeType: "text/plain", sizeBytes: 1 } }), null);
});
