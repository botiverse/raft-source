// Behavior tests for the unified Artifact Share menu (#proj-workspace:#375).
// Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactViewerData } from "@botiverse/raft-shared";
import { ToastProvider } from "@botiverse/raft-ui";

import * as analyticsModule from "../src/analytics/track";
import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import ArtifactStandalonePage from "../src/apps/artifacts/ArtifactStandalonePage";
import ArtifactViewer from "../src/apps/artifacts/ArtifactViewer";
import ArtifactViewerPlaceholder from "../src/apps/artifacts/ArtifactViewerPlaceholder";
import PublicArtifactPage from "../src/apps/artifacts/PublicArtifactPage";
import { rememberArtifactCard } from "../src/apps/artifacts/artifactOpenIntent";
import { pageEscaped, pagePressed } from "../src/apps/artifacts/artifactPageSignals";
import { ObjectWindowContext } from "../src/features/objectWindows/objectWindowContext";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests, viewerKey } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { resetArtifactsEmbedOriginForTests, setArtifactsEmbedOrigin } from "../src/store/artifactsEmbedOrigin";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

const USER_ID = "share-menu-user";
const ID = asArtifactId("pt_fake-bundle-report");
const GROWTH_ID = asChannelId("c-growth");
const ACME = { id: "server-acme", slug: "acme", name: "Acme", avatarUrl: null };

let baseViewer: ArtifactViewerData;
const cleanups: Array<() => void> = [];
const realMatchMedia = window.matchMedia;
const realWindowShareDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "share");
const realGlobalShareDescriptor = Object.getOwnPropertyDescriptor(navigator, "share");
let copiedTexts: string[] = [];
let forwardOpenedCount = 0;

const STUB_HOST: ArtifactShareHost = {
  ForwardDialog: () => {
    forwardOpenedCount += 1;
    return <div data-testid="stub-forward-dialog">Forward</div>;
  },
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: (id) => (id === GROWTH_ID ? { id: GROWTH_ID, name: "growth", type: "private" } : null),
  conversationOf: () => null,
};

function mockPhoneMedia(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: matches && query.includes("max-width"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function selectOption(option: HTMLElement) {
  fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
  fireEvent.mouseDown(option, { button: 0 });
  fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
  fireEvent.mouseUp(option, { button: 0 });
  fireEvent.click(option, { button: 0 });
}

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("fake Artifact fixture failed to open");
  baseViewer = result.data;
});

beforeEach(() => {
  copiedTexts = [];
  forwardOpenedCount = 0;
  localStorage.clear();
  window.matchMedia = realMatchMedia;
  const clipboardStub = {
    writeText: vi.fn(async (text: string) => {
      copiedTexts.push(text);
    }),
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboardStub });
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: clipboardStub });
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "owner" } as never });
  setArtifactsEmbedOrigin("https://embed.raftusercontent.com");
  setArtifactShareHost(STUB_HOST);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  window.matchMedia = realMatchMedia;
  if (realWindowShareDescriptor) Object.defineProperty(window.navigator, "share", realWindowShareDescriptor);
  else Reflect.deleteProperty(window.navigator, "share");
  if (realGlobalShareDescriptor) Object.defineProperty(navigator, "share", realGlobalShareDescriptor);
  else Reflect.deleteProperty(navigator, "share");
  for (const fn of cleanups.splice(0).reverse()) fn();
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  resetArtifactsEmbedOriginForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  useServerStore.setState({ current: null } as never);
  signOutReaderForTests();
  localStorage.clear();
  __embedTestInternals.reset();
  window.history.replaceState(null, "", "/");
});

function installStatefulSource(initial: ArtifactViewerData) {
  let current = initial;
  const calls: Array<{ to: string; conversationId?: string; expectedLost?: number }> = [];
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: current }),
    homeChange: async (_id, target) => ({
      peopleLosingAccess: target.to === "conversation" ? 2 : 0,
      agentsLosingAccess: 0,
      capped: false,
      leavesPublic: current.card.home.kind === "public",
    }),
    changeHome: async (_id, body) => {
      calls.push(body as { to: string; conversationId?: string; expectedLost?: number });
      current = {
        ...current,
        card: {
          ...current.card,
          home:
            body.to === "public"
              ? { kind: "public" }
              : body.to === "server"
                ? { kind: "server" }
                : { kind: "conversation", conversation: { id: GROWTH_ID, name: "growth", type: "private" } },
        },
        capabilities: {
          ...current.capabilities,
          changeHome: body.to !== "public",
          unpublish: body.to === "public",
          narrowHome: body.to !== "conversation",
        },
        originalHome: body.to === "conversation" ? null : { conversationId: GROWTH_ID },
      };
      return current;
    },
  });
  return { calls, getCurrent: () => current };
}

function renderPage(data: ArtifactViewerData) {
  const source = installStatefulSource(data);
  const view = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ArtifactStandalonePage
            target={{ id: data.card.id, version: null }}
            server={ACME}
            seed={{ key: viewerKey({ id: data.card.id, version: null }), data }}
            onGo={vi.fn()}
            onPickVersion={vi.fn()}
            unavailable={<div>Unavailable</div>}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  return { view, ...source };
}

