// The workspace tabs shell's state and router (workspace/shell/tabsStore.ts,
// routeOpen.ts, anchorKey.ts; #proj-workspace:#479 PR 1): one tab per object
// per anchor, the side pane, the tab menu's closes, Reopen closed tab, and
// what is kept on this device (refs, order, front; TabIds survive, openSeq
// and where an open landed don't; no Pin, #proj-workspace:#489). openObject asks the
// shell's router whenever one is registered.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { parseArtifactId } from "@botiverse/raft-shared";


import { openObject, registerLegacyOpener, registerShellRouter } from "../src/workspace/openObject";
import type { OpenOptions, PaneObjectRef } from "../src/workspace/openObject";
import { asTabId } from "../src/workspace/tabId";
import type { TabId } from "../src/workspace/tabId";
import { registerTabModule, tabKeyOf } from "../src/workspace/tabModule";
import type { TabKey, TabModule, TabPlacement } from "../src/workspace/tabModule";
import { anchorKeyOf } from "../src/workspace/shell/anchorKey";
import { raftOwnPageOf } from "../src/workspace/shell/raftPageRef";
import { routeOpen } from "../src/workspace/shell/routeOpen";
import { addWorkspaceNewTab } from "../src/workspace/shell/newTabStore";
import {
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  closeWorkspaceTabsToRight,
  focusWorkspacePane,
  openWorkspaceTab,
  publishWorkspaceTab,
  reopenClosedWorkspaceTab,
  resetWorkspaceTabsForTests,
  setWorkspaceAnchor,
  setWorkspaceTabsScope,
  useWorkspaceTabsStore,
  WORKSPACE_TABS_MAX_ANCHORS,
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
const placement = vi.hoisted(() => ({ artifact: null as TabPlacement | null }));

function fakeModule<K extends "artifact" | "task">(key: (ref: Extract<PaneObjectRef, { kind: K }>) => string, place?: () => TabPlacement | null): TabModule<K> {
  return {
    key,
    useLabel: () => ({ source: "object", icon: null, title: "t" }),
    useAvailability: () => ({ state: "ready" }),
    placeOpen: place,
    Content: () => null,
  };
}

const cleanups: Array<() => void> = [];
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  cleanups.push(registerTabModule("artifact", fakeModule<"artifact">((ref) => ref.artifactId, () => placement.artifact)));
  cleanups.push(registerTabModule("task", fakeModule<"task">((ref) => ref.taskId)));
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
const task = (id: string): PaneObjectRef => ({ kind: "task", taskId: id, channelId: "ch-1" });
const keyOf = (ref: PaneObjectRef) => tabKeyOf(ref) as TabKey;
const open = (ref: PaneObjectRef, background = false) => openWorkspaceTab(CHANNEL, "side", ref, keyOf(ref), background).tabId;
const state = () => useWorkspaceTabsStore.getState();
const panes = (anchor = CHANNEL) => state().anchors[anchor]?.panes ?? [];
const fromConversation: OpenOptions = { from: "conversation" };

test("anchorKeyOf: a channel, DM, App, agent, person or computer by its id (a thread's address too), other routes by their first segment", () => {
  assert.equal(anchorKeyOf("/s/acme/channel/ch-1"), "channel:ch-1");
  assert.equal(anchorKeyOf("/s/acme/channel/ch-1/thread/m-9"), "channel:ch-1");
  assert.equal(anchorKeyOf("/s/acme/dm/dm-2"), "dm:dm-2");
  assert.equal(anchorKeyOf("/s/acme/app/calendar"), "app:calendar");
  assert.equal(anchorKeyOf("/s/acme/tasks"), "tasks");
  assert.equal(anchorKeyOf("/s/acme/agent/ag-1"), "agent:ag-1");
  assert.equal(anchorKeyOf("/s/acme/human/u-2/profile"), "human:u-2");
  assert.equal(anchorKeyOf("/s/acme/computer/c-3"), "computer:c-3");
  assert.equal(anchorKeyOf("/s/acme/machine/c-3"), "computer:c-3");
  assert.equal(anchorKeyOf("/s/acme"), "home");
  assert.equal(anchorKeyOf("/settings"), null);
});

test("an open adds a tab in front of the side pane; the same object again bumps openSeq, takes the new ref and fronts it, with no second tab", () => {
  const first = open(artifact("a1"));
  const second = open(task("t1"));
  assert.equal(panes().length, 1);
  assert.equal(panes()[0]!.side, true);
  assert.deepEqual(panes()[0]!.tabIds, [first, second]);
  assert.equal(panes()[0]!.front, second);
  assert.equal(state().tabs[first]!.openSeq, 1);

  const again = open(artifact("a1", { commentId: "c-1" }));
  assert.equal(again, first);
  assert.deepEqual(panes()[0]!.tabIds, [first, second]);
  assert.equal(panes()[0]!.front, first);
  assert.equal(state().tabs[first]!.openSeq, 2);
  assert.deepEqual(state().tabs[first]!.ref, artifact("a1", { commentId: "c-1" }));
});

test("a background open adds the tab behind the front one", () => {
  const front = open(artifact("a1"));
  const behind = open(artifact("a2"), true);
  assert.deepEqual(panes()[0]!.tabIds, [front, behind]);
  assert.equal(panes()[0]!.front, front);
});

test("a background open of an object already open takes the new ref and bumps openSeq, but leaves the front tab in front", () => {
  const a = open(artifact("a1"));
  const b = open(artifact("a2"));
  open(artifact("a1", { commentId: "c-2" }), true);
  assert.equal(panes()[0]!.front, b);
  assert.equal(state().tabs[a]!.openSeq, 2);
  assert.deepEqual(state().tabs[a]!.ref, artifact("a1", { commentId: "c-2" }));
});

test("each anchor has its own tabs: one object can be open beside two channels", () => {
  const here = open(artifact("a1"));
  const there = openWorkspaceTab("channel:ch-2", "side", artifact("a1"), keyOf(artifact("a1"))).tabId;
  assert.notEqual(here, there);
  assert.equal(panes("channel:ch-2")[0]!.front, there);
});

test("closing the front tab fronts its right neighbour, else its left; the last tab takes its pane with it", () => {
  const a = open(artifact("a1"));
  const b = open(artifact("a2"));
  const c = open(artifact("a3"));
  setWorkspaceTabFront(b);
  closeWorkspaceTab(b);
  assert.deepEqual(panes()[0]!.tabIds, [a, c]);
  assert.equal(panes()[0]!.front, c);
  closeWorkspaceTab(c);
  assert.equal(panes()[0]!.front, a);
  closeWorkspaceTab(a);
  assert.equal(panes().length, 0);
  assert.equal(state().tabs[a], undefined);
});

function setWorkspaceTabFront(tabId: TabId) {
  const pane = panes()[0]!;
  useWorkspaceTabsStore.setState({ anchors: { ...state().anchors, [CHANNEL]: { ...state().anchors[CHANNEL]!, panes: [{ ...pane, front: tabId }] } } });
}

test("Close to the right closes every tab after this one, and Close others every other tab: no tab is kept back (no Pin, #489)", () => {
  const a = open(artifact("a1"));
  const b = open(artifact("a2"));
  const c = open(artifact("a3"));
  const d = open(artifact("a4"));
  closeWorkspaceTabsToRight(b);
  assert.deepEqual(panes()[0]!.tabIds, [a, b]);
  assert.equal(state().tabs[c], undefined);
  assert.equal(state().tabs[d], undefined);
  closeOtherWorkspaceTabs(b);
  assert.deepEqual(panes()[0]!.tabIds, [b]);
  assert.equal(state().tabs[a], undefined);
  assert.deepEqual(state().anchors[CHANNEL]!.closed.map((each) => each.tabId), [c, d, a]);
});

test("Reopen closed tab brings back the last closed tab at its place, under its own TabId", () => {
  const a = open(artifact("a1"));
  const b = open(artifact("a2"));
  const c = open(artifact("a3"));
  closeWorkspaceTab(b);
  const reopened = reopenClosedWorkspaceTab(CHANNEL)!;
  assert.equal(reopened, b);
  assert.deepEqual(state().tabs[reopened]!.ref, artifact("a2"));
  assert.deepEqual(panes()[0]!.tabIds, [a, reopened, c]);
  assert.equal(panes()[0]!.front, reopened);
  assert.equal(reopenClosedWorkspaceTab(CHANNEL), null);
});

test("Reopen closed tab of an object open again since brings that tab to the front as it is", () => {
  const a = open(artifact("a1"));
  open(artifact("a2"));
  closeWorkspaceTab(a);
  const again = open(artifact("a1", { commentId: "c-9" }));
  open(artifact("a3"));
  assert.equal(reopenClosedWorkspaceTab(CHANNEL), again);
  assert.equal(panes()[0]!.front, again);
  assert.deepEqual(state().tabs[again]!.ref, artifact("a1", { commentId: "c-9" }));
  assert.equal(state().tabs[again]!.openSeq, 1);
});

test("a scope that goes and comes back keeps the route's anchor: its tabs show again without a navigation", () => {
  const a = open(artifact("a1"));
  setWorkspaceTabsScope(null, null);
  assert.equal(state().anchor, CHANNEL);
  assert.deepEqual(state().tabs, {});
  setWorkspaceTabsScope(USER, SERVER);
  assert.equal(state().anchor, CHANNEL);
  assert.equal(state().mounted[CHANNEL], true);
  assert.deepEqual(panes()[0]!.tabIds, [a]);
  assert.equal(routeOpen(artifact("a2"), fromConversation), true);
});

test("kept per person and server: refs, order and front come back with the same TabIds; openSeq starts again at 1", () => {
  const a = open(artifact("a1"));
  const b = open(task("t1"));
  open(artifact("a1"));
  assert.equal(state().tabs[a]!.openSeq, 2);
  const key = workspaceTabsStorageKey(USER, SERVER)!;
  const stored = JSON.parse(storage.getItem(key)!);
  assert.equal(stored.v, 0);
  assert.equal(JSON.stringify(stored).includes("openSeq"), false);
  assert.equal(JSON.stringify(stored).includes("pinned"), false);

  setWorkspaceTabsScope(USER, "server-2");
  assert.deepEqual(state().anchors, {});
  setWorkspaceTabsScope(USER, SERVER);
  assert.deepEqual(panes()[0]!.tabIds, [a, b]);
  assert.equal(panes()[0]!.front, a);
  assert.equal(state().tabs[a]!.openSeq, 1);
  assert.deepEqual(state().tabs[b]!.ref, task("t1"));
  assert.equal(state().tabs[a]!.key, keyOf(artifact("a1")));
});

test("where an open landed in the object isn't kept: a restored tab opens on the object, not on that message or comment again", () => {
  open(artifact("a1", { commentId: "c-1", openComments: true, version: 3 }));
  open({ kind: "task", taskId: "t1", channelId: "ch-1", focusedMessageId: "m-1" });
  // Check the stored refs' fields, not the JSON text: the stored TabIds are UUIDs, and a
  // substring like "c-1" turns up in one now and then ("…c-1…" across two groups).
  const stored = JSON.parse(storage.getItem(workspaceTabsStorageKey(USER, SERVER)!)!) as {
    anchors: Record<string, { panes: { tabs: { ref: Record<string, unknown> }[] }[] }>;
  };
  const storedRefs = Object.values(stored.anchors).flatMap((anchor) =>
    anchor.panes.flatMap((pane) => pane.tabs.map((tab) => tab.ref)),
  );
  assert.equal(storedRefs.length, 2);
  for (const ref of storedRefs) {
    assert.equal("commentId" in ref, false);
    assert.equal("openComments" in ref, false);
    assert.equal("focusedMessageId" in ref, false);
  }
  setWorkspaceTabsScope(USER, "other");
  setWorkspaceTabsScope(USER, SERVER);
  const refs = Object.values(state().tabs).map((tab) => tab.ref);
  assert.deepEqual(refs, [artifact("a1", { version: 3 }), task("t1")]);
});

test("stored data that doesn't read back is left out: another version, a kind with no module, a malformed id", () => {
  const key = workspaceTabsStorageKey(USER, SERVER)!;
  storage.setItem(key, JSON.stringify({ v: 0, anchors: { [CHANNEL]: { at: 1, panes: [{ id: "p1", side: true, front: "t-1", tabs: [
    { id: "t-1", ref: { kind: "file", fileId: "f" } },
    { id: "not an id", ref: artifact("a1") },
    { id: "t-2", ref: artifact("a2") },
    { id: "t-3", ref: artifact("a2") },
  ] }] } } }));
  setWorkspaceTabsScope(USER, "other");
  setWorkspaceTabsScope(USER, SERVER);
  assert.deepEqual(panes()[0]!.tabIds, ["t-2"]);
  assert.equal(panes()[0]!.front, "t-2");

  storage.setItem(key, JSON.stringify({ v: 1, anchors: {} }));
  setWorkspaceTabsScope(USER, "other");
  setWorkspaceTabsScope(USER, SERVER);
  assert.deepEqual(state().anchors, {});
});

test("a tab kept as pinned by a build that had Pin reads back as a normal tab at its stored place, and is written back without it (#489)", () => {
  const key = workspaceTabsStorageKey(USER, SERVER)!;
  storage.setItem(key, JSON.stringify({ v: 0, anchors: { [CHANNEL]: { at: 1, panes: [{ id: "p1", side: true, front: "t-2", tabs: [
    { id: "t-1", ref: artifact("a1") },
    { id: "t-2", ref: artifact("a2"), pinned: true },
    { id: "t-3", ref: artifact("a3") },
  ] }] } } }));
  setWorkspaceTabsScope(USER, "other");
  setWorkspaceTabsScope(USER, SERVER);
  assert.deepEqual(panes()[0]!.tabIds, ["t-1", "t-2", "t-3"]);
  assert.equal(panes()[0]!.front, "t-2");
  assert.equal("pinned" in state().tabs[asTabId("t-2")]!, false);

  // Treated as any tab: Close others closes it, and what is written keeps the version and drops `pinned`.
  closeOtherWorkspaceTabs(asTabId("t-3"));
  assert.deepEqual(panes()[0]!.tabIds, ["t-3"]);
  const stored = JSON.parse(storage.getItem(key)!);
  assert.equal(stored.v, 0);
  assert.equal(JSON.stringify(stored).includes("pinned"), false);
});

test("at most WORKSPACE_TABS_MAX_ANCHORS anchors are kept, the least recently written dropped first", () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now++);
  for (let index = 0; index <= WORKSPACE_TABS_MAX_ANCHORS; index += 1) {
    openWorkspaceTab(`channel:c${index}`, "side", artifact("a1"), keyOf(artifact("a1")));
  }
  const stored = JSON.parse(storage.getItem(workspaceTabsStorageKey(USER, SERVER)!)!);
  assert.equal(Object.keys(stored.anchors).length, WORKSPACE_TABS_MAX_ANCHORS);
  assert.equal("channel:c0" in stored.anchors, false);
});

