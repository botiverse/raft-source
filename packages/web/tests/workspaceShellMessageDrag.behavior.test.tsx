/**
 * Dragging an object from a message into the workspace tabs shell's panes (#proj-workspace:#486), drawn: what the
 * pickup leaves to the message and what it takes.
 * - a click on a link in a message still opens it (here as a page tab, as the shell's router opens it);
 * - a press and a move shorter than 6px starts no drag, and its click still opens;
 * - a press and a 10px move picks the link up (its object is the dragged one), and the click that ends it opens
 *   nothing: neither the app nor the link's own address (its default is prevented);
 * - an Artifact card and a task chip (registered with useObjectDragSource) pick up the object their click opens;
 * - the click guard lets go: a later click opens; a keyboard's click after a release no click followed is not eaten;
 *   after an Escape while still held, the release's click opens nothing, and the next one opens;
 * - an Artifact's link the author gave words to (a marked link in its registered wrapper) picks up the Artifact;
 * - a press with a modifier key, on selected text, by touch or pen, or on a link outside a message, picks nothing up;
 * - with the flag off nothing in a message picks up, and the click opens as today;
 * - a pane's middle reads "Open in this pane" for an object not open yet, "Move to this pane" for one already open
 *   (its tab moves) and for a tab; the lifted copy is drawn above that shade (one over its `z-drag`), and the root
 *   carries data-dragging (what hides a message's hover toolbar and tooltips, index.css) until Escape.
 * Where it lands is driven at the store-level drop handler (workspaceShellObjectDrop.test.ts): jsdom has no layout.
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MouseEvent } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/workspace/shell/moduleList", () => ({}));

import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import { registerTabModule } from "../src/workspace/tabModule";
import type { TabModule } from "../src/workspace/tabModule";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import { useObjectDragSource } from "../src/workspace/objectDragSource";
import { artifactCardDragSource, artifactCardObjectRef, artifactLinkDragSource, artifactObjectRef } from "../src/apps/artifacts/artifactLegacyOpener";
import { TaskRefBadge } from "../src/components/message/MessageTaskRefChips";
import { useShellDrag } from "../src/workspace/shell/shellDropTarget";
import type { DropTarget } from "../src/workspace/shell/shellDropTarget";
import type { TabKey } from "../src/workspace/tabModule";
import type { TabId } from "../src/workspace/tabId";
import { resetWorkspaceTabsForTests, useWorkspaceTabsStore } from "../src/workspace/shell/tabsStore";
import { webLinkProps } from "../src/features/webPreview/webLinkRouting";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const PAGE = "https://example.com/page";
const POINTER = { isPrimary: true, button: 0, pointerType: "mouse", pointerId: 1 };

const pageModule: TabModule<"page"> = {
  key: (ref) => ref.url ?? "",
  useLabel: (tab) => ({ source: "site", icon: null, title: tab.ref.url ?? "" }),
  useAvailability: () => ({ state: "ready" }),
  Content: (() => null) as never,
};

const keyed = <K extends "task" | "artifact">(key: TabModule<K>["key"]): TabModule<K> => ({
  key,
  useLabel: () => ({ source: "object", icon: null, title: "t" }),
  useAvailability: () => ({ state: "ready" }),
  Content: (() => null) as never,
});
const TASK = { id: "task-1", taskNumber: 7, title: "Ship the beta", status: "todo", channelId: "ch-1", isLegacy: false } as never;
const CARD = { id: "art-1", title: "Roadmap", pinned: false, version: 2, latestVersion: 2 } as never;
const LABELLED = { id: "art-2", version: null } as never;

const legacy = vi.fn(() => true);
const cleanups: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  legacy.mockClear();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useShellDrag.setState({ tabId: null, object: null, target: null });
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  cleanups.push(registerTabModule("page", pageModule));
  cleanups.push(registerTabModule("task", keyed<"task">((ref) => ref.taskId)));
  cleanups.push(registerTabModule("artifact", keyed<"artifact">((ref) => ref.artifactId)));
  cleanups.push(registerLegacyOpener("page", legacy as never));
});

afterEach(async () => {
  // dnd-kit lets go of the document's listeners 50ms after a press ends.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

/** An Artifact card's title, registered as the card registers it (ArtifactMessageCard). */
function CardTitle() {
  const dragSource = useObjectDragSource(artifactCardDragSource(CARD));
  return <a ref={dragSource} href="/artifacts/art-1" data-testid="artifact-title">Roadmap</a>;
}

/** An Artifact's link the author gave words to, registered as AppLinkChip's ObjectLabelledLink registers it. */
function LabelledArtifactLink() {
  const dragSource = useObjectDragSource(artifactLinkDragSource(LABELLED, "Plan"));
  return (
    <span ref={dragSource} className="contents">
      <a href="https://app.example/artifacts/art-2" {...webLinkProps} data-testid="labelled-artifact-link">the plan</a>
    </span>
  );
}

