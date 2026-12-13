import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { ownAppSharingId } from "../src/features/apps/ownAppTabs";
import { returnUrlRefusalRow } from "../src/features/apps/ownAppReturnUrls";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { AppEditorShareRows } from "../src/features/apps/AppEditorShareRows";
import type { OAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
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

function serveTracker({ manager = true, bot = { offered: true, grant: "pending", handle: "tracker" } as Bot, approval = false, setup = false, setupStatus = "pending" as "pending" | "complete", cards = "allowed" as CardState, preview = "allowed" as "allowed" | "declined" | "not_asked", record = {} as Record<string, unknown>, setupFailures = 0, previewAnswerFails = false, withLedger = false, holdTrackerInstall = false } = {}) {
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
        : answer === "declined" ? { allowed: [], declined: apps.map((app) => ({ app, declined_at: "2026-11-01T00:00:00.000Z" })) }
        : { allowed: [], declined: [] } };
    }
    // Anyone's read of the installed App (#wg-apps-ux:#43): what a member's detail shows besides the record.
    if (url === "/integrations/clients/tracker/installed-detail") {
      return { data: {
        card_buttons: { mode: "allow", state: cards, in_force: cards === "allowed" },
        link_previews: { origin: "https://tracker.example.test", your_choice: answer },
        can_see: { approved_scopes: ["openid", "profile"], approved_groups: ["server"] },
      } };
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
  // Its card (App detail v6): All agents, and Edit, behind which are the range and the agents
  // (installedAppAgentAccess.behavior.test.tsx).
  assert.equal(within(usage).getByTestId("agent-access-card").getAttribute("data-reach"), "all");
  assert.equal(within(usage).getByTestId("agent-access-card-title").textContent, "Every agent");
  assert.ok(within(usage).getByRole("button", { name: "Edit who can use Tracker" }));
  assert.ok(within(usage).queryByTestId("agent-access-scope") === null, "the range is behind Edit");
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
  fireEvent.click(within(bot).getByRole("button", { name: "Remove from server" }));
  assert.ok(await screen.findByText("Remove @tracker?"));
});

test("a member reads what each thing is (App detail v6, 13-member-panel): no bot state or buttons, the card buttons' state with no switch, their own link previews, what it can see, who can use it read-only", async () => {
  setViewer("member");
  serveTracker({ manager: false });
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  const bot = within(body).getByTestId("connected-app-bot-section");
  assert.ok(within(bot).queryByTestId("connected-app-bot-state") === null);
  assert.ok(within(bot).queryByRole("button") === null);
  // Card buttons: what they are and their state in a word, never a switch (their read: installed-detail).
  const cards = await within(body).findByTestId("connected-app-card-buttons-row");
  assert.ok(within(cards).queryByRole("switch") === null, "no switch");
  assert.equal(within(cards).getByTestId("connected-app-card-buttons-status").textContent, "Allowed");
  assert.ok(before(bot, cards), "after the bot, as the admin's row");
  // Their own link previews are theirs to switch.
  assert.ok(within(yourGroup).getByRole("switch", { name: "Link previews" }));
  // What it can see in Raft, from what this Server approved: its login lines and what it reads with no one signed in.
  const sees = await within(body).findByTestId("connected-app-privacy-sees");
  assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-sees-line").map((line) => line.textContent), ["Your name and avatar"]);
  assert.deepEqual(within(sees).getAllByTestId("connected-app-privacy-reads-line").map((line) => line.textContent), ["The server and members’ roles"]);
  // Who can use it, read only (cindyz 2026-11-30: staging was right to show it).
  const usage = within(body).getByTestId("connected-app-usage");
  assert.equal(within(usage).getByTestId("agent-access-card-title").textContent, "Every agent");
  assert.ok(within(usage).queryByRole("button") === null, "no Edit");
});

test("a member's card buttons not allowed here say who can allow them; changed, who approves the update", async () => {
  setViewer("member");
  serveTracker({ manager: false, cards: "not_allowed" });
  let body = await openTracker();
  const status = async () => within(await within(body).findByTestId("connected-app-card-buttons-row")).getByTestId("connected-app-card-buttons-status").textContent;
  assert.equal(await status(), "Not allowed · an admin can allow them");
  cleanup();
  serveTracker({ manager: false, cards: "endpoint_changed" });
  body = await openTracker();
  assert.equal(await status(), "Changed · waiting for an admin to approve the update");
});

