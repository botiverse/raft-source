import "./helpers/domSetup";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { vi } from "vitest";
import { artifactLinkId, asArtifactId } from "@botiverse/raft-shared";
import type { ObjectInboxItem } from "@botiverse/raft-shared";
import {
  ARTIFACT_OBJECT_WINDOW_KIND,
  artifactMainWindowReturn,
  artifactWindowOriginOf,
  artifactWindowPayloadOf,
  isNewWindowClick,
  openActivityRowInAnotherWindow,
  openArtifactInWindow,
  registerArtifactWindowOrigin,
} from "../src/apps/artifacts/artifactWindowOpening";
import {
  openObjectWindowInMain,
  registerObjectWindowKind,
  resetObjectWindowsForTests,
  setObjectWindowTitle,
  useObjectWindowStore,
} from "../src/features/objectWindows/objectWindowStore";
import { noteObjectWindowNavigationIntent, takeObjectWindowNavigationIntent } from "../src/features/objectWindows/objectWindowLinkRouting";

// #337 PR3 & #367, the Artifact mini window: in Raft Desktop (a bridge with
// facts.objectWindows), each Artifact opens in
// its own object window of kind "artifact" (keyed by target.id + version/latest);
// re-opening an already-open Artifact raises its window instead of opening a
// duplicate or replacing another Artifact's window; anywhere else
// openArtifactInWindow answers false and the opener does what it did before.

type BridgeHost = { raftDesktop?: unknown };
type ChildWindow = Window & typeof globalThis;

const ID = asArtifactId("pt_11111111-1111-4111-8111-111111111111");
const ID2 = asArtifactId("pt_22222222-2222-4222-8222-222222222222");
const created: ChildWindow[] = [];

function installBridge() {
  const raise = vi.fn(async (_target: string) => true);
  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: true }, objectWindows: { raise, setReusable: vi.fn() } };
  return { raise };
}

function stubWindowOpen() {
  const opened = vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("", { pretendToBeVisual: true }).window as unknown as ChildWindow;
    created.push(child);
    return child;
  });
  return opened;
}

afterEach(() => {
  resetObjectWindowsForTests();
  delete (window as unknown as BridgeHost).raftDesktop;
  vi.restoreAllMocks();
  for (const child of created.splice(0)) child.close();
});

const click = (over: Partial<Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">> = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });

test("Cmd or Ctrl with the primary button asks for another window; Shift, Alt or another button doesn't", () => {
  assert.equal(isNewWindowClick(click({ metaKey: true })), true);
  assert.equal(isNewWindowClick(click({ ctrlKey: true })), true);
  assert.equal(isNewWindowClick(click()), false);
  assert.equal(isNewWindowClick(click({ metaKey: true, shiftKey: true })), false);
  assert.equal(isNewWindowClick(click({ ctrlKey: true, altKey: true })), false);
  assert.equal(isNewWindowClick(click({ metaKey: true, button: 1 })), false);
});

test("a browser, or Raft Desktop with the flag off as the label says: false, and no window opens", () => {
  const open = stubWindowOpen();
  assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all" }), false, "no bridge");
  installBridge();
  assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: false, source: "all" }), false, "the flag off");
  assert.equal(open.mock.calls.length, 0);
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
});

