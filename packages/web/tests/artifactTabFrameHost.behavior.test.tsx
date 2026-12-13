/**
 * Artifact workspace tab FrameHostLayer, LRU eviction fresh-ticket reload, and
 * find-bar-before-comment-card Escape order (#proj-workspace:#476, #proj-workspace:#479 A4).
 */
import "./helpers/domSetup";
import { createContext, useContext, useEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { FrameLocation } from "@botiverse/porthole";
import type { PortholeFrameProps } from "@botiverse/porthole/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactId, ArtifactViewerData, ArtifactWebFrame } from "@botiverse/raft-shared";

import { FrameHostLayer, FrameHostProvider, getActiveFrameHostController } from "../src/components/layout/frameHost";
import { emitExternalLeave } from "../src/utils/externalLeave";
import { asTabId } from "../src/workspace/tabId";
import { tabModuleFor } from "../src/workspace/tabModule";
import type { TabState } from "../src/workspace/tabModule";
import { contentHostOf, setContentDomainForTests } from "../src/apps/artifacts/artifactContentDomain";
import { ArtifactFindBar, ArtifactFindProvider } from "../src/apps/artifacts/ArtifactFindBar";
import { useArtifactFind, useArtifactFindFrame } from "../src/apps/artifacts/artifactFind";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { ensureArtifactTabModule } from "../src/apps/artifacts/artifactTabModule";
import { artifactHostBelongsToContainer } from "../src/apps/artifacts/artifactTabContext";
import { loadArtifactTabViews } from "../src/apps/artifacts/artifactViewerChunk";
import { resetViewerFramesForTests } from "../src/apps/artifacts/artifactViewerFrame";
import { useDismissable } from "../src/apps/artifacts/useArtifactDismiss";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

interface MockLocator {
  locate: () => Promise<FrameLocation>;
}

const locatorState = vi.hoisted(() => ({
  mountedCount: 0,
  unmountedCount: 0,
  locatedUrls: [] as string[],
  generations: [] as number[],
  deferLoad: false,
  pendingCompleteLoad: null as null | (() => void),
}));

const MockLocatorContext = createContext<MockLocator | null>(null);

vi.mock("@botiverse/porthole/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@botiverse/porthole/react")>();
  return {
    ...original,
    PortholeProvider: ({ locator, children }: { locator?: MockLocator; children?: React.ReactNode }) => (
      <MockLocatorContext.Provider value={locator ?? null}>{children}</MockLocatorContext.Provider>
    ),
    PortholeFrame: (props: PortholeFrameProps) => {
      const locator = useContext(MockLocatorContext);
      const { onOutcome, generation = 0, title } = props;
      useEffect(() => {
        locatorState.mountedCount += 1;
        locatorState.generations.push(generation);
        let cancelled = false;
        void locator?.locate().then((loc) => {
          if (cancelled) return;
          locatorState.locatedUrls.push(loc.url);
          if (locatorState.deferLoad) {
            locatorState.pendingCompleteLoad = () => {
              if (!cancelled) onOutcome?.({ state: "loaded" });
            };
          } else {
            onOutcome?.({ state: "loaded" });
          }
        });
        return () => {
          cancelled = true;
          locatorState.unmountedCount += 1;
        };
      }, [locator, generation, onOutcome]);
      return <iframe title={title} sandbox="" tabIndex={-1} data-testid="fake-porthole-iframe" />;
    },
  };
});

vi.mock("../src/objects/objectWatch", () => ({
  watchObject: () => () => {},
  useStandaloneObjectWatchSocket: () => {},
}));

const USER_ID = "artifact-tab-framehost-user";
const FRAMED_ID = asArtifactId("pt_00000000-0000-4000-8000-000000000042");
const CONTENT_DOMAIN = "content.example.test";
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };

const STUB_SHARE_HOST: ArtifactShareHost = {
  ForwardDialog: () => null,
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: () => null,
  conversationOf: () => null,
};

let framedData: ArtifactViewerData;

