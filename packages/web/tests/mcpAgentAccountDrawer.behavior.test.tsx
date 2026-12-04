// The agent profile's Apps drawer with MCP App accounts (RFC 087 §6, §7.1; design D2 agent-change,
// agent-change-linear): with `options` in the connection-authorization view (Server flag
// `mcp_personal_accounts` on) it says which account the agent uses and offers the viewer's own
// accounts and a new sign-in; admins also choose a shared account, anyone else never gets a pin
// (the server refuses it: managed_mcp_pin_forbidden). Without `options` it is today's drawer.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ManagedMcpServerView } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { McpAgentConnectionDrawer } from "../src/components/agent/McpAgentConnectionDrawer";
import type { McpConnectionAuthorizationView, McpConnectionCardAccountOption } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const JUNO_ID = "8a1b2c3d-4e5f-4607-8182-930415263748";
const MINE_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const TEAM_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";
const OPS_ID = "7c8d9e0f-1a2b-4c3d-8e4f-607182930415";
const ME = "u-cara";
const ASSIGNMENT = `/mcp/agents/${AGENT_ID}/assignments/${APP_ID}`;
/** The one write that takes this agent off the viewer's own account. */
const TAKE_BACK = `/mcp/connections/${MINE_ID}/agents/${AGENT_ID}`;

function server(mode: "default" | "pinned" | "off" = "default", authMode: ManagedMcpServerView["authMode"] = "oauth"): ManagedMcpServerView {
  return {
    id: APP_ID,
    name: "Notion",
    authMode,
    toolCatalog: [],
    agentConnection: { mode, status: "ready", connectionName: null, grant: mode === "off" ? "revoked" : "automatic" },
  } as unknown as ManagedMcpServerView;
}

function view(overrides: Partial<McpConnectionAuthorizationView>): McpConnectionAuthorizationView {
  return {
    viewerRole: "agent_manager",
    app: { name: "Notion", authKind: "oauth" },
    candidates: [{ connectionId: TEAM_ID, name: "Team", isServerDefault: true, status: "ready" }],
    binding: { present: false, visibleToViewer: false, connectionId: null },
    canAuthorizeNew: false,
    canSetServerDefault: false,
    newConnectionPinnable: false,
    pendingGrant: null,
    ...overrides,
  };
}

