// The Connect card's account choice (RFC 087 §7.1; design m-connect, a-connect, a-connect-shared,
// a-connect-new): with `options` in the card's view the card offers the viewer's own accounts, the
// shared ones to a server manager, or a new sign-in, all for the one Agent that asked; with nothing to
// choose it says "Ask an admin" and has no buttons; without `options` (Server flag off) it is today's
// two-step card.
//
// A connect card that asks ONE person for their own account (`addressee`, #wg-apps-ux:#49 item 4,
// design acct-10; mcpAccountRequestCard.tsx), drawn by the whole frame: the person asked gets Not
// now / Use my account and the server's answer (one tap, the confirm step, the sign-in), everyone
// else Waiting, with "Waiting on {person} to answer" in the action row, and then "Answered", whatever the answer; past its deadline it is
// Expired. A card without `addressee` stays today's picker. A press the server answers `not_given`
// (#wg-apps-ux:#61) leaves the card open with one neutral note saying why.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { buildActionCardPresentation, buildActionCardSpec, MANAGED_MCP_OAUTH_RESULT_CHANNEL } from "@botiverse/raft-shared";
import type { ActionCardMetadata, StoredActionCardAction } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { resetActionCardShownForTest } from "../src/analytics/actionCards";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { ActionCard } from "../src/components/actions/ActionCard";
import { McpConnectCardBody } from "../src/components/actions/McpConnectCardBody";
import type { McpConnectionAuthorizationView } from "../src/components/settings/mcpApps/mcpAppApi";
import type { McpModelAccountsView } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import type { Locale } from "../src/i18n/locale";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { MCP_ACCOUNT_MODEL_FLAG_KEY, resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";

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
  fixture.get.mockReset();
  fixture.post.mockReset();
  onGranted.mockReset();
  fixture.put.mockResolvedValue({ data: {} });
  useAgentStore.setState({ agents: [{ id: AGENT_ID, name: "atlas", displayName: "Atlas" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  resetActionCardShownForTest();
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState({ user: null } as never);
  resetServerFeatureFlagsForTests();
});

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

/* ------------------------------------------------------------------ the account-request card (acct-10) */

const SERVER_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const CHANNEL_ID = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60";
const MARTIN = "0e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
const ADA = "4b5c6d7e-8f90-4a1b-9c2d-3e4f5a6b7c8d";
const REQUEST = `/mcp/account-requests/${CARD_ID}`;
const SOON = "2099-01-01T00:00:00.000Z";

function connectAction(extra: Partial<Extract<StoredActionCardAction, { type: "integration:connect_mcp" }>> = {}): StoredActionCardAction {
  return { type: "integration:connect_mcp", mcpServerId: APP_ID, agentId: AGENT_ID, reason: "login_required", revision: 1, ...extra } as StoredActionCardAction;
}
const asked = (extra: Record<string, unknown> = {}) => connectAction({ addressee: { kind: "user", userId: MARTIN }, expiresAt: SOON, ...extra });

/** The card as the server serves it: the spec from the stored action (and the neutral result once answered). */
function cardMetadata(action: StoredActionCardAction, state: ActionCardMetadata["state"] = "prepared"): ActionCardMetadata {
  const result = state === "executed" ? { kind: "mcp-connection" as const, mcpServerId: APP_ID, agentId: AGENT_ID } : undefined;
  const card = buildActionCardSpec(action, { requesterAgentId: AGENT_ID, names: { agents: { [AGENT_ID]: "atlas" }, users: { [MARTIN]: "martin" }, mcpApp: "Notion" }, result });
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state,
    confirmationVersion: 1,
    requesterAgentId: AGENT_ID,
    action,
    presentation: { ...buildActionCardPresentation(action), card: card as never },
    ...(result ? { result, executedByUserId: MARTIN, executedByUserName: "Martin", executedAt: "2026-11-30T10:42:00.000Z" } : {}),
  };
}

function member(userId: string, name: string, role: ServerMember["role"]): ServerMember {
  return { userId, name, displayName: name, role, email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
}

function seedFrame(viewer: string) {
  useAuthStore.setState({ user: { id: viewer, email: "viewer@acme.com" } } as never);
  useChannelStore.setState({ channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "eng", type: "channel", joined: true, archivedAt: null }], dmChannels: [], channelActivity: {} } as never);
  const current = { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: ADA } as Server;
  useServerStore.setState({ current, servers: [current], members: [member(ADA, "Ada", "owner"), member(MARTIN, "Martin", "member")], loadMembers: async () => {} });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

const SUBJECT = { app: { id: APP_ID, name: "Notion" }, agent: { id: AGENT_ID, name: "Atlas" }, agentIsYours: false, agentOwner: { userId: ADA, displayName: "Ada" } };
const CARA = { connectionId: MINE_ID, name: "Notion", label: "cara@acme.com" };
const WORK = { connectionId: OPS_ID, name: "Notion", label: "cara@work.com" };
const openView = (extra: Record<string, unknown> = {}) => ({ ...SUBJECT, expiresAt: SOON, myAnswer: null, account: null, stopAsking: false, ...extra });
const refusal = (status: number, code: string, error: string) => Object.assign(new Error(error), { response: { status, data: { code, error } } });

/** Routes the card's reads: the addressee's own view, the old card's picker. */
function routeGets(requestView: () => unknown) {
  fixture.get.mockImplementation(async (url: string) => {
    if (url === REQUEST) return { data: requestView() };
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: view({ options: { personal: { connections: [], canConnectPersonal: true } }, account: null }) };
    throw new Error(`unexpected GET ${url}`);
  });
}

function renderFrame(metadata: ActionCardMetadata, locale?: Locale) {
  return render(
    <TestIntlProvider locale={locale}>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/eng"]}>
          <ActionCard messageId={CARD_ID} metadata={metadata} channelId={CHANNEL_ID} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
}

const statusWord = (container: HTMLElement) => container.querySelector('[data-slot="message-embed-header"] [data-slot="badge"]')?.textContent ?? null;
const statusLine = (container: HTMLElement) => container.querySelector("[data-action-card-status-line]")?.textContent ?? null;
const requestCalls = (verb: "use" | "decline") => fixture.post.mock.calls.filter(([url]) => url === `${REQUEST}/${verb}`).map(([, body]) => body);

test("a connect card without an addressee is today's picker, for everyone, and reads no request", async () => {
  seedFrame(MARTIN);
  routeGets(() => { throw new Error("no request read"); });
  renderFrame(cardMetadata(connectAction()));
  expect(await screen.findByRole("radio", { name: "Sign in with your Notion account" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Use my account" })).toBeNull();
  expect(fixture.get.mock.calls.some(([url]) => url === REQUEST)).toBe(false);
});

test("everyone else: Waiting on the person asked, no buttons, no Asked of line twice, and nothing read", async () => {
  seedFrame(ADA);
  routeGets(() => { throw new Error("no request read"); });
  const { container } = renderFrame(cardMetadata(asked()));
  expect(statusWord(container)).toBe("Waiting");
  expect(container.querySelector("[data-action-card-waiting-on]")?.textContent).toBe("Waiting on Martin to answer");
  // Not "your": the server's title is the person asked's; everyone else reads whose account it is.
  expect(container.querySelector("[data-action-card-title]")?.textContent).toBe("Atlas wants to use Martin’s Notion account");
  expect(screen.queryByText(/Asked of/)).toBeNull();
  expect(screen.queryAllByRole("button").filter((button) => button.getAttribute("aria-label") === null)).toHaveLength(0);
  expect(screen.queryByText(/acts with your account/)).toBeNull();
  expect(fixture.get).not.toHaveBeenCalled();
});

test("everyone else, once answered: Answered and who answered, the same whatever the answer", async () => {
  seedFrame(ADA);
  const { container } = renderFrame(cardMetadata(asked(), "executed"));
  expect(statusWord(container)).toBe("Answered");
  expect(statusLine(container)).toMatch(/^Answered by Martin/);
  expect(statusLine(container)).not.toMatch(/→|gave|Skipped/);
  expect(container.querySelector("[data-action-card-title]")?.textContent).toBe("Atlas wants to use Martin’s Notion account");
  expect(fixture.get).not.toHaveBeenCalled();
});

test("past its own deadline the card is Expired for everyone, not Waiting", () => {
  seedFrame(ADA);
  const { container } = renderFrame(cardMetadata(asked({ expiresAt: "2020-01-01T00:00:00.000Z" })));
  expect(statusWord(container)).toBe("Expired");
  expect(statusLine(container)).toBe("This request has expired");
});

test("the person asked: the card's line and Not now / Use my account; one tap grants and says which account", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (url: string) => {
    if (url === `${REQUEST}/use`) return { data: { ...SUBJECT, agentIsYours: true, outcome: "granted", account: CARA } };
    throw new Error(`unexpected POST ${url}`);
  });
  const { container } = renderFrame(cardMetadata(asked()));
  expect(await screen.findByText("Atlas acts with your account and sees only what you can see. You can take it back anytime.")).toBeTruthy();
  expect(container.querySelector("[data-action-card-title]")?.textContent).toMatch(/^.+ wants to use your Notion account$/);
  expect(screen.queryByText(/Asked of/)).toBeNull();
  expect(statusWord(container)).toBeNull();
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith(REQUEST));
  const notNow = screen.getByRole("button", { name: "Not now" });
  const use = screen.getByRole("button", { name: "Use my account" });
  // The frameless one first, the bordered one last (DS Cards in messages › Buttons).
  expect(notNow.compareDocumentPosition(use) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(use);
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"));
  expect(requestCalls("use")).toEqual([{}]);
  expect(statusWord(container)).toBe("Answered");
  expect(screen.queryByRole("button", { name: "Use my account" })).toBeNull();
});

test("someone else's agent and one account: the confirm names the owner, the account and the tools (never the read-only claim)", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (url: string, body: { connectionId?: string }) => {
    if (url !== `${REQUEST}/use`) throw new Error(`unexpected POST ${url}`);
    return body.connectionId
      ? { data: { ...SUBJECT, outcome: "granted", account: CARA } }
      : { data: { ...SUBJECT, outcome: "confirm", accounts: [CARA], dataAccessSummary: null, tools: { count: 12, readOnlyCount: 9 } } };
  });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Let Atlas use your Notion account?")).toBeTruthy();
  expect(within(dialog).getByText("Atlas belongs to Ada.")).toBeTruthy();
  expect(within(dialog).getByText("Your account: cara@acme.com")).toBeTruthy();
  expect(within(dialog).getByText("Its 12 tools can all use Notion as you.")).toBeTruthy();
  expect(within(dialog).getByText("You can take it back anytime in Settings › App authorizations.")).toBeTruthy();
  expect(dialog.textContent).not.toMatch(/9|read/i);
  fireEvent.click(within(dialog).getByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"));
  expect(requestCalls("use")).toEqual([{}, { connectionId: MINE_ID }]);
});

test("an agent with no owner says so", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValue({ data: { ...SUBJECT, agentOwner: null, outcome: "confirm", accounts: [CARA], dataAccessSummary: null, tools: { count: 1, readOnlyCount: 0 } } });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("This agent has no owner on this server.")).toBeTruthy();
  expect(within(dialog).getByText("Its 1 tool can use Notion as you.")).toBeTruthy();
});

