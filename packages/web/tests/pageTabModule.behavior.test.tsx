// The page module (an App or a web page) registered with the workspace tabs shell (workspace/tabModule.ts;
// #proj-workspace:#478, design 第 9.1 版 / artifact v16 + 工具行 = 今天的标题栏, Kirby b350fffb + Kirby 4459a355):
// its registration, its keys (one tab per App, one per address), where it opens, the tab menu's page items, an App's
// one browser shared by its tab and the App in the main area (a page's request follows where it shows), and each web
// page tab's own Refresh. Registering changes nothing with workspace_tabs_v0 off: openObject still opens a page as
// today. In a browser with workspace_tabs_v0 on, another site's link never becomes a tab (#proj-workspace:#499), drawn
// with the real shell and WebLinkRouter; in Raft Desktop, a content link plainly clicked while How web links open
// says Browser isn't one either (#proj-workspace:#506). Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@botiverse/raft-ui";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { ArtifactId, DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabRequest, DesktopWebPreviewTabsBridge, RailPlaceApp } from "@botiverse/raft-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The shell's own module list registers every module: only the page module (and stand-ins) here.
vi.mock("../src/workspace/shell/moduleList", () => ({}));

import { TestIntlProvider } from "./helpers/intl";
import { ActionCardContinueSetup } from "../src/components/actions/ActionCardContinueSetup";
import { AgentViewServiceLink } from "../src/components/agent/AgentViewServiceLink";
import { WorkspaceMarkdownLink } from "../src/components/agent/AgentWorkspace";
import { AgentContextViewMarkdown } from "../src/components/agentContextView/AgentContextViewMarkdown";
import { MessageCardBody } from "../src/components/message/MessageCardBody";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";
import { WEB_PREVIEW_HOST_ATTRIBUTE } from "../src/features/webPreview/webPreviewStore";
import "../src/features/webPreview/pageTabModule";

