// Artifacts home page split-column viewer & explicit new-window actions (#394):
// - Plain click on tile or list row opens in the right split column (`row-column-slot`)
//   even when Desktop mini windows are enabled, marking the active item `data-current` / `aria-current="true"`.
// - Shares the conversation Artifact column's width (`useChannelSideLayoutStore`, 480px default).
// - `#189` Focus Mode Expand sets `expanded === "artifact"`; first Escape restores side-by-side, second closes.
// - Explicit `artifacts-open-in-new-window` button renders only when `miniWindows === true` and opens an object window.
// - Narrow/phone viewport renders the covering viewer with Back while keeping the list mounted underneath.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { JSDOM } from "jsdom";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@botiverse/raft-ui";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ArtifactId } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { forgetDashboardPages } from "../src/apps/artifacts/artifactDashboardCache";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { clearSettledSeenForTests } from "../src/apps/artifacts/useArtifactHomeGroups";
import { ArtifactsRoute } from "../src/components/layout/ArtifactsRoute";
import { ARTIFACTS_PAGE_ARTIFACT, planRow, withArtifactsPageArtifactColumn } from "../src/components/layout/rowPlan";
import { RowColumnSlotContext } from "../src/components/layout/rowColumnSlot";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { resetObjectWindowsForTests, useObjectWindowStore } from "../src/features/objectWindows/objectWindowStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelSideLayoutStore } from "../src/store/channelSideLayoutStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

type BridgeHost = { raftDesktop?: unknown };
type ChildWindow = Window & typeof globalThis;

const createdWindows: ChildWindow[] = [];
const originalMatchMedia = window.matchMedia;

function setViewportQueries(desktop: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(min-width: 768px)" ? desktop : query === "(max-width: 767px)" ? !desktop : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function enableMiniWindows() {
  (window as unknown as BridgeHost).raftDesktop = {
    facts: { canOpenNewWindow: false, objectWindows: true },
    objectWindows: { raise: vi.fn(async () => true), setReusable: vi.fn() },
  };
  vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("", { pretendToBeVisual: true }).window as unknown as ChildWindow;
    createdWindows.push(child);
    return child;
  });
}

async function seedDashboard(): Promise<[ArtifactId, ArtifactId]> {
  const basePage = await fakeArtifactSource.dashboardAll({});
  const twoRows = basePage.rows.slice(0, 2).map((row) => ({ ...row, card: { ...row.card, settled: null } }));
  assert.equal(twoRows.length, 2);
  useAuthStore.setState({ user: { id: "u1" } as never });
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never });
  setServerFeatureFlagForTests("srv-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    dashboardAll: async () => ({
      rows: twoRows,
      nextCursor: null,
      counts: { total: 2, filtered: 2, relevant: 1 },
    }),
  });
  return [twoRows[0]!.card.id, twoRows[1]!.card.id];
}

function mountArtifactsRoute({ desktop = true, initialEntry = "/s/raft/artifacts" }: { desktop?: boolean; initialEntry?: string } = {}) {
  setViewportQueries(desktop);
  const slotHost = document.createElement("div");
  slotHost.setAttribute("data-testid", "row-column-slot");
  return render(
    <TestIntlProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <div data-testid="thread-layout-container">
            <div data-testid="thread-main-column" data-main-column="">
              <RowColumnSlotContext.Provider value={desktop ? slotHost : undefined}>
                <Routes>
                  <Route path="/s/:slug/artifacts" element={<ArtifactsRoute />} />
                </Routes>
              </RowColumnSlotContext.Provider>
            </div>
            <div
              ref={(node) => {
                if (node && slotHost.parentElement !== node) node.appendChild(slotHost);
              }}
              className="contents"
            />
          </div>
        </MemoryRouter>
      </TooltipProvider>
    </TestIntlProvider>,
  );
}

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  clearSettledSeenForTests();
  forgetDashboardPages("srv-1");
  setArtifactSourceForTests(null);
  resetServerFeatureFlagsForTests();
  resetObjectWindowsForTests();
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelSideLayoutStore.setState(useChannelSideLayoutStore.getInitialState(), true);
  useRowPlanStore.setState({ plan: null, expanded: null, expandFold: false, active: {}, taskColumn: null, artifactsPageOpen: false });
  delete (window as unknown as BridgeHost).raftDesktop;
  vi.restoreAllMocks();
  for (const child of createdWindows.splice(0)) child.close();
  window.localStorage.clear();
});