test("their own agent and several accounts: choose one, no owner line, and the chosen one is sent", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView({ agentIsYours: true, agentOwner: { userId: MARTIN, displayName: "Martin" } }));
  const own = { ...SUBJECT, agentIsYours: true, agentOwner: { userId: MARTIN, displayName: "Martin" } };
  fixture.post.mockImplementation(async (_url: string, body: { connectionId?: string }) => (body.connectionId
    ? { data: { ...own, outcome: "granted", account: WORK } }
    : { data: { ...own, outcome: "confirm", accounts: [CARA, WORK], dataAccessSummary: null, tools: { count: 3, readOnlyCount: 3 } } }));
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Choose an account for Atlas")).toBeTruthy();
  expect(within(dialog).queryByText(/belongs to|no owner/)).toBeNull();
  const confirmButton = within(dialog).getByRole("button", { name: "Use my account" });
  expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole("radio", { name: "cara@work.com" }));
  fireEvent.click(confirmButton);
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@work.com account"));
  expect(requestCalls("use")).toEqual([{}, { connectionId: OPS_ID }]);
});

test("someone else's agent and no account yet: confirmed first, then the normal personal sign-in for this card", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (url: string, body: { confirmed?: boolean }) => {
    if (url === `${REQUEST}/use`) {
      return body.confirmed
        ? { data: { ...SUBJECT, outcome: "sign_in" } }
        : { data: { ...SUBJECT, outcome: "confirm", accounts: [], dataAccessSummary: null, tools: { count: 4, readOnlyCount: 4 } } };
    }
    if (url === `/mcp/apps/${APP_ID}/connections/oauth/start`) return new Promise(() => {});
    throw new Error(`unexpected POST ${url}`);
  });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Atlas belongs to Ada.")).toBeTruthy();
  expect(within(dialog).queryByText(/Your account:/)).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Notion" }));
  await waitFor(() => expect(fixture.post.mock.calls.some(([url]) => url === `/mcp/apps/${APP_ID}/connections/oauth/start`)).toBe(true));
  expect(requestCalls("use")).toEqual([{}, { confirmed: true }]);
  expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, intent: { agentIds: [AGENT_ID], actionCardMessageId: CARD_ID } },
    { withCredentials: true },
  );
});

