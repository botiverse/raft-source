import { useState } from "react";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AppAuthorizationsTab } from "../src/features/settings/appAuthorizations/AppAuthorizationsTab";
import type { McpAccountRow, McpAccountsView } from "../src/components/settings/mcpApps/mcpAppApi";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import type { LinkPreviewChoices } from "../src/store/linkPreviewChoicesStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";

// Settings › App authorizations (App detail v6; formerly Authorized accounts, RFC 087 Q5; design
// settings, the Members' accounts mock): the real AppAuthorizationsTab, its reads answered here
// (GET /mcp/accounts, GET /integrations/link-preview-consents) and the Server flag
// mcp_personal_accounts on: Link previews, then the accounts.
//
// As an admin (Alice) of Acme sees it while the Server flag is on (wide, narrow; English):
//
// - Link previews: Gmail on, Linear off, Notion on (by name; a switch doesn't move its row).
// - Accounts you connected: Gmail alice@acme.com, Atlas; Edit agents, Disconnect, ⋯ (Sign in again).
//   No Type badge in any part (App detail v6: the part says whose the account is).
// - Shared accounts: Notion team@acme.com, Atlas and Scout (Scout in an external channel); Linear
//   eng@acme.com, the default ("All agents", "Some use their own account"), its sign-in expired
//   (Sign in again beside Edit agents and View app); Sentry "Ops key", an API key that needs its key
//   again: no Sign in again, "Fix it from Sentry's page in Apps." and View app (the App's details, on Accounts).
// - Members' accounts: Gmail and Linear signed in by Bob Chen, Notion by a member who left
//   ("Former member"); Disconnect only.
//
// wide: 720px, four columns. narrow: 360px, one account per line (R35).
//
// As a member (Cindy) sees it, the v6 design's 设置 › 应用授权 frame (shots 19-21), in Chinese:
// Link previews Hands on, Sentry off, Stamp on; Connected accounts GitHub cindyz (Atlas, Scout),
// Linear cindyz@acme.com (Penny), Notion "Acme 工作区" (Juno). panel: the 400px side panel
// (fine pointer). expanded: the panel expanded, 1040px. phone: 390px.
//
// guest: a guest (Gus) at 390px, in English: Link previews alone (Gmail on, Linear off, Notion on),
// no accounts, the flag on.

const WIDE_CASE = "components.authorized-accounts.wide";
const NARROW_CASE = "components.authorized-accounts.narrow";
const PANEL_CASE = "components.app-authorizations.panel";
const EXPANDED_CASE = "components.app-authorizations.expanded";
const PHONE_CASE = "components.app-authorizations.phone";
const GUEST_CASE = "components.app-authorizations.guest";
export const AUTHORIZED_ACCOUNTS_CASE_IDS = [WIDE_CASE, NARROW_CASE, PANEL_CASE, EXPANDED_CASE, PHONE_CASE, GUEST_CASE] as const;
type CaseId = (typeof AUTHORIZED_ACCOUNTS_CASE_IDS)[number];
const MEMBER_CASES: ReadonlySet<CaseId> = new Set([PANEL_CASE, EXPANDED_CASE, PHONE_CASE]);

const VIEWER_ID = "u-alice";
const GMAIL = { id: "app-gmail", name: "Gmail", logoUrl: null };
const LINEAR = { id: "app-linear", name: "Linear", logoUrl: null };
const NOTION = { id: "app-notion", name: "Notion", logoUrl: null };
const SENTRY = { id: "app-sentry", name: "Sentry", logoUrl: null };
const AGENTS = [
  { id: "atlas", name: "atlas", displayName: "Atlas" },
  { id: "scout", name: "scout", displayName: "Scout" },
  { id: "penny", name: "penny", displayName: "Penny" },
  { id: "juno", name: "juno", displayName: "Juno" },
];
const ALICE = { userId: VIEWER_ID, departed: false, displayName: "Alice" };
const BOB = { userId: "u-bob", departed: false, displayName: "Bob Chen" };
const CAROL = { userId: "u-carol", departed: true, displayName: null };

const row = (overrides: Partial<McpAccountRow> & Pick<McpAccountRow, "connectionId" | "app">): McpAccountRow => ({
  name: null,
  label: null,
  kind: "personal",
  owner: ALICE,
  signedInBy: ALICE,
  status: "ready",
  allAgents: false,
  agents: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  ...overrides,
});