it("desktop standalone page shows [ScopeIcon + Share] with audience aria-label, copies conversation link immediately inside Share, and fires share_open once on Send (#375, #451)", async () => {
  const trackSpy = vi.spyOn(analyticsModule, "trackEvent");
  const convData: ArtifactViewerData = {
    ...baseViewer,
    card: {
      ...baseViewer.card,
      kind: "html",
      home: {
        kind: "conversation",
        conversation: { id: GROWTH_ID, name: "growth", type: "private" },
      },
    },
    capabilities: { ...baseViewer.capabilities, changeHome: true, narrowHome: true },
  };

  renderPage(convData);

  const shareBtn = screen.getByTestId("artifact-page-share");
  expect(shareBtn.textContent).toBe("Share");
  expect(shareBtn.getAttribute("aria-label")).toBe("Share · Members of #growth");
  expect(screen.queryByTestId("artifact-page-find")).toBeNull();

  // Header quick Copy link copies immediately without blocking and names who can open in the toast.
  fireEvent.click(screen.getByTestId("artifact-page-copy-link"));
  await waitFor(() => {
    expect(copiedTexts.length).toBe(1);
  });
  expect(await screen.findByText(/Link copied · Members of #growth can open/)).not.toBeNull();

  // ⋯ menu keeps Copy link, omits Who can see / Send to conversation / Embed.
  fireEvent.click(screen.getByTestId("artifact-page-menu-trigger"));
  expect(await screen.findByTestId("artifact-page-menu-copy-link")).not.toBeNull();
  expect(screen.queryByTestId("artifact-viewer-menu-visibility")).toBeNull();
  expect(screen.queryByTestId("artifact-viewer-menu-send")).toBeNull();
  expect(screen.queryByTestId("artifact-page-menu-embed")).toBeNull();

  // Title details popover keeps Who can see it read-only (not an editable dropdown button).
  fireEvent.click(screen.getByTestId("artifact-details-trigger"));
  const detailsScope = await screen.findByTestId("artifact-details-scope-body");
  expect(detailsScope.querySelector("button")).toBeNull();

  // Open Share popover -> clicking Copy link on a conversation-homed Artifact copies immediately with no guard step.
  const shareOpensBefore = () =>
    trackSpy.mock.calls.filter(([name, props]) => name === "artifact_viewer_action" && (props as { action?: string })?.action === "share_open").length;
  expect(shareOpensBefore()).toBe(0);

  fireEvent.click(shareBtn);
  expect(await screen.findByTestId("artifact-page-share-popover")).not.toBeNull();
  expect(shareOpensBefore()).toBe(1);
  expect(screen.getByTestId("artifact-share-embed")).not.toBeNull();
  fireEvent.click(screen.getByTestId("artifact-share-copy-link"));

  expect(screen.queryByTestId("artifact-share-guard")).toBeNull();
  await waitFor(() => {
    expect(copiedTexts.length).toBe(2);
    expect(screen.getByTestId("artifact-share-copy-link").textContent).toContain("Copied");
  });
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();

  // Send to conversation closes the Share popover and opens ForwardDialog without double-firing share_open.
  fireEvent.click(screen.getByTestId("artifact-share-send"));
  expect(await screen.findByTestId("stub-forward-dialog")).not.toBeNull();
  expect(forwardOpenedCount).toBe(1);
  expect(shareOpensBefore()).toBe(1);
});

it("ScopeSelect widens to server, confirms public, and narrows back to conversation while keeping Share open and returning focus", async () => {
  const convData: ArtifactViewerData = {
    ...baseViewer,
    card: {
      ...baseViewer.card,
      kind: "html",
      home: {
        kind: "conversation",
        conversation: { id: GROWTH_ID, name: "growth", type: "private" },
      },
    },
    capabilities: { ...baseViewer.capabilities, changeHome: true, narrowHome: false, unpublish: false },
    originalHome: null,
  };

  const { calls } = renderPage(convData);

  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-page-share-popover")).not.toBeNull();

  // 1) Widen conversation -> server immediately without confirmation; server avatar is aria-hidden on Share button.
  fireEvent.click(screen.getByTestId("artifact-share-scope-select"));
  selectOption(await screen.findByTestId("artifact-share-scope-server"));
  await waitFor(() => {
    expect(calls).toEqual([{ to: "server" }]);
    expect(screen.getByTestId("artifact-page-share").getAttribute("aria-label")).toBe("Share · Everyone in Acme");
  });
  expect(screen.getByTestId("artifact-page-share").querySelector("[aria-hidden='true'] [data-avatar-type='server']")).not.toBeNull();
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();

  // 2) Widen server -> public opens confirmation Dialog while Share Popover stays open behind it, then returns focus.
  fireEvent.click(screen.getByTestId("artifact-share-scope-select"));
  selectOption(await screen.findByTestId("artifact-share-scope-public"));
  expect(await screen.findByTestId("artifact-widen-public-dialog")).not.toBeNull();
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();
  // Under the confirmation, what the Artifact's page reports closes nothing.
  act(() => {
    pagePressed(null);
    pageEscaped();
  });
  expect(screen.getByTestId("artifact-widen-public-dialog")).not.toBeNull();
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();

  fireEvent.click(screen.getByTestId("artifact-home-confirm"));
  await waitFor(() => {
    expect(screen.queryByTestId("artifact-widen-public-dialog")).toBeNull();
    expect(screen.getByTestId("artifact-page-share").getAttribute("aria-label")).toBe("Share · Anyone with the link");
  });
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId("artifact-share-scope-select"));
  });

  // 3) Narrow public -> original conversation opens preview Dialog while Share stays open behind it, then returns focus.
  fireEvent.click(screen.getByTestId("artifact-share-scope-select"));
  selectOption(await screen.findByTestId("artifact-share-scope-conversation"));
  expect(await screen.findByTestId("artifact-narrow-dialog")).not.toBeNull();
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();

  const narrowConfirm = await waitFor(() => {
    const btn = screen.getByTestId("artifact-narrow-confirm") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    return btn;
  });
  fireEvent.click(narrowConfirm);
  await waitFor(() => {
    expect(screen.queryByTestId("artifact-narrow-dialog")).toBeNull();
    expect(screen.getByTestId("artifact-page-share").getAttribute("aria-label")).toBe("Share · Members of #growth");
  });
  expect(screen.getByTestId("artifact-page-share-popover")).not.toBeNull();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId("artifact-share-scope-select"));
  });
});

