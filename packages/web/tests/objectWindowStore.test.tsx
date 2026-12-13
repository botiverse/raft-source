import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@botiverse/raft-ui";
import {
  MAX_OBJECT_WINDOWS,
  OBJECT_WINDOW_ROOT_ID,
  closeObjectWindow,
  openObjectWindow,
  openObjectWindowDetailed,
  registerObjectWindowKind,
  reloadObjectWindow,
  replaceObjectWindowObject,
  resetObjectWindowPinchZoom,
  resetObjectWindowsForTests,
  useObjectWindowStore,
} from "../src/features/objectWindows/objectWindowStore";
import { isPageHidden } from "../src/utils/visiblePoll";

// #337 object windows: openObjectWindow opens an about:blank child window
// named raft-object-window-<n> (Raft Desktop allows exactly that), prepares
// its document for a portal, and keeps one reusable window that a plain open
// replaces the object of. The shell side is apps/desktop main/objectWindows.ts.

type BridgeHost = { raftDesktop?: unknown };

function installBridge(facts: Record<string, unknown> = { canOpenNewWindow: false, objectWindows: true }) {
  const raise = vi.fn(async (_target: string) => true);
  const setReusable = vi.fn((_name: string | null) => undefined);
  const setPinchZoom = vi.fn((_name: string, _allowed: boolean) => undefined);
  (window as unknown as BridgeHost).raftDesktop = { facts, objectWindows: { raise, setReusable, setPinchZoom } };
  return { raise, setReusable, setPinchZoom };
}

/** A second jsdom window, as window.open returns the child (its initial about:blank). */
type ChildWindow = Window & typeof globalThis;

/** Every child window a test made, closed after it. */
const created: ChildWindow[] = [];

function childWindow(): ChildWindow {
  const child = new JSDOM("", { pretendToBeVisual: true }).window as unknown as ChildWindow;
  created.push(child);
  return child;
}

