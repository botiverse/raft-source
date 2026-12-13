/**
 * Tab-mode Artifact second row (#proj-workspace:#475/#476):
 * Reuses today's `ArtifactViewer` header bar (`ArtifactViewerToolRowLead` + `ArtifactViewerHeadActions`
 * + `useArtifactViewerHeadFold`), omitting only what the tab pane owns (title, expand/close ×) and
 * legacy multi-column Move Left / Move Right.
 */
import "./helpers/domSetup";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactAgentFollower, ArtifactSettled, ArtifactViewerData, ArtifactWebBacklinks, ChannelSideLayout } from "@botiverse/raft-shared";
import { ToastProvider } from "@botiverse/raft-ui";

import { planRow, sideColumnKey } from "../src/components/layout/rowPlan";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { ArtifactShownFileProvider } from "../src/apps/artifacts/ArtifactShownFileProvider";
import { ArtifactSurfaceProvider } from "../src/apps/artifacts/ArtifactSurface";
import { ArtifactViewerHeadActions } from "../src/apps/artifacts/ArtifactSurfaceHead";
import { ArtifactTabToolRow } from "../src/apps/artifacts/ArtifactTabToolRow";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import type { ArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource, resetFakeArtifactSourceForTests } from "../src/apps/artifacts/fakeArtifactSource";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { accessTokenFor, signInReaderForTests, signOutReaderForTests } from "./helpers/artifactReader";
import { TestIntlProvider } from "./helpers/intl";

const USER_ID = "tab-tool-row-user";
const ID = asArtifactId("pt_fake-bundle-report");
const ACME = { id: "server-acme", slug: "acme", name: "Acme" };

const SETTLED_FIXTURE: ArtifactSettled = {
  by: { type: "agent", id: "a1", name: "remy", displayName: "Remy", avatarUrl: null },
  at: "2026-11-22T12:00:00Z",
  version: 2,
};

const STUB_SHARE_HOST: ArtifactShareHost = {
  ForwardDialog: () => null,
  useOpenMessage: () => () => {},
  useOpenPerson: () => null,
  useConversation: () => null,
  conversationOf: () => null,
};

const MULTI_COLUMN_LAYOUT: ChannelSideLayout = {
  version: 1,
  columns: [
    { sections: ["tasks"] },
    { sections: ["artifact"] },
    { sections: ["files"] },
  ],
};

const MULTI_COLUMN_PLAN = planRow({
  available: 1600,
  conversation: { saved: 440, contentMin: 360 },
  thread: null,
  columns: [
    { key: sideColumnKey(0), regions: ["tasks"], mins: [280], saved: 320 },
    { key: sideColumnKey(1), regions: ["artifact"], mins: [360], saved: 480 },
    { key: sideColumnKey(2), regions: ["files"], mins: [280], saved: 320 },
  ],
  expanded: null,
  expandFold: false,
  wasFolded: false,
});

let baseData: ArtifactViewerData;
let backlinksFixture: ArtifactWebBacklinks;
const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
let simulatedWidth = 720;

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("fake Artifact fixture failed to open");
  baseData = result.data;
  backlinksFixture = {
    documents: {
      items: [{ ...baseData.card, id: asArtifactId("pt_22222222-2222-4222-8222-222222222201"), title: "Doc 1" }],
      total: 3,
      capped: false,
    },
    discussions: { items: [], total: 0, capped: false },
  };
});

beforeEach(() => {
  localStorage.clear();
  simulatedWidth = 720;
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if ((this as HTMLElement).dataset?.testid === "artifact-tab-tool-row") {
      return { x: 0, y: 0, left: 0, top: 0, right: simulatedWidth, bottom: 40, width: simulatedWidth, height: 40, toJSON: () => ({}) } as DOMRect;
    }
    return realGetBoundingClientRect.call(this);
  };
  useRowPlanStore.setState({
    plan: MULTI_COLUMN_PLAN,
    layout: MULTI_COLUMN_LAYOUT,
    active: {},
    expanded: null,
    expandFold: false,
    moveSection: () => {},
  });
  signInReaderForTests(USER_ID);
  useAuthStore.setState({ accessToken: accessTokenFor(USER_ID) } as never);
  useServerStore.setState({ current: { ...ACME, role: "member" } as never });
  setArtifactShareHost(STUB_SHARE_HOST);
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
  });
});

