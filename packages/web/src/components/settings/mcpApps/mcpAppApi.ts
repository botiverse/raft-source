/**
 * What an MCP App's details (McpAppDetail) and the add dialog (AddServiceDialog) read from and send to `/api/mcp` (server: routes/managedMcp.ts,
 * services/managedMcpAppService.ts, managedMcpConnectionService.ts, managedMcpProbe.ts).
 *
 * These mirror the server's response shapes field for field. They live here, not in shared, until
 * the server's own interfaces move to shared (follow-up): the list item already did (S5).
 */
import type { IntlShape } from "react-intl";
import type { AppAgentAccess, ManagedMcpAuthMode, ManagedMcpOAuthClientMode, ManagedMcpOAuthClientSetup, ManagedMcpToolCatalogEntry, McpAppStatusReason } from "@botiverse/raft-shared";
import { refusalCodeOf, refusalSentenceOf } from "../../../utils/apiErrorResponse";
import { MCP_LEGACY_WRITE_RETIRED_CODE } from "./accountModel/mcpLegacyWriteRetired";
import { MCP_APP_REASON_COPY, mcpAppStatusReason } from "../../../features/apps/mcpAppStatusReason";
import { getDomainFromUrl } from "../../../features/apps/connected-apps/getDomainFromUrl";
import type { MessageId } from "../../../i18n/messages";

/** The parts an App view says it has (`sections`). */
export type McpAppSectionId = "profile" | "mcp_server" | "connections" | "agents" | "distribution" | "danger";

export type McpProbeOutcome = "ready" | "oauth" | "headers" | "unreachable";
export type McpOAuthRegistration = "dcr" | "cimd" | "manual_required";

export interface McpProbeResult {
  endpointUrl: string;
  outcome: McpProbeOutcome;
  latencyMs: number | null;
  serverInfo?: { protocolVersion: string; name?: string; version?: string };
  /**
   * `items`: each tool as the App view's `server.tools` shows it (name; title and description only when the server
   * sent them), optional because a server older than the field answers without it.
   */
  tools?: { count: number; names: string[]; items?: Array<{ name: string; title?: string; description?: string }> };
  oauth?: { issuer: string; registration: McpOAuthRegistration; scopes: string[] };
  suggestedHeaderNames?: string[];
  /** What the server says about itself, present only when its handshake works without a sign-in (list-02). */
  suggested?: McpServerSuggestion;
  error?: { code: string; message: string };
}

/**
 * What an MCP server said about itself in its handshake (list-02), as the web keeps it: the probe's `suggested`, and
 * an App manager's App view `server.suggested` (server: services/managedMcpServerSuggestion.ts `McpServerSuggestion`).
 * Third-party text the server already made plain (one-line names, length caps, https only); shown only as React text,
 * never as HTML or Markdown, and never written to the App's profile without a person's press.
 *
 * Two of the server's fields never get here (`mcpSuggestionForWeb` drops them where the answer arrives):
 * - `instructions`: how to use the server, written for a model. Nothing in the web reads or shows it.
 * - `iconUrl`: the browser never loads it (no img, CSS or link, https or data:). Only whether there is one is kept
 *   (`hasIcon`); `POST /mcp/apps/:id/logo/server-icon` fetches it server-side and stores it as the App's logo.
 */
export interface McpServerSuggestion {
  /** `serverInfo.name` (the server falls back to its title). One line. */
  name: string;
  /** `serverInfo.title`, when it differs from the name. One line. */
  title?: string;
  /** `serverInfo.description`. Plain text, line breaks kept. */
  description?: string;
  /** `serverInfo.websiteUrl`: an https URL, as the App's homepage takes it. */
  websiteUrl?: string;
  /** The server suggested an icon Raft may fetch for the App's logo. */
  hasIcon: boolean;
}

/**
 * `suggested` as the server sends it (services/managedMcpServerSuggestion.ts `McpServerSuggestion`). Only
 * `mcpSuggestionForWeb` reads it: no component state holds this shape.
 */
export interface McpServerSuggestionWire {
  name: string;
  title?: string;
  description?: string;
  instructions?: string;
  websiteUrl?: string;
  iconUrl?: string;
}

/** An App view as the server sends it: its `server.suggested` not yet filtered. Pass it through `mcpAppViewForWeb`. */
export type McpAppViewWire = Omit<McpAppView, "server"> & {
  server: Omit<McpAppView["server"], "suggested"> & { suggested?: McpServerSuggestionWire | null };
};

