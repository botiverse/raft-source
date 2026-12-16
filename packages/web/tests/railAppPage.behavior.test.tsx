// Task #415 step 3: on a Raft Desktop shell that keeps rail-owned browsers (`list.railTabs`) an App's place opens
// the App's page in the main area, in a browser the rail owns (no conversation, no pinned tabs, the App's mark so it
// signs in by itself), its rail item selected and no sidebar beside it; leaving keeps its page and Chat's sidebar
// comes back as it was. Its menu leads with Reload, Copy link and App details, never Open in browser. An older shell
// opens it beside a conversation (step 2), the web in a new tab, neither selected. The rail draws an App's initials
// only until its icon loads, and never a plate behind a loaded one. Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import "./helpers/installResizeObserver";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { TooltipProvider } from "@botiverse/raft-ui";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { RailPlaceApp } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabState, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { TestIntlProvider } from "./helpers/intl";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: api }));
vi.mock("../src/components/toastBridge", () => ({ showToast: () => null, closeToast: () => {} }));
const clipboard = vi.hoisted(() => ({ copied: [] as string[] }));
vi.mock("../src/utils/selectMarkdown", () => ({ copyTextToClipboard: async (text: string) => { clipboard.copied.push(text); } }));

import { LeftRail } from "../src/components/layout/LeftRail";
import { RailAppRoute } from "../src/components/layout/RailAppPage";
import { RailAppIcon } from "../src/components/layout/RailAppPlace";
import { RailPlaceUnavailable } from "../src/components/layout/RailPlaceUnavailable";
import { shellRouteLayout } from "../src/components/layout/shellRouteLayout";
import { railModeForPath } from "../src/navigation/surfaces";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { useUIStore } from "../src/store/uiStore";
import { applyRailPlacesResponse, resetRailPlacesForTests, useRailPlacesStore } from "../src/store/railPlacesStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { handleRailBrowserRequest } from "../src/features/webPreview/railAppTabs";

const SERVER = "11111111-1111-4111-8111-111111111111";
const STAMP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTES_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const STAMP = { clientId: STAMP_ID, name: "Stamp", iconUrl: null as string | null, homepageUrl: "https://stamp.example/" };
const NOTES = { clientId: NOTES_ID, name: "Notes", iconUrl: null as string | null, homepageUrl: "https://notes.example/home" };
const OWNER = railBrowserOwner(SERVER, STAMP_ID);
const NOTES_OWNER = railBrowserOwner(SERVER, NOTES_ID);

const builtIn = (key: string) => ({ kind: "built_in", key });
const app = (value: typeof STAMP) => ({ kind: "app", key: `app:${value.clientId}`, app: value });
const answer = (stamp = STAMP) => ({ channelOrder: [], places: [builtIn("tasks"), app(stamp)], placesVersion: 1, placeableApps: [stamp, NOTES] });

/** A shell that keeps the tab list, with (or, an older one, without) rail-owned browsers. */
function installShell({ railTabs = true, pinned = false, explicitOpen = false }: { railTabs?: boolean; pinned?: boolean; explicitOpen?: boolean } = {}) {
  const intents: DesktopWebPreviewTabIntent[] = [];
  const presented: Array<[string | null, boolean]> = [];
  const reloaded: string[] = [];
  const answered: string[] = [];
  const listeners = new Set<(next: DesktopWebPreviewTabList) => void>();
  const stateListeners = new Set<(state: DesktopWebPreviewTabState) => void>();
  let list: DesktopWebPreviewTabList = {
    revision: 1,
    browsers: [],
    ...(pinned ? { pinned: { tabs: [{ id: "p1", url: "https://pinned.example/", title: "Pinned", loading: false }], activeId: "p1", open: true } } : null),
  };
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {},
    reload: (tabId: string) => { reloaded.push(tabId); },
    setBounds: () => {},
    setVisible: async () => null,
    onState: (handler: (state: DesktopWebPreviewTabState) => void) => {
      stateListeners.add(handler);
      return () => stateListeners.delete(handler);
    },
    answerPermission: (_tabId: string, _promptId: string, answer: string) => { answered.push(answer); },
    list: {
      get: async () => list,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => {
        intents.push(intent);
        if (intent.type === "open" && !list.browsers.some((each) => each.owner === intent.owner)) {
          const id = `r${list.browsers.length + 1}`;
          list = { ...list, revision: (list.revision ?? 0) + 1, browsers: [...list.browsers, { owner: intent.owner, activeId: id, tabs: [{ id, url: intent.url, title: "Stamp", loading: false }] }] };
        }
        if (intent.type === "close") list = { ...list, revision: (list.revision ?? 0) + 1, browsers: list.browsers.filter((each) => each.owner !== intent.owner) };
        if (intent.type === "navigate") list = withUrl(intent.owner, intent.url);
        return list;
      },
      present: (owner: string | null, showing: boolean) => { presented.push([owner, showing]); },
      onChange: (handler: (next: DesktopWebPreviewTabList) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      pins: true as const,
      ...(railTabs ? { railTabs: true as const } : null),
      ...(explicitOpen ? { explicitOpen: true as const } : null),
    },
  } satisfies DesktopWebPreviewTabsBridge;
  function withUrl(owner: string, url: string, loading = false): DesktopWebPreviewTabList {
    return { ...list, revision: (list.revision ?? 0) + 1, browsers: list.browsers.map((each) => (each.owner === owner ? { ...each, tabs: each.tabs.map((tab) => ({ ...tab, url, loading })) } : each)) };
  }
  /** The App's page reports an address (a navigation it made, a redirect), loading or not: the shell's list changes. */
  const report = (url: string, loading = false, owner = OWNER) => {
    list = withUrl(owner, url, loading);
    for (const listener of listeners) listener(list);
  };
  /** The shell reports a tab's page (its state channel). */
  const state = (tabId: string, extra: Partial<DesktopWebPreviewTabState> = {}) => {
    for (const listener of stateListeners) listener({ tabId, url: STAMP.homepageUrl, title: "Stamp", canGoBack: false, canGoForward: false, loading: true, ...extra });
  };
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
  return { intents, presented, reloaded, answered, report, state };
}

