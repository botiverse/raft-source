// Task #415 step 2: the desktop rail reads the person's places on this server
// (GET /servers/:id/sidebar-order `places`), not the account's rail order;
// More holds what doesn't fit and what isn't on the list; every change is one
// PATCH of the whole list at its version; Edit navigation bar is the keyboard
// path and says when another device saved first (409); an App's card and
// details add it; another client's change and an App install apply live; an
// App that isn't usable any more opens its empty state, never a blank page,
// with nothing on the rail selected. Each place in More has the right-click
// menu it has on the rail; a drag shows no tooltip but its own refusal; in
// Raft Desktop an App opens as its tab beside the last conversation opened.
// Chat and Activity are places too: where the person put them
// (`desktopPlaces`), moved like any other, never removed. With a pointer a
// place is dragged out of More onto the rail (added, or moved when it only
// didn't fit) and onto More (removed once it opens, with Undo); a drag's
// release never clicks, Escape only cancels it (the open menu never hears it),
// and a place from More is held as a rail tile centred on the pointer.
import "./helpers/installResizeObserver";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { TooltipProvider } from "@botiverse/raft-ui";
import { TestIntlProvider } from "./helpers/intl";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: api }));
const toasts = vi.hoisted(() => [] as Array<{ title: string; type?: string; actionProps?: { onClick: () => void } }>);
vi.mock("../src/components/toastBridge", () => ({
  showToast: (toast: { title: string; type?: string; actionProps?: { onClick: () => void } }) => { toasts.push(toast); return null; },
  closeToast: () => {},
}));

import { PERMISSION_UPDATES_CHANGED_EVENT } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { LeftRail } from "../src/components/layout/LeftRail";
import { RailPlaceUnavailable } from "../src/components/layout/RailPlaceUnavailable";
import { AppCardMenu } from "../src/features/apps/AppNavigationBar";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import type { FollowedThread } from "../src/store/threadStore";
import { applyRailPlacesResponse, resetRailPlacesForTests, showUnavailableRailApp, useRailPlacesStore } from "../src/store/railPlacesStore";
import { Sidebar } from "../src/features/sidebar/Sidebar";
import { DEFAULT_SIDEBAR_ORDER } from "../src/store/events/serverEvents";
import NotificationTrigger from "../src/components/layout/NotificationTrigger";
import { __cancelListChangedReadsForTests, listChangedSocketBindings } from "../src/store/listChangedSocket";
import { useChannelStore } from "../src/store/channelStore";
import { useRecentConversationStore } from "../src/store/recentConversationStore";
import { browserOf, mirrorBrowserTabsList, useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";

const SERVER = "11111111-1111-4111-8111-111111111111";
const STAMP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTES_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const STAMP = { clientId: STAMP_ID, name: "Stamp", iconUrl: null, homepageUrl: "https://stamp.example/" };
const NOTES = { clientId: NOTES_ID, name: "Notes", iconUrl: null, homepageUrl: "https://notes.example/" };

type Place = { kind: "built_in"; key: string } | { kind: "app"; key: string; app: typeof STAMP };
const builtIn = (key: string): Place => ({ kind: "built_in", key });
const app = (value: typeof STAMP): Place => ({ kind: "app", key: `app:${value.clientId}`, app: value });

const KEPT = ["chat", "activity"];

/** The server's answer: the whole list (Chat and Activity first when `places` leaves them out) and `places` without them. */
function serverAnswer(places: Place[], placesVersion: number, placeableApps = [STAMP, NOTES]) {
  const desktopPlaces = [...KEPT.filter((key) => !places.some((place) => place.key === key)).map(builtIn), ...places];
  return { channelOrder: [], places: desktopPlaces.filter((place) => !KEPT.includes(place.key)), desktopPlaces, placesVersion, placeableApps };
}

let sidebarOrder = serverAnswer([builtIn("members"), app(STAMP), builtIn("tasks")], 3);

beforeEach(() => {
  resetRailPlacesForTests();
  toasts.length = 0;
  // The person's places are behind workspace_tabs_v0 (rail_places_v0 folded into it, #proj-workspace:#500): these
  // tests run with it on.
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  api.get.mockImplementation(async (url: string) => (url === `/servers/${SERVER}/sidebar-order` ? { data: sidebarOrder } : { data: {} }));
  api.patch.mockImplementation(async (_url: string, body: { places: string[]; placesVersion: number }) => {
    const places = body.places.map((key) => (key === `app:${STAMP_ID}` ? app(STAMP) : key === `app:${NOTES_ID}` ? app(NOTES) : builtIn(key)));
    sidebarOrder = serverAnswer(places, body.placesVersion + 1);
    return { data: sidebarOrder };
  });
  useServerStore.setState({
    current: { id: SERVER, name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" },
    servers: [],
  } as never);
  // The account's order, from before per-server places: the rail must not follow it once the server's list is read.
  useAuthStore.setState({ user: { id: "u1", railTabOrder: ["search", "chat", "activity", "computers", "tasks", "apps", "members", "artifacts", "assistant"] } } as never);
});

afterEach(() => {
  cleanup();
  resetServerFeatureFlagsForTests();
  vi.useRealTimers();
  __cancelListChangedReadsForTests();
  sidebarOrder = serverAnswer([builtIn("members"), app(STAMP), builtIn("tasks")], 3);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useRecentConversationStore.setState({ scopes: {} });
  useBrowserTabsStore.setState({ browsers: {} });
  mirrorBrowserTabsList(null, null);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
});

/** Raft Desktop with its tabbed browser (a shell that keeps the tab list), as installedAppLinkMark's. */
function installDesktopShell() {
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: {
      get: async () => ({ browsers: [] }),
      dispatch: async () => ({ browsers: [] }),
      present: () => {},
      onChange: () => () => {},
    },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
}

/** Five 40px items fit the nav: Chat, Activity, two places, More. Returns the restore. */
function shortWindow(): () => void {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.tagName === "NAV" ? 200 : 0; } });
  const offset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return this.hasAttribute?.("data-rail-tab-id") ? 40 : 0; } });
  return () => {
    if (offset) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offset);
  };
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function renderRail({ path = "/s/hq", read = true }: { path?: string; read?: boolean } = {}) {
  if (read) applyRailPlacesResponse(SERVER, sidebarOrder);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TestIntlProvider>
        <TooltipProvider>
          <LeftRail topBar />
          <div style={{ position: "relative" }}><RailPlaceUnavailable /></div>
          <LocationProbe />
        </TooltipProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

function placeOrder(): string[] {
  return [...screen.getByRole("navigation").querySelectorAll<HTMLElement>("[data-rail-tab-id]")].map((slot) => slot.dataset.railTabId!);
}

async function openMore() {
  fireEvent.click(screen.getByTestId("left-rail-more"));
  return screen.findByTestId("left-rail-more-menu");
}

async function openPlaceMenu(placeKey: string) {
  const slot = screen.getByRole("navigation").querySelector<HTMLElement>(`[data-rail-tab-id="${placeKey}"]`)!;
  fireEvent.contextMenu(slot.firstElementChild!.firstElementChild ?? slot.firstElementChild!);
  return screen.findByTestId("rail-place-menu");
}

test("the rail shows the server's places in their order, Chat and Activity first by default, not the account's order", () => {
  renderRail();
  expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  expect(screen.getByTestId("left-rail-tab-chat").getAttribute("aria-label")).toBe("Chat");
  // Computers isn't on this person's list here: not drawn on the rail.
  expect(screen.queryByTestId("left-rail-tab-computers")).toBeNull();
});

test("the rail draws Chat and Activity where the person put them", () => {
  sidebarOrder = serverAnswer([builtIn("members"), builtIn("chat"), app(STAMP), builtIn("activity"), builtIn("tasks")], 3);
  renderRail();
  expect(placeOrder()).toEqual(["members", "chat", `app:${STAMP_ID}`, "activity", "tasks"]);
});

test("an older server's answer (no desktopPlaces) reads with Chat and Activity first", () => {
  sidebarOrder = { channelOrder: [], places: [builtIn("members"), builtIn("tasks")], placesVersion: 2, placeableApps: [] } as never;
  renderRail();
  expect(placeOrder()).toEqual(["chat", "activity", "members", "tasks"]);
});

test("the fixed tabs and the places that cannot be dragged yet are never marked disabled", () => {
  renderRail();
  // Buttons you can press, whether or not they can move now.
  expect(screen.getByTestId("left-rail-tab-chat").hasAttribute("aria-disabled")).toBe(false);
  expect(screen.getByTestId("left-rail-tab-activity").hasAttribute("aria-disabled")).toBe(false);
  expect(screen.getByTestId("left-rail-tab-tasks").hasAttribute("aria-disabled")).toBe(false);
  cleanup();
  // Before the layout is ready nothing can be dragged, and still nothing is disabled.
  renderRail({ read: false });
  expect(screen.getByTestId("left-rail-tab-chat").hasAttribute("aria-disabled")).toBe(false);
  expect(screen.getByTestId("left-rail-tab-tasks").hasAttribute("aria-disabled")).toBe(false);
});

test("before the server's list is read the rail keeps the account's order, so nothing jumps on an older server", () => {
  renderRail({ read: false });
  expect(placeOrder()).toEqual(["chat", "activity", "computers", "tasks", "apps", "members"]);
});

test("an App's place is its icon and name, opens its homepage, is never selected, and on the web says it leaves Raft", () => {
  renderRail();
  const stamp = screen.getByTestId("left-rail-app-place");
  expect(stamp.tagName).toBe("A");
  expect(stamp.getAttribute("href")).toBe(STAMP.homepageUrl);
  expect(stamp.getAttribute("target")).toBe("_blank");
  expect(stamp.getAttribute("aria-label")).toBe("Stamp (opens in a new tab)");
  expect(stamp.getAttribute("data-selected")).not.toBe("true");
  expect(screen.getByTestId("left-rail-app-place-external")).toBeTruthy();
});

test("places that don't fit the window's height go into More, in order, and More keeps what isn't on the list and Edit", async () => {
  // Five 40px items fit: Chat, Activity, two places, More.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.tagName === "NAV" ? 200 : 0; } });
  const offset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return this.hasAttribute?.("data-rail-tab-id") ? 40 : 0; } });
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]));
    const menu = await openMore();
    const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
    // Tasks didn't fit: first. Then More places (Raft's own and Apps not on the list), then Edit navigation bar.
    expect(items[0]).toBe("Tasks");
    expect(items).toContain("Computers");
    expect(items).toContain("Apps");
    expect(within(menu).getByTestId("left-rail-more-app").getAttribute("aria-label")).toBe("Notes (opens in a new tab)");
    expect(items.at(-1)).toBe("Edit navigation bar");
  } finally {
    if (offset) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offset);
  }
});

