// An App's Add to / Remove from navigation bar inside the mobile App (#proj-mobile:#456; Lagoon, #proj-mobile:#455):
// there (the App's WebView, isHostShell) the ⋮ on the Apps page changes the phone's navigation bar, the first
// mobileBarCount (4 when never saved) of the person's phone-and-tablet places, writing `mobilePlaces` and
// `mobileBarCount` at `mobilePlacesVersion`, never the desktop list; only when the App declared `hostBar=apps` (its bar
// draws Apps: mobile 1.35.0+, #proj-workspace:#503) and behind tab_bar_places_v0 and tab_bar_apps_v1, not
// workspace_tabs_v0. The WebView reads no sidebar order of its own, so the ⋮ reads it. A 409 is done again once
// on the list the server has. Outside the mobile App the ⋮ is the desktop list's, as before. And on the desktop
// rail an App change (rail_places:apps_changed) reads the places again.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { RAIL_PLACE_APPS_CHANGED_EVENT, TAB_BAR_APPS_FEATURE_FLAG_KEY, TAB_BAR_PLACES_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { TestIntlProvider } from "./helpers/intl";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: api }));
const toasts = vi.hoisted(() => [] as Array<{ title: string; type?: string; actionProps?: { onClick: () => void } }>);
vi.mock("../src/components/toastBridge", () => ({
  showToast: (toast: { title: string; type?: string; actionProps?: { onClick: () => void } }) => { toasts.push(toast); return null; },
  closeToast: () => {},
}));

import { __setEmbedModeForTests } from "../src/embed";
import { AppCardMenu } from "../src/features/apps/AppNavigationBar";
import { YoursAppsList } from "../src/features/apps/YoursAppsList";
import type { YoursApp } from "../src/features/apps/yoursApps";
import { useServerStore } from "../src/store/serverStore";
import { applyRailPlacesResponse, resetRailPlacesForTests, useRailPlacesStore } from "../src/store/railPlacesStore";
import { __cancelListChangedReadsForTests, listChangedSocketBindings, requestListsAfterReconnect } from "../src/store/listChangedSocket";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";

const SERVER = "11111111-1111-4111-8111-111111111111";
const STAMP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTES_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const STAMP = { clientId: STAMP_ID, name: "Stamp", iconUrl: null, homepageUrl: "https://stamp.example/" };
const NOTES = { clientId: NOTES_ID, name: "Notes", iconUrl: null, homepageUrl: "https://notes.example/" };
const STAMP_KEY = `app:${STAMP_ID}`;
const NOTES_KEY = `app:${NOTES_ID}`;
const BUILT_IN = ["chat", "activity", "tasks", "search", "artifacts", "members", "computers", "apps"];
const URL = `/servers/${SERVER}/sidebar-order`;

type Stored = { keys: string[]; barCount: number | null; version: number };
let stored: Stored;
let desktop: { keys: string[]; version: number };

const place = (key: string) => (key === STAMP_KEY ? { kind: "app", key, app: STAMP } : key === NOTES_KEY ? { kind: "app", key, app: NOTES } : { kind: "built_in", key });

/** The server's sidebar-order answer: both lists, and the phone's bar count. */
function answer() {
  return {
    channelOrder: [],
    places: desktop.keys.filter((key) => key !== "chat" && key !== "activity").map(place),
    desktopPlaces: desktop.keys.map(place),
    placesVersion: desktop.version,
    placeableApps: [NOTES, STAMP],
    mobilePlaces: stored.keys.map(place),
    mobilePlacesVersion: stored.version,
    mobileBarCount: stored.barCount,
  };
}

const flags = (values: { places: boolean; apps: boolean; rail?: boolean }) => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, TAB_BAR_PLACES_FEATURE_FLAG_KEY, values.places);
  setServerFeatureFlagForTests(SERVER, TAB_BAR_APPS_FEATURE_FLAG_KEY, values.apps);
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, values.rail ?? false);
};

let restoreEmbed: () => void = () => {};