afterEach(() => {
  cleanup();
  HTMLElement.prototype.getBoundingClientRect = realGetBoundingClientRect;
  useRowPlanStore.setState({ plan: null, layout: null, active: {}, expanded: null, expandFold: false, moveSection: null });
  setArtifactShareHost(null);
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  useAuthStore.setState({ user: null, accessToken: null } as never);
  signOutReaderForTests();
  localStorage.clear();
});

const noop = () => {};

function renderTabRow(options: {
  data?: ArtifactViewerData;
  width?: number;
  phone?: boolean;
  shownPath?: string | null;
  onHandFocus?: () => void;
} = {}) {
  const { data = baseData, width = 720, phone = false, shownPath = null, onHandFocus } = options;
  simulatedWidth = width;
  return render(
    <TestIntlProvider>
      <ToastProvider>
        <div tabIndex={-1} data-artifact-focus="">
          <ArtifactShownFileProvider path={shownPath} onShow={noop}>
            <ArtifactSurfaceProvider
              data={data}
              shownKey={`${data.card.version}#0`}
              onDeleted={noop}
              kind="viewer"
              phone={phone}
              fit={phone ? "sheet" : "measure"}
              onPickVersion={noop}
              onShowLatest={noop}
            >
              <ArtifactTabToolRow onHandFocus={onHandFocus} />
            </ArtifactSurfaceProvider>
          </ArtifactShownFileProvider>
        </div>
      </ToastProvider>
    </TestIntlProvider>,
  );
}

