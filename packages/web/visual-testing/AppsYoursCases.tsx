import { useMemo } from "react";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { McpAppListItem, McpAppStatusReason } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import type { MarketplaceOAuthClientRecord, OAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The Apps page's Yours scope (features/apps/IntegrationsSection.tsx,
// variant "page") over fixture answers to the four reads it makes, with no
// app shell around it: the page's head, its toolbar (Yours / Discover, the
// search, the origin filter, Add app; no view switch) and the cards.
// `admin`: an owner, a mix of Apps, one whose update waits (first, with
// Review). `member`: the same Server read by a member (no Add, no state, no
// button). `no-match`: the owner's list with a search and an origin that
// match nothing; the case's interactions in sharedCases.json type the search
// and pick the origin, as a person would: the page takes no starting filters.
// An App built here names its maker when the Server's people have them
// (Deploy bot: the owner) and says "Built in-house" alone when they left (Draft tool).
// `.narrow`: a 360px window, one column. `.dark`: the dark theme.
// `reasons` (+ `.member`, #wg-apps-ux:#51): the same Server whose connected services each can't be used for one
// reason (`status.reason`, every viewer's): Notion's sign-in expired, Linear never signed in, Docs without an API
// key, Team wiki's server not answering, Calendar Helper turned off, Sentry fine. The owner gets each one's step
// (Sign in again, Sign in, Add key); a member the same words with no button. Its job sets the window (1280, 390) and
// the language (en, zh-cn).
// `screens.apps.build.*` (#wg-apps-ux:#54, v7 part 5 E1): the owner's page with Add app open (`menu`), then
// Build your own (`dialog`, empty), what it should do typed and Builder picked (`dialog.filled`), Start refused
// because the agent can't join a channel here (`dialog.error`), and a server with no agents (`dialog.no-agents`).
// The cases' clicks open them; the job sets the window and the theme.

const VIEWS = ["admin", "member", "no-match"] as const;
const SIZES = ["", ".narrow"] as const;
const THEMES = ["", ".dark"] as const;

export const APPS_YOURS_CASE_IDS: readonly string[] = [
  ...VIEWS.flatMap((view) => SIZES.flatMap((size) => THEMES.map((theme) => `screens.apps.yours.${view}${size}${theme}`))),
  "screens.apps.build.menu",
  "screens.apps.build.dialog",
  "screens.apps.build.dialog.filled",
  "screens.apps.build.dialog.error",
  "screens.apps.build.dialog.no-agents",
  // Apps audit list-02 (v33 B1 mcp-url, mcp-tools): Add ▸ Connect with an MCP URL, the address checked: what it found,
  // its tools, the account type and Sign in with Feishu (MCP App accounts on).
  "screens.apps.yours.add-mcp-url",
  // #wg-apps-ux:#58 mcp-08: the same check's tools with what each does, in the dark theme, on a desktop and at 390.
  "screens.apps.yours.add-mcp-url.dark",
  "screens.apps.yours.add-mcp-url.phone.dark",
  // list-02: the same check of a server that says what it is (its title, description, website and an icon): the name
  // is its title, its description under the name (three lines at most), the tile still its initial. Desktop and 390.
  "screens.apps.yours.add-mcp-url.suggested",
  "screens.apps.yours.add-mcp-url.suggested.phone",
  "screens.apps.yours.reasons",
  "screens.apps.yours.reasons.member",
];

const HERE = fixtureData.server.id;
const AT = "2026-10-01T00:00:00.000Z";

function record(id: string, name: string, description: string, fields: Partial<OAuthClientRecord> = {}): OAuthClientRecord {
  return {
    id,
    serverId: "visual-publisher-server",
    clientId: id,
    appType: "third_party_global",
    publishStatus: "published",
    category: "Developer Tools",
    dataAccessSummary: null,
    publishRejectionReason: null,
    name,
    description,
    whenToUse: null,
    homepageUrl: `https://${id}.example.com`,
    returnUrl: `https://${id}.example.com/callback`,
    agentManifestUrl: null,
    allowedScopes: ["openid", "profile"],
    logoUrl: null,
    humanMarketplaceVisible: true,
    enableBot: false,
    createdByUserId: "visual-publisher",
    createdAt: AT,
    updatedAt: AT,
    ...fields,
  };
}

/** Another Server's App installed here (GET /integrations/marketplace). */
function installed(id: string, name: string, description: string, publisher: string, fields: Partial<MarketplaceOAuthClientRecord> = {}): MarketplaceOAuthClientRecord {
  return {
    ...record(id, name, description),
    official: false,
    purpose: "",
    installationId: `${id}-install`,
    installStatus: "active",
    botGrant: null,
    installedAt: AT,
    marketplaceInstallBadge: { kind: "none" },
    publisherName: null,
    publisherServerName: publisher,
    privateShared: false,
    appNotificationGroups: [],
    appNotificationEvents: [],
    appNotificationReviewPending: false,
    appNotificationPendingRevisionId: null,
    appNotificationPendingGroups: [],
    appNotificationPendingEvents: [],
    ...fields,
  };
}

/** An App built on this Server (GET /integrations/clients). */
function builtHere(id: string, name: string, description: string, fields: Partial<OAuthClientRecord> = {}): OAuthClientRecord {
  return record(id, name, description, {
    serverId: HERE,
    appType: "server_local",
    publishStatus: "private",
    humanMarketplaceVisible: false,
    createdByUserId: fixtureData.humans.owner.id,
    ...fields,
  });
}

function service(id: string, name: string, description: string, kind: "url" | "template", reason?: McpAppStatusReason | null): McpAppListItem {
  return {
    kind: "mcp",
    id,
    name,
    description,
    logoUrl: null,
    homepageUrl: null,
    category: "Productivity & Collaboration",
    distribution: "server_local",
    source: { kind, templateKey: kind === "template" ? id : null, maintainedByRaft: kind === "template", publisherName: null },
    // No default account to read: the card's normal state.
    status: { health: "reachable", toolCount: 12, connectionCount: 1, actionNeeded: 0, defaultConnectionStatus: null, ...(reason !== undefined ? { reason } : {}) },
  };
}

/** The `reasons` cases' connected services: one per reason, then one that can be used. */
const REASON_SERVICES: McpAppListItem[] = [
  { ...service("visual-notion", "Notion", "Search and edit your team's pages.", "template", "sign_in_expired"), source: { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" } },
  { ...service("visual-linear-mcp", "Linear", "Create issues, update status and organize cycles.", "template", "needs_sign_in"), source: { kind: "template", templateKey: "linear", maintainedByRaft: true, publisherName: "Linear" } },
  { ...service("visual-docs", "Docs", "The team's docs search, connected by its address.", "url", "needs_api_key"), endpointHost: "docs.acme.dev" },
  { ...service("visual-wiki", "Team wiki", "The team's own wiki, connected by its address.", "url", "unreachable"), endpointHost: "wiki.acme.dev" },
  service("visual-calendar", "Calendar Helper", "Posts calendar cards in chat to help people find a time.", "template", "disabled"),
  { ...service("visual-sentry", "Sentry", "See errors and releases, and triage issues.", "template", null), source: { kind: "template", templateKey: "sentry", maintainedByRaft: true, publisherName: "Sentry" } },
];

/** The fixture Server's Apps. The server marks what waits (`needsAdminReview`) for App managers only. */
function fixtureAnswers(manager: boolean) {
  const marketplace: MarketplaceOAuthClientRecord[] = [
    installed("visual-stamp", "Stamp", "Connect GitHub: agents push code and open pull requests; you review and merge.", "Raft", {
      official: true,
      marketplaceInstallBadge: { kind: "bucket", bucket: "1k_plus" },
    }),
    installed("visual-linear", "Linear", "Plan work, track issues and keep the roadmap in one place.", "Linear", {
      marketplaceInstallBadge: { kind: "bucket", bucket: "100_plus" },
    }),
    installed("visual-figma", "Figma", "Read files and comments, and post design updates.", "Figma", {
      permissionApprovalRequired: true,
      ...(manager ? { needsAdminReview: true } : {}),
    }),
    installed("visual-ledger", "Ledger", "Expense reports for the finance team.", "Acme Finance", {
      publishStatus: "private",
      humanMarketplaceVisible: false,
      privateShared: true,
    }),
    installed(
      "visual-workbench",
      "Customer Relationship and Revenue Operations Workbench for Enterprise Teams",
      "Find any account, contact or opportunity, read its whole history, draft the follow-up and log the call, without leaving the conversation you are in.",
      "Customer Relationship and Revenue Operations Software Incorporated",
      { marketplaceInstallBadge: { kind: "bucket", bucket: "10_plus" } },
    ),
  ];
  const clients: OAuthClientRecord[] = [
    builtHere("visual-deploys", "Deploy bot", "Posts each deploy to #releases.", { installationId: "visual-deploys-install", installStatus: "active" }),
    // Its maker is no longer among the Server's people.
    builtHere("visual-draft", "Draft tool", "A tool this server is still building.", { createdByUserId: "visual-human-left" }),
  ];
  const services = [
    service("visual-notion", "Notion", "Search and edit your team's pages.", "template"),
    service("visual-wiki", "Team wiki", "The team's own wiki, connected by its address.", "url"),
  ];
  return { marketplace, clients, services };
}

function primeAppsYours(caseId: string, primeShell: () => void) {
  primeShell();
  const member = caseId.includes(".member");
  if (member) {
    const { current, servers } = useServerStore.getState();
    if (current) {
      const asMember = { ...current, role: "member" as const };
      useServerStore.setState({ current: asMember, servers: servers.map((server) => (server.id === asMember.id ? asMember : server)) });
    }
  }
  // The Server's people, as the app shell has read them: who made an App built here.
  const owner = fixtureData.humans.owner;
  useServerStore.setState({ members: [{
    userId: owner.id,
    email: owner.email,
    name: owner.name,
    displayName: owner.displayName,
    description: owner.description,
    avatarUrl: null,
    role: "owner",
    joinedAt: AT,
  }] });
  // Build your own's agents: three of the fixture's (none for `.no-agents`).
  const buildAgents = caseId.includes(".no-agents") ? [] : [fixtureData.agents.builder, fixtureData.agents.cindy, fixtureData.agents.productUx].map((agent) => ({
    id: agent.id, name: agent.name, displayName: agent.displayName, avatarUrl: agent.avatar, description: agent.description,
    status: "active", serverRole: agent.serverRole, deletedAt: null, inMemberLists: true, assistantOwnerUserId: null,
  }));
  useAgentStore.setState({ agents: buildAgents, agentActivities: {}, loading: false, loadAgents: async () => {} } as never);
  const fixture = fixtureAnswers(!member);
  const { marketplace, clients } = fixture;
  const services = caseId.includes(".reasons") ? REASON_SERVICES : fixture.services;
  forgetMarketplaceRecords();
  api.get = (async (url: string) => {
    if (url === "/integrations/marketplace") return { data: marketplace };
    if (url === "/integrations/clients") return { data: clients };
    if (url === "/integrations/overview") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: services } };
    // Discover's count in the scope.
    if (url === "/integrations/marketplace/listings") return { data: { items: [], total: 24, nextCursor: null } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    return { data: [] };
  }) as typeof api.get;
  // The agent-text consent flag reads as off. The MCP URL case: MCP App accounts on, and the address's check.
  const addByUrl = caseId.includes(".add-mcp-url");
  const buildRefused = caseId.includes(".build.dialog.error");
  api.post = (async (url: string) => {
    if (buildRefused && url === "/channels") {
      throw Object.assign(new Error("Request failed with status code 400"), { response: { status: 400, data: { code: "agent_not_in_server", error: "Agent not found in this server" } } });
    }
    if (addByUrl && url === "/feature-flags/evaluate") return { data: { evaluations: [{ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, enabled: true }] } };
    if (addByUrl && url === "/mcp/probe") {
      return { data: {
        endpointUrl: "https://mcp.feishu.cn/v1/mcp",
        outcome: "oauth",
        latencyMs: 120,
        serverInfo: { protocolVersion: "2025-06-18", name: "Feishu" },
        tools: {
          count: 9,
          names: ["search_docs", "read_doc", "create_doc", "update_doc", "list_events", "create_event", "list_chats", "send_message", "search_users"],
          // What each does, in the server's words (#wg-apps-ux:#58 mcp-08); one long description shows the two-line cut,
          // one tool has none (the name alone).
          items: [
            { name: "search_docs", description: "Search docs, sheets and wiki pages the signed-in person can see, by keyword, owner or date, and return each match's title, link and last editor so a later call can open it." },
            { name: "read_doc", description: "Read a document's content" },
            { name: "create_doc", title: "Create a document" },
            { name: "update_doc", description: "Update a document's content" },
            { name: "list_events", description: "List calendar events" },
            { name: "create_event" },
            { name: "list_chats", description: "List chats" },
            { name: "send_message", description: "Send a message to a chat" },
            { name: "search_users", description: "Search people in the workspace" },
          ],
        },
        oauth: { issuer: "https://open.feishu.cn", registration: "dcr", scopes: [] },
        // As the server sends it; the web keeps neither the instructions nor the icon's address (mcpSuggestionForWeb).
        ...(caseId.includes(".suggested") ? { suggested: {
          name: "feishu-mcp",
          title: "Feishu Workspace",
          description: "Search and edit Feishu docs, sheets and calendars as the person who signs in. It follows the workspace's sharing settings and admin policies, and logs every change it makes so a teammate can see what an agent did.",
          instructions: "Call search_docs before read_doc.",
          websiteUrl: "https://www.feishu.cn/",
          iconUrl: "https://www.feishu.cn/favicon.png",
        } } : {}),
      } };
    }
    return { data: { enabled: false } };
  }) as typeof api.post;
}

export function AppsYoursCase({ caseId, primeShell }: { caseId: string; primeShell: () => void }) {
  useMemo(() => primeAppsYours(caseId, primeShell), [caseId, primeShell]);
  // The whole window: the page fills it, as it fills the app shell's main column.
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-full w-full flex-col overflow-hidden">
        <IntegrationsSection variant="page" />
      </div>
    </main>
  );
}
