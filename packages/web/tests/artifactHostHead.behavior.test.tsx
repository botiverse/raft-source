import "./helpers/domSetup";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { artifactLinkId, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactSettled, ArtifactViewerData, ArtifactWebBacklinks } from "@botiverse/raft-shared";

import { __embedTestInternals, __setEmbedModeForTests, HOST_STATE_EVENT } from "../src/embed";
import { ArtifactPageLoadingLayout } from "../src/apps/artifacts/ArtifactLinkLoading";
import ArtifactPermalink from "../src/apps/artifacts/ArtifactPermalink";
import ArtifactStandalonePage from "../src/apps/artifacts/ArtifactStandalonePage";
import PublicArtifactPage from "../src/apps/artifacts/PublicArtifactPage";
import { ArtifactViewerMenu } from "../src/apps/artifacts/ArtifactViewerMenu";
import { ObjectWindowContext } from "../src/features/objectWindows/objectWindowContext";
import { HOST_TOOLBAR_ROOM } from "../src/apps/artifacts/artifactHostToolbar";
import { rememberRecentArtifact } from "../src/apps/artifacts/artifactRecentStore";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { viewerKey, setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

const USER_ID = "host-head-user";
const ID = asArtifactId("pt_fake-bundle-report");
const RECENT_CURRENT_ID = asArtifactId("pt_11111111-1111-4111-8111-111111111111");
const RECENT_OTHER_ID = asArtifactId("pt_22222222-2222-4222-8222-222222222222");
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };

let viewerData: ArtifactViewerData;
let backlinksFixture: ArtifactWebBacklinks;
const cleanups: Array<() => void> = [];
const realMatchMedia = window.matchMedia;

const SETTLED_FIXTURE: ArtifactSettled = {
  by: { type: "agent", id: "a1", name: "remy", displayName: "Remy", avatarUrl: null },
  at: "2026-11-22T12:00:00Z",
  version: 1,
};

const STUB_SHARE_HOST: ArtifactShareHost = {
  ForwardDialog: () => null,
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: () => null,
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

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("fake Artifact fixture failed to open");
  viewerData = result.data;
  backlinksFixture = {
    documents: {
      items: [{ ...viewerData.card, id: RECENT_OTHER_ID, title: "Launch plan" }],
      total: 1,
      capped: false,
    },
    discussions: { items: [], total: 0, capped: false },
  };
});

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = realMatchMedia;
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  setArtifactShareHost(STUB_SHARE_HOST);
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
  });
});

afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  for (const fn of cleanups.splice(0).reverse()) fn();
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  signOutReaderForTests();
  localStorage.clear();
  __embedTestInternals.reset();
  window.history.replaceState(null, "", "/");
});

function installHostMode(query: string) {
  __embedTestInternals.reset();
  window.history.replaceState(null, "", `/${query}`);
  const mode = __embedTestInternals.parseEmbedMode(query);
  cleanups.push(__setEmbedModeForTests(mode));
}

function seedFor(data: ArtifactViewerData) {
  return { key: viewerKey({ id: data.card.id, version: null }), data };
}

