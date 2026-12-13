import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import { resetServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { openOwnAppTab, openYours, yoursCard } from "./helpers/appsYours";
import { TestIntlProvider } from "./helpers/intl";
import { serveMarketplaceListingsFromAppRecords } from "./helpers/marketplaceListings";
import { chooseRegisterAppMenuItem } from "./helpers/registerAppMenu";
import { openAppUpdateReview } from "./helpers/appUpdateReview";

// The Apps page's Yours scope (PR 3 of the Apps redesign): the two scopes and
// the old tab names, Yours' cards in their order, its origin filter, a
// member's read-only view, and that everything an installed row offered is
// still reached from what its card opens.

serveMarketplaceListingsFromAppRecords();

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const HERE = "server-1";
const server: Server = {
  id: HERE,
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

const originalStores = { createChannel: useChannelStore.getState().createChannel, sendMessage: useMessageStore.getState().sendMessage, agents: useAgentStore.getState().agents };

afterEach(() => {
  cleanup();
  Object.assign(api, originalApi);
  useChannelStore.setState({ createChannel: originalStores.createChannel });
  useMessageStore.setState({ sendMessage: originalStores.sendMessage });
  useAgentStore.setState({ agents: originalStores.agents });
  forgetMarketplaceRecords();
  resetServerFeatureFlagsForTests();
});

const base = (id: string, name: string, fields: Record<string, unknown> = {}) => ({
  id,
  serverId: "publisher-server",
  clientId: `${id}-key`,
  appType: "third_party_global",
  publishStatus: "published",
  category: "Developer Tools",
  dataAccessSummary: null,
  publishRejectionReason: null,
  name,
  description: `${name} description.`,
  whenToUse: null,
  homepageUrl: `https://${id}.example.test`,
  returnUrl: `https://${id}.example.test/callback`,
  agentManifestUrl: null,
  allowedScopes: ["openid", "profile"],
  logoUrl: null,
  humanMarketplaceVisible: true,
  enableBot: false,
  createdByUserId: "user-9",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  ...fields,
});

// GET /integrations/marketplace: another Server's App installed here.
const listed = (id: string, name: string, fields: Record<string, unknown> = {}) => base(id, name, {
  official: false,
  purpose: "",
  installationId: `${id}-install`,
  installStatus: "active",
  botGrant: null,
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
  ...fields,
});

// GET /integrations/clients: an App built on this Server.
const built = (id: string, name: string, fields: Record<string, unknown> = {}) => base(id, name, {
  serverId: HERE,
  appType: "server_local",
  publishStatus: "private",
  humanMarketplaceVisible: false,
  createdByUserId: "user-1",
  ...fields,
});

const serviceItem = (id: string, name: string, kind: "url" | "template") => ({
  kind: "mcp",
  id,
  name,
  description: `${name} description.`,
  logoUrl: null,
  homepageUrl: null,
  category: "Other",
  distribution: "server_local",
  source: { kind, templateKey: kind === "template" ? id : null, maintainedByRaft: kind === "template" },
  status: { health: "reachable", toolCount: 3, connectionCount: 1, actionNeeded: 0 },
});

const installState = (approvalRequired: boolean) => ({
  installation_id: "install-1",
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
});

/**
 * A Server with one of each: another Server's App (Tracker, its bot not yet
 * added), one whose update waits (Figma), a private share (Ledger), an App
 * built and installed here (Deploy bot), one built here and not installed
 * (Draft tool), a listed service (Notion) and one connected by its URL (Team
 * wiki). The server marks what waits for App managers only.
 */
function serveApps({ manager = true, draftMaker = "user-1", serviceConnection, serviceReason }: { manager?: boolean; draftMaker?: string; serviceConnection?: string; serviceReason?: string | null } = {}) {
  const gets: string[] = [];
  const deletes: string[] = [];
  api.get = (async (url: string) => {
    gets.push(url);
    if (url === "/integrations/clients") {
      return { data: [
        built("deploys", "Deploy bot", { installationId: "deploys-install", installStatus: "active" }),
        built("draft", "Draft tool", { createdByUserId: draftMaker }),
      ] };
    }
    if (url === "/integrations/marketplace") {
      return { data: [
        listed("tracker", "Tracker", { enableBot: true, bot: { offered: true, grant: "pending", handle: "tracker" } }),
        listed("figma", "Figma", { permissionApprovalRequired: true, ...(manager ? { needsAdminReview: true } : {}) }),
        listed("ledger", "Ledger", { publishStatus: "private", humanMarketplaceVisible: false, privateShared: true }),
      ] };
    }
    if (url === "/integrations/overview") return { data: [] };
    if (url === "/mcp/apps") {
      const notion = serviceItem("notion", "Notion", "template");
      // What only App managers are sent; a test may send it to anyone.
      const status = {
        ...notion.status,
        ...(serviceConnection ? { defaultConnectionStatus: serviceConnection } : {}),
        // Every viewer's (#wg-apps-ux:#51).
        ...(serviceReason !== undefined ? { reason: serviceReason } : {}),
      };
      return { data: { apps: [{ ...notion, status }, serviceItem("wiki", "Team wiki", "url")] } };
    }
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    if (url === "/integrations/marketplace/figma/install/app-notifications") return { data: installState(true) };
    if (/^\/integrations\/marketplace\/[^/]+\/install\/app-notifications$/u.test(url)) return { data: installState(false) };
    if (url.endsWith("/share-links")) throw { response: { status: 404, data: { error: "not found" } } };
    if (url.endsWith("/app-notifications")) {
      return { data: { request_revision: 0, current_revision_id: null, current_groups: [], current_events: [], pending_revision: null, webhook: null } };
    }
    if (url.startsWith("/mcp/apps/")) throw { response: { status: 404, data: { error: "not found" } } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { enabled: false } };
    return { data: {} };
  }) as typeof api.post;
  api.delete = (async (url: string) => {
    deletes.push(url);
    return { data: {} };
  }) as typeof api.delete;
  return { gets, deletes };
}

// A member's view of the Team wiki MCP App while MCP App accounts are on: no account of theirs yet.
function memberWikiView() {
  return {
    id: "wiki",
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server", "connections", "agents", "distribution", "danger"],
    profile: { name: "Team wiki", description: "Team wiki description.", homepageUrl: null, logoUrl: null, category: null, whenToUse: null },
    source: { kind: "url", templateKey: null, maintainedByRaft: false },
    server: {
      endpointUrl: "https://wiki.example.test/mcp",
      transport: "streamable_http",
      authKind: "oauth",
      requiredHeaderNames: [],
      serverInfo: null,
      authProbe: null,
      health: { status: "reachable", checkedAt: null, error: null, latencyMs: null },
      toolCount: 3,
      tools: [],
      enabled: true,
    },
    connections: [],
    membersCanConnect: true,
    personalAccounts: true,
    myAgents: [],
    defaultConnectionId: null,
    agentsSummary: { total: 0, usingDefault: 0, pinned: 0, off: 0, actionNeeded: 0 },
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage: false },
  };
}

// The address the page is at: every search it has had since the render, and a way to change it.
const address: { searches: string[]; pathname: string; navigate: NavigateFunction | null } = { searches: [], pathname: "", navigate: null };

function AddressProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    address.navigate = navigate;
  }, [navigate]);
  useEffect(() => {
    address.searches.push(location.search);
  }, [location.search]);
  useEffect(() => {
    address.pathname = location.pathname;
  }, [location.pathname]);
  return null;
}

