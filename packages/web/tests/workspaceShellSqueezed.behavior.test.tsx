/**
 * The workspace tabs shell, PR 4 (#proj-workspace:#479; raft-design tabs-and-panes.md, Squeezed panes keep their
 * titles), drawn:
 * - at the row's last step a shell column merges: its tabs follow the left column's top pane's after a divider
 *   (TabBar `merged`), whole tabs, not dimmed; choosing one shows it there, in front, in that pane's body, and is
 *   choosing it in its own pane: its pane's front tab (stored), that pane unfolded in its column; a wider window
 *   brings the column back with that tab in front, and a narrow one again shows the tab chosen last; the stored
 *   layout otherwise never changes with the window;
 * - focus in a column that merges or comes back stays with its element, or its tab, without scrolling; the row
 *   never scrolls sideways (index.css);
 * - the tab menu of a merged tab acts on the stored columns; a tab dragged over the merged tabs draws its line among
 *   them; a merged tab's × closes it; a right-click on a tab never makes its pane the one used;
 * - maximizing in a narrow window works, and on restore the narrow presentation applies again;
 * - in a column too short for its panes' 200px the pane used longest ago folds to its tab bar; choosing one of its
 *   tabs unfolds it and folds the other; a right-click only opens the tab's menu; a folded tab keeps its scroll offsets;
 * - a column under 280px gives its panes the compact tab bar;
 * - each tab's Provider mounts once through merge, unmerge and fold; flag off, nothing shows.
 *
 * Sizes: jsdom does no layout, so the column's box is stubbed (getBoundingClientRect and getClientRects on the
 * `[data-workspace-shell]` element, 44px for a tab bar) and a recording ResizeObserver, installed over the
 * installWindowResizeObserver stub, lets `resize` call the shell columns' observers as a browser would. The row's
 * plan is set on rowPlanStore as ChannelSideArea would publish it (no row is laid out here).
 */
import "./helpers/domSetup";
import "./helpers/installWindowResizeObserver";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TAB_DROP_GAP } from "@botiverse/raft-ui/wip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/workspace/shell/moduleList", () => ({}));

import { openObject, registerLegacyOpener } from "../src/workspace/openObject";
import type { OpenOptions, PaneObjectKind, PaneObjectRef } from "../src/workspace/openObject";
import { registerTabModule } from "../src/workspace/tabModule";
import type { TabContentProps, TabModule, TabProviderProps } from "../src/workspace/tabModule";
import type { TabId } from "../src/workspace/tabId";
import { WorkspaceShellEntry } from "../src/workspace/WorkspaceShellEntry";
import {
  moveWorkspaceTab,
  placeOf,
  resetWorkspaceTabsForTests,
  splitWorkspaceTab,
  toggleWorkspacePaneMaximized,
  useWorkspaceTabsStore,
} from "../src/workspace/shell/tabsStore";
import { resetSqueezeForTests, useSqueezeStore } from "../src/workspace/shell/squeeze";
import { useShellDrag } from "../src/workspace/shell/shellDropTarget";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { stubDesktopWidth } from "./helpers/desktopWidth";

// The shell is the desktop layout's: a phone mounts none of it (WorkspaceShellEntry).
stubDesktopWidth();

const SERVER = "server-1";
const ANCHOR = "channel:ch-1";
const STORAGE_KEY = `raft:workspace-tabs:v0:u1:${SERVER}`;
const FROM_CONVERSATION: OpenOptions = { from: "conversation" };
const providerMounts = new Map<TabId, number>();

function FakeProvider({ tab, children }: TabProviderProps<PaneObjectKind>) {
  useEffect(() => {
    providerMounts.set(tab.tabId, (providerMounts.get(tab.tabId) ?? 0) + 1);
  }, [tab.tabId]);
  return <>{children}</>;
}

/** A scroller that drops its offsets as a browser does when it leaves the document (jsdom keeps them). */
class SqueezeScrollBox extends HTMLElement {
  #top = 0;
  get scrollTop() {
    return this.isConnected ? this.#top : 0;
  }
  set scrollTop(value: number) {
    this.#top = this.isConnected ? value : 0;
  }
  disconnectedCallback() {
    this.#top = 0;
  }
}
if (!customElements.get("squeeze-scroll-box")) customElements.define("squeeze-scroll-box", SqueezeScrollBox);

