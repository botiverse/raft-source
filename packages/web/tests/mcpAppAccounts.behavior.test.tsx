// The MCP App Accounts section (RFC 087 §7.3; design notion-accounts, m-notion-accounts, edit-notion,
// settings-add): with the Server flag off (`personalAccounts` absent) the section is today's
// Connections list; with it on an admin sees one row per account (the team's and members' own) with
// whose it is under its name (no Type column) and who uses it, the default team account marked Default,
// Edit (the agent picker, agents only), Make default / Remove default in a team account's menu
// (#proj-apps:#121: the agents that change account named first), Revoke for a member's own account
// (never Sign in again as them), Connect account (whose account, Mine or The team's, its OAuth client,
// and which agents; All agents starts on only while there is no default), and the "Members can connect
// their own account" switch. A member (R15) sees which
// account each of their agents uses, their own accounts with Edit / Sign in again / Rename /
// Disconnect, and Use my account (with the same client choice) only while members can connect their own.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { McpAppConnectionsSection } from "../src/components/settings/mcpApps/McpAppConnectionsSection";
import { McpAppMemberAccounts } from "../src/components/settings/mcpApps/McpAppMemberAccounts";
import type { McpAppAccountAgent, McpAppView, McpConnectionView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TEAM_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";
const OPS_ID = "7c8d9e0f-1a2b-4c3d-8e4f-607182930415";
const BOB_ID = "8d9e0f1a-2b3c-4d4e-9f50-718293041526";
const MINE_ID = "9e0f1a2b-3c4d-4e5f-8061-829304152637";
const ATLAS = "a1a1a1a1-0000-4000-8000-000000000001";
const SCOUT = "a1a1a1a1-0000-4000-8000-000000000002";
const JUNO = "a1a1a1a1-0000-4000-8000-000000000003";
const PENNY = "a1a1a1a1-0000-4000-8000-000000000004";
const ADMIN_USER = "u-admin";

function connection(overrides: Partial<McpConnectionView>): McpConnectionView {
  return {
    id: TEAM_ID,
    name: "Team",
    authKind: "oauth",
    isServerDefault: false,
    status: "ready",
    accountLabel: null,
    hasConfiguredOAuthClient: false,
    headerNames: [],
    lastCheckedAt: null,
    lastError: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ownerKind: "shared",
    owner: null,
    agents: [],
    ...overrides,
  };
}

const TEAM = connection({ id: TEAM_ID, accountLabel: "team@acme.com", isServerDefault: true });
const OPS = connection({ id: OPS_ID, name: "Ops", accountLabel: "ops@acme.com", agents: [{ agentId: ATLAS, inExternalChannels: false }, { agentId: SCOUT, inExternalChannels: true }] });
const BOB = connection({
  id: BOB_ID,
  name: "Notion",
  accountLabel: "bob@acme.com",
  ownerKind: "personal",
  owner: { userId: "u-bob", departed: false, displayName: "Bob" },
  agents: [{ agentId: PENNY, inExternalChannels: false }],
});
const MINE = connection({
  id: MINE_ID,
  name: "Notion",
  accountLabel: "admin@acme.com",
  ownerKind: "personal",
  owner: { userId: ADMIN_USER, departed: false, displayName: "Ada" },
  agents: [{ agentId: JUNO, inExternalChannels: false }],
});

function appView(overrides: Partial<McpAppView> = {}): McpAppView {
  return {
    id: APP_ID,
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server", "connections", "agents"],
    profile: { name: "Notion", description: null, homepageUrl: null, logoUrl: null, category: null, whenToUse: null },
    source: { kind: "url", templateKey: null, maintainedByRaft: false },
    server: {
      endpointUrl: "https://mcp.notion.test/mcp",
      transport: "streamable_http",
      authKind: "oauth",
      requiredHeaderNames: [],
      serverInfo: null,
      authProbe: null,
      oauthClientMode: "either",
      health: { status: "reachable", checkedAt: null, error: null, latencyMs: null },
      toolCount: 0,
      tools: [],
      enabled: true,
    },
    connections: [TEAM, OPS, BOB, MINE],
    membersCanConnect: false,
    personalAccounts: true,
    defaultConnectionId: TEAM_ID,
    agentsSummary: { total: 4, usingDefault: 1, pinned: 2, off: 0, actionNeeded: 0 },
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage: true },
    ...overrides,
  };
}

function pickerRow(agentId: string, overrides: Partial<McpAppAccountAgent> = {}): McpAppAccountAgent {
  return { agentId, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, personalAccount: null, sharedPin: null, ...overrides };
}