const mine = (agentIds: string[] = []): McpConnectionCardAccountOption => ({ connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", status: "ready", agentIds });
const shared = (connectionId: string, label: string, allAgents: boolean) => ({ connectionId, name: "Team", label, status: "ready" as const, agentIds: [], allAgents });

const ADMIN = (overrides: Partial<McpConnectionAuthorizationView> = {}) => view({
  viewerRole: "server_manager",
  canAuthorizeNew: true,
  canSetServerDefault: true,
  newConnectionPinnable: true,
  candidates: [
    { connectionId: TEAM_ID, name: "Team", isServerDefault: true, status: "ready" },
    { connectionId: OPS_ID, name: "Ops", isServerDefault: false, status: "ready" },
  ],
  options: {
    personal: { connections: [mine()], canConnectPersonal: true },
    shared: { connections: [shared(TEAM_ID, "team@acme.com", true), shared(OPS_ID, "ops@acme.com", false)], canConnectShared: true },
  },
  account: { kind: "shared", connectionId: TEAM_ID, name: "Team", label: "team@acme.com" },
  ...overrides,
});

const onSaved = vi.fn();
const onClose = vi.fn();

/** Every write, in the order sent: ["PUT", url, body?] or ["DELETE", url]. */
function writes(): unknown[][] {
  const log = [
    ...fixture.put.mock.calls.map((call, index) => ({ at: fixture.put.mock.invocationCallOrder[index]!, call: ["PUT", ...call] })),
    ...fixture.delete.mock.calls.map((call, index) => ({ at: fixture.delete.mock.invocationCallOrder[index]!, call: ["DELETE", ...call] })),
  ];
  return log.sort((a, b) => a.at - b.at).map((entry) => entry.call);
}

function renderDrawer(authorization: McpConnectionAuthorizationView, app = server()) {
  fixture.get.mockImplementation(async (url: string) => {
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: authorization };
    throw new Error(`unexpected GET ${url}`);
  });
  render(
    <TestIntlProvider>
      <McpAgentConnectionDrawer agentId={AGENT_ID} server={app} onClose={onClose} onSaved={onSaved} />
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.put.mockResolvedValue({ data: {} });
  fixture.delete.mockResolvedValue({ data: {} });
  useAgentStore.setState({ agents: [{ id: AGENT_ID, name: "penny", displayName: "Penny" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  useAuthStore.setState({ user: { id: ME } } as never);
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => cleanup());

test("without options (the Server flag off) the drawer is today's: server default, pins and a new connection", async () => {
  renderDrawer(view({ viewerRole: "server_manager", canAuthorizeNew: true, canSetServerDefault: true, newConnectionPinnable: true }));
  expect(await screen.findByText("Use the server default")).toBeTruthy();
  expect(screen.getByText("Pin a connection")).toBeTruthy();
  expect(screen.getByText("Authorize a new connection")).toBeTruthy();
  expect(screen.getByText("Notion for this agent")).toBeTruthy();
  expect(screen.queryByTestId("mcp-agent-account-current")).toBeNull();
});

test("an admin sees the account in use and the shared accounts, and picking another one pins it", async () => {
  renderDrawer(ADMIN());
  expect(await screen.findByText("Which Notion account should Penny use?")).toBeTruthy();
  expect(screen.getByTestId("mcp-agent-account-current").textContent).toBe("Uses now: Team account · team@acme.com");
  const team = screen.getByTestId("mcp-agent-account-default");
  expect(team.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("team@acme.com · Default for all agents · Penny already uses it")).toBeTruthy();
  expect(screen.getByRole("radio", { name: /^Your account/ })).toBeTruthy();
  expect(screen.getByRole("radio", { name: /^Sign in with another Notion account/ })).toBeTruthy();
  expect(screen.getByRole("radio", { name: /^Connect a new team account/ })).toBeTruthy();
  expect(screen.queryByTestId("mcp-agent-account-admins-pin")).toBeNull();
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(screen.getByTestId(`mcp-agent-account-pin:${OPS_ID}`));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([[ASSIGNMENT, { connectionId: OPS_ID, enabled: true }]]);
});

test("a creator who isn't an admin never gets a shared pin: one Shared account row, and their own account", async () => {
  renderDrawer(view({
    candidates: [{ connectionId: TEAM_ID, name: "Team", isServerDefault: true, status: "ready" }],
    options: { personal: { connections: [mine([JUNO_ID])], canConnectPersonal: true } },
    account: { kind: "shared", name: "Team", label: "team@acme.com" },
  }));
  await screen.findByText("Which Notion account should Penny use?");
  const radios = screen.getAllByRole("radio").map((radio) => radio.getAttribute("data-testid"));
  expect(radios).toEqual(["mcp-agent-account-shared", `mcp-agent-account-personal:${MINE_ID}`, "mcp-agent-account-new:personal"]);
  expect(screen.queryByTestId(`mcp-agent-account-pin:${OPS_ID}`)).toBeNull();
  expect(screen.queryByText("Connect a new team account")).toBeNull();
  expect(screen.getByTestId("mcp-agent-account-shared").getAttribute("aria-checked")).toBe("true");
  expect(screen.getByTestId("mcp-agent-account-admins-pin").textContent).toBe("Only an admin can choose which team account Penny uses.");

  fireEvent.click(screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  // Given with the account's own write; never an assignment write that names a Connection.
  expect(fixture.put.mock.calls).toEqual([[`/mcp/connections/${MINE_ID}/agents/${AGENT_ID}`]]);
});

test("a creator going back to the shared account takes this agent off their own account and writes no pin", async () => {
  renderDrawer(view({
    binding: { present: true, visibleToViewer: false, connectionId: null },
    options: { personal: { connections: [mine([JUNO_ID, AGENT_ID])], canConnectPersonal: false } },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  }));
  await screen.findByText("Uses now: Your account · cara@acme.com");
  expect(screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`).getAttribute("aria-checked")).toBe("true");
  // Pinned by an admin: the creator learns that, not which account.
  expect(screen.getByText("Chosen by an admin")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  // The App is said on (an agent that had it only through the grant keeps it); never a Connection.
  expect(writes()).toEqual([
    ["PUT", ASSIGNMENT, { enabled: true }],
    ["DELETE", TAKE_BACK],
  ]);
});

test("the viewer's own expired account given to the agent: the agent falls back to the shared account, and Shared account takes it back", async () => {
  renderDrawer(view({
    options: { personal: { connections: [{ ...mine([AGENT_ID]), status: "expired" }], canConnectPersonal: true } },
    // Admission skips a grant whose sign-in ran out when the Agent has shared access.
    account: { kind: "shared", name: "Team", label: "team@acme.com" },
  }));
  expect((await screen.findByTestId("mcp-agent-account-current")).textContent).toBe("Uses now: Team account · team@acme.com");
  const own = screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`);
  expect(own.getAttribute("aria-checked")).toBe("true");
  expect(own.hasAttribute("disabled") || own.getAttribute("aria-disabled") === "true" || own.hasAttribute("data-disabled")).toBe(false);
  expect(screen.getByText("cara@acme.com · Authorization expired")).toBeTruthy();
  expect(screen.getByText("Team · Default for all agents · Penny already uses it")).toBeTruthy();
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([
    ["PUT", ASSIGNMENT, { enabled: true }],
    ["DELETE", TAKE_BACK],
  ]);
});

test("the viewer's own expired account is the agent's only access: its calls are refused, and the row says why", async () => {
  renderDrawer(view({
    candidates: [],
    options: { personal: { connections: [{ ...mine([AGENT_ID]), status: "expired" }], canConnectPersonal: true } },
    account: null,
  }));
  const current = await screen.findByTestId("mcp-agent-account-current");
  expect(current.textContent).toBe("Uses now: No account it can use");
  expect(screen.getByText("cara@acme.com · Authorization expired")).toBeTruthy();
  expect(screen.queryByText(/already uses it/)).toBeNull();
});

test("someone else's own account in use is shown, can't be picked, and no shared choice is offered over it", async () => {
  renderDrawer(ADMIN({ account: { kind: "personal", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" } }));
  await screen.findByText("Uses now: Bob's account · bob@acme.com");
  const bob = screen.getByRole("radio", { name: /^Bob's account/ });
  expect(bob.getAttribute("aria-checked")).toBe("true");
  expect(bob.hasAttribute("disabled") || bob.getAttribute("aria-disabled") === "true" || bob.hasAttribute("data-disabled")).toBe(true);
  expect(screen.getByText("bob@acme.com · Bob gave it to Penny")).toBeTruthy();
  expect(screen.getByTestId("mcp-agent-account-owner-only").textContent).toBe("A personal account can only be given by the person who signed in to it.");
  expect(screen.getByTestId("mcp-agent-account-reason-default").textContent).toBe("Bob's account comes first. Only Bob can take it back from Penny.");
  fireEvent.click(screen.getByTestId("mcp-agent-account-default"));
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);
  // The viewer may still give the agent their own account (the server moves it and tells Bob).
  fireEvent.click(screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([[`/mcp/connections/${MINE_ID}/agents/${AGENT_ID}`]]);
});

test("a new own sign-in names this agent, with kind personal", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderDrawer(view({ options: { personal: { connections: [], canConnectPersonal: true } }, account: { kind: "shared", name: null, label: null } }));
  fireEvent.click(await screen.findByRole("radio", { name: /^Sign in with your Notion account/ }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, intent: { agentIds: [AGENT_ID] } },
    { withCredentials: true },
  );
});

test("an admin's new shared sign-in, once connected, takes back the admin's own account the agent used", async () => {
  fixture.post.mockResolvedValue({ data: { authorizationUrl: "https://notion.test/authorize", attemptId: "attempt-1", connectionId: "c-new" } });
  renderDrawer(ADMIN({
    options: {
      personal: { connections: [mine([AGENT_ID])], canConnectPersonal: true },
      shared: { connections: [shared(TEAM_ID, "team@acme.com", true)], canConnectShared: true },
    },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  }));
  const authorization = fixture.get.getMockImplementation()!;
  fixture.get.mockImplementation(async (url: string) => (
    url === "/mcp/oauth/attempts/attempt-1" ? { data: { attemptId: "attempt-1", status: "connected", connectionId: "c-new" } } : authorization(url)
  ));
  fireEvent.click(await screen.findByRole("radio", { name: /^Connect a new team account/ }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toEqual({ kind: "shared", name: "Notion", makeDefault: false, intent: { agentIds: [AGENT_ID] } });
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(writes()).toEqual([
    ["PUT", ASSIGNMENT, { enabled: true }],
    ["DELETE", TAKE_BACK],
  ]);
});

test("an agent with the App off: giving it an account also turns the App on (a grant never overrides off)", async () => {
  renderDrawer(view({ options: { personal: { connections: [mine()], canConnectPersonal: false } }, account: null }), server("off"));
  expect(await screen.findByText("Notion is off for Penny. Saving turns it on.")).toBeTruthy();
  expect(screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByTestId(`mcp-agent-account-personal:${MINE_ID}`));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([
    [`/mcp/connections/${MINE_ID}/agents/${AGENT_ID}`],
    [ASSIGNMENT, { enabled: true }],
  ]);
});

test("a member who can't turn the App on for someone else's agent is warned, with nothing to save", async () => {
  renderDrawer(view({
    viewerRole: "observer",
    candidates: [],
    options: { personal: { connections: [mine()], canConnectPersonal: true } },
    account: null,
  }), server("off"));
  expect((await screen.findByTestId("mcp-agent-account-cannot-enable")).textContent).toBe("Notion is off for Penny. Only its creator or an admin can turn it on.");
  for (const radio of screen.getAllByRole("radio")) {
    expect(radio.hasAttribute("disabled") || radio.getAttribute("aria-disabled") === "true" || radio.hasAttribute("data-disabled")).toBe(true);
  }
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);
});

test("nothing personal to give: says no one has given the agent their own account", async () => {
  renderDrawer(view({ options: { personal: { connections: [], canConnectPersonal: false } }, account: { kind: "shared", name: null, label: null } }));
  expect((await screen.findByTestId("mcp-agent-account-no-personal")).textContent).toBe("No one has given Penny their own Notion account. A member can give theirs from App authorizations.");
  expect(screen.getAllByRole("radio")).toHaveLength(1);
});

test("an admin moving the agent from their own account to the default unpins first, then takes it back", async () => {
  const opened = ADMIN({
    binding: { present: true, visibleToViewer: true, connectionId: OPS_ID },
    options: {
      personal: { connections: [mine([JUNO_ID, AGENT_ID])], canConnectPersonal: true },
      shared: { connections: [shared(TEAM_ID, "team@acme.com", true), shared(OPS_ID, "ops@acme.com", false)], canConnectShared: true },
    },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  });
  renderDrawer(opened);
  await screen.findByText("Uses now: Your account · cara@acme.com");
  fireEvent.click(screen.getByTestId("mcp-agent-account-default"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([
    ["PUT", ASSIGNMENT, { connectionId: null, enabled: true }],
    ["DELETE", TAKE_BACK],
  ]);
});

test("pinned to the default account itself: nothing is preselected, and following the default unpins it", async () => {
  renderDrawer(ADMIN({ binding: { present: true, visibleToViewer: true, connectionId: TEAM_ID } }));
  await screen.findByText("Uses now: Team account · team@acme.com");
  expect(screen.getByTestId("mcp-agent-account-default").getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText("team@acme.com · Default for all agents · Penny already uses it")).toBeTruthy();
  fireEvent.click(screen.getByTestId("mcp-agent-account-default"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([[ASSIGNMENT, { connectionId: null, enabled: true }]]);
});

test("a new shared account can't be connected over someone else's own account either", async () => {
  renderDrawer(ADMIN({ account: { kind: "personal", name: null, label: null } }));
  await screen.findByText("Uses now: A member's account");
  expect(screen.getByTestId("mcp-agent-account-reason-new:shared").textContent).toBe("Another member's account comes first. Only they can take it back from Penny.");
  fireEvent.click(screen.getByTestId("mcp-agent-account-new:shared"));
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);
});

test("a sign-in that fails says so and changes nothing", async () => {
  fixture.post.mockResolvedValue({ data: { authorizationUrl: "https://notion.test/authorize", attemptId: "attempt-2", connectionId: null } });
  renderDrawer(view({ options: { personal: { connections: [], canConnectPersonal: true } }, account: { kind: "shared", name: null, label: null } }));
  const authorization = fixture.get.getMockImplementation()!;
  fixture.get.mockImplementation(async (url: string) => (
    url === "/mcp/oauth/attempts/attempt-2" ? { data: { attemptId: "attempt-2", status: "failed", connectionId: null } } : authorization(url)
  ));
  fireEvent.click(await screen.findByRole("radio", { name: /^Sign in with your Notion account/ }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  expect((await screen.findByTestId("mcp-agent-connection-error", {}, { timeout: 5000 })).textContent).toBe("The sign-in didn't finish. Nothing was changed for this Agent.");
  expect(fixture.put).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
});

test("App off with the viewer's own account given: Shared account turns the App on, then takes the agent back", async () => {
  renderDrawer(view({ options: { personal: { connections: [mine([JUNO_ID, AGENT_ID])], canConnectPersonal: false } }, account: null }), server("off"));
  await screen.findByText("Notion is off for Penny. Saving turns it on.");
  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([
    ["PUT", ASSIGNMENT, { enabled: true }],
    ["DELETE", TAKE_BACK],
  ]);
});

test("an observer with their own account on the agent can go back to Shared account without a 'no shared account' reason", async () => {
  renderDrawer(view({
    viewerRole: "observer",
    candidates: [],
    options: { personal: { connections: [mine([AGENT_ID])], canConnectPersonal: false } },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  }));
  await screen.findByText("Uses now: Your account · cara@acme.com");
  expect(screen.queryByTestId("mcp-agent-account-reason-shared")).toBeNull();
  expect(screen.queryByText("No team account yet.")).toBeNull();
  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([["DELETE", TAKE_BACK]]);
});

test("an agent that has the App only through a personal grant keeps it when moved to a shared account (enabled: true)", async () => {
  // An App the server hasn't vouched for: no assignment row, access through the grant ("person"),
  // so the drawer sees it as on; a shared write without enabled would create the row as off.
  const viaGrant = { ...server(), agentConnection: { mode: "default", status: "ready", connectionName: null, grant: "person" } } as unknown as ManagedMcpServerView;
  const ownInUse = { kind: "personal" as const, connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" };
  const adminView = ADMIN({
    options: {
      personal: { connections: [mine([AGENT_ID])], canConnectPersonal: true },
      shared: { connections: [shared(TEAM_ID, "team@acme.com", true), shared(OPS_ID, "ops@acme.com", false)], canConnectShared: true },
    },
    account: ownInUse,
  });
  const takeBack = ["DELETE", TAKE_BACK];

  renderDrawer(adminView, viaGrant);
  fireEvent.click(await screen.findByTestId("mcp-agent-account-default"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([["PUT", ASSIGNMENT, { connectionId: null, enabled: true }], takeBack]);
  cleanup();
  fixture.put.mockClear();
  fixture.delete.mockClear();
  onSaved.mockClear();

  renderDrawer(adminView, viaGrant);
  fireEvent.click(await screen.findByTestId(`mcp-agent-account-pin:${OPS_ID}`));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([["PUT", ASSIGNMENT, { connectionId: OPS_ID, enabled: true }], takeBack]);
  cleanup();
  fixture.put.mockClear();
  fixture.delete.mockClear();
  onSaved.mockClear();

  renderDrawer(view({ options: { personal: { connections: [mine([AGENT_ID])], canConnectPersonal: false } }, account: ownInUse }), viaGrant);
  fireEvent.click(await screen.findByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([["PUT", ASSIGNMENT, { enabled: true }], takeBack]);
});

test("a take-back is one DELETE of this agent from the viewer's own account: no re-read, no list PUT", async () => {
  // The server removes only this agent (any other given meanwhile stays), even once the account's
  // sign-in ran out, so nothing is read first and the account's agent list is never sent.
  renderDrawer(view({
    options: { personal: { connections: [mine([JUNO_ID, AGENT_ID])], canConnectPersonal: false } },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  }));
  await screen.findByText("Uses now: Your account · cara@acme.com");
  const readsBefore = fixture.get.mock.calls.length;
  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fixture.delete.mock.calls).toEqual([[TAKE_BACK]]);
  expect(fixture.put.mock.calls.filter(([url]) => String(url).startsWith("/mcp/connections/"))).toEqual([]);
  expect(fixture.get.mock.calls.length).toBe(readsBefore);
});

test("a take-back of an account deleted since the drawer opened counts as done, any other refusal is shown", async () => {
  const ownInUse = view({
    options: { personal: { connections: [mine([AGENT_ID])], canConnectPersonal: false } },
    account: { kind: "personal", connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" },
  });
  const refused = (code: string, status: number) => Object.assign(new Error(code), { response: { status, data: { code } } });
  fixture.delete.mockRejectedValueOnce(refused("managed_mcp_connection_not_found", 404));
  renderDrawer(ownInUse);
  fireEvent.click(await screen.findByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId("mcp-agent-connection-error")).toBeNull();
  cleanup();

  fixture.delete.mockRejectedValueOnce(refused("managed_mcp_connection_forbidden", 403));
  renderDrawer(ownInUse);
  fireEvent.click(await screen.findByTestId("mcp-agent-account-shared"));
  fireEvent.click(screen.getByTestId("mcp-agent-connection-save"));
  await screen.findByTestId("mcp-agent-connection-error");
  expect(onSaved).toHaveBeenCalledTimes(1);
});

test("a creator whose shared account can't be used gets the reason on the row, never a pickable row with nothing to save", async () => {
  renderDrawer(view({
    candidates: [{ connectionId: TEAM_ID, name: "Team", isServerDefault: true, status: "expired" }],
    options: { personal: { connections: [], canConnectPersonal: false } },
    account: null,
  }));
  await screen.findByText("Uses now: No account it can use");
  expect(screen.getByText("Team · Default for all agents · Authorization expired")).toBeTruthy();
  const sharedRow = screen.getByTestId("mcp-agent-account-shared");
  expect(sharedRow.hasAttribute("disabled") || sharedRow.getAttribute("aria-disabled") === "true" || sharedRow.hasAttribute("data-disabled")).toBe(true);
  cleanup();

  // Pinned by an admin to an account that can't be used now.
  renderDrawer(view({
    binding: { present: true, visibleToViewer: false, connectionId: null },
    options: { personal: { connections: [], canConnectPersonal: false } },
    account: null,
  }));
  expect((await screen.findByTestId("mcp-agent-account-reason-shared")).textContent).toBe("The team account an admin chose for Penny can't be used now. Ask an admin.");
  fireEvent.click(screen.getByTestId("mcp-agent-account-shared"));
  expect((screen.getByTestId("mcp-agent-connection-save") as HTMLButtonElement).disabled).toBe(true);
});

test("a sign-in that connected but whose follow-up failed re-reads the view and doesn't offer the same sign-in again", async () => {
  fixture.post.mockResolvedValue({ data: { authorizationUrl: "https://notion.test/authorize", attemptId: "attempt-3", connectionId: "c-new" } });
  renderDrawer(ADMIN());
  const authorization = fixture.get.getMockImplementation()!;
  fixture.get.mockImplementation(async (url: string) => (
    url === "/mcp/oauth/attempts/attempt-3" ? { data: { attemptId: "attempt-3", status: "connected", connectionId: "c-new" } } : authorization(url)
  ));
  fixture.put.mockRejectedValue(Object.assign(new Error("boom"), { response: { status: 500, data: {} } }));
  fireEvent.click(await screen.findByRole("radio", { name: /^Connect a new team account/ }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  await screen.findByTestId("mcp-agent-connection-error", {}, { timeout: 5000 });
  expect(fixture.get.mock.calls.filter(([url]) => url === `/mcp/servers/${APP_ID}/connection-authorization`)).toHaveLength(2);
  expect(screen.getByTestId("mcp-agent-account-new:shared").getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("button", { name: "Sign in with Notion" })).toBeNull();
  expect(fixture.post).toHaveBeenCalledTimes(1);
  expect(onSaved).not.toHaveBeenCalled();
});

test("an API-key App never says a member can give their own account; an observer on an off App isn't told saving turns it on", async () => {
  renderDrawer(
    view({ app: { name: "Linear", authKind: "headers" }, options: { personal: { connections: [], canConnectPersonal: false } }, account: { kind: "shared", name: null, label: null } }),
    server("default", "headers"),
  );
  expect((await screen.findByTestId("mcp-agent-account-no-personal")).textContent).toBe("No one has given Penny their own Linear account.");
  cleanup();

  renderDrawer(view({ viewerRole: "observer", candidates: [], options: { personal: { connections: [mine()], canConnectPersonal: true } }, account: null }), server("off"));
  await screen.findByTestId("mcp-agent-account-cannot-enable");
  expect(screen.queryByTestId("mcp-agent-account-current")).toBeNull();
});

test("an admin's shared rows say who signed each in, 'Former member' once they left, nothing when nobody is recorded", async () => {
  const EXTRA_ID = "8d9e0f1a-2b3c-4d4e-9f50-718293a4b5c6";
  renderDrawer(ADMIN({
    options: {
      personal: { connections: [], canConnectPersonal: false },
      shared: {
        connections: [
          { ...shared(TEAM_ID, "team@acme.com", true), signedInBy: { userId: "u-alice", departed: false, displayName: "Alice" } },
          { ...shared(OPS_ID, "ops@acme.com", false), signedInBy: { userId: "u-dan", departed: true, displayName: null } },
          { ...shared(EXTRA_ID, "extra@acme.com", false), signedInBy: null },
        ],
        canConnectShared: false,
      },
    },
  }));
  expect(await screen.findByText("team@acme.com · Signed in by Alice · Default for all agents · Penny already uses it")).toBeTruthy();
  expect(screen.getByText("ops@acme.com · Signed in by Former member")).toBeTruthy();
  expect(screen.getByText("extra@acme.com")).toBeTruthy();
});
