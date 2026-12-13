// An MCP App's details (#wg-apps-ux:#21, Kirby's design): they open in the same side panel as every
// other App (not the old editor dialog), from Yours and from Discover, with three tabs (Overview,
// Accounts, Sharing; a member Overview and their own accounts), the App's own address
// (`?mcp_app=<id>`, `&app_tab=` for a tab after Overview) with Back and a reload, Edit for the
// profile on Overview, who can use it as an App built here's, and Remove (or Delete, for one
// connected by its URL) at the end of Overview.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, test } from "vitest";
import { useEffect } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import api from "../src/api/client";
import type { McpAppView, McpAppViewWire, McpServerSuggestionWire } from "../src/components/settings/mcpApps/mcpAppApi";
import type { McpModelAccountsView } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { resetServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { yoursCard } from "./helpers/appsYours";
import { TestIntlProvider } from "./helpers/intl";
import { serveMarketplaceListingsFromAppRecords } from "./helpers/marketplaceListings";
import { chooseRegisterAppMenuItem } from "./helpers/registerAppMenu";

serveMarketplaceListingsFromAppRecords();

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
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
  useAgentStore.setState({ agents: [
    { id: "atlas", name: "atlas", displayName: "Atlas", avatarUrl: null, createdAt: "2026-01-01T00:00:00.000Z", creatorType: "user", creatorId: "user-2", creator: null },
    { id: "scout", name: "scout", displayName: "Scout", avatarUrl: null, createdAt: "2026-01-02T00:00:00.000Z", creatorType: "user", creatorId: "user-2", creator: null },
  ] } as never);
}

afterEach(() => {
  cleanup();
  Object.assign(api, originalApi);
  forgetMarketplaceRecords();
  resetServerFeatureFlagsForTests();
});

const listItem = (id: string, name: string, kind: "url" | "template") => ({
  kind: "mcp",
  id,
  name,
  description: `${name} description.`,
  logoUrl: null,
  homepageUrl: null,
  category: "Other",
  distribution: "server_local",
  source: { kind, templateKey: kind === "template" ? id : null, maintainedByRaft: kind === "template", publisherName: kind === "template" ? name : null },
  status: { health: "reachable", toolCount: 2, connectionCount: 1, actionNeeded: 0 },
});

function appView(id: string, name: string, kind: "url" | "template", viewer: "manager" | "member" = "manager"): McpAppView {
  return {
    id,
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server", "connections", "agents", "distribution", "danger"],
    profile: { name, description: `${name} description.`, homepageUrl: null, logoUrl: null, category: "Other", whenToUse: null },
    source: { kind, templateKey: kind === "template" ? id : null, maintainedByRaft: kind === "template", publisherName: kind === "template" ? name : null },
    server: {
      endpointUrl: `https://${id}.example.test/mcp`, transport: "streamable_http", authKind: "oauth", requiredHeaderNames: [], authProbe: null,
      // Team wiki's server has told its protocol version; Notion's hasn't.
      serverInfo: kind === "url" ? { protocolVersion: "2025-06-18" } : null,
      // Checked just now: opening the details doesn't check again (#587 site 9).
      health: { status: "reachable", checkedAt: new Date().toISOString(), error: null, latencyMs: 40 },
      toolCount: 2, tools: [{ name: "search", title: "Search pages" }, { name: "create" }], enabled: true,
    },
    connections: [],
    membersCanConnect: true,
    personalAccounts: true,
    myAgents: [],
    defaultConnectionId: null,
    agentsSummary: { total: 2, usingDefault: 1, pinned: 0, noConnection: 0, off: 1, actionNeeded: 0 },
    // What the server says this viewer may switch (the assignment route's rule): an owner every agent, a member none here.
    agentAccess: { allAgents: false, agentIds: ["atlas"], exceptAgentIds: ["scout"], switchableAgentIds: viewer === "manager" ? ["atlas", "scout"] : [] },
    serverVouched: false,
    serverVouchedAt: null,
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage: viewer === "manager" },
  };
}

/** A Server with two MCP Apps: Notion, added from Raft's list, and Team wiki, connected by its URL. */
function serve({ member = false, personalAccounts = true, accountModel = null as null | "off" | ((appId: string) => McpModelAccountsView) } = {}) {
  const gets: string[] = [];
  const puts: Array<{ url: string; body: unknown }> = [];
  const patches: Array<{ url: string; body: unknown }> = [];
  const deletes: string[] = [];
  const views = new Map<string, McpAppView>([
    ["notion", appView("notion", "Notion", "template", member ? "member" : "manager")],
    ["wiki", appView("wiki", "Team wiki", "url", member ? "member" : "manager")],
  ]);
  api.get = (async (url: string) => {
    gets.push(url);
    // The account model's 账号 (#wg-apps-ux:#61): its view, or the 404 the server answers while it is off.
    const modelRead = /^\/mcp\/apps\/([^/]+)\/accounts$/u.exec(url);
    if (modelRead && accountModel === "off") throw { response: { status: 404, data: { code: "managed_mcp_account_model_off" } } };
    if (modelRead && accountModel) return { data: accountModel(modelRead[1]!) };
    if (url === "/mcp/apps") return { data: { apps: [listItem("notion", "Notion", "template"), listItem("wiki", "Team wiki", "url")] } };
    const view = /^\/mcp\/apps\/([^/]+)$/u.exec(url);
    if (view) {
      const found = views.get(view[1]!);
      if (found) return { data: found };
      throw { response: { status: 404, data: { error: "not found" } } };
    }
    if (url.endsWith("/account-agents")) return { data: { appId: "notion", personalAccounts: true, agents: [] } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { evaluations: [{ key: "mcp_personal_accounts", enabled: personalAccounts }, { key: "mcp_account_model", enabled: accountModel !== null }] } };
    return { data: {} };
  }) as typeof api.post;
  api.put = (async (url: string, body: unknown) => {
    puts.push({ url, body });
    const switched = /^\/mcp\/agents\/([^/]+)\/assignments\/([^/]+)$/u.exec(url);
    if (switched) {
      const current = views.get(switched[2]!)!;
      const agentId = switched[1]!;
      const access = current.agentAccess!;
      const on = (body as { enabled: boolean }).enabled;
      views.set(current.id, { ...current, agentAccess: {
        ...access,
        agentIds: on ? [...access.agentIds, agentId] : access.agentIds.filter((id) => id !== agentId),
        exceptAgentIds: on ? access.exceptAgentIds.filter((id) => id !== agentId) : [...access.exceptAgentIds, agentId],
      } });
    }
    return { data: {} };
  }) as typeof api.put;
  api.patch = (async (url: string, body: { profile: { name: string; description: string | null } }) => {
    patches.push({ url, body });
    const id = url.split("/").at(-1)!;
    const next = { ...views.get(id)!, profile: { ...views.get(id)!.profile, name: body.profile.name, description: body.profile.description } };
    views.set(id, next);
    return { data: next };
  }) as unknown as typeof api.patch;
  api.delete = (async (url: string) => {
    deletes.push(url);
    return { data: {} };
  }) as typeof api.delete;
  return { gets, puts, patches, deletes };
}

const address: { searches: string[]; navigate: NavigateFunction | null } = { searches: [], navigate: null };
function AddressProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    address.navigate = navigate;
  }, [navigate]);
  useEffect(() => {
    address.searches.push(location.search);
  }, [location.search]);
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