import { WebLinkRouter } from "../src/features/webPreview/WebLinkRouter";
import { appTabLinkProps, webLinkProps } from "../src/features/webPreview/webLinkRouting";
import { BrowserTabMenuItems } from "../src/features/webPreview/BrowserTabMenuItems";
import type { BrowserTabMenu } from "../src/features/webPreview/BrowserTabMenuItems";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import type { BrowserTab } from "../src/features/webPreview/browserTabsStore";
import { attachBrowserViews } from "../src/features/webPreview/browserViews";
import { resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { openPageLegacy } from "../src/features/webPreview/pageOpener";
import { resetPageViewPlacesForTests, showPageViewIn } from "../src/features/webPreview/pageViewPlace";
import { useAuthStore } from "../src/store/authStore";
import { useRailPlacesStore } from "../src/store/railPlacesStore";
import { useServerStore } from "../src/store/serverStore";
import { WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY } from "../src/store/webLinkOpenPreference";
import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import { openArtifactLegacy, openArtifactOnPlainClick } from "../src/apps/artifacts/artifactLegacyOpener";
import { PermalinkReferenceChip } from "../src/components/message/PermalinkReferenceChip";
import AgentRemindersSection from "../src/components/agent/AgentRemindersSection";
import { decideWebLinkOpen, useWebLinkChoiceStore } from "../src/features/webPreview/pageLinkOpener";
import type { OpenOptions, PageObjectRef, PaneObjectRef } from "../src/workspace/openObject";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import { addWorkspaceNewTab } from "../src/workspace/shell/newTabStore";
import { draggedObjectTabKey } from "../src/workspace/shell/routeOpen";
import { hydrate, resetWorkspaceTabsForTests, useWorkspaceTabsStore, WORKSPACE_TABS_STORAGE_PREFIX } from "../src/workspace/shell/tabsStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { stubDesktopWidth } from "./helpers/desktopWidth";
import { asTabId } from "../src/workspace/tabId";
import { emitExternalLeave } from "../src/utils/externalLeave";
import { registerTabModule, tabKeyOf, tabModuleFor } from "../src/workspace/tabModule";
import type { TabModule, TabState } from "../src/workspace/tabModule";

const SERVER = "s1";
const APP_ORIGIN = "https://app.example.com";
const BOARD: RailPlaceApp = { clientId: "app-1", name: "Board", iconUrl: null, monochromeIconUrl: null, homepageUrl: `${APP_ORIGIN}/home` };
const OTHER = "https://other.example.com/page?q=1";
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let opened: string[] = [];
let detach: (() => void) | null = null;
const realOpen = window.open;

function pageModule(): TabModule<"page"> {
  const module = tabModuleFor("page");
  if (!module) throw new Error("the page module is not registered");
  return module;
}

/** A Raft Desktop shell that keeps rail-owned browsers (`railTabs`), with `browsers` in its list; `explicitOpen`: it reads an open's `explicit`. */
function installShell(browsers: DesktopWebPreviewTabList["browsers"] = [], { explicitOpen = false }: { explicitOpen?: boolean } = {}) {
  const list: DesktopWebPreviewTabList = { browsers };
  const intents: DesktopWebPreviewTabIntent[] = [];
  let handler: ((request: DesktopWebPreviewTabRequest) => void) | null = null;
  let changed: ((list: DesktopWebPreviewTabList) => void) | null = null;
  const bounds: unknown[] = [];
  const presented: (string | null)[] = [];
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setVisible: async () => null,
    setBounds: (box: unknown) => { bounds.push(box); },
    onState: () => () => {},
    onRequest: (next: (request: DesktopWebPreviewTabRequest) => void) => { handler = next; return () => { handler = null; }; },
    list: {
      get: async () => list,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => { intents.push(intent); return list; },
      present: (owner: string | null) => { presented.push(owner); },
      onChange: (next: (list: DesktopWebPreviewTabList) => void) => { changed = next; return () => { changed = null; }; },
      railTabs: true as const,
      ...(explicitOpen ? { explicitOpen: true as const } : null),
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
  const ask = (request: Omit<Extract<DesktopWebPreviewTabRequest, { type: "open-tab" }>, "type">) => handler!({ type: "open-tab", ...request });
  /** The shell's list changed (`list.onChange`). */
  const change = (next: DesktopWebPreviewTabList) => changed?.(next);
  return { tabs, intents, ask, bounds, presented, change };
}

function tabState(ref: PageObjectRef, tabId: string, more: Partial<TabState<"page">> = {}): TabState<"page"> {
  return { tabId: asTabId(tabId), ref, openSeq: 1, beside: false, front: true, visible: true, paneFocused: false, maximized: false, layout: "wide", ...more };
}

beforeEach(() => {
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null, addressFocus: {} });
  resetInstalledApps();
  useInstalledAppsStore.setState({ serverId: SERVER, origins: [APP_ORIGIN] });
  // The tab list is mirrored for whoever is signed in (followBrowserTabsAccount): the account the tests mirror.
  useAuthStore.setState({ user: { id: "user-1", railTabOrder: null } } as never);
  useServerStore.setState({ current: { id: SERVER, name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" }, servers: [] } as never);
  useRailPlacesStore.setState({ snapshot: { serverId: SERVER, places: [], placesVersion: 1, placeableApps: [BOARD], loadedAt: Date.now(), mobile: null }, unavailableApp: null });
  resetPageViewPlacesForTests();
  opened = [];
  window.open = ((url?: string | URL) => { opened.push(String(url)); return null; }) as typeof window.open;
});

afterEach(() => {
  detach?.();
  detach = null;
  cleanup();
  window.open = realOpen;
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  localStorage.removeItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY);
  useWebLinkChoiceStore.setState({ asking: null });
  registerLegacyOpener("page", openPageLegacy);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useRailPlacesStore.setState({ snapshot: null, unavailableApp: null });
  resetPageViewPlacesForTests();
});

describe("registration", () => {
  it("registers the page module on import: a row (its ⋯ at the end, so no objectMenu), a Provider, Content", () => {
    const module = pageModule();
    expect(module.objectMenu).toBeUndefined();
    expect(module.ToolRow).toBeDefined();
    expect(module.Provider).toBeDefined();
    expect(module.Content).toBeDefined();
    expect(module.placeOpen).toBeDefined();
    // Every page tab has a row (the App in the main area is not a tab and keeps none): no per-tab answer.
    expect(module.useHasToolRow).toBeUndefined();
  });

  it("workspace_tabs_v0 off: registering changes nothing, openObject still opens a page with today's opener", () => {
    const calls: OpenOptions[] = [];
    registerLegacyOpener("page", (_ref, opts) => {
      calls.push(opts);
      return true;
    });
    expect(openObject({ kind: "page", url: OTHER }, { from: "conversation" })).toBe(true);
    expect(calls).toEqual([{ from: "conversation" }]);
  });
});

describe("keys and where a page opens", () => {
  it("the web: no page is a tab there, an App's or another site's (#proj-workspace:#499), nor comes back as one; keys stay by address", () => {
    const module = pageModule();
    expect(tabKeyOf({ kind: "page", url: "https://Vite.dev/guide#intro" })).toBe("page:url:https://vite.dev/guide");
    expect(tabKeyOf({ kind: "page", url: `${APP_ORIGIN}/boards/7` })).toBe(`page:url:${APP_ORIGIN}/boards/7`);
    expect(module.placeOpen!({ kind: "page", url: `${APP_ORIGIN}/boards/7` }, { from: "conversation" })).toEqual({ at: "elsewhere" });
    expect(module.placeOpen!({ kind: "page", app: { clientId: BOARD.clientId } }, { from: "rail" })).toEqual({ at: "elsewhere" });
    expect(module.placeOpen!({ kind: "page", url: "https://vite.dev/" }, { from: "conversation" })).toEqual({ at: "elsewhere" });
    expect(module.restores!({ kind: "page", url: "https://vite.dev/" })).toBe(false);
  });

  it("Raft Desktop: one tab per App (app:<client id>), whichever page and from the rail's hint too; a web page by address", () => {
    installShell();
    expect(tabKeyOf({ kind: "page", url: `${APP_ORIGIN}/boards/7` })).toBe("page:app:app-1");
    expect(tabKeyOf({ kind: "page", app: { clientId: "APP-1" } })).toBe("page:app:app-1");
    expect(tabKeyOf({ kind: "page", url: OTHER })).toBe(`page:url:${OTHER}`);
  });

  it("Raft Desktop: the rail opens the App in the main area; an App shown there is brought there, never shown twice", () => {
    installShell();
    const module = pageModule();
    const ref: PageObjectRef = { kind: "page", url: `${APP_ORIGIN}/boards/7` };
    expect(module.placeOpen!({ kind: "page", app: { clientId: BOARD.clientId } }, { from: "rail" })).toEqual({ at: "main" });
    expect(module.placeOpen!(ref, { from: "conversation" })).toBeNull();
    const main = showPageViewIn(railBrowserOwner(SERVER, BOARD.clientId), { at: "main" });
    expect(module.placeOpen!(ref, { from: "conversation" })).toEqual({ at: "main" });
    main();
    expect(module.placeOpen!(ref, { from: "conversation" })).toBeNull();
  });
});

describe("the conversation's tab menu (BrowserTabMenuItems)", () => {
  const tab: BrowserTab = {
    id: "m1", url: OTHER, askedUrl: null, navigation: 1, title: "Other", canGoBack: false, canGoForward: false, loading: false,
    blocked: null, blockedDismissedAt: 0,
  };
  const none = () => {};
  const menu: BrowserTabMenu = {
    pins: true, room: true, canPin: true, own: ["m1", "m2"],
    onReload: none, onDuplicate: none, onPin: none, onClose: none, onCloseOthers: none, onCloseRight: none, onMute: none,
  };

  async function openMenu() {
    render(
      <TestIntlProvider>
        <ContextMenu>
          <ContextMenuTrigger render={<div data-testid="menu-trigger" />} />
          <ContextMenuContent aria-label="menu">
            <BrowserTabMenuItems tab={tab} menu={menu} />
          </ContextMenuContent>
        </ContextMenu>
      </TestIntlProvider>,
    );
    fireEvent.contextMenu(screen.getByTestId("menu-trigger"));
    await screen.findByTestId("web-preview-tab-menu-copy");
  }

  it("beside a conversation, as today: every item", async () => {
    await openMenu();
    for (const id of ["copy", "open", "reload", "duplicate", "pin", "mute", "close", "close-others", "close-right"]) {
      expect(screen.queryByTestId(`web-preview-tab-menu-${id}`)).not.toBeNull();
    }
  });
});

describe("an App's one browser, its tab and the main area (AppFather, #proj-workspace:4a79be72)", () => {
  const owner = railBrowserOwner(SERVER, BOARD.clientId);

  async function railShell() {
    const shell = installShell([{ owner, activeId: "m1", tabs: [{ id: "m1", url: BOARD.homepageUrl, title: "Board", loading: false }] }]);
    mirrorBrowserTabsList(shell.tabs.list, "user-1");
    await settle();
    detach = attachBrowserViews(shell.tabs, owner);
    const calls: OpenOptions[] = [];
    registerLegacyOpener("page", (ref, opts) => {
      calls.push(opts);
      return openPageLegacy(ref, opts);
    });
    return { ...shell, calls };
  }

  it("shown in the main area, In Raft, no workspace tabs: a link out of the App has no conversation beside it, so the system browser (the layout's fallback)", async () => {
    localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "beside");
    const shell = await railShell();
    const main = showPageViewIn(owner, { at: "main" });
    shell.ask({ url: OTHER, background: false, openerTabId: "m1", outsideApp: true });
    expect(opened).toEqual([OTHER]);
    expect(shell.calls.map((opts) => opts.openerTab)).toEqual(["m1"]);
    main();
  });

  it("shown in the main area, not chosen: a link out of the App asks first (before: the system browser, never asked); Browser: the system browser, decided before any layout (#proj-workspace:#506)", async () => {
    const shell = await railShell();
    const main = showPageViewIn(owner, { at: "main" });
    shell.ask({ url: OTHER, background: false, openerTabId: "m1", outsideApp: true });
    expect(useWebLinkChoiceStore.getState().asking?.href).toBe(OTHER);
    expect(opened).toEqual([]);
    expect(shell.calls, "nothing is laid out before the answer").toEqual([]);
    act(() => useWebLinkChoiceStore.setState({ asking: null }));
    localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "browser");
    shell.ask({ url: OTHER, background: false, openerTabId: "m1", outsideApp: true });
    expect(opened).toEqual([OTHER]);
    expect(shell.calls).toEqual([]);
    main();
  });

  it("shown in its tab: a link out of the App is a new workspace tab after it (openObject, the tab as its opener)", async () => {
    localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "beside");
    const shell = await railShell();
    const main = showPageViewIn(owner, { at: "main" });
    const tab = showPageViewIn(owner, { at: "tab", tabId: "t1" });
    shell.ask({ url: OTHER, background: true, openerTabId: "m1", outsideApp: true });
    // Decided once, in Raft and behind (`inRaft`), then only laid out: the second open carries the decision on.
    const inRaft = { background: true, app: false };
    expect(shell.calls).toEqual([
      { from: "page", pageAction: "link", openerTab: "m1", background: true, leavesApp: true, inRaft },
      { from: "page", pageAction: "link", openerTab: "t1", background: true, leavesApp: true, inRaft },
    ]);
    // No shell places it yet: the system browser, never a second tab in the App's browser.
    expect(opened).toEqual([OTHER]);
    expect(shell.intents.filter((intent) => intent.type === "open-tab")).toEqual([]);
    tab();
    main();
  });

  it("either place: the App's own window on its own origin loads in the App's one tab", async () => {
    const shell = await railShell();
    const inTab = showPageViewIn(owner, { at: "tab", tabId: "t1" });
    shell.ask({ url: `${APP_ORIGIN}/boards/8`, background: false, openerTabId: "m1", outsideApp: false });
    inTab();
    const main = showPageViewIn(owner, { at: "main" });
    shell.ask({ url: `${APP_ORIGIN}/boards/9`, background: false, openerTabId: "m1", outsideApp: false });
    main();
    expect(shell.intents.filter((intent) => intent.type === "navigate")).toEqual([
      { type: "navigate", owner, tabId: "m1", url: `${APP_ORIGIN}/boards/8` },
      { type: "navigate", owner, tabId: "m1", url: `${APP_ORIGIN}/boards/9` },
    ]);
    expect(opened).toEqual([]);
  });
});

describe("a web page tab on the web", () => {
  function PageTab({ url, tabId }: { url: string; tabId: string }) {
    const { Provider, ToolRow, Content } = pageModule();
    const tab = tabState({ kind: "page", url }, tabId);
    const none = () => {};
    return (
      <div data-testid={`tab-${tabId}`}>
        {Provider ? (
          <Provider tab={tab}>
            {ToolRow ? <ToolRow tab={tab} handFocus={none} /> : null}
            <Content tab={tab} registerEscape={() => none} forwardEscape={none} focusPane={none} />
          </Provider>
        ) : null}
      </div>
    );
  }

  it("has today's head (Open in new tab, width, Refresh) and the frame; each tab's Refresh reloads only its own page", () => {
    render(
      <TestIntlProvider>
        <PageTab url="https://vite.dev/guide" tabId="t1" />
        <PageTab url="https://vite.dev/config" tabId="t2" />
      </TestIntlProvider>,
    );
    const within = (tabId: string, testId: string) => screen.getByTestId(`tab-${tabId}`).querySelector(`[data-testid="${testId}"]`);
    expect(within("t1", "web-preview-open-tab")).not.toBeNull();
    expect(within("t1", "web-preview-width")).not.toBeNull();
    // Mark each frame: a frame mounted again (a reload) comes without the mark.
    within("t1", "web-preview-frame")!.setAttribute("data-mark", "first");
    within("t2", "web-preview-frame")!.setAttribute("data-mark", "first");
    fireEvent.click(within("t1", "web-preview-refresh")!);
    expect(within("t1", "web-preview-frame")?.getAttribute("data-mark")).toBeNull();
    expect(within("t2", "web-preview-frame")?.getAttribute("data-mark")).toBe("first");
  });
});