test("More's places scroll inside the menu, which is capped at the window's available height, with Edit navigation bar kept below them", async () => {
  renderRail();
  const menu = await openMore();
  // raft-ui's DropdownMenuContent caps the popup (0.106.2: max-h-popup-list, the room on its side, at least five rows)
  // and scrolls its items in its own ScrollArea.
  expect(menu.className).toContain("max-h-popup-list");
  const scroll = menu.querySelector<HTMLElement>("[data-slot=dropdown-menu-scroll]");
  expect(scroll).toBeTruthy();
  expect(scroll!.contains(within(menu).getByTestId("left-rail-more-app"))).toBe(true);
  expect(within(scroll!).getByText("Apps")).toBeTruthy();
  // No scroller of the app's own inside raft-ui's (it would inset the items 8px instead of 4px).
  expect(scroll!.querySelector("[data-slot=scroll-area]")).toBeNull();
  // Edit navigation bar is raft-ui's pinned footer: below the scroller, never scrolled away.
  const edit = within(menu).getByTestId("left-rail-more-edit");
  expect(scroll!.contains(edit)).toBe(false);
  expect(edit.closest("[data-slot=dropdown-menu-pinned-footer]")).toBeTruthy();
});

test("Move down and Move up in a place's menu write the whole list at its version", async () => {
  renderRail();
  const menu = await openPlaceMenu("members");
  expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "Move up", "Move down", "Remove from navigation bar", "Edit navigation bar",
  ]);
  fireEvent.click(within(menu).getByTestId("rail-place-menu-move-down"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
  expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", `app:${STAMP_ID}`, "members", "tasks"], placesVersion: 3 });
  // Shown at once, then confirmed at the next version.
  expect(placeOrder()).toEqual(["chat", "activity", `app:${STAMP_ID}`, "members", "tasks"]);
  await waitFor(() => expect(useRailPlacesStore.getState().snapshot?.placesVersion).toBe(4));
});

test("an App's menu has its own actions first; Chat's moves it but has no Remove", async () => {
  renderRail();
  const appMenu = await openPlaceMenu(`app:${STAMP_ID}`);
  expect(within(appMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "Copy link", "App details", "Move up", "Move down", "Remove from navigation bar", "Edit navigation bar",
  ]);
  fireEvent.click(within(appMenu).getByTestId("rail-place-menu-app-details"));
  await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/apps?installed_app=${STAMP_ID}`));
  cleanup();
  renderRail();
  const chatMenu = await openPlaceMenu("chat");
  expect(within(chatMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Move up", "Move down", "Edit navigation bar"]);
  expect(within(chatMenu).getByTestId("rail-place-menu-move-up").getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(within(chatMenu).getByTestId("rail-place-menu-move-down"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["activity", "chat", "members", `app:${STAMP_ID}`, "tasks"], placesVersion: 3 }));
  expect(placeOrder()).toEqual(["activity", "chat", "members", `app:${STAMP_ID}`, "tasks"]);
});

test("Remove applies at once and offers Undo, which puts the place back where it was", async () => {
  renderRail();
  const menu = await openPlaceMenu(`app:${STAMP_ID}`);
  fireEvent.click(within(menu).getByTestId("rail-place-menu-remove"));
  expect(placeOrder()).toEqual(["chat", "activity", "members", "tasks"]);
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "members", "tasks"], placesVersion: 3 }));
  const toast = toasts.find((t) => t.title === "Removed Stamp from your navigation bar");
  expect(toast?.actionProps).toBeTruthy();
  await waitFor(() => expect(useRailPlacesStore.getState().snapshot?.placesVersion).toBe(4));
  act(() => toast!.actionProps!.onClick());
  await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"], placesVersion: 4 }));
  await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]));
});

test("Edit navigation bar reorders, removes and adds from the keyboard, and saves the list at its version", async () => {
  renderRail();
  fireEvent.click(within(await openMore()).getByTestId("left-rail-more-edit"));
  const dialog = await screen.findByTestId("edit-navigation-bar-dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Move Tasks up" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Members" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add Notes" }));
  expect(within(dialog).getAllByTestId("edit-nav-place").map((row) => row.dataset.place)).toEqual(["chat", "activity", "tasks", `app:${STAMP_ID}`, `app:${NOTES_ID}`]);
  // Nothing is written before Save.
  expect(api.patch).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByTestId("edit-navigation-bar-save"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "tasks", `app:${STAMP_ID}`, `app:${NOTES_ID}`], placesVersion: 3 }));
  await waitFor(() => expect(screen.queryByTestId("edit-navigation-bar-dialog")).toBeNull());
  expect(placeOrder()).toEqual(["chat", "activity", "tasks", `app:${STAMP_ID}`, `app:${NOTES_ID}`]);
});

test("Edit navigation bar moves Chat and Activity like any place, with no Remove and no \"Always first\"", async () => {
  renderRail();
  fireEvent.click(within(await openMore()).getByTestId("left-rail-more-edit"));
  const dialog = await screen.findByTestId("edit-navigation-bar-dialog");
  // With the top bar there is no Search on the rail: no fixed row at all.
  expect(within(dialog).queryByText("Always first")).toBeNull();
  expect(within(dialog).queryByTestId("edit-nav-fixed-chat")).toBeNull();
  const row = (key: string) => within(dialog).getAllByTestId("edit-nav-place").find((one) => one.dataset.place === key)!;
  for (const [key, name] of [["chat", "Chat"], ["activity", "Activity"]] as const) {
    expect(within(row(key)).getByRole("button", { name: `Move ${name} down` })).toBeTruthy();
    expect(within(row(key)).queryByRole("button", { name: `Remove ${name}` })).toBeNull();
  }
  expect((within(row("chat")).getByRole("button", { name: "Move Chat up" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(row("members")).getByRole("button", { name: "Remove Members" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Move Chat down" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Move Chat down" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Move Activity down" }));
  expect(within(dialog).getAllByTestId("edit-nav-place").map((one) => one.dataset.place)).toEqual(["members", "activity", "chat", `app:${STAMP_ID}`, "tasks"]);
  fireEvent.click(within(dialog).getByTestId("edit-navigation-bar-save"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["members", "activity", "chat", `app:${STAMP_ID}`, "tasks"], placesVersion: 3 }));
  await waitFor(() => expect(placeOrder()).toEqual(["members", "activity", "chat", `app:${STAMP_ID}`, "tasks"]));
});

test("without the top bar Search stays first and fixed in Edit navigation bar, Chat and Activity after it as places", async () => {
  applyRailPlacesResponse(SERVER, sidebarOrder);
  render(
    <MemoryRouter initialEntries={["/s/hq"]}>
      <TestIntlProvider><TooltipProvider><LeftRail /></TooltipProvider></TestIntlProvider>
    </MemoryRouter>,
  );
  expect(placeOrder()).toEqual(["search", "chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  fireEvent.click(within(await openMore()).getByTestId("left-rail-more-edit"));
  const dialog = await screen.findByTestId("edit-navigation-bar-dialog");
  const search = within(dialog).getByTestId("edit-nav-fixed-search");
  expect(search.textContent).toContain("Always first");
  expect(within(search).queryAllByRole("button")).toEqual([]);
  expect(within(dialog).getAllByTestId("edit-nav-place").map((one) => one.dataset.place)).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
});

test("a save another device got in first (409) shows the list as it is now and says so, the dialog still open", async () => {
  renderRail();
  api.patch.mockRejectedValueOnce({
    response: { status: 409, data: { code: "RAIL_PLACES_VERSION_CONFLICT", placesVersion: 5, places: [builtIn("computers"), builtIn("tasks")] } },
  });
  fireEvent.click(within(await openMore()).getByTestId("left-rail-more-edit"));
  const dialog = await screen.findByTestId("edit-navigation-bar-dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove Members" }));
  fireEvent.click(within(dialog).getByTestId("edit-navigation-bar-save"));
  await within(dialog).findByTestId("edit-navigation-bar-conflict");
  expect(within(dialog).getAllByTestId("edit-nav-place").map((row) => row.dataset.place)).toEqual(["chat", "activity", "computers", "tasks"]);
  expect(placeOrder()).toEqual(["chat", "activity", "computers", "tasks"]);
  // Saving again names the version the server answered with.
  fireEvent.click(within(dialog).getByTestId("edit-navigation-bar-save"));
  await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "computers", "tasks"], placesVersion: 5 }));
});

test("an App's ⋮ offers Add to navigation bar, and Remove once it is there; nothing for an App that can't be a place", async () => {
  applyRailPlacesResponse(SERVER, sidebarOrder);
  const { rerender } = render(
    <MemoryRouter><TestIntlProvider><AppCardMenu clientId={NOTES_ID} name="Notes" /></TestIntlProvider></MemoryRouter>,
  );
  fireEvent.click(screen.getByTestId("app-card-menu"));
  fireEvent.click(await screen.findByTestId("app-card-menu-add-to-bar"));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "members", `app:${STAMP_ID}`, "tasks", `app:${NOTES_ID}`], placesVersion: 3 }));
  rerender(<MemoryRouter><TestIntlProvider><AppCardMenu clientId={STAMP_ID} name="Stamp" /></TestIntlProvider></MemoryRouter>);
  fireEvent.click(screen.getByTestId("app-card-menu"));
  expect(await screen.findByTestId("app-card-menu-remove-from-bar")).toBeTruthy();
  // A bot-only App (not in placeableApps) has no place to add.
  rerender(<MemoryRouter><TestIntlProvider><AppCardMenu clientId="cccccccc-cccc-4ccc-8ccc-cccccccccccc" name="Bot" /></TestIntlProvider></MemoryRouter>);
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
});

test("another client's change (rail_places:updated) redraws the rail; an App install (permission-updates:changed) reads the places again", async () => {
  renderRail();
  const bindings = listChangedSocketBindings();
  const updated = bindings.find((binding) => binding.event === "rail_places:updated")!;
  act(() => updated.handler({ serverId: SERVER, places: [builtIn("tasks"), app(STAMP)], placesVersion: 7 }));
  expect(placeOrder()).toEqual(["chat", "activity", "tasks", `app:${STAMP_ID}`]);
  // Another server's list, or an older version, is not this rail's.
  act(() => updated.handler({ serverId: "22222222-2222-4222-8222-222222222222", places: [], placesVersion: 9 }));
  act(() => updated.handler({ serverId: SERVER, places: [], placesVersion: 6 }));
  expect(placeOrder()).toEqual(["chat", "activity", "tasks", `app:${STAMP_ID}`]);

  sidebarOrder = serverAnswer([builtIn("tasks"), app(STAMP), app(NOTES)], 8);
  api.get.mockClear();
  const ping = bindings.find((binding) => binding.event === PERMISSION_UPDATES_CHANGED_EVENT)!;
  act(() => ping.handler({ serverId: SERVER }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`));
  await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "tasks", `app:${STAMP_ID}`, `app:${NOTES_ID}`]));
});