const PICKER_ROWS = [
  pickerRow(ATLAS, { sharedPin: { connectionId: OPS_ID, name: "Ops", label: "ops@acme.com" } }),
  pickerRow(SCOUT, { inExternalChannels: true, sharedPin: { connectionId: OPS_ID, name: "Ops", label: "ops@acme.com" } }),
  pickerRow(JUNO, { appEnabled: false, personalAccount: { isViewer: true, ownerUserId: ADMIN_USER, ownerDisplayName: "Ada", connectionId: MINE_ID, usable: false } }),
  pickerRow(PENNY, { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob", connectionId: BOB_ID } }),
];

/** Mira follows the App's default: the one agent a default change moves. */
const MIRA = "a1a1a1a1-0000-4000-8000-000000000005";
/** Rex has the App but is pinned to a team account that was removed: refused, never the default. */
const REX = "a1a1a1a1-0000-4000-8000-000000000006";
/** Una has the App and Bob's own account, signed out: it waits for Bob, never the default (RFC 087 §5). */
const UNA = "a1a1a1a1-0000-4000-8000-000000000007";
const WITH_FOLLOWER = [
  ...PICKER_ROWS,
  pickerRow(MIRA),
  pickerRow(REX, { pinnedToRemovedAccount: true }),
  pickerRow(UNA, { personalAccount: { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob", connectionId: BOB_ID, usable: false } }),
];
/** Agents with the App that a default change never moves. */
const NOT_FOLLOWING = ["Atlas", "Scout", "Juno", "Penny", "Rex", "Una"];

/** The view with no default team account: TEAM is a team account like OPS. */
function noDefault(view: McpAppView): McpAppView {
  return { ...view, connections: view.connections.map((item) => ({ ...item, isServerDefault: false })), defaultConnectionId: null };
}

function answerAccountAgents(agents: McpAppAccountAgent[]) {
  fixture.get.mockImplementation(async (url: string) => {
    if (url === `/mcp/apps/${APP_ID}/account-agents`) return { data: { appId: APP_ID, personalAccounts: true, agents } };
    throw new Error(`unexpected GET ${url}`);
  });
}

const onReload = vi.fn(async () => {});

function renderSection(view: McpAppView) {
  render(
    <TestIntlProvider>
      <McpAppConnectionsSection view={view} canManage onReload={onReload} />
    </TestIntlProvider>,
  );
}

function rowOf(connectionId: string) {
  const row = screen.getAllByTestId("mcp-account-row").find((element) => element.getAttribute("data-connection-id") === connectionId);
  if (!row) throw new Error(`no row ${connectionId}`);
  return within(row);
}

async function openMenu(connectionId: string) {
  fireEvent.click(screen.getByTestId(`mcp-account-actions-${connectionId}`));
  await screen.findAllByRole("menuitem");
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.put.mockResolvedValue({ data: {} });
  fixture.delete.mockResolvedValue({ data: {} });
  fixture.get.mockImplementation(async (url: string) => {
    if (url === `/mcp/apps/${APP_ID}/account-agents`) return { data: { appId: APP_ID, personalAccounts: true, agents: PICKER_ROWS } };
    throw new Error(`unexpected GET ${url}`);
  });
  useAgentStore.setState({ agents: [
    { id: ATLAS, name: "atlas", displayName: "Atlas" },
    { id: SCOUT, name: "scout", displayName: "Scout" },
    { id: JUNO, name: "juno", displayName: "Juno" },
    { id: PENNY, name: "penny", displayName: "Penny" },
    { id: MIRA, name: "mira", displayName: "Mira" },
    { id: REX, name: "rex", displayName: "Rex" },
    { id: UNA, name: "una", displayName: "Una" },
  ] } as never);
  useAuthStore.setState({ user: { id: ADMIN_USER } } as never);
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => cleanup());

test("with the Server flag off the section is today's Connections list, with no Accounts UI", () => {
  renderSection(appView({ personalAccounts: undefined, connections: [TEAM, OPS] }));
  expect(screen.getAllByTestId("mcp-connection-row")).toHaveLength(2);
  expect(screen.getByTestId("mcp-connection-add")).toBeTruthy();
  expect(screen.getByTestId("mcp-default-explanation")).toBeTruthy();
  expect(screen.queryByTestId("mcp-accounts")).toBeNull();
  expect(screen.queryByTestId("mcp-account-row")).toBeNull();
  expect(screen.queryByTestId("mcp-members-can-connect")).toBeNull();
  expect(screen.queryByText("Connect account")).toBeNull();
});

test("with the flag on each account says whose it is and who uses it", () => {
  renderSection(appView());
  expect(screen.getByText("Agents without an account picked use the default. An agent given someone's own account uses that first.")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Connect account/ })).toBeTruthy();
  expect(screen.queryByTestId("mcp-connection-row")).toBeNull();

  const team = rowOf(TEAM_ID);
  expect(team.getByText("team@acme.com")).toBeTruthy();
  expect(team.getByText("Team account")).toBeTruthy();
  expect(team.getByText("All agents")).toBeTruthy();
  // Bob's own account is given to Penny: "All agents" isn't everyone in practice.
  expect(team.getByText("Some use their own account")).toBeTruthy();

  const ops = rowOf(OPS_ID);
  expect(ops.getByText("Only these agents")).toBeTruthy();
  expect(ops.getByText("Atlas and Scout")).toBeTruthy();

  const bob = rowOf(BOB_ID);
  expect(bob.getByText("Bob's account")).toBeTruthy();
  expect(bob.getByRole("button", { name: "Revoke" })).toBeTruthy();
  expect(bob.queryByRole("button", { name: /^Edit/ })).toBeNull();

  expect(rowOf(MINE_ID).getByText("Your account")).toBeTruthy();
});

test("no Type column: the line under the name says whose it is, and only the default team account is marked Default", () => {
  renderSection(appView());
  const heads = screen.getByTestId("mcp-account-column-heads");
  expect([...heads.firstElementChild!.children].map((cell) => cell.textContent)).toEqual(["Account", "Agents", ""]);
  expect(screen.queryByTestId("mcp-account-type")).toBeNull();
  expect(screen.getByTestId("mcp-account-rows").className).toContain("grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]");
  expect(rowOf(TEAM_ID).getByTestId("mcp-account-default").textContent).toBe("Default");
  expect(rowOf(OPS_ID).getByTestId("mcp-account-who").textContent).toBe("Team account");
  for (const id of [OPS_ID, BOB_ID, MINE_ID]) expect(rowOf(id).queryByTestId("mcp-account-default")).toBeNull();
  expect(rowOf(BOB_ID).getByTestId("mcp-account-who").textContent).toBe("Bob's account");
});

test("the shared default with no personal account in use says new agents get it too", () => {
  renderSection(appView({ connections: [TEAM] }));
  expect(rowOf(TEAM_ID).getByText("New agents get it too")).toBeTruthy();
});

test("a personal account whose sign-in ran out says its owner can sign in again", () => {
  renderSection(appView({ connections: [{ ...BOB, status: "expired" }, { ...OPS, status: "needs_auth" }] }));
  expect(rowOf(BOB_ID).getByText("Sign-in expired")).toBeTruthy();
  expect(rowOf(BOB_ID).getByText("Bob can sign in again")).toBeTruthy();
  expect(rowOf(OPS_ID).getByText("Any admin can sign in again")).toBeTruthy();
  // Sign in again is a button on the shared account; never on another member's own.
  expect(rowOf(OPS_ID).getByRole("button", { name: "Sign in again" })).toBeTruthy();
  expect(rowOf(BOB_ID).queryByRole("button", { name: "Sign in again" })).toBeNull();
});

test("on an account whose sign-in ran out, Sign in again is the one button and Edit agents is in the menu", async () => {
  renderSection(appView({ connections: [{ ...OPS, status: "expired" }] }));
  const row = rowOf(OPS_ID);
  expect(row.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  expect(row.queryByRole("button", { name: /^Edit/ })).toBeNull();
  await openMenu(OPS_ID);
  const items = await screen.findAllByRole("menuitem");
  // A team account's default choice comes first (#proj-apps:#121), then Edit agents.
  expect(items[0]!.getAttribute("data-testid")).toBe(`mcp-account-make-default-${OPS_ID}`);
  expect(items[1]!.textContent).toBe("Edit agents");
  fireEvent.click(items[1]!);
  expect(await screen.findByTestId("mcp-account-edit-dialog")).toBeTruthy();
});

test("a sign-in that ran out and an account in error are warnings, never the red of what can't be undone", () => {
  renderSection(appView({ connections: [{ ...BOB, status: "expired" }, { ...OPS, status: "error" }] }));
  for (const id of [BOB_ID, OPS_ID]) {
    const badge = rowOf(id).getByTestId("mcp-account-status");
    expect(badge.className).toContain("warning");
    expect(badge.className).not.toContain("danger");
  }
});

test("the heads and the rows take the group's columns, so they line up whatever each row's actions are", () => {
  renderSection(appView({ connections: [TEAM, { ...OPS, status: "needs_auth" }] }));
  const group = screen.getByTestId("mcp-account-rows");
  expect(group.className).toContain("@lg/mcp-accounts:grid-cols-[");
  const rows = [screen.getByTestId("mcp-account-column-heads"), ...screen.getAllByTestId("mcp-account-row")];
  for (const row of rows) {
    expect(row.parentElement).toBe(group);
    expect(row.className).toContain("@lg/mcp-accounts:grid-cols-subgrid");
    expect(row.firstElementChild?.className).toContain("@lg/mcp-accounts:grid-cols-subgrid");
  }
});

test("an API-key App has no members-can-connect switch", () => {
  const view = appView();
  renderSection({ ...view, server: { ...view.server, authKind: "headers" } });
  expect(screen.queryByTestId("mcp-members-can-connect-switch")).toBeNull();
});

test("the agents' faces open the list of who uses the account, external channels marked", async () => {
  renderSection(appView());
  fireEvent.click(screen.getByTestId(`mcp-account-agents-${OPS_ID}`));
  const list = within(await screen.findByTestId(`mcp-account-agents-list-${OPS_ID}`));
  expect(list.getByText("Atlas")).toBeTruthy();
  expect(list.getByText("Scout")).toBeTruthy();
  expect(list.getByText("In external channels")).toBeTruthy();
});

test("Members can connect their own account saves at once", async () => {
  renderSection(appView());
  fireEvent.click(screen.getByTestId("mcp-members-can-connect-switch"));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/members-can-connect`, { enabled: true }));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
});

test("editing a team account picks agents only (no All agents switch), saves exactly its agents and turns the App on for one without it", async () => {
  renderSection(appView());
  fireEvent.click(screen.getByTestId(`mcp-account-edit-${OPS_ID}`));
  const dialog = within(await screen.findByTestId("mcp-account-edit-dialog"));
  expect(dialog.getByText("Who uses the team account")).toBeTruthy();
  expect(dialog.getByText("Notion · ops@acme.com")).toBeTruthy();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.queryByTestId("mcp-account-picker-all-agents")).toBeNull();
  expect(dialog.queryByTestId("mcp-account-edit-default-note")).toBeNull();
  fireEvent.click(dialog.getByRole("checkbox", { name: "Scout" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Juno" }));
  expect(dialog.getByText("Also turns Notion on for Juno.")).toBeTruthy();
  fireEvent.click(dialog.getByTestId("mcp-account-edit-save"));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
  expect(fixture.put.mock.calls).toEqual([
    [`/mcp/connections/${OPS_ID}/agents`, { agentIds: [ATLAS, JUNO] }],
    [`/mcp/agents/${JUNO}/assignments/${APP_ID}`, { enabled: true }],
  ]);
});

test("editing the default team account says it is the default, lists its agents and sends only agentIds, leaving the default", async () => {
  renderSection(appView());
  fireEvent.click(screen.getByTestId(`mcp-account-edit-${TEAM_ID}`));
  const dialog = within(await screen.findByTestId("mcp-account-edit-dialog"));
  expect(dialog.getByTestId("mcp-account-edit-default-note").textContent).toBe("This is the default: agents without an account picked use it.");
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.queryByTestId("mcp-account-picker-all-agents")).toBeNull();
  fireEvent.click(dialog.getByTestId("mcp-account-edit-save"));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledTimes(1));
  expect(fixture.put).toHaveBeenCalledWith(`/mcp/connections/${TEAM_ID}/agents`, { agentIds: [] });
});

test("editing your own account sends only its agents", async () => {
  renderSection(appView());
  fireEvent.click(screen.getByTestId(`mcp-account-edit-${MINE_ID}`));
  const dialog = within(await screen.findByTestId("mcp-account-edit-dialog"));
  expect(dialog.getByText("Who uses your account")).toBeTruthy();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  fireEvent.click(dialog.getByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-account-edit-save"));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledTimes(1));
  expect(fixture.put).toHaveBeenCalledWith(`/mcp/connections/${MINE_ID}/agents`, { agentIds: [JUNO, ATLAS] });
});

test("revoking a member's own account deletes it after the confirmation", async () => {
  renderSection(appView());
  fireEvent.click(rowOf(BOB_ID).getByRole("button", { name: "Revoke" }));
  expect(await screen.findByText("Revoke Bob's Notion account")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-account-revoke-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/connections/${BOB_ID}`));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
});

test("an admin is never offered Sign in again for another member's own account", async () => {
  renderSection(appView());
  const items = await openMenu(BOB_ID);
  expect(items).toEqual(["Sign out"]);
});

test("an admin signing out a member's own account is told its agents stop using it; their own says the agents wait", async () => {
  renderSection(appView());
  await openMenu(BOB_ID);
  fireEvent.click(screen.getAllByRole("menuitem").find((item) => item.textContent === "Sign out")!);
  const theirs = within(await screen.findByTestId("mcp-sign-out-connection-message"));
  expect(theirs.getByText(/its agents stop using it: they use a team account if they have one/)).toBeTruthy();
  expect(theirs.queryByText(/can't use this App until its owner signs in again/)).toBeNull();
  fireEvent.click(screen.getByTestId("mcp-sign-out-connection-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/connections/${BOB_ID}/oauth`));
  await waitFor(() => expect(screen.queryByTestId("mcp-sign-out-connection-message")).toBeNull());
  const mineItems = await openMenu(MINE_ID);
  expect(mineItems).toContain("Sign out");
  fireEvent.click(screen.getAllByRole("menuitem").find((item) => item.textContent === "Sign out")!);
  const mine = within(await screen.findByTestId("mcp-sign-out-connection-message"));
  expect(mine.getByText(/Its agents can't use this App until its owner signs in again; they don't switch to a team account/)).toBeTruthy();
});

test("a team account's menu starts with Make default (Remove default on the default), then a separator; a personal one never has it", async () => {
  renderSection(appView());
  expect(await openMenu(OPS_ID)).toEqual(["Make default", "Sign in again", "OAuth client", "Rename", "Sign out", "Delete"]);
  expect(screen.getAllByRole("menuitem")[0]!.nextElementSibling?.getAttribute("role")).toBe("separator");
  cleanup();
  renderSection(appView());
  expect((await openMenu(TEAM_ID))[0]).toBe("Remove default");
  for (const id of [MINE_ID, BOB_ID]) {
    cleanup();
    renderSection(appView());
    const items = await openMenu(id);
    expect(items).not.toContain("Make default");
    expect(items).not.toContain("Remove default");
  }
});

test("a team account whose sign-in ran out keeps Make default, disabled, saying to sign in again first; it asks nothing", async () => {
  for (const status of ["expired", "needs_auth"] as const) {
    cleanup();
    renderSection(appView({ connections: [TEAM, { ...OPS, status }] }));
    await openMenu(OPS_ID);
    const item = screen.getByTestId(`mcp-account-make-default-${OPS_ID}`);
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(within(item).getByText("Make default")).toBeTruthy();
    // The reason is shown as the item's second line, and is its description for a screen reader.
    const reason = within(item).getByText("Sign in again first");
    expect(reason.id).toBeTruthy();
    expect(item.getAttribute("aria-describedby")).toBe(reason.id);
    fireEvent.click(item);
    fireEvent.keyDown(item, { key: "Enter" });
    await Promise.resolve();
    expect(screen.queryByTestId("mcp-default-change")).toBeNull();
    expect(fixture.put).not.toHaveBeenCalled();
  }
});

test("a signed-in team account's Make default is enabled, with no reason", async () => {
  renderSection(appView());
  await openMenu(OPS_ID);
  const item = screen.getByTestId(`mcp-account-make-default-${OPS_ID}`);
  expect(item.getAttribute("aria-disabled")).toBeNull();
  expect(item.getAttribute("aria-describedby")).toBeNull();
  expect(item.textContent).toBe("Make default");
});

test("the default team account whose sign-in ran out can still have its default removed", async () => {
  renderSection(appView({ connections: [{ ...TEAM, status: "expired" }, OPS] }));
  await openMenu(TEAM_ID);
  const item = screen.getByTestId(`mcp-account-remove-default-${TEAM_ID}`);
  expect(item.getAttribute("aria-disabled")).toBeNull();
  expect(item.textContent).toBe("Remove default");
  fireEvent.click(item);
  expect(await screen.findByText("Remove team@acme.com as the default?")).toBeTruthy();
});

test("Make default names the agents that move from the current default, then makes it the default", async () => {
  answerAccountAgents(WITH_FOLLOWER);
  renderSection(appView());
  await openMenu(OPS_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-make-default-${OPS_ID}`));
  expect(await screen.findByText("Make ops@acme.com the default?")).toBeTruthy();
  expect(screen.getByTestId("mcp-default-change-lead").textContent).toBe("1 agent moves from team@acme.com to ops@acme.com:");
  // Only Mira follows the default: Atlas and Scout are pinned, Rex is pinned to a removed account, Juno,
  // Penny and Una have their own accounts (Una's signed out).
  const agents = within(screen.getByTestId("mcp-default-change-agents"));
  expect(agents.getByText("Mira")).toBeTruthy();
  for (const name of NOT_FOLLOWING) expect(agents.queryByText(name)).toBeNull();
  // Who changes account, not who is online: no status lights.
  expect(screen.getByTestId("mcp-default-change-agents").querySelector("[data-channel-member-avatar-badge-shell]")).toBeNull();
  expect(screen.getByText("Agents created later use it too.")).toBeTruthy();
  expect(fixture.put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("mcp-default-change-confirm"));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/default`, { connectionId: OPS_ID }));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
});

test("Make default on an App with no default says which agents start using it", async () => {
  answerAccountAgents(WITH_FOLLOWER);
  renderSection(noDefault(appView()));
  expect(rowOf(TEAM_ID).queryByTestId("mcp-account-default")).toBeNull();
  await openMenu(TEAM_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-make-default-${TEAM_ID}`));
  expect((await screen.findByTestId("mcp-default-change-lead")).textContent).toBe("1 agent starts using team@acme.com:");
});

test("Remove default names the agents left without an account, offers Keep default, then removes it", async () => {
  answerAccountAgents(WITH_FOLLOWER);
  renderSection(appView());
  await openMenu(TEAM_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-remove-default-${TEAM_ID}`));
  expect(await screen.findByText("Remove team@acme.com as the default?")).toBeTruthy();
  expect(screen.getByTestId("mcp-default-change-lead").textContent).toBe("1 agent will have no Notion account. It asks someone to connect one when it needs Notion:");
  const left = within(screen.getByTestId("mcp-default-change-agents"));
  expect(left.getByText("Mira")).toBeTruthy();
  for (const name of NOT_FOLLOWING) expect(left.queryByText(name)).toBeNull();
  expect(screen.getByText("To give them one again, make a team account the default, or pick one for them in Edit.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Keep default" })).toBeTruthy();
  const confirm = screen.getByTestId("mcp-default-change-confirm");
  expect(confirm.textContent).toBe("Remove default");
  expect(confirm.className).toContain("warning");
  fireEvent.click(confirm);
  await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/default`, { connectionId: null }));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
});

test("Keep default closes the question without a change", async () => {
  renderSection(appView());
  await openMenu(TEAM_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-remove-default-${TEAM_ID}`));
  fireEvent.click(await screen.findByRole("button", { name: "Keep default" }));
  await waitFor(() => expect(screen.queryByTestId("mcp-default-change")).toBeNull());
  expect(fixture.put).not.toHaveBeenCalled();
});

test("Connect account with Mine signs in a personal account for the chosen agents", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView({ membersCanConnect: true }));
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  expect(dialog.getByText("Connect another Notion account")).toBeTruthy();
  expect(dialog.getByText("Whose account is this?")).toBeTruthy();
  expect(dialog.getByRole("radio", { name: "Mine" }).getAttribute("aria-checked")).toBe("true");
  expect(dialog.getByRole("radio", { name: "The team's" })).toBeTruthy();
  expect(dialog.getByText("Agents act as you, and only you choose which ones use it. It disconnects if you leave the server.")).toBeTruthy();
  expect(dialog.getByText("Admins manage it. It can be the default or be given to any agent. Nobody leaving affects it.")).toBeTruthy();
  expect(dialog.getByText("Which agents use your account")).toBeTruthy();
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, oauthClient: null, intent: { agentIds: [ATLAS] } },
    { withCredentials: true },
  );
});

