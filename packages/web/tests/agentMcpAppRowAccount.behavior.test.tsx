// The agent profile's Apps row says which account the agent uses for an MCP App (RFC 087, design
// p:agent-penny, v33 D2: the account as its title, its label and who gave it under it) from `agentConnection.account`, sent only while the Server flag
// `mcp_personal_accounts` is on. Its label (and Connection) reach only an admin or the personal
// account's owner (Q21: `connectionId` and `label` share one lock); anyone else gets whose it is.
import { afterEach, beforeEach, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ManagedMcpAgentAccountView, ManagedMcpAgentConnectionView, ManagedMcpServerView } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import api from "../src/api/client";
import AgentAppAccessTab from "../src/components/agent/AgentAppAccessTab";
import { AgentMcpAppRow } from "../src/components/agent/AgentMcpAppRow";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

const ME = "u-cara";
const noop = () => {};

function renderRow(account: ManagedMcpAgentAccountView | null | undefined, connection: Partial<ManagedMcpAgentConnectionView> = {}, authMode = "oauth") {
  const agentConnection: ManagedMcpAgentConnectionView = {
    mode: "default",
    status: "ready",
    connectionName: "Team",
    grant: "automatic",
    ...(account !== undefined ? { account } : {}),
    ...connection,
  };
  const server = { id: "app-notion", name: "Notion", authMode, toolCatalog: [], agentConnection } as unknown as ManagedMcpServerView;
  render(
    <TestIntlProvider>
      <AgentMcpAppRow server={server} agentName="Penny" canChange onChange={noop} onRevoke={noop} />
    </TestIntlProvider>,
  );
}

const account = () => screen.getByTestId("agent-app-account").textContent;
const line = () => screen.queryByTestId("agent-app-account-line")?.textContent ?? null;

beforeEach(() => useAuthStore.setState({ user: { id: ME } } as never));
afterEach(() => cleanup());

test("flag off (no account field): today's line as the account, no line under it", () => {
  renderRow(undefined);
  expect(account()).toBe("Uses the server default · Team");
  expect(line()).toBeNull();
  // A working account has no badge (v33 D2: no "Active").
  expect(screen.queryByTestId("agent-app-attention")).toBeNull();
});