/** The shell destroyed the window (a refused adoption): closed, and no pagehide. */
function destroyedByShell(child: ChildWindow): void {
  Object.defineProperty(child, "closed", { configurable: true, value: true });
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** window.open stubbed: each call answers `next()` (a new child by default), and is recorded. */
function stubWindowOpen(next: () => ChildWindow | null = childWindow) {
  const calls: Array<{ url: string | URL | undefined; name: string | undefined; features: string | undefined }> = [];
  const children: ChildWindow[] = [];
  vi.spyOn(window, "open").mockImplementation((url?: string | URL, name?: string, features?: string) => {
    calls.push({ url, name, features });
    const child = next();
    if (child) children.push(child);
    return child;
  });
  return { calls, children };
}

function entry(name: string) {
  return useObjectWindowStore.getState().windows.get(name);
}

afterEach(() => {
  resetObjectWindowsForTests();
  delete (window as unknown as BridgeHost).raftDesktop;
  for (const child of created.splice(0)) child.close();
});

test("nothing opens without the shell's objectWindows fact: false, and no window.open", () => {
  const { calls } = stubWindowOpen();
  assert.equal(openObjectWindow("demo", { id: 1 }), false, "no bridge (a browser)");
  installBridge({ canOpenNewWindow: false });
  assert.equal(openObjectWindow("demo", { id: 1 }), false, "a shell that predates object windows");
  assert.equal(calls.length, 0);
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
});

test("a plain open opens raft-object-window-1 as an about:blank popup, prepares its document and makes it the reusable one", () => {
  const { setReusable } = installBridge();
  const { calls, children } = stubWindowOpen();

  assert.equal(openObjectWindow("demo", { id: 1 }, { title: "Demo" }), true);

  assert.deepEqual(calls, [{ url: "about:blank", name: "raft-object-window-1", features: "popup" }]);
  const opened = entry("raft-object-window-1");
  assert.ok(opened, "kept in the store");
  assert.equal(opened.kind, "demo");
  assert.deepEqual(opened.payload, { id: 1 });
  assert.equal(opened.revision, 0);
  assert.ok(opened.win === children[0], "the window window.open returned");
  const doc = opened.doc;
  assert.equal(doc.compatMode, "CSS1Compat", "a standards-mode document, not the initial about:blank's quirks mode");
  assert.equal(doc.querySelector("meta[charset]")?.getAttribute("charset"), "utf-8");
  assert.equal(doc.querySelector("base")?.getAttribute("href"), new URL("/", window.location.href).href, "this app's origin");
  assert.equal(doc.title, "Demo");
  assert.ok(opened.root === doc.getElementById(OBJECT_WINDOW_ROOT_ID), "the portal root in the body");
  assert.ok(opened.root.parentElement === doc.body);
  assert.equal(useObjectWindowStore.getState().reusable, "raft-object-window-1");
  assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"]]);
});

test("window.open answering null (the shell refused): false, and nothing is kept", () => {
  const { setReusable } = installBridge();
  const { calls } = stubWindowOpen(() => null);
  assert.equal(openObjectWindow("demo", { id: 1 }), false);
  assert.equal(calls.length, 1);
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(useObjectWindowStore.getState().reusable, null);
  assert.equal(setReusable.mock.calls.length, 0);
});

test("a plain open with the reusable window open replaces its object and raises it, without a second window.open", () => {
  const { raise } = installBridge();
  const { calls } = stubWindowOpen();
  const row = document.createElement("button");
  document.body.append(row);
  try {
    openObjectWindow("demo", { id: 1 });
    assert.equal(openObjectWindow("demo", { id: 2 }, { from: row }), true);

    assert.equal(calls.length, 1, "never window.open on a name that is open");
    assert.equal(useObjectWindowStore.getState().windows.size, 1);
    const reused = entry("raft-object-window-1");
    assert.deepEqual(reused?.payload, { id: 2 });
    assert.equal(reused?.revision, 1, "the host remounts the object");
    assert.ok(reused?.openedFrom?.deref() === row, "focus goes back to the latest opener");
    assert.deepEqual(raise.mock.calls, [["raft-object-window-1"]]);
  } finally {
    row.remove();
  }
});

test("pinch zoom: the shell hears, on each open and each replaced object, whether the window's kind allows it", () => {
  const { setPinchZoom } = installBridge();
  stubWindowOpen();
  registerObjectWindowKind("pinchy", () => null, { pinchZoom: true });
  registerObjectWindowKind("demo", () => null);

  openObjectWindow("pinchy", { id: 1 });
  openObjectWindow("pinchy", { id: 2 });
  openObjectWindow("demo", { id: 3 });
  openObjectWindow("pinchy", { id: 4 }, { additional: true });

  assert.deepEqual(setPinchZoom.mock.calls, [
    ["raft-object-window-1", true],
    ["raft-object-window-1", true],
    ["raft-object-window-1", false],
    ["raft-object-window-2", true],
  ], "a new object always reports (the shell puts the window back to 1x); a kind without pinchZoom has none");
});

test("an additional open gets a window of its own with a new name; the reusable one stays", () => {
  const { setReusable } = installBridge();
  const { calls } = stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  assert.equal(openObjectWindow("demo", { id: 2 }, { additional: true }), true);

  assert.deepEqual(calls.map((call) => call.name), ["raft-object-window-1", "raft-object-window-2"]);
  assert.deepEqual(entry("raft-object-window-2")?.payload, { id: 2 });
  assert.equal(useObjectWindowStore.getState().reusable, "raft-object-window-1");
  assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"]], "an additional window is never the reusable one");

  // Another plain open still goes to the reusable window.
  openObjectWindow("demo", { id: 3 });
  assert.equal(calls.length, 2);
  assert.deepEqual(entry("raft-object-window-1")?.payload, { id: 3 });
  assert.deepEqual(entry("raft-object-window-2")?.payload, { id: 2 });
});

test("the window's pagehide (it closed) removes it; the next plain open opens a new window", () => {
  const { setReusable } = installBridge();
  const { calls, children } = stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  const child = children[0]!;

  child.dispatchEvent(new child.Event("pagehide"));

  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(useObjectWindowStore.getState().reusable, null);
  assert.deepEqual(setReusable.mock.calls.at(-1), [null], "the shell forgets the reusable window");

  assert.equal(openObjectWindow("demo", { id: 2 }), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.name, "raft-object-window-2", "a fresh name, never one the shell may still hold");
});

test("at most MAX_OBJECT_WINDOWS open: the next open is refused before window.open", () => {
  installBridge();
  const { calls } = stubWindowOpen();
  for (let index = 0; index < MAX_OBJECT_WINDOWS; index++) {
    assert.equal(openObjectWindow("demo", { index }, { additional: true }), true, `window ${index + 1}`);
  }
  assert.equal(openObjectWindow("demo", { index: MAX_OBJECT_WINDOWS }, { additional: true }), false);
  assert.equal(calls.length, MAX_OBJECT_WINDOWS);
  assert.equal(new Set(calls.map((call) => call.name)).size, MAX_OBJECT_WINDOWS, "every name different");
  // A plain open with no reusable window open is refused too.
  assert.equal(openObjectWindow("demo", { index: 99 }), false);
  assert.equal(calls.length, MAX_OBJECT_WINDOWS);
});

test("closeObjectWindow closes the window and forgets it; the main page's pagehide closes them all", () => {
  installBridge();
  const { children } = stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  openObjectWindow("demo", { id: 2 }, { additional: true });
  openObjectWindow("demo", { id: 3 }, { additional: true });
  const closes = children.map((child) => vi.spyOn(child, "close"));

  closeObjectWindow("raft-object-window-2");
  assert.equal(closes[1]?.mock.calls.length, 1);
  assert.deepEqual([...useObjectWindowStore.getState().windows.keys()], ["raft-object-window-1", "raft-object-window-3"]);

  window.dispatchEvent(new window.Event("pagehide"));
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(closes[0]?.mock.calls.length, 1);
  assert.equal(closes[2]?.mock.calls.length, 1);
});

test("the page is not hidden while an object window is visible, even with the main window hidden", () => {
  installBridge();
  stubWindowOpen();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  assert.equal(isPageHidden(), true, "the main window hidden, nothing else");

  openObjectWindow("demo", { id: 1 });
  assert.equal(isPageHidden(), false, "the object window shows this page's data");

  closeObjectWindow("raft-object-window-1");
  assert.equal(isPageHidden(), true);
});

test("a window the shell destroyed without a pagehide (a refused adoption) is forgotten on the next check", async () => {
  const { setReusable } = installBridge();
  const { children } = stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  destroyedByShell(children[0]!);

  await nextTick();

  assert.equal(useObjectWindowStore.getState().windows.size, 0, "it no longer counts toward the limit or renders");
  assert.equal(useObjectWindowStore.getState().reusable, null);
  assert.deepEqual(setReusable.mock.calls.at(-1), [null]);
});

test("the main window's focus forgets a window that closed without a pagehide", async () => {
  installBridge();
  const { children } = stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  openObjectWindow("demo", { id: 2 }, { additional: true });
  await nextTick();
  assert.equal(useObjectWindowStore.getState().windows.size, 2, "both adopted");

  destroyedByShell(children[1]!);
  window.dispatchEvent(new window.Event("focus"));

  assert.deepEqual([...useObjectWindowStore.getState().windows.keys()], ["raft-object-window-1"]);
  assert.equal(useObjectWindowStore.getState().reusable, "raft-object-window-1");
});

test("each object window guards its own layers: a menu open in it frees its title bar, one in the main window doesn't", async () => {
  installBridge();
  stubWindowOpen();
  openObjectWindow("demo", { id: 1 });
  const doc = entry("raft-object-window-1")!.doc;
  const menu = doc.createElement("div");
  menu.setAttribute("role", "dialog");
  doc.body.append(menu);
  // The guard syncs on the window's next frame or after LAYER_SYNC_FALLBACK_MS, whichever comes first.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(doc.documentElement.hasAttribute("data-raft-layer-open"), true, "its own layer");
  menu.remove();
  document.documentElement.setAttribute("data-raft-layer-open", "");
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(doc.documentElement.hasAttribute("data-raft-layer-open"), false, "the main window's is not this window's");
  } finally {
    document.documentElement.removeAttribute("data-raft-layer-open");
  }
  closeObjectWindow("raft-object-window-1");
  assert.equal(doc.documentElement.hasAttribute("data-raft-layer-open"), false, "the guard stops with the window");
});