test("Connect account with The team's on an App with no default starts on All agents, says nothing of a default, and signs in the default", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(noDefault(appView()));
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  expect(await dialog.findByText("Which agents")).toBeTruthy();
  expect((await dialog.findByTestId("mcp-account-picker-all-agents")).getAttribute("aria-checked")).toBe("true");
  expect(dialog.queryByTestId("mcp-connect-account-replaces-default")).toBeNull();
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "shared", name: "Notion", makeDefault: true, oauthClient: null });
});

test("Connect account with The team's while a default exists starts off All agents; turned on, a Banner says it replaces the default and who moves", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  answerAccountAgents(WITH_FOLLOWER);
  renderSection(appView());
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  const allAgents = await dialog.findByTestId("mcp-account-picker-all-agents");
  expect(allAgents.getAttribute("aria-checked")).toBe("false");
  expect(dialog.queryByTestId("mcp-connect-account-replaces-default")).toBeNull();
  fireEvent.click(allAgents);
  // Mira only: Rex (pinned to a removed account) and Una (her own account signed out) don't move.
  expect(dialog.getByTestId("mcp-connect-account-replaces-default").textContent).toBe("Replaces team@acme.com as the default. 1 agent moves to the new account.");
  // Mine never says it.
  fireEvent.click(dialog.getByRole("radio", { name: "Mine" }));
  expect(dialog.queryByTestId("mcp-connect-account-replaces-default")).toBeNull();
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "shared", name: "Notion", makeDefault: true, oauthClient: null });
});