/** A message's link, opening through openObject on a click as WebLinkRouter does; and a link outside any message. */
function Conversation() {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    openObject({ kind: "page", url: event.currentTarget.href }, { from: "conversation", trigger: event });
  };
  return (
    <div className="thread-main-column">
      <div data-message-id="m1">
        <p>
          Read <a href={PAGE} {...webLinkProps} onClick={onClick} data-testid="message-link">this page</a>.
        </p>
        <CardTitle />
        <TaskRefBadge task={TASK} channelId="ch-1" />
        <LabelledArtifactLink />
      </div>
      <a href={PAGE} {...webLinkProps} onClick={onClick} data-testid="outside-link">outside</a>
    </div>
  );
}

function renderRow() {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <div data-testid="thread-layout-container">
          <Conversation />
          <WorkspaceShellEntry />
        </div>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function renderOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const view = renderRow();
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-1"));
  await screen.findByTestId("workspace-object-drag-stand-in");
  return view;
}

const pageTabs = () => Object.values(useWorkspaceTabsStore.getState().tabs).filter((tab) => tab.ref.kind === "page");

/** Lets React and dnd-kit finish (state updates, effects) within the same press: microtasks only, no timer. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Past the 50ms dnd-kit keeps stopping clicks after a drag ends (its own guard, as after a tab's drag): a person's next click. */
async function later() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

/** The default of the last click pressMoveClick sent was left alone (false: prevented). */
let lastClickDefault = true;