function mockRect(element: Element, left: number, top: number, width: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({ left, top, width, height }),
    }),
  });
}

function makeTicket(id: ArtifactId, seq: number): ArtifactWebFrame {
  const origin = `https://${contentHostOf(id, CONTENT_DOMAIN)}`;
  return {
    url: `${origin}/_raft/open?ticket=once-${seq}`,
    door: `${origin}/__porthole/door/_raft?ticket=door-${seq}`,
    origin,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    instanceVersion: "v1-test",
  };
}

function makeTab(overrides: Partial<TabState<"artifact">> = {}): TabState<"artifact"> {
  return {
    tabId: asTabId("tab-artifact-framehost"),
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

beforeAll(async () => {
  await loadArtifactTabViews();
  const result = await fakeArtifactSource.viewer({ id: asArtifactId("pt_fake-bundle-report"), version: null });
  if (result.status !== "ok") throw new Error("fake Artifact fixture failed to open");
  framedData = {
    ...result.data,
    card: { ...result.data.card, id: FRAMED_ID },
  };
});

beforeEach(() => {
  localStorage.clear();
  locatorState.mountedCount = 0;
  locatorState.unmountedCount = 0;
  locatorState.locatedUrls = [];
  locatorState.generations = [];
  locatorState.deferLoad = false;
  locatorState.pendingCompleteLoad = null;
  resetViewerFramesForTests();
  setContentDomainForTests(CONTENT_DOMAIN);
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  setArtifactShareHost(STUB_SHARE_HOST);
  ensureArtifactTabModule();
});

afterEach(() => {
  cleanup();
  resetViewerFramesForTests();
  setContentDomainForTests(null);
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  signOutReaderForTests();
  localStorage.clear();
});

const NOOP_REGISTER_ESCAPE = () => () => {};

function TabHarness({
  tab,
  maxHiddenEntries,
  focusPane,
  forwardEscape,
}: {
  tab: TabState<"artifact">;
  maxHiddenEntries?: number;
  focusPane: () => void;
  forwardEscape: () => void;
}) {
  const mod = tabModuleFor("artifact")!;
  const Provider = mod.Provider!;
  const Content = mod.Content;
  return (
    <TestIntlProvider>
      <FrameHostProvider maxHiddenEntries={maxHiddenEntries}>
        <div className="relative" data-testid="workspace-row">
          <Provider tab={tab}>
            <Content
              tab={tab}
              registerEscape={NOOP_REGISTER_ESCAPE}
              forwardEscape={forwardEscape}
              focusPane={focusPane}
            />
          </Provider>
          <FrameHostLayer />
        </div>
      </FrameHostProvider>
    </TestIntlProvider>
  );
}

it("mounts Artifact tab frames in FrameHostLayer without reload on hide/show and maps hosted frame events back to the tab", async () => {
  let ticketSeq = 0;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: framedData }),
    frame: async (id) => makeTicket(id, ++ticketSeq),
  });

  const focusPane = vi.fn();
  const forwardEscape = vi.fn();
  const view = render(
    <TabHarness tab={makeTab({ visible: true })} maxHiddenEntries={8} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );

  const slot = await screen.findByTestId("artifact-frame-slot");
  const content = screen.getByTestId("artifact-tab-content");
  const layer = document.querySelector("[data-frame-host-layer]")!;
  mockRect(layer, 0, 0, 1200, 800);
  mockRect(slot, 400, 80, 600, 600);

  const iframe = await screen.findByTestId("fake-porthole-iframe");
  await waitFor(() => {
    expect(locatorState.locatedUrls).toHaveLength(1);
  });

  // Frame sits in FrameHostLayer, NOT inside artifact-tab-content; only FrameSlot lives in content.
  expect(content.contains(slot)).toBe(true);
  expect(content.contains(iframe)).toBe(false);
  expect(layer.contains(iframe)).toBe(true);

  const hostedFrameRoot = iframe.closest("[data-artifact-frame]")!;
  expect(artifactHostBelongsToContainer(content, hostedFrameRoot)).toBe(true);

  // External press/escape from this tab's hosted frame route to this tab's pane.
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "press", host: hostedFrameRoot, view: window });
    emitExternalLeave({ area: "artifact-frame", kind: "escape", host: hostedFrameRoot, view: window });
  });
  expect(focusPane).toHaveBeenCalledTimes(1);
  expect(forwardEscape).toHaveBeenCalledTimes(1);

  // An unrelated hosted entry in another pane must NOT route to this tab.
  const otherEntry = document.createElement("div");
  otherEntry.setAttribute("data-frame-host-entry", "artifact:other@1#0:x");
  const otherFrame = document.createElement("div");
  otherFrame.setAttribute("data-artifact-frame", "");
  otherEntry.append(otherFrame);
  layer.append(otherEntry);
  expect(artifactHostBelongsToContainer(content, otherFrame)).toBe(false);
  act(() => {
    emitExternalLeave({ area: "artifact-frame", kind: "press", host: otherFrame, view: window });
    emitExternalLeave({ area: "artifact-frame", kind: "escape", host: otherFrame, view: window });
  });
  expect(focusPane).toHaveBeenCalledTimes(1);
  expect(forwardEscape).toHaveBeenCalledTimes(1);
  otherEntry.remove();

  // Hiding and showing the tab keeps the exact same hosted iframe DOM node without re-locating.
  view.rerender(
    <TabHarness tab={makeTab({ visible: false })} maxHiddenEntries={8} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );
  view.rerender(
    <TabHarness tab={makeTab({ visible: true })} maxHiddenEntries={8} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );
  expect(screen.getByTestId("fake-porthole-iframe")).toBe(iframe);
  expect(locatorState.mountedCount).toBe(1);
  expect(locatorState.locatedUrls).toHaveLength(1);
});