const currentSearch = () => address.searches.at(-1) ?? "";

function renderApps(entry = "/s/launch/apps", variant: "page" | "settings" = "page") {
  address.searches = [];
  address.navigate = null;
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AddressProbe />
        <IntegrationsSection variant={variant} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

/**
 * The address gains a parameter while the page stays open (a bot's profile
 * opening adds `?profile=`): the others are kept, and the page has rendered
 * with the new address when this returns.
 */
async function addressGains(name: string, value: string) {
  const params = new URLSearchParams(currentSearch());
  params.set(name, value);
  const search = `?${params.toString()}`;
  await act(async () => {
    await address.navigate?.({ search });
  });
  await waitFor(() => assert.ok(address.searches.includes(search), `the address never was ${search}`));
}

const shownScope = () => (screen.queryByTestId("connected-apps-yours-tab") ? "yours" : screen.queryByTestId("connected-apps-marketplace-tab") ? "discover" : "none");

const cardIds = (yours: HTMLElement) => Array.from(within(yours).getByTestId("connected-apps-yours-collection").children)
  .map((card) => card.getAttribute("data-testid")?.replace("connected-app-item-", ""));

async function loadedYours(): Promise<HTMLElement> {
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Tracker");
  return yours;
}

async function pickOrigin(current: string, next: string) {
  fireEvent.click(screen.getByRole("combobox", { name: `Filter: ${current}` }));
  const option = await screen.findByRole("option", { name: next });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await waitFor(() => assert.ok(screen.getByRole("combobox", { name: `Filter: ${next}` })));
}

test("the page opens on Yours; a link's old tab name opens the scope that holds its list now", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  await loadedYours();
  const scope = screen.getByTestId("connected-apps-tabs");
  assert.deepEqual(within(scope).getAllByRole("radio").map((segment) => segment.textContent?.replace(/\d+$/u, "")), ["Yours", "Discover"]);
  assert.equal(screen.getByTestId("connected-apps-tab-yours-count").textContent, "7");
  assert.equal(screen.getByTestId("connected-apps-tab-yours").getAttribute("aria-checked"), "true");

  for (const [tab, shown] of [["marketplace", "connected-apps-marketplace-tab"], ["discover", "connected-apps-marketplace-tab"], ["installed", "connected-apps-yours-tab"], ["myapps", "connected-apps-yours-tab"], ["nonsense", "connected-apps-yours-tab"]] as const) {
    cleanup();
    forgetMarketplaceRecords();
    serveApps();
    renderApps(`/s/launch/apps?tab=${tab}`);
    assert.ok(await screen.findByTestId(shown), tab);
    assert.ok(screen.queryByTestId(shown === "connected-apps-yours-tab" ? "connected-apps-marketplace-tab" : "connected-apps-yours-tab") === null, tab);
  }
});

