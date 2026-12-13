import { useMemo } from "react";
import api from "../src/api/client";
import type { McpModelAccountsView } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import type { McpAppView, McpServerSuggestionWire } from "../src/components/settings/mcpApps/mcpAppApi";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import type { MarketplaceOAuthClientRecord, OAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { MCP_ACCOUNT_MODEL_FLAG_KEY, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { AppsRowHarness } from "./AppsRowHarness";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// An installed App's detail (App detail v6, IntegrationsSection's installed
// detail) over the Apps page, opened by the page's own link
// (`?installed_app=<id>`, the case's variant prop), over fixture answers to
// every read it makes. The states follow the design's (v6 artifact):
// `ok`: Hands, its bot added, card buttons allowed, link previews on.
// `pending`: Hands with an update to approve (a new login scope, a new data group and a dropped one, new agent
// text and a changed card-button address: the design's) and setup to finish on its site; its bot not added.
// `pending.review`: its update's Review pressed by the case's interaction, the review dialog (D17).
// `ok.remove`: `ok`'s Remove Hands pressed by the case's interaction, Remove Hands from …? (D23): every line applies
// (its cards answer, its account is added, it has agent text).
// `config`: Stamp, official (Raft decides its card buttons), setup to finish.
// `member`: `ok` read by a member. `own`: an App made on this Server and
// installed here (card buttons on by default, no Uninstall; D22: the notice and the tabs, Overview shown).
// `own.tabs`, `own.access`, `own.cards`, `own.sharing`: `own` with its Listing, Sign-in and permissions, Cards and links
// or Sharing tab pressed by the case's interaction (the editor's sections in the panel; Listing with its one-line
// description and Privacy's What it keeps, Cards and links with its link previews' domain and paths, read-only,
// #wg-apps-ux:#42); `own.tabs.en`: the Listing tab in English, beside v33 E2 app-ff-listing; `own.cards.none`: Cards
// and links of an App that registered no link previews (its card-button read a 404: the one line); `own.access.phone`
// on a phone; `own.phone.en` the phone in English, keyboard focus moved onto an unselected tab (the case's
// `press` steps); `own.phone.long-handle` the phone with its account's handle long (its row's title wraps and is
// read whole; the state follows it inline). `own.access.redirects`: Sign-in and permissions' Redirect URLs (build-11), its second
// URL typed as the first with its host in capitals: flagged on its box as a duplicate. `own.sharing.links`: Sharing of the
// App shared by link (build-14): Who can install it, Only this server off (another server has it), and its Share links,
// northwind used and installed (Remove app), contoso waiting (Revoke); `.phone` on a 390px phone (the table fits, no sideways
// scroll). `own.settings`: `own` in Settings › Applications (no row): the centred dialog, its info Banner and tabs.
// The details are a column of the row beside the list (the detail column's 400px, its seam on the left), in the
// row MainLayout lays out (AppsRowHarness); `.expand`: its Expand pressed by the case's interaction in
// sharedCases.json (the column fills the row, the list a 160px strip that fades at its edge; light only).
// `.narrow` (ok only): a desktop window whose row is under 720px (700px here), where the details cover the list
// with Back. `.phone`: a 390px window, where the details are the page. `.dark`: the dark theme.
// `agents.*` (#wg-apps-ux:#20): `ok` on a server of thirty agents, where "Who can use it" keeps one card, Available
// to with a summary and "Choose agents" (App detail v6 now: the card and Edit, the range in Edit's dialog), instead of the list. `agents.many`: All agents, three turned off.
// `agents.dialog`: its Edit pressed by the case's interaction (the list's dialog, with its search; on a
// phone the sheet).
// `agents.pending`: Selected agents, six on, five asking to sign in: three wait on the detail, "2 more waiting".
// `mcp.*` (#wg-apps-ux:#21): an MCP App's details in the same panel, opened by its own address
// (`?mcp_app=visual-notion`, `&app_tab=sharing` for Sharing, the variant's props): Notion, added
// from Raft's list, with two tools, a shared account (the default) and Bob's own, two agents of four on.
// `mcp.overview`: Overview in v6's order (what it is, its Accounts, Who can use it, its vouch behind Edit, its
// Tools, Basic information, Remove); `mcp.accounts`: the same Overview, its Accounts in view; `mcp.sharing`: that
// tab; `mcp.member`: a member's Overview (one tab so no tab row, their own accounts, no Edit, Who can use it or
// Remove); `mcp.phone`: the Overview as the page on a phone;
// `mcp.dark`: the Overview in the dark theme. `mcp.edit`: the Overview's Edit pressed by the case's interaction (the
// profile and the MCP server as fields, Cancel and Save in the footer). `mcp.url`: Docs, connected by its URL with
// an API key (`?mcp_app=visual-docs`): its address and header names as facts, a shared key account, and Delete
// (not Remove) at the end.
// `mcp.accounts.*` (#proj-apps:#121, Kirby's mock v2): Overview's Accounts with a second team account, ops@acme.com
// (not the default, no agents), beside team@acme.com (the default, marked Default) and Bob's own: three columns,
// Account · Agents · actions, whose account it is under each name and no Type column. `.dark`, `.phone`: the same
// in the dark theme and as the page on a 390px phone. `.make-default`: ops@acme.com's ⋯ then Make default pressed
// by the case's interaction: the question names Cindy, the one agent following the default, moving from
// team@acme.com. `.remove-default`: team@acme.com's ⋯ then Remove default: Cindy is left without an account,
// Keep default beside the warning Remove default. `.make-default-expired`: ops@acme.com's sign-in ran out and its
// ⋯ is open: Make default first, disabled, with "Sign in again first" as its second line (Kirby).
// `mcp.signin`: Notion added and never signed in, no account and no default (staging's Notion, accounts-03), as an
// owner: its Tools say to sign in first, not that the server is down, and the check's English isn't shown.
// #wg-apps-ux:#51, the server's reason (`health.reason`, every viewer's): `mcp.signin.member` the same read by a member
// ("Not signed in", who can fix it: an admin, or they with their own account); `mcp.expired`: the default team
// account's sign-in ran out ("Sign-in expired" over the tools; its row "Signed in by Bob · needs Bob to sign in again",
// "Signed in 3 days ago"), and a second team account, ops@acme.com, whose signer left ("The person who signed in has
// left · an admin needs to sign in again"); `mcp.expired.member`: a member's view of it (the reason, no signer);
// `mcp.apikey`: Docs (`?mcp_app=visual-docs`) with no key ("Needs an API key"). The `mcp.down*` cases carry
// `unreachable`. Their job sets the window (1280, 390) and the language (en, zh-cn).
// `mcp.signin.model*` (#proj-workspace:#507): `mcp.signin` with the account model on (Server flag
// `mcp_account_model`): 账号 with no account yet; `.step`: the notice's 登录 pressed by the case's interaction, which opens
// 账号's own 连接 Notion 账号 with 共享账号 chosen (not a jump to 账号). At 1440 and on a 390px phone (`.phone`, the sheet).

const STATES = ["ok", "pending", "config", "member", "own"] as const;
const MCP_PREFIX = "screens.apps.detail.mcp.";
const MCP_CASE_IDS = [
  "overview", "accounts", "accounts.dark", "accounts.phone", "accounts.make-default", "accounts.remove-default", "accounts.make-default-expired", "sharing", "member", "phone", "dark", "edit", "url",
  // #wg-apps-ux:#23: the MCP server section's states (Notion's fourteen tools; its server unreachable; Docs' Edit).
  "tools", "tools.dark", "tools.phone", "tools.phone.dark", "tools.member", "tools.member.phone", "tools.expand",
  "down", "down.dark", "down.phone", "down.member", "down.member.phone", "url.edit", "url.phone",
  // accounts-03: Notion added from Discover and never signed in (no account, no default): its check can't sign in.
  "signin",
  // #wg-apps-ux:#51: the server's reasons, as an owner and a member.
  "signin.member", "expired", "expired.member", "apikey",
  // #wg-apps-ux:#58 mcp-10: the notice at the top of Overview on a phone and in the dark theme.
  "signin.phone", "signin.dark", "signin.member.phone", "expired.phone", "expired.dark",
  // #proj-workspace:#507: the account model's 账号 under the notice, and the notice's 登录 pressed.
  "signin.model", "signin.model.phone", "signin.model.step", "signin.model.step.phone",
  // list-02 (zh-cn, as its neighbours): Docs, still named after its handshake ("Docs MCP") with no description, website
  // or logo, whose server calls itself Acme Docs and suggested an icon: the notice under the head, what Use its details
  // fills in (name, description, website and icon), its button on the notice's first line; `.edit`, Edit pressed: Use
  // the server's icon beside the logo (no notice while editing).
  "suggested", "suggested.edit",
].map((name) => `${MCP_PREFIX}${name}`);
/** The `mcp.tools*` and `mcp.down*` cases: Notion's whole catalogue; `down`: its server not answering. */
const MCP_TOOLS_PREFIX = `${MCP_PREFIX}tools`;
const MCP_DOWN_PREFIX = `${MCP_PREFIX}down`;
/** The `mcp.signin*` cases: no account at all, so the check answered "MCP OAuth is not connected". */
const MCP_SIGNIN_PREFIX = `${MCP_PREFIX}signin`;
/** The `mcp.signin.model*` cases: the account model on, 账号 with no account (#proj-workspace:#507). */
const MCP_SIGNIN_MODEL_PREFIX = `${MCP_PREFIX}signin.model`;
/** The `mcp.accounts.*` cases: a second team account, and the account-agents rows a default change names. */
const MCP_ACCOUNTS_PREFIX = `${MCP_PREFIX}accounts`;
/** The `mcp.accounts.*` case whose second team account's sign-in ran out. */
const MCP_OPS_EXPIRED = `${MCP_PREFIX}accounts.make-default-expired`;
/** The `mcp.expired*` cases: the default team account's sign-in ran out (#wg-apps-ux:#51). */
const MCP_EXPIRED_PREFIX = `${MCP_PREFIX}expired`;
/** `mcp.apikey`: Docs with no key. */
const MCP_APIKEY = `${MCP_PREFIX}apikey`;
/** The `mcp.suggested*` cases: Docs' server says what it is (list-02). */
const MCP_SUGGESTED_PREFIX = `${MCP_PREFIX}suggested`;
type DetailState = typeof STATES[number];
const SIZES = ["", ".phone"] as const;
const THEMES = ["", ".dark"] as const;

export const APP_DETAIL_CASE_IDS: readonly string[] = [
  ...STATES.flatMap((state) => [
    ...SIZES.flatMap((size) => THEMES.map((theme) => `screens.apps.detail.${state}${size}${theme}`)),
    `screens.apps.detail.${state}.expand`,
  ]),
  "screens.apps.detail.ok.narrow",
  "screens.apps.detail.pending.review",
  "screens.apps.detail.pending.review.dark",
  "screens.apps.detail.ok.remove",
  "screens.apps.detail.own.tabs",
  "screens.apps.detail.own.tabs.en",
  "screens.apps.detail.own.navicon",
  "screens.apps.detail.own.access",
  "screens.apps.detail.own.access.phone",
  "screens.apps.detail.own.access.redirects",
  "screens.apps.detail.own.phone.en",
  "screens.apps.detail.own.phone.long-handle",
  "screens.apps.detail.own.cards",
  "screens.apps.detail.own.cards.none",
  "screens.apps.detail.own.sharing",
  "screens.apps.detail.own.sharing.links",
  "screens.apps.detail.own.sharing.links.phone",
  "screens.apps.detail.own.settings",
  "screens.apps.detail.agents.many",
  "screens.apps.detail.agents.many.phone",
  "screens.apps.detail.agents.dialog",
  "screens.apps.detail.agents.dialog.phone",
  "screens.apps.detail.agents.pending",
  ...MCP_CASE_IDS,
];

/** Cases where the App registered no link previews: its card-button read is a 404, as the server answers. */
const NO_LINK_PREVIEWS = "screens.apps.detail.own.cards.none";
/** Sharing of the App once shared by link: its used and waiting links (GET …/share-links, slock #17634). */
const SHARED_BY_LINK = "screens.apps.detail.own.sharing.links";
// Days before now, so the dates read as the design's ("Nov 10") whatever the year the shots are taken.
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
const SHARE_LINKS = {
  links: [{
    id: "visual-link-contoso", clientId: "visual-standup", targetServerSlug: "contoso", expiresAt: daysAgo(-27), revokedAt: null,
    consumedAt: null, lastUsedAt: null, createdAt: daysAgo(3), updatedAt: daysAgo(3),
  }],
  usedLinks: [{ id: "visual-link-northwind", targetServerSlug: "northwind", consumedAt: daysAgo(6), installed: true, installedAt: daysAgo(6) }],
  serverOnly: { available: false, blockedBy: ["installed_elsewhere"] },
};

/** Settings › Applications: the details as its dialog, no row. */
const IN_SETTINGS = "screens.apps.detail.own.settings";

/** `own.phone` whose account has a long handle (the audit's @vault-staging-rehearsal): its row's title wraps, never "Posts as …". */
const LONG_HANDLE = "screens.apps.detail.own.phone.long-handle";
/**
 * #proj-apps:#152: the Listing tab (English) of an App with a logo and a navigation bar icon: under Logo, the
 * Navigation bar icon slot, its preview what Raft draws on a light and a dark rail item (not the file), Change and
 * Remove.
 */
const NAV_ICON = "screens.apps.detail.own.navicon";
const NAV_ICON_LOGO = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="9" fill="#3e63dd"/><path d="M12 14h16M12 20h16M12 26h10" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>')}`;
/** As the server stores one: white with the shape's alpha, 2 of 24 units clear a side. */
const NAV_ICON_MONOCHROME = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><path d="M5 6h14M5 12h14M5 18h9"/></svg>')}`;

/** The `agents.*` cases: Hands on a server of thirty agents. */
const MANY_AGENTS = "screens.apps.detail.agents.";

/** The `.narrow` case's row: under 720px on a desktop window. */
const NARROW_ROW_WIDTH = 700;

const HERE = fixtureData.server.id;
const AT = "2026-11-03T04:00:00.000Z";
const AGENT_IDS = [fixtureData.agents.cindy.id, fixtureData.agents.productUx.id, fixtureData.agents.builder.id, fixtureData.agents.kmpExpert.id];

function stateOf(caseId: string): DetailState {
  return STATES.find((state) => caseId.startsWith(`screens.apps.detail.${state}`)) ?? "ok";
}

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
    homepageUrl: `https://${id.replace("visual-", "")}.build`,
    returnUrl: `https://${id.replace("visual-", "")}.build/callback`,
    agentManifestUrl: null,
    allowedScopes: ["openid", "profile"],
    logoUrl: null,
    humanMarketplaceVisible: true,
    enableBot: true,
    createdByUserId: "visual-publisher",
    createdAt: AT,
    updatedAt: AT,
    // An owner's read: every agent's switch is theirs (a member's read: viewedBy).
    agentAccess: { allAgents: true, agentIds: AGENT_IDS, exceptAgentIds: [], switchableAgentIds: AGENT_IDS },
    ...fields,
  };
}

