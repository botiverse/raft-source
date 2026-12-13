/**
 * Artifact workspace tab module (#proj-workspace:#476, contract `workspace/tabModule.ts`):
 * - Registers `"artifact"` idempotently with `workspace/tabModule` and deduplicates by `artifactId`.
 * - Answers all nine module questions through one per-tab `Provider`:
 *   live title (reflects in-place renames), F11 neutral unavailable (hides title & kind),
 *   actionable Retry on load failure, `closed` on self-delete, `fixed` background layer for
 *   Porthole-framed kinds vs `inline` for drawn kinds, background unread comments / newer-version dot
 *   clearing on `tab.visible`, `registerEscape` inner-layer closing without clearing drafts, and
 *   Porthole cross-origin `onPress` -> `focusPane` / unconsumed `onEscape` -> `forwardEscape`.
 */
import "./helpers/domSetup";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { asArtifactCommentId, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactViewerData } from "@botiverse/raft-shared";

import { emitExternalLeave } from "../src/utils/externalLeave";
import { asTabId } from "../src/workspace/tabId";
import { tabKeyOf, tabModuleFor } from "../src/workspace/tabModule";
import type { TabAvailability, TabBackground, TabLabel, TabNew, TabState } from "../src/workspace/tabModule";
import { ArtifactTabContent, ArtifactTabFailedView, ArtifactTabSurfaceRuntime, ArtifactTabToolRowView } from "../src/apps/artifacts/ArtifactTabViews";
import { surfaceEntry } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { DismissableInstance } from "../src/apps/artifacts/artifactDismissSurfaces";
import { openDismissable } from "../src/apps/artifacts/useArtifactDismiss";
import { closeOnExternalLeave } from "../src/apps/artifacts/useCloseOnExternalLeave";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { artifactTabModule, ensureArtifactTabModule } from "../src/apps/artifacts/artifactTabModule";
import { loadArtifactTabViews } from "../src/apps/artifacts/artifactViewerChunk";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

// Avoid mounting real Porthole iframes in happy-dom while keeping the real ArtifactSurface / ArtifactContent tree.
vi.mock("../src/apps/artifacts/ArtifactFrame", () => ({
  default: function MockArtifactFrame() {
    return <div data-artifact-frame="" data-testid="mock-artifact-frame">Framed page</div>;
  },
}));

const watchListeners = new Map<string, Set<(signal: string) => void>>();
vi.mock("../src/objects/objectWatch", () => ({
  watchObject: (kind: string, id: string, listener: (signal: string) => void) => {
    const key = `${kind}:${id}`;
    let set = watchListeners.get(key);
    if (!set) {
      set = new Set();
      watchListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  },
  useStandaloneObjectWatchSocket: () => {},
}));

function emitObjectWatch(kind: string, id: string, signal: string): void {
  const listeners = watchListeners.get(`${kind}:${id}`);
  if (!listeners) return;
  for (const listener of [...listeners]) listener(signal);
}

const USER_ID = "artifact-tab-module-user";
const FRAMED_ID = asArtifactId("pt_fake-bundle-report");
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };

const STUB_SHARE_HOST: ArtifactShareHost = {
  ForwardDialog: () => null,
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: () => null,
  conversationOf: () => null,
};

let framedData: ArtifactViewerData;
let textData: ArtifactViewerData;

beforeAll(async () => {
  // Warm the deferred tab views module once so tests verify synchronous and async paths cleanly.
  await loadArtifactTabViews();
  // Ensure the direct exports type-match the deferred module shape.
  expect(ArtifactTabSurfaceRuntime).toBeTruthy();
  expect(ArtifactTabToolRowView).toBeTruthy();
  expect(ArtifactTabContent).toBeTruthy();
  expect(ArtifactTabFailedView).toBeTruthy();

  const result = await fakeArtifactSource.viewer({ id: FRAMED_ID, version: null });
  if (result.status !== "ok") throw new Error("fake Artifact fixture failed to open");
  framedData = result.data;
  textData = {
    ...framedData,
    card: { ...framedData.card, id: asArtifactId("pt_11111111-1111-4111-8111-111111111111"), kind: "text", title: "Release notes.txt" },
    files: [{ path: "notes.txt", kind: "text", size: 64, entry: true }],
  };
});