function renderStandalone(data: ArtifactViewerData, onGo = vi.fn(), onPickVersion = vi.fn()) {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactStandalonePage
          target={{ id: data.card.id, version: null }}
          server={ACME}
          seed={seedFor(data)}
          onGo={onGo}
          onPickVersion={onPickVersion}
          unavailable={<div>Unavailable</div>}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

it("hostHead=56 draws identical one-line height and layout in loading and loaded states without min-w-30 (#proj-workspace:#383)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostConversation=conv-1&hostHead=56");

  const loadingView = render(
    <TestIntlProvider>
      <ArtifactPageLoadingLayout hostShell testId="artifact-page-loading">
        <div>Splash</div>
      </ArtifactPageLoadingLayout>
    </TestIntlProvider>,
  );
  const loadingPage = loadingView.getByTestId("artifact-page-loading");
  expect(loadingPage.style.getPropertyValue("--shell-header-height")).toBe("56px");
  expect(loadingPage.style.getPropertyValue("--header-height")).toBe("56px");
  expect(loadingPage.style.getPropertyValue("--header-height-short")).toBe("56px");
  expect(loadingPage.style.getPropertyValue("--bar-button-size")).toBe("");
  expect(loadingPage.style.getPropertyValue("--control-icon-size")).toBe("");
  const loadingBar = loadingPage.querySelector<HTMLElement>("[data-embed-shell='host']");
  expect(loadingBar?.getAttribute("data-host-head")).toBe("56");
  expect(loadingBar?.hasAttribute("data-host-head-compact")).toBe(false);
  expect(loadingBar?.className.includes(HOST_TOOLBAR_ROOM)).toBe(false);
  expect(loadingBar?.querySelector("[data-slot='panel-header-content']")?.className.includes("min-w-30")).toBe(false);
  expect(loadingPage.querySelector("[data-artifact-meta-row]")).toBeNull();
  loadingView.unmount();

  const loadedView = renderStandalone(viewerData);
  const loadedPage = loadedView.getByTestId("artifact-page");
  expect(loadedPage.style.getPropertyValue("--shell-header-height")).toBe("56px");
  expect(loadedPage.style.getPropertyValue("--header-height")).toBe("56px");
  expect(loadedPage.style.getPropertyValue("--header-height-short")).toBe("56px");
  expect(loadedPage.style.getPropertyValue("--bar-button-size")).toBe("");

  const toolbar = loadedView.getByTestId("artifact-page-toolbar");
  expect(toolbar.getAttribute("data-host-head")).toBe("56");
  expect(toolbar.hasAttribute("data-host-head-compact")).toBe(false);
  expect(toolbar.className.includes(HOST_TOOLBAR_ROOM)).toBe(false);
  expect(toolbar.querySelector("[data-slot='panel-header-content']")?.className.includes("min-w-30")).toBe(false);
  expect(loadedView.queryByTestId("artifact-page-meta")).toBeNull();

  const detailsTrigger = loadedView.getByTestId("artifact-details-trigger");
  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-backlinks-chip")).not.toBeNull();
  });
  fireEvent.click(detailsTrigger);
  expect(loadedView.getByTestId("artifact-details")).not.toBeNull();
});

it("hostHead=44 locks 44px height and sets compact desktop icon/hit tokens in loading and loaded states", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostHead=44");

  const loadingView = render(
    <TestIntlProvider>
      <ArtifactPageLoadingLayout hostShell testId="artifact-page-loading">
        <div>Splash</div>
      </ArtifactPageLoadingLayout>
    </TestIntlProvider>,
  );
  const loadingPage = loadingView.getByTestId("artifact-page-loading");
  expect(loadingPage.style.getPropertyValue("--shell-header-height")).toBe("44px");
  expect(loadingPage.style.getPropertyValue("--header-height")).toBe("44px");
  expect(loadingPage.style.getPropertyValue("--header-height-short")).toBe("44px");
  expect(loadingPage.style.getPropertyValue("--bar-button-size")).toBe("28px");
  expect(loadingPage.style.getPropertyValue("--bar-button-radius")).toBe("6px");
  expect(loadingPage.style.getPropertyValue("--control-height")).toBe("34px");
  expect(loadingPage.style.getPropertyValue("--control-icon-size")).toBe("18px");
  expect(loadingPage.style.getPropertyValue("--bar-icon-size")).toBe("18px");
  expect(loadingPage.style.getPropertyValue("--control-hit-inset")).toBe("5px");
  const loadingBar = loadingPage.querySelector<HTMLElement>("[data-embed-shell='host']");
  expect(loadingBar?.hasAttribute("data-host-head-compact")).toBe(true);
  expect(loadingPage.querySelector("[data-artifact-meta-row]")).toBeNull();
  loadingView.unmount();

  const loadedView = renderStandalone(viewerData);
  const loadedPage = loadedView.getByTestId("artifact-page");
  expect(loadedPage.style.getPropertyValue("--shell-header-height")).toBe("44px");
  expect(loadedPage.style.getPropertyValue("--bar-button-size")).toBe("28px");
  expect(loadedPage.style.getPropertyValue("--control-icon-size")).toBe("18px");
  expect(loadedPage.style.getPropertyValue("--bar-icon-size")).toBe("18px");
  expect(loadedPage.style.getPropertyValue("--control-hit-inset")).toBe("5px");
  const toolbar = loadedView.getByTestId("artifact-page-toolbar");
  expect(toolbar.getAttribute("data-host-head")).toBe("44");
  expect(toolbar.hasAttribute("data-host-head-compact")).toBe(true);
  expect(loadedView.queryByTestId("artifact-page-meta")).toBeNull();
  expect(loadedView.getByTestId("artifact-details-trigger")).not.toBeNull();

  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-backlinks-chip")).not.toBeNull();
  });
});