beforeEach(() => {
  resetRailPlacesForTests();
  clipboard.copied.length = 0;
  // The person's places are behind workspace_tabs_v0 (rail_places_v0 folded into it): these tests run with it on.
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  api.get.mockImplementation(async (url: string) => (url === `/servers/${SERVER}/sidebar-order` ? { data: answer() } : { data: {} }));
  useServerStore.setState({ current: { id: SERVER, name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1", railTabOrder: null } } as never);
});

afterEach(() => {
  cleanup();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null });
});

let goTo: ((path: string) => void) | null = null;
function Probe() {
  const location = useLocation();
  goTo = useNavigate();
  return <span data-testid="location">{location.pathname}</span>;
}

function renderShell(path = "/s/hq/tasks", data = answer()) {
  applyRailPlacesResponse(SERVER, data);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TestIntlProvider>
        <TooltipProvider>
          <LeftRail topBar />
          <div style={{ position: "relative" }}>
            <Routes>
              <Route path="/s/:slug/app/:clientId" element={<RailAppRoute />} />
              <Route path="*" element={<span data-testid="other-page" />} />
            </Routes>
            <RailPlaceUnavailable />
          </div>
          <Probe />
        </TooltipProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

const stampItem = () => screen.getByRole("navigation").querySelector<HTMLElement>(`[data-rail-tab-id="app:${STAMP_ID}"] [data-testid="left-rail-app-place"]`)!;

test("an App's place opens its page in the main area, in a browser the rail owns with the App's mark; its item is selected, Chat isn't, and it takes no ↗", async () => {
  const shell = installShell();
  renderShell();
  const stamp = stampItem();
  expect(stamp.getAttribute("aria-label")).toBe("Stamp");
  expect(screen.queryByTestId("left-rail-app-place-external")).toBeNull();
  fireEvent.click(stamp, { button: 0 });
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`));
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "open", owner: OWNER, url: STAMP.homepageUrl, app: { origin: "https://stamp.example" } }));
  // Its page shows where the main area is: the native view's placeholder, presented as showing.
  await screen.findByTestId("web-preview-native");
  await waitFor(() => expect(shell.presented.at(-1)).toEqual([OWNER, true]));
  expect(stampItem().getAttribute("data-selected")).toBe("true");
  expect(stampItem().getAttribute("aria-current")).toBe("page");
  expect(screen.getByTestId("left-rail-tab-chat").getAttribute("data-selected")).not.toBe("true");
  expect(screen.getByTestId("left-rail-tab-tasks").getAttribute("data-selected")).not.toBe("true");
  // Going elsewhere hides it (the shell keeps the page: the browser stays listed) and the item isn't selected.
  act(() => goTo!("/s/hq/tasks"));
  await waitFor(() => expect(shell.presented.at(-1)).toEqual([null, false]));
  expect(useBrowserTabsStore.getState().browsers[OWNER]).toBeDefined();
  expect(shell.intents.some((intent) => intent.type === "close")).toBe(false);
  expect(stampItem().getAttribute("data-selected")).not.toBe("true");
});

test("an App chosen in More opens its page in the main area and More closes, so no menu covers the page", async () => {
  const shell = installShell();
  renderShell();
  fireEvent.click(screen.getByTestId("left-rail-more"));
  const menu = await screen.findByTestId("left-rail-more-menu");
  const notes = within(menu).getByTestId("left-rail-more-app");
  expect(notes.getAttribute("data-app-client-id")).toBe(NOTES_ID);
  fireEvent.click(notes, { button: 0 });
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${NOTES_ID}`));
  await waitFor(() => expect(shell.intents).toContainEqual(expect.objectContaining({ type: "open", owner: NOTES_OWNER })));
  await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
  await screen.findByTestId("web-preview-native");
  expect(screen.getByTestId("left-rail-more").getAttribute("aria-expanded")).toBe("false");
});