test("Raft Desktop with the flag on: one window per Artifact; same Artifact+version raises without remounting, different Artifact opens its own", () => {
  const { raise } = installBridge();
  const open = stubWindowOpen();
  const row = document.createElement("a");
  document.body.append(row);
  try {
    assert.equal(openArtifactInWindow({ id: ID, version: 3 }, { enabled: true, source: "message_card", from: row, title: "Weekly" }), true);
    const first = useObjectWindowStore.getState().windows.get("raft-object-window-1");
    assert.equal(first?.kind, ARTIFACT_OBJECT_WINDOW_KIND);
    assert.deepEqual(first?.payload, { target: { id: ID, version: 3 }, source: "message_card" });
    assert.equal(first?.doc.title, "Weekly");
    assert.equal(first?.revision, 0);
    assert.ok(first?.openedFrom?.deref() === row, "focus goes back to the row when it closes");

    // Re-opening the same Artifact+version (even with additional=true from Cmd/Ctrl-click) raises it in place without remounting.
    first!.doc.title = "Weekly, loaded";
    assert.equal(openArtifactInWindow({ id: ID, version: 3 }, { enabled: true, source: "all", additional: true, title: "Weekly" }), true);
    assert.equal(open.mock.calls.length, 1, "same Artifact+version raises existing window: no second window.open");
    assert.equal(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.revision, 0, "keeps the existing viewer mounted");
    assert.equal(first?.doc.title, "Weekly, loaded");
    assert.deepEqual(raise.mock.calls, [["raft-object-window-1"]]);

    // A different Artifact opens its own separate window instead of replacing the first.
    assert.equal(openArtifactInWindow({ id: ID2, version: null }, { enabled: true, source: "all", title: "Roadmap" }), true);
    assert.equal(open.mock.calls.length, 2);
    assert.equal(useObjectWindowStore.getState().windows.size, 2);
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: 3 }, source: "message_card" });
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-2")?.payload, { target: { id: ID2, version: null }, source: "all" });
    assert.equal(useObjectWindowStore.getState().windows.get("raft-object-window-2")?.doc.title, "Roadmap");

    // Switching the first Artifact from pinned v3 to latest updates and remounts its own window.
    assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all", title: "Weekly latest" }), true);
    assert.equal(open.mock.calls.length, 2);
    assert.equal(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.revision, 1);
    assert.equal(first?.doc.title, "Weekly latest");
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: null }, source: "all" });
    assert.deepEqual(raise.mock.calls, [["raft-object-window-1"], ["raft-object-window-1"]]);
  } finally {
    row.remove();
  }
});

test("an Activity row opens another window only on Cmd/Ctrl-click", () => {
  installBridge();
  stubWindowOpen();
  const row = document.createElement("div");
  const item = { kind: "object", objectKind: "artifact", objectId: ID, summary: null } as unknown as ObjectInboxItem<"artifact">;
  assert.equal(openActivityRowInAnotherWindow({ ...click(), currentTarget: row }, item, true), false);
  assert.equal(openActivityRowInAnotherWindow({ ...click({ metaKey: true }), currentTarget: row }, item, false), false, "the flag off as the row knows it");
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(openActivityRowInAnotherWindow({ ...click({ metaKey: true }), currentTarget: row }, item, true), true);
  assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: null }, source: "activity" });
});

test("an Artifact window's payload is read back only when it names an Artifact", () => {
  assert.deepEqual(artifactWindowPayloadOf({ target: { id: ID, version: 2 }, source: "all" }), { target: { id: ID, version: 2 }, source: "all" });
  assert.deepEqual(artifactWindowPayloadOf({ target: { id: ID, version: null } }), { target: { id: ID, version: null }, source: "other" });
  assert.equal(artifactWindowPayloadOf(null), null);
  assert.equal(artifactWindowPayloadOf({ target: { id: 7, version: null } }), null);
  assert.equal(artifactWindowPayloadOf({ target: { id: ID, version: "2" } }), null);
});

test("Open in main window: the kind is asked with the window still open, then it closes; the press's raise is used up", () => {
  installBridge();
  stubWindowOpen();
  const openWhenAsked: boolean[] = [];
  const openInMain = vi.fn((_payload: unknown) => {
    // What the kind reads of the window (the version its view shows) is read before the close (Kirby).
    openWhenAsked.push(useObjectWindowStore.getState().windows.has("raft-object-window-1"));
  });
  registerObjectWindowKind(ARTIFACT_OBJECT_WINDOW_KIND, () => null, { openInMain });
  openArtifactInWindow({ id: ID, version: 4 }, { enabled: true, source: "all" });
  noteObjectWindowNavigationIntent();
  openObjectWindowInMain("raft-object-window-1");
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.deepEqual(openInMain.mock.calls, [[{ target: { id: ID, version: 4 }, source: "all" }]]);
  assert.deepEqual(openWhenAsked, [true]);
  assert.equal(takeObjectWindowNavigationIntent(), false, "the kind raises the main window itself: the location change doesn't again");
});