test("with members' accounts off an admin still gets Mine (admins can always connect their own)", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView({ membersCanConnect: false }));
  expect(screen.getByText("Each member chooses which agents use it. Admins can always connect their own account and a team account.")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  const mine = dialog.getByRole("radio", { name: "Mine" });
  expect(mine.getAttribute("aria-checked")).toBe("true");
  expect(mine.getAttribute("aria-disabled") === "true" || mine.hasAttribute("data-disabled")).toBe(false);
  expect(dialog.getByRole("radio", { name: "The team's" })).toBeTruthy();
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "personal", name: "Notion", makeDefault: false, oauthClient: null, intent: { agentIds: [ATLAS] } });
});

test("Connect account says what connecting does: the App turned on for an agent without it", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView());
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  // A default exists: All agents starts off, so the list is there.
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Juno" }));
  expect(dialog.getByText("Also turns Notion on for Juno.")).toBeTruthy();
});

function withServer(view: McpAppView, server: Partial<McpAppView["server"]>): McpAppView {
  return { ...view, server: { ...view.server, ...server } };
}

/** Google Docs: no automatic registration (a provider policy), with or without Raft's own client. */
function googleDocs(raftOAuthClient: boolean): McpAppView {
  const view = appView();
  return withServer(
    { ...view, profile: { ...view.profile, name: "Google Docs" } },
    { endpointUrl: "https://docsmcp.googleapis.com/mcp/v1", oauthClientMode: "registered", raftOAuthClient },
  );
}