async function loadedYours(): Promise<HTMLElement> {
  const yours = await screen.findByTestId("connected-apps-yours-tab");
  await within(yours).findByText("Team wiki");
  return yours;
}

/** The open details: the side panel, named by the App, with its content read. */
async function openPanel(name: string): Promise<HTMLElement> {
  const panel = await screen.findByRole("region", { name });
  await within(panel).findByTestId("mcp-app-detail");
  await waitFor(() => assert.ok(within(panel).queryByText("Loading…") === null));
  return panel;
}

const tabNames = (panel: HTMLElement) => within(within(panel).getByTestId("mcp-app-tabs")).getAllByRole("tab").map((tab) => tab.textContent);

test("an MCP App opened from Yours is the side panel, not the editor dialog: Overview (its Accounts first) and Sharing, its address with each", async () => {
  setViewer("owner");
  const { gets } = serve();
  renderApps();
  const yours = await loadedYours();
  fireEvent.click(yoursCard(yours, "Team wiki"));
  const panel = await openPanel("Team wiki");
  assert.equal(panel.getAttribute("data-testid"), "app-detail-panel");
  assert.ok(screen.queryByTestId("mcp-app-editor") === null, "no editor dialog");
  assert.ok(gets.includes("/mcp/apps/wiki"));
  assert.equal(currentSearch(), "?mcp_app=wiki");
  // Its card shows selected.
  assert.equal(within(yours).getByTestId("connected-app-item-wiki").getAttribute("data-selected"), "");
  assert.deepEqual(tabNames(panel), ["Overview", "Sharing"]);

  // Overview: its description first, as body text with no heading (the panel reads on its own), then v6's Accounts
  // (cindyz: who it is used as before what it can do), who can use it, the server it connects to and its tools, its
  // category, Delete at the end; nothing the head (who makes it, its website) already says.
  const overview = within(panel).getByTestId("mcp-app-detail");
  assert.equal(overview.getAttribute("data-tab"), "overview");
  const description = within(overview).getByTestId("mcp-app-description");
  assert.equal(description.textContent, "Team wiki description.");
  assert.equal(description.tagName, "P");
  assert.ok(description === overview.firstElementChild, "the description comes right under the head");
  const accounts = within(overview).getByTestId("mcp-app-accounts-section");
  assert.ok(within(accounts).getByRole("heading", { name: "Accounts" }));
  assert.ok(await within(accounts).findByTestId("mcp-accounts"));
  const order = ["mcp-app-accounts-section", "agent-access-card", "mcp-app-server", "connected-app-information"]
    .map((id) => within(overview).getByTestId(id));
  for (let index = 1; index < order.length; index += 1) {
    assert.ok(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING, `${order[index - 1]!.dataset.testid} before ${order[index]!.dataset.testid}`);
  }
  assert.ok(within(overview).queryByTestId("connected-app-installed-about") === null, "no Intro heading");
  assert.equal(within(panel).getByTestId("mcp-app-developer").textContent, "Custom");
  // v6's Tools (#wg-apps-ux:#23): each tool by its name and its own words (here its title: it gave no description).
  assert.ok(within(overview).getByTestId("mcp-app-server"));
  assert.ok(within(overview).getByText("Search pages"));
  assert.ok(within(overview).getByText("search"));
  assert.ok(within(overview).getByTestId("mcp-server-url-locked"), "the address is a fact until Edit, in Basic information");
  assert.ok(within(overview).getByTestId("agent-access-card"));
  const information = within(overview).getByTestId("connected-app-information");
  assert.deepEqual(
    Array.from(information.querySelectorAll("[data-testid^='connected-app-information-']")).map((cell) => cell.getAttribute("data-testid")),
    ["connected-app-information-mcp-server", "connected-app-information-sign-in", "connected-app-information-transport", "connected-app-information-protocol-version", "connected-app-information-category"],
  );
  // The protocol version is labelled in its own cell (alone it reads as a date).
  assert.equal(within(information).getByTestId("connected-app-information-transport").textContent, "TransportStreamable HTTP");
  assert.equal(within(information).getByTestId("connected-app-information-protocol-version").textContent, "Protocol version2025-06-18");
  // The title says what the section decides; no line under it, and not a Raft App's "signs in as itself".
  assert.ok(within(overview).queryByTestId("connected-app-usage-line") === null);
  assert.ok(within(overview).queryByText(/signs in as itself/u) === null);
  // Edit sits at the head's end, beside the name (not under the website link).
  const edit = within(panel).getByTestId("mcp-app-edit");
  assert.ok(edit.parentElement === document.getElementById(panel.getAttribute("aria-labelledby") ?? "")?.parentElement?.parentElement, "Edit is in the head's row");
  // Connected by its URL: it keeps Delete (McpAppDangerZone's rules).
  assert.ok(within(within(overview).getByTestId("mcp-app-delete-card")).getByRole("button", { name: "Delete" }));
  // No separate Agents section: who can use it is the summary and Choose agents.
  assert.ok(within(overview).queryByTestId("mcp-app-agents-summary") === null);

  fireEvent.click(within(panel).getByTestId("mcp-app-tab-sharing"));
  await waitFor(() => assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "sharing"));
  // K5 (#wg-apps-ux:#31): who it reaches, one card of rows; no Distribution heading, no disabled Request publishing.
  assert.ok(within(panel).getByTestId("mcp-app-sharing-scope"));
  assert.ok(within(panel).queryByTestId("connected-app-editor-section-distribution") === null);
  assert.ok(within(panel).queryByTestId("connected-app-publish-request-card") === null);
  // The vouch is set with the agents on Overview (behind Who can use it's Edit); Sharing says so and goes there, onto Edit.
  const moved = within(panel).getByTestId("connected-app-server-vouch-moved");
  assert.ok(within(moved).getByText("Which agents can use it is set on Overview."));
  fireEvent.click(within(moved).getByRole("button", { name: "Go to Overview" }));
  await waitFor(() => assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview"));
  await waitFor(() => assert.ok(document.activeElement === within(panel).getByTestId("agent-access-choose"), "focus is on Edit, where the vouch is"));
  assert.equal(currentSearch(), "?mcp_app=wiki");

  // A tab is no Back step: Back closes the details, Forward opens them again.
  await act(async () => {
    await address.navigate?.(-1);
  });
  await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Team wiki" }) === null));
  assert.equal(currentSearch(), "");
  await act(async () => {
    await address.navigate?.(1);
  });
  assert.ok(await openPanel("Team wiki"));
  assert.equal(currentSearch(), "?mcp_app=wiki");
});

test("an old Accounts link opens Overview with its Accounts; an unknown App opens nothing", async () => {
  setViewer("owner");
  serve();
  renderApps("/s/launch/apps?mcp_app=notion&app_tab=accounts");
  const panel = await openPanel("Notion");
  assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview");
  assert.ok(await within(within(panel).getByTestId("mcp-app-accounts-section")).findByTestId("mcp-accounts"));
  assert.equal(within(panel).getByTestId("mcp-app-developer").textContent, "Notion");
  // No protocol version told: no cell for it.
  assert.ok(within(panel).getByTestId("connected-app-information-transport"));
  assert.ok(within(panel).queryByTestId("connected-app-information-protocol-version") === null);
  cleanup();

  serve();
  renderApps("/s/launch/apps?mcp_app=gone");
  await loadedYours();
  // An App this Server doesn't have: nothing opens, and the link leaves the address.
  await waitFor(() => assert.equal(currentSearch(), ""));
  assert.ok(screen.queryByTestId("app-detail-panel") === null);
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
});