beforeEach(() => {
  localStorage.clear();
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  setArtifactShareHost(STUB_SHARE_HOST);
  setArtifactSourceForTests(fakeArtifactSource);
  ensureArtifactTabModule();
});

afterEach(() => {
  cleanup();
  watchListeners.clear();
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  signOutReaderForTests();
  localStorage.clear();
});

function makeTab(overrides: Partial<TabState<"artifact">> = {}): TabState<"artifact"> {
  return {
    tabId: asTabId("tab-artifact-1"),
    ref: { kind: "artifact", artifactId: FRAMED_ID },
    openSeq: 1,
    beside: false,
    front: true,
    visible: true,
    paneFocused: true,
    maximized: false,
    layout: "wide",
    ...overrides,
  };
}

interface ShellCapture {
  mountCount: number;
  label: TabLabel | null;
  hasToolRow: boolean;
  tabNew: TabNew;
  availability: TabAvailability | null;
  background: TabBackground | null;
  escapeStack: Array<(event: KeyboardEvent) => boolean>;
  forwardEscape: ReturnType<typeof vi.fn<() => void>>;
  focusPane: ReturnType<typeof vi.fn<() => void>>;
  handFocus: ReturnType<typeof vi.fn<() => void>>;
  closeTab: ReturnType<typeof vi.fn<() => void>>;
  shellPointerDown: ReturnType<typeof vi.fn<() => void>>;
}

function createCapture(): ShellCapture {
  return {
    mountCount: 0,
    label: null,
    hasToolRow: false,
    tabNew: null,
    availability: null,
    background: null,
    escapeStack: [],
    forwardEscape: vi.fn<() => void>(),
    focusPane: vi.fn<() => void>(),
    handFocus: vi.fn<() => void>(),
    closeTab: vi.fn<() => void>(),
    shellPointerDown: vi.fn<() => void>(),
  };
}

function SimulatedPane({ tab, capture }: { tab: TabState<"artifact">; capture: ShellCapture }) {
  useEffect(() => {
    capture.mountCount += 1;
  }, [capture]);

  const mod = tabModuleFor("artifact")!;
  const label = mod.useLabel(tab);
  const hasToolRow = mod.useHasToolRow ? mod.useHasToolRow(tab) : Boolean(mod.ToolRow);
  const tabNew = mod.useNew ? mod.useNew(tab) : null;
  const availability = mod.useAvailability(tab);
  const background = mod.useBackground ? mod.useBackground(tab) : { layer: "inline" };

  capture.label = label;
  capture.hasToolRow = hasToolRow;
  capture.tabNew = tabNew;
  capture.availability = availability;
  capture.background = background;

  const registerEscape = (handler: (event: KeyboardEvent) => boolean) => {
    capture.escapeStack.push(handler);
    return () => {
      const idx = capture.escapeStack.indexOf(handler);
      if (idx >= 0) capture.escapeStack.splice(idx, 1);
    };
  };

  const ToolRow = mod.ToolRow;
  const Content = mod.Content;

  return (
    <div data-testid="simulated-pane" onPointerDown={capture.shellPointerDown}>
      {hasToolRow && ToolRow ? <ToolRow tab={tab} handFocus={capture.handFocus} /> : null}
      {availability.state === "unavailable" ? (
        <div data-testid="shell-unavailable">{availability.message}</div>
      ) : availability.state === "actionable" ? (
        <div data-testid="shell-actionable">{availability.view({ closeTab: capture.closeTab })}</div>
      ) : availability.state === "closed" ? (
        <div data-testid="shell-closed" />
      ) : background !== null ? (
        <Content
          tab={tab}
          registerEscape={registerEscape}
          forwardEscape={capture.forwardEscape}
          focusPane={capture.focusPane}
        />
      ) : (
        <div data-testid="shell-loading" />
      )}
    </div>
  );
}