test("a title for the window's object only while it is the window's: a replaced Artifact's view names nothing", () => {
  installBridge();
  stubWindowOpen();
  openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all", title: "First" });
  const first = useObjectWindowStore.getState().windows.get("raft-object-window-1")!;
  const firstPayload = first.payload;
  setObjectWindowTitle(first.name, "First, loaded", firstPayload);
  assert.equal(first.doc.title, "First, loaded");
  openArtifactInWindow({ id: ID, version: 2 }, { enabled: true, source: "all", title: "Second" });
  setObjectWindowTitle(first.name, "Artifacts", firstPayload);
  assert.equal(first.doc.title, "Second", "the replaced view's late word changes nothing");
});

test("a kind that throws still has its window closed", () => {
  installBridge();
  stubWindowOpen();
  registerObjectWindowKind(ARTIFACT_OBJECT_WINDOW_KIND, () => null, { openInMain: () => { throw new Error("no main"); } });
  openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all" });
  assert.throws(() => openObjectWindowInMain("raft-object-window-1"));
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
});

// The window moves the Artifact and returns it where it came from (xxchan 11-21, #proj-workspace:#353): opened from an
// in-place viewer's ⋯, that viewer closes once the window shows it; every window keeps the main window's page it was
// opened from (`origin`), and Open in main window opens the Artifact over that page again.

test("a window's origin is the page under the viewer: the Artifact's own params (and Activity's review) left out, the hash never in", () => {
  assert.equal(artifactWindowOriginOf("/s/acme/artifacts", "?artifact=pt_x&version=3&from=link"), "/s/acme/artifacts");
  assert.equal(artifactWindowOriginOf("/s/acme/channel/c1", "?thread=t1&artifact=pt_x&from=other"), "/s/acme/channel/c1?thread=t1");
  assert.equal(artifactWindowOriginOf("/s/acme/activity", "?artifact=pt_x&review=r1&filter=unread"), "/s/acme/activity?filter=unread");
  assert.equal(artifactWindowOriginOf("/s/acme/activity", "?open=channel%3Ac1&artifact=pt_x"), "/s/acme/activity?open=channel%3Ac1");
  assert.equal(artifactWindowOriginOf("/s/acme/channel/c1", ""), "/s/acme/channel/c1");
});

test("a window keeps the main window's page it was opened from; none from outside a server's pages, none with no reader", () => {
  installBridge();
  stubWindowOpen();
  let page = artifactWindowOriginOf("/s/acme/channel/c1", "?thread=t1&artifact=pt_x&version=2");
  const unregister = registerArtifactWindowOrigin(() => page);
  try {
    assert.equal(openArtifactInWindow({ id: ID, version: 2 }, { enabled: true, source: "link" }), true);
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: 2 }, source: "link", origin: "/s/acme/channel/c1?thread=t1" });
    // Switching version on the same Artifact takes its new origin, read as it opens.
    page = "/s/acme/artifacts";
    assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all" }), true);
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: null }, source: "all", origin: "/s/acme/artifacts" });
    page = "/artifacts/abc";
    assert.equal(openArtifactInWindow({ id: ID2, version: null }, { enabled: true, source: "all" }), true);
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-2")?.payload, { target: { id: ID2, version: null }, source: "all" }, "not a server's page: no origin");
  } finally {
    unregister();
  }
  assert.equal(openArtifactInWindow({ id: ID, version: 1 }, { enabled: true, source: "all" }), true);
  assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload, { target: { id: ID, version: 1 }, source: "all" }, "no reader registered: no origin");
});