test("a member's link: a tab they don't have shows Overview and the address says so; with MCP App accounts off the link leaves", async () => {
  setViewer("member");
  serve({ member: true });
  renderApps("/s/launch/apps?mcp_app=wiki&app_tab=sharing");
  const panel = await openPanel("Team wiki");
  assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview");
  await waitFor(() => assert.equal(currentSearch(), "?mcp_app=wiki"));
  cleanup();
  resetServerFeatureFlagsForTests();

  setViewer("member");
  serve({ member: true, personalAccounts: false });
  renderApps("/s/launch/apps?mcp_app=wiki");
  await screen.findByTestId("connected-apps-yours-tab");
  await waitFor(() => assert.equal(currentSearch(), ""));
  assert.ok(screen.queryByTestId("app-detail-panel") === null);
});

test("a member reads Overview and their own accounts: no Sharing, Edit, who can use it or Remove", async () => {
  setViewer("member");
  serve({ member: true });
  renderApps();
  const yours = await loadedYours();
  await waitFor(() => assert.ok(Array.from(yours.querySelectorAll("[data-app-card-open]")).some((card) => card.getAttribute("aria-label") === "Team wiki")));
  fireEvent.click(yoursCard(yours, "Team wiki"));
  const panel = await openPanel("Team wiki");
  // One tab: no tab row.
  assert.ok(within(panel).queryByTestId("mcp-app-tabs") === null);
  for (const absent of ["mcp-app-edit", "agent-access-card", "mcp-app-delete-card", "mcp-app-refresh"]) {
    assert.ok(within(panel).queryByTestId(absent) === null, absent);
  }
  assert.ok(within(panel).getByTestId("mcp-app-server"));
  // A member reads where it connects, not its transport (#wg-apps-ux:#23).
  assert.ok(within(panel).getByTestId("mcp-server-url-locked"));
  assert.ok(within(panel).queryByTestId("connected-app-information-transport") === null);
  assert.ok(within(panel).queryByTestId("connected-app-information-protocol-version") === null);
  assert.ok(await within(within(panel).getByTestId("mcp-app-accounts-section")).findByTestId("mcp-member-accounts"));
  assert.ok(within(panel).queryByTestId("mcp-accounts") === null);
});

test("Edit on Overview: the profile and the address become fields, Save sends one PATCH and the Overview shows what was saved", async () => {
  setViewer("owner");
  const { patches } = serve();
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("Team wiki");
  fireEvent.click(within(panel).getByTestId("mcp-app-edit"));
  const form = await within(panel).findByTestId("mcp-app-edit-form");
  // Focus goes to the name: where the edit starts.
  await waitFor(() => assert.ok(document.activeElement === within(form).getByTestId("mcp-app-name"), "focus is on the name"));
  assert.ok(within(form).getByTestId("mcp-server-url-input"));
  fireEvent.change(within(form).getByTestId("mcp-app-name"), { target: { value: "Wiki" } });
  // A when-to-use over its limit can't be saved.
  const whenToUse = within(form).getByRole("textbox", { name: /when to use/iu });
  fireEvent.change(whenToUse, { target: { value: "x".repeat(400) } });
  assert.equal((within(panel).getByTestId("mcp-app-save") as HTMLButtonElement).disabled, true);
  fireEvent.change(whenToUse, { target: { value: "" } });
  assert.equal((within(panel).getByTestId("mcp-app-save") as HTMLButtonElement).disabled, false);
  // Cancel puts the draft back, and focus on Edit again.
  fireEvent.click(within(panel).getByTestId("mcp-app-edit-cancel"));
  await waitFor(() => assert.ok(within(panel).queryByTestId("mcp-app-edit-form") === null));
  await waitFor(() => assert.ok(document.activeElement === within(panel).getByTestId("mcp-app-edit"), "focus is on Edit"));
  assert.deepEqual(patches, []);

  fireEvent.click(within(panel).getByTestId("mcp-app-edit"));
  const again = await within(panel).findByTestId("mcp-app-edit-form");
  assert.equal((within(again).getByTestId("mcp-app-name") as HTMLInputElement).value, "Team wiki");
  fireEvent.change(within(again).getByTestId("mcp-app-name"), { target: { value: "Wiki" } });
  fireEvent.click(within(panel).getByTestId("mcp-app-save"));
  await waitFor(() => assert.equal(patches.length, 1));
  assert.equal(patches[0]!.url, "/mcp/apps/wiki");
  assert.equal((patches[0]!.body as { profile: { name: string } }).profile.name, "Wiki");
  assert.ok(!("endpointUrl" in (patches[0]!.body as object)), "an unchanged address is not sent");
  await waitFor(() => assert.ok(within(panel).queryByTestId("mcp-app-edit-form") === null));
  assert.ok(await screen.findByRole("region", { name: "Wiki" }));
  await waitFor(() => assert.ok(document.activeElement === screen.getByTestId("mcp-app-edit"), "focus is on Edit after a save"));
});

test("who can use it: Choose agents switches an agent on with the App's own assignment", async () => {
  setViewer("owner");
  const { puts } = serve();
  renderApps("/s/launch/apps?mcp_app=notion");
  const panel = await openPanel("Notion");
  const card = within(panel).getByTestId("agent-access-card");
  // The card says who can use it (App detail v6); the server vouch heads Edit's dialog, as an App built here's.
  assert.ok(within(card).queryByTestId("connected-app-server-vouch") === null);
  assert.equal(card.getAttribute("data-reach"), "selected");
  fireEvent.click(within(card).getByTestId("agent-access-choose"));
  const dialog = await screen.findByRole("dialog", { name: "Choose agents for Notion" });
  assert.ok(within(dialog).getByTestId("connected-app-server-vouch"));
  fireEvent.click(within(dialog).getByRole("switch", { name: "Scout can use it" }));
  await waitFor(() => assert.deepEqual(puts, [{ url: "/mcp/agents/scout/assignments/notion", body: { enabled: true } }]));
  await waitFor(() => assert.equal(within(dialog).getByRole("switch", { name: "Scout can use it" }).getAttribute("aria-checked"), "true"));
});

test("who can use it: the switches the server says this viewer may flip, and no others", async () => {
  setViewer("owner");
  serve();
  // As the server sends it to someone who may switch only the agents they made (here Atlas).
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    const answer = await get(url, config as never) as { data: McpAppView };
    return url === "/mcp/apps/notion"
      ? { data: { ...answer.data, agentAccess: { ...answer.data.agentAccess!, switchableAgentIds: ["atlas"] } } }
      : answer;
  }) as typeof api.get;
  renderApps("/s/launch/apps?mcp_app=notion");
  const panel = await openPanel("Notion");
  fireEvent.click(within(within(panel).getByTestId("agent-access-card")).getByTestId("agent-access-choose"));
  const dialog = await screen.findByRole("dialog", { name: "Choose agents for Notion" });
  const locked = (name: string) => {
    const control = within(dialog).getByRole("switch", { name });
    return control.hasAttribute("data-disabled") || control.getAttribute("aria-disabled") === "true" || control.hasAttribute("disabled");
  };
  assert.equal(locked("Atlas can use it"), false);
  assert.equal(locked("Scout can use it"), true);
});