test("#441 while the shell holds the App's page for its first document, its place says it opens (after 200ms, so a fast App never flashes); then the page shows", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  const place = await screen.findByTestId("web-preview-native");
  vi.useFakeTimers();
  try {
    act(() => shell.state("r1", { opening: true }));
    const area = place.parentElement!;
    expect(area.getAttribute("aria-busy")).toBe("true");
    act(() => { vi.advanceTimersByTime(199); });
    expect(screen.queryByTestId("rail-app-opening")).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const opening = screen.getByTestId("rail-app-opening");
    expect(opening.textContent).toBe("Opening Stamp");
    expect(within(opening).getByLabelText("Opening Stamp")).toBeTruthy();
    // The page has its first document: the shell shows it, and its place no longer covers it.
    act(() => shell.state("r1", { opening: false, loading: false }));
    expect(screen.queryByTestId("rail-app-opening")).toBeNull();
    expect(area.getAttribute("aria-busy")).toBeNull();
    // A fast one: shown again within 200ms of opening, nothing ever appears.
    act(() => shell.state("r1", { opening: true }));
    act(() => { vi.advanceTimersByTime(150); });
    act(() => shell.state("r1", { opening: false }));
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByTestId("rail-app-opening")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a rail-owned browser is the App's tab alone: the window's pinned tabs never lead it", async () => {
  installShell({ pinned: true });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  const browser = useBrowserTabsStore.getState().browsers[OWNER]!;
  expect(browser.tabs.map((tab) => tab.id)).toEqual(["r1"]);
  expect(browser.activeId).toBe("r1");
  expect(screen.getByTestId("web-preview-native").getAttribute("data-tab")).toBe("r1");
});

test("the App's page has no sidebar beside it and no collapse toggle; Chat's sidebar comes back as it was left", () => {
  const app = shellRouteLayout(`/s/hq/app/${STAMP_ID}`, "/s/hq", { isDesktop: true, searchSlotOpen: false });
  expect([app.hideSidebar, app.sidebarCollapsible]).toEqual([true, false]);
  expect(railModeForPath(`/s/hq/app/${STAMP_ID}`, "/s/hq")).toBe("app");
  // The remembered collapsed state is the device's, untouched by the App's page: Chat shows it again.
  useUIStore.getState().setSidebarHidden(true);
  const chat = shellRouteLayout("/s/hq/channel/c1", "/s/hq", { isDesktop: true, searchSlotOpen: false });
  expect([chat.hideSidebar, chat.sidebarCollapsible, useUIStore.getState().sidebarHidden]).toEqual([false, true, true]);
  useUIStore.getState().setSidebarHidden(false);
});

test("an App's menu leads with Reload, Copy link and App details, never Open in browser; Reload reloads its page", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  fireEvent.contextMenu(stampItem());
  const menu = await screen.findByTestId("rail-place-menu");
  const names = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
  expect(names).toEqual(["Reload", "Copy link", "App details", "Move up", "Move down", "Remove from navigation bar", "Edit navigation bar"]);
  expect(names.some((name) => /browser/i.test(name ?? ""))).toBe(false);
  fireEvent.click(within(menu).getByTestId("rail-place-menu-reload"));
  expect(shell.reloaded).toEqual(["r1"]);
});

test("Copy link gives the page the App is on, while it is on the App's own origin", async () => {
  installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => {
    const browser = useBrowserTabsStore.getState().browsers[OWNER]!;
    useBrowserTabsStore.setState({ browsers: { [OWNER]: { ...browser, tabs: [{ ...browser.tabs[0]!, url: "https://stamp.example/pr/42" }] } } });
  });
  fireEvent.contextMenu(stampItem());
  fireEvent.click(within(await screen.findByTestId("rail-place-menu")).getByTestId("rail-place-menu-copy-link"));
  await waitFor(() => expect(clipboard.copied).toEqual(["https://stamp.example/pr/42"]));
});

test("an older shell (no railTabs) opens the App beside a conversation as before: no App page, never selected", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    const shell = installShell({ railTabs: false });
    renderShell();
    fireEvent.click(stampItem(), { button: 0 });
    // No conversation was ever opened here: the system browser, as step 2.
    await waitFor(() => expect(open).toHaveBeenCalledWith(STAMP.homepageUrl, "_blank", "noopener,noreferrer"));
    expect(screen.getByTestId("location").textContent).toBe("/s/hq/tasks");
    expect(shell.intents.some((intent) => intent.owner === OWNER)).toBe(false);
    expect(stampItem().getAttribute("data-selected")).not.toBe("true");
    fireEvent.contextMenu(stampItem());
    expect(within(await screen.findByTestId("rail-place-menu")).queryByTestId("rail-place-menu-reload")).toBeNull();
  } finally {
    open.mockRestore();
  }
});

test("the App page's address on an older shell, or on the web, goes to the server's home", async () => {
  installShell({ railTabs: false });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq"));
  cleanup();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq"));
  // On the web its place keeps ↗ and is never selected.
  expect(stampItem().getAttribute("aria-label")).toBe("Stamp (opens in a new tab)");
  expect(stampItem().getAttribute("data-selected")).not.toBe("true");
});

test("an App that stops being usable while its page shows: its empty state where it was, its page closed, nothing selected", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => applyRailPlacesResponse(SERVER, { channelOrder: [], places: [builtIn("tasks")], placesVersion: 2, placeableApps: [NOTES] }));
  await screen.findByTestId("rail-place-unavailable");
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "close", owner: OWNER }));
  expect(screen.queryByTestId("web-preview-native")).toBeNull();
});

/** The places as last read a minute ago (older than a click opens on without reading them again). */
function ageRailPlaces() {
  act(() => useRailPlacesStore.setState((state) => ({ snapshot: state.snapshot ? { ...state.snapshot, loadedAt: Date.now() - 60_000 } : null })));
}