test("keyed opens: each distinct key gets its own window; same key and keyState raises in place without remounting", () => {
  const { raise, setReusable, setPinchZoom } = installBridge();
  const { calls } = stubWindowOpen();
  registerObjectWindowKind("keyed", () => null, { pinchZoom: true });
  const rowA = document.createElement("button");
  const rowA2 = document.createElement("button");
  document.body.append(rowA, rowA2);
  try {
    assert.equal(openObjectWindow("keyed", { id: "a", v: 1 }, { key: "a", keyState: "latest", from: rowA, title: "Alpha" }), true);
    assert.equal(openObjectWindow("keyed", { id: "b", v: 1 }, { key: "b", keyState: "latest", title: "Beta" }), true);
    assert.deepEqual(calls.map((c) => c.name), ["raft-object-window-1", "raft-object-window-2"]);
    assert.equal(useObjectWindowStore.getState().reusable, null, "keyed windows never become the unkeyed reusable window");
    assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"]], "first window still shares bounds with Desktop until closed");

    const winA = entry("raft-object-window-1")!;
    winA.doc.title = "Alpha, loaded";
    setPinchZoom.mockClear();

    // Same key + same keyState + omitted from: raises without remounting, resetting title, or touching openedFrom.
    assert.equal(openObjectWindow("keyed", { id: "a", v: 1 }, { key: "a", keyState: "latest", title: "Alpha" }), true);
    assert.equal(calls.length, 2);
    assert.equal(entry("raft-object-window-1")?.revision, 0);
    assert.equal(winA.doc.title, "Alpha, loaded");
    assert.ok(entry("raft-object-window-1")?.openedFrom?.deref() === rowA);
    assert.equal(setPinchZoom.mock.calls.length, 0);
    assert.deepEqual(raise.mock.calls, [["raft-object-window-1"]]);

    // Providing a new `from` updates openedFrom on the raised window.
    assert.equal(openObjectWindow("keyed", { id: "a", v: 1 }, { key: "a", keyState: "latest", from: rowA2 }), true);
    assert.ok(entry("raft-object-window-1")?.openedFrom?.deref() === rowA2);
    assert.equal(entry("raft-object-window-1")?.revision, 0);
    assert.deepEqual(raise.mock.calls, [["raft-object-window-1"], ["raft-object-window-1"]]);
  } finally {
    rowA.remove();
    rowA2.remove();
  }
});