it("without hostHead (single-pane phone) renders the one-line ownBar header with details trigger while legacy hostShell without ownBar keeps meta row (#375)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser");

  const loadingView = render(
    <TestIntlProvider>
      <ArtifactPageLoadingLayout hostShell testId="artifact-page-loading">
        <div>Splash</div>
      </ArtifactPageLoadingLayout>
    </TestIntlProvider>,
  );
  const loadingPage = loadingView.getByTestId("artifact-page-loading");
  expect(loadingPage.style.getPropertyValue("--shell-header-height")).toBe("");
  const loadingBar = loadingPage.querySelector<HTMLElement>("[data-embed-shell='host']");
  expect(loadingBar?.getAttribute("data-host-head")).toBeNull();
  expect(loadingBar?.hasAttribute("data-host-head-compact")).toBe(false);
  expect(loadingBar?.className.includes(HOST_TOOLBAR_ROOM)).toBe(true);
  expect(loadingPage.querySelector("[data-slot='panel-heading']")).not.toBeNull();
  expect(loadingPage.querySelector("[data-artifact-meta-row]")).toBeNull();
  loadingView.unmount();

  const loadedView = renderStandalone(viewerData);
  const toolbar = loadedView.getByTestId("artifact-page-toolbar");
  expect(toolbar.getAttribute("data-host-head")).toBeNull();
  expect(toolbar.className.includes(HOST_TOOLBAR_ROOM)).toBe(true);
  expect(loadedView.queryByTestId("artifact-page-meta")).toBeNull();
  expect(loadedView.getByTestId("artifact-details-trigger")).not.toBeNull();

  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-page-title")).not.toBeNull();
  });
  loadedView.unmount();

  // Legacy hostShell without hostMenu (`!ownBar`): native draws the title bar above, so the toolbar row keeps meta.
  installHostMode("?embed=raft-settings-v1&shell=host");
  const legacyView = renderStandalone(viewerData);
  expect(legacyView.getByTestId("artifact-page-meta")).not.toBeNull();
});