/** Presses `target`, moves `by` px right, lets go and clicks, as a mouse does. Returns whether a drag started. */
async function pressMoveClick(target: HTMLElement, by: number, modifiers: { metaKey?: boolean; pointerType?: string } = {}) {
  let started = false;
  const off = useShellDrag.subscribe((state) => {
    if (state.object) started = true;
  });
  fireEvent.pointerDown(target, { ...POINTER, ...modifiers, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { ...POINTER, ...modifiers, clientX: 10 + by, clientY: 10 });
  await settle();
  fireEvent.pointerUp(document, { ...POINTER, ...modifiers, clientX: 10 + by, clientY: 10 });
  await settle();
  lastClickDefault = fireEvent.click(target, { button: 0, ...modifiers });
  await settle();
  off();
  return started;
}

it("a click on a link in a message still opens it", async () => {
  await renderOn();
  fireEvent.click(screen.getByTestId("message-link"), { button: 0 });
  await waitFor(() => expect(pageTabs().map((tab) => tab.ref)).toEqual([{ kind: "page", url: PAGE }]));
});

it("a press and a move under 6px starts no drag, and its click still opens", async () => {
  await renderOn();
  expect(await pressMoveClick(screen.getByTestId("message-link"), 3)).toBe(false);
  expect(useShellDrag.getState().object).toBeNull();
  // The app took the open (openObject prevents the link's default), as for any click.
  expect(lastClickDefault).toBe(false);
  await waitFor(() => expect(pageTabs()).toHaveLength(1));
});

it("a press and a 10px move picks the link up as its page; the click that ends the drag opens nothing", async () => {
  await renderOn();
  const link = screen.getByTestId("message-link");
  let picked: unknown = null;
  const off = useShellDrag.subscribe((state) => {
    if (state.object) picked = state.object.source.ref;
  });
  expect(await pressMoveClick(link, 10)).toBe(true);
  off();
  expect(picked).toEqual({ kind: "page", url: PAGE });
  // Released over no place (jsdom lays nothing out): nothing lands, and the click is the drag's, not an open.
  expect(useShellDrag.getState().object).toBeNull();
  expect(pageTabs()).toHaveLength(0);
  expect(lastClickDefault).toBe(false);
});

it("an Artifact card and a task chip pick up the object their click opens", async () => {
  await renderOn();
  const picked: unknown[] = [];
  const off = useShellDrag.subscribe((state, before) => {
    if (state.object && state.object !== before.object) picked.push(state.object.source.ref);
  });
  expect(await pressMoveClick(screen.getByTestId("artifact-title"), 10)).toBe(true);
  expect(lastClickDefault).toBe(false);
  expect(await pressMoveClick(screen.getByTestId("message-task-ref-badge").querySelector("a") ?? screen.getByTestId("message-task-ref-badge"), 10)).toBe(true);
  off();
  expect(picked).toEqual([artifactCardObjectRef(CARD), { kind: "task", taskId: "task-1", channelId: "ch-1" }]);
  // The card's drop keeps its card and title around the landing, as its click does.
  const land = vi.fn();
  artifactCardDragSource(CARD).around!(land);
  expect(land).toHaveBeenCalledOnce();
});

it("a press with a modifier key, on selected text, by touch or pen, or on a link outside a message, picks nothing up", async () => {
  await renderOn();
  const link = screen.getByTestId("message-link");
  expect(await pressMoveClick(link, 10, { metaKey: true })).toBe(false);
  expect(await pressMoveClick(link, 10, { pointerType: "touch" })).toBe(false);
  expect(await pressMoveClick(link, 10, { pointerType: "pen" })).toBe(false);
  expect(await pressMoveClick(screen.getByTestId("outside-link"), 10)).toBe(false);
  // Text selected across the link: the press is the browser's (dragging the selection).
  const range = document.createRange();
  range.selectNodeContents(link.parentElement!);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  expect(await pressMoveClick(link, 10)).toBe(false);
  document.getSelection()!.removeAllRanges();
});

it("an Artifact's link the author gave words to picks up the Artifact, not its page", async () => {
  await renderOn();
  let picked: unknown = null;
  const off = useShellDrag.subscribe((state) => {
    if (state.object) picked = state.object.source.ref;
  });
  expect(await pressMoveClick(screen.getByTestId("labelled-artifact-link"), 10)).toBe(true);
  off();
  expect(picked).toEqual(artifactObjectRef(LABELLED));
});

it("the click guard lets go: a later click opens, and a keyboard's click after a release with no click is not eaten", async () => {
  await renderOn();
  const link = screen.getByTestId("message-link");
  expect(await pressMoveClick(link, 10)).toBe(true);
  expect(pageTabs()).toHaveLength(0);
  await later();
  fireEvent.click(link, { button: 0 });
  await waitFor(() => expect(pageTabs()).toHaveLength(1));

  // Released where no click follows (over a page laid over the panes), then Enter on the focused link: its click is
  // an open (open again: the page's tab takes it, its openSeq up).
  const openSeq = () => pageTabs()[0]!.openSeq;
  await waitFor(() => expect(openSeq()).toBe(1));
  fireEvent.pointerDown(link, { ...POINTER, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { ...POINTER, clientX: 20, clientY: 10 });
  await settle();
  expect(useShellDrag.getState().object).not.toBeNull();
  fireEvent.pointerUp(document, { ...POINTER, clientX: 20, clientY: 10 });
  await later();
  fireEvent.keyDown(link, { key: "Enter" });
  fireEvent.click(link, { button: 0 });
  await waitFor(() => expect(openSeq()).toBe(2));
  expect(pageTabs()).toHaveLength(1);
});

it("an Escape while still held: the release's click opens nothing, the next one opens", async () => {
  await renderOn();
  const link = screen.getByTestId("message-link");
  fireEvent.pointerDown(link, { ...POINTER, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { ...POINTER, clientX: 20, clientY: 10 });
  await settle();
  expect(useShellDrag.getState().object).not.toBeNull();
  fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
  await settle();
  expect(useShellDrag.getState().object).toBeNull();
  fireEvent.pointerUp(document, { ...POINTER, clientX: 20, clientY: 10 });
  await settle();
  expect(fireEvent.click(link, { button: 0 })).toBe(false);
  await settle();
  expect(pageTabs()).toHaveLength(0);
  await later();
  fireEvent.click(link, { button: 0 });
  await waitFor(() => expect(pageTabs()).toHaveLength(1));
});

it("flag off: nothing in a message picks up, and a click opens as today", async () => {
  renderRow();
  await settle();
  expect(screen.queryByTestId("workspace-object-drag-stand-in")).toBeNull();
  expect(await pressMoveClick(screen.getByTestId("message-link"), 10)).toBe(false);
  expect(legacy).toHaveBeenCalled();
  expect(pageTabs()).toHaveLength(0);
});

it("a pane's middle opens an object not open yet, and moves one already open or a tab; the copy is above the shade", async () => {
  await renderOn();
  const ref = { kind: "page" as const, url: PAGE };
  const object = { source: { ref, title: "this page" }, key: PAGE as TabKey };
  const target: DropTarget = { kind: "zone", rect: { left: 400, top: 0, width: 400, height: 600 }, zone: "center", conversation: false, drop: { into: "pane-1", index: 0 }, refusal: null };
  const words = () => screen.getByTestId("workspace-drop-overlay").textContent;
  act(() => useShellDrag.setState({ tabId: null, object, target }));
  expect(words()).toBe("Open in this pane");
  act(() => useShellDrag.setState({ tabId: "tab-1" as TabId, object, target }));
  expect(words()).toBe("Move to this pane");
  act(() => useShellDrag.setState({ tabId: "tab-1" as TabId, object: null, target }));
  expect(words()).toBe("Move to this pane");
  act(() => useShellDrag.setState({ tabId: null, object: null, target: null }));

  // Held over a place, the copy (DragLift) is drawn one above the shade's z-drag (999), which comes later in the body.
  fireEvent.pointerDown(screen.getByTestId("message-link"), { ...POINTER, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { ...POINTER, clientX: 20, clientY: 10 });
  await settle();
  const copy = document.querySelector("[data-slot=drag-lift]");
  expect(copy).not.toBeNull();
  expect((copy!.closest("[data-slot=drag-lift-portal] > *") as HTMLElement).style.zIndex).toBe("1000");
  // The root's data-dragging (DragLift's) is what hides a message's hover toolbar and tooltips (index.css), until Escape.
  expect(document.documentElement.hasAttribute("data-dragging")).toBe(true);
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.pointerUp(document, { ...POINTER, clientX: 20, clientY: 10 });
  await settle();
  expect(document.documentElement.hasAttribute("data-dragging")).toBe(false);
});