async function openConnect() {
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  return within(await screen.findByTestId("mcp-connect-account-dialog"));
}

async function chooseClient(dialog: ReturnType<typeof within>, option: string) {
  fireEvent.click(dialog.getByRole("combobox", { name: "OAuth client" }));
  const item = await screen.findByRole("option", { name: option });
  fireEvent.pointerDown(item, { pointerType: "mouse" });
  fireEvent.click(item);
}

test("Connect account with My account and your own OAuth client sends that client", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView());
  const dialog = await openConnect();
  expect(dialog.getByRole("combobox", { name: "OAuth client" }).textContent).toContain("Automatic registration");
  await chooseClient(dialog, "Use a registered client");
  const submit = dialog.getByTestId("mcp-connect-account-submit");
  await dialog.findByRole("checkbox", { name: "Atlas" });
  // A registered client needs its Client ID first.
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "my-client" } });
  fireEvent.click(dialog.getByRole("checkbox", { name: "Atlas" }));
  expect(submit.hasAttribute("disabled")).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({
    kind: "personal",
    name: "Notion",
    makeDefault: false,
    oauthClient: { clientId: "my-client", tokenEndpointAuthMethod: "none" },
    intent: { agentIds: [ATLAS] },
  });
});

test("a team account on an App that takes either client defaults to automatic registration and can use your own, the picker still shown", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(noDefault(appView()));
  const dialog = await openConnect();
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  expect(dialog.getByRole("combobox", { name: "OAuth client" }).textContent).toContain("Automatic registration");
  await chooseClient(dialog, "Use a registered client");
  expect(await dialog.findByTestId("mcp-account-picker-all-agents")).toBeTruthy();
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "team-client" } });
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({
    kind: "shared",
    name: "Notion",
    makeDefault: true,
    oauthClient: { clientId: "team-client", tokenEndpointAuthMethod: "none" },
  });
});