describe("before the shell imports it (Kirby's review of #17453)", () => {
  /** One page tab, its Provider, row and body, as the shell will mount them; `probe` reads its background. */
  function Tab({ tab, onFocusPane = () => {} }: { tab: TabState<"page">; onFocusPane?: () => void }) {
    const { Provider, ToolRow, Content } = pageModule();
    const none = () => {};
    if (!Provider) return null;
    return (
      <Provider tab={tab}>
        {ToolRow ? <ToolRow tab={tab} handFocus={none} /> : null}
        <Background tab={tab} />
        <Content tab={tab} registerEscape={() => none} forwardEscape={none} focusPane={onFocusPane} />
      </Provider>
    );
  }
  function Background({ tab }: { tab: TabState<"page"> }) {
    const background = pageModule().useBackground!(tab);
    return <span data-testid="background" data-keep={background?.layer === "fixed" && background.keepLoaded ? "" : undefined} />;
  }
  const PAGE = "https://vite.dev/guide";
  const pageBrowser = (tabId: string) => ({ owner: `page:${tabId}`, activeId: "m1", tabs: [{ id: "m1", url: PAGE, title: "Guide", loading: false }] });

  async function desktop(browsers: DesktopWebPreviewTabList["browsers"] = [], options: { explicitOpen?: boolean } = {}) {
    const shell = installShell(browsers, options);
    mirrorBrowserTabsList(shell.tabs.list, "user-1");
    await settle();
    return shell;
  }

  it("a tab opened behind asks nothing of the browser until it first shows; a web page tab's browser closes with it", async () => {
    const shell = await desktop([pageBrowser("t1")]);
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1", { visible: false, front: false })} /></TestIntlProvider>);
    expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([]);
    view.rerender(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([{ type: "open", owner: "page:t1", url: PAGE }]);
    view.unmount();
    expect(shell.intents.filter((intent) => intent.type === "close")).toEqual([{ type: "close", owner: "page:t1" }]);
  });

  it("a tab that goes behind lets go of the window's browser (a conversation's panel can show its own)", async () => {
    const shell = await desktop([pageBrowser("t1")]);
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(shell.presented).toContain("page:t1");
    view.rerender(<TestIntlProvider><Tab tab={tabState(ref, "t1", { visible: false, front: false })} /></TestIntlProvider>);
    expect(shell.presented.at(-1)).toBeNull();
    expect(shell.intents.filter((intent) => intent.type === "close")).toEqual([]);
  });

  it("a hidden tab's placeholder reports no box (the view on screen stays where it is); shown, it does", async () => {
    const shell = await desktop([pageBrowser("t1")]);
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1", { visible: false, front: false })} /></TestIntlProvider>);
    expect(screen.queryByTestId("web-preview-native")).not.toBeNull();
    expect(shell.bounds).toEqual([]);
    view.rerender(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(shell.bounds.length).toBeGreaterThan(0);
  });

  it("a press in the page (reported by the shell) focuses its pane", async () => {
    await desktop([pageBrowser("t1")]);
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    let focused = 0;
    render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} onFocusPane={() => { focused += 1; }} /></TestIntlProvider>);
    act(() => {
      emitExternalLeave({ area: "native-browser", kind: "press", host: screen.getByTestId("web-preview-native"), view: window });
    });
    expect(focused).toBe(1);
  });

  it("an App tab keeps the App's browser when it closes; the App gone from here closes it, as the main area does", async () => {
    const owner = railBrowserOwner(SERVER, BOARD.clientId);
    const shell = await desktop([{ owner, activeId: "m1", tabs: [{ id: "m1", url: `${APP_ORIGIN}/boards/7`, title: "Board", loading: false }] }]);
    const ref: PageObjectRef = { kind: "page", url: `${APP_ORIGIN}/boards/7` };
    tabKeyOf(ref);
    const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([{ type: "open", owner, url: `${APP_ORIGIN}/boards/7`, app: { origin: APP_ORIGIN } }]);
    act(() => useRailPlacesStore.setState((state) => ({ snapshot: state.snapshot ? { ...state.snapshot, placeableApps: [] } : null })));
    expect(shell.intents.filter((intent) => intent.type === "close")).toEqual([{ type: "close", owner }]);
    view.unmount();
    expect(shell.intents.filter((intent) => intent.type === "close")).toEqual([{ type: "close", owner }]);
  });

  describe("a link to an App whose browser outlived its tab (#proj-workspace:#513)", () => {
    const owner = railBrowserOwner(SERVER, BOARD.clientId);
    const LEFT = `${APP_ORIGIN}/boards/7`;
    const LINK = `${APP_ORIGIN}/boards/9`;
    /** The App's browser, kept from its tab closed before: on the page the person left it on. */
    const kept = () => [{ owner, activeId: "m1", tabs: [{ id: "m1", url: LEFT, title: "Board", loading: false }] }];
    /** A page open as the shell routes it: the module's placeOpen, then its key. */
    const routed = (ref: PageObjectRef, opts: OpenOptions = { from: "conversation" }) => {
      pageModule().placeOpen!(ref, opts);
      tabKeyOf(ref);
      return ref;
    };
    const opens = (shell: { intents: DesktopWebPreviewTabIntent[] }) => shell.intents.filter((intent) => intent.type === "open" || intent.type === "navigate");

    it("a link's tab sends the App's browser to the link (the shell's explicit open), once: shown again elsewhere, it is where it was", async () => {
      const shell = await desktop(kept(), { explicitOpen: true });
      const ref = routed({ kind: "page", url: LINK });
      const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([{ type: "open", owner, url: LINK, app: { origin: APP_ORIGIN }, explicit: true }]);
      view.unmount();
      render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
      expect(opens(shell).at(-1)).toEqual({ type: "open", owner, url: LINK, app: { origin: APP_ORIGIN } });
    });

    it("a tab read back from storage, or the App opened as itself (its rail icon's hint), keeps the App where it was", async () => {
      const shell = await desktop(kept(), { explicitOpen: true });
      routed({ kind: "page", url: LINK });
      // Read back: the same address, but no open made it.
      const restored: PageObjectRef = { kind: "page", url: LINK };
      tabKeyOf(restored);
      const view = render(<TestIntlProvider><Tab tab={tabState(restored, "t1")} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([{ type: "open", owner, url: LINK, app: { origin: APP_ORIGIN } }]);
      view.unmount();
      const asItself = routed({ kind: "page", url: BOARD.homepageUrl, app: { clientId: BOARD.clientId } }, { from: "rail" });
      render(<TestIntlProvider><Tab tab={tabState(asItself, "t2")} /></TestIntlProvider>);
      expect(opens(shell).at(-1)).toEqual({ type: "open", owner, url: BOARD.homepageUrl, app: { origin: APP_ORIGIN } });
    });

    it("a link to the App while its tab is open but hidden still sends it there; to the address it shows, nothing (no reload)", async () => {
      const shell = await desktop(kept(), { explicitOpen: true });
      const first = routed({ kind: "page", url: LEFT });
      const view = render(<TestIntlProvider><Tab tab={tabState(first, "t1")} /></TestIntlProvider>);
      view.rerender(<TestIntlProvider><Tab tab={tabState(first, "t1", { visible: false, front: false })} /></TestIntlProvider>);
      shell.intents.length = 0;
      view.rerender(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: LEFT }), "t1", { openSeq: 2 })} /></TestIntlProvider>);
      expect(shell.intents.filter((intent) => intent.type === "navigate")).toEqual([]);
      const linked = routed({ kind: "page", url: LINK });
      view.rerender(<TestIntlProvider><Tab tab={tabState(linked, "t1", { openSeq: 3 })} /></TestIntlProvider>);
      expect(shell.intents.filter((intent) => intent.type === "navigate")).toEqual([{ type: "navigate", owner, tabId: "m1", url: LINK }]);
      // Shown again elsewhere later (a new mount): where it is, not that link again.
      view.unmount();
      shell.intents.length = 0;
      render(<TestIntlProvider><Tab tab={tabState(linked, "t1", { openSeq: 3 })} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([{ type: "open", owner, url: LINK, app: { origin: APP_ORIGIN } }]);
    });

    it("a tab opened behind by one link and shown by another loads the second once: one explicit open, no navigate after it", async () => {
      const shell = await desktop(kept(), { explicitOpen: true });
      const view = render(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: `${APP_ORIGIN}/boards/8` }), "t1", { visible: false, front: false })} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([]);
      view.rerender(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: LINK }), "t1", { openSeq: 2 })} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([{ type: "open", owner, url: LINK, app: { origin: APP_ORIGIN }, explicit: true }]);
    });

    it("the App opened as itself on its open tab (a New tab's App row) keeps it where it was: no navigate to its homepage", async () => {
      const shell = await desktop(kept(), { explicitOpen: true });
      const view = render(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: LEFT }), "t1")} /></TestIntlProvider>);
      const asItself = routed({ kind: "page", url: BOARD.homepageUrl, app: { clientId: BOARD.clientId } }, { from: "newTab" });
      view.rerender(<TestIntlProvider><Tab tab={tabState(asItself, "t1", { openSeq: 2 })} /></TestIntlProvider>);
      expect(shell.intents.filter((intent) => intent.type === "navigate")).toEqual([]);
    });

    it("a shell from before `explicitOpen`: the tab is sent to the link from here; the address it shows loads nothing", async () => {
      const shell = await desktop(kept());
      const view = render(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: LINK }), "t1")} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([
        { type: "open", owner, url: LINK, app: { origin: APP_ORIGIN } },
        { type: "navigate", owner, tabId: "m1", url: LINK, app: { origin: APP_ORIGIN } },
      ]);
      view.unmount();
      shell.intents.length = 0;
      render(<TestIntlProvider><Tab tab={tabState(routed({ kind: "page", url: LEFT }), "t2")} /></TestIntlProvider>);
      expect(opens(shell)).toEqual([{ type: "open", owner, url: LEFT, app: { origin: APP_ORIGIN } }]);
    });
  });

  it("the tab is what its key says, even where the server's Apps arrive in between", async () => {
    const shell = await desktop();
    useRailPlacesStore.setState({ snapshot: null, unavailableApp: null });
    const ref: PageObjectRef = { kind: "page", url: `${APP_ORIGIN}/boards/7` };
    expect(tabKeyOf(ref)).toBe(`page:url:${APP_ORIGIN}/boards/7`);
    useRailPlacesStore.setState({ snapshot: { serverId: SERVER, places: [], placesVersion: 1, placeableApps: [BOARD], loadedAt: Date.now(), mobile: null }, unavailableApp: null });
    render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([{ type: "open", owner: "page:t1", url: `${APP_ORIGIN}/boards/7` }]);
  });

  it("an App tab whose sign-in the shell holds until it shows (#16962) has the key mark, not once it ends; a native view states no keepLoaded", async () => {
    const owner = railBrowserOwner(SERVER, BOARD.clientId);
    const appBrowser = (held: boolean) => ({ owner, activeId: "m1", tabs: [{ id: "m1", url: `${APP_ORIGIN}/boards/7`, title: "Board", loading: false, ...(held ? { signInHeld: true as const } : null) }] });
    const shell = await desktop([appBrowser(true)]);
    const ref: PageObjectRef = { kind: "page", url: `${APP_ORIGIN}/boards/7` };
    tabKeyOf(ref);
    function Label({ tab }: { tab: TabState<"page"> }) {
      const label = pageModule().useLabel(tab);
      return <span data-testid="label" data-key={label.source === "app" && label.waitingSignIn ? "" : undefined} />;
    }
    const tab = tabState(ref, "t1", { visible: false, front: false });
    const { Provider } = pageModule();
    render(<TestIntlProvider>{Provider ? <Provider tab={tab}><Label tab={tab} /><Background tab={tab} /></Provider> : null}</TestIntlProvider>);
    expect(screen.getByTestId("label").hasAttribute("data-key")).toBe(true);
    // The desktop browser keeps its native view; it never enters the frame layer, so the tab asks nothing to be kept.
    expect(screen.getByTestId("background").hasAttribute("data-keep")).toBe(false);
    // The sign-in asked (the tab showed), went with a navigation, or its page went: the list no longer marks it.
    act(() => shell.change({ browsers: [appBrowser(false)], revision: 99 }));
    expect(screen.getByTestId("label").hasAttribute("data-key")).toBe(false);
    expect(screen.getByTestId("background").hasAttribute("data-keep")).toBe(false);
  });

  /** Opens the row's ⋯ (#proj-workspace:#485) and waits for its items. */
  async function openActions() {
    fireEvent.click(screen.getByTestId("page-tab-actions-trigger"));
    await screen.findByTestId("page-tab-actions-copy");
  }

  it("Raft Desktop: the row ends with the page's ⋯ (Copy link, Open in browser, Reload; Mute where the shell can), acting on the page shown", async () => {
    const shell = await desktop([pageBrowser("t1")]);
    const reloads: string[] = [];
    const muted: Array<[string, boolean]> = [];
    shell.tabs.reload = (id: string) => { reloads.push(id); };
    (shell.tabs as { setMuted?: (id: string, muted: boolean) => void }).setMuted = (id, next) => { muted.push([id, next]); };
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    await openActions();
    for (const id of ["copy", "open", "reload", "mute"]) expect(screen.queryByTestId(`page-tab-actions-${id}`)).not.toBeNull();
    // None of the strip's own tab actions: the shell's tab menu has Close (and no Duplicate or Pin, #489).
    for (const id of ["duplicate", "pin", "close"]) expect(screen.queryByTestId(`web-preview-tab-menu-${id}`)).toBeNull();
    fireEvent.click(screen.getByTestId("page-tab-actions-reload"));
    expect(reloads).toEqual(["m1"]);
    await openActions();
    fireEvent.click(screen.getByTestId("page-tab-actions-mute"));
    expect(muted).toEqual([["m1", true]]);
  });

  it("Raft Desktop: an App tab's ⋯ has no Open in browser (the App opens in Raft); a shell with no setMuted, no Mute", async () => {
    // A link to an installed App is the App's tab, in the rail's browser for it.
    await desktop([{ owner: railBrowserOwner(SERVER, BOARD.clientId), activeId: "m1", tabs: [{ id: "m1", url: `${APP_ORIGIN}/boards/7`, title: "Board", loading: false }] }]);
    const ref: PageObjectRef = { kind: "page", url: `${APP_ORIGIN}/boards/7` };
    tabKeyOf(ref);
    render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    await openActions();
    expect(screen.queryByTestId("page-tab-actions-open")).toBeNull();
    expect(screen.queryByTestId("page-tab-actions-mute")).toBeNull();
    expect(screen.queryByTestId("page-tab-actions-reload")).not.toBeNull();
  });

  it("the web: the row ends with the page's ⋯ too (Copy link, Open in new tab, Reload; no Mute)", async () => {
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    await openActions();
    for (const id of ["copy", "open", "reload"]) expect(screen.queryByTestId(`page-tab-actions-${id}`)).not.toBeNull();
    expect(screen.queryByTestId("page-tab-actions-mute")).toBeNull();
    fireEvent.click(screen.getByTestId("page-tab-actions-open"));
    expect(opened).toEqual([PAGE]);
  });

  it("the label: the host of the page shown now (never the whole address) and its title; a page gone to another site shows that site", async () => {
    const shell = await desktop([pageBrowser("t1")]);
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    tabKeyOf(ref);
    function Label({ tab }: { tab: TabState<"page"> }) {
      const label = pageModule().useLabel(tab);
      return label.source === "site" ? <span data-testid="label" data-title={label.title} data-page-title={label.pageTitle ?? ""} /> : null;
    }
    const tab = tabState(ref, "t1");
    const { Provider } = pageModule();
    render(<TestIntlProvider>{Provider ? <Provider tab={tab}><Label tab={tab} /></Provider> : null}</TestIntlProvider>);
    expect(screen.getByTestId("label").dataset.title).toBe("vite.dev");
    expect(screen.getByTestId("label").dataset.pageTitle).toBe("Guide");
    act(() => shell.change({ browsers: [{ owner: "page:t1", activeId: "m1", tabs: [{ id: "m1", url: "https://elsewhere.example/login", title: "Sign in", loading: false }] }], revision: 2 }));
    expect(screen.getByTestId("label").dataset.title).toBe("elsewhere.example");
    expect(screen.getByTestId("label").dataset.pageTitle).toBe("Sign in");
  });

  it("the web: a web page's frame is kept loaded until its first load; a narrow pane has no width toggle", () => {
    const ref: PageObjectRef = { kind: "page", url: PAGE };
    const view = render(<TestIntlProvider><Tab tab={tabState(ref, "t1")} /></TestIntlProvider>);
    expect(screen.getByTestId("background").hasAttribute("data-keep")).toBe(true);
    fireEvent.load(screen.getByTestId("web-preview-frame"));
    expect(screen.getByTestId("background").hasAttribute("data-keep")).toBe(false);
    expect(screen.queryByTestId("web-preview-width")).not.toBeNull();
    view.rerender(<TestIntlProvider><Tab tab={tabState(ref, "t1", { layout: "narrow" })} /></TestIntlProvider>);
    expect(screen.queryByTestId("web-preview-width")).toBeNull();
  });
});