test("an App place that isn't usable any more shows its empty state with Go to Apps, never a blank page", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    // The rail was drawn from a read from before Stamp was uninstalled.
    applyRailPlacesResponse(SERVER, sidebarOrder);
    useRailPlacesStore.setState((state) => ({ snapshot: state.snapshot && { ...state.snapshot, loadedAt: 0 } }));
    renderRail({ read: false });
    sidebarOrder = serverAnswer([builtIn("members"), builtIn("tasks")], 3, [NOTES]);
    fireEvent.click(screen.getByTestId("left-rail-app-place"), { button: 0 });
    const empty = await screen.findByTestId("rail-place-unavailable");
    expect(within(empty).getByRole("heading").textContent).toBe("Stamp isn't on Raft HQ anymore");
    expect(open).not.toHaveBeenCalled();
    // The read that found it took the place off the rail.
    expect(placeOrder()).toEqual(["chat", "activity", "members", "tasks"]);
    fireEvent.click(within(empty).getByTestId("rail-place-unavailable-go-to-apps"));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq/apps"));
    expect(screen.queryByTestId("rail-place-unavailable")).toBeNull();
  } finally {
    open.mockRestore();
  }
});

test("a usable App place read recently opens on the web as its link does, with nothing in the way", () => {
  renderRail();
  const stamp = screen.getByTestId("left-rail-app-place");
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  stamp.dispatchEvent(event);
  // The link's own new tab: not held back.
  expect(event.defaultPrevented).toBe(false);
  expect(screen.queryByTestId("rail-place-unavailable")).toBeNull();
});

test("a place in More has the menu it has on the rail: an overflowed place moves and is removed, one under More places is added", async () => {
  const restore = shortWindow();
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]));
    // Tasks is on the list but didn't fit: the rail's own menu, Move down off as it is last.
    fireEvent.contextMenu(within(await openMore()).getByTestId("left-rail-more-tasks"));
    let menu = await screen.findByTestId("rail-place-menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Move up", "Move down", "Remove from navigation bar", "Edit navigation bar",
    ]);
    expect(within(menu).getByTestId("rail-place-menu-move-down").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(within(menu).getByTestId("rail-place-menu-move-up"));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "members", "tasks", `app:${STAMP_ID}`], placesVersion: 3 }));
    await waitFor(() => expect(screen.queryByTestId("rail-place-menu")).toBeNull());
    cleanup();

    // Notes, an App not on the list: its own actions, then Add to navigation bar.
    renderRail();
    const more = await openMore();
    fireEvent.contextMenu(more.querySelector(`[data-app-client-id="${NOTES_ID}"]`)!);
    menu = await screen.findByTestId("rail-place-menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Copy link", "App details", "Add to navigation bar", "Edit navigation bar",
    ]);
    fireEvent.click(within(menu).getByTestId("rail-place-menu-add"));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith(`/servers/${SERVER}/sidebar-order`, {
      places: ["chat", "activity", "members", "tasks", `app:${STAMP_ID}`, `app:${NOTES_ID}`], placesVersion: 4,
    }));
  } finally {
    restore();
  }
});

test("a click on a place in More still opens it, and More closes (each place's own right-click menu doesn't keep it open)", async () => {
  const restore = shortWindow();
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]));
    fireEvent.click(within(await openMore()).getByTestId("left-rail-more-computers"));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/s/hq/computers"));
    expect(screen.queryByTestId("rail-place-menu")).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
    // An App under More places (on the web its link opens it in a new tab): More closes too.
    fireEvent.click(within(await openMore()).getByTestId("left-rail-more-app"));
    await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
  } finally {
    restore();
  }
});

/** Points at a rail item, as a mouse does. */
function hover(trigger: HTMLElement) {
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  fireEvent.mouseEnter(trigger);
  fireEvent.pointerMove(trigger, { pointerType: "mouse" });
  fireEvent.mouseMove(trigger);
}

function unhover(trigger: HTMLElement) {
  fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
  fireEvent.mouseLeave(trigger);
}

/** Whether `text` shows in a tooltip: anywhere but the trigger and screen-reader-only labels. */
function tooltipShows(trigger: HTMLElement, text: string): boolean {
  return screen.queryAllByText(text).some((node) => node !== trigger && !trigger.contains(node) && !node.classList.contains("sr-only"));
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

test("Chat and Activity can be picked up and dragged like any place", async () => {
  renderRail();
  for (const testId of ["left-rail-tab-chat", "left-rail-tab-activity"]) {
    const tab = screen.getByTestId(testId);
    act(() => tab.focus());
    fireEvent.keyDown(tab, { key: " ", code: "Space" });
    await waitFor(() => expect(screen.getByRole("navigation").querySelector("[data-drag-origin]")?.contains(tab)).toBe(true));
    fireEvent.keyDown(tab, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.getByRole("navigation").querySelector("[data-drag-origin]")).toBeNull());
  }
  expect(screen.queryByText("Search stays first")).toBeNull();
});

test("while a place is dragged no rail tooltip shows", async () => {
  renderRail();
  const tasks = screen.getByTestId("left-rail-tab-tasks");
  hover(tasks);
  await waitFor(() => expect(tooltipShows(tasks, "Tasks")).toBe(true));
  unhover(tasks);
  await waitFor(() => expect(tooltipShows(tasks, "Tasks")).toBe(false));

  // Space picks Members up (the keyboard's drag).
  const members = screen.getByTestId("left-rail-tab-members");
  act(() => members.focus());
  fireEvent.keyDown(members, { key: " ", code: "Space" });
  await waitFor(() => expect(screen.getByRole("navigation").querySelector("[data-drag-origin]")).not.toBeNull());
  const chat = screen.getByTestId("left-rail-tab-chat");
  hover(chat);
  hover(tasks);
  await settle();
  expect(tooltipShows(chat, "Chat")).toBe(false);
  expect(tooltipShows(tasks, "Tasks")).toBe(false);
  unhover(tasks);
  // Esc puts it down; the tooltips come back.
  fireEvent.keyDown(members, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(screen.getByRole("navigation").querySelector("[data-drag-origin]")).toBeNull());
  unhover(chat);
  hover(tasks);
  await waitFor(() => expect(tooltipShows(tasks, "Tasks")).toBe(true));
});