test("routeOpen leaves to the legacy opener: a kind with no module, an open from a list, a module placing it in main or elsewhere, no anchor", () => {
  assert.equal(routeOpen({ kind: "file", fileId: "f", file: { filename: "a", mimeType: "text/plain", sizeBytes: 1 } }, fromConversation), "legacy");
  assert.equal(routeOpen(artifact("a1"), { from: "list", list: "activity" }), "legacy");
  placement.artifact = { at: "main" };
  assert.equal(routeOpen(artifact("a1"), fromConversation), "legacy");
  placement.artifact = { at: "elsewhere" };
  assert.equal(routeOpen(artifact("a1"), fromConversation), "legacy");
  placement.artifact = null;
  setWorkspaceAnchor(null);
  assert.equal(routeOpen(artifact("a1"), fromConversation), "legacy");
  assert.deepEqual(state().anchors, {});
});

test("routeOpen leaves to the legacy opener: an open from the address, a click or key with a modifier, a right-button press, an open from an object window", () => {
  const modified = (key: "metaKey" | "ctrlKey" | "shiftKey" | "altKey") => ({ button: 0, [key]: true, preventDefault() {} }) as unknown as MouseEvent;
  assert.equal(routeOpen(artifact("a1"), { from: "url" }), "legacy");
  for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
    assert.equal(routeOpen(artifact("a1"), { from: "conversation", trigger: modified(key) }), "legacy");
  }
  // A right-button auxclick (Chromium fires one) is no open of the shell's.
  assert.equal(routeOpen(artifact("a1"), { from: "conversation", trigger: { button: 2, preventDefault() {} } as unknown as MouseEvent }), "legacy");
  const otherWindow = { nodeType: 1, ownerDocument: {}, closest: () => null } as unknown as HTMLElement;
  vi.stubGlobal("document", {});
  assert.equal(routeOpen(artifact("a1"), { from: "conversation", triggerEl: otherWindow }), "legacy");
  assert.deepEqual(state().anchors, {});
});