function renderArtifactTab(tab: TabState<"artifact">, capture: ShellCapture) {
  const Provider = tabModuleFor("artifact")!.Provider!;
  return render(
    <TestIntlProvider>
      <Provider tab={tab}>
        <SimulatedPane tab={tab} capture={capture} />
      </Provider>
    </TestIntlProvider>,
  );
}

it("registers the artifact module idempotently and deduplicates by artifactId across version/file/comment", () => {
  ensureArtifactTabModule();
  expect(tabModuleFor("artifact")).toBe(artifactTabModule);

  const baseKey = tabKeyOf({ kind: "artifact", artifactId: FRAMED_ID });
  expect(baseKey).toBe(`artifact:${FRAMED_ID}`);
  expect(tabKeyOf({ kind: "artifact", artifactId: `  ${FRAMED_ID}  ` })).toBe(baseKey);
  expect(tabKeyOf({ kind: "artifact", artifactId: FRAMED_ID, version: 2, file: "sub.html", commentId: "c1", openComments: true })).toBe(baseKey);
  expect(tabKeyOf({ kind: "artifact", artifactId: "pt_other" })).not.toBe(baseKey);
});

it("loads framed vs drawn kinds into fixed vs inline background layers without remounting Provider children, updates label on rename, and closes on self-delete", async () => {
  const capture = createCapture();
  const tab = makeTab();
  const view = renderArtifactTab(tab, capture);

  await waitFor(() => {
    expect(capture.availability?.state).toBe("ready");
  });
  expect(capture.mountCount).toBe(1);
  expect(capture.hasToolRow).toBe(true);
  expect(capture.background?.layer).toBe("fixed");
  expect(capture.label).toMatchObject({ source: "object", title: framedData.card.title });
  expect(await screen.findByTestId("artifact-tab-tool-row")).toBeTruthy();
  expect(await screen.findByTestId("artifact-tab-content")).toBeTruthy();

  // Verify direct React rendering (no portals): React synthetic events inside ToolRow and Content bubble to SimulatedPane.
  fireEvent.pointerDown(screen.getByTestId("artifact-tab-tool-row"));
  fireEvent.pointerDown(screen.getByTestId("artifact-tab-content"));
  expect(capture.shellPointerDown).toHaveBeenCalledTimes(2);

  // Opening Share from the toolbar calls handFocus.
  fireEvent.click(screen.getByTestId("artifact-viewer-share"));
  expect(capture.handFocus).toHaveBeenCalledTimes(1);

  // Rename updates tab label live via ArtifactSurface's actions.view.
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  fireEvent.click(await screen.findByTestId("artifact-viewer-menu-rename"));
  expect(capture.handFocus).toHaveBeenCalledTimes(2);
  const input = await screen.findByTestId("artifact-rename-input");
  fireEvent.change(input, { target: { value: "Renamed live tab" } });
  fireEvent.click(screen.getByTestId("artifact-rename-save"));
  await waitFor(() => {
    expect(capture.label).toMatchObject({ source: "object", title: "Renamed live tab" });
  });

  // Self-delete transitions availability to `closed` without remounting Provider children.
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  fireEvent.click(await screen.findByTestId("artifact-viewer-menu-delete"));
  fireEvent.click(await screen.findByRole("button", { name: /delete artifact/i }));
  await waitFor(() => {
    expect(capture.availability?.state).toBe("closed");
  });
  expect(capture.mountCount).toBe(1);
  view.unmount();

  // Non-framed (text) Artifact uses `inline` background layer.
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: textData }),
    readText: async () => "hello world",
  });
  const textCapture = createCapture();
  renderArtifactTab(makeTab({ ref: { kind: "artifact", artifactId: textData.card.id } }), textCapture);
  await waitFor(() => {
    expect(textCapture.availability?.state).toBe("ready");
  });
  expect(textCapture.background).toEqual({ layer: "inline" });
});