it("fetches a fresh one-time content link when an evicted Artifact tab frame is shown again", async () => {
  let ticketSeq = 0;
  locatorState.deferLoad = true;
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: framedData }),
    frame: async (id) => makeTicket(id, ++ticketSeq),
  });

  const focusPane = vi.fn();
  const forwardEscape = vi.fn();
  const view = render(
    <TabHarness tab={makeTab({ visible: true })} maxHiddenEntries={0} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );

  // Measure the slot as visible BEFORE PortholeFrame completes its first load and clears `busy`.
  const slot = await screen.findByTestId("artifact-frame-slot");
  const layer = document.querySelector("[data-frame-host-layer]")!;
  mockRect(layer, 0, 0, 1200, 800);
  mockRect(slot, 400, 80, 600, 600);
  act(() => {
    getActiveFrameHostController()?.remeasureAllSlots();
  });

  await screen.findByTestId("fake-porthole-iframe");
  await waitFor(() => {
    expect(locatorState.locatedUrls).toHaveLength(1);
    expect(locatorState.pendingCompleteLoad).not.toBeNull();
  });
  expect(locatorState.locatedUrls[0]).toContain("ticket=once-1");

  // Complete load while visible -> clears `busy` without evicting.
  locatorState.deferLoad = false;
  act(() => {
    locatorState.pendingCompleteLoad?.();
    locatorState.pendingCompleteLoad = null;
  });

  // Hide the tab so FrameHost LRU (maxHiddenEntries=0) evicts the idle hosted frame.
  view.rerender(
    <TabHarness tab={makeTab({ visible: false })} maxHiddenEntries={0} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );
  act(() => {
    getActiveFrameHostController()?.flushEvictions();
  });
  await waitFor(() => {
    expect(screen.queryByTestId("fake-porthole-iframe")).toBeNull();
  });
  expect(locatorState.unmountedCount).toBe(1);

  // Show the tab again: FrameHost re-registers and remounts PortholeFrame, which MUST request
  // a brand-new one-time ticket (ticket=once-2) instead of reusing ticket=once-1.
  view.rerender(
    <TabHarness tab={makeTab({ visible: true })} maxHiddenEntries={0} focusPane={focusPane} forwardEscape={forwardEscape} />,
  );
  act(() => {
    getActiveFrameHostController()?.remeasureAllSlots();
  });

  await screen.findByTestId("fake-porthole-iframe");
  await waitFor(() => {
    expect(locatorState.locatedUrls).toHaveLength(2);
  });
  expect(locatorState.locatedUrls[1]).toContain("ticket=once-2");
  expect(locatorState.locatedUrls[1]).not.toBe(locatorState.locatedUrls[0]);
  expect(locatorState.generations).toEqual([0, 1]);
});