describe("the web with workspace_tabs_v0 on: another site's link goes to the browser, never a tab (#proj-workspace:#499)", () => {
  // The real page module and link opener, the real shell and WebLinkRouter (Remy c3673fa1, Kirby e1759e73).
  const USER = "user-1";
  const CWIKI = "https://cwiki.apache.org/confluence/display/KAFKA/Index";
  const ARTIFACT_ID = "pt_fake-plan";
  const stub = <K extends "artifact" | "newTab">(key: TabModule<K>["key"], title: string): TabModule<K> => ({
    key,
    useLabel: () => ({ source: "object", icon: null, title }),
    useAvailability: () => ({ state: "ready" }),
    Content: (() => null) as never,
  });
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    localStorage.clear();
    resetWorkspaceTabsForTests();
    resetServerFeatureFlagsForTests();
    // The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
    cleanups.push(stubDesktopWidth());
    cleanups.push(registerTabModule("artifact", stub<"artifact">((ref) => ref.artifactId, "Plan")));
    // The New tab's real page searches the server: a stand-in, keyed by its id as the real one is.
    cleanups.push(registerTabModule("newTab", stub<"newTab">((ref) => ref.id, "New tab")));
  });

  afterEach(() => {
    cleanup();
    while (cleanups.length > 0) cleanups.pop()?.();
    resetWorkspaceTabsForTests();
    resetServerFeatureFlagsForTests();
    localStorage.clear();
  });

  function Conversation() {
    return (
      <div className="thread-main-column">
        <div data-message-id="m1">
          <a href={CWIKI} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="site-link">cwiki</a>
          <a href={`${window.location.origin}/artifacts/${ARTIFACT_ID}`} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="raft-link">the plan</a>
        </div>
      </div>
    );
  }

  async function renderWebAppWithTabs() {
    setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
    render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={["/s/hq/channel/ch-1"]}>
          <WorkspaceShellEntry />
          <WebLinkRouter />
          <Conversation />
        </MemoryRouter>
      </TestIntlProvider>,
    );
    await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-1"));
  }

  const tabRefs = (): PaneObjectRef[] => Object.values(useWorkspaceTabsStore.getState().tabs).map((tab) => tab.ref);

  it("a site's link, plainly clicked or middle-clicked, opens no tab and is left to the browser", async () => {
    await renderWebAppWithTabs();
    const link = screen.getByTestId("site-link");

    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent.click(link);
    });
    expect(leftAlone, "the click's default (the anchor's new browser tab) is not prevented").toBe(true);
    expect(tabRefs()).toEqual([]);

    act(() => {
      leftAlone = fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(leftAlone).toBe(true);
    expect(tabRefs()).toEqual([]);
    expect(document.querySelector('[data-testid="workspace-tab"]')).toBeNull();
  });

  it("a Cmd, Ctrl or Alt click on a site's link is the browser's own too: nothing prevented, nothing opened by Raft", async () => {
    await renderWebAppWithTabs();
    const link = screen.getByTestId("site-link");
    for (const keys of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      let leftAlone = false;
      act(() => {
        leftAlone = fireEvent.click(link, keys);
      });
      expect(leftAlone, JSON.stringify(keys)).toBe(true);
    }
    expect(opened).toEqual([]);
    expect(tabRefs()).toEqual([]);
  });

  it("a Raft link (an Artifact's address on Raft's host) still opens in Raft, as the Artifact's tab", async () => {
    await renderWebAppWithTabs();
    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent.click(screen.getByTestId("raft-link"));
    });
    expect(leftAlone).toBe(false);
    expect(tabRefs()).toEqual([{ kind: "artifact", artifactId: ARTIFACT_ID }]);
  });

  it("an address typed into a shell New tab opens a new browser tab; the New tab stays", async () => {
    await renderWebAppWithTabs();
    const calls: { url: string; target: string | undefined; features: string | undefined }[] = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      calls.push({ url: String(url), target, features });
      return null;
    }) as typeof window.open;
    let newTab = null as ReturnType<typeof addWorkspaceNewTab>;
    act(() => {
      newTab = addWorkspaceNewTab("channel:ch-1", "side");
    });
    expect(newTab).not.toBeNull();
    let took = false;
    act(() => {
      took = openObject({ kind: "page", url: CWIKI }, { from: "newTab", openerTab: newTab! });
    });
    expect(took).toBe(true);
    expect(calls).toEqual([{ url: CWIKI, target: "_blank", features: "noopener,noreferrer" }]);
    expect(Object.values(useWorkspaceTabsStore.getState().tabs).map((tab) => tab.kind)).toEqual(["newTab"]);
  });

  it("a site's link can't be dragged into a pane, and a page tab kept from before (xxchan's cwiki tab) doesn't come back", () => {
    expect(draggedObjectTabKey({ kind: "page", url: CWIKI })).toBeNull();

    const page = { id: "tab-page", ref: { kind: "page", url: CWIKI } };
    const artifact = { id: "tab-artifact", ref: { kind: "artifact", artifactId: ARTIFACT_ID } };
    localStorage.setItem(`${WORKSPACE_TABS_STORAGE_PREFIX}${USER}:${SERVER}`, JSON.stringify({
      v: 0,
      anchors: { "channel:ch-1": { at: Date.now(), panes: [{ id: "pane-1", side: true, tabs: [page, artifact], front: "tab-page" }] } },
    }));
    const { tabs, anchors } = hydrate(USER, SERVER);
    expect(Object.values(tabs).map((tab) => tab.ref)).toEqual([artifact.ref]);
    expect(anchors["channel:ch-1"]?.panes[0]?.front).toBe("tab-artifact");
  });

  it("Raft Desktop with its built-in browser: unchanged, a site's link is still a tab there, kept and draggable", () => {
    installShell();
    const module = pageModule();
    expect(module.placeOpen!({ kind: "page", url: CWIKI }, { from: "conversation" })).toBeNull();
    expect(module.restores?.({ kind: "page", url: CWIKI })).toBe(true);
    expect(draggedObjectTabKey({ kind: "page", url: CWIKI })).toBe(`page:url:${CWIKI}`);
  });
});