function installed(id: string, name: string, description: string, publisher: string, fields: Partial<MarketplaceOAuthClientRecord> = {}): MarketplaceOAuthClientRecord {
  return {
    ...record(id, name, description),
    official: false,
    purpose: "",
    installationId: `${id}-install`,
    installStatus: "active",
    botGrant: "granted",
    installedAt: AT,
    marketplaceInstallBadge: { kind: "none" },
    publisherName: null,
    publisherServerName: publisher,
    privateShared: false,
    appNotificationGroups: ["server", "agent"],
    appNotificationEvents: [],
    appNotificationReviewPending: false,
    appNotificationPendingRevisionId: null,
    appNotificationPendingGroups: [],
    appNotificationPendingEvents: [],
    ...fields,
  };
}

const HANDS_ABOUT = "Agent 把改好的分支交给 Hands，Hands 在 GitHub 上用 Agent 自己的名字开 PR，跑完 review 后把结果卡片发回频道。贴 hands.build 的链接时，聊天里直接显示 PR 的状态。";
const STAMP_ABOUT = "Stamp 是 Agent 交代码的地方。Agent 推一个分支、用自己的名字开 PR；Stamp 在频道里发 review 卡片，大家在卡片上或 stamp.build 上批准，Stamp 再去 GitHub 合并。";
const OWN_ABOUT = "每天早上私信成员问进展，把回答汇总成一张卡片发到 #standup。";