function FakeContent({ tab }: TabContentProps<PaneObjectKind>) {
  const id = tab.ref.kind === "artifact" ? tab.ref.artifactId : "x";
  return (
    <div data-testid={`content-${id}`} data-visible={tab.visible ? "" : undefined} data-front={tab.front ? "" : undefined}>
      {id}
      {createElement("squeeze-scroll-box", { "data-testid": `scroller-${id}` })}
      <input aria-label={`Draft ${id}`} data-testid={`input-${id}`} />
    </div>
  );
}

const artifactModule: TabModule<"artifact"> = {
  key: (ref) => ref.artifactId,
  useLabel: (tab) => ({ source: "object", icon: null, title: `Doc ${tab.ref.artifactId}` }),
  useAvailability: () => ({ state: "ready" }),
  Provider: FakeProvider as never,
  Content: FakeContent as never,
};

// ---------------------------------------------------------------- sizes

const size = { width: 400, height: 800 };
const realRect = HTMLElement.prototype.getBoundingClientRect;
const realClientRects = HTMLElement.prototype.getClientRects;

function rect(width: number, height: number): DOMRect {
  return { left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
}

function mockSizes() {
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
    if (this.hasAttribute("data-workspace-shell")) return rect(size.width, size.height);
    if (this.getAttribute("data-slot") === "tab-bar") return rect(size.width, 44);
    return realRect.call(this);
  };
  HTMLElement.prototype.getClientRects = function getClientRects(this: HTMLElement) {
    if (this.hasAttribute("data-workspace-shell")) return (this.isConnected && !this.closest("[hidden]") ? [rect(size.width, size.height)] : []) as unknown as DOMRectList;
    return realClientRects.call(this);
  };
}

/** The shell columns' observers, called by `resize` (other observers, PaneGrid's and TabBar's, are left alone). */
const shellObservers = new Set<RecordingResizeObserver>();
class RecordingResizeObserver {
  readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element): void {
    if (target.hasAttribute("data-workspace-shell")) shellObservers.add(this);
  }
  unobserve(): void {}
  disconnect(): void {
    shellObservers.delete(this);
  }
}
const realObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;

function resize(width: number, height: number) {
  size.width = width;
  size.height = height;
  act(() => {
    for (const observer of [...shellObservers]) observer.callback([], observer as unknown as ResizeObserver);
  });
}

// ---------------------------------------------------------------- the row's plan

const unit = (key: string) => ({ key, regions: [key], saved: 400, contentMin: 320 });

/** The plan ChannelSideArea would publish: the conversation and the shell's columns, grouped as given. */
function setPlan(groups: number[][], shellColumns = 2) {
  const units = [unit("conversation"), ...["workspace-shell", "workspace-shell-2", "workspace-shell-3"].slice(0, shellColumns).map(unit)];
  act(() => {
    useRowPlanStore.setState({ plan: { fold: false, units, groups, widths: groups.map(() => 160), expanded: null, expandedUnit: null, rebalance: null } as never });
  });
}

// ---------------------------------------------------------------- setup

const cleanups: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  providerMounts.clear();
  size.width = 400;
  size.height = 800;
  mockSizes();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RecordingResizeObserver;
  (window as unknown as { ResizeObserver?: unknown }).ResizeObserver = RecordingResizeObserver;
  resetWorkspaceTabsForTests();
  resetSqueezeForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, name: "Acme", slug: "acme", avatarUrl: null, role: "member" }, servers: [] } as never);
  useAuthStore.setState({ user: { id: "u1" } } as never);
  cleanups.push(registerTabModule("artifact", artifactModule));
  cleanups.push(registerLegacyOpener("artifact", (() => true) as never));
});