test("routeOpen opens a tab: in the side pane from a panel or the side column, in the pane it came from, else the focused pane", () => {
  placement.artifact = { at: "tab" };
  assert.equal(routeOpen(artifact("a1"), fromConversation), true);
  const side = panes()[0]!;
  // A second pane, as a split will make (PR 2).
  const other = { id: "p-2", side: false, tabIds: [] as TabId[], front: null };
  useWorkspaceTabsStore.setState({ anchors: { [CHANNEL]: { ...state().anchors[CHANNEL]!, panes: [side, other] } } });

  const inPane = (paneId: string | null, sideSlot = false) => ({
    nodeType: 1,
    closest: (selector: string) => {
      if (selector.includes("channel-side-slot")) return sideSlot ? {} : null;
      return paneId ? { getAttribute: () => paneId } : null;
    },
  }) as unknown as HTMLElement;

  assert.equal(routeOpen(artifact("a2"), { from: "conversation", triggerEl: inPane("p-2") }), true);
  assert.equal(panes()[1]!.tabIds.length, 1);
  focusWorkspacePane(CHANNEL, "p-2");
  assert.equal(routeOpen(artifact("a3"), { from: "panel" }), true);
  assert.equal(routeOpen(artifact("a4"), { from: "conversation", triggerEl: inPane(null, true) }), true);
  assert.equal(panes()[0]!.tabIds.length, 3);
  assert.equal(routeOpen(artifact("a5"), fromConversation), true);
  assert.equal(panes()[1]!.tabIds.length, 2);
  placement.artifact = { at: "tab", pane: "side" };
  assert.equal(routeOpen(artifact("a6"), fromConversation), true);
  assert.equal(panes()[0]!.tabIds.length, 4);
});