/** The next reads of the places wait until `answer` gives them their answer. */
function holdPlacesReads() {
  const waiting: Array<(data: unknown) => void> = [];
  api.get.mockImplementation((url: string) => (url === `/servers/${SERVER}/sidebar-order`
    ? new Promise((resolve) => { waiting.push((data) => resolve({ data })); })
    : Promise.resolve({ data: {} })));
  return {
    reads: () => api.get.mock.calls.filter(([url]) => url === `/servers/${SERVER}/sidebar-order`).length,
    answer: async (data: unknown) => {
      await act(async () => {
        for (const resolve of waiting.splice(0)) resolve(data);
      });
    },
  };
}

const withoutStamp = { channelOrder: [], places: [builtIn("tasks")], placesVersion: 2, placeableApps: [NOTES] };

test("a click on an App the last read of the places lists opens its page at once, however old that read; they are read again behind it", async () => {
  const shell = installShell();
  renderShell();
  ageRailPlaces();
  const held = holdPlacesReads();
  api.get.mockClear();
  fireEvent.click(stampItem(), { button: 0 });
  // Nothing awaited before it opens: the page is the address while the read is still out.
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  expect(held.reads()).toBe(1);
  await screen.findByTestId("web-preview-native");
  await held.answer(answer());
  // The page shares that one read, and an answer that still lists the App changes nothing.
  expect(held.reads()).toBe(1);
  expect(screen.queryByTestId("rail-place-unavailable")).toBeNull();
  expect(shell.intents.some((intent) => intent.type === "close")).toBe(false);
  expect(screen.getByTestId("web-preview-native")).toBeTruthy();
});

test("a read behind an opened App's page that drops it: its empty state where it was, its page closed", async () => {
  const shell = installShell();
  renderShell();
  ageRailPlaces();
  const held = holdPlacesReads();
  fireEvent.click(stampItem(), { button: 0 });
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  await held.answer(withoutStamp);
  await screen.findByTestId("rail-place-unavailable");
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "close", owner: OWNER }));
  expect(screen.queryByTestId("web-preview-native")).toBeNull();
});

test("its item clicked again on its page, off its origin, sends it home at once with the places a while old", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => shell.report("https://accounts.example/sign-in"));
  await screen.findByTestId("rail-app-origin-head");
  ageRailPlaces();
  const held = holdPlacesReads();
  fireEvent.click(stampItem(), { button: 0 });
  // Before the read behind it answers.
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "navigate", owner: OWNER, tabId: "r1", url: STAMP.homepageUrl }));
  await held.answer(answer());
});

test("a click on an App the last read doesn't list waits for the places, then opens its page, or its empty state where the person is", async () => {
  installShell();
  renderShell("/s/hq/tasks", { ...answer(), placeableApps: [NOTES] });
  ageRailPlaces();
  let held = holdPlacesReads();
  fireEvent.click(stampItem(), { button: 0 });
  await act(async () => {});
  expect(screen.getByTestId("location").textContent).toBe("/s/hq/tasks");
  expect(screen.queryByTestId("rail-place-unavailable")).toBeNull();
  await held.answer({ ...answer(), placesVersion: 2 });
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`));

  cleanup();
  resetRailPlacesForTests();
  renderShell("/s/hq/tasks", { ...answer(), placeableApps: [NOTES] });
  ageRailPlaces();
  held = holdPlacesReads();
  fireEvent.click(stampItem(), { button: 0 });
  await act(async () => {});
  expect(screen.queryByTestId("rail-place-unavailable")).toBeNull();
  await held.answer({ ...withoutStamp, places: [builtIn("tasks"), app(STAMP)] });
  await screen.findByTestId("rail-place-unavailable");
  expect(screen.getByTestId("location").textContent).toBe("/s/hq/tasks");
});

test("a link out of the App: to another App with a page, that App's page; to another site, the system browser; browser keys do nothing", async () => {
  installShell();
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    renderShell(`/s/hq/app/${STAMP_ID}`);
    await screen.findByTestId("web-preview-native");
    const { useInstalledAppsStore } = await import("../src/features/webPreview/installedApps");
    useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://notes.example", "https://stamp.example"], icons: {} });
    act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: "https://elsewhere.example/a", background: false, openerTabId: "r1", outsideApp: true }));
    expect(open).toHaveBeenCalledWith("https://elsewhere.example/a", "_blank", "noopener,noreferrer");
    act(() => handleRailBrowserRequest(OWNER, { type: "command", command: "close-tab", tabId: "r1" }));
    expect(useBrowserTabsStore.getState().browsers[OWNER]).toBeDefined();
    act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: "https://notes.example/home", background: false, openerTabId: "r1", outsideApp: true }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${NOTES_ID}`));
  } finally {
    open.mockRestore();
  }
});

