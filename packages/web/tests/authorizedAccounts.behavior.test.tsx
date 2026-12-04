// Settings › App authorizations (formerly Authorized accounts; App detail v6; RFC 087, Q5, Q27, R18;
// design settings, m-settings, the Members' accounts mock): everyone's page, with two sections.
// Connected accounts shows only while the Server flag `mcp_personal_accounts` is on and never for a
// guest; Link previews, the viewer's own switch per App, always. A member sees Connected accounts;
// an admin also Team accounts and Members' accounts, where Disconnect is the only action (it signs
// the account out, takes it from every agent and tells the member). The Apps page links here.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { MANAGED_MCP_OAUTH_RESULT_CHANNEL, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { SettingsPanel } from "../src/components/settings/SettingsPanel";
import { AppsToolbar } from "../src/components/apps/AppsToolbar";
import { DEFAULT_APPS_FILTERS } from "../src/components/apps/appsFilters";
import type { McpAccountRow, McpAccountsView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { useSidebarRoute } from "../src/features/sidebar/hooks/useSidebarRoute";
import type { Server } from "../src/store/serverStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));

const SERVER_ID = "server-acme";
const NOTION = { id: "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182", name: "Notion", logoUrl: null };
const GMAIL = { id: "5a6b7c8d-9e0f-4a1b-8c2d-4e5f60718293", name: "Gmail", logoUrl: null };
const ATLAS = "a1a1a1a1-0000-4000-8000-000000000001";
const SCOUT = "a1a1a1a1-0000-4000-8000-000000000002";
const PENNY = "a1a1a1a1-0000-4000-8000-000000000004";
const VIEWER = "u-alice";

function account(overrides: Partial<McpAccountRow> & Pick<McpAccountRow, "connectionId">): McpAccountRow {
  return {
    app: NOTION,
    name: null,
    label: null,
    kind: "personal",
    owner: { userId: VIEWER, departed: false, displayName: "Alice" },
    signedInBy: { userId: VIEWER, departed: false, displayName: "Alice" },
    status: "ready",
    allAgents: false,
    agents: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

const MINE = account({ connectionId: "c-mine", app: GMAIL, label: "alice@acme.com", agents: [{ agentId: ATLAS, inExternalChannels: false }] });
const TEAM = account({ connectionId: "c-team", label: "team@acme.com", kind: "shared", authKind: "oauth", owner: null, allAgents: false, agents: [{ agentId: ATLAS, inExternalChannels: false }, { agentId: SCOUT, inExternalChannels: true }] });
const BOB = account({
  connectionId: "c-bob",
  app: GMAIL,
  label: "bob@acme.com",
  owner: { userId: "u-bob", departed: false, displayName: "Bob Chen" },
  signedInBy: { userId: "u-bob", departed: false, displayName: "Bob Chen" },
  agents: [{ agentId: PENNY, inExternalChannels: false }],
});
const GONE = account({
  connectionId: "c-gone",
  label: "carol@acme.com",
  owner: { userId: "u-carol", departed: true, displayName: null },
  signedInBy: { userId: "u-carol", departed: true, displayName: null },
});

const EXPIRED_SHARED = account({ connectionId: "c-eng", label: "eng@acme.com", kind: "shared", authKind: "oauth", owner: null, status: "expired" });
const KEY_SHARED = account({ connectionId: "c-key", name: "Ops key", kind: "shared", authKind: "headers", owner: null, status: "needs_auth" });
const UNKNOWN_SHARED = account({ connectionId: "c-old", label: "old@acme.com", kind: "shared", owner: null, status: "expired" });

const MEMBER_VIEW: McpAccountsView = { mine: [MINE], personalAccounts: true };
const ADMIN_VIEW: McpAccountsView = { mine: [MINE], shared: [TEAM], members: [BOB, GONE], personalAccounts: true };

function server(role: Server["role"]): Server {
  return {
    id: SERVER_ID,
    name: "Acme",
    avatarUrl: null,
    slug: "acme",
    ownerId: "u-owner",
    onboardingAgentId: null,
    hideHumansFromMembers: false,
    plan: "pro",
    planDowngradedAt: null,
    role,
    createdAt: "2026-06-25T00:00:00.000Z",
  } as Server;
}

const HANDS = { id: "app-hands", name: "Hands", icon: null };
const STAMP = { id: "app-stamp", name: "Stamp", icon: null };
const SENTRY = { id: "app-sentry", name: "Sentry", icon: null };
const CONSENTS = {
  allowed: [
    { app: STAMP, scopes: ["profile"], source: "prompt", granted_at: "2026-11-02T00:00:00.000Z" },
    { app: HANDS, scopes: ["profile"], source: "prompt", granted_at: "2026-11-01T00:00:00.000Z" },
  ],
  declined: [{ app: SENTRY, declined_at: "2026-11-03T00:00:00.000Z" }],
};
type Consents = { allowed: { app: typeof HANDS; granted_at: string }[]; declined: { app: typeof HANDS; declined_at: string }[] };

function setUp({ role, flag, view, consents = CONSENTS }: { role: Server["role"]; flag: boolean; view?: McpAccountsView; consents?: Consents }) {
  const current = server(role);
  useServerStore.setState({ servers: [current], current, members: [], loading: false } as never);
  resolveServerFeatureFlagsForTests(SERVER_ID);
  setServerFeatureFlagForTests(SERVER_ID, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, flag);
  fixture.get.mockImplementation(async (url: string) => {
    if (url === "/mcp/accounts") return { data: view ?? MEMBER_VIEW };
    if (url === "/integrations/link-preview-consents") return { data: consents };
    if (url.endsWith("/account-agents")) return { data: { appId: NOTION.id, personalAccounts: true, agents: [] } };
    return { data: {} };
  });
}

// Where the page went (View app): the router's address after the press.
const route = { path: "" };
function RouteProbe() {
  const location = useLocation();
  route.path = `${location.pathname}${location.search}`;
  return null;
}

function renderSettings(tab = "app-authorizations") {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <RouteProbe />
        <SettingsPanel tab={tab} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

function shownTab(): string | null {
  return screen.getByTestId("settings-panel-header").getAttribute("data-slock-settings-tab");
}

function rowOf(connectionId: string) {
  const row = screen.getAllByTestId("authorized-account-row").find((element) => element.getAttribute("data-connection-id") === connectionId);
  if (!row) throw new Error(`no row ${connectionId}`);
  return within(row);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetServerFeatureFlagsForTests();
  fixture.post.mockResolvedValue({ data: { evaluations: [] } });
  fixture.delete.mockResolvedValue({ data: {} });
  vi.spyOn(window, "open").mockReturnValue(null);
  useAuthStore.setState({ user: { id: VIEWER, name: "alice", displayName: "Alice" } } as never);
  useAgentStore.setState({ agents: [
    { id: ATLAS, name: "atlas", displayName: "Atlas" },
    { id: SCOUT, name: "scout", displayName: "Scout" },
    { id: PENNY, name: "penny", displayName: "Penny" },
  ] } as never);
});
afterEach(() => cleanup());

test("a member sees Connected accounts, with Edit agents and Disconnect", async () => {
  setUp({ role: "member", flag: true });
  renderSettings();
  expect(shownTab()).toBe("authorized-accounts");
  await screen.findByTestId("connected-accounts");
  expect(fixture.get).toHaveBeenCalledWith("/mcp/accounts");
  expect(screen.getByText("Your own accounts you connected to apps, for agents to work as you. They disconnect if you leave Acme.")).toBeTruthy();
  expect(screen.queryByTestId("shared-accounts")).toBeNull();
  expect(screen.queryByTestId("members-accounts")).toBeNull();

  const mine = rowOf(MINE.connectionId);
  expect(mine.getByText("Gmail")).toBeTruthy();
  expect(mine.getByText("alice@acme.com")).toBeTruthy();
  // No Type badge (App detail v6): the part already says whose the account is.
  expect(mine.queryByText("Personal")).toBeNull();
  expect(mine.getByText("Atlas")).toBeTruthy();
  expect(mine.getByRole("button", { name: "Edit agents of Gmail · alice@acme.com" })).toBeTruthy();
  expect(mine.getByRole("button", { name: "Disconnect Gmail · alice@acme.com" })).toBeTruthy();
});

test("a member with no account of their own sees the empty state", async () => {
  setUp({ role: "member", flag: true, view: { mine: [], personalAccounts: true } });
  renderSettings();
  const empty = await screen.findByTestId("connected-accounts-empty");
  expect(empty.textContent).toBe("You haven't connected an account of your own to any app yet. Connect one from an app in Apps, or when an agent asks for it.");
});

test("an empty part isn't drawn: an admin whose only account is a team one sees Team accounts alone", async () => {
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [TEAM], members: [], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  expect(screen.queryByTestId("connected-accounts")).toBeNull();
  expect(screen.queryByTestId("members-accounts")).toBeNull();
});

test("an admin with no account anywhere sees one empty state, in Connected accounts", async () => {
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [], members: [], personalAccounts: true } });
  renderSettings();
  expect(await screen.findByTestId("connected-accounts-empty")).toBeTruthy();
  expect(screen.queryByTestId("shared-accounts")).toBeNull();
  expect(screen.queryByTestId("members-accounts")).toBeNull();
});