test("while an App's empty state shows, nothing on the rail is selected", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    applyRailPlacesResponse(SERVER, sidebarOrder);
    useRailPlacesStore.setState((state) => ({ snapshot: state.snapshot && { ...state.snapshot, loadedAt: 0 } }));
    renderRail({ path: "/s/hq/tasks", read: false });
    expect(screen.getByTestId("left-rail-tab-tasks").getAttribute("data-selected")).toBe("true");
    sidebarOrder = serverAnswer([builtIn("members"), builtIn("tasks")], 3, [NOTES]);
    fireEvent.click(screen.getByTestId("left-rail-app-place"), { button: 0 });
    await screen.findByTestId("rail-place-unavailable");
    const selected = screen.getByRole("navigation").querySelectorAll("[data-selected='true']");
    expect(selected.length).toBe(0);
    expect(screen.getByTestId("left-rail-tab-chat").getAttribute("data-selected")).not.toBe("true");
    // Going somewhere takes the empty state away, and that place is selected.
    fireEvent.click(screen.getByTestId("rail-place-unavailable-go-to-apps"));
    await waitFor(() => expect(screen.queryByTestId("rail-place-unavailable")).toBeNull());
    // Apps isn't on this list: More, which holds it, is selected.
    expect(screen.getByTestId("left-rail-more").getAttribute("data-selected")).toBe("true");
  } finally {
    open.mockRestore();
  }
});

const GENERAL_ID = "cccccccc-0000-4000-8000-000000000001";

function rememberConversation() {
  useChannelStore.setState({
    channels: [{ id: GENERAL_ID, name: "general", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z" }],
    dmChannels: [],
  } as never);
  useRecentConversationStore.getState().recordVisit(`${SERVER}:u1`, GENERAL_ID);
}

test("in Raft Desktop with no conversation open, an App's place brings back the last conversation with the App's tab beside it, Chat selected", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    installDesktopShell();
    rememberConversation();
    renderRail({ path: "/s/hq/tasks" });
    const stamp = screen.getByTestId("left-rail-app-place");
    // It stays in Raft: no ↗, no "(opens in a new tab)".
    expect(stamp.getAttribute("aria-label")).toBe("Stamp");
    expect(screen.queryByTestId("left-rail-app-place-external")).toBeNull();
    fireEvent.click(stamp, { button: 0 });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(`/s/hq/channel/${GENERAL_ID}`));
    const browser = browserOf(useBrowserTabsStore.getState(), GENERAL_ID);
    expect(browser?.tabs.map((tab) => tab.url)).toEqual([STAMP.homepageUrl]);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId("left-rail-tab-chat").getAttribute("data-selected")).toBe("true");
  } finally {
    open.mockRestore();
  }
});

test("in Raft Desktop with no conversation ever opened here, an App's place falls back to the system browser and says so", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    installDesktopShell();
    renderRail({ path: "/s/hq/tasks" });
    const stamp = screen.getByTestId("left-rail-app-place");
    expect(stamp.getAttribute("aria-label")).toBe("Stamp (opens in a new tab)");
    fireEvent.click(stamp, { button: 0 });
    await waitFor(() => expect(open).toHaveBeenCalledWith(STAMP.homepageUrl, "_blank", "noopener,noreferrer"));
    expect(screen.getByTestId("location").textContent).toBe("/s/hq/tasks");
  } finally {
    open.mockRestore();
  }
});

test("on the web an App's place keeps ↗ and its new-tab name even with a conversation to go back to", () => {
  rememberConversation();
  renderRail({ path: "/s/hq/tasks" });
  expect(screen.getByTestId("left-rail-app-place").getAttribute("aria-label")).toBe("Stamp (opens in a new tab)");
  expect(screen.getByTestId("left-rail-app-place-external")).toBeTruthy();
});

test("while an App's empty state shows, the sidebar's conversation row isn't selected either", async () => {
  useAuthStore.setState({ user: { id: "u1", name: "owner", displayName: "Owner" }, accessToken: "token", initialized: true, loading: false } as never);
  useServerStore.setState({ members: [], sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER, channelOrder: [GENERAL_ID] } } as never);
  useChannelStore.setState({
    channels: [{ id: GENERAL_ID, serverId: SERVER, name: "general", description: null, type: "channel", joined: true, activityMuteSupported: false, createdAt: "2026-11-01T00:00:00.000Z" }],
    dmChannels: [], loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false,
  } as never);
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[`/s/hq/channel/${GENERAL_ID}`]}>
        <TestIntlProvider><Sidebar /></TestIntlProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const general = () => [...document.querySelectorAll<HTMLElement>('[data-slot="sidebar-item"]')].find((item) => item.textContent?.includes("general"));
  await waitFor(() => expect(general()?.getAttribute("data-active")).toBe("true"));
  act(() => showUnavailableRailApp({ serverId: SERVER, clientId: STAMP_ID, name: "Stamp" }));
  expect(general()?.getAttribute("data-active")).not.toBe("true");
  expect(document.querySelectorAll('[data-slot="sidebar-item"][data-active="true"]').length).toBe(0);
});

test("the rail's Bell opens on hover, but not while a place is dragged", async () => {
  const { setRailDragging } = await import("../src/components/layout/railDrag");
  render(<MemoryRouter><TestIntlProvider><NotificationTrigger flavor="rail-bottom" notifications={[]} /></TestIntlProvider></MemoryRouter>);
  const bell = document.querySelector<HTMLElement>("[aria-haspopup], button")!;
  act(() => setRailDragging(true));
  try {
    hover(bell);
    await settle();
    expect(bell.getAttribute("aria-expanded")).not.toBe("true");
    unhover(bell);
  } finally {
    act(() => setRailDragging(false));
  }
  hover(bell);
  await waitFor(() => expect(bell.getAttribute("aria-expanded")).toBe("true"));
});

test("Edit navigation bar draws a seam under its head only while the list has more above, from its scroll area's own edge state", async () => {
  renderRail();
  fireEvent.click(within(await openMore()).getByTestId("left-rail-more-edit"));
  const head = await screen.findByTestId("edit-navigation-bar-head");
  const body = screen.getByTestId("edit-navigation-bar-body");
  // The seam follows raft-ui ScrollArea's edge class on DialogBody's frame, the head's next sibling: no state here.
  const frame = head.nextElementSibling as HTMLElement;
  expect(frame.getAttribute("data-slot")).toBe("dialog-body-frame");
  expect(frame.contains(body)).toBe(true);
  expect(head.className).toContain("[&:has(+[data-slot=dialog-body-frame].r-scroll-area--overflow-y-start)]:after:bg-line-seam");
  expect(head.hasAttribute("data-scrolled")).toBe(false);
});

// rail_places_v0 folded into workspace_tabs_v0 (#proj-workspace:#500): the tabs flag alone draws the person's places.
test("with workspace_tabs_v0 on and no rail_places_v0 the rail is the person's places: their list, More, the App, the place menu", async () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  renderRail();
  await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]));
  expect(screen.getByTestId("left-rail-more")).toBeTruthy();
  expect(screen.getByTestId("left-rail-app-place")).toBeTruthy();
});

// workspace_tabs_v0 off (production's default: no row) or still loading: the rail of v1.38.3.
test("with workspace_tabs_v0 off the rail is v1.38.3's: every tab in the account's order, no More, no App, no place menu", async () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  // The server's list (from staging use) lacks Computers and Apps and holds an App: none of it is followed.
  renderRail();
  expect(placeOrder()).toEqual(["chat", "activity", "computers", "tasks", "apps", "members"]);
  expect(screen.queryByTestId("left-rail-more")).toBeNull();
  expect(screen.queryByTestId("left-rail-app-place")).toBeNull();
  fireEvent.contextMenu(screen.getByTestId("left-rail-tab-members"));
  await settle();
  expect(screen.queryByTestId("rail-place-menu")).toBeNull();
  expect(screen.queryByText("Edit navigation bar")).toBeNull();
});

test("while workspace_tabs_v0 loads the rail is v1.38.3's too, and turns into the places once it answers on", async () => {
  resetServerFeatureFlagsForTests();
  renderRail();
  expect(placeOrder()).toEqual(["chat", "activity", "computers", "tasks", "apps", "members"]);
  expect(screen.queryByTestId("left-rail-more")).toBeNull();
  act(() => setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true));
  expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  expect(screen.getByTestId("left-rail-more")).toBeTruthy();
});

test("with workspace_tabs_v0 off a drag saves the account's order, never the server's places", async () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  renderRail();
  const members = screen.getByTestId("left-rail-tab-members");
  act(() => members.focus());
  fireEvent.keyDown(members, { key: " ", code: "Space" });
  await settle();
  fireEvent.keyDown(members, { key: "ArrowUp", code: "ArrowUp" });
  await settle();
  fireEvent.keyDown(members, { key: " ", code: "Space" });
  await settle();
  // Saved on the account (PATCH /auth/me railTabOrder), as v1.38.3 did: Members moved, every tab still in the order.
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/auth/me", { railTabOrder: expect.arrayContaining(["chat", "activity", "members", "tasks"]) }));
  expect(api.patch.mock.calls.find(([url]) => url === "/auth/me")![1].railTabOrder).not.toEqual(["search", "chat", "activity", "computers", "tasks", "apps", "members", "artifacts", "assistant"]);
  expect(api.patch.mock.calls.filter(([url]) => String(url).includes("/sidebar-order"))).toEqual([]);
  // The stored places are as they were.
  expect(useRailPlacesStore.getState().snapshot?.places.map((place) => place.key)).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
});

test("with workspace_tabs_v0 off an App's ⋮ (the Apps page) and its details offer nothing about the navigation bar", () => {
  resetServerFeatureFlagsForTests();
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  applyRailPlacesResponse(SERVER, sidebarOrder);
  render(<MemoryRouter><TestIntlProvider><AppCardMenu clientId={NOTES_ID} name="Notes" /><AppCardMenu clientId={STAMP_ID} name="Stamp" /></TestIntlProvider></MemoryRouter>);
  // useAppNavigationBar answers null: no ⋮ on the card, and no Add / Remove button in the App's details either.
  expect(screen.queryByTestId("app-card-menu")).toBeNull();
});