/** The agent text Hands' update changes (the design's): When to use gains words. */
const handsText = (id: string, whenToUse: string) => ({
  id, revision: 1, state: "active", name: "Hands", description: "Hands opens pull requests and runs code reviews on GitHub for agents on this server.",
  when_to_use: whenToUse, created_at: AT, reviewed_at: AT, reject_reason: null,
});

const installState = (approvalRequired: boolean) => ({
  installation_id: "visual-install",
  status: "active",
  approved_request_revision_id: "perm-1",
  // The update (the design's): it asks to notify agents and to read public channels, and no longer reads computers.
  requested_groups: approvalRequired ? ["server", "agent", "channel"] : ["server", "agent"],
  requested_events: [],
  requested_scopes: approvalRequired ? ["openid", "profile", "agent:read", "agent:notification:write"] : ["openid", "profile"],
  approved_scopes: approvalRequired ? ["openid", "profile", "agent:read"] : ["openid", "profile"],
  new_scopes: approvalRequired ? ["agent:notification:write"] : [],
  approved_groups: approvalRequired ? ["server", "agent", "computer"] : ["server", "agent"],
  subscribed_events: [],
  effective_groups: ["server", "agent"],
  effective_events: [],
  grant_revision: 1,
  subscription_revision: 1,
  app_review_pending: false,
  approval_required: approvalRequired,
  // Approve update's 4th kind (#16559): the card-button address changed after this Server allowed it.
  action_endpoint: approvalRequired
    ? { state: "endpoint_changed", current: "https://hands.build/raft/actions", allowed: "https://hands.build/actions" }
    : { state: "allowed", current: "https://hands.build/actions", allowed: "https://hands.build/actions" },
  ...(approvalRequired ? {
    prompt_text: {
      confirmed: handsText("text-1", "Use it when someone asks for a PR or a review."),
      current: handsText("text-2", "Use it when someone asks for a PR, a review, or the CI result of a PR."),
      confirmation_required: true,
    },
  } : {}),
});