test("their own agent and no account: the press goes straight to the sign-in", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (url: string) => {
    if (url === `${REQUEST}/use`) return { data: { ...SUBJECT, agentIsYours: true, outcome: "sign_in" } };
    return new Promise(() => {});
  });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(
    `/mcp/apps/${APP_ID}/connections/oauth/start`,
    { kind: "personal", name: "Notion", makeDefault: false, intent: { agentIds: [AGENT_ID], actionCardMessageId: CARD_ID } },
    { withCredentials: true },
  ));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("Not now, then Don't ask again: the second decline stops asking and the line says so", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValue({ data: undefined });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  // The card's 1.5 s Undo first (DS "Undo after an answer"): nothing is sent yet.
  expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  expect(container.querySelector("[data-question-submit-waiting]")?.textContent).toMatch(/^Skipped/);
  expect(requestCalls("decline")).toEqual([]);
  await waitFor(() => expect(statusLine(container)).toBe("Skipped · Don’t ask again"), { timeout: 4000 });
  expect(statusWord(container)).toBe("Answered");
  fireEvent.click(screen.getByText("Don’t ask again"));
  await waitFor(() => expect(statusLine(container)).toBe("Skipped · won’t ask again"));
  expect(requestCalls("decline")).toEqual([{}, { stopAsking: true }]);
});