test("Remove from the panel: an App added from Raft's list says Remove and what goes; Remove deletes it and closes the details", async () => {
  setViewer("owner");
  const { deletes } = serve();
  renderApps();
  const yours = await loadedYours();
  fireEvent.click(yoursCard(yours, "Notion"));
  const panel = await openPanel("Notion");
  const remove = within(panel).getByTestId("mcp-app-delete-card");
  assert.ok(within(remove).getByText("Remove from Launch Server"));
  fireEvent.click(within(remove).getByRole("button", { name: "Remove Notion" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove Notion from Launch Server?" });
  fireEvent.click(within(dialog).getByTestId("mcp-app-delete-confirm"));
  await waitFor(() => assert.deepEqual(deletes, ["/mcp/apps/notion"]));
  await waitFor(() => assert.ok(screen.queryByRole("region", { name: "Notion" }) === null));
  await waitFor(() => assert.equal(currentSearch(), ""));
});

test("Settings › Applications keeps the centred dialog of the same details", async () => {
  setViewer("owner");
  serve();
  renderApps("/s/launch/settings/integrations", "settings");
  const yours = await loadedYours();
  fireEvent.click(yoursCard(yours, "Team wiki"));
  const dialog = await screen.findByRole("dialog", { name: "Team wiki" });
  assert.ok(await within(dialog).findByTestId("mcp-app-tabs"));
  assert.ok(screen.queryByTestId("app-detail-panel") === null);
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
});


/**
 * Add ▸ Connect with an MCP URL's answers: the check, the App it makes, and its sign-in (the start, then the attempt).
 * `posts` records each request in order.
 */
function serveAddByUrl(probe: Record<string, unknown>, { personalAccounts = true, attempts = ["connected"] }: { personalAccounts?: boolean; attempts?: string[] } = {}) {
  const { puts } = serve({ personalAccounts });
  // Each sign-in's attempt answers the next status in turn (the last one repeats).
  let starts = 0;
  // Turning the new App on for an agent: recorded, answered as the server does.
  api.put = (async (url: string, body: unknown) => {
    puts.push({ url, body });
    return { data: {} };
  }) as typeof api.put;
  const views = new Map<string, unknown>();
  const posts: Array<{ url: string; body: unknown }> = [];
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => {
    const attempt = /^\/mcp\/oauth\/attempts\/(attempt-\d+)$/u.exec(url);
    if (attempt) {
      const status = attempts[Math.min(Number(attempt[1]!.slice(8)) - 1, attempts.length - 1)];
      return { data: { attemptId: attempt[1], status, connectionId: status === "connected" ? "conn-1" : null } };
    }
    return views.has(url) ? { data: views.get(url) } : get(url, config as never);
  }) as typeof api.get;
  api.post = (async (url: string, body: unknown) => {
    posts.push({ url, body });
    if (url === "/feature-flags/evaluate") return { data: { evaluations: [{ key: "mcp_personal_accounts", enabled: personalAccounts }] } };
    if (url === "/mcp/probe") return { data: { endpointUrl: "https://docs.example.test/mcp", latencyMs: 10, ...probe } };
    if (url === "/mcp/apps") {
      const made = appView("docs", (body as { profile: { name: string } }).profile.name, "url");
      views.set("/mcp/apps/docs", made);
      return { data: made };
    }
    if (url === "/mcp/apps/docs/connections/oauth/start") {
      starts += 1;
      return { data: { authorizationUrl: "https://docs.example.test/authorize", attemptId: `attempt-${starts}`, connectionId: "conn-1" } };
    }
    return { data: {} };
  }) as typeof api.post;
  return { posts: () => posts.filter((post) => post.url !== "/feature-flags/evaluate"), puts };
}

/** The result page says the latest sign-in finished (its attempt then answers its status). */
async function signInFinishes(attemptId: string) {
  await act(async () => {
    const channel = new BroadcastChannel("raft-managed-mcp-oauth-result");
    channel.postMessage({ type: "raft-managed-mcp-oauth-result", attemptId });
    channel.close();
  });
}

async function checkUrl(url: string): Promise<HTMLElement> {
  await chooseRegisterAppMenuItem("mcp-server");
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  assert.equal(dialog.getAttribute("data-step"), "url");
  assert.ok(within(dialog).getByText("Connect with an MCP URL"));
  // No Advanced badge on the title: the Add menu's line already says so (#wg-apps-ux:#55).
  assert.ok(within(dialog).queryByText("Advanced") === null, "the title has no Advanced badge");
  fireEvent.change(within(dialog).getByTestId("apps-add-service-url"), { target: { value: url } });
  fireEvent.click(within(dialog).getByTestId("apps-add-service-check"));
  await waitFor(() => assert.equal(screen.getByTestId("apps-add-service-dialog").getAttribute("data-step"), "choose"));
  return screen.getByTestId("apps-add-service-dialog");
}

test("Connect with an MCP URL: Check URL, then what it found and its tools; Add makes the App and opens it in the panel", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "ready", serverInfo: { protocolVersion: "2025-06-18", name: "Docs" }, tools: { count: 8, names: ["search", "read", "write", "list", "move", "copy", "share", "delete"] } });
  renderApps();
  await loadedYours();
  const dialog = await checkUrl("https://docs.example.test/mcp");
  // Nothing is added by checking.
  assert.deepEqual(posts().map((post) => post.url), ["/mcp/probe"]);
  assert.equal(within(dialog).getByTestId("apps-add-service-found").textContent, "Found 8 tools at docs.example.test.");
  // The name the server gave, editable; six tools by name, then the rest behind "2 more".
  assert.equal((within(dialog).getByTestId("apps-add-service-name") as HTMLInputElement).value, "Docs");
  const tools = within(dialog).getByTestId("apps-add-service-tools");
  assert.ok(within(tools).getByText("copy"));
  assert.ok(within(tools).queryByText("share") === null);
  fireEvent.click(within(tools).getByTestId("apps-add-service-more-tools"));
  assert.ok(within(tools).getByText("delete"));
  // No sign-in: no account type, and the button is Add.
  assert.ok(within(dialog).queryByTestId("apps-add-service-account-type") === null);
  fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  const panel = await openPanel("Docs");
  assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview");
  assert.ok(screen.queryByTestId("apps-add-service-dialog") === null);
  const made = posts().find((post) => post.url === "/mcp/apps")!.body as { source: unknown; authKind: string };
  assert.deepEqual(made.source, { kind: "url", endpointUrl: "https://docs.example.test/mcp" });
  assert.equal(made.authKind, "none");
  await waitFor(() => assert.equal(currentSearch(), "?mcp_app=docs"));
});

test("Connect with an MCP URL: each tool says what it does in the service's words when the check sends them (#wg-apps-ux:#58 mcp-08)", async () => {
  setViewer("owner");
  serveAddByUrl({
    outcome: "ready",
    serverInfo: { protocolVersion: "2025-06-18", name: "Docs" },
    tools: {
      count: 3,
      names: ["search", "read", "write"],
      items: [
        { name: "search", description: "Search the docs.\nUse it before read: it returns ids." },
        { name: "read", title: "Read a page" },
        { name: "write" },
      ],
    },
  });
  renderApps();
  await loadedYours();
  const dialog = await checkUrl("https://docs.example.test/mcp");
  const rows = within(dialog).getAllByTestId("apps-add-service-tool");
  // The description's first line (it is written for a model), else the title, else the name alone.
  assert.deepEqual(rows.map((row) => within(row).queryByTestId("apps-add-service-tool-description")?.textContent ?? null), ["Search the docs.", "Read a page", null]);
  assert.ok(within(rows[2]!).getByText("write"));
  // The whole description on hover.
  assert.equal(within(rows[0]!).getByTestId("apps-add-service-tool-description").getAttribute("title"), "Search the docs.\nUse it before read: it returns ids.");
});

