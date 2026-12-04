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
import type { McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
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
function serve({ member = false, personalAccounts = true } = {}) {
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
    if (url === "/feature-flags/evaluate") return { data: { evaluations: [{ key: "mcp_personal_accounts", enabled: personalAccounts }] } };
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
  // The section says what it decides, which agents can use it: not the accounts, nor a Raft App's "signs in as itself".
  assert.equal(within(overview).getByTestId("connected-app-usage-line").textContent, "Which agents can use this app.");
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
  // The vouch is set beside the agents on Overview; Sharing says so and goes there, onto its switch.
  const moved = within(panel).getByTestId("connected-app-server-vouch-moved");
  assert.ok(within(moved).getByText("Which agents can use it is set on Overview."));
  fireEvent.click(within(moved).getByRole("button", { name: "Go to Overview" }));
  await waitFor(() => assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview"));
  await waitFor(() => assert.ok(document.activeElement === within(panel).getByTestId("connected-app-server-vouch-switch"), "focus is on the vouch"));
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
  // The server vouch heads the card, as an App built here's.
  assert.ok(within(card).getByTestId("connected-app-server-vouch"));
  assert.match(within(card).getByTestId("agent-access-summary-headline").textContent ?? "", /Atlas/u);
  fireEvent.click(within(card).getByTestId("agent-access-choose"));
  const dialog = await screen.findByRole("dialog", { name: "Choose agents for Notion" });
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

test("Add a Custom MCP App keeps the new-App form, and the App it adds opens in the panel, its Accounts first", async () => {
  setViewer("owner");
  serve();
  const views = new Map<string, unknown>();
  const get = api.get;
  api.get = (async (url: string, config?: unknown) => (views.has(url) ? { data: views.get(url) } : get(url, config as never))) as typeof api.get;
  api.post = (async (url: string) => {
    if (url === "/feature-flags/evaluate") return { data: { evaluations: [] } };
    if (url === "/mcp/probe") return { data: { endpointUrl: "https://docs.example.test/mcp", outcome: "oauth", latencyMs: 10, oauth: { issuer: "https://docs.example.test", registration: "dcr", scopes: [] } } };
    if (url === "/mcp/apps") {
      const made = appView("docs", "Docs", "url");
      views.set("/mcp/apps/docs", made);
      return { data: made };
    }
    return { data: {} };
  }) as typeof api.post;
  renderApps();
  await loadedYours();
  await chooseRegisterAppMenuItem("mcp-server");
  const editor = await screen.findByTestId("mcp-app-editor");
  fireEvent.change(within(editor).getByTestId("mcp-app-name"), { target: { value: "Docs" } });
  fireEvent.change(within(editor).getByTestId("mcp-server-url-input"), { target: { value: "https://docs.example.test/mcp" } });
  fireEvent.click(within(editor).getByTestId("mcp-server-validate"));
  await within(editor).findByTestId("mcp-probe-result");
  fireEvent.click(within(editor).getByTestId("mcp-app-save"));
  const panel = await openPanel("Docs");
  assert.equal(within(panel).getByTestId("mcp-app-detail").getAttribute("data-tab"), "overview");
  assert.ok(within(panel).getByTestId("mcp-app-accounts-section"));
  assert.ok(screen.queryByTestId("mcp-app-editor") === null);
  await waitFor(() => assert.equal(currentSearch(), "?mcp_app=docs"));
});
