import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import { APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { MarketplaceListing, MarketplaceListingId, McpAppListItem } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { InstallAppCardDialog } from "../src/components/actions/InstallAppCardDialog";
import { AppsRowHarness } from "./AppsRowHarness";
import { MARKETPLACE_LISTINGS_PATH } from "../src/features/apps/discoverListings";
import type { MarketplaceOAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The Apps page's Discover scope (features/apps/IntegrationsSection.tsx,
// variant "page") over fixture answers to its reads, with no app shell
// around it. The page opens on Discover from its address (`?tab=discover`,
// set before the router mounts: VisualTestingCases' route priming).
// `admin`: an owner; "Recommended for {server}" (Stamp) on top, then "All
// apps": the same card as Yours in its Discover variant, Add on what this
// Server hasn't added, Added on what it has. `member-no-discover`: a member
// following the same link: members have no Discover (R15), so the page
// shows Yours alone, read-only, with no scope switch.
// `detail`: the owner opened Retro Board, a Raft App not added (A2): its
// details (the page's side panel) with Add under its name; `detail.expand`:
// the same with the panel's Expand pressed. `service-detail`: the owner
// opened Linear, a connected service not added (R40): description, who makes
// it and Information, no Tools. `install-confirm`: the owner pressed Retro
// Board's Add on its card: its install confirmation (MarketplaceInstallConfirm),
// not its details. The cases' interactions in sharedCases.json press the
// card or its Add, as a person would.
// `.narrow`: a 360px window, one column. `.dark`: the dark theme.

export const APPS_DISCOVER_CASE_IDS: readonly string[] = [
  "screens.apps.discover.admin",
  "screens.apps.discover.admin.dark",
  "screens.apps.discover.admin.narrow",
  "screens.apps.discover.member-no-discover",
  "screens.apps.discover.member-no-discover.narrow",
  "screens.apps.discover.detail",
  "screens.apps.discover.detail.narrow",
  "screens.apps.discover.detail.expand",
  "screens.apps.discover.service-detail",
  "screens.apps.discover.service-detail.dark",
  "screens.apps.discover.service-detail.narrow",
  "screens.apps.discover.install-confirm",
  "screens.apps.discover.install-confirm.narrow",
  // #wg-apps-ux:#24 (Discover App detail): Retro Board and Tracker with a full profile, Chinese copy, agent text on.
  // `b24.admin`: an owner opens Retro Board (not added); `b24.member`: a member follows its link
  // (`?marketplace_app=`, members have no Discover); `b24.added`: an owner opens Tracker (added) from Discover.
  "screens.apps.discover.b24.admin",
  "screens.apps.discover.b24.member",
  "screens.apps.discover.b24.added",
  // #wg-apps-ux:#29: the chat card's Install app dialog (InstallAppCardDialog) for Retro Board, over the same page,
  // its card bound to Retro Board's current set (so nothing reads as stale).
  "screens.apps.discover.b24.chat-install",
  // #wg-apps-ux:#24: Retro Board's details' Add opens the same add confirmation as its card's Add, over the details.
  "screens.apps.discover.b24.detail-confirm",
  // Apps audit list-05 (v33 B1 add-notion): Linear's card Add opens "Add Linear" (account type, which agents, Sign in
  // with Linear), with the Server flag mcp_personal_accounts on.
  "screens.apps.discover.add-service",
];

/** Where these cases open: the Apps page, on Discover. */
export const APPS_DISCOVER_CASE_PATH = `/s/${fixtureData.server.slug}/apps`;

const AT = "2026-10-01T00:00:00.000Z";

/** A Raft App on the Marketplace (GET /integrations/marketplace), added here or not. */
function raftApp(id: string, name: string, description: string, publisher: string, fields: Partial<MarketplaceOAuthClientRecord> = {}): MarketplaceOAuthClientRecord {
  return {
    id,
    serverId: "visual-publisher-server",
    clientId: id,
    appType: "third_party_global",
    publishStatus: "published",
    category: "Productivity & Collaboration",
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
    official: false,
    purpose: "",
    installationId: null,
    installStatus: null,
    botGrant: null,
    installedAt: null,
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

type Listing = MarketplaceListing<MarketplaceOAuthClientRecord>;

function appListing(record: MarketplaceOAuthClientRecord, bucket: Listing["installBucket"]): Listing {
  return {
    id: `app:${record.id}` as MarketplaceListingId,
    kind: "app",
    name: record.name,
    description: record.description,
    logoUrl: record.logoUrl,
    category: record.category,
    installBucket: bucket,
    publishedAt: AT,
    installed: !!record.installedAt,
    publisherName: record.publisherServerName,
    app: record,
  };
}

function serviceListing(templateKey: string, name: string, description: string, publisherName: string | null, installed: boolean, bucket: Listing["installBucket"]): Listing {
  return {
    id: `mcp:${templateKey}` as MarketplaceListingId,
    kind: "mcp",
    templateKey,
    name,
    description,
    logoUrl: null,
    category: "Productivity & Collaboration",
    homepageUrl: `https://${templateKey}.example.com`,
    publisherName,
    installBucket: bucket,
    publishedAt: AT,
    installed,
  };
}

/** The fixture Server: Tracker and Notion added, the rest not; Stamp (Raft's, not added) is recommended. */
function fixtureAnswers() {
  const stamp = raftApp("visual-stamp", "Stamp", "Connect GitHub: agents push code and open pull requests; you review and merge.", "Raft", {
    // The recommendation is by this client ID, in the official registry.
    clientId: "stamp",
    official: true,
    serverId: "raft-official",
    category: "Developer Tools",
    marketplaceInstallBadge: { kind: "bucket", bucket: "1k_plus" },
  });
  const tracker = raftApp("visual-tracker", "Tracker", "Track bugs and feature requests from chat.", "Acme", {
    installationId: "visual-tracker-install",
    installStatus: "active",
    installedAt: AT,
  });
  const retro = raftApp("visual-retro", "Retro Board", "Runs team retros: collects notes, groups them, and posts a summary card.", "Acme Studio");
  const workbench = raftApp(
    "visual-workbench",
    "Customer Relationship and Revenue Operations Workbench for Enterprise Teams",
    "Find any account, contact or opportunity, read its whole history, draft the follow-up and log the call, without leaving the conversation you are in.",
    "Customer Relationship and Revenue Operations Software Incorporated",
  );
  const listings: Listing[] = [
    appListing(stamp, "1k_plus"),
    appListing(tracker, "10_plus"),
    serviceListing("visual-notion", "Notion", "Search and edit your team's pages.", "Notion", true, "100_plus"),
    serviceListing("visual-linear", "Linear", "Create issues, update their status and organize cycles.", "Linear", false, "100_plus"),
    appListing(retro, "10_plus"),
    serviceListing("visual-postgres", "Postgres", "Run read-only queries on your database.", null, false, null),
    appListing(workbench, null),
  ];
  const notion: McpAppListItem = {
    kind: "mcp",
    id: "visual-notion-app",
    name: "Notion",
    description: "Search and edit your team's pages.",
    logoUrl: null,
    homepageUrl: null,
    category: "Productivity & Collaboration",
    distribution: "server_local",
    source: { kind: "template", templateKey: "visual-notion", maintainedByRaft: true, publisherName: "Notion" },
    status: { health: "reachable", toolCount: 12, connectionCount: 1, actionNeeded: 0, defaultConnectionStatus: null },
  };
  return { marketplace: [stamp, tracker, retro, workbench], listings, services: [notion] };
}

/**
 * #wg-apps-ux:#24: Retro Board (not added) and Tracker (added) with everything a Marketplace App may declare: a
 * one-line "when to use", login scopes, data groups and events, a bot, agent text, setup, privacy policy, support,
 * examples. The rest of the Discover fixture stays.
 */
function b24Answers() {
  const base = fixtureAnswers();
  const profile = {
    allowedScopes: ["openid", "profile", "identity", "agent:read", "agent:event:write"],
    appNotificationGroups: ["channel", "agent"],
    appNotificationEvents: ["server.public_channel_created", "agent.status_changed"],
    enableBot: true,
    promptTextRevisionId: "visual-text-rev-3",
    marketplaceInstallBadge: { kind: "bucket", bucket: "10_plus" },
  } satisfies Partial<MarketplaceOAuthClientRecord>;
  const retro = raftApp("visual-retro", "Retro Board", "收集团队复盘的便签，自动按主题分组；会后把总结和待办发回频道，并提醒负责的 Agent 跟进。", "Acme Studio", {
    ...profile,
    whenToUse: "开复盘会、收集团队反馈时用",
    homepageUrl: "https://retro.example.com",
    privacyPolicyUrl: "https://retro.example.com/privacy",
    supportUrl: "mailto:help@retro.example.com",
    returnUrl: "https://auth.retro.example.com/oauth/callback",
    setupUrl: "https://retro.example.com/setup",
    setupDescription: "连接你的看板，选择复盘模板。",
    dataAccessSummary: "只保存复盘便签和总结，会后 30 天删除；不保存聊天内容。",
    examples: ["帮我们开一场本周的复盘", "把上次复盘的待办列出来"],
    bot: { offered: true, grant: "pending", handle: "retro" },
  });
  const tracker = raftApp("visual-tracker", "Tracker", "在聊天里记录 bug 和需求，自动关联到负责的人和 Agent，进度变了就在频道里说一声。", "Acme", {
    ...profile,
    whenToUse: "记录 bug、跟进需求时用",
    homepageUrl: "https://tracker.example.com",
    privacyPolicyUrl: "https://tracker.example.com/privacy",
    supportUrl: "https://tracker.example.com/help",
    returnUrl: "https://tracker.example.com/callback",
    dataAccessSummary: "保存工单标题、状态和负责人；不保存聊天内容。",
    examples: ["把这个问题记成 bug", "我名下还有哪些没关的工单"],
    installationId: "visual-tracker-install",
    installStatus: "active",
    installedAt: AT,
    bot: { offered: true, grant: "granted", handle: "tracker" },
    botGrant: "granted",
  });
  const swap = (record: MarketplaceOAuthClientRecord) => (record.id === retro.id ? retro : record.id === tracker.id ? tracker : record);
  return {
    marketplace: base.marketplace.map(swap),
    listings: base.listings.map((listing) => (listing.kind === "app" ? { ...listing, description: swap(listing.app).description, app: swap(listing.app) } : listing)),
    services: base.services,
    tracker,
  };
}

function primeAppsDiscover(caseId: string, primeShell: () => void) {
  primeShell();
  if (caseId.includes(".member")) {
    const { current, servers } = useServerStore.getState();
    if (current) {
      const asMember = { ...current, role: "member" as const };
      useServerStore.setState({ current: asMember, servers: servers.map((server) => (server.id === asMember.id ? asMember : server)) });
    }
  }
  const b24 = caseId.includes(".b24.");
  const { marketplace, listings, services } = b24 ? b24Answers() : fixtureAnswers();
  forgetMarketplaceRecords();
  api.get = (async (url: string) => {
    if (b24 && url === "/integrations/clients/visual-retro/prompt-text") return { data: { pending: null } };
    if (b24 && url === "/integrations/marketplace/visual-tracker/install/app-notifications") {
      return { data: {
        installation_id: "visual-tracker-install", status: "active", approved_request_revision_id: null,
        requested_groups: ["channel", "agent"], requested_events: ["server.public_channel_created", "agent.status_changed"],
        approved_groups: ["channel", "agent"], subscribed_events: ["server.public_channel_created", "agent.status_changed"],
        effective_groups: ["channel", "agent"], effective_events: ["server.public_channel_created", "agent.status_changed"],
        grant_revision: 1, subscription_revision: 1, app_review_pending: false, approval_required: false,
        requested_scopes: ["openid", "profile", "identity", "agent:read", "agent:event:write"],
        approved_scopes: ["openid", "profile", "identity", "agent:read", "agent:event:write"],
      } };
    }
    if (url === "/integrations/marketplace") return { data: marketplace };
    if (url === MARKETPLACE_LISTINGS_PATH) return { data: { items: listings, total: listings.length, nextCursor: null } };
    if (url === "/integrations/clients") return { data: [] };
    if (url === "/integrations/overview") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: services } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    // How each listing's template signs in, which the add dialog reads first.
    if (url === "/mcp/app-templates") {
      return { data: { templates: [
        { key: "visual-notion", authKind: "oauth", endpointUrl: "https://mcp.notion.com/mcp", oauthClientMode: "either" },
        { key: "visual-linear", authKind: "oauth", endpointUrl: "https://mcp.linear.app/mcp", oauthClientMode: "either" },
        { key: "visual-postgres", authKind: "headers", endpointUrl: "https://mcp.postgres.example.com/mcp", oauthClientMode: "either" },
      ] } };
    }
    return { data: [] };
  }) as typeof api.get;
  // The agent-text consent flag reads as off (on for #24's cases: its install sends the agent text's revision). The add
  // dialog's case has MCP App accounts on, so it asks the account type.
  const addService = caseId.includes(".add-service");
  api.post = (async (url: string) => (b24 && url === "/feature-flags/evaluate"
    ? { data: { evaluations: [{ key: APP_PROMPT_TEXT_CONSENT_FEATURE_FLAG_KEY, enabled: true }] } }
    : addService && url === "/feature-flags/evaluate"
      ? { data: { evaluations: [{ key: MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, enabled: true }] } }
      : { data: { enabled: false } })) as typeof api.post;
}

/** The chat card's action as the server prepared it for Retro Board: bound to its raw name, its set and its text revision. */
const CHAT_INSTALL_ACTION = {
  type: "integration:install_marketplace_app",
  clientId: "visual-retro",
  clientKey: "visual-retro",
  clientName: "Retro Board",
  // SHA-256 of the raw name "Retro Board".
  clientNameSha256: "fab4f8be1ae28096f1758fad010545784b7433c6d6b97c31b2445dbcfc64672b",
  agentId: "visual-agent-atlas",
  agentName: "Atlas",
  scopes: ["openid", "profile"],
  installScopes: ["openid", "profile", "identity", "agent:read", "agent:event:write"],
  installGroups: ["channel", "agent"],
  installTextRevisionId: "visual-text-rev-3",
} as unknown as Parameters<typeof InstallAppCardDialog>[0]["action"];
const noop = () => {};

/** The chat card's Add, standing in for the card: the case's interaction presses it, so the dialog opens from a
 *  pointer press as it does in chat (focus moved by a click draws no ring; mounted with no input before it, it would). */
function ChatInstallOpener() {
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const openDialog = useCallback(() => setOpen(true), []);
  const closeDialog = useCallback(() => setOpen(false), []);
  return (
    <>
      <div className="fixed bottom-4 left-4">
        <Button type="button" variant="default" size="md" data-testid="visual-chat-card-add" onClick={openDialog}>
          {formatMessage({ id: "apps.card.add" })}
        </Button>
      </div>
      {open ? (
        <InstallAppCardDialog action={CHAT_INSTALL_ACTION} messageId="visual-message" onClose={closeDialog} onExecuted={noop} />
      ) : null}
    </>
  );
}

export function AppsDiscoverCase({ caseId, primeShell }: { caseId: string; primeShell: () => void }) {
  useMemo(() => primeAppsDiscover(caseId, primeShell), [caseId, primeShell]);
  // The whole window: the page fills it, as it fills the app shell's main column.
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-full w-full overflow-hidden">
        {/* In MainLayout's row, where an App's details are a column beside the list. */}
        <AppsRowHarness>
          <IntegrationsSection variant="page" />
        </AppsRowHarness>
        {caseId.endsWith(".chat-install") ? <ChatInstallOpener /> : null}
      </div>
    </main>
  );
}