describe("Raft Desktop: one decision for where a web link opens, workspace tabs on or off (#proj-workspace:#506)", () => {
  // The real page module and link opener, the real shell and WebLinkRouter, over a Raft Desktop with its built-in browser.
  // How web links open answers only "in Raft or the system browser" (openObject's link decision, before the shell and
  // the legacy opener split); with tabs on, "in Raft" is a workspace tab; off, beside the conversation (none on screen
  // here: the system browser, the layout's fallback).
  const SITE = "https://cwiki.apache.org/confluence/display/KAFKA/Index";
  const RAFT_DOCS = "https://docs.raft.build/features/";
  const APP_LINK = `${APP_ORIGIN}/boards/7`;
  const INSTALLED_ORIGIN = "https://installed.example.com";
  const INSTALLED_LINK = `${INSTALLED_ORIGIN}/docs/1`;
  const CARD_APP_LINK = "https://cards.example.com/item/3";
  const cleanups: Array<() => void> = [];
  let legacyCalls: { url: string | undefined; took: boolean }[] = [];

  beforeEach(() => {
    localStorage.clear();
    resetWorkspaceTabsForTests();
    resetServerFeatureFlagsForTests();
    cleanups.push(stubDesktopWidth());
    legacyCalls = [];
    registerLegacyOpener("page", (ref, opts) => {
      const took = openPageLegacy(ref, opts);
      legacyCalls.push({ url: ref.url, took });
      return took;
    });
  });

  afterEach(() => {
    cleanup();
    while (cleanups.length > 0) cleanups.pop()?.();
    resetWorkspaceTabsForTests();
    resetServerFeatureFlagsForTests();
    localStorage.clear();
  });

  async function renderDesktopWithTabs(preference: "beside" | "browser" | null, { tabs = true, path = "/s/hq/channel/ch-1", anchor = "channel:ch-1", extra = null as ReactNode, host = false, browsers = [] as DesktopWebPreviewTabList["browsers"] } = {}) {
    if (preference) localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, preference);
    const shell = installShell(browsers);
    mirrorBrowserTabsList(shell.tabs.list, "user-1");
    await settle();
    setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, tabs);
    render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={[path]}>
          <WorkspaceShellEntry />
          <WebLinkRouter />
          <div className="thread-main-column">
            <div data-message-id="m1">
              <a href={SITE} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="site-link">cwiki</a>
              <a href={APP_LINK} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="app-link">board 7</a>
              <a href={INSTALLED_LINK} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="installed-link">doc 1</a>
              <a href={CARD_APP_LINK} target="_blank" rel="noopener noreferrer" {...webLinkProps} {...appTabLinkProps} data-testid="card-app-link">item 3</a>
              <a href={RAFT_DOCS} target="_blank" rel="noopener noreferrer" {...webLinkProps} data-testid="raft-docs-link">docs</a>
              {/* A conversation on screen to open beside (ChatPanel's host), where asked. */}
              {host ? <div {...{ [WEB_PREVIEW_HOST_ATTRIBUTE]: "ch-1" }}>{extra}</div> : extra}
            </div>
          </div>
        </MemoryRouter>
      </TestIntlProvider>,
    );
    if (tabs) await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe(anchor));
    else await settle();
    return shell;
  }

  const tabRefs = (): PaneObjectRef[] => Object.values(useWorkspaceTabsStore.getState().tabs).map((tab) => tab.ref);
  /** The ref of each pane's front tab in `anchor`. */
  const frontRefs = (anchor = "channel:ch-1"): PaneObjectRef[] => {
    const state = useWorkspaceTabsStore.getState();
    return (state.anchors[anchor]?.panes ?? []).flatMap((pane) => (pane.front ? [state.tabs[pane.front]!.ref] : []));
  };
  const question = () => screen.queryByTestId("web-link-choice-dialog");
  const press = (testId: string, init: MouseEventInit = {}, type: "click" | "auxclick" = "click"): boolean => {
    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent(screen.getByTestId(testId), new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
    });
    return leftAlone;
  };
  const answer = async (choice: "beside" | "browser") => {
    act(() => screen.getByTestId(`web-link-choice-${choice}`).click());
    await waitFor(() => expect(question()).toBeNull());
  };

  it("Browser: a message's web link, plainly clicked, opens no tab and is left to the link's own way (the system browser), as with the flag off", async () => {
    const shell = await renderDesktopWithTabs("browser");
    let leftAlone = false;
    act(() => {
      leftAlone = fireEvent.click(screen.getByTestId("site-link"));
    });
    expect(leftAlone, "the click's default (the anchor's target=_blank, Raft Desktop's system browser) is not prevented").toBe(true);
    expect(legacyCalls, "decided before the shell and the legacy opener: neither lays it out").toEqual([]);
    expect(tabRefs()).toEqual([]);
    expect(shell.intents.filter((intent) => intent.type === "open-tab"), "nothing opens beside").toEqual([]);
    expect(opened).toEqual([]);
  });

  it("Browser: a middle click opens no tab either and is left to the link's own way, as with the flag off", async () => {
    await renderDesktopWithTabs("browser");
    let leftAlone = false;
    act(() => {
      leftAlone = fireEvent(screen.getByTestId("site-link"), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(leftAlone, "the middle click's default is not prevented").toBe(true);
    expect(legacyCalls).toEqual([]);
    expect(tabRefs()).toEqual([]);
  });

  it("Beside: a middle click is a tab behind, unchanged", async () => {
    await renderDesktopWithTabs("beside");
    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent(screen.getByTestId("site-link"), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(leftAlone).toBe(false);
    expect(tabRefs()).toEqual([{ kind: "page", url: SITE }]);
  });

  it("Browser: a Raft App's link still opens in Raft, as its tab: the rail's App, an App installed here, a card's App link", async () => {
    await renderDesktopWithTabs("browser");
    // Installed on this Server but not on the rail (no App identity: only the link's own rule keeps it in Raft).
    useInstalledAppsStore.setState({ serverId: SERVER, origins: [APP_ORIGIN, INSTALLED_ORIGIN] });
    for (const testId of ["app-link", "installed-link", "card-app-link"]) {
      let leftAlone = true;
      act(() => {
        leftAlone = fireEvent.click(screen.getByTestId(testId));
      });
      expect(leftAlone, testId).toBe(false);
    }
    expect(legacyCalls).toEqual([]);
    expect(tabRefs()).toEqual([{ kind: "page", url: APP_LINK }, { kind: "page", url: INSTALLED_LINK }, { kind: "page", url: CARD_APP_LINK }]);
  });

  it("Beside: a message's web link is a tab, unchanged", async () => {
    await renderDesktopWithTabs("beside");
    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent.click(screen.getByTestId("site-link"));
    });
    expect(leftAlone).toBe(false);
    expect(legacyCalls).toEqual([]);
    expect(tabRefs()).toEqual([{ kind: "page", url: SITE }]);
  });

  it("not chosen, tabs on: a plain click asks first and opens nothing yet; answered In Raft, it is a tab, and remembered", async () => {
    await renderDesktopWithTabs(null);
    expect(press("site-link")).toBe(false);
    expect(question()).not.toBeNull();
    expect(tabRefs(), "nothing opens before the answer").toEqual([]);
    await answer("beside");
    expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBe("beside");
    expect(tabRefs()).toEqual([{ kind: "page", url: SITE }]);
    expect(frontRefs()).toEqual([{ kind: "page", url: SITE }]);
    expect(legacyCalls, "laid out by the shell, never beside").toEqual([]);
    expect(opened).toEqual([]);
  });

  it("not chosen, tabs on: answered Use my browser, the system browser and no tab, and remembered", async () => {
    await renderDesktopWithTabs(null);
    expect(press("site-link")).toBe(false);
    await answer("browser");
    expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBe("browser");
    expect(opened).toEqual([SITE]);
    expect(tabRefs()).toEqual([]);
  });

  it("not chosen: a middle click asks too; answered In Raft, a tab", async () => {
    await renderDesktopWithTabs(null);
    expect(press("site-link", { button: 1 }, "auxclick")).toBe(false);
    expect(question()).not.toBeNull();
    expect(tabRefs()).toEqual([]);
    await answer("beside");
    expect(tabRefs()).toEqual([{ kind: "page", url: SITE }]);
  });

  it("not chosen: Cmd/Ctrl/Alt-click, Raft's own site and an installed App's link plainly clicked never ask", async () => {
    await renderDesktopWithTabs(null);
    expect(press("site-link", { metaKey: true })).toBe(false);
    expect(press("raft-docs-link")).toBe(false);
    expect(question()).toBeNull();
    expect(opened, "the system browser, for both").toEqual([SITE, RAFT_DOCS]);
    expect(press("app-link")).toBe(false);
    expect(question()).toBeNull();
    expect(tabRefs(), "the App's link: in Raft, a tab").toEqual([{ kind: "page", url: APP_LINK }]);
    expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY), "nothing recorded").toBeNull();
  });

  it("Beside, tabs on: a Shift-click is a tab in front, not the built-in browser beside the conversation", async () => {
    await renderDesktopWithTabs("beside");
    // Another tab first: the Shift-click's tab must come in front of it.
    expect(press("installed-link", { button: 1 }, "auxclick")).toBe(false);
    expect(press("site-link", { shiftKey: true })).toBe(false);
    expect(legacyCalls, "the shell lays it out; the legacy opener (beside the conversation) never has it").toEqual([]);
    expect(opened).toEqual([]);
    expect(tabRefs()).toEqual([{ kind: "page", url: INSTALLED_LINK }, { kind: "page", url: SITE }]);
    expect(frontRefs()).toEqual([{ kind: "page", url: SITE }]);
  });

  it("Beside, tabs on, no conversation on screen (Activity): a tab, not the system browser", async () => {
    await renderDesktopWithTabs("beside", { path: "/s/hq/activity", anchor: "activity" });
    expect(press("site-link")).toBe(false);
    expect(opened).toEqual([]);
    expect(Object.values(useWorkspaceTabsStore.getState().tabs).map((tab) => tab.ref)).toEqual([{ kind: "page", url: SITE }]);
  });

  it("not chosen, tabs off: a plain or middle click asks as well (even with no conversation on screen); In Raft with none to open beside, the system browser", async () => {
    await renderDesktopWithTabs(null, { tabs: false });
    expect(press("site-link", { button: 1 }, "auxclick")).toBe(false);
    expect(question()).not.toBeNull();
    await answer("beside");
    expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBe("beside");
    // Laid out beside the conversation; none on screen here: the system browser (the layout's fallback, as before).
    expect(opened).toEqual([SITE]);
    expect(tabRefs(), "no workspace tab with tabs off").toEqual([]);
    expect(legacyCalls).toEqual([{ url: SITE, took: true }]);
  });

  it("an installed App's link, plainly clicked, opens in Raft whatever the setting", async () => {
    await renderDesktopWithTabs("browser");
    expect(press("app-link")).toBe(false);
    expect(question()).toBeNull();
    expect(opened).toEqual([]);
    expect(tabRefs()).toEqual([{ kind: "page", url: APP_LINK }]);
  });
  // PR 2 (#proj-workspace:#506): a card's button, an action card's Continue setup, an App page's link and an agent's
  // App row are web links too, and a link out of an App is decided the same way.
  const CARD_BESIDE = "https://report.example.org/q3";
  const CARD_NAVIGATE = "https://guide.example.org/start";
  const CARD_APP = `${APP_ORIGIN}/boards/9`;
  const PRIVACY = "https://privacy.example.org/policy";
  const AGENT_SITE = "https://notes.example.org/";
  const SETUP = `${APP_ORIGIN}/setup`;
  const cardButton = (name: string, url: string, open?: "beside" | "tab") => ({ type: "Button" as const, props: { label: name, ...(open ? { open } : null), action: { kind: "navigate" as const, url } } });
  const entries = (
    <>
      <MessageCardBody
        read={{
          card: { version: 1 as const, root: "row", elements: { row: { type: "Stack" as const, props: {}, children: ["beside", "navigate", "app"] }, beside: cardButton("Report", CARD_BESIDE, "beside"), navigate: cardButton("Guide", CARD_NAVIGATE, "tab"), app: cardButton("Board", CARD_APP) } },
          revision: 1, updatedAt: null, acting: null,
        }}
      />
      <ConnectedAppUrlLink url={PRIVACY} label="Privacy policy" variant="text" />
      <AgentViewServiceLink href={AGENT_SITE} label="Notes" />
      <ActionCardContinueSetup metadata={{ state: "executed", action: { type: "integration:install_marketplace_app" }, result: { kind: "marketplace-app-installation", setupUrl: SETUP } } as never} />
    </>
  );
  /** The web links among the entries, each a site's (not an installed App's). */
  const SITES = [CARD_BESIDE, CARD_NAVIGATE, PRIVACY, AGENT_SITE];
  const link = (href: string) => document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
  const pressLink = (href: string, init: MouseEventInit = {}, type: "click" | "auxclick" = "click"): boolean => {
    let leftAlone = true;
    act(() => {
      leftAlone = fireEvent(link(href), new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));
    });
    return leftAlone;
  };

  it("card buttons (beside and navigate forms), an App page's privacy link and an agent's App row are web links: Browser, tabs on, the system browser, no tab (before: a tab)", async () => {
    await renderDesktopWithTabs("browser", { extra: entries });
    for (const href of SITES) {
      expect(link(href).hasAttribute("data-web-link"), href).toBe(true);
      expect(pressLink(href), `${href}: left to its target=_blank, the system browser`).toBe(true);
    }
    expect(tabRefs()).toEqual([]);
    expect(legacyCalls).toEqual([]);
    expect(question()).toBeNull();
  });

  it("the same entries, In Raft, tabs on: each a workspace tab; ↗ gives way to where it opens", async () => {
    await renderDesktopWithTabs("beside", { extra: entries });
    await waitFor(() => expect(link(CARD_NAVIGATE).getAttribute("data-message-card-button")).toBe("beside"));
    expect(link(PRIVACY).querySelector("svg.lucide-arrow-up-right"), "no ↗: it doesn't leave Raft").toBeNull();
    for (const href of SITES) expect(pressLink(href), href).toBe(false);
    expect(tabRefs()).toEqual(SITES.map((url) => ({ kind: "page", url })));
    expect(opened).toEqual([]);
  });

  it("the same entries, not chosen, tabs on: each asks first and opens nothing (before: a tab, or the system browser, never asked); a Cmd-click never asks or records", async () => {
    await renderDesktopWithTabs(null, { extra: entries });
    for (const href of SITES) {
      expect(pressLink(href), href).toBe(false);
      expect(question(), href).not.toBeNull();
      expect(useWebLinkChoiceStore.getState().asking?.href, href).toBe(href);
      act(() => useWebLinkChoiceStore.setState({ asking: null }));
    }
    expect(tabRefs()).toEqual([]);
    expect(pressLink(CARD_BESIDE, { metaKey: true })).toBe(false);
    expect(question()).toBeNull();
    expect(opened).toEqual([CARD_BESIDE]);
    expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBeNull();
  });

  it("tabs off: Browser sends a card's beside-form button to the system browser too (before: beside, whatever the setting); In Raft opens its navigate form beside the conversation (before: the system browser)", async () => {
    const shell = await renderDesktopWithTabs("browser", { tabs: false, extra: entries, host: true });
    expect(pressLink(CARD_BESIDE)).toBe(true);
    expect(shell.intents).toEqual([]);
    localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "beside");
    expect(pressLink(CARD_NAVIGATE)).toBe(false);
    expect(shell.intents.some((intent) => "url" in intent && intent.url === CARD_NAVIGATE), "opened beside the conversation").toBe(true);
    expect(opened).toEqual([]);
  });

  it("an installed App's card button and Continue setup, plainly clicked, open in Raft whatever the setting (the App rule)", async () => {
    await renderDesktopWithTabs("browser", { extra: entries });
    expect(pressLink(CARD_APP)).toBe(false);
    expect(pressLink(SETUP)).toBe(false);
    expect(question()).toBeNull();
    expect(opened).toEqual([]);
    // One tab per App: the second open of the same App brings its tab, now on the setup page.
    expect(tabRefs()).toEqual([{ kind: "page", url: SETUP }]);
  });

  it("Continue setup right after the install (the App not yet in the installed list) is still the App's link: in Raft whatever the setting", async () => {
    await renderDesktopWithTabs("browser", { extra: entries });
    useInstalledAppsStore.setState({ serverId: SERVER, origins: [] });
    expect(pressLink(SETUP)).toBe(false);
    expect(question()).toBeNull();
    expect(opened).toEqual([]);
    expect(tabRefs()).toEqual([{ kind: "page", url: SETUP }]);
  });

  it("In Raft, tabs on: a middle click on an App page's link or an agent's App row is a tab too, opened from its panel", async () => {
    await renderDesktopWithTabs("beside", { extra: entries });
    expect(pressLink(PRIVACY, { button: 1 }, "auxclick")).toBe(false);
    expect(pressLink(AGENT_SITE, { button: 1 }, "auxclick")).toBe(false);
    expect(tabRefs()).toEqual([{ kind: "page", url: PRIVACY }, { kind: "page", url: AGENT_SITE }]);
    expect(opened).toEqual([]);
  });

  describe("an agent's workspace and context view markdown (E33): content links, decided like a message's", () => {
    const CONTEXT_SITE = "https://context.example.org/spec";
    const WORKSPACE_SITE = "https://workspace.example.org/readme";
    const RAFT_OWN = "https://app.raft.build/s/hq/channel/ch-9";
    const MAIL = "mailto:ops@example.org";
    const RELATIVE = "app://raft/notes/README.md";
    const agentEntries = (
      <>
        <AgentContextViewMarkdown source={`[spec](${CONTEXT_SITE}) and [ours](${RAFT_OWN})`} search={null} />
        <WorkspaceMarkdownLink href={WORKSPACE_SITE}>readme</WorkspaceMarkdownLink>
        <WorkspaceMarkdownLink href={MAIL}>mail</WorkspaceMarkdownLink>
        {/* A relative link in the agent's file (`notes/README.md`) as Raft Desktop's page resolves it, against app://raft. */}
        <a href={RELATIVE} target="_blank" rel="noopener noreferrer" {...webLinkProps}>notes</a>
      </>
    );
    const AGENT_SITES = [CONTEXT_SITE, WORKSPACE_SITE];
    const arrowOn = (href: string) => link(href).querySelector("svg.lucide-arrow-up-right");

    it("Browser, tabs on: the system browser by the link's own target, no tab, never asked (before: the same, but never decided)", async () => {
      await renderDesktopWithTabs("browser", { extra: agentEntries });
      for (const href of AGENT_SITES) {
        expect(link(href).hasAttribute("data-web-link"), href).toBe(true);
        expect(pressLink(href), href).toBe(true);
      }
      expect(tabRefs()).toEqual([]);
      expect(question()).toBeNull();
      expect(arrowOn(CONTEXT_SITE), "the context view's link still says it leaves Raft").not.toBeNull();
    });

    it("In Raft, tabs on: each a workspace tab (before: the system browser); the context view's ↗ gives way", async () => {
      await renderDesktopWithTabs("beside", { extra: agentEntries });
      await waitFor(() => expect(arrowOn(CONTEXT_SITE)).toBeNull());
      for (const href of AGENT_SITES) expect(pressLink(href), href).toBe(false);
      expect(tabRefs()).toEqual(AGENT_SITES.map((url) => ({ kind: "page", url })));
      expect(opened).toEqual([]);
    });

    it("not chosen, tabs on: each asks first (before: never asked); a Cmd-click never asks or records", async () => {
      await renderDesktopWithTabs(null, { extra: agentEntries });
      for (const href of AGENT_SITES) {
        expect(pressLink(href), href).toBe(false);
        expect(useWebLinkChoiceStore.getState().asking?.href, href).toBe(href);
        act(() => useWebLinkChoiceStore.setState({ asking: null }));
      }
      expect(pressLink(WORKSPACE_SITE, { metaKey: true })).toBe(false);
      expect(question()).toBeNull();
      expect(opened).toEqual([WORKSPACE_SITE]);
      expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBeNull();
      expect(tabRefs()).toEqual([]);
    });

    it("tabs off: In Raft opens it beside the conversation (before: the system browser); Browser leaves it to the link", async () => {
      const shell = await renderDesktopWithTabs("beside", { tabs: false, extra: agentEntries, host: true });
      expect(pressLink(CONTEXT_SITE)).toBe(false);
      expect(shell.intents.some((intent) => "url" in intent && intent.url === CONTEXT_SITE), "opened beside the conversation").toBe(true);
      localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "browser");
      expect(pressLink(WORKSPACE_SITE)).toBe(true);
      expect(shell.intents.some((intent) => "url" in intent && intent.url === WORKSPACE_SITE)).toBe(false);
      expect(opened).toEqual([]);
    });

    it("tabs off, not chosen: a plain, middle or Shift click asks too", async () => {
      await renderDesktopWithTabs(null, { tabs: false, extra: agentEntries, host: true });
      for (const [init, type] of [[{}, "click"], [{ button: 1 }, "auxclick"], [{ shiftKey: true }, "click"]] as const) {
        expect(pressLink(CONTEXT_SITE, init, type), type).toBe(false);
        expect(useWebLinkChoiceStore.getState().asking?.href).toBe(CONTEXT_SITE);
        act(() => useWebLinkChoiceStore.setState({ asking: null }));
      }
      expect(opened).toEqual([]);
    });

    it("another application's link (mailto:) and a relative link in it are left to their own way: never a page tab, never asked", async () => {
      await renderDesktopWithTabs(null, { extra: agentEntries });
      for (const href of [MAIL, RELATIVE]) {
        expect(link(href).hasAttribute("data-web-link"), href).toBe(true);
        expect(pressLink(href), `${href}: its own default`).toBe(true);
      }
      expect(question()).toBeNull();
      expect(tabRefs(), "no page tab for mailto: or app://").toEqual([]);
      expect(legacyCalls).toEqual([]);
    });

    it("a link to Raft's own page in it keeps its own way: never a web tab, never asked", async () => {
      await renderDesktopWithTabs(null, { extra: agentEntries });
      pressLink(RAFT_OWN);
      expect(question()).toBeNull();
      expect(tabRefs().some((ref) => ref.kind === "page"), "no web page tab").toBe(false);
      expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBeNull();
    });
  });

  describe("a link out of an App, tabs on (its tab beside a conversation, or the App in the main area)", () => {
    const railOwner = railBrowserOwner(SERVER, BOARD.clientId);
    async function appInMain(preference: "beside" | "browser" | null) {
      const shell = await renderDesktopWithTabs(preference, { browsers: [{ owner: railOwner, activeId: "m1", tabs: [{ id: "m1", url: BOARD.homepageUrl, title: "Board", loading: false }] }] });
      detach = attachBrowserViews(shell.tabs, railOwner);
      const main = showPageViewIn(railOwner, { at: "main" });
      cleanups.push(main);
      return shell;
    }
    const leave = (shell: Awaited<ReturnType<typeof appInMain>>, background = false) =>
      act(() => shell.ask({ url: OTHER, background, openerTabId: "m1", outsideApp: true }));

    it("In Raft: a tab in front, and the App stays in the main area", async () => {
      const shell = await appInMain("beside");
      leave(shell);
      expect(frontRefs()).toEqual([{ kind: "page", url: OTHER }]);
      expect(shell.intents.filter((intent) => intent.type === "navigate"), "the App's page stays").toEqual([]);
      expect(opened).toEqual([]);
    });

    it("Browser: the system browser, no tab (before: a tab whatever the setting)", async () => {
      const shell = await appInMain("browser");
      leave(shell);
      expect(opened).toEqual([OTHER]);
      expect(tabRefs()).toEqual([]);
    });

    it("not chosen: asks first (before: a tab, never asked); answered In Raft, a tab, and remembered", async () => {
      const shell = await appInMain(null);
      leave(shell);
      expect(question()).not.toBeNull();
      expect(tabRefs()).toEqual([]);
      await answer("beside");
      expect(localStorage.getItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)).toBe("beside");
      expect(tabRefs()).toEqual([{ kind: "page", url: OTHER }]);
      expect(opened).toEqual([]);
    });

    it("a link to another App installed here is not asked about: the App's rule", async () => {
      const shell = await appInMain(null);
      useInstalledAppsStore.setState({ serverId: SERVER, origins: [APP_ORIGIN, INSTALLED_ORIGIN] });
      act(() => shell.ask({ url: INSTALLED_LINK, background: false, openerTabId: "m1", outsideApp: true }));
      expect(question()).toBeNull();
      expect(opened).toEqual([]);
    });
  });
});