it("enforces F11 neutral unavailable (hiding title) and actionable retry on transient failure", async () => {
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "unavailable" }),
  });
  const unavailCapture = createCapture();
  const unavailView = renderArtifactTab(makeTab(), unavailCapture);
  await waitFor(() => {
    expect(unavailCapture.availability?.state).toBe("unavailable");
  });
  expect(unavailCapture.hasToolRow).toBe(false);
  expect(unavailCapture.label).toMatchObject({ source: "object", title: null });
  expect(screen.getByTestId("shell-unavailable").textContent).toBeTruthy();
  unavailView.unmount();

  let calls = 0;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      return { status: "ok", data: framedData };
    },
  });
  const retryCapture = createCapture();
  renderArtifactTab(makeTab(), retryCapture);
  await waitFor(() => {
    expect(retryCapture.availability?.state).toBe("actionable");
  });
  // Before retry succeeds, `useBackground` stays `null` so the shell does not lock a framed Artifact to `inline`.
  expect(retryCapture.background).toBeNull();
  fireEvent.click(screen.getByTestId("artifact-tab-retry"));
  await waitFor(() => {
    expect(retryCapture.availability?.state).toBe("ready");
  });
  expect(retryCapture.background?.layer).toBe("fixed");
});

it("handles Porthole cross-origin press -> focusPane, unconsumed Escape -> forwardEscape, and focus/pane-scoped registerEscape", async () => {
  const capture = createCapture();
  const tab = makeTab();
  renderArtifactTab(tab, capture);

  await waitFor(() => {
    expect(capture.availability?.state).toBe("ready");
  });
  const frameEl = await screen.findByTestId("mock-artifact-frame");
  // Wait for ArtifactTabContentInner's passive mount effects (`registerEscape` and `onExternalLeave`)
  // to flush before emitting cross-origin leave events; RTL's `waitFor` disables act and settles via
  // `setTimeout(0)`, which can beat React Scheduler's `setImmediate` passive-effect flush under load.
  await waitFor(() => {
    expect(capture.escapeStack.length).toBeGreaterThan(0);
  });

  // Press inside Porthole frame focuses this tab's pane.
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "press", host: frameEl, view: window });
  });
  expect(capture.focusPane).toHaveBeenCalledTimes(1);

  // Unconsumed Escape inside Porthole frame forwards to the tab shell.
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "escape", host: frameEl, view: window });
  });
  expect(capture.forwardEscape).toHaveBeenCalledTimes(1);

  // A card open in another pane's dismissal scope must NOT be closed by this pane's Escape.
  const otherPaneClose = vi.fn();
  const otherScope = Symbol("other-pane");
  const removeOtherCard = openDismissable(
    { element: () => null, close: otherPaneClose, card: true, scope: otherScope },
    document,
    { id: otherScope },
  );

  // Opening comments panel: move focus outside the panel first; Escape while focus is OUTSIDE comments panel
  // must NOT close it (matches useArtifactSurfaceKeyDown).
  fireEvent.click(screen.getByTestId("artifact-viewer-comments-toggle"));
  const commentsPanel = await screen.findByTestId("artifact-comments-panel");
  expect(capture.escapeStack.length).toBeGreaterThan(0);

  screen.getByTestId("artifact-tab-content").focus();
  let consumed = false;
  act(() => {
    consumed = capture.escapeStack.at(-1)!(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(consumed).toBe(false);
  expect(otherPaneClose).not.toHaveBeenCalled();
  expect(screen.getByTestId("artifact-comments-panel")).toBeTruthy();

  // Moving focus INSIDE comments panel: an IME composition Escape is swallowed (`true`) without closing the panel.
  const focusableInComments = commentsPanel.querySelector<HTMLElement>("button, textarea, input, [tabindex]") ?? commentsPanel;
  focusableInComments.focus();
  act(() => {
    consumed = capture.escapeStack.at(-1)!(new KeyboardEvent("keydown", { key: "Escape", isComposing: true }));
  });
  expect(consumed).toBe(true);
  expect(screen.getByTestId("artifact-comments-panel")).toBeTruthy();

  // Normal Escape inside comments panel closes comments and returns focus to the Comments toggle inside ToolRow.
  const commentsToggle = screen.getByTestId("artifact-viewer-comments-toggle");
  act(() => {
    consumed = capture.escapeStack.at(-1)!(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(consumed).toBe(true);
  expect(otherPaneClose).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId("artifact-comments-panel")).toBeNull());
  expect(document.activeElement).toBe(commentsToggle);

  act(() => {
    consumed = capture.escapeStack.at(-1)!(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(consumed).toBe(false);
  removeOtherCard();
});

it("tracks newer version & unread comments arriving while hidden and clears on visible; re-open with openComments opens the list", async () => {
  const nextComment: ArtifactComment = {
    id: asArtifactCommentId("c_00000000-0000-4000-8000-000000000001"),
    version: framedData.card.version,
    target: { kind: "artifact" },
    replyTo: null,
    author: { type: "agent", id: "other-agent", name: "kirby", displayName: "Kirby", avatarUrl: null },
    body: [{ type: "text", text: "Looks good" }],
    images: [],
    createdAt: "2026-11-29T01:00:00Z",
    editedAt: null,
    deletedAt: null,
    resolvedAt: null,
    resolvedBy: null,
  };
  let currentComments: ArtifactComment[] = [];
  let latestVersion = framedData.card.latestVersion;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    getComments: async () => ({ comments: currentComments, olderCursor: null, review: null }),
    getMessageArtifactRefs: async (targets) => targets.map((t) => ({
      status: "ok",
      card: {
        ...framedData.card,
        id: t.id,
        version: t.version ?? latestVersion,
        latestVersion,
      },
    })),
  });

  // Verify openComments on re-open (`openSeq` bump) opens the comment list.
  const capture = createCapture();
  const tab1 = makeTab({ visible: true, openSeq: 1 });
  const Provider = tabModuleFor("artifact")!.Provider!;
  const view = render(
    <TestIntlProvider>
      <Provider tab={tab1}>
        <SimulatedPane tab={tab1} capture={capture} />
      </Provider>
    </TestIntlProvider>,
  );

  await waitFor(() => {
    expect(capture.availability?.state).toBe("ready");
  });
  expect(capture.tabNew).toBeNull();
  expect(screen.queryByTestId("artifact-comments-panel")).toBeNull();

  // Re-open same tab with `openComments: true` and bumped `openSeq`.
  const tab2 = makeTab({
    visible: true,
    openSeq: 2,
    ref: { kind: "artifact", artifactId: FRAMED_ID, openComments: true },
  });
  view.rerender(
    <TestIntlProvider>
      <Provider tab={tab2}>
        <SimulatedPane tab={tab2} capture={capture} />
      </Provider>
    </TestIntlProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId("artifact-comments-panel")).toBeTruthy();
  });

  // Hide the tab: initially tabNew is null.
  const hiddenTab = makeTab({ visible: false, openSeq: 2, ref: tab2.ref });
  view.rerender(
    <TestIntlProvider>
      <Provider tab={hiddenTab}>
        <SimulatedPane tab={hiddenTab} capture={capture} />
      </Provider>
    </TestIntlProvider>,
  );
  expect(capture.tabNew).toBeNull();

  // Publish a newer version while hidden -> `{ dot: true }`.
  latestVersion = framedData.card.latestVersion + 1;
  act(() => {
    emitObjectWatch("artifact", FRAMED_ID, "version");
  });
  await waitFor(() => {
    expect(capture.tabNew).toEqual({ dot: true });
  });

  // Receive a comment from another actor while hidden -> `{ count: 1 }` wins over `{ dot: true }`.
  currentComments = [nextComment];
  act(() => {
    emitObjectWatch("artifact", FRAMED_ID, "comments");
  });
  await waitFor(() => {
    expect(capture.tabNew).toEqual({ count: 1 });
  });

  // Make the tab visible again -> clears `tabNew` to `null`.
  const visibleAgain = makeTab({ visible: true, openSeq: 2, ref: tab2.ref });
  view.rerender(
    <TestIntlProvider>
      <Provider tab={visibleAgain}>
        <SimulatedPane tab={visibleAgain} capture={capture} />
      </Provider>
    </TestIntlProvider>,
  );
  await waitFor(() => {
    expect(capture.tabNew).toBeNull();
  });
});

it("does not show a false newer-version dot when opened in the background pinned to an older version", async () => {
  const pinnedOld: ArtifactViewerData = {
    ...framedData,
    card: { ...framedData.card, version: 1, latestVersion: framedData.card.latestVersion },
  };
  let latestVersion = pinnedOld.card.latestVersion;
  let refCalls = 0;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: pinnedOld }),
    getComments: async () => ({ comments: [], olderCursor: null, review: null }),
    getMessageArtifactRefs: async (targets) => {
      refCalls += 1;
      return targets.map((t) => ({
        status: "ok",
        card: { ...pinnedOld.card, id: t.id, version: t.version ?? latestVersion, latestVersion },
      }));
    },
  });

  const capture = createCapture();
  renderArtifactTab(
    makeTab({ visible: false, ref: { kind: "artifact", artifactId: FRAMED_ID, version: 1 } }),
    capture,
  );
  // Wait for both `ready` and `ArtifactTabSurfaceRuntime`'s passive mount effects (`watchObject` +
  // `liveStore.set`) to flush: RTL's `waitFor` settles via `setTimeout(0)` with act off, which can
  // beat React Scheduler's `setImmediate` passive-effect flush under load and drop subsequent pings.
  await waitFor(() => {
    expect(capture.availability?.state).toBe("ready");
    expect(watchListeners.get(`artifact:${FRAMED_ID}`)?.size ?? 0).toBeGreaterThan(0);
  });

  // Even after a version ping at the already-known latestVersion finishes refetching, no false dot appears.
  await act(async () => {
    emitObjectWatch("artifact", FRAMED_ID, "version");
  });
  await waitFor(() => {
    expect(refCalls).toBeGreaterThan(0);
  });
  expect(capture.tabNew).toBeNull();

  // Only a genuinely newer version (> latestVersion) triggers `{ dot: true }`.
  latestVersion = pinnedOld.card.latestVersion + 1;
  await act(async () => {
    emitObjectWatch("artifact", FRAMED_ID, "version");
  });
  await waitFor(() => {
    expect(capture.tabNew).toEqual({ dot: true });
  });
});