test("Connect with an MCP URL that signs in: account type and agents, then Sign in makes the App and signs my account in", async () => {
  setViewer("owner");
  useAgentStore.setState({ agents: [{ id: "agent-a", name: "atlas", displayName: "Atlas" }] as never });
  const { posts } = serveAddByUrl({ outcome: "oauth", oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } });
  const open = window.open;
  window.open = (() => null) as typeof window.open;
  try {
    renderApps();
    await loadedYours();
    const dialog = await checkUrl("https://docs.example.test/mcp");
    // Its tools can't be listed before a sign-in: the line says so, with the host as its name until one is typed.
    assert.equal(within(dialog).getByTestId("apps-add-service-found").textContent, "docs.example.test signs in with a docs.example.test account. Its tools show once you sign in.");
    fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
    assert.ok(within(dialog).getByTestId("apps-add-service-back"));
    fireEvent.click(within(dialog).getByTestId("apps-add-service-account-personal"));
    fireEvent.click(await within(dialog).findByTestId("mcp-account-picker-check-agent-a"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Docs" }));
    // Made, then signed in as my account for Atlas; the sign-in page waits behind a blocked popup here.
    await waitFor(() => assert.deepEqual(posts().map((post) => post.url), ["/mcp/probe", "/mcp/apps", "/mcp/apps/docs/connections/oauth/start"]));
    assert.equal((posts()[1]!.body as { authKind: string }).authKind, "oauth");
    assert.deepEqual(posts()[2]!.body, { kind: "personal", name: "Docs", makeDefault: false, oauthClient: null, intent: { agentIds: ["agent-a"] } });
    assert.ok(await within(dialog).findByTestId("apps-add-service-waiting"));
    // The result page says it connected: the dialog closes on the App's details.
    await signInFinishes("attempt-1");
    await openPanel("Docs");
    await waitFor(() => assert.ok(screen.queryByTestId("apps-add-service-dialog") === null));
  } finally {
    window.open = open;
  }
});

test("Connect with an MCP URL in Raft Desktop: after Check, a sign-in service asks nothing and makes nothing; Open in browser opens the web app's Apps page", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "oauth", oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } });
  const opened: string[] = [];
  let popups = 0;
  const open = window.open;
  window.open = (() => { popups += 1; return null; }) as typeof window.open;
  (globalThis as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, openInSystemBrowser: (url: string) => opened.push(url) };
  try {
    renderApps();
    await loadedYours();
    const dialog = await checkUrl("https://docs.example.test/mcp");
    assert.equal(within(dialog).getByTestId("apps-add-service-desktop").textContent, "Sign in from Raft in your web browser.");
    // No name, account type, agents or Sign in to fill in here.
    assert.ok(within(dialog).queryByTestId("apps-add-service-name") === null);
    assert.ok(within(dialog).queryByTestId("apps-add-service-account-type") === null);
    assert.ok(within(dialog).queryByTestId("apps-add-service-submit") === null);
    fireEvent.click(within(dialog).getByRole("button", { name: "Open in browser" }));
    // Adding by URL has no address of its own: the Apps page.
    assert.deepEqual(opened, [`${window.location.origin}/s/launch/apps`]);
    assert.equal(popups, 0);
    assert.deepEqual(posts().map((post) => post.url), ["/mcp/probe"]);
  } finally {
    window.open = open;
    delete (globalThis as { raftDesktop?: unknown }).raftDesktop;
  }
});

test("Connect with an MCP URL: an address that doesn't answer says so under the field and adds nothing", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "unreachable", latencyMs: null, error: { code: "managed_mcp_unreachable", message: "x" } });
  renderApps();
  await loadedYours();
  await chooseRegisterAppMenuItem("mcp-server");
  const dialog = await screen.findByTestId("apps-add-service-dialog");
  fireEvent.change(within(dialog).getByTestId("apps-add-service-url"), { target: { value: "https://docs.example.test/mcp" } });
  fireEvent.click(within(dialog).getByTestId("apps-add-service-check"));
  assert.equal((await within(dialog).findByTestId("apps-add-service-url-error")).textContent, "Couldn't reach a service at this URL. Check the address and try again.");
  assert.equal(dialog.getAttribute("data-step"), "url");
  assert.deepEqual(posts().map((post) => post.url), ["/mcp/probe"]);
});

test("Connect with an MCP URL: a sign-in that fails leaves the App made once; Sign in again uses it, and Close opens its page", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "oauth", oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } }, { attempts: ["failed", "failed"] });
  const open = window.open;
  window.open = (() => null) as typeof window.open;
  try {
    renderApps();
    await loadedYours();
    const dialog = await checkUrl("https://docs.example.test/mcp");
    fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Docs" }));
    await within(dialog).findByTestId("apps-add-service-waiting");
    await signInFinishes("attempt-1");
    assert.ok((await within(dialog).findByTestId("apps-add-service-error")).textContent?.includes("The sign-in didn't finish."));
    // Again: the same App, a new sign-in; nothing is made twice.
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Docs" }));
    await waitFor(() => assert.equal(posts().filter((post) => post.url === "/mcp/apps/docs/connections/oauth/start").length, 2));
    assert.equal(posts().filter((post) => post.url === "/mcp/apps").length, 1);
    await signInFinishes("attempt-2");
    await within(dialog).findByTestId("apps-add-service-error");
    // The App is on this Server now: Close opens its page.
    fireEvent.click(within(dialog).getByTestId("apps-add-service-cancel"));
    await openPanel("Docs");
    assert.ok(screen.queryByTestId("apps-add-service-dialog") === null);
  } finally {
    window.open = open;
  }
});

test("Connect with an MCP URL whose sign-in needs a client registered by hand: Add, no sign-in started, and its page opens", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "oauth", oauth: { issuer: "https://docs.example.test", registration: "manual_required", scopes: [] } });
  let popups = 0;
  const open = window.open;
  window.open = (() => { popups += 1; return null; }) as typeof window.open;
  try {
    renderApps();
    await loadedYours();
    const dialog = await checkUrl("https://docs.example.test/mcp");
    // Nothing to choose here: its page asks for the client and the account.
    assert.ok(within(dialog).queryByTestId("apps-add-service-account-type") === null);
    fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await openPanel("Docs");
    assert.deepEqual(posts().map((post) => post.url), ["/mcp/probe", "/mcp/apps"]);
    assert.equal((posts()[1]!.body as { authKind: string }).authKind, "oauth");
    assert.equal(popups, 0);
  } finally {
    window.open = open;
  }
});