test("an App that takes only a registered client asks for it directly, for my account and a team one", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(withServer(appView(), { oauthClientMode: "registered" }));
  const dialog = await openConnect();
  const submit = dialog.getByTestId("mcp-connect-account-submit");
  // No automatic registration to offer: the fields themselves, required.
  expect(dialog.queryByRole("combobox", { name: "OAuth client" })).toBeNull();
  expect(dialog.getByLabelText("Client ID")).toBeTruthy();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  expect(dialog.getByLabelText("Client ID")).toBeTruthy();
  expect(await dialog.findByTestId("mcp-account-picker-all-agents")).toBeTruthy();
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "registered-client" } });
  fireEvent.click(submit);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toMatchObject({ kind: "shared", oauthClient: { clientId: "registered-client", tokenEndpointAuthMethod: "none" } });
});

test("a provider without automatic registration defaults to Raft's own client where it has one", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(googleDocs(true));
  const dialog = await openConnect();
  expect(dialog.getByRole("combobox", { name: "OAuth client" }).textContent).toContain("Sign in with Raft (recommended)");
  expect(dialog.queryByLabelText("Client ID")).toBeNull();
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  // null: no client of the Connection's own, so Raft's.
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "personal", name: "Google Docs", makeDefault: false, oauthClient: null, intent: { agentIds: [ATLAS] } });
});