const MANY_AGENT_NAMES = [
  "DD", "Elon", "Rosie", "Atlas", "Bugen", "Mira", "Scout", "Pika", "Juno", "Rook",
  "Kirby", "Nova", "Wug", "Iris", "Otto", "Quill", "Sage", "Tide", "Vela", "Wren",
  "Yuki", "Zara", "Echo", "Fern", "Gale", "Hale", "Ivy", "Jade", "Kite", "Lumi",
];
const manyAgentId = (name: string) => `visual-agent-${name.toLowerCase()}`;
const MANY_AGENT_IDS = MANY_AGENT_NAMES.map(manyAgentId);
const OFF_IN_ALL = ["DD", "Elon", "Rosie"].map(manyAgentId);
const ON_IN_SELECTED = ["Atlas", "Bugen", "Mira", "Scout", "Pika", "Juno"].map(manyAgentId);
const ASKING = ["Kirby", "Nova", "Wug", "Iris", "Otto"].map(manyAgentId);

/** The thirty agents' store records, oldest first, made by this Server's owner. */
function manyAgentRecords() {
  const owner = fixtureData.humans.owner;
  return MANY_AGENT_NAMES.map((name, index) => ({
    id: manyAgentId(name), name: name.toLowerCase(), displayName: name, avatarUrl: `pixel:random:${name.toLowerCase()}`, description: null,
    status: "active", model: "sonnet", runtime: "claude", serverRole: null, reasoningEffort: null, executionMode: "byoc",
    envVars: null, machineId: null, creatorType: "user", creatorId: owner.id,
    creator: { type: "human", id: owner.id, name: owner.name, displayName: owner.displayName ?? owner.name, avatarUrl: null },
    createdAgents: [], deletedAt: null, createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
  }));
}

/** Hands' access on the thirty agents: All agents with three turned off, or (`pending`) Selected agents with six on. */
function manyAgentAccess(pending: boolean) {
  const on = pending ? ON_IN_SELECTED : MANY_AGENT_IDS.filter((id) => !OFF_IN_ALL.includes(id));
  return {
    allAgents: false,
    mode: pending ? "selected" as const : "all" as const,
    agentIds: on,
    exceptAgentIds: MANY_AGENT_IDS.filter((id) => !on.includes(id)),
    turnedOff: pending ? [] : OFF_IN_ALL.map((agentId) => ({ agentId, at: AT, byAdmin: true, byUserId: fixtureData.humans.owner.id })),
    switchableAgentIds: MANY_AGENT_IDS,
  };
}

/** The record as `member` reads it: the fixture agents are none of theirs, so no switch is. */
function viewedBy<T extends OAuthClientRecord>(app: T, member: boolean): T {
  return member && app.agentAccess ? { ...app, agentAccess: { ...app.agentAccess, switchableAgentIds: [] } } : app;
}