test("Yours lists every App once as a card, those that need someone first, then today's order", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  assert.deepEqual(cardIds(yours), ["figma", "tracker", "ledger", "deploys", "notion", "wiki", "draft"]);
  const figma = within(yours).getByTestId("connected-app-item-figma");
  assert.equal(figma.getAttribute("data-state"), "updateNeedsApproval");
  assert.equal(within(figma).getByTestId("app-card-status").textContent, "Update needs your approval");
  // Only the App that waits has a button; where each came from is its source line.
  assert.equal(within(yours).getAllByTestId("app-card-action").length, 1);
  const source = (id: string) => within(within(yours).getByTestId(`connected-app-item-${id}`)).getByTestId("app-card-source").textContent;
  assert.equal(source("tracker"), "By Acme");
  assert.equal(source("ledger"), "Shared · By Acme");
  assert.equal(source("deploys"), "Built in-house");
  assert.equal(source("notion"), "Listed by Raft");
  assert.equal(source("wiki"), "Custom MCP");
  assert.equal(source("draft"), "Built in-house");
  // No App type, no address, no Edit or Uninstall on a card. MCP is named
  // only on an App someone added by its address, in its source line (R12).
  const collection = within(yours).getByTestId("connected-apps-yours-collection");
  const text = (collection.textContent ?? "").replace("Custom MCP", "");
  assert.ok(!/MCP|Raft App|https?:|example\.test/u.test(text), collection.textContent ?? "");
  assert.ok(within(collection).queryByRole("link") === null);
  assert.ok(within(collection).queryByTestId("apps-mcp-tag") === null);
  for (const name of ["Edit", /^Remove /u]) assert.ok(within(collection).queryByRole("button", { name }) === null, String(name));
});

test("an App built here names its maker from the Server's people; one whose maker left says Built in-house alone", async () => {
  setViewer("owner");
  // The people the page already has: no request is made for them here.
  useServerStore.setState({ members: [
    { userId: "user-1", email: null, name: "olivia", displayName: "Olivia Owner", description: null, avatarUrl: null, role: "owner", joinedAt: "2026-06-25T00:00:00.000Z" },
  ] });
  const { gets } = serveApps({ draftMaker: "user-gone" });
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  const source = (id: string) => within(within(yours).getByTestId(`connected-app-item-${id}`)).getByTestId("app-card-source").textContent;
  assert.equal(source("deploys"), "Built in-house · by Olivia Owner");
  // Its maker is no longer among the Server's people.
  assert.equal(source("draft"), "Built in-house");
  // A service added by its MCP URL says Custom MCP, and names no maker.
  assert.equal(source("wiki"), "Custom MCP");
  // Another Server's App names its publisher, never one of this Server's people.
  assert.equal(source("tracker"), "By Acme");
  assert.ok(!gets.some((url) => url.includes("/members")), gets.join(" "));

  // A member reads the same line.
  cleanup();
  forgetMarketplaceRecords();
  setViewer("member");
  useServerStore.setState({ members: [
    { userId: "user-1", email: null, name: "olivia", displayName: null, description: null, avatarUrl: null, role: "owner", joinedAt: "2026-06-25T00:00:00.000Z" },
  ] });
  serveApps({ manager: false, draftMaker: "user-gone" });
  renderApps();
  const membersYours = await loadedYours();
  await within(membersYours).findByText("Notion");
  assert.equal(within(within(membersYours).getByTestId("connected-app-item-deploys")).getByTestId("app-card-source").textContent, "Built in-house · by olivia");
  assert.equal(within(within(membersYours).getByTestId("connected-app-item-draft")).getByTestId("app-card-source").textContent, "Built in-house");
});

test("the origin filter shows Filter with its value and keeps the Apps from that origin; nothing left says which filter is on", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  // One filter on Yours: its Source, no Category.
  assert.equal(screen.getByTestId("apps-filter-origin").textContent, "Filter: All");
  assert.ok(screen.queryByTestId("connected-apps-category-filter") === null);
  assert.ok(screen.queryByTestId("apps-filter-clear-all") === null);

  await pickOrigin("All", "Internal");
  assert.deepEqual(cardIds(yours), ["deploys", "draft"]);
  assert.equal(screen.getByTestId("apps-filter-origin").textContent, "Filter: Internal");
  assert.ok(screen.getByTestId("apps-filter-origin").hasAttribute("data-has-value"));
  await pickOrigin("Internal", "Shared with you");
  assert.deepEqual(cardIds(yours), ["ledger"]);
  await pickOrigin("Shared with you", "Added by URL");
  assert.deepEqual(cardIds(yours), ["wiki"]);
  await pickOrigin("Added by URL", "From marketplace");
  assert.deepEqual(cardIds(yours), ["figma", "tracker", "notion"]);
  // The scope's count is the whole list, not the filtered one.
  assert.equal(screen.getByTestId("connected-apps-tab-yours-count").textContent, "7");

  // With the search too: nothing matches, and the state names both conditions.
  fireEvent.change(screen.getByRole("searchbox", { name: "Search connected apps" }), { target: { value: "ledger" } });
  const noMatch = await screen.findByTestId("apps-no-match");
  assert.ok(within(noMatch).getByText("No apps match this view"));
  assert.ok(noMatch.textContent?.includes("“ledger”") && noMatch.textContent.includes("From marketplace"), noMatch.textContent ?? "");
  assert.ok(within(yours).queryByTestId("connected-apps-yours-collection") === null);
  fireEvent.click(within(noMatch).getByTestId("apps-no-match-clear-all"));
  await waitFor(() => assert.equal(cardIds(yours).length, 7));
  assert.equal(screen.getByTestId("apps-filter-origin").textContent, "Filter: All");

  // Discover has its own filter, its Category, and not this one.
  fireEvent.click(screen.getByTestId("connected-apps-tab-discover"));
  await screen.findByTestId("connected-apps-marketplace-tab");
  assert.ok(screen.queryByTestId("apps-filter-origin") === null);
  assert.ok(screen.getByTestId("connected-apps-category-filter"));
});