test("the person asked, answered earlier: their own answer is read back on the answered card", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView({ myAnswer: "declined", stopAsking: true }));
  const { container } = renderFrame(cardMetadata(asked(), "executed"));
  await waitFor(() => expect(statusLine(container)).toBe("Skipped · won’t ask again"));
  expect(statusWord(container)).toBe("Answered");
});

test("expired at the press (410): the buttons go and the card says it expired", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockRejectedValue(refusal(410, "MCP_ACCOUNT_REQUEST_EXPIRED", "This request has expired."));
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(statusLine(container)).toBe("This request has expired"));
  expect(statusWord(container)).toBe("Expired");
  expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
});

test("answered elsewhere (409 on Use my account): the card reads the answer again and shows it", async () => {
  seedFrame(MARTIN);
  let answered = false;
  routeGets(() => (answered ? openView({ myAnswer: "granted", account: CARA }) : openView()));
  fixture.post.mockImplementation(async () => {
    answered = true;
    throw refusal(409, "MCP_ACCOUNT_REQUEST_ANSWERED", "This request was already answered.");
  });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"));
  expect(container.textContent).not.toMatch(/already answered/);
});

test("the App turned off (409): said in Raft's words, with the App's name", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockRejectedValue(refusal(409, "MCP_ACCOUNT_REQUEST_APP_DISABLED", "Notion is turned off on this server."));
  renderFrame(cardMetadata(asked()), "zh-cn");
  fireEvent.click(await screen.findByRole("button", { name: "用我的账号" }));
  expect(await screen.findByText("Notion 已被关闭")).toBeTruthy();
});

test("not this viewer's (404): no buttons", async () => {
  seedFrame(MARTIN);
  fixture.get.mockRejectedValue(refusal(404, "MCP_ACCOUNT_REQUEST_NOT_FOUND", "This account request was not found."));
  renderFrame(cardMetadata(asked()));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledWith(REQUEST));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Use my account" })).toBeNull());
});

test("a network failure or an answer this build doesn't know reads as a failed press, and the buttons stay", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValueOnce({ data: { ...SUBJECT, outcome: "borrowed" } });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  expect(await screen.findByText("Something went wrong. Try again.")).toBeTruthy();
  fixture.post.mockRejectedValueOnce(new Error("Network Error"));
  fireEvent.click(screen.getByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(2));
  expect(await screen.findByText("Something went wrong. Try again.")).toBeTruthy();
  expect(screen.queryByText("Network Error")).toBeNull();
  expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
});

const notGivenNote = (container: HTMLElement) => container.querySelector("[data-mcp-request-not-given]");

test.each([
  ["uses_another_personal_account", "Atlas already uses another member’s own account. To give it yours, that member, an admin or Atlas’s creator takes it back first."],
  ["app_off_for_agent", "Atlas doesn’t have this App turned on."],
  ["excluded_by_admin", "An admin excluded Atlas from this App."],
  ["a_reason_this_build_does_not_know", "Your account wasn’t given to Atlas."],
])("#wg-apps-ux:#61: not given (%s): one neutral note says why, the card stays open, the next press clears it", async (reason, words) => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValueOnce({ data: { ...SUBJECT, outcome: "not_given", reason } });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(notGivenNote(container)?.textContent).toBe(words));
  // Not an error: no warning banner, and not a failed press's words.
  expect(notGivenNote(container)?.getAttribute("role")).toBe("status");
  expect(container.querySelector('[data-slot="banner"]')).toBeNull();
  expect(screen.queryByText("Something went wrong. Try again.")).toBeNull();
  // Unanswered: no state word, no answer line, both buttons as they were.
  expect(statusWord(container)).toBeNull();
  expect(statusLine(container) ?? "").not.toMatch(/gave|Skipped|expired/);
  expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "Use my account" }) as HTMLButtonElement).disabled).toBe(false);
  // The next press clears it.
  fixture.post.mockResolvedValueOnce({ data: { ...SUBJECT, agentIsYours: true, outcome: "granted", account: CARA } });
  fireEvent.click(screen.getByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"));
  expect(notGivenNote(container)).toBeNull();
  expect(requestCalls("use")).toEqual([{}, {}]);
});