beforeEach(() => {
  resetRailPlacesForTests();
  toasts.length = 0;
  stored = { keys: [...BUILT_IN, NOTES_KEY, STAMP_KEY], barCount: 2, version: 2 };
  desktop = { keys: ["chat", "activity", "tasks"], version: 5 };
  // Inside the mobile App: `?embed=raft-settings-v1&shell=host&hostOpen=app&hostBar=apps`, as 1.35.0 opens the Apps page.
  restoreEmbed = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true, hostBarApps: true });
  flags({ places: true, apps: true });
  api.get.mockImplementation(async (url: string) => (url === URL ? { data: answer() } : { data: {} }));
  api.patch.mockImplementation(async (_url: string, body: Record<string, unknown>) => {
    if ("places" in body) {
      desktop = { keys: body.places as string[], version: desktop.version + 1 };
      return { data: answer() };
    }
    if (body.mobilePlacesVersion !== stored.version) {
      const { mobilePlaces, mobilePlacesVersion, mobileBarCount } = answer();
      throw Object.assign(new Error("409"), { response: { status: 409, data: { code: "MOBILE_PLACES_VERSION_CONFLICT", mobilePlaces, mobilePlacesVersion, mobileBarCount } } });
    }
    stored = { keys: body.mobilePlaces as string[], barCount: body.mobileBarCount as number | null, version: stored.version + 1 };
    return { data: answer() };
  });
  useServerStore.setState({ current: { id: SERVER, name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" }, servers: [] } as never);
});

afterEach(() => {
  cleanup();
  restoreEmbed();
  resetServerFeatureFlagsForTests();
  __cancelListChangedReadsForTests();
  api.get.mockReset();
  api.patch.mockReset();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function renderMenu(clientId: string, name: string) {
  return render(<MemoryRouter><TestIntlProvider><AppCardMenu clientId={clientId} name={name} /></TestIntlProvider></MemoryRouter>);
}

async function openMenuItem(testId: string) {
  fireEvent.click(await screen.findByTestId("app-card-menu"));
  return screen.findByTestId(testId);
}

const mobileWrites = () => api.patch.mock.calls.filter(([, body]) => "mobilePlaces" in (body as object)).map(([, body]) => body);

test("inside the mobile App with both flags on, the ⋮ reads the phone list and Add puts the App right after the bar's last place, one more on the bar", async () => {
  renderMenu(STAMP_ID, "Stamp");
  fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
  await waitFor(() => expect(mobileWrites()).toEqual([{
    mobilePlaces: ["chat", "activity", STAMP_KEY, "tasks", "search", "artifacts", "members", "computers", "apps", NOTES_KEY],
    mobileBarCount: 3,
    mobilePlacesVersion: 2,
  }]));
  expect(api.get).toHaveBeenCalledWith(URL);
  expect(api.patch.mock.calls.some(([, body]) => "places" in (body as object))).toBe(false);
  await waitFor(() => expect(useRailPlacesStore.getState().snapshot?.mobile).toEqual({ keys: stored.keys, version: 3, barCount: 3 }));
  cleanup();
  renderMenu(STAMP_ID, "Stamp");
  expect(await openMenuItem("app-card-menu-remove-from-bar")).toBeTruthy();
});

test("on a full bar (never saved: 4), Add takes the 4th spot and the place there leads what is under the server tab", async () => {
  stored = { keys: [...BUILT_IN, NOTES_KEY, STAMP_KEY], barCount: null, version: 0 };
  renderMenu(NOTES_ID, "Notes");
  fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
  await waitFor(() => expect(mobileWrites()).toEqual([{
    mobilePlaces: ["chat", "activity", "tasks", NOTES_KEY, "search", "artifacts", "members", "computers", "apps", STAMP_KEY],
    mobileBarCount: 4,
    mobilePlacesVersion: 0,
  }]));
});

// One stored count, up to 5 (Android's bar), while an iPhone's bar shows at most 4 (#proj-mobile:#463): the platform
// is the WebView's user agent; anything but Android counts as 4.
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
function withUserAgent(userAgent: string) {
  Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => userAgent });
  return () => Reflect.deleteProperty(navigator, "userAgent");
}

test("in the Android App, Add on a bar of 4 (or never saved) puts the App 5th: the bar takes up to 5", async () => {
  const restore = withUserAgent(ANDROID_UA);
  try {
    stored = { keys: [...BUILT_IN, NOTES_KEY, STAMP_KEY], barCount: null, version: 0 };
    renderMenu(NOTES_ID, "Notes");
    fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
    await waitFor(() => expect(mobileWrites()).toEqual([{
      mobilePlaces: ["chat", "activity", "tasks", "search", NOTES_KEY, "artifacts", "members", "computers", "apps", STAMP_KEY],
      mobileBarCount: 5,
      mobilePlacesVersion: 0,
    }]));
  } finally {
    restore();
  }
});

test("on an iPhone with 5 saved on Android, the bar shows 4: the 5th offers Add, and Add keeps the stored 5 rather than cutting it to 4", async () => {
  const restore = withUserAgent(IPHONE_UA);
  try {
    // Android's bar: chat, activity, tasks, search, Stamp; the iPhone shows the first 4.
    stored = { keys: ["chat", "activity", "tasks", "search", STAMP_KEY, "artifacts", "members", "computers", "apps", NOTES_KEY], barCount: 5, version: 6 };
    renderMenu(STAMP_ID, "Stamp");
    fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
    // Stamp moves to the iPhone's 4th spot; Search becomes Android's 5th; nothing leaves Android's bar.
    await waitFor(() => expect(mobileWrites()).toEqual([{
      mobilePlaces: ["chat", "activity", "tasks", STAMP_KEY, "search", "artifacts", "members", "computers", "apps", NOTES_KEY],
      mobileBarCount: 5,
      mobilePlacesVersion: 6,
    }]));
    await waitFor(() => expect(useRailPlacesStore.getState().snapshot?.mobile?.version).toBe(7));
    cleanup();
    api.patch.mockClear();
    // Remove there: the App leads what is under the server tab on every phone, the stored count one fewer.
    renderMenu(STAMP_ID, "Stamp");
    fireEvent.click(await openMenuItem("app-card-menu-remove-from-bar"));
    await waitFor(() => expect(mobileWrites()).toEqual([{
      mobilePlaces: ["chat", "activity", "tasks", "search", STAMP_KEY, "artifacts", "members", "computers", "apps", NOTES_KEY],
      mobileBarCount: 4,
      mobilePlacesVersion: 7,
    }]));
  } finally {
    restore();
  }
});

test("Remove takes the App to the front of what is under the server tab, one fewer on the bar, and Undo puts it back", async () => {
  stored = { keys: ["chat", STAMP_KEY, "tasks", "search", "activity", NOTES_KEY], barCount: 3, version: 4 };
  renderMenu(STAMP_ID, "Stamp");
  fireEvent.click(await openMenuItem("app-card-menu-remove-from-bar"));
  await waitFor(() => expect(mobileWrites()).toEqual([{
    mobilePlaces: ["chat", "tasks", STAMP_KEY, "search", "activity", NOTES_KEY],
    mobileBarCount: 2,
    mobilePlacesVersion: 4,
  }]));
  const toast = await waitFor(() => {
    const found = toasts.find((one) => one.title === "Removed Stamp from your navigation bar");
    expect(found?.actionProps).toBeTruthy();
    return found!;
  });
  act(() => toast.actionProps!.onClick());
  await waitFor(() => expect(mobileWrites().at(-1)).toEqual({
    mobilePlaces: ["chat", STAMP_KEY, "tasks", "search", "activity", NOTES_KEY],
    mobileBarCount: 3,
    mobilePlacesVersion: 5,
  }));
});

test("the bar's only place offers Remove disabled: the bar keeps at least one place", async () => {
  stored = { keys: [STAMP_KEY, "chat", "tasks"], barCount: 1, version: 1 };
  renderMenu(STAMP_ID, "Stamp");
  const remove = await openMenuItem("app-card-menu-remove-from-bar");
  expect(remove.getAttribute("aria-disabled") === "true" || remove.hasAttribute("data-disabled")).toBe(true);
  fireEvent.click(remove);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mobileWrites()).toEqual([]);
});