test("a link to a page of another App that has a page: that App's page in the main area, sent to the link's page (its mark kept)", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${NOTES_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => goTo!(`/s/hq/app/${STAMP_ID}`));
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "open", owner: OWNER, url: STAMP.homepageUrl, app: { origin: "https://stamp.example" } }));
  const { useInstalledAppsStore } = await import("../src/features/webPreview/installedApps");
  useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://notes.example", "https://stamp.example"], icons: {} });
  act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: "https://notes.example/page2?x=1#top", background: false, openerTabId: "r2", outsideApp: true }));
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${NOTES_ID}`));
  // Its tab goes to the page the link is to (a navigation within the App's origin: the shell keeps the App's mark),
  // and its page comes to the main area where it is, marked the App's again.
  expect(shell.intents).toContainEqual({ type: "navigate", owner: NOTES_OWNER, tabId: "r1", url: "https://notes.example/page2?x=1#top" });
  await waitFor(() => expect(shell.intents.filter((intent) => intent.type === "open" && intent.owner === NOTES_OWNER)).toHaveLength(2));
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[NOTES_OWNER]!.tabs[0]!.url).toBe("https://notes.example/page2?x=1#top"));
  expect(shell.intents.some((intent) => intent.type === "navigate" && intent.owner === NOTES_OWNER && intent.url === NOTES.homepageUrl)).toBe(false);
});

test("#518 a link or window out of an App to the page another App already shows: that page loads again (the page asked), as a browser's new tab would", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${NOTES_ID}`);
  await screen.findByTestId("web-preview-native");
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[NOTES_OWNER]?.tabs[0]?.url).toBe(NOTES.homepageUrl));
  act(() => goTo!(`/s/hq/app/${STAMP_ID}`));
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "open", owner: OWNER, url: STAMP.homepageUrl, app: { origin: "https://stamp.example" } }));
  const { useInstalledAppsStore } = await import("../src/features/webPreview/installedApps");
  useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://notes.example", "https://stamp.example"], icons: {} });
  act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: NOTES.homepageUrl, background: false, openerTabId: "r2", outsideApp: true }));
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${NOTES_ID}`));
  expect(shell.intents.filter((intent) => intent.type === "navigate" && intent.owner === NOTES_OWNER)).toEqual([{ type: "navigate", owner: NOTES_OWNER, tabId: "r1", url: NOTES.homepageUrl }]);
});

test("a link to a page of another App with no page yet: that App's page opens on the link's page, not its homepage", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  const { useInstalledAppsStore } = await import("../src/features/webPreview/installedApps");
  useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://notes.example", "https://stamp.example"], icons: {} });
  act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: "https://notes.example/page2", background: false, openerTabId: "r1", outsideApp: true }));
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${NOTES_ID}`));
  // A page asked for it (byPage): where the shell still has that App's page on the address, it loads it again (#518).
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "open", owner: NOTES_OWNER, url: "https://notes.example/page2", app: { origin: "https://notes.example" }, byPage: true }));
  expect(shell.intents.some((intent) => intent.type === "open" && intent.owner === NOTES_OWNER && intent.url === NOTES.homepageUrl)).toBe(false);
  // Only that once: coming back to it later opens it where it is (its homepage asked, which lands on its page).
  act(() => goTo!("/s/hq/tasks"));
  act(() => goTo!(`/s/hq/app/${NOTES_ID}`));
  await waitFor(() => expect(shell.intents.at(-1)).toEqual({ type: "open", owner: NOTES_OWNER, url: NOTES.homepageUrl, app: { origin: "https://notes.example" } }));
});

test("#513 a link to a page of another App this page knows no page of: an explicit open (the shell may keep that App's page elsewhere); its rail icon later keeps where it is", async () => {
  const shell = installShell({ explicitOpen: true });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  // The App opened as itself: no explicit open.
  expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([{ type: "open", owner: OWNER, url: STAMP.homepageUrl, app: { origin: "https://stamp.example" } }]);
  const { useInstalledAppsStore } = await import("../src/features/webPreview/installedApps");
  useInstalledAppsStore.setState({ serverId: SERVER, origins: ["https://notes.example", "https://stamp.example"], icons: {} });
  act(() => handleRailBrowserRequest(OWNER, { type: "open-tab", url: "https://notes.example/page2", background: false, openerTabId: "r1", outsideApp: true }));
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "open", owner: NOTES_OWNER, url: "https://notes.example/page2", app: { origin: "https://notes.example" }, explicit: true, byPage: true }));
  act(() => goTo!("/s/hq/tasks"));
  act(() => goTo!(`/s/hq/app/${NOTES_ID}`));
  await waitFor(() => expect(shell.intents.at(-1)).toEqual({ type: "open", owner: NOTES_OWNER, url: NOTES.homepageUrl, app: { origin: "https://notes.example" } }));
});

test("#513 a deep link kept for an App's page that never opened is forgotten; a link to the page it shows sends nothing (no reload)", async () => {
  const { forgetRailAppStart, openRailAppAt, railAppStart } = await import("../src/features/webPreview/railAppTabs");
  openRailAppAt(NOTES_OWNER, "https://notes.example/page2");
  forgetRailAppStart(NOTES_OWNER);
  expect(railAppStart(NOTES_OWNER, NOTES.homepageUrl, "https://notes.example")).toEqual({ url: NOTES.homepageUrl, explicit: false });
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[OWNER]?.tabs[0]?.url).toBe(STAMP.homepageUrl));
  act(() => openRailAppAt(OWNER, STAMP.homepageUrl));
  expect(shell.intents.some((intent) => intent.type === "navigate")).toBe(false);
  act(() => openRailAppAt(OWNER, "https://stamp.example/pr/7"));
  expect(shell.intents.filter((intent) => intent.type === "navigate")).toEqual([{ type: "navigate", owner: OWNER, tabId: "r1", url: "https://stamp.example/pr/7" }]);
});