it("plain click opens in the right split column (480px shared width) even with mini windows on, sets selected state, and keeps explicit new-window actions", async () => {
  await seedDashboard();
  enableMiniWindows();
  mountArtifactsRoute({ desktop: true });

  const tiles = await screen.findAllByTestId("artifacts-dashboard-row", {}, { timeout: 5000 });
  expect(tiles).toHaveLength(2);

  // Explicit Open in new window button renders on hover/focus target when miniWindows === true.
  const newWindowButtons = screen.getAllByTestId("artifacts-open-in-new-window");
  expect(newWindowButtons).toHaveLength(2);

  // Plain-clicking the first tile opens it in the right split column, NOT in an object window.
  const firstTitle = within(tiles[0]!).getByTestId("artifacts-tile-title");
  fireEvent.click(firstTitle);

  const slot = screen.getByTestId("row-column-slot");
  const viewerCol = await within(slot).findByTestId("artifacts-dashboard-viewer");
  expect(viewerCol.getAttribute("data-row-column")).toBe(ARTIFACTS_PAGE_ARTIFACT);
  expect(viewerCol.style.width).toBe("480px");
  expect(useRowPlanStore.getState().artifactsPageOpen).toBe(true);
  expect(useObjectWindowStore.getState().windows.size).toBe(0);

  // Active tile is highlighted and marked current; second tile is not.
  expect(tiles[0]!.hasAttribute("data-current")).toBe(true);
  expect(firstTitle.getAttribute("aria-current")).toBe("true");
  expect(tiles[1]!.hasAttribute("data-current")).toBe(false);

  // List stays interactive (not inert) beside the split viewer.
  expect(screen.getByTestId("artifacts-dashboard-page").hasAttribute("inert")).toBe(false);

  // Shared width source reflects updates to useChannelSideLayoutStore's `"artifact"` column and resets to 480px.
  useServerStore.setState({ current: null } as never);
  const artifactIdx = useChannelSideLayoutStore.getState().layout.columns.findIndex((c) => c.sections.includes("artifact"));
  assert.ok(artifactIdx >= 0);
  act(() => {
    useChannelSideLayoutStore.getState().resizeColumn(artifactIdx, 560, false);
  });
  expect(viewerCol.style.width).toBe("560px");
  fireEvent.doubleClick(within(viewerCol).getByTestId("artifacts-route-detail-resize"));
  expect(viewerCol.style.width).toBe("480px");
  useServerStore.setState({ current: { id: "srv-1", slug: "raft", name: "Raft" } as never });

  // Switching to list view preserves selected state and renders explicit Open in new window button on rows.
  fireEvent.click(screen.getByTestId("artifacts-dashboard-view-list"));
  const listRows = await screen.findAllByTestId("artifacts-dashboard-row");
  expect(listRows[0]!.getAttribute("data-view")).toBe("list");
  expect(listRows[0]!.hasAttribute("data-current")).toBe(true);
  expect(listRows[0]!.hasAttribute("data-selected")).toBe(true);
  expect(within(listRows[0]!).getByTestId("artifacts-list-title").getAttribute("aria-current")).toBe("true");

  // Clicking the explicit Open in new window button on the second row opens an object window without switching the split viewer.
  const secondRowId = listRows[1]!.getAttribute("data-artifact-id");
  const secondNewWindowBtn = within(listRows[1]!).getByTestId("artifacts-open-in-new-window");
  fireEvent.click(secondNewWindowBtn);
  expect(useObjectWindowStore.getState().windows.size).toBe(1);
  expect(useObjectWindowStore.getState().windows.get("raft-object-window-1")?.payload).toEqual({
    target: { id: secondRowId, version: null },
    source: "all",
  });
  expect(listRows[0]!.hasAttribute("data-current")).toBe(true);
});