test("a write another device got in first (409) is done again once, on the list the server has", async () => {
  renderMenu(STAMP_ID, "Stamp");
  await screen.findByTestId("app-card-menu");
  // Another device took the bar down to one place meanwhile.
  stored = { keys: ["tasks", "chat", "activity", "search", "artifacts", "members", "computers", "apps", NOTES_KEY, STAMP_KEY], barCount: 1, version: 3 };
  fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
  await waitFor(() => expect(mobileWrites()).toHaveLength(2));
  expect(mobileWrites()[1]).toEqual({
    mobilePlaces: ["tasks", STAMP_KEY, "chat", "activity", "search", "artifacts", "members", "computers", "apps", NOTES_KEY],
    mobileBarCount: 2,
    mobilePlacesVersion: 3,
  });
  expect(toasts.filter((one) => one.type === "warning" || one.type === "error")).toEqual([]);
});

test("inside the mobile App with either tab bar flag off, workspace_tabs_v0 on or not, the ⋮ offers nothing and nothing is read", async () => {
  for (const values of [{ places: true, apps: false, rail: true }, { places: false, apps: true, rail: true }, { places: false, apps: false }]) {
    flags(values);
    renderMenu(STAMP_ID, "Stamp");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("app-card-menu")).toBeNull();
    cleanup();
  }
  expect(api.get).not.toHaveBeenCalledWith(URL);
  expect(api.patch).not.toHaveBeenCalled();
});

test("inside an App that doesn't declare hostBar=apps (1.34.0, its bar can't draw Apps), the ⋮ offers nothing with every flag on, and nothing is read", async () => {
  restoreEmbed();
  restoreEmbed = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true });
  flags({ places: true, apps: true, rail: true });
  renderMenu(STAMP_ID, "Stamp");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
  cleanup();
  renderYours(STAMP_ID, "Stamp");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
  expect(api.get).not.toHaveBeenCalledWith(URL);
  expect(api.patch).not.toHaveBeenCalled();
});