function answers(state: DetailState) {
  const member = state === "member";
  const hands = installed("visual-hands", "Hands", HANDS_ABOUT, "Botiverse", {
    whenToUse: "在 GitHub 上替 Agent 开 PR、跑 review，结果发回聊天。",
    dataAccessSummary: "PR、review 记录，和你连给它的 GitHub 仓库。",
    // The design's profile (D3, D16b): Try asking, the privacy policy and support.
    privacyPolicyUrl: "https://hands.build/privacy",
    supportUrl: "https://hands.build/help",
    examples: ["给登录测试不稳定的问题开个 PR", "昨天那个 PR 的 review 结果怎么样？"],
    bot: state === "pending" ? { offered: true, grant: "pending", handle: "hands" } : { offered: true, grant: "granted", handle: "hands", agentId: "visual-hands-bot" },
    botGrant: state === "pending" ? "pending" : "granted",
    setupUrl: state === "pending" ? "https://hands.build/setup" : null,
    setupDescription: state === "pending" ? "连接你的 GitHub 组织。连好之前，Hands 开不了 PR。" : null,
    permissionApprovalRequired: state === "pending",
    ...(state === "pending" ? { needsAdminReview: true } : {}),
  });
  const stamp = installed("visual-stamp", "Stamp", STAMP_ABOUT, "Raft", {
    whenToUse: "Agent 推分支、开 PR，大家在卡片上批准后合并。",
    dataAccessSummary: "PR、review，和你连给它的 GitHub 仓库。",
    official: true,
    bot: { offered: true, grant: "granted", handle: "stamp", agentId: "visual-stamp-bot" },
    setupUrl: "https://stamp.build/setup",
    setupDescription: "绑定要用的 GitHub 仓库。绑好之前，Agent 开不了 PR。",
  });
  const own = record("visual-standup", "Standup Notes", OWN_ABOUT, {
    serverId: HERE,
    appType: "server_local",
    publishStatus: "private",
    humanMarketplaceVisible: false,
    createdByUserId: fixtureData.humans.owner.id,
    installationId: "visual-standup-install",
    installStatus: "active",
    bot: { offered: true, grant: "granted", handle: "standup", agentId: "visual-standup-bot" },
    whenToUse: "每天早上问进展，汇总发到 #standup。",
    // v33 E2 app-ff-signin's two redirect URLs (#17632): the main one, then a local one.
    returnUrl: "https://standup.acme.dev/auth/raft/callback",
    returnUrls: ["https://standup.acme.dev/auth/raft/callback", "http://localhost:5173/auth/raft/callback"],
    // v6 17-own-expand's one line under its name, on its card.
    summary: "每天早上收集大家的进展，发到 #standup。",
    dataAccessSummary: "每天的进展和汇总。",
  });
  const appId = state === "config" ? "visual-stamp" : state === "own" ? "visual-standup" : "visual-hands";
  const cardButtons = state === "config" ? { card_buttons: null }
    : state === "own" ? {
        // The registration's link previews, as the admin read gives them (slock #17622).
        origin: "https://standup.acme.dev",
        paths: ["/standups/", "/teams/"],
        card_buttons: { mode: "own_server", state: "on", action_endpoint: "https://standup.acme.dev/actions", changed_at: null, changed_by: null },
      }
    : {
        card_buttons: {
          mode: "allow",
          state: state === "pending" ? "endpoint_changed" : "allowed",
          action_endpoint: state === "pending" ? "https://hands.build/raft/actions" : "https://hands.build/actions",
          allowed_action_endpoint: "https://hands.build/actions",
          changed_at: AT,
          changed_by: { type: "human", id: "visual-jzm", name: "jzm" },
        },
      };
  return {
    member,
    appId,
    marketplace: [hands, stamp].map((app) => viewedBy(app, member)),
    clients: [viewedBy(own, member)],
    cardButtons,
    approval: state === "pending",
  };
}

const MCP_AGENT_IDS = [fixtureData.agents.cindy.id, fixtureData.agents.productUx.id, fixtureData.agents.builder.id, fixtureData.agents.kmpExpert.id];

function mcpConnection(id: string, label: string, fields: Partial<McpAppView["connections"][number]> = {}): McpAppView["connections"][number] {
  return {
    id, name: "Notion", authKind: "oauth", isServerDefault: false, status: "ready", accountLabel: label, hasConfiguredOAuthClient: false,
    headerNames: [], lastCheckedAt: AT, lastError: null, createdAt: AT, ownerKind: "shared", owner: null, agents: [], ...fields,
  };
}

/**
 * Notion as an MCP App added from Raft's list, as an owner (or, `member`, a member) reads it; `withOps`: a second
 * team account, `opsExpired`: whose sign-in ran out.
 */
function mcpNotionView(member: boolean, withOps = false, opsExpired = false): McpAppView {
  const shared = mcpConnection("visual-notion-team", "team@acme.com", { isServerDefault: true, signedInBy: { userId: fixtureData.humans.owner.id, departed: false, displayName: fixtureData.humans.owner.displayName } });
  const bob = mcpConnection("visual-notion-bob", "bob@acme.com", {
    ownerKind: "personal", owner: { userId: fixtureData.humans.designer.id, departed: false, displayName: fixtureData.humans.designer.displayName },
    agents: [{ agentId: fixtureData.agents.productUx.id, inExternalChannels: false }],
  });
  return {
    id: "visual-notion",
    rootAppId: null,
    kind: "mcp",
    sections: ["profile", "mcp_server", "connections", "agents", "distribution", "danger"],
    profile: { name: "Notion", description: "让 Agent 搜索、读取和更新团队的 Notion 页面与数据库。", homepageUrl: "https://www.notion.so", logoUrl: null, category: "Productivity", whenToUse: "查资料、写会议纪要、更新项目页面。" },
    source: { kind: "template", templateKey: "notion", maintainedByRaft: true, publisherName: "Notion" },
    server: {
      endpointUrl: "https://mcp.notion.com/mcp", transport: "streamable_http", authKind: "oauth", requiredHeaderNames: [],
      serverInfo: { protocolVersion: "2025-06-18", name: "Notion MCP" }, authProbe: null,
      health: { status: "reachable", checkedAt: new Date(Date.now() - 20 * 60_000).toISOString(), error: null, latencyMs: 182 },
      toolCount: 2, tools: [{ name: "search", title: "Search" }, { name: "fetch", title: "Fetch page" }], enabled: true,
    },
    connections: member ? [] : withOps ? [shared, mcpConnection("visual-notion-ops", "ops@acme.com", { name: "Ops", status: opsExpired ? "expired" : "ready" }), bob] : [shared, bob],
    membersCanConnect: true,
    personalAccounts: true,
    myAgents: [],
    defaultConnectionId: member ? null : shared.id,
    agentsSummary: { total: 4, usingDefault: 2, pinned: 0, noConnection: 0, off: 2, actionNeeded: 0 },
    agentAccess: { allAgents: false, agentIds: MCP_AGENT_IDS.slice(0, 2), exceptAgentIds: MCP_AGENT_IDS.slice(2), switchableAgentIds: member ? [] : MCP_AGENT_IDS },
    serverVouched: false,
    serverVouchedAt: null,
    distribution: { kind: "server_local", publishStatus: "private" },
    viewer: { canManage: !member },
  };
}