test("a provider without automatic registration and no Raft client asks for the client and its secret, Raft fixing the rest", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(noDefault(googleDocs(false)));
  const dialog = await openConnect();
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  expect(dialog.queryByRole("combobox", { name: "OAuth client" })).toBeNull();
  expect(dialog.getByTestId("mcp-oauth-client-fixed")).toBeTruthy();
  expect(await dialog.findByTestId("mcp-account-picker-all-agents")).toBeTruthy();
  const submit = dialog.getByTestId("mcp-connect-account-submit");
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "google-client" } });
  // The policy's method has a secret: still off without it.
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(dialog.getByLabelText("Client secret"), { target: { value: "google-secret" } });
  expect(submit.hasAttribute("disabled")).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({
    kind: "shared",
    name: "Google Docs",
    makeDefault: true,
    oauthClient: { clientId: "google-client", clientSecret: "google-secret", tokenEndpointAuthMethod: "client_secret_post", requestOfflineAccess: true },
  });
});

test("when the App's sign-in settings are read at last, the open dialog's client choice starts over from them", async () => {
  const unread = withServer(appView(), { oauthClientMode: null });
  const { rerender } = render(<TestIntlProvider><McpAppConnectionsSection view={unread} canManage onReload={onReload} /></TestIntlProvider>);
  const dialog = await openConnect();
  expect(dialog.getByTestId("mcp-oauth-client-mode-unavailable")).toBeTruthy();
  rerender(<TestIntlProvider><McpAppConnectionsSection view={withServer(unread, { oauthClientMode: "registered" })} canManage onReload={onReload} /></TestIntlProvider>);
  // Registered only: the fields themselves, not a stale automatic choice.
  expect(await dialog.findByLabelText("Client ID")).toBeTruthy();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.getByTestId("mcp-connect-account-submit").hasAttribute("disabled")).toBe(true);
});

test("an automatic-only App has no client to choose", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(withServer(noDefault(appView()), { oauthClientMode: "automatic" }));
  const dialog = await openConnect();
  expect(dialog.queryByTestId("mcp-connect-account-client")).toBeNull();
  fireEvent.click(dialog.getByRole("radio", { name: "The team's" }));
  expect(dialog.queryByTestId("mcp-connect-account-client")).toBeNull();
  fireEvent.click(await dialog.findByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "shared", name: "Notion", makeDefault: true, oauthClient: null });
});

test("while the App's sign-in settings can't be read, Connect explains and stays off", async () => {
  renderSection(withServer(appView(), { oauthClientMode: null }));
  const dialog = await openConnect();
  expect(dialog.getByTestId("mcp-oauth-client-mode-unavailable")).toBeTruthy();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.getByTestId("mcp-connect-account-submit").hasAttribute("disabled")).toBe(true);
});

test("when turning the App on fails after the agents saved, the list is re-read behind the error", async () => {
  fixture.put.mockImplementation(async (url: string) => {
    if (url.includes("/assignments/")) throw new Error("boom");
    return { data: {} };
  });
  renderSection(appView());
  fireEvent.click(screen.getByTestId(`mcp-account-edit-${OPS_ID}`));
  const dialog = within(await screen.findByTestId("mcp-account-edit-dialog"));
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Juno" }));
  fireEvent.click(dialog.getByTestId("mcp-account-edit-save"));
  expect(await dialog.findByTestId("mcp-account-edit-error")).toBeTruthy();
  expect(onReload).toHaveBeenCalled();
});

// A member's Accounts (R15): only their own account in `connections`, and their agents in `myAgents`.
const MEMBER_USER = "u-cara";
const CARAS = connection({
  id: MINE_ID,
  name: "Notion",
  accountLabel: "cara@acme.com",
  status: "expired",
  ownerKind: "personal",
  owner: { userId: MEMBER_USER, departed: false, displayName: "Cara" },
  agents: [{ agentId: JUNO, inExternalChannels: false }],
});