test("Connect with an MCP URL that lists its tools without a token: Use without signing in anyway adds it with no sign-in", async () => {
  setViewer("owner");
  const { posts } = serveAddByUrl({ outcome: "oauth", tools: { count: 2, names: ["search", "read"] }, oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } });
  renderApps();
  await loadedYours();
  const dialog = await checkUrl("https://docs.example.test/mcp");
  fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
  assert.ok(within(dialog).getByRole("button", { name: "Sign in with Docs" }));
  fireEvent.click(within(dialog).getByTestId("apps-add-service-without-sign-in-check"));
  // No account to choose any more, and the button is Add.
  assert.ok(within(dialog).queryByTestId("apps-add-service-account-type") === null);
  fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await openPanel("Docs");
  assert.equal((posts().find((post) => post.url === "/mcp/apps")!.body as { authKind: string }).authKind, "none");
  assert.ok(!posts().some((post) => post.url.endsWith("/oauth/start")));
});

test("Connect with an MCP URL, a team account for chosen agents: the sign-in names them and the App is turned on for them once it connects", async () => {
  setViewer("owner");
  useAgentStore.setState({ agents: [{ id: "agent-a", name: "atlas", displayName: "Atlas" }, { id: "agent-b", name: "bugen", displayName: "Bugen" }] as never });
  const { posts, puts } = serveAddByUrl({ outcome: "oauth", oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } });
  const open = window.open;
  window.open = (() => null) as typeof window.open;
  try {
    renderApps();
    await loadedYours();
    const dialog = await checkUrl("https://docs.example.test/mcp");
    fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
    assert.ok(within(dialog).getByText("Team account"));
    // All agents off, then Atlas alone.
    fireEvent.click(within(dialog).getByRole("switch"));
    fireEvent.click(await within(dialog).findByTestId("mcp-account-picker-check-agent-a"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Docs" }));
    await waitFor(() => assert.ok(posts().some((post) => post.url.endsWith("/oauth/start"))));
    assert.deepEqual(posts().find((post) => post.url.endsWith("/oauth/start"))!.body, { kind: "shared", name: "Docs", makeDefault: false, oauthClient: null, intent: { agentIds: ["agent-a"] } });
    await signInFinishes("attempt-1");
    await openPanel("Docs");
    assert.ok(puts.some((put) => put.url === "/mcp/agents/agent-a/assignments/docs" && (put.body as { enabled: boolean }).enabled === true), JSON.stringify(puts));
    assert.ok(!puts.some((put) => put.url.startsWith("/mcp/agents/agent-b/")));
  } finally {
    window.open = open;
  }
});

// list-02: what an MCP server says about itself. Its icon's address and its instructions (text for a model) are in
// every answer below, as the server sends them; the page must never carry either.
const SUGGESTED_ICON = "https://cdn.example.test/docs-icon.png";
const SUGGESTED_INSTRUCTIONS = "MODEL-ONLY: call search before read";

/** Neither the suggested icon's address nor the instructions anywhere in the document: no src, href, style or text. */
function assertNoIconOrInstructions() {
  const html = document.documentElement.outerHTML;
  assert.ok(!html.includes(SUGGESTED_ICON), "the suggested icon's address is in the page");
  assert.ok(!html.includes("cdn.example.test"), "the suggested icon's host is in the page");
  assert.ok(!html.includes(SUGGESTED_INSTRUCTIONS), "the server's instructions are in the page");
  for (const element of Array.from(document.querySelectorAll("[src], [href], [srcset], [style]"))) {
    for (const attribute of ["src", "href", "srcset", "style"]) {
      assert.ok(!(element.getAttribute(attribute) ?? "").includes(SUGGESTED_ICON), `${element.tagName} ${attribute}`);
    }
  }
}

test("Connect with an MCP URL: the name is the server's title, else its name, else its handshake's, else the host", async () => {
  setViewer("owner");
  const probe: Record<string, unknown> = {
    outcome: "ready",
    serverInfo: { protocolVersion: "2025-06-18", name: "docs-handshake" },
    suggested: { name: "docs-server", title: "  Team Docs  ", instructions: SUGGESTED_INSTRUCTIONS, iconUrl: SUGGESTED_ICON },
  };
  const { posts } = serveAddByUrl(probe);
  renderApps();
  await loadedYours();
  let dialog = await checkUrl("https://docs.example.test/mcp");
  const nameField = () => (within(screen.getByTestId("apps-add-service-dialog")).getByTestId("apps-add-service-name") as HTMLInputElement).value;
  const checkAgain = async () => {
    fireEvent.click(within(screen.getByTestId("apps-add-service-dialog")).getByTestId("apps-add-service-back"));
    await waitFor(() => assert.equal(screen.getByTestId("apps-add-service-dialog").getAttribute("data-step"), "url"));
    fireEvent.click(within(screen.getByTestId("apps-add-service-dialog")).getByTestId("apps-add-service-check"));
    await waitFor(() => assert.equal(screen.getByTestId("apps-add-service-dialog").getAttribute("data-step"), "choose"));
  };
  assert.equal(nameField(), "Team Docs");
  probe.suggested = { name: "docs-server" };
  await checkAgain();
  assert.equal(nameField(), "docs-server");
  delete probe.suggested;
  await checkAgain();
  assert.equal(nameField(), "docs-handshake");
  delete probe.serverInfo;
  await checkAgain();
  assert.equal(nameField(), "docs.example.test");
  // Still the person's to change.
  dialog = screen.getByTestId("apps-add-service-dialog");
  fireEvent.change(within(dialog).getByTestId("apps-add-service-name"), { target: { value: "Docs" } });
  assert.equal(nameField(), "Docs");
  // Nothing said: no description shown, and the profile's description and website start empty.
  assert.ok(within(dialog).queryByTestId("apps-add-service-description") === null);
  fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await openPanel("Docs");
  const made = posts().find((post) => post.url === "/mcp/apps")!.body as { profile: { description: string | null; homepageUrl: string | null } };
  assert.equal(made.profile.description, null);
  assert.equal(made.profile.homepageUrl, null);
});

test("Connect with an MCP URL: the server's description shows under the name as text, and the App's profile starts from it and its website; its icon and instructions never reach the page", async () => {
  setViewer("owner");
  const description = "Search and edit the team's docs. <b>Not bold</b>";
  const { posts } = serveAddByUrl({
    outcome: "ready",
    serverInfo: { protocolVersion: "2025-06-18", name: "docs-server" },
    tools: { count: 1, names: ["search"] },
    suggested: { name: "docs-server", title: "Team Docs", description, instructions: SUGGESTED_INSTRUCTIONS, websiteUrl: "https://docs.example.test/about", iconUrl: SUGGESTED_ICON },
  });
  renderApps();
  await loadedYours();
  const dialog = await checkUrl("https://docs.example.test/mcp");
  const shown = within(dialog).getByTestId("apps-add-service-description");
  // Plain text: the markup reads as written, nothing is parsed into elements.
  assert.equal(shown.textContent, description);
  assert.equal(shown.children.length, 0);
  assert.ok(shown.className.includes("line-clamp-3"));
  // The tile is still the initial-letter placeholder: no image at all in the dialog's head.
  assert.equal(dialog.querySelectorAll("img").length, 0);
  assertNoIconOrInstructions();
  fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await openPanel("Team Docs");
  const made = posts().find((post) => post.url === "/mcp/apps")!.body as { profile: { name: string; description: string | null; homepageUrl: string | null } };
  assert.deepEqual([made.profile.name, made.profile.description, made.profile.homepageUrl], ["Team Docs", description, "https://docs.example.test/about"]);
  assertNoIconOrInstructions();
});

/**
 * Team wiki as an App manager reads it once its server said what it is (`server.suggested`, as the server sends it).
 * `profile` overrides what the App has; `patches` and `posts` record the profile writes and the server-icon presses;
 * `iconAnswer` is that press's answer, `patchAnswer` a profile write's (a rejection refuses it).
 */
function serveSuggestedWiki(
  suggested: McpServerSuggestionWire | null,
  { member = false, profile = {}, iconAnswer, patchAnswer }: {
    member?: boolean;
    profile?: Partial<McpAppView["profile"]>;
    iconAnswer?: () => Promise<unknown>;
    patchAnswer?: (profile: Partial<McpAppView["profile"]>) => Promise<unknown>;
  } = {},
) {
  serve({ member });
  const base = appView("wiki", "Team wiki", "url", member ? "member" : "manager");
  // As the server sends it: the suggestion with its icon's address and instructions.
  let view: McpAppViewWire = {
    ...base,
    profile: { ...base.profile, ...profile },
    server: { ...base.server, suggested },
  };
  const patches: Array<{ url: string; body: unknown }> = [];
  const posts: string[] = [];
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => (url === "/mcp/apps/wiki" ? { data: view } : get(url, config as never))) as typeof api.get;
  api.patch = (async (url: string, body: { profile: Partial<McpAppView["profile"]> }) => {
    patches.push({ url, body });
    await patchAnswer?.(body.profile);
    view = { ...view, profile: { ...view.profile, ...body.profile } };
    return { data: view };
  }) as unknown as typeof api.patch;
  const post = api.post;
  api.post = (async (url: string, body?: unknown) => {
    if (url !== "/mcp/apps/wiki/logo/server-icon") return post(url, body);
    posts.push(url);
    await iconAnswer?.();
    view = { ...view, profile: { ...view.profile, logoUrl: "/uploads/logos/wiki.png" } };
    return { data: view };
  }) as typeof api.post;
  return { patches, posts };
}