test("the rail draws an App's initials until its icon loads, then the icon alone; where it fails, the initials again", async () => {
  installShell();
  renderShell("/s/hq/tasks", answer({ ...STAMP, iconUrl: "https://stamp.example/icon.png" }));
  const icon = () => stampItem().querySelector<HTMLElement>('[data-testid="rail-app-icon"]')!;
  expect(icon().getAttribute("data-icon-state")).toBe("loading");
  expect(icon().textContent).toBe("ST");
  fireEvent.load(icon().querySelector("img")!);
  expect(icon().getAttribute("data-icon-state")).toBe("loaded");
  // No plate behind it: the sticker with the initials is gone, the image is all there is.
  expect(icon().textContent).toBe("");
  expect(icon().querySelector('[data-avatar-type="app"]')).toBeNull();
  cleanup();
  renderShell("/s/hq/tasks", answer({ ...STAMP, iconUrl: "https://stamp.example/broken.png" }));
  fireEvent.error(icon().querySelector("img")!);
  expect(icon().getAttribute("data-icon-state")).toBe("failed");
  expect(icon().querySelector("img")).toBeNull();
  expect(icon().textContent).toBe("ST");
});

test("off the App's origin the page has a domain header: Back to the App and the host it is on; back on the origin it goes", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  expect(screen.queryByTestId("rail-app-origin-head")).toBeNull();
  // The App sent its page to a sign-in elsewhere (an IDN host: punycode).
  act(() => shell.report("https://bücher.example/login?next=%2F"));
  const header = await screen.findByTestId("rail-app-origin-head");
  expect(within(header).getByTestId("rail-app-origin-host").textContent).toBe("xn--bcher-kva.example");
  expect(within(header).getByTestId("rail-app-origin").getAttribute("title")).toBe("https://xn--bcher-kva.example/login?next=%2F");
  // https, loaded: no Not secure, no loading line.
  expect(within(header).queryByTestId("rail-app-origin-not-secure")).toBeNull();
  expect(within(header).queryByTestId("rail-app-origin-loading")).toBeNull();
  expect(within(header).getByTestId("rail-app-origin-back").textContent).toBe("Back to Stamp");
  // It sits above the page and pushes it down: the placeholder comes after it.
  expect(header.compareDocumentPosition(screen.getByTestId("web-preview-native")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(within(header).getByTestId("rail-app-origin-back"));
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "navigate", owner: OWNER, tabId: "r1", url: STAMP.homepageUrl }));
  await waitFor(() => expect(screen.queryByTestId("rail-app-origin-head")).toBeNull());
  // Another page on the App's own origin: no header.
  act(() => shell.report("https://stamp.example/pr/42"));
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[OWNER]!.tabs[0]!.url).toBe("https://stamp.example/pr/42"));
  expect(screen.queryByTestId("rail-app-origin-head")).toBeNull();
});

test("its rail item clicked again while its page is off the App's origin sends the page home; on the origin, nothing changes", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => shell.report("https://stamp.example/pr/42"));
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[OWNER]!.tabs[0]!.url).toBe("https://stamp.example/pr/42"));
  fireEvent.click(stampItem(), { button: 0 });
  await act(async () => {});
  expect(shell.intents.some((intent) => intent.type === "navigate")).toBe(false);
  act(() => shell.report("https://accounts.example/sign-in"));
  await screen.findByTestId("rail-app-origin-head");
  fireEvent.click(stampItem(), { button: 0 });
  await waitFor(() => expect(shell.intents).toContainEqual({ type: "navigate", owner: OWNER, tabId: "r1", url: STAMP.homepageUrl }));
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
});