it("the desktop Share panel closes on a press the Artifact's page reports, and on its Esc, which it takes", async () => {
  renderPage({ ...baseViewer, card: { ...baseViewer.card, kind: "html" } });
  const page = document.createElement("div");
  page.setAttribute("data-artifact-frame", "");
  document.body.append(page);
  cleanups.push(() => page.remove());

  // The page's report alone: the focus stays where it is and no window blurs, so raft-ui's close on a blur to a frame plays no part.
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-page-share-popover")).not.toBeNull();
  act(() => {
    pagePressed(page);
  });
  await waitFor(() => expect(screen.queryByTestId("artifact-page-share-popover")).toBeNull());

  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-page-share-popover")).not.toBeNull();
  let taken = false;
  act(() => {
    taken = pageEscaped(window, page);
  });
  expect(taken).toBe(true);
  await waitFor(() => expect(screen.queryByTestId("artifact-page-share-popover")).toBeNull());
});

it("read-only conversation-homed reader copies link immediately without a guard step or scope selector (#451)", async () => {
  const readOnlyConv: ArtifactViewerData = {
    ...baseViewer,
    card: {
      ...baseViewer.card,
      home: { kind: "conversation", conversation: { id: GROWTH_ID, name: "growth", type: "private" } },
    },
    capabilities: { ...baseViewer.capabilities, changeHome: false, narrowHome: false, unpublish: false },
  };
  renderPage(readOnlyConv);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-share-readonly-who")).not.toBeNull();
  expect(screen.queryByTestId("artifact-share-scope-select")).toBeNull();

  fireEvent.click(screen.getByTestId("artifact-share-copy-link"));
  expect(screen.queryByTestId("artifact-share-guard")).toBeNull();
  await waitFor(() => {
    expect(copiedTexts.length).toBe(1);
    expect(screen.getByTestId("artifact-share-copy-link").textContent).toContain("Copied");
  });
});

it("read-only viewer states full-member/agent-owner/admin rule, side viewer uses icon-only Share, mini-window uses labelled Share, and placeholder is 1-line", async () => {
  const readOnlyServerData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, home: { kind: "server" } },
    capabilities: { ...baseViewer.capabilities, changeHome: false, narrowHome: false, unpublish: false },
  };
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: async () => ({ status: "ok", data: readOnlyServerData }),
  });

  // Side-column placeholder reserves a 1-line header on phone and desktop alike (no second-line meta row).
  rememberArtifactCard(readOnlyServerData.card);
  const placeholderView = render(
    <TestIntlProvider>
      <ArtifactViewerPlaceholder target={{ id: readOnlyServerData.card.id, version: null }} covering onClose={vi.fn()} />
    </TestIntlProvider>,
  );
  expect(placeholderView.container.querySelector("[data-artifact-meta-row]")).toBeNull();
  placeholderView.unmount();

  // Side-column viewer: icon-only Share button with audience in aria-label, no header Copy link button.
  const sideView = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ArtifactViewer
            target={{ id: readOnlyServerData.card.id, version: null }}
            source="message_card"
            expanded={false}
            covering={false}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  const sideShare = await sideView.findByTestId("artifact-viewer-share");
  expect(sideShare.textContent).toBe("");
  expect(sideShare.getAttribute("aria-label")).toBe("Share · Everyone in Acme");
  expect(sideView.queryByTestId("artifact-viewer-copy-link")).toBeNull();

  fireEvent.click(sideShare);
  expect(await sideView.findByTestId("artifact-share-readonly-who")).not.toBeNull();
  expect(sideView.getByTestId("artifact-share-readonly-reason").textContent).toBe(
    "Only a full server member who authored it, the agent's owner, or a server admin can change this.",
  );
  sideView.unmount();

  // Desktop mini-window (inWindow): labelled Share (server avatar wrapped in aria-hidden) + standalone Copy link button.
  const winView = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ObjectWindowContext.Provider value={{ name: "raft-object-window-1", doc: document, win: window, close: vi.fn() }}>
            <ArtifactViewer
              target={{ id: readOnlyServerData.card.id, version: null }}
              source="message_card"
              expanded={false}
              covering={false}
              inWindow={{ onOpenInMain: vi.fn() }}
              onClose={vi.fn()}
            />
          </ObjectWindowContext.Provider>
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  const winShare = await winView.findByTestId("artifact-viewer-share");
  expect(winShare.getAttribute("aria-label")).toBe("Share · Everyone in Acme");
  expect(winShare.querySelector("[aria-hidden='true'] [data-avatar-type='server']")).not.toBeNull();
  expect(winShare.textContent).toContain("Share");
  expect(winView.getByTestId("artifact-viewer-copy-link")).not.toBeNull();
});

