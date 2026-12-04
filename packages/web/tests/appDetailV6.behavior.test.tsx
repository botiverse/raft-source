import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAuthStore } from "../src/store/authStore";
import { useLinkPreviewChoicesStore } from "../src/store/linkPreviewChoicesStore";
import { resetServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { APPS_PAGE_APP, planRow, withAppsPageAppColumn } from "../src/components/layout/rowPlan";
import { RowColumnSlotContext } from "../src/components/layout/rowColumnSlot";
import { useRowPlanStore } from "../src/components/layout/rowPlanStore";
import { resetColumnWidthStoreForTest } from "../src/store/columnWidthStore";
import { openAppUpdateReview } from "./helpers/appUpdateReview";
import { yoursCard } from "./helpers/appsYours";
import { stubPhoneWidth } from "./helpers/desktopWidth";
import { TestIntlProvider } from "./helpers/intl";
import { serveMarketplaceListingsFromAppRecords } from "./helpers/marketplaceListings";
import { McpAppDangerZone } from "../src/components/settings/mcpApps/McpAppDangerZone";
import type { McpAppView, McpConnectionView } from "../src/components/settings/mcpApps/mcpAppApi";

// App detail v6 (the installed App's detail): its intro, then "What it does
// in Raft" as the page's body (one row per thing the App adds, in two groups
// by who decides), then "Who can use it"; the two banners (an update to
// approve, then setup on the App's site) at the top; and no card-button
// address anywhere on the page.

serveMarketplaceListingsFromAppRecords();

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const ENDPOINT = "https://tracker.example.test/raft/actions";
const server: Server = {
  id: "server-1",
  name: "Launch Server",
  avatarUrl: null,
  slug: "launch",
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "pro",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-06-25T00:00:00.000Z",
};

function setViewer(role: Server["role"]) {
  useAuthStore.setState({ user: { id: "user-1", email: "owner@example.com", name: "Owner", displayName: "Owner" }, loading: false, initialized: true } as never);
  const current = { ...server, role };
  useServerStore.setState({ servers: [current], current, members: [], loading: false } as never);
}

afterEach(() => {
  cleanup();
  useRowPlanStore.setState({ plan: null, expanded: null, expandFold: false, active: {}, appsPageOpen: false });
  resetColumnWidthStoreForTest();
  window.localStorage.clear();
  Object.assign(api, originalApi);
  forgetMarketplaceRecords();
  resetServerFeatureFlagsForTests();
  useLinkPreviewChoicesStore.setState({ byViewer: {} });
});

type Bot = { offered: true; grant: "pending" | "granted" | "revoked"; handle: string; agentId?: string };

/** Tracker, another Server's App installed here. */
const tracker = ({ bot, approval, setup, record = {} }: { bot: Bot; approval: boolean; setup: boolean; record?: Record<string, unknown> }) => ({
  id: "tracker",
  serverId: "publisher-server",
  clientId: "tracker-key",
  appType: "third_party_global",
  publishStatus: "published",
  category: "Developer Tools",
  dataAccessSummary: null,
  publishRejectionReason: null,
  name: "Tracker",
  description: "Tracker files your agents' bugs.",
  whenToUse: null,
  homepageUrl: "https://tracker.example.test",
  returnUrl: "https://tracker.example.test/callback",
  agentManifestUrl: null,
  setupUrl: setup ? "https://tracker.example.test/setup" : null,
  setupDescription: null,
  allowedScopes: ["openid", "profile"],
  logoUrl: null,
  humanMarketplaceVisible: true,
  enableBot: true,
  bot,
  createdByUserId: "user-9",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  official: false,
  purpose: "",
  installationId: "tracker-install",
  installStatus: "active",
  botGrant: bot.grant,
  installedAt: "2026-10-01T00:00:00.000Z",
  marketplaceInstallBadge: { kind: "none" },
  publisherName: null,
  publisherServerName: "Acme",
  privateShared: false,
  appNotificationGroups: [],
  appNotificationEvents: [],
  appNotificationReviewPending: false,
  appNotificationPendingRevisionId: null,
  appNotificationPendingGroups: [],
  appNotificationPendingEvents: [],
  permissionApprovalRequired: approval,
  agentAccess: { allAgents: true, agentIds: ["agent-1", "agent-2"], exceptAgentIds: [], mode: "all", turnedOff: [] },
  ...record,
});

const installState = (approvalRequired: boolean, cards: CardState = "allowed") => ({
  installation_id: "tracker-install",
  status: "active",
  approved_request_revision_id: "perm-1",
  requested_groups: approvalRequired ? ["agent", "server"] : ["server"],
  requested_events: [],
  requested_scopes: ["openid", "profile"],
  approved_scopes: ["openid", "profile"],
  new_scopes: [],
  approved_groups: ["server"],
  subscribed_events: [],
  effective_groups: ["server"],
  effective_events: [],
  grant_revision: 1,
  subscription_revision: 1,
  app_review_pending: false,
  approval_required: approvalRequired,
  // Approve update's 4th kind (#16559): the address the App changed to, while it waits there.
  action_endpoint: cards === "endpoint_changed"
    ? { state: "endpoint_changed", current: `${ENDPOINT}/v2`, allowed: ENDPOINT }
    : { state: cards === "allowed" ? "allowed" : "not_allowed", current: ENDPOINT, allowed: cards === "allowed" ? ENDPOINT : null },
});

type CardState = "allowed" | "not_allowed" | "endpoint_changed";

function cardButtons(state: CardState) {
  return {
    card_buttons: {
      mode: "allow",
      state,
      action_endpoint: state === "endpoint_changed" ? `${ENDPOINT}/v2` : ENDPOINT,
      allowed_action_endpoint: state === "not_allowed" ? null : ENDPOINT,
      changed_at: state === "not_allowed" ? null : "2026-11-03T12:00:00.000Z",
      changed_by: state === "not_allowed" ? null : { type: "human", id: "user-2", name: "Jo" },
    },
  };
}

/**
 * The API for one installed App. A member's read of its card buttons is a
 * 404, as the server answers; the viewer's link-preview answer for it is
 * `preview` (and moves when they answer again).
 */
/** Ledger, a second installed App, for switching Apps in the open panel: it asks for the email too. */
const ledger = () => tracker({
  bot: { offered: true, grant: "revoked", handle: "ledger" },
  approval: false,
  setup: false,
  record: { id: "ledger", clientId: "ledger-key", name: "Ledger", installationId: "ledger-install", description: "Ledger keeps the books." },
});

function serveTracker({ manager = true, bot = { offered: true, grant: "pending", handle: "tracker" } as Bot, approval = false, setup = false, setupStatus = "pending" as "pending" | "complete", cards = "allowed" as CardState, preview = "allowed" as "allowed" | "declined", record = {} as Record<string, unknown>, setupFailures = 0, previewAnswerFails = false, withLedger = false, holdTrackerInstall = false } = {}) {
  let answer = preview;
  let setupReadsToFail = setupFailures;
  let currentBot = bot;
  const posts: string[] = [];
  const bodies: Array<{ url: string; body: unknown }> = [];
  const setupReads: string[] = [];
  // Tracker's installation read, held until `releaseTrackerInstall` (an answer arriving after another App's).
  let releaseTrackerInstall = () => {};
  const trackerInstallHeld = holdTrackerInstall ? new Promise<void>((resolve) => { releaseTrackerInstall = resolve; }) : null;
  api.get = (async (url: string) => {
    if (url === "/integrations/marketplace") return { data: [tracker({ bot: currentBot, approval, setup, record }), ...(withLedger ? [ledger()] : [])] };
    if (url === "/integrations/clients") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: [] } };
    if (url === "/integrations/link-preview-consents") {
      const apps = [{ id: "tracker", name: "Tracker", icon: null }, ...(withLedger ? [{ id: "ledger", name: "Ledger", icon: null }] : [])];
      return { data: answer === "allowed"
        ? { allowed: apps.map((app) => ({ app, granted_at: "2026-11-01T00:00:00.000Z" })), declined: [] }
        : { allowed: [], declined: apps.map((app) => ({ app, declined_at: "2026-11-01T00:00:00.000Z" })) } };
    }
    if (url === "/integrations/marketplace/ledger/install/app-notifications") {
      return { data: { ...installState(false, "allowed"), installation_id: "ledger-install", approved_scopes: ["openid", "email"], requested_scopes: ["openid", "email"] } };
    }
    if (url === "/integrations/clients/ledger/action-endpoint") return { data: cardButtons("allowed") };
    if (url === "/integrations/marketplace/tracker/install/app-notifications") {
      if (trackerInstallHeld) await trackerInstallHeld;
      return { data: installState(approval, cards) };
    }
    if (url === "/integrations/clients/tracker/action-endpoint") {
      if (!manager) throw { response: { status: 404, data: { error: "not found" } } };
      return { data: cardButtons(cards) };
    }
    if (url === "/integrations/clients/tracker/setup") {
      setupReads.push(url);
      if (setupReadsToFail > 0) {
        setupReadsToFail -= 1;
        throw { response: { status: 503, data: { error: "unavailable" } } };
      }
      return { data: {
        status: setupStatus,
        url: manager ? "https://tracker.example.test/setup" : null,
        description: "Connect your GitHub organization first.",
        revision: 1,
        completedAt: setupStatus === "complete" ? "2026-11-02T00:00:00.000Z" : null,
        canConfigure: manager,
      } };
    }
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    posts.push(url);
    bodies.push({ url, body });
    if (url === "/feature-flags/evaluate") return { data: { enabled: false } };
    if (previewAnswerFails && url.includes("/link-preview-")) throw { response: { status: 503, data: { error: "unavailable" } } };
    if (url.endsWith("/link-preview-decline")) answer = "declined";
    if (url.endsWith("/link-preview-consent")) answer = "allowed";
    if (url === "/integrations/clients/tracker/install/bot") {
      currentBot = { offered: true, grant: "revoked", handle: "tracker" };
      return { data: { botGrant: "revoked", bot: { agentId: "bot-agent", handle: "tracker" } } };
    }
    return { data: {} };
  }) as typeof api.post;
  return { posts, bodies, setupReads, releaseTrackerInstall: () => releaseTrackerInstall() };
}