/** Docs, connected by its URL with an API key: Delete, not Remove; its header names. */
function mcpDocsView(): McpAppView {
  const notion = mcpNotionView(false);
  return {
    ...notion,
    id: "visual-docs",
    profile: { name: "Docs", description: "团队文档的搜索服务。", homepageUrl: null, logoUrl: null, category: "Developer Tools", whenToUse: "查内部文档和 API 说明。" },
    source: { kind: "url", templateKey: null, maintainedByRaft: false, publisherName: null },
    server: {
      ...notion.server, endpointUrl: "https://docs.acme.dev/mcp", authKind: "headers", requiredHeaderNames: ["Authorization", "X-Team"],
      serverInfo: { protocolVersion: "2025-06-18", name: "Docs MCP" }, toolCount: 3,
      tools: [{ name: "search_docs", title: "Search docs" }, { name: "read_page" }, { name: "list_spaces" }],
    },
    connections: [mcpConnection("visual-docs-key", "", { name: "Ops key", authKind: "headers", isServerDefault: true, accountLabel: null, headerNames: ["Authorization", "X-Team"] })],
    defaultConnectionId: "visual-docs-key",
  };
}

/** Notion's hosted MCP server's catalogue (its titles and the first line of each description). */
const NOTION_TOOLS: McpAppView["server"]["tools"] = [
  { name: "notion-search", title: "Search", description: "Search your Notion workspace and connected sources such as Slack, Google Drive and Jira.", annotations: { readOnlyHint: true } },
  { name: "notion-fetch", title: "Fetch page", description: "Read a page or a database by its URL or ID, with its properties and content.", annotations: { readOnlyHint: true } },
  { name: "notion-create-pages", title: "Create pages", description: "Create one or more pages, with properties and content, under a page or in a database.", annotations: { readOnlyHint: false } },
  { name: "notion-update-page", title: "Update page", description: "Change a page's properties or its content.", annotations: { readOnlyHint: false } },
  { name: "notion-move-pages", title: "Move pages", description: "Move pages or databases to a new parent.", annotations: { readOnlyHint: false } },
  { name: "notion-duplicate-page", title: "Duplicate page", description: "Duplicate a page in your workspace.", annotations: { readOnlyHint: false } },
  { name: "notion-create-database", title: "Create database", description: "Create a database with the properties you give it.", annotations: { readOnlyHint: false } },
  { name: "notion-update-database", title: "Update database", description: "Change a database's title, description or properties.", annotations: { readOnlyHint: false } },
  { name: "notion-create-comment", title: "Add comment", description: "Add a comment to a page.", annotations: { readOnlyHint: false } },
  { name: "notion-get-comments", title: "List comments", description: "List the comments on a page, with their replies.", annotations: { readOnlyHint: true } },
  { name: "notion-get-teams", title: "List teamspaces", description: "List the teamspaces in the workspace.", annotations: { readOnlyHint: true } },
  { name: "notion-get-users", title: "List people", description: "List the people in the workspace.", annotations: { readOnlyHint: true } },
  { name: "notion-get-user", title: "Get person", description: "Read one person's profile by their ID.", annotations: { readOnlyHint: true } },
  { name: "notion-get-self", title: "Get bot user", description: "Read the bot user this server signs in as, and its workspace." },
];

/** Notion as `mcp.tools*` (all fourteen tools, checked 40 minutes ago) or `mcp.down*` (its server not answering) reads it. */
function withNotionServerState(view: McpAppView, caseId: string): McpAppView {
  if (caseId.startsWith(MCP_SIGNIN_PREFIX)) {
    return {
      ...view,
      connections: [],
      defaultConnectionId: null,
      membersCanConnect: caseId.includes(".member"),
      server: { ...view.server, toolCount: 0, tools: [], health: { status: "unreachable", checkedAt: new Date(Date.now() - 2 * 60_000).toISOString(), error: "MCP OAuth is not connected", latencyMs: null, reason: "needs_sign_in" } },
    };
  }
  if (caseId.startsWith(MCP_EXPIRED_PREFIX)) {
    const checkedAt = new Date(Date.now() - 2 * 60_000).toISOString();
    const signedInAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const member = caseId.includes(".member");
    return {
      ...view,
      // A member's view has no team accounts (the server sends them to App managers only).
      connections: member ? [] : [
        mcpConnection("visual-notion-team", "team@acme.com", {
          isServerDefault: true, status: "expired",
          signedInBy: { userId: fixtureData.humans.designer.id, departed: false, displayName: "Bob", signedInAt },
        }),
        mcpConnection("visual-notion-ops", "ops@acme.com", {
          name: "Ops", status: "expired", agents: [{ agentId: fixtureData.agents.builder.id, inExternalChannels: false }],
          signedInBy: { userId: "visual-human-left", departed: true, displayName: null, signedInAt },
        }),
      ],
      server: { ...view.server, toolCount: NOTION_TOOLS.length, tools: NOTION_TOOLS, health: { status: "unreachable", checkedAt, error: "MCP OAuth token expired", latencyMs: null, reason: "sign_in_expired" } },
    };
  }
  const down = caseId.startsWith(MCP_DOWN_PREFIX);
  if (!down && !caseId.startsWith(MCP_TOOLS_PREFIX)) return view;
  const checkedAt = new Date(Date.now() - 40 * 60_000).toISOString();
  return {
    ...view,
    server: {
      ...view.server,
      toolCount: NOTION_TOOLS.length,
      tools: NOTION_TOOLS,
      health: down
        ? { status: "unreachable", checkedAt, error: "connect ETIMEDOUT 208.103.161.1:443", latencyMs: null, reason: "unreachable" }
        : { status: "reachable", checkedAt, error: null, latencyMs: 182, reason: null },
    },
  };
}