it("hostHead + hostConversation shows recent list in details popover instead of mounting ArtifactRecentTitle", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostConversation=conv-1&hostHead=56");
  const now = Date.now();
  const currentData: ArtifactViewerData = {
    ...viewerData,
    card: { ...viewerData.card, id: RECENT_CURRENT_ID },
  };
  rememberRecentArtifact(USER_ID, ACME.id, "conv-1", {
    id: artifactLinkId(RECENT_CURRENT_ID),
    title: currentData.card.title,
    version: currentData.card.version,
    openedAt: now,
  }, now);
  rememberRecentArtifact(USER_ID, ACME.id, "conv-1", {
    id: artifactLinkId(RECENT_OTHER_ID),
    title: "Launch plan",
    version: 1,
    openedAt: now - 10_000,
  }, now);

  const onGo = vi.fn();
  const loadedView = renderStandalone(currentData, onGo);
  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-backlinks-chip")).not.toBeNull();
  });
  expect(loadedView.queryByTestId("artifact-viewer-recent-trigger")).toBeNull();

  fireEvent.click(loadedView.getByTestId("artifact-details-trigger"));
  const recentList = loadedView.getByTestId("artifact-details").querySelector('ul[data-testid="artifact-details-recent"]');
  expect(recentList).not.toBeNull();
  const otherRow = recentList?.querySelector<HTMLButtonElement>(`[data-artifact-recent="${artifactLinkId(RECENT_OTHER_ID)}"]`) ?? null;
  expect(otherRow).not.toBeNull();
  // No version: picking one opens its latest, which says nothing about its version (#proj-mobile:#440).
  expect(otherRow?.textContent).not.toMatch(/v1/);
  expect(otherRow?.getAttribute("aria-label")).not.toMatch(/version/i);
  if (otherRow) fireEvent.click(otherRow);
  expect(onGo).toHaveBeenCalledWith(expect.stringContaining(artifactLinkId(RECENT_OTHER_ID)));
});

it("phone split-pane (hostHead + max-width<768px) shows Settled + Backlinks beside version tag and opens phone sheets", async () => {
  mockPhoneMedia(true);
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostHead=44");

  const multiVersionData: ArtifactViewerData = {
    ...viewerData,
    card: {
      ...viewerData.card,
      version: 2,
      latestVersion: 2,
      settled: { ...SETTLED_FIXTURE, version: 2 },
    },
    versions: [
      { number: 2, note: "Second cut", publisher: SETTLED_FIXTURE.by, createdAt: "2026-11-22T12:00:00Z", changedPaths: ["index.html"] },
      { number: 1, note: "Initial cut", publisher: SETTLED_FIXTURE.by, createdAt: "2026-11-21T12:00:00Z", changedPaths: ["index.html"] },
    ],
  };

  const loadedView = renderStandalone(multiVersionData);
  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-backlinks-chip")).not.toBeNull();
  });
  expect(loadedView.getByTestId("artifact-settled-tag")).not.toBeNull();

  fireEvent.click(loadedView.getByTestId("artifact-backlinks-chip"));
  expect(loadedView.getByTestId("artifact-backlinks-sheet")).not.toBeNull();
  fireEvent.keyDown(loadedView.getByTestId("artifact-backlinks-sheet"), { key: "Escape" });

  fireEvent.click(loadedView.getByTestId("artifact-version-badge"));
  expect(loadedView.getByTestId("artifact-version-sheet")).not.toBeNull();
});

it("ArtifactPermalink unavailable state applies hostHead=44 sizing and renders host Back under ownBar without back=host", () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostHead=44");

  const view = render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactPermalink
          id="not-a-valid-artifact-id"
          version={undefined}
          onOpen={vi.fn()}
          enterServer={async () => false}
          locateFrom={async () => null}
          enterLocated={() => null}
          onGo={vi.fn()}
          onShowVersion={vi.fn()}
          onLeave={vi.fn()}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  const page = view.getByTestId("artifact-permalink");
  expect(page.style.getPropertyValue("--shell-header-height")).toBe("44px");
  expect(page.style.getPropertyValue("--control-icon-size")).toBe("18px");
  expect(page.style.getPropertyValue("--bar-icon-size")).toBe("18px");
  expect(page.style.getPropertyValue("--control-hit-inset")).toBe("5px");

  const toolbar = view.getByTestId("artifact-permalink-toolbar");
  expect(toolbar.getAttribute("data-host-head")).toBe("44");
  expect(toolbar.hasAttribute("data-host-head-compact")).toBe(true);
  expect(toolbar.hasAttribute("data-own-bar")).toBe(true);
  expect(view.getByTestId("artifact-page-host-back")).not.toBeNull();
});

