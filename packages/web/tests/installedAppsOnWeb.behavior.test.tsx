// In a browser (no built-in browser) with the page tab module registered (workspace_tabs_v0 on), a link to an App
// installed on this Server still leaves Raft for a new browser tab, never a web page tab (#proj-workspace:#479, InNOut
// W3): the page module reads the installed Apps' origins there too (WebLinkRouter reads them in Raft Desktop only),
// again on a Server switch, and placeOpen sends such a link `elsewhere` (today's opener), as it does any web page's
// link in a browser (#proj-workspace:#499).
// A failed read is tried again after a short, growing wait (InNOut's recheck: a blocked read was never retried, so App
// links kept opening as web tabs until the window regained focus).
// Needs a DOM: run with RAFT_WEB_TEST_DOM=1.
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: api }));

import { followInstalledAppsOnWeb, INSTALLED_APPS_RETRY_MS, loadInstalledApps, resetInstalledApps, useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { placePageOpen } from "../src/features/webPreview/pageTabState";
import { useServerStore } from "../src/store/serverStore";

const SERVER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const setServer = (id: string) => useServerStore.setState({ current: { id, name: id, slug: id, avatarUrl: null, role: "member" }, servers: [] } as never);

let stop: (() => void) | null = null;

beforeEach(() => {
  resetInstalledApps();
  api.get.mockImplementation(async (path: string) => {
    expect(path).toBe("/integrations/app-origins");
    const serverId = useServerStore.getState().current?.id;
    return { data: { origins: serverId === SERVER ? ["https://example.com"] : ["https://other.example"] } };
  });
  setServer(SERVER);
});

afterEach(() => {
  stop?.();
  stop = null;
  api.get.mockReset();
  resetInstalledApps();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("reads the installed Apps' origins for the current Server, and again on a Server switch", async () => {
  stop = followInstalledAppsOnWeb();
  await vi.waitFor(() => expect(useInstalledAppsStore.getState().origins).toEqual(["https://example.com"]));
  expect(followInstalledAppsOnWeb()).toBe(stop);

  setServer(OTHER);
  await vi.waitFor(() => expect(useInstalledAppsStore.getState().origins).toEqual(["https://other.example"]));
  expect(api.get).toHaveBeenCalledTimes(2);
});

test("an installed App's link opens elsewhere (a new browser tab), and so does a web page's (#proj-workspace:#499)", async () => {
  stop = followInstalledAppsOnWeb();
  await vi.waitFor(() => expect(useInstalledAppsStore.getState().origins).toEqual(["https://example.com"]));

  expect(placePageOpen({ kind: "page", url: "https://example.com/wiki" }, { from: "conversation" })).toEqual({ at: "elsewhere" });
  expect(placePageOpen({ kind: "page", url: "https://news.example.org/today" }, { from: "conversation" })).toEqual({ at: "elsewhere" });
});

test("a failed read is tried again after a short wait, and the origins arrive", async () => {
  vi.useFakeTimers();
  api.get.mockRejectedValueOnce(new Error("blocked")).mockRejectedValueOnce(new Error("blocked"));
  await loadInstalledApps(SERVER);
  expect(useInstalledAppsStore.getState().origins).toEqual([]);
  expect(api.get).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(INSTALLED_APPS_RETRY_MS[0]!);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(useInstalledAppsStore.getState().origins).toEqual([]);

  await vi.advanceTimersByTimeAsync(INSTALLED_APPS_RETRY_MS[1]!);
  expect(api.get).toHaveBeenCalledTimes(3);
  expect(useInstalledAppsStore.getState().origins).toEqual(["https://example.com"]);
  expect(placePageOpen({ kind: "page", url: "https://example.com/wiki" }, { from: "conversation" })).toEqual({ at: "elsewhere" });

  // Read once it succeeded: nothing more is scheduled.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.get).toHaveBeenCalledTimes(3);
});

test("retries stop after the last wait, and a later failure (a focus) starts them over", async () => {
  vi.useFakeTimers();
  api.get.mockRejectedValue(new Error("down"));
  await loadInstalledApps(SERVER);
  for (const wait of INSTALLED_APPS_RETRY_MS) await vi.advanceTimersByTimeAsync(wait);
  expect(api.get).toHaveBeenCalledTimes(1 + INSTALLED_APPS_RETRY_MS.length);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(api.get).toHaveBeenCalledTimes(1 + INSTALLED_APPS_RETRY_MS.length);

  await loadInstalledApps(SERVER);
  await vi.advanceTimersByTimeAsync(INSTALLED_APPS_RETRY_MS[0]!);
  expect(api.get).toHaveBeenCalledTimes(3 + INSTALLED_APPS_RETRY_MS.length);
});

test("a retry for a Server switched away from is dropped", async () => {
  vi.useFakeTimers();
  api.get.mockRejectedValueOnce(new Error("blocked"));
  await loadInstalledApps(SERVER);
  setServer(OTHER);
  await loadInstalledApps(OTHER);
  expect(useInstalledAppsStore.getState().origins).toEqual(["https://other.example"]);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(useInstalledAppsStore.getState()).toMatchObject({ serverId: OTHER, origins: ["https://other.example"] });
});