test("routeOpen: a page at Raft's own address is never a web tab (#proj-workspace:#493 A1)", () => {
  // A content link (a bare URL in a message): `data-web-link`.
  const link = (content: boolean) => ({ nodeType: 1, tagName: "A", closest: () => null, hasAttribute: (name: string) => content && name === "data-web-link" }) as unknown as HTMLElement;
  const shortId = "APPsrGRy4Pmoz3D6n7xmaw";
  // An Artifact's address, from a content link: that Artifact's tab (a deleted one shows the tab's not-found state).
  assert.equal(routeOpen({ kind: "page", url: `https://app.raft.build/artifacts/${shortId}/v/1` }, { from: "conversation", triggerEl: link(true) }), true);
  const tabs = Object.values(state().tabs);
  assert.equal(tabs.length, 1);
  assert.deepEqual(tabs[0]!.ref, { kind: "artifact", artifactId: parseArtifactId(shortId), version: 1 });
  // The Artifact's other addresses: the server's path and the redirect host, the same tab.
  assert.equal(routeOpen({ kind: "page", url: `https://app.raft.build/s/raft/artifacts/${shortId}` }, { from: "conversation", triggerEl: link(true) }), true);
  assert.equal(routeOpen({ kind: "page", url: `https://artifacts.raft.build/${shortId}` }, { from: "conversation", triggerEl: link(true) }), true);
  assert.equal(Object.keys(state().tabs).length, 1);
  // A link that is its own, not a content link, and a page's Open in browser: a new browser page.
  assert.equal(routeOpen({ kind: "page", url: `https://app.raft.build/artifacts/${shortId}` }, { from: "conversation", triggerEl: link(false) }), "legacy");
  assert.equal(routeOpen({ kind: "page", url: `https://app.raft.build/artifacts/${shortId}` }, { from: "page", openerTab: null, pageAction: "openInBrowser" }), "legacy");
  // Any other Raft address (an Artifact's file or raw page too): its legacy opener, never a tab.
  assert.equal(routeOpen({ kind: "page", url: "https://app.raft.build/s/raft/channel/0b7c5e8e-0000-4000-8000-000000000000" }, { from: "conversation", triggerEl: link(true) }), "legacy");
  assert.equal(routeOpen({ kind: "page", url: `https://app.raft.build/artifacts/${shortId}/v/1/raw` }, { from: "conversation", triggerEl: link(true) }), "legacy");
  assert.equal(Object.keys(state().tabs).length, 1);
  // A bare id with no address around it is not a page at Raft's address (and doesn't throw).
  assert.equal(raftOwnPageOf({ kind: "page", url: shortId }), null);
});