test("#wg-apps-ux:#61: not given reads in the viewer's language", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValue({ data: { ...SUBJECT, outcome: "not_given", reason: "uses_another_personal_account" } });
  const { container } = renderFrame(cardMetadata(asked()), "zh-cn");
  fireEvent.click(await screen.findByRole("button", { name: "用我的账号" }));
  await waitFor(() => expect(notGivenNote(container)?.textContent).toBe("Atlas 已经在用另一位成员的个人账号。要换成你的，先请那位成员、管理员或 Atlas 的创建者收回。"));
});

test("#wg-apps-ux:#61: not given at the confirm step: the dialog closes and the open card says why", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (_url: string, body: { connectionId?: string }) => (body.connectionId
    ? { data: { ...SUBJECT, outcome: "not_given", reason: "app_off_for_agent" } }
    : { data: { ...SUBJECT, outcome: "confirm", accounts: [CARA], dataAccessSummary: null, tools: { count: 2, readOnlyCount: 0 } } }));
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(notGivenNote(container)?.textContent).toBe("Atlas doesn’t have this App turned on.");
  expect(statusWord(container)).toBeNull();
  expect(screen.getByRole("button", { name: "Use my account" })).toBeTruthy();
  // Not now clears it too.
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  expect(notGivenNote(container)).toBeNull();
});

test("Not now pressed here while a grant from another device was recorded: the server's record wins", async () => {
  seedFrame(MARTIN);
  let declined = false;
  routeGets(() => (declined ? openView({ myAnswer: "granted", account: CARA }) : openView()));
  fixture.post.mockImplementation(async () => { declined = true; return { data: undefined }; });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"), { timeout: 4000 });
  expect(screen.queryByText("Don’t ask again")).toBeNull();
});

test("Not now, then Undo within its wait: nothing is sent and the buttons come back; Use my account never waits", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockResolvedValue({ data: { ...SUBJECT, agentIsYours: true, outcome: "granted", account: CARA } });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  fireEvent.click(screen.getByRole("button", { name: "Undo" }), { detail: 1 });
  expect(await screen.findByRole("button", { name: "Not now" })).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(requestCalls("decline")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Use my account" }));
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  await waitFor(() => expect(requestCalls("use")).toEqual([{}]));
});

test("a network failure in the confirm step stays in the dialog in Raft's words", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  fixture.post.mockImplementation(async (_url: string, body: { connectionId?: string }) => {
    if (body.connectionId) throw new Error("Network Error");
    return { data: { ...SUBJECT, outcome: "confirm", accounts: [CARA], dataAccessSummary: null, tools: { count: 2, readOnlyCount: 0 } } };
  });
  renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Use my account" }));
  expect(await within(dialog).findByText("Something went wrong. Try again.")).toBeTruthy();
  expect(within(dialog).queryByText("Network Error")).toBeNull();
});

test("the sign-in comes back connected: the card reads the grant the callback recorded", async () => {
  seedFrame(MARTIN);
  let signedIn = false;
  fixture.get.mockImplementation(async (url: string) => {
    if (url === REQUEST) return { data: signedIn ? openView({ myAnswer: "granted", account: CARA }) : openView() };
    if (url === "/mcp/oauth/attempts/attempt-1") { signedIn = true; return { data: { attemptId: "attempt-1", status: "connected", connectionId: MINE_ID } }; }
    throw new Error(`unexpected GET ${url}`);
  });
  fixture.post.mockImplementation(async (url: string) => {
    if (url === `${REQUEST}/use`) return { data: { ...SUBJECT, agentIsYours: true, outcome: "sign_in" } };
    if (url === `/mcp/apps/${APP_ID}/connections/oauth/start`) return { data: { authorizationUrl: "https://notion.test/authorize", attemptId: "attempt-1", connectionId: MINE_ID } };
    throw new Error(`unexpected POST ${url}`);
  });
  const { container } = renderFrame(cardMetadata(asked()));
  fireEvent.click(await screen.findByRole("button", { name: "Use my account" }));
  await waitFor(() => expect(statusLine(container)).toBe("You gave Atlas your cara@acme.com account"), { timeout: 5000 });
});