it("omits the hover Open in new window button on web while keeping Focus Mode Expand + two-step Escape", async () => {
  await seedDashboard();
  mountArtifactsRoute({ desktop: true });

  const tiles = await screen.findAllByTestId("artifacts-dashboard-row", {}, { timeout: 5000 });
  expect(screen.queryByTestId("artifacts-open-in-new-window")).toBeNull();

  fireEvent.click(within(tiles[0]!).getByTestId("artifacts-tile-title"));
  const viewerCol = await within(screen.getByTestId("row-column-slot")).findByTestId("artifacts-dashboard-viewer");
  await within(viewerCol).findByTestId("artifact-viewer-title");

  // Publish the planned 2-column row as ChannelSideArea does so RowExpandAction and Escape rule 5 activate.
  const syncPlan = (expanded: string | null) => {
    const plan = planRow({
      available: 1376,
      conversation: { saved: 896, contentMin: 360 },
      thread: null,
      columns: withArtifactsPageArtifactColumn([], { saved: 480, contentMin: 480 }),
      expanded,
      expandFold: false,
      wasFolded: false,
    });
    useRowPlanStore.setState({ plan, expanded });
  };
  act(() => syncPlan(null));

  const expandBtn = await within(viewerCol).findByTestId("artifact-viewer-expand");
  expect(expandBtn.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(expandBtn);
  expect(useRowPlanStore.getState().expanded).toBe("artifact");
  act(() => syncPlan("artifact"));
  expect(expandBtn.getAttribute("aria-pressed")).toBe("true");

  // First Escape restores side-by-side without closing the viewer.
  const viewerPanel = within(viewerCol).getByTestId("artifact-viewer");
  fireEvent.keyDown(viewerPanel, { key: "Escape" });
  expect(useRowPlanStore.getState().expanded).toBeNull();
  act(() => syncPlan(null));
  expect(screen.queryByTestId("artifacts-dashboard-viewer")).not.toBeNull();

  // Second Escape closes the viewer and restores keyboard focus to the opener tile trigger.
  const firstTrigger = within(tiles[0]!).getByTestId("artifacts-tile-title");
  viewerPanel.focus();
  fireEvent.keyDown(viewerPanel, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByTestId("artifacts-dashboard-viewer")).toBeNull();
  });
  await waitFor(() => {
    expect(document.activeElement).toBe(firstTrigger);
  });
});

it("falls back to covering viewer with Back on narrow/phone viewports while keeping the list mounted underneath", async () => {
  await seedDashboard();
  mountArtifactsRoute({ desktop: false });

  const tiles = await screen.findAllByTestId("artifacts-dashboard-row", {}, { timeout: 5000 });
  fireEvent.click(within(tiles[0]!).getByTestId("artifacts-tile-title"));

  const dashboard = screen.getByTestId("artifacts-dashboard");
  const viewerCover = await within(dashboard).findByTestId("artifacts-dashboard-viewer");
  expect(viewerCover.getAttribute("data-row-column")).toBeNull();
  expect(screen.getByTestId("artifacts-dashboard-page").hasAttribute("inert")).toBe(true);
  expect(screen.getAllByTestId("artifacts-dashboard-row")).toHaveLength(2);

  const backBtn = await within(viewerCover).findByTestId("artifact-viewer-back");
  fireEvent.click(backBtn);
  await waitFor(() => {
    expect(screen.queryByTestId("artifacts-dashboard-viewer")).toBeNull();
  });
  expect(screen.getByTestId("artifacts-dashboard-page").hasAttribute("inert")).toBe(false);
});