it("copies embed code with inline Copied reverting after 1500ms, and warns when clipboard write fails", async () => {
  const publicHtmlData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, kind: "html", home: { kind: "public" } },
    capabilities: { ...baseViewer.capabilities, changeHome: false, unpublish: true },
  };

  vi.useFakeTimers({ shouldAdvanceTime: true });
  const first = renderPage(publicHtmlData);

  fireEvent.click(screen.getByTestId("artifact-page-share"));
  const embedRow = await screen.findByTestId("artifact-share-embed");
  expect(embedRow.textContent).toBe("Copy embed code");

  fireEvent.click(embedRow);
  await waitFor(() => {
    expect(copiedTexts.some((text) => text.includes("<iframe"))).toBe(true);
    expect(screen.getByTestId("artifact-share-embed").textContent).toBe("Copied");
  });

  act(() => {
    vi.advanceTimersByTime(1500);
  });
  expect(screen.getByTestId("artifact-share-embed").textContent).toBe("Copy embed code");
  vi.useRealTimers();
  first.view.unmount();

  // Clipboard failure shows warning toast ("Couldn't copy").
  const failingClipboard = {
    writeText: vi.fn(async () => {
      throw new Error("clipboard denied");
    }),
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: failingClipboard });
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: failingClipboard });
  const realExecCommand = document.execCommand;
  document.execCommand = vi.fn(() => false);
  try {
    renderPage(publicHtmlData);
    fireEvent.click(screen.getByTestId("artifact-page-share"));
    fireEvent.click(await screen.findByTestId("artifact-share-copy-link"));
    expect(await screen.findByText("Couldn't copy")).not.toBeNull();
    expect(copiedTexts.filter((text) => !text.includes("<iframe")).length).toBe(0);
  } finally {
    document.execCommand = realExecCommand;
  }
});