test("a sign-in finishing anywhere makes no card read a request it doesn't ask of this viewer", async () => {
  expect(typeof BroadcastChannel).toBe("function");
  seedFrame(ADA);
  routeGets(() => openView());
  renderFrame(cardMetadata(asked()));
  cleanup();
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/acme/c/eng"]}>
        <ActionCard messageId={CARD_ID} metadata={cardMetadata(asked())} channelId={CHANNEL_ID} />
        <ActionCard messageId="other-card" metadata={cardMetadata(connectAction())} channelId={CHANNEL_ID} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  await screen.findByRole("radio", { name: "Sign in with your Notion account" });
  const channel = new BroadcastChannel(MANAGED_MCP_OAUTH_RESULT_CHANNEL);
  channel.postMessage({ type: MANAGED_MCP_OAUTH_RESULT_CHANNEL });
  await new Promise((resolve) => setTimeout(resolve, 100));
  channel.close();
  expect(fixture.get.mock.calls.some(([url]) => url === REQUEST)).toBe(false);
});

// #wg-apps-ux:#63: the request card's spec button Connect my account (`open` mcp_account_connect, schemaVersion 12;
// mcpAccountConnectCard.tsx), while the account model is on. It opens the App's Connect dialog, My account chosen, the
// card's Agent ticked; anyone who sees the card may press it. Tenny 54d84233: (1) nothing to open (no App or Agent on
// the card, either gone) is the button this build can't run, Reload on the web, never an empty dialog; (2) a refusal
// says why in plain words, never the generic line, and a viewer from another Server is told before anything is asked.
const OTHER_SERVER_ID = "3f4a5b6c-7d8e-4f9a-8b0c-1d2e3f4a5b6c";
const ACCOUNTS = `/mcp/apps/${APP_ID}/accounts`;

function accountsView(extra: Partial<McpModelAccountsView> = {}): McpModelAccountsView {
  return {
    appId: APP_ID,
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: false, connectPersonal: true, manageExclusions: false },
    tools: { known: true, items: [], source: "app" },
    excludedAgentIds: [],
    shared: null,
    personal: [],
    agents: [
      { agentId: JUNO_ID, excluded: false, uses: { kind: "shared" }, status: "ready" },
      { agentId: AGENT_ID, excluded: false, uses: { kind: "none", reason: "no_shared_account" }, status: "none" },
    ],
    ...extra,
  };
}

/** The account model on for the card's Server, and the App's two reads the press makes. */
function seedModel(viewer: string, accounts: () => unknown = () => accountsView()) {
  seedFrame(viewer);
  setServerFeatureFlagForTests(SERVER_ID, MCP_ACCOUNT_MODEL_FLAG_KEY, true);
  fixture.get.mockImplementation(async (url: string) => {
    if (url === ACCOUNTS) return { data: accounts() };
    if (url === `/mcp/apps/${APP_ID}`) return { data: { id: APP_ID, profile: { name: "Notion", logoUrl: null } } };
    throw new Error(`unexpected GET ${url}`);
  });
}

const connectMyAccount = () => screen.getByRole("button", { name: "Connect my account" });
const reloadButton = (container: HTMLElement) => container.querySelector("[data-action-card-reload]");

test("#63: anyone who sees the card, not only the person asked, opens the App's Connect dialog on My account with the card's Agent ticked and first", async () => {
  const popup = { opener: {}, location: { href: "" }, closed: false, close: vi.fn() };
  vi.mocked(window.open).mockReturnValue(popup as never);
  // Ada is not the person asked (the card waits on Martin) and an owner: she may connect a shared account too.
  seedModel(ADA, () => accountsView({ can: { connectShared: true, connectPersonal: true, manageExclusions: true } }));
  const attempt = fixture.get.getMockImplementation()!;
  fixture.get.mockImplementation(async (url: string) => (url === "/mcp/oauth/attempts/attempt-63"
    ? { data: { attemptId: "attempt-63", status: "connected", connectionId: MINE_ID, result: { given: [AGENT_ID], notGiven: [] } } }
    : attempt(url)));
  fixture.post.mockResolvedValue({ data: { attemptId: "attempt-63", authorizationUrl: "https://notion.test/authorize", connectionId: MINE_ID, accountId: MINE_ID } });
  const { container } = renderFrame(cardMetadata(asked()));
  expect(statusWord(container)).toBe("Waiting");
  expect(connectMyAccount().hasAttribute("disabled")).toBe(false);
  fireEvent.click(connectMyAccount());
  const dialog = await screen.findByTestId("mcp-model-connect-dialog");
  expect(within(dialog).getByRole("heading", { name: "Connect a Notion account" })).toBeTruthy();
  expect(within(dialog).getByTestId("mcp-model-connect-kind-personal").getAttribute("aria-checked")).toBe("true");
  // Ticked and listed first (the server lists Juno first): in view without scrolling.
  const atlas = within(dialog).getByRole("checkbox", { name: /Atlas/u });
  expect(within(dialog).getAllByRole("checkbox")[0]).toBe(atlas);
  expect(atlas.getAttribute("aria-checked")).toBe("true");
  expect(within(dialog).getByRole("checkbox", { name: /Juno/u }).getAttribute("aria-checked")).toBe("false");
  expect(fixture.get.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([ACCOUNTS, `/mcp/apps/${APP_ID}`]));
  fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalledWith(ACCOUNTS, { kind: "personal", agentIds: [AGENT_ID] }, { withCredentials: true }));
  await waitFor(() => expect(popup.location.href).toBe("https://notion.test/authorize"));
  await act(async () => {
    const channel = new BroadcastChannel(MANAGED_MCP_OAUTH_RESULT_CHANNEL);
    channel.postMessage({ type: MANAGED_MCP_OAUTH_RESULT_CHANNEL, attemptId: "attempt-63" });
    channel.close();
  });
  // App detail's notice, as a toast; the card itself is not changed here.
  expect(await screen.findByText("Given to Atlas.")).toBeTruthy();
  expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
  expect(statusWord(container)).toBe("Waiting");
});