it("keeps live surfaceEntry getters with scope, isolates non-modal popovers per pane, and opens comment list when commentId is passed alone", async () => {
  // (1) surfaceEntry with scope must keep live getters (never freeze them via object spread).
  const latest: { current: DismissableInstance } = {
    current: { surface: "page-button-box", element: () => null, close: () => {} },
  };
  const entry = surfaceEntry(latest, Symbol("pane-a"));
  expect(entry.pressKeepsWords).toBe(false);
  latest.current = { surface: "selection-composer", element: () => null, close: () => {} };
  expect(entry.pressKeepsWords).toBe(true);

  // (2) Non-modal popovers (closeOnExternalLeave) scoped to pane A ignore Escape from pane B's frame,
  // but a pointer press in pane B's frame is a click outside pane A's popover and still closes it.
  const paneAHost = document.createElement("div");
  paneAHost.setAttribute("data-artifact-frame", "");
  const paneBHost = document.createElement("div");
  paneBHost.setAttribute("data-artifact-frame", "");
  const paneAClose = vi.fn();
  const stopPopover = closeOnExternalLeave(document, paneAClose, {
    id: Symbol("pane-a"),
    ownsHost: (host) => host === paneAHost,
  });
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "escape", host: paneBHost, view: window });
  });
  expect(paneAClose).not.toHaveBeenCalled();
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "press", host: paneBHost, view: window });
  });
  expect(paneAClose).toHaveBeenCalledTimes(1);
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "escape", host: paneAHost, view: window });
  });
  expect(paneAClose).toHaveBeenCalledTimes(2);
  stopPopover();

  // (3) Opening a tab with `commentId` alone (matching artifactLegacyOpener.ts:107) opens the comment list.
  const capture = createCapture();
  renderArtifactTab(
    makeTab({
      ref: { kind: "artifact", artifactId: FRAMED_ID, commentId: "c_00000000-0000-4000-8000-000000000001" },
    }),
    capture,
  );
  await waitFor(() => {
    expect(screen.getByTestId("artifact-comments-panel")).toBeTruthy();
  });
});