test("routeOpen: a Raft address typed into a New tab opens a new browser page, the New tab kept; an Artifact's page becomes its tab (#proj-workspace:#493 A1)", () => {
  withNewTabModule();
  const opened = vi.fn();
  vi.stubGlobal("window", { open: opened, location: { hostname: "localhost", origin: "http://localhost" } });
  const newTab = addWorkspaceNewTab(CHANNEL, "side")!;
  const url = "https://app.raft.build/s/raft/channel/0b7c5e8e-0000-4000-8000-000000000000";
  assert.equal(routeOpen({ kind: "page", url }, fromNewTab(newTab)), true);
  assert.deepEqual(opened.mock.calls, [[url, "_blank", "noopener,noreferrer"]]);
  assert.equal(state().tabs[newTab]?.kind, "newTab");
  assert.equal(routeOpen({ kind: "page", url: "https://app.raft.build/artifacts/APPsrGRy4Pmoz3D6n7xmaw" }, fromNewTab(newTab)), true);
  assert.equal(state().tabs[newTab], undefined);
  assert.deepEqual(Object.values(state().tabs).map((tab) => tab.ref.kind), ["artifact"]);
});

test("routeOpen: a middle click opens behind the front tab", () => {
  routeOpen(artifact("a1"), fromConversation);
  const front = panes()[0]!.front;
  routeOpen(artifact("a2"), { from: "conversation", trigger: { button: 1, preventDefault() {} } as unknown as MouseEvent });
  assert.equal(panes()[0]!.tabIds.length, 2);
  assert.equal(panes()[0]!.front, front);
});