test("#63: a viewer who already has their own account gets its agent choice, the card's Agent added to the ones it has", async () => {
  seedModel(MARTIN, () => accountsView({
    personal: [{ accountId: MINE_ID, isMine: true, owner: { userId: MARTIN, displayName: "Martin" }, label: "martin@acme.com", status: "ready", agents: [{ agentId: JUNO_ID, canTakeBack: false, status: "active" }], canEdit: true, canSignIn: true, canRemove: true }],
  }));
  fixture.put.mockResolvedValue({ data: { given: [JUNO_ID, AGENT_ID], notGiven: [] } });
  renderFrame(cardMetadata(asked()));
  // The person asked, who may act on the card: the spec's button, not the account model's pointer to the App's accounts.
  expect(screen.queryByTestId("mcp-model-card-seam")).toBeNull();
  fireEvent.click(connectMyAccount());
  const dialog = await screen.findByTestId("mcp-model-give-dialog");
  expect(within(dialog).getByRole("checkbox", { name: /Atlas/u }).getAttribute("aria-checked")).toBe("true");
  expect(within(dialog).getByRole("checkbox", { name: /Juno/u }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fixture.put).toHaveBeenCalledWith(`/mcp/accounts/${MINE_ID}/agents`, { agentIds: [JUNO_ID, AGENT_ID] }));
  expect(await screen.findByText("Given to Juno and Atlas.")).toBeTruthy();
});