afterEach(() => {
  cleanup();
  useShellDrag.setState({ tabId: null, target: null });
  while (cleanups.length > 0) cleanups.pop()?.();
  HTMLElement.prototype.getBoundingClientRect = realRect;
  HTMLElement.prototype.getClientRects = realClientRects;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = realObserver;
  (window as unknown as { ResizeObserver?: unknown }).ResizeObserver = realObserver;
  shellObservers.clear();
  resetWorkspaceTabsForTests();
  resetSqueezeForTests();
  resetServerFeatureFlagsForTests();
  useRowPlanStore.setState(useRowPlanStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

function renderShell() {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <WorkspaceShellEntry />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function renderShellOn() {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, true);
  const view = renderShell();
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchor).toBe(ANCHOR));
  return view;
}

const artifact = (id: string): PaneObjectRef => ({ kind: "artifact", artifactId: id });

async function openDocs(...ids: string[]) {
  act(() => {
    for (const id of ids) openObject(artifact(id), FROM_CONVERSATION);
  });
  await screen.findByTestId(`content-${ids.at(-1)}`);
}

function tabIdOf(id: string): TabId {
  const tab = Object.values(useWorkspaceTabsStore.getState().tabs).find((each) => each.ref.kind === "artifact" && each.ref.artifactId === id);
  if (!tab) throw new Error(`no tab for ${id}`);
  return tab.tabId;
}

const paneIdOf = (id: string) => placeOf(useWorkspaceTabsStore.getState(), tabIdOf(id))!.pane.id;
const paneElement = (id: string) => document.querySelector<HTMLElement>(`[data-workspace-pane="${paneIdOf(id)}"]`)!;
const tabElement = (id: string) => document.getElementById(`workspace-tab-${tabIdOf(id)}`)!;
/** The merged tabs in `root`'s bar: whole tabs of TabBar's `merged` slot, not squeezed. */
const mergedIn = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-slot=tab][data-merged]")];
const columns = () => [...document.querySelectorAll<HTMLElement>("[data-workspace-shell]")];
const visible = (id: string) => screen.getByTestId(`content-${id}`).hasAttribute("data-visible");
const stored = () => {
  const entry = useWorkspaceTabsStore.getState().anchors[ANCHOR]!;
  return JSON.stringify({ panes: entry.panes, sizes: entry.sizes ?? null, kept: localStorage.getItem(STORAGE_KEY) });
};

/** a1 alone in the first column; a2 and a3 (in front) in the second. */
async function twoColumns() {
  await renderShellOn();
  await openDocs("a1", "a2", "a3");
  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    moveWorkspaceTab(tabIdOf("a3"), { into: paneIdOf("a2") });
  });
  await waitFor(() => expect(paneIdOf("a3")).toBe(paneIdOf("a2")));
  setPlan([[0], [1], [2]]);
}