test("keyed opens: different keyState replaces payload and remounts; keys scope per kind; cap allows raising existing", () => {
  const { raise, setPinchZoom } = installBridge();
  const { calls } = stubWindowOpen();
  registerObjectWindowKind("keyed", () => null, { pinchZoom: true });
  registerObjectWindowKind("other-keyed", () => null);

  assert.equal(openObjectWindow("keyed", { id: "a", v: 3 }, { key: "a", keyState: "v3", title: "Alpha v3" }), true);
  assert.equal(openObjectWindow("keyed", { id: "a", v: null }, { key: "a", keyState: "latest", title: "Alpha latest" }), true);
  assert.equal(calls.length, 1);
  const replaced = entry("raft-object-window-1")!;
  assert.equal(replaced.revision, 1);
  assert.equal(replaced.keyState, "latest");
  assert.deepEqual(replaced.payload, { id: "a", v: null });
  assert.equal(replaced.doc.title, "Alpha latest");
  assert.deepEqual(setPinchZoom.mock.calls, [["raft-object-window-1", true], ["raft-object-window-1", true]]);
  assert.deepEqual(raise.mock.calls, [["raft-object-window-1"]]);

  // Same key in a different kind opens a separate window.
  assert.equal(openObjectWindow("other-keyed", { id: "a" }, { key: "a", keyState: "latest" }), true);
  assert.equal(calls.length, 2);

  // Fill remaining slots up to MAX_OBJECT_WINDOWS (8).
  for (let i = 2; i < MAX_OBJECT_WINDOWS; i++) {
    assert.equal(openObjectWindow("keyed", { id: `k${i}` }, { key: `k${i}`, keyState: "latest" }), true);
  }
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);

  // Opening a 9th distinct key is refused, while re-opening an existing key still raises it.
  assert.equal(openObjectWindow("keyed", { id: "overflow" }, { key: "overflow", keyState: "latest" }), false);
  assert.equal(calls.length, MAX_OBJECT_WINDOWS);
  assert.equal(openObjectWindow("keyed", { id: "a", v: null }, { key: "a", keyState: "latest" }), true);
  assert.equal(calls.length, MAX_OBJECT_WINDOWS);
  assert.equal(raise.mock.calls.at(-1)?.[0], "raft-object-window-1");

  // Closing the window lets that key open a fresh window again.
  closeObjectWindow("raft-object-window-1");
  assert.equal(openObjectWindow("keyed", { id: "a", v: null }, { key: "a", keyState: "latest" }), true);
  assert.equal(calls.length, MAX_OBJECT_WINDOWS + 1);
});