// Dragging to and from More with a pointer (raft-design #1438). jsdom lays
// nothing out, so the rail is laid out here as a window would: 40px items
// stacked in the nav, More after them, its menu to the right of the rail, each
// row's icon 16px, 8px in from its corner. As in a browser, the menu is placed
// again a moment after its rows change (floating-ui), not at once: the more
// rows, the higher it stands. And it follows where Base UI's positioner puts it
// (floating-ui runs in jsdom, from these boxes): from More, unless pinned, so
// More pushed down by the rail's room takes an anchored menu down with it.
// `gap` puts that many pixels between rail items, as the rail's own row gap does.
function layOutRail({ gap = 0 }: { gap?: number } = {}): () => void {
  const original = Element.prototype.getBoundingClientRect;
  const rowsIn = (menu: Element) => menu.querySelectorAll('[role="menuitem"]').length;
  const topFor = (rows: number) => Math.max(0, 80 - rows * 10);
  const placed = new WeakMap<Element, number>();
  const observers: MutationObserver[] = [];
  const menuTop = (menu: Element) => {
    if (!placed.has(menu)) {
      placed.set(menu, topFor(rowsIn(menu)));
      const observer = new MutationObserver(() => placed.set(menu, topFor(rowsIn(menu))));
      observer.observe(menu, { childList: true, subtree: true });
      observers.push(observer);
    }
    return placed.get(menu)! + followed(menu);
  };
  // How far the positioner has moved the menu since it was first placed.
  const firstPlaced = new WeakMap<Element, number>();
  const followed = (menu: Element) => {
    const moved = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec((menu.parentElement as HTMLElement | null)?.style.transform ?? "");
    if (!moved) return 0;
    const y = Number(moved[2]);
    if (!firstPlaced.has(menu)) firstPlaced.set(menu, y);
    return y - firstPlaced.get(menu)!;
  };
  const box = (left: number, top: number, width: number, height: number) => ({
    x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}),
  }) as DOMRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const nav = this.closest("nav");
    const slots = nav ? [...nav.querySelectorAll("[data-rail-tab-id]")] : [];
    if (this.tagName === "NAV") return box(0, 0, 48, 400);
    const slot = nav && this.closest("[data-rail-tab-id]");
    if (slot) return box(4, slots.indexOf(slot) * (40 + gap), 40, 40);
    if (nav && this.closest("[data-rail-more]")) return box(4, slots.length * (40 + gap), 40, 40);
    const menu = this.closest('[data-testid="left-rail-more-menu"]');
    if (menu === this) return box(100, menuTop(menu), 240, 360);
    const item = menu && this.closest('[role="menuitem"]');
    const itemTop = item ? menuTop(menu) + 4 + [...menu.querySelectorAll('[role="menuitem"]')].indexOf(item) * 32 : 0;
    if (item && item.firstElementChild === this) return box(112, itemTop + 8, 16, 16);
    if (item) return box(104, itemTop, 232, 32);
    return original.call(this);
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
    for (const observer of observers) observer.disconnect();
  };
}

/** More's rows in order, the drag's dimmed origin marked. */
function moreRows(): string[] {
  return [...screen.getByTestId("left-rail-more-menu").querySelectorAll<HTMLElement>('[role="menuitem"]')].map((row) => {
    const name = row.dataset.appClientId ?? row.dataset.testid ?? "";
    return row.hasAttribute("data-drag-origin") ? `${name} (origin)` : name;
  });
}

const POINTER = { isPrimary: true, button: 0, pointerType: "mouse", pointerId: 1 };

/** Presses `target` at (x, y) and moves 10px down, past the 6px a drag starts at. */
async function pickUp(target: HTMLElement, x: number, y: number) {
  fireEvent.pointerDown(target, { ...POINTER, clientX: x, clientY: y });
  fireEvent.pointerMove(document, { ...POINTER, clientX: x, clientY: y + 10 });
  await settle();
}

/**
 * Moves the hand to (x, y); the rail measures what moved and the hand is over what is there. Popovers are placed
 * again for whatever moved (a browser's floating-ui sees the layout shift; jsdom has no IntersectionObserver, so a
 * scroll stands in for it).
 */
async function moveTo(x: number, y: number) {
  fireEvent.pointerMove(document, { ...POINTER, clientX: x, clientY: y });
  await settle();
  fireEvent.pointerMove(document, { ...POINTER, clientX: x, clientY: y + 1 });
  await settle();
  fireEvent.scroll(window);
  await settle();
}

async function letGo(x: number, y: number) {
  fireEvent.pointerUp(document, { ...POINTER, clientX: x, clientY: y });
  await settle();
}

/** The rail's places in the order a person sees them: where each stands, moved by whatever transform it has. */
function seenOrder(): string[] {
  const slots = [...screen.getByRole("navigation").querySelectorAll<HTMLElement>("[data-rail-tab-id]")];
  const seenTop = (slot: HTMLElement) => {
    const moved = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(slot.style.transform);
    return slot.getBoundingClientRect().top + (moved ? Number(moved[2]) : 0);
  };
  return slots.map((slot) => ({ key: slot.dataset.railTabId!, top: seenTop(slot) })).sort((a, b) => a.top - b.top).map((slot) => slot.key);
}

const menuItem = (menu: HTMLElement, testId: string) => within(menu).getByTestId(testId);
const announced = (text: string) => [...document.querySelectorAll('[role="status"]')].some((region) => region.textContent?.includes(text));

test("a place not on the list is dragged out of the open More menu onto the rail, which makes room, and added where it is let go", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const menu = await openMore();
    const computers = menuItem(menu, "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    const rows = moreRows();
    await pickUp(computers, at.left + 20, at.top + 10);
    // Over the rail, just above Members' middle: it stands there. The menu stays open and as it was, Computers'
    // row dimmed where it is (the drag's origin).
    await moveTo(20, 90);
    expect(placeOrder()).toEqual(["chat", "activity", "computers", "members", `app:${STAMP_ID}`, "tasks"]);
    expect(moreRows()).toEqual(rows.map((row) => (row === "left-rail-more-computers" ? `${row} (origin)` : row)));
    // Nothing is written while it is held.
    expect(api.patch).not.toHaveBeenCalled();
    await letGo(20, 91);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, {
      places: ["chat", "activity", "computers", "members", `app:${STAMP_ID}`, "tasks"], placesVersion: 3,
    }));
    expect(placeOrder()).toEqual(["chat", "activity", "computers", "members", `app:${STAMP_ID}`, "tasks"]);
    // Where it landed, for a screen reader: after the place now above it.
    expect(announced("Added Computers to your navigation bar, after Activity.")).toBe(true);
    // Let go, More is the list as it now is: Computers has left it.
    expect(moreRows()).toEqual(rows.filter((row) => row !== "left-rail-more-computers"));
  } finally {
    restore();
  }
});

test("a place that only didn't fit is moved out of More, not added twice, and the rail's last place folds into More", async () => {
  const restoreWindow = shortWindow();
  const restore = layOutRail();
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]));
    const menu = await openMore();
    const tasks = menuItem(menu, "left-rail-more-tasks");
    const at = tasks.getBoundingClientRect();
    const rows = moreRows();
    await pickUp(tasks, at.left + 20, at.top + 10);
    await moveTo(20, 90);
    // Tasks stands before Members, and Stamp, the last place shown, makes room. More stays as it was until the
    // place is let go: Tasks dimmed where it was, Stamp not in it yet.
    expect(placeOrder()).toEqual(["chat", "activity", "tasks", "members"]);
    expect(moreRows()).toEqual(rows.map((row) => (row === "left-rail-more-tasks" ? `${row} (origin)` : row)));
    expect(rows).not.toContain(STAMP_ID);
    await letGo(20, 91);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, {
      places: ["chat", "activity", "tasks", "members", `app:${STAMP_ID}`], placesVersion: 3,
    }));
    expect(announced("Tasks dropped after Activity.")).toBe(true);
    // Let go: Stamp is in More now, Tasks isn't.
    expect(moreRows()).toContain(STAMP_ID);
    expect(moreRows()).not.toContain("left-rail-more-tasks");
  } finally {
    restore();
    restoreWindow();
  }
});

test("from More, the half of a place the hand is over decides the slot, and in the gap between two places it lands between them, where the rail made room", async () => {
  // The designer's case: Activity and Tasks 4px apart (Activity 44-84, Tasks 88-128, the gap's middle at 86).
  // Activity's lower edge (the upper half of the gap) and Tasks' upper edge both mean between Activity and Tasks.
  const between = ["chat", "activity", `app:${NOTES_ID}`, "tasks", "members", `app:${STAMP_ID}`];
  // At Activity's lower edge; at Tasks' upper edge; and at Activity's lower edge coming up from further down.
  for (const path of [[84], [88], [150, 84]]) {
    sidebarOrder = serverAnswer([builtIn("tasks"), builtIn("members"), app(STAMP)], 3);
    resetRailPlacesForTests();
    api.patch.mockClear();
    const restore = layOutRail({ gap: 4 });
    try {
      renderRail();
      const notes = (await openMore()).querySelector<HTMLElement>(`[data-app-client-id="${NOTES_ID}"]`)!;
      const at = notes.getBoundingClientRect();
      await pickUp(notes, at.left + 20, at.top + 10);
      for (const y of path) await moveTo(20, y);
      const y = path.at(-1)!;
      // Where the rail makes room while it is held is where it lands: no sorting moves it another slot.
      expect(placeOrder()).toEqual(between);
      expect(seenOrder()).toEqual(between);
      await settle();
      expect(seenOrder()).toEqual(between);
      await letGo(20, y + 1);
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, {
        places: between, placesVersion: 3,
      }));
      expect(placeOrder()).toEqual(between);
    } finally {
      cleanup();
      restore();
    }
  }
});