// #proj-workspace:#514: Cmd, Ctrl or Alt with the click sends ANY link to the system browser (raft-design
// navigation.md, How links open, step 1), Raft's own pages included, as the link menu's "Open Link in Browser
// (⌘-Click)" says: a content link to a Raft page (an Artifact's address in a message), a message link's chip, an
// Artifact's chip. The system browser gets the link's own public address; a plain click still opens it in Raft; in a
// browser nothing changes.
describe("Cmd/Ctrl/Alt-click on a link to a Raft page: the system browser, as every link (#proj-workspace:#514)", () => {
  const ARTIFACT_ID = "pt_11111111-1111-4111-8111-111111111111" as ArtifactId;
  const ARTIFACT_PAGE = `https://app.raft.build/artifacts/${ARTIFACT_ID}`;
  const MESSAGE_LINK = "https://app.raft.build/s/acme/channel/ch-1?message=m-1";
  const MODIFIERS = [{ metaKey: true }, { ctrlKey: true }, { altKey: true }] as const;
  let systemBrowser: ReturnType<typeof vi.fn>;
  const desktop = () => {
    (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: {}, openInSystemBrowser: systemBrowser };
  };
  beforeEach(() => {
    systemBrowser = vi.fn();
  });
  afterEach(() => {
    registerLegacyOpener("artifact", openArtifactLegacy);
  });

  function decideContent(init: MouseEventInit) {
    const anchor = document.createElement("a");
    anchor.href = ARTIFACT_PAGE;
    for (const [name, value] of Object.entries(webLinkProps)) anchor.setAttribute(name, value);
    document.body.append(anchor);
    const trigger = new MouseEvent("click", { button: 0, bubbles: true, cancelable: true, ...init });
    const decided = decideWebLinkOpen({ kind: "page", url: ARTIFACT_PAGE }, { from: "conversation", trigger, triggerEl: anchor });
    anchor.remove();
    return decided;
  }

  it("a content link to a Raft page (an Artifact's address in a message): the system browser on its address; a plain click opens it in Raft", () => {
    desktop();
    for (const modifier of MODIFIERS) {
      systemBrowser.mockClear();
      expect(decideContent(modifier), JSON.stringify(modifier)).toBe(true);
      expect(systemBrowser.mock.calls).toEqual([[ARTIFACT_PAGE]]);
    }
    systemBrowser.mockClear();
    expect(typeof decideContent({})).toBe("object");
    expect(systemBrowser).not.toHaveBeenCalled();
  });

  it("a browser: a Cmd-click on it is the browser's own, as before", () => {
    expect(typeof decideContent({ metaKey: true })).toBe("object");
    expect(systemBrowser).not.toHaveBeenCalled();
  });

  it("a message link's chip: the system browser on the link; a plain click opens the message in Raft", () => {
    desktop();
    const onOpen = vi.fn();
    render(<PermalinkReferenceChip href={MESSAGE_LINK} authorText={MESSAGE_LINK} quotedMessageUnavailable={false} channelLabel="#general" onOpenPermalink={onOpen} />);
    const link = screen.getByRole("link");
    for (const modifier of MODIFIERS) fireEvent.click(link, { button: 0, ...modifier });
    expect(systemBrowser.mock.calls).toEqual([[MESSAGE_LINK], [MESSAGE_LINK], [MESSAGE_LINK]]);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(link, { button: 0 });
    expect(onOpen.mock.calls).toEqual([[MESSAGE_LINK]]);
    expect(systemBrowser).toHaveBeenCalledTimes(3);
  });

  it("an agent's reminder's message link: the system browser on the link; a plain click opens the message in Raft", () => {
    desktop();
    const onOpen = vi.fn();
    const reminder = { reminderId: "r1", ownerAgentId: "a1", title: "Follow up", fireAt: "2026-12-10T09:00:00.000Z", createdAt: "2026-12-09T09:00:00.000Z", status: "pending", msgRef: "#general:m-1", msgPermalink: MESSAGE_LINK, recurrence: null } as const;
    render(<TestIntlProvider><AgentRemindersSection reminders={[reminder]} loading={false} error={null} onOpenMsgRef={onOpen} /></TestIntlProvider>);
    const link = screen.getByRole("link");
    for (const modifier of MODIFIERS) fireEvent.click(link, { button: 0, ...modifier });
    expect(systemBrowser.mock.calls).toEqual([[MESSAGE_LINK], [MESSAGE_LINK], [MESSAGE_LINK]]);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(link, { button: 0 });
    expect(onOpen.mock.calls).toEqual([[MESSAGE_LINK]]);
  });

  it("an Artifact's chip: the system browser on the chip's address; a plain click opens the Artifact in Raft", () => {
    desktop();
    const opened = vi.fn(() => true);
    registerLegacyOpener("artifact", opened);
    render(<a href={ARTIFACT_PAGE} onClick={(event) => openArtifactOnPlainClick(event, { id: ARTIFACT_ID, version: null })}>Plan</a>);
    const link = screen.getByRole("link");
    for (const modifier of MODIFIERS) fireEvent.click(link, { button: 0, ...modifier });
    expect(systemBrowser.mock.calls).toEqual([[ARTIFACT_PAGE], [ARTIFACT_PAGE], [ARTIFACT_PAGE]]);
    expect(opened).not.toHaveBeenCalled();
    fireEvent.click(link, { button: 0 });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(systemBrowser).toHaveBeenCalledTimes(3);
  });
});