test("keyed opens transfer Desktop bounds ownership when the first window closes while another stays open", () => {
  const { setReusable } = installBridge();
  stubWindowOpen();
  openObjectWindow("keyed", { id: "a" }, { key: "a", keyState: "latest" });
  openObjectWindow("keyed", { id: "b" }, { key: "b", keyState: "latest" });
  assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"]]);

  closeObjectWindow("raft-object-window-1");
  assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"], ["raft-object-window-2"]]);

  closeObjectWindow("raft-object-window-2");
  assert.deepEqual(setReusable.mock.calls, [["raft-object-window-1"], ["raft-object-window-2"], [null]]);
});

test("resetObjectWindowPinchZoom and reloadObjectWindow re-notify setPinchZoom unless stale or closed", () => {
  const { setPinchZoom } = installBridge();
  stubWindowOpen();
  registerObjectWindowKind("pinchy", () => null, { pinchZoom: true });
  registerObjectWindowKind("plain", () => null);

  const p1 = { id: "a", v: 1 };
  const p2 = { id: "a", v: 2 };
  assert.equal(openObjectWindow("pinchy", p1), true);
  assert.equal(openObjectWindow("plain", { id: "b" }, { additional: true }), true);
  setPinchZoom.mockClear();

  resetObjectWindowPinchZoom("raft-object-window-1", p1);
  resetObjectWindowPinchZoom("raft-object-window-2");
  assert.deepEqual(setPinchZoom.mock.calls, [
    ["raft-object-window-1", true],
    ["raft-object-window-2", false],
  ]);

  assert.equal(openObjectWindow("pinchy", p2), true);
  setPinchZoom.mockClear();
  resetObjectWindowPinchZoom("raft-object-window-1", p1);
  resetObjectWindowPinchZoom("missing-window");
  assert.equal(setPinchZoom.mock.calls.length, 0);

  reloadObjectWindow("raft-object-window-1");
  assert.deepEqual(setPinchZoom.mock.calls, [["raft-object-window-1", true]]);

  closeObjectWindow("raft-object-window-1");
  setPinchZoom.mockClear();
  resetObjectWindowPinchZoom("raft-object-window-1", p2);
  assert.equal(setPinchZoom.mock.calls.length, 0);
});

test("openObjectWindowDetailed distinguishes disabled, opened, limit, and refused, and keeps raising existing keys at limit", () => {
  assert.equal(openObjectWindowDetailed("keyed", { id: "a" }, { key: "a" }), "disabled");
  installBridge();
  const refuseSpy = stubWindowOpen(() => null);
  assert.equal(openObjectWindowDetailed("keyed", { id: "a" }, { key: "a" }), "refused");
  assert.equal(refuseSpy.calls.length, 1);

  vi.restoreAllMocks();
  resetObjectWindowsForTests();
  const { raise } = installBridge();
  const { calls } = stubWindowOpen();
  for (let i = 0; i < MAX_OBJECT_WINDOWS; i++) {
    assert.equal(openObjectWindowDetailed("keyed", { id: `k${i}` }, { key: `k${i}` }), "opened");
  }
  assert.equal(openObjectWindowDetailed("keyed", { id: "overflow" }, { key: "overflow" }), "limit");
  assert.equal(calls.length, MAX_OBJECT_WINDOWS);

  assert.equal(openObjectWindowDetailed("keyed", { id: "k0" }, { key: "k0" }), "opened");
  assert.equal(raise.mock.calls.at(-1)?.[0], "raft-object-window-1");
});

