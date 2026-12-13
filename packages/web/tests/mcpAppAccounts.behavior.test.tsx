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
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { DesktopAuthBridge } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { McpAppConnectionsSection } from "../src/components/settings/mcpApps/McpAppConnectionsSection";
import { McpAppMemberAccounts } from "../src/components/settings/mcpApps/McpAppMemberAccounts";
import { McpOAuthWaitingBanner } from "../src/components/settings/mcpApps/McpOAuthWaitingBanner";
import { useMcpOAuthSignIn } from "../src/components/settings/mcpApps/useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../src/components/settings/mcpApps/useMcpOAuthSignIn";
import type { McpAppAccountAgent, McpAppView, McpConnectionView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { MemoryRouter } from "react-router-dom";
import AgentAppAccessTab from "../src/components/agent/AgentAppAccessTab";
import { McpConnectCardSlot } from "../src/components/actions/McpConnectCardSlot";
import { setToastManager } from "../src/components/toastBridge";
import { McpModelAccountsSection } from "../src/components/settings/mcpApps/accountModel/McpModelAccountsSection";
import { createMcpModelAccount } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import type { McpModelAccountsView, McpModelSharedAccount } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import { MCP_LEGACY_WRITE_RETIRED_CODE, installMcpLegacyWriteRetiredNotice } from "../src/components/settings/mcpApps/accountModel/mcpLegacyWriteRetired";
import { mcpAppErrorMessage } from "../src/components/settings/mcpApps/mcpAppApi";
import { MCP_ACCOUNT_MODEL_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";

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
  expect(screen.getByText("The team account is for every agent. An agent given someone's personal account uses that one instead.")).toBeTruthy();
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

test("a team account whose sign-in ran out names who signed it in, and when; once they left, that an admin must (#wg-apps-ux:#51)", () => {
  const signedInAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  renderSection(appView({ connections: [
    { ...OPS, status: "expired", signedInBy: { userId: "u-bob", departed: false, displayName: "Bob", signedInAt } },
    { ...TEAM, status: "error", signedInBy: { userId: "u-dan", departed: true, displayName: null, signedInAt } },
  ] }));
  expect(rowOf(OPS_ID).getByTestId("mcp-account-who-can-sign-in").textContent).toBe("Signed in by Bob · needs Bob to sign in again");
  expect(rowOf(OPS_ID).getByTestId("mcp-account-signed-in-at").textContent).toBe("Signed in 3 days ago");
  expect(rowOf(TEAM_ID).getByTestId("mcp-account-who-can-sign-in").textContent).toBe("The person who signed in has left · an admin needs to sign in again");
  expect(rowOf(TEAM_ID).queryByTestId("mcp-account-signed-in-at")).toBeNull();
  cleanup();
  // No sign-in time on record: the name alone. A personal account keeps its owner's line.
  renderSection(appView({ connections: [
    { ...OPS, status: "expired", signedInBy: { userId: "u-bob", departed: false, displayName: "Bob", signedInAt: null } },
    { ...BOB, status: "expired", signedInBy: { userId: "u-bob", departed: false, displayName: "Bob", signedInAt } },
  ] }));
  expect(rowOf(OPS_ID).getByTestId("mcp-account-who-can-sign-in").textContent).toBe("Signed in by Bob · needs Bob to sign in again");
  expect(rowOf(OPS_ID).queryByTestId("mcp-account-signed-in-at")).toBeNull();
  expect(rowOf(BOB_ID).getByText("Bob can sign in again")).toBeTruthy();
  cleanup();
  // The viewer signed it in; a time in the future (a clock ahead) or under a minute old is left out.
  renderSection(appView({ connections: [
    { ...OPS, status: "expired", signedInBy: { userId: ADMIN_USER, departed: false, displayName: "Ada", signedInAt: new Date(Date.now() + 5 * 60_000).toISOString() } },
    { ...TEAM, status: "expired", signedInBy: { userId: "u-bob", departed: false, displayName: "Bob", signedInAt: new Date(Date.now() - 20_000).toISOString() } },
  ] }));
  expect(rowOf(OPS_ID).getByTestId("mcp-account-who-can-sign-in").textContent).toBe("Signed in by you · sign in again");
  expect(rowOf(OPS_ID).queryByTestId("mcp-account-signed-in-at")).toBeNull();
  expect(rowOf(TEAM_ID).queryByTestId("mcp-account-signed-in-at")).toBeNull();
  cleanup();
  // No name sent: lowercase words, never "A member" mid-sentence.
  renderSection(appView({ connections: [{ ...OPS, status: "expired", signedInBy: { userId: "u-bob", departed: false, displayName: null, signedInAt: null } }] }));
  expect(rowOf(OPS_ID).getByTestId("mcp-account-who-can-sign-in").textContent).toBe("Signed in by a member · needs them to sign in again");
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
  expect(dialog.getByRole("radio", { name: "My account" }).getAttribute("aria-checked")).toBe("true");
  expect(dialog.getByRole("radio", { name: "Team account" })).toBeTruthy();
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
  const allAgents = await dialog.findByTestId("mcp-account-picker-all-agents");
  expect(allAgents.getAttribute("aria-checked")).toBe("false");
  expect(dialog.queryByTestId("mcp-connect-account-replaces-default")).toBeNull();
  fireEvent.click(allAgents);
  // Mira only: Rex (pinned to a removed account) and Una (her own account signed out) don't move.
  expect(dialog.getByTestId("mcp-connect-account-replaces-default").textContent).toBe("Replaces team@acme.com as the default. 1 agent moves to the new account.");
  // Mine never says it.
  fireEvent.click(dialog.getByRole("radio", { name: "My account" }));
  expect(dialog.queryByTestId("mcp-connect-account-replaces-default")).toBeNull();
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "shared", name: "Notion", makeDefault: true, oauthClient: null });
});