test("openObject asks the shell's router whenever one is registered (the shell is mounted only with the flag on, and the flag hook holds it on), else the legacy opener; \"legacy\" falls through; a taken open prevents the trigger's default", () => {
  const legacy = vi.fn(() => true);
  cleanups.push(registerLegacyOpener("artifact", legacy));
  const router = vi.fn((): boolean | "legacy" => true);
  const click = () => ({ preventDefault: vi.fn() }) as unknown as MouseEvent & { preventDefault: ReturnType<typeof vi.fn> };

  // No shell mounted (flag off, or its chunk not loaded): today's opener.
  assert.equal(openObject(artifact("a1"), fromConversation), true);
  assert.equal(legacy.mock.calls.length, 1);

  const unregister = registerShellRouter(router);
  cleanups.push(unregister);
  // Mounted: the router answers; openObject reads no flag of its own (the shell's hook holds it on).
  const trigger = click();
  assert.equal(openObject(artifact("a1"), { from: "conversation", trigger }), true);
  assert.equal(router.mock.calls.length, 1);
  assert.equal(legacy.mock.calls.length, 1);
  assert.equal(trigger.preventDefault.mock.calls.length, 1);

  router.mockImplementation(() => "legacy");
  openObject(artifact("a1"), fromConversation);
  assert.equal(legacy.mock.calls.length, 2);

  router.mockImplementation(() => false);
  const untaken = click();
  assert.equal(openObject(artifact("a1"), { from: "conversation", trigger: untaken }), false);
  assert.equal(untaken.preventDefault.mock.calls.length, 0);
  assert.equal(legacy.mock.calls.length, 2);

  unregister();
  openObject(artifact("a1"), fromConversation);
  assert.equal(legacy.mock.calls.length, 3);
});