function memberView(overrides: Partial<McpAppView> = {}): McpAppView {
  return appView({
    connections: [CARAS],
    membersCanConnect: true,
    defaultConnectionId: null,
    viewer: { canManage: false },
    myAgents: [
      { agentId: JUNO, account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: MEMBER_USER, ownerDisplayName: "Cara" } },
      { agentId: ATLAS, account: { kind: "shared", name: "Team", label: "team@acme.com" } },
      { agentId: PENNY, account: { kind: "personal", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" } },
      { agentId: SCOUT, account: null },
    ],
    ...overrides,
  });
}

function renderMember(view: McpAppView) {
  useAuthStore.setState({ user: { id: MEMBER_USER } } as never);
  render(
    <TestIntlProvider>
      <McpAppMemberAccounts view={view} onReload={onReload} />
    </TestIntlProvider>,
  );
}

function agentLine(agentId: string): string | null {
  const row = screen.getAllByTestId("mcp-member-agent-row").find((element) => element.getAttribute("data-agent-id") === agentId);
  return row ? within(row).getByTestId("mcp-member-agent-account").textContent : null;
}

test("a member sees the account each of their agents uses, their own accounts, and no admin controls", () => {
  renderMember(memberView());
  expect(agentLine(JUNO)).toBe("Your account · cara@acme.com");
  expect(agentLine(ATLAS)).toBe("Team account · team@acme.com");
  expect(agentLine(PENNY)).toBe("Bob's account · bob@acme.com");
  expect(agentLine(SCOUT)).toBe("No account it can use");

  const rows = screen.getAllByTestId("mcp-account-row");
  expect(rows).toHaveLength(1);
  const mine = rowOf(MINE_ID);
  expect(mine.getByText("Your account")).toBeTruthy();
  expect(mine.getByText("You can sign in again")).toBeTruthy();
  expect(mine.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  // The sign-in ran out: Sign in again is in Edit's place, and Edit agents in the menu.
  expect(mine.queryByRole("button", { name: /^Edit/ })).toBeNull();
  expect(mine.queryByRole("button", { name: "Revoke" })).toBeNull();

  expect(screen.getByRole("button", { name: /Use my account/ })).toBeTruthy();
  expect(screen.queryByTestId("mcp-account-connect")).toBeNull();
  expect(screen.queryByTestId("mcp-members-can-connect")).toBeNull();
  expect(screen.queryByText("Connect account")).toBeNull();
});

test("a member's own account menu has OAuth client, Rename, Sign out and Disconnect, and no admin actions", async () => {
  renderMember(memberView({ connections: [{ ...CARAS, status: "ready" }] }));
  const items = await openMenu(MINE_ID);
  expect(items).toEqual(["Sign in again", "OAuth client", "Rename", "Sign out", "Disconnect"]);
});

test("a member replaces their own account's OAuth client with a personal sign-in", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderMember(memberView({ connections: [{ ...CARAS, status: "ready", hasConfiguredOAuthClient: true }] }));
  await openMenu(MINE_ID);
  fireEvent.click(screen.getByTestId(`mcp-connection-client-${MINE_ID}`));
  const form = within(await screen.findByTestId("mcp-connection-form-replace"));
  // The form starts on keeping the saved client; the first choice is which client.
  expect(form.getAllByRole("combobox")[0]!.textContent).toContain("Keep current client");
  fireEvent.click(form.getAllByRole("combobox")[0]!);
  const item = await screen.findByRole("option", { name: "Use a registered client" });
  fireEvent.pointerDown(item, { pointerType: "mouse" });
  fireEvent.click(item);
  fireEvent.change(form.getByLabelText("Client ID"), { target: { value: "rotated-client" } });
  fireEvent.click(form.getByTestId("mcp-connection-submit-replace"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({
    connectionId: MINE_ID,
    oauthClient: { clientId: "rotated-client", tokenEndpointAuthMethod: "none" },
    kind: "personal",
  });
});

test("an admin can replace the OAuth client of their own account, never another member's", async () => {
  renderSection(appView());
  expect(await openMenu(MINE_ID)).toContain("OAuth client");
  cleanup();
  renderSection(appView());
  expect(await openMenu(BOB_ID)).not.toContain("OAuth client");
});

test("a member signs their own account in again as a personal account", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderMember(memberView());
  fireEvent.click(rowOf(MINE_ID).getByRole("button", { name: "Sign in again" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ connectionId: MINE_ID, kind: "personal" });
});

test("a member disconnects their own account through the owner's delete", async () => {
  renderMember(memberView({ connections: [{ ...CARAS, status: "ready" }] }));
  await openMenu(MINE_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-delete-${MINE_ID}`));
  expect(await screen.findByText("Disconnect your Notion account")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-delete-connection-confirm"));
  await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/connections/${MINE_ID}`));
  await waitFor(() => expect(onReload).toHaveBeenCalled());
});

test("a member edits who uses their account with the personal picker", async () => {
  renderMember(memberView());
  await openMenu(MINE_ID);
  fireEvent.click(screen.getByTestId(`mcp-account-edit-${MINE_ID}`));
  const dialog = within(await screen.findByTestId("mcp-account-edit-dialog"));
  expect(dialog.getByText("Who uses your account")).toBeTruthy();
  expect(dialog.queryByTestId("mcp-account-picker-all-agents")).toBeNull();
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-account-edit-save"));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledTimes(1));
  expect(fixture.put).toHaveBeenCalledWith(`/mcp/connections/${MINE_ID}/agents`, { agentIds: [JUNO, ATLAS] });
});

test("Use my account is the member's dialog: no The team's, and a personal sign-in for the chosen agents", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderMember(memberView());
  fireEvent.click(screen.getByTestId("mcp-member-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  expect(dialog.getByText("Use your Notion account")).toBeTruthy();
  expect(dialog.queryByTestId("mcp-connect-account-type")).toBeNull();
  expect(dialog.queryByRole("radio", { name: "The team's" })).toBeNull();
  expect(dialog.queryByText("Whose account is this?")).toBeNull();
  expect(dialog.getByText("They act as you, with your account. You can take it back anytime.")).toBeTruthy();
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, oauthClient: null, intent: { agentIds: [ATLAS] } },
    { withCredentials: true },
  );
});

test("a member's own account gets the App's client choice too", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderMember(withServer(memberView(), { oauthClientMode: "registered" }));
  fireEvent.click(screen.getByTestId("mcp-member-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  const submit = dialog.getByRole("button", { name: "Sign in with Notion" });
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "cara-client" } });
  fireEvent.click(submit);
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({
    kind: "personal",
    name: "Notion",
    makeDefault: false,
    oauthClient: { clientId: "cara-client", tokenEndpointAuthMethod: "none" },
    intent: { agentIds: [ATLAS] },
  });
});

test("a member can't connect their own account while members can't, nor on an API-key App", () => {
  renderMember(memberView({ membersCanConnect: false }));
  expect(screen.queryByTestId("mcp-member-account-connect")).toBeNull();
  expect(screen.getByText("Only admins connect accounts for this app.")).toBeTruthy();
  // Their existing account stays theirs to manage.
  expect(screen.getAllByTestId("mcp-account-row")).toHaveLength(1);
  cleanup();

  const view = memberView({ connections: [] });
  renderMember({ ...view, server: { ...view.server, authKind: "headers" } });
  expect(screen.queryByTestId("mcp-member-account-connect")).toBeNull();
  expect(screen.queryByTestId("mcp-member-own-accounts")).toBeNull();
});
