import { useState } from "react";
import api from "../src/api/client";
import { McpConnectAccountDialog } from "../src/components/settings/mcpApps/McpConnectAccountDialog";
import type { McpConnectAccountApp } from "../src/components/settings/mcpApps/mcpAccountView";
import { mcpAppOAuthClientSettings } from "../src/components/settings/mcpApps/managedMcpOAuthClient";
import type { McpAppAccountAgent, McpAppView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

// The MCP App "Connect account" dialog (RFC 087 §7.1; design settings-add, m-connect-linear, v33 C2
// connect-notion), open, for Kirby's review of its OAuth client choice: the head (the App's icon, who
// runs its server and where, what agents do with it), Whose account is this? (Team account first),
// Which agents, then the OAuth client where one must be chosen (else a collapsed Advanced) above Sign in with {App}. The admin cases switch to Team
// account (the case's click); the App has no account in them (so the title is "Connect a {App}
// account") and no default, so All agents is on.
//
// automatic: an App that only registers automatically: no OAuth client section.
// either (+ .dark): an App added by URL: it registers itself, so no OAuth client choice, only a
//   collapsed Advanced at the end (cindyz / AppFather, accounts-08).
// either-own-client: the same, Advanced opened and "Use a registered client" ticked: the redirect URI,
//   Client ID, method, scope and offline access, inline.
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
// desktop (#proj-desktop:#64): Notion in Raft Desktop, where the sign-in can't finish: the notice in place of the
//   account type, agents and client, Close and Open in browser.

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
const DESKTOP_CASE = "components.mcp-connect-account.desktop";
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
  DESKTOP_CASE,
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
  [DESKTOP_CASE]: { appName: "Notion", server: BASE_SERVER, admin: true },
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

/** What the head says of each App: who runs its server, where, and what its agents do with an account. */
const SUMMARY: Record<string, string> = {
  Notion: "Agents can search, read, and edit pages the account can see.",
  Linear: "Agents can file, update, and comment on issues the account can see.",
  "Google Docs": "Agents can read and edit documents the account can open.",
};
function appOf(appName: string, server: Server, hasAccount: boolean): McpConnectAccountApp {
  return { logoUrl: null, maker: appName, host: new URL(server.endpointUrl).hostname, summary: SUMMARY[appName] ?? null, firstAccount: !hasAccount, manualClientRequired: false };
}

export function McpConnectAccountDialogCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(() => {
    prime();
    // Raft Desktop's preload marks the page (one case per page).
    if (caseId === DESKTOP_CASE) (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, openInSystemBrowser: noop };
    return true;
  });
  if (!ready) return null;
  const { appName, server, admin, currentDefault = null } = CASES[caseId];
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground" data-visual-case={caseId}>
      <McpConnectAccountDialog
        appId={APP_ID}
        appName={appName}
        app={appOf(appName, server, currentDefault !== null)}
        canConnectShared={admin}
        currentDefault={currentDefault}
        clientSettings={mcpAppOAuthClientSettings(server)}
        error=""
        starting={false}
        waiting={false}
        blocked={null}
        inBrowser={false}
        onOpenSignInPage={noop}
        onCancelSignIn={noop}
        onConnect={noop}
        onClose={noop}
      />
    </main>
  );
}