test("a member never asked about an App's link previews: the switch shows off, and on answers as Allow, then reads the list again", async () => {
  setViewer("member");
  const { posts } = serveTracker({ manager: false, preview: "not_asked" });
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  const previews = within(yourGroup).getByRole("switch", { name: "Link previews" });
  assert.equal(previews.getAttribute("aria-checked"), "false", "not asked reads as off");
  fireEvent.click(previews);
  await waitFor(() => assert.ok(posts.includes("/integrations/clients/tracker/link-preview-consent")));
  await waitFor(() => assert.equal(within(yourGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true"));
});

test("a member who allowed link previews elsewhere since the list was read: the switch says on, from their read", async () => {
  setViewer("member");
  serveTracker({ manager: false, preview: "not_asked" });
  // The list (read once) has no answer for Tracker; the member's installed-detail read, newer, says allowed.
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    const answer = await get(url, config as never) as { data: Record<string, unknown> };
    return url.endsWith("/installed-detail")
      ? { data: { ...answer.data, link_previews: { origin: "https://tracker.example.test", your_choice: "allowed" } } }
      : answer;
  }) as typeof api.get;
  const body = await openTracker();
  const yourGroup = await within(body).findByRole("group", { name: "Only for you" });
  await waitFor(() => assert.equal(within(yourGroup).getByRole("switch", { name: "Link previews" }).getAttribute("aria-checked"), "true"));
});

test("an owner or admin's detail doesn't read the member's installed detail", async () => {
  setViewer("owner");
  const gets: string[] = [];
  serveTracker();
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => { gets.push(url); return get(url, config as never); }) as typeof api.get;
  const body = await openTracker();
  await within(body).findByTestId("connected-app-card-buttons-row");
  assert.ok(!gets.includes("/integrations/clients/tracker/installed-detail"));
  assert.ok(within(within(body).getByTestId("connected-app-card-buttons-row")).getByRole("switch"), "the admin's row keeps its switch");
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
  // The in-text link (a span that wraps with the title's words, not a button box of its own), still a reachable button.
  assert.equal(link.tagName, "SPAN");
  assert.equal(link.getAttribute("role"), "button");
  assert.equal(link.tabIndex, 0);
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
  // Who makes it under the name, and its website as "Open tracker.example.test ↗" among the head's actions (App detail v6).
  assert.equal(within(body).getByTestId("connected-app-installed-maker").textContent, "By Acme");
  const openWebsite = within(within(body).getByTestId("connected-app-detail-actions")).getByRole("link", { name: /^Open tracker\.example\.test/u });
  assert.equal(openWebsite.getAttribute("href"), "https://tracker.example.test");
  assert.equal(openWebsite.getAttribute("data-testid"), "connected-app-installed-open-website");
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
  // Sharing is said of an App built here only, never of another Server's.
  assert.ok(within(info).queryByTestId("connected-app-information-sharing") === null, "no Sharing for another Server's App");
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
  // At the row's end, beside the text, as staging has it (cindyz 2026-11-30): the editor row's layout, by the window's width.
  const removeRow = remove.firstElementChild as HTMLElement;
  assert.doesNotMatch(removeRow.className, /@container/u);
  assert.match((removeRow.firstElementChild as HTMLElement).className, /\bsm:flex-row\b/u);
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

test("a member's Privacy card says when the App stated nothing it keeps; with no read of what it can see, that card waits", async () => {
  setViewer("member");
  serveTracker({ manager: false });
  // The member's read fails (an older server, or not installed any more): no "What it can see", as before.
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    if (url.endsWith("/installed-detail")) throw { response: { status: 404, data: { code: "installation_not_found" } } };
    return get(url, config as never);
  }) as typeof api.get;
  const body = await openTracker();
  const keeps = await within(body).findByTestId("connected-app-privacy-keeps");
  assert.equal(within(keeps).getByTestId("connected-app-privacy-keeps-none").textContent, "The developer hasn’t said.");
  assert.ok(within(body).queryByTestId("connected-app-privacy-sees") === null);
  assert.ok(within(body).queryByTestId("connected-app-card-buttons-row") === null, "no card-button row without the read");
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

function serveStandup({
  manager = true,
  record = {} as Record<string, unknown>,
  actionEndpoint = null as Record<string, unknown> | null,
  // GET …/share-links (slock #17634); null: 404, as before the App is shared.
  shareLinks = null as Record<string, unknown> | null,
  // A refusal the next PATCH answers.
  patchRefusal = null as { status: number; data: Record<string, unknown> } | null,
  // POST …/server-only's 409 code; null: it turns the App server_local.
  serverOnlyRefusal = null as string | null,
} = {}) {
  const gets: string[] = [];
  const posts: string[] = [];
  const deletes: string[] = [];
  const patches: Array<{ url: string; body: unknown }> = [];
  let refusal = patchRefusal;
  const puts: Array<{ url: string; body: unknown }> = [];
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
      if (actionEndpoint) return { data: actionEndpoint };
      return { data: {
        origin: "https://standup.example.test",
        additional_origins: ["https://standup.example.org"],
        paths: ["/standups/", "/teams/"],
        card_buttons: { mode: "own_server", state: "on", action_endpoint: "https://standup.example.test/actions", changed_at: null, changed_by: null },
      } };
    }
    if (url.endsWith("/share-links")) {
      if (!shareLinks) throw { response: { status: 404, data: { error: "not found" } } };
      return { data: shareLinks };
    }
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { enabled: false } };
    posts.push(url);
    if (url.endsWith("/server-only")) {
      if (serverOnlyRefusal) throw { response: { status: 409, data: { code: serverOnlyRefusal, error: "refused" } } };
      current = { ...current, appType: "server_local" };
      return { data: current };
    }
    return { data: {} };
  }) as typeof api.post;
  api.delete = (async (url: string) => {
    deletes.push(url);
    return { data: {} };
  }) as typeof api.delete;
  api.patch = (async (url: string, body?: unknown) => {
    patches.push({ url, body });
    if (refusal) {
      const answer = refusal;
      refusal = null;
      throw { response: answer };
    }
    current = { ...current, ...(body as Record<string, unknown>) };
    return { data: current };
  }) as typeof api.patch;
  api.put = (async (url: string, body?: unknown) => {
    puts.push({ url, body });
    const groups = (body as { groups?: string[] } | undefined)?.groups ?? [];
    return { data: { request_revision: 1, current_revision_id: null, current_groups: groups, current_events: [], pending_revision: null, webhook: null } };
  }) as typeof api.put;
  return { gets, posts, deletes, patches, puts };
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
  assert.equal(notice.textContent, "Your team made this app. Only Jo and admins see the tabs after Overview, and changes apply right away.");
  // Who made it, under its name, as its card says it; and in Basic information, that it is for this Server alone.
  assert.equal(within(panel).getByTestId("connected-app-installed-maker").textContent, "Built in-house · by Jo");
  assert.equal((await within(panel).findByTestId("connected-app-information-sharing")).textContent, "SharingOnly this server");
  // No "last changed" line: the record says when, not who or what (no such read yet).
  assert.deepEqual(
    within(within(panel).getByTestId("connected-app-own-tabs")).getAllByRole("tab").map((tab) => tab.textContent),
    // v33 E2 app-ff's names.
    ["Overview", "Listing", "Sign-in and permissions", "Cards and links", "Sharing"],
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
  const { patches, puts } = serveStandup();
  const panel = await openStandup();
  // Maker not a member here: no name.
  assert.match(within(panel).getByTestId("connected-app-own-notice").textContent ?? "", /Only its maker and admins see the tabs after Overview, and changes apply right away\./u);

  const profile = await openStandupTab(panel, "profile");
  const appInfoTab = within(panel).getByRole("tab", { name: "Listing" });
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
  // A form, not the App's head again (v33 E2): the panel's head names it, and the panel takes its name.
  assert.ok(within(panel).queryByTestId("connected-app-detail-actions") === null, "no Add to navigation bar over the form");
  assert.ok(document.getElementById("connected-app-installed-title") === null);
  assert.equal(panel.getAttribute("aria-label"), "Standup Notes");
  // Each field says where it shows (Q3); the Client ID is under Sign-in and permissions.
  assert.ok(within(profile).getByText("Shows on its card and its page."));
  // build-06: the one line its cards show, then the full description (Shows under Introduction, the Overview's heading).
  const oneLine = within(profile).getByTestId("app-editor-summary") as HTMLInputElement;
  assert.equal(oneLine.value, "");
  assert.ok(within(profile).getByText("Shows on app cards."));
  assert.ok(within(profile).getByText("Full description"));
  assert.ok(within(profile).getByText("Shows under Introduction on its page."));
  // Every limited field's counter is raft-ui's, in one style: count/limit.
  assert.equal(within(profile).getByTestId("app-editor-summary-count").textContent, "0/120");
  assert.equal(within(profile).getByTestId("app-editor-when-to-use-count").textContent, "0/160");
  assert.equal(within(profile).getByTestId("app-editor-data-access-summary-count").textContent, "0/500");
  for (const id of ["app-editor-summary-count", "app-editor-when-to-use-count", "app-editor-data-access-summary-count"]) {
    assert.equal(within(profile).getByTestId(id).getAttribute("data-slot"), "textarea-counter", id);
  }
  assert.ok(before(oneLine, within(profile).getByPlaceholderText("What this integration is for")), "the one line before the full description");
  // build-07: Privacy, after the profile, with what it keeps.
  const privacy = within(profile).getByTestId("connected-app-editor-section-privacy");
  assert.ok(before(profileSection, privacy));
  assert.ok(within(privacy).getByRole("heading", { name: "Privacy" }));
  assert.equal((within(privacy).getByRole("textbox", { name: /^What it keeps/u }) as HTMLTextAreaElement).value, "");
  assert.ok(within(profile).queryByTestId("connected-app-client-id-input") === null);

  const access = await openStandupTab(panel, "access");
  // v33 E2 app-ff-signin's order: Sign in with Raft, Permissions; what it doesn't draw after them, under Advanced.
  const accessSections = ["login", "permissions", "setup", "notifications"].map((section) => within(access).getByTestId(`connected-app-editor-section-${section}`));
  accessSections.slice(1).forEach((section, index) => assert.ok(before(accessSections[index]!, section), `section ${index + 1} comes after section ${index}`));
  // build-12: the agent manifest, setup, the installation, posting as the App and the webhook, in one Advanced section, closed.
  const advanced = within(access).getByTestId("own-app-advanced");
  const advancedToggle = within(advanced).getByRole("button", { name: "Advanced" });
  const advancedBody = within(advanced).getByTestId("own-app-advanced-body");
  assert.equal(advancedToggle.getAttribute("aria-expanded"), "false");
  assert.equal(advancedToggle.getAttribute("aria-controls"), advancedBody.id);
  assert.ok(advancedBody.hidden, "closed until opened");
  for (const section of ["setup", "notifications"]) assert.ok(advancedBody.contains(within(access).getByTestId(`connected-app-editor-section-${section}`)), section);
  assert.ok(advancedBody.contains(within(access).getByTestId("connected-app-enable-bot")), "posting as the App");
  assert.ok(within(advancedBody).getByText("Agent manifest URL"));
  assert.ok(!within(access).getByTestId("connected-app-editor-section-login").contains(within(advancedBody).getByText("Agent manifest URL")));
  // A field the browser finds invalid on Save opens it, so the browser can focus it and say why.
  const manifest = within(advancedBody).getByPlaceholderText("https://example.com/.well-known/raft-agent-manifest.json") as HTMLInputElement;
  fireEvent.change(manifest, { target: { value: "not an address" } });
  act(() => { assert.equal(manifest.form?.checkValidity(), false, "the browser's own check"); });
  assert.equal(advancedToggle.getAttribute("aria-expanded"), "true");
  assert.ok(!advancedBody.hidden);
  fireEvent.change(manifest, { target: { value: "" } });
  fireEvent.click(advancedToggle);
  assert.ok(advancedBody.hidden, "closes again");
  assert.ok(within(access).getByTestId("connected-app-regenerate-secret-button"));
  assert.ok(within(access).getByTestId("connected-app-enable-bot"));
  // Sign in with Raft (v33 E2 app-ff-signin): the Client ID with Copy, the secret hidden with Make a new one.
  const login = within(access).getByTestId("connected-app-editor-section-login");
  assert.equal((within(login).getByTestId("connected-app-client-id-input") as HTMLInputElement).value, "standup-key");
  assert.ok(within(login).getByRole("button", { name: "Copy client ID" }));
  assert.equal(within(login).getByTestId("connected-app-regenerate-secret-button").textContent, "Make a new one");
  assert.ok(within(login).getByText("Shown once when it is made."));
  // Permissions: one box per permission, a sentence and its code; no scope chips, no access table.
  const permissions = within(access).getByTestId("connected-app-editor-section-permissions");
  assert.ok(within(permissions).getByText("Adding one asks an admin here to approve the update."));
  assert.ok(within(access).queryByTestId("connected-app-declared-scopes") === null);
  assert.ok(within(access).queryByTestId("app-permissions-resources") === null);
  const checklist = within(permissions).getByTestId("own-app-permissions");
  const box = (key: string) => within(within(checklist).getByTestId(`own-app-permission-${key}`)).getByRole("checkbox");
  assert.equal(within(checklist).getByTestId("own-app-permission-profile").textContent, "Who’s signed in: name and avatar" + "openid profile");
  assert.equal(box("profile").getAttribute("aria-checked"), "true");
  assert.ok(box("profile").hasAttribute("data-disabled"), "the sign-in lines every App has are fixed");
  assert.match(permissions.querySelector('[data-slot="form-section-status"]')?.textContent ?? "", /^2 /u, "the two fixed lines count");
  assert.equal(box("email").getAttribute("aria-checked"), "false");
  fireEvent.click(box("email"));
  assert.equal(box("email").getAttribute("aria-checked"), "true");
  await waitFor(() => assert.ok(!box("server").hasAttribute("data-disabled"), "groups wait for the permissions read"));
  fireEvent.click(box("server"));
  assert.equal(box("server").getAttribute("aria-checked"), "true");

  const cards = await openStandupTab(panel, "cards");
  assert.ok(await within(cards).findByTestId("connected-app-editor-section-card-buttons"));
  // build-13: Link previews first, the registration's domain and paths in its order, read-only (no fields, no Add path).
  const previews = within(cards).getByTestId("connected-app-editor-section-link-previews");
  assert.ok(before(previews, within(cards).getByTestId("connected-app-editor-section-card-buttons")));
  assert.equal(within(previews).getByTestId("own-app-link-preview-domain").textContent, "https://standup.example.test");
  // #proj-apps:#159: its additional origins follow the origin, under one "Domains" term.
  assert.deepEqual(within(previews).getAllByTestId("own-app-link-preview-additional-domain").map((item) => item.textContent), ["https://standup.example.org"]);
  assert.ok(within(previews).getByText("Domains"));
  assert.deepEqual(within(within(previews).getByTestId("own-app-link-preview-paths")).getAllByRole("listitem").map((item) => item.textContent), ["/standups/", "/teams/"]);
  assert.ok(within(previews).queryByRole("textbox") === null && within(previews).queryByRole("button") === null);
  assert.ok(within(cards).queryByTestId("connected-app-own-cards-none") === null);
  assert.ok(within(panel).queryByTestId("connected-app-own-save") === null, "card buttons act at once: no Save");

  const sharing = await openStandupTab(panel, "sharing");
  assert.ok(within(sharing).getByTestId("connected-app-editor-section-distribution"));
  // build-14: Who can install it; a server_local App is Only this server, with no share links to list.
  assert.equal(within(sharing).getByTestId("own-app-install-server-radio").getAttribute("aria-checked"), "true");
  assert.ok(within(sharing).queryByTestId("own-app-share-links") === null);
  const danger = within(sharing).getByTestId("connected-app-editor-section-danger");
  assert.ok(within(danger).getByTestId("connected-app-delete-card"));
  assert.ok(within(danger).queryByTestId("connected-app-regenerate-secret-button") === null, "the secret is under Sign-in and permissions");

  // Profile's Save sends the editor's PATCH (the checked scope with it) and stays on the tab; the panel's name follows.
  const profileAgain = await openStandupTab(panel, "profile");
  fireEvent.change(within(profileAgain).getByPlaceholderText("db9 Cloud Drive"), { target: { value: "Standup" } });
  fireEvent.change(within(profileAgain).getByTestId("app-editor-summary"), { target: { value: "Everyone’s progress in one card" } });
  fireEvent.change(within(profileAgain).getByTestId("app-editor-data-access-summary"), { target: { value: "Each day’s updates.\nThe summary card." } });
  fireEvent.click(within(panel).getByTestId("connected-app-own-save"));
  await waitFor(() => assert.equal(patches.length, 1));
  assert.equal(patches[0]!.url, "/integrations/clients/standup");
  assert.equal((patches[0]!.body as { name: string }).name, "Standup");
  // The one line and what it keeps go with the same PATCH, as typed (#17622 writes both at once).
  assert.equal((patches[0]!.body as { summary: string }).summary, "Everyone’s progress in one card");
  assert.equal((patches[0]!.body as { dataAccessSummary: string }).dataAccessSummary, "Each day’s updates.\nThe summary card.");
  assert.deepEqual((patches[0]!.body as { allowedScopes: string[] }).allowedScopes, ["openid", "profile", "identity", "email"]);
  await waitFor(() => assert.equal(within(panel).getByTestId("connected-app-own-tab-body").getAttribute("data-tab"), "profile"));
  await waitFor(() => assert.equal(panel.getAttribute("aria-label"), "Standup"));
  // The checked data group goes with the same Save.
  await waitFor(() => assert.deepEqual(puts.map((put) => [put.url, (put.body as { groups: string[] }).groups]), [["/integrations/clients/standup/app-notifications/permissions", ["server"]]]));
  // Saved, Overview's "What it keeps itself" reads it at once, its lines kept (build-07).
  fireEvent.click(within(panel).getByTestId("connected-app-own-tab-overview"));
  const keeps = await within(panel).findByTestId("connected-app-privacy-keeps-text");
  assert.equal(keeps.textContent, "Each day’s updates.\nThe summary card.");
  assert.match(keeps.className, /whitespace-pre-line/u);
});