test("Edit agents on your account opens the agent picker for that App", async () => {
  setUp({ role: "member", flag: true });
  renderSettings();
  await screen.findByTestId("connected-accounts");
  fireEvent.click(screen.getByTestId(`authorized-account-edit-${MINE.connectionId}`));
  expect(await screen.findByTestId("mcp-account-edit-dialog")).toBeTruthy();
  expect(screen.getByText("Who uses your account")).toBeTruthy();
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith(`/mcp/apps/${GMAIL.id}/account-agents`));
});

test("an admin sees Connected accounts, Team accounts and Members' accounts", async () => {
  setUp({ role: "admin", flag: true, view: ADMIN_VIEW });
  renderSettings();
  await screen.findByTestId("members-accounts");
  expect(screen.getByTestId("connected-accounts")).toBeTruthy();
  expect(screen.getByTestId("shared-accounts")).toBeTruthy();

  const team = rowOf(TEAM.connectionId);
  expect(team.queryByText("Shared")).toBeNull();
  expect(team.getByRole("button", { name: /^Edit agents/ })).toBeTruthy();
  // View app (#wg-apps-ux:#21): the row's own App, its details on the Apps page on their Accounts tab.
  const viewApp = team.getByRole("button", { name: "Notion: view app" });
  expect(viewApp.textContent).toBe("View app");
  expect(team.queryByRole("button", { name: /^Disconnect/ })).toBeNull();
  // Each Agent on an account says when it is in an external channel.
  fireEvent.click(team.getByTestId(`mcp-account-agents-${TEAM.connectionId}`));
  const list = await screen.findByTestId(`mcp-account-agents-list-${TEAM.connectionId}`);
  expect(within(list).getByText("Scout")).toBeTruthy();
  expect(within(list).getAllByText("In external channels")).toHaveLength(1);

  // A member's account says who signed in, and offers Disconnect only.
  const bob = rowOf(BOB.connectionId);
  expect(bob.getByText("bob@acme.com · Signed in by Bob Chen")).toBeTruthy();
  expect(bob.getAllByRole("button").map((button) => button.textContent)).toEqual(["1", "Disconnect"]);
  expect(bob.queryByRole("button", { name: /Edit agents/ })).toBeNull();
  expect(bob.queryByTestId(`authorized-account-actions-${BOB.connectionId}`)).toBeNull();
  expect(rowOf(GONE.connectionId).getByText("carol@acme.com · Signed in by Former member")).toBeTruthy();
  // Only a shared account has it: a member's own account and the viewer's own are fixed here.
  expect(bob.queryByRole("button", { name: /view app/i })).toBeNull();
  expect(rowOf(MINE.connectionId).queryByRole("button", { name: /view app/i })).toBeNull();
  fireEvent.click(viewApp);
  await waitFor(() => expect(route.path).toBe(`/s/acme/apps?mcp_app=${NOTION.id}`));
});