/** `POST /mcp/probe`'s answer as the server sends it. Pass it through `mcpProbeForWeb`. */
export type McpProbeWire = Omit<McpProbeResult, "suggested"> & { suggested?: McpServerSuggestionWire };

// The server caps suggested text to the App profile's own limits (slock #17669), so the web takes it as given; a save
// it still refuses says why in the details' error line.
function suggestedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

/** An https URL as the App's homepage stores it (the server refuses any other scheme there), else undefined. */
function suggestedWebsite(value: unknown): string | undefined {
  const text = suggestedString(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The web's copy of a server's suggestion, from the server's answer: only the fields the web may use, so its
 * `instructions` and its icon's address never reach a component's state. Null when it names nothing.
 */
export function mcpSuggestionForWeb(raw: unknown): McpServerSuggestion | null {
  if (typeof raw !== "object" || raw === null) return null;
  const answer = raw as Record<string, unknown>;
  const name = suggestedString(answer.name);
  if (!name) return null;
  const title = suggestedString(answer.title);
  const description = suggestedString(answer.description);
  const websiteUrl = suggestedWebsite(answer.websiteUrl);
  return {
    name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    hasIcon: suggestedString(answer.iconUrl) !== undefined,
  };
}

/** `POST /mcp/probe`'s answer with its suggestion as the web keeps it (`mcpSuggestionForWeb`). */
export function mcpProbeForWeb(probe: McpProbeWire): McpProbeResult {
  const { suggested, ...rest } = probe;
  const kept = mcpSuggestionForWeb(suggested);
  return kept ? { ...rest, suggested: kept } : rest;
}

/**
 * An App view with its suggestion as the web keeps it (`mcpSuggestionForWeb`). Every call that answers an App view
 * types its answer as `McpAppViewWire`, which isn't an `McpAppView` until it passes here.
 */
export function mcpAppViewForWeb(view: McpAppViewWire): McpAppView {
  const { suggested, ...server } = view.server;
  return { ...view, server: suggested === undefined ? server : { ...server, suggested: mcpSuggestionForWeb(suggested) } };
}

/** The name a suggestion gives the App: its title, else its name. */
export function suggestedAppName(suggested: McpServerSuggestion | null | undefined): string | undefined {
  return suggested?.title || suggested?.name || undefined;
}

/**
 * What "Use its details" fills in from the server's suggestion (Kirby, #wg-apps-ux:#53): only what the App manager
 * hasn't set themselves. Its `profile` fields are written in one PATCH (`name` in a request of its own, so a name
 * that is refused leaves the others applied); `icon`: the server's icon is stored as the logo
 * (`POST /mcp/apps/:id/logo/server-icon`).
 */
export interface McpSuggestionOffer {
  /** The suggested name, while the App's name is still one the add flow fell back to (its handshake's name or its host). */
  name?: string;
  /** The suggested description, while the App has none. */
  description?: string;
  /** The suggested website, while the App has none. */
  homepageUrl?: string;
  /** The server suggested an icon, the App has no logo, and the icon wasn't refused as unusable (`iconUnavailable`). */
  icon: boolean;
}

/** The names the add flow falls back to when the server suggests none: its handshake's `serverInfo.name`, else its host. */
function fallbackAppNames(view: McpAppView): string[] {
  return [view.server.serverInfo?.name?.trim(), getDomainFromUrl(view.server.endpointUrl)].filter((name): name is string => Boolean(name));
}

/**
 * What an App manager's view offers to fill in from the server's suggestion (`McpSuggestionOffer`), or null when
 * nothing is left to offer: a field the manager set themselves is never offered.
 */
export function mcpSuggestionOffer(view: McpAppView, { iconUnavailable = false }: { iconUnavailable?: boolean } = {}): McpSuggestionOffer | null {
  const suggested = view.viewer.canManage ? view.server.suggested : null;
  if (!suggested) return null;
  const name = suggestedAppName(suggested);
  const currentName = view.profile.name.trim();
  const offer: McpSuggestionOffer = {
    ...(name && name !== currentName && fallbackAppNames(view).includes(currentName) ? { name } : {}),
    ...(suggested.description && !view.profile.description?.trim() ? { description: suggested.description } : {}),
    ...(suggested.websiteUrl && !view.profile.homepageUrl?.trim() ? { homepageUrl: suggested.websiteUrl } : {}),
    icon: suggested.hasIcon && !view.profile.logoUrl && !iconUnavailable,
  };
  return offer.name || offer.description || offer.homepageUrl || offer.icon ? offer : null;
}

export type McpConnectionStatus = "ready" | "pending" | "needs_auth" | "expired" | "error";

export interface McpConnectionView {
  id: string;
  name: string | null;
  authKind: "headers" | "oauth";
  isServerDefault: boolean;
  status: McpConnectionStatus;
  accountLabel: string | null;
  hasConfiguredOAuthClient?: boolean;
  headerNames: string[];
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
  /** Who the stored sign-in or key acts as, and whether they have left the server (absent from older servers). */
  signedInBy?: McpUserRef;
  /** RFC 087: `shared` (the admins') or `personal` (a member's own). Absent from older servers: shared. */
  ownerKind?: McpAccountKind;
  /** A personal Connection's owner, and whether they have left the server; null for a shared one (absent from older servers). */
  owner?: McpUserRef;
  /**
   * The Agents it is given (personal) or pinned to it (shared), of those the viewer can find, each
   * with whether it is in an external channel (absent from older servers).
   */
  agents?: McpAccountAgent[];
}

/** RFC 087: a shared account (the admins') or a personal one (a member's own). */
export type McpAccountKind = "shared" | "personal";

/**
 * A person on a Connection (who signed it in, whose own account it is), and whether they left the server.
 * `signedInAt` (a `signedInBy` only): when they last signed it in or saved its key; kept while the sign-in is
 * expired; null when no record says (absent from older servers).
 */
export type McpUserRef = { userId: string; departed: boolean; displayName?: string | null; signedInAt?: string | null } | null;

/**
 * The account one Agent uses for an App now (App view `myAgents`, R15). `connectionId` only when the
 * viewer may see it (a manager, or their own personal Connection).
 */
export interface McpAgentAccountView {
  kind: McpAccountKind;
  connectionId?: string;
  name: string | null;
  label: string | null;
  /** A personal account's owner. */
  ownerUserId?: string;
  /** That owner's display name (absent from older servers). */
  ownerDisplayName?: string | null;
}

export interface McpAppView {
  id: string;
  rootAppId: string | null;
  kind: "mcp";
  sections: McpAppSectionId[];
  profile: {
    name: string;
    description: string | null;
    homepageUrl: string | null;
    logoUrl: string | null;
    category: string | null;
    whenToUse: string | null;
  };
  /** `publisherName`: who hosts a template's server (absent from older servers). */
  source: { kind: "url" | "template"; templateKey: string | null; maintainedByRaft: boolean; publisherName?: string | null };
  server: {
    endpointUrl: string;
    transport: "streamable_http";
    authKind: ManagedMcpAuthMode;
    requiredHeaderNames: string[];
    serverInfo: { protocolVersion: string; name?: string; version?: string } | null;
    /**
     * What the server said about itself in its last handshake (list-02): App managers only, null for anyone else or
     * when it said nothing usable; absent from older servers. Read through `mcpAppViewForWeb`.
     */
    suggested?: McpServerSuggestion | null;
    authProbe: { issuer: string; registration: McpOAuthRegistration; scopes: string[] } | null;
    /** Raft has its own OAuth client for this provider here (absent from older servers: false). */
    raftOAuthClient?: boolean;
    /** How Connections get an OAuth client (absent from older servers: either; null: cannot be confirmed now, sign-in is refused). */
    oauthClientMode?: ManagedMcpOAuthClientMode | null;
    /** The template's steps for registering a client by hand (absent from older servers: none). */
    oauthClientSetup?: ManagedMcpOAuthClientSetup | null;
    /**
     * A recommended App's setup note: what to know before signing in. Show it only where an account is connected,
     * never as the App's description. Plain text. Null when there is none; absent from older servers.
     */
    setupNote?: string | null;
    /**
     * `reason`: why the App can't be used now, for every viewer (`McpAppStatusReason`, worded by
     * features/apps/mcpAppStatusReason.ts); null when it can be or isn't checked yet; absent from older servers.
     */
    health: { status: "reachable" | "unreachable" | "unknown"; checkedAt: string | null; error: string | null; latencyMs: number | null; reason?: McpAppStatusReason | null };
    toolCount: number;
    /** `annotations`: the tool's boolean hints; absent when it declared none (or from older servers). */
    tools: Array<{ name: string; title?: string; description?: string; annotations?: ManagedMcpToolCatalogEntry["annotations"] }>;
    enabled: boolean;
  };
  /**
   * Every Connection for a viewer who manages integrations; for anyone else only their own personal
   * Connections (RFC 087; empty from older servers).
   */
  connections: McpConnectionView[];
  /** "Members can connect their own account" (RFC 087 D1); false while the Server flag is off. Absent from older servers. */
  membersCanConnect?: boolean;
  /** The Server flag `mcp_personal_accounts`: phase-2 account UI shows only when true. Absent from older servers: false. */
  personalAccounts?: boolean;
  /** The account each of the viewer's own Agents uses for this App now; null when refused. Absent from older servers. */
  myAgents?: Array<{ agentId: string; account: McpAgentAccountView | null }>;
  defaultConnectionId: string | null;
  /** `noConnection`: pinned to a Connection that was deleted or can't be used (absent from an older server). */
  agentsSummary: { total: number; usingDefault: number; pinned: number; noConnection?: number; off: number; actionNeeded: number };
  /** Which agents have the App ("off" ones excepted); absent from older servers. */
  agentAccess?: AppAgentAccess;
  /**
   * This Server's owner or admin vouched for the App: every agent here can use it with no one's
   * approval, whoever made it (`PUT /mcp/apps/:id/server-vouch`). Absent from older servers: reads as false.
   */
  serverVouched?: boolean;
  serverVouchedAt?: string | null;
  distribution: { kind: "server_local"; publishStatus: "private" };
  viewer: { canManage: boolean };
}

export interface McpAppProfileDraft {
  name: string;
  description: string;
  homepageUrl: string;
  category: string;
  whenToUse: string;
}

export interface McpDefaultImpact {
  currentDefaultConnectionId: string | null;
  agentsChangingNow: number;
  agentsTotal: number;
  agentsFollowingDefault: number;
  pinnedUnchanged: number;
  offUnchanged: number;
  futureAgentsInherit: true;
}

/**
 * `GET /mcp/servers/:id/connection-authorization?agentId=` (server: managedMcpConnectionCardService):
 * what THIS viewer may do about one Agent's Connection to one App, computed fresh on every read.
 */
export interface McpConnectionAuthorizationView {
  viewerRole: "server_manager" | "agent_manager" | "observer";
  /** Absent from an older server. */
  app?: { name: string; authKind: ManagedMcpAuthMode } | null;
  candidates: Array<{ connectionId: string; name: string | null; isServerDefault: boolean; status: McpConnectionStatus }>;
  binding: { present: boolean; visibleToViewer: boolean; connectionId: string | null };
  canAuthorizeNew: boolean;
  canSetServerDefault: boolean;
  /**
   * A Connection this viewer creates could be pinned to this Agent (they are its owner); otherwise the
   * Agent could use it only as the App's server default. Absent from an older server: treated as true.
   */
  newConnectionPinnable?: boolean;
  /** A Connection this viewer signed in for this Agent that it does not use yet ("Ready to grant"). */
  pendingGrant?: { connectionId: string; name: string | null } | null;
  /**
   * RFC 087 §7.1: what this viewer may give the Agent. Present only while the Server flag
   * `mcp_personal_accounts` is on (this view has no `personalAccounts` field: presence is the signal).
   * An empty `personal` and no `shared` is "nothing to press: ask an admin".
   */
  options?: McpConnectionCardOptions;
  /** RFC 087 §7.1: the account the Agent's calls use now; null when refused. Present only while the flag is on. */
  account?: McpConnectionCardAccount | null;
}

/** One account the viewer may give the Agent from the Connect card. */
export interface McpConnectionCardAccountOption {
  connectionId: string;
  name: string | null;
  /** The provider's account label (an email, a workspace). */
  label: string | null;
  status: McpConnectionStatus;
  /** The Agents it is given to (personal) or pinned to it (shared), of those the viewer can find. */
  agentIds: string[];
}

export interface McpConnectionCardOptions {
  /** The viewer's own ready personal Connections; `canConnectPersonal`: may sign in a new one (`kind: "personal"`). */
  personal: { connections: McpConnectionCardAccountOption[]; canConnectPersonal: boolean };
  /**
   * Server managers only: every ready shared Connection and the default (`allAgents`), with who
   * signed it in (null when nobody's sign-in is recorded; absent from an older server).
   */
  shared?: { connections: Array<McpConnectionCardAccountOption & { allAgents: boolean; signedInBy?: McpUserRef }>; canConnectShared: boolean };
}

/** The account an Agent uses now, as the card shows it ("Uses ops@acme.com"). */
export interface McpConnectionCardAccount {
  kind: McpAccountKind;
  connectionId?: string;
  name: string | null;
  label: string | null;
  ownerUserId?: string;
  ownerDisplayName?: string | null;
}

/** One Agent on an account row of `GET /mcp/accounts`. */
export interface McpAccountAgent {
  agentId: string;
  /** In an external channel of this Server (a Guest's channel, or a joint channel; RFC 087 D8). */
  inExternalChannels: boolean;
}

/** One account of `GET /mcp/accounts` (server: managedMcpAccountsService.listMcpAccounts). */
export interface McpAccountRow {
  connectionId: string;
  app: { id: string; name: string; logoUrl: string | null };
  name: string | null;
  /** The provider's account label (an email, a workspace). */
  label: string | null;
  kind: McpAccountKind;
  /**
   * How the account signs in: `oauth` can be signed in again or out; `headers` (an API key) has its
   * key replaced on the App's page. Absent from a server older than the field: unknown.
   */
  authKind?: McpConnectionView["authKind"];
  owner: McpUserRef;
  signedInBy: McpUserRef;
  status: McpConnectionStatus;
  /** A shared Connection that is the App's default ("All agents"). */
  allAgents: boolean;
  /** Personal: the Agents given it. Shared: the Agents pinned to it. Only Agents the viewer can find. */
  agents: McpAccountAgent[];
  createdAt: string;
}

/** `GET /mcp/accounts`: `mine` for everyone; `shared` and other members' personal accounts (`members`) for admins. */
export interface McpAccountsView {
  mine: McpAccountRow[];
  shared?: McpAccountRow[];
  members?: McpAccountRow[];
  personalAccounts: boolean;
}

/** `PUT /mcp/connections/:connectionId/agents` (and `PUT`/`DELETE .../agents/:agentId`): the Connection's Agents after the write. */
export interface McpConnectionAgentsResult {
  connectionId: string;
  kind: McpAccountKind;
  /** A shared Connection that is the App's default; always false for a personal one. */
  allAgents: boolean;
  agentIds: string[];
  added: string[];
  removed: string[];
  /** Added Agents that used another account this way before. */
  moved: Array<{ agentId: string; fromConnectionId: string; fromKind: McpAccountKind; fromOwnerUserId: string | null }>;
}

export type McpOAuthAttemptStatus = "pending" | "connected" | "failed" | "expired";

export interface McpOAuthStartResponse {
  authorizationUrl: string;
  attemptId: string;
  connectionId: string;
}

/** The auth kind an App created from this probe result gets: what the server would pick too. */
export function authKindForProbe(outcome: Exclude<McpProbeOutcome, "unreachable">): ManagedMcpAuthMode {
  return outcome === "ready" ? "none" : outcome;
}

/** Header names as the server compares them: trimmed, non-empty, case-insensitive, unordered. */
export function sameHeaderNames(left: string[], right: string[]): boolean {
  const norm = (names: string[]) => names.map((name) => name.trim().toLowerCase()).filter(Boolean).sort();
  const a = norm(left);
  const b = norm(right);
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * Removal: once no web build can meet a server older than slock#17645 (the first release after it ships), delete this
 * and mcpAppHealthReason's fallback, with the "older server" case in tests/mcpAppAutoCheck.behavior.test.tsx.
 * For a server older than `health.reason` only (mcpAppHealthReason): an OAuth App whose server check has nothing to
 * sign in with (accounts-03): no default team account, or one that needs signing in again, and no tools read by an
 * earlier check. Its status then says to sign in, not that the server is down: the check signs in with that account,
 * so it can't tell. Only an App manager's view can tell (the server sends the default account to them alone).
 */
export function mcpAppNeedsSignInToCheck(view: McpAppView): boolean {
  if (!view.viewer.canManage || view.server.authKind !== "oauth") return false;
  if (view.server.health.status === "reachable" || view.server.tools.length > 0) return false;
  if (view.defaultConnectionId === null) return true;
  const defaultAccount = view.connections.find((connection) => connection.id === view.defaultConnectionId);
  return defaultAccount === undefined || defaultAccount.status !== "ready";
}

/**
 * Why the App can't be used now, as its details say it: the server's `health.reason` (every viewer's; a reason this
 * web has no words for reads as none). An older server sends none: an App manager's view that needs a sign-in to be
 * checked reads as `needs_sign_in`, a failed check as `unreachable`, as before.
 */
export function mcpAppHealthReason(view: McpAppView): McpAppStatusReason | null {
  const { health } = view.server;
  if (health.reason !== undefined) return mcpAppStatusReason(health.reason);
  if (mcpAppNeedsSignInToCheck(view)) return "needs_sign_in";
  return health.status === "unreachable" ? "unreachable" : null;
}

const HEALTH_MESSAGE_ID: Record<McpAppView["server"]["health"]["status"], MessageId> = {
  reachable: "settings.mcpApp.server.healthReachable",
  unreachable: "settings.mcpApp.server.healthUnreachable",
  unknown: "settings.mcpApp.server.healthUnknown",
};

/**
 * The App's status in a word: why it can't be used (its reason, in the words the Apps list's card uses), else
 * whether its server answered.
 */
export function mcpAppHealthWordId(view: McpAppView): MessageId {
  const reason = mcpAppHealthReason(view);
  if (reason) return MCP_APP_REASON_COPY[reason].status;
  const { health } = view.server;
  // The server says nothing stops it (the viewer's own account works, say) while its last check, made with the
  // default, failed: not "Unreachable", which the reason would have said; the neutral word (Kirby, #wg-apps-ux:#51).
  if (health.reason !== undefined && health.status === "unreachable") return HEALTH_MESSAGE_ID.unknown;
  return HEALTH_MESSAGE_ID[health.status];
}

export function profileDraftFromView(view: McpAppView): McpAppProfileDraft {
  return {
    name: view.profile.name,
    description: view.profile.description ?? "",
    homepageUrl: view.profile.homepageUrl ?? "",
    category: view.profile.category ?? "",
    whenToUse: view.profile.whenToUse ?? "",
  };
}

/** The profile as the server takes it: empty optional fields are cleared, not sent as "". */
export function profilePayload(draft: McpAppProfileDraft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    homepageUrl: draft.homepageUrl.trim() || null,
    category: draft.category || null,
    whenToUse: draft.whenToUse.trim() || null,
  };
}

/** The sign-in URL the server returned is not a web page, so it was not opened. */
export class McpOAuthUnsafeUrlError extends Error {
  constructor() {
    super("The sign-in URL is not an https URL");
    this.name = "McpOAuthUnsafeUrlError";
  }
}

/**
 * A failed `/api/mcp` request as a sentence for the person who made it: the server's sentence (it
 * names the field it refused; the `managed_mcp_*` codes only picked wording, #wg-ax:#13 P3), else
 * a short line by status (refusal-ok: 429 "too many attempts", else generic).
 */
// refusal-ok (left): these codes' server sentences are written for developers (field and capability
// names), so they keep their local line. Needs server: sentences for a person, then drop this.
const DEVELOPER_SENTENCE_IDS: Readonly<Record<string, MessageId>> = {
  managed_mcp_header_names_unset: "settings.mcpApp.error.headerNamesUnset",
  managed_mcp_connection_request_invalid: "settings.mcpApp.error.connectionRequestInvalid",
  managed_mcp_forbidden: "settings.mcpApp.error.forbidden",
  managed_mcp_endpoint_auth_rejected: "settings.mcpApp.error.credentialsRejected",
};

// refusal-ok (left): why starting an OAuth sign-in failed (managedMcpOAuthStartError). The server's
// sentence is English and for developers; these tell the person what to do next in their language.
const OAUTH_START_SENTENCE_IDS: Readonly<Record<string, MessageId>> = {
  managed_mcp_oauth_client_registration_unsupported: "settings.mcpApp.error.oauthRegistrationUnsupported",
  managed_mcp_oauth_discovery_failed: "settings.mcpApp.error.oauthDiscoveryFailed",
  managed_mcp_oauth_setup_failed: "settings.mcpApp.error.oauthSetupFailed",
};
// The provider's OAuth error code as the server sends it (`oauthError`, a fixed list or `oauth_error`).
const OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/u;

/** The sign-in start refusals a registered client is the only way past: automatic registration refused or unsupported. */
const REGISTRATION_REFUSED_CODES: ReadonlySet<string> = new Set([
  "managed_mcp_oauth_registration_rejected",
  "managed_mcp_oauth_client_registration_unsupported",
]);

/**
 * A sign-in that couldn't start because automatic registration can't be used: the provider refused it
 * (`managed_mcp_oauth_registration_rejected`) or doesn't support it (`managed_mcp_oauth_client_registration_unsupported`).
 * Both sentences say to use a registered client, which the Connect dialog then offers (cindyz, accounts-08). Any other
 * failure, a closed popup included, is not this.
 */
export function mcpOAuthRegistrationRefused(error: unknown): boolean {
  const code = refusalCodeOf((error as { response?: { data?: unknown } } | null)?.response?.data);
  return code !== undefined && REGISTRATION_REFUSED_CODES.has(code);
}

export function mcpAppErrorMessage(error: unknown, formatMessage: IntlShape["formatMessage"]): string {
  if (error instanceof McpOAuthUnsafeUrlError) return formatMessage({ id: "settings.mcpApp.error.oauthUnsafeUrl" });
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  const code = refusalCodeOf(data);
  // A retired older write already says where it went (mcpLegacyWriteRetired's notice): no error line of its own.
  if (code === MCP_LEGACY_WRITE_RETIRED_CODE) return "";
  if (code === "managed_mcp_oauth_registration_rejected") {
    const oauthError = (data as { oauthError?: unknown }).oauthError;
    return typeof oauthError === "string" && OAUTH_ERROR_CODE.test(oauthError) && oauthError !== "oauth_error"
      ? formatMessage({ id: "settings.mcpApp.error.oauthRegistrationRejected" }, { oauthError })
      : formatMessage({ id: "settings.mcpApp.error.oauthRegistrationRejectedNoCode" });
  }
  if (code && Object.hasOwn(OAUTH_START_SENTENCE_IDS, code)) return formatMessage({ id: OAUTH_START_SENTENCE_IDS[code]! });
  // Listed: the MCP server unreachable or its OAuth busy, sent as a 503 (no sentence a client shows).
  if (code === "managed_mcp_unreachable") return formatMessage({ id: "settings.mcpApp.error.unreachable" });
  if (code === "managed_mcp_oauth_busy") return formatMessage({ id: "settings.mcpApp.error.oauthBusy" });
  if (code && Object.hasOwn(DEVELOPER_SENTENCE_IDS, code)) return formatMessage({ id: DEVELOPER_SENTENCE_IDS[code]! });
  const sentence = refusalSentenceOf(error);
  if (sentence) return sentence;
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return formatMessage({ id: status === 429 ? "settings.mcpApp.error.rateLimited" : "settings.mcpApp.error.generic" });
}

/**
 * One Agent the viewer can find, as an account's agent picker needs it
 * (`GET /mcp/apps/:appId/account-agents`).
 */
export interface McpAppAccountAgent {
  agentId: string;
  /** In an external channel of this Server (RFC 087 D8). */
  inExternalChannels: boolean;
  /** The App is explicitly turned off for this Agent (`enabled: false`); a personal account doesn't override that. */
  appExplicitlyOff: boolean;
  /** The Agent has the App now. */
  appEnabled: boolean;
  /**
   * The personal account given to this Agent, if any. `usable` false: signed out or no longer
   * working, so the Agent can't use the App until its owner signs in again; it does not use a shared
   * account meanwhile (RFC 087 §5; absent from older servers: true).
   */
  personalAccount: { isViewer: boolean; ownerUserId: string; ownerDisplayName: string | null; connectionId?: string; usable?: boolean } | null;
  /**
   * Admins only: the team account this Agent is pinned to. Null when it isn't pinned, and also when
   * its pin's account is gone (`pinnedToRemovedAccount`): only both say it follows the default.
   */
  sharedPin?: { connectionId: string; name: string | null; label: string | null } | null;
  /**
   * Admins only: pinned, but its account was removed. The server refuses its calls rather than use
   * the default, so it doesn't follow the default (#proj-apps:#121). Absent from older servers.
   */
  pinnedToRemovedAccount?: boolean;
}

export interface McpAppAccountAgentsView {
  appId: string;
  personalAccounts: true;
  agents: McpAppAccountAgent[];
}