test("from More, a place's upper half is before it and its lower half after it, as the hand moves along the rail", async () => {
  const restore = layOutRail({ gap: 4 });
  try {
    renderRail();
    // Chat 0-40, Activity 44-84, Members 88-128, Stamp 132-172, Tasks 176-216.
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    await pickUp(computers, at.left + 20, at.top + 10);
    // Members' lower half: after Members.
    await moveTo(20, 115);
    expect(seenOrder()).toEqual(["chat", "activity", "members", "computers", `app:${STAMP_ID}`, "tasks"]);
    // Up into Activity's upper half: before Activity.
    await moveTo(20, 50);
    expect(seenOrder()).toEqual(["chat", "computers", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    // Back down over the slot it now stands in (44-84): it stays.
    await moveTo(20, 70);
    expect(seenOrder()).toEqual(["chat", "computers", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    await letGo(20, 71);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, {
      places: ["chat", "computers", "activity", "members", `app:${STAMP_ID}`, "tasks"], placesVersion: 3,
    }));
  } finally {
    restore();
  }
});

// Along the rail a pointer's drag places by the same rule as one from More (Kirby, #proj-workspace:#430): where
// the rail makes room while the place is held is where it lands, whichever place the drag started from. Chat 0-40,
// Activity 44-84, Members 88-128, Stamp 132-172, Tasks 176-216 (4px apart).
const RAIL_ORDER = ["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"];

/** Picks Tasks up on the rail (its slot 176-216), moves the hand along `path`, and lets go: the order shown just before letting go, and what is saved. */
async function dragTasksAlongRail(path: number[]): Promise<{ shown: string[]; seen: string[]; saved: string[] | null }> {
  const restore = layOutRail({ gap: 4 });
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-tasks"), 20, 190);
    for (const y of path) await moveTo(20, y);
    await settle();
    const shown = placeOrder();
    const seen = seenOrder();
    await letGo(20, path.at(-1)! + 1);
    await settle();
    const call = api.patch.mock.calls.find(([url]) => url === `/servers/${SERVER}/sidebar-order`);
    return { shown, seen, saved: call ? (call[1] as { places: string[] }).places : null };
  } finally {
    restore();
  }
}

test("along the rail, a place over another's lower half lands after it, even at its lower edge, where the rail made room", async () => {
  // The designer's case: Tasks at Activity's lower half lands after Activity, never above it.
  const after = ["chat", "activity", "tasks", "members", `app:${STAMP_ID}`];
  for (const path of [[75], [83]]) {
    const { shown, seen, saved } = await dragTasksAlongRail(path);
    expect(shown).toEqual(after);
    expect(seen).toEqual(after);
    expect(saved).toEqual(after);
    expect(placeOrder()).toEqual(after);
    expect(announced("Tasks dropped after Activity.")).toBe(true);
    cleanup();
    sidebarOrder = serverAnswer([builtIn("members"), app(STAMP), builtIn("tasks")], 3);
    resetRailPlacesForTests();
    api.patch.mockClear();
  }
});

test("along the rail, a place over another's upper half lands before it, and in the gap between two places between them", async () => {
  const before = await dragTasksAlongRail([50]);
  expect(before.shown).toEqual(["chat", "tasks", "activity", "members", `app:${STAMP_ID}`]);
  expect(before.seen).toEqual(before.shown);
  expect(before.saved).toEqual(before.shown);
  expect(announced("Tasks dropped after Chat.")).toBe(true);
  cleanup();
  sidebarOrder = serverAnswer([builtIn("members"), app(STAMP), builtIn("tasks")], 3);
  resetRailPlacesForTests();
  api.patch.mockClear();
  // The gap between Activity (to 84) and Members (from 88), either half of it: between them.
  for (const y of [85, 87]) {
    const between = await dragTasksAlongRail([y]);
    expect(between.shown).toEqual(["chat", "activity", "tasks", "members", `app:${STAMP_ID}`]);
    expect(between.seen).toEqual(between.shown);
    expect(between.saved).toEqual(between.shown);
    cleanup();
    sidebarOrder = serverAnswer([builtIn("members"), app(STAMP), builtIn("tasks")], 3);
    resetRailPlacesForTests();
    api.patch.mockClear();
  }
});

test("along the rail, as the hand moves the rail makes room by the same halves, and over its own slot the place stays", async () => {
  const restore = layOutRail({ gap: 4 });
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-tasks"), 20, 190);
    // Over its own slot: nothing moves.
    expect(seenOrder()).toEqual(RAIL_ORDER);
    // Members' upper half: before Members.
    await moveTo(20, 95);
    expect(seenOrder()).toEqual(["chat", "activity", "tasks", "members", `app:${STAMP_ID}`]);
    // Back down over the slot it now stands in (88-128): it stays.
    await moveTo(20, 120);
    expect(seenOrder()).toEqual(["chat", "activity", "tasks", "members", `app:${STAMP_ID}`]);
    // Stamp's lower half (now 176-216): after Stamp, where it started; nothing to save.
    await moveTo(20, 210);
    expect(placeOrder()).toEqual(RAIL_ORDER);
    expect(seenOrder()).toEqual(RAIL_ORDER);
    await letGo(20, 211);
    await settle();
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(RAIL_ORDER);
  } finally {
    restore();
  }
});

test("without the top bar, a place held along the rail and then over Search is refused there: the rail closes its room, and letting go puts it back", async () => {
  applyRailPlacesResponse(SERVER, sidebarOrder);
  const restore = layOutRail({ gap: 4 });
  try {
    render(
      <MemoryRouter initialEntries={["/s/hq"]}>
        <TestIntlProvider><TooltipProvider><LeftRail /></TooltipProvider></TestIntlProvider>
      </MemoryRouter>,
    );
    // Search 0-40, Chat 44-84, Activity 88-128, Members 132-172, Stamp 176-216, Tasks 220-260.
    await pickUp(screen.getByTestId("left-rail-tab-tasks"), 20, 230);
    await moveTo(20, 50);
    expect(placeOrder()).toEqual(["search", "tasks", ...RAIL_ORDER.slice(0, -1)]);
    await moveTo(20, 10);
    expect(document.querySelector('[data-slot="drag-refusal-hint"]')?.textContent).toBe("Search stays first");
    expect(placeOrder()).toEqual(["search", ...RAIL_ORDER]);
    await letGo(20, 11);
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["search", ...RAIL_ORDER]);
    expect(announced("Moving Tasks cancelled.")).toBe(true);
  } finally {
    restore();
  }
});

test("Chat, folded into More, is dragged out of it onto the rail like any place that didn't fit", async () => {
  sidebarOrder = serverAnswer([builtIn("members"), builtIn("tasks"), app(STAMP), builtIn("activity"), builtIn("chat")], 3);
  const restoreWindow = shortWindow();
  const restore = layOutRail();
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["members", "tasks", `app:${STAMP_ID}`, "activity"]));
    const chat = menuItem(await openMore(), "left-rail-more-chat");
    const at = chat.getBoundingClientRect();
    await pickUp(chat, at.left + 20, at.top + 10);
    await moveTo(20, 10);
    expect(placeOrder()).toEqual(["chat", "members", "tasks", `app:${STAMP_ID}`]);
    await letGo(20, 11);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, {
      places: ["chat", "members", "tasks", `app:${STAMP_ID}`, "activity"], placesVersion: 3,
    }));
    // First on the rail, it is placed before the place now below it.
    expect(announced("Chat dropped before Members.")).toBe(true);
  } finally {
    restore();
    restoreWindow();
  }
});

test("a place dragged out of More and back into the menu, or let go off the rail, changes nothing", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    await pickUp(computers, at.left + 20, at.top + 10);
    await moveTo(20, 90);
    expect(placeOrder()).toContain("computers");
    // Back into the menu: it is in More again, and off the rail.
    await moveTo(200, 100);
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    expect(within(screen.getByTestId("left-rail-more-menu")).getByTestId("left-rail-more-computers")).toBeTruthy();
    await letGo(200, 101);
    // Out again, then off both the rail and the menu.
    const again = menuItem(screen.getByTestId("left-rail-more-menu"), "left-rail-more-computers");
    const box = again.getBoundingClientRect();
    await pickUp(again, box.left + 20, box.top + 10);
    await moveTo(20, 90);
    await moveTo(600, 500);
    await letGo(600, 501);
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    expect(screen.getByTestId("left-rail-more-menu")).toBeTruthy();
  } finally {
    restore();
  }
});

test("a place held on More opens its menu; let go there and it is removed, with Undo", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const stamp = screen.getByTestId("left-rail-app-place");
    await pickUp(stamp, 20, 130);
    await moveTo(20, 220);
    expect(screen.queryByTestId("left-rail-more-menu")).toBeNull();
    // A moment on More opens it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    await screen.findByTestId("left-rail-more-menu");
    await moveTo(200, 100);
    await letGo(200, 101);
    expect(placeOrder()).toEqual(["chat", "activity", "members", "tasks"]);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", "members", "tasks"], placesVersion: 3 }));
    expect(announced("Removed Stamp from your navigation bar")).toBe(true);
    // The menu the drag opened closes with it.
    await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
    const toast = toasts.find((t) => t.title === "Removed Stamp from your navigation bar");
    await waitFor(() => expect(useRailPlacesStore.getState().snapshot?.placesVersion).toBe(4));
    act(() => toast!.actionProps!.onClick());
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]));
  } finally {
    restore();
  }
});

