export const MANAGED_MCP_TRANSPORT = "streamable_http" as const;
export const MANAGED_MCP_MAX_TOOLS_PER_SERVER = 200;
export const MANAGED_MCP_MAX_CATALOG_BYTES = 512 * 1024;
export const MANAGED_MCP_MAX_RESULT_BYTES = 512 * 1024;
export const MANAGED_MCP_OAUTH_RESULT_CHANNEL = "raft-managed-mcp-oauth-result";

export type ManagedMcpProvider = "notion" | "linear" | "custom";
export type ManagedMcpAuthMode = "oauth" | "headers" | "none";
export type ManagedMcpOAuthStatus = "disconnected" | "pending" | "connected" | "error";

export type ManagedMcpJsonSchema = {
  type: "object";
  properties?: Record<string, object>;
  required?: string[];
  [key: string]: unknown;
};

export interface ManagedMcpToolCatalogEntry {
  name: string;
  title?: string;
  description?: string;
  inputSchema: ManagedMcpJsonSchema;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ManagedMcpAssignmentView {
  enabled: boolean;
  allowedTools: string[] | null;
  version: number;
  /**
   * WHETHER this assignment names a Connection -- deliberately a boolean, not the id.
   *
   * ⚠️ This view is returned by `GET /api/mcp/agents/:agentId`, which only requires `viewAgents`.
   * Every ordinary Server member has that. An earlier version of this field carried the raw
   * `bound_connection_id`, which handed every member the exact id of a private Connection they are
   * not allowed to see -- re-breaking the isolation contract this whole change exists to enforce
   * (@Huarong). The UI needed "is it bound?"; the id was information the requirement never asked for.
   *
   * The exact id lives ONLY in `connection-authorization`, which recomputes the viewer's role and
   * returns an id only to a viewer who may edit the Agent AND can see that Connection.
   *
   * ⓘ False is a meaningful, common state: a registry-managed server with an enabled but unbound
   * assignment is refused at call time, and that refusal is what raises the connection card.
   */
  hasBoundConnection: boolean;
}

export interface ManagedMcpUsageView {
  invocationCount: number;
  lastInvokedAt: string;
  lastToolName: string;
}

export interface ManagedMcpCredentialPatch {
  upsertHeaders: Record<string, string>;
  removeHeaderNames: string[];
}

/**
 * Which account an Agent uses for an MCP App, as shown in the Agent's Apps tab (`GET
 * /api/mcp/agents/:agentId` while `mcp_personal_accounts` is on). `connectionId` and `label` are
 * present only for a server manager or the personal account's owner (`label` is `null` for an
 * `agent_manager` viewing a shared account or another member's personal account, matching Q21); a
 * personal account always carries `ownerUserId` and `ownerDisplayName` (`null` when retired).
 */
export interface ManagedMcpAgentAccountView {
  kind: "personal" | "shared";
  connectionId?: string;
  name: string | null;
  label: string | null;
  ownerUserId?: string;
  ownerDisplayName?: string | null;
}

/**
 * How ONE Agent uses an MCP App, as the Agent's Apps tab shows it (`GET /api/mcp/agents/:agentId`).
 *
 * `mode` is the Agent's choice: follow the server default, pinned to one Connection, or switched
 * off. `status` is what a call would get right now, judged by the same admission rule as the call
 * path: a pin whose Connection is gone or not signed in is `login_required` -- it never falls back
 * to the server default. For a switched-off Agent `status` still describes the Connection it would
 * use if switched back on.
 *
 * `connectionName` names the Connection that would be used, and only for a viewer who may manage
 * this Agent or the server's integrations; everyone else gets `null` (no ids, ever).
 */
export interface ManagedMcpAgentConnectionView {
  mode: "default" | "pinned" | "off";
  /** `disabled`: the App itself is switched off on this server, so no Agent's call is admitted. */
  status: "ready" | "login_required" | "authorization_expired" | "disabled";
  connectionName: string | null;
  /**
   * `pinned`, but the Connection is gone (deleted) or no longer usable by this Agent: shown as "no
   * Connection selected". The Agent is refused until someone chooses one; it never falls back to the
   * server default. Absent from an older server.
   */
  connectionMissing?: boolean;
  /**
   * Whether this Agent has the App at all, with an ordinary App's grant rule (see
   * `ManagedMcpAgentGrant`). `mode` is `off` whenever this is not `automatic` or `person`.
   * Absent from an older server, which granted every App to every Agent.
   */
  grant?: ManagedMcpAgentGrant;
  /**
   * The account admission picks right now (RFC 087), present only while the server flag
   * `mcp_personal_accounts` is on. `null` when off/refused or when an observer is not the personal
   * account's owner. Absent while the flag is off.
   */
  account?: ManagedMcpAgentAccountView | null;
}

/**
 * How an Agent holds an MCP App, the same states as an ordinary App's grant:
 * - `automatic`: granted automatically (the App's creator manages external auth or created this Agent)
 * - `person`: a person granted it to this Agent
 * - `revoked`: a person revoked it for this Agent (it stays revoked until someone grants it again)
 * - `not_granted`: not granted automatically, and nobody has granted it
 */
export type ManagedMcpAgentGrant = "automatic" | "person" | "revoked" | "not_granted";

/** Replaced as a whole; omitted on edits to keep the saved client, null to remove it. */
export interface ManagedMcpOAuthClientInput {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  scope?: string;
  requestOfflineAccess?: boolean;
}

/**
 * How an OAuth MCP App's Connections get a client, set per recommended template by Raft App admin:
 * `automatic` registration only (DCR or a client metadata document), a user-`registered` client
 * only (the provider has no usable automatic registration), or `either` (the default).
 */
export const MANAGED_MCP_OAUTH_CLIENT_MODES = ["automatic", "registered", "either"] as const;
export type ManagedMcpOAuthClientMode = (typeof MANAGED_MCP_OAUTH_CLIENT_MODES)[number];

/** Upper bound on a Connection's OAuth `scope` string (space-separated), and so on a template's scopes joined. */
export const MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX = 4000;

/** Upper bound on a template's setup note: a sentence or two, shown as written. */
export const MANAGED_MCP_OAUTH_CLIENT_SETUP_NOTE_MAX = 500;

/**
 * How to register an OAuth client by hand with a recommended template's provider, set per template
 * by Raft App admin and shown to whoever adds a Connection with their own client. Guidance only: it
 * prefills the form, the user can change every value, and the server enforces none of it (unlike
 * {@link ManagedMcpOAuthClientPolicy}, which fixes Google's settings in code).
 */
export interface ManagedMcpOAuthClientSetup {
  /** The provider's developer console page where the OAuth app is created (https). */
  consoleUrl: string;
  /** The provider's own instructions for that app (https). */
  docsUrl?: string;
  /** The scopes to grant the app and request at sign-in; prefilled into the form, so joined with spaces they fit {@link MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX}. */
  scopes?: string[];
  /** How the provider expects the client to authenticate at its token endpoint; prefilled. */
  tokenEndpointAuthMethod?: ManagedMcpOAuthClientInput["tokenEndpointAuthMethod"];
  /** Anything else the user must choose while creating the app, shown as written. */
  note?: string;
}

/**
 * OAuth client settings Raft fixes for a provider instead of asking the user. Google's Workspace
 * MCP servers (`<service>mcp.googleapis.com`) have no client registration, need a Web client with
 * its secret, need offline access for a refresh token, and list every scope they accept in their
 * resource metadata (Docs includes full Drive access). Raft requests only the scopes each
 * server's tools need, so only the Client ID and secret are the user's to enter.
 */
export interface ManagedMcpOAuthClientPolicy {
  provider: "google";
  /** The Cloud service the user's project must enable, e.g. `docsmcp.googleapis.com`. */
  apiService: string;
  /** The product API the MCP service calls, also to enable, e.g. `docs.googleapis.com`. */
  productApiService: string;
  tokenEndpointAuthMethod: "client_secret_post";
  requestOfflineAccess: true;
  /** The scopes requested, least privilege for the server's tools; never the metadata's full list. */
  scopes: readonly string[];
}

const GOOGLE_WORKSPACE_MCP_HOST = /^([a-z]+)mcp\.googleapis\.com$/u;
const GOOGLE_SCOPE = (name: string) => `https://www.googleapis.com/auth/${name}`;
/**
 * The Workspace MCP servers Raft knows, their product API and the fewest scopes that authorize every
 * tool, from Google's per-tool reference ("Requires one of the following OAuth scopes",
 * developers.google.com/workspace/<product>/api/reference/mcp). Docs, Sheets and Slides tools all
 * accept their own API scope, so no Drive access; Drive needs `drive.readonly` to read and search
 * beyond files Raft opened; every Gmail label tool accepts only `gmail.modify` (or full mail), which
 * also covers reading and drafts; Calendar's write tools need `calendar.events`, which also answers
 * free/busy. The coverage test in managedMcp.test.ts pins each tool's accepted scopes.
 */
const GOOGLE_WORKSPACE_MCP: Readonly<Record<string, { productApi: string; scopes: readonly string[] }>> = {
  docs: { productApi: "docs", scopes: [GOOGLE_SCOPE("documents")] },
  sheets: { productApi: "sheets", scopes: [GOOGLE_SCOPE("spreadsheets")] },
  slides: { productApi: "slides", scopes: [GOOGLE_SCOPE("presentations")] },
  drive: { productApi: "drive", scopes: [GOOGLE_SCOPE("drive.readonly"), GOOGLE_SCOPE("drive.file")] },
  gmail: { productApi: "gmail", scopes: [GOOGLE_SCOPE("gmail.modify")] },
  calendar: { productApi: "calendar-json", scopes: [GOOGLE_SCOPE("calendar.calendarlist.readonly"), GOOGLE_SCOPE("calendar.events")] },
};

/** The policy for a known Google Workspace MCP server; any other endpoint, including an unknown Google one, has none. */
export function managedMcpOAuthClientPolicy(endpointUrl: string): ManagedMcpOAuthClientPolicy | null {
  let host: string;
  try {
    host = new URL(endpointUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const product = GOOGLE_WORKSPACE_MCP_HOST.exec(host)?.[1];
  // Own keys only: `constructor`, `toString` and the like are not services.
  const known = product && Object.hasOwn(GOOGLE_WORKSPACE_MCP, product) ? GOOGLE_WORKSPACE_MCP[product] : undefined;
  return known
    ? {
        provider: "google",
        apiService: host,
        productApiService: `${known.productApi}.googleapis.com`,
        tokenEndpointAuthMethod: "client_secret_post",
        requestOfflineAccess: true,
        scopes: known.scopes,
      }
    : null;
}

/**
 * A submitted client with the policy's fixed settings applied: the method, offline access and the
 * policy's scopes replace whatever was sent. Removing the client (automatic registration) is not
 * possible under a policy and is returned unchanged for the caller to refuse.
 */
export function applyManagedMcpOAuthClientPolicy<T extends ManagedMcpOAuthClientInput | null | undefined>(
  policy: ManagedMcpOAuthClientPolicy | null,
  client: T,
): T {
  if (!policy || !client) return client;
  return {
    clientId: client.clientId,
    ...(client.clientSecret !== undefined ? { clientSecret: client.clientSecret } : {}),
    tokenEndpointAuthMethod: policy.tokenEndpointAuthMethod,
    scope: policy.scopes.join(" "),
    requestOfflineAccess: policy.requestOfflineAccess,
  } as T;
}

/**
 * Desktop app sign-in (#proj-desktop:#63): the desktop opens the provider in the system browser and
 * finishes the sign-in itself, because the start route's browser binding cookie is cross-site there
 * and never stored. The start request carries `appCompletion`; the callback sends the browser to
 * the desktop's loopback with a one-time completion code instead of exchanging the provider's code;
 * the desktop then proves it started the sign-in (PKCE verifier, same person and session) at
 * `POST /api/mcp/oauth/attempts/:attemptId/complete`, and only then are tokens obtained.
 */
export interface ManagedMcpOAuthAppCompletionInput {
  /** BASE64URL(SHA-256(codeVerifier)), RFC 7636. */
  codeChallenge: string;
  codeChallengeMethod: "S256";
  /** Where the desktop listens. Only 127.0.0.1: the loopback listens on nothing else. */
  loopback: { host: "127.0.0.1"; port: number };
}

/** RFC 7636 §4.2 S256 challenge (43 characters for SHA-256; the RFC's upper bound for safety). */
export const MANAGED_MCP_APP_CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
/** RFC 7636 §4.1 code verifier. */
export const MANAGED_MCP_APP_CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
/** The path the server sends the browser to on the desktop's loopback. */
export const MANAGED_MCP_APP_LOOPBACK_PATH = "/mcp/done";
/**
 * `error` on the loopback redirect when the sign-in ended at the provider or the callback (fixed
 * vocabulary; the provider's own text never reaches the loopback): `denied` the person declined
 * (`access_denied`), `failed` anything else.
 */
export const MANAGED_MCP_APP_LOOPBACK_ERRORS = ["denied", "failed"] as const;
export type ManagedMcpAppLoopbackError = (typeof MANAGED_MCP_APP_LOOPBACK_ERRORS)[number];
/** Start answers this while `mcp_desktop_app_completion` is off: the client falls back to Open in Browser. */
export const MANAGED_MCP_APP_COMPLETION_UNAVAILABLE_CODE = "managed_mcp_app_completion_unavailable";

/** `POST /api/mcp/apps/:appId/connections/oauth/start`'s answer to a browser sign-in. */
export interface ManagedMcpOAuthWebStartResponse {
  authorizationUrl: string;
  attemptId: string;
  connectionId: string;
}

/**
 * The start's answer with `appCompletion`. No `authorizationUrl`: it carries the state, which the
 * desktop's renderer never receives. `launchUrl` is the API's one-time redirect to it
 * (`/api/mcp/oauth/launch/<token>`), the only URL the desktop opens in the system browser.
 */
export interface ManagedMcpOAuthAppStartResponse {
  attemptId: string;
  connectionId: string;
  launchUrl: string;
}

export type ManagedMcpOAuthStartResponse = ManagedMcpOAuthWebStartResponse | ManagedMcpOAuthAppStartResponse;

/** `POST /api/mcp/oauth/attempts/:attemptId/complete`. */
export interface ManagedMcpOAuthAppCompleteRequest {
  /** The one-time completion code the loopback received. */
  code: string;
  codeVerifier: string;
}

/**
 * Why an Agent was not given a member's own account (#wg-apps-ux:#61): it is on another member's
 * own account (never moved; taken back first), or the App is turned off for it (someone else's
 * Agent: always; one's own: while the App doesn't let members connect their own account).
 * `app_off_for_agent` is the old rule's switch (`enabled = false`); `excluded_by_admin` is the same
 * stop under the account model (Server flag `mcp_account_model`): the Agent is excluded from the App.
 */
export type McpPersonalGrantRefusal = "uses_another_personal_account" | "app_off_for_agent" | "excluded_by_admin";

/** An Agent asked for and not given a member's own account, with why. */
export interface McpPersonalGrantNotGiven {
  agentId: string;
  reason: McpPersonalGrantRefusal;
}

export interface ManagedMcpOAuthAppCompleteResponse {
  attemptId: string;
  status: "connected";
  connectionId: string;
  /** A personal sign-in's Agents it was not given (#wg-apps-ux:#61); absent when none. */
  notGiven?: McpPersonalGrantNotGiven[];
}

export interface ManagedMcpServerView {
  id: string;
  name: string;
  description: string | null;
  provider: ManagedMcpProvider;
  authMode: ManagedMcpAuthMode;
  oauthStatus: ManagedMcpOAuthStatus;
  transport: typeof MANAGED_MCP_TRANSPORT;
  endpointUrl: string;
  enabled: boolean;
  configVersion: number;
  catalogVersion: number;
  toolCatalog: ManagedMcpToolCatalogEntry[];
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  credentialHeaderNames: string[];
  /**
   * Header names this server REQUIRES, from the pinned registry snapshot it was imported under.
   * A backward-compatible contract extension for task #21, not a disguised zero-output change.
   *
   * Names only. Never values, and deliberately never a per-item "is this one filled" -- that would
   * turn the management view into an oracle for which specific secret is missing.
   * `hasCredentials` keeps reporting overall presence and nothing finer.
   * Empty array when the server requires none; hand-created servers are always empty.
   */
  requiredCredentialHeaderNames: string[];
  hasCredentials: boolean;
  assignment: ManagedMcpAssignmentView | null;
  usage: ManagedMcpUsageView | null;
  /** Only in an Agent's catalogue (`GET /api/mcp/agents/:agentId`). */
  agentConnection?: ManagedMcpAgentConnectionView;
  /** The App's Profile logo and homepage; only in an Agent's catalogue. */
  logoUrl?: string | null;
  homepageUrl?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedMcpAgentCatalogResponse {
  servers: ManagedMcpServerView[];
  recommendations: ManagedMcpRecommendation[];
}

/** One MCP App in the App lists (`GET /api/mcp/apps`). `appId` is `managed_mcp_servers.id`. */
export interface McpAppListItem {
  kind: "mcp";
  id: string;
  name: string;
  description: string | null;
  logoUrl: string | null;
  homepageUrl: string | null;
  category: string | null;
  distribution: "server_local";
  /**
   * Where the App came from; a Raft template (Notion, Linear) is maintained by Raft.
   * `publisherName`: who builds and hosts the template's server ("Notion"); null for a URL App or
   * a template that does not name one.
   */
  source: { kind: "url" | "template"; templateKey: string | null; maintainedByRaft: boolean; publisherName: string | null };
  /**
   * The host of the App's MCP server address ("mcp.feishu.cn"), for the card's source line: no
   * scheme, port, path, query or credentials. The App view already shows the address itself
   * (`server.endpointUrl`) to every viewer. Null when the stored address is not a valid https URL;
   * absent from a server older than this field.
   */
  endpointHost?: string | null;
  /**
   * `defaultConnectionStatus`: the auth status of the App's default Connection, null when it has none.
   * Always null for a viewer who does not manage integrations.
   */
  status: {
    health: "reachable" | "unreachable" | "unknown";
    toolCount: number;
    connectionCount: number;
    actionNeeded: number;
    defaultConnectionStatus: "ready" | "pending" | "needs_auth" | "expired" | "error" | null;
    /** Why the App can't be used now, for every viewer (McpAppStatusReason); absent from an older server. */
    reason?: McpAppStatusReason | null;
  };
}

/**
 * Why an MCP App can't be used now, in words every member may see (no account, signer or error
 * detail); `null` when it can be, or has not been checked yet.
 * - `disabled`: the App is turned off on this Server.
 * - When it needs an account and neither the App's shared default account nor the viewer's own
 *   account for it is ready: `needs_api_key` (an API-key App), `sign_in_expired` (an OAuth App whose
 *   default, or the viewer's own account, was signed in and stopped working), else `needs_sign_in`
 *   (never signed in, or signed out).
 * - `unreachable`: its last check failed for another reason.
 */
export type McpAppStatusReason = "disabled" | "needs_sign_in" | "sign_in_expired" | "needs_api_key" | "unreachable";

export interface McpAppListResponse {
  apps: McpAppListItem[];
}

export interface ManagedMcpRecommendation {
  id: string;
  name: string;
  description: string;
  provider: Exclude<ManagedMcpProvider, "custom">;
  authMode: "oauth";
  endpointUrl: string;
  credentialHeaderNames: string[];
}

export interface ManagedMcpRuntimeTool {
  mcpServerId: string;
  serverName: string;
  toolName: string;
  runtimeName: string;
  title?: string;
  description?: string;
  inputSchema: ManagedMcpJsonSchema;
  annotations?: ManagedMcpToolCatalogEntry["annotations"];
  configVersion: number;
  assignmentVersion: number;
}

/**
 * A connector this agent would have tools from, but that is not usable now
 * (an OAuth connection that is not connected). It contributes no tools; it is
 * listed so the agent can say "<serverName> is disconnected; someone who
 * manages this server's integrations has to reconnect it in Raft" instead of
 * acting as if the connector did not exist.
 */
export interface ManagedMcpUnavailableServer {
  mcpServerId: string;
  serverName: string;
  status: "reconnect_required";
}

/** Which account an MCP call used (RFC 087 §8, O5). Absent for auth-less Apps and older Servers. */
export type ManagedMcpAccountKind = "personal" | "shared";

/**
 * The account an Agent currently uses for an MCP App (RFC 087 §8, D9).
 * Never carries an email or account label — only `kind` and, for a personal account, the owning
 * member's Raft handle (`users.name`) so the Agent knows who it acts as and who can reconnect it.
 */
export interface ManagedMcpAgentAccount {
  kind: ManagedMcpAccountKind;
  /** Present only when `kind === "personal"`: the owning member's Raft handle (`users.name`). */
  authorizedBy?: string;
}

/** Per granted enabled MCP App in the runtime snapshot (RFC 087 §8). */
export interface ManagedMcpRuntimeApp {
  mcpServerId: string;
  serverName: string;
  account: ManagedMcpAgentAccount | null;
  membersCanConnect: boolean;
}

export interface ManagedMcpRuntimeSnapshot {
  catalogVersion: 1;
  tools: ManagedMcpRuntimeTool[];
  /** Additive; absent from older Servers. Never mapped to tools. */
  unavailable?: ManagedMcpUnavailableServer[];
  /** Additive (RFC 087 §8); per granted enabled MCP App: current account + whether members can connect. */
  apps?: ManagedMcpRuntimeApp[];
}

export interface ManagedMcpCallRequest {
  mcpServerId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  expectedConfigVersion: number;
  expectedAssignmentVersion: number;
  /** The foreground turn's source message; absent for background work (see agentApiContract). */
  origin?: { sourceMessageId: string };
}

export type ManagedMcpResultContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ManagedMcpCallResult {
  content: ManagedMcpResultContent[];
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  /** Which account this call acted as (RFC 087 §8, O5). Absent for auth-less Apps, Raft Apps tools, and older Servers. */
  account?: { kind: ManagedMcpAccountKind };
}

function stableToolNameHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** How many characters of a connector or tool name an agent sees. */
export const MANAGED_MCP_PROMPT_NAME_LIMIT = 80;

/** Remote text on one line: control, format and line/paragraph separator characters become spaces. */
export function flattenManagedMcpPromptText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * A connector or tool name as agents read it, in prompts and error text.
 * `toolName` comes from the remote MCP server (and `serverName` from whoever
 * set the connector up), so neither may break out of the sentence it sits in:
 * one line, capped, and quoted (`JSON.stringify`). Use this for every name
 * that goes into model-facing text.
 */
export function formatManagedMcpPromptName(value: string): string {
  const chars = Array.from(flattenManagedMcpPromptText(value));
  const capped = chars.length > MANAGED_MCP_PROMPT_NAME_LIMIT ? `${chars.slice(0, MANAGED_MCP_PROMPT_NAME_LIMIT).join("")}…` : chars.join("");
  return JSON.stringify(capped);
}

/**
 * One canonical model-facing phrase for which account an MCP App uses (RFC 087 §8).
 * Used across CLI (`raft integration list`), Pi tool descriptions, native MCP proxy,
 * and `raft_apps_list` so local and hosted agents read identical words.
 */
export function formatManagedMcpAccountLabel(account: ManagedMcpAgentAccount): string {
  if (account.kind === "personal") {
    const handle = account.authorizedBy ? flattenManagedMcpPromptText(account.authorizedBy) : "";
    return handle ? `personal account of @${handle}` : "personal account";
  }
  return "shared account";
}

/**
 * Who can connect or reconnect an MCP App account (RFC 087 §8).
 * Shared across CLI, daemon refusals, server call errors, `raft_apps_list`, and SDK.
 */
export function formatManagedMcpWhoCanConnect(
  membersCanConnect: boolean,
  verb: "connect" | "reconnect" = "connect",
): string {
  if (membersCanConnect) {
    return `a Server owner/admin can ${verb} a shared account, or a member of this Server (not a guest) can connect their own`;
  }
  return `a Server owner/admin can ${verb} a shared account`;
}

/**
 * Self-contained bracketed notice appended when an MCP App switches account kind mid-session
 * (RFC 087 §8, O5). Names the App and, on personal -> shared, the previous member and what to check
 * before sensitive actions. Personal -> shared happens only once the personal grant is gone (taken
 * back, revoked, or its owner left): an unusable personal account is refused, never replaced (§5).
 */
export function formatManagedMcpAccountChangeNotice(input: {
  serverName: string;
  previous: ManagedMcpAgentAccount;
  currentKind: ManagedMcpAccountKind;
}): string {
  const app = formatManagedMcpPromptName(input.serverName);
  if (input.previous.kind === "personal" && input.currentKind === "shared") {
    const handle = input.previous.authorizedBy ? flattenManagedMcpPromptText(input.previous.authorizedBy) : "";
    const previousPhrase = handle ? `@${handle}'s personal account` : "its previous personal account";
    return `[Raft: this call to ${app} used its shared account, not ${previousPhrase} as before (it was taken back or revoked, or its owner left). Check the shared account still fits the task before anything sensitive.]`;
  }
  return `[Raft: this call to ${app} used a personal account, not its shared account as before.]`;
}

/** The prefix every runtime tool name of this connector starts with (`mcp_<id8>_`). */
export function formatManagedMcpRuntimeToolPrefix(mcpServerId: string): string {
  return `mcp_${mcpServerId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "server"}_`;
}

export function formatManagedMcpRuntimeToolName(mcpServerId: string, toolName: string): string {
  const serverPart = mcpServerId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "server";
  const toolPart = toolName
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "tool";
  return `mcp_${serverPart}_${toolPart}_${stableToolNameHash(`${mcpServerId}:${toolName}`)}`;
}
