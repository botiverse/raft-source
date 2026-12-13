// Built-in browser New Tab page (#proj-workspace:#445): Recent row + rail-first Apps grid,
// excluding open & pinned tabs, in-place App navigation, removal & keyboard roving focus.
import "../../../../tests/helpers/domSetup";
import "../../../../tests/helpers/installResizeObserver";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  DesktopWebPreviewRecentBridge,
  DesktopWebPreviewRecentPage,
  DesktopWebPreviewRecentUpdate,
  DesktopWebPreviewTabIntent,
  DesktopWebPreviewTabList,
  DesktopWebPreviewTabsBridge,
  RailPlace,
  RailPlaceApp,
} from "@botiverse/raft-shared";

import { BrowserPanel } from "../BrowserPanel";
import { mirrorBrowserRecent, resetBrowserRecentForTests, useBrowserRecentStore } from "../browserRecentStore";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../browserTabsStore";
import { resetInstalledApps, useInstalledAppsStore } from "../installedApps";
import { railFirstOrder } from "../newTabData";
import { resetRailPlacesForTests, useRailPlacesStore } from "../../../store/railPlacesStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

const SERVER_A = "11111111-1111-4111-8111-111111111111";
const SERVER_B = "22222222-2222-4222-8222-222222222222";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const app = (id: string, name: string, host: string, iconUrl: string | null = null): RailPlaceApp => ({
  clientId: id,
  name,
  iconUrl,
  monochromeIconUrl: null,
  homepageUrl: `https://${host}/`,
});

const NOTES = app("00000000-0000-4000-8000-000000000001", "Notes", "notes.example.test", PNG);
const BOARD = app("00000000-0000-4000-8000-000000000002", "Board", "board.example.test", PNG);
const ALPHA = app("00000000-0000-4000-8000-000000000003", "Alpha", "alpha.example.test", null);
const VAULT = app("00000000-0000-4000-8000-000000000004", "Vault", "vault.example.test", PNG);

function makeBridge(initialList: DesktopWebPreviewTabList, initialRecent: Record<string, DesktopWebPreviewRecentPage[]> = {}) {
  const intents: DesktopWebPreviewTabIntent[] = [];
  const removed: { serverId: string; url: string }[] = [];
  const recentListeners = new Set<(update: DesktopWebPreviewRecentUpdate) => void>();
  const recentByServer: Record<string, DesktopWebPreviewRecentPage[]> = { ...initialRecent };

  const recent: DesktopWebPreviewRecentBridge = {
    get: async (serverId) => [...(recentByServer[serverId] ?? [])],
    remove: async (serverId, url) => {
      removed.push({ serverId, url });
      const next = (recentByServer[serverId] ?? []).filter((p) => p.url !== url);
      recentByServer[serverId] = next;
      for (const listener of recentListeners) listener({ serverId, pages: [...next] });
      return [...next];
    },
    onChange: (handler) => {
      recentListeners.add(handler);
      return () => { recentListeners.delete(handler); };
    },
  };

  const bridge: DesktopWebPreviewTabsBridge = {
    open: () => {},
    activate: () => {},
    close: () => {},
    closeAll: () => {},
    back: () => {},
    forward: () => {},
    reload: () => {},
    setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: {
      get: async () => initialList,
      dispatch: async (intent) => {
        intents.push(intent);
        return initialList;
      },
      present: () => {},
      onChange: () => () => {},
      pins: true,
      recent,
    },
  };

  return { bridge, intents, removed, recentListeners, recentByServer };
}

function setServer(id: string | null) {
  useServerStore.setState({ current: id ? ({ id, name: id, slug: id } as never) : null });
}

function seedApps(serverId: string, placeableApps: RailPlaceApp[], railApps: RailPlaceApp[]) {
  const places: RailPlace[] = [
    { kind: "built_in", key: "chat" },
    ...railApps.map((each): RailPlace => ({ kind: "app", key: `app:${each.clientId}`, app: each })),
  ];
  useRailPlacesStore.setState({
    snapshot: { serverId, places, placesVersion: 1, placeableApps, loadedAt: Date.now(), mobile: null },
  });
  useInstalledAppsStore.setState({
    serverId,
    origins: placeableApps.map((each) => new URL(each.homepageUrl).origin),
    icons: Object.fromEntries(placeableApps.filter((e) => e.iconUrl).map((e) => [new URL(e.homepageUrl).origin, e.iconUrl!])),
  });
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  setServer(SERVER_A);
  resetRailPlacesForTests();
  resetInstalledApps();
  resetBrowserRecentForTests();
  mirrorBrowserTabsList(null, null);
  useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null, addressFocus: {}, find: {} });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mirrorBrowserTabsList(null, null);
  resetBrowserRecentForTests();
  resetRailPlacesForTests();
  resetInstalledApps();
  setServer(null);
});