test("let go on More once it has opened, the place is removed too", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-members"), 20, 90);
    await moveTo(20, 220);
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    await screen.findByTestId("left-rail-more-menu");
    await letGo(20, 221);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", `app:${STAMP_ID}`, "tasks"], placesVersion: 3 }));
    expect(toasts.some((t) => t.title === "Removed Members from your navigation bar")).toBe(true);
  } finally {
    restore();
  }
});

test("let go on More before it opens, the place only moves to the rail's last spot", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-members"), 20, 90);
    await moveTo(20, 220);
    await letGo(20, 221);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/servers/${SERVER}/sidebar-order`, { places: ["chat", "activity", `app:${STAMP_ID}`, "tasks", "members"], placesVersion: 3 }));
    expect(toasts.some((t) => t.title.startsWith("Removed"))).toBe(false);
    expect(screen.queryByTestId("left-rail-more-menu")).toBeNull();
  } finally {
    restore();
  }
});

test("Chat held on More is refused: More doesn't open, the hint says why, and it goes back", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-chat"), 20, 10);
    await moveTo(20, 220);
    const hint = () => document.querySelector('[data-slot="drag-refusal-hint"]');
    expect(hint()?.textContent).toBe("Chat and Activity stay on the rail");
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    expect(screen.queryByTestId("left-rail-more-menu")).toBeNull();
    await letGo(20, 221);
    expect(hint()).toBeNull();
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  } finally {
    restore();
  }
});

test("a place let go off the rail and off More's menu changes nothing", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-members"), 20, 90);
    await moveTo(400, 170);
    await letGo(400, 171);
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  } finally {
    restore();
  }
});

test("once a drag has started, letting go never clicks: an App's place dropped where it was doesn't open the App", async () => {
  const restore = layOutRail();
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    renderRail();
    const stamp = screen.getByTestId("left-rail-app-place");
    await pickUp(stamp, 20, 130);
    await moveTo(20, 130);
    fireEvent.pointerUp(document, { ...POINTER, clientX: 20, clientY: 130 });
    // The release's click: the link isn't followed (it would open the App's homepage) and nothing hears it.
    expect(fireEvent.click(stamp, { button: 0 })).toBe(false);
    const tasks = screen.getByTestId("left-rail-tab-tasks");
    fireEvent.click(tasks, { button: 0 });
    expect(screen.getByTestId("location").textContent).toBe("/s/hq");
    expect(open).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    // A press and release with no drag is a click again.
    await settle();
    expect(fireEvent.click(stamp, { button: 0 })).toBe(true);
  } finally {
    restore();
  }
});

// Escape belongs to the drag (drag-and-drop.md): the first press puts the place back and reaches nothing else,
// not even the open More menu, which would take it first.
const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });

test("Escape while a place from the open More menu stands on the rail puts it back and saves nothing; the menu stays open", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    await pickUp(computers, at.left + 20, at.top + 10);
    await moveTo(20, 90);
    expect(placeOrder()).toContain("computers");
    pressEscape();
    await settle();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    expect(announced("Moving Computers cancelled.")).toBe(true);
    // The menu didn't hear it: still open, Computers back in it.
    expect(within(screen.getByTestId("left-rail-more-menu")).getByTestId("left-rail-more-computers")).toBeTruthy();
    // Letting go afterwards is not a drop.
    await letGo(20, 91);
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    // With the drag over, Escape is the menu's again.
    pressEscape();
    await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
  } finally {
    restore();
  }
});

test("Escape while a rail place is held on the More menu it opened cancels the drag: nothing is removed", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    await pickUp(screen.getByTestId("left-rail-tab-members"), 20, 90);
    await moveTo(20, 220);
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    await screen.findByTestId("left-rail-more-menu");
    await moveTo(200, 100);
    pressEscape();
    await settle();
    expect(announced("Moving Members cancelled.")).toBe(true);
    await letGo(200, 101);
    expect(api.patch).not.toHaveBeenCalled();
    expect(toasts.some((t) => t.title.startsWith("Removed"))).toBe(false);
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
    // The menu the drag opened closes with the drag, as on any drop.
    await waitFor(() => expect(screen.queryByTestId("left-rail-more-menu")).toBeNull());
  } finally {
    restore();
  }
});

/** The lifted copy (DragLift) and the frame dnd-kit draws it in. */
function liftFrame() {
  const copy = document.querySelector<HTMLElement>('[data-slot="drag-lift"]')!;
  const frame = copy.parentElement!.parentElement!;
  const moved = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(frame.style.transform);
  const box = { left: parseFloat(frame.style.left), top: parseFloat(frame.style.top), width: parseFloat(frame.style.width), height: parseFloat(frame.style.height) };
  return { copy, frame, box, moved: { x: Number(moved?.[1] ?? 0), y: Number(moved?.[2] ?? 0) } };
}

/** The middle of the lifted copy where it is now (it fills its frame). */
function liftCentre() {
  const { box, moved } = liftFrame();
  return { x: box.left + box.width / 2 + moved.x, y: box.top + box.height / 2 + moved.y };
}

/**
 * dnd-kit's glide on a drop or a cancel (raft-ui DROP_GLIDE), which jsdom can't run: the frame's transform is read
 * back as a matrix, the frame measures where it is drawn, and `animate` is caught. `landing()` is where the copy's
 * middle ends up; `finish()` ends the glide.
 */
function catchGlide() {
  const frameOf = (element: Element) => element.closest('[data-slot="drag-lift-portal"] > div') as HTMLElement | null;
  const style = window.getComputedStyle;
  const computed = vi.spyOn(window, "getComputedStyle").mockImplementation(function (this: Window, element: Element, pseudo?: string | null) {
    const real = style.call(this, element, pseudo);
    if (frameOf(element) !== element) return real;
    const moved = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec((element as HTMLElement).style.transform);
    return new Proxy(real, { get: (target, key) => (key === "transform" && moved ? `matrix(1, 0, 0, 1, ${moved[1]}, ${moved[2]})` : Reflect.get(target, key)) });
  });
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const frame = frameOf(this);
    if (!frame) return rect.call(this);
    const { box, moved } = liftFrame();
    const left = box.left + moved.x;
    const top = box.top + moved.y;
    return { x: left, y: top, left, top, width: box.width, height: box.height, right: left + box.width, bottom: top + box.height, toJSON: () => ({}) } as DOMRect;
  };
  const glides: Array<{ to: string; animation: { onfinish: (() => void) | null } }> = [];
  const animate = vi.fn(function (this: Element, keyframes: Array<{ transform?: string }>) {
    const animation = { onfinish: null as (() => void) | null };
    glides.push({ to: keyframes.at(-1)?.transform ?? "", animation });
    return animation;
  });
  (Element.prototype as unknown as { animate: unknown }).animate = animate;
  return {
    landing: () => {
      const glide = glides.at(-1);
      if (!glide) return null;
      const to = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(glide.to)!;
      const { box } = liftFrame();
      return { x: box.left + Number(to[1]) + box.width / 2, y: box.top + Number(to[2]) + box.height / 2 };
    },
    finish: async () => {
      act(() => glides.at(-1)?.animation.onfinish?.());
      await settle();
    },
    restore: () => {
      computed.mockRestore();
      Element.prototype.getBoundingClientRect = rect;
      delete (Element.prototype as unknown as { animate?: unknown }).animate;
    },
  };
}

const middle = (rect: DOMRect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
const railSlot = (key: string) => screen.getByRole("navigation").querySelector<HTMLElement>(`[data-rail-tab-id="${key}"]`)!;

test("a place dragged out of More is held as a rail tile centred on the pointer, and a cancel glides it back to its row's icon", async () => {
  const restore = layOutRail();
  const glide = catchGlide();
  try {
    renderRail();
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    const icon = middle(computers.firstElementChild!.getBoundingClientRect());
    const slot = railSlot("members").getBoundingClientRect();
    // Picked up away from its icon on a 232px row: the copy is a rail slot's size, on the icon...
    await pickUp(computers, at.left + 60, at.top + 10);
    expect(liftFrame().box).toEqual({ left: icon.x - slot.width / 2, top: icon.y - slot.height / 2, width: slot.width, height: slot.height });
    expect(liftFrame().copy.className.split(/\s+/)).toContain("size-full");
    // ...held centred on the hand. More doesn't change while it is on the rail, and the rail making room pushes
    // More down, but the menu stays where it was opened.
    const rows = moreRows();
    const moreAt = screen.getByTestId("left-rail-more").getBoundingClientRect().top;
    const menuAt = screen.getByTestId("left-rail-more-menu").getBoundingClientRect().top;
    await moveTo(20, 90);
    expect(liftCentre()).toEqual({ x: 20, y: 91 });
    expect(screen.getByTestId("left-rail-more").getBoundingClientRect().top).toBe(moreAt + 40);
    expect(screen.getByTestId("left-rail-more-menu").getBoundingClientRect().top).toBe(menuAt);
    expect(moreRows()).toEqual(rows);
    expect(middle(menuItem(screen.getByTestId("left-rail-more-menu"), "left-rail-more-computers").firstElementChild!.getBoundingClientRect())).toEqual(icon);
    // Esc: it glides back to the icon it came from, as it was before the drag, and ends there, nothing fading.
    pressEscape();
    await settle();
    expect(glide.landing()).toEqual(icon);
    expect(liftFrame().copy.className).not.toMatch(/opacity|fade/);
    await glide.finish();
    expect(document.querySelector('[data-slot="drag-lift"]')).toBeNull();
    // Let go back in the menu: the same glide home.
    const again = menuItem(screen.getByTestId("left-rail-more-menu"), "left-rail-more-computers");
    const againIcon = middle(again.firstElementChild!.getBoundingClientRect());
    await pickUp(again, at.left + 60, at.top + 10);
    await moveTo(20, 90);
    await moveTo(200, 100);
    await letGo(200, 101);
    expect(glide.landing()).toEqual(againIcon);
    await glide.finish();
    expect(api.patch).not.toHaveBeenCalled();
  } finally {
    glide.restore();
    restore();
  }
});

test("on a full rail, a place from More put back with Esc returns to its icon: More didn't change while it was held", async () => {
  // Raft-design's case: an App not on the list, dragged onto a full rail, whose last place makes room.
  const restoreWindow = shortWindow();
  const restore = layOutRail();
  const glide = catchGlide();
  try {
    renderRail();
    await waitFor(() => expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]));
    const menu = await openMore();
    const notes = menu.querySelector<HTMLElement>(`[data-app-client-id="${NOTES_ID}"]`)!;
    const at = notes.getBoundingClientRect();
    const icon = middle(notes.firstElementChild!.getBoundingClientRect());
    const rows = moreRows();
    await pickUp(notes, at.left + 60, at.top + 10);
    await moveTo(20, 90);
    expect(placeOrder()).toEqual(["chat", "activity", `app:${NOTES_ID}`, "members"]);
    // Stamp made room but isn't in More while Notes is held; Notes' row is dimmed where it was.
    expect(moreRows()).toEqual(rows.map((row) => (row === NOTES_ID ? `${row} (origin)` : row)));
    await settle();
    pressEscape();
    await settle();
    expect(glide.landing()).toEqual(icon);
    await glide.finish();
    expect(moreRows()).toEqual(rows);
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`]);
    expect(api.patch).not.toHaveBeenCalled();
  } finally {
    glide.restore();
    restore();
    restoreWindow();
  }
});