/** Notion in the account model as an owner reads it before anyone signed in: 连接账号, either kind. */
function mcpNotionModelView(): McpModelAccountsView {
  return {
    appId: "visual-notion",
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: true, connectPersonal: true, manageExclusions: true },
    tools: { known: false },
    excludedAgentIds: [],
    shared: null,
    sharedAccounts: [],
    personal: [],
    agents: MCP_AGENT_IDS.map((agentId) => ({ agentId, excluded: false, uses: { kind: "none", reason: "no_shared_account" }, status: "none" })),
  };
}

function primeMcpDetail(caseId: string) {
  const member = caseId === `${MCP_PREFIX}member` || caseId.includes(".member");
  if (member) {
    const { current, servers } = useServerStore.getState();
    if (current) {
      const asMember = { ...current, role: "member" as const };
      useServerStore.setState({ current: asMember, servers: servers.map((server) => (server.id === asMember.id ? asMember : server)) });
    }
  }
  const accounts = caseId.startsWith(MCP_ACCOUNTS_PREFIX);
  const accountModel = caseId.startsWith(MCP_SIGNIN_MODEL_PREFIX);
  const serverId = useServerStore.getState().current?.id;
  if (accountModel && serverId) setServerFeatureFlagForTests(serverId, MCP_ACCOUNT_MODEL_FLAG_KEY, true);
  const docs = mcpDocsView();
  const views = [
    withNotionServerState(mcpNotionView(member, accounts, caseId === MCP_OPS_EXPIRED), caseId),
    caseId === MCP_APIKEY
      // Docs with no key: its key account was never filled in, and the check can't sign in.
      ? {
        ...docs,
        connections: docs.connections.map((connection) => ({ ...connection, status: "needs_auth" as const })),
        server: { ...docs.server, health: { status: "unreachable" as const, checkedAt: new Date(Date.now() - 2 * 60_000).toISOString(), error: "401 Unauthorized", latencyMs: null, reason: "needs_api_key" as const } },
      }
      : caseId.startsWith(MCP_SUGGESTED_PREFIX)
        ? {
          ...docs,
          // Added before list-02: named after its handshake's name, no description, website or logo of its own. All four
          // are filled in from what its server now says (only what the manager hasn't set is offered).
          profile: { ...docs.profile, name: "Docs MCP", description: null, homepageUrl: null, logoUrl: null },
          server: {
            ...docs.server,
            // As the server sends it to an App manager; the web keeps neither the instructions nor the icon's address.
            suggested: {
              name: "acme-docs",
              title: "Acme Docs",
              description: "Search and read Acme's engineering docs, API references and runbooks.",
              instructions: "Call search_docs before read_page.",
              websiteUrl: "https://docs.acme.dev/",
              iconUrl: "https://docs.acme.dev/icon.png",
            } satisfies McpServerSuggestionWire,
          },
        }
        : docs,
  ];
  // Who a default change moves (`mcpDefaultFollowers`): Cindy follows the default; Bob's own account is given to
  // Product UX; the App is off for the other two.
  const accountAgents = accounts
    ? [
      { agentId: fixtureData.agents.cindy.id, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, personalAccount: null, sharedPin: null },
      {
        agentId: fixtureData.agents.productUx.id, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, sharedPin: null,
        personalAccount: { isViewer: false, ownerUserId: fixtureData.humans.designer.id, ownerDisplayName: fixtureData.humans.designer.displayName, connectionId: "visual-notion-bob" },
      },
      ...MCP_AGENT_IDS.slice(2).map((agentId) => ({ agentId, inExternalChannels: false, appExplicitlyOff: true, appEnabled: false, personalAccount: null, sharedPin: null })),
    ]
    : [];
  const listItems = views.map((view) => ({
    kind: "mcp", id: view.id, name: view.profile.name, description: view.profile.description, logoUrl: null, homepageUrl: view.profile.homepageUrl,
    category: view.profile.category, distribution: "server_local", source: { ...view.source, publisherName: view.source.publisherName ?? null },
    endpointHost: new URL(view.server.endpointUrl).host,
    status: {
      health: view.server.health.status, toolCount: view.server.toolCount, connectionCount: view.connections.length, actionNeeded: 0,
      defaultConnectionStatus: member ? null : "ready", reason: view.server.health.reason ?? null,
    },
  }));
  forgetMarketplaceRecords();
  api.get = (async (url: string) => {
    if (url === "/mcp/apps") return { data: { apps: listItems } };
    const view = views.find((candidate) => url === `/mcp/apps/${candidate.id}`);
    if (view) return { data: view };
    if (accountModel && url === "/mcp/apps/visual-notion/accounts") return { data: mcpNotionModelView() };
    if (url.endsWith("/account-agents")) return { data: { appId: url.split("/")[3], personalAccounts: true, agents: url.startsWith("/mcp/apps/visual-notion/") ? accountAgents : [] } };
    if (url === "/integrations/marketplace/listings") return { data: { items: [], total: 24, nextCursor: null } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    return { data: [] };
  }) as typeof api.get;
  // MCP App accounts on: a member opens the App's details too (R15).
  api.post = (async (url: string) => (url === "/feature-flags/evaluate"
    ? { data: { evaluations: [{ key: "mcp_personal_accounts", enabled: true }, ...(accountModel ? [{ key: MCP_ACCOUNT_MODEL_FLAG_KEY, enabled: true }] : [])] } }
    : { data: {} })) as typeof api.post;
}

function primeAppDetail(caseId: string, primeShell: () => void) {
  primeShell();
  if (caseId.startsWith(MCP_PREFIX)) {
    primeMcpDetail(caseId);
    return;
  }
  const state = stateOf(caseId);
  const fixture = answers(state);
  const manyAgents = caseId.startsWith(MANY_AGENTS);
  const asking = caseId === `${MANY_AGENTS}pending` ? ASKING : [];
  if (manyAgents) {
    const access = manyAgentAccess(asking.length > 0);
    fixture.marketplace = fixture.marketplace.map((app) => (app.id === "visual-hands" ? { ...app, agentAccess: access } : app));
    useAgentStore.setState({ agents: manyAgentRecords() } as never);
  }
  if (caseId === LONG_HANDLE) {
    fixture.clients = fixture.clients.map((app) => ({ ...app, bot: { offered: true, grant: "granted", handle: "standup-notes-staging-rehearsal", agentId: "visual-standup-bot" } }));
  }
  if (caseId.startsWith(SHARED_BY_LINK)) fixture.clients = fixture.clients.map((app) => ({ ...app, appType: "third_party_global" as const }));
  if (caseId === NAV_ICON) fixture.clients = fixture.clients.map((app) => ({ ...app, logoUrl: NAV_ICON_LOGO, monochromeIconUrl: NAV_ICON_MONOCHROME }));
  if (fixture.member) {
    const { current, servers } = useServerStore.getState();
    if (current) {
      const asMember = { ...current, role: "member" as const };
      useServerStore.setState({ current: asMember, servers: servers.map((server) => (server.id === asMember.id ? asMember : server)) });
    }
  }
  forgetMarketplaceRecords();
  api.get = (async (url: string) => {
    if (url === "/integrations/marketplace") return { data: fixture.marketplace };
    if (url === "/integrations/clients") return { data: fixture.clients };
    if (url === "/integrations/overview") {
      return { data: asking.map((agentId, index) => ({ id: `req-${agentId}`, type: "pending", agentId, clientId: "visual-hands", createdAt: new Date(Date.now() - (index + 1) * 10 * 60_000).toISOString() })) };
    }
    if (url === "/mcp/apps") return { data: { apps: [] } };
    if (url === "/integrations/marketplace/listings") return { data: { items: [], total: 24, nextCursor: null } };
    if (url === "/integrations/link-preview-consents") {
      return { data: { allowed: [{ app: { id: fixture.appId, name: "", icon: null }, granted_at: AT }], declined: [] } };
    }
    if (url.endsWith("/install/app-notifications")) return { data: installState(fixture.approval) };
    // The editor's read of an App built here (its tabs after Overview): no App Notifications asked for.
    if (url.endsWith("/app-notifications")) {
      return { data: { request_revision: 0, current_revision_id: null, current_groups: [], current_events: [], pending_revision: null, webhook: null } };
    }
    // Anyone's read of the installed App (#wg-apps-ux:#43): what a member's detail shows besides the record.
    if (url.endsWith("/installed-detail")) {
      const buttons = (fixture.cardButtons as { card_buttons: { mode: string; state: string } | null }).card_buttons;
      return { data: {
        card_buttons: buttons ? { mode: buttons.mode, state: buttons.state, in_force: buttons.state === "allowed" || buttons.state === "on" } : null,
        link_previews: { origin: "https://hands.build", your_choice: "allowed" },
        can_see: { approved_scopes: ["openid", "profile", "identity", "agent:read"], approved_groups: ["server", "agent", "computer"] },
      } };
    }
    if (url.endsWith("/action-endpoint")) {
      if (fixture.member || caseId === NO_LINK_PREVIEWS) throw { response: { status: 404, data: { error: "not found" } } };
      return { data: fixture.cardButtons };
    }
    if (url.endsWith("/setup")) {
      const site = state === "config" ? "https://stamp.build/setup" : "https://hands.build/setup";
      const description = state === "config" ? "去绑定要用的 GitHub 仓库。绑好之前，Agent 开不了 PR。" : "去连接你的 GitHub 组织。连好之前，Hands 开不了 PR。";
      return { data: { status: "pending", url: fixture.member ? null : site, description, revision: 1, completedAt: null, canConfigure: !fixture.member } };
    }
    if (url.endsWith("/share-links")) {
      if (caseId.startsWith(SHARED_BY_LINK)) return { data: SHARE_LINKS };
      throw { response: { status: 404, data: { error: "not found" } } };
    }
    return { data: [] };
  }) as typeof api.get;
  // The agent-text consent flag reads as off, except for `pending`, whose update changes its agent text.
  api.post = (async (url: string) => (url === "/feature-flags/evaluate" && state === "pending"
    ? { data: { evaluations: [{ key: "app_prompt_text_consent", enabled: true }] } }
    : { data: { enabled: false } })) as typeof api.post;
}

export function AppDetailCase({ caseId, primeShell }: { caseId: string; primeShell: () => void }) {
  useMemo(() => primeAppDetail(caseId, primeShell), [caseId, primeShell]);
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-full w-full overflow-hidden">
        {caseId === IN_SETTINGS ? (
          // The details are the dialog, over the section (portaled).
          <div className="h-full w-full p-6"><IntegrationsSection /></div>
        ) : (
          <AppsRowHarness width={caseId.endsWith(".narrow") ? NARROW_ROW_WIDTH : undefined}>
            <IntegrationsSection variant="page" />
          </AppsRowHarness>
        )}
      </div>
    </main>
  );
}
