/**
 * What an MCP App's details (McpAppDetail) and the new-App form (McpAppEditor) read from and send to `/api/mcp` (server: routes/managedMcp.ts,
 * services/managedMcpAppService.ts, managedMcpConnectionService.ts, managedMcpProbe.ts).
 *
 * These mirror the server's response shapes field for field. They live here, not in shared, until
 * the server's own interfaces move to shared (follow-up): the list item already did (S5).
 */
import type { IntlShape } from "react-intl";
import type { AppAgentAccess, ManagedMcpAuthMode, ManagedMcpOAuthClientMode, ManagedMcpOAuthClientSetup, ManagedMcpToolCatalogEntry } from "@botiverse/raft-shared";
import { refusalCodeOf, refusalSentenceOf } from "../../../utils/apiErrorResponse";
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
  tools?: { count: number; names: string[] };
  oauth?: { issuer: string; registration: McpOAuthRegistration; scopes: string[] };
  suggestedHeaderNames?: string[];
  error?: { code: string; message: string };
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

/** A person on a Connection (who signed it in, whose own account it is), and whether they left the server. */
export type McpUserRef = { userId: string; departed: boolean; displayName?: string | null } | null;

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
    authProbe: { issuer: string; registration: McpOAuthRegistration; scopes: string[] } | null;
    /** Raft has its own OAuth client for this provider here (absent from older servers: false). */
    raftOAuthClient?: boolean;
    /** How Connections get an OAuth client (absent from older servers: either; null: cannot be confirmed now, sign-in is refused). */
    oauthClientMode?: ManagedMcpOAuthClientMode | null;
    /** The template's steps for registering a client by hand (absent from older servers: none). */
    oauthClientSetup?: ManagedMcpOAuthClientSetup | null;
    health: { status: "reachable" | "unreachable" | "unknown"; checkedAt: string | null; error: string | null; latencyMs: number | null };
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

export function mcpAppErrorMessage(error: unknown, formatMessage: IntlShape["formatMessage"]): string {
  if (error instanceof McpOAuthUnsafeUrlError) return formatMessage({ id: "settings.mcpApp.error.oauthUnsafeUrl" });
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  const code = refusalCodeOf(data);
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