test("replaceObjectWindowObject switches an open window in place and merges into an existing window when target key is already open", () => {
  const { raise, setReusable, setPinchZoom } = installBridge();
  const { calls, children } = stubWindowOpen();
  registerObjectWindowKind("keyed", () => null, { pinchZoom: true });
  const opener = document.createElement("button");
  document.body.append(opener);

  try {
    // Open MAX_OBJECT_WINDOWS windows; replacing #1 in-place works even at the limit.
    assert.equal(openObjectWindow("keyed", { id: "a" }, { key: "a", from: opener, title: "Side A" }), true);
    for (let i = 1; i < MAX_OBJECT_WINDOWS - 1; i++) {
      assert.equal(openObjectWindow("keyed", { id: `k${i}` }, { key: `k${i}` }), true);
    }
    setPinchZoom.mockClear();

    assert.equal(
      replaceObjectWindowObject("raft-object-window-1", { id: "b" }, { key: "b", title: "Side B" }),
      true,
    );
    assert.equal(calls.length, MAX_OBJECT_WINDOWS - 1, "does not open a new OS window");
    const replaced = entry("raft-object-window-1")!;
    assert.equal(replaced.key, "b");
    assert.deepEqual(replaced.payload, { id: "b" });
    assert.equal(replaced.revision, 1);
    assert.equal(replaced.doc.title, "Side B");
    assert.ok(replaced.openedFrom?.deref() === opener, "keeps openedFrom on the same OS window");
    assert.deepEqual(setPinchZoom.mock.calls, [["raft-object-window-1", true]]);
    assert.equal(setReusable.mock.calls.at(-1)?.[0], "raft-object-window-1");

    // Fill slot 8 with target key "c", then switch window-1 onto "c": raises #8 and closes #1.
    assert.equal(openObjectWindow("keyed", { id: "c" }, { key: "c", title: "Side C" }), true);
    assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
    const closeWin1 = vi.spyOn(children[0]!, "close");
    raise.mockClear();

    assert.equal(replaceObjectWindowObject("raft-object-window-1", { id: "c" }, { key: "c" }), true);
    assert.equal(closeWin1.mock.calls.length, 1);
    assert.equal(entry("raft-object-window-1"), undefined);
    assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS - 1);
    assert.deepEqual(raise.mock.calls, [["raft-object-window-8"]]);
    assert.ok(entry("raft-object-window-8")?.openedFrom?.deref() === opener, "transfers opener when target lacked one");
  } finally {
    opener.remove();
  }
});

test("openObjectWindowDetailed and replaceObjectWindowObject record and preserve owning server metadata", () => {
  installBridge();
  stubWindowOpen();
  const s1 = { id: "server-1", name: "Server One", slug: "server-one" };

  assert.equal(openObjectWindowDetailed("keyed", { id: "a" }, { key: "a", server: s1 }), "opened");
  assert.deepEqual(entry("raft-object-window-1")?.server, s1);

  // Switching object in place preserves the owning server on the window entry.
  assert.equal(replaceObjectWindowObject("raft-object-window-1", { id: "b" }, { key: "b" }), true);
  assert.deepEqual(entry("raft-object-window-1")?.server, s1);
});

test("registerObjectWindowKind with pinchZoom retroactively updates already-open live windows of that kind", () => {
  const { setPinchZoom } = installBridge();
  const { children } = stubWindowOpen();

  // Window opens while its kind is not yet registered (e.g. lazy AppObjectWindows chunk still loading).
  assert.equal(openObjectWindow("zoomable", { id: "live" }, { key: "live" }), true);
  assert.equal(openObjectWindow("zoomable", { id: "closed" }, { key: "closed" }), true);
  assert.equal(openObjectWindow("other", { id: "other" }, { key: "other" }), true);
  // Simulate second window already closed in the shell before late registration.
  destroyedByShell(children[1]!);
  setPinchZoom.mockClear();

  registerObjectWindowKind("zoomable", () => null, { pinchZoom: true });

  assert.deepEqual(setPinchZoom.mock.calls, [["raft-object-window-1", true]]);
});

