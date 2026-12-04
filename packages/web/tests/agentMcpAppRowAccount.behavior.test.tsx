// The agent profile's Apps row says which account the agent uses for an MCP App (RFC 087, design
// p:agent-penny) from `agentConnection.account`, sent only while the Server flag
// `mcp_personal_accounts` is on. Its label (and Connection) reach only an admin or the personal
// account's owner (Q21: `connectionId` and `label` share one lock); anyone else gets whose it is.
import { afterEach, beforeEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ManagedMcpAgentAccountView, ManagedMcpAgentConnectionView, ManagedMcpServerView } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentMcpAppRow } from "../src/components/agent/AgentMcpAppRow";
import { useAuthStore } from "../src/store/authStore";

const ME = "u-cara";
const noop = () => {};

function renderRow(account: ManagedMcpAgentAccountView | null | undefined, connection: Partial<ManagedMcpAgentConnectionView> = {}) {
  const agentConnection: ManagedMcpAgentConnectionView = {
    mode: "default",
    status: "ready",
    connectionName: "Team",
    grant: "automatic",
    ...(account !== undefined ? { account } : {}),
    ...connection,
  };
  const server = { id: "app-notion", name: "Notion", authMode: "oauth", toolCatalog: [], agentConnection } as unknown as ManagedMcpServerView;
  render(
    <TestIntlProvider>
      <AgentMcpAppRow server={server} canChange onChange={noop} onRevoke={noop} />
    </TestIntlProvider>,
  );
}

const subtitle = () => screen.getByTestId("agent-mcp-app-subtitle").textContent;

beforeEach(() => useAuthStore.setState({ user: { id: ME } } as never));
afterEach(() => cleanup());

test("flag off (no account field): today's line and hint", () => {
  renderRow(undefined);
  expect(subtitle()).toBe("Uses the server default · Team");
  expect(screen.getByTestId("agent-mcp-connection-behavior").textContent).toBe("Follows future changes to the server default.");
});

test("an admin sees whose account and its label", () => {
  renderRow({ kind: "shared", connectionId: "c-team", name: "Team", label: "team@acme.com" });
  expect(subtitle()).toBe("Team account · team@acme.com");
  // The shared binding still says how it behaves.
  expect(screen.getByTestId("agent-mcp-connection-behavior").textContent).toBe("Follows future changes to the server default.");
  cleanup();
  renderRow({ kind: "personal", connectionId: "c-bob", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" });
  expect(subtitle()).toBe("Bob's account · bob@acme.com");
  // A member's own account comes before the shared binding: no default/pin hint.
  expect(screen.queryByTestId("agent-mcp-connection-behavior")).toBeNull();
});

test("the viewer's own account: Your account and its label", () => {
  renderRow({ kind: "personal", connectionId: "c-cara", name: "Notion", label: "cara@acme.com", ownerUserId: ME, ownerDisplayName: "Cara" });
  expect(subtitle()).toBe("Your account · cara@acme.com");
});

test("label withheld (a creator who isn't an admin): whose account only, never the Connection's name", () => {
  renderRow({ kind: "shared", name: "Team", label: null });
  expect(subtitle()).toBe("Team account");
  cleanup();
  renderRow({ kind: "personal", name: "Bob's Notion", label: null, ownerUserId: "u-bob", ownerDisplayName: "Bob" });
  expect(subtitle()).toBe("Bob's account");
  cleanup();
  renderRow({ kind: "personal", name: "Notion", label: null, ownerUserId: "u-gone", ownerDisplayName: null });
  expect(subtitle()).toBe("Former member's account");
});

test("account null (refused, or not this viewer's to know): today's line", () => {
  renderRow(null, { mode: "pinned", connectionName: null });
  expect(subtitle()).toBe("Pinned to a connection");
});