it("a right-click on a tab of a pane not in use only opens the tab's menu: the pane used stays", async () => {
  await twoColumns();
  const before = useWorkspaceTabsStore.getState().anchors[ANCHOR]!;
  expect(before.lastPane).toBe(paneIdOf("a3"));
  const tab = tabElement("a1");
  act(() => {
    fireEvent.pointerDown(tab, { button: 2 });
    fireEvent.contextMenu(tab);
  });
  const menu = await screen.findByRole("menu");
  const after = useWorkspaceTabsStore.getState().anchors[ANCHOR]!;
  expect(after.lastPane).toBe(paneIdOf("a3"));
  expect(after.focusedPane).toBe(before.focusedPane);
  act(() => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  // A left press in that pane does make it the one used.
  act(() => {
    fireEvent.pointerDown(tab, { button: 0 });
  });
  expect(useWorkspaceTabsStore.getState().anchors[ANCHOR]!.lastPane).toBe(paneIdOf("a1"));
});

it("a tab dragged over the merged tabs: the line among them and they slide from the tab it lands before, the bar's own stay; a merged tab's × closes it", async () => {
  await twoColumns();
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  const host = paneElement("a1");
  const bar = within(host).getByTestId("workspace-tab-bar");
  const slot = (id: string) => bar.querySelector<HTMLElement>(`[data-slot=tab][data-tab-value="${tabIdOf(id)}"]`)!;
  expect(bar.querySelector("[data-slot=tab-drop-line]")).toBeNull();
  // a1 held over the merged tabs, before a3 (dropTargetAt's answer; jsdom has no layout to read it from).
  act(() => {
    useShellDrag.setState({ tabId: tabIdOf("a1"), target: { kind: "bar", paneId: paneIdOf("a1"), barIndex: null, mergedIndex: 1, next: tabIdOf("a3"), drop: { into: paneIdOf("a2"), index: 1 }, refusal: null } });
  });
  await waitFor(() => expect(bar.querySelector("[data-slot=tab-drop-line]")).not.toBeNull());
  expect(slot("a3").style.transform).toBe(`translateX(${TAB_DROP_GAP}px)`);
  expect(slot("a2").style.transform).toBe("");
  expect(slot("a1").style.transform).toBe("");
  // Over the bar's own tabs instead: the merged ones stay where they are.
  act(() => {
    useShellDrag.setState({ tabId: tabIdOf("a2"), target: { kind: "bar", paneId: paneIdOf("a1"), barIndex: 0, mergedIndex: null, next: tabIdOf("a1"), drop: { into: paneIdOf("a1"), index: 0 }, refusal: null } });
  });
  await waitFor(() => expect(slot("a1").style.transform).toBe(`translateX(${TAB_DROP_GAP}px)`));
  expect(slot("a3").style.transform).toBe("");
  act(() => {
    useShellDrag.setState({ tabId: null, target: null });
  });
  await waitFor(() => expect(bar.querySelector("[data-slot=tab-drop-line]")).toBeNull());

  // The × of a merged tab closes it; the other stays merged.
  act(() => {
    fireEvent.click(slot("a2").querySelector<HTMLElement>("[data-tab-close]")!);
  });
  await waitFor(() => expect(Object.values(useWorkspaceTabsStore.getState().tabs).some((tab) => tab.ref.kind === "artifact" && tab.ref.artifactId === "a2")).toBe(false));
  expect(mergedIn(bar).map((each) => each.getAttribute("data-tab-value"))).toEqual([tabIdOf("a3")]);
});

it("at the row's last step the right column merges: its tabs after the divider, whole tabs, not dimmed; choosing one shows it there, its pane's front tab; widening brings the column back with it in front", async () => {
  await twoColumns();
  // The first column is the one used last: merged, the host shows its own front tab.
  act(() => {
    fireEvent.pointerDown(tabElement("a1"));
  });
  const before = stored();
  const secondPane = paneIdOf("a2");
  expect(visible("a1")).toBe(true);
  expect(visible("a3")).toBe(true);
  const a3Scroller = screen.getByTestId("scroller-a3") as SqueezeScrollBox;
  act(() => {
    a3Scroller.scrollTop = 500;
  });

  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  // Still a column of the plan, laid out but out of reach (unseen: a browser's `visibility: hidden`), its tab bar gone
  // (its tabs are in the host's).
  expect(columns()[1]!.getAttribute("data-row-column")).toBe("workspace-shell-2");
  expect(columns()[1]!.hasAttribute("inert")).toBe(true);
  expect(columns()[1]!.hidden).toBe(false);
  expect(within(columns()[1]!).queryByTestId("workspace-tab-bar")).toBeNull();
  const host = paneElement("a1");
  const bar = within(host).getByTestId("workspace-tab-bar");
  expect(bar.hasAttribute("data-maximized")).toBe(false);
  expect(bar.querySelector("[data-slot=tab-bar-divider]")).not.toBeNull();
  const merged = mergedIn(bar);
  expect(merged.map((each) => each.getAttribute("data-tab-value"))).toEqual([tabIdOf("a2"), tabIdOf("a3")]);
  // Whole tabs of the bar (raft-ui 0.107.6 `merged`): each its × and its drag, none dimmed.
  expect(within(bar).queryAllByTestId("workspace-tab-squeezed")).toHaveLength(0);
  for (const each of merged) {
    expect(each.hasAttribute("data-squeezed")).toBe(false);
    expect(each.querySelector("[data-tab-close]")).not.toBeNull();
    expect(each.getAttribute("data-testid")).toBe("workspace-tab");
  }
  expect(visible("a1")).toBe(true);
  expect(visible("a3")).toBe(false);

  // Choosing a merged tab shows it in the host's body, the bar's front, in its place after the divider.
  act(() => {
    fireEvent.click(within(merged[0]!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a2")).toBe(true));
  expect(host.contains(screen.getByTestId("content-a2"))).toBe(true);
  expect(visible("a1")).toBe(false);
  expect(bar.querySelector(`[data-merged][data-tab-value="${tabIdOf("a2")}"]`)).not.toBeNull();
  expect(bar.querySelector(`[data-tab-value="${tabIdOf("a2")}"]`)!.hasAttribute("data-front")).toBe(true);
  expect(mergedIn(bar).map((each) => each.getAttribute("data-tab-value"))).toEqual([tabIdOf("a2"), tabIdOf("a3")]);
  // Chosen as in its own pane: it is that pane's front tab (stored); the tab stays in its pane.
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.id).toBe(secondPane);
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.front).toBe(tabIdOf("a2"));
  const chosen = stored();
  expect(chosen).not.toBe(before);

  // Its menu acts on the stored columns: Move to the left pane (a column left of its own), not to the right (the last).
  act(() => {
    fireEvent.contextMenu(tabElement("a2"));
  });
  const menu = await screen.findByRole("menu");
  act(() => {
    fireEvent.click(within(menu).getByTestId("workspace-tab-menu-move"));
  });
  expect((await screen.findByTestId("workspace-tab-menu-move-left")).hasAttribute("data-disabled")).toBe(false);
  expect(screen.getByTestId("workspace-tab-menu-move-right").hasAttribute("data-disabled")).toBe(true);
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  });
  act(() => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  // A tab of the host's own shows it again.
  act(() => {
    fireEvent.click(tabElement("a1"));
  });
  await waitFor(() => expect(visible("a1")).toBe(true));
  expect(visible("a2")).toBe(false);

  // Choose a2 again, then widen: the column comes back with a2 in front (its pane's front tab), its body back there.
  act(() => {
    fireEvent.click(within(mergedIn(bar)[0]!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a2")).toBe(true));
  setPlan([[0], [1], [2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(false));
  expect(columns()[1]!.hasAttribute("inert")).toBe(false);
  expect(mergedIn(paneElement("a1"))).toHaveLength(0);
  expect(visible("a1")).toBe(true);
  expect(visible("a2")).toBe(true);
  expect(visible("a3")).toBe(false);
  expect(paneElement("a2").contains(screen.getByTestId("content-a2"))).toBe(true);
  expect(useSqueezeStore.getState().shown).toEqual({});
  // The window's width changes nothing stored.
  expect(stored()).toBe(chosen);

  // Narrow again: the merged bar shows the tab chosen last, a2.
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  await waitFor(() => expect(visible("a2")).toBe(true));
  expect(paneElement("a1").contains(screen.getByTestId("content-a2"))).toBe(true);
  expect(within(paneElement("a1")).getByTestId("workspace-tab-bar").querySelector(`[data-tab-value="${tabIdOf("a2")}"]`)!.hasAttribute("data-front")).toBe(true);
  expect(visible("a1")).toBe(false);
  expect(stored()).toBe(chosen);

  // a3, scrolled while its column was wide: chosen in the host while merged, and back in its column, its offset kept.
  expect(a3Scroller.scrollTop).toBe(500);
  act(() => {
    fireEvent.click(within(paneElement("a1").querySelector<HTMLElement>(`[data-merged][data-tab-value="${tabIdOf("a3")}"]`)!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a3")).toBe(true));
  expect(paneElement("a1").contains(a3Scroller)).toBe(true);
  expect(a3Scroller.scrollTop).toBe(500);
  setPlan([[0], [1], [2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(false));
  expect(paneElement("a3").contains(a3Scroller)).toBe(true);
  expect(a3Scroller.scrollTop).toBe(500);
  // a3 chosen again: the panes are as they were (what is kept is too, written again).
  expect(JSON.parse(stored()).panes).toEqual(JSON.parse(before).panes);
  for (const id of ["a1", "a2", "a3"]) expect(providerMounts.get(tabIdOf(id))).toBe(1);
});

it("a merged tab chosen in a folded pane: it is its pane's front tab and its pane unfolds; widened, its column shows it open; narrow again, the merged bar shows it", async () => {
  await renderShellOn();
  // First column: a1. Second column: a2 and a3 (in front) on top, a4 split down below it (the pane used last).
  await openDocs("a1", "a2", "a3", "a4");
  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    moveWorkspaceTab(tabIdOf("a3"), { into: paneIdOf("a2") });
    moveWorkspaceTab(tabIdOf("a4"), { into: paneIdOf("a2") });
  });
  act(() => {
    splitWorkspaceTab(tabIdOf("a4"), "down");
  });
  await waitFor(() => expect(within(columns()[1]!).getAllByTestId("workspace-pane")).toHaveLength(2));
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.front).toBe(tabIdOf("a3"));
  setPlan([[0], [1], [2]]);
  // Too short for both panes of the second column: a2's (used longest ago) folds.
  resize(400, 360);
  await waitFor(() => expect(paneElement("a2").hasAttribute("data-folded")).toBe(true));
  expect(paneElement("a4").hasAttribute("data-folded")).toBe(false);

  // Narrow: the second column merges into the first; a2, in the folded pane, chosen in the merged bar.
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  const host = paneElement("a1");
  act(() => {
    fireEvent.click(within(host.querySelector<HTMLElement>(`[data-merged][data-tab-value="${tabIdOf("a2")}"]`)!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a2")).toBe(true));
  expect(host.contains(screen.getByTestId("content-a2"))).toBe(true);
  // As if chosen in its own column: its pane's front tab, and that pane the one used, so it unfolds there.
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.front).toBe(tabIdOf("a2"));
  await waitFor(() => expect(paneElement("a2").hasAttribute("data-folded")).toBe(false));
  expect(paneElement("a4").hasAttribute("data-folded")).toBe(true);

  // Widened: its column shows a2 in front, its pane open, the other folded.
  setPlan([[0], [1], [2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(false));
  expect(paneElement("a2").contains(screen.getByTestId("content-a2"))).toBe(true);
  expect(visible("a2")).toBe(true);
  expect(visible("a3")).toBe(false);
  expect(paneElement("a2").hasAttribute("data-folded")).toBe(false);
  expect(paneElement("a4").hasAttribute("data-folded")).toBe(true);
  expect(within(paneElement("a2")).getByTestId("workspace-tab-bar").querySelector(`[data-tab-value="${tabIdOf("a2")}"]`)!.hasAttribute("data-front")).toBe(true);

  // Narrow again: the merged bar shows a2, the tab chosen last, in front.
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  await waitFor(() => expect(visible("a2")).toBe(true));
  expect(paneElement("a1").contains(screen.getByTestId("content-a2"))).toBe(true);
  expect(within(paneElement("a1")).getByTestId("workspace-tab-bar").querySelector(`[data-merged][data-tab-value="${tabIdOf("a2")}"]`)!.hasAttribute("data-front")).toBe(true);
  expect(visible("a1")).toBe(false);
  for (const id of ["a1", "a2", "a3", "a4"]) expect(providerMounts.get(tabIdOf(id))).toBe(1);
});

it("a host folded, showing a merged tab: a click on that tab unfolds it", async () => {
  await renderShellOn();
  // First column: a1 on top, a5 split down below it. Second column: a2.
  await openDocs("a1", "a2", "a5");
  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "right");
  });
  await waitFor(() => expect(columns()).toHaveLength(2));
  act(() => {
    splitWorkspaceTab(tabIdOf("a5"), "down");
  });
  await waitFor(() => expect(within(columns()[0]!).getAllByTestId("workspace-pane")).toHaveLength(2));
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  resize(400, 360);
  // a2 chosen in the host's merged bar, then a5's pane used: the host folds, showing a2.
  act(() => {
    fireEvent.click(within(paneElement("a1").querySelector<HTMLElement>(`[data-merged][data-tab-value="${tabIdOf("a2")}"]`)!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a2")).toBe(true));
  act(() => {
    fireEvent.pointerDown(tabElement("a5"));
    fireEvent.click(tabElement("a5"));
  });
  await waitFor(() => expect(paneElement("a1").hasAttribute("data-folded")).toBe(true));
  expect(within(paneElement("a1")).getByTestId("workspace-tab-bar").querySelector(`[data-tab-value="${tabIdOf("a2")}"]`)!.hasAttribute("data-front")).toBe(true);
  // A click on a2, the front tab there (it chooses nothing new), unfolds the host.
  act(() => {
    fireEvent.pointerDown(tabElement("a2"));
    fireEvent.click(tabElement("a2"));
  });
  await waitFor(() => expect(paneElement("a1").hasAttribute("data-folded")).toBe(false));
  expect(paneElement("a5").hasAttribute("data-folded")).toBe(true);
  expect(visible("a2")).toBe(true);
});

it("focus in a column that merges stays with its element, now in the host, and goes back with it when the column does; never scrolling", async () => {
  await twoColumns();
  const focusCalls: Array<FocusOptions | undefined> = [];
  const realFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    focusCalls.push(options);
    realFocus.call(this, options);
  };
  cleanups.push(() => {
    HTMLElement.prototype.focus = realFocus;
  });
  // A draft typed in a3's composer, in the second column.
  const input = screen.getByTestId("input-a3");
  act(() => {
    fireEvent.pointerDown(input);
    input.focus({ preventScroll: true });
  });
  expect(document.activeElement).toBe(input);
  focusCalls.length = 0;

  // Narrow: the column merges; a3, the tab used last, shows in the host, its composer still focused.
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  await waitFor(() => expect(paneElement("a1").contains(input)).toBe(true));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(input.closest("[inert]")).toBeNull();

  // Wide again: back in its column, still focused.
  setPlan([[0], [1], [2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(false));
  expect(paneElement("a3").contains(input)).toBe(true);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await waitFor(() => expect(document.activeElement).toBe(input));
  // Every focus the shell moved kept the row from scrolling.
  for (const options of focusCalls) expect(options?.preventScroll).toBe(true);
});

it("the row never scrolls sideways: .thread-layout-container clips, it is no scroll container", () => {
  const css = readFileSync(join(__dirname, "../src/index.css"), "utf8");
  const rule = /\.thread-layout-container \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(rule).toMatch(/overflow:\s*clip;/);
  expect(rule).not.toMatch(/overflow(-x)?:\s*(hidden|auto|scroll)/);
});

it("maximizing in a narrow window works, and on restore the narrow presentation applies again", async () => {
  await twoColumns();
  setPlan([[0], [1, 2]]);
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a1")));
  const bar = within(paneElement("a1")).getByTestId("workspace-tab-bar");
  await waitFor(() => expect(bar.hasAttribute("data-maximized")).toBe(true));
  // Maximized: the other panes' tabs are the dimmed ones, the column hidden by the maximize, out of the plan.
  expect(within(bar).getAllByTestId("workspace-tab-squeezed")).toHaveLength(2);
  expect(columns()[1]!.hidden).toBe(true);
  expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(false);
  expect(useRowPlanStore.getState().workspaceShellColumns.map((column) => column.key)).toEqual(["workspace-shell"]);
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a1")));
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
  expect(columns()[1]!.hidden).toBe(false);
  expect(within(paneElement("a1")).getByTestId("workspace-tab-bar").hasAttribute("data-maximized")).toBe(false);
  expect(mergedIn(paneElement("a1"))).toHaveLength(2);
  expect(within(paneElement("a1")).queryAllByTestId("workspace-tab-squeezed")).toHaveLength(0);

  // Showing a merged tab, Maximize maximizes that tab's own pane with it in front: the pane and its page grow together.
  act(() => {
    fireEvent.click(within(mergedIn(paneElement("a1"))[0]!).getByRole("tab"));
  });
  await waitFor(() => expect(visible("a2")).toBe(true));
  act(() => {
    fireEvent.click(within(within(paneElement("a1")).getByTestId("workspace-tab-bar")).getByRole("button", { name: "Maximize" }));
  });
  await waitFor(() => expect(useWorkspaceTabsStore.getState().anchors[ANCHOR]!.maximized).toBe(paneIdOf("a2")));
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a2"))!.pane.front).toBe(tabIdOf("a2"));
  await waitFor(() => expect(visible("a2")).toBe(true));
  act(() => toggleWorkspacePaneMaximized(paneIdOf("a2")));
  await waitFor(() => expect(columns()[1]!.hasAttribute("data-workspace-merged")).toBe(true));
});

it("a pane too short folds to its tab bar, the one used longest ago; choosing its tab unfolds it and folds the other; a right-click never folds; scroll offsets are kept", async () => {
  await renderShellOn();
  // a1 and a3 stay in the first pane (a3 in front once a2 leaves it); a2 is split down into a pane of its own.
  await openDocs("a1", "a3", "a2");
  act(() => {
    splitWorkspaceTab(tabIdOf("a2"), "down");
  });
  await waitFor(() => expect(within(columns()[0]!).getAllByTestId("workspace-pane")).toHaveLength(2));
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a1"))!.pane.front).toBe(tabIdOf("a3"));
  const before = stored();
  const body = (id: string) => paneElement(id).querySelector<HTMLElement>("[data-workspace-pane-body]")!;
  // Tall enough for 200px each: none folded.
  resize(400, 800);
  expect(paneElement("a1").hasAttribute("data-folded")).toBe(false);
  expect(paneElement("a2").hasAttribute("data-folded")).toBe(false);
  act(() => {
    (screen.getByTestId("scroller-a2") as SqueezeScrollBox).scrollTop = 300;
  });

  // 360px can't give both their 200: the pane used longest ago (the first, never used; a2's was split into last) folds.
  resize(400, 360);
  await waitFor(() => expect(paneElement("a1").hasAttribute("data-folded")).toBe(true));
  expect(paneElement("a2").hasAttribute("data-folded")).toBe(false);
  expect(body("a1").hidden).toBe(true);
  expect(within(paneElement("a1")).getByTestId("workspace-tab-bar")).toBeTruthy();
  expect(visible("a3")).toBe(false);
  expect(visible("a2")).toBe(true);
  expect(stored()).toBe(before);

  // A right-click on its front tab only opens the tab's menu (it has no ⌄): nothing unfolds, the last-used pane stays.
  const lastPane = useWorkspaceTabsStore.getState().anchors[ANCHOR]!.lastPane;
  const folded = tabElement("a3");
  act(() => {
    fireEvent.pointerDown(folded, { button: 2 });
    fireEvent.contextMenu(folded);
  });
  const menu = await screen.findByRole("menu");
  act(() => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(paneElement("a1").hasAttribute("data-folded")).toBe(true);
  expect(useWorkspaceTabsStore.getState().anchors[ANCHOR]!.lastPane).toBe(lastPane);

  // A press alone (the pointer still down) unfolds nothing: the pane isn't laid out anew under the pointer.
  const background = tabElement("a1");
  act(() => {
    fireEvent.pointerDown(background);
  });
  expect(paneElement("a1").hasAttribute("data-folded")).toBe(true);
  // The click on that background tab lands: it comes to the front, its pane unfolds and the other folds.
  act(() => {
    fireEvent.click(background);
  });
  await waitFor(() => expect(paneElement("a1").hasAttribute("data-folded")).toBe(false));
  expect(placeOf(useWorkspaceTabsStore.getState(), tabIdOf("a1"))!.pane.front).toBe(tabIdOf("a1"));
  expect(paneElement("a2").hasAttribute("data-folded")).toBe(true);
  expect(visible("a1")).toBe(true);
  expect(visible("a2")).toBe(false);
  // Choosing a1 is the one stored change (its pane's front tab); folding and unfolding change nothing.
  const chosen = stored();

  // A click on a folded pane's front tab unfolds it too; a2's body was hidden, never remade, and its offset is back.
  const front = tabElement("a2");
  act(() => {
    fireEvent.pointerDown(front);
    fireEvent.click(front);
  });
  await waitFor(() => expect(paneElement("a2").hasAttribute("data-folded")).toBe(false));
  expect(paneElement("a1").hasAttribute("data-folded")).toBe(true);
  expect((screen.getByTestId("scroller-a2") as SqueezeScrollBox).scrollTop).toBe(300);

  // Tall again: none folded, no pane height saved. Each Provider mounted once.
  resize(400, 800);
  await waitFor(() => expect(paneElement("a1").hasAttribute("data-folded")).toBe(false));
  expect(paneElement("a2").hasAttribute("data-folded")).toBe(false);
  expect(useWorkspaceTabsStore.getState().anchors[ANCHOR]!.sizes?.panes ?? {}).toEqual({});
  expect(stored()).toBe(chosen);
  for (const id of ["a1", "a2", "a3"]) expect(providerMounts.get(tabIdOf(id))).toBe(1);
});

it("a column under 280px gives its panes the compact tab bar: every tab title only", async () => {
  await renderShellOn();
  await openDocs("a1", "a2");
  const bar = () => screen.getByTestId("workspace-tab-bar");
  resize(400, 800);
  expect(bar().getAttribute("data-density")).toBe("regular");
  resize(240, 800);
  await waitFor(() => expect(bar().getAttribute("data-density")).toBe("compact"));
  // Every tab its title alone, the front one (a2) too, which keeps its ×.
  expect(bar().querySelector(`[data-tab-value="${tabIdOf("a1")}"]`)!.getAttribute("data-fit")).toBe("title");
  const front = bar().querySelector(`[data-tab-value="${tabIdOf("a2")}"]`)!;
  expect(front.getAttribute("data-fit")).toBe("title");
  expect(front.querySelector("[data-tab-close]")).not.toBeNull();
  expect(within(bar()).getByRole("button", { name: "Maximize" })).toBeTruthy();
  resize(281, 800);
  await waitFor(() => expect(bar().getAttribute("data-density")).toBe("regular"));
});

it("flag off: no shell, whatever the plan", () => {
  setServerFeatureFlagForTests(SERVER, WORKSPACE_TABS_FLAG_KEY, false);
  const { container } = renderShell();
  setPlan([[0], [1, 2]]);
  expect(container.innerHTML).toBe("");
  expect(useSqueezeStore.getState()).toMatchObject({ merged: {}, hostOf: {}, shown: {}, folded: {} });
});