test("a payload's origin is read back only when it is one of this app's server pages", () => {
  const target = { id: ID, version: 2 };
  assert.deepEqual(artifactWindowPayloadOf({ target, source: "all", origin: "/s/acme/channel/c1?thread=t1" }), { target, source: "all", origin: "/s/acme/channel/c1?thread=t1" });
  assert.deepEqual(artifactWindowPayloadOf({ target, source: "all", origin: "https://evil.example/s/acme" }), { target, source: "all" });
  assert.deepEqual(artifactWindowPayloadOf({ target, source: "all", origin: "//evil.example/s/acme" }), { target, source: "all" });
  assert.deepEqual(artifactWindowPayloadOf({ target, source: "all", origin: "/artifacts/abc" }), { target, source: "all" });
  assert.deepEqual(artifactWindowPayloadOf({ target, source: "all", origin: 7 }), { target, source: "all" });
});

test("Open in new window from an in-place viewer moves it: the viewer closes only once the window shows it", () => {
  const closedWith: number[] = [];
  const closeInPlace = vi.fn(() => {
    closedWith.push(useObjectWindowStore.getState().windows.size);
  });
  assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "link", closeInPlace }), false, "no bridge");
  installBridge();
  assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: false, source: "link", closeInPlace }), false, "the flag off");
  const open = stubWindowOpen();
  open.mockImplementationOnce(() => null);
  assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "link", closeInPlace }), false, "the shell refused the window");
  assert.equal(closeInPlace.mock.calls.length, 0, "the fallback opens it its usual way: the viewer stays");
  assert.equal(openArtifactInWindow({ id: ID, version: 3 }, { enabled: true, source: "link", closeInPlace }), true);
  assert.deepEqual(closedWith, [1], "closed once, with the window already showing it");
  assert.equal(openArtifactInWindow({ id: ID, version: 3 }, { enabled: true, source: "message_card" }), true, "an opener with no viewer closes nothing");
  assert.equal(closeInPlace.mock.calls.length, 1);
});

test("Open in main window returns to the page it came from: in place on that page still, else a new entry; no origin, as before", () => {
  const short = artifactLinkId(ID);
  const origin = "/s/acme/channel/c1?thread=t1";
  assert.deepEqual(
    artifactMainWindowReturn(origin, { id: ID, version: 3 }, "/s/acme/artifacts"),
    { pathname: "/s/acme/channel/c1", search: `?thread=t1&artifact=${short}&version=3&from=other`, replace: false },
    "another page: pushed, so Back returns to where the reader was",
  );
  assert.deepEqual(
    artifactMainWindowReturn(origin, { id: ID, version: null }, origin),
    { pathname: "/s/acme/channel/c1", search: `?thread=t1&artifact=${short}&from=other`, replace: true },
    "the same page: it opens there again, in place",
  );
  const here = artifactWindowOriginOf("/s/acme/channel/c1", "?thread=t1&artifact=pt_other&version=1");
  assert.equal(artifactMainWindowReturn(origin, { id: ID, version: null }, here)?.replace, true, "another Artifact open over the same page: still that page");
  assert.deepEqual(
    artifactMainWindowReturn("/s/acme/artifacts", { id: ID, version: null }, "/s/acme/channel/c1"),
    { pathname: "/s/acme/artifacts", search: `?artifact=${short}&from=other`, replace: false },
  );
  const old = artifactWindowPayloadOf({ target: { id: ID, version: 2 }, source: "all" })!;
  assert.equal(artifactMainWindowReturn(old.origin, old.target, "/s/acme/channel/c1"), null, "a payload without origin: the Artifacts home's viewer, as before");
});

test("openArtifactInWindow records the active server on the window store entry", async () => {
  const { useServerStore } = await import("../src/store/serverStore");
  const prevCurrent = useServerStore.getState().current;
  useServerStore.setState({
    current: {
      id: "server-acme",
      name: "Acme",
      slug: "acme",
      ownerId: "u1",
      role: "member",
      plan: "free",
      createdAt: "2026-11-22T00:00:00.000Z",
    },
  } as never);
  try {
    installBridge();
    stubWindowOpen();
    assert.equal(openArtifactInWindow({ id: ID, version: null }, { enabled: true, source: "all" }), true);
    assert.deepEqual(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.server, {
      id: "server-acme",
      name: "Acme",
      slug: "acme",
    });
  } finally {
    useServerStore.setState({ current: prevCurrent } as never);
  }
});
