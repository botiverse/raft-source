import { useState } from "react";
import api from "../src/api/client";
import { McpConnectAccountDialog } from "../src/components/settings/mcpApps/McpConnectAccountDialog";
import { mcpAppOAuthClientSettings } from "../src/components/settings/mcpApps/managedMcpOAuthClient";
import type { McpAppAccountAgent, McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

// The MCP App "Connect account" dialog (RFC 087 §7.1; design settings-add, m-connect-linear), open,
// for Kirby's review of its OAuth client choice: Whose account is this?, Which agents, then OAuth
// client right above Connect. The admin cases switch to The team's (the case's click); the App has no
// default in them, so All agents is on.
//
// automatic: an App that only registers automatically: no OAuth client section.
// either (+ .dark): an App added by URL: the client dropdown on "Automatic registration".
// either-own-client: the same, switched to "Use a registered client": the redirect URI, Client ID,
//   method, scope and offline access, inline.
// registered (+ .phone, a 390px sheet): a template that takes only a registered client and Raft has
//   none: the fields directly, Connect off until the Client ID is in.
// google-raft-client: Google Docs, where Raft has its own client: the dropdown on "Sign in with Raft
//   (recommended)".
// mode-unavailable: the App's sign-in settings can't be read: the warning, Connect off.
// member-registered: a member's "Use your Linear account" on a registered-only App: they enter
//   their own client (the client belongs to each account).
// team-replaces-default (#proj-apps:#121): Notion while team@acme.com is its default: All agents
//   starts off; the case's second click turns it on, and the info Banner above Connect says it
//   replaces team@acme.com and that Atlas and Scout (they follow the default) move to it.

const AUTOMATIC_CASE = "components.mcp-connect-account.automatic";
const EITHER_CASE = "components.mcp-connect-account.either";
const EITHER_DARK_CASE = "components.mcp-connect-account.either.dark";
const EITHER_OWN_CASE = "components.mcp-connect-account.either-own-client";
const REGISTERED_CASE = "components.mcp-connect-account.registered";
const REGISTERED_PHONE_CASE = "components.mcp-connect-account.registered.phone";
const GOOGLE_CASE = "components.mcp-connect-account.google-raft-client";
const UNAVAILABLE_CASE = "components.mcp-connect-account.mode-unavailable";
const MEMBER_CASE = "components.mcp-connect-account.member-registered";
const REPLACES_DEFAULT_CASE = "components.mcp-connect-account.team-replaces-default";
export const MCP_CONNECT_ACCOUNT_CASE_IDS = [
  AUTOMATIC_CASE,
  EITHER_CASE,
  EITHER_DARK_CASE,
  EITHER_OWN_CASE,
  REGISTERED_CASE,
  REGISTERED_PHONE_CASE,
  GOOGLE_CASE,
  UNAVAILABLE_CASE,
  MEMBER_CASE,
  REPLACES_DEFAULT_CASE,
] as const;
type CaseId = (typeof MCP_CONNECT_ACCOUNT_CASE_IDS)[number];

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const AGENTS = [
  { id: "atlas", name: "atlas", displayName: "Atlas" },
  { id: "scout", name: "scout", displayName: "Scout" },
  { id: "juno", name: "juno", displayName: "Juno" },
];
const row = (agentId: string, overrides: Partial<McpAppAccountAgent> = {}): McpAppAccountAgent => ({
  agentId, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, personalAccount: null, sharedPin: null, ...overrides,
});
const ROWS = [row("atlas"), row("scout", { inExternalChannels: true }), row("juno", { appEnabled: false })];

type Server = McpAppView["server"];
const BASE_SERVER: Server = {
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
};
const LINEAR: Server = { ...BASE_SERVER, endpointUrl: "https://mcp.linear.test/mcp", oauthClientMode: "registered" };

const CASES: Record<CaseId, { appName: string; server: Server; admin: boolean; currentDefault?: string }> = {
  [AUTOMATIC_CASE]: { appName: "Notion", server: { ...BASE_SERVER, oauthClientMode: "automatic" }, admin: true },
  [EITHER_CASE]: { appName: "Notion", server: BASE_SERVER, admin: true },
  [EITHER_DARK_CASE]: { appName: "Notion", server: BASE_SERVER, admin: true },
  [EITHER_OWN_CASE]: { appName: "Notion", server: BASE_SERVER, admin: true },
  [REGISTERED_CASE]: { appName: "Linear", server: LINEAR, admin: true },
  [REGISTERED_PHONE_CASE]: { appName: "Linear", server: LINEAR, admin: true },
  [GOOGLE_CASE]: {
    appName: "Google Docs",
    server: { ...BASE_SERVER, endpointUrl: "https://docsmcp.googleapis.com/mcp/v1", oauthClientMode: "registered", raftOAuthClient: true },
    admin: true,
  },
  [UNAVAILABLE_CASE]: { appName: "Notion", server: { ...BASE_SERVER, oauthClientMode: null }, admin: true },
  [MEMBER_CASE]: { appName: "Linear", server: LINEAR, admin: false },
  [REPLACES_DEFAULT_CASE]: { appName: "Notion", server: BASE_SERVER, admin: true, currentDefault: "team@acme.com" },
};

function prime() {
  useAuthStore.setState({ user: { id: "u-ada", name: "ada", displayName: "Ada" } } as never);
  useAgentStore.setState({ agents: AGENTS } as never);
  api.get = (async (url: string) => {
    if (url === `/mcp/apps/${APP_ID}/account-agents`) return { data: { appId: APP_ID, personalAccounts: true, agents: ROWS } };
    if (url === "/mcp/oauth/client-metadata") return { data: { redirect_uris: ["https://raft.example/api/mcp/oauth/callback"] } };
    throw new Error(`visual case: unexpected GET ${url}`);
  }) as typeof api.get;
}

const noop = () => {};

export function McpConnectAccountDialogCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(() => {
    prime();
    return true;
  });
  if (!ready) return null;
  const { appName, server, admin, currentDefault = null } = CASES[caseId];
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground" data-visual-case={caseId}>
      <McpConnectAccountDialog
        appId={APP_ID}
        appName={appName}
        canConnectShared={admin}
        currentDefault={currentDefault}
        clientSettings={mcpAppOAuthClientSettings(server)}
        error=""
        starting={false}
        waiting={false}
        blockedUrl={null}
        onOpenSignInPage={noop}
        onCancelSignIn={noop}
        onConnect={noop}
        onClose={noop}
      />
    </main>
  );
}