test("a Server with no Apps says so under the new scope names; its button opens Discover", async () => {
  setViewer("owner");
  api.get = (async (url: string) => (url === "/mcp/apps" ? { data: { apps: [] } } : url === "/integrations/link-preview-consents" ? { data: { allowed: [], declined: [] } } : { data: [] })) as typeof api.get;
  api.post = (async () => ({ data: { enabled: false } })) as typeof api.post;
  renderApps();
  const empty = await screen.findByTestId("apps-yours-empty");
  assert.ok(within(empty).getByText("No apps yet"));
  fireEvent.click(within(empty).getByRole("button", { name: "Browse apps" }));
  assert.ok(await screen.findByTestId("connected-apps-marketplace-tab"));

  cleanup();
  forgetMarketplaceRecords();
  setViewer("member");
  renderApps();
  const memberEmpty = await screen.findByTestId("apps-yours-empty");
  assert.ok(within(memberEmpty).getByText("Server owners and admins add apps here."));
  assert.ok(within(memberEmpty).queryByRole("button") === null);
});

test("a member reads Yours: no Add, no state button, and only what a member could open before", async () => {
  setViewer("member");
  const { gets } = serveApps({ manager: false });
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  // No line about who changes the Apps (v33 A1 m-yours), and no Add.
  assert.ok(screen.queryByTestId("apps-admin-only-note") === null);
  assert.ok(screen.queryByTestId("register-app-menu-trigger") === null);
  assert.ok(screen.queryByRole("button", { name: "Add app" }) === null);
  // Yours alone: a member has no Discover (R15), so there is no scope to switch.
  assert.ok(screen.queryByTestId("connected-apps-tabs") === null);
  assert.ok(screen.queryByTestId("connected-apps-tab-discover") === null);
  // The same Apps; nothing is marked as waiting for a member, and no card has a button of its own.
  assert.deepEqual(cardIds(yours), ["tracker", "figma", "ledger", "deploys", "notion", "wiki", "draft"]);
  assert.ok(within(yours).queryByTestId("app-card-action") === null);
  assert.ok(within(yours).queryByTestId("app-card-status") === null);
  // An installed App's detail was readable by a member and still is; an
  // editor never was, so those cards are not buttons.
  const cards = Array.from(yours.querySelectorAll("[data-app-card-open]")).map((card) => card.getAttribute("aria-label"));
  assert.deepEqual(cards, ["Tracker", "Figma", "Ledger", "Deploy bot"]);
  fireEvent.click(yoursCard(yours, "Deploy bot"));
  // Privacy: what the App says it keeps, not what it can see (an owner's or admin's card).
  await screen.findByTestId("connected-app-privacy-keeps");
  for (const absent of ["connected-app-installed-edit", "connected-app-installed-uninstall", "connected-app-editor", "installed-app-notifications", "connected-app-privacy-sees"]) {
    assert.ok(screen.queryByTestId(absent) === null, absent);
  }
  assert.deepEqual(gets.filter((url) => url.startsWith("/mcp/apps/") || url.includes("/app-notifications")), []);
});

test("with MCP App accounts on, a member's connected-service card opens its read-only details with their accounts", async () => {
  setViewer("member");
  const { gets } = serveApps({ manager: false });
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    if (url === "/mcp/apps/wiki") {
      gets.push(url);
      return { data: memberWikiView() };
    }
    return get(url, config as never);
  }) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { evaluations: [{ key: "mcp_personal_accounts", enabled: true }] } };
    return { data: {} };
  }) as typeof api.post;
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Team wiki");
  // The services' cards are buttons now; the built App's editor still isn't, and no card has a state button.
  await waitFor(() => assert.deepEqual(
    Array.from(yours.querySelectorAll("[data-app-card-open]")).map((card) => card.getAttribute("aria-label")),
    ["Tracker", "Figma", "Ledger", "Deploy bot", "Notion", "Team wiki"],
  ));
  assert.ok(within(yours).queryByTestId("app-card-action") === null);
  fireEvent.click(yoursCard(yours, "Team wiki"));
  // The side panel as every App's (#wg-apps-ux:#21): Overview, their own accounts first (v6), no tab row.
  const detail = await screen.findByRole("region", { name: "Team wiki" });
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
  assert.ok(await within(detail).findByTestId("mcp-member-accounts"));
  assert.ok(within(detail).queryByTestId("mcp-app-tabs") === null);
  // A member with no agents of their own has no empty "Your agents" section (accounts-07).
  assert.ok(within(detail).getByTestId("mcp-member-accounts-intro"));
  assert.ok(within(detail).queryByText("Your agents") === null);
  // Nothing an admin manages: no Edit, who can use it, Sharing or Remove.
  for (const absent of ["mcp-app-edit", "mcp-app-save", "agent-access-card", "mcp-app-tab-sharing", "connected-app-publish-request-card", "mcp-accounts", "mcp-members-can-connect", "mcp-app-delete-card"]) {
    assert.ok(within(detail).queryByTestId(absent) === null, absent);
  }
  assert.ok(gets.includes("/mcp/apps/wiki"));
});