test("Cards and links of an App whose buttons aren't this Server's to switch: its link previews, and no 'hasn't registered' line", async () => {
  setViewer("owner");
  // card_buttons null (an official App, or not installed here): no Card buttons section, but the registration is read.
  serveStandup({ actionEndpoint: { origin: "https://standup.example.test", paths: ["/standups/"], action_endpoint: null, card_buttons: null } });
  const panel = await openStandup();
  const cards = await openStandupTab(panel, "cards");
  const previews = await within(cards).findByTestId("connected-app-editor-section-link-previews");
  assert.equal(within(previews).getByTestId("own-app-link-preview-domain").textContent, "https://standup.example.test");
  assert.ok(within(cards).queryByTestId("connected-app-editor-section-card-buttons") === null);
  assert.ok(within(cards).queryByTestId("connected-app-own-cards-none") === null, "it did register link previews");
});

test("Sign-in and permissions' Redirect URLs (build-11): a box per URL, × and Add URL up to 5, problems on their box, the whole list saved", async () => {
  setViewer("owner");
  const first = "https://standup.example.test/callback";
  const local = "http://localhost:5173/callback";
  const { patches } = serveStandup({
    record: { returnUrls: [first, local] },
    patchRefusal: { status: 400, data: { code: "APP_RETURN_URLS_INVALID", error: "Return URL 2 must be HTTPS (or HTTP on localhost), without credentials or a fragment." } },
  });
  const panel = await openStandup();
  const access = await openStandupTab(panel, "access");
  const section = within(access).getByTestId("connected-app-editor-section-redirects");
  // After Sign in with Raft, before Permissions; no single Return URL field left.
  assert.ok(before(within(access).getByTestId("connected-app-editor-section-login"), section));
  assert.ok(before(section, within(access).getByTestId("connected-app-editor-section-permissions")));
  assert.ok(within(access).queryByText("Return URL") === null);
  assert.ok(within(section).getByRole("heading", { name: "Redirect URLs" }));
  assert.ok(within(section).getByText("Raft sends people back only to these addresses."));
  const boxes = () => within(section).getAllByTestId("own-app-redirect-url") as HTMLInputElement[];
  assert.deepEqual(boxes().map((box) => box.value), [first, local]);
  assert.equal(boxes()[1]!.getAttribute("aria-label"), "Redirect URL 2");
  // With more than one, the first says it is the main one.
  assert.equal(within(section).getByTestId("own-app-redirect-url-main").textContent, "The main one. The others are only for sending people back.");

  // A duplicate is flagged as it is typed, compared as the server compares them (host case, canonical form).
  fireEvent.click(within(section).getByTestId("own-app-redirect-url-add"));
  fireEvent.change(boxes()[2]!, { target: { value: "https://STANDUP.example.test/callback" } });
  assert.deepEqual(within(section).getAllByTestId("own-app-redirect-url-error").map((error) => error.textContent), ["Already listed above."]);
  assert.equal(boxes()[2]!.getAttribute("aria-invalid"), "true");
  // Up to 5: then Add URL goes and says why.
  fireEvent.click(within(section).getByTestId("own-app-redirect-url-add"));
  fireEvent.click(within(section).getByTestId("own-app-redirect-url-add"));
  assert.equal(boxes().length, 5);
  assert.ok(within(section).queryByTestId("own-app-redirect-url-add") === null);
  assert.equal(within(section).getByTestId("own-app-redirect-url-max").textContent, "Up to 5 URLs.");
  // × removes that box only.
  fireEvent.click(within(section).getAllByRole("button", { name: "Remove redirect URL 3" })[0]!);
  assert.equal(boxes().length, 4);
  assert.ok(within(section).queryByTestId("own-app-redirect-url-error") === null, "the duplicate went with its box");

  // Save: an address the server won't take stops it, on its box; nothing is sent.
  fireEvent.change(boxes()[2]!, { target: { value: "http://standup.example.test/other" } });
  fireEvent.click(within(panel).getByTestId("connected-app-own-save"));
  await waitFor(() => assert.deepEqual(within(section).getAllByTestId("own-app-redirect-url-error").map((error) => error.textContent), ["Use an https:// address (http:// only for localhost), with no sign-in details or # part."]));
  assert.equal(patches.length, 0);
  // The form's banner points at it too (Save is in the footer, the box may be out of view).
  assert.ok(within(panel).getByText("Fix the address marked under Redirect URLs first."));
  // An empty main URL with others filled would quietly make the next one main: it is flagged, not dropped.
  fireEvent.change(boxes()[2]!, { target: { value: "https://standup.example.test/other" } });
  fireEvent.change(boxes()[0]!, { target: { value: "" } });
  fireEvent.click(within(panel).getByTestId("connected-app-own-save"));
  await waitFor(() => assert.equal(within(section).getByTestId("own-app-redirect-url-error").textContent, "The main URL can't be empty. To make the next one main, remove this box with ×."));
  assert.equal(patches.length, 0);
  // Fixed, it saves the whole list in order, empty boxes left out; the server's refusal of URL 2 shows on box 2.
  fireEvent.change(boxes()[0]!, { target: { value: first } });
  fireEvent.change(boxes()[1]!, { target: { value: "" } });
  fireEvent.click(within(panel).getByTestId("connected-app-own-save"));
  await waitFor(() => assert.equal(patches.length, 1));
  const body = patches[0]!.body as Record<string, unknown>;
  assert.deepEqual(body.returnUrls, [first, "https://standup.example.test/other"]);
  assert.ok(!("returnUrl" in body), "the list alone: returnUrl would have to agree with its first entry");
  await waitFor(() => assert.equal(within(section).getByTestId("own-app-redirect-url-error").textContent, "Return URL 2 must be HTTPS (or HTTP on localhost), without credentials or a fragment."));
  assert.equal(boxes()[2]!.getAttribute("aria-invalid"), "true", "the second URL sent is the third box (the second was empty)");
});

