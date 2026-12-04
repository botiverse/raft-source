// The Connect card's account choice (RFC 087 §7.1; design m-connect, a-connect, a-connect-shared,
// a-connect-new): with `options` in the card's view the card offers the viewer's own accounts, the
// shared ones to a server manager, or a new sign-in, all for the one Agent that asked; with nothing to
// choose it says "Ask an admin" and has no buttons; without `options` (Server flag off) it is today's
// two-step card.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { McpConnectCardBody } from "../src/components/actions/McpConnectCardBody";
import type { McpConnectionAuthorizationView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const JUNO_ID = "8a1b2c3d-4e5f-4607-8182-930415263748";
const CARD_ID = "9b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
const MINE_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const TEAM_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";
const OPS_ID = "7c8d9e0f-1a2b-4c3d-8e4f-607182930415";

function view(overrides: Partial<McpConnectionAuthorizationView>): McpConnectionAuthorizationView {
  return {
    viewerRole: "observer",
    app: { name: "Notion", authKind: "oauth" },
    candidates: [],
    binding: { present: false, visibleToViewer: false, connectionId: null },
    canAuthorizeNew: false,
    canSetServerDefault: false,
    newConnectionPinnable: false,
    pendingGrant: null,
    ...overrides,
  };
}

const onGranted = vi.fn();

function renderCard(authorization: McpConnectionAuthorizationView) {
  fixture.get.mockImplementation(async (url: string) => {
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: authorization };
    throw new Error(`unexpected GET ${url}`);
  });
  render(
    <TestIntlProvider>
      <McpConnectCardBody appId={APP_ID} agentId={AGENT_ID} agentName="Atlas" actionCardMessageId={CARD_ID} onGranted={onGranted} />
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  onGranted.mockReset();
  fixture.put.mockResolvedValue({ data: {} });
  useAgentStore.setState({ agents: [{ id: AGENT_ID, name: "atlas", displayName: "Atlas" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => cleanup());

test("an own account that is not ready is not a choice, so the card never offers one with nothing to do", async () => {
  renderCard(view({
    options: {
      personal: { connections: [{ connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", status: "expired", agentIds: [AGENT_ID] }], canConnectPersonal: true },
    },
    account: null,
  }));
  const fresh = await screen.findByRole("radio", { name: "Sign in with another Notion account" });
  expect(fresh.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("radio", { name: "cara@acme.com" })).toBeNull();
});

test("a member's own account is chosen first, and Allow gives it to this agent only", async () => {
  renderCard(view({
    options: {
      personal: { connections: [{ connectionId: MINE_ID, name: "Notion", label: "cara@acme.com", status: "ready", agentIds: [JUNO_ID] }], canConnectPersonal: true },
    },
    account: null,
  }));
  const mine = await screen.findByRole("radio", { name: "cara@acme.com" });
  expect(mine.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("Your account · Also used by Juno")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Sign in with another Notion account" })).toBeTruthy();
  // No team accounts for a member (they are the admins').
  expect(screen.queryByText(/Team account/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
  expect(fixture.put).toHaveBeenCalledTimes(1);
  expect(fixture.put).toHaveBeenCalledWith(`/mcp/connections/${MINE_ID}/agents/${AGENT_ID}`);
});

const ADMIN_SHARED = (shared: Array<{ connectionId: string; label: string; allAgents: boolean }>, canConnectShared = true) => view({
  viewerRole: "server_manager",
  canAuthorizeNew: true,
  canSetServerDefault: true,
  options: {
    personal: { connections: [], canConnectPersonal: false },
    shared: { connections: shared.map((row) => ({ ...row, name: "Team", status: "ready" as const, agentIds: [] })), canConnectShared },
  },
  account: null,
});

test("an admin's pick of the all-agents shared account has the agent follow the default, never a pin", async () => {
  renderCard(ADMIN_SHARED([{ connectionId: TEAM_ID, label: "team@acme.com", allAgents: true }]));
  const team = await screen.findByRole("radio", { name: "team@acme.com" });
  expect(screen.getByText("Team account for all agents")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Connect a new team account" })).toBeTruthy();
  fireEvent.click(team);
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([
    [`/mcp/agents/${AGENT_ID}/assignments/${APP_ID}`, { enabled: true, connectionId: null }],
  ]);
});

test("an admin's pick of another shared account pins this agent to it and turns the App on", async () => {
  renderCard(ADMIN_SHARED([{ connectionId: OPS_ID, label: "ops@acme.com", allAgents: false }]));
  fireEvent.click(await screen.findByRole("radio", { name: "ops@acme.com" }));
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
  expect(fixture.put.mock.calls).toEqual([
    [`/mcp/connections/${OPS_ID}/agents/${AGENT_ID}`],
    [`/mcp/agents/${AGENT_ID}/assignments/${APP_ID}`, { enabled: true }],
  ]);
});

test("a new shared sign-in that connects turns the App on before the card closes", async () => {
  const order: string[] = [];
  fixture.post.mockResolvedValue({ data: { authorizationUrl: "https://notion.test/authorize", attemptId: "attempt-1", connectionId: "c-new" } });
  fixture.put.mockImplementation(async (url: string) => { order.push(`put ${url}`); return { data: {} }; });
  onGranted.mockImplementation(async () => { order.push("granted"); });
  renderCard(ADMIN_SHARED([], true));
  const authorization = fixture.get.getMockImplementation()!;
  fixture.get.mockImplementation(async (url: string) => (
    url === "/mcp/oauth/attempts/attempt-1" ? { data: { attemptId: "attempt-1", status: "connected", connectionId: "c-new" } } : authorization(url)
  ));
  fireEvent.click(await screen.findByRole("radio", { name: "Connect a new team account" }));
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post.mock.calls[0]![1]).toMatchObject({ kind: "shared", intent: { agentIds: [AGENT_ID], actionCardMessageId: CARD_ID } });
  await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(order).toEqual([`put /mcp/agents/${AGENT_ID}/assignments/${APP_ID}`, "granted"]);
});

test("Also used by names three agents, then how many more", async () => {
  const more = ["a1", "a2", "a3", "a4", "a5"].map((suffix, index) => `${suffix}aaaaaa-0000-4000-8000-00000000000${index}`);
  useAgentStore.setState({ agents: [
    { id: AGENT_ID, name: "atlas", displayName: "Atlas" },
    ...more.map((id, index) => ({ id, name: `agent${index}`, displayName: ["Juno", "Penny", "Scout", "Remy", "Iris"][index] })),
  ] } as never);
  renderCard(view({
    options: { personal: { connections: [{ connectionId: MINE_ID, name: null, label: "cara@acme.com", status: "ready", agentIds: more }], canConnectPersonal: false } },
    account: null,
  }));
  expect(await screen.findByText("Your account · Also used by Juno, Penny, Scout and 2 more")).toBeTruthy();
});

test("nothing to choose: Ask an admin, and no buttons", async () => {
  renderCard(view({ options: { personal: { connections: [], canConnectPersonal: false } }, account: null }));
  expect(await screen.findByText("Ask an admin to connect an account for Atlas.")).toBeTruthy();
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
});

test("a new sign-in names this agent and the card, with the account's kind", async () => {
  fixture.post.mockReturnValue(new Promise(() => {}));
  renderCard(view({ options: { personal: { connections: [], canConnectPersonal: true } }, account: null }));
  await screen.findByRole("radio", { name: "Sign in with your Notion account" });
  expect(screen.getByText("Opens Notion's sign-in page")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, intent: { agentIds: [AGENT_ID], actionCardMessageId: CARD_ID } },
    { withCredentials: true },
  );
});

test("an App with API keys offers no personal sign-in", async () => {
  renderCard(view({ app: { name: "Linear", authKind: "headers" }, options: { personal: { connections: [], canConnectPersonal: true } }, account: null }));
  expect(await screen.findByText("Ask an admin to connect an account for Atlas.")).toBeTruthy();
  expect(screen.queryByRole("radio")).toBeNull();
});

test("someone else's own account in use is named, not offered", async () => {
  renderCard(view({
    options: { personal: { connections: [{ connectionId: MINE_ID, name: null, label: "cara@acme.com", status: "ready", agentIds: [] }], canConnectPersonal: false } },
    account: { kind: "personal", name: null, label: null, ownerUserId: "u-bob", ownerDisplayName: "Bob" },
  }));
  expect(await screen.findByText("Atlas uses Bob's account now.")).toBeTruthy();
});

test("another member's own account with no name shown is still named as a member's", async () => {
  renderCard(view({
    options: { personal: { connections: [{ connectionId: MINE_ID, name: null, label: "cara@acme.com", status: "ready", agentIds: [] }], canConnectPersonal: false } },
    account: { kind: "personal", name: null, label: null },
  }));
  expect(await screen.findByText("Atlas uses another member's account now.")).toBeTruthy();
});

test("without options (the Server flag off) the card is today's: candidates and Grant", async () => {
  renderCard(view({
    viewerRole: "server_manager",
    canAuthorizeNew: true,
    canSetServerDefault: true,
    newConnectionPinnable: true,
    candidates: [{ connectionId: TEAM_ID, name: "Team Notion", isServerDefault: true, status: "ready" }],
  }));
  expect(await screen.findByRole("button", { name: "Grant access to Atlas" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Authorize new connection" })).toBeTruthy();
  expect(screen.queryByText("Which account Atlas uses")).toBeNull();
});