test("on an older server (no reason), a connected service's connection state shows to App managers only, also when the read carries it for a member", async () => {
  setViewer("owner");
  serveApps({ serviceConnection: "expired" });
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  const notion = within(yours).getByTestId("connected-app-item-notion");
  assert.equal(notion.getAttribute("data-state"), "sign_in_expired");
  assert.ok(within(notion).getByTestId("app-card-status"));
  assert.deepEqual(cardIds(yours).slice(0, 2), ["figma", "notion"]);

  // The server sends a member null there; the page doesn't rely on it.
  cleanup();
  forgetMarketplaceRecords();
  setViewer("member");
  serveApps({ manager: false, serviceConnection: "expired" });
  renderApps();
  const membersYours = await loadedYours();
  await within(membersYours).findByText("Notion");
  assert.equal(within(membersYours).getByTestId("connected-app-item-notion").getAttribute("data-state"), "normal");
  assert.ok(within(membersYours).queryByTestId("app-card-status") === null);
  assert.ok(within(membersYours).queryByTestId("app-card-action") === null);
  assert.deepEqual(cardIds(membersYours), ["tracker", "figma", "ledger", "deploys", "notion", "wiki", "draft"]);
});

test("a connected service's reason shows to every viewer; its step is an App manager's, and opens its details", async () => {
  setViewer("owner");
  const { gets } = serveApps({ serviceReason: "sign_in_expired" });
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  const notion = within(yours).getByTestId("connected-app-item-notion");
  assert.equal(notion.getAttribute("data-state"), "sign_in_expired");
  assert.equal(within(notion).getByTestId("app-card-status").textContent, "Sign-in expired");
  assert.equal(within(notion).getByTestId("app-card-attention-dot").getAttribute("data-mark"), "warning");
  fireEvent.click(within(notion).getByRole("button", { name: "Sign in again Notion" }));
  await waitFor(() => assert.ok(gets.includes("/mcp/apps/notion")));

  // A member reads the same reason, with no button (the list doesn't say whether they may use their own account)
  // and a grey mark; it still comes first.
  cleanup();
  forgetMarketplaceRecords();
  setViewer("member");
  serveApps({ manager: false, serviceReason: "sign_in_expired" });
  renderApps();
  const membersYours = await loadedYours();
  await within(membersYours).findByText("Notion");
  const membersNotion = within(membersYours).getByTestId("connected-app-item-notion");
  assert.equal(within(membersNotion).getByTestId("app-card-status").textContent, "Sign-in expired · Waiting for an admin to sign in again");
  assert.ok(within(membersNotion).queryByTestId("app-card-action") === null);
  assert.equal(within(membersNotion).getByTestId("app-card-attention-dot").getAttribute("data-mark"), "muted");
  assert.equal(cardIds(membersYours)[0], "notion");

  // A reason this page has no words for reads as none.
  cleanup();
  forgetMarketplaceRecords();
  serveApps({ manager: false, serviceReason: "quota_exceeded" });
  renderApps();
  const unknown = await loadedYours();
  await within(unknown).findByText("Notion");
  assert.equal(within(unknown).getByTestId("connected-app-item-notion").getAttribute("data-state"), "normal");
});

test("another Server's App: the card opens its detail, where its homepage, its bot, and Uninstall are", async () => {
  setViewer("owner");
  const { deletes } = serveApps();
  renderApps();
  const yours = await loadedYours();
  fireEvent.click(yoursCard(yours, "Tracker"));
  const uninstall = await screen.findByTestId("connected-app-installed-uninstall");
  const detail = screen.getByRole("region", { name: "Tracker" });
  assert.ok(detail.contains(uninstall));
  // Open: the homepage the row linked to.
  assert.equal(within(detail).getByRole("link", { name: /tracker\.example\.test/u }).getAttribute("href"), "https://tracker.example.test");
  // Bot add: the pending bot's section, with its Add.
  assert.ok(within(detail).getByTestId("connected-app-bot-section"));
  // No editor for an App this Server didn't build.
  assert.ok(within(detail).queryByTestId("connected-app-installed-edit") === null);
  // Uninstall: asks first, then removes the installation and closes the detail.
  fireEvent.click(uninstall);
  assert.ok(await screen.findByRole("dialog", { name: "Remove Tracker from Launch Server?" }));
  assert.deepEqual(deletes, []);
  fireEvent.click(screen.getByTestId("connected-app-uninstall-confirm-button"));
  await waitFor(() => assert.deepEqual(deletes, ["/integrations/marketplace/tracker/install"]));
  await waitFor(() => assert.ok(screen.queryByTestId("connected-app-installed-uninstall") === null));
});