// ---------------------------------------------------------------- the New tab (#proj-workspace:#490)

function withNewTabModule() {
  cleanups.push(registerTabModule("newTab", { key: (ref) => ref.id, useLabel: () => ({ source: "object", icon: null, title: "New tab" }), useAvailability: () => ({ state: "ready" }), Content: () => null }));
}
const fromNewTab = (newTab: TabId, trigger?: Partial<MouseEvent>): OpenOptions => ({
  from: "newTab",
  openerTab: newTab,
  ...(trigger ? { trigger: { preventDefault: () => {}, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...trigger } as MouseEvent } : {}),
});
const publish = (tabId: TabId, title: string, visible = true, availability: "ready" | "unavailable" = "ready") =>
  publishWorkspaceTab(tabId, { label: { source: "object", icon: null, title }, fresh: null, availability, visible });

test("+ adds a New tab at the end of the pane, in front, its pane focused; one per press", () => {
  withNewTabModule();
  const a = open(artifact("a1"));
  const pane = panes()[0]!.id;
  const first = addWorkspaceNewTab(CHANNEL, { pane })!;
  assert.deepEqual(panes()[0]!.tabIds, [a, first]);
  assert.equal(panes()[0]!.front, first);
  assert.equal(state().anchors[CHANNEL]!.focusedPane, pane);
  assert.equal(state().tabs[first]!.kind, "newTab");
  const second = addWorkspaceNewTab(CHANNEL, { pane })!;
  assert.notEqual(second, first);
  assert.deepEqual(panes()[0]!.tabIds, [a, first, second]);
});

test("closing a New tab isn't remembered: Reopen closed tab skips it, and it is never in Recently seen", () => {
  withNewTabModule();
  const a = open(artifact("a1"));
  const newTab = addWorkspaceNewTab(CHANNEL, "side")!;
  publish(newTab, "New tab");
  closeWorkspaceTab(newTab);
  assert.deepEqual(state().anchors[CHANNEL]!.closed, []);
  assert.deepEqual(state().seen, []);
  closeWorkspaceTab(a);
  assert.deepEqual(state().anchors[CHANNEL]?.closed.map((each) => each.tabId), [a]);
});

test("↩ or a click on a New tab's result turns the New tab into the object's tab, in place and in front", () => {
  withNewTabModule();
  const a = open(artifact("a1"));
  const newTab = addWorkspaceNewTab(CHANNEL, "side")!;
  const b = open(artifact("a2"), true);
  assert.deepEqual(panes()[0]!.tabIds, [a, newTab, b]);
  assert.equal(routeOpen(task("t1"), fromNewTab(newTab)), true);
  const [, replaced, after] = panes()[0]!.tabIds;
  assert.equal(after, b);
  assert.notEqual(replaced, newTab);
  assert.equal(state().tabs[newTab], undefined);
  assert.deepEqual(state().tabs[replaced!]!.ref, task("t1"));
  assert.equal(panes()[0]!.front, replaced);
  assert.deepEqual(state().anchors[CHANNEL]!.closed, []);
});