test("with members' accounts off an admin still gets Mine (admins can always connect their own)", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView({ membersCanConnect: false }));
  expect(screen.getByText("Each member chooses which agents use it. Admins can always connect one.")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-account-connect"));
  const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
  const mine = dialog.getByRole("radio", { name: "My account" });
  expect(mine.getAttribute("aria-checked")).toBe("true");
  expect(mine.getAttribute("aria-disabled") === "true" || mine.hasAttribute("data-disabled")).toBe(false);
  expect(dialog.getByRole("radio", { name: "Team account" })).toBeTruthy();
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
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

/** An App that registers itself: Advanced › Use a registered client (cindyz / AppFather, accounts-08). */
function useRegisteredClient(dialog: ReturnType<typeof within>) {
  fireEvent.click(dialog.getByRole("button", { name: "Advanced" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Use a registered client" }));
}

test("Connect account's head is v33 C2's: the App's icon, who runs its server and where, what agents do with it; the first account isn't \"another\"; agents only, the team's account first, and Sign in with the App (accounts-08, accounts-09)", async () => {
  const BOT = "a1a1a1a1-0000-4000-8000-0000000000b0";
  answerAccountAgents([...PICKER_ROWS, pickerRow(BOT)]);
  useAgentStore.setState({ agents: [...useAgentStore.getState().agents, { id: BOT, name: "stamp", displayName: "Stamp bot", managedByAppInstallId: "install-stamp" }] } as never);
  renderSection(noDefault({
    ...appView({ connections: [] }),
    profile: { name: "Notion", description: null, homepageUrl: null, logoUrl: null, category: null, whenToUse: "Search and update the Notion workspace you authorize." },
    source: { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" },
  }));
  const dialog = await openConnect();
  expect(dialog.getByText("Connect a Notion account")).toBeTruthy();
  expect(dialog.getByTestId("mcp-connect-account-source").textContent).toBe("By Notion · mcp.notion.test");
  expect(dialog.getByTestId("mcp-connect-account-summary").textContent).toBe("Search and update the Notion workspace you authorize.");
  expect(dialog.getAllByRole("radio").map((radio) => radio.getAttribute("aria-label"))).toEqual(["Team account", "My account"]);
  expect(dialog.getByRole("radio", { name: "My account" }).getAttribute("aria-checked")).toBe("true");
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.queryByRole("checkbox", { name: "Stamp bot" })).toBeNull();
  // No OAuth client choice: it registers itself; a registered client waits under a collapsed Advanced (accounts-08).
  expect(dialog.queryByTestId("mcp-connect-account-client")).toBeNull();
  expect(dialog.queryByRole("combobox", { name: "OAuth client" })).toBeNull();
  expect(dialog.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("false");
  expect(dialog.queryByRole("checkbox", { name: "Use a registered client" })).toBeNull();
  expect(dialog.getByTestId("mcp-connect-account-submit").textContent).toBe("Sign in with Notion");
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
  expect(dialog.getByTestId("mcp-connect-account-submit").textContent).toBe("Sign in with Notion");
});

test("where automatic registration works the client choice waits under a collapsed Advanced; folding it goes back to automatic; where it doesn't, the choice shows directly (cindyz / AppFather, accounts-08)", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView());
  let dialog = await openConnect();
  const advanced = dialog.getByRole("button", { name: "Advanced" });
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  // Ticked then folded: nothing hidden is sent; Sign in registers automatically.
  useRegisteredClient(dialog);
  expect(dialog.getByLabelText("Client ID")).toBeTruthy();
  fireEvent.click(advanced);
  expect(dialog.queryByLabelText("Client ID")).toBeNull();
  fireEvent.click(advanced);
  expect(dialog.getByRole("checkbox", { name: "Use a registered client" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toMatchObject({ kind: "personal", oauthClient: null });
  cleanup();

  // The server's check said a client must be registered by hand: the choice directly, starting on a registered client.
  const view = appView();
  renderSection({ ...view, server: { ...view.server, authProbe: { issuer: "https://auth.notion.test", registration: "manual_required", scopes: [] } } });
  dialog = await openConnect();
  expect(dialog.getByRole("combobox", { name: "OAuth client" }).textContent).toContain("Use a registered client");
  expect(dialog.getByLabelText("Client ID")).toBeTruthy();
  expect(dialog.queryByRole("button", { name: "Advanced" })).toBeNull();
  await dialog.findByRole("checkbox", { name: "Atlas" });
  expect(dialog.getByTestId("mcp-connect-account-submit").hasAttribute("disabled")).toBe(true);
});

test("only automatic registration refused or unsupported opens Advanced with Use a registered client ticked, its error right above it (cindyz, accounts-08)", async () => {
  // Another failure (here the server unreachable) leaves Advanced folded, the error at the top.
  renderSection(appView());
  let dialog = await openConnect();
  fixture.post.mockRejectedValueOnce({ response: { status: 503, data: { code: "managed_mcp_unreachable", error: "down" } } });
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  expect(await dialog.findByTestId("mcp-connect-account-error")).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("false");
  cleanup();

  renderSection(appView());
  dialog = await openConnect();
  fixture.post.mockRejectedValueOnce({ response: { status: 400, data: { code: "managed_mcp_oauth_registration_rejected", oauthError: "invalid_client_metadata", error: "rejected" } } });
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  const error = await dialog.findByTestId("mcp-connect-account-error");
  const advanced = dialog.getByTestId("mcp-connect-account-advanced");
  expect(advanced.contains(error)).toBe(true);
  expect(error.compareDocumentPosition(dialog.getByRole("button", { name: "Advanced" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("true");
  expect(dialog.getByRole("checkbox", { name: "Use a registered client" }).getAttribute("aria-checked")).toBe("true");
  expect(dialog.getByLabelText("Client ID")).toBeTruthy();
  // The registered client is what the next Sign in sends.
  fixture.post.mockReturnValue(new Promise(() => {}));
  fireEvent.change(dialog.getByLabelText("Client ID"), { target: { value: "my-client" } });
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  // (The first dialog's try counts too.)
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(3));
  expect(fixture.post.mock.calls[2]![1]).toMatchObject({ kind: "personal", oauthClient: { clientId: "my-client" } });
  cleanup();

  // A server that doesn't support automatic registration: the same.
  renderSection(appView());
  dialog = await openConnect();
  fixture.post.mockRejectedValueOnce({ response: { status: 400, data: { code: "managed_mcp_oauth_client_registration_unsupported", error: "unsupported" } } });
  fireEvent.click(await dialog.findByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByTestId("mcp-connect-account-submit"));
  expect(dialog.getByTestId("mcp-connect-account-advanced").contains(await dialog.findByTestId("mcp-connect-account-error"))).toBe(true);
  expect(dialog.getByRole("checkbox", { name: "Use a registered client" }).getAttribute("aria-checked")).toBe("true");
});

test("Connect account with My account and your own OAuth client sends that client", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderSection(appView());
  const dialog = await openConnect();
  useRegisteredClient(dialog);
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
  useRegisteredClient(dialog);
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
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
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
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
  expect(dialog.queryByRole("button", { name: "Advanced" })).toBeNull();
  fireEvent.click(dialog.getByRole("radio", { name: "Team account" }));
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
  expect(dialog.queryByRole("radio", { name: "Team account" })).toBeNull();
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

test("a member with no agents of their own has no Your agents section (an empty section isn't drawn, accounts-07)", () => {
  renderMember(memberView({ membersCanConnect: false, myAgents: [] }));
  expect(screen.queryByTestId("mcp-member-agents")).toBeNull();
  expect(screen.queryByText("Your agents")).toBeNull();
  cleanup();
  // Nor does the intro point at a list below that isn't there.
  renderMember(memberView({ membersCanConnect: true, myAgents: [] }));
  expect(screen.getByTestId("mcp-member-accounts-intro").textContent).toBe("An agent you give your own account uses it.");
  cleanup();
  renderMember(memberView({ membersCanConnect: false }));
  expect(screen.getByTestId("mcp-member-agents")).toBeTruthy();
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

// #proj-desktop:#64: a sign-in never fails silently, and Raft Desktop (no popups: providers refuse
// embedded windows, the binding cookie can't be kept on app://raft) sends it to the web app instead.
test("a blocked sign-in window blocked again on Open sign-in page says so and keeps the page to retry", async () => {
  const authorizationUrl = "https://idp.example.test/authorize?state=s1";
  fixture.post.mockResolvedValue({ data: { attemptId: "attempt-1", authorizationUrl } });
  renderSection(appView({ connections: [{ ...OPS, status: "expired" }] }));
  fireEvent.click(rowOf(OPS_ID).getByRole("button", { name: "Sign in again" }));
  const banner = within(await screen.findByTestId("mcp-connections-oauth-waiting"));
  expect(banner.getByText("Your browser blocked the sign-in window. Open the sign-in page to continue.")).toBeTruthy();
  fireEvent.click(banner.getByRole("button", { name: "Open sign-in page" }));
  expect(await banner.findByText("Your browser blocked the sign-in window again. Allow pop-ups for Raft, then try again.")).toBeTruthy();
  // Allowed now: the same page opens in the window, and the banner is back to waiting.
  const popup = { opener: {}, location: { href: "" }, closed: false, close: vi.fn() };
  vi.mocked(window.open).mockReturnValue(popup as never);
  fireEvent.click(banner.getByRole("button", { name: "Open sign-in page" }));
  expect(popup.location.href).toBe(authorizationUrl);
  expect(popup.opener).toBeNull();
  await waitFor(() => expect(banner.queryByRole("button", { name: "Open sign-in page" })).toBeNull());
  expect(fixture.post).toHaveBeenCalledTimes(1);
});

test("in Raft Desktop Sign in again opens no window and starts nothing: Open in browser opens the App's page in the system browser", async () => {
  const openInSystemBrowser = vi.fn();
  vi.stubGlobal("raftDesktop", { isDesktop: true, openInSystemBrowser });
  useServerStore.setState({ current: { id: "server-1", slug: "launch" } } as never);
  try {
    renderSection(appView({ connections: [{ ...OPS, status: "expired" }] }));
    fireEvent.click(rowOf(OPS_ID).getByRole("button", { name: "Sign in again" }));
    const banner = within(await screen.findByTestId("mcp-connections-oauth-waiting"));
    expect(banner.getByText("Sign in from Raft in your web browser.")).toBeTruthy();
    expect(banner.queryByText(/browser blocked/)).toBeNull();
    expect(window.open).not.toHaveBeenCalled();
    expect(fixture.post).not.toHaveBeenCalled();
    fireEvent.click(banner.getByRole("button", { name: "Open in browser" }));
    expect(openInSystemBrowser).toHaveBeenCalledWith(`${window.location.origin}/s/launch/apps?mcp_app=${APP_ID}`);
    expect(window.open).not.toHaveBeenCalled();
    // It stays, to open again, until Close (nothing was started, so not Cancel sign-in).
    expect(banner.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
    fireEvent.click(banner.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("mcp-connections-oauth-waiting")).toBeNull());
    expect(fixture.post).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    useServerStore.setState({ current: null } as never);
  }
});

test("in Raft Desktop Connect account asks nothing: the notice takes the form's place, Open in browser opens the App's page, Close closes", async () => {
  const openInSystemBrowser = vi.fn();
  vi.stubGlobal("raftDesktop", { isDesktop: true, openInSystemBrowser });
  useServerStore.setState({ current: { id: "server-1", slug: "launch" } } as never);
  try {
    renderSection(appView({ membersCanConnect: true }));
    fireEvent.click(screen.getByTestId("mcp-account-connect"));
    const dialog = within(await screen.findByTestId("mcp-connect-account-dialog"));
    expect(dialog.getByTestId("mcp-connect-account-desktop").textContent).toBe("Sign in from Raft in your web browser.");
    // No account type, agents or client to fill in, and no Sign in.
    expect(dialog.queryByTestId("mcp-connect-account-type")).toBeNull();
    expect(dialog.queryByText("Which agents use your account")).toBeNull();
    expect(dialog.queryByTestId("mcp-connect-account-submit")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Open in browser" }));
    expect(openInSystemBrowser).toHaveBeenCalledWith(`${window.location.origin}/s/launch/apps?mcp_app=${APP_ID}`);
    expect(window.open).not.toHaveBeenCalled();
    expect(fixture.post).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByTestId("mcp-connect-account-cancel"));
    await waitFor(() => expect(screen.queryByTestId("mcp-connect-account-dialog")).toBeNull());
  } finally {
    vi.unstubAllGlobals();
    useServerStore.setState({ current: null } as never);
  }
});

// useMcpOAuthSignIn in Raft Desktop (#proj-desktop:#63): with the shell's MCP loopback the sign-in
// runs in the system browser and finishes here (start with appCompletion, the launch URL, the
// completion), reported like a popup's; without it (an older Desktop) or while the server does not
// finish desktop sign-ins, the Open in Browser hand-off stays (#proj-desktop:#64).
describe("useMcpOAuthSignIn in Raft Desktop", () => {
  const MCP_ATTEMPT_ID = "3b241101-e2bb-4255-8caf-4136c566a962";
  const LAUNCH_URL = "https://api.raft.build/api/mcp/oauth/launch/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
  type BridgeHost = { raftDesktop?: unknown };

  interface Shell {
    auth: DesktopAuthBridge;
    calls: string[];
    /** The browser comes back with the completion code. */
    release(): void;
    /** The browser comes back with an error (`oauth_provider_error:…`). */
    fail(message: string): void;
  }

  function installDesktop({ mcp, refuseLaunch = false }: { mcp: boolean; refuseLaunch?: boolean }): Shell {
    const calls: string[] = [];
    let settle: { resolve: (value: { code: string; state: string }) => void; reject: (error: Error) => void } | null = null;
    let mcpAttemptId = "";
    const auth: DesktopAuthBridge = {
      beginLoopback: async () => { calls.push("begin"); return { attemptId: "loopback-1", redirectUri: "http://127.0.0.1:1/auth/done" }; },
      openAuthorizationUrl: async () => { calls.push("openAuthorizationUrl"); },
      awaitCallback: () => {
        calls.push("await");
        return new Promise((resolve, reject) => { settle = { resolve, reject }; });
      },
      cancel: (attemptId) => {
        calls.push(`cancel:${attemptId}`);
        settle?.reject(new Error("oauth_cancelled"));
      },
      ...(mcp ? {
        beginMcpLoopback: async () => { calls.push("beginMcp"); return { attemptId: "loopback-1", port: 49152 }; },
        openMcpLaunchUrl: async (_attemptId: string, request: { mcpAttemptId: string; launchUrl: string }) => {
          calls.push(`openMcp:${request.launchUrl}`);
          if (refuseLaunch) throw new Error("Error invoking remote method 'auth:open-mcp-launch-url': Error: oauth_bad_mcp_launch_url");
          mcpAttemptId = request.mcpAttemptId;
        },
      } : {}),
    };
    (globalThis as BridgeHost).raftDesktop = { isDesktop: true, auth };
    return {
      auth,
      calls,
      release: () => settle?.resolve({ code: "completion-code", state: mcpAttemptId }),
      fail: (message) => settle?.reject(new Error(message)),
    };
  }

  function mockPost(handler: (url: string, body: Record<string, unknown>) => unknown) {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    fixture.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      posts.push({ url, body });
      return { data: await handler(url, body) };
    });
    return posts;
  }

  function renderSignIn() {
    const outcomes: McpOAuthOutcome[] = [];
    const startErrors: unknown[] = [];
    const view = renderHook(() => useMcpOAuthSignIn({
      appId: "notion-app",
      onOutcome: (outcome) => outcomes.push(outcome),
      onStartError: (error) => startErrors.push(error),
    }));
    return { view, outcomes, startErrors };
  }

  beforeEach(() => {
    vi.mocked(window.open).mockImplementation(() => { throw new Error("no popup in Raft Desktop"); });
  });

  afterEach(() => {
    delete (globalThis as BridgeHost).raftDesktop;
  });

  test("with the shell's MCP loopback: start with appCompletion, open the launch URL, complete with the code and verifier, report connected", async () => {
    const shell = installDesktop({ mcp: true });
    const posts = mockPost((url) => url.endsWith("/complete")
      ? { attemptId: MCP_ATTEMPT_ID, status: "connected", connectionId: "conn-1" }
      : { attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: LAUNCH_URL });
    const { view, outcomes, startErrors } = renderSignIn();

    let started!: Promise<void>;
    act(() => { started = view.result.current.start({ connectionId: "conn-1", kind: "personal" }); });
    await waitFor(() => assert.ok(shell.calls.includes("await")));
    assert.equal(view.result.current.waiting, true, "waiting for the browser");
    assert.equal(view.result.current.blocked, null, "no Open in browser while the app finishes the sign-in");
    assert.equal(view.result.current.inBrowser, true, "the banner says to finish in the browser, not the popup");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, "/mcp/apps/notion-app/connections/oauth/start");
    const appCompletion = posts[0].body.appCompletion as { codeChallenge: string; codeChallengeMethod: string; loopback: unknown };
    assert.equal(posts[0].body.connectionId, "conn-1", "the caller's body is kept");
    assert.equal(posts[0].body.kind, "personal");
    assert.equal(appCompletion.codeChallengeMethod, "S256");
    assert.deepEqual(appCompletion.loopback, { host: "127.0.0.1", port: 49152 });
    assert.deepEqual(shell.calls, ["beginMcp", `openMcp:${LAUNCH_URL}`, "await"]);

    await act(async () => {
      shell.release();
      await started;
    });
    assert.equal(posts.length, 2);
    assert.equal(posts[1].url, `/mcp/oauth/attempts/${MCP_ATTEMPT_ID}/complete`);
    assert.equal(posts[1].body.code, "completion-code");
    assert.equal(typeof posts[1].body.codeVerifier, "string");
    assert.deepEqual(outcomes, [{ kind: "connected", connectionId: "conn-1" }]);
    assert.deepEqual(startErrors, []);
    assert.equal(view.result.current.waiting, false);
    assert.equal(view.result.current.inBrowser, false);
  });

  test("the account model's start from Raft Desktop: POST /mcp/apps/:id/accounts with appCompletion, the shell opens its launchUrl, and the outcome carries the attempt's result", async () => {
    const shell = installDesktop({ mcp: true });
    const posts = mockPost((url) => url.endsWith("/complete")
      ? { attemptId: MCP_ATTEMPT_ID, status: "connected", connectionId: "acc-mine" }
      : { attemptId: MCP_ATTEMPT_ID, connectionId: "acc-mine", accountId: "acc-mine", launchUrl: LAUNCH_URL });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/mcp/oauth/attempts/${MCP_ATTEMPT_ID}`) {
        return { data: { attemptId: MCP_ATTEMPT_ID, status: "connected", connectionId: "acc-mine", result: { given: ["juno"], notGiven: [{ agentId: "penny", reason: "excluded_by_admin" }] } } };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    const { view, outcomes, startErrors } = renderSignIn();
    let started!: Promise<void>;
    act(() => {
      started = view.result.current.startWith((appCompletion) => createMcpModelAccount("notion-app", { kind: "personal", agentIds: ["juno", "penny"] }, appCompletion) as never);
    });
    await waitFor(() => assert.ok(shell.calls.includes("await")));
    assert.equal(posts[0].url, "/mcp/apps/notion-app/accounts");
    assert.equal(posts[0].body.kind, "personal");
    assert.deepEqual(posts[0].body.agentIds, ["juno", "penny"]);
    assert.equal((posts[0].body.appCompletion as { codeChallengeMethod: string }).codeChallengeMethod, "S256");
    assert.deepEqual(shell.calls, ["beginMcp", `openMcp:${LAUNCH_URL}`, "await"]);
    await act(async () => {
      shell.release();
      await started;
    });
    assert.equal(posts[1].url, `/mcp/oauth/attempts/${MCP_ATTEMPT_ID}/complete`);
    assert.deepEqual(outcomes, [{ kind: "connected", connectionId: "acc-mine", result: { given: ["juno"], notGiven: [{ agentId: "penny", reason: "excluded_by_admin" }] } }]);
    assert.deepEqual(startErrors, []);
    assert.equal(vi.mocked(window.open).mock.calls.length, 0, "no popup: the system browser");
  });

  test("the account model's connect dialog in a Raft Desktop that finishes sign-ins keeps its form (no hand-off); an older Desktop hands off", () => {
    useAgentStore.setState({ agents: [{ id: "juno", name: "juno", displayName: "Juno" }] } as never);
    const view: McpModelAccountsView = {
      appId: "notion-app", authMode: "oauth", membersCanConnect: true,
      can: { connectShared: false, connectPersonal: true, manageExclusions: false },
      tools: { known: false }, excludedAgentIds: [], shared: null, personal: [],
      agents: [{ agentId: "juno", excluded: false, uses: { kind: "none", reason: "no_shared_account" }, status: "none" }],
    };
    const open = () => {
      render(<TestIntlProvider><McpModelAccountsSection appId="notion-app" appName="Notion" logoUrl={null} view={view} headerNames={[]} onReload={async () => {}} /></TestIntlProvider>);
      fireEvent.click(screen.getByTestId("mcp-model-connect"));
      return screen.getByTestId("mcp-model-connect-dialog");
    };
    installDesktop({ mcp: true });
    let dialog = open();
    expect(within(dialog).queryByTestId("mcp-model-connect-desktop")).toBeNull();
    expect(within(dialog).getByTestId("mcp-model-connect-submit")).toBeTruthy();
    cleanup();
    installDesktop({ mcp: false });
    dialog = open();
    expect(within(dialog).getByTestId("mcp-model-connect-desktop")).toBeTruthy();
    expect(within(dialog).getByTestId("mcp-model-connect-open-browser")).toBeTruthy();
  });

  test("the waiting banner: the system browser's line (finish there, or Cancel and sign in again) in Desktop, the popup's otherwise", () => {
    const { rerender } = render(
      <TestIntlProvider>
        <McpOAuthWaitingBanner blocked={null} inBrowser onOpenSignInPage={() => {}} onCancel={() => {}} data-testid="waiting" />
      </TestIntlProvider>,
    );
    assert.match(screen.getByTestId("waiting").textContent ?? "", /Finish signing in in your browser\. Didn't come back to Raft\? Cancel, then sign in again\./);
    assert.ok(screen.getByRole("button", { name: "Cancel sign-in" }));
    rerender(
      <TestIntlProvider>
        <McpOAuthWaitingBanner blocked={null} inBrowser={false} onOpenSignInPage={() => {}} onCancel={() => {}} data-testid="waiting" />
      </TestIntlProvider>,
    );
    assert.match(screen.getByTestId("waiting").textContent ?? "", /in the popup/);
  });

  test("with the shell's MCP loopback but the server's flag off: the loopback ends and Open in browser stays", async () => {
    const shell = installDesktop({ mcp: true });
    const posts = mockPost(() => {
      throw Object.assign(new Error("Request failed with status code 409"), {
        response: { status: 409, data: { error: "Desktop sign-in is not available.", code: "managed_mcp_app_completion_unavailable" } },
      });
    });
    const { view, outcomes, startErrors } = renderSignIn();
    await act(async () => { await view.result.current.start({ connectionId: "conn-1" }); });
    assert.equal(posts.length, 1);
    assert.deepEqual(shell.calls, ["beginMcp", "cancel:loopback-1"]);
    assert.equal(view.result.current.blocked?.kind, "desktop");
    assert.equal(view.result.current.waiting, true);
    assert.deepEqual(outcomes, []);
    assert.deepEqual(startErrors, [], "not an error: the hand-off takes over");
  });

  test("with the shell's MCP loopback: a declined sign-in is a failed outcome, and Cancel ends the loopback without completing", async () => {
    const shell = installDesktop({ mcp: true });
    const posts = mockPost(() => ({ attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: LAUNCH_URL }));
    const { view, outcomes } = renderSignIn();

    let started!: Promise<void>;
    act(() => { started = view.result.current.start({ connectionId: "conn-1" }); });
    await waitFor(() => assert.ok(shell.calls.includes("await")));
    await act(async () => {
      shell.fail("oauth_provider_error:denied");
      await started;
    });
    assert.deepEqual(outcomes, [{ kind: "failed" }]);

    act(() => { started = view.result.current.start({ connectionId: "conn-1" }); });
    await waitFor(() => assert.equal(shell.calls.filter((call) => call === "await").length, 2));
    act(() => { view.result.current.cancel(); });
    // Cancel ends the shell's loopback (only that settles the waiting flow).
    await waitFor(() => assert.ok(shell.calls.includes("cancel:loopback-1")), { timeout: 1000 });
    await act(async () => { await started; });
    assert.deepEqual(outcomes, [{ kind: "failed" }], "a cancelled sign-in reports nothing");
    assert.equal(posts.filter((post) => post.url.endsWith("/complete")).length, 0);
    assert.equal(view.result.current.waiting, false);
  });

  test("with the shell's MCP loopback but a launch URL it refuses (another API origin): the loopback ends and Open in browser shows", async () => {
    const shell = installDesktop({ mcp: true, refuseLaunch: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockPost(() => ({ attemptId: MCP_ATTEMPT_ID, connectionId: "conn-1", launchUrl: "https://api.other.example/api/mcp/oauth/launch/x" }));
    const { view, outcomes, startErrors } = renderSignIn();
    await act(async () => { await view.result.current.start({ connectionId: "conn-1" }); });
    assert.ok(shell.calls.includes("cancel:loopback-1"));
    assert.equal(view.result.current.blocked?.kind, "desktop");
    assert.deepEqual(outcomes, []);
    assert.deepEqual(startErrors, []);
  });

  test("an older Desktop (no MCP loopback): nothing is started and Open in browser shows", async () => {
    const shell = installDesktop({ mcp: false });
    const posts = mockPost(() => { throw new Error("never"); });
    const { view } = renderSignIn();
    await act(async () => { await view.result.current.start({ connectionId: "conn-1" }); });
    assert.deepEqual(posts, []);
    assert.deepEqual(shell.calls, []);
    assert.equal(view.result.current.blocked?.kind, "desktop");
    assert.equal(view.result.current.inBrowser, false, "Open in browser's hand-off, not the in-browser wait");
  });
});

// ── The account model (#wg-apps-ux:#61, spec "MCP 账号结构" §1–4, §7): App detail › 账号 for an admin, a member
// and an Agent's owner, every button from the server's own flags; a give's outcome from the write's answer alone;
// an App with no sign-in; an Agent's 应用 display only; a chat card's older picker and a retired older write. ──
describe("the account model (Server flag mcp_account_model)", () => {
  const BOB_USER = "u-bob";
  const IRIS = "a1a1a1a1-0000-4000-8000-000000000007";
  const model = (overrides: Partial<McpModelAccountsView> = {}): McpModelAccountsView => ({
    appId: APP_ID,
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: true, connectPersonal: true, manageExclusions: true },
    tools: { known: true, items: [], source: "app" },
    excludedAgentIds: [SCOUT],
    shared: { accountId: TEAM_ID, status: "ready", label: "team@acme.com", signedInBy: { userId: ADMIN_USER, displayName: "Ada" }, canSignIn: true, canRemove: true },
    personal: [{
      accountId: BOB_ID, isMine: false, owner: { userId: BOB_USER, displayName: "Bob" }, label: "bob@acme.com", status: "ready",
      // An admin can't remove someone else's account (the server's 403): only take an Agent off it, or exclude it.
      agents: [{ agentId: JUNO, canTakeBack: true, status: "active" }], canEdit: false, canSignIn: false, canRemove: false,
    }],
    agents: [
      { agentId: ATLAS, excluded: false, uses: { kind: "shared" }, status: "ready" },
      { agentId: SCOUT, excluded: true, uses: { kind: "none", reason: "excluded" }, status: "none" },
      { agentId: JUNO, excluded: false, uses: { kind: "personal", accountId: BOB_ID, ownerUserId: BOB_USER, ownerDisplayName: "Bob" }, status: "ready" },
      { agentId: PENNY, excluded: false, uses: { kind: "shared" }, status: "ready" },
    ],
    ...overrides,
  });
  /**
   * A member who owns Juno and Penny, with their own account given to Atlas. The shared account's label is sent to
   * everyone (PR C: the shared identity is visible to all); Bob's personal one's only to Bob and managers.
   */
  const memberModel = (overrides: Partial<McpModelAccountsView> = {}): McpModelAccountsView => model({
    can: { connectShared: false, connectPersonal: true, manageExclusions: false },
    shared: { accountId: TEAM_ID, status: "ready", label: "team@acme.com", signedInBy: { userId: ADMIN_USER, displayName: "Ada" }, canSignIn: false, canRemove: false },
    personal: [
      { accountId: BOB_ID, isMine: false, owner: { userId: BOB_USER, displayName: "Bob" }, label: null, status: "ready", agents: [{ agentId: JUNO, canTakeBack: true, status: "active" }], canEdit: false, canSignIn: false, canRemove: false },
      { accountId: MINE_ID, isMine: true, owner: { userId: ADMIN_USER, displayName: "Me" }, label: "me@acme.com", status: "ready", agents: [{ agentId: ATLAS, canTakeBack: false, status: "active" }], canEdit: true, canSignIn: true, canRemove: true },
    ],
    ...overrides,
  });
  const reload = vi.fn(async () => {});
  const renderModel = (view: McpModelAccountsView, headerNames: readonly string[] = []) => render(
    <TestIntlProvider>
      <McpModelAccountsSection appId={APP_ID} appName="Notion" logoUrl={null} view={view} headerNames={headerNames} onReload={reload} />
    </TestIntlProvider>,
  );
  /** The section's buttons, by test id, in order. */
  const buttons = () => within(screen.getByTestId("mcp-model-accounts")).queryAllByRole("button").map((button) => button.getAttribute("data-testid") ?? button.textContent);

  beforeEach(() => {
    const current = { id: "server-1", slug: "launch", role: "member" };
    useServerStore.setState({ servers: [current], current } as never);
    setServerFeatureFlagForTests("server-1", MCP_ACCOUNT_MODEL_FLAG_KEY, true);
    useAgentStore.setState({ agents: [
      { id: ATLAS, name: "atlas", displayName: "Atlas" },
      { id: SCOUT, name: "scout", displayName: "Scout" },
      { id: JUNO, name: "juno", displayName: "Juno" },
      { id: PENNY, name: "penny", displayName: "Penny" },
      { id: REX, name: "rex", displayName: "Rex" },
      { id: MIRA, name: "mira", displayName: "Mira" },
      { id: IRIS, name: "iris", displayName: "Iris" },
    ] } as never);
  });
  afterEach(() => resetServerFeatureFlagsForTests());

  test("an admin (can.* on; Bob's account canRemove off): the shared account's 选择 Agent and its menu, no 移除 on Bob's, 「不用这个账号」 for Juno, 连接账号, and the members switch", () => {
    renderModel(model());
    // 选择 Agent says what it changes; its name says for which App and account.
    const choose = screen.getByTestId("mcp-model-shared-edit");
    expect(choose.textContent).toBe("Choose agents");
    expect(choose.getAttribute("aria-label")).toBe("Choose agents for Notion's shared account");
    // An Agent under someone's account shows its face, as every list of Agents does.
    expect(within(screen.getByTestId("mcp-model-given-agent")).getByText("Juno")).toBeTruthy();
    expect(screen.getByTestId("mcp-model-given-agent").querySelector("[data-avatar-context='list-row']")).toBeTruthy();
    // The boxed list's hairlines run edge to edge (the group sets raft-ui's --list-row-rule-start, as AdminsSection does).
    expect(screen.getByTestId("mcp-model-accounts-group").className).toContain("[--list-row-rule-start:0px]");
    expect(screen.getByTestId("mcp-model-shared-reach").textContent).toBe("All agents except Scout");
    expect(screen.getByTestId("mcp-model-shared-label").textContent).toBe("team@acme.com");
    expect(screen.getByTestId("mcp-model-personal-agents").textContent).toBe("Given to Juno");
    expect(buttons()).toEqual([
      "mcp-model-shared-edit", "mcp-model-shared-edit-more",
      `mcp-model-take-back-${JUNO}`,
      "mcp-model-connect",
    ]);
    expect(screen.getByTestId("mcp-model-members-can-connect")).toBeTruthy();
    expect(screen.getByText("When off, members can't connect their own account; accounts already in use keep working. Excluded agents also can no longer use this App through a member's account.")).toBeTruthy();
  });

  test("a member (no can.* but connectPersonal, no account flags): the shared account's label, no button on it or Bob's, no switch; 选择 Agent on their own row and nothing in the footer", () => {
    renderModel(memberModel({ personal: [{ ...memberModel().personal[0]!, agents: [{ agentId: JUNO, canTakeBack: false, status: "active" }] }, memberModel().personal[1]!] }));
    // The shared identity is visible to everyone, as the server sends it.
    expect(screen.getByTestId("mcp-model-shared-label").textContent).toBe("team@acme.com");
    // Their own row has 选择 Agent; the footer doesn't say it again, and they have nothing else to connect.
    expect(buttons()).toEqual([`mcp-model-personal-edit-${MINE_ID}`, `mcp-model-personal-edit-${MINE_ID}-more`]);
    expect(screen.queryByTestId("mcp-model-connect")).toBeNull();
    const choose = screen.getByTestId(`mcp-model-personal-edit-${MINE_ID}`);
    expect(choose.textContent).toBe("Choose agents");
    expect(choose.getAttribute("aria-label")).toBe("Choose agents for my Notion account");
    expect(screen.queryByTestId("mcp-model-members-can-connect")).toBeNull();
    // Their own account first, titled 我的账号; Bob's after it, his label not sent so not shown.
    const rows = screen.getAllByTestId("mcp-model-personal-row");
    expect(rows.map((row) => row.getAttribute("data-account-id"))).toEqual([MINE_ID, BOB_ID]);
    expect(within(rows[0]!).getByText("My account")).toBeTruthy();
    expect(within(rows[1]!).getByText("Bob's account")).toBeTruthy();
    expect(within(rows[1]!).queryByTestId("mcp-model-personal-label")).toBeNull();
  });

  test("Juno's owner (canTakeBack on Bob's row): 「不用这个账号」 says Bob will be told and where Juno goes, then takes it off", async () => {
    fixture.delete.mockResolvedValue({ data: {} });
    renderModel(memberModel());
    expect(buttons()).toContain(`mcp-model-take-back-${JUNO}`);
    fireEvent.click(screen.getByTestId(`mcp-model-take-back-${JUNO}`));
    const dialog = await screen.findByRole("dialog", { name: "Stop Juno using Bob's account?" });
    expect(within(dialog).getByText("Bob will be told. Juno will use the shared account.")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("mcp-model-take-back-confirm"));
    await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/accounts/${BOB_ID}/agents/${JUNO}`));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  test("an Agent cut off by the members switch says so on the account's row", () => {
    renderModel(model({ personal: [{ ...model().personal[0]!, agents: [{ agentId: SCOUT, canTakeBack: false, status: "disabled_by_admin" }] }] }));
    const given = screen.getByTestId("mcp-model-given-agent");
    expect(given.getAttribute("data-agent-id")).toBe(SCOUT);
    expect(within(given).getByTestId("mcp-model-disabled-by-admin").textContent).toBe("Excluded, can't use this account");
  });

  test("each Agent that can't use a personal account says why (admin, creator, a status this build doesn't know); an active one says nothing", () => {
    renderModel(model({ personal: [{ ...model().personal[0]!, agents: [
      { agentId: SCOUT, canTakeBack: false, status: "disabled_by_admin" },
      { agentId: JUNO, canTakeBack: false, status: "disabled_by_creator" },
      { agentId: PENNY, canTakeBack: false, status: "some_future_value" },
      { agentId: ATLAS, canTakeBack: false, status: "active" },
    ] }] }));
    const lines = new Map(screen.getAllByTestId("mcp-model-given-agent").map((row) => {
      const line = row.querySelector('[data-testid="mcp-model-disabled-by-admin"], [data-testid="mcp-model-given-agent-blocked"]');
      return [row.getAttribute("data-agent-id"), line ? { state: line.getAttribute("data-state"), testId: line.getAttribute("data-testid"), text: line.textContent } : null];
    }));
    expect(Object.fromEntries(lines)).toEqual({
      [SCOUT]: { state: "admin", testId: "mcp-model-disabled-by-admin", text: "Excluded, can't use this account" },
      [JUNO]: { state: "creator", testId: "mcp-model-given-agent-blocked", text: "Its creator turned this App off, can't use this account" },
      [PENNY]: { state: "other", testId: "mcp-model-given-agent-blocked", text: "Can't use this account" },
    });
  });

  test("giving my account asks nobody (no approval marking) and says what the write did: each notGiven reason in its own words, an unknown one generally", async () => {
    fixture.put.mockResolvedValue({ data: {
      given: [ATLAS],
      notGiven: [
        { agentId: JUNO, reason: "uses_another_personal_account" },
        { agentId: PENNY, reason: "app_off_for_agent" },
        { agentId: SCOUT, reason: "excluded_by_admin" },
        { agentId: REX, reason: "not_found" },
        { agentId: MIRA, reason: "unavailable" },
        { agentId: IRIS, reason: "a_reason_from_next_year" },
      ],
      removed: [],
    } });
    renderModel(memberModel());
    fireEvent.click(screen.getByTestId(`mcp-model-personal-edit-${MINE_ID}`));
    const dialog = await screen.findByTestId("mcp-model-give-dialog");
    expect(within(dialog).queryByText(/approv|同意/u)).toBeNull();
    for (const name of ["Juno", "Penny"]) fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(name, "u") }));
    fireEvent.click(within(dialog).getByTestId("mcp-model-give-dialog-save"));
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${MINE_ID}/agents`, { agentIds: [ATLAS, JUNO, PENNY] }));
    const lines = (await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent);
    expect(lines).toEqual([
      "Given to Atlas.",
      "Juno already uses another member’s own account. To give it yours, that member, an admin or Juno’s creator takes it back first.",
      "Penny doesn’t have this App turned on.",
      "An admin excluded Scout from this App.",
      "Rex wasn't found.",
      "Your account can't be given to Mira right now.",
      "Your account wasn’t given to Iris.",
    ]);
    expect(screen.getByTestId("mcp-model-outcome").textContent).not.toContain("a_reason_from_next_year");
  });

  test("a sign-in that gave my account: the outcome is the attempt's `result` after it returns, never what was ticked", async () => {
    const popup = { opener: {}, location: { href: "" }, closed: false, close: vi.fn() };
    vi.mocked(window.open).mockReturnValue(popup as never);
    const authorizationUrl = "https://idp.example.test/authorize?state=s9";
    fixture.post.mockResolvedValue({ data: { attemptId: "attempt-9", authorizationUrl, connectionId: MINE_ID, accountId: MINE_ID } });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === "/mcp/oauth/attempts/attempt-9") {
        return { data: { attemptId: "attempt-9", status: "connected", connectionId: MINE_ID, result: { given: [JUNO], notGiven: [{ agentId: PENNY, reason: "app_off_for_agent" }] } } };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    // A member with no account of their own yet: 连接账号 opens the dialog on 我的账号 (the only kind they may connect).
    renderModel(memberModel({ personal: [memberModel().personal[0]!] }));
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    for (const name of ["Juno", "Penny"]) fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(name, "u") }));
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/accounts`, { kind: "personal", agentIds: [JUNO, PENNY] }, { withCredentials: true }));
    await waitFor(() => expect(popup.location.href).toBe(authorizationUrl));
    await act(async () => {
      const channel = new BroadcastChannel("raft-managed-mcp-oauth-result");
      channel.postMessage({ type: "raft-managed-mcp-oauth-result", attemptId: "attempt-9" });
      channel.close();
    });
    const lines = (await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent);
    expect(lines).toEqual(["Given to Juno.", "Penny doesn’t have this App turned on."]);
    expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
    expect(reload).toHaveBeenCalled();
  });

  test("a sign-in whose attempt has no result (a shared account): only that it connected", async () => {
    const popup = { opener: {}, location: { href: "" }, closed: false, close: vi.fn() };
    vi.mocked(window.open).mockReturnValue(popup as never);
    fixture.post.mockResolvedValue({ data: { attemptId: "attempt-10", authorizationUrl: "https://idp.example.test/authorize?state=s10", connectionId: TEAM_ID, accountId: TEAM_ID } });
    fixture.get.mockResolvedValue({ data: { attemptId: "attempt-10", status: "connected", connectionId: TEAM_ID } });
    renderModel(model({ shared: null }));
    fireEvent.click(screen.getByTestId("mcp-model-shared-connect"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/accounts`, { kind: "shared" }, { withCredentials: true }));
    await act(async () => {
      const channel = new BroadcastChannel("raft-managed-mcp-oauth-result");
      channel.postMessage({ type: "raft-managed-mcp-oauth-result", attemptId: "attempt-10" });
      channel.close();
    });
    expect((await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent)).toEqual(["Connected."]);
  });

  test("two admins connect the shared account at once: the later one's 409 re-reads the accounts and says someone else just set it up", async () => {
    fixture.post.mockRejectedValue({ response: { status: 409, data: { code: "managed_mcp_shared_account_exists", error: "taken" } } });
    renderModel(model({ authMode: "headers", shared: null, personal: [] }), ["Authorization"]);
    reload.mockClear();
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    fireEvent.change(within(dialog).getByLabelText(/Authorization/u), { target: { value: "secret-key" } });
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    await waitFor(() => expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull());
    expect(screen.getByTestId("mcp-model-outcome-line").textContent).toBe("Someone else just set up the shared account. The accounts are up to date now.");
    expect(reload).toHaveBeenCalled();
  });

  test("an API-key App's shared account: 替换共享账号 only where can.connectShared says so; a new key answers 200 and says connected", async () => {
    fixture.post.mockResolvedValue({ status: 200, data: { accountId: TEAM_ID } });
    const keyed = model({ authMode: "headers", personal: [], shared: { accountId: TEAM_ID, status: "ready", label: "API key", signedInBy: null, canSignIn: false, canRemove: true } });
    renderModel(keyed, ["Authorization"]);
    // No label for a key; 改, then ⋯ with 替换共享账号 and 移除.
    expect(screen.queryByTestId("mcp-model-shared-label")).toBeNull();
    fireEvent.click(screen.getByTestId("mcp-model-shared-edit-more"));
    fireEvent.click(await screen.findByTestId("mcp-model-shared-replace"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    fireEvent.change(within(dialog).getByLabelText(/Authorization/u), { target: { value: "new-key" } });
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    // The new key is for this account (round 2: an App may have several shared accounts).
    await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/accounts`, { kind: "shared", headers: { Authorization: "new-key" }, accountId: TEAM_ID }, { withCredentials: true }));
    expect((await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent)).toEqual(["Connected."]);
    cleanup();
    // A member (can.connectShared off): no replace.
    renderModel({ ...keyed, can: { connectShared: false, connectPersonal: false, manageExclusions: false }, shared: { ...keyed.shared!, canRemove: false } });
    expect(screen.queryByTestId("mcp-model-shared-replace")).toBeNull();
    expect(buttons()).toEqual([]);
  });

  // Round 2 (#wg-apps-ux:#64): several shared accounts per App, the default and ones named for some Agents.
  const LAB_ID = "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3";
  const sharedAccount = (overrides: Partial<McpModelSharedAccount> = {}): McpModelSharedAccount => ({
    accountId: TEAM_ID, isDefault: true, status: "ready", label: null, signedInBy: { userId: ADMIN_USER, displayName: "Ada" }, createdAt: "2026-11-01T00:00:00.000Z",
    canSignIn: true, canRemove: true, agents: [], hiddenAgentCount: 0, canEditAgents: false, canMakeDefault: false, removalLeavesWithoutAccount: [], ...overrides,
  });
  const TEAM_SHARED = sharedAccount({ label: "team@acme.com" });
  const OPS_SHARED = sharedAccount({
    accountId: OPS_ID, isDefault: false, label: "ops@acme.com", createdAt: "2026-11-20T00:00:00.000Z", canEditAgents: true, canMakeDefault: true,
    agents: [{ agentId: REX, canTakeOff: true, status: "active" }, { agentId: IRIS, canTakeOff: true, status: "uses_personal" }],
  });
  const LAB_SHARED = sharedAccount({
    accountId: LAB_ID, isDefault: false, label: "lab@acme.com", status: "needs_sign_in", createdAt: "2026-11-28T00:00:00.000Z", canEditAgents: true, canMakeDefault: true,
    agents: [{ agentId: ATLAS, canTakeOff: true, status: "active" }], hiddenAgentCount: 2,
  });
  const ADMIN_CAN = { connectShared: true, connectPersonal: true, manageExclusions: true, addShared: true };
  // Rex and Iris are named on ops; the App's Agents list every Agent the viewer can see, them too.
  const MULTI_AGENTS: McpModelAccountsView["agents"] = [
    ...model().agents,
    { agentId: REX, excluded: false, uses: { kind: "shared", accountId: OPS_ID, isDefault: false }, status: "ready" },
    { agentId: IRIS, excluded: false, uses: { kind: "personal", accountId: BOB_ID, ownerUserId: BOB_USER, ownerDisplayName: "Bob" }, status: "ready" },
  ];
  const multi = (overrides: Partial<McpModelAccountsView> = {}) => model({ can: ADMIN_CAN, shared: TEAM_SHARED, sharedAccounts: [LAB_SHARED, TEAM_SHARED, OPS_SHARED], agents: MULTI_AGENTS, ...overrides });
  const noImpact = { changedAccount: 0, changedAccountAgentIds: [], lostAccess: 0, lostAccessAgentIds: [] };
  const impactLines = () => screen.queryAllByTestId("mcp-model-impact-line").map((line) => line.textContent);

  test("several shared accounts: the default first with 「默认」, then the named ones oldest first, each saying whom it is for and its own actions", () => {
    renderModel(multi());
    const rows = screen.getAllByTestId("mcp-model-shared-row");
    expect(rows.map((row) => row.getAttribute("data-account-id"))).toEqual([TEAM_ID, OPS_ID, LAB_ID]);
    expect(within(rows[0]!).getByTestId("mcp-model-shared-default").textContent).toBe("Default");
    expect(within(rows[1]!).queryByTestId("mcp-model-shared-default")).toBeNull();
    expect(rows.map((row) => within(row).getByTestId("mcp-model-shared-reach").textContent)).toEqual([
      "All agents except Scout",
      "Only for Rex and Iris",
      "Only for Atlas, and 2 more you can't see · Sign-in expired",
    ]);
    expect(rows.map((row) => within(row).getByTestId("mcp-model-shared-label").textContent)).toEqual(["team@acme.com", "ops@acme.com", "lab@acme.com"]);
    // Iris is named on ops but someone's own account wins: said under its name. Rex uses it: nothing to say.
    const named = screen.getAllByTestId("mcp-model-given-agent").filter((row) => row.querySelector("[data-testid='mcp-model-named-agent-blocked']"));
    expect(named.map((row) => [row.getAttribute("data-agent-id"), row.querySelector("[data-testid='mcp-model-named-agent-blocked']")?.textContent])).toEqual([[IRIS, "Uses its own account"]]);
    // That is as designed, not a problem: the line's own muted ink, not warning.
    expect(named[0]!.querySelector("[data-testid='mcp-model-named-agent-blocked']")!.className).not.toContain("warning");
    // A named account's 选择 Agent, then ⋯; one whose sign-in ran out puts 重新登录 first. No helper: there is a default.
    expect(buttons()).toEqual(expect.arrayContaining([
      "mcp-model-shared-edit", "mcp-model-shared-edit-more",
      `mcp-model-shared-edit-${OPS_ID}`, `mcp-model-shared-edit-${OPS_ID}-more`,
      `mcp-model-shared-sign-in-${LAB_ID}`, `mcp-model-shared-sign-in-${LAB_ID}-more`,
    ]));
    expect(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}`).getAttribute("aria-label")).toBe("Choose agents for Notion's shared account ops@acme.com");
    expect(screen.queryByTestId("mcp-model-no-default")).toBeNull();
    expect(screen.queryByTestId("mcp-model-shared-none")).toBeNull();
  });

  test("two shared accounts with the same label: each row is named by its own description, in its ⋯ and its 选择 Agent", () => {
    renderModel(multi({ sharedAccounts: [LAB_SHARED, TEAM_SHARED, { ...OPS_SHARED, label: "lab@acme.com" }] }));
    // The default's label is its own: as before.
    expect(screen.getByTestId("mcp-model-shared-edit-more").getAttribute("aria-label")).toBe("More for team@acme.com");
    expect(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}`).getAttribute("aria-label")).toBe("Choose agents for Notion's “Shared account (only for Rex and Iris)”");
    expect(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`).getAttribute("aria-label")).toBe("More for Shared account (only for Rex and Iris)");
    expect(screen.getByTestId(`mcp-model-shared-sign-in-${LAB_ID}-more`).getAttribute("aria-label")).toBe("More for Shared account (only for Atlas, and 2 more you can't see)");
  });

  test("named accounts and no default: one line above the rows says what that means; only who can fix it is told where", () => {
    renderModel(multi({ shared: null, sharedAccounts: [OPS_SHARED] }));
    expect(screen.getByTestId("mcp-model-no-default").textContent).toBe("No default shared account: new agents and agents not named on one can't use Notion. Choose Make default in a shared account's ⋯ menu.");
    expect(screen.queryByTestId("mcp-model-shared-none")).toBeNull();
    cleanup();
    renderModel(memberModel({ shared: null, sharedAccounts: [{ ...OPS_SHARED, canEditAgents: false, canMakeDefault: false, canSignIn: false, canRemove: false }] }));
    expect(screen.getByTestId("mcp-model-no-default").textContent).toBe("No default shared account: new agents and agents not named on one can't use Notion.");
  });

  test("设为默认 asks the server first (dryRun=1) and confirms with the impact in sentences; the real write after confirm, then the notice says what happened", async () => {
    const answer = (dryRun: boolean) => ({ data: {
      accountId: OPS_ID, dryRun, previousDefaultAccountId: TEAM_ID, excludedNamedDropped: { count: 1, agentIds: [SCOUT] },
      impact: { changedAccount: 3, changedAccountAgentIds: [ATLAS, PENNY], lostAccess: 1, lostAccessAgentIds: [SCOUT] },
    } });
    fixture.put.mockImplementation(async (url: string) => answer(url.endsWith("?dryRun=1")));
    renderModel(multi());
    reload.mockClear();
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-make-default-${OPS_ID}`));
    const dialog = await screen.findByRole("dialog", { name: "Make “ops@acme.com” the default?" });
    await waitFor(() => expect(impactLines()).toEqual([
      "3 agents will switch to this account: Atlas and Penny, and 1 more you can't see.",
      "Scout won't be able to use Notion: it's excluded from the default account and was named on this account before.",
    ]));
    // An Agent would lose the App: the warning button.
    expect(within(dialog).getByTestId("mcp-model-make-default-confirm").className).toContain("warning");
    expect(fixture.put).toHaveBeenCalledTimes(1);
    expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}/default?dryRun=1`, {});
    fireEvent.click(within(dialog).getByTestId("mcp-model-make-default-confirm"));
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}/default`, {}));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getAllByTestId("mcp-model-outcome-line").map((line) => line.textContent)).toEqual([
      "It's the default shared account now.",
      "3 agents switched to another account.",
      "1 agent can't use Notion now.",
    ]);
    expect(reload).toHaveBeenCalled();
    cleanup();

    // Nothing would change for any Agent: the plain question, no lists.
    fixture.put.mockResolvedValue({ data: { accountId: OPS_ID, dryRun: true, previousDefaultAccountId: TEAM_ID, impact: noImpact } });
    renderModel(multi());
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-make-default-${OPS_ID}`));
    const plain = await screen.findByRole("dialog", { name: "Make “ops@acme.com” the default?" });
    await waitFor(() => expect((within(plain).getByTestId("mcp-model-make-default-confirm") as HTMLButtonElement).disabled).toBe(false));
    expect(impactLines()).toEqual([]);
    // No Agent loses the App: the normal primary button.
    expect(within(plain).getByTestId("mcp-model-make-default-confirm").className).not.toContain("warning");
    cleanup();

    // A slow dry run: nothing for the first second, then 「加载中…」 (raft-design Feedback).
    fixture.put.mockImplementation(() => new Promise(() => {}));
    renderModel(multi());
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-make-default-${OPS_ID}`));
    const waiting = await screen.findByRole("dialog");
    expect(within(waiting).queryByText("Loading…")).toBeNull();
    expect(await within(waiting).findByText("Loading…", undefined, { timeout: 2000 })).toBeTruthy();
  });

  test("移除 a shared account: its dry run says who goes where; a dry run that fails stays in the dialog, one someone else got to first closes it", async () => {
    fixture.delete.mockImplementation(async (url: string) => ({ data: {
      accountId: OPS_ID, dryRun: url.endsWith("?dryRun=1"), impact: { changedAccount: 1, changedAccountAgentIds: [REX], lostAccess: 0, lostAccessAgentIds: [] },
    } }));
    renderModel(multi());
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-remove-${OPS_ID}`));
    const dialog = await screen.findByRole("dialog", { name: "Remove “ops@acme.com”?" });
    await waitFor(() => expect(impactLines()).toEqual(["1 agent will switch to the default account: Rex."]));
    expect(fixture.delete).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}?dryRun=1`);
    fireEvent.click(within(dialog).getByTestId("mcp-model-remove-confirm"));
    await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}`));
    expect((await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent)).toEqual(["Shared account removed.", "1 agent switched to another account."]);
    cleanup();

    // The default, with named ones left: the App has no default afterwards; the answer's list names who loses it.
    fixture.delete.mockResolvedValue({ data: { accountId: TEAM_ID, dryRun: true, impact: { ...noImpact, lostAccess: 2 } } });
    renderModel(multi({ shared: { ...TEAM_SHARED, removalLeavesWithoutAccount: [JUNO] }, sharedAccounts: [{ ...TEAM_SHARED, removalLeavesWithoutAccount: [JUNO] }, OPS_SHARED] }));
    fireEvent.click(screen.getByTestId("mcp-model-shared-edit-more"));
    fireEvent.click(await screen.findByTestId("mcp-model-shared-remove"));
    await waitFor(() => expect(impactLines()).toEqual([
      "Once it's removed, Notion has no default account, and 2 agents can't use it until an admin makes another shared account the default: Juno, and 1 more you can't see.",
    ]));
    cleanup();

    fixture.delete.mockRejectedValue({ response: { status: 500, data: { error: "pq: deadlock detected" } } });
    renderModel(multi());
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-remove-${OPS_ID}`));
    const failed = await screen.findByRole("dialog");
    expect((await within(failed).findByTestId("mcp-model-shared-change-failed")).textContent).not.toContain("deadlock");
    expect((within(failed).getByTestId("mcp-model-remove-confirm") as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    fixture.delete.mockRejectedValue({ response: { status: 404, data: { code: "managed_mcp_account_not_found", error: "managed_mcp_account_not_found" } } });
    renderModel(multi());
    reload.mockClear();
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-shared-remove-${OPS_ID}`));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("mcp-model-outcome-line").textContent).toBe("The list was updated: someone just changed it.");
    expect(reload).toHaveBeenCalled();
  });

  test("a named account's 选择 Agent saves the full list (PUT /accounts/:id/agents) and says what the server didn't name, uses_another_shared_account in its own words", async () => {
    fixture.put.mockResolvedValue({ data: { given: [ATLAS], notGiven: [{ agentId: JUNO, reason: "uses_another_shared_account" }], removed: [] } });
    renderModel(multi());
    fireEvent.click(screen.getByTestId(`mcp-model-shared-edit-${OPS_ID}`));
    const dialog = await screen.findByTestId("mcp-model-named-dialog");
    expect(within(dialog).getByText("Only the agents you choose use it. New agents don't.")).toBeTruthy();
    expect((within(dialog).getByRole("checkbox", { name: /Rex/u }) as HTMLInputElement).getAttribute("aria-checked") ?? "").not.toBe("false");
    for (const name of ["Atlas", "Juno"]) fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(name, "u") }));
    fireEvent.click(within(dialog).getByTestId("mcp-model-named-dialog-save"));
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}/agents`, { agentIds: [REX, IRIS, ATLAS, JUNO] }));
    expect((await screen.findAllByTestId("mcp-model-outcome-line")).map((line) => line.textContent)).toEqual([
      "Given to Atlas.",
      "Juno already uses another shared account.",
    ]);
  });

  test("再加一个共享账号: once there is a shared account and can.addShared, 连接账号 adds another (add: true), then its 选择 Agent opens at once", async () => {
    fixture.post.mockResolvedValue({ status: 201, data: { accountId: LAB_ID } });
    const keyedTeam = { ...TEAM_SHARED, label: null };
    renderModel(model({ authMode: "headers", can: ADMIN_CAN, personal: [], shared: keyedTeam, sharedAccounts: [keyedTeam], agents: MULTI_AGENTS }), ["Authorization"]);
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByRole("dialog", { name: "Add another shared account" });
    expect(within(dialog).getByTestId("mcp-model-connect-add-shared").textContent).toBe("Choose which agents use it once it's added.");
    fireEvent.change(within(dialog).getByLabelText(/Authorization/u), { target: { value: "lab-key" } });
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/accounts`, { kind: "shared", headers: { Authorization: "lab-key" }, add: true }, { withCredentials: true }));
    const named = await screen.findByTestId("mcp-model-named-dialog");
    expect(within(named).getAllByRole("checkbox").filter((box) => box.getAttribute("aria-checked") === "true")).toEqual([]);
    fixture.put.mockResolvedValue({ data: { given: [REX], notGiven: [], removed: [] } });
    fireEvent.click(within(named).getByRole("checkbox", { name: /Rex/u }));
    fireEvent.click(within(named).getByTestId("mcp-model-named-dialog-save"));
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${LAB_ID}/agents`, { agentIds: [REX] }));
  });

  test("再加一个共享账号 with OAuth: the new account signs in, then its 选择 Agent opens for the account the sign-in made", async () => {
    const popup = { opener: {}, location: { href: "" }, closed: false, close: vi.fn() };
    vi.mocked(window.open).mockReturnValue(popup as never);
    fixture.post.mockResolvedValue({ data: { attemptId: "attempt-lab", authorizationUrl: "https://idp.example.test/authorize?state=lab", connectionId: LAB_ID, accountId: LAB_ID } });
    fixture.get.mockResolvedValue({ data: { attemptId: "attempt-lab", status: "connected", connectionId: LAB_ID } });
    // The viewer already has their own account: the only thing left to connect is another shared one.
    renderModel(multi({ sharedAccounts: [TEAM_SHARED], personal: [{ ...memberModel().personal[1]! }] }));
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByRole("dialog", { name: "Add another shared account" });
    fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
    await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/accounts`, { kind: "shared", add: true }, { withCredentials: true }));
    await act(async () => {
      const channel = new BroadcastChannel("raft-managed-mcp-oauth-result");
      channel.postMessage({ type: "raft-managed-mcp-oauth-result", attemptId: "attempt-lab" });
      channel.close();
    });
    expect(await screen.findByTestId("mcp-model-named-dialog")).toBeTruthy();
    expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
  });

  test("an Agent's creator who can't edit a named list takes their Agent off it (canTakeOff), saying where it goes next", async () => {
    fixture.delete.mockResolvedValue({ data: {} });
    const asCreator = { ...OPS_SHARED, canEditAgents: false, canMakeDefault: false, canSignIn: false, canRemove: false, agents: [{ agentId: REX, canTakeOff: true, status: "active" as const }, { agentId: IRIS, canTakeOff: false, status: "active" as const }] };
    const memberTeam = { ...TEAM_SHARED, canSignIn: false, canRemove: false };
    renderModel(memberModel({ shared: memberTeam, sharedAccounts: [memberTeam, asCreator], agents: MULTI_AGENTS }));
    expect(screen.queryByTestId(`mcp-model-take-back-${IRIS}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`mcp-model-take-back-${REX}`));
    const dialog = await screen.findByRole("dialog", { name: "Stop Rex using this shared account?" });
    expect(within(dialog).getByText("Rex will use the shared account.")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("mcp-model-take-off-confirm"));
    await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/accounts/${OPS_ID}/agents/${REX}`));
  });

  test("an Agent's 应用 says which shared account: a named one 「点名给它的」 pointing at its row; creatorOff reads as turned off; an admin's exclusion with a named account in use is no error", async () => {
    const LINEAR = TEAM_ID;
    const SENTRY = OPS_ID;
    const notion = { id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null, agentConnection: { mode: "default", status: "ready", connectionName: "Team", grant: "automatic" } };
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [notion], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        return { data: [
          { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "shared", accountId: LAB_ID, isDefault: false }, status: "ready", excluded: true, setBy: "admin", adminExcluded: true, creatorOff: false },
          { appId: LINEAR, app: app(LINEAR, "Linear"), uses: { kind: "shared", accountId: TEAM_ID, isDefault: true }, status: "ready", excluded: false, setBy: null, adminExcluded: false, creatorOff: false },
          { appId: SENTRY, app: app(SENTRY, "Sentry"), uses: { kind: "none", reason: "excluded" }, status: "none", excluded: true, setBy: "admin", adminExcluded: true, creatorOff: true },
        ] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess /></MemoryRouter></TestIntlProvider>);
    await screen.findByTestId(`mcp-model-agent-app-${APP_ID}`);
    const lineOf = (appId: string) => within(screen.getByTestId(`mcp-model-agent-app-${appId}`)).queryByTestId("mcp-model-agent-app-line")?.textContent ?? null;
    expect(lineOf(APP_ID)).toBe("On a shared account named for it");
    expect(screen.getByTestId(`mcp-model-agent-app-${APP_ID}`).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${APP_ID}&mcp_account=${LAB_ID}`);
    expect(lineOf(LINEAR)).toBe("On the shared account");
    expect(screen.getByTestId(`mcp-model-agent-app-${LINEAR}`).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${LINEAR}&mcp_account=shared`);
    expect(lineOf(SENTRY)).toBe("Turned off");
  });

  test("成员可以连接自己的账号 saves through PUT /mcp/apps/:id/members-can-connect {enabled}, then re-reads the accounts", async () => {
    fixture.put.mockResolvedValue({ data: {} });
    renderModel(model());
    reload.mockClear();
    fireEvent.click(screen.getByTestId("mcp-model-members-can-connect-switch"));
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/members-can-connect`, { enabled: false }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  test("an owner with no live name (left the server) reads as a former member, not a crash", () => {
    renderModel(model({ personal: [{ ...model().personal[0]!, owner: { userId: BOB_USER, displayName: null } }] }));
    expect(within(screen.getByTestId("mcp-model-personal-row")).getByText("Former member's account")).toBeTruthy();
  });

  test("an App with no sign-in has 「Agent」: everyone but the excluded, 选择 Agent for an admin, no accounts and no switch", () => {
    renderModel(model({ authMode: "none", shared: null, personal: [] }));
    expect(screen.getByRole("heading", { name: "Agents" })).toBeTruthy();
    expect(screen.getByTestId("mcp-model-no-sign-in-row").textContent).toContain("All agents except Scout");
    expect(buttons()).toEqual(["mcp-model-no-sign-in-edit"]);
    expect(screen.getByTestId("mcp-model-no-sign-in-edit").textContent).toBe("Choose agents");
    expect(screen.getByTestId("mcp-model-no-sign-in-edit").getAttribute("aria-label")).toBe("Choose agents that can use Notion");
    expect(screen.queryByTestId("mcp-model-members-can-connect")).toBeNull();
    cleanup();
    renderModel(model({ authMode: "none", shared: null, personal: [], can: { connectShared: false, connectPersonal: false, manageExclusions: false } }));
    expect(buttons()).toEqual([]);
  });

  test("an Agent's 应用 lists every MCP App with the account it uses, display only, names from the answer's own `app`: no Change account, no Revoke, no MCP App to grant", async () => {
    const notion = { id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null, agentConnection: { mode: "default", status: "ready", connectionName: "Team", grant: "automatic" } };
    const LINEAR = TEAM_ID;
    const SENTRY = OPS_ID;
    const FIGMA = MINE_ID;
    const GITHUB = BOB_ID.replace(/^8/u, "7");
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      // The older read names only Notion: the account model's rows don't join it for names.
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [notion], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        return { data: [
          { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "personal", accountId: BOB_ID, ownerUserId: BOB_USER, ownerDisplayName: "Bob" }, status: "ready" },
          { appId: LINEAR, app: app(LINEAR, "Linear"), uses: { kind: "shared", legacyPin: true }, status: "ready" },
          { appId: SENTRY, app: app(SENTRY, "Sentry"), uses: { kind: "none", reason: "app_disabled" }, status: "none" },
          { appId: FIGMA, app: app(FIGMA, "Figma"), uses: { kind: "none", reason: "a_reason_from_next_year" }, status: "none" },
          { appId: GITHUB, app: app(GITHUB, "GitHub"), uses: { kind: "a_kind_from_next_year" }, status: "none" },
        ] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess /></MemoryRouter></TestIntlProvider>);
    const row = await screen.findByTestId(`mcp-model-agent-app-${APP_ID}`);
    const lineOf = (appId: string) => within(screen.getByTestId(`mcp-model-agent-app-${appId}`)).queryByTestId("mcp-model-agent-app-line")?.textContent ?? null;
    expect(lineOf(APP_ID)).toBe("On Bob's account");
    expect(row.getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${APP_ID}&mcp_account=${BOB_ID}`);
    // Still on an older shared account it was pinned to (legacyPin): shown as the shared account, pointing at its row.
    expect(screen.getByTestId(`mcp-model-agent-app-${LINEAR}`).textContent).toContain("Linear");
    expect(lineOf(LINEAR)).toBe("On the shared account");
    expect(screen.getByTestId(`mcp-model-agent-app-${LINEAR}`).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${LINEAR}&mcp_account=shared`);
    // The App turned off: says so. A reason or a kind this build doesn't know: general words, or none, never a crash.
    expect(lineOf(SENTRY)).toBe("Can't use: App turned off");
    expect(lineOf(FIGMA)).toBe("Can't use");
    expect(screen.getByTestId(`mcp-model-agent-app-${GITHUB}`).textContent).toContain("GitHub");
    expect(lineOf(GITHUB)).toBeNull();
    expect(screen.getByTestId(`mcp-model-agent-app-${GITHUB}`).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${GITHUB}`);
    expect(screen.queryByTestId(`agent-mcp-app-row-${APP_ID}`)).toBeNull();
    expect(screen.queryByTestId(`agent-mcp-app-change-${APP_ID}`)).toBeNull();
    expect(screen.queryByTestId(`agent-mcp-app-revoke-${APP_ID}`)).toBeNull();
    expect(within(row).queryAllByRole("button")).toEqual([]);
    expect(fixture.put).not.toHaveBeenCalled();
  });

  test("an Agent's 应用 switch: only where canExclude / canUnexclude say so; off → PUT, on → DELETE, then re-read; an admin's exclusion the viewer can't undo says so with no switch", async () => {
    const LINEAR = TEAM_ID;
    const SENTRY = OPS_ID;
    const FIGMA = MINE_ID;
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    let reads = 0;
    let notionOff = false;
    fixture.put.mockImplementation(async () => { notionOff = true; return { data: {} }; });
    fixture.delete.mockResolvedValue({ data: {} });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      // The older read (the tab's own; whether the Server has MCP Apps at all): the rows' names don't come from it.
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [{ id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null }], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        reads += 1;
        return { data: [
          // On, and the viewer (Juno's creator) may turn it off.
          notionOff
            ? { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "none", reason: "excluded", setBy: "creator" }, status: "none", canExclude: false, canUnexclude: true }
            : { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "shared" }, status: "ready", canExclude: true, canUnexclude: false },
          // Off by its creator: back on from here.
          { appId: LINEAR, app: app(LINEAR, "Linear"), uses: { kind: "none", reason: "excluded", setBy: "creator" }, status: "none", canExclude: false, canUnexclude: true },
          // Off by an admin: the creator can't undo it, no switch, and the row says who.
          { appId: SENTRY, app: app(SENTRY, "Sentry"), uses: { kind: "none", reason: "excluded", setBy: "admin" }, status: "none", canExclude: false, canUnexclude: false },
          // No flags (another member's Agent, or an older server): no switch.
          { appId: FIGMA, app: app(FIGMA, "Figma"), uses: { kind: "shared" }, status: "ready" },
        ] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess={false} /></MemoryRouter></TestIntlProvider>);
    const notion = await screen.findByTestId(`mcp-model-agent-app-${APP_ID}`);
    const switchOf = (appId: string) => screen.queryByTestId(`mcp-model-agent-app-switch-${appId}`);
    const lineOf = (appId: string) => within(screen.getByTestId(`mcp-model-agent-app-${appId}`)).queryByTestId("mcp-model-agent-app-line")?.textContent ?? null;
    expect(switchOf(APP_ID)?.getAttribute("aria-checked")).toBe("true");
    expect(switchOf(APP_ID)?.getAttribute("aria-label")).toBe("Juno can use Notion");
    expect(switchOf(LINEAR)?.getAttribute("aria-checked")).toBe("false");
    expect(lineOf(LINEAR)).toBe("Turned off");
    expect(switchOf(SENTRY)).toBeNull();
    expect(lineOf(SENTRY)).toBe("An admin excluded Juno from this App.");
    expect(switchOf(FIGMA)).toBeNull();
    // A row with a switch keeps its way to the App's 账号 as its own link.
    expect(within(notion).getByTestId(`mcp-model-agent-app-open-${APP_ID}`).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${APP_ID}&mcp_account=shared`);
    const before = reads;
    fireEvent.click(switchOf(APP_ID)!);
    await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/apps/${APP_ID}/exclusions/${JUNO}`, {}));
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await waitFor(() => expect(lineOf(APP_ID)).toBe("Turned off"));
    fireEvent.click(switchOf(LINEAR)!);
    await waitFor(() => expect(fixture.delete).toHaveBeenCalledWith(`/mcp/apps/${LINEAR}/exclusions/${JUNO}`));
  });

  test("an Agent's 应用 switch refused because it changed meanwhile (403 now an admin's, 404 already gone) re-reads and shows what holds, not a failure", async () => {
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    let adminTookOver = false;
    let reads = 0;
    fixture.delete.mockImplementation(async () => {
      adminTookOver = true;
      throw { response: { status: 403, data: { code: "managed_mcp_exclusion_forbidden" } } };
    });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [{ id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null }], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        reads += 1;
        return { data: [adminTookOver
          ? { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "none", reason: "excluded", setBy: "admin" }, excluded: true, setBy: "admin", status: "none", canExclude: false, canUnexclude: false }
          : { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "none", reason: "excluded", setBy: "creator" }, excluded: true, setBy: "creator", status: "none", canExclude: false, canUnexclude: true }] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess={false} /></MemoryRouter></TestIntlProvider>);
    const toggle = await screen.findByTestId(`mcp-model-agent-app-switch-${APP_ID}`);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const before = reads;
    fireEvent.click(toggle);
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByTestId(`mcp-model-agent-app-switch-${APP_ID}`)).toBeNull());
    const row = screen.getByTestId(`mcp-model-agent-app-${APP_ID}`);
    expect(within(row).getByTestId("mcp-model-agent-app-line").textContent).toBe("An admin excluded Juno from this App.");
    expect(screen.queryByTestId("mcp-model-agent-app-failed")).toBeNull();
  });

  test("an OAuth shared account already there is replaced by 重新登录 only: 连接账号 doesn't offer it, only my own", async () => {
    // An admin with no account of their own: 连接账号 is for theirs, with no 「共享账号」 choice.
    renderModel(model());
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    expect(within(dialog).queryByTestId("mcp-model-connect-kind")).toBeNull();
    expect(within(dialog).queryByText("Replace the shared account")).toBeNull();
    expect(within(dialog).queryByTestId("mcp-model-connect-all-agents")).toBeNull();
    expect(within(dialog).getByRole("checkbox", { name: /Juno/u })).toBeTruthy();
    cleanup();
    // The same admin with an account of their own: nothing is left to connect, so no 连接账号.
    renderModel(model({ personal: [...model().personal, { ...memberModel().personal[1]! }] }));
    expect(screen.queryByTestId("mcp-model-connect")).toBeNull();
    cleanup();
    // No shared account yet: both choices.
    renderModel(model({ shared: null }));
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    expect(within(await screen.findByTestId("mcp-model-connect-dialog")).getByTestId("mcp-model-connect-kind")).toBeTruthy();
  });

  test("the owner with their own account: the footer says only what else they can connect (a shared account where allowed), never 改我的账号 again", async () => {
    const mine = memberModel().personal[1]!;
    renderModel(model({ shared: null, personal: [mine] }));
    expect(screen.queryByText("Edit my account")).toBeNull();
    // Their row's 选择 Agent, and 连接账号 for the shared account they may connect.
    fireEvent.click(screen.getByTestId("mcp-model-connect"));
    const dialog = await screen.findByTestId("mcp-model-connect-dialog");
    expect(within(dialog).queryByTestId("mcp-model-connect-kind")).toBeNull();
    expect(within(dialog).getByTestId("mcp-model-connect-all-agents")).toBeTruthy();
  });

  test("Bob's account says whose it is in its 选择 Agent's name", () => {
    renderModel(model({ personal: [{ ...model().personal[0]!, canEdit: true }] }));
    expect(screen.getByTestId(`mcp-model-personal-edit-${BOB_ID}`).getAttribute("aria-label")).toBe("Choose agents for Bob's Notion account");
  });

  test("a take-back, remove or give someone else got to first (404 gone, 403 no longer allowed) closes its dialog on the accounts as they are now", async () => {
    fixture.delete.mockRejectedValue({ response: { status: 404, data: { code: "managed_mcp_account_not_found", error: "managed_mcp_account_not_found" } } });
    renderModel(memberModel());
    reload.mockClear();
    fireEvent.click(screen.getByTestId(`mcp-model-take-back-${JUNO}`));
    fireEvent.click(within(await screen.findByRole("dialog")).getByTestId("mcp-model-take-back-confirm"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("mcp-model-outcome-line").textContent).toBe("The list was updated: someone just changed it.");
    expect(reload).toHaveBeenCalled();
    cleanup();

    fixture.delete.mockRejectedValue({ response: { status: 403, data: { code: "managed_mcp_forbidden", error: "forbidden" } } });
    renderModel(memberModel());
    reload.mockClear();
    fireEvent.click(screen.getByTestId(`mcp-model-personal-edit-${MINE_ID}-more`));
    fireEvent.click(await screen.findByTestId(`mcp-model-personal-remove-${MINE_ID}`));
    fireEvent.click(within(await screen.findByRole("dialog")).getByTestId("mcp-model-remove-confirm"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("mcp-model-outcome-line").textContent).toBe("The list was updated: someone just changed it.");
    expect(reload).toHaveBeenCalled();
    cleanup();

    fixture.put.mockRejectedValue({ response: { status: 404, data: { code: "managed_mcp_account_not_found", error: "managed_mcp_account_not_found" } } });
    renderModel(memberModel());
    reload.mockClear();
    fireEvent.click(screen.getByTestId(`mcp-model-personal-edit-${MINE_ID}`));
    const give = await screen.findByTestId("mcp-model-give-dialog");
    fireEvent.click(within(give).getByRole("checkbox", { name: /Juno/u }));
    fireEvent.click(within(give).getByTestId("mcp-model-give-dialog-save"));
    await waitFor(() => expect(screen.queryByTestId("mcp-model-give-dialog")).toBeNull());
    expect(screen.getByTestId("mcp-model-outcome-line").textContent).toBe("The list was updated: someone just changed it.");
    expect(reload).toHaveBeenCalled();
  });

  test("any other refusal of a take-back or a give stays in its dialog in words, never the server's raw error", async () => {
    fixture.delete.mockRejectedValue({ response: { status: 500, data: { error: "pq: deadlock detected" } } });
    renderModel(memberModel());
    fireEvent.click(screen.getByTestId(`mcp-model-take-back-${JUNO}`));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByTestId("mcp-model-take-back-confirm"));
    expect(await within(confirm).findByText("Something went wrong. Try again.")).toBeTruthy();
    expect(within(confirm).queryByText(/deadlock/u)).toBeNull();
    cleanup();

    fixture.put.mockRejectedValue({ response: { status: 500, data: { error: "pq: deadlock detected" } } });
    renderModel(memberModel());
    fireEvent.click(screen.getByTestId(`mcp-model-personal-edit-${MINE_ID}`));
    const give = await screen.findByTestId("mcp-model-give-dialog");
    fireEvent.click(within(give).getByTestId("mcp-model-give-dialog-save"));
    expect((await within(give).findByTestId("mcp-model-give-dialog-error")).textContent).toBe("Something went wrong. Try again.");
  });

  test("an Agent's 应用 reads who turned an App off from the App's own setBy first, then `uses`", async () => {
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [{ id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null }], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        return { data: [
          // `uses` doesn't say who; the App's own field does (AppFather cd29b2a0).
          { appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "none", reason: "excluded" }, excluded: true, setBy: "creator", status: "none", canExclude: false, canUnexclude: false },
          { appId: TEAM_ID, app: app(TEAM_ID, "Linear"), uses: { kind: "none", reason: "excluded", setBy: "creator" }, excluded: true, setBy: "admin", status: "none", canExclude: false, canUnexclude: false },
        ] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess={false} /></MemoryRouter></TestIntlProvider>);
    const lineOf = async (appId: string) => within(await screen.findByTestId(`mcp-model-agent-app-${appId}`)).getByTestId("mcp-model-agent-app-line").textContent;
    expect(await lineOf(APP_ID)).toBe("Turned off");
    expect(await lineOf(TEAM_ID)).toBe("An admin excluded Juno from this App.");
  });

  test("an Agent's 应用 whose account-model read failed says so with 重试, instead of the MCP rows going missing", async () => {
    const app = (id: string, name: string) => ({ id, name, logoUrl: null });
    let fail = true;
    fixture.get.mockImplementation(async (url: string) => {
      if (url === `/integrations/agents/${JUNO}`) return { data: [] };
      if (url === `/integrations/agents/${JUNO}/events`) return { data: { events: [], nextCursor: null } };
      if (url === `/mcp/agents/${JUNO}`) return { data: { servers: [{ id: APP_ID, name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null }], recommendations: [] } };
      if (url === `/mcp/agents/${JUNO}/apps`) {
        if (fail) throw { response: { status: 500, data: { error: "boom" } } };
        return { data: [{ appId: APP_ID, app: app(APP_ID, "Notion"), uses: { kind: "shared" }, status: "ready" }] };
      }
      throw new Error(`unexpected GET ${url}`);
    });
    render(<TestIntlProvider><MemoryRouter><AgentAppAccessTab agentId={JUNO} canManageAgentAccess={false} /></MemoryRouter></TestIntlProvider>);
    const failed = await screen.findByTestId("mcp-model-agent-apps-load-failed");
    expect(failed.textContent).toContain("Couldn't load this Agent's MCP Apps.");
    fail = false;
    fireEvent.click(within(failed).getByTestId("mcp-model-agent-apps-retry"));
    expect(await screen.findByTestId(`mcp-model-agent-app-${APP_ID}`)).toBeTruthy();
    expect(screen.queryByTestId("mcp-model-agent-apps-load-failed")).toBeNull();
  });

  test("the admin's exclusions list reads who set each one from the App's exclusions", async () => {
    renderModel(model({
      excludedAgentIds: [SCOUT, PENNY],
      exclusions: [{ agentId: SCOUT, setBy: "creator" }, { agentId: PENNY, setBy: "admin" }],
    }));
    fireEvent.click(screen.getByTestId("mcp-model-shared-edit"));
    const dialog = await screen.findByTestId("mcp-model-exclusions-dialog");
    expect(within(dialog).getAllByText("Turned off by its creator")).toHaveLength(1);
  });

  test("the admin's exclusions list says which Agents their creator turned the App off for", async () => {
    renderModel(model({
      excludedAgentIds: [SCOUT, PENNY],
      agents: [
        ...model().agents.filter((agent) => agent.agentId !== SCOUT && agent.agentId !== PENNY),
        { agentId: SCOUT, excluded: true, uses: { kind: "none", reason: "excluded", setBy: "admin" }, status: "none" },
        { agentId: PENNY, excluded: true, uses: { kind: "none", reason: "excluded", setBy: "creator" }, status: "none" },
      ],
    }));
    fireEvent.click(screen.getByTestId("mcp-model-shared-edit"));
    const dialog = await screen.findByTestId("mcp-model-exclusions-dialog");
    expect(within(dialog).getAllByText("Turned off by its creator")).toHaveLength(1);
  });

  test("a chat card's older account picker points at the App's 账号 instead", () => {
    render(
      <TestIntlProvider>
        <MemoryRouter>
          <McpConnectCardSlot messageId="m-1" action={{ type: "integration:connect_mcp", mcpServerId: APP_ID, agentId: JUNO } as never} onGranted={async () => {}} />
        </MemoryRouter>
      </TestIntlProvider>,
    );
    const seam = screen.getByTestId("mcp-model-card-seam");
    expect(seam.textContent).toContain("This setting moved to the App's Accounts");
    expect(within(seam).getByRole("link", { name: "Open accounts" }).getAttribute("href")).toBe(`/s/launch/apps?mcp_app=${APP_ID}`);
    expect(fixture.get).not.toHaveBeenCalled();
  });

  test("an older write answered 409 managed_mcp_legacy_write_retired: a toast to the App's 账号, no error line", async () => {
    const add = vi.fn((_toast: unknown) => "toast-1");
    setToastManager({ add } as never);
    let onRejected: ((error: unknown) => Promise<unknown>) | null = null;
    const client = { interceptors: { response: { use: vi.fn((_ok: unknown, fail: typeof onRejected) => { onRejected = fail; return 7; }), eject: vi.fn() } } };
    const uninstall = installMcpLegacyWriteRetiredNotice(client as never);
    const retired = { config: { url: `/mcp/agents/${JUNO}/assignments/${APP_ID}` }, response: { status: 409, data: { code: MCP_LEGACY_WRITE_RETIRED_CODE, error: "retired" } } };
    try {
      await expect(onRejected!(retired)).rejects.toBe(retired);
      expect(add).toHaveBeenCalledTimes(1);
      const toast = add.mock.calls[0]![0] as { title: string; actionProps: { children: string; onClick: () => void } };
      expect(toast.title).toBe("This setting moved to the App's Accounts");
      expect(toast.actionProps.children).toBe("Open accounts");
      toast.actionProps.onClick();
      expect(`${window.location.pathname}${window.location.search}`).toBe(`/s/launch/apps?mcp_app=${APP_ID}`);
      // The caller's own error line says nothing for it.
      expect(mcpAppErrorMessage(retired, ((descriptor: { id: string }) => descriptor.id) as never)).toBe("");
      // Any other refusal shows no toast.
      await expect(onRejected!({ response: { status: 409, data: { code: "managed_mcp_account_exists" } } })).rejects.toBeTruthy();
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
      setToastManager(null);
      window.history.replaceState(null, "", "/");
    }
    expect(client.interceptors.response.eject).toHaveBeenCalledWith(7);
  });
});