test("an admin sees whose account, its label under it, and who gave a member's own (v33 D2 agent-penny)", () => {
  renderRow({ kind: "shared", connectionId: "c-team", name: "Team", label: "team@acme.com" });
  expect(account()).toBe("Team account");
  expect(line()).toBe("team@acme.com");
  cleanup();
  renderRow({ kind: "personal", connectionId: "c-bob", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" });
  expect(account()).toBe("Bob's account");
  expect(line()).toBe("bob@acme.com · Bob gave it to Penny");
});

test("the viewer's own account: Your account, its label, and that you gave it", () => {
  renderRow({ kind: "personal", connectionId: "c-cara", name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" });
  expect(account()).toBe("Your account");
  expect(line()).toBe("cara@acme.com · You gave it to Penny");
});

test("label withheld (a creator who isn't an admin): whose account only, never the Connection's name", () => {
  renderRow({ kind: "shared", name: "Team", label: null });
  expect(account()).toBe("Team account");
  expect(line()).toBeNull();
  cleanup();
  renderRow({ kind: "personal", name: "Bob's Notion", label: null, ownerUserId: "u-bob", ownerDisplayName: "Bob" });
  expect(account()).toBe("Bob's account");
  expect(line()).toBe("Bob gave it to Penny");
  cleanup();
  renderRow({ kind: "personal", name: "Notion", label: null, ownerUserId: "u-gone", ownerDisplayName: null });
  expect(account()).toBe("Former member's account");
});

test("account null (refused, or not this viewer's to know): today's line", () => {
  renderRow(null, { mode: "pinned", connectionName: null });
  expect(account()).toBe("Pinned to a connection");
});

test("no account it can use: says so, with the sign-in it needs as a badge (staging's Notion, accounts-14)", () => {
  renderRow(null, { status: "login_required", connectionName: null });
  expect(account()).toBe("No account it can use");
  expect(screen.getByTestId("agent-app-attention").textContent).toBe("Not signed in");
});

test("the badge says why in the Apps list's words: expired, never signed in, a missing key, turned off (#wg-apps-ux:#51)", () => {
  const cases: Array<[ManagedMcpAgentConnectionView["status"], string, string]> = [
    ["authorization_expired", "oauth", "Sign-in expired"],
    ["login_required", "oauth", "Not signed in"],
    ["login_required", "headers", "Needs an API key"],
    ["disabled", "oauth", "Turned off"],
  ];
  for (const [status, authMode, words] of cases) {
    renderRow(null, { status, connectionName: null }, authMode);
    expect(screen.getByTestId("agent-app-attention").textContent).toBe(words);
    cleanup();
  }
});

test("Change account and Revoke, in the design's words; no description, tools or View service link", () => {
  renderRow({ kind: "shared", connectionId: "c-team", name: "Team", label: "team@acme.com" });
  expect(screen.getByTestId("agent-mcp-app-change-app-notion").textContent).toBe("Change account");
  expect(screen.getByTestId("agent-mcp-app-revoke-app-notion").textContent).toBe("Revoke");
  expect(screen.queryByText(/tools?$/u)).toBeNull();
  expect(screen.queryByText("View service")).toBeNull();
});

// ── The Apps tab: the list's head, a Raft App's row and an MCP App's Revoke (v33 D2, accounts-14/15/16) ──

const PENNY = "agent-penny";

function stubTab(puts: Array<{ url: string; body: unknown }>) {
  const notion = {
    id: "app-notion", name: "Notion", authMode: "oauth", toolCatalog: [], homepageUrl: null,
    agentConnection: { mode: "default", status: "ready", connectionName: "Team", grant: "automatic", account: { kind: "shared", connectionId: "c-team", name: "Team", label: "team@acme.com" } },
  };
  let revoked = false;
  api.get = (async (url: string) => {
    if (url === `/integrations/agents/${PENNY}`) {
      return { data: [
        { id: "g-1", type: "active", clientId: "stamp", clientName: "Stamp", clientDescription: "Code review", clientHomepageUrl: null, clientAgentManifestUrl: null, scopes: ["openid", "profile"], createdAt: "2026-11-20T00:00:00.000Z", grantSource: "agent_login" },
        { id: "g-2", type: "active", clientId: "stamp", clientName: "Stamp", clientDescription: "Code review", clientHomepageUrl: null, clientAgentManifestUrl: null, scopes: ["agent:event:write"], createdAt: "2026-11-28T00:00:00.000Z", grantSource: "app_request" },
      ] };
    }
    if (url === `/integrations/agents/${PENNY}/events`) return { data: { events: [], nextCursor: null } };
    if (url === `/mcp/agents/${PENNY}`) return { data: { servers: revoked ? [{ ...notion, agentConnection: { ...notion.agentConnection, mode: "off", grant: "revoked" } }] : [notion], recommendations: [] } };
    throw new Error(`unexpected GET ${url}`);
  }) as typeof api.get;
  api.put = (async (url: string, body: unknown) => {
    puts.push({ url, body });
    if (puts.length === 1) throw { response: { status: 502, data: { error: "The server is busy." } } };
    revoked = true;
    return { data: {} };
  }) as typeof api.put;
}

test("the Apps tab says which account each app uses: its head, a Raft App signing in as itself with no permission details, and an MCP App's Revoke asking first", async () => {
  const originalGet = api.get;
  const originalPut = api.put;
  const puts: Array<{ url: string; body: unknown }> = [];
  stubTab(puts);
  useAgentStore.setState({ agents: [{ id: PENNY, name: "penny", displayName: "Penny" }] } as never);
  try {
    render(<TestIntlProvider><AgentAppAccessTab agentId={PENNY} canManageAgentAccess /></TestIntlProvider>);
    expect(await screen.findByText("Apps Penny can use")).toBeTruthy();
    expect(screen.queryByTestId("agent-apps-subtitle")).toBeNull();

    // A Raft App: one row for its two grants, how it signs in, and Revoke; no description, source, date or Details.
    const stamp = within(await screen.findByTestId("agent-app-row-stamp"));
    expect(stamp.getByTestId("agent-app-account").textContent).toBe("Signs in as itself");
    expect(stamp.getByTestId("agent-app-account-line").textContent).toBe("Never with anyone's account");
    expect(stamp.queryByText("Code review")).toBeNull();
    expect(stamp.queryByText(/Granted/u)).toBeNull();
    expect(stamp.queryByRole("button", { name: /Details/u })).toBeNull();
    expect(stamp.queryByText("agent:event:write")).toBeNull();
    // Its Revoke asks first, in the design's title, and lists what it loses in plain words only.
    fireEvent.click(stamp.getByRole("button", { name: "Revoke access for Stamp" }));
    const raftDialog = await screen.findByRole("dialog", { name: "Revoke Stamp from Penny?" });
    expect(within(raftDialog).queryByText("agent:event:write")).toBeNull();
    expect(within(raftDialog).getByText("Send it events")).toBeTruthy();
    fireEvent.click(within(raftDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // An MCP App's Revoke no longer acts at once: it asks, and only Revoke writes.
    const notion = within(await screen.findByTestId("agent-mcp-app-row-app-notion"));
    fireEvent.click(notion.getByRole("button", { name: "Revoke access for Notion" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke Notion from Penny?" });
    expect(within(dialog).getByText("Penny can't use Notion until someone gives it access again.")).toBeTruthy();
    expect(puts).toEqual([]);
    // A failure stays in the dialog with why; Revoke again tries once more.
    fireEvent.click(within(dialog).getByTestId("agent-mcp-app-revoke-confirm"));
    expect(await within(dialog).findByText("The server is busy.")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("agent-mcp-app-revoke-confirm"));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({ url: `/mcp/agents/${PENNY}/assignments/app-notion`, body: { enabled: false } });
    await waitFor(() => expect(screen.queryByTestId("agent-mcp-app-row-app-notion")).toBeNull());
    // Its row is gone with the Revoke that opened the dialog: focus goes to the Revoke now in its place.
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("agent-app-revoke-stamp"));
  } finally {
    api.get = originalGet;
    api.put = originalPut;
  }
});
