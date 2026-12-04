import { useState } from "react";
import { McpAppAgentsAttention } from "../src/components/settings/mcpApps/McpAppAgentsAttention";
import { McpAppConnectionsSection } from "../src/components/settings/mcpApps/McpAppConnectionsSection";
import { McpAppMemberAccounts } from "../src/components/settings/mcpApps/McpAppMemberAccounts";
import type { McpAppView, McpConnectionView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

// The MCP App Accounts section (RFC 087 §7.3; design notion-accounts, m-notion-accounts), for
// Kirby's review, as an admin (Ada) sees it while the Server flag is on:
//
// - team@acme.com: the default team account (Default), "All agents", "Some use their own account" (Bob's is given
//   to Penny); Edit and ⋯.
// - ops@acme.com: another team account, "Only these agents", Atlas and Scout (Scout in an
//   external channel); its sign-in ran out ("Sign-in expired", "Any admin can sign in again");
//   Sign in again and ⋯ (Edit agents first).
// - bob@acme.com: Bob's own account, Penny; Revoke and ⋯ (Sign out only).
// - ada@acme.com: Ada's own, Juno; Edit and ⋯.
// - "Members can connect their own account", off.
//
// wide: 640px, three columns under Account · Agents (and the actions; no Type column, #proj-apps:#121:
// whose account it is is the line under its name, and the default team account has a Default badge).
// narrow: 360px, one account per line (R35); the column heads are hidden.
//
// member: 640px, as a member (Ada again, without managing integrations) sees it (R15; design
// m-app-notion): "Use my account" (members can connect their own); Your agents: Juno on Ada's own
// account, Atlas on the shared one, Scout with none it can use; Your accounts: ada@acme.com,
// "Sign-in expired" / "You can sign in again", with Sign in again and ⋯ (Edit agents first).

//
// attention (+ .dark): 640px, the words that warn or report an error, in their -strong inks: ops@acme.com
// in error with the server's last error under it, and the "no connection" and "action needed" lines under
// the App's Who can use it (McpAppAgentsAttention).

const WIDE_CASE = "components.mcp-app-accounts.wide";
const NARROW_CASE = "components.mcp-app-accounts.narrow";
const MEMBER_CASE = "components.mcp-app-accounts.member";
const ATTENTION_CASE = "components.mcp-app-accounts.attention";
const ATTENTION_DARK_CASE = "components.mcp-app-accounts.attention.dark";
export const MCP_APP_ACCOUNTS_CASE_IDS = [WIDE_CASE, NARROW_CASE, MEMBER_CASE, ATTENTION_CASE, ATTENTION_DARK_CASE] as const;
type CaseId = (typeof MCP_APP_ACCOUNTS_CASE_IDS)[number];

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const VIEWER_ID = "u-ada";
const AGENTS = [
  { id: "atlas", name: "atlas", displayName: "Atlas" },
  { id: "scout", name: "scout", displayName: "Scout" },
  { id: "penny", name: "penny", displayName: "Penny" },
  { id: "juno", name: "juno", displayName: "Juno" },
];

const base = (overrides: Partial<McpConnectionView>): McpConnectionView => ({
  id: "c-team",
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
});

const VIEW: McpAppView = {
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
  connections: [
    base({ id: "c-team", accountLabel: "team@acme.com", isServerDefault: true }),
    base({ id: "c-ops", name: "Ops", accountLabel: "ops@acme.com", status: "expired", agents: [{ agentId: "atlas", inExternalChannels: false }, { agentId: "scout", inExternalChannels: true }] }),
    base({ id: "c-bob", name: "Notion", accountLabel: "bob@acme.com", ownerKind: "personal", owner: { userId: "u-bob", departed: false, displayName: "Bob" }, agents: [{ agentId: "penny", inExternalChannels: false }] }),
    base({ id: "c-ada", name: "Notion", accountLabel: "ada@acme.com", ownerKind: "personal", owner: { userId: VIEWER_ID, departed: false, displayName: "Ada" }, agents: [{ agentId: "juno", inExternalChannels: false }] }),
  ],
  membersCanConnect: false,
  personalAccounts: true,
  defaultConnectionId: "c-team",
  agentsSummary: { total: 4, usingDefault: 1, pinned: 2, off: 0, actionNeeded: 0 },
  distribution: { kind: "server_local", publishStatus: "private" },
  viewer: { canManage: true },
};

// A member's App view: only their own personal account, and the account each of their agents uses.
const MEMBER_VIEW: McpAppView = {
  ...VIEW,
  connections: [
    base({ id: "c-ada", name: "Notion", accountLabel: "ada@acme.com", status: "expired", ownerKind: "personal", owner: { userId: VIEWER_ID, departed: false, displayName: "Ada" }, agents: [{ agentId: "juno", inExternalChannels: false }] }),
  ],
  membersCanConnect: true,
  myAgents: [
    { agentId: "juno", account: { kind: "personal", connectionId: "c-ada", name: "Notion", label: "ada@acme.com", ownerUserId: VIEWER_ID, ownerDisplayName: "Ada" } },
    { agentId: "atlas", account: { kind: "shared", name: "Team", label: "team@acme.com" } },
    { agentId: "scout", account: null },
  ],
  defaultConnectionId: null,
  viewer: { canManage: false },
};

// Every warning and error line at once: an account the server refused, and agents left without one.
const ATTENTION_VIEW: McpAppView = {
  ...VIEW,
  connections: [
    base({ id: "c-team", accountLabel: "team@acme.com", isServerDefault: true }),
    base({ id: "c-ops", name: "Ops", accountLabel: "ops@acme.com", status: "error", lastError: "The server refused the token (401 Unauthorized).", agents: [{ agentId: "atlas", inExternalChannels: false }] }),
  ],
  agentsSummary: { total: 4, usingDefault: 1, pinned: 1, noConnection: 1, off: 0, actionNeeded: 1 },
};

const WIDTH: Record<CaseId, number> = { [WIDE_CASE]: 640, [NARROW_CASE]: 360, [MEMBER_CASE]: 640, [ATTENTION_CASE]: 640, [ATTENTION_DARK_CASE]: 640 };

async function noReload() {}

export function McpAppAccountsCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(() => {
    useAuthStore.setState({ user: { id: VIEWER_ID, name: "ada", displayName: "Ada" } } as never);
    useAgentStore.setState({ agents: AGENTS } as never);
    return true;
  });
  if (!ready) return null;
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="p-4" style={{ width: WIDTH[caseId] }}>
        {caseId === MEMBER_CASE
          ? <McpAppMemberAccounts view={MEMBER_VIEW} onReload={noReload} />
          : caseId === ATTENTION_CASE || caseId === ATTENTION_DARK_CASE
            ? (
              <div className="stack-y-6">
                <McpAppConnectionsSection view={ATTENTION_VIEW} canManage onReload={noReload} />
                <McpAppAgentsAttention view={ATTENTION_VIEW} />
              </div>
            )
            : <McpAppConnectionsSection view={VIEW} canManage onReload={noReload} />}
      </div>
    </main>
  );
}
