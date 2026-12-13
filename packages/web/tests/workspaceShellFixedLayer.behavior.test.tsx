/**
 * The workspace tabs shell's `fixed` tabs and the one limit (#proj-workspace:#479, PR 3; raft-design
 * tabs-and-panes.md "Moving never reloads"; workspace/tabModule.ts TabBackground, useBackground), with the real page
 * module on the web (a web page tab's frame is an iframe in FrameHostLayer; opened here as a tab by an overridden
 * placeOpen, as the web itself no longer opens one, #proj-workspace:#499):
 * - nine hidden page tabs: FrameHost unloads the one seen longest ago, never the one shown; the shell counts nothing;
 * - a tab whose module keeps it (keepLoaded: its first load on the way) is never unloaded while hidden, and is
 *   eligible again the moment keepLoaded turns false (its frame entry's FrameHost `busy` follows it, live);
 * - an unloaded tab shown again reloads its frame (kept meanwhile) without its Provider or Content mounting again;
 * - PR 2: splitting, maximizing and moving a fixed tab only move its slot: its FrameHost entry is never registered
 *   again, the same iframe stays, its Provider mounts once; a pane hidden by another's maximize counts as hidden;
 * - PR 4: a merged column's fixed tab chosen in the pane it is merged into, and its column coming back, only move
 *   its slot too (no FrameHost entry registered again, the same iframe, one Provider mount);
 * - flag off: no shell, no frame entries, opens go to today's opener.
 *
 * jsdom does no layout: a FrameSlot reports a box (mockRects) while it is in the document and in no `hidden` element
 * (a background tab's body is `hidden`), as a browser's layout would.
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/workspace/shell/moduleList", () => ({}));

import "../src/features/webPreview/pageTabModule";
import { resetInstalledApps } from "../src/features/webPreview/installedApps";
import { FrameHostLayer, FrameHostProvider, getActiveFrameHostController } from "../src/components/layout/frameHost";
import type { FrameHostController } from "../src/components/layout/frameHost";
import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import type { OpenOptions } from "../src/workspace/openObject";
import { registerTabModule, tabModuleFor } from "../src/workspace/tabModule";
import type { TabBackground, TabModule, TabProviderProps, TabState } from "../src/workspace/tabModule";
import type { TabId } from "../src/workspace/tabId";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import {
  frontWorkspaceTab,
  moveWorkspaceTabToNeighbour,
  placeOf,
  resetWorkspaceTabsForTests,
  setWorkspacePaneMaximized,
  splitWorkspaceTab,
  useWorkspaceTabsStore,
} from "../src/workspace/shell/tabsStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { resetSqueezeForTests } from "../src/workspace/shell/squeeze";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const FROM_CONVERSATION: OpenOptions = { from: "conversation" };
const URLS = Array.from({ length: 10 }, (_, index) => `https://example.com/p${index}`);

const realPage = tabModuleFor("page")!;
const RealProvider = realPage.Provider!;
const realBackground = realPage.useBackground!;

const providerMounts = new Map<TabId, number>();
/** Each tab's latest `keepLoaded`, as the page module answered it. */
const keepLoaded = new Map<TabId, boolean | undefined>();

/** The real page Provider, counting its mounts. Module-level, so its identity never changes. */
function CountingProvider({ tab, children }: TabProviderProps<"page">) {
  useEffect(() => {
    providerMounts.set(tab.tabId, (providerMounts.get(tab.tabId) ?? 0) + 1);
  }, [tab.tabId]);
  return <RealProvider tab={tab}>{children}</RealProvider>;
}

/** The real page module's answer, noted. */
function useRecordedBackground(tab: TabState<"page">): TabBackground | null {
  const background = realBackground(tab);
  keepLoaded.set(tab.tabId, background?.layer === "fixed" ? background.keepLoaded : undefined);
  return background;
}

// In a browser no page opens as a tab any more (#proj-workspace:#499): here a web page tab is opened anyway (placeOpen:
// the shell's rules), only as the frame these tests move around; its parts are the real module's.
const observedPage: TabModule<"page"> = { ...realPage, placeOpen: () => null, Provider: CountingProvider, useBackground: useRecordedBackground };
const legacyPage = vi.fn(() => true);
const cleanups: Array<() => void> = [];

const realRect = HTMLElement.prototype.getBoundingClientRect;

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