test("a refused list names its box by the server's details.index (slock #17778), the English text only when it has none", () => {
  const refusal = (data: Record<string, unknown>) => ({ response: { status: 400, data: { code: "APP_RETURN_URLS_INVALID", ...data } } });
  // Boxes: an address, an empty one (not sent), another. Sent: [0] the first box, [1] the third.
  const boxes = ["https://a.example.test/cb", "", "https://b.example.test/cb"];
  // details.index wins over the text (here naming another entry on purpose).
  assert.equal(returnUrlRefusalRow(refusal({ error: "Return URL 1 is listed twice.", details: { index: 1 } }), boxes), 2);
  assert.equal(returnUrlRefusalRow(refusal({ error: "Return URL 2 is listed twice.", details: { index: 0 } }), boxes), 0);
  // An index that isn't one of the URLs sent, or isn't an integer, names no box (and the text isn't read then).
  for (const index of [2, -1, 0.5, "1", null]) {
    assert.equal(returnUrlRefusalRow(refusal({ error: "Return URL 1 is listed twice.", details: { index } }), boxes), null, String(index));
  }
  // An older server: no details, the 1-based position in its text.
  assert.equal(returnUrlRefusalRow(refusal({ error: "Return URL 2 must be HTTPS (or HTTP on localhost), without credentials or a fragment." }), boxes), 2);
  // A refusal of the whole list names none.
  assert.equal(returnUrlRefusalRow(refusal({ error: "An App can have at most 5 return URLs; this list has 6." }), boxes), null);
  assert.equal(returnUrlRefusalRow({ response: { status: 400, data: { code: "APP_RETURN_URLS_CONFLICT", error: "Return URL 1", details: { index: 0 } } } }, boxes), null);
});