it("App WebView ⋯ menu keeps Desktop mode and omits Open in browser in 1.31 while still marking hostToolbar=1 (#proj-mobile:#366)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostHead=56");
  const loadedView = renderStandalone(viewerData);
  await waitFor(() => {
    expect(loadedView.getByTestId("artifact-page-menu-trigger")).not.toBeNull();
  });
  expect(loadedView.queryByTestId("artifact-page-host-open-in-browser")).toBeNull();
  expect(new URL(window.location.href).searchParams.get("hostToolbar")).toBe("1");
  expect(new URL(window.location.href).searchParams.get("hostOpenInBrowser")).toBeNull();

  fireEvent.click(loadedView.getByTestId("artifact-page-menu-trigger"));
  expect(await loadedView.findByTestId("artifact-page-menu-host-desktop-mode")).not.toBeNull();
  expect(loadedView.queryByTestId("artifact-page-menu-host-open-in-browser")).toBeNull();
});

it("App WebView PublicArtifactPage leaves hostToolbar and hostOpenInBrowser unset so Mobile keeps its native fallback bar and Desktop mode (#proj-mobile:#364)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostHead=56");
  const view = render(
    <TestIntlProvider>
      <MemoryRouter>
        <PublicArtifactPage
          id={artifactLinkId(viewerData.card.id)}
          version={undefined}
          reader={{ kind: "signedIn", onBack: vi.fn(), back: null }}
          onUnavailable={vi.fn()}
          known={{
            id: viewerData.card.id,
            title: viewerData.card.title,
            kind: viewerData.card.kind,
            version: { number: viewerData.card.version, updatedAt: viewerData.card.updatedAt },
            attribution: { kind: "raft" },
          }}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  await view.findByTestId("public-artifact-header");
  expect(view.queryByTestId("artifact-page-host-open-in-browser")).toBeNull();
  expect(new URL(window.location.href).searchParams.get("hostToolbar")).toBeNull();
  expect(new URL(window.location.href).searchParams.get("hostOpenInBrowser")).toBeNull();
});

it("App WebView without open-in-browser in hostMenu omits the header button and hostOpenInBrowser=1 (#proj-mobile:#364)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link&hostHead=56");
  const loadedView = renderStandalone(viewerData);
  await loadedView.findByTestId("artifact-page-menu-trigger");
  expect(loadedView.queryByTestId("artifact-page-host-open-in-browser")).toBeNull();
  expect(new URL(window.location.href).searchParams.get("hostToolbar")).toBe("1");
  expect(new URL(window.location.href).searchParams.get("hostOpenInBrowser")).toBeNull();
});