/** The layer fills the row; a slot has the pane body's box while it is laid out (in the document, in no hidden element). */
function mockRects() {
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
    if (this.hasAttribute("data-frame-host-layer")) return rect(0, 0, 1200, 800);
    // A merged column of the shell (PR 4) is laid out but unseen in a browser (`visibility: hidden`): no box here either.
    if (this.hasAttribute("data-frame-slot")) return this.isConnected && !this.closest("[hidden], [data-workspace-merged]") ? rect(600, 40, 480, 700) : rect(0, 0, 0, 0);
    return realRect.call(this);
  };
}

beforeEach(() => {
  localStorage.clear();
  providerMounts.clear();
  keepLoaded.clear();
  legacyPage.mockClear();
  mockRects();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  cleanups.push(registerTabModule("page", observedPage));
  cleanups.push(registerLegacyOpener("page", legacyPage as never));
});

afterEach(() => {
  cleanup();
  while (cleanups.length > 0) cleanups.pop()?.();
  registerTabModule("page", realPage);
  HTMLElement.prototype.getBoundingClientRect = realRect;
  // The page module reads the installed Apps on a server switch (followInstalledAppsOnWeb): no retry runs on.
  resetInstalledApps();
  useRowPlanStore.setState(useRowPlanStore.getInitialState(), true);
  resetSqueezeForTests();
  resetWorkspaceTabsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

/** As MainLayout's row: the frame host around the shell, its layer the row's last child. */
function renderShell() {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <FrameHostProvider>
          <div className="thread-layout-container relative" data-testid="thread-layout-container">
            <WorkspaceShellEntry />
            <FrameHostLayer />
          </div>
        </FrameHostProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function renderShellOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  renderShell();
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe("channel:ch-1"));
}

function controller(): FrameHostController {
  const found = getActiveFrameHostController();
  if (!found) throw new Error("no frame host");
  return found;
}

function tabIdOf(url: string): TabId {
  const tab = Object.values(useWorkspaceTabsStore.getState().tabs).find((each) => each.ref.kind === "page" && each.ref.url === url);
  if (!tab) throw new Error(`no tab for ${url}`);
  return tab.tabId;
}

/** The page's FrameSlot, in its tab's body (Content's; the frame itself is in the layer). */
function slotOf(url: string): HTMLElement | null {
  return document.querySelector(`[data-workspace-tab-body="${tabIdOf(url)}"]`)?.querySelector<HTMLElement>("[data-frame-slot]") ?? null;
}

function hostedIdOf(url: string): string {
  const id = slotOf(url)?.getAttribute("data-frame-slot");
  if (!id) throw new Error(`no slot for ${url}`);
  return id;
}

/** The page's iframe in FrameHostLayer, or null once FrameHost unloaded it. */
function frameOf(url: string): HTMLIFrameElement | null {
  const id = hostedIdOf(url);
  const entry = [...document.querySelectorAll<HTMLElement>("[data-frame-host-entry]")].find((each) => each.getAttribute("data-frame-host-entry") === id);
  return entry?.querySelector("iframe") ?? null;
}

function isLoaded(url: string): boolean {
  return controller().hasEntry(hostedIdOf(url)) && frameOf(url) !== null;
}

/** Lets FrameHost's scheduled eviction (a microtask) run, and React render what it changed. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** The slots report their boxes again (a resize), as the layer's row observer does after a tab switch. */
async function relayout() {
  act(() => {
    window.dispatchEvent(new window.Event("resize"));
  });
  await settle();
}

/** Opens a web page tab (it comes to the front), lays it out, and ends its first load unless `load` is false. */
async function openPage(url: string, { load = true }: { load?: boolean } = {}) {
  act(() => {
    expect(openObject({ kind: "page", url }, FROM_CONVERSATION)).toBe(true);
  });
  await waitFor(() => expect(slotOf(url)).not.toBeNull());
  await relayout();
  await waitFor(() => expect(frameOf(url)).not.toBeNull());
  if (load) fireEvent.load(frameOf(url)!);
  await relayout();
}

it("nine hidden page tabs: FrameHost unloads the one seen longest ago, never the shown one; Provider and Content stay", async () => {
  await renderShellOn();
  for (const [index, url] of URLS.entries()) {
    await openPage(url);
    // Up to eight hidden (and the shown one): nothing unloaded.
    if (index === 8) for (const each of URLS.slice(0, 9)) expect(isLoaded(each)).toBe(true);
  }
  expect(controller().getVisibility(hostedIdOf(URLS[9])).slotVisible).toBe(true);
  expect(isLoaded(URLS[0])).toBe(false);
  for (const url of URLS.slice(1)) expect(isLoaded(url)).toBe(true);
  expect(document.querySelectorAll("[data-frame-host-entry]")).toHaveLength(9);
  // Only its frame went: the tab, its Provider and its Content (the slot) are as they were.
  expect(Object.keys(useWorkspaceTabsStore.getState().tabs)).toHaveLength(10);
  expect(slotOf(URLS[0])).not.toBeNull();
  for (const url of URLS) expect(providerMounts.get(tabIdOf(url))).toBe(1);
});

it("keepLoaded: a page on its first load is never unloaded while hidden, and is eligible the moment it turns false", async () => {
  await renderShellOn();
  await openPage(URLS[0], { load: false });
  const first = tabIdOf(URLS[0]);
  const firstId = hostedIdOf(URLS[0]);
  expect(keepLoaded.get(first)).toBe(true);
  expect(controller().getEntrySnapshot(firstId)?.busy).toBe(true);
  for (const url of URLS.slice(1)) await openPage(url);

  // Nine hidden, but the kept one doesn't count: nothing unloaded.
  expect(controller().getVisibility(firstId).slotVisible).toBe(false);
  for (const url of URLS) expect(isLoaded(url)).toBe(true);
  expect(keepLoaded.get(first)).toBe(true);
  expect(controller().getEntrySnapshot(firstId)?.busy).toBe(true);

  // Its first load ends while it is hidden: keepLoaded false, and its entry's busy with it, at once...
  fireEvent.load(frameOf(URLS[0])!);
  expect(keepLoaded.get(first)).toBe(false);
  expect(controller().getEntrySnapshot(firstId)?.busy).toBe(false);
  // ...and FrameHost checks its limit then: nine hidden that count, so the one seen longest ago goes.
  await settle();
  expect(isLoaded(URLS[0])).toBe(false);
  for (const url of URLS.slice(1)) expect(isLoaded(url)).toBe(true);
  expect(providerMounts.get(first)).toBe(1);
});

it("an unloaded tab shown again reloads its frame, kept meanwhile, without its Provider or Content mounting again", async () => {
  await renderShellOn();
  for (const url of URLS.slice(0, 9)) await openPage(url);
  const before = frameOf(URLS[0]);
  expect(before).not.toBeNull();
  await openPage(URLS[9]);
  expect(isLoaded(URLS[0])).toBe(false);
  const first = tabIdOf(URLS[0]);
  const slot = slotOf(URLS[0]);

  act(() => frontWorkspaceTab(first));
  await relayout();
  await waitFor(() => expect(frameOf(URLS[0])).not.toBeNull());
  // A fresh frame, loading (the page's wait: kept until its first load ends), in the same Content and Provider.
  expect(frameOf(URLS[0])).not.toBe(before);
  expect(controller().getVisibility(hostedIdOf(URLS[0])).slotVisible).toBe(true);
  expect(keepLoaded.get(first)).toBe(true);
  expect(controller().getEntrySnapshot(hostedIdOf(URLS[0]))?.busy).toBe(true);
  expect(slotOf(URLS[0])).toBe(slot);
  expect(providerMounts.get(first)).toBe(1);
  // The tab it replaced in front is hidden now: nine hidden that count again, so the next seen longest ago goes.
  expect(isLoaded(URLS[1])).toBe(false);
  expect(isLoaded(URLS[9])).toBe(true);
});

it("splitting, maximizing and moving a fixed tab only move its slot: no FrameHost entry registered again, the same iframe, one Provider mount", async () => {
  await renderShellOn();
  await openPage(URLS[0]);
  await openPage(URLS[1]);
  const moved = tabIdOf(URLS[1]);
  const stays = tabIdOf(URLS[0]);
  const frame = frameOf(URLS[1]);
  const slot = slotOf(URLS[1]);
  const id = hostedIdOf(URLS[1]);
  const registered = vi.spyOn(controller(), "registerEntry");
  const paneOf = (tabId: TabId) => placeOf(useWorkspaceTabsStore.getState(), tabId)!.pane.id;

  act(() => {
    splitWorkspaceTab(moved, "right");
  });
  await relayout();
  expect(document.querySelectorAll("[data-workspace-shell]")).toHaveLength(2);
  // Maximizing the other pane hides this one: its frame is kept, counted hidden.
  act(() => setWorkspacePaneMaximized("channel:ch-1", paneOf(stays)));
  await relayout();
  expect(controller().getVisibility(id).slotVisible).toBe(false);
  expect(controller().hasEntry(id)).toBe(true);
  act(() => setWorkspacePaneMaximized("channel:ch-1", null));
  act(() => setWorkspacePaneMaximized("channel:ch-1", paneOf(moved)));
  await relayout();
  expect(controller().getVisibility(id).slotVisible).toBe(true);
  act(() => setWorkspacePaneMaximized("channel:ch-1", null));
  act(() => {
    moveWorkspaceTabToNeighbour(moved, "left");
  });
  await relayout();

  expect(registered).not.toHaveBeenCalled();
  expect(hostedIdOf(URLS[1])).toBe(id);
  expect(frameOf(URLS[1])).toBe(frame);
  expect(slotOf(URLS[1])).toBe(slot);
  expect(providerMounts.get(moved)).toBe(1);
  expect(providerMounts.get(stays)).toBe(1);
  registered.mockRestore();
});

it("a merged column's fixed tab chosen where it is merged, and its column coming back, only move its slot: no FrameHost entry registered again, the same iframe, one Provider mount", async () => {
  await renderShellOn();
  await openPage(URLS[0]);
  await openPage(URLS[1]);
  const merged = tabIdOf(URLS[1]);
  const host = tabIdOf(URLS[0]);
  act(() => {
    splitWorkspaceTab(merged, "right");
  });
  await relayout();
  const frame = frameOf(URLS[1]);
  const slot = slotOf(URLS[1]);
  const id = hostedIdOf(URLS[1]);
  const registered = vi.spyOn(controller(), "registerEntry");
  const paneOf = (tabId: TabId) => document.querySelector<HTMLElement>(`[data-workspace-pane="${placeOf(useWorkspaceTabsStore.getState(), tabId)!.pane.id}"]`)!;
  const unit = (key: string) => ({ key, regions: [key], saved: 400, contentMin: 320 });
  const plan = (groups: number[][]) => ({ fold: false, units: [unit("conversation"), unit("workspace-shell"), unit("workspace-shell-2")], groups, widths: groups.map(() => 160), expanded: null, expandedUnit: null, rebalance: null }) as never;

  // Merged, the host's pane the one used last (so it shows its own tab): its column hidden, the frame kept, counted hidden.
  act(() => {
    fireEvent.pointerDown(document.getElementById(`workspace-tab-${host}`)!);
  });
  act(() => useRowPlanStore.setState({ plan: plan([[0], [1, 2]]) }));
  await relayout();
  expect(controller().getVisibility(id).slotVisible).toBe(false);
  // Chosen in the host pane: its slot (in its body) moves there and shows.
  const mergedTab = paneOf(host).querySelector<HTMLElement>(`[data-slot=tab][data-merged][data-tab-value="${merged}"]`)!;
  act(() => {
    fireEvent.click(mergedTab.querySelector("[role=tab]")!);
  });
  await relayout();
  expect(paneOf(host).contains(slotOf(URLS[1]))).toBe(true);
  expect(controller().getVisibility(id).slotVisible).toBe(true);
  // Wider again: back in its own column.
  act(() => useRowPlanStore.setState({ plan: plan([[0], [1], [2]]) }));
  await relayout();
  expect(paneOf(merged).contains(slotOf(URLS[1]))).toBe(true);
  expect(controller().getVisibility(id).slotVisible).toBe(true);

  expect(registered).not.toHaveBeenCalled();
  expect(hostedIdOf(URLS[1])).toBe(id);
  expect(frameOf(URLS[1])).toBe(frame);
  expect(slotOf(URLS[1])).toBe(slot);
  expect(providerMounts.get(merged)).toBe(1);
  expect(providerMounts.get(host)).toBe(1);
  registered.mockRestore();
});

it("flag off: no shell, no frame entries, and a page opens with today's opener", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  renderShell();
  act(() => {
    openObject({ kind: "page", url: URLS[0] }, FROM_CONVERSATION);
  });
  expect(legacyPage).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-workspace-shell]")).toBeNull();
  expect(controller().getEntryIds()).toEqual([]);
  expect(document.querySelector("iframe")).toBeNull();
  expect(useWorkspaceTabsStore.getState().tabs).toEqual({});
  expect(providerMounts.size).toBe(0);
  expect(keepLoaded.size).toBe(0);
});