it("closes an open Find bar before a comment card on Escape when focus is inside the comment box (A4)", async () => {
  const harnessRef: {
    latestChange: ((open: boolean, details?: { reason?: string; event?: Event; cancel?: () => void }) => void) | null;
    openFind: (() => void) | null;
  } = { latestChange: null, openFind: null };
  const cardClosed = vi.fn();

  function FindAndCardHarness() {
    const [cardOpen, setCardOpen] = useState(true);
    const find = useArtifactFind();
    useArtifactFindFrame({
      key: "a4-test",
      state: "ready",
      find: async () => ({ active: 1, total: 1, capped: false }),
      clear: () => {},
    });
    const { change } = useDismissable(cardOpen, {
      surface: "selection-composer",
      element: () => null,
      close: () => {
        cardClosed();
        setCardOpen(false);
      },
    });
    useEffect(() => {
      harnessRef.openFind = find?.openBar ?? null;
      harnessRef.latestChange = change;
    });
    return (
      <div data-artifact-focus="">
        <ArtifactFindBar />
        {cardOpen ? <div data-testid="mock-comment-card">Card open</div> : null}
      </div>
    );
  }

  render(
    <TestIntlProvider>
      <ArtifactFindProvider>
        <FindAndCardHarness />
      </ArtifactFindProvider>
    </TestIntlProvider>,
  );

  act(() => {
    harnessRef.openFind?.();
  });
  expect(await screen.findByTestId("artifact-find-bar")).toBeTruthy();
  expect(screen.getByTestId("mock-comment-card")).toBeTruthy();

  // IME Escape cancels Popover close without closing Find bar or comment card.
  const imeCancel = vi.fn();
  const imeEvent = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true });
  act(() => {
    harnessRef.latestChange?.(false, { reason: "escape-key", event: imeEvent, cancel: imeCancel });
  });
  expect(imeCancel).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("artifact-find-bar")).toBeTruthy();
  expect(screen.getByTestId("mock-comment-card")).toBeTruthy();

  const handledEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  handledEvent.preventDefault();
  const handledCancel = vi.fn();
  act(() => {
    harnessRef.latestChange?.(false, { reason: "escape-key", event: handledEvent, cancel: handledCancel });
  });
  expect(handledCancel).not.toHaveBeenCalled();
  expect(screen.getByTestId("artifact-find-bar")).toBeTruthy();
  expect(screen.getByTestId("mock-comment-card")).toBeTruthy();

  // First real Escape: cancels Popover close, closes Find bar first, keeps comment card open.
  const firstCancel = vi.fn();
  const firstEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  act(() => {
    harnessRef.latestChange?.(false, { reason: "escape-key", event: firstEscape, cancel: firstCancel });
  });
  expect(firstCancel).toHaveBeenCalledTimes(1);
  expect(firstEscape.defaultPrevented).toBe(true);
  expect(screen.queryByTestId("artifact-find-bar")).toBeNull();
  expect(screen.getByTestId("mock-comment-card")).toBeTruthy();
  expect(cardClosed).not.toHaveBeenCalled();

  // Second Escape (Find bar already closed): closes the comment card.
  const secondCancel = vi.fn();
  const secondEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  act(() => {
    harnessRef.latestChange?.(false, { reason: "escape-key", event: secondEscape, cancel: secondCancel });
  });
  expect(secondCancel).not.toHaveBeenCalled();
  expect(cardClosed).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("mock-comment-card")).toBeNull();
});