it("phone Share sheet handles #host=share-link, navigator.share (success, cross-realm AbortError, failure), and narrow ⋯ -> Share with Drawer focus return", async () => {
  mockPhoneMedia(true);

  // 1) App hostMenu share-link routes via #host=share-link immediately (even on a conversation-homed Artifact).
  const query = "?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link";
  __embedTestInternals.reset();
  window.history.replaceState(null, "", `/${query}`);
  const restoreHost = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode(query));

  const convData: ArtifactViewerData = {
    ...baseViewer,
    card: {
      ...baseViewer.card,
      home: { kind: "conversation", conversation: { id: GROWTH_ID, name: "growth", type: "channel" } },
    },
    capabilities: { ...baseViewer.capabilities, changeHome: true },
  };

  const hostPage = renderPage(convData);
  expect(screen.queryByTestId("artifact-page-meta")).toBeNull();
  const phoneShare = screen.getByTestId("artifact-page-share");
  expect(phoneShare.textContent).toBe("");
  expect(phoneShare.getAttribute("aria-label")).toBe("Share · Members of #growth");

  fireEvent.click(phoneShare);
  expect(await screen.findByTestId("artifact-share-sheet")).not.toBeNull();
  fireEvent.click(screen.getByTestId("artifact-share-other-apps"));
  expect(screen.queryByTestId("artifact-share-guard")).toBeNull();
  expect(window.location.hash).toBe("#host=share-link");
  hostPage.view.unmount();
  restoreHost();
  __embedTestInternals.reset();
  window.history.replaceState(null, "", "/");

  // 2) Mobile browser navigator.share (conversation-homed): runs immediately with no guard; cross-realm AbortError is silent, failure toasts, success closes Drawer.
  const shareCalls: Array<{ title?: string; url?: string }> = [];
  let nextShareOutcome: "ok" | "abort" | "fail" = "abort";
  const shareStub = vi.fn(async (payload: { title?: string; url?: string }) => {
    shareCalls.push(payload);
    if (nextShareOutcome === "abort") {
      // Cross-realm-like object (not instanceof Error) from another window's navigator.share.
      throw { name: "AbortError" };
    }
    if (nextShareOutcome === "fail") {
      throw new Error("share sheet failed");
    }
  });
  Object.defineProperty(window.navigator, "share", { configurable: true, value: shareStub });
  Object.defineProperty(navigator, "share", { configurable: true, value: shareStub });

  const serverData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, home: { kind: "server" } },
    capabilities: { ...baseViewer.capabilities, changeHome: true },
  };
  const mobilePage = renderPage(convData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-share-sheet")).not.toBeNull();

  // AbortError -> silent, sheet stays open, no guard and no error toast.
  fireEvent.click(await screen.findByTestId("artifact-share-other-apps"));
  expect(screen.queryByTestId("artifact-share-guard")).toBeNull();
  await waitFor(() => {
    expect(shareCalls.length).toBe(1);
  });
  expect(screen.queryByText("Share failed")).toBeNull();
  expect(screen.getByTestId("artifact-share-sheet")).not.toBeNull();

  // Non-abort error -> polite error toast ("Share failed").
  nextShareOutcome = "fail";
  fireEvent.click(screen.getByTestId("artifact-share-other-apps"));
  expect(await screen.findByText("Share failed")).not.toBeNull();

  // Success -> closes Share sheet.
  nextShareOutcome = "ok";
  fireEvent.click(screen.getByTestId("artifact-share-other-apps"));
  await waitFor(() => {
    expect(shareCalls.length).toBe(3);
    expect(screen.queryByTestId("artifact-share-sheet")).toBeNull();
  });
  mobilePage.view.unmount();

  // 3) Narrow phone ArtifactViewer folds Share into ⋯ -> Share, keeps Drawer open behind public confirm, and returns focus inside Drawer.
  installStatefulSource(serverData);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const narrow = this.getAttribute("data-testid") === "artifact-viewer-header" || this.getAttribute("data-testid") === "artifact-viewer";
    return {
      width: narrow ? 140 : 320,
      height: 44,
      top: 0,
      left: 0,
      bottom: 44,
      right: narrow ? 140 : 320,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });

  render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ArtifactViewer
            target={{ id: serverData.card.id, version: null }}
            source="message_card"
            expanded={false}
            covering
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );

  const menuTrigger = await screen.findByTestId("artifact-viewer-menu-trigger");
  expect(screen.queryByTestId("artifact-viewer-share")).toBeNull();
  fireEvent.click(menuTrigger);

  const foldedShareItem = await screen.findByTestId("artifact-viewer-menu-share-panel");
  fireEvent.click(foldedShareItem);

  const drawer = await screen.findByTestId("artifact-share-sheet");
  expect(drawer).not.toBeNull();

  fireEvent.click(screen.getByTestId("artifact-share-scope-select"));
  selectOption(await screen.findByTestId("artifact-share-scope-public"));
  expect(await screen.findByTestId("artifact-widen-public-dialog")).not.toBeNull();
  expect(screen.getByTestId("artifact-share-sheet")).not.toBeNull();

  fireEvent.click(screen.getByTestId("artifact-home-cancel"));
  await waitFor(() => {
    expect(screen.queryByTestId("artifact-widen-public-dialog")).toBeNull();
  });
  expect(screen.getByTestId("artifact-share-sheet")).not.toBeNull();
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByTestId("artifact-share-scope-select"));
  });
  rectSpy.mockRestore();
});