test("with hostBar=apps the phone entry requires tab_bar_apps_v1", async () => {
  expect(TAB_BAR_APPS_FEATURE_FLAG_KEY).toBe("tab_bar_apps_v1");
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, TAB_BAR_PLACES_FEATURE_FLAG_KEY, true);
  setServerFeatureFlagForTests(SERVER, "tab_bar_apps_v1", false);
  renderMenu(STAMP_ID, "Stamp");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
  cleanup();
  setServerFeatureFlagForTests(SERVER, "tab_bar_apps_v1", true);
  renderMenu(STAMP_ID, "Stamp");
  expect(await openMenuItem("app-card-menu-add-to-bar")).toBeTruthy();
});

test("outside the mobile App the ⋮ is the desktop list's whatever the tab bar flags say: the whole list at placesVersion, no phone fields", async () => {
  restoreEmbed();
  restoreEmbed = __setEmbedModeForTests({ embedded: false, shell: "web" });
  flags({ places: true, apps: true, rail: true });
  applyRailPlacesResponse(SERVER, answer());
  renderMenu(STAMP_ID, "Stamp");
  fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(URL, { places: ["chat", "activity", "tasks", STAMP_KEY], placesVersion: 5 }));
  expect(mobileWrites()).toEqual([]);
});

test("on the desktop rail an App change (rail_places:apps_changed) reads the places again, for the server shown only", async () => {
  restoreEmbed();
  restoreEmbed = __setEmbedModeForTests({ embedded: false, shell: "web" });
  applyRailPlacesResponse(SERVER, answer());
  const ping = listChangedSocketBindings().find((binding) => binding.event === RAIL_PLACE_APPS_CHANGED_EVENT)!;
  act(() => ping.handler({ serverId: "22222222-2222-4222-8222-222222222222" }));
  act(() => ping.handler({ serverId: SERVER }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(URL));
  expect(api.get).toHaveBeenCalledTimes(1);
});

/** Yours under the Apps page with one installed App, as IntegrationsSection draws it. */
function renderYours(clientId: string, name: string) {
  const entry = {
    kind: "installed",
    key: clientId,
    view: {
      id: clientId, kind: "raftApp", appId: clientId, name, description: null, logoUrl: null, logoSeed: clientId, official: false,
      origin: "marketplace", publisherName: null, listedByRaft: false, endpointHost: null, createdByUserId: null, reach: null,
      added: true, state: "normal", step: null, needsAttention: false,
    },
    app: { id: clientId, name },
  } as unknown as YoursApp;
  const noop = () => {};
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <YoursAppsList
          apps={[entry]} canManage={false} canOpenServices={false} makerNames={new Map()}
          onOpenInstalled={noop} onReviewInstalled={noop} onOpenService={noop} onOpenServiceAccounts={noop} onEditBuilt={noop}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("from the Apps page's list inside the mobile App, the card's ⋮ shows with the tab bar flags on and workspace_tabs_v0 off", async () => {
  flags({ places: true, apps: true, rail: false });
  renderYours(STAMP_ID, "Stamp");
  fireEvent.click(await openMenuItem("app-card-menu-add-to-bar"));
  await waitFor(() => expect(mobileWrites()).toHaveLength(1));
  cleanup();
  // Either tab bar flag off: no ⋮ on the card, workspace_tabs_v0 on or not.
  flags({ places: true, apps: false, rail: true });
  renderYours(STAMP_ID, "Stamp");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
});

test("inside the mobile App the list stays current: mobile_places:updated applies, a reconnect and the page showing again read it again", async () => {
  renderMenu(STAMP_ID, "Stamp");
  await screen.findByTestId("app-card-menu");
  const pushed = listChangedSocketBindings().find((binding) => binding.event === "mobile_places:updated")!;
  // The App's own screens put Stamp on the bar.
  act(() => pushed.handler({ serverId: SERVER, mobilePlaces: [STAMP_KEY, "chat"].map(place), mobilePlacesVersion: 9, mobileBarCount: 1 }));
  expect(useRailPlacesStore.getState().snapshot?.mobile).toEqual({ keys: [STAMP_KEY, "chat"], version: 9, barCount: 1 });
  // An older push, or another server's, changes nothing.
  act(() => pushed.handler({ serverId: SERVER, mobilePlaces: [], mobilePlacesVersion: 8, mobileBarCount: null }));
  act(() => pushed.handler({ serverId: "22222222-2222-4222-8222-222222222222", mobilePlaces: [], mobilePlacesVersion: 99, mobileBarCount: null }));
  expect(useRailPlacesStore.getState().snapshot?.mobile?.version).toBe(9);

  api.get.mockClear();
  // The WebView reads no sidebar order of its own: a reconnect reads the places.
  act(() => requestListsAfterReconnect(SERVER));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(URL));
  api.get.mockClear();
  act(() => { document.dispatchEvent(new window.Event("visibilitychange")); });
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(URL));
});