// #proj-workspace:#517: the Artifact window's ⋯ did nothing in macOS full screen (mainAnimationFrames.ts; the router
// on its own in mainAnimationFrames.test.ts).
// The object windows as Raft Desktop runs them: a frame asked for by the main page's code (the global) while the main
// window is hidden and an object window is visible.

/** The main window's frames, held: they come only when the test runs them. */
class HeldFrames {
  next = 1;
  readonly waiting = new Map<number, FrameRequestCallback>();
  request = (callback: FrameRequestCallback) => {
    const handle = this.next;
    this.next += 1;
    this.waiting.set(handle, callback);
    return handle;
  };
  cancel = (handle: number) => {
    this.waiting.delete(handle);
  };
  run(time: number) {
    const due = [...this.waiting.values()];
    this.waiting.clear();
    for (const callback of due) callback(time);
  }
}

/** The main window hidden (macOS: an object window full screen in another Space): its own frames never come. */
function hideMainWindow() {
  const held = new HeldFrames();
  const original = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = held.request;
  globalThis.cancelAnimationFrame = held.cancel;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  return {
    held,
    restore() {
      resetObjectWindowsForTests();
      visibility.mockRestore();
      globalThis.requestAnimationFrame = original.request;
      globalThis.cancelAnimationFrame = original.cancel;
      // What waited on the hidden main window runs now (Base UI's frame scheduler is shared by every test).
      held.run(performance.now());
    },
  };
}

function openVisibleObjectWindow(): ChildWindow {
  installBridge();
  const { children } = stubWindowOpen();
  assert.equal(openObjectWindow("demo", { id: 1 }), true);
  return children[0]!;
}

test("the main page's requestAnimationFrame runs from the visible object window while the main window is hidden", async () => {
  const main = hideMainWindow();
  try {
    openVisibleObjectWindow();
    const ran = new Promise<number>((resolve) => globalThis.requestAnimationFrame(resolve));
    const timeout = new Promise<"no frame">((resolve) => setTimeout(() => resolve("no frame"), 500));
    assert.equal(typeof await Promise.race([ran, timeout]), "number", "the frame came, from the object window");
    assert.equal(main.held.waiting.size, 0, "nothing left waiting on the hidden main window");
  } finally {
    main.restore();
  }
});

test("a frame moves to the main page's when the object window hides, and the globals come back when the routing stops", () => {
  const main = hideMainWindow();
  try {
    const child = openVisibleObjectWindow();
    const callback = vi.fn();
    globalThis.requestAnimationFrame(callback);
    assert.equal(main.held.waiting.size, 0, "waiting on the object window");
    vi.spyOn(child.document, "visibilityState", "get").mockReturnValue("hidden");
    child.document.dispatchEvent(new child.Event("visibilitychange"));
    assert.equal(main.held.waiting.size, 1, "the hidden window's frame is the main page's now");

    resetObjectWindowsForTests();
    assert.ok(globalThis.requestAnimationFrame === main.held.request, "requestAnimationFrame as it was");
    assert.ok(globalThis.cancelAnimationFrame === main.held.cancel, "cancelAnimationFrame as it was");
    main.held.run(1);
    assert.equal(callback.mock.calls.length, 1, "runs once");
  } finally {
    main.restore();
  }
});

test("a menu (Base UI: it opens a frame after the press on its trigger) opens while the main window is hidden", async () => {
  const main = hideMainWindow();
  try {
    openVisibleObjectWindow();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger data-testid="more-trigger">More</DropdownMenuTrigger>
        <DropdownMenuContent aria-label="More" data-testid="more-menu">
          <DropdownMenuItem>Open in system browser</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const trigger = screen.getByTestId("more-trigger");
    // A left press with a mouse, as the ⋯ gets it (a real pointer's size and pressure: Base UI opens a press it takes for
    // a screen reader's, 0x0 or 1x1 with no pressure, at once, without the frame).
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, buttons: 1, pointerType: "mouse", width: 20, height: 20, pressure: 0.5, detail: 1 });
      fireEvent.mouseDown(trigger, { button: 0 });
    });
    assert.ok(screen.queryByTestId("more-menu") === null, "not at once: a frame after the press");
    await waitFor(() => assert.ok(screen.getByTestId("more-menu")), { timeout: 1_000 });
  } finally {
    cleanup();
    main.restore();
  }
});