test("an update that waits: the card's Review opens the detail, whose update banner opens the review with Approve update", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  const yours = await loadedYours();
  fireEvent.click(within(yours).getByRole("button", { name: "Review Figma" }));
  const review = await screen.findByTestId("installed-app-notifications");
  assert.ok(await within(review).findByTestId("app-update-pending"));
  const dialog = await openAppUpdateReview();
  assert.ok(within(dialog).getByRole("button", { name: "Approve update" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
  // The same detail as the card opens, so Uninstall is there too.
  assert.ok(screen.getByTestId("connected-app-installed-uninstall"));
});

test("an App built here: its installed detail has its editor on tabs, or the card opens the editor when it isn't installed; share links are in the editor", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  const yours = await loadedYours();

  // Installed here: the card opens the installed detail (as its name did), whose tabs after Overview are its editor (D22): no Edit, no Uninstall.
  fireEvent.click(yoursCard(yours, "Deploy bot"));
  assert.ok(await screen.findByTestId("connected-app-own-tabs"));
  assert.ok(screen.queryByTestId("connected-app-installed-edit") === null);
  assert.ok(screen.queryByTestId("connected-app-installed-uninstall") === null);
  // Who can install it (its share links) and Delete are on Sharing, the client secret on Sign-in and permissions; no editor dialog opens.
  const sharing = await openOwnAppTab("sharing");
  assert.ok(await within(sharing).findByTestId("own-app-who-can-install"));
  assert.ok(within(sharing).getByTestId("connected-app-delete-card"));
  const access = await openOwnAppTab("access");
  assert.ok(within(access).getByTestId("connected-app-regenerate-secret-button"));
  assert.ok(screen.queryByTestId("connected-app-editor") === null);

  // Not installed here: the card opens the editor itself, as its row's Edit did.
  fireEvent.click(yoursCard(yours, "Draft tool"));
  const editor = await screen.findByTestId("connected-app-editor");
  assert.ok(within(editor).getByText("Edit Draft tool"));
  assert.ok(await within(editor).findByTestId("connected-app-private-share-card"));
});

test("a connected service: the card opens its details in the side panel for an App manager", async () => {
  setViewer("owner");
  const { gets } = serveApps();
  renderApps();
  const yours = await loadedYours();
  await within(yours).findByText("Team wiki");
  assert.equal(gets.some((url) => url.startsWith("/mcp/apps/")), false);
  fireEvent.click(yoursCard(yours, "Team wiki"));
  await waitFor(() => assert.ok(gets.includes("/mcp/apps/wiki")));
  assert.ok(await screen.findByRole("region", { name: "Team wiki" }));
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
});

test("Add app lists the ways to add an App, each with what it is; Build your own replaces the developer form", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  await loadedYours();
  assert.equal(screen.getByTestId("register-app-menu-trigger").textContent, "Add app");
  const trigger = screen.getByTestId("register-app-menu-trigger");
  await act(async () => {
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
  });
  const menu = await screen.findByTestId("register-app-menu");
  // v33 A3 add-menu with v7 part 5 E1's Build your own (#wg-apps-ux:#54): four ways, the MCP URL one last under a
  // line. No developer form (cindyz, AppFather).
  assert.deepEqual(within(menu).getAllByRole("menuitem").map((item) => item.textContent), [
    "Explore appsBrowse what other teams use",
    "Install from a share linkAn app another server shared with you",
    "Build your ownDescribe it and an agent builds it",
    "Connect with an MCP URLAdvanced",
  ]);
  assert.equal(within(menu).getAllByRole("separator").length, 1);
  fireEvent.keyDown(menu, { key: "Escape" });
});

const BUILDER = { id: "agent-builder", name: "builder", displayName: "Builder", avatarUrl: null, description: null, status: "active", serverRole: "member", deletedAt: null, inMemberLists: true, assistantOwnerUserId: null };
const SCOUT = { ...BUILDER, id: "agent-scout", name: "scout", displayName: "Scout" };
// Not offered: someone's personal assistant, a deleted agent and an App's own bot.
const NOT_BUILDERS = [
  { ...BUILDER, id: "agent-pa", name: "pa", displayName: "Assistant", assistantOwnerUserId: "user-1" },
  { ...BUILDER, id: "agent-gone", name: "gone", displayName: "Gone", deletedAt: "2026-10-01T00:00:00.000Z" },
  { ...BUILDER, id: "agent-appbot", name: "tracker", displayName: "Tracker bot", managedByAppInstallId: "tracker-install" },
];

/**
 * Build your own's writes: `createChannel` answers each name with `answers` in turn (an error object is thrown),
 * `sendMessage` with `posted` (an error object is thrown). Both record what they were called with.
 */
function serveBuild({ agents = [BUILDER, SCOUT, ...NOT_BUILDERS], answers = [], posted = [] }: { agents?: unknown[]; answers?: unknown[]; posted?: unknown[] } = {}) {
  const creates: { name: string; description?: string; opts: unknown }[] = [];
  const sends: { channelId: string; content: string; mentions: unknown }[] = [];
  useAgentStore.setState({ agents, agentActivities: {}, loading: false, loadAgents: async () => {} } as never);
  useChannelStore.setState({
    createChannel: (async (name: string, description?: string, opts?: unknown) => {
      creates.push({ name, description, opts });
      const answer = answers[creates.length - 1];
      if (answer instanceof Error || (answer && typeof answer === "object" && "response" in answer)) throw answer;
      return { id: `channel-${creates.length}`, name };
    }) as never,
  });
  useMessageStore.setState({
    sendMessage: (async (channelId: string, content: string, _a?: unknown, _b?: unknown, _c?: unknown, _d?: unknown, mentions?: unknown) => {
      sends.push({ channelId, content, mentions });
      const answer = posted[sends.length - 1];
      if (answer) throw answer;
      return { messageId: `message-${sends.length}`, pendingMentionActions: [], unresolvedMentionHandles: [], deliveryWarnings: [] };
    }) as never,
  });
  return { creates, sends };
}

async function openBuild(): Promise<HTMLElement> {
  await chooseRegisterAppMenuItem("build");
  return screen.findByTestId("apps-build-dialog");
}

async function pickBuilder(dialog: HTMLElement, id: string) {
  fireEvent.click(within(dialog).getByTestId("apps-build-agent"));
  const option = await screen.findByTestId(`apps-build-agent-${id}`);
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await waitFor(() => assert.ok(within(dialog).getByTestId("apps-build-start").textContent?.startsWith("Start with")));
}

const startButton = (dialog: HTMLElement) => within(dialog).getByTestId("apps-build-start") as HTMLButtonElement;

