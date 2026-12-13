// A link to an App installed on this Server, plainly clicked anywhere in Raft Desktop, opens in Raft, never by How
// web links open (that setting is for ordinary web pages): beside the conversation as the App's tab where there is
// one to put it beside; else the App's page in the main area on the clicked page (a shell that keeps rail-owned
// browsers, workspace_tabs_v0 on: the page its place opens, on the rail or not); else its tab beside the
// conversation opened last, which comes back. Only where none of that can, the system browser. A Cmd/Ctrl-click and
// a middle click keep the link's own way; the web is unchanged.
import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabIntent, DesktopWebPreviewTabList, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../../../api/client", () => ({ default: api }));

import { RailAppRoute } from "../../../components/layout/RailAppPage";
import { ConnectedAppUrlLink } from "../../apps/connected-apps/ConnectedAppUrlLink";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../browserTabsStore";
import { resetInstalledApps, useInstalledAppsStore } from "../installedApps";
import { WebLinkRouter } from "../WebLinkRouter";
import { appTabLinkProps, webLinkProps } from "../webLinkRouting";
import { registerWebPreviewOverlayDismisser } from "../webLinkOpen";
import { WEB_PREVIEW_HOST_ATTRIBUTE } from "../webPreviewStore";
import { useAnnouncementStore } from "../../../store/announcementStore";
import { useThreadStore } from "../../../store/threadStore";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { applyRailPlacesResponse, resetRailPlacesForTests } from "../../../store/railPlacesStore";
import { useRecentConversationStore } from "../../../store/recentConversationStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../../../store/serverFeatureFlags";
import { useServerStore } from "../../../store/serverStore";
import { writeWebLinkOpenPreference } from "../../../store/webLinkOpenPreference";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

const SERVER = "11111111-1111-4111-8111-111111111111";
const DECK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORIGIN = "https://deck.example.test";
const DECK = { clientId: DECK_ID, name: "Deck", iconUrl: null, homepageUrl: `${ORIGIN}/home` };
const OWNER = railBrowserOwner(SERVER, DECK_ID);
const LINK = `${ORIGIN}/boards/7?x=1`;
const RECENT = "cccccccc-0000-4000-8000-000000000001";
const HOST = "c-on-screen";