// shortcut-test: artifact-find
it("⋮ menu omits Find in page and Share file on both standalone page and side viewer while Ctrl+F / ⌘F still opens find (#408)", async () => {
  const canShareStub = vi.fn(() => true);
  const shareStub = vi.fn(async () => {});
  const realWindowCanShare = Object.getOwnPropertyDescriptor(window.navigator, "canShare");
  const realGlobalCanShare = Object.getOwnPropertyDescriptor(navigator, "canShare");
  Object.defineProperty(window.navigator, "canShare", { configurable: true, value: canShareStub });
  Object.defineProperty(navigator, "canShare", { configurable: true, value: canShareStub });
  Object.defineProperty(window.navigator, "share", { configurable: true, value: shareStub });
  Object.defineProperty(navigator, "share", { configurable: true, value: shareStub });
  cleanups.push(() => {
    if (realWindowCanShare) Object.defineProperty(window.navigator, "canShare", realWindowCanShare);
    else Reflect.deleteProperty(window.navigator, "canShare");
    if (realGlobalCanShare) Object.defineProperty(navigator, "canShare", realGlobalCanShare);
    else Reflect.deleteProperty(navigator, "canShare");
  });

  const htmlData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, kind: "html", home: { kind: "server" } },
  };

  // 1) Standalone page: wait for framed find target to mount (`data-find-offered="true"`), then inspect ⋮.
  const pageView = renderPage(htmlData);
  await waitFor(() => {
    expect(screen.getByTestId("artifact-page-layout").getAttribute("data-find-offered")).toBe("true");
  });

  fireEvent.click(screen.getByTestId("artifact-page-menu-trigger"));
  const pageCopyItem = await screen.findByTestId("artifact-page-menu-copy-link");
  expect(screen.getByTestId("artifact-viewer-menu-download")).not.toBeNull();
  expect(screen.queryByTestId("artifact-viewer-menu-find")).toBeNull();
  expect(screen.queryByTestId("artifact-page-menu-share")).toBeNull();
  expect(screen.queryByTestId("artifact-viewer-menu-share")).toBeNull();
  const pageMenu = pageCopyItem.closest('[role="menu"]');
  expect(pageMenu).not.toBeNull();
  expect(pageMenu?.textContent).not.toContain("Find in page");
  expect(pageMenu?.textContent).not.toContain("Share file");
  expect(pageMenu?.firstElementChild?.getAttribute("role")).not.toBe("separator");

  // Close ⋮, then verify Ctrl+F and ⌘F still open the find bar and Esc closes it.
  fireEvent.keyDown(pageCopyItem, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByTestId("artifact-page-menu-copy-link")).toBeNull();
  });

  const pageFocusSurface = screen.getByTestId("artifact-page-layout").closest("[data-artifact-focus]") as HTMLElement;
  expect(pageFocusSurface).not.toBeNull();
  fireEvent.keyDown(pageFocusSurface, { key: "f", ctrlKey: true });
  const findInput = await screen.findByTestId("artifact-find-input");
  expect(screen.getByTestId("artifact-find-bar")).not.toBeNull();
  fireEvent.keyDown(findInput, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByTestId("artifact-find-bar")).toBeNull();
  });

  const realWindowPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform");
  const realGlobalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(window.navigator, "platform", { configurable: true, value: "MacIntel" });
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  cleanups.push(() => {
    if (realWindowPlatform) Object.defineProperty(window.navigator, "platform", realWindowPlatform);
    else Reflect.deleteProperty(window.navigator, "platform");
    if (realGlobalPlatform) Object.defineProperty(navigator, "platform", realGlobalPlatform);
    else Reflect.deleteProperty(navigator, "platform");
  });
  fireEvent.keyDown(pageFocusSurface, { key: "f", metaKey: true });
  expect(await screen.findByTestId("artifact-find-bar")).not.toBeNull();
  if (realWindowPlatform) Object.defineProperty(window.navigator, "platform", realWindowPlatform);
  else Reflect.deleteProperty(window.navigator, "platform");
  if (realGlobalPlatform) Object.defineProperty(navigator, "platform", realGlobalPlatform);
  else Reflect.deleteProperty(navigator, "platform");
  pageView.view.unmount();

  // 2) Side-column viewer: Open in new page remains, Find in page and Share file are absent, Ctrl+F opens find.
  installStatefulSource(htmlData);
  const viewerView = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ArtifactViewer
            target={{ id: htmlData.card.id, version: null }}
            source="message_card"
            expanded={false}
            covering={false}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );

  await waitFor(() => {
    expect(viewerView.getByTestId("artifact-viewer-layout").getAttribute("data-find-offered")).toBe("true");
  });

  fireEvent.click(viewerView.getByTestId("artifact-viewer-menu-trigger"));
  const viewerOpenItem = await viewerView.findByTestId("artifact-viewer-menu-open-in-new-page");
  expect(viewerView.getByTestId("artifact-viewer-menu-copy-link")).not.toBeNull();
  expect(viewerView.getByTestId("artifact-viewer-menu-download")).not.toBeNull();
  expect(viewerView.queryByTestId("artifact-viewer-menu-find")).toBeNull();
  expect(viewerView.queryByTestId("artifact-viewer-menu-share")).toBeNull();
  const viewerMenu = viewerOpenItem.closest('[role="menu"]');
  expect(viewerMenu?.textContent).not.toContain("Find in page");
  expect(viewerMenu?.textContent).not.toContain("Share file");

  fireEvent.keyDown(viewerOpenItem, { key: "Escape" });
  await waitFor(() => {
    expect(viewerView.queryByTestId("artifact-viewer-menu-copy-link")).toBeNull();
  });

  const viewerFocusSurface = viewerView.getByTestId("artifact-viewer-layout").closest("[data-artifact-focus]") as HTMLElement;
  fireEvent.keyDown(viewerFocusSurface, { key: "f", ctrlKey: true });
  expect(await viewerView.findByTestId("artifact-find-bar")).not.toBeNull();
  viewerView.unmount();

  // 3) Wide desktop ArtifactViewer (>= 560px, e.g. /artifacts home or expanded): Share renders [<ScopeIcon> Share].
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("data-testid") === "artifact-viewer") {
      return { x: 0, y: 0, width: 960, height: 720, top: 0, right: 960, bottom: 720, left: 0, toJSON: () => ({}) } as DOMRect;
    }
    return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) } as DOMRect;
  });
  cleanups.push(() => rectSpy.mockRestore());

  installStatefulSource(htmlData);
  const wideViewer = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <ArtifactViewer
            target={{ id: htmlData.card.id, version: null }}
            source="home"
            expanded={false}
            covering={false}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  const wideShare = await wideViewer.findByTestId("artifact-viewer-share");
  await waitFor(() => {
    expect(wideShare.textContent).toContain("Share");
  });
  expect(wideShare.querySelector("[aria-hidden='true']")).not.toBeNull();
  wideViewer.unmount();
  rectSpy.mockRestore();

  // 4) PublicArtifactPage (desktop & phone): no header magnifying-glass find button and no ⋮ Find in page item (#408).
  const knownPublic = {
    id: ID,
    title: "Public Spec",
    kind: "other" as const,
    version: { number: 2, updatedAt: "2026-11-24T00:00:00.000Z" },
  };
  const pubDesktop = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <PublicArtifactPage
            id={ID}
            version={undefined}
            reader={{ kind: "visitor", onSignIn: vi.fn() }}
            known={knownPublic}
            onUnavailable={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  expect(pubDesktop.queryByTestId("public-artifact-find")).toBeNull();
  fireEvent.click(pubDesktop.getByTestId("public-artifact-ai-menu-trigger"));
  expect(await screen.findByTestId("public-artifact-menu-copy-link")).not.toBeNull();
  expect(screen.queryByTestId("public-artifact-menu-find")).toBeNull();
  pubDesktop.unmount();

  mockPhoneMedia(true);
  const pubPhone = render(
    <TestIntlProvider>
      <ToastProvider>
        <MemoryRouter>
          <PublicArtifactPage
            id={ID}
            version={undefined}
            reader={{ kind: "visitor", onSignIn: vi.fn() }}
            known={knownPublic}
            onUnavailable={vi.fn()}
          />
        </MemoryRouter>
      </ToastProvider>
    </TestIntlProvider>,
  );
  expect(pubPhone.queryByTestId("public-artifact-find")).toBeNull();
  fireEvent.click(pubPhone.getByTestId("public-artifact-ai-menu-trigger"));
  expect(await screen.findByTestId("public-artifact-menu-copy-link")).not.toBeNull();
  expect(screen.queryByTestId("public-artifact-menu-find")).toBeNull();
  pubPhone.unmount();
});