test("Add › Build your own: Start waits for what and who; it makes the private #build- channel with the agent, posts the request @mentioning it and opens the channel", async () => {
  setViewer("owner");
  serveApps();
  const { creates, sends } = serveBuild();
  renderApps();
  await loadedYours();
  const dialog = await openBuild();
  assert.ok(within(dialog).getByText("Build your own app"));
  assert.ok(screen.queryByTestId("connected-app-editor") === null, "no developer form");
  assert.ok(within(dialog).queryByText("Set it up yourself") === null, "no link to the developer form");
  assert.ok(within(dialog).getByText("Only this server can use it. You can share it later."));
  assert.ok(within(dialog).getByText("The agent may change these while it builds. You approve the result once."));
  assert.equal(startButton(dialog).textContent, "Start");
  assert.ok(startButton(dialog).disabled, "Start is off with nothing filled");
  fireEvent.change(within(dialog).getByTestId("apps-build-description"), { target: { value: "Deploy status for the team" } });
  assert.ok(startButton(dialog).disabled, "Start is off until an agent is picked");
  // Only the server's agents that can build are offered.
  fireEvent.click(within(dialog).getByTestId("apps-build-agent"));
  for (const id of ["agent-builder", "agent-scout"]) assert.ok(await screen.findByTestId(`apps-build-agent-${id}`));
  for (const agent of NOT_BUILDERS) assert.ok(screen.queryByTestId(`apps-build-agent-${agent.id}`) === null, `${agent.id} is offered`);
  const builder = screen.getByTestId("apps-build-agent-agent-builder");
  fireEvent.pointerDown(builder, { pointerType: "mouse" });
  fireEvent.click(builder);
  await waitFor(() => assert.equal(startButton(dialog).textContent, "Start with Builder"));
  assert.equal(startButton(dialog).textContent, "Start with Builder");
  assert.ok(within(dialog).getByText("Builder may change these while it builds. You approve the result once."));
  assert.ok(!startButton(dialog).disabled);
  fireEvent.click(startButton(dialog));
  await waitFor(() => assert.equal(address.pathname, "/s/launch/channel/channel-1"));
  assert.deepEqual(creates, [{ name: "build-deploy-status-team", description: "Deploy status for the team", opts: { visibility: "private", agentIds: ["agent-builder"] } }]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].channelId, "channel-1");
  assert.ok(sends[0].content.startsWith("@builder please build a Raft App for this server: Deploy status for the team"), sends[0].content);
  assert.match(sends[0].content, /Capabilities to start with: people sign in with Raft; agents can use it; it shows previews of its links\./u);
  assert.match(sends[0].content, /prepare its registration with `raft integration app prepare` so I can approve it\.$/u);
  assert.deepEqual(sends[0].mentions, [{ type: "agent", id: "agent-builder", name: "builder" }]);
  await waitFor(() => assert.ok(screen.queryByTestId("apps-build-dialog") === null));
});

test("Add › Build your own: a taken name moves to -2; an agent that can't join, or a request that didn't post, says so and stays", async () => {
  setViewer("owner");
  serveApps();
  const taken = { response: { status: 409, data: { error: 'Channel name "build-deploy-status" is already taken' } } };
  const cantJoin = { response: { status: 400, data: { code: "agent_not_in_server", error: "Agent not found in this server" } } };
  const { creates, sends } = serveBuild({ answers: [taken, cantJoin, undefined], posted: [{ response: { status: 500 } }] });
  renderApps();
  await loadedYours();
  const dialog = await openBuild();
  fireEvent.change(within(dialog).getByTestId("apps-build-description"), { target: { value: "Deploy status" } });
  // Untick "Agents can use it"; tick "Posts cards with buttons in chat".
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Agents can use it" }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Posts cards with buttons in chat" }));
  await pickBuilder(dialog, "agent-scout");
  fireEvent.click(startButton(dialog));
  // build-deploy-status was taken, so build-deploy-status-2; Scout can't join it.
  const refused = await within(dialog).findByTestId("apps-build-error");
  assert.equal(refused.textContent, "Scout can't be added to a channel on this server. Choose another agent.");
  assert.deepEqual(creates.map((create) => create.name), ["build-deploy-status", "build-deploy-status-2"]);
  assert.equal(sends.length, 0);
  // Another agent: the channel is made, the request fails to post; Start posts it there again, no second channel.
  await pickBuilder(dialog, "agent-builder");
  await waitFor(() => assert.ok(within(dialog).queryByTestId("apps-build-error") === null));
  fireEvent.click(startButton(dialog));
  const notPosted = await within(dialog).findByTestId("apps-build-error");
  assert.equal(notPosted.textContent, "#build-deploy-status was created, but the request wasn't posted. Start posts it there again.");
  assert.match(sends[0].content, /Capabilities to start with: people sign in with Raft; it posts cards with buttons in chat; it shows previews of its links\./u);
  fireEvent.click(startButton(dialog));
  await waitFor(() => assert.equal(address.pathname, "/s/launch/channel/channel-3"));
  assert.equal(creates.length, 3);
  assert.deepEqual(sends.map((send) => send.channelId), ["channel-3", "channel-3"]);
});

test("Add › Build your own on a server with no agents says so, and Start stays off", async () => {
  setViewer("owner");
  serveApps();
  serveBuild({ agents: NOT_BUILDERS });
  renderApps();
  await loadedYours();
  const dialog = await openBuild();
  assert.equal(within(dialog).getByTestId("apps-build-no-agents").textContent, "There are no agents on this server yet. Add one in Agents, then come back.");
  fireEvent.change(within(dialog).getByTestId("apps-build-description"), { target: { value: "Deploy status" } });
  assert.ok(startButton(dialog).disabled);
});