/** A shell that keeps the tab list; `railTabs`: one that also keeps rail-owned browsers (the App's page). */
function installShell({ railTabs }: { railTabs: boolean }) {
  const intents: DesktopWebPreviewTabIntent[] = [];
  let list: DesktopWebPreviewTabList = { revision: 1, browsers: [] };
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: {
      get: async () => list,
      dispatch: async (intent: DesktopWebPreviewTabIntent) => {
        intents.push(intent);
        if (intent.type === "open" && !list.browsers.some((each) => each.owner === intent.owner)) {
          const id = `t${list.browsers.length + 1}`;
          list = { ...list, revision: (list.revision ?? 0) + 1, browsers: [...list.browsers, { owner: intent.owner, activeId: id, tabs: [{ id, url: intent.url, title: "", loading: false }] }] };
        }
        return list;
      },
      present: () => {},
      onChange: () => () => {},
      ...(railTabs ? { railTabs: true as const } : null),
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
  mirrorBrowserTabsList(tabs.list, "u1");
  return intents;
}

/** The person's places: Deck installed and theirs to open, but not on their rail (only built-in places are). */
function readPlaces(apps = [DECK]) {
  applyRailPlacesResponse(SERVER, {
    channelOrder: [],
    places: [{ kind: "built_in", key: "tasks" }],
    desktopPlaces: [{ kind: "built_in", key: "chat" }, { kind: "built_in", key: "activity" }, { kind: "built_in", key: "tasks" }],
    placesVersion: 1,
    placeableApps: apps,
  });
}

function rememberConversation() {
  useChannelStore.setState({
    channels: [{ id: RECENT, name: "general", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z" }],
    dmChannels: [],
  } as never);
  useRecentConversationStore.getState().recordVisit(`${SERVER}:u1`, RECENT);
}

let goTo: NavigateFunction | null = null;
function Where() {
  const { pathname, search } = useLocation();
  goTo = useNavigate();
  return <span data-testid="location">{`${pathname}${search}`}</span>;
}

/**
 * The layout's link router, the App's page route, and the rest; `path`: where the person is (Activity, no
 * conversation), with another page before it in the history.
 */
function renderShell(path = "/s/hq/activity", children: ReactNode = null) {
  return render(
    <MemoryRouter initialEntries={["/s/hq/tasks", path]} initialIndex={1}>
      <TestIntlProvider>
        <WebLinkRouter />
        <Routes>
          <Route path="/s/:slug/app/:clientId" element={<RailAppRoute />} />
          <Route path="*" element={<span data-testid="other-page" />} />
        </Routes>
        <Where />
        {children}
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** An App link-preview chip's link (AppLinkChip) in a message, in `host` (a conversation on screen) or not. */
function appChip(href = LINK, host = false): HTMLAnchorElement {
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  for (const name of Object.keys({ ...webLinkProps, ...appTabLinkProps })) link.setAttribute(name, "");
  const parent = document.createElement("div");
  if (host) parent.setAttribute(WEB_PREVIEW_HOST_ATTRIBUTE, HOST);
  parent.append(link);
  document.body.append(parent);
  return link;
}

function click(link: HTMLElement, init: MouseEventInit = {}, type = "click"): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => {
    link.dispatchEvent(event);
  });
  return event;
}

const location = () => screen.getByTestId("location").textContent;
let open: MockInstance<typeof window.open>;
let origins = [ORIGIN];

beforeEach(() => {
  resetRailPlacesForTests();
  resetInstalledApps();
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  // The installed Apps' origins, as the link router reads them in Raft Desktop.
  origins = [ORIGIN];
  api.get.mockImplementation(async (url: string) => ({ data: url === "/integrations/app-origins" ? { origins } : {} }));
  useServerStore.setState({ current: { id: SERVER, name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1", railTabOrder: null } } as never);
  useInstalledAppsStore.setState({ serverId: SERVER, origins: [ORIGIN], icons: {} });
  // The setting says the system browser (or isn't chosen yet): an App's link never follows it.
  writeWebLinkOpenPreference("browser");
  open = vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  open.mockRestore();
  document.body.replaceChildren();
  writeWebLinkOpenPreference(null);
  resetServerFeatureFlagsForTests();
  resetRailPlacesForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useRecentConversationStore.setState({ scopes: {} });
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null });
  goTo = null;
  useThreadStore.setState({ taskModal: null });
  useAnnouncementStore.getState().reset();
});

test("no conversation to put it beside, on a shell with the App's page: the App's page in the main area, on the clicked page (an App not on the rail too)", async () => {
  const intents = installShell({ railTabs: true });
  readPlaces();
  rememberConversation();
  renderShell();
  const event = click(appChip());
  expect(event.defaultPrevented).toBe(true);
  await waitFor(() => expect(location()).toBe(`/s/hq/app/${DECK_ID}`));
  await waitFor(() => expect(intents).toContainEqual({ type: "open", owner: OWNER, url: LINK, app: { origin: ORIGIN } }));
  expect(intents.some((intent) => intent.type === "open" && intent.url === DECK.homepageUrl)).toBe(false);
  // Not beside the conversation opened last, and never the system browser.
  expect(intents.some((intent) => intent.type === "open" && intent.owner === RECENT)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  await screen.findByTestId("rail-app-page");
});

test("the App's page already open: its tab goes to the clicked page", async () => {
  const intents = installShell({ railTabs: true });
  readPlaces();
  renderShell(`/s/hq/app/${DECK_ID}`);
  await waitFor(() => expect(intents).toContainEqual({ type: "open", owner: OWNER, url: DECK.homepageUrl, app: { origin: ORIGIN } }));
  await waitFor(() => expect(useBrowserTabsStore.getState().browsers[OWNER]?.tabs).toHaveLength(1));
  // A link elsewhere in Raft (a toast, an overlay) to the App while its page shows.
  expect(click(appChip()).defaultPrevented).toBe(true);
  await waitFor(() => expect(intents).toContainEqual({ type: "navigate", owner: OWNER, tabId: "t1", url: LINK }));
  expect(open).not.toHaveBeenCalled();
});

for (const [name, setup] of [
  ["workspace_tabs_v0 off", () => { setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false); return installShell({ railTabs: true }); }],
  ["an older shell (no rail-owned browsers)", () => installShell({ railTabs: false })],
] as const) {
  test(`${name}: the App's tab beside the conversation opened last, which comes back`, async () => {
    const intents = setup();
    readPlaces();
    rememberConversation();
    renderShell();
    expect(click(appChip()).defaultPrevented).toBe(true);
    await waitFor(() => expect(location()).toBe(`/s/hq/channel/${RECENT}`));
    expect(intents).toEqual([{ type: "open", owner: RECENT, url: LINK, app: { origin: ORIGIN } }]);
    expect(open).not.toHaveBeenCalled();
  });
}

test("a link on the App's link-preview origin, not its homepage's: no App's page is known for it, so beside the conversation opened last", async () => {
  const preview = "https://cards.deck.example.test";
  const intents = installShell({ railTabs: true });
  origins = [ORIGIN, preview];
  useInstalledAppsStore.setState({ serverId: SERVER, origins, icons: {} });
  readPlaces();
  rememberConversation();
  renderShell();
  expect(click(appChip(`${preview}/c/1`)).defaultPrevented).toBe(true);
  await waitFor(() => expect(location()).toBe(`/s/hq/channel/${RECENT}`));
  expect(intents).toEqual([{ type: "open", owner: RECENT, url: `${preview}/c/1`, app: { origin: preview } }]);
});

test("no App's page and no conversation ever opened here: the system browser, without asking How web links open", async () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const intents = installShell({ railTabs: true });
  writeWebLinkOpenPreference(null);
  readPlaces();
  renderShell();
  expect(click(appChip()).defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith(LINK, "_blank", "noopener,noreferrer");
  expect(screen.queryByTestId("web-link-choice-dialog")).toBeNull();
  expect(intents).toEqual([]);
  expect(location()).toBe("/s/hq/activity");
});

test("a Cmd/Ctrl-click keeps the link's own way (the system browser), a middle click its new tab: neither goes to the App's page", async () => {
  const intents = installShell({ railTabs: true });
  readPlaces();
  rememberConversation();
  renderShell();
  click(appChip(), { metaKey: true });
  click(appChip(), { ctrlKey: true });
  expect(open.mock.calls).toEqual([[LINK, "_blank", "noopener,noreferrer"], [LINK, "_blank", "noopener,noreferrer"]]);
  // A middle click: a new tab of the conversation's browser where there is one; none here, so the link's own way.
  click(appChip(), { button: 1 }, "auxclick");
  expect(location()).toBe("/s/hq/activity");
  expect(intents.some((intent) => intent.type === "open" && intent.app)).toBe(false);
});

test("a conversation on screen: the App's tab beside it, as before", async () => {
  const intents = installShell({ railTabs: true });
  readPlaces();
  rememberConversation();
  renderShell();
  expect(click(appChip(LINK, true)).defaultPrevented).toBe(true);
  expect(intents).toEqual([{ type: "open", owner: HOST, url: LINK, app: { origin: ORIGIN } }]);
  expect(location()).toBe("/s/hq/activity");
  expect(open).not.toHaveBeenCalled();
});

test("on the web nothing changes: the link opens its own new tab", () => {
  readPlaces();
  rememberConversation();
  renderShell();
  expect(click(appChip()).defaultPrevented).toBe(false);
  expect(location()).toBe("/s/hq/activity");
  expect(open).not.toHaveBeenCalled();
});

const arrow = (link: HTMLElement) => link.querySelector("svg.lucide-arrow-up-right") !== null;

test("an App's homepage on the Apps page (no conversation): the App's page, and the link has no ↗ from its first frame", async () => {
  const intents = installShell({ railTabs: true });
  readPlaces();
  renderShell("/s/hq/apps", <ConnectedAppUrlLink url={`${ORIGIN}/home`} label="deck.example.test" />);
  const link = document.querySelector<HTMLAnchorElement>(`a[href="${ORIGIN}/home"]`)!;
  // Not pointed at or focused: right as it first shows.
  expect(arrow(link)).toBe(false);
  expect(click(link).defaultPrevented).toBe(true);
  await waitFor(() => expect(location()).toBe(`/s/hq/app/${DECK_ID}`));
  await waitFor(() => expect(intents).toContainEqual({ type: "open", owner: OWNER, url: `${ORIGIN}/home`, app: { origin: ORIGIN } }));
  expect(open).not.toHaveBeenCalled();
});

test("the ↗ follows where it can open: none on the Apps page with no App's page and no conversation opened last, then gone once the App's page can show it", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  installShell({ railTabs: true });
  readPlaces([]);
  renderShell("/s/hq/apps", <ConnectedAppUrlLink url={`${ORIGIN}/home`} label="deck.example.test" />);
  const link = document.querySelector<HTMLAnchorElement>(`a[href="${ORIGIN}/home"]`)!;
  expect(arrow(link)).toBe(true);
  // The places read again: Deck is one the person may open, so its page can.
  act(() => readPlaces([DECK]));
  expect(arrow(link)).toBe(false);
});

/** A task open in its dialog over the main area. */
function openTask() {
  useThreadStore.setState({ taskModal: { parentChannelId: RECENT, parentMessageId: "m-root", threadChannelId: "t-1", serverSlug: "hq", focusedMessageId: null } as never });
}

// What Raft shows over the main area (a task, What's new, a hover card or menu) goes before the App's native page or
// the conversation with the App's tab comes, as it does beside a conversation: nothing of Raft stays over it.
for (const [name, railTabs, expected] of [
  ["the App's page", true, `/s/hq/app/${DECK_ID}`],
  ["the conversation opened last", false, `/s/hq/channel/${RECENT}`],
] as const) {
  test(`a link under a task, What's new and a hover card with no conversation beside: they close, then ${name} opens`, async () => {
    installShell({ railTabs });
    readPlaces();
    rememberConversation();
    renderShell();
    openTask();
    const modal = document.createElement("div");
    modal.setAttribute("data-testid", "announcement-modal");
    document.body.append(modal);
    useAnnouncementStore.setState({ pending: [{ id: "ann-1", title: "What's new", pages: [{ body: "Notes" }], displayMode: "modal" } as never], markedReadIds: [] });
    const dismissed: Array<Element | null> = [];
    const unregister = registerWebPreviewOverlayDismisser((from) => dismissed.push(from));
    try {
      const link = appChip();
      expect(click(link).defaultPrevented).toBe(true);
      expect(useThreadStore.getState().taskModal).toBeNull();
      expect(useAnnouncementStore.getState().pending).toEqual([]);
      expect(dismissed).toEqual([link]);
      await waitFor(() => expect(location()).toBe(expected));
    } finally {
      unregister();
    }
  });
}

test("where it can't open in Raft, nothing Raft shows is closed: the system browser alone", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  installShell({ railTabs: true });
  readPlaces();
  renderShell();
  openTask();
  click(appChip());
  expect(open).toHaveBeenCalledWith(LINK, "_blank", "noopener,noreferrer");
  expect(useThreadStore.getState().taskModal).not.toBeNull();
});

// Leaving Activity or search for the App's page, or for the conversation opened last, is a navigation of its own (a
// push): Back returns to exactly where the link was clicked, its address and query too (the open row, the search
// term), and the list there puts itself back where it was scrolled as after any other navigation (the inbox store's
// scrollTop, the search's cachedSearchScrolls).
const BACK_FROM = ["/s/hq/activity?open=thread:t-1&msg=m-1", "/s/hq/search?q=deck+board&in=c-1"];

for (const from of BACK_FROM) {
  test(`Back from the App's page returns to ${from}`, async () => {
    installShell({ railTabs: true });
    readPlaces();
    renderShell(from);
    expect(click(appChip()).defaultPrevented).toBe(true);
    await waitFor(() => expect(location()).toBe(`/s/hq/app/${DECK_ID}`));
    act(() => goTo!(-1));
    expect(location()).toBe(from);
  });

  test(`Back from the conversation opened last returns to ${from}`, async () => {
    installShell({ railTabs: false });
    readPlaces();
    rememberConversation();
    renderShell(from);
    expect(click(appChip()).defaultPrevented).toBe(true);
    await waitFor(() => expect(location()).toBe(`/s/hq/channel/${RECENT}`));
    act(() => goTo!(-1));
    expect(location()).toBe(from);
  });
}