test("coming back to the App from elsewhere keeps its page where it was, off its origin too", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => shell.report("https://accounts.example/sign-in"));
  await screen.findByTestId("rail-app-origin-head");
  act(() => goTo!("/s/hq/tasks"));
  fireEvent.click(stampItem(), { button: 0 });
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`));
  await screen.findByTestId("rail-app-origin-head");
  expect(shell.intents.some((intent) => intent.type === "navigate")).toBe(false);
});

test("the App's device prompt and what the shell refused it show above its page, pushing it down", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => useBrowserTabsStore.getState().applyState(OWNER, {
    tabId: "r1", url: STAMP.homepageUrl, title: "Stamp", canGoBack: false, canGoForward: false, loading: false,
    permissionPrompt: { id: "p1", origin: "https://stamp.example", kinds: ["microphone"] },
    blocked: { url: "https://stamp.example/", reason: "popup", at: 5 },
  }));
  const prompt = await screen.findByTestId("web-preview-permission-prompt");
  const notice = screen.getByTestId("web-preview-blocked");
  const view = screen.getByTestId("web-preview-native");
  expect(prompt.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(notice.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByTestId("web-preview-permission-allow"));
  expect(shell.answered).toEqual(["allow"]);
});

test("the domain head: a host too long loses its start, never its end; Not secure on http; a spinner while the page loads", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  const long = "accounts.google.com.sign-in.secure-identity-verification-service.account-recovery.evil-example.net";
  act(() => shell.report(`http://${long}/challenge`, true));
  const head = await screen.findByTestId("rail-app-origin-head");
  // The host is laid right to left in a truncating box (the ellipsis takes its start), the host itself left to right.
  const host = within(head).getByTestId("rail-app-origin-host").querySelector<HTMLElement>('[data-slot="site-domain"]')!;
  expect(host).toBeTruthy();
  expect(host.className).toContain("truncate");
  expect(host.className).toContain("[direction:rtl]");
  const bdi = host.querySelector("bdi")!;
  expect([bdi.getAttribute("dir"), bdi.textContent]).toEqual(["ltr", long]);
  // The App's name gives up its room first: the button shrinks, the host's box doesn't.
  expect(within(head).getByTestId("rail-app-origin-back").className).toContain("shrink");
  expect(within(head).getByTestId("rail-app-origin").className).toContain("flex-none");
  expect(within(head).getByTestId("rail-app-origin-not-secure").textContent).toBe("Not secure");
  // Loading: the page loading line along the head's bottom edge (#441, Kirby), after its 200ms.
  expect((await within(head).findByTestId("rail-app-origin-loading")).getAttribute("data-slot")).toBe("page-loading-line");
  // Loaded: the line fills and goes; the address stays http.
  act(() => shell.report(`http://${long}/challenge`, false));
  await waitFor(() => expect(within(screen.getByTestId("rail-app-origin-head")).queryByTestId("rail-app-origin-loading")).toBeNull());
  expect(within(screen.getByTestId("rail-app-origin-head")).getByTestId("rail-app-origin-not-secure")).toBeTruthy();
});