describe("NewTabPage (#proj-workspace:#445)", () => {
  test("railFirstOrder puts rail Apps first in rail order, then remaining Apps alphabetically", () => {
    const places: RailPlace[] = [
      { kind: "built_in", key: "chat" },
      { kind: "app", key: `app:${VAULT.clientId}`, app: VAULT },
      { kind: "app", key: `app:${NOTES.clientId}`, app: NOTES },
    ];
    const ordered = railFirstOrder([BOARD, VAULT, ALPHA, NOTES], places);
    expect(ordered.map((a) => a.name)).toEqual(["Vault", "Notes", "Alpha", "Board"]);
  });

  test("renders Recent (excluding open & pinned tabs) and rail-first Apps, and navigates in place with app origin when installed", async () => {
    const list: DesktopWebPreviewTabList = {
      revision: 1,
      pinned: {
        activeId: "p1",
        open: true,
        tabs: [{ id: "p1", url: "https://pinned.example.test/home#top", title: "Pinned", loading: false }],
      },
      browsers: [{
        owner: "c1",
        activeId: "t2",
        tabs: [
          { id: "t1", url: "https://notes.example.test/open", title: "Open Note", loading: false },
          { id: "t2", url: null, title: "", loading: false },
        ],
      }],
    };
    const pages: DesktopWebPreviewRecentPage[] = [
      { url: "https://notes.example.test/open", title: "Open Note", appOrigin: "https://notes.example.test", at: 500 },
      { url: "https://pinned.example.test/home", title: "Pinned", at: 450 },
      { url: "https://board.example.test/q3", title: "Q3 Roadmap", appOrigin: "https://board.example.test", at: 400 },
      { url: "https://removed-app.example.test/old", title: "Removed App Doc", appOrigin: "https://removed-app.example.test", at: 350 },
      { url: "https://code.example.org/pr/1", title: "PR #1", favicon: PNG, at: 300 },
    ];
    const { bridge, intents } = makeBridge(list, { [SERVER_A]: pages });
    seedApps(SERVER_A, [BOARD, ALPHA, NOTES], [NOTES]);
    mirrorBrowserTabsList(bridge.list!, "u1");
    mirrorBrowserRecent(bridge.list!.recent!, "u1", SERVER_A);

    render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={bridge} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );

    await waitFor(() => expect(screen.getAllByTestId("newtab-recent")).toHaveLength(3));
    expect(screen.getAllByTestId("newtab-recent").map((el) => el.getAttribute("data-url"))).toEqual([
      "https://board.example.test/q3",
      "https://removed-app.example.test/old",
      "https://code.example.org/pr/1",
    ]);
    expect(screen.getAllByTestId("newtab-app").map((el) => el.getAttribute("data-app-name"))).toEqual([
      "Notes",
      "Alpha",
      "Board",
    ]);

    // Installed App recent page shows live App name; uninstalled App falls back to host and omits `app`.
    expect(screen.getByText("Q3 Roadmap").parentElement?.textContent).toContain("Board");
    expect(screen.getByText("Removed App Doc").parentElement?.textContent).toContain("removed-app.example.test");

    fireEvent.click(screen.getByText("Q3 Roadmap"));
    fireEvent.click(screen.getByText("Removed App Doc"));
    fireEvent.click(screen.getByText("Alpha"));

    expect(intents).toEqual([
      { type: "navigate", owner: "c1", tabId: "t2", url: "https://board.example.test/q3", app: { origin: "https://board.example.test" } },
      { type: "navigate", owner: "c1", tabId: "t2", url: "https://removed-app.example.test/old" },
      { type: "navigate", owner: "c1", tabId: "t2", url: "https://alpha.example.test/", app: { origin: "https://alpha.example.test" } },
    ]);
  });

  test("removes recent item via × click and Delete key while preserving focus in place", async () => {
    const list: DesktopWebPreviewTabList = {
      revision: 1,
      browsers: [{ owner: "c1", activeId: "t1", tabs: [{ id: "t1", url: null, title: "", loading: false }] }],
    };
    const pages: DesktopWebPreviewRecentPage[] = [
      { url: "https://one.test/", title: "One", at: 300 },
      { url: "https://two.test/", title: "Two", at: 200 },
      { url: "https://three.test/", title: "Three", at: 100 },
    ];
    const { bridge, removed } = makeBridge(list, { [SERVER_A]: pages });
    mirrorBrowserTabsList(bridge.list!, "u1");
    mirrorBrowserRecent(bridge.list!.recent!, "u1", SERVER_A);

    render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={bridge} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );

    await waitFor(() => expect(screen.getAllByTestId("newtab-recent")).toHaveLength(3));

    // ArrowRight to second item, then press Delete -> removes "Two" and keeps focus on the item that slides into slot 2 ("Three").
    const row = screen.getByTestId("newtab-recent-row");
    const items = screen.getAllByTestId("newtab-recent");
    items[0]!.focus();
    fireEvent.keyDown(row, { key: "ArrowRight" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(row, { key: "Delete" });

    await waitFor(() => expect(screen.getAllByTestId("newtab-recent")).toHaveLength(2));
    expect(removed).toEqual([{ serverId: SERVER_A, url: "https://two.test/" }]);
    await waitFor(() => expect(document.activeElement?.getAttribute("data-url")).toBe("https://three.test/"));

    // Click × on first item -> removes "One" without triggering navigation.
    fireEvent.click(screen.getAllByTestId("newtab-recent-remove")[0]!);
    await waitFor(() => expect(screen.getAllByTestId("newtab-recent")).toHaveLength(1));
    expect(removed).toHaveLength(2);
  });

  test("ArrowDown in single-row Recent does not preventDefault, and deleting the last recent item moves focus to the first App tile", async () => {
    const list: DesktopWebPreviewTabList = {
      revision: 1,
      browsers: [{ owner: "c1", activeId: "t1", tabs: [{ id: "t1", url: null, title: "", loading: false }] }],
    };
    const pages: DesktopWebPreviewRecentPage[] = [
      { url: "https://only.test/", title: "Only", at: 300 },
    ];
    const { bridge } = makeBridge(list, { [SERVER_A]: pages });
    seedApps(SERVER_A, [ALPHA], []);
    mirrorBrowserTabsList(bridge.list!, "u1");
    mirrorBrowserRecent(bridge.list!.recent!, "u1", SERVER_A);

    render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={bridge} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("newtab-recent")).toBeTruthy());
    const row = screen.getByTestId("newtab-recent-row");
    const only = screen.getByTestId("newtab-recent");
    only.focus();

    const arrowDown = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    row.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(false);

    fireEvent.keyDown(row, { key: "Backspace" });
    await waitFor(() => expect(screen.queryByTestId("newtab-recent")).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute("data-app-name")).toBe("Alpha"));
  });

  test("falls back to EmptyState when both Recent and Apps are empty, and clears on server switch / sign-out", async () => {
    const list: DesktopWebPreviewTabList = {
      revision: 1,
      browsers: [{ owner: "c1", activeId: "t1", tabs: [{ id: "t1", url: null, title: "", loading: false }] }],
    };
    const { bridge } = makeBridge(list, {
      [SERVER_A]: [{ url: "https://only-a.test/", title: "Only A", at: 100 }],
      [SERVER_B]: [],
    });
    mirrorBrowserTabsList(bridge.list!, "u1");
    mirrorBrowserRecent(bridge.list!.recent!, "u1", SERVER_A);

    render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={bridge} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("newtab-recent")).toBeTruthy());

    // Switch to SERVER_B (no recent, no apps) -> falls back to blank EmptyState.
    act(() => {
      setServer(SERVER_B);
      mirrorBrowserRecent(bridge.list!.recent!, "u1", SERVER_B);
    });
    await waitFor(() => expect(screen.getByTestId("web-preview-empty-tab")).toBeTruthy());

    // Sign out clears store immediately.
    act(() => {
      mirrorBrowserRecent(bridge.list!.recent!, null, SERVER_A);
    });
    expect(useBrowserRecentStore.getState().pages).toEqual([]);
  });

  test("BrowserPanel keeps mount focus in the address bar on a new tab and focuses the panel on a loaded page (#445 follow-up)", async () => {
    const newTabList: DesktopWebPreviewTabList = {
      revision: 1,
      browsers: [{ owner: "c1", activeId: "t1", tabs: [{ id: "t1", url: null, title: "", loading: false }] }],
    };
    const { bridge: b1 } = makeBridge(newTabList, { [SERVER_A]: [] });
    mirrorBrowserTabsList(b1.list!, "u1");
    mirrorBrowserRecent(b1.list!.recent!, "u1", SERVER_A);

    const view1 = render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={b1} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );
    const addressBar = await screen.findByTestId("web-preview-address-bar");
    const addressInput = addressBar.querySelector("input");
    expect(addressInput).toBeTruthy();
    expect(document.activeElement).toBe(addressInput);
    const panel = screen.getByTestId("web-preview");
    expect(panel.className).toContain("keyboard:focus-visible:after:ring-2");
    expect(panel.className).not.toContain("-outline-offset-2");
    view1.unmount();

    mirrorBrowserTabsList(null, null);
    useBrowserTabsStore.setState({ browsers: {}, pinnedOnly: null, addressFocus: {}, find: {} });

    const loadedList: DesktopWebPreviewTabList = {
      revision: 2,
      browsers: [{ owner: "c1", activeId: "t1", tabs: [{ id: "t1", url: "https://example.com/", title: "Example", loading: false }] }],
    };
    const { bridge: b2 } = makeBridge(loadedList, { [SERVER_A]: [] });
    mirrorBrowserTabsList(b2.list!, "u1");
    render(
      <TestIntlProvider locale="en">
        <BrowserPanel bridge={b2} conversationId="c1" covering={false} artifactBehind={false} />
      </TestIntlProvider>,
    );
    const loadedPanel = await screen.findByTestId("web-preview");
    await waitFor(() => expect(document.activeElement).toBe(loadedPanel));
  });
});