async function openTracker(entry = "/s/launch/apps"): Promise<HTMLElement> {
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <IntegrationsSection variant="page" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  // The page opens on Yours (a member's page is Yours alone, with no scope switch).
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Tracker");
  // As a press does in a browser: the card has focus as the details open (jsdom's click doesn't move it).
  yoursCard(yours, "Tracker").focus();
  fireEvent.click(yoursCard(yours, "Tracker"));
  return screen.findByTestId("connected-app-detail-body");
}

/** `a` comes before `b` in the page. */
function before(a: Element, b: Element): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

test("the detail reads intro, then What it does in Raft, then Who can use it", async () => {
  setViewer("owner");
  serveTracker();
  const body = await openTracker();
  const about = within(body).getByTestId("connected-app-installed-about");
  const inRaft = within(body).getByTestId("connected-app-in-raft");
  const usage = await within(body).findByTestId("connected-app-usage");
  assert.equal(about.textContent, "Tracker files your agents' bugs.");
  assert.ok(before(about, inRaft), "intro before What it does in Raft");
  assert.ok(before(inRaft, usage), "What it does in Raft before Who can use it");
  assert.equal(within(inRaft).getByRole("heading").textContent, "What it does in Raft");
  // Who can use it has only which agents can (the bot is not there any more).
  assert.equal(within(body).getByRole("heading", { name: "Introduction" }).id, about.closest("section")?.getAttribute("aria-labelledby"));
  // Its range: Available to, All agents (#proj-apps:#102; the agents' rows: installedAppAgentAccess.behavior.test.tsx).
  assert.equal(within(usage).getByTestId("agent-access-scope").getAttribute("data-mode"), "all");
  assert.equal(within(usage).getByRole("radio", { name: "All agents" }).getAttribute("aria-checked"), "true");
  assert.ok(within(usage).queryByTestId("connected-app-bot-section") === null);
});

test("the server group holds the bot, card buttons and agent tools; the viewer's link previews are under Only for you", async () => {
  setViewer("owner");
  serveTracker();
  const body = await openTracker();
  const serverGroup = within(body).getByRole("group", { name: "For the whole server" });
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });

  const bot = within(serverGroup).getByTestId("connected-app-bot-section");
  // An App as a sender: "Posts as @handle", its own account in Raft; never a "bot" (raft-design terminology.md).
  assert.match(bot.textContent ?? "", /Posts as @tracker/u);
  assert.match(bot.textContent ?? "", /Tracker’s own account in Raft/u);
  assert.doesNotMatch(bot.textContent ?? "", /\bbot\b/iu);
  assert.equal(within(bot).getByTestId("connected-app-bot-state").textContent, "Not added");
  assert.ok(within(bot).getByRole("button", { name: "Add" }));
  // No separate banner for the bot any more: its row is where it is added.
  assert.ok(screen.queryByTestId("connected-app-bot-pending-banner") === null);

  const cards = await within(serverGroup).findByTestId("connected-app-card-buttons-row");
  assert.equal(within(cards).getByRole("switch", { name: "Card buttons" }).getAttribute("aria-checked"), "true");
  assert.equal(within(cards).getByTestId("connected-app-card-buttons-status").textContent, "Allowed by Jo on Nov 3, 2026");
  assert.ok(within(serverGroup).getByTestId("connected-app-agent-tools-row"));

  const preview = within(yourGroup).getByTestId("link-preview-app-choice");
  assert.equal(within(preview).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true");
  assert.match(preview.textContent ?? "", /When on, Raft sends who you are to Tracker/u);
  assert.ok(within(serverGroup).queryByTestId("link-preview-app-choice") === null);
});

test("an added bot's row has Remove for an admin, which asks first", async () => {
  setViewer("admin");
  serveTracker({ bot: { offered: true, grant: "granted", handle: "tracker", agentId: "bot-agent" } });
  const body = await openTracker();
  const bot = within(body).getByTestId("connected-app-bot-section");
  assert.equal(within(bot).getByTestId("connected-app-bot-state").textContent, "Added to server");
  assert.ok(within(bot).queryByRole("button", { name: "Add" }) === null);
  fireEvent.click(within(bot).getByRole("button", { name: "Remove" }));
  assert.ok(await screen.findByText("Remove @tracker?"));
});

test("a member reads what each thing is: no bot state, no Add or Remove, no card-button switch, Who can use it read-only", async () => {
  setViewer("member");
  serveTracker({ manager: false });
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  const bot = within(body).getByTestId("connected-app-bot-section");
  assert.ok(within(bot).queryByTestId("connected-app-bot-state") === null);
  assert.ok(within(bot).queryByRole("button") === null);
  assert.ok(within(body).queryByTestId("connected-app-card-buttons-row") === null);
  // The range is read-only for a member (their own agents' switches: installedAppAgentAccess.behavior.test.tsx).
  const usage = within(body).getByTestId("connected-app-usage");
  assert.equal(within(usage).getByTestId("agent-access-scope").textContent, "Available toAll agents. An owner or admin chooses.");
  assert.ok(within(usage).queryByRole("radio") === null);
  // Their own link previews are theirs to switch.
  assert.ok(within(yourGroup).getByRole("switch", { name: "Link previews" }));
});