test("#63 (Tenny 1): no Agent or no App on the card: Reload from the start, and nothing is read", async () => {
  for (const missing of [{ agentId: "" }, { mcpServerId: "" }]) {
    seedModel(ADA);
    const { container, unmount } = renderFrame(cardMetadata(asked(missing)));
    expect(reloadButton(container)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect my account" })).toBeNull();
    unmount();
  }
  expect(fixture.get).not.toHaveBeenCalled();
});

test("#63 (Tenny 1): the App gone (404) or its accounts not listing the Agent at the press: the button goes and a line says which, no Reload, no dialog", async () => {
  for (const [accounts, said] of [
    [() => { throw refusal(404, "managed_mcp_server_not_found", "MCP App not found"); }, "This App is no longer installed here."],
    [() => accountsView({ agents: [{ agentId: JUNO_ID, excluded: false, uses: { kind: "shared" }, status: "ready" }] }), "This agent is no longer here, or isn’t one you can see."],
  ] as const) {
    seedModel(ADA, accounts);
    const { container, unmount } = renderFrame(cardMetadata(asked()));
    fireEvent.click(connectMyAccount());
    expect((await screen.findByText(said)).closest("[data-mcp-account-connect-gone]")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect my account" })).toBeNull();
    // Reloading won't bring it back: no Reload.
    expect(reloadButton(container)).toBeNull();
    expect(screen.queryByText("Reload")).toBeNull();
    expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
    expect(screen.queryByText("Something went wrong. Try again.")).toBeNull();
    unmount();
  }
});

test("#63 (Tenny 2): the App's accounts say this viewer can't connect their own: the card says why at the press, no dialog", async () => {
  const closed = () => accountsView({ membersCanConnect: false, can: { connectShared: false, connectPersonal: false, manageExclusions: false } });
  // A member: held by the App's setting.
  seedModel(ADA, closed);
  let view = renderFrame(cardMetadata(asked()));
  fireEvent.click(connectMyAccount());
  expect(await screen.findByText("Notion doesn’t let members connect their own account. Ask an admin to turn on “Members can connect their own account”.")).toBeTruthy();
  expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
  view.unmount();
  // An admin isn't held by it, so it isn't their reason: the general one.
  seedModel(ADA, closed);
  useServerStore.setState((state) => ({ current: { ...state.current!, role: "admin" } }));
  view = renderFrame(cardMetadata(asked()));
  fireEvent.click(connectMyAccount());
  expect(await screen.findByText("You can’t connect your own Notion account on this server.")).toBeTruthy();
  expect(screen.queryByText(/Ask an admin/u)).toBeNull();
});

test("#63 (Tenny 2): the server refusing the sign-in reads its own reason in the dialog, never the generic line", async () => {
  seedModel(ADA);
  fixture.post.mockRejectedValue(refusal(403, "managed_mcp_personal_not_member", "Only a member of this server (not a guest) can connect their own account."));
  renderFrame(cardMetadata(asked()));
  fireEvent.click(connectMyAccount());
  const dialog = await screen.findByTestId("mcp-model-connect-dialog");
  fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
  expect((await within(dialog).findByTestId("mcp-model-connect-error")).textContent).toBe("Only a member of this server (not a guest) can connect their own account.");
  expect(within(dialog).queryByText("Something went wrong. Try again.")).toBeNull();
});

test("#63 (Tenny 2): a viewer from another Server is told before anything is asked: not a member there, or to switch to it", async () => {
  for (const [roleThere, said] of [
    [null, "You’re not a member of Beta, so you can’t connect your account to its Apps."],
    ["member", "Switch to Beta to connect your account to its Apps."],
    ["guest", "Guests can’t connect their own Notion account."],
  ] as const) {
    seedModel(ADA);
    // The viewer's own Server has the account model off: another Server's card keeps its button all the same.
    setServerFeatureFlagForTests(SERVER_ID, MCP_ACCOUNT_MODEL_FLAG_KEY, false);
    if (roleThere) useServerStore.setState((state) => ({ servers: [...state.servers, { id: OTHER_SERVER_ID, slug: "beta", name: "Beta", role: roleThere } as Server] }));
    const metadata = { ...cardMetadata(asked()), sourceServerId: OTHER_SERVER_ID as ActionCardMetadata["sourceServerId"], targetServerName: "Beta" };
    const { unmount } = renderFrame(metadata);
    // View only here, so folded: opened, it has the button all the same (no gate).
    fireEvent.click(screen.getByRole("button", { name: "Show or hide details" }));
    fireEvent.click(connectMyAccount());
    expect(await screen.findByText(said)).toBeTruthy();
    expect(fixture.get).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
    unmount();
  }
});

test("#63 (Tenny 2): a guest is told they can't connect their own account before anything is asked", async () => {
  seedModel(ADA);
  useServerStore.setState((state) => ({ current: { ...state.current!, role: "guest" } }));
  renderFrame(cardMetadata(asked()));
  // A guest can't run this card, so it is folded: opened, it has the button all the same (no gate).
  expect(screen.queryByRole("button", { name: "Connect my account" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show or hide details" }));
  fireEvent.click(connectMyAccount());
  expect(await screen.findByText("Guests can’t connect their own Notion account.")).toBeTruthy();
  expect(fixture.get).not.toHaveBeenCalled();
});

test("#63: the button is the viewer's own, not the card's: a frozen card or one to confirm again keeps it as it is", async () => {
  for (const state of ["frozen", "reconfirm_required"] as const) {
    seedModel(MARTIN);
    const { unmount } = renderFrame(cardMetadata(asked(), state));
    const button = connectMyAccount();
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByTestId("mcp-model-connect-dialog")).toBeTruthy();
    unmount();
  }
});

test("#63: an admin who switches the dialog to the shared account and loses the race to another admin is told so", async () => {
  seedModel(ADA, () => accountsView({ can: { connectShared: true, connectPersonal: true, manageExclusions: true } }));
  useServerStore.setState((state) => ({ current: { ...state.current!, role: "owner" } }));
  fixture.post.mockRejectedValue(refusal(409, "managed_mcp_account_exists", "taken"));
  renderFrame(cardMetadata(asked()));
  fireEvent.click(connectMyAccount());
  const dialog = await screen.findByTestId("mcp-model-connect-dialog");
  fireEvent.click(within(dialog).getByTestId("mcp-model-connect-kind-shared"));
  fireEvent.click(within(dialog).getByTestId("mcp-model-connect-submit"));
  expect(await screen.findByText("Someone else just set up the shared account. The accounts are up to date now.")).toBeTruthy();
  expect(screen.queryByTestId("mcp-model-connect-dialog")).toBeNull();
});

test("#63: while the account model is off the button is not drawn; the person asked keeps Not now / Use my account", async () => {
  seedFrame(MARTIN);
  routeGets(() => openView());
  renderFrame(cardMetadata(asked()));
  expect(await screen.findByRole("button", { name: "Use my account" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Connect my account" })).toBeNull();
  expect(screen.queryByText("Reload")).toBeNull();
});