test("an admin disconnecting a member's account is told what it does, then it is deleted", async () => {
  setUp({ role: "admin", flag: true, view: ADMIN_VIEW });
  renderSettings();
  await screen.findByTestId("members-accounts");
  fireEvent.click(screen.getByTestId(`authorized-account-disconnect-${BOB.connectionId}`));
  expect(await screen.findByText("Disconnect Bob Chen's Gmail account?")).toBeTruthy();
  expect(screen.getByText("This signs the account out, removes it from every agent that uses it, and tells Bob Chen. Only Bob Chen can connect it again.")).toBeTruthy();
  fixture.get.mockClear();
  fireEvent.click(screen.getByTestId("authorized-account-disconnect-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/connections/${BOB.connectionId}`));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith("/mcp/accounts"));
});

test("with the flag off the page opens with its link previews alone, and reads no accounts", async () => {
  setUp({ role: "admin", flag: false, view: ADMIN_VIEW });
  renderSettings();
  expect(shownTab()).toBe("authorized-accounts");
  expect(await screen.findByTestId("link-preview-switch-app-hands")).toBeTruthy();
  expect(screen.queryByTestId("connected-accounts")).toBeNull();
  expect(screen.queryByTestId("authorized-accounts")).toBeNull();
  expect(fixture.get).not.toHaveBeenCalledWith("/mcp/accounts");
});

test("a guest opens it with only their link previews, even with the flag on", async () => {
  setUp({ role: "guest", flag: true });
  renderSettings();
  expect(shownTab()).toBe("authorized-accounts");
  expect(await screen.findByTestId("link-previews")).toBeTruthy();
  expect(screen.queryByTestId("connected-accounts")).toBeNull();
  expect(fixture.get).not.toHaveBeenCalledWith("/mcp/accounts");
});

test("someone who isn't a member of the server is shown Account", () => {
  setUp({ role: null as unknown as Server["role"], flag: true });
  renderSettings();
  expect(shownTab()).toBe("account");
});

test("the page is App authorizations: Connected accounts (and an admin's parts), then Link previews", async () => {
  setUp({ role: "admin", flag: true, view: ADMIN_VIEW });
  renderSettings();
  await screen.findByTestId("members-accounts");
  expect(screen.getByTestId("settings-panel-header").textContent).toContain("App authorizations");
  expect(within(screen.getByTestId("connected-accounts")).getByRole("heading", { name: "Accounts you connected" })).toBeTruthy();
  const linkPreviews = screen.getByTestId("link-previews");
  expect(within(linkPreviews).getByRole("heading", { name: "Link previews" })).toBeTruthy();
  const order = ["connected-accounts", "shared-accounts", "members-accounts", "link-previews"].map((id) => screen.getByTestId(id));
  for (let i = 1; i < order.length; i++) {
    expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

test("Link previews lists every App the viewer answered for, by name, with a switch saying its state", async () => {
  setUp({ role: "member", flag: true });
  renderSettings();
  await screen.findByTestId("link-preview-switch-app-hands");
  expect(fixture.get).toHaveBeenCalledWith("/integrations/link-preview-consents");
  const rows = screen.getAllByTestId("link-preview-switch-row");
  expect(rows.map((row) => row.getAttribute("data-link-preview-app"))).toEqual(["app-hands", "app-sentry", "app-stamp"]);
  const hands = screen.getByRole("switch", { name: "Link previews from Hands" });
  expect(hands.getAttribute("aria-checked")).toBe("true");
  expect(within(rows[0]).getByText("Hands links expand into cards")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Link previews from Sentry" }).getAttribute("aria-checked")).toBe("false");
  expect(within(rows[1]).getByText("Sentry links show only the address")).toBeTruthy();
});

test("turning an App's link previews off declines them, and on allows them, then the list is read again", async () => {
  setUp({ role: "member", flag: true });
  fixture.post.mockResolvedValue({ data: {} });
  renderSettings();
  const hands = await screen.findByRole("switch", { name: "Link previews from Hands" });
  fixture.get.mockClear();
  fireEvent.click(hands);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/integrations/clients/${HANDS.id}/link-preview-decline`));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith("/integrations/link-preview-consents"));
  // Until the list says so, the switch shows what was asked for.
  expect(screen.getByRole("switch", { name: "Link previews from Hands" }).getAttribute("aria-checked")).toBe("false");

  fireEvent.click(screen.getByRole("switch", { name: "Link previews from Sentry" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/integrations/clients/${SENTRY.id}/link-preview-consent`));
});

test("a refused answer puts the switch back and says what failed under its row", async () => {
  setUp({ role: "member", flag: true });
  fixture.post.mockRejectedValue(Object.assign(new Error("offline"), { response: { status: 503 } }));
  renderSettings();
  const sentry = await screen.findByRole("switch", { name: "Link previews from Sentry" });
  fireEvent.click(sentry);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/integrations/clients/${SENTRY.id}/link-preview-consent`));
  expect(await screen.findByText("Couldn’t allow Sentry. Check your connection and try again.")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Link previews from Sentry" }).getAttribute("aria-checked")).toBe("false");
});

test("with no answered App, Link previews says there are none yet", async () => {
  setUp({ role: "member", flag: true, consents: { allowed: [], declined: [] } });
  renderSettings();
  expect((await screen.findByTestId("link-preview-switches-empty")).textContent).toBe("No link previews yet");
});

test("the Apps page links to App authorizations for every member, the flag on or off: their link previews are there", () => {
  const renderToolbar = () => render(
    <TestIntlProvider>
      <MemoryRouter>
        <AppsToolbar tab="yours" tabs={[]} onTabChange={vi.fn()} filters={DEFAULT_APPS_FILTERS} onChange={vi.fn()} onClearAll={vi.fn()} variant="page" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  setUp({ role: "member", flag: false });
  renderToolbar();
  expect(screen.getByTestId("apps-authorized-accounts").textContent).toContain("App authorizations");
  cleanup();

  setUp({ role: "member", flag: true });
  renderToolbar();
  expect(screen.getByTestId("apps-authorized-accounts").textContent).toContain("App authorizations");
});

async function openMenuItem(connectionId: string, testId: string) {
  fireEvent.click(screen.getByTestId(`authorized-account-actions-${connectionId}`));
  fireEvent.click(await screen.findByTestId(testId));
}

test("Sign in again on your own account starts a personal sign-in", async () => {
  setUp({ role: "member", flag: true });
  renderSettings();
  await screen.findByTestId("connected-accounts");
  await openMenuItem(MINE.connectionId, `authorized-account-sign-in-${MINE.connectionId}`);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${GMAIL.id}/connections/oauth/start`,
    { connectionId: MINE.connectionId, kind: "personal" },
    { withCredentials: true },
  ));
});

test("an expired shared OAuth account offers Sign in again beside its actions, with a shared body", async () => {
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [EXPIRED_SHARED], members: [], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  fireEvent.click(rowOf(EXPIRED_SHARED.connectionId).getByRole("button", { name: "Sign in again to Notion · eng@acme.com" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${NOTION.id}/connections/oauth/start`,
    { connectionId: EXPIRED_SHARED.connectionId },
    { withCredentials: true },
  ));
});

test("Sign out of a shared OAuth account deletes its sign-in and reads the accounts again", async () => {
  setUp({ role: "admin", flag: true, view: ADMIN_VIEW });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  await openMenuItem(TEAM.connectionId, `authorized-account-sign-out-${TEAM.connectionId}`);
  fixture.get.mockClear();
  fireEvent.click(await screen.findByTestId("authorized-account-sign-out-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/apps/${NOTION.id}/connections/${TEAM.connectionId}/oauth`));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith("/mcp/accounts"));
});

test("Disconnect on your own account deletes it, after its own confirm", async () => {
  setUp({ role: "member", flag: true });
  renderSettings();
  await screen.findByTestId("connected-accounts");
  fireEvent.click(screen.getByTestId(`authorized-account-disconnect-${MINE.connectionId}`));
  expect(await screen.findByText("Disconnect your Gmail account")).toBeTruthy();
  fireEvent.click(screen.getByTestId("authorized-account-disconnect-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/connections/${MINE.connectionId}`));
});

test("a shared API-key account, or one whose kind isn't sent, has no Sign in again or Sign out", async () => {
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [KEY_SHARED, UNKNOWN_SHARED], members: [], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  for (const target of [KEY_SHARED, UNKNOWN_SHARED]) {
    const row = rowOf(target.connectionId);
    expect(row.getByText("Sign-in expired")).toBeTruthy();
    expect(row.getByText("Fix it from Notion's page in Apps.")).toBeTruthy();
    expect(row.getByRole("button", { name: "Notion: view app" })).toBeTruthy();
    expect(row.queryByTestId(`authorized-account-sign-in-${target.connectionId}`)).toBeNull();
    expect(row.queryByTestId(`authorized-account-actions-${target.connectionId}`)).toBeNull();
  }
});

test("the Apps page link is never shown to a guest", () => {
  setUp({ role: "guest", flag: true });
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <AppsToolbar tab="yours" tabs={[]} onTabChange={vi.fn()} filters={DEFAULT_APPS_FILTERS} onChange={vi.fn()} onClearAll={vi.fn()} variant="page" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  expect(screen.queryByTestId("apps-authorized-accounts")).toBeNull();
});

test("the settings sidebar lists App authorizations among the viewer's own on this server, for everyone, a guest too", () => {
  setUp({ role: "member", flag: true });
  const groups = (role: Server["role"]) => {
    const navigate = vi.fn();
    const { result, unmount } = renderHook(() => useSidebarRoute(
      false,
      {
        formatMessage: ({ id }: { id: string }) => id,
        navigate,
        location: { pathname: "/s/acme/settings/account" },
        raftBenchEnabled: false,
        labsUiEnabled: false,
        slackBridgeEnabled: false,
      } as never,
      { currentRole: role, canViewBillingSettings: false, canViewAdministrationSettings: false } as never,
      { openComputerId: null } as never,
    ));
    const found = result.current.settingsSidebarGroups;
    unmount();
    return { found, navigate };
  };
  for (const role of ["owner", "admin", "member", "guest"] as const) {
    const { found, navigate } = groups(role);
    const onServer = found.find((group) => group.id === "on-server");
    const item = onServer?.items.find((entry) => entry.id === "authorized-accounts");
    expect(item?.label, role).toBe("settings.tabs.appAuthorizations");
    item?.onClick?.();
    expect(navigate).toHaveBeenCalledWith("/s/acme/settings/app-authorizations");
    // A guest's Applications held only their link previews: it isn't listed.
    expect(found.flatMap((group) => group.items.map((entry) => entry.id))).not.toContain("integrations");
  }
});

test("a shared API-key account that is signed in has no Sign in again or Sign out either", async () => {
  const keyReady = account({ connectionId: "c-key-ready", name: "Ops key", kind: "shared", authKind: "headers", owner: null, status: "ready" });
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [keyReady], members: [], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  const row = rowOf(keyReady.connectionId);
  expect(row.queryByTestId(`authorized-account-sign-in-${keyReady.connectionId}`)).toBeNull();
  expect(row.queryByTestId(`authorized-account-actions-${keyReady.connectionId}`)).toBeNull();
  expect(row.queryByTestId("authorized-account-fix-hint")).toBeNull();
  expect(row.getByRole("button", { name: /^Edit agents/ })).toBeTruthy();
});

test("a shared OAuth account still signing in says so and offers no Sign out", async () => {
  const pending = account({ connectionId: "c-pending", label: "new@acme.com", kind: "shared", authKind: "oauth", owner: null, status: "pending" });
  setUp({ role: "admin", flag: true, view: { mine: [], shared: [pending], members: [], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  expect(rowOf(pending.connectionId).getByText("Signing in")).toBeTruthy();
  fireEvent.click(screen.getByTestId(`authorized-account-actions-${pending.connectionId}`));
  expect(await screen.findByTestId(`authorized-account-sign-in-${pending.connectionId}`)).toBeTruthy();
  expect(screen.queryByTestId(`authorized-account-sign-out-${pending.connectionId}`)).toBeNull();
});

test("a sign-in result no row is waiting for reads the accounts again once, not once per row", async () => {
  setUp({ role: "admin", flag: true, view: { mine: [MINE], shared: [TEAM, EXPIRED_SHARED, KEY_SHARED], members: [BOB], personalAccounts: true } });
  renderSettings();
  await screen.findByTestId("shared-accounts");
  // The rows can show before the page's effects run, and a BroadcastChannel only hears messages
  // posted after it opens: let the effects (the page's listener) run before posting.
  await act(async () => {});
  fixture.get.mockClear();
  const sender = new BroadcastChannel(MANAGED_MCP_OAUTH_RESULT_CHANNEL);
  const accountReads = () => fixture.get.mock.calls.filter(([url]) => url === "/mcp/accounts").length;
  sender.postMessage({ type: MANAGED_MCP_OAUTH_RESULT_CHANNEL, attemptId: "a-elsewhere" });
  await waitFor(() => expect(accountReads()).toBeGreaterThan(0), { timeout: 3000 });
  // Every row has had its turn at the message by now: still one read.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  sender.close();
  expect(accountReads()).toBe(1);
});

test("a reload still in flight when the server changes never replaces the new server's accounts", async () => {
  const OTHER_ID = "server-beta";
  const beta = { ...server("member"), id: OTHER_ID, name: "Beta", slug: "beta" } as Server;
  setUp({ role: "member", flag: true });
  setServerFeatureFlagForTests(OTHER_ID, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  renderSettings();
  await screen.findByTestId("connected-accounts");

  // Disconnect reads Acme's accounts again; that read answers only after the switch to Beta.
  let answerAcme: (value: { data: McpAccountsView }) => void = () => {};
  const betaMine = account({ connectionId: "c-beta", app: GMAIL, label: "alice@beta.com" });
  fixture.get.mockImplementation((url: string) => {
    if (url !== "/mcp/accounts") return Promise.resolve({ data: {} });
    if (useServerStore.getState().current?.id === OTHER_ID) return Promise.resolve({ data: { mine: [betaMine], personalAccounts: true } });
    return new Promise((resolve) => { answerAcme = resolve; });
  });
  fireEvent.click(screen.getByTestId(`authorized-account-disconnect-${MINE.connectionId}`));
  fireEvent.click(await screen.findByTestId("authorized-account-disconnect-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalled());
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith("/mcp/accounts"));

  act(() => { useServerStore.setState({ servers: [beta], current: beta } as never); });
  expect(await screen.findByText("alice@beta.com")).toBeTruthy();
  await act(async () => { answerAcme({ data: MEMBER_VIEW }); });
  expect(screen.getByText("alice@beta.com")).toBeTruthy();
  expect(screen.queryByText("alice@acme.com")).toBeNull();
  expect(screen.queryByTestId("authorized-accounts-loading")).toBeNull();
});