it("Desktop Artifact mini-window ⋯ menu omits Open in system browser without leaving a leading separator (#proj-workspace:#399)", async () => {
  const view = render(
    <TestIntlProvider>
      <MemoryRouter>
        <ObjectWindowContext.Provider value={{ name: "raft-object-window-1", doc: document, win: window, close: vi.fn() }}>
          <ArtifactViewerMenu
            data={viewerData}
            surface="viewer"
            following
            onToggleFollow={vi.fn()}
            onDelete={vi.fn()}
            onCopyLink={vi.fn()}
            onRename={null}
            onPickVersion={vi.fn()}
            onOpenVersions={vi.fn()}
          />
        </ObjectWindowContext.Provider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  fireEvent.click(view.getByTestId("artifact-viewer-menu-trigger"));
  const copyItem = await view.findByTestId("artifact-viewer-menu-copy-link");
  expect(view.queryByTestId("artifact-window-menu-open-in-system-browser")).toBeNull();
  expect(view.queryByTestId("artifact-viewer-menu-open-in-new-page")).toBeNull();
  const menu = copyItem.closest('[role="menu"]');
  expect(menu).not.toBeNull();
  expect(menu?.firstElementChild?.getAttribute("role")).not.toBe("separator");
});

it("hostMenu with row-expand renders Expand/Restore after ⋯ on ArtifactStandalonePage and syncs via hostExpanded + raft:host-state (#proj-mobile:#636)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,row-expand&hostHead=56&hostExpanded=off");
  const loadedView = renderStandalone(viewerData);
  const actions = await loadedView.findByTestId("artifact-page-actions");
  const menuTrigger = loadedView.getByTestId("artifact-page-menu-trigger");
  const expandButton = loadedView.getByTestId("artifact-page-host-expand");

  // Window control sits inside PanelActions after ⋯, never inside ⋯.
  expect(actions.contains(expandButton)).toBe(true);
  expect(menuTrigger.compareDocumentPosition(expandButton) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  expect(expandButton.getAttribute("aria-pressed")).toBe("false");
  expect(expandButton.getAttribute("aria-label")).toBe("Expand");
  expect(expandButton.hasAttribute("data-row-expand")).toBe(true);

  // Clicking asks the App via #host=row-expand and waits for host state rather than flipping optimistically.
  const hashChanges: string[] = [];
  const onHash = () => hashChanges.push(window.location.hash);
  window.addEventListener("hashchange", onHash);
  try {
    fireEvent.click(expandButton);
    expect(window.location.hash).toBe("#host=row-expand");
    expect(expandButton.getAttribute("aria-pressed")).toBe("false");

    // App updates hostExpanded=on in place and fires raft:host-state.
    const expandedUrl = new URL(window.location.href);
    expandedUrl.searchParams.set("hostExpanded", "on");
    expandedUrl.hash = "";
    window.history.replaceState(window.history.state, "", expandedUrl);
    act(() => {
      window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
    });
    await waitFor(() => {
      expect(expandButton.getAttribute("aria-pressed")).toBe("true");
    });
    expect(expandButton.getAttribute("aria-label")).toBe("Restore");

    // Clicking Restore fires #host=row-expand again, and repeated tap even with same hash still dispatches hashchange.
    fireEvent.click(expandButton);
    expect(window.location.hash).toBe("#host=row-expand");
    await waitFor(() => {
      expect(hashChanges.length).toBeGreaterThan(0);
    });
    const countBeforeRepeat = hashChanges.length;
    fireEvent.click(expandButton);
    await waitFor(() => {
      expect(hashChanges.length).toBeGreaterThan(countBeforeRepeat);
    });
    expect(window.location.hash).toBe("#host=row-expand");

    // App restores to hostExpanded=off (e.g. Back key) and fires raft:host-state.
    const restoredUrl = new URL(window.location.href);
    restoredUrl.searchParams.set("hostExpanded", "off");
    restoredUrl.hash = "";
    window.history.replaceState(window.history.state, "", restoredUrl);
    act(() => {
      window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
    });
    await waitFor(() => {
      expect(expandButton.getAttribute("aria-pressed")).toBe("false");
    });
    expect(expandButton.getAttribute("aria-label")).toBe("Expand");

    // App removes hostExpanded (e.g. sidebar collapsed so only the Artifact column remains): button hides live.
    const soloUrl = new URL(window.location.href);
    soloUrl.searchParams.delete("hostExpanded");
    window.history.replaceState(window.history.state, "", soloUrl);
    act(() => {
      window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
    });
    await waitFor(() => {
      expect(loadedView.queryByTestId("artifact-page-host-expand")).toBeNull();
    });

    // Sibling column reappears: App adds hostExpanded=off + raft:host-state and button returns live.
    const splitAgainUrl = new URL(window.location.href);
    splitAgainUrl.searchParams.set("hostExpanded", "off");
    window.history.replaceState(window.history.state, "", splitAgainUrl);
    act(() => {
      window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
    });
    const reappeared = await loadedView.findByTestId("artifact-page-host-expand");
    expect(reappeared.getAttribute("aria-pressed")).toBe("false");
    expect(reappeared.getAttribute("aria-label")).toBe("Expand");
  } finally {
    window.removeEventListener("hashchange", onHash);
  }

  // Opening ⋯ never shows row-expand inside the overflow menu.
  fireEvent.click(menuTrigger);
  expect(await loadedView.findByTestId("artifact-page-menu-host-desktop-mode")).not.toBeNull();
  expect(loadedView.queryByText("Expand")).toBeNull();
});