const SHARED_LINKS = {
  links: [{
    id: "link-contoso", clientId: "standup", targetServerSlug: "contoso", expiresAt: "2026-12-13T00:00:00.000Z", revokedAt: null,
    consumedAt: null, lastUsedAt: null, createdAt: "2026-11-13T00:00:00.000Z", updatedAt: "2026-11-13T00:00:00.000Z",
  }],
  usedLinks: [
    { id: "link-northwind", targetServerSlug: "northwind", consumedAt: "2026-11-10T00:00:00.000Z", installed: true, installedAt: "2026-11-10T00:00:00.000Z" },
    { id: "link-fabrikam", targetServerSlug: "fabrikam", consumedAt: "2026-11-02T00:00:00.000Z", installed: false, installedAt: null },
  ],
  serverOnly: { available: false, blockedBy: ["installed_elsewhere"] },
};

test("Sharing's Who can install it (build-14): a shared App's answer, why it can't be only here, and its links by slug: remove a used one's install, revoke a waiting one", async () => {
  setViewer("owner");
  const { posts, deletes } = serveStandup({ record: { appType: "third_party_global" }, shareLinks: SHARED_LINKS });
  const panel = await openStandup();
  const sharing = await openStandupTab(panel, "sharing");
  const who = within(sharing).getByTestId("own-app-who-can-install");
  assert.ok(within(who).getByRole("heading", { name: "Who can install it" }));
  const radio = (tier: string) => within(who).getByTestId(`own-app-install-${tier}-radio`);
  assert.equal(radio("links").getAttribute("aria-checked"), "true");
  assert.ok(within(who).getByText("Each link installs it on one server you name, once. It doesn't show in Discover."));
  // The server says up front what keeps it from Only this server: that answer is off, and says why.
  await waitFor(() => assert.ok(radio("server").hasAttribute("data-disabled")));
  assert.equal(within(who).getByTestId("own-app-install-server-blocked").textContent, "Another server still has it installed.");
  // Request publishing waits until Everyone, in Marketplace is chosen.
  assert.ok(within(sharing).queryByTestId("connected-app-publish-request-card") === null);
  assert.ok(within(sharing).queryByTestId("connected-app-private-share-card") === null, "no second share-link form");

  const table = within(sharing).getByTestId("own-app-share-link-table");
  assert.deepEqual(within(table).getAllByRole("columnheader").map((head) => head.textContent), ["Server", "Status", "Actions"]);
  const [northwind, fabrikam] = within(table).getAllByTestId("own-app-share-link-used");
  assert.match(northwind!.textContent ?? "", /^northwindInstalled Nov 10(, 2026)?Used/u);
  // Used, and no longer installed there: nothing to remove.
  assert.equal(fabrikam!.textContent, "fabrikamNot installed there nowUsed");
  const contoso = within(table).getByTestId("own-app-share-link-waiting");
  assert.match(contoso.textContent ?? "", /^contosoLink made Nov 13(, 2026)? · not used yetWaiting/u);
  // Its URL was shown once, when it was made (not in this visit): no copy.
  assert.ok(within(contoso).queryByTestId("own-app-share-link-copy") === null);
  assert.ok(within(sharing).getByTestId("own-app-share-link-new"));

  // Remove app asks first, naming that server's notice, then removes once.
  fireEvent.click(within(northwind!).getByRole("button", { name: "Remove the app from northwind" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove Standup Notes from northwind?" });
  assert.match(dialog.textContent ?? "", /That server's owners and admins get a notice\./u);
  assert.equal(posts.length, 0);
  fireEvent.click(within(dialog).getByTestId("own-app-share-link-remove-confirm"));
  await waitFor(() => assert.deepEqual(posts, ["/integrations/clients/standup/share-links/link-northwind/remove"]));
  // Revoke a waiting link.
  fireEvent.click(within(contoso).getByTestId("own-app-share-link-revoke"));
  await waitFor(() => assert.deepEqual(deletes, ["/integrations/clients/standup/share-links/link-contoso"]));
});

test("Who can install it: a server_local App chooses links (nothing sent until a link is made); a shared one with nothing in the way goes back to Only this server at once", async () => {
  setViewer("owner");
  const { posts } = serveStandup();
  const panel = await openStandup();
  let sharing = await openStandupTab(panel, "sharing");
  fireEvent.click(within(sharing).getByTestId("own-app-install-links-radio"));
  await waitFor(() => assert.ok(within(sharing).getByTestId("own-app-share-links")));
  assert.equal(posts.length, 0);
  assert.ok(within(sharing).queryByTestId("own-app-share-link-table") === null, "no links yet");
  fireEvent.click(within(sharing).getByTestId("own-app-share-link-new"));
  assert.ok(within(sharing).getByTestId("connected-app-share-target-input"));
  // Everyone, in Marketplace: Request publishing shows; choosing doesn't send it.
  fireEvent.click(within(sharing).getByTestId("own-app-install-marketplace-radio"));
  await waitFor(() => assert.ok(within(sharing).getByTestId("connected-app-publish-request-card")));
  assert.equal(posts.length, 0);
  cleanup();

  // A shared App with one link waiting: Only this server asks first (that link stops working), then acts.
  const shared = serveStandup({ record: { appType: "third_party_global" }, shareLinks: { ...SHARED_LINKS, usedLinks: [], serverOnly: { available: true, blockedBy: [] } } });
  const again = await openStandup();
  sharing = await openStandupTab(again, "sharing");
  await within(sharing).findByTestId("own-app-share-link-waiting");
  fireEvent.click(within(sharing).getByTestId("own-app-install-server-radio"));
  const confirm = await screen.findByRole("dialog", { name: "Make it only for this server?" });
  assert.match(confirm.textContent ?? "", /1 link not used yet stops working\./u);
  assert.deepEqual(shared.posts, []);
  fireEvent.click(within(confirm).getByTestId("own-app-install-server-confirm"));
  await waitFor(() => assert.deepEqual(shared.posts, ["/integrations/clients/standup/server-only"]));
  await waitFor(() => assert.equal(within(sharing).getByTestId("own-app-install-server-radio").getAttribute("aria-checked"), "true"));
  cleanup();

  // Refused after all (a request came in since the read): the reason in plain words, and it stays shared.
  serveStandup({ record: { appType: "third_party_global" }, shareLinks: { links: [], usedLinks: [], serverOnly: { available: true, blockedBy: [] } }, serverOnlyRefusal: "APP_REQUESTS_PENDING" });
  const third = await openStandup();
  sharing = await openStandupTab(third, "sharing");
  await waitFor(() => assert.ok(!within(sharing).getByTestId("own-app-install-server-radio").hasAttribute("data-disabled")));
  fireEvent.click(within(sharing).getByTestId("own-app-install-server-radio"));
  assert.ok(await within(third).findByText("Another server has an install or sign-in request for it open."));
  assert.equal(within(sharing).getByTestId("own-app-install-links-radio").getAttribute("aria-checked"), "true");
});

test("an App in Marketplace review: Overview's Sharing says the Marketplace and that its review waits, as the Sharing tab has it", async () => {
  setViewer("owner");
  serveStandup({ record: { appType: "third_party_global", publishStatus: "in_review" }, shareLinks: { links: [], usedLinks: [], serverOnly: { available: false, blockedBy: ["marketplace"] } } });
  const panel = await openStandup();
  assert.equal((await within(panel).findByTestId("connected-app-information-sharing")).textContent, "SharingEveryone, in the marketplace · Review pending");
  const sharing = await openStandupTab(panel, "sharing");
  assert.equal(within(sharing).getByTestId("own-app-install-marketplace-radio").getAttribute("aria-checked"), "true");
});

test("Basic information's Sharing: only here, the Servers its links name, or the Marketplace", () => {
  assert.equal(ownAppSharingId({ appType: "server_local", publishStatus: "private" }), "apps.detail.sharing.serverOnly");
  // Its first share link made it third_party_global, which never goes back.
  assert.equal(ownAppSharingId({ appType: "third_party_global", publishStatus: "private" }), "apps.detail.own.sharing.links");
  // In review: the Marketplace, as the Sharing tab has it chosen (Basic information adds that it waits: ownAppSharingLine).
  assert.equal(ownAppSharingId({ appType: "third_party_global", publishStatus: "in_review" }), "apps.detail.own.sharing.marketplace");
  assert.equal(ownAppSharingId({ appType: "third_party_global", publishStatus: "published" }), "apps.detail.own.sharing.marketplace");
  assert.equal(ownAppSharingId({ appType: "third_party_global", publishStatus: "unpublish_requested" }), "apps.detail.own.sharing.marketplace");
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

// A new Marketplace listing needs a paid plan on the App's Server
// (#proj-apps:#156): on Free, Request publish (AppEditorShareRows) is off, and
// the reason shows as text (no hover on mobile) with the way to Plan & billing.
const paidPlanClient = {
  id: "client-row-1",
  serverId: "server-1",
  clientId: "tracker",
  appType: "server_local",
  publishStatus: "private",
  category: "Productivity & Collaboration",
  dataAccessSummary: null,
  publishRejectionReason: null,
  name: "Tracker",
  description: "Tracks things",
  whenToUse: null,
  homepageUrl: null,
  returnUrl: null,
  agentManifestUrl: null,
  allowedScopes: null,
  logoUrl: null,
  humanMarketplaceVisible: false,
  enableBot: false,
} as unknown as OAuthClientRecord;

function mountShareRows(plan: string, publishStatus: OAuthClientRecord["publishStatus"] = "private") {
  const current = { ...server, plan, role: "owner" as const };
  useServerStore.setState({ servers: [current], current, billing: null, members: [], loading: false } as never);
  api.get = (async (url: string) => {
    if (url === "/billing/subscription") return { data: { plan } };
    throw new Error(`unexpected GET ${url}`);
  }) as typeof api.get;
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <AppEditorShareRows
          client={{ ...paidPlanClient, publishStatus }}
          saving={false}
          publishDisabled={false}
          onWithdrawPublish={() => {}}
          onRequestPublish={() => {}}
          onClientUpdated={() => {}}
          onError={() => {}}
          shareLinks={false}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}


test("on a Free Server, Request publish is off and says why, with a link to Plan & billing", async () => {
  mountShareRows("free");
  const card = screen.getByTestId("connected-app-publish-request-card");
  const button = within(card).getByTestId("connected-app-request-publish-button") as HTMLButtonElement;
  assert.equal(button.disabled, true);
  const reason = within(card).getByTestId("connected-app-publish-paid-plan");
  assert.match(reason.textContent ?? "", /needs a paid plan/);
  assert.equal(button.getAttribute("aria-describedby"), reason.id, "the reason describes the button");
  const link = within(reason).getByRole("link", { name: "Upgrade in Plan & billing" });
  assert.equal(link.getAttribute("href"), "/s/launch/settings/billing");
  // The billing summary is read for the fresh plan.
  await waitFor(() => assert.equal(useServerStore.getState().billing?.plan, "free"));
});

test("on a pro, founder or partner Server, Request publish is on and there is no paid-plan note", async () => {
  for (const plan of ["pro", "founder", "partner"]) {
    mountShareRows(plan);
    const button = screen.getByTestId("connected-app-request-publish-button") as HTMLButtonElement;
    assert.equal(button.disabled, false, plan);
    assert.ok(screen.queryByTestId("connected-app-publish-paid-plan") === null, plan);
    cleanup();
  }
});

test("on a Free Server, an App already waiting for review can still be withdrawn", () => {
  mountShareRows("free", "publish_requested");
  assert.ok(screen.queryByTestId("connected-app-publish-request-card") === null, "no new request while one waits");
  const withdraw = screen.getByTestId("connected-app-withdraw-publish-button") as HTMLButtonElement;
  assert.equal(withdraw.disabled, false);
});