test("⌥↩, a ⌘ click or a middle click opens the result in the background right after the New tab, several in order; the New tab stays in front", () => {
  withNewTabModule();
  const a = open(artifact("a1"));
  const newTab = addWorkspaceNewTab(CHANNEL, "side")!;
  assert.equal(routeOpen(task("t1"), fromNewTab(newTab, { altKey: true })), true);
  assert.equal(routeOpen(task("t2"), fromNewTab(newTab, { metaKey: true })), true);
  assert.equal(routeOpen(task("t3"), fromNewTab(newTab, { button: 1, type: "auxclick" } as Partial<MouseEvent>)), true);
  const ids = panes()[0]!.tabIds;
  assert.equal(ids.length, 5);
  assert.deepEqual(ids.slice(0, 2), [a, newTab]);
  assert.deepEqual(ids.slice(2).map((tabId) => (state().tabs[tabId]!.ref as { taskId: string }).taskId), ["t1", "t2", "t3"]);
  assert.equal(panes()[0]!.front, newTab);
});

test("something already open goes to its tab and the New tab closes; with ⌥↩ nothing opens and that tab is marked once", () => {
  withNewTabModule();
  const a = open(artifact("a1"));
  const b = open(artifact("a2"));
  const newTab = addWorkspaceNewTab(CHANNEL, "side")!;
  assert.equal(routeOpen(artifact("a1"), fromNewTab(newTab, { altKey: true })), true);
  assert.deepEqual(panes()[0]!.tabIds, [a, b, newTab]);
  assert.equal(panes()[0]!.front, newTab);
  assert.equal(state().tabs[a]!.openSeq, 2);

  assert.equal(routeOpen(artifact("a1"), fromNewTab(newTab)), true);
  assert.deepEqual(panes()[0]!.tabIds, [a, b]);
  assert.equal(panes()[0]!.front, a);
  assert.equal(state().tabs[a]!.openSeq, 3);
  assert.deepEqual(state().anchors[CHANNEL]!.closed, []);
});

test("Recently seen: what came on screen and what was closed, newest first, following its tab's title; dropped once it can't open", () => {
  withNewTabModule();
  const now = vi.spyOn(Date, "now");
  const a = open(artifact("a1"));
  now.mockReturnValue(1_000);
  publish(a, "Plan");
  const b = open(artifact("a2"));
  now.mockReturnValue(2_000);
  publish(b, "Notes");
  assert.deepEqual(state().seen.map((each) => each.label), [{ source: "object", icon: null, title: "Notes" }, { source: "object", icon: null, title: "Plan" }]);
  // Renamed while open: the entry follows.
  publish(a, "Plan v2", false);
  assert.deepEqual(state().seen.find((each) => each.key === keyOf(artifact("a1")))!.label, { source: "object", icon: null, title: "Plan v2" });
  // Closed: first, as of the close.
  now.mockReturnValue(3_000);
  closeWorkspaceTab(a);
  assert.deepEqual(state().seen.map((each) => [each.key, each.at]), [[keyOf(artifact("a1")), 3_000], [keyOf(artifact("a2")), 2_000]]);
  // Can't open any more: left out.
  publish(b, "Notes", true, "unavailable");
  assert.deepEqual(state().seen.map((each) => each.key), [keyOf(artifact("a1"))]);
  now.mockRestore();
});

test("Recently seen: an object the person deleted here (its module says closed) closes its tab and is left out", () => {
  withNewTabModule();
  open(artifact("a1"));
  const b = open(artifact("a2"));
  publish(b, "Notes");
  assert.deepEqual(state().seen.map((each) => each.key), [keyOf(artifact("a2"))]);
  publishWorkspaceTab(b, { label: { source: "object", icon: null, title: "Notes" }, fresh: null, availability: "closed", visible: true });
  assert.equal(state().tabs[b], undefined);
  assert.deepEqual(state().seen, []);
});