test("the link-preview switch answers at once: off declines, on allows again", async () => {
  setViewer("owner");
  const { posts } = serveTracker();
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  fireEvent.click(within(yourGroup).getByRole("switch", { name: "Link previews" }));
  await waitFor(() => assert.ok(posts.includes("/integrations/clients/tracker/link-preview-decline")));
  await waitFor(() => assert.equal(within(yourGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "false"));
  fireEvent.click(within(yourGroup).getByRole("switch", { name: "Link previews" }));
  await waitFor(() => assert.ok(posts.includes("/integrations/clients/tracker/link-preview-consent")));
  await waitFor(() => assert.equal(within(yourGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true"));
});

test("no card-button address in What it does in Raft, and a changed one is not allowed again there: Approve update has it", async () => {
  setViewer("owner");
  serveTracker({ cards: "endpoint_changed", approval: true });
  const body = await openTracker();
  const cards = await within(body).findByTestId("connected-app-card-buttons-row");
  // The new address shows only in Approve update's review (its 4th kind, the dialog the update's banner opens),
  // the one place it is approved.
  const banner = await within(body).findByTestId("app-update-pending");
  assert.equal(banner.getAttribute("data-app-update-kinds"), "groups endpoint");
  assert.equal(document.body.textContent?.includes("tracker.example.test/raft/actions"), false);
  const review = await openAppUpdateReview();
  assert.equal(review.textContent?.includes("tracker.example.test/raft/actions/v2"), true);
  fireEvent.click(within(review).getByRole("button", { name: "Not now" }));
  await waitFor(() => assert.ok(screen.queryByTestId("app-update-review") === null));
  assert.equal(cards.getAttribute("data-card-buttons"), "endpoint_changed");
  assert.match(cards.textContent ?? "", /Waiting for update approval/u);
  assert.equal(within(cards).getByTestId("connected-app-card-buttons-status").textContent,
    "This update changes where the buttons send presses. Until you approve it, they only open links.");
  assert.ok(screen.queryByRole("button", { name: "Allow again" }) === null);
  assert.ok(document.querySelector("[data-card-buttons-endpoint]") === null);
  assert.equal(document.body.textContent?.includes("tracker.example.test/raft/actions"), false);
});

test("turning on card buttons that were never allowed confirms without an address", async () => {
  setViewer("owner");
  serveTracker({ cards: "not_allowed" });
  const body = await openTracker();
  const cards = await within(body).findByTestId("connected-app-card-buttons-row");
  const toggle = within(cards).getByRole("switch", { name: "Card buttons" });
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  fireEvent.click(toggle);
  const confirm = await screen.findByTestId("connected-app-card-buttons-allow-confirm");
  const dialog = confirm.closest('[role="dialog"], [role="alertdialog"]') as HTMLElement;
  assert.match(dialog.textContent ?? "", /Raft sends the press, and who pressed it, to Tracker\./u);
  assert.equal(document.body.textContent?.includes("tracker.example.test/raft/actions"), false);
});

test("both banners show at once: the update waiting for approval first, then setup on the App's site, over the intro", async () => {
  setViewer("owner");
  serveTracker({ approval: true, setup: true });
  const body = await openTracker();
  const update = await within(body).findByTestId("app-update-pending");
  const setup = await within(body).findByTestId("app-installation-setup");
  assert.ok(before(update, setup), "Approve update before setup");
  assert.ok(before(setup, within(body).getByTestId("connected-app-installed-about")), "the banners before the intro");
});

test("a changed card-button address waits in Approve update even before the list says so (#wg-apps-ux:#35): no Allow again; the switch stays on and turning it off withdraws", async () => {
  setViewer("owner");
  // The list read hasn't caught up (no update flagged); the row's own read says endpoint_changed.
  serveTracker({ cards: "endpoint_changed" });
  const body = await openTracker();
  const cards = await within(body).findByTestId("connected-app-card-buttons-row");
  assert.match(cards.textContent ?? "", /Waiting for update approval/u);
  assert.equal(within(cards).getByTestId("connected-app-card-buttons-status").textContent,
    "This update changes where the buttons send presses. Until you approve it, they only open links.");
  const toggle = within(cards).getByRole("switch", { name: "Card buttons" });
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  fireEvent.click(toggle);
  assert.ok(await screen.findByTestId("connected-app-card-buttons-revoke-confirm"));
  assert.ok(screen.queryByTestId("connected-app-card-buttons-allow-confirm") === null, "no Allow again");
  assert.equal(document.body.textContent?.includes("tracker.example.test/raft/actions"), false);
});

test("setup to finish is one banner: Finish setting up at the site, the publisher's words, and a link there", async () => {
  setViewer("owner");
  serveTracker({ setup: true });
  const body = await openTracker();
  const setup = await within(body).findByTestId("app-installation-setup");
  await waitFor(() => assert.equal(setup.getAttribute("data-setup-status"), "pending"));
  assert.match(setup.textContent ?? "", /Finish setting up at tracker\.example\.test\./u);
  assert.match(setup.textContent ?? "", /Connect your GitHub organization first\./u);
  const link = within(setup).getByRole("link", { name: /Go to tracker\.example\.test/u });
  assert.equal(link.getAttribute("href"), "https://tracker.example.test/setup");
  assert.equal(link.getAttribute("target"), "_blank");
});

test("setup someone else has to finish: no link, who can; and nothing once it is set up", async () => {
  setViewer("member");
  serveTracker({ manager: false, setup: true });
  const body = await openTracker();
  const setup = await within(body).findByTestId("app-installation-setup");
  await waitFor(() => assert.match(setup.textContent ?? "", /Ask a Server administrator to complete configuration\./u));
  assert.ok(within(setup).queryByRole("link") === null);
  cleanup();
  forgetMarketplaceRecords();

  setViewer("owner");
  serveTracker({ setup: true, setupStatus: "complete" });
  const served = api.get;
  let setupRead = false;
  api.get = (async (url: string, ...rest: unknown[]) => {
    const answer = await (served as (u: string, ...r: unknown[]) => Promise<unknown>)(url, ...rest);
    if (url.endsWith("/setup")) setupRead = true;
    return answer;
  }) as typeof api.get;
  const again = await openTracker();
  await waitFor(() => assert.ok(setupRead));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(within(again).queryByTestId("app-installation-setup") === null);
});

/** The router as the page sees it: its address and history, for Back and Forward. */
const router: { navigate: NavigateFunction | null; search: string; searches: string[] } = { navigate: null, search: "", searches: [] };

function RouterProbe() {
  const navigate = useNavigate();
  const { search } = useLocation();
  useEffect(() => {
    router.navigate = navigate;
  }, [navigate]);
  useEffect(() => {
    router.search = search;
    router.searches.push(search);
  }, [search]);
  return null;
}

/**
 * MainLayout's row as far as the Apps page uses it: the list in the conversation's column, the slot a page's own
 * column is portaled into, and the plan ChannelSideArea publishes (rowPlan): the row's `available` width, the
 * details' column while it stands in the row (rowPlanStore `appsPageOpen`), and what is expanded.
 */
function RowHarness({ available, children }: { available: number; children: ReactNode }) {
  const appsPageOpen = useRowPlanStore((s) => s.appsPageOpen);
  const expanded = useRowPlanStore((s) => s.expanded);
  useLayoutEffect(() => {
    const plan = planRow({
      available,
      conversation: { saved: available - (appsPageOpen ? 400 : 0), contentMin: 360 },
      thread: null,
      columns: appsPageOpen ? withAppsPageAppColumn([], { saved: 400, contentMin: 320 }) : [],
      expanded,
      expandFold: false,
      wasFolded: false,
    });
    useRowPlanStore.setState({ plan, ...(plan.expanded === null && expanded !== null ? { expanded: null } : {}) });
  }, [appsPageOpen, available, expanded]);
  return (
    <div data-testid="thread-layout-container">
      <div data-testid="thread-main-column" data-main-column="">
        <RowColumnSlotContext.Provider value={slotHost}>{children}</RowColumnSlotContext.Provider>
      </div>
      <div ref={(node) => { if (node && slotHost.parentElement !== node) node.appendChild(slotHost); }} className="contents" />
    </div>
  );
}

let slotHost = document.createElement("div");

function renderApps(entry: string, { row }: { row?: number } = {}) {
  router.searches = [];
  slotHost = document.createElement("div");
  slotHost.setAttribute("data-testid", "row-column-slot");
  const page = (
    <MemoryRouter initialEntries={[entry]}>
      <RouterProbe />
      <IntegrationsSection variant="page" />
    </MemoryRouter>
  );
  render(<TestIntlProvider>{row ? <RowHarness available={row}>{page}</RowHarness> : page}</TestIntlProvider>);
}

/** The Apps page in a desktop row of `row` px, with Tracker's card pressed. */
async function openInRow(row = 1200, entry = "/s/launch/apps"): Promise<HTMLElement> {
  renderApps(entry, { row });
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Tracker");
  yoursCard(yours, "Tracker").focus();
  fireEvent.click(yoursCard(yours, "Tracker"));
  return screen.findByTestId("app-detail-panel");
}

const panelOf = () => screen.getByTestId("app-detail-panel");
const trackerCard = () => yoursCard(screen.getByTestId("connected-apps-yours-tab"), "Tracker");

test("beside the list the details are a column of the row: the detail column's width, a resize handle, the App's icon and name, Expand before Close", async () => {
  setViewer("owner");
  serveTracker();
  const panel = await openInRow();
  // A column of MainLayout's row, right after the list's (as the Tasks page's task): not a dialog, the list in reach.
  const column = within(screen.getByTestId("row-column-slot")).getByTestId("app-detail-column");
  assert.equal(column.getAttribute("data-row-column"), APPS_PAGE_APP);
  assert.equal(column.style.width, "400px");
  assert.ok(column.contains(panel));
  assert.equal(useRowPlanStore.getState().appsPageOpen, true);
  assert.ok(screen.getByRole("region", { name: "Tracker" }) === panel);
  assert.ok(screen.queryByRole("dialog") === null);
  assert.equal(screen.getByTestId("apps-page-list").hasAttribute("inert"), false);
  assert.ok(within(column).getByRole("separator"));
  assert.ok(panel.contains(document.activeElement), "focus moved into the panel");
  // Its head: the App's icon, its name, then the window controls, Expand right before Close.
  const head = panel.querySelector<HTMLElement>("[data-slot='panel-header']")!;
  assert.ok(head.querySelector("[data-icon-kind='avatar']"), "the App's icon");
  const expand = within(panel).getByRole("button", { name: "Expand" });
  const close = within(panel).getByRole("button", { name: "Close installed app details" });
  assert.equal(expand.getAttribute("aria-pressed"), "false");
  assert.ok(before(expand, close));
  // The open App's card shows selected.
  assert.ok(trackerCard().closest("[data-selected]"), "selected");
  assert.equal(trackerCard().getAttribute("aria-current"), "true");

  fireEvent.click(close);
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  assert.equal(useRowPlanStore.getState().appsPageOpen, false);
  await waitFor(() => assert.ok(document.activeElement === trackerCard(), "focus"));
  assert.ok(trackerCard().closest("[data-selected]") === null);
});

test("the column is resized from its seam and its width is remembered (the detail column's, shared with the profile)", async () => {
  setViewer("owner");
  serveTracker();
  await openInRow();
  const handle = within(screen.getByTestId("app-detail-column")).getByRole("separator");
  handle.focus();
  // Its left edge: Left widens it by a step, saved at once.
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  await waitFor(() => assert.equal(screen.getByTestId("app-detail-column").style.width, "416px"));
  assert.equal(window.localStorage.getItem("slock:profilePanelWidth"), "416");
  // Home: down to the row's 160.
  fireEvent.keyDown(handle, { key: "Home" });
  await waitFor(() => assert.equal(screen.getByTestId("app-detail-column").style.width, "160px"));
  // A double click: its default width again.
  fireEvent.doubleClick(handle);
  await waitFor(() => assert.equal(screen.getByTestId("app-detail-column").style.width, "400px"));
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  await waitFor(() => assert.equal(screen.getByTestId("app-detail-column").style.width, "416px"));

  // Closed and opened again (another visit to the page): the width it was left at.
  cleanup();
  forgetMarketplaceRecords();
  useRowPlanStore.setState({ plan: null, appsPageOpen: false });
  serveTracker();
  await openInRow();
  assert.equal(screen.getByTestId("app-detail-column").style.width, "416px");
});

test("Expand fills the row and leaves the list a strip; Escape restores the row first, then closes; the next opening starts unexpanded", async () => {
  setViewer("owner");
  serveTracker();
  const panel = await openInRow();
  // The list's head has the row's Expand too while the details stand beside it.
  assert.ok(within(screen.getByTestId("apps-page-list")).getByTestId("apps-page-list-expand"));
  fireEvent.click(within(panel).getByRole("button", { name: "Expand" }));
  await waitFor(() => assert.equal(panelOf().getAttribute("data-expanded"), "true"));
  assert.equal(useRowPlanStore.getState().expanded, APPS_PAGE_APP);
  // Rule 5: the details' column fills the row, the list's column is 160.
  assert.deepEqual(useRowPlanStore.getState().plan?.widths, [160, 1040]);
  const restore = within(panelOf()).getByRole("button", { name: "Restore" });
  assert.equal(restore.getAttribute("aria-pressed"), "true");

  // Escape, with focus in the panel: first the row as it was (the row's Escape, before the panel's), then the panel closes.
  restore.focus();
  fireEvent.keyDown(restore, { key: "Escape" });
  await waitFor(() => assert.equal(panelOf().getAttribute("data-expanded"), "false"));
  assert.equal(useRowPlanStore.getState().expanded, null);
  fireEvent.keyDown(document.activeElement ?? panelOf(), { key: "Escape" });
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  await waitFor(() => assert.ok(document.activeElement === trackerCard(), "focus"));

  // Expanded, then closed by ×: the row forgets it, so the next App opens at its width.
  fireEvent.click(trackerCard());
  fireEvent.click(within(await screen.findByTestId("app-detail-panel")).getByRole("button", { name: "Expand" }));
  await waitFor(() => assert.equal(panelOf().getAttribute("data-expanded"), "true"));
  fireEvent.click(within(panelOf()).getByRole("button", { name: "Close installed app details" }));
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  await waitFor(() => assert.equal(useRowPlanStore.getState().expanded, null));
  fireEvent.click(trackerCard());
  await waitFor(() => assert.equal(panelOf().getAttribute("data-expanded"), "false"));
});

test("the list's Expand gives it the row and leaves the details a strip", async () => {
  setViewer("owner");
  serveTracker();
  await openInRow();
  fireEvent.click(screen.getByTestId("apps-page-list-expand"));
  await waitFor(() => assert.equal(useRowPlanStore.getState().expanded, "conversation"));
  assert.deepEqual(useRowPlanStore.getState().plan?.widths, [1040, 160]);
  assert.equal(panelOf().getAttribute("data-expanded"), "false");
});

test("Escape with focus outside the panel is not the panel's", async () => {
  setViewer("owner");
  serveTracker();
  await openInRow();
  const search = screen.getByRole("searchbox", { name: "Search connected apps" });
  search.focus();
  fireEvent.keyDown(search, { key: "Escape" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(screen.getByTestId("app-detail-panel"));
});

test("in a row under 720px the details cover the list (still mounted, out of reach) with Back, and no Expand or ×", async () => {
  setViewer("owner");
  serveTracker();
  const panel = await openInRow(680);
  assert.equal(panel.getAttribute("data-placement"), "cover");
  assert.ok(screen.getByTestId("app-detail-cover").contains(panel));
  assert.ok(screen.queryByTestId("app-detail-column") === null);
  assert.equal(useRowPlanStore.getState().appsPageOpen, false, "not a column of the row");
  const list = screen.getByTestId("apps-page-list");
  assert.equal(list.hasAttribute("inert"), true);
  assert.ok(within(list).getByTestId("connected-apps-yours-tab"), "the list stays mounted under it");
  assert.ok(within(panel).queryByRole("button", { name: "Expand" }) === null);
  assert.ok(within(panel).queryByRole("button", { name: "Close installed app details" }) === null);
  fireEvent.click(within(panel).getByTestId("app-detail-panel-back"));
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  assert.equal(list.hasAttribute("inert"), false);
  await waitFor(() => assert.ok(document.activeElement === trackerCard(), "focus"));
});

test("on a phone the details are the page over the list, with Back and no Expand", async () => {
  const restore = stubPhoneWidth();
  try {
    setViewer("owner");
    serveTracker();
    const panel = await openInRow();
    assert.equal(panel.getAttribute("data-placement"), "cover");
    assert.equal(screen.getByTestId("apps-page-list").hasAttribute("inert"), true, "the list is hidden under it");
    assert.ok(within(panel).queryByRole("button", { name: "Expand" }) === null);
    assert.ok(within(panel).getByTestId("app-detail-panel-back"));
  } finally {
    restore();
  }
});

test("opening an App pushes its address; Back closes it, Forward opens it again; × goes back to the list", async () => {
  setViewer("owner");
  serveTracker();
  await openInRow();
  await waitFor(() => assert.equal(router.search, "?installed_app=tracker"));
  // Back (the browser's, a phone's system Back): the list, the details closed.
  await act(async () => {
    await router.navigate?.(-1);
  });
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  assert.equal(router.search, "");
  // Forward: the same App again.
  await act(async () => {
    await router.navigate?.(1);
  });
  assert.ok(await screen.findByRole("region", { name: "Tracker" }));
  // × closes it with Back, so no entry is left over: Back from here leaves the page's first entry alone.
  fireEvent.click(within(panelOf()).getByRole("button", { name: "Close installed app details" }));
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  await waitFor(() => assert.equal(router.search, ""));
  assert.deepEqual(router.searches, ["", "?installed_app=tracker", "", "?installed_app=tracker", ""]);
});

test("a link to an installed App opens its panel and keeps its address; closing it gives focus to the App's card", async () => {
  setViewer("owner");
  serveTracker();
  renderApps("/s/launch/apps?installed_app=tracker", { row: 1200 });
  const panel = await screen.findByRole("region", { name: "Tracker" });
  await waitFor(() => assert.ok(panel.contains(document.activeElement)));
  assert.equal(router.search, "?installed_app=tracker");
  // Nothing opened it here: × takes the App out of the address in place, and focus goes to its card, not the page.
  fireEvent.click(within(panel).getByRole("button", { name: "Close installed app details" }));
  await waitFor(() => assert.ok(screen.queryByTestId("app-detail-panel") === null));
  await waitFor(() => assert.equal(router.search, ""));
  await waitFor(() => assert.ok(document.activeElement === trackerCard(), "focus"));
});

test("the bot add link opens the App on its Bot row, which takes focus; the App's address takes the link's place", async () => {
  setViewer("owner");
  serveTracker();
  renderApps("/s/launch/apps?app_bot=tracker-key", { row: 1200 });
  const bot = await screen.findByTestId("connected-app-bot-section");
  assert.ok(screen.getByRole("region", { name: "Tracker" }).contains(bot));
  await waitFor(() => assert.ok(document.activeElement === bot, "focus"));
  await waitFor(() => assert.equal(router.search, "?installed_app=tracker"));
});

test("a link to an App this Server doesn't have opens nothing and leaves the address", async () => {
  setViewer("owner");
  serveTracker();
  renderApps("/s/launch/apps?installed_app=nope&keep=1", { row: 1200 });
  await within(await screen.findByTestId("connected-apps-yours-tab")).findByText("Tracker");
  await waitFor(() => assert.equal(router.search, "?keep=1"));
  assert.ok(screen.queryByTestId("app-detail-panel") === null);
});

test("switching Apps in the open panel starts the next afresh: no earlier answer's status, no earlier App's late read", async () => {
  setViewer("owner");
  const fixture = serveTracker({ previewAnswerFails: true, withLedger: true, holdTrackerInstall: true });
  const panel = await openInRow();
  // Tracker's link-preview answer fails and says so.
  const yourGroup = await within(panel).findByRole("group", { name: "Only for you" });
  fireEvent.click(within(yourGroup).getByRole("switch", { name: "Link previews" }));
  await waitFor(() => assert.match(within(yourGroup).getByTestId("link-preview-app-switch-status").textContent ?? "", /Couldn’t revoke Tracker/u));
  // Ledger opens in the same panel (one panel), before Tracker's installation read answers.
  fireEvent.click(yoursCard(screen.getByTestId("connected-apps-yours-tab"), "Ledger"));
  const ledgerPanel = await screen.findByRole("region", { name: "Ledger" });
  assert.equal(screen.getAllByTestId("app-detail-panel").length, 1);
  const ledgerGroup = await within(ledgerPanel).findByRole("group", { name: "Only for you" });
  assert.equal(within(ledgerGroup).getByTestId("link-preview-app-switch-status").textContent, "", "Tracker's failure is not Ledger's");
  assert.equal(within(ledgerGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true");
  const sees = await within(ledgerPanel).findByTestId("connected-app-privacy-sees");
  assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-sees-line").map((line) => line.textContent), ["Your email address"]);
  // Tracker's read lands late: Ledger's card keeps Ledger's.
  await act(async () => {
    fixture.releaseTrackerInstall();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(within(screen.getByTestId("connected-app-privacy-sees")).getAllByTestId("connected-app-privacy-sees-line").map((line) => line.textContent), ["Your email address"]);
  assert.equal(router.search, "?installed_app=ledger");
});

test("the account an App posts as: while it is offered or added, its Privacy card says where it reads messages and files", async () => {
  setViewer("owner");
  serveTracker({ bot: { offered: true, grant: "granted", handle: "tracker", agentId: "bot-agent" } });
  const body = await openTracker();
  const sees = await within(body).findByTestId("connected-app-privacy-sees");
  assert.equal(within(sees).getByTestId("connected-app-privacy-messages").textContent, "MessagesOnly in channels @tracker is invited to, and DMs sent to it");
  assert.equal(within(sees).getByTestId("connected-app-privacy-messages").getAttribute("data-yes"), "true");
  cleanup();
  forgetMarketplaceRecords();
  // Declined or removed: no account here, so it can't see them.
  serveTracker({ bot: { offered: true, grant: "revoked", handle: "tracker" } });
  const again = await openTracker();
  const card = await within(again).findByTestId("connected-app-privacy-sees");
  assert.equal(within(card).getByTestId("connected-app-privacy-messages").textContent, "MessagesCan’t see");
  assert.equal(within(card).getByTestId("connected-app-privacy-files").textContent, "FilesCan’t see");
});

test("an update's new login scopes are marked awaiting approval, as its new data groups are", async () => {
  setViewer("owner");
  serveTracker({ approval: true });
  const api0 = api.get;
  api.get = (async (url: string, config?: unknown) => {
    const answer = await api0(url, config as never);
    if (url === "/integrations/marketplace/tracker/install/app-notifications") {
      return { data: { ...(answer as { data: object }).data, requested_scopes: ["openid", "profile", "email"] } };
    }
    return answer;
  }) as typeof api.get;
  const body = await openTracker();
  const sees = await within(body).findByTestId("connected-app-privacy-sees");
  await waitFor(() => assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-sees-line").map((line) => line.textContent),
    ["Your name and avatar", "Your email addressAwaiting approval"]));
});

test("a bot no one decided on can be declined: Don't add, beside Add, declines it", async () => {
  setViewer("owner");
  const { posts, bodies } = serveTracker();
  const body = await openTracker();
  const bot = within(body).getByTestId("connected-app-bot-section");
  fireEvent.click(within(bot).getByRole("button", { name: "Don’t add" }));
  await waitFor(() => assert.ok(posts.includes("/integrations/clients/tracker/install/bot")));
  // It declines (revoke), so the Marketplace stops offering it; it never adds.
  assert.deepEqual(bodies.filter((entry) => entry.url === "/integrations/clients/tracker/install/bot").map((entry) => entry.body), [{ action: "revoke" }]);
  // Declined: Add stays (it can still be added), Don't add goes.
  await waitFor(() => assert.equal(within(body).getByTestId("connected-app-bot-section").getAttribute("data-bot-grant"), "revoked"));
  assert.ok(within(body).getByRole("button", { name: "Add" }));
  assert.ok(within(body).queryByRole("button", { name: "Don’t add" }) === null);
});

test("an added bot's handle opens its profile and says so", async () => {
  setViewer("owner");
  serveTracker({ bot: { offered: true, grant: "granted", handle: "tracker", agentId: "bot-agent" } });
  const body = await openTracker();
  const link = within(body).getByTestId("connected-app-bot-profile");
  assert.equal(link.textContent, "@tracker");
  assert.equal(link.getAttribute("aria-label"), "Open @tracker's profile");
});

test("setup that can't be read says so, and Retry reads it again", async () => {
  setViewer("owner");
  const { setupReads } = serveTracker({ setup: true, setupFailures: 1 });
  const body = await openTracker();
  const setup = await within(body).findByTestId("app-installation-setup");
  await waitFor(() => assert.equal(setup.getAttribute("data-setup-status"), "error"));
  const reads = setupReads.length;
  fireEvent.click(within(setup).getByRole("button", { name: "Retry" }));
  await waitFor(() => assert.equal(within(body).getByTestId("app-installation-setup").getAttribute("data-setup-status"), "pending"));
  assert.ok(setupReads.length > reads);
});

test("setup a member can't finish: the publisher's words and who can, on lines of their own", async () => {
  setViewer("member");
  serveTracker({ manager: false, setup: true });
  const body = await openTracker();
  const setup = await within(body).findByTestId("app-installation-setup");
  await waitFor(() => assert.ok(within(setup).getByTestId("app-setup-admin-required")));
  assert.equal(within(setup).getByTestId("app-setup-description").textContent, "Connect your GitHub organization first.");
  assert.equal(within(setup).getByTestId("app-setup-admin-required").textContent, "Ask a Server administrator to complete configuration.");
});

test("a link-preview answer that fails puts the switch back and says why", async () => {
  setViewer("owner");
  serveTracker({ previewAnswerFails: true });
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  fireEvent.click(within(yourGroup).getByRole("switch", { name: "Link previews" }));
  const status = await within(yourGroup).findByTestId("link-preview-app-switch-status");
  await waitFor(() => assert.match(status.textContent ?? "", /Couldn’t revoke|Couldn't revoke/u));
  assert.equal(within(yourGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true");
  // Where all the viewer's link previews are.
  const all = within(yourGroup).getByTestId("connected-app-link-previews-all");
  assert.equal(within(all).getByRole("link", { name: "Settings › App authorizations" }).getAttribute("href"), "/s/launch/settings/app-authorizations");
});

test("Privacy and permissions: what it can see for an admin, what it keeps for everyone; then Basic information", async () => {
  setViewer("owner");
  serveTracker({ approval: true, record: { whenToUse: "File a bug when a test fails.", dataAccessSummary: "Bug reports and their comments.", updatedAt: "2026-11-03T12:00:00.000Z" } });
  const body = await openTracker();
  // The tagline under the name: the App's own line on when to use it.
  assert.equal(within(body).getByTestId("connected-app-installed-tagline").textContent, "File a bug when a test fails.");
  const sees = await within(body).findByTestId("connected-app-privacy-sees");
  // The design's lines: openid (signed in) has none of its own.
  assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-sees-line").map((line) => line.textContent),
    ["Your name and avatar"]);
  // Its account here (offered, not yet decided) reads where it is invited and what is sent to it: not "Can't see".
  assert.equal(within(sees).getByTestId("connected-app-privacy-messages").textContent, "MessagesOnly in channels @tracker is invited to, and DMs sent to it");
  assert.equal(within(sees).getByTestId("connected-app-privacy-files").textContent, "FilesOnly in channels @tracker is invited to, and DMs sent to it");
  // The note is in the line's text column (it wraps under the text, not under the mark).
  const messagesText = within(sees).getByTestId("connected-app-privacy-messages-text");
  assert.match(messagesText.textContent ?? "", /^MessagesOnly in channels/u);
  assert.ok(!messagesText.contains(within(sees).getByTestId("connected-app-privacy-messages").querySelector("[aria-hidden='true']")), "the mark is outside it");
  // What it reads with no one signed in is a group of its own, a step below the files line.
  assert.match(within(sees).getByTestId("connected-app-privacy-reads-title").className, /\bpt-2\b/u);
  // What it reads with no one signed in; the update waiting in Approve update adds the agent list.
  assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-reads-line").map((line) => line.textContent),
    ["The server and members’ roles", "The agent listAwaiting approval"]);
  const keeps = within(body).getByTestId("connected-app-privacy-keeps");
  assert.match(keeps.textContent ?? "", /Stated by Acme/u);
  assert.equal(within(keeps).getByTestId("connected-app-privacy-keeps-text").textContent, "Bug reports and their comments.");
  // The old sections are gone: no Login with Raft list, no permissions table.
  assert.ok(within(body).queryByText("Login with Raft access") === null);
  assert.ok(within(body).queryByText("Approved data") === null);

  const info = within(body).getByTestId("connected-app-information");
  assert.ok(before(keeps, info));
  assert.equal(within(info).getByTestId("connected-app-information-developer").textContent, "DeveloperAcme");
  assert.equal(within(info).getByTestId("connected-app-information-website").textContent, "Websitetracker.example.test");
  assert.equal(within(info).getByTestId("connected-app-information-category").textContent, "CategoryDeveloper tools");
  assert.equal(within(info).getByTestId("connected-app-information-updated").textContent, "Last changedNovember 3, 2026");
  // Four facts: no row ends in empty cells (two columns: two full rows; three columns: the last spans its row).
  const lastCell = within(info).getByTestId("connected-app-information-updated");
  assert.match(lastCell.className, /@xl:col-span-3/u);
  assert.doesNotMatch(lastCell.className, /(^|\s)col-span-2/u);
  assert.doesNotMatch(within(info).getByTestId("connected-app-information-category").className, /col-span/u);
  // Remove from this Server last (App detail v6): what it does, its cards included (their buttons answer here), and Remove Tracker.
  const remove = within(body).getByTestId("app-remove-section");
  assert.ok(before(info, remove));
  assert.equal(within(remove).getByRole("heading").textContent, "Remove from Launch Server");
  assert.ok(within(remove).getByText("Agents can’t use it anymore, and its cards stop responding. You can add it again later."));
  assert.equal(within(remove).getByTestId("connected-app-installed-uninstall").textContent, "Remove Tracker");
});

const trackerProfile = {
  privacyPolicyUrl: "https://tracker.example.test/privacy",
  supportUrl: "mailto:help@tracker.example.test",
  examples: ["File a bug for the flaky login test", "@Scout, what did yesterday’s run break?"],
};

test("the App's profile: Try it beside the intro, privacy policy and support in Basic information, the policy under what it keeps", async () => {
  setViewer("owner");
  serveTracker({ record: trackerProfile });
  const body = await openTracker();
  const examples = within(body).getByTestId("connected-app-examples");
  assert.equal(within(examples).getByRole("heading").textContent, "Try it");
  // As written, one row each; a Marketplace App's text goes through the inert renderer (a mention reads as words).
  assert.deepEqual(within(examples).getAllByTestId("connected-app-example").map((row) => row.textContent),
    ["File a bug for the flaky login test", "user:Scout, what did yesterday’s run break?"]);
  const about = within(body).getByTestId("connected-app-installed-about");
  assert.ok(before(about, examples), "the intro, then Try it");
  assert.ok(before(examples, within(body).getByTestId("connected-app-in-raft")), "both before What it does in Raft");
  // Side by side once the panel is wide, each its own column.
  assert.match(examples.parentElement?.className ?? "", /@xl:grid-cols-/u);

  const keeps = await within(body).findByTestId("connected-app-privacy-keeps");
  const policyLink = within(keeps).getByTestId("connected-app-privacy-policy-link");
  assert.equal(policyLink.getAttribute("href"), "https://tracker.example.test/privacy");
  assert.match(policyLink.textContent ?? "", /^Privacy policy/u);

  const info = within(body).getByTestId("connected-app-information");
  const policy = within(info).getByTestId("connected-app-information-privacy-policy");
  assert.match(policy.textContent ?? "", /^Privacy policytracker\.example\.test\/privacy/u);
  assert.equal(within(policy).getByRole("link").getAttribute("href"), "https://tracker.example.test/privacy");
  const support = within(info).getByTestId("connected-app-information-support");
  assert.match(support.textContent ?? "", /^Supporthelp@tracker\.example\.test/u);
  assert.equal(within(support).getByRole("link").getAttribute("href"), "mailto:help@tracker.example.test");
  // Developer, website, privacy policy, support, category, updated: the order the design draws.
  assert.deepEqual(within(info).getAllByRole("term").map((term) => term.textContent),
    ["Developer", "Website", "Privacy policy", "Support", "Category", "Last changed"]);
});

test("an App with no profile shows no Try it, privacy policy or support", async () => {
  setViewer("owner");
  serveTracker({ record: { privacyPolicyUrl: null, supportUrl: null, examples: [] } });
  const body = await openTracker();
  const keeps = await within(body).findByTestId("connected-app-privacy-keeps");
  assert.ok(within(body).queryByTestId("connected-app-examples") === null, "absent");
  assert.ok(within(keeps).queryByTestId("connected-app-privacy-policy-link") === null, "absent");
  const info = within(body).getByTestId("connected-app-information");
  assert.ok(within(info).queryByTestId("connected-app-information-privacy-policy") === null, "absent");
  assert.ok(within(info).queryByTestId("connected-app-information-support") === null, "absent");
  // The intro keeps the whole width with nothing beside it.
  assert.doesNotMatch(within(body).getByTestId("connected-app-installed-about").closest("section")?.parentElement?.className ?? "", /grid-cols/u);
});

test("a member reads the App's profile as an admin does", async () => {
  setViewer("member");
  serveTracker({ manager: false, record: trackerProfile });
  const body = await openTracker();
  const keeps = await within(body).findByTestId("connected-app-privacy-keeps");
  assert.ok(within(keeps).getByTestId("connected-app-privacy-policy-link"));
  assert.equal(within(body).getAllByTestId("connected-app-example").length, 2);
  const info = within(body).getByTestId("connected-app-information");
  assert.ok(within(info).getByTestId("connected-app-information-privacy-policy"));
  assert.ok(within(info).getByTestId("connected-app-information-support"));
});

test("a member's Privacy card is only what the App keeps, and says when it stated nothing", async () => {
  setViewer("member");
  serveTracker({ manager: false });
  const body = await openTracker();
  const keeps = await within(body).findByTestId("connected-app-privacy-keeps");
  assert.equal(within(keeps).getByTestId("connected-app-privacy-keeps-none").textContent, "The developer hasn’t said.");
  assert.ok(within(body).queryByTestId("connected-app-privacy-sees") === null);
  assert.ok(within(body).getByTestId("connected-app-information"));
});

/** Every DELETE the page sends, answered as the server does. */
function recordDeletes(): string[] {
  const deletes: string[] = [];
  api.delete = (async (url: string) => {
    deletes.push(url);
    return { data: {} };
  }) as typeof api.delete;
  return deletes;
}

/** Remove Tracker pressed: its confirmation, once the Card buttons row has read whether its buttons answer here. */
async function openRemoveTracker(body: HTMLElement, cardsText: RegExp): Promise<HTMLElement> {
  const remove = within(body).getByTestId("app-remove-section");
  await waitFor(() => assert.match(remove.textContent ?? "", cardsText));
  fireEvent.click(within(remove).getByTestId("connected-app-installed-uninstall"));
  return screen.findByRole("dialog", { name: "Remove Tracker from Launch Server?" });
}

const removeLines = (dialog: HTMLElement) => within(dialog).getAllByRole("listitem").map((line) => [line.getAttribute("data-line"), line.textContent]);

test("Remove Tracker (its account added, its buttons allowed, agent text): the confirmation lists all of it; Cancel removes nothing, Remove uninstalls once", async () => {
  setViewer("owner");
  serveTracker({ bot: { offered: true, grant: "granted", handle: "tracker", agentId: "tracker-bot" }, record: { whenToUse: "Use it to file bugs." } });
  const deletes = recordDeletes();
  const body = await openTracker();
  const dialog = await openRemoveTracker(body, /its cards stop responding/u);
  assert.deepEqual(removeLines(dialog), [
    ["agents", "Every agent loses it at once, and its cards in chat stop responding."],
    ["bot", "@tracker is archived, and the tasks it claimed are released."],
    ["prompt", "The text it adds to every agent’s system prompt is removed."],
    ["login", "Sign-ins to it with Raft on this server end."],
    ["keeps", "What it keeps itself stays with its developer (see Privacy and permissions)."],
  ]);
  assert.ok(within(dialog).getByText("You can add it again later. Members will see it disappear from Apps."));
  // Cancel: nothing sent, the App still here.
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: "Remove Tracker from Launch Server?" }) === null));
  assert.deepEqual(deletes, []);
  assert.ok(screen.getByTestId("app-remove-section"));
  // Remove: the same uninstall as before, once, and the details close with the App gone.
  const again = await openRemoveTracker(body, /its cards stop responding/u);
  fireEvent.click(within(again).getByTestId("connected-app-uninstall-confirm-button"));
  await waitFor(() => assert.ok(screen.queryByTestId("app-remove-section") === null));
  assert.deepEqual(deletes, ["/integrations/marketplace/tracker/install"]);
});

test("Remove Tracker (its account not added, buttons not allowed, no agent text, some agents only): no line it doesn't apply to; which agents can use it isn't kept", async () => {
  setViewer("owner");
  serveTracker({
    cards: "not_allowed",
    record: { agentAccess: { allAgents: false, agentIds: ["agent-1"], exceptAgentIds: ["agent-2"], mode: "selected", turnedOff: [] } },
  });
  const deletes = recordDeletes();
  const body = await openTracker();
  const remove = within(body).getByTestId("app-remove-section");
  assert.ok(within(remove).getByText("Agents can’t use it anymore. You can add it again later."));
  const dialog = await openRemoveTracker(body, /anymore\. You can/u);
  assert.deepEqual(removeLines(dialog).map(([key]) => key), ["agents", "login", "access", "keeps"]);
  assert.equal(within(dialog).getByText(/^Every agent/u).textContent, "Every agent loses it at once.");
  assert.ok(within(dialog).getByText("Which agents can use it won’t be kept."));
  assert.deepEqual(deletes, []);
});

const linearAccount = (id: string, ownerKind: "shared" | "personal"): McpConnectionView => ({
  id, name: "Linear", authKind: "oauth", isServerDefault: ownerKind === "shared", status: "ready", accountLabel: `${id}@acme.test`,
  headerNames: [], lastCheckedAt: null, lastError: null, createdAt: "2026-11-01T00:00:00.000Z", ownerKind, owner: null, agents: [],
});

const mcpView = (source: "template" | "url", connections: McpConnectionView[]): McpAppView => ({
  id: "linear-app",
  rootAppId: null,
  kind: "mcp",
  sections: ["profile", "mcp_server", "connections", "agents", "danger"],
  profile: { name: "Linear", description: null, homepageUrl: null, logoUrl: null, category: null, whenToUse: null },
  source: { kind: source, templateKey: source === "template" ? "linear" : null, maintainedByRaft: source === "template" },
  server: {
    endpointUrl: "https://mcp.linear.test/mcp", transport: "streamable_http", authKind: "oauth", requiredHeaderNames: [], serverInfo: null, authProbe: null,
    health: { status: "reachable", checkedAt: null, error: null, latencyMs: null }, toolCount: 0, tools: [], enabled: true,
  },
  connections,
  defaultConnectionId: null,
  agentsSummary: { total: 2, usingDefault: 2, pinned: 0, off: 0, actionNeeded: 0 },
  distribution: { kind: "server_local", publishStatus: "private" },
  viewer: { canManage: true },
});

function renderMcpDangerZone(view: McpAppView) {
  let deleted = 0;
  render(<TestIntlProvider><McpAppDangerZone view={view} onDeleted={() => { deleted += 1; }} /></TestIntlProvider>);
  return { deleted: () => deleted };
}

test("an MCP App added from Raft's list: Remove Linear, its accounts (shared and members' own) named; Remove deletes it once", async () => {
  setViewer("owner");
  const deletes = recordDeletes();
  const probe = renderMcpDangerZone(mcpView("template", [linearAccount("eng", "shared"), linearAccount("bob", "personal")]));
  const row = screen.getByTestId("mcp-app-delete-card");
  assert.ok(within(row).getByText("Remove from Launch Server"));
  assert.ok(within(row).getByText("Agents can’t use it anymore, and its accounts are disconnected. You can add it again later."));
  fireEvent.click(within(row).getByRole("button", { name: "Remove Linear" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove Linear from Launch Server?" });
  assert.deepEqual(removeLines(dialog), [
    ["agents", "Every agent loses it at once."],
    ["accounts", "All its accounts are disconnected: the team's, and the ones members connected."],
    ["content", "Nothing in Linear is deleted."],
  ]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByRole("dialog") === null));
  assert.deepEqual(deletes, []);
  fireEvent.click(within(row).getByRole("button", { name: "Remove Linear" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByTestId("mcp-app-delete-confirm"));
  await waitFor(() => assert.equal(probe.deleted(), 1));
  assert.deepEqual(deletes, ["/mcp/apps/linear-app"]);
});

test("an MCP App added from Raft's list with no account says none; one connected by its URL keeps Delete", async () => {
  setViewer("owner");
  recordDeletes();
  renderMcpDangerZone(mcpView("template", []));
  fireEvent.click(screen.getByRole("button", { name: "Remove Linear" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove Linear from Launch Server?" });
  assert.deepEqual(removeLines(dialog).map(([key]) => key), ["agents", "content"]);
  cleanup();
  renderMcpDangerZone(mcpView("url", [linearAccount("eng", "shared")]));
  assert.ok(screen.getByRole("button", { name: "Delete" }));
  assert.ok(screen.queryByRole("button", { name: "Remove Linear" }) === null);
});

// D22: an App built on this Server, opened by someone who can change it (an
// owner or admin, as the old Edit): an info notice, then tabs: Overview (the
// detail everyone reads) and the App editor's sections by topic, in the panel.

/** Standup Notes, an App built on this Server and installed here, made by Jo (user-2). */
const standup = (record: Record<string, unknown> = {}) => ({
  id: "standup",
  serverId: "server-1",
  clientId: "standup-key",
  appType: "server_local",
  publishStatus: "private",
  category: "Productivity & Collaboration",
  dataAccessSummary: null,
  publishRejectionReason: null,
  name: "Standup Notes",
  description: "Standup Notes asks everyone for their progress each morning.",
  whenToUse: null,
  homepageUrl: "https://standup.example.test",
  returnUrl: "https://standup.example.test/callback",
  agentManifestUrl: null,
  setupUrl: null,
  setupDescription: null,
  allowedScopes: ["openid", "profile"],
  logoUrl: null,
  humanMarketplaceVisible: false,
  enableBot: false,
  createdByUserId: "user-2",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  installationId: "standup-install",
  installStatus: "active",
  agentAccess: { allAgents: true, agentIds: [], exceptAgentIds: [], mode: "all", turnedOff: [] },
  ...record,
});

function serveStandup({ manager = true, record = {} as Record<string, unknown> } = {}) {
  const gets: string[] = [];
  const patches: Array<{ url: string; body: unknown }> = [];
  let current = standup(record);
  api.get = (async (url: string) => {
    gets.push(url);
    if (url === "/integrations/clients") return { data: [current] };
    if (url === "/integrations/marketplace") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: [] } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    if (url === "/integrations/clients/standup/app-notifications") {
      return { data: { request_revision: 0, current_revision_id: null, current_groups: [], current_events: [], pending_revision: null, webhook: null } };
    }
    if (url === "/integrations/clients/standup/action-endpoint") {
      if (!manager) throw { response: { status: 404, data: { error: "not found" } } };
      return { data: { card_buttons: { mode: "own_server", state: "on", action_endpoint: "https://standup.example.test/actions", changed_at: null, changed_by: null } } };
    }
    if (url.endsWith("/share-links")) throw { response: { status: 404, data: { error: "not found" } } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { enabled: false } };
    return { data: {} };
  }) as typeof api.post;
  api.patch = (async (url: string, body?: unknown) => {
    patches.push({ url, body });
    current = { ...current, ...(body as Record<string, unknown>) };
    return { data: current };
  }) as typeof api.patch;
  return { gets, patches };
}

async function openStandup(): Promise<HTMLElement> {
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/launch/apps"]}>
        <IntegrationsSection variant="page" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Standup Notes");
  fireEvent.click(yoursCard(yours, "Standup Notes"));
  return screen.findByTestId("app-detail-panel");
}

/** A tab of Standup Notes' detail: its body, once the editor's form is filled from the App's record. */
async function openStandupTab(panel: HTMLElement, tab: string): Promise<HTMLElement> {
  fireEvent.click(within(panel).getByTestId(`connected-app-own-tab-${tab}`));
  return waitFor(() => {
    const body = within(panel).getByTestId("connected-app-own-tab-body");
    assert.equal(body.getAttribute("data-tab"), tab);
    return body;
  });
}

test("an App built here, for an admin: the notice names its maker, five tabs, Overview is the detail, and no Edit", async () => {
  setViewer("owner");
  useServerStore.setState({ members: [{ userId: "user-2", name: "jo", displayName: "Jo" }] } as never);
  const { gets } = serveStandup();
  const panel = await openStandup();
  const notice = within(panel).getByTestId("connected-app-own-notice");
  assert.equal(notice.textContent, "Your team made this app. Only Jo and admins can change it here, and changes apply right away.");
  // No "last changed" line: the record says when, not who or what (no such read yet).
  assert.deepEqual(
    within(within(panel).getByTestId("connected-app-own-tabs")).getAllByRole("tab").map((tab) => tab.textContent),
    ["Overview", "App info", "Login & permissions", "Cards & links", "Sharing"],
  );
  assert.equal(within(panel).getByRole("tab", { name: "Overview" }).getAttribute("aria-selected"), "true");
  // The selected tab controls the panel that holds its content (raft-ui Tabs around the row and the content).
  const tabPanel = (tab: HTMLElement) => {
    const id = tab.getAttribute("aria-controls");
    assert.ok(id, "the selected tab names its panel");
    const controlled = document.getElementById(id);
    assert.ok(controlled, `no element #${id}`);
    assert.equal(controlled.getAttribute("role"), "tabpanel");
    return controlled;
  };
  const overviewPanel = tabPanel(within(panel).getByRole("tab", { name: "Overview" }));
  assert.ok(await within(overviewPanel).findByTestId("connected-app-installed-about"));
  // The notice and the tabs come before the detail's body; Overview is the detail everyone reads.
  const body = within(panel).getByTestId("connected-app-detail-body");
  assert.ok(before(notice, within(panel).getByTestId("connected-app-own-tabs")));
  assert.ok(before(within(panel).getByTestId("connected-app-own-tabs"), body));
  assert.ok(await within(body).findByTestId("connected-app-installed-about"));
  assert.ok(within(body).getByTestId("connected-app-in-raft"));
  assert.ok(within(body).queryByTestId("connected-app-own-tab-body") === null);
  // The tabs replace the old Edit, and an App built here has no Remove; Overview reads nothing of the editor's.
  assert.ok(screen.queryByTestId("connected-app-installed-edit") === null);
  assert.ok(screen.queryByTestId("connected-app-installed-uninstall") === null);
  assert.ok(screen.queryByTestId("connected-app-editor") === null);
  assert.ok(!gets.includes("/integrations/clients/standup/app-notifications"));
});

test("each tab after Overview is the editor's sections for its topic, in the panel, with Save where it edits", async () => {
  setViewer("owner");
  const { patches } = serveStandup();
  const panel = await openStandup();
  // Maker not a member here: no name.
  assert.match(within(panel).getByTestId("connected-app-own-notice").textContent ?? "", /Only its maker and admins can change it here, and changes apply right away\./u);

  const profile = await openStandupTab(panel, "profile");
  const appInfoTab = within(panel).getByRole("tab", { name: "App info" });
  assert.equal(appInfoTab.getAttribute("aria-selected"), "true");
  const appInfoPanel = document.getElementById(appInfoTab.getAttribute("aria-controls") ?? "");
  assert.equal(appInfoPanel?.getAttribute("role"), "tabpanel");
  assert.ok(appInfoPanel?.contains(profile), "the tab's panel holds its content");
  const profileSection = within(profile).getByTestId("connected-app-editor-section-profile");
  // The tab names the section: its heading is for assistive tech only, its status still shown.
  assert.match(profileSection.querySelector('[data-slot="form-section-title"] > .sr-only')?.textContent ?? "", /^Profile$/u);
  assert.ok(profileSection.querySelector('[data-slot="form-section-status"]'));
  assert.ok(within(profile).queryByTestId("connected-app-editor-section-login") === null);
  assert.ok(within(profile).queryByTestId("connected-app-installed-about") === null, "Overview's body is not on it");
  assert.ok(screen.queryByTestId("connected-app-editor") === null, "no editor dialog");

  const access = await openStandupTab(panel, "access");
  for (const section of ["login", "setup", "permissions", "notifications"]) {
    assert.ok(within(access).getByTestId(`connected-app-editor-section-${section}`), section);
  }
  assert.ok(within(access).getByTestId("connected-app-regenerate-secret-button"));
  assert.ok(within(access).getByTestId("connected-app-enable-bot"));

  const cards = await openStandupTab(panel, "cards");
  assert.ok(await within(cards).findByTestId("connected-app-editor-section-card-buttons"));
  assert.ok(within(panel).queryByTestId("connected-app-own-save") === null, "card buttons act at once: no Save");

  const sharing = await openStandupTab(panel, "sharing");
  assert.ok(within(sharing).getByTestId("connected-app-editor-section-distribution"));
  assert.ok(within(sharing).getByTestId("connected-app-private-share-card"));
  const danger = within(sharing).getByTestId("connected-app-editor-section-danger");
  assert.ok(within(danger).getByTestId("connected-app-delete-card"));
  assert.ok(within(danger).queryByTestId("connected-app-regenerate-secret-button") === null, "the secret is under Login & permissions");

  // Profile's Save sends the editor's PATCH and stays on the tab; the panel's name follows.
  const profileAgain = await openStandupTab(panel, "profile");
  fireEvent.change(within(profileAgain).getByPlaceholderText("db9 Cloud Drive"), { target: { value: "Standup" } });
  fireEvent.click(within(panel).getByTestId("connected-app-own-save"));
  await waitFor(() => assert.equal(patches.length, 1));
  assert.equal(patches[0]!.url, "/integrations/clients/standup");
  assert.equal((patches[0]!.body as { name: string }).name, "Standup");
  await waitFor(() => assert.equal(within(panel).getByTestId("connected-app-own-tab-body").getAttribute("data-tab"), "profile"));
  await waitFor(() => assert.equal(document.getElementById("connected-app-installed-title")?.textContent, "Standup"));
});

test("a member reads an App built here as any other: no notice, no tabs, no Edit", async () => {
  setViewer("member");
  serveStandup({ manager: false });
  const panel = await openStandup();
  assert.ok(await within(panel).findByTestId("connected-app-installed-about"));
  for (const absent of ["connected-app-own-notice", "connected-app-own-tabs", "connected-app-own-tab-body", "connected-app-installed-edit", "connected-app-own-save"]) {
    assert.ok(within(panel).queryByTestId(absent) === null, absent);
  }
});

test("on a phone the tabs are one row that scrolls sideways in its own box", async () => {
  const restore = stubPhoneWidth();
  try {
    setViewer("owner");
    serveStandup();
    const panel = await openStandup();
    const list = within(panel).getByTestId("connected-app-own-tabs");
    assert.equal(list.getAttribute("role"), "tablist");
    assert.match(list.className, /overflow-x-auto/u);
    // Never wider than its column: raft-ui 0.105.0's underline row reaches
    // 10px past each side for its end tabs' focus rings and gives them back
    // with a negative margin, so its box is the column plus that room.
    assert.match(list.className, /(^|\s)-mx-2\.5(\s|$)/u);
    assert.match(list.className, /max-w-\[calc\(100%\+20px\)\]/u);
  } finally {
    restore();
  }
});