test("off the App's origin with a device prompt: the head on top, the prompt under it, then the page", async () => {
  const shell = installShell();
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  act(() => shell.report("https://accounts.example/sign-in"));
  await screen.findByTestId("rail-app-origin-head");
  act(() => useBrowserTabsStore.getState().applyState(OWNER, {
    tabId: "r1", url: "https://accounts.example/sign-in", title: "Sign in", canGoBack: false, canGoForward: false, loading: false,
    permissionPrompt: { id: "p1", origin: "https://accounts.example", kinds: ["camera"] },
  }));
  const prompt = await screen.findByTestId("web-preview-permission-prompt");
  const head = screen.getByTestId("rail-app-origin-head");
  expect(head.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(prompt.compareDocumentPosition(screen.getByTestId("web-preview-native")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("with workspace_tabs_v0 off the App page's address goes to the server's home, and the rail has no App to open", async () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const shell = installShell({ railTabs: true });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq"));
  expect(screen.getByRole("navigation").querySelector("[data-testid='left-rail-app-place']")).toBeNull();
  // No rail-owned browser was opened.
  expect(shell.intents.filter((intent) => intent.type === "open")).toEqual([]);
});

// The transition (design 第九版 / artifact v15, 开关, with AppFather's web correction #proj-workspace:4a79be72): in
// Raft Desktop an App's page is in the main area where workspace_tabs_v0 is on (rail_places_v0 folded into it,
// #proj-workspace:#500); the web never.
test("workspace_tabs_v0 on alone: in Raft Desktop the App page's address shows the App's page, its place on the rail selected", async () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const shell = installShell({ railTabs: true });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await screen.findByTestId("web-preview-native");
  expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  expect(shell.intents).toContainEqual(expect.objectContaining({ type: "open", owner: OWNER, url: STAMP.homepageUrl }));
  // The rail is the person's places, with the App on it, selected.
  await waitFor(() => expect(stampItem().getAttribute("data-selected")).toBe("true"));
});

test("on the web workspace_tabs_v0 changes nothing: the App page's address goes to the server's home, its place keeps ↗", async () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq"));
  expect(stampItem().getAttribute("aria-label")).toBe("Stamp (opens in a new tab)");
  expect(stampItem().getAttribute("data-selected")).not.toBe("true");
});

test("on an older shell (no railTabs) workspace_tabs_v0 changes nothing either: the server's home", async () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  installShell({ railTabs: false });
  renderShell(`/s/hq/app/${STAMP_ID}`);
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq"));
});

test("while workspace_tabs_v0 loads the App page's address waits (a reload keeps the App's page once it answers on)", async () => {
  resetServerFeatureFlagsForTests();
  // The flags' answer never comes back while the page is drawn.
  api.post.mockImplementation(() => new Promise(() => {}));
  try {
    installShell({ railTabs: true });
    renderShell(`/s/hq/app/${STAMP_ID}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
    act(() => setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true));
    await waitFor(() => expect(stampItem().getAttribute("data-selected")).toBe("true"));
    expect(screen.getByTestId("location").textContent).toBe(`/s/hq/app/${STAMP_ID}`);
  } finally {
    api.post.mockReset();
  }
});

// #proj-apps:#152: an App's monochrome icon on its places. The rail, More and Edit navigation bar draw it as Raft draws
// its own icons: an <svg> filled with currentColor and masked by the icon, so the list it is in sizes and colours it.
// Under the ↗ its mask is intersected with one that leaves the corner out. It is loaded first as a CORS image (a mask
// has no load event and a failed one draws nothing): the initials until then, the logo if it fails (a CDN without
// CORS). A page tab keeps the logo.
/** The images the icon preloads: what each asked for, and a way to answer it. */
const preloads: FakeImage[] = [];
class FakeImage {
  crossOrigin: string | null = null;
  src = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    preloads.push(this);
  }
}
const preloadOf = (url: string) => preloads.find((image) => image.src === url)!;

let unique = 0;
/** A fresh address per test: a loaded icon is remembered for the page. */
const iconAddress = () => `https://cdn.example.test/integration-logos/app/${++unique}.webp`;

const MONO_STAMP: RailPlaceApp = { clientId: "c1", name: "Stamp", iconUrl: "https://cdn.example.test/logo.webp", monochromeIconUrl: null, homepageUrl: "https://stamp.example/" };

/** Each monochrome test answers the icon's preloads itself: Image is a fake for its duration. */
function stubPreloads() {
  preloads.length = 0;
  vi.stubGlobal("Image", FakeImage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

function renderIcon(app: RailPlaceApp, props: { cutout?: boolean; logo?: boolean } = {}) {
  return render(<TestIntlProvider><div data-testid="host"><RailAppIcon app={app} {...props} /></div></TestIntlProvider>);
}
const glyphIcon = () => screen.getByTestId("rail-app-icon");

test("a monochrome icon: the initials until it has loaded as a CORS image, then a currentColor box masked by it", () => {
  stubPreloads();
  const url = iconAddress();
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: url });
  expect(glyphIcon().getAttribute("data-icon-state")).toBe("loading");
  expect(glyphIcon().textContent).toBe("ST");
  // Loaded in the mode the mask is fetched in, so a CDN that doesn't allow this origin fails here, not in the mask.
  expect(preloadOf(url).crossOrigin).toBe("anonymous");
  act(() => preloadOf(url).onload!());
  expect(glyphIcon().getAttribute("data-icon-state")).toBe("loaded");
  expect(glyphIcon().getAttribute("data-icon-kind")).toBe("monochrome");
  // An <svg>, so each list's own icon rules size and colour it; filled with the item's colour, no plate, no initials.
  expect(glyphIcon().tagName.toLowerCase()).toBe("svg");
  expect(glyphIcon().querySelector("rect")!.getAttribute("fill")).toBe("currentColor");
  expect(glyphIcon().style.getPropertyValue("--app-glyph")).toBe(`url(${JSON.stringify(url)})`);
  expect(glyphIcon().getAttribute("class")).toContain("[mask-image:var(--app-glyph)]");
  expect(glyphIcon().getAttribute("class")).not.toContain("mask-composite");
  expect(glyphIcon().textContent).toBe("");
  expect(screen.queryByRole("img")).toBeNull();
  // No logo was fetched: the monochrome icon is the place's icon.
  expect(screen.getByTestId("host").querySelector("img")).toBeNull();
  // Drawn again (dragged, moved into More), it is drawn at once.
  cleanup();
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: url });
  expect(glyphIcon().getAttribute("data-icon-state")).toBe("loaded");
});

test("an icon served by the API (no CDN) goes in the mask as an absolute address, the page's own", () => {
  stubPreloads();
  const url = `/api/integration-logos/c1/${++unique}.webp`;
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: url });
  act(() => preloadOf(url).onload!());
  expect(glyphIcon().style.getPropertyValue("--app-glyph")).toBe(`url(${JSON.stringify(new URL(url, document.baseURI).href)})`);
});

test("under the ↗ the icon's mask is intersected with one that leaves the corner out, never excluded", () => {
  stubPreloads();
  const url = iconAddress();
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: url }, { cutout: true });
  act(() => preloadOf(url).onload!());
  const classes = glyphIcon().getAttribute("class")!;
  expect(classes).toContain("[mask-image:var(--app-glyph),radial-gradient(circle_at_21.5px_21.5px,transparent_9.5px,#000_10px)]");
  expect(classes).toContain("[mask-composite:intersect]");
  expect(classes).not.toContain("exclude");
});

test("a monochrome icon that doesn't load (a CDN without CORS): the logo, as where there is none; never an empty square", () => {
  stubPreloads();
  const url = iconAddress();
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: url });
  act(() => preloadOf(url).onerror!());
  expect(glyphIcon().getAttribute("data-icon-kind")).toBe("logo");
  const logo = screen.getByTestId("rail-app-icon-image");
  expect(logo.getAttribute("src")).toBe(MONO_STAMP.iconUrl);
  // Its initials until the logo loads, then the logo alone.
  expect(glyphIcon().textContent).toBe("ST");
  fireEvent.load(logo);
  expect(glyphIcon().getAttribute("data-icon-state")).toBe("loaded");
  expect(glyphIcon().textContent).toBe("");
});

test("without a monochrome icon, and on a page tab, the logo: no monochrome image is loaded", () => {
  stubPreloads();
  renderIcon(MONO_STAMP);
  expect(glyphIcon().getAttribute("data-icon-kind")).toBe("logo");
  cleanup();
  renderIcon({ ...MONO_STAMP, monochromeIconUrl: iconAddress() }, { logo: true });
  expect(glyphIcon().getAttribute("data-icon-kind")).toBe("logo");
  expect(screen.getByTestId("rail-app-icon-image").getAttribute("src")).toBe(MONO_STAMP.iconUrl);
  expect(preloads).toHaveLength(0);
});