test("Add › Explore apps opens Discover", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  await loadedYours();
  await chooseRegisterAppMenuItem("explore");
  assert.ok(await screen.findByTestId("connected-apps-marketplace-tab"));
  assert.equal(shownScope(), "discover");
});

test("Add › Install from a share link takes the pasted link to its page; anything else says so and stays", async () => {
  setViewer("owner");
  serveApps();
  renderApps();
  await loadedYours();
  await chooseRegisterAppMenuItem("share-link");
  const dialog = await screen.findByTestId("apps-share-link-dialog");
  assert.ok(within(dialog).getByText("Paste the link the app's maker sent you."));
  const input = within(dialog).getByTestId("apps-share-link-input");
  // Focus starts in the field: the dialog is for pasting the link.
  await waitFor(() => assert.ok(document.activeElement === input, "focus starts in the share-link field"));
  const next = within(dialog).getByTestId("apps-share-link-continue");
  assert.ok((next as HTMLButtonElement).disabled);
  fireEvent.change(input, { target: { value: "https://example.com/s/launch/apps" } });
  fireEvent.click(next);
  assert.ok(await within(dialog).findByTestId("apps-share-link-invalid"));
  assert.ok(screen.getByTestId("apps-share-link-dialog"));
  // A link made on another Raft address works the same: only its token is read.
  fireEvent.change(input, { target: { value: "  https://raft.example/integration-invites/tok%20en-1  " } });
  assert.ok(within(dialog).queryByTestId("apps-share-link-invalid") === null);
  fireEvent.click(next);
  await waitFor(() => assert.equal(address.pathname, "/integration-invites/tok%20en-1"));
  await waitFor(() => assert.ok(screen.queryByTestId("apps-share-link-dialog") === null));
});

test("the links that open an installed App's detail still do, on Yours", async () => {
  setViewer("owner");
  serveApps();
  // An App bot's profile names its App by the App's id.
  renderApps("/s/launch/apps?installed_app=ledger");
  assert.ok(await screen.findByTestId("connected-app-installed-uninstall"));
  assert.ok(screen.getByRole("region", { name: "Ledger" }).contains(screen.getByTestId("connected-app-detail-body")));
  assert.ok(screen.getByTestId("connected-apps-yours-tab"));

  cleanup();
  forgetMarketplaceRecords();
  serveApps();
  // The link an App sends to get its bot added names its client id; it wins over a scope named beside it.
  renderApps("/s/launch/apps?tab=marketplace&app_bot=tracker-key");
  assert.ok(await screen.findByTestId("connected-app-bot-section"));
  assert.equal(shownScope(), "yours");
  // The scope named in the link is not applied again when the address changes later: both left the address, in
  // one replace that names the App the link opened (its own address, so a reload keeps it open).
  await waitFor(() => assert.equal(currentSearch(), "?installed_app=tracker"));
  await addressGains("profile", "x");
  assert.equal(shownScope(), "yours");
  assert.equal(currentSearch(), "?installed_app=tracker&profile=x");
});

test("a link's ?tab= is used once and leaves the address: a later address change keeps the scope the person chose", async () => {
  setViewer("owner");
  serveApps();
  renderApps("/s/launch/apps?tab=discover&keep=1");
  assert.ok(await screen.findByTestId("connected-apps-marketplace-tab"));
  await openYours();
  assert.equal(shownScope(), "yours");
  // Opening a bot's profile from an App's detail adds ?profile= to the address.
  await addressGains("profile", "x");
  assert.equal(shownScope(), "yours");
  // It left the address in one replace, the other parameter kept.
  assert.deepEqual(address.searches, ["?tab=discover&keep=1", "?keep=1", "?keep=1&profile=x"]);
});

test("?tab= beside ?app_bot= leaves the address with it in one replace, and is not applied again afterwards", async () => {
  setViewer("owner");
  serveApps();
  renderApps("/s/launch/apps?tab=discover&app_bot=tracker-key&keep=1");
  // Until the list is read the link's scope shows; then the bot link opens its App on Yours.
  assert.ok(await screen.findByTestId("connected-app-bot-section"));
  assert.equal(shownScope(), "yours");
  await waitFor(() => assert.ok(!currentSearch().includes("app_bot"), currentSearch()));
  await addressGains("profile", "x");
  assert.equal(shownScope(), "yours");
  assert.deepEqual(address.searches, ["?tab=discover&app_bot=tracker-key&keep=1", "?keep=1&installed_app=tracker", "?keep=1&installed_app=tracker&profile=x"]);
  // A link followed while the page is open is used the same way, once.
  await addressGains("tab", "discover");
  await waitFor(() => assert.equal(shownScope(), "discover"));
  await waitFor(() => assert.equal(currentSearch(), "?keep=1&installed_app=tracker&profile=x"));
  await openYours();
  await addressGains("member", "y");
  assert.equal(shownScope(), "yours");
});

test("Settings › Applications shows the same Yours, with Add in its header", async () => {
  setViewer("owner");
  serveApps();
  renderApps("/s/launch/settings/applications", "settings");
  const yours = await loadedYours();
  await within(yours).findByText("Notion");
  assert.deepEqual(cardIds(yours), ["figma", "tracker", "ledger", "deploys", "notion", "wiki", "draft"]);
  assert.ok(screen.getByTestId("register-app-menu-trigger"));
  // As before: no page head, no link-preview row and no Discover count in Settings.
  assert.ok(screen.queryByTestId("apps-page") === null);
  assert.ok(screen.queryByTestId("apps-link-previews") === null);
  assert.ok(screen.queryByTestId("connected-apps-tab-discover-count") === null);
});