it("reuses today's title-less viewer header lead and suppresses real column-move items in ⋯", async () => {
  const data: ArtifactViewerData = {
    ...baseData,
    card: { ...baseData.card, version: 2, latestVersion: 4, pinned: true, settled: SETTLED_FIXTURE },
    files: [...baseData.files, { path: "charts/latency.html", kind: "html", size: 120, entry: false }],
  };

  // Sanity-check: in the same multi-column row plan, the legacy viewer actions DO render column moves.
  const legacy = render(
    <TestIntlProvider>
      <ArtifactShownFileProvider path={null} onShow={noop}>
        <ArtifactSurfaceProvider data={data} shownKey="2#0" onDeleted={noop} kind="viewer" phone={false} fit="measure" onPickVersion={noop} onShowLatest={noop}>
          <ArtifactViewerHeadActions fold={{ actions: false, shareWithLabel: true, expanded: false }} />
        </ArtifactSurfaceProvider>
      </ArtifactShownFileProvider>
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const legacyMenu = await screen.findByTestId("artifact-viewer-menu");
  expect(within(legacyMenu).getByTestId("column-move-left-artifact")).toBeTruthy();
  expect(within(legacyMenu).getByTestId("column-move-right-artifact")).toBeTruthy();
  legacy.unmount();

  const handFocus = vi.fn();
  renderTabRow({ data, width: 720, shownPath: "charts/latency.html", onHandFocus: handFocus });

  const row = screen.getByTestId("artifact-tab-tool-row");
  expect(within(row).getByTestId("artifact-tab-tool-row-actions")).toBeTruthy();
  expect(screen.queryByTestId("artifact-viewer-actions")).toBeNull();
  expect(within(row).getByTestId("artifact-version-badge")).toBeTruthy();
  expect(within(row).getByTestId("artifact-settled-tag")).toBeTruthy();
  expect(within(row).getByTestId("artifact-shown-file-path").textContent).toContain("latency.html");
  await waitFor(() => expect(within(row).getByTestId("artifact-backlinks-chip")).toBeTruthy());

  // Wide desktop row (>= 560px) renders labelled Share and object ⋯, omitting title/expand/close.
  expect(within(row).getByTestId("artifact-viewer-share").textContent).toContain("Share");
  expect(screen.queryByTestId("artifact-viewer-title")).toBeNull();
  expect(screen.queryByTestId("artifact-viewer-expand")).toBeNull();
  expect(screen.queryByTestId("artifact-viewer-close")).toBeNull();

  // Opening ⋯ exposes today's viewer menu items while genuinely suppressing Move Left / Move Right.
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const menu = await screen.findByTestId("artifact-viewer-menu");
  expect(within(menu).getByTestId("artifact-viewer-menu-copy-link")).toBeTruthy();
  expect(within(menu).getByTestId("artifact-viewer-menu-versions")).toBeTruthy();
  expect(within(menu).queryByTestId("column-move-left-artifact")).toBeNull();
  expect(within(menu).queryByTestId("column-move-right-artifact")).toBeNull();

  // Clicking a focus-handing menu item forwards `handFocus()` to the tab shell.
  fireEvent.click(within(menu).getByTestId("artifact-viewer-menu-files"));
  expect(handFocus).toHaveBeenCalledTimes(1);
});

it("uses icon-only Share on narrow desktop panes (< 560px) and folds Fork in Raft into ⋯ below 440px", async () => {
  const ownNarrow = renderTabRow({ width: 500 });
  expect(screen.getByTestId("artifact-viewer-share").textContent?.trim()).toBe("");
  ownNarrow.unmount();

  const outsiderData: ArtifactViewerData = {
    ...baseData,
    card: {
      ...baseData.card,
      home: { kind: "public" },
      fromAnotherServer: true,
    },
    capabilities: { comment: false, publish: false, delete: false },
  };

  const wideOutsider = renderTabRow({ data: outsiderData, width: 640 });
  expect(screen.getByTestId("artifact-viewer-fork")).toBeTruthy();
  expect(screen.getByTestId("artifact-viewer-share")).toBeTruthy();
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const wideMenu = await screen.findByTestId("artifact-viewer-menu");
  expect(within(wideMenu).getByTestId("artifact-viewer-menu-report-abuse")).toBeTruthy();
  expect(within(wideMenu).queryByTestId("artifact-viewer-menu-follow")).toBeNull();
  wideOutsider.unmount();

  renderTabRow({ data: outsiderData, width: 360 });
  expect(screen.queryByTestId("artifact-viewer-fork")).toBeNull();
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  await waitFor(() => expect(screen.getByTestId("artifact-viewer-menu-fork")).toBeTruthy());
});

const FOLLOWER_OWN: ArtifactAgentFollower = {
  id: "agent-remy",
  name: "remy",
  displayName: "Remy",
  avatarUrl: null,
  status: "active",
  serverId: ACME.id,
  serverName: ACME.name,
  serverSlug: ACME.slug,
  isCurrentServer: true,
  canRemove: true,
};

const FOLLOWER_OTHER: ArtifactAgentFollower = {
  id: "agent-peer",
  name: "scout",
  displayName: "Scout",
  avatarUrl: null,
  status: "active",
  serverId: "server-peer",
  serverName: "Partner Co",
  serverSlug: "partner",
  isCurrentServer: false,
  canRemove: false,
};

it("shows following agents in wide desktop head, omits × on non-removable rows, and supports remove + undo toast (#515)", async () => {
  let list: ArtifactAgentFollower[] = [FOLLOWER_OWN, FOLLOWER_OTHER];
  const removeSpy = vi.fn(async (_id, agentId: string) => {
    list = list.filter((a) => a.id !== agentId);
    return { removed: true, undoToken: "2026-12-10T08:00:00.000Z" };
  });
  const restoreSpy = vi.fn(async (_id, agentId: string, _token: string) => {
    if (agentId === FOLLOWER_OWN.id && !list.some((a) => a.id === FOLLOWER_OWN.id)) {
      list = [FOLLOWER_OWN, ...list];
    }
    return { restored: true };
  });

  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getAgentFollowers: async () => ({ agents: list, canManage: false }),
    removeAgentFollower: removeSpy,
    restoreAgentFollower: restoreSpy,
  });

  renderTabRow({ width: 720 });
  const trigger = await screen.findByTestId("artifact-followers-header-trigger");
  expect(trigger.textContent).toContain("2");

  // Open popover: two rows, × shown ONLY on Remy (`canRemove: true`), omitted on Scout (`canRemove: false`).
  fireEvent.click(trigger);
  const popover = await screen.findByTestId("artifact-followers-popover");
  const rows = within(popover).getAllByTestId("artifact-follower-row");
  expect(rows).toHaveLength(2);
  expect(within(rows[0]!).getByTestId("artifact-follower-remove")).toBeTruthy();
  expect(within(rows[1]!).queryByTestId("artifact-follower-remove")).toBeNull();
  expect(within(rows[1]!).getByTestId("artifact-follower-origin-server").textContent).toBe("Partner Co");

  // Remove Remy -> instant removal, Undo toast appears, count drops to 1.
  fireEvent.click(within(rows[0]!).getByTestId("artifact-follower-remove"));
  await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(baseData.card.id, FOLLOWER_OWN.id));
  await waitFor(() => expect(within(popover).getAllByTestId("artifact-follower-row")).toHaveLength(1));
  expect(trigger.textContent).toContain("1");

  // Click Undo in toast -> restore called with undoToken and Remy comes back.
  const undoBtn = await screen.findByRole("button", { name: "Undo" });
  fireEvent.click(undoBtn);
  await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith(baseData.card.id, FOLLOWER_OWN.id, "2026-12-10T08:00:00.000Z"));
  await waitFor(() => expect(trigger.textContent).toContain("2"));
});