it("hostMenu with row-expand omits the Expand button while hostExpanded is absent, then mounts it when hostExpanded arrives (#proj-mobile:#636)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,row-expand&hostHead=56");
  const loadedView = renderStandalone(viewerData);
  await loadedView.findByTestId("artifact-page-menu-trigger");
  expect(loadedView.queryByTestId("artifact-page-host-expand")).toBeNull();

  const splitUrl = new URL(window.location.href);
  splitUrl.searchParams.set("hostExpanded", "off");
  window.history.replaceState(window.history.state, "", splitUrl);
  act(() => {
    window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
  });
  const expandButton = await loadedView.findByTestId("artifact-page-host-expand");
  expect(expandButton.getAttribute("aria-pressed")).toBe("false");
  expect(expandButton.getAttribute("aria-label")).toBe("Expand");
});

it("hostMenu without row-expand omits the Expand/Restore button on ArtifactStandalonePage (#proj-mobile:#636)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,float-window&hostHead=56");
  const loadedView = renderStandalone(viewerData);
  await loadedView.findByTestId("artifact-page-menu-trigger");
  expect(loadedView.queryByTestId("artifact-page-host-expand")).toBeNull();
});

it("hostMenu with row-expand renders Expand/Restore after ⋯ inside PanelActions on PublicArtifactPage while leaving hostToolbar unset (#proj-mobile:#636)", async () => {
  installHostMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,row-expand&hostHead=56&hostExpanded=off");
  const view = render(
    <TestIntlProvider>
      <MemoryRouter>
        <PublicArtifactPage
          id={artifactLinkId(viewerData.card.id)}
          version={undefined}
          reader={{ kind: "signedIn", onBack: vi.fn(), back: null }}
          onUnavailable={vi.fn()}
          known={{
            id: viewerData.card.id,
            title: viewerData.card.title,
            kind: viewerData.card.kind,
            version: { number: viewerData.card.version, updatedAt: viewerData.card.updatedAt },
            attribution: { kind: "raft" },
          }}
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const menuTrigger = await view.findByTestId("public-artifact-ai-menu-trigger");
  const expandButton = view.getByTestId("artifact-page-host-expand");
  const actionsGroup = menuTrigger.closest("[data-slot='panel-actions']");
  expect(actionsGroup).not.toBeNull();
  expect(actionsGroup?.contains(expandButton)).toBe(true);
  expect(menuTrigger.compareDocumentPosition(expandButton) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  expect(expandButton.getAttribute("aria-pressed")).toBe("false");
  expect(expandButton.getAttribute("aria-label")).toBe("Expand");
  expect(new URL(window.location.href).searchParams.get("hostToolbar")).toBeNull();

  fireEvent.click(expandButton);
  expect(window.location.hash).toBe("#host=row-expand");

  const expandedUrl = new URL(window.location.href);
  expandedUrl.searchParams.set("hostExpanded", "on");
  expandedUrl.hash = "";
  window.history.replaceState(window.history.state, "", expandedUrl);
  act(() => {
    window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
  });
  await waitFor(() => {
    expect(expandButton.getAttribute("aria-pressed")).toBe("true");
  });
  expect(expandButton.getAttribute("aria-label")).toBe("Restore");

  const soloUrl = new URL(window.location.href);
  soloUrl.searchParams.delete("hostExpanded");
  window.history.replaceState(window.history.state, "", soloUrl);
  act(() => {
    window.dispatchEvent(new window.Event(HOST_STATE_EVENT));
  });
  await waitFor(() => {
    expect(view.queryByTestId("artifact-page-host-expand")).toBeNull();
  });
});