test("a place from More let go on the rail glides onto the middle of its rail slot, as a drag from the rail does", async () => {
  const restore = layOutRail();
  const glide = catchGlide();
  try {
    renderRail();
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    const menuBefore = screen.getByTestId("left-rail-more-menu").getBoundingClientRect().top;
    await pickUp(computers, at.left + 60, at.top + 10);
    await moveTo(20, 90);
    await letGo(20, 91);
    expect(placeOrder()).toEqual(["chat", "activity", "computers", "members", `app:${STAMP_ID}`, "tasks"]);
    expect(glide.landing()).toEqual(middle(railSlot("computers").getBoundingClientRect()));
    expect(liftFrame().copy.className).not.toMatch(/opacity|fade/);
    await glide.finish();
    // Let go, the menu is More's again: placed from More, which the added place pushed down 40px (and a row
    // shorter, it stands 10px lower in this layout).
    fireEvent.scroll(window);
    await settle();
    expect(screen.getByTestId("left-rail-more-menu").getBoundingClientRect().top).toBe(menuBefore + 40 + 10);
    // From the rail: the same tile, onto the slot's middle.
    await pickUp(screen.getByTestId("left-rail-tab-members"), 20, 130);
    await moveTo(20, 10);
    await letGo(20, 11);
    expect(glide.landing()).toEqual(middle(railSlot("members").getBoundingClientRect()));
    await glide.finish();
  } finally {
    glide.restore();
    restore();
  }
});

// A finger (raft-ui useDragSensors; a phone's home screen): a still hold opens the place's menu, and only moving on
// from there picks the place up, which closes that menu.
const finger = (x: number, y: number) => {
  const touch = { identifier: 1, clientX: x, clientY: y };
  return { touches: [touch], targetTouches: [touch], changedTouches: [touch] };
};
const holdStill = () => act(() => new Promise((resolve) => setTimeout(resolve, 600)));
const lifted = () => document.querySelector('[data-slot="drag-lift"]') !== null;

test("a finger's still hold on a rail place opens its menu; moving on drags the place and closes the menu", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const members = screen.getByTestId("left-rail-tab-members");
    fireEvent.touchStart(members, finger(20, 90));
    await holdStill();
    await screen.findByTestId("rail-place-menu");
    expect(lifted()).toBe(false);
    fireEvent.touchMove(members, finger(20, 110));
    await settle();
    expect(lifted()).toBe(true);
    await waitFor(() => expect(screen.queryByTestId("rail-place-menu")).toBeNull());
    fireEvent.touchEnd(members, finger(20, 110));
    await settle();
    expect(lifted()).toBe(false);
  } finally {
    restore();
  }
});

test("a finger's hold that doesn't move is only the menu: nothing is dragged", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const members = screen.getByTestId("left-rail-tab-members");
    fireEvent.touchStart(members, finger(20, 90));
    await holdStill();
    await screen.findByTestId("rail-place-menu");
    // A wobble within the drag's 10px isn't a move.
    fireEvent.touchMove(members, finger(22, 94));
    await settle();
    fireEvent.touchEnd(members, finger(22, 94));
    await settle();
    expect(lifted()).toBe(false);
    expect(screen.getByTestId("rail-place-menu")).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
    expect(placeOrder()).toEqual(["chat", "activity", "members", `app:${STAMP_ID}`, "tasks"]);
  } finally {
    restore();
  }
});

test("a finger's hold on a place in More opens its menu too; moving on drags it out, closes that menu, and More stays open", async () => {
  const restore = layOutRail();
  try {
    renderRail();
    const computers = menuItem(await openMore(), "left-rail-more-computers");
    const at = computers.getBoundingClientRect();
    fireEvent.touchStart(computers, finger(at.left + 20, at.top + 10));
    await holdStill();
    await screen.findByTestId("rail-place-menu");
    expect(lifted()).toBe(false);
    fireEvent.touchMove(computers, finger(at.left + 20, at.top + 30));
    await settle();
    expect(lifted()).toBe(true);
    await waitFor(() => expect(screen.queryByTestId("rail-place-menu")).toBeNull());
    expect(screen.getByTestId("left-rail-more-menu")).toBeTruthy();
    fireEvent.touchEnd(computers, finger(at.left + 20, at.top + 30));
    await settle();
    expect(api.patch).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

// The Tasks place's dot (#triage:#757): on while some task conversation the
// person follows has unread replies, by the followed list the board's per-task
// pixel reads (one read cursor: reading it on the board or in Activity clears
// both). A thread that isn't a task conversation, or a task conversation the
// person unfollowed, never lights it.
const TASK_CONVERSATION = "22222222-2222-4222-8222-222222222222";
const PLAIN_THREAD = "33333333-3333-4333-8333-333333333333";

function followedRow(threadChannelId: string, unreadCount: number, task: boolean): FollowedThread {
  return {
    threadChannelId,
    parentMessageId: task ? null : "44444444-4444-4444-8444-444444444444",
    channelId: "55555555-5555-4555-8555-555555555555",
    channelName: "general",
    latestActivitySeq: null,
    replyCount: unreadCount,
    lastReplyAt: null,
    unreadCount,
    // The plain thread is one under a pre-v2 task's host message: task
    // metadata, but a message thread, not a task conversation.
    taskNumber: 7,
    taskStatus: "in_progress",
    taskClaimedByName: null,
    taskId: "66666666-6666-4666-8666-666666666666",
    ...(task ? { conversationKind: "task" as const, taskTitle: "Ship it" } : { conversationKind: "thread" as const }),
  } as unknown as FollowedThread;
}

function tasksPlaceDot(): Element | null {
  return screen.getByTestId("left-rail-tab-tasks").querySelector('[data-slot="app-rail-item-indicator"]');
}

test("a followed task conversation with unread lights the Tasks place's dot; reading it clears the dot", () => {
  api.post.mockResolvedValue({ data: {} });
  useThreadStore.setState({ followedThreads: [] });
  renderRail();
  expect(tasksPlaceDot()).toBeNull();

  act(() => { useThreadStore.setState({ followedThreads: [followedRow(TASK_CONVERSATION, 2, true)] }); });
  expect(tasksPlaceDot()).not.toBeNull();

  // The read cursor the board and Activity both move.
  act(() => { useThreadStore.getState().clearThreadUnread(TASK_CONVERSATION); });
  expect(tasksPlaceDot()).toBeNull();
});

test("unread in a thread that is not a task conversation (even a pre-v2 task's thread) leaves the Tasks dot off", () => {
  useThreadStore.setState({ followedThreads: [followedRow(PLAIN_THREAD, 3, false)] });
  renderRail();
  expect(tasksPlaceDot()).toBeNull();
});

test("unfollowing the task conversation turns the Tasks dot off", async () => {
  api.post.mockResolvedValue({ data: {} });
  useThreadStore.setState({ followedThreads: [followedRow(TASK_CONVERSATION, 1, true)], taskFollowOverrides: {} });
  renderRail();
  expect(tasksPlaceDot()).not.toBeNull();

  await act(async () => { await useThreadStore.getState().unfollowTaskConversation(TASK_CONVERSATION); });
  expect(tasksPlaceDot()).toBeNull();
});
