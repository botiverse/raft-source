import { ListRowGroup } from "@botiverse/raft-ui";
import { useState } from "react";
import type { ManagedMcpAgentAccountView, ManagedMcpServerView } from "@botiverse/raft-shared";
import api from "../src/api/client";
import AgentAppAccessTab from "../src/components/agent/AgentAppAccessTab";
import { AgentMcpAppRow } from "../src/components/agent/AgentMcpAppRow";
import { AGENT_APPS_CONTAINER_CLASS, AGENT_APP_ROWS_CLASS } from "../src/components/agent/agentAppRowLayout";
import { McpAgentConnectionDrawer } from "../src/components/agent/McpAgentConnectionDrawer";
import type { McpConnectionAuthorizationView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";

// The agent profile's Change account dialog (once a drawer) with members' own accounts on (RFC 087 §6, §7.1; design D2),
// for Penny, an agent Bob gave his own Notion account to:
//
// admin: an admin (Ada) opens "Which Notion account should Penny use?" (design agent-change):
// "Uses now: Bob's account · bob@acme.com"; the shared accounts (team@acme.com, the default, "Signed in
// by Alice"; ops@acme.com, "Signed in by Former member") can't be picked over Bob's ("Bob's account comes first…"); Bob's row is chosen and can't be
// picked; Ada's own account and new sign-ins; "A personal account can only be given by the person
// who signed in to it."
//
// creator: Penny's creator (Cara, not an admin) on Notion: one "Shared account" row (the default,
// in use) and no pin; Cara's own account; "Only an admin can choose which shared account Penny uses."
//
// linear: Penny's creator (not an admin) on Linear, where members can't connect their own and the
// only account is the shared default, whose sign-in ran out: its row says so and can't be picked,
// and no one gave Penny their own (design agent-change-linear).

const ADMIN_CASE = "components.mcp-agent-account-drawer.admin";
const CREATOR_CASE = "components.mcp-agent-account-drawer.creator";
const LINEAR_CASE = "components.mcp-agent-account-drawer.linear";
export const MCP_AGENT_ACCOUNT_DRAWER_CASE_IDS = [ADMIN_CASE, CREATOR_CASE, LINEAR_CASE] as const;
type CaseId = (typeof MCP_AGENT_ACCOUNT_DRAWER_CASE_IDS)[number];

const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const PENNY_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const JUNO_ID = "8a1b2c3d-4e5f-4607-8182-930415263748";

const base: McpConnectionAuthorizationView = {
  viewerRole: "server_manager",
  app: { name: "Notion", authKind: "oauth" },
  candidates: [{ connectionId: "c-team", name: "Team", isServerDefault: true, status: "ready" }],
  binding: { present: false, visibleToViewer: false, connectionId: null },
  canAuthorizeNew: true,
  canSetServerDefault: true,
  newConnectionPinnable: true,
  pendingGrant: null,
};

const AUTHORIZATION: Record<CaseId, McpConnectionAuthorizationView> = {
  [ADMIN_CASE]: {
    ...base,
    options: {
      personal: { connections: [{ connectionId: "c-ada", name: "Notion", label: "ada@acme.com", status: "ready", agentIds: [JUNO_ID] }], canConnectPersonal: true },
      shared: {
        connections: [
          { connectionId: "c-team", name: "Team", label: "team@acme.com", status: "ready", agentIds: [], allAgents: true, signedInBy: { userId: "u-alice", departed: false, displayName: "Alice" } },
          { connectionId: "c-ops", name: "Ops", label: "ops@acme.com", status: "ready", agentIds: [JUNO_ID], allAgents: false, signedInBy: { userId: "u-dan", departed: true, displayName: null } },
        ],
        canConnectShared: true,
      },
    },
    account: { kind: "personal", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" },
  },
  [CREATOR_CASE]: {
    ...base,
    viewerRole: "agent_manager",
    canAuthorizeNew: false,
    canSetServerDefault: false,
    newConnectionPinnable: false,
    options: { personal: { connections: [{ connectionId: "c-cara", name: "Notion", label: "cara@acme.com", status: "ready", agentIds: [] }], canConnectPersonal: true } },
    account: { kind: "shared", name: "Team", label: "team@acme.com" },
  },
  [LINEAR_CASE]: {
    ...base,
    viewerRole: "agent_manager",
    canAuthorizeNew: false,
    canSetServerDefault: false,
    newConnectionPinnable: false,
    app: { name: "Linear", authKind: "oauth" },
    candidates: [{ connectionId: "c-eng", name: "eng@acme.com", isServerDefault: true, status: "expired" }],
    options: { personal: { connections: [], canConnectPersonal: false } },
    account: null,
  },
};

function server(caseId: CaseId): ManagedMcpServerView {
  return {
    id: APP_ID,
    name: caseId === LINEAR_CASE ? "Linear" : "Notion",
    authMode: "oauth",
    toolCatalog: [],
    agentConnection: { mode: "default", status: caseId === LINEAR_CASE ? "authorization_expired" : "ready", connectionName: null, grant: "automatic" },
  } as unknown as ManagedMcpServerView;
}

function prime(caseId: CaseId) {
  useAuthStore.setState({ user: { id: caseId === ADMIN_CASE ? "u-ada" : "u-cara" } } as never);
  useAgentStore.setState({ agents: [{ id: PENNY_ID, name: "penny", displayName: "Penny" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  api.get = (async (url: string) => {
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: AUTHORIZATION[caseId] };
    throw new Error(`visual case: unexpected GET ${url}`);
  }) as typeof api.get;
}

const noop = () => {};

export function McpAgentAccountDrawerCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(() => {
    prime(caseId);
    return true;
  });
  if (!ready) return null;
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground" data-visual-case={caseId}>
      <McpAgentConnectionDrawer agentId={PENNY_ID} server={server(caseId)} onClose={noop} onSaved={noop} />
    </main>
  );
}

// The agent profile's Apps rows with members' own accounts on (design p:agent-penny), Penny's MCP Apps:
//
// admin: an admin (Ada) sees each account with its label: "Shared account · team@acme.com",
// "Bob's account · bob@acme.com", "Former member's account · old@acme.com".
//
// creator: Penny's creator (Cara, not an admin) gets no label for an account that isn't hers (Q21):
// "Shared account", "Bob's account", and her own "Your account · cara@acme.com".

const ROWS_ADMIN_CASE = "components.agent-mcp-app-rows.admin";
const ROWS_CREATOR_CASE = "components.agent-mcp-app-rows.creator";
export const AGENT_MCP_APP_ROWS_CASE_IDS = [ROWS_ADMIN_CASE, ROWS_CREATOR_CASE] as const;
type RowsCaseId = (typeof AGENT_MCP_APP_ROWS_CASE_IDS)[number];

const ROWS: Record<RowsCaseId, Array<{ id: string; name: string; account: ManagedMcpAgentAccountView }>> = {
  [ROWS_ADMIN_CASE]: [
    { id: "app-notion", name: "Notion", account: { kind: "shared", connectionId: "c-team", name: "Team", label: "team@acme.com" } },
    { id: "app-linear", name: "Linear", account: { kind: "personal", connectionId: "c-bob", name: "Linear", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" } },
    { id: "app-figma", name: "Figma", account: { kind: "personal", connectionId: "c-old", name: "Figma", label: "old@acme.com", ownerUserId: "u-gone", ownerDisplayName: null } },
  ],
  [ROWS_CREATOR_CASE]: [
    { id: "app-notion", name: "Notion", account: { kind: "shared", name: "Team", label: null } },
    { id: "app-linear", name: "Linear", account: { kind: "personal", name: "Linear", label: null, ownerUserId: "u-bob", ownerDisplayName: "Bob" } },
    { id: "app-figma", name: "Figma", account: { kind: "personal", connectionId: "c-cara", name: "Figma", label: "cara@acme.com", ownerUserId: "u-cara", ownerDisplayName: "Cara" } },
  ],
};

function rowServer(row: (typeof ROWS)[RowsCaseId][number]): ManagedMcpServerView {
  return {
    id: row.id,
    name: row.name,
    authMode: "oauth",
    toolCatalog: [{ name: "search" }, { name: "fetch" }],
    agentConnection: { mode: "default", status: "ready", connectionName: row.account.name, grant: "automatic", account: row.account },
  } as unknown as ManagedMcpServerView;
}

export function AgentMcpAppRowsCase({ caseId }: { caseId: RowsCaseId }) {
  const [ready] = useState(() => {
    useAuthStore.setState({ user: { id: caseId === ROWS_ADMIN_CASE ? "u-ada" : "u-cara" } } as never);
    return true;
  });
  if (!ready) return null;
  return (
    <main className="w-[720px] bg-layer-canvas p-4 font-display text-foreground" data-visual-case={caseId}>
      <div className={AGENT_APPS_CONTAINER_CLASS}>
        <ListRowGroup className={AGENT_APP_ROWS_CLASS}>
          {ROWS[caseId].map((row) => (
            <AgentMcpAppRow key={row.id} server={rowServer(row)} agentName="Penny" canChange onChange={noop} onRevoke={noop} />
          ))}
        </ListRowGroup>
      </div>
    </main>
  );
}

// The agent profile's whole Apps tab as v33 D2 agent-penny draws it (accounts-14): "Apps Penny can use", which account
// each app uses. Linear with no account it can use (its team account's sign-in ran out), Notion on Bob's own account, then Stamp and
// Reminder (Raft Apps: "Signs in as itself"), as an admin (Ada). `.panel`: the same in the 400px agent panel, where
// each row stacks the account under the App and its actions.
// `reasons` (+ `.panel`, #wg-apps-ux:#51): an MCP App per reason the Agent can't use it, its badge in the Apps list's
// words: Linear "Sign-in expired", Notion "Not signed in", Docs (an API key) "Needs an API key", Calendar Helper
// "Turned off".
const TAB_CASE = "components.agent-apps-tab.penny";
const TAB_PANEL_CASE = "components.agent-apps-tab.penny.panel";
const TAB_REASONS_CASE = "components.agent-apps-tab.reasons";
const TAB_REASONS_PANEL_CASE = "components.agent-apps-tab.reasons.panel";
export const AGENT_APPS_TAB_CASE_IDS = [TAB_CASE, TAB_PANEL_CASE, TAB_REASONS_CASE, TAB_REASONS_PANEL_CASE] as const;
type TabCaseId = (typeof AGENT_APPS_TAB_CASE_IDS)[number];

function tabMcpServer(id: string, name: string, connection: Record<string, unknown>, authMode = "oauth"): ManagedMcpServerView {
  return { id, name, authMode, toolCatalog: [], homepageUrl: null, agentConnection: { mode: "default", grant: "automatic", connectionName: null, ...connection } } as unknown as ManagedMcpServerView;
}

function grant(id: string, clientId: string, clientName: string, scopes: string[]) {
  return { id, type: "active", clientId, clientName, clientDescription: `${clientName} for the team.`, clientHomepageUrl: null, clientAgentManifestUrl: null, scopes, createdAt: "2026-11-20T08:17:00.000Z", grantSource: "agent_login" };
}

function primeTab(reasons: boolean) {
  useAuthStore.setState({ user: { id: "u-ada" } } as never);
  useAgentStore.setState({ agents: [{ id: PENNY_ID, name: "penny", displayName: "Penny" }] } as never);
  const servers = reasons
    ? [
      tabMcpServer("app-linear", "Linear", { status: "authorization_expired", account: null }),
      tabMcpServer("app-notion", "Notion", { status: "login_required", account: null }),
      tabMcpServer("app-docs", "Docs", { status: "login_required", account: null }, "headers"),
      tabMcpServer("app-calendar", "Calendar Helper", { status: "disabled", account: null }),
    ]
    : [
      // The server names the account only while it can be used: an expired one arrives as none.
      tabMcpServer("app-linear", "Linear", { status: "authorization_expired", account: null }),
      tabMcpServer("app-notion", "Notion", { status: "ready", account: { kind: "personal", connectionId: "c-bob", name: "Notion", label: "bob@acme.com", ownerUserId: "u-bob", ownerDisplayName: "Bob" } }),
    ];
  const grants = [grant("g-stamp", "stamp", "Stamp", ["openid", "profile"]), grant("g-stamp-2", "stamp", "Stamp", ["agent:event:write"]), grant("g-rem", "reminder", "Reminder", ["agent:notification:write"])];
  api.get = (async (url: string) => {
    if (url === `/mcp/agents/${PENNY_ID}`) return { data: { servers, recommendations: [] } };
    if (url === `/integrations/agents/${PENNY_ID}`) return { data: grants };
    if (url === `/integrations/agents/${PENNY_ID}/events`) return { data: { events: [], nextCursor: null } };
    throw new Error(`visual case: unexpected GET ${url}`);
  }) as typeof api.get;
}

export function AgentAppsTabCase({ caseId }: { caseId: TabCaseId }) {
  const [ready] = useState(() => {
    primeTab(caseId === TAB_REASONS_CASE || caseId === TAB_REASONS_PANEL_CASE);
    return true;
  });
  if (!ready) return null;
  return (
    <main className={`${caseId === TAB_PANEL_CASE || caseId === TAB_REASONS_PANEL_CASE ? "w-[400px]" : "w-[860px]"} flex h-[640px] flex-col bg-layer-canvas font-display text-foreground`} data-visual-case={caseId}>
      <AgentAppAccessTab agentId={PENNY_ID} canManageAgentAccess />
    </main>
  );
}