const VIEW: McpAccountsView = {
  mine: [row({ connectionId: "c-alice", app: GMAIL, label: "alice@acme.com", agents: [{ agentId: "atlas", inExternalChannels: false }] })],
  shared: [
    row({ connectionId: "c-team", app: NOTION, label: "team@acme.com", kind: "shared", authKind: "oauth", owner: null, agents: [{ agentId: "atlas", inExternalChannels: false }, { agentId: "scout", inExternalChannels: true }] }),
    row({ connectionId: "c-eng", app: LINEAR, label: "eng@acme.com", kind: "shared", authKind: "oauth", owner: null, allAgents: true, status: "expired" }),
    row({ connectionId: "c-sentry", app: SENTRY, name: "Ops key", kind: "shared", authKind: "headers", owner: null, status: "needs_auth", agents: [{ agentId: "juno", inExternalChannels: false }] }),
  ],
  members: [
    row({ connectionId: "c-bob-gmail", app: GMAIL, label: "bob@acme.com", owner: BOB, signedInBy: BOB, agents: [{ agentId: "penny", inExternalChannels: false }, { agentId: "juno", inExternalChannels: false }] }),
    row({ connectionId: "c-bob-linear", app: LINEAR, label: "bob@acme.com", owner: BOB, signedInBy: BOB, agents: [{ agentId: "penny", inExternalChannels: false }] }),
    row({ connectionId: "c-carol", app: NOTION, label: "carol@acme.com", owner: CAROL, signedInBy: CAROL }),
  ],
  personalAccounts: true,
};

const CINDY = { userId: "u-cindy", departed: false, displayName: "Cindy" };
const GITHUB = { id: "app-github", name: "GitHub", logoUrl: null };
const MEMBER_VIEW: McpAccountsView = {
  mine: [
    row({ connectionId: "c-cindy-github", app: GITHUB, label: "cindyz", owner: CINDY, signedInBy: CINDY, agents: [{ agentId: "atlas", inExternalChannels: false }, { agentId: "scout", inExternalChannels: false }] }),
    row({ connectionId: "c-cindy-linear", app: LINEAR, label: "cindyz@acme.com", owner: CINDY, signedInBy: CINDY, agents: [{ agentId: "penny", inExternalChannels: false }] }),
    row({ connectionId: "c-cindy-notion", app: NOTION, label: "Acme 工作区", owner: CINDY, signedInBy: CINDY, agents: [{ agentId: "juno", inExternalChannels: false }] }),
  ],
  personalAccounts: true,
};

// GET /integrations/link-preview-consents: the Apps the viewer answered the first-view prompt for,
// each with its link-preview origin, whose host the row's text names ("hands.build links expand into cards").
const AT = "2026-11-10T00:00:00.000Z";
const previewApp = (id: string, name: string) => ({ id, name, icon: null });
const ADMIN_PREVIEWS: LinkPreviewChoices = {
  allowed: [
    { app: previewApp("app-gmail", "Gmail"), origin: "https://mail.google.com", granted_at: AT },
    { app: previewApp("app-notion", "Notion"), origin: "https://www.notion.so", granted_at: AT },
  ],
  declined: [{ app: previewApp("app-linear", "Linear"), origin: "https://linear.app", declined_at: AT }],
};
const MEMBER_PREVIEWS: LinkPreviewChoices = {
  allowed: [
    // #proj-apps:#159: an App registered for more domains, named "and N more".
    { app: previewApp("app-hands", "Hands"), origin: "https://hands.build", additional_origins: ["https://hands.dev", "https://new.hands.build"], granted_at: AT },
    { app: previewApp("app-stamp", "Stamp"), origin: "https://stamp.build", granted_at: AT },
  ],
  declined: [{ app: previewApp("app-sentry", "Sentry"), origin: "https://sentry.io", declined_at: AT }],
};

const WIDTH: Record<CaseId, number> = { [WIDE_CASE]: 720, [NARROW_CASE]: 360, [PANEL_CASE]: 400, [EXPANDED_CASE]: 1040, [PHONE_CASE]: 390, [GUEST_CASE]: 390 };

const VIEWERS = {
  admin: { user: { id: VIEWER_ID, name: "alice", displayName: "Alice" }, accounts: VIEW, previews: ADMIN_PREVIEWS },
  member: { user: { id: CINDY.userId, name: "cindyz", displayName: "Cindy" }, accounts: MEMBER_VIEW, previews: MEMBER_PREVIEWS },
  // The page never reads a guest's accounts.
  guest: { user: { id: "u-gus", name: "gus", displayName: "Gus" }, accounts: null, previews: ADMIN_PREVIEWS },
};

function roleOf(caseId: CaseId): keyof typeof VIEWERS {
  if (caseId === GUEST_CASE) return "guest";
  return MEMBER_CASES.has(caseId) ? "member" : "admin";
}

export function AuthorizedAccountsCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(() => {
    const role = roleOf(caseId);
    const viewer = VIEWERS[role];
    useAuthStore.setState({ user: viewer.user } as never);
    useAgentStore.setState({ agents: AGENTS } as never);
    const server = { id: "server-acme", name: "Acme", slug: "acme", role };
    useServerStore.setState({ servers: [server], current: server } as never);
    setServerFeatureFlagForTests(server.id, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
    api.get = (async (url: string) => {
      if (url === "/mcp/accounts" && viewer.accounts) return { data: viewer.accounts };
      if (url === "/integrations/link-preview-consents") return { data: viewer.previews };
      return { data: [] };
    }) as typeof api.get;
    return true;
  });
  if (!ready) return null;
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="p-4" style={{ width: WIDTH[caseId] }}>
        <AppAuthorizationsTab />
      </div>
    </main>
  );
}