const WIKI_SUGGESTED = {
  name: "wiki-server",
  title: "Wiki Pro",
  description: "The team's wiki.",
  instructions: SUGGESTED_INSTRUCTIONS,
  websiteUrl: "https://wiki.example.test/",
  iconUrl: SUGGESTED_ICON,
};

/** Team wiki as the add flow left it before list-02: named after its host, no description, website or logo. */
const WIKI_UNSET = { name: "wiki.example.test", description: null, homepageUrl: null, logoUrl: null };

const ICON_UNUSABLE = { response: { status: 409, data: { code: "managed_mcp_server_icon_unavailable", error: "This MCP server suggested no icon" } } };

test("an App manager's details: one notice says what Use its details fills in (only what isn't set); it fills them in, stores the icon, and goes", async () => {
  setViewer("owner");
  const { patches, posts } = serveSuggestedWiki(WIKI_SUGGESTED, { profile: WIKI_UNSET });
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("wiki.example.test");
  const notice = within(panel).getByTestId("mcp-app-suggestion");
  assert.ok(within(notice).getByText("The server calls itself Wiki Pro."));
  assert.equal(within(notice).getByTestId("mcp-app-suggestion-fills").textContent, "Fills in the name, description, website, and icon.");
  assert.equal(within(panel).getAllByTestId("mcp-app-suggestion").length, 1);
  assertNoIconOrInstructions();
  fireEvent.click(within(notice).getByRole("button", { name: "Use its details" }));
  // The description and website in one write, the name in its own, then the icon stored as the logo.
  await waitFor(() => assert.deepEqual(posts, ["/mcp/apps/wiki/logo/server-icon"]));
  assert.deepEqual(patches, [
    { url: "/mcp/apps/wiki", body: { profile: { description: "The team's wiki.", homepageUrl: "https://wiki.example.test/" } } },
    { url: "/mcp/apps/wiki", body: { profile: { name: "Wiki Pro" } } },
  ]);
  const renamed = await screen.findByRole("region", { name: "Wiki Pro" });
  await waitFor(() => assert.ok(within(renamed).queryByTestId("mcp-app-suggestion") === null));
  assert.ok(Array.from(renamed.querySelectorAll("img")).some((img) => img.getAttribute("src") === "/uploads/logos/wiki.png"));
  assert.ok(within(renamed).queryByTestId("mcp-app-error") === null);
  assertNoIconOrInstructions();
});

test("what the manager set is never offered: their own name never; the icon only while the App has no logo", async () => {
  setViewer("owner");
  // Their own name and description, and a logo: only the website is left to fill in.
  const { patches, posts } = serveSuggestedWiki(WIKI_SUGGESTED, { profile: { logoUrl: "/uploads/logos/own.png" } });
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("Team wiki");
  const notice = within(panel).getByTestId("mcp-app-suggestion");
  assert.equal(within(notice).getByTestId("mcp-app-suggestion-fills").textContent, "Fills in the website.");
  fireEvent.click(within(notice).getByRole("button", { name: "Use its details" }));
  await waitFor(() => assert.equal(patches.length, 1));
  assert.deepEqual(patches[0]!.body, { profile: { homepageUrl: "https://wiki.example.test/" } });
  await waitFor(() => assert.ok(within(panel).queryByTestId("mcp-app-suggestion") === null));
  assert.deepEqual(posts, []);
  assert.ok(screen.getByRole("region", { name: "Team wiki" }));
  cleanup();
  Object.assign(api, originalApi);

  // Everything set: nothing to offer, no notice.
  setViewer("owner");
  serveSuggestedWiki(WIKI_SUGGESTED, { profile: { homepageUrl: "https://own.example.test/", logoUrl: "/uploads/logos/own.png" } });
  renderApps("/s/launch/apps?mcp_app=wiki");
  assert.ok(within(await openPanel("Team wiki")).queryByTestId("mcp-app-suggestion") === null);
});

test("Use its details: a name that is refused leaves the rest applied and says why; an icon Raft can't use says so and isn't offered again", async () => {
  setViewer("owner");
  const { patches } = serveSuggestedWiki(WIKI_SUGGESTED, {
    profile: WIKI_UNSET,
    iconAnswer: () => Promise.reject(ICON_UNUSABLE),
    patchAnswer: (profile) => (profile.name
      ? Promise.reject({ response: { status: 409, data: { code: "managed_mcp_app_name_taken", error: "Another App here is already named Wiki Pro." } } })
      : Promise.resolve()),
  });
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("wiki.example.test");
  fireEvent.click(within(within(panel).getByTestId("mcp-app-suggestion")).getByRole("button", { name: "Use its details" }));
  const error = await within(panel).findByTestId("mcp-app-error");
  assert.ok(error.textContent?.includes("Another App here is already named Wiki Pro."), error.textContent ?? "");
  assert.ok(error.textContent?.includes("This server's icon can't be used"), error.textContent ?? "");
  assert.equal(patches.length, 2);
  // The description and website were applied; the name is still its host, so it is still offered, alone.
  await waitFor(() => assert.equal(within(panel).getByTestId("mcp-app-suggestion-fills").textContent, "Fills in the name."));
  assert.ok(within(panel).getByText("The team's wiki."));
});