it("folds Following agents into ⋯ right after Follow/Unfollow on narrow desktop (< 560px) and phone, and hides when empty (#515)", async () => {
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getAgentFollowers: async () => ({ agents: [FOLLOWER_OWN], canManage: true }),
    removeAgentFollower: async () => ({ removed: true, undoToken: "t1" }),
    restoreAgentFollower: async () => ({ restored: true }),
  });

  // 480px side column -> folded into ⋯ right after Follow/Unfollow.
  const narrow = renderTabRow({ width: 480 });
  await waitFor(() => expect(screen.queryByTestId("artifact-followers-header-trigger")).toBeNull());
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const narrowMenu = await screen.findByTestId("artifact-viewer-menu");
  const followItem = within(narrowMenu).getByTestId("artifact-viewer-menu-follow");
  const followersItem = within(narrowMenu).getByTestId("artifact-viewer-menu-followers");
  expect(Boolean(followItem.compareDocumentPosition(followersItem) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  fireEvent.click(followersItem);
  const narrowPopover = await screen.findByTestId("artifact-followers-popover");
  expect(within(narrowPopover).getAllByTestId("artifact-follower-row")).toHaveLength(1);
  narrow.unmount();

  // Phone layout -> also folded into ⋯.
  const phoneView = renderTabRow({ width: 390, phone: true });
  await waitFor(() => expect(screen.queryByTestId("artifact-followers-header-trigger")).toBeNull());
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const phoneMenu = await screen.findByTestId("artifact-viewer-menu");
  expect(within(phoneMenu).getByTestId("artifact-viewer-menu-followers")).toBeTruthy();
  phoneView.unmount();

  // 0 agents following -> neither header button nor ⋯ menu item shown.
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    backlinks: async () => backlinksFixture,
    getAgentFollowers: async () => ({ agents: [], canManage: true }),
  });
  const emptyView = renderTabRow({ width: 720 });
  await waitFor(() => expect(screen.queryByTestId("artifact-followers-header-trigger")).toBeNull());
  fireEvent.click(screen.getByTestId("artifact-viewer-menu-trigger"));
  const emptyMenu = await screen.findByTestId("artifact-viewer-menu");
  expect(within(emptyMenu).queryByTestId("artifact-viewer-menu-followers")).toBeNull();
  emptyView.unmount();
});