it("phone Share sheet offers 'Send file to other apps' under 'Share to other apps' for single-file non-HTML Artifacts without conversation guard, and hides it on HTML, multi-file, desktop, canShare=false, and ⋮ (#435)", async () => {
  const realWindowCanShare = Object.getOwnPropertyDescriptor(window.navigator, "canShare");
  const realGlobalCanShare = Object.getOwnPropertyDescriptor(navigator, "canShare");
  const sharedPayloads: ShareData[] = [];
  let canShareAnswer = true;
  let nextOutcome: "ok" | "abort" | "fail" = "ok";
  const canShareStub = vi.fn(() => canShareAnswer);
  const shareStub = vi.fn(async (payload: ShareData) => {
    sharedPayloads.push(payload);
    if (nextOutcome === "abort") throw { name: "AbortError" };
    if (nextOutcome === "fail") throw new Error("share failed");
  });
  Object.defineProperty(window.navigator, "canShare", { configurable: true, value: canShareStub });
  Object.defineProperty(navigator, "canShare", { configurable: true, value: canShareStub });
  Object.defineProperty(window.navigator, "share", { configurable: true, value: shareStub });
  Object.defineProperty(navigator, "share", { configurable: true, value: shareStub });
  cleanups.push(() => {
    if (realWindowCanShare) Object.defineProperty(window.navigator, "canShare", realWindowCanShare);
    else Reflect.deleteProperty(window.navigator, "canShare");
    if (realGlobalCanShare) Object.defineProperty(navigator, "canShare", realGlobalCanShare);
    else Reflect.deleteProperty(navigator, "canShare");
  });

  const pdfConvData: ArtifactViewerData = {
    ...baseViewer,
    card: {
      ...baseViewer.card,
      title: "Q3 Contract",
      kind: "pdf",
      facts: { sizeBytes: 1200, fileCount: 1, pages: 2 },
      home: { kind: "conversation", conversation: { id: GROWTH_ID, name: "growth", type: "private" } },
    },
    files: [{ path: "contract.pdf", kind: "pdf", sizeBytes: 1200, entry: true }],
  };

  let readBytesCalls = 0;
  let failReadBytes = false;
  const installWithReadBytes = (data: ArtifactViewerData) => {
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      viewer: async () => ({ status: "ok", data }),
      readBytes: async () => {
        readBytesCalls += 1;
        if (failReadBytes) throw { status: 500, code: "INTERNAL_ERROR" };
        return new Blob(["%PDF-1.7"], { type: "application/pdf" });
      },
    });
    return render(
      <TestIntlProvider>
        <ToastProvider>
          <MemoryRouter>
            <ArtifactStandalonePage
              target={{ id: data.card.id, version: null }}
              server={ACME}
              seed={{ key: viewerKey({ id: data.card.id, version: null }), data }}
              onGo={vi.fn()}
              onPickVersion={vi.fn()}
              unavailable={<div>Unavailable</div>}
            />
          </MemoryRouter>
        </ToastProvider>
      </TestIntlProvider>,
    );
  };

  // 1) Desktop never shows "Send file to other apps" and never pre-reads bytes.
  mockPhoneMedia(false);
  const desktopView = installWithReadBytes(pdfConvData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-page-share-popover")).not.toBeNull();
  expect(screen.queryByTestId("artifact-share-other-apps")).toBeNull();
  expect(screen.queryByTestId("artifact-share-send-file")).toBeNull();
  expect(readBytesCalls).toBe(0);
  desktopView.unmount();

  // 2) Phone single-file PDF in a private channel: shown right under "Share to other apps",
  // bypasses conversation guard, calls navigator.share({ files }) directly, handles abort/error/success.
  mockPhoneMedia(true);
  const phonePdf = installWithReadBytes(pdfConvData);
  // ⋮ menu still omits file sharing.
  fireEvent.click(screen.getByTestId("artifact-page-menu-trigger"));
  expect(await screen.findByTestId("artifact-page-menu-copy-link")).not.toBeNull();
  expect(screen.queryByTestId("artifact-page-menu-share")).toBeNull();
  expect(screen.queryByTestId("artifact-share-send-file")).toBeNull();
  fireEvent.keyDown(screen.getByTestId("artifact-page-menu-copy-link"), { key: "Escape" });

  fireEvent.click(screen.getByTestId("artifact-page-share"));
  const otherAppsRow = await screen.findByTestId("artifact-share-other-apps");
  const sendFileRow = await screen.findByTestId("artifact-share-send-file");
  expect(otherAppsRow.textContent).toBe("Share to other apps");
  expect(sendFileRow.textContent).toBe("Send as file");
  // Placed right after "Share to other apps".
  expect(otherAppsRow.nextElementSibling).toBe(sendFileRow);
  await waitFor(() => {
    expect((sendFileRow as HTMLButtonElement).disabled).toBe(false);
  });

  // AbortError -> silent, sheet stays open, no conversation guard triggered.
  nextOutcome = "abort";
  fireEvent.click(sendFileRow);
  expect(screen.queryByTestId("artifact-share-guard")).toBeNull();
  await waitFor(() => {
    expect(sharedPayloads.length).toBe(1);
  });
  expect(sharedPayloads[0]!.files?.[0]?.name).toBe("Q3 Contract.pdf");
  expect(sharedPayloads[0]!.files?.[0]?.type).toBe("application/pdf");
  expect(screen.queryByText("Share failed")).toBeNull();
  expect(screen.getByTestId("artifact-share-sheet")).not.toBeNull();

  // Non-abort error -> error toast.
  nextOutcome = "fail";
  fireEvent.click(sendFileRow);
  expect(await screen.findByText("Share failed")).not.toBeNull();

  // Success -> closes Share drawer.
  nextOutcome = "ok";
  fireEvent.click(sendFileRow);
  await waitFor(() => {
    expect(sharedPayloads.length).toBe(3);
    expect(screen.queryByTestId("artifact-share-sheet")).toBeNull();
  });
  phonePdf.unmount();

  // 3) Read failure -> tapping "Send file to other apps" shows error toast without throwing.
  failReadBytes = true;
  const failedReadView = installWithReadBytes(pdfConvData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  const failedBtn = (await screen.findByTestId("artifact-share-send-file")) as HTMLButtonElement;
  await waitFor(() => {
    expect(failedBtn.disabled).toBe(false);
  });
  fireEvent.click(failedBtn);
  expect(await screen.findByText("Share failed")).not.toBeNull();
  failedReadView.unmount();
  failReadBytes = false;

  // 4) Single-file HTML Artifact -> link-only (no "Send file to other apps").
  const singleHtmlData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, kind: "html", facts: { sizeBytes: 800, fileCount: 1 }, home: { kind: "server" } },
    files: [{ path: "index.html", kind: "html", sizeBytes: 800, entry: true }],
  };
  const phoneHtml = installWithReadBytes(singleHtmlData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-share-other-apps")).not.toBeNull();
  expect(screen.queryByTestId("artifact-share-send-file")).toBeNull();
  phoneHtml.unmount();

  // 5) Multi-file non-HTML Artifact -> link-only.
  const multiMdData: ArtifactViewerData = {
    ...baseViewer,
    card: { ...baseViewer.card, kind: "markdown", facts: { sizeBytes: 1200, fileCount: 2 }, home: { kind: "server" } },
    files: [
      { path: "a.md", kind: "markdown", sizeBytes: 600, entry: true },
      { path: "b.md", kind: "markdown", sizeBytes: 600, entry: false },
    ],
  };
  const phoneMultiMd = installWithReadBytes(multiMdData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-share-other-apps")).not.toBeNull();
  expect(screen.queryByTestId("artifact-share-send-file")).toBeNull();
  phoneMultiMd.unmount();

  // 6) navigator.canShare({ files }) === false -> hidden.
  canShareAnswer = false;
  const noCanShareView = installWithReadBytes(pdfConvData);
  fireEvent.click(screen.getByTestId("artifact-page-share"));
  expect(await screen.findByTestId("artifact-share-other-apps")).not.toBeNull();
  expect(screen.queryByTestId("artifact-share-send-file")).toBeNull();
  noCanShareView.unmount();
});