test("no notice when the profile already says what the server does, or for a member (even if a view carried a suggestion)", async () => {
  setViewer("owner");
  serveSuggestedWiki({ name: "Team wiki", description: "Team wiki description." });
  renderApps("/s/launch/apps?mcp_app=wiki");
  let panel = await openPanel("Team wiki");
  assert.ok(within(panel).queryByTestId("mcp-app-suggestion") === null);
  cleanup();

  setViewer("member");
  serveSuggestedWiki(WIKI_SUGGESTED, { member: true });
  renderApps("/s/launch/apps?mcp_app=wiki");
  panel = await openPanel("Team wiki");
  assert.ok(within(panel).queryByTestId("mcp-app-suggestion") === null);
  assert.ok(within(panel).queryByTestId("mcp-app-edit") === null);
  assertNoIconOrInstructions();
});

test("Edit: Use the server's icon beside the logo while the App has none; Raft stores it, and the stored logo shows", async () => {
  setViewer("owner");
  let answer: () => void = () => {};
  const { posts } = serveSuggestedWiki(WIKI_SUGGESTED, { iconAnswer: () => new Promise<void>((resolve) => { answer = resolve; }) });
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("Team wiki");
  fireEvent.click(within(panel).getByTestId("mcp-app-edit"));
  const form = await within(panel).findByTestId("mcp-app-edit-form");
  const button = within(form).getByRole("button", { name: "Use the server's icon" });
  assertNoIconOrInstructions();
  fireEvent.click(button);
  // Busy while Raft fetches it: the press can't be repeated.
  await waitFor(() => assert.equal(within(form).getByTestId("mcp-app-use-server-icon").getAttribute("aria-disabled"), "true"));
  fireEvent.click(within(form).getByTestId("mcp-app-use-server-icon"));
  assert.deepEqual(posts, ["/mcp/apps/wiki/logo/server-icon"]);
  await act(async () => answer());
  // The App has a logo now: the stored one shows, and the button goes.
  await waitFor(() => assert.ok(within(form).queryByTestId("mcp-app-use-server-icon") === null));
  assert.ok(Array.from(panel.querySelectorAll("img")).some((img) => img.getAttribute("src") === "/uploads/logos/wiki.png"));
  assertNoIconOrInstructions();
});

test("Edit: a server icon Raft can't use says so under the logo, and the button goes", async () => {
  setViewer("owner");
  serveSuggestedWiki(WIKI_SUGGESTED, { iconAnswer: () => Promise.reject(ICON_UNUSABLE) });
  renderApps("/s/launch/apps?mcp_app=wiki");
  const panel = await openPanel("Team wiki");
  fireEvent.click(within(panel).getByTestId("mcp-app-edit"));
  const form = await within(panel).findByTestId("mcp-app-edit-form");
  fireEvent.click(within(form).getByRole("button", { name: "Use the server's icon" }));
  assert.equal((await within(form).findByTestId("mcp-app-server-icon-unavailable")).textContent, "This server's icon can't be used");
  assert.ok(within(form).queryByTestId("mcp-app-use-server-icon") === null);
  assert.ok(within(panel).queryByTestId("mcp-app-error") === null);
});

test("Edit: no server-icon button when the server suggested none, or the App has a logo of its own", async () => {
  for (const [suggested, logoUrl] of [[{ name: "wiki-server" }, null], [WIKI_SUGGESTED, "/uploads/logos/own.png"]] as const) {
    setViewer("owner");
    serveSuggestedWiki(suggested, { profile: { logoUrl } });
    renderApps("/s/launch/apps?mcp_app=wiki");
    const panel = await openPanel("Team wiki");
    fireEvent.click(within(panel).getByTestId("mcp-app-edit"));
    const form = await within(panel).findByTestId("mcp-app-edit-form");
    assert.ok(within(form).getByTestId("mcp-app-logo-input"));
    assert.ok(within(form).queryByTestId("mcp-app-use-server-icon") === null, JSON.stringify(suggested));
    cleanup();
    Object.assign(api, originalApi);
  }
});

// ── The account model (#wg-apps-ux:#61, Server flag `mcp_account_model`): 账号 replaces the older accounts and who can
// use it; nothing of theirs that writes is left (no older write reachable); the tools say whose they are. ──

function modelOf(tools: McpModelAccountsView["tools"]): (appId: string) => McpModelAccountsView {
  return (appId) => ({
    appId,
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: true, connectPersonal: true, manageExclusions: true },
    tools,
    excludedAgentIds: [],
    shared: null,
    personal: [],
    agents: [
      { agentId: "atlas", excluded: false, uses: { kind: "none", reason: "no_shared_account" }, status: "none" },
      { agentId: "scout", excluded: false, uses: { kind: "none", reason: "no_shared_account" }, status: "none" },
    ],
  });
}

test("account model on: App detail has 账号 only, and none of the older writes: no older accounts, no who can use it, no vouch row", async () => {
  setViewer("owner");
  const { puts, gets } = serve({ accountModel: modelOf({ known: true, items: [{ name: "search", description: "Search pages" }], source: "app" }) });
  renderApps("/s/launch/apps?mcp_app=notion");
  const panel = await openPanel("Notion");
  const accounts = await within(panel).findByTestId("mcp-model-accounts");
  assert.ok(gets.includes("/mcp/apps/notion/accounts"));
  assert.ok(within(accounts).getByTestId("mcp-model-empty").textContent?.includes("No accounts yet."));
  for (const older of ["mcp-app-accounts-section", "mcp-accounts", "agent-access-card", "agent-access-choose", "mcp-app-agents-attention"]) {
    assert.ok(within(panel).queryByTestId(older) === null, `${older} is gone`);
  }
  assert.equal(within(panel).queryAllByRole("switch").filter((control) => /can use it/u.test(control.getAttribute("aria-label") ?? "")).length, 0);
  fireEvent.click(within(panel).getByTestId("mcp-app-tab-sharing"));
  await waitFor(() => assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "sharing"));
  assert.ok(within(panel).queryByText("Go to Overview") === null, "no vouch row pointing at an older switch");
  assert.deepEqual(puts, []);
});

test("account model flag on but the server says it is off (404 managed_mcp_account_model_off): today's Accounts, unchanged", async () => {
  setViewer("owner");
  serve({ accountModel: "off" });
  renderApps("/s/launch/apps?mcp_app=notion");
  const panel = await openPanel("Notion");
  assert.ok(await within(panel).findByTestId("mcp-accounts"));
  assert.ok(within(panel).getByTestId("agent-access-card"));
  assert.ok(within(panel).queryByTestId("mcp-model-accounts") === null, "no model section");
});

test("account model: the tools are the server's list; not known yet says they show after sign-in; the viewer's own account's says so", async () => {
  setViewer("owner");
  serve({ accountModel: modelOf({ known: false }) });
  renderApps("/s/launch/apps?mcp_app=notion");
  let panel = await openPanel("Notion");
  assert.ok(await within(panel).findByTestId("mcp-app-tools-after-sign-in"));
  assert.ok(within(panel).queryByText("Search pages") === null, "the App's older catalog isn't shown in its place");
  cleanup();
  resetServerFeatureFlagsForTests();
  serve({ accountModel: modelOf({ known: true, items: [{ name: "find", description: "Find a page" }], source: "own_account" }) });
  renderApps("/s/launch/apps?mcp_app=notion");
  panel = await openPanel("Notion");
  assert.equal(
    (await within(panel).findByTestId("mcp-app-tools-own-account")).textContent,
    "These are the tools your account can use. Once an admin connects a shared account, these become the shared account's tools.",
  );
  assert.ok(within(panel).getByText("Find a page"));
  assert.ok(within(panel).queryByTestId("mcp-app-tools-after-sign-in") === null, "known tools");
});
