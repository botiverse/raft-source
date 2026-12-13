import { registerAppLinkPreview, readAppLinkPreview, readLinkPreviewSourceInstallation, deleteAppLinkPreview, AppLinkPreviewConfigError } from "../services/appLinkPreviewService";
import { setAppCardEncryptionKey, removeAppCardEncryptionKey, AppCardEncryptionKeyError } from "../services/appCardEncryptionKeyService";
import { coalesceWakeIntoUnreadItem, inboxOnlyDeliveryUnavailable } from "../services/appItemWakeCoalescing";
import { getAppInstallationSetup, updateAppInstallationSetup, AppSetupConflictError } from "../services/appSetupService";
import {
  appInstalledPageUrl,
  deriveAppBotHandle,
  issueManagedAppBotCredential,
  readAppFacingInstallationBot,
  setManagedAppBotStatus,
  type ManagedAppBotCredentialRefusal,
} from "../services/appBotIdentityService";
import { asAppSetupInstallationId, AppSetupValidationError } from "@botiverse/raft-shared";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { Router, type Request, type Response, type Router as RouterType } from "express";
import {
  currentDate,
  noopTracer,
  type ActiveSpan,
  type ServerRole,
  type TraceAttributes,
  type TraceStatus,
  type Tracer,
} from "@botiverse/raft-shared";
import { requireAuth } from "../middleware/auth";
import { setRequestTraceBatchCounts, setRequestTraceErrorCode } from "../middleware/requestObservability";
import { projectCoarseServerPlan } from "../services/serverPlanProjection";
import * as oauthService from "../services/oauthService";
import { AGENT_COMPUTER_READ_SCOPE, listOAuthAgentDirectoryComputers, type OAuthDirectoryViewer } from "../services/oauthAgentDirectoryComputers";
import * as integrationAuditService from "../services/integrationAuditService";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { encodePixelAvatarKey, humanAvatarSvgPath } from "../services/pixelAvatarService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { addTraceEvent, errorClassOf, getCurrentTraceContext } from "../tracing/semanticTrace";
import { sanitizeRouteErrorMessage } from "../tracing/routeFailure";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import {
  APP_INSTALLATION_TOKEN_AUDIENCE,
  AppInstallationGroupNotGrantedError,
  discoverActiveAppInstallation,
  mintAppInstallationCredential,
} from "../services/appInstallationCredentialService";
import {
  AppOutboundPermissionError,
  updateAppInstallationSubscriptions,
} from "../services/appOutboundPermissionService";
import { getAppUrl } from "../config/appUrl";
import { getServer } from "../services/serverService";
import { UUID_RE } from "../lib/messageId";
import { broadcastAgentUpdated } from "./agentUpdatedBroadcast";
import { broadcastAgentCredentialRevocation } from "../replicaRouter";
import {
  decodeOidcAuthorizationCode,
  encodeOidcAuthorizationCode,
  getOidcJwks,
  oidcDiscoveryDocument,
  oidcIssuer,
  OIDC_SERVER_SEGMENT_PATTERN,
  signOidcAccountIdToken,
  signOidcIdToken,
  validateOidcAuthorizationCode,
  type OidcAuthorizationContext,
} from "../services/oidcService";
import { sendJsonServerError } from "./errorResponse";
import { refuseUnverifiedApprover } from "./secondFactor";
import { webSessionFamilyOf } from "../services/sessionService";
import { acceptLinkCardUpdate, LINK_CARD_UPDATE_INVALID_CLIENT, parseLinkCardUpdateBody } from "../services/linkCardUpdateService";
import { acceptLinkCardChanged, LINK_CARD_CHANGED_INVALID_CLIENT, parseLinkCardChangedBody } from "../services/linkCardChangedHints";
import {
  checkAccountAppServerAccess,
  evaluateAccountLoginGate,
  getAccountIdentityByAccessToken,
  getOAuthClientAccountLoginState,
  getOAuthClientAccountLoginStateById,
  isAccountIdentity,
  isServerInAccountAudience,
  issueAccountAuthorizationCode,
  listAccountAppServers,
  readAccountLoginStatus,
  OAuthGrantNotServerBoundError,
  OAuthLoginModeChangedError,
  OAuthRootIssuerRequiredError,
  type AccountLoginGateSurface,
  type AccountLoginStatusRead,
  type OAuthAccountAccessTokenIdentity,
} from "../services/oauthAccountLogin";
import { requestLinkCardChangedHints, requestLinkCardHints, sendLinkCardResponse } from "./linkCards";
import { resolveOAuthClientByKey } from "../services/oauthClientKeys";
import { getDb } from "../db/index";
import { isReturnUrlStillRegistered, matchRegisteredReturnUrl, readReturnUrlList } from "../services/oauthClientReturnUrls";
import { resolveRelatedConversationForAgent } from "../services/agentInboxItems";
import {
  appNotificationWakeRulesEnabled,
  decideIncomingAppEventWake,
  raiseAppTopicChoiceExpiry,
  setAppTopicChoice,
} from "../services/agentAppNotificationChoices";
import { appEventWakesWithoutRelation } from "../services/appNotificationWakeRules";
import { appEventRelationWarningsTotal, appEventTopicRefollowsTotal, appEventWakeCappedTotal, appEventWakeDecisionsTotal } from "../metrics";
import { APP_AGENT_EVENT_RELATIONS, type AppNotificationCategory } from "@botiverse/raft-shared";
import { refuse, refusalBody } from "../lib/refusal";
import {
  AGENT_DELETED_REASON,
  INSTALLATION_SUSPENDED_REASON,
  installationRemovedReason,
  missingInstallationReason,
  type AppRefusalReasonFields,
} from "../services/appInstallationRemovals";
import { serializeErrorForLog } from "../tracing/safeErrorLog";

// mergeParams: the OIDC endpoints are additionally mounted under
// /oidc/:server/api/oauth, and the handlers read that segment as the
// authoritative server scope.
export const oauthRouter: RouterType = Router({ mergeParams: true });


type OAuthSpanOutcome = TraceAttributes & {
  outcome: string;
  http_status: number;
};

function parseClientCredentials(req: Pick<Request, "headers" | "body">) {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
      const separator = decoded.indexOf(":");
      if (separator > 0) {
        return {
          clientId: decoded.slice(0, separator),
          clientSecret: decoded.slice(separator + 1),
        };
      }
    } catch {
      // fall through
    }
  }

  const bodyClientId = typeof req.body?.client_id === "string"
    ? req.body.client_id
    : typeof req.body?.clientId === "string"
      ? req.body.clientId
      : null;
  const bodyClientSecret = typeof req.body?.client_secret === "string"
    ? req.body.client_secret
    : typeof req.body?.clientSecret === "string"
      ? req.body.clientSecret
      : null;
  if (bodyClientId && bodyClientSecret) {
    return { clientId: bodyClientId, clientSecret: bodyClientSecret };
  }
  return null;
}

function startOAuthSpan(req: Request, name: string, attrs: TraceAttributes = {}): ActiveSpan {
  const tracer = (req.app.get("serverTracer") as Tracer | undefined) ?? noopTracer;
  return tracer.startSpan(name, {
    parent: getCurrentTraceContext(),
    surface: "server",
    kind: "server",
    attrs,
  });
}

function finishOAuthSpan(span: ActiveSpan, status: TraceStatus, attrs: OAuthSpanOutcome): void {
  span.addEvent("oauth.outcome", attrs);
  span.end(status, { attrs });
}

function hashedOAuthRequestIdForAudit(requestId: string): string {
  return `sha256:${createHash("sha256").update(requestId).digest("hex")}`;
}

function errorClass(error: unknown): string {
  return errorClassOf(error);
}

function requestedScopeCount(scopes: unknown): number {
  if (typeof scopes === "string") {
    return scopes.trim() ? scopes.trim().split(/\s+/).length : 0;
  }
  if (Array.isArray(scopes)) {
    return scopes.filter((scope) => typeof scope === "string" && scope.trim()).length;
  }
  return 0;
}

function requestedAgentInboundScopePresent(scopes: unknown): boolean {
  const values = typeof scopes === "string" ? scopes.trim().split(/\s+/) : Array.isArray(scopes) ? scopes : [];
  return values.some((scope) => scope === "agent:event:write" || scope === "agent:notification:write");
}

function eventKindAttr(kind: unknown): "event" | "notification" | "invalid" | "missing" {
  if (kind === "event" || kind === "notification") return kind;
  return kind === undefined || kind === null ? "missing" : "invalid";
}

function grantTypeAttr(grantType: unknown): "authorization_code" | "agent_request" | "unsupported" | "missing" {
  if (grantType === "authorization_code") return "authorization_code";
  if (grantType === "urn:slock:grant-type:agent_request") return "agent_request";
  return grantType === undefined || grantType === null || grantType === "" ? "missing" : "unsupported";
}

type OAuthLifecycleStage = "authorization" | "token_exchange";
type OAuthLifecycleResult =
  | "issued"
  | "client_auth_failed"
  | "unsupported_grant_type"
  | "missing_request"
  | "authorization_pending"
  | "access_denied"
  | "request_already_consumed"
  | "authorization_code_expired"
  | "not_found"
  | "invalid_request"
  | "invalid_resource"
  | "internal_error";

function auditClientKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return /^[a-z][a-z0-9-]{2,63}$/.test(normalized) ? normalized : undefined;
}

function tokenExchangeLifecycleResult(message: string): OAuthLifecycleResult {
  // RFC 079 phase 3a (Q3): a code issued before its App switched to account mode.
  if (message === "login_mode_changed") return "invalid_request";
  // A host skipped its confirm without a covering consent (#proj-workspace:#357).
  if (message === "consent_required") return "access_denied";
  if (message === "authorization_pending") return "authorization_pending";
  if (message === "access_denied" || message === "installation_suspended") return "access_denied";
  if (message === "request_already_consumed") return "request_already_consumed";
  if (message === oauthService.AUTHORIZATION_CODE_EXPIRED_ERROR || message === oauthService.AGENT_REQUEST_EXPIRED_ERROR) return "authorization_code_expired";
  if (message.includes("not found")) return "not_found";
  if (message.includes("resource")) return "invalid_resource";
  return "internal_error";
}

function safeErrorClass(error: unknown): string {
  try {
    if (error instanceof Error) {
      const name = error.name;
      return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) ? name : "unknown";
    }
    const kind = typeof error;
    return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(kind) ? kind : "unknown";
  } catch {
    return "unknown";
  }
}

function authorizationLifecycleResult(message: string): OAuthLifecycleResult {
  // RFC 079 phase 3a: a Server-bound continue for an App now in account mode.
  if (message === "login_mode_changed") return "invalid_request";
  if (message === "installation_suspended") return "access_denied";
  if (message === "app_not_available") return "not_found";
  if (message.includes("not found") || message.includes("member")) return "not_found";
  if (
    message.includes("returnUrl")
    || message.includes("scope")
    || message.includes("required")
    || message.includes("server does not match")
    || message.includes("server must be")
  ) {
    return "invalid_request";
  }
  return "internal_error";
}

async function recordOAuthLifecycle(input: {
  stage: OAuthLifecycleStage;
  result: OAuthLifecycleResult;
  outcome: "success" | "failure";
  clientId?: string | null;
  clientKey?: string;
  grantType?: ReturnType<typeof grantTypeAttr>;
  principalType?: "human" | "agent";
}) {
  await integrationAuditService.recordIntegrationAuditEventBestEffort({
    clientId: input.clientId ?? null,
    eventType: "oauth.lifecycle",
    outcome: input.outcome,
    source: "api",
    actor: { type: "system" },
    target: { type: "app", id: input.clientId ?? null },
    metadata: {
      stage: input.stage,
      result: input.result,
      ...(input.clientKey ? { clientKey: input.clientKey } : {}),
      ...(input.grantType ? { grantType: input.grantType } : {}),
      ...(input.principalType ? { principalType: input.principalType } : {}),
      ...(input.outcome === "failure" ? { errorClass: input.result } : {}),
    },
  });
}

async function requireOAuthClient(req: Request, res: Response) {
  const creds = parseClientCredentials(req);
  if (!creds) {
    // refusal-ok: shared with the OAuth token endpoint, which keeps its own error envelope.
    res.status(401).json({ error: "Client credentials are required" });
    return null;
  }
  const client = await oauthService.authenticateOAuthClient(creds.clientId, creds.clientSecret);
  if (!client) {
    // refusal-ok: shared with the OAuth token endpoint, which keeps its own error envelope.
    res.status(401).json({ error: "Invalid client credentials" });
    return null;
  }
  return client;
}

/** The answer for a token with no live identity: revoked, expired, a lost membership, a suspended installation. */
function sendInvalidAccessToken(res: Response) {
  // refusal-ok: the OAuth identity endpoints' own wire format (userinfo and the other Bearer endpoints).
  res.status(401).json({ error: "Invalid or expired access token" });
}

/**
 * The access token an `Authorization: Bearer` header carries, else null (no
 * header, another scheme). The one parser of this router's Bearer endpoints
 * and of their per-token rate limit (oauthIdentityTokenRateLimitKey).
 */
function bearerAccessToken(req: Pick<Request, "headers">): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7);
}

async function requireBearerIdentity(req: Request, res: Response) {
  const accessToken = bearerAccessToken(req);
  if (accessToken === null) {
    // refusal-ok: the OAuth identity endpoints' own wire format (userinfo and the other Bearer endpoints).
    res.status(401).json({ error: "Missing bearer token" });
    return null;
  }
  // RFC 079 phase 3a: only a token the server-mode lookup does not know may
  // be an account-mode one (design rule 5).
  const token = await oauthService.getIdentityByAccessToken(accessToken)
    ?? await getAccountIdentityByAccessToken(accessToken);
  if (!token) {
    sendInvalidAccessToken(res);
    return null;
  }
  // D21: an account-mode token has no Server, so a Server-scoped issuer's path
  // never matches it: the 401 bearerTokenMatchesPathScope's callers send.
  if (isAccountIdentity(token) && pathServerScope(req) !== undefined) {
    // refusal-ok: the OAuth identity endpoints' own wire format, as on /agents, /apps and /serverinfo.
    res.status(401).json({ error: "Access token was issued for a different Server than this issuer" });
    return null;
  }
  return token;
}

// Server mode keeps today's guest rule: guests may use apps (RFC 079 D19).
const SERVER_MODE_ALLOWS_GUESTS = true;

// RFC 079 §5.8: the longest an app may cache a role or membership answer.
const SERVER_ACCESS_CACHE_CONTROL = "private, max-age=60";

/**
 * The one answer when oauthService.checkAppServerAccess refuses (RFC 079 §5.5):
 * the same status, headers and bytes whether the server_id is unknown or
 * malformed, names another Server, a Server outside the app's audience or one
 * the principal may not act on, or the token lacks a scope. Names no Server.
 */
const SERVER_ACCESS_DENIED = Object.freeze({
  error: "server_access_denied",
  error_description: "This token cannot be used for this request on that Server.",
});

function sendServerAccessDenied(res: Response) {
  // refusal-ok: OAuth error envelope (error is a code, with error_description), the same bytes for every cause.
  res.status(403).set("Cache-Control", "no-store").json(SERVER_ACCESS_DENIED);
}

/**
 * `?server_id=` (RFC 079 D12) as sent: undefined when absent, else the raw
 * value. A repeated or nested parameter is no Server id; it becomes "", which
 * the access check refuses like any malformed id.
 */
function namedServerId(req: Request): string | undefined {
  const value = req.query.server_id;
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : "";
}

/** A Server as `/servers` and `/membership` show it: exactly these four fields (RFC 079 §5.3). */
function serverAccessEntry(server: oauthService.AppServerAccessServer) {
  return { id: server.id, slug: server.slug, name: server.name, role: server.role };
}

/**
 * The access check for an account-mode token on serverinfo and agents. It has
 * no Server of its own, so `?server_id=` is required: without it, the 400
 * /membership answers (sent here; null). Otherwise checkAccountAppServerAccess.
 */
async function checkNamedAccountServerAccess(
  req: Request,
  res: Response,
  token: OAuthAccountAccessTokenIdentity,
  requiredScopes: readonly string[],
): Promise<oauthService.AppServerAccess | null> {
  const serverId = namedServerId(req);
  if (serverId === undefined) {
    oidcJsonError(res, "invalid_request", "server_id is required");
    return null;
  }
  return checkAccountAppServerAccess({ token, serverId, requiredScopes });
}

/** userinfo for an account-mode token: server mode's human claims, in its order, without server_id, server_slug and server_role. */
function accountUserinfo(token: OAuthAccountAccessTokenIdentity, req: Request) {
  const emailClaims = oauthService.accessTokenHasScope(token, "email") && token.humanEmail
    ? {
        email: token.humanEmail,
        email_verified: token.humanEmailVerified === true,
      }
    : {};
  return {
    scope: token.scopes.join(" "),
    // RFC 084 §4: the id this token was issued under (its ID token's `aud`), not the App's current one.
    client_id: token.issuedClientKey,
    client_name: token.clientName,
    sub: token.humanId,
    type: "human",
    preferred_username: token.humanName,
    name: token.humanDisplayName || token.humanName,
    avatar_url: token.humanAvatarUrl,
    picture: userinfoHumanPictureUrl(token.humanAvatarUrl, req),
    description: token.humanDescription,
    ...emailClaims,
  };
}

function requiredScopeForEventKind(kind: unknown): string | null {
  if (kind === "notification") return "agent:notification:write";
  if (kind === "event") return "agent:event:write";
  return null;
}

function queryString(req: Request, name: string): string {
  const value = req.query[name];
  return typeof value === "string" ? value : "";
}

function oidcJsonError(res: Response, error: string, description: string, status = 400, reason?: AppRefusalReasonFields) {
  res.status(status).json({ error, error_description: description, ...reason });
}


/**
 * The `:server` segment when the OIDC endpoints are reached through their
 * server-scoped mount, else undefined. Express types route params from the
 * path literal, so the unscoped mounts legitimately have no such key.
 */
function pathServerScope(req: Pick<Request, "params">): string | undefined {
  const params = req.params as Record<string, string | undefined> | undefined;
  const value = params?.server;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Only the endpoints the scoped discovery document advertises are reachable
// under /oidc/:server/api/oauth. Mounting the whole router there would also
// expose routes that never read the segment -- agent requests, installation
// tokens, client lookup -- so they would answer under any Server prefix.
const OIDC_SCOPED_ROUTES = new Set([
  "GET /.well-known/openid-configuration",
  "GET /authorize",
  "POST /token",
  "GET /userinfo",
  "GET /jwks",
  "GET /serverinfo",
  "GET /agents",
  "GET /apps",
]);

/**
 * `METHOD /path` of a request beneath either mount, as the sets above name
 * routes: HEAD as GET, no trailing slash.
 */
function mountRouteKey(req: Pick<Request, "method" | "path">): string {
  const method = req.method === "HEAD" ? "GET" : req.method;
  const path = req.path.length > 1 ? req.path.replace(/\/+$/, "") : req.path;
  return `${method} ${path}`;
}

/**
 * Guards the whole server-scoped OIDC mount before any handler runs: a
 * malformed segment fails closed with 400 for every endpoint in the family, and
 * routes the scoped discovery document does not advertise are 404. Handlers
 * keep their own checks; this makes the path one authority for the family
 * instead of relying on each handler remembering to validate it.
 */
export function oidcScopedMountGuard(req: Request, res: Response, next: () => void) {
  const segment = pathServerScope(req);
  if (segment === undefined || !OIDC_SERVER_SEGMENT_PATTERN.test(segment)) {
    oidcJsonError(res, "invalid_request", "server must be a Server ID or slug");
    return;
  }
  if (!OIDC_SCOPED_ROUTES.has(mountRouteKey(req))) {
    // refusal-ok: OIDC mount guard answers in the OIDC wire format (error is a code).
    res.status(404).json({ error: "not_found" });
    return;
  }
  next();
}

/**
 * The Bearer identity endpoints (RFC 079 1a follow-up, Tenny,
 * #proj-apps:769a57d4). Apps call them from their own backend, so every user
 * of an App shares one IP: app.ts limits them per access token, and every
 * other route of this router keeps the per-IP auth limit.
 */
const OAUTH_IDENTITY_ROUTES = new Set([
  "GET /userinfo",
  "GET /servers",
  "GET /membership",
  "GET /serverinfo",
  "GET /agents",
  "GET /apps",
  // #proj-apps:#140: an App's check of its own agent event, from its backend.
  "GET /agent-events",
]);

/**
 * The per-token rate-limit key of a request beneath either mount: the SHA-256
 * (hex) of its access token, never the token, which would sit in the limiter's
 * store. Null when the request is not for an identity endpoint the mount
 * serves (the Server-scoped mount has no `servers` or `membership`) or carries
 * no Bearer token (no header, another scheme, an empty token): the per-IP
 * limit takes it. Read before the token is looked up, so an invalid token is
 * counted by its hash too.
 */
export function oauthIdentityTokenRateLimitKey(req: Pick<Request, "method" | "path" | "headers" | "params">): string | null {
  const route = mountRouteKey(req);
  if (!OAUTH_IDENTITY_ROUTES.has(route)) return null;
  if (pathServerScope(req) !== undefined && !OIDC_SCOPED_ROUTES.has(route)) return null;
  const accessToken = bearerAccessToken(req);
  if (!accessToken) return null;
  return createHash("sha256").update(accessToken).digest("hex");
}

const OAUTH_INSTALLATION_CLIENT_PATHS = new Set([
  "/installation-token",
  "/installations/lookup",
]);

/**
 * Whether a request on the root `/api/oauth` mount targets the client-authenticated
 * installation management endpoints covered by the per-client limiter (A3, #proj-stamp:#130).
 * Server-scoped mounts never serve these routes (404 in oidcScopedMountGuard) and keep the IP limit.
 * Strips at most one trailing slash and compares case-insensitively to match Express's default router.
 */
export function isOAuthInstallationClientRateLimitedRoute(req: Pick<Request, "method" | "path" | "params">): boolean {
  if (pathServerScope(req) !== undefined) return false;
  if (req.method !== "POST") return false;
  const path = (req.path.length > 1 ? req.path.replace(/\/$/, "") : req.path).toLowerCase();
  return OAUTH_INSTALLATION_CLIENT_PATHS.has(path);
}

/**
 * Whether a request on the root `/api/oauth` mount is `GET /account-logins/:sub`,
 * which app.ts limits per verified client on a budget of its own
 * (OAUTH_ACCOUNT_LOGIN_STATUS_RATE_LIMIT_PER_MINUTE), matched as Express does.
 * The Server-scoped mount never serves it (oidcScopedMountGuard's 404).
 */
export function isOAuthAccountLoginStatusRateLimitedRoute(req: Pick<Request, "method" | "path" | "params">): boolean {
  if (pathServerScope(req) !== undefined) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return /^\/account-logins\/[^/]+\/?$/i.test(req.path);
}

/** Whether the request supplies client credentials in Basic auth or body, matching `requireOAuthClient`. */
export function hasOAuthClientCredentials(req: Pick<Request, "headers" | "body">): boolean {
  return parseClientCredentials(req) !== null;
}

export type OAuthInstallationClientRateLimitCheck = (clientId: string) => Promise<boolean>;

const OAUTH_INSTALLATION_CLIENT_RATE_LIMIT_CHECK_LOCAL = "oauthInstallationClientRateLimitCheck";

export function setOAuthInstallationClientRateLimitCheck(
  res: Response,
  check: OAuthInstallationClientRateLimitCheck,
): void {
  res.locals[OAUTH_INSTALLATION_CLIENT_RATE_LIMIT_CHECK_LOCAL] = check;
}

async function consumeOAuthInstallationClientRateLimit(res: Response, clientId: string): Promise<boolean> {
  const check = res.locals[OAUTH_INSTALLATION_CLIENT_RATE_LIMIT_CHECK_LOCAL] as OAuthInstallationClientRateLimitCheck | undefined;
  if (!check) return true;
  return check(clientId);
}

/**
 * On a server-scoped mount, a bearer token must belong to that Server. Without
 * this, a valid path for Server B would answer userinfo/serverinfo for a token
 * issued on Server A. The unscoped mount has no segment and is unaffected.
 */
function bearerTokenMatchesPathScope(
  req: Request,
  token: { serverId: string; serverSlug: string | null },
): boolean {
  const scope = pathServerScope(req);
  return scope === undefined || scope === token.serverId || scope === token.serverSlug;
}

export function oidcDiscoveryHandler(req: Request, res: Response) {
  const serverSegment = pathServerScope(req);
  if (serverSegment !== undefined && !OIDC_SERVER_SEGMENT_PATTERN.test(serverSegment)) {
    // refusal-ok: OIDC discovery keeps the OAuth error envelope (error is a code).
    res.status(400).json({ error: "invalid_request", error_description: "server must be a Server ID or slug" });
    return;
  }
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      ...oidcDiscoveryDocument(serverSegment),
      scopes_supported: oauthService.PUBLIC_RAFT_OAUTH_SCOPES,
    });
  } catch (error) {
    console.error("OIDC discovery configuration error:", error);
    res.status(503).json({ error: "oidc_not_configured" });
  }
}

export function oidcJwksHandler(_req: Request, res: Response) {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(getOidcJwks());
  } catch (error) {
    console.error("OIDC JWKS configuration error:", error);
    res.status(503).json({ error: "oidc_not_configured" });
  }
}

oauthRouter.get("/.well-known/openid-configuration", oidcDiscoveryHandler);
oauthRouter.get("/jwks", oidcJwksHandler);

oauthRouter.get("/authorize", (req, res) => {
  const responseType = queryString(req, "response_type");
  const clientId = queryString(req, "client_id").trim();
  const redirectUri = queryString(req, "redirect_uri").trim();
  const scope = queryString(req, "scope").trim() || "openid profile";
  const state = queryString(req, "state");
  const nonce = queryString(req, "nonce");
  const codeChallenge = queryString(req, "code_challenge");
  const codeChallengeMethod = queryString(req, "code_challenge_method");
  const responseMode = queryString(req, "response_mode");
  // Server scope is taken from the mount path (/oidc/:server/...), never
  // from a query parameter: clients that reject query components could not
  // supply one. An unscoped mount leaves this undefined.
  const serverScope = pathServerScope(req) ?? "";

  if (responseType !== "code") {
    oidcJsonError(res, "unsupported_response_type", "Only response_type=code is supported");
    return;
  }
  if (!clientId) {
    oidcJsonError(res, "invalid_request", "client_id is required");
    return;
  }
  if (!redirectUri) {
    oidcJsonError(res, "invalid_request", "redirect_uri is required");
    return;
  }
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("invalid protocol");
    if (parsed.hash || parsed.username || parsed.password) throw new Error("invalid redirect URI components");
  } catch {
    oidcJsonError(res, "invalid_request", "redirect_uri must be an absolute HTTP(S) URL without credentials or a fragment");
    return;
  }
  if (!scope.split(/\s+/).includes("openid")) {
    oidcJsonError(res, "invalid_scope", "The openid scope is required for OIDC authorization");
    return;
  }
  if (responseMode && responseMode !== "query") {
    oidcJsonError(res, "invalid_request", "Only response_mode=query is supported");
    return;
  }
  if (codeChallenge && codeChallengeMethod !== "S256") {
    oidcJsonError(res, "invalid_request", "Only code_challenge_method=S256 is supported");
    return;
  }
  if (codeChallenge && !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    oidcJsonError(res, "invalid_request", "code_challenge must be a valid S256 challenge");
    return;
  }
  if (!codeChallenge && codeChallengeMethod) {
    oidcJsonError(res, "invalid_request", "code_challenge is required when code_challenge_method is set");
    return;
  }
  if (nonce.length > 512) {
    oidcJsonError(res, "invalid_request", "nonce must be no longer than 512 characters");
    return;
  }
  if (serverScope && !OIDC_SERVER_SEGMENT_PATTERN.test(serverScope)) {
    oidcJsonError(res, "invalid_request", "server must be a Server ID or slug");
    return;
  }
  // `?server=` used to carry the scope and no longer does. Reject it loudly
  // instead of ignoring it: a client that still sends one believes it is
  // restricting the login, and silently honouring the wrong scope is exactly
  // the failure this change exists to remove.
  if (Object.prototype.hasOwnProperty.call(req.query, "server")) {
    oidcJsonError(
      res,
      "invalid_request",
      "The server query parameter is no longer supported; use the server-scoped issuer at /oidc/<server>",
    );
    return;
  }

  const setup = new URL("/login-with-raft/setup", getAppUrl());
  setup.searchParams.set("flow", "oidc");
  setup.searchParams.set("client_id", clientId);
  setup.searchParams.set("return_to", redirectUri);
  setup.searchParams.set("scope", scope);
  if (state) setup.searchParams.set("state", state);
  if (nonce) setup.searchParams.set("nonce", nonce);
  if (codeChallenge) setup.searchParams.set("code_challenge", codeChallenge);
  if (codeChallengeMethod) setup.searchParams.set("code_challenge_method", codeChallengeMethod);
  if (serverScope) setup.searchParams.set("server", serverScope);
  // OIDC `prompt`: the values that ask for the person again (`consent`,
  // `login`) go on to the setup page, so a host that would skip an
  // already-given confirm (#proj-workspace:#357) shows it instead. Any other
  // value is dropped, as before; nothing on the server acts on it.
  const promptAgain = queryString(req, "prompt").split(/\s+/).filter((value) => value === "consent" || value === "login");
  if (promptAgain.length > 0) setup.searchParams.set("prompt", [...new Set(promptAgain)].join(" "));
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, setup.toString());
});

// App-owned configuration; the Basic credentials select the App, never a body ID.
// `sourceInstallation` (beside `registration`, additive) says whether the
// previews can show on the App's own Server and, if not, who must act.
oauthRouter.get("/link-preview", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const client = await requireOAuthClient(req, res);
  if (!client) return;
  res.json({ registration: await readAppLinkPreview(client.id), sourceInstallation: await readLinkPreviewSourceInstallation(client) });
});
oauthRouter.put("/link-preview", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const client = await requireOAuthClient(req, res);
  if (!client) return;
  try {
    const registration = await registerAppLinkPreview(client, req.body);
    res.json({ registration, sourceInstallation: await readLinkPreviewSourceInstallation(client) });
  }
  catch (error) {
    res.status(error instanceof AppLinkPreviewConfigError ? error.status : 502).json({ error: error instanceof AppLinkPreviewConfigError ? error.message : "Link preview registration unavailable" });
  }
});
oauthRouter.delete("/link-preview", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const client = await requireOAuthClient(req, res);
  if (!client) return;
  await deleteAppLinkPreview(client);
  res.status(204).end();
});
// RFC 086 §5.2: the App's card encryption key (the public key card
// SecretInputs are sealed to), on its link-preview registration. Only the
// App's own Basic client credentials (requireOAuthClient, as above) may set or
// remove it: a session, a Server admin or an agent has no route to it.
// Refusals never echo the body. The App reads it back in GET /link-preview.
oauthRouter.put("/link-preview/encryption-key", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const client = await requireOAuthClient(req, res);
  if (!client) return;
  try {
    const key = await setAppCardEncryptionKey(client, req.body);
    res.json({ encryption_key: { jwk: key.jwk, kid: key.kid, set_at: key.setAt.toISOString() } });
  } catch (error) {
    if (error instanceof AppCardEncryptionKeyError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
    console.error("[AppCardEncryptionKey] set failed", error instanceof Error ? error.name : "unknown");
    res.status(500).json({ error: "Card encryption key unavailable" });
  }
});
oauthRouter.delete("/link-preview/encryption-key", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const client = await requireOAuthClient(req, res);
  if (!client) return;
  await removeAppCardEncryptionKey(client);
  res.status(204).end();
});
// The App's terminal update for one interactive link card operation (RFC 076
// §6.5; services/linkCardUpdateService.ts). Basic client credentials only (the
// body is raw bytes, parsed strictly, and carries no client fields); not on the
// server-scoped mount. 401 before the body is read as JSON.
oauthRouter.post("/link-preview/card-updates", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const creds = parseClientCredentials(req);
  const client = creds ? await oauthService.authenticateOAuthClient(creds.clientId, creds.clientSecret) : null;
  if (!client) { sendLinkCardResponse(res, LINK_CARD_UPDATE_INVALID_CLIENT); return; }
  const request = parseLinkCardUpdateBody(req.body);
  if (!request) { refuse(res, 400, { code: "INVALID_REQUEST", error: "Invalid card update" }); return; }
  try {
    sendLinkCardResponse(res, await acceptLinkCardUpdate({ client: { id: client.id, clientId: client.clientId }, request, hints: requestLinkCardHints(req) }));
  } catch (error) {
    // Never log the token, body or operation.
    console.error("[LinkCardUpdate] failed", error instanceof Error ? error.name : "unknown");
    res.status(500).json({ error: "Couldn't record this update. Retry with the same update_id.", code: "INTERNAL" });
  }
});
// The App says its objects changed (services/linkCardChangedHints.ts): Raft
// nudges their recent readers to read the cards again. Basic client
// credentials only, as card-updates (the body is raw bytes, ≤ 16 KiB, parsed
// strictly); 401 before the body is read as JSON. Never says who reads what.
oauthRouter.post("/link-preview/changed", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const creds = parseClientCredentials(req);
  const client = creds ? await oauthService.authenticateOAuthClient(creds.clientId, creds.clientSecret) : null;
  if (!client) { sendLinkCardResponse(res, LINK_CARD_CHANGED_INVALID_CLIENT); return; }
  const body = parseLinkCardChangedBody(req.body);
  if ("error" in body) { refuse(res, 400, { code: "INVALID_REQUEST", error: body.error }); return; }
  try {
    sendLinkCardResponse(res, await acceptLinkCardChanged({ app: { id: client.id, key: client.clientId, hints: requestLinkCardChangedHints(req) }, objects: body.objects }));
  } catch (error) {
    // Never log the body or its objects.
    console.error("[LinkCardChanged] failed", { app_key: client.clientId, error: serializeErrorForLog(error) });
    res.status(500).json({ error: "Couldn't take these changes. Log it and carry on: cards update on their next display.", code: "INTERNAL" });
  }
});

/**
 * An installation the App's client credentials do not reach: the same status,
 * sentence and code whether the id is malformed, unknown, another App's or
 * suspended.
 */
const ACTIVE_INSTALLATION_NOT_FOUND = Object.freeze({
  code: "installation_not_found",
  error: "Active installation not found",
});

// RFC 051: client-authenticated mint for a distinct installation credential.
// This token class is opaque/hash-only and is rejected by principal routes.
oauthRouter.post("/installation-token", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    if (!(await consumeOAuthInstallationClientRateLimit(res, client.id))) return;
    const installationId = typeof req.body?.installation_id === "string"
      ? req.body.installation_id
      : typeof req.body?.installationId === "string"
        ? req.body.installationId
        : "";
    if (!installationId) {
      refuse(res, 400, { code: "invalid_input", error: "installation_id is required" });
      return;
    }
    const credential = await mintAppInstallationCredential({
      clientId: client.id,
      installationId,
      requestedGroups: req.body?.groups,
      audience: APP_INSTALLATION_TOKEN_AUDIENCE,
    });
    if (!credential) {
      refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND);
      return;
    }
    res.json({
      access_token: credential.token,
      token_type: credential.tokenType,
      expires_in: credential.expiresIn,
      installation_id: credential.installationId,
      server_id: credential.serverId,
      grant_revision: credential.grantRevision,
      groups: credential.groups,
      audience: credential.audience,
    });
  } catch (error) {
    if (error instanceof AppInstallationGroupNotGrantedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof AppOutboundPermissionError) {
      refuse(res, 400, { code: "invalid_input", error: error.message });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to mint installation credential",
      logPrefix: "Mint app installation credential error:",
      err: error,
    });
  }
});

// Client-authenticated discovery for Apps installed across many Servers. The
// authenticated client identity is the App boundary; callers never select a
// client and a miss does not disclose another App's installation.
oauthRouter.post("/installations/lookup", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    if (!(await consumeOAuthInstallationClientRateLimit(res, client.id))) return;
    const serverId = typeof req.body?.server_id === "string"
      ? req.body.server_id.trim()
      : typeof req.body?.serverId === "string"
        ? req.body.serverId.trim()
        : "";
    if (!serverId) {
      refuse(res, 400, { code: "invalid_input", error: "server_id is required" });
      return;
    }
    if (!UUID_RE.test(serverId)) {
      refuse(res, 400, { code: "invalid_input", error: "server_id must be a Server ID" });
      return;
    }

    const installation = await discoverActiveAppInstallation({
      clientId: client.id,
      serverId,
    });
    if (!installation) {
      // The same 404; about the App's own installation (suspended, or gone)
      // it adds `reason` (docs/raft-app/README.md "Refusal reasons").
      const reason = await missingInstallationReason({ clientId: client.id, serverId });
      refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND, reason ?? undefined);
      return;
    }
    res.json({
      installation_id: installation.installationId,
      server_id: installation.serverId,
      // This App's own Login with Raft mode (`"server"` | `"account"`), read
      // only with its authenticated client credentials (never unauthenticated,
      // RFC 079 D4).
      login_mode: installation.loginMode,
      // The Server's slug and name as they are now: show them, don't store them.
      server: { id: installation.serverId, slug: installation.serverSlug, name: installation.serverName },
      // This App's page on the Server, for a person to open now.
      app_page_url: appInstalledPageUrl({ serverSlug: installation.serverSlug, appId: client.id }),
      setup: await getAppInstallationSetup({ clientId: client.id, serverId: installation.serverId }),
      // The App's bot here (null when it ships none). Read it again right
      // before showing `add_url` to a person; never store the link.
      bot: await readAppFacingInstallationBot({
        installationId: installation.installationId,
        clientId: client.id,
      }),
    });
  } catch (error) {
    sendJsonServerError(req, res, {
      error: "Failed to discover installation",
      logPrefix: "Discover app installation error:",
      err: error,
    });
  }
});

const BOT_TOKEN_REFUSALS: Record<Exclude<ManagedAppBotCredentialRefusal, "installation_not_found">, { status: number; error: string }> = {
  bot_not_granted: { status: 403, error: "Bot grant not active for this installation" },
  bot_not_active: { status: 404, error: "No active bot for this installation" },
  credential_exists: { status: 409, error: "The bot already has a live key; send rotate: true to replace it" },
};

// An App's own client credentials buy its managed Bot's
// `sk_agent_*` key on one installation. A user's or agent's OAuth access token
// is not accepted: the Bot's authority is the admin's per-installation bot
// grant, and a one-hour delegated token must not become a long-lived Bot key.
// The key is returned once; only its hash is stored.
oauthRouter.post("/installations/:installationId/bot-token", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    const installationId = req.params.installationId;
    if (!UUID_RE.test(installationId)) {
      refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND);
      return;
    }
    const result = await issueManagedAppBotCredential({
      clientId: client.id,
      installationId,
      rotate: req.body?.rotate === true || req.body?.rotate === "true",
    });
    if (!result.ok) {
      // The same answer as a malformed id above, in status, sentence and code.
      if (result.reason === "installation_not_found") { refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND); return; }
      const refusal = BOT_TOKEN_REFUSALS[result.reason];
      // bot_not_granted adds `state` (not_added, declined, installation_suspended) and `add_url`.
      res.status(refusal.status).json({ error: refusal.error, code: result.reason, ...("bot" in result ? result.bot : {}) });
      return;
    }
    // A rotation is often a leak response: end the old key's cached auth on
    // every task now, not at the cache's 30 s bound (#proj-deploy:#47).
    if (result.rotated) await broadcastAgentCredentialRevocation(result.agentId);
    res.json({
      credentialId: result.credentialId,
      apiKey: result.apiKey,
      agentId: result.agentId,
      scopes: result.scopes,
      rotated: result.rotated,
    });
  } catch (error) {
    sendJsonServerError(req, res, {
      error: "Failed to issue bot key",
      logPrefix: "Issue app bot key error:",
      err: error,
    });
  }
});

// P4b: the app publishes its managed Bot's status with the same client
// credentials that issue its key — Slack's App Home "what the bot is doing".
// The line renders on the Bot's identity card; NULL clears it. Presence is
// still never fabricated: this is app-published text, not a liveness signal.
const BOT_STATUS_MAX_LENGTH = 160;
oauthRouter.put("/installations/:installationId/bot-status", async (req, res) => {
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    const installationId = req.params.installationId;
    if (!UUID_RE.test(installationId)) {
      refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND);
      return;
    }
    const { text } = req.body ?? {};
    if (text !== null && text !== undefined && (typeof text !== "string" || text.trim().length === 0 || text.length > BOT_STATUS_MAX_LENGTH)) {
      refuse(res, 400, { code: "invalid_input", error: "text must be null or a non-empty string up to 160 characters" });
      return;
    }
    const updated = await setManagedAppBotStatus({
      clientId: client.id,
      installationId,
      text: text == null ? null : (text as string).trim(),
    });
    if (!updated.ok) {
      if (updated.reason === "installation_not_found") {
        refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND);
        return;
      }
      // refusal-ok: top-level `state` and `add_url` the App reads, as on bot-token.
      res.status(403).json({ error: "Bot grant not active for this installation", code: updated.reason, ...updated.bot });
      return;
    }
    broadcastAgentUpdated(req, updated.serverId, updated.agentId);
    res.json({ ok: true });
  } catch (error) {
    sendJsonServerError(req, res, {
      error: "Failed to set bot status",
      logPrefix: "Set app bot status error:",
      err: error,
    });
  }
});

// Completion comes from the authenticated App backend, never from a browser
// return URL. Installation IDs are identifiers and cannot authenticate a user.
oauthRouter.put("/installations/:installationId/setup", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    const installationId = asAppSetupInstallationId(req.params.installationId);
    const { revision, status } = req.body ?? {};
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647
      || (status !== "pending" && status !== "complete")) {
      refuse(res, 400, { code: "invalid_input", error: "revision and status (pending or complete) are required" }); return;
    }
    const setup = await updateAppInstallationSetup({ clientId: client.id, installationId, revision, status });
    if (!setup) { refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND); return; }
    res.json(setup);
  } catch (err) {
    if (err instanceof AppSetupValidationError) { refuse(res, 400, { code: "invalid_input", error: err.message }); return; }
    if (err instanceof AppSetupConflictError) { refuse(res, 409, { code: "app_setup_conflict", error: err.message }); return; }
    sendJsonServerError(req, res, { error: "Failed to update App setup", logPrefix: "Update App setup error:", err });
  }
});

oauthRouter.put("/installations/:installationId/subscriptions", async (req, res) => {
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    const updated = await updateAppInstallationSubscriptions({
      installationId: req.params.installationId,
      clientId: client.id,
      subscribedEvents: req.body?.events,
      actor: { type: "app", id: client.id },
    });
    if (!updated) {
      refuse(res, 404, ACTIVE_INSTALLATION_NOT_FOUND);
      return;
    }
    res.json({
      installation_id: updated.id,
      subscribed_events: updated.subscribedEvents,
      subscription_revision: updated.subscriptionRevision,
    });
  } catch (error) {
    if (error instanceof AppOutboundPermissionError) {
      refuse(res, 400, { code: "invalid_input", error: error.message });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to update installation subscription",
      logPrefix: "Update app installation subscription error:",
      err: error,
    });
  }
});

// A human login the app is not available for on that Server (RFC 079 §5.6):
// the same bytes on the lookup and the continue, whether the client is
// unknown, the Server is outside its audience, or the person is not a member
// there. Nothing in it names, counts or hints at a Server (D4).
const APP_NOT_AVAILABLE_BODY = Object.freeze({
  error: "This app isn't available to you.",
  code: "app_not_available",
});

type HumanLoginAvailability =
  | { kind: "refused" }
  | { kind: "outside_audience"; role: ServerRole }
  | {
    kind: "suspended";
    role: ServerRole;
    client: Awaited<ReturnType<typeof oauthService.listSuspendedThirdPartyOAuthClients>>[number];
  }
  | {
    kind: "available";
    role: ServerRole;
    client: NonNullable<Awaited<ReturnType<typeof oauthService.getOAuthClientForServer>>>;
  };

/**
 * Membership, then audience, then suspension (RFC 079 L1); each is read only
 * when the one before it passed. A non-member is refused after one read,
 * whatever the client, so never learns whether an app is installed or
 * suspended there; for a member, an unknown client and one outside the
 * audience take the same reads.
 */
async function resolveHumanLoginAvailability(input: {
  clientKey: string;
  serverId: string;
  userId: string;
  /** The key read; a lookup batch passes one shared by its Servers (ClientLookupReads). */
  resolveClientKey?: ClientLookupReads["resolveClientKey"];
}): Promise<HumanLoginAvailability> {
  // Not a Server id: no one is a member of it.
  if (!UUID_RE.test(input.serverId)) return { kind: "refused" };
  const role = await getActorServerRoleInServer(input.serverId, "user", input.userId);
  if (!role) return { kind: "refused" };
  const client = await oauthService.getOAuthClientForServer({
    clientKey: input.clientKey,
    serverId: input.serverId,
  });
  if (client) return { kind: "available", role, client };
  const resolvedKey = await (input.resolveClientKey ?? resolveOAuthClientByKey)(input.clientKey);
  const suspended = (await oauthService.listSuspendedThirdPartyOAuthClients(input.serverId))
    .find((candidate) => candidate.id === resolvedKey?.id);
  if (suspended) return { kind: "suspended", role, client: suspended };
  return { kind: "outside_audience", role };
}

/**
 * The lookup's `returnUrls` (#wg-apps-ux:#48): only for an App with more than
 * one, so every existing App's answer stays byte for byte as frozen
 * (oauthServerModeFrozen.api.test.ts); `returnUrl` is the first either way.
 */
async function lookupReturnUrls(client: { id: string; returnUrl: string | null }): Promise<{ returnUrls?: string[] }> {
  const list = await readReturnUrlList(getDb(), client);
  return list.length > 1 ? { returnUrls: list } : {};
}

/** The setup page's lookup adds this to an account-mode App's answer (RFC 079 Q1); a server-mode answer is unchanged. */
const ACCOUNT_LOGIN_MODE_FIELD = Object.freeze({ loginMode: "account" as const });

/**
 * RFC 079 phase 3a: what the App's login mode makes of a Server-bound login
 * step the membership read let through (design §1 rows 3 and 4), read after
 * it (L1). "server": the App is in server mode (or unknown); today's answer.
 * "account": in account mode, the kill switch on for the person, no guest on
 * S (D7) and, with `inAudience`, S in the App's account-mode audience.
 * "refused": in account mode otherwise; the one refusal, the bytes a person
 * outside the audience gets, so neither the switch nor the mode shows.
 */
async function accountModeOnServer(input: {
  clientKey: string;
  serverId: string;
  userId: string;
  role: ServerRole;
  inAudience: boolean;
  surface: Extract<AccountLoginGateSurface, "lookup" | "authorize">;
  /** The App's login-mode read; a lookup batch passes one shared by its Servers (ClientLookupReads). */
  accountLoginState?: ClientLookupReads["accountLoginState"];
}): Promise<"server" | "account" | "refused"> {
  const state = await (input.accountLoginState ?? getOAuthClientAccountLoginState)(input.clientKey);
  if (state?.loginMode !== "account") return "server";
  if (input.role === "guest") return "refused";
  const gate = await evaluateAccountLoginGate({
    userId: input.userId,
    clientRecordId: state.id,
    accountLoginSuspendedAt: state.accountLoginSuspendedAt,
    surface: input.surface,
  });
  if (!gate.allowed) return "refused";
  if (input.inAudience && !(await isServerInAccountAudience(input))) return "refused";
  return "account";
}

/**
 * The lookup's reads that do not depend on the Server: the client key, the
 * public Marketplace list and the App's login mode. The single `server_id=`
 * form reads them as it always has (DIRECT_CLIENT_LOOKUP_READS); a batch
 * shares one of each across its Servers (sharedClientLookupReads).
 */
type ClientLookupReads = {
  resolveClientKey: (clientKey: string) => ReturnType<typeof resolveOAuthClientByKey>;
  listPublicMarketplaceClients: () => ReturnType<typeof oauthService.listPublicMarketplaceOAuthClients>;
  accountLoginState: (clientKey: string) => ReturnType<typeof getOAuthClientAccountLoginState>;
};

const DIRECT_CLIENT_LOOKUP_READS: ClientLookupReads = {
  resolveClientKey: (clientKey) => resolveOAuthClientByKey(clientKey),
  listPublicMarketplaceClients: () => oauthService.listPublicMarketplaceOAuthClients(),
  accountLoginState: (clientKey) => getOAuthClientAccountLoginState(clientKey),
};

/**
 * One read of each per request, the first caller's; the rest await the same
 * promise. A read that fails is forgotten, so the next Server reads again (as
 * its own single lookup would) instead of failing with it.
 */
function sharedClientLookupReads(): ClientLookupReads {
  const perKey = <R>(read: (key: string) => Promise<R>) => {
    const reads = new Map<string, Promise<R>>();
    return (key: string): Promise<R> => {
      let pending = reads.get(key);
      if (!pending) {
        pending = read(key);
        reads.set(key, pending);
        pending.catch(() => reads.delete(key));
      }
      return pending;
    };
  };
  const marketplace = perKey(() => DIRECT_CLIENT_LOOKUP_READS.listPublicMarketplaceClients());
  return {
    resolveClientKey: perKey(DIRECT_CLIENT_LOOKUP_READS.resolveClientKey),
    listPublicMarketplaceClients: () => marketplace(""),
    accountLoginState: perKey(DIRECT_CLIENT_LOOKUP_READS.accountLoginState),
  };
}

/** One Server's answer of the lookup: the status and body the single form sends for it. */
type ClientLookupAnswer = { status: 200 | 403; body: object };

const CLIENT_NOT_AVAILABLE_ANSWER: ClientLookupAnswer = Object.freeze({ status: 403, body: APP_NOT_AVAILABLE_BODY });

/**
 * The setup page's lookup on one Server, for the single `server_id=` form and
 * each Server of a `server_ids=` batch alike, so the two cannot answer a
 * Server differently. Every refusal is CLIENT_NOT_AVAILABLE_ANSWER, the RFC
 * 079 D4 bytes pinned by the oauthServerModeFrozen fixture.
 */
async function lookupClientOnServer(input: {
  clientId: string;
  serverId: string;
  userId: string;
  requestedScopes: string[];
  reads: ClientLookupReads;
}): Promise<ClientLookupAnswer> {
  const { clientId, serverId, userId, requestedScopes, reads } = input;
  const availability = await resolveHumanLoginAvailability({
    clientKey: clientId,
    serverId,
    userId,
    resolveClientKey: reads.resolveClientKey,
  });
  if (availability.kind === "refused") return CLIENT_NOT_AVAILABLE_ANSWER;
  if (availability.kind === "suspended") {
    // Installed here but suspended: say so to a member (the picker shows it
    // as unavailable), never offer an install, and never issue a code.
    const suspended = availability.client;
    const loginMode = await accountModeOnServer({
      clientKey: suspended.clientId,
      serverId,
      userId,
      role: availability.role,
      inAudience: false,
      surface: "lookup",
      accountLoginState: reads.accountLoginState,
    });
    if (loginMode === "refused") return CLIENT_NOT_AVAILABLE_ANSWER;
    return {
      status: 200,
      body: {
        clientId: suspended.clientId,
        appType: suspended.appType,
        name: suspended.name,
        description: suspended.description,
        homepageUrl: suspended.homepageUrl,
        returnUrl: suspended.returnUrl,
        ...await lookupReturnUrls(suspended),
        logoUrl: suspended.logoUrl,
        allowedScopes: suspended.allowedScopes,
        availability: "suspended",
        ...(loginMode === "account" ? ACCOUNT_LOGIN_MODE_FIELD : {}),
      },
    };
  }
  const publicClients = availability.kind === "outside_audience" || availability.client.appType === "third_party_global"
    ? await reads.listPublicMarketplaceClients()
    : [];
  const resolvedMarketplaceKey = publicClients.length > 0 ? await reads.resolveClientKey(clientId) : null;
  const marketplaceClient = publicClients.find((candidate) => (
    candidate.id === clientId || candidate.id === resolvedMarketplaceKey?.id
  ));
  if (availability.kind === "outside_audience") {
    // Outside the audience: only a public Marketplace app gets an answer
    // other than the refusal (install inline, D5).
    if (!marketplaceClient) return CLIENT_NOT_AVAILABLE_ANSWER;
    const loginMode = await accountModeOnServer({
      clientKey: marketplaceClient.clientId,
      serverId,
      userId,
      role: availability.role,
      inAudience: false,
      surface: "lookup",
      accountLoginState: reads.accountLoginState,
    });
    if (loginMode === "refused") return CLIENT_NOT_AVAILABLE_ANSWER;
    const scopeValidation = requestedScopes.length > 0
      ? oauthService.validateOAuthScopesForClient(requestedScopes, marketplaceClient)
      : null;
    return {
      status: 200,
      body: {
        id: marketplaceClient.id,
        clientId: marketplaceClient.clientId,
        appType: marketplaceClient.appType,
        name: marketplaceClient.name,
        description: marketplaceClient.description,
        homepageUrl: marketplaceClient.homepageUrl,
        returnUrl: marketplaceClient.returnUrl,
        ...await lookupReturnUrls(marketplaceClient),
        logoUrl: marketplaceClient.logoUrl,
        setupUrl: marketplaceClient.setupUrl,
        setupDescription: marketplaceClient.setupDescription,
        allowedScopes: marketplaceClient.allowedScopes,
        // Installing from this page approves these with the login scopes,
        // and confirms this prompt-text revision (task #4).
        appNotificationGroups: marketplaceClient.appNotificationGroups,
        promptTextRevisionId: marketplaceClient.promptTextRevisionId,
        marketplace: true,
        availability: "install_required",
        installation: {
          serverId,
          canInstall: availability.role === "owner" || availability.role === "admin",
        },
        // The App ships a bot: the page's install offers "Also add @handle"
        // and sends `bot`, as Settings > Apps does. Not installed here, so the
        // handle is the one a grant would take.
        ...(marketplaceClient.enableBot ? { bot: { handle: deriveAppBotHandle(marketplaceClient.clientId) } } : {}),
        ...(scopeValidation ? { scopeValidation } : {}),
        ...(loginMode === "account" ? ACCOUNT_LOGIN_MODE_FIELD : {}),
      },
    };
  }

  const { client } = availability;
  // An account-mode App is ready only where its account-mode audience holds
  // the person (no guest, the App enabled): where POST /authorize/account
  // would let them in.
  const loginMode = await accountModeOnServer({
    clientKey: client.clientId,
    serverId,
    userId,
    role: availability.role,
    inAudience: true,
    surface: "lookup",
    accountLoginState: reads.accountLoginState,
  });
  if (loginMode === "refused") return CLIENT_NOT_AVAILABLE_ANSWER;
  const scopeValidation = requestedScopes.length > 0
    ? oauthService.validateOAuthScopesForClient(requestedScopes, client)
    : null;
  // A host (Raft Desktop's built-in browser, the phone's) may skip its
  // confirm when the person already consented to this App and the consent
  // covers this login's scopes (#proj-workspace:#357). Only a ready answer
  // says so, and only when there is a consent: left out otherwise, so the
  // answer before a first login keeps its bytes. The skipped approval is
  // checked again by the server (`confirmSkipped`).
  const consentScopes = await oauthService.activeOAuthUserConsentScopes({
    userId,
    serverId: loginMode === "account" ? null : serverId,
    clientId: client.id,
  });
  const consent = consentScopes
    ? { granted: true, coversRequested: oauthService.consentCoversRequestedScopes(consentScopes, requestedScopes.length > 0 ? requestedScopes : ["openid", "profile"]) }
    : null;

  return {
    status: 200,
    body: {
      clientId: client.clientId,
      appType: client.appType,
      name: client.name,
      description: client.description,
      homepageUrl: client.homepageUrl,
      returnUrl: client.returnUrl,
      ...await lookupReturnUrls(client),
      logoUrl: client.logoUrl,
      setupUrl: client.setupUrl,
      setupDescription: client.setupDescription,
      allowedScopes: client.allowedScopes,
      marketplace: marketplaceClient ? true : undefined,
      availability: "ready",
      ...(scopeValidation ? { scopeValidation } : {}),
      ...(loginMode === "account" ? ACCOUNT_LOGIN_MODE_FIELD : {}),
      ...(consent ? { consent } : {}),
    },
  };
}

/** Most Servers one batch lookup answers for; a client with more sends several (#proj-workspace:#459). */
export const CLIENT_LOOKUP_BATCH_MAX = 50;

/**
 * Servers of a batch looked up at once. Each takes a few short reads; a bound
 * keeps one batch from taking every connection of the pool
 * (mapWithConcurrency).
 */
const CLIENT_LOOKUP_BATCH_CONCURRENCY = 5;

/**
 * A batch lookup's Servers after the first, counted against the limit that
 * counted the request once (app.ts, the auth limiter), so a batch costs what
 * the same single lookups would. Resolves false once the 429 is written.
 */
export type OAuthLookupBatchRateLimitCharge = (extraHits: number) => Promise<boolean>;

const OAUTH_LOOKUP_BATCH_RATE_LIMIT_CHARGE_LOCAL = "oauthLookupBatchRateLimitCharge";

export function setOAuthLookupBatchRateLimitCharge(res: Response, charge: OAuthLookupBatchRateLimitCharge): void {
  res.locals[OAUTH_LOOKUP_BATCH_RATE_LIMIT_CHARGE_LOCAL] = charge;
}

export async function chargeOAuthLookupBatch(res: Response, extraHits: number): Promise<boolean> {
  const charge = res.locals[OAUTH_LOOKUP_BATCH_RATE_LIMIT_CHARGE_LOCAL] as OAuthLookupBatchRateLimitCharge | undefined;
  if (!charge) return true;
  return charge(extraHits);
}

type ClientLookupBatchServerIds = { serverIds: string[] } | { problem: string };

/**
 * `server_ids`: 1 to CLIENT_LOOKUP_BATCH_MAX comma-separated ids, each once
 * (ignoring case, as a Server id is a UUID). Each id is looked up as sent,
 * untrimmed, as the single form looks up `server_id`.
 */
export function parseClientLookupBatchServerIds(raw: unknown): ClientLookupBatchServerIds {
  if (typeof raw !== "string") return { problem: "server_ids must be one comma-separated list of Server ids" };
  const serverIds = raw.split(",");
  if (serverIds.every((serverId) => !serverId.trim())) return { problem: "server_ids needs at least one Server id" };
  if (serverIds.some((serverId) => !serverId.trim())) return { problem: "server_ids has an empty entry between commas" };
  if (serverIds.length > CLIENT_LOOKUP_BATCH_MAX) {
    return { problem: `server_ids takes at most ${CLIENT_LOOKUP_BATCH_MAX} Server ids; send the rest in another request` };
  }
  if (new Set(serverIds.map((serverId) => serverId.toLowerCase())).size !== serverIds.length) return { problem: "server_ids lists the same Server id more than once" };
  return { serverIds };
}

/** A batch entry for a Server whose lookup failed unexpectedly; the other Servers still answer. */
function clientLookupFailedBody(req: Request, err: unknown) {
  const correlationId = getCurrentTraceContext()?.traceId ?? randomUUID();
  const errorClass = errorClassOf(err);
  const errorMessage = sanitizeRouteErrorMessage(err instanceof Error ? err.message : String(err ?? ""));
  console.error("Lookup OAuth client error:", { correlationId, method: req.method, route: "/api/oauth/clients/lookup", batch: true, errorClass, errorMessage });
  addTraceEvent("server.oauth.client_lookup.server_failed", {
    event_kind: "route_failure",
    outcome: "error",
    correlation_id: correlationId,
    error_class: errorClass,
    error_message: errorMessage,
  });
  return { error: "Failed to load OAuth client", code: "lookup_failed", correlationId };
}

oauthRouter.get("/clients/lookup", requireAuth, async (req, res) => {
  const clientId = typeof req.query.client_id === "string"
    ? req.query.client_id
    : typeof req.query.clientId === "string"
      ? req.query.clientId
      : "";
  const requestedScopes = typeof req.query.scope === "string"
    ? req.query.scope.split(/\s+/).map((scope) => scope.trim()).filter(Boolean)
    : [];

  if (!clientId.trim()) {
    refuse(res, 400, { code: "invalid_input", error: "clientId is required" });
    return;
  }

  // The batch form: one answer per Server, in the order given, each the
  // single form's status and body for that Server (#proj-workspace:#459).
  if (req.query.server_ids !== undefined) {
    if (req.query.server_id !== undefined || req.query.serverId !== undefined) {
      refuse(res, 400, { code: "invalid_input", error: "Send server_id or server_ids, not both" });
      return;
    }
    const parsed = parseClientLookupBatchServerIds(req.query.server_ids);
    if ("problem" in parsed) {
      refuse(res, 400, { code: "invalid_input", error: parsed.problem });
      return;
    }
    if (!(await chargeOAuthLookupBatch(res, parsed.serverIds.length - 1))) return;
    const reads = sharedClientLookupReads();
    const results = await mapWithConcurrency(parsed.serverIds, CLIENT_LOOKUP_BATCH_CONCURRENCY, async (serverId) => {
      try {
        const answer = await lookupClientOnServer({ clientId, serverId, userId: req.userId!, requestedScopes, reads });
        return { serverId, status: answer.status, body: answer.body };
      } catch (err) {
        // Every throw is this entry's 500: neither RefusalError nor the
        // RisingWave overload error is thrown on this path today. If one
        // starts to be, map it per entry as the single form does (Tenny).
        return { serverId, status: 500, body: clientLookupFailedBody(req, err) };
      }
    });
    setRequestTraceBatchCounts(res, results.map((result) => result.status));
    res.json({ results });
    return;
  }

  const serverId = typeof req.query.server_id === "string"
    ? req.query.server_id
    : typeof req.query.serverId === "string"
      ? req.query.serverId
      : "";
  if (!serverId.trim()) {
    refuse(res, 400, { code: "invalid_input", error: "serverId is required" });
    return;
  }

  try {
    const answer = await lookupClientOnServer({
      clientId,
      serverId,
      userId: req.userId!,
      requestedScopes,
      reads: DIRECT_CLIENT_LOOKUP_READS,
    });
    // refusal-ok: frozen contract: RFC 079 D4 requires these exact bytes for every case (pinned by the oauthServerModeFrozen fixture).
    res.status(answer.status).json(answer.body);
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load OAuth client",
      logPrefix: "Lookup OAuth client error:",
      err,
    });
  }
});

/** The unknown-agent answer of POST /requests/agent (requestAgentAccess's "Agent not found"). */
const AGENT_NOT_FOUND_MESSAGE = "Agent not found";

oauthRouter.post("/requests/agent", async (req, res) => {
  const span = startOAuthSpan(req, "server.oauth.agent_request.create", {
    client_credentials_present: Boolean(parseClientCredentials(req)),
    server_slug_present: typeof req.body?.serverSlug === "string" && Boolean(req.body.serverSlug.trim()),
    agent_name_present: typeof req.body?.agentName === "string" && Boolean(req.body.agentName.trim()),
    requested_scope_count: requestedScopeCount(req.body?.scopes),
    agent_inbound_scope_present: requestedAgentInboundScopePresent(req.body?.scopes),
  });
  const client = await requireOAuthClient(req, res);
  if (!client) {
    await recordOAuthLifecycle({
      stage: "authorization",
      result: "client_auth_failed",
      outcome: "failure",
      clientKey: auditClientKey(parseClientCredentials(req)?.clientId),
      grantType: "agent_request",
      principalType: "agent",
    });
    finishOAuthSpan(span, "ok", { outcome: "client_auth_failed", http_status: 401 });
    return;
  }

  try {
    const { serverSlug, agentName, agentId, scopes } = req.body ?? {};
    // `agentId` (stable across renames) wins over `agentName` when both are sent.
    if (agentId !== undefined && (typeof agentId !== "string" || !UUID_RE.test(agentId))) {
      throw new Error(AGENT_NOT_FOUND_MESSAGE);
    }
    const result = await oauthService.requestAgentAccess({
      clientId: client.id,
      serverSlug,
      agentName,
      agentId: agentId?.toLowerCase(),
      scopes,
    });
    await recordOAuthLifecycle({
      stage: "authorization",
      result: result.status === "approved" ? "issued" : "authorization_pending",
      outcome: "success",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: "agent_request",
      principalType: "agent",
    });
    res.json({
      requestId: result.request.id,
      status: result.status,
      client: {
        clientId: client.clientId,
        appType: client.appType,
        name: result.client.name,
        description: result.client.description,
        homepageUrl: result.client.homepageUrl,
      },
      agent: {
        id: result.agent.agentId,
        name: result.agent.agentName,
        displayName: result.agent.agentDisplayName,
        serverId: result.agent.serverId,
        serverSlug: result.agent.serverSlug,
      },
      scopes: result.request.scopes ?? [],
      // Pending only: why, and who can clear it (roles). An approved answer keeps its bytes.
      ...(result.status === "pending" && result.waitingOn ? { waitingOn: result.waitingOn } : {}),
    });
    finishOAuthSpan(span, "ok", {
      outcome: result.status,
      http_status: 200,
      grant_status: result.grantStatus,
      scope_count: result.request.scopes?.length ?? 0,
      agent_inbound_scope_present: requestedAgentInboundScopePresent(result.request.scopes),
    });
  } catch (err: any) {
    // An agent the installation doesn't reach, asked for by an App that can't
    // list this Server's agents: exactly the unknown agent's answer below, so
    // it learns nothing about whether the agent exists (#proj-apps:#102).
    const hiddenNotSelected = err instanceof oauthService.AgentNotSelectedError && !err.appSeesAgents;
    const message = hiddenNotSelected ? AGENT_NOT_FOUND_MESSAGE : err?.message || "Failed to request agent access";
    await recordOAuthLifecycle({
      stage: "authorization",
      result: authorizationLifecycleResult(message),
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: "agent_request",
      principalType: "agent",
    });
    if (err instanceof oauthService.AgentNotSelectedError && err.appSeesAgents) {
      finishOAuthSpan(span, "ok", { outcome: "agent_not_selected", http_status: 403, error_class: errorClass(err) });
      // refusal-ok: OAuth error envelope (error is a code, with error_description), as installation_suspended.
      res.status(403).json({
        error: "agent_not_selected",
        error_description: "This App's installation on the agent's Server is open to selected agents only, and this agent isn't one of them. A Server owner or admin, or the agent's creator, can turn it on for this App in Raft.",
      });
      return;
    }
    if (hiddenNotSelected) {
      finishOAuthSpan(span, "ok", { outcome: "not_found", http_status: 404, error_class: errorClass(new Error(AGENT_NOT_FOUND_MESSAGE)) });
      // Byte for byte the unknown agent's 404 below.
      refuse(res, 404, { code: "not_found", error: AGENT_NOT_FOUND_MESSAGE });
      return;
    }
    if (err instanceof oauthService.OAuthInstallationSuspendedError) {
      finishOAuthSpan(span, "ok", { outcome: "installation_suspended", http_status: 403, error_class: errorClass(err) });
      // refusal-ok: OAuth error envelope (error is a code, with error_description), as the token endpoint answers it.
      res.status(403).json({
        error: "installation_suspended",
        error_description: "This App's installation on the agent's Server is suspended. A Server owner or admin must restore it first.",
        ...INSTALLATION_SUSPENDED_REASON,
      });
      return;
    }
    // The unknown agent's 404 below, with why (docs/raft-app/README.md "Refusal reasons").
    if (err instanceof oauthService.OAuthInstallationRemovedError || err instanceof oauthService.OAuthAgentDeletedError) {
      finishOAuthSpan(span, "ok", { outcome: "not_found", http_status: 404, error_class: errorClass(new Error(AGENT_NOT_FOUND_MESSAGE)) });
      refuse(res, 404, { code: "not_found", error: AGENT_NOT_FOUND_MESSAGE }, err instanceof oauthService.OAuthAgentDeletedError
        ? AGENT_DELETED_REASON
        : installationRemovedReason(err.removal));
      return;
    }
    if (message.includes("not found") || message.includes("server")) {
      finishOAuthSpan(span, "ok", { outcome: "not_found", http_status: 404, error_class: errorClass(err) });
      refuse(res, 404, { code: "not_found", error: message });
      return;
    }
    if (message.includes("scope") || message.includes("required")) {
      finishOAuthSpan(span, "ok", { outcome: "invalid_request", http_status: 400, error_class: errorClass(err) });
      // refusal-ok: `error` can be a bare OAuth error code (invalid_scope, oauth.api.test.ts), not a sentence
      res.status(400).json({ error: message });
      return;
    }
    console.error("Request agent access error:", err);
    finishOAuthSpan(span, "error", { outcome: "error", http_status: 500, error_class: errorClass(err) });
    res.status(500).json({ error: "Failed to request agent access" });
  }
});

/** A requested scope the App may not ask for, or Raft does not support: the continue's 400, for the human and the account-mode login alike. */
function sendOAuthScopeNotAllowed(res: Response, err: oauthService.OAuthScopeNotAllowedError) {
  const { reason, disallowedScopes } = err.validation;
  const scopeList = disallowedScopes.join(", ");
  const errorCode = reason === "unsupported"
    ? "OAUTH_SCOPE_UNSUPPORTED"
    : reason === "not_allowed"
      ? "OAUTH_SCOPE_NOT_ALLOWED"
      : "OAUTH_SCOPE_INVALID";
  const errorDescription = reason === "unsupported"
    ? `Raft does not support the requested OAuth scope: ${scopeList}. Update the requested scopes and try again.`
    : reason === "not_allowed"
      ? `This OAuth client is not allowed to request: ${scopeList}. Update the client's allowed scopes and try again.`
      : `Some requested OAuth scopes are unsupported or not allowed for this client: ${scopeList}. Update the requested scopes or client permissions and try again.`;
  // refusal-ok: OAuth error envelope (error is the invalid_scope code), with top-level disallowedScopes the setup page reads.
  res.status(400).json({
    error: "invalid_scope",
    errorCode,
    error_description: errorDescription,
    disallowedScopes,
  });
}

const CONSENT_REQUIRED_BODY = Object.freeze({
  error: "This app needs your confirmation to sign you in.",
  code: "consent_required",
});

/**
 * RFC 079 phase 3a: the continue of a setup page opened before its App
 * switched to account mode. Only sent where the account-mode login is open to
 * the person (design §1 row 4); the page looks the App up again.
 */
const LOGIN_MODE_CHANGED_BODY = Object.freeze({
  error: "This app now signs you in with your Raft account. Reload this page to continue.",
  code: "login_mode_changed",
});

oauthRouter.post("/authorize/human", requireAuth, async (req, res) => {
  const {
    clientId,
    serverId,
    returnUrl,
    scopes,
    oidc,
    nonce,
    codeChallenge,
    codeChallengeMethod,
    server: serverHint,
    confirmSkipped,
  } = req.body ?? {};
  if (typeof clientId !== "string" || !clientId.trim()) {
    refuse(res, 400, { code: "invalid_input", error: "clientId is required" });
    return;
  }
  if (confirmSkipped !== undefined && typeof confirmSkipped !== "boolean") {
    refuse(res, 400, { code: "invalid_input", error: "confirmSkipped must be a boolean" });
    return;
  }
  if (typeof serverId !== "string" || !serverId.trim()) {
    await recordOAuthLifecycle({
      stage: "authorization",
      result: "invalid_request",
      outcome: "failure",
      clientKey: auditClientKey(clientId),
      grantType: "authorization_code",
      principalType: "human",
    });
    refuse(res, 400, { code: "invalid_input", error: "serverId is required" });
    return;
  }
  if (oidc === true) {
    if (typeof returnUrl !== "string" || !returnUrl.trim()) {
      refuse(res, 400, { code: "invalid_input", error: "returnUrl is required for OIDC authorization" });
      return;
    }
    if (nonce !== undefined && (typeof nonce !== "string" || nonce.length > 512)) {
      refuse(res, 400, { code: "invalid_input", error: "nonce must be a string no longer than 512 characters" });
      return;
    }
    if (codeChallenge !== undefined && (
      typeof codeChallenge !== "string"
      || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
      || codeChallengeMethod !== "S256"
    )) {
      refuse(res, 400, { code: "invalid_input", error: "OIDC PKCE requires a valid S256 code challenge" });
      return;
    }
    if (codeChallenge === undefined && codeChallengeMethod !== undefined) {
      refuse(res, 400, { code: "invalid_input", error: "codeChallenge is required when codeChallengeMethod is set" });
      return;
    }
  }

  try {
    // Issuing an app a code for this person needs a verified sign-in when
    // their two-step verification is on (the same check as approving a login).
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before signing in to this app.")) return;
    // Before anything else reads the Server or the app (RFC 079 L1).
    const availability = await resolveHumanLoginAvailability({
      clientKey: clientId,
      serverId,
      userId: req.userId!,
    });
    // RFC 079 phase 3a: an App in account mode takes no Server-bound login
    // (design §1 row 4). A page opened before the switch is told to reload
    // (409), only where the account-mode login is open to the person on S
    // (audience, no guest, the kill switch on); anywhere else the one
    // refusal. Before any write: the database refuses a Server-bound code for
    // it (migration 0560, rule (b)).
    if (availability.kind === "available" || availability.kind === "suspended") {
      const loginMode = await accountModeOnServer({
        clientKey: availability.client.clientId,
        serverId,
        userId: req.userId!,
        role: availability.role,
        inAudience: true,
        surface: "authorize",
      });
      if (loginMode === "account") throw new OAuthLoginModeChangedError();
      if (loginMode === "refused") throw new oauthService.OAuthAppNotAvailableError();
    }
    if (availability.kind === "suspended") throw new oauthService.OAuthInstallationSuspendedError();
    // The continue never installs, so a public Marketplace app not installed
    // here is refused like any other app outside the audience.
    if (availability.kind !== "available") throw new oauthService.OAuthAppNotAvailableError();
    if (oidc === true) {
      if (serverHint !== undefined) {
        if (typeof serverHint !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(serverHint)) {
          throw new Error("server must be a Server ID or slug");
        }
        const hintedServer = await getServer(serverId);
        if (!hintedServer || (serverHint !== hintedServer.id && serverHint !== hintedServer.slug)) {
          throw new Error("server does not match the selected Server");
        }
      }
      // One of the App's return URLs, exactly (oauthClientReturnUrls.ts); OIDC always names one.
      const registeredClient = availability.client;
      const registered = await readReturnUrlList(getDb(), registeredClient);
      const matched = matchRegisteredReturnUrl(registered, returnUrl);
      if (matched === "mismatch" || matched === null) {
        throw new Error("returnUrl does not match registered OAuth client");
      }
    }
    const result = await oauthService.issueHumanAuthorizationCode({
      clientKey: clientId,
      userId: req.userId!,
      serverId,
      returnUrl,
      scopes,
      approverSessionFamilyId: webSessionFamilyOf(req),
      approvalSource: oauthService.authorizationApprovalSource(req.body?.source),
      confirmSkipped: confirmSkipped === true,
    });

    const authorizationCode = oidc === true
      ? encodeOidcAuthorizationCode({
          requestId: result.code,
          clientId: clientId.trim(),
          // As the App sent it: its token request must send the same (RFC 6749 §4.1.3).
          redirectUri: returnUrl.trim(),
          ...(typeof nonce === "string" && nonce ? { nonce } : {}),
          ...(typeof codeChallenge === "string" && codeChallenge
            ? { codeChallenge, codeChallengeMethod: "S256" as const }
            : {}),
        })
      : result.code;

    res.json({
      code: authorizationCode,
      client: {
        clientId: result.client.clientId,
        appType: result.client.appType,
        name: result.client.name,
        description: result.client.description,
        homepageUrl: result.client.homepageUrl,
      },
      server: result.server,
      scopes: result.scopes,
      returnUrl: result.returnUrl,
    });
  } catch (err: any) {
    const message = err?.message || "Failed to issue Login with Raft code";
    await recordOAuthLifecycle({
      stage: "authorization",
      result: authorizationLifecycleResult(message),
      outcome: "failure",
      clientKey: auditClientKey(clientId),
      grantType: "authorization_code",
      principalType: "human",
    });
    if (err instanceof oauthService.OAuthAppNotAvailableError) {
      // refusal-ok: frozen contract: RFC 079 D4 requires these exact bytes for every case (pinned by the oauthServerModeFrozen fixture).
      res.status(403).json(APP_NOT_AVAILABLE_BODY);
      return;
    }
    if (err instanceof OAuthLoginModeChangedError) {
      refuse(res, 409, LOGIN_MODE_CHANGED_BODY);
      return;
    }
    if (err instanceof oauthService.OAuthConsentRequiredError) {
      refuse(res, 409, CONSENT_REQUIRED_BODY);
      return;
    }
    if (err instanceof oauthService.OAuthInstallationSuspendedError) {
      // refusal-ok: OAuth error envelope (error is a code, with error_description), as the token endpoint answers it.
      res.status(403).json({
        error: "installation_suspended",
        errorCode: "OAUTH_INSTALLATION_SUSPENDED",
        error_description: "This App's installation on the selected Server is suspended. Ask a Server owner or admin, or choose another Server.",
      });
      return;
    }
    if (err instanceof oauthService.OAuthScopeNotApprovedError) {
      // Sent back to the app (RFC 6749 §4.1.2.1), not shown on Raft: the
      // setup page redirects to `returnUrl`, the registered URL that
      // issueHumanAuthorizationCode already matched, with error and state.
      const scopeList = err.unapprovedScopes.join(", ");
      // refusal-ok: OAuth error envelope (error is the invalid_scope code), with top-level unapprovedScopes and returnUrl the setup page reads.
      res.status(400).json({
        error: "invalid_scope",
        errorCode: "OAUTH_SCOPE_NOT_APPROVED",
        error_description: scopeList
          ? `This Server's admin has not approved these scopes for the app: ${scopeList}.`
          : "This Server's admin has not approved any of the requested scopes for the app.",
        unapprovedScopes: err.unapprovedScopes,
        returnUrl: err.returnUrl,
      });
      return;
    }
    if (err instanceof oauthService.OAuthScopeNotAllowedError) {
      sendOAuthScopeNotAllowed(res, err);
      return;
    }
    if (
      message.includes("returnUrl")
      || message.includes("scope")
      || message.includes("required")
      || message.includes("server does not match")
      || message.includes("server must be")
    ) {
      // refusal-ok: an authorize answer's top-level `code` is the authorization code (agentAudienceJwtBuiltIn.api.test.ts asserts a refusal has none)
      res.status(400).json({ error: message });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to issue Login with Raft code",
      logPrefix: "Human authorization code error:",
      err,
    });
  }
});

// RFC 079 phase 3a, account mode: past the audience check, an App whose
// installations on every one of the person's (non-guest) Servers are
// suspended (Q4), and a Server-scoped issuer's page (D21).
const ACCOUNT_INSTALLATION_SUSPENDED_BODY = Object.freeze({
  error: "installation_suspended",
  errorCode: "OAUTH_INSTALLATION_SUSPENDED",
  error_description: "This App's installations on your Servers are suspended. Ask a Server owner or admin to restore it.",
});
const ROOT_ISSUER_REQUIRED_BODY = Object.freeze({ error: "invalid_request", code: "root_issuer_required" });

// RFC 079 phase 3a: an account-mode Login with Raft (design §3.1 step 2), a
// code for the person's login to the App that names no Server. Root mount
// only: it is not in OIDC_SCOPED_ROUTES, so a Server-scoped issuer answers 404
// (D21). Every refusal that could tell Apps apart is APP_NOT_AVAILABLE_BODY
// (D4/D11): an unknown App, one in server mode, a person outside its audience
// or a guest only, the kill switch off. root_issuer_required, the return URL
// and the scopes answer only past that check.
oauthRouter.post("/authorize/account", requireAuth, async (req, res) => {
  const {
    clientId,
    returnUrl,
    scopes,
    oidc,
    nonce,
    codeChallenge,
    codeChallengeMethod,
    confirmSkipped,
  } = req.body ?? {};
  // Sent at all, whatever its value: only a Server-scoped issuer's page sends it.
  const serverHinted = req.body?.server !== undefined;
  if (typeof clientId !== "string" || !clientId.trim()) {
    refuse(res, 400, { code: "invalid_input", error: "clientId is required" });
    return;
  }
  if (confirmSkipped !== undefined && typeof confirmSkipped !== "boolean") {
    refuse(res, 400, { code: "invalid_input", error: "confirmSkipped must be a boolean" });
    return;
  }
  if (typeof returnUrl !== "string" || !returnUrl.trim()) {
    refuse(res, 400, { code: "invalid_input", error: "returnUrl is required" });
    return;
  }
  if (oidc === true) {
    if (nonce !== undefined && (typeof nonce !== "string" || nonce.length > 512)) {
      refuse(res, 400, { code: "invalid_input", error: "nonce must be a string no longer than 512 characters" });
      return;
    }
    if (codeChallenge !== undefined && (
      typeof codeChallenge !== "string"
      || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
      || codeChallengeMethod !== "S256"
    )) {
      refuse(res, 400, { code: "invalid_input", error: "OIDC PKCE requires a valid S256 code challenge" });
      return;
    }
    if (codeChallenge === undefined && codeChallengeMethod !== undefined) {
      refuse(res, 400, { code: "invalid_input", error: "codeChallenge is required when codeChallengeMethod is set" });
      return;
    }
  }

  try {
    // As /authorize/human: issuing an app a code for this person needs a
    // verified sign-in when their two-step verification is on.
    if (await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before signing in to this app.")) return;
    const result = await issueAccountAuthorizationCode({
      clientKey: clientId,
      userId: req.userId!,
      returnUrl,
      scopes,
      serverHinted,
      approverSessionFamilyId: webSessionFamilyOf(req),
      approvalSource: oauthService.authorizationApprovalSource(req.body?.source),
      confirmSkipped: confirmSkipped === true,
    });
    const authorizationCode = oidc === true
      ? encodeOidcAuthorizationCode({
          requestId: result.code,
          clientId: clientId.trim(),
          // As the App sent it: its token request must send the same (RFC 6749 §4.1.3).
          redirectUri: returnUrl.trim(),
          ...(typeof nonce === "string" && nonce ? { nonce } : {}),
          ...(typeof codeChallenge === "string" && codeChallenge
            ? { codeChallenge, codeChallengeMethod: "S256" as const }
            : {}),
        })
      : result.code;
    res.json({
      code: authorizationCode,
      client: result.client,
      scopes: result.scopes,
      returnUrl: result.returnUrl,
    });
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "Failed to issue Login with Raft code";
    await recordOAuthLifecycle({
      stage: "authorization",
      result: authorizationLifecycleResult(message),
      outcome: "failure",
      clientKey: auditClientKey(clientId),
      grantType: "authorization_code",
      principalType: "human",
    });
    if (err instanceof oauthService.OAuthAppNotAvailableError) {
      // refusal-ok: frozen contract: RFC 079 D4 requires these exact bytes for every case (pinned by the oauthServerModeFrozen fixture).
      res.status(403).json(APP_NOT_AVAILABLE_BODY);
      return;
    }
    if (err instanceof oauthService.OAuthInstallationSuspendedError) {
      // refusal-ok: OAuth error envelope (error is a code, with error_description), as the token endpoint answers it.
      res.status(403).json(ACCOUNT_INSTALLATION_SUSPENDED_BODY);
      return;
    }
    if (err instanceof OAuthRootIssuerRequiredError) {
      // refusal-ok: OAuth error envelope (error is the invalid_request code); the body already carries its own code.
      res.status(400).json(ROOT_ISSUER_REQUIRED_BODY);
      return;
    }
    if (err instanceof oauthService.OAuthConsentRequiredError) {
      refuse(res, 409, CONSENT_REQUIRED_BODY);
      return;
    }
    if (err instanceof oauthService.OAuthScopeNotApprovedError) {
      // Sent back to the app at its registered URL, as /authorize/human's;
      // the account-mode wording names no Server.
      const scopeList = err.unapprovedScopes.join(", ");
      // refusal-ok: OAuth error envelope (error is the invalid_scope code), with top-level unapprovedScopes and returnUrl the setup page reads.
      res.status(400).json({
        error: "invalid_scope",
        errorCode: "OAUTH_SCOPE_NOT_APPROVED",
        error_description: scopeList
          ? `No Server where you can use this app has approved: ${scopeList}.`
          : "No Server where you can use this app has approved any of the requested scopes.",
        unapprovedScopes: err.unapprovedScopes,
        returnUrl: err.returnUrl,
      });
      return;
    }
    if (err instanceof oauthService.OAuthScopeNotAllowedError) {
      sendOAuthScopeNotAllowed(res, err);
      return;
    }
    if (message.includes("returnUrl") || message.includes("scope") || message.includes("required")) {
      // refusal-ok: an authorize answer's top-level `code` is the authorization code (oauthAccountLogin.api.test.ts asserts a refusal has none)
      res.status(400).json({ error: message });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to issue Login with Raft code",
      logPrefix: "Account authorization code error:",
      err,
    });
  }
});

oauthRouter.post("/token", async (req, res) => {
  // The mount path decides which issuer this token claims. Validated here so a
  // malformed segment is rejected outright rather than silently widening `iss`
  // to the unscoped issuer.
  const tokenServerScope = pathServerScope(req);
  if (tokenServerScope !== undefined && !OIDC_SERVER_SEGMENT_PATTERN.test(tokenServerScope)) {
    oidcJsonError(res, "invalid_request", "server must be a Server ID or slug");
    return;
  }
  const requestedGrantType = typeof req.body?.grantType === "string" ? req.body.grantType : typeof req.body?.grant_type === "string" ? req.body.grant_type : "";
  const presentedClientId = parseClientCredentials(req)?.clientId ?? "";
  const span = startOAuthSpan(req, "server.oauth.token.exchange", {
    client_credentials_present: Boolean(parseClientCredentials(req)),
    grant_type: grantTypeAttr(requestedGrantType),
    request_present: Boolean(req.body?.code || req.body?.requestId || req.body?.request_id),
    resource_present: Boolean(req.body?.resource),
  });
  const client = await requireOAuthClient(req, res);
  if (!client) {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "client_auth_failed",
      outcome: "failure",
      clientKey: auditClientKey(parseClientCredentials(req)?.clientId),
      grantType: grantTypeAttr(requestedGrantType),
    });
    finishOAuthSpan(span, "ok", { outcome: "client_auth_failed", http_status: 401 });
    return;
  }

  if (requestedGrantType !== "authorization_code" && requestedGrantType !== "urn:slock:grant-type:agent_request") {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "unsupported_grant_type",
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(requestedGrantType),
    });
    finishOAuthSpan(span, "ok", { outcome: "unsupported_grant_type", http_status: 400 });
    // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
    res.status(400).json({ error: "Unsupported grant type" });
    return;
  }

  // A token-only App (agent token type JWT) gets no ID token, for a person or
  // an agent: its agent tokens carry the same aud and, being JWT-typed, could
  // pass for one. It takes agent tokens only. Before the code is read, so an
  // outstanding code from before the switch is not consumed.
  if (client.agentTokenType === "JWT") {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "invalid_request",
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(requestedGrantType),
    });
    finishOAuthSpan(span, "ok", { outcome: "unauthorized_client", http_status: 400, grant_type: grantTypeAttr(requestedGrantType) });
    oidcJsonError(res, "unauthorized_client", "This App is token-only (its agent token type is JWT), so it can't exchange sign-in codes or agent login requests");
    return;
  }

  const grantType = requestedGrantType;
  let requestId = grantType === "authorization_code"
    ? typeof req.body?.code === "string" ? req.body.code : ""
    : typeof req.body?.requestId === "string" ? req.body.requestId : typeof req.body?.request_id === "string" ? req.body.request_id : "";
  if (!requestId) {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "missing_request",
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(grantType),
    });
    finishOAuthSpan(span, "ok", { outcome: "missing_request", http_status: 400, grant_type: grantType });
    // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
    res.status(400).json({ error: grantType === "authorization_code" ? "code is required" : "requestId is required" });
    return;
  }

  let oidcContext: OidcAuthorizationContext | null = null;
  try {
    if (grantType === "authorization_code") {
      oidcContext = decodeOidcAuthorizationCode(requestId);
    }
    // RFC 084 §4: a code issued before a rename stays valid when the App
    // exchanges it under its other id; the secret was checked on `client`.
    const codeClientKey = oidcContext && oidcContext.clientId !== presentedClientId
      && (await resolveOAuthClientByKey(oidcContext.clientId))?.id === client.id
      ? oidcContext.clientId : presentedClientId;
    // All accepted code shapes share the downgrade check, including legacy
    // human/Agent UUIDs and the agent_request grant, which have no challenge.
    validateOidcAuthorizationCode({
      context: oidcContext,
      clientId: codeClientKey,
      redirectUri: req.body?.redirect_uri,
      codeVerifier: req.body?.code_verifier,
    });
    if (oidcContext) requestId = oidcContext.requestId;
    // The App removed this return URL after the code was issued (Tenny bb40584a).
    if (oidcContext && !await isReturnUrlStillRegistered(getDb(), { clientId: client.id, returnUrl: oidcContext.redirectUri })) {
      throw new Error("invalid_oidc_redirect_uri");
    }
  } catch {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "invalid_request",
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(grantType),
    });
    finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
    oidcJsonError(res, "invalid_grant", "The authorization code, redirect URI, or PKCE verifier is invalid");
    return;
  }

  // Both legacy authorization codes and agent access requests resolve to the
  // UUID primary key on oauth_access_requests. Reject malformed values before
  // Drizzle binds them to PostgreSQL's uuid type: otherwise a caller-controlled
  // string becomes a driver error and the token endpoint returns a 500 with the
  // generated SELECT instead of a bounded OAuth error.
  if (!UUID_RE.test(requestId)) {
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: "invalid_request",
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(grantType),
      principalType: grantType === "authorization_code" ? "human" : "agent",
    });
    finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
    oidcJsonError(res, "invalid_grant", "The authorization request is invalid or has expired");
    return;
  }

  // RFC 084 §4: the id the App presented (the code's, when it names one; an id
  // of this App, checked above), not its current one. The ID token's `aud`,
  // and kept on the token for userinfo's `client_id`.
  const issuedClientKey = oidcContext?.clientId ?? presentedClientId;
  try {
    const exchanged = await oauthService.exchangeAccessRequest({
      clientId: client.id,
      issuedClientKey,
      requestId,
      codeVerifier: req.body?.agent_handoff_verifier,
      resource: req.body?.resource,
      requireServerBound: tokenServerScope !== undefined,
    });
    const expiresIn = Math.max(
      1,
      Math.floor((exchanged.expiresAt.getTime() - currentDate().getTime()) / 1000),
    );
    // RFC 079 phase 3a: an account-mode login (design §3.1 step 3). Only the
    // root issuer gets here (requireServerBound refuses it on a Server-scoped
    // one, D21), so `iss` is the root's. An hour at most, no refresh token
    // (D15); the ID token is server mode's without the server claims.
    if ("mode" in exchanged) {
      const account = exchanged.identity;
      const idToken = account
        ? signOidcAccountIdToken({
            issuer: oidcIssuer(),
            identity: {
              sub: account.humanId,
              clientId: issuedClientKey,
              scopes: account.scopes,
              type: "human",
              name: account.humanDisplayName || account.humanName,
              preferredUsername: account.humanName,
              picture: userinfoHumanPictureUrl(account.humanAvatarUrl, req),
              email: account.humanEmail,
              emailVerified: account.humanEmailVerified,
            },
            nonce: oidcContext?.nonce,
            expiresInSeconds: expiresIn,
          })
        : null;
      res.setHeader("Cache-Control", "no-store");
      res.json({
        access_token: exchanged.accessToken,
        token_type: "Bearer",
        expires_in: expiresIn,
        scope: exchanged.scopes.join(" "),
        ...(idToken ? { id_token: idToken } : {}),
      });
      finishOAuthSpan(span, "ok", {
        outcome: "issued",
        http_status: 200,
        grant_type: grantType,
        principal_type: "human",
        scope_count: exchanged.scopes.length,
        resource_bound: false,
        grant_bound: false,
      });
      return;
    }
    const identity = exchanged.identity;
    // A server-scoped token endpoint must only mint for a grant that belongs to
    // that server. The path decides `iss`, so without this check a client could
    // exchange a code at /oidc/<other>/api/oauth/token and receive a token whose
    // issuer names one Server while `server_id` names another. The client's own
    // `server_id` is not the right comparison: installed third-party apps
    // authorize on servers other than the one they were registered on, so the
    // grant's identity is the source of truth. Checked after the exchange
    // because that is where the grant's server is known; the minted token is
    // never returned, so rejecting here fails closed.
    if (tokenServerScope !== undefined) {
      const scopeMatchesGrant = identity != null
        && (tokenServerScope === identity.serverId || tokenServerScope === identity.serverSlug);
      if (!scopeMatchesGrant) {
        // Lifecycle results are a closed telemetry set with no grant-mismatch
        // member; `invalid_request` is the nearest existing value, so the
        // contract is not widened here. The client still gets `invalid_grant`.
        await recordOAuthLifecycle({
          stage: "token_exchange",
          result: "invalid_request",
          outcome: "failure",
          clientId: client.id,
          clientKey: client.clientId,
          grantType: grantTypeAttr(grantType),
          principalType: grantType === "authorization_code" ? "human" : "agent",
        });
        finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
        oidcJsonError(res, "invalid_grant", "The authorization was granted for a different Server than this issuer");
        return;
      }
    }
    const ownerSub = identity?.principalType === "agent" ? await oauthService.oauthAgentOwnerSub(identity.agentId!) : null;
    const idToken = identity
      ? signOidcIdToken({
          // `iss` must equal the issuer of the discovery document this client
          // was configured from, or verification fails on their side. The mount
          // path is exactly that signal: a token requested at
          // /oidc/<server>/api/oauth/token gets the matching scoped issuer,
          // and an unscoped request keeps the legacy issuer.
          issuer: oidcIssuer(undefined, tokenServerScope),
          identity: {
            sub: identity.principalType === "human" ? identity.humanId! : identity.agentId!,
            clientId: issuedClientKey,
            scopes: identity.scopes ?? [],
            type: identity.principalType,
            serverId: identity.serverId,
            serverSlug: identity.serverSlug,
            serverRole: identity.principalType === "human" ? identity.humanRole! : identity.agentRole!,
            name: identity.principalType === "human"
              ? identity.humanDisplayName || identity.humanName
              : identity.agentDisplayName || identity.agentName,
            preferredUsername: identity.principalType === "human" ? identity.humanName : identity.agentName,
            picture: identity.principalType === "human"
              ? userinfoHumanPictureUrl(identity.humanAvatarUrl, req)
              : userinfoAgentPictureUrl(identity.agentAvatarUrl, req),
            email: identity.principalType === "human" ? identity.humanEmail : null,
            emailVerified: identity.principalType === "human" ? identity.humanEmailVerified : null,
            ownerSub,
          },
          nonce: oidcContext?.nonce,
          expiresInSeconds: expiresIn,
        })
      : null;

    res.setHeader("Cache-Control", "no-store");
    res.json({
      access_token: exchanged.accessToken,
      token_type: "Bearer",
      expires_in: expiresIn,
      scope: exchanged.scopes.join(" "),
      ...(idToken ? { id_token: idToken } : {}),
      ...(exchanged.resource ? { resource: exchanged.resource } : {}),
      // The token names the installation it was issued under, so the App can
      // tell a later lookup's different id (a reinstall) from its own
      // (docs/raft-app/README.md "Refusal reasons"): an Agent's always, a
      // person's Server-bound one only when that installation is active.
      // Left out with none.
      ...(exchanged.installationId && (exchanged.token.principalType === "agent" || exchanged.installationStatus === "active")
        ? { installation_id: exchanged.installationId }
        : {}),
    });
    finishOAuthSpan(span, "ok", {
      outcome: "issued",
      http_status: 200,
      grant_type: grantType,
      principal_type: exchanged.token.principalType,
      scope_count: exchanged.scopes.length,
      resource_bound: Boolean(exchanged.resource),
      grant_bound: Boolean(exchanged.token.grantId),
    });
  } catch (err: any) {
    // D21: an account-mode code at a Server-scoped issuer gets the answer of a
    // grant for another Server, recorded as that one is. Refused before the
    // exchange wrote anything, so the code still works at the root issuer.
    if (err instanceof OAuthGrantNotServerBoundError) {
      await recordOAuthLifecycle({
        stage: "token_exchange",
        result: "invalid_request",
        outcome: "failure",
        clientId: client.id,
        clientKey: client.clientId,
        grantType: grantTypeAttr(grantType),
        principalType: "human",
      });
      finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
      oidcJsonError(res, "invalid_grant", "The authorization was granted for a different Server than this issuer");
      return;
    }
    const message = err?.message || "Failed to exchange access request";
    const lifecycleResult = tokenExchangeLifecycleResult(message);
    const auditRequestId = hashedOAuthRequestIdForAudit(requestId);
    const context = await oauthService.getOAuthAccessRequestAuditContext({
      clientId: client.id,
      requestId,
    }).catch(() => null);
    const legacyAuditErrorCode = lifecycleResult === "internal_error" ? "internal_error" : message;
    await recordOAuthLifecycle({
      stage: "token_exchange",
      result: lifecycleResult,
      outcome: "failure",
      clientId: client.id,
      clientKey: client.clientId,
      grantType: grantTypeAttr(grantType),
    });
    await integrationAuditService.recordIntegrationAuditEventBestEffort({
      serverId: context?.serverId ?? null,
      clientId: context?.clientId ?? client.id,
      eventType: "oauth.token_exchange_failed",
      outcome: "failure",
      source: "api",
      actor: { type: "system" },
      requester: context
        ? { type: context.principalType === "human" ? "human" : "agent", id: context.userId ?? context.agentId ?? null }
        : { type: "app", id: client.id },
      subject: context
        ? { type: context.principalType === "human" ? "human" : "agent", id: context.userId ?? context.agentId ?? null }
        : null,
      target: { type: "oauth_access_request", id: null },
      correlationId: auditRequestId,
      requestId: auditRequestId,
      metadata: {
        clientKey: client.clientId,
        grantType,
        errorCode: legacyAuditErrorCode,
        requestIdHash: auditRequestId,
      },
    });
    // RFC 079 phase 3a (Q3): a person's Server-bound code issued before its
    // App switched to account mode is dead, whatever its shape: a dead code's
    // invalid_grant.
    if (err instanceof OAuthLoginModeChangedError) {
      finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
      oidcJsonError(res, "invalid_grant", "The authorization code is invalid, expired, or has already been used");
      return;
    }
    if (
      oidcContext
      && (
        message === "request_already_consumed"
        || message === oauthService.AUTHORIZATION_CODE_EXPIRED_ERROR
        || message === oauthService.AGENT_REQUEST_EXPIRED_ERROR
        || message.includes("not found")
      )
    ) {
      finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
      oidcJsonError(res, "invalid_grant", "The authorization code is invalid, expired, or has already been used");
      return;
    }
    if (err instanceof oauthService.OAuthInstallationSuspendedError) {
      finishOAuthSpan(span, "ok", { outcome: "installation_suspended", http_status: 400, grant_type: grantType });
      oidcJsonError(res, "invalid_grant", "This App's installation on the Server is suspended; the authorization can no longer be exchanged", 400, INSTALLATION_SUSPENDED_REASON);
      return;
    }
    if (message === "authorization_pending") {
      finishOAuthSpan(span, "ok", { outcome: "authorization_pending", http_status: 400, grant_type: grantType });
      // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
      res.status(400).json({ error: "authorization_pending" });
      return;
    }
    if (message === "access_denied") {
      finishOAuthSpan(span, "ok", { outcome: "access_denied", http_status: 403, grant_type: grantType });
      // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
      res.status(403).json({
        error: "access_denied",
        ...(err instanceof oauthService.OAuthInstallationRemovedError ? installationRemovedReason(err.removal) : {}),
      });
      return;
    }
    if (message === "request_already_consumed") {
      finishOAuthSpan(span, "ok", { outcome: "request_already_consumed", http_status: 409, grant_type: grantType });
      // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
      res.status(409).json({
        error: message,
        error_description:
          "This Login with Raft request is one-time and has already been exchanged. Discard it and obtain a fresh request before retrying.",
        next_action: "obtain_fresh_request",
      });
      return;
    }
    if (message === oauthService.AGENT_REQUEST_EXPIRED_ERROR) {
      finishOAuthSpan(span, "ok", { outcome: "agent_request_expired", http_status: 400, grant_type: grantType });
      // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
      res.status(400).json({
        error: message,
        error_description: "This Agent Login request has expired. Obtain a fresh request before retrying.",
        next_action: "obtain_fresh_request",
      });
      return;
    }
    if (message === oauthService.AUTHORIZATION_CODE_EXPIRED_ERROR) {
      finishOAuthSpan(span, "ok", { outcome: "authorization_code_expired", http_status: 400, grant_type: grantType });
      // refusal-ok: OAuth token endpoint keeps its OAuth error envelope.
      res.status(400).json({
        error: message,
        error_description:
          "This Login with Raft authorization code has expired. Obtain a fresh human authorization before retrying.",
        next_action: "obtain_fresh_authorization",
      });
      return;
    }
    if (message === "openid_identity_unavailable") {
      finishOAuthSpan(span, "ok", { outcome: "invalid_grant", http_status: 400, grant_type: grantType });
      oidcJsonError(res, "invalid_grant", "The authorization identity is no longer available");
      return;
    }
    if (message.includes("not found")) {
      finishOAuthSpan(span, "ok", { outcome: "not_found", http_status: 404, grant_type: grantType, error_class: errorClass(err) });
      // refusal-ok: the token endpoint (RFC 6749 §5.2), whose clients read `error` as a code; moving it to oidcJsonError is a code change, not this slice
      res.status(404).json({ error: message });
      return;
    }
    if (message.includes("resource")) {
      finishOAuthSpan(span, "ok", { outcome: "invalid_resource", http_status: 400, grant_type: grantType, error_class: errorClass(err) });
      // refusal-ok: the token endpoint (RFC 6749 §5.2), whose clients read `error` as a code; moving it to oidcJsonError is a code change, not this slice
      res.status(400).json({ error: message });
      return;
    }
    const loggedErrorClass = safeErrorClass(err);
    console.error("[oauth] token_exchange_unexpected_error", { errorClass: loggedErrorClass });
    finishOAuthSpan(span, "error", { outcome: "error", http_status: 500, grant_type: grantType, error_class: loggedErrorClass });
    res.status(500).json({ error: "Failed to issue access token" });
  }
});

/** Told to an app whose agent event carries a payload (docs/raft-app/agent-events.md). */
const THIRD_PARTY_EVENT_PAYLOAD_WARNING = "payload is deprecated: agents see only the summary, and see the payload only if they read this event. Put what the agent needs in summary; payload will be removed.";

/** RFC 081 D7/D11: told to an app whose agent event has no `object.ref`. */
function thirdPartyEventObjectRefWarning(clientKey: string): string {
  return `object.ref is missing: this notice goes into the app's catch-all item app:${clientKey}. Send object.ref (the thing it is about, e.g. a PR) so notices about one object are read together.`;
}

/** dm:@Remy:#1: told to an app whose `delivery: "inbox"` could not be honoured, so the agent was woken as usual. */
const THIRD_PARTY_EVENT_INBOX_DELIVERY_UNAVAILABLE_WARNING = "delivery inbox is not available for this agent yet (its inbox has no app items): the event was delivered as wake.";

/** #proj-apps:#88: the same, because the agent's `raft` CLI said it can't list app inbox items. */
const THIRD_PARTY_EVENT_INBOX_DELIVERY_OLD_CLI_WARNING = "delivery inbox is not available for this agent yet: its raft CLI is too old to list app items in its inbox, so the agent was woken instead. This stops once its Computer is upgraded; nothing to change on your side.";

/** #proj-apps:#88: the same, because Raft has no answer yet from the agent's CLI on its current Computer. */
const THIRD_PARTY_EVENT_INBOX_DELIVERY_UNKNOWN_CLI_WARNING = "delivery inbox is not available for this agent yet: Raft has no recent answer from its raft CLI where it runs now (a new agent, one just moved or upgraded, or one not on a Computer that has run no command in the last day), so the agent was woken instead. This stops after the agent's next command; nothing to change on your side.";

/** RFC 081 D25 (#proj-apps:#101): told to an app whose event was kept in the inbox by the cap on wakes that get past an agent's settings. */
const THIRD_PARTY_EVENT_WAKE_CAPPED_WARNING = "wake capped: this app has woken this agent 20 times in the last hour with mentioned, review_requested or assignee past its notification settings, so this event was added to its inbox without a wake. Send those relations only on the event where they happen.";

/** The public docs of `relation` (raft-docs, Login with Raft: agent events). */
const AGENT_EVENT_RELATION_DOCS_URL = "https://docs.raft.build/developers/login-with-raft/#relation-how-the-event-involves-this-agent";

/** What a `relation` value Raft doesn't know looks like in a warning: cut and quoted, as the other fields' values. */
function quotedRelation(relation: string): string {
  return JSON.stringify(relation.slice(0, 40));
}

/** Told to an app whose agent event's `relation` Raft doesn't know, where the step-3 warning below is not (what the app sent holds it in the inbox, or a repeat). */
function thirdPartyEventRelationUnknownWarning(relation: string): string {
  return `relation ${quotedRelation(relation)} is not one Raft knows (${APP_AGENT_EVENT_RELATIONS.join(", ")}): the event was treated as having no relation.`;
}

/** Why a waking agent event is warned of step 3 (RFC 081 §15.9): no relation sent, or one Raft doesn't know. */
type AgentEventRelationWarning = "relation_missing" | "relation_unknown";

const STEP3_RELATION_CONSEQUENCE = "an event without a relation wakes the agent today, but a coming Raft release will add such events to the agent's inbox without waking it.";
const STEP3_RELATION_ADVICE = `Send relation (${APP_AGENT_EVENT_RELATIONS.slice(0, -1).join(", ")} or ${APP_AGENT_EVENT_RELATIONS.at(-1)}) to keep waking it; see ${AGENT_EVENT_RELATION_DOCS_URL}.`;

/**
 * #proj-apps:#101 (RFC 081 §15.9): told, weeks ahead of step 3, to an app
 * whose new event carries no relation Raft knows and that nothing it sent
 * holds in the inbox (appEventWakesWithoutRelation). For an unknown relation
 * it replaces the unknown-relation warning, saying the same and more.
 */
function thirdPartyEventStep3RelationWarning(unknownRelation: string | null): string {
  return unknownRelation === null
    ? `relation missing: ${STEP3_RELATION_CONSEQUENCE} ${STEP3_RELATION_ADVICE}`
    : `relation unknown: ${quotedRelation(unknownRelation)} is not a relation Raft knows, so this event has none; ${STEP3_RELATION_CONSEQUENCE} ${STEP3_RELATION_ADVICE}`;
}

/** RFC 081 D8: told to an app whose `object.conversation` the receiving agent can't open (or that does not exist: the same words). */
const THIRD_PARTY_EVENT_CONVERSATION_DROPPED_WARNING = "object.conversation was not kept: the receiving agent can't open that conversation. The notice was accepted without it.";

oauthRouter.post("/agent-events", async (req, res) => {
  const span = startOAuthSpan(req, "server.oauth.agent_event.ingest", {
    bearer_present: typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer "),
    requested_kind: eventKindAttr(req.body?.kind),
    target_override_present: Boolean(req.body?.agentId || req.body?.agent_id),
    external_event_id_present: Boolean(req.body?.externalEventId || req.body?.external_event_id),
    ttl_present: req.body?.ttlSeconds !== undefined || req.body?.ttl_seconds !== undefined,
    payload_present: req.body?.payload !== undefined,
    delivery_present: req.body?.delivery !== undefined,
  });
  // Which App sent it, once its token is known: the App's record id, the
  // `client_id` of third_party_agent_events, so refusals that leave no row
  // (a 400 for a malformed field) can be counted per App. Not a secret.
  let spanClient: TraceAttributes = {};
  const finishIngestSpan = (status: TraceStatus, attrs: OAuthSpanOutcome) => finishOAuthSpan(span, status, { ...attrs, ...spanClient });
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) {
      finishIngestSpan("ok", { outcome: "bearer_auth_failed", http_status: 401 });
      return;
    }
    spanClient = { client_id: token.clientRecordId };
    // An account-mode token (RFC 079 phase 3a) is a person's: this answer too.
    if (token.principalType !== "agent" || !token.agentId) {
      finishIngestSpan("ok", {
        outcome: "non_agent_token",
        http_status: 403,
        principal_type: token.principalType,
      });
      refuse(res, 403, { code: "forbidden", error: "agent token required" });
      return;
    }

    const expectedResource = oauthService.getAgentInboundOAuthResource(token.serverId);
    if (token.resource !== expectedResource) {
      finishIngestSpan("ok", {
        outcome: "resource_bound_token_required",
        http_status: 403,
        principal_type: token.principalType,
        resource_bound: Boolean(token.resource),
      });
      // refusal-ok: top-level `resource` the App reads to request a resource-bound token.
      res.status(403).json({ error: "resource-bound token required", resource: expectedResource });
      return;
    }

    const kind = req.body?.kind;
    const requiredScope = requiredScopeForEventKind(kind);
    if (!requiredScope) {
      finishIngestSpan("ok", {
        outcome: "invalid_kind",
        http_status: 400,
        principal_type: token.principalType,
        resource_bound: true,
      });
      refuse(res, 400, { code: "invalid_input", error: "kind must be event or notification" });
      return;
    }
    if (!oauthService.accessTokenHasScope(token, requiredScope)) {
      finishIngestSpan("ok", {
        outcome: "insufficient_scope",
        http_status: 403,
        principal_type: token.principalType,
        resource_bound: true,
        required_scope: requiredScope,
      });
      // refusal-ok: OAuth bearer error code (insufficient_scope) with top-level required_scope.
      res.status(403).json({ error: "insufficient_scope", required_scope: requiredScope });
      return;
    }

    const targetAgentId = typeof req.body?.agentId === "string"
      ? req.body.agentId
      : typeof req.body?.agent_id === "string"
        ? req.body.agent_id
        : token.agentId;
    if (targetAgentId !== token.agentId) {
      finishIngestSpan("ok", {
        outcome: "target_agent_mismatch",
        http_status: 403,
        principal_type: token.principalType,
        resource_bound: true,
        required_scope: requiredScope,
      });
      refuse(res, 403, { code: "forbidden", error: "token cannot target a different agent" });
      return;
    }

    // RFC 079 §5.4: server-mode agent-events keeps every answer above (the
    // resource binds the token's own Server). The shared checks run last, so
    // they only refuse what had no answer before (a disabled app, say), with
    // the one Server-access refusal.
    const access = await oauthService.checkAppServerAccess({
      token,
      serverId: token.serverId,
      requiredScopes: [requiredScope],
      allowGuests: SERVER_MODE_ALLOWS_GUESTS,
    });
    if (!access.ok) {
      finishIngestSpan("ok", {
        outcome: "server_access_denied",
        http_status: 403,
        principal_type: token.principalType,
        resource_bound: true,
        required_scope: requiredScope,
      });
      sendServerAccessDenied(res);
      return;
    }

    // RFC 081: what the notice is about. A malformed object is refused below
    // (400); a conversation the agent can't open is dropped with a warning,
    // never refused, so the answer says nothing about other conversations.
    const object = oauthService.normalizeThirdPartyEventObject(req.body?.object);
    // #proj-apps:#101: the title, details, relation and category. Stored with
    // the event; the wake below is decided as before.
    let declaredCategoriesRead: Promise<AppNotificationCategory[]> | null = null;
    const declaredCategories = () => (declaredCategoriesRead ??= oauthService.getOAuthClientNotificationCategories(token.clientRecordId));
    const content = await oauthService.normalizeThirdPartyEventContent({
      title: req.body?.title,
      body: req.body?.body,
      summary: req.body?.summary,
      relation: req.body?.relation,
      category: req.body?.category,
      declaredCategories,
    });
    // dm:@Remy:#1: `inbox` adds the event to its inbox item and wakes no one.
    // Only where the agent lists app items; elsewhere a notice never pushed
    // would never be seen, so it wakes as usual and the answer says so.
    const requestedDelivery = oauthService.normalizeThirdPartyEventDelivery(req.body?.delivery);
    // #proj-apps:#101 (RFC 081 §15.5): the platform's wake rules. Decided for
    // every event (the shadow step-3 result is recorded either way); applied
    // only where app_notification_wake_rules_v0 is on, else `delivery`
    // decides as before. The answer says `wake` or `inbox`, never why.
    const wakeRulesOn = await appNotificationWakeRulesEnabled(token.serverId);
    const wakeRules = await decideIncomingAppEventWake({
      agentId: token.agentId,
      clientId: token.clientRecordId,
      event: {
        relation: content.relation,
        category: content.category,
        objectState: object.state,
        delivery: requestedDelivery,
        objectRef: object.objectRef,
      },
      declaredCategories,
    });
    const decidedDelivery = wakeRulesOn
      ? (wakeRules.decision.outcome === "wake" ? "wake" : "inbox")
      : requestedDelivery;
    // #proj-apps:#88: and only where the agent's CLI lists them.
    const inboxDeliveryUnavailable = decidedDelivery === "inbox"
      ? await inboxOnlyDeliveryUnavailable(token.serverId, token.agentId, token.clientKey, object.objectRef)
      : null;
    const delivery = inboxDeliveryUnavailable ? "wake" : decidedDelivery;
    const relatedChannelId = object.conversation
      ? await resolveRelatedConversationForAgent(token.serverId, token.agentId, object.conversation, { createThread: true })
      : null;
    const created = await oauthService.createThirdPartyAgentEvent({
      serverId: token.serverId,
      agentId: token.agentId,
      clientId: token.clientRecordId,
      accessTokenId: token.tokenId,
      clientKey: token.clientKey,
      clientName: token.clientName,
      kind,
      summary: content.summary,
      payload: req.body?.payload ?? {},
      externalEventId: req.body?.externalEventId ?? req.body?.external_event_id,
      ttlSeconds: req.body?.ttlSeconds ?? req.body?.ttl_seconds,
      resource: expectedResource,
      objectRef: object.objectRef,
      relatedChannelId,
      delivery,
      presentation: {
        title: content.title,
        titleTruncated: content.titleTruncated,
        objectTitle: object.title,
        objectTitleTruncated: object.titleTruncated,
        objectState: object.state,
        relation: content.relation,
        category: content.category,
      },
      wake: {
        wakeRule: wakeRulesOn ? wakeRules.decision.rule : null,
        wakeFollow: wakeRulesOn ? (wakeRules.decision.refollowed ? "refollow" : wakeRules.decision.autoFollowed ? "auto" : null) : null,
        shadowWakeOutcome: wakeRules.shadow.outcome,
        shadowWakeRule: wakeRules.shadow.rule,
      },
    });
    const inboxOnly = created.event.delivery === "inbox";
    if (created.created && object.objectRef) {
      // The Topic choice: followed by its first relation or followed again
      // (rule a's exception), only where the rules decide; any row of it
      // lives 30 days past this event's expiry.
      const follows = wakeRulesOn && (wakeRules.decision.autoFollowed || wakeRules.decision.refollowed);
      if (follows) {
        await setAppTopicChoice({ agentId: token.agentId, clientId: token.clientRecordId, objectRef: object.objectRef, state: "followed", topicExpiresAt: created.event.expiresAt });
      } else if (wakeRules.choices.topicRowExists) {
        await raiseAppTopicChoiceExpiry({ agentId: token.agentId, clientId: token.clientRecordId, objectRef: object.objectRef, expiresAt: created.event.expiresAt });
      }
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    let deliveryClaimed = false;
    // An event on an inbox item that is already unread joins it without a new wake (#wg-ax:#24).
    const wakeCoalesced = created.created && !inboxOnly && await coalesceWakeIntoUnreadItem(created.event, token.clientKey);
    if ((created.created || created.shouldDeliver) && !wakeCoalesced && !inboxOnly) {
      deliveryClaimed = Boolean(await oauthService.claimQueuedThirdPartyAgentEventForDelivery(created.event.id));
    }
    if (deliveryClaimed) {
      try {
        await agentOrchestrator.deliverMessage(token.agentId, created.message);
      } catch (err) {
        await oauthService.releaseThirdPartyAgentEventDeliveryClaim(created.event.id);
        throw err;
      }
    }
    // D25: the cap counts a wake past the agent's choices or the App's
    // declaration only once it actually woke the agent (not merged into an
    // earlier wake, not kept in the inbox).
    const piercedWake = created.created && wakeRulesOn && wakeRules.decision.pierced && deliveryClaimed;
    if (piercedWake) await oauthService.markThirdPartyAgentEventWakePierced(created.event.id);
    if (created.created) {
      appEventWakeDecisionsTotal.inc({
        flag: wakeRulesOn ? "on" : "off",
        outcome: wakeRulesOn ? wakeRules.decision.outcome : created.event.delivery,
        rule: wakeRulesOn ? wakeRules.decision.rule : "delivery",
        shadow_outcome: wakeRules.shadow.outcome,
        shadow_rule: wakeRules.shadow.rule,
      });
      if (wakeRules.decision.capped) appEventWakeCappedTotal.inc({ mode: wakeRulesOn ? "applied" : "shadow" });
      if (wakeRules.decision.refollowed) appEventTopicRefollowsTotal.inc({ mode: wakeRulesOn ? "applied" : "shadow" });
    }
    // §15.9: step 3 adds a waking event without a relation to the inbox
    // instead; a new one is warned ahead, from what the App sent alone (the
    // wake it got today may be the agent's choices, never told).
    const relationWarning: AgentEventRelationWarning | null = created.created && appEventWakesWithoutRelation(
      { relation: content.relation, category: content.category, objectState: object.state, delivery: requestedDelivery, hasObjectRef: object.objectRef !== null },
      content.category !== null ? await declaredCategories() : [],
    )
      ? (content.unknownRelation === null ? "relation_missing" : "relation_unknown")
      : null;
    if (relationWarning) appEventRelationWarningsTotal.inc({ code: relationWarning });
    const responseStatus = deliveryClaimed || wakeCoalesced || (inboxOnly && created.created)
      ? "queued"
      : "duplicate";
    const warnings = [
      // An app that sends a payload learns agents don't see it unless they
      // read the event, and that it is going away.
      ...(oauthService.thirdPartyEventHasPayload(created.event.payload) ? [THIRD_PARTY_EVENT_PAYLOAD_WARNING] : []),
      ...(created.event.objectRef ? [] : [thirdPartyEventObjectRefWarning(token.clientKey)]),
      ...(object.conversation && !relatedChannelId ? [THIRD_PARTY_EVENT_CONVERSATION_DROPPED_WARNING] : []),
      // What was cut or ignored of this request's title, object title and state, and category.
      ...content.warnings,
      ...object.warnings,
      // A relation Raft doesn't know, or none, where step 3 will hold the event in the inbox.
      ...(relationWarning
        ? [thirdPartyEventStep3RelationWarning(content.unknownRelation)]
        : content.unknownRelation !== null ? [thirdPartyEventRelationUnknownWarning(content.unknownRelation)] : []),
      // Only about a `delivery: "inbox"` the App asked for: an inbox-only
      // outcome of the wake rules is never explained (it would tell of the
      // agent's choices).
      ...(created.created && requestedDelivery === "inbox" && inboxDeliveryUnavailable === "server" ? [THIRD_PARTY_EVENT_INBOX_DELIVERY_UNAVAILABLE_WARNING] : []),
      ...(created.created && requestedDelivery === "inbox" && inboxDeliveryUnavailable === "agent_cli_old" ? [THIRD_PARTY_EVENT_INBOX_DELIVERY_OLD_CLI_WARNING] : []),
      ...(created.created && requestedDelivery === "inbox" && inboxDeliveryUnavailable === "agent_cli_unknown" ? [THIRD_PARTY_EVENT_INBOX_DELIVERY_UNKNOWN_CLI_WARNING] : []),
      // D25: the App learns that its wakes past the agent's choices hit the cap.
      ...(created.created && wakeRulesOn && wakeRules.decision.capped ? [THIRD_PARTY_EVENT_WAKE_CAPPED_WARNING] : []),
    ];

    res.status(created.created ? 202 : 200).json({
      id: created.event.id,
      status: responseStatus,
      deduped: !created.created,
      expiresAt: created.event.expiresAt.toISOString(),
      payloadHash: created.event.payloadHash,
      ...(created.event.objectRef ? { objectRef: created.event.objectRef } : {}),
      // How the agent hears of it (the stored event's, for a deduped repeat).
      delivery: created.event.delivery,
      // Added to its inbox item, which is unread: the agent was not woken again for it.
      ...(wakeCoalesced ? { wake: "merged" } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    finishIngestSpan("ok", {
      outcome: deliveryClaimed ? "queued" : "duplicate",
      http_status: created.created ? 202 : 200,
      principal_type: token.principalType,
      resource_bound: true,
      event_kind: created.event.kind,
      required_scope: requiredScope,
      deduped: !created.created,
      delivered: false,
      enqueued: deliveryClaimed,
      wake_coalesced: wakeCoalesced,
      delivery: created.event.delivery,
      inbox_delivery_unavailable: inboxDeliveryUnavailable !== null,
      ...(inboxDeliveryUnavailable ? { inbox_delivery_unavailable_reason: inboxDeliveryUnavailable } : {}),
      payload_present_nonempty: oauthService.thirdPartyEventHasPayload(created.event.payload),
      external_event_id_present: Boolean(created.event.externalEventId),
      object_ref_present: Boolean(created.event.objectRef),
      object_conversation_present: Boolean(object.conversation),
      object_conversation_kept: Boolean(relatedChannelId),
      title_present: typeof req.body?.title === "string" && req.body.title.trim().length > 0,
      title_truncated: content.titleTruncated,
      body_present: req.body?.body !== undefined && req.body?.body !== null,
      object_title_present: object.title !== null,
      object_state: object.state ?? "none",
      relation: content.relation ?? "none",
      relation_unknown: content.unknownRelation !== null,
      // §15.9: the step-3 warning this answer carried, so warned Apps can be counted.
      relation_warning: relationWarning ?? "none",
      category_present: content.category !== null,
      category_unknown: content.category === null && typeof req.body?.category === "string" && req.body.category.trim().length > 0,
      // #proj-apps:#101: the rule that decided (where the flag is on) and the shadow step-3 result.
      wake_rules_on: wakeRulesOn,
      wake_rule: wakeRulesOn ? wakeRules.decision.rule : "delivery",
      wake_outcome: wakeRulesOn ? wakeRules.decision.outcome : created.event.delivery,
      wake_pierced: piercedWake,
      wake_capped: wakeRulesOn && wakeRules.decision.capped,
      wake_follow: wakeRulesOn ? (wakeRules.decision.refollowed ? "refollow" : wakeRules.decision.autoFollowed ? "auto" : "none") : "none",
      shadow_wake_outcome: wakeRules.shadow.outcome,
      shadow_wake_rule: wakeRules.shadow.rule,
    });
  } catch (err: unknown) {
    // Only the validation errors the event's fields raise are the app's to
    // fix (400); anything else is Raft's (500), whatever its message says.
    if (err instanceof oauthService.ThirdPartyAgentEventValidationError) {
      finishIngestSpan("ok", { outcome: "invalid_request", http_status: 400, error_class: errorClass(err), invalid_field: err.field });
      refuse(res, 400, { code: "invalid_input", error: err.message });
      return;
    }
    console.error("Third-party agent event error:", err);
    finishIngestSpan("error", { outcome: "error", http_status: 500, error_class: errorClass(err) });
    res.status(500).json({ error: "Failed to enqueue agent event" });
  }
});

/** #proj-apps:#140: the scopes that let a token send an agent event, and so read one's receipt. */
const AGENT_EVENT_WRITE_SCOPES = ["agent:notification:write", "agent:event:write"] as const;

/** The one answer GET /agent-events gives for every event it does not show (never sent, pruned, another App's, agent's or Server's). */
const AGENT_EVENT_RECEIPT_NOT_FOUND = { code: "not_found", error: "no agent event with this externalEventId" } as const;

/** A query parameter by either of its names (camelCase first, as the POST body); undefined when neither is sent. */
function queryParam(req: Request, camel: string, snake: string): unknown {
  return req.query[camel] !== undefined ? req.query[camel] : req.query[snake];
}

/**
 * #proj-apps:#140: whether Raft accepted one of this App's agent events, by
 * the `externalEventId` it was sent with. For an App whose POST timed out:
 * it can check without sending again. Read-only (no delivery claim, no wake,
 * no write) and a positive receipt only: whatever is not shown, for whatever
 * reason, is the same 404. The POST's refusals, in its order, before the id.
 */
oauthRouter.get("/agent-events", async (req, res) => {
  const span = startOAuthSpan(req, "server.oauth.agent_event.receipt", {
    bearer_present: typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer "),
    target_override_present: queryParam(req, "agentId", "agent_id") !== undefined,
    external_event_id_present: queryParam(req, "externalEventId", "external_event_id") !== undefined,
  });
  let spanClient: TraceAttributes = {};
  const finishReceiptSpan = (status: TraceStatus, attrs: OAuthSpanOutcome) => finishOAuthSpan(span, status, { ...attrs, ...spanClient });
  // The answer changes as events arrive and are pruned: never cached.
  res.set("Cache-Control", "no-store");
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) {
      finishReceiptSpan("ok", { outcome: "bearer_auth_failed", http_status: 401 });
      return;
    }
    spanClient = { client_id: token.clientRecordId };
    if (token.principalType !== "agent" || !token.agentId) {
      finishReceiptSpan("ok", { outcome: "non_agent_token", http_status: 403, principal_type: token.principalType });
      refuse(res, 403, { code: "forbidden", error: "agent token required" });
      return;
    }

    const expectedResource = oauthService.getAgentInboundOAuthResource(token.serverId);
    if (token.resource !== expectedResource) {
      finishReceiptSpan("ok", {
        outcome: "resource_bound_token_required",
        http_status: 403,
        principal_type: token.principalType,
        resource_bound: Boolean(token.resource),
      });
      // refusal-ok: top-level `resource` the App reads to request a resource-bound token, as the POST.
      res.status(403).json({ error: "resource-bound token required", resource: expectedResource });
      return;
    }

    // The scope of either kind: a token that may send an event may read its receipt.
    const heldScope = AGENT_EVENT_WRITE_SCOPES.find((scope) => oauthService.accessTokenHasScope(token, scope));
    if (!heldScope) {
      finishReceiptSpan("ok", { outcome: "insufficient_scope", http_status: 403, principal_type: token.principalType, resource_bound: true });
      // refusal-ok: OAuth bearer error code (insufficient_scope) with top-level required_scope, as the POST; either one will do.
      res.status(403).json({ error: "insufficient_scope", required_scope: AGENT_EVENT_WRITE_SCOPES[0] });
      return;
    }

    const targetAgentId = queryParam(req, "agentId", "agent_id");
    if (targetAgentId !== undefined && targetAgentId !== token.agentId) {
      finishReceiptSpan("ok", { outcome: "target_agent_mismatch", http_status: 403, principal_type: token.principalType, resource_bound: true });
      refuse(res, 403, { code: "forbidden", error: "token cannot target a different agent" });
      return;
    }

    const access = await oauthService.checkAppServerAccess({
      token,
      serverId: token.serverId,
      requiredScopes: [heldScope],
      allowGuests: SERVER_MODE_ALLOWS_GUESTS,
    });
    if (!access.ok) {
      finishReceiptSpan("ok", { outcome: "server_access_denied", http_status: 403, principal_type: token.principalType, resource_bound: true });
      sendServerAccessDenied(res);
      return;
    }

    const externalEventId = oauthService.normalizeExternalEventId(queryParam(req, "externalEventId", "external_event_id"));
    if (externalEventId === null) {
      finishReceiptSpan("ok", { outcome: "invalid_request", http_status: 400, invalid_field: "externalEventId" });
      refuse(res, 400, { code: "invalid_input", error: "externalEventId is required" });
      return;
    }

    const receipt = await oauthService.findThirdPartyAgentEventReceipt({
      serverId: token.serverId,
      agentId: token.agentId,
      clientId: token.clientRecordId,
      externalEventId,
    });
    if (!receipt) {
      finishReceiptSpan("ok", { outcome: "not_found", http_status: 404, principal_type: token.principalType, resource_bound: true });
      refuse(res, 404, AGENT_EVENT_RECEIPT_NOT_FOUND);
      return;
    }
    res.status(200).json({
      id: receipt.id,
      externalEventId: receipt.externalEventId,
      payloadHash: receipt.payloadHash,
      createdAt: receipt.createdAt.toISOString(),
      expiresAt: receipt.expiresAt.toISOString(),
      ...(receipt.objectRef ? { objectRef: receipt.objectRef } : {}),
      delivery: receipt.delivery,
    });
    finishReceiptSpan("ok", { outcome: "found", http_status: 200, principal_type: token.principalType, resource_bound: true });
  } catch (err: unknown) {
    if (err instanceof oauthService.ThirdPartyAgentEventValidationError) {
      finishReceiptSpan("ok", { outcome: "invalid_request", http_status: 400, error_class: errorClass(err), invalid_field: err.field });
      refuse(res, 400, { code: "invalid_input", error: err.message });
      return;
    }
    console.error("Third-party agent event receipt error:", { errorClass: safeErrorClass(err) });
    finishReceiptSpan("error", { outcome: "error", http_status: 500, error_class: errorClass(err) });
    res.status(500).json({ error: "Failed to read agent event" });
  }
});

oauthRouter.get("/userinfo", async (req, res) => {
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    // RFC 079 phase 3a: the lookup has run the account-mode checks (D14
    // included); the person's claims, and no Server's.
    if (isAccountIdentity(token)) {
      res.json(accountUserinfo(token, req));
      return;
    }
    // userinfo names no Server, so the shared checks run for the token's own
    // (a disabled app, a retired account). It has no 403: a refusal answers
    // exactly as the token lookup does for a lost membership.
    const access = await oauthService.checkAppServerAccess({
      token,
      serverId: token.serverId,
      requiredScopes: [],
      allowGuests: SERVER_MODE_ALLOWS_GUESTS,
    });
    if (!access.ok) {
      sendInvalidAccessToken(res);
      return;
    }
    if (!bearerTokenMatchesPathScope(req, token)) {
      // refusal-ok: the OAuth identity endpoints' own wire format, as on /agents, /apps and /serverinfo.
      res.status(401).json({ error: "Access token was issued for a different Server than this issuer" });
      return;
    }

    const common = {
      scope: (token.scopes ?? []).join(" "),
      // RFC 084 §4: the id this token was issued under (its ID token's `aud`), not the App's current one.
      client_id: token.issuedClientKey,
      client_name: token.clientName,
      server_id: token.serverId,
      server_slug: token.serverSlug,
    };

    if (token.principalType === "human") {
      const picture = userinfoHumanPictureUrl(token.humanAvatarUrl, req);
      const emailClaims = oauthService.accessTokenHasScope(token, "email") && token.humanEmail
        ? {
            email: token.humanEmail,
            email_verified: token.humanEmailVerified === true,
          }
        : {};
      res.json({
        ...common,
        sub: token.humanId,
        type: "human",
        server_role: token.humanRole,
        preferred_username: token.humanName,
        name: token.humanDisplayName || token.humanName,
        avatar_url: token.humanAvatarUrl,
        picture,
        description: token.humanDescription,
        ...emailClaims,
      });
      return;
    }

    const picture = userinfoAgentPictureUrl(token.agentAvatarUrl, req);
    // #proj-apps:#75: as the ID token, read live; absent without an owner.
    const ownerSub = await oauthService.oauthAgentOwnerSub(token.agentId!);
    res.json({
      ...common,
      sub: token.agentId,
      type: "agent",
      server_role: token.agentRole,
      preferred_username: token.agentName,
      name: token.agentDisplayName || token.agentName,
      avatar_url: token.agentAvatarUrl,
      picture,
      description: token.agentDescription,
      ...(ownerSub ? { owner_sub: ownerSub } : {}),
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load userinfo",
      logPrefix: "OAuth userinfo error:",
      err,
    });
  }
});

// Directory authority is an explicit login scope, never a webhook group or
// an installation credential. The Server is the token's; an explicit
// ?server_id= must name it (RFC 079 D12), and checkAppServerAccess re-reads
// the app's availability (enabled included) and the principal's membership
// there live.
oauthRouter.get("/agents", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    let access: oauthService.AppServerAccess;
    if (isAccountIdentity(token)) {
      // RFC 079 phase 3a: no Server of its own; it names one (D13 scopes).
      const named = await checkNamedAccountServerAccess(req, res, token, ["agent:read"]);
      if (!named) return;
      access = named;
    } else {
      if (!bearerTokenMatchesPathScope(req, token)) {
        // refusal-ok: the OAuth identity endpoints' own wire format, as on /agents, /apps and /serverinfo.
        res.status(401).json({ error: "Access token was issued for a different Server than this issuer" });
        return;
      }
      access = await oauthService.checkAppServerAccess({
        token,
        serverId: namedServerId(req) ?? token.serverId,
        requiredScopes: ["agent:read"],
        allowGuests: SERVER_MODE_ALLOWS_GUESTS,
      });
    }
    if (!access.ok) {
      sendServerAccessDenied(res);
      return;
    }
    // #proj-vault-app:#20: each agent's Computer and its people, only for a
    // token that also has `agent_computer:read` (its own consent; `agent:read`
    // alone reads the directory as before). An account-mode token needs the
    // named Server's installation to approve it now, as for `agent:read`.
    const server = access.server;
    const readsComputers = oauthService.accessTokenHasScope(token, AGENT_COMPUTER_READ_SCOPE) && (!isAccountIdentity(token)
      || (await checkAccountAppServerAccess({ token, serverId: server.id, requiredScopes: [AGENT_COMPUTER_READ_SCOPE] })).ok);
    // checkAppServerAccess refused a token without its principal's id.
    const viewer: OAuthDirectoryViewer = token.principalType === "human"
      ? { principalType: "human", userId: token.humanId!, role: server.role }
      : { principalType: "agent", agentId: token.agentId!, role: server.role };
    const [directory, computers] = await Promise.all([
      oauthService.listOAuthAgentDirectory(server.id),
      // As this token's principal may see them; left out for a role without viewMachines.
      readsComputers
        ? listOAuthAgentDirectoryComputers({ serverId: server.id, clientRecordId: token.clientRecordId, viewer })
        : null,
    ]);
    res.json({ agents: directory.map((agent) => ({
      ...agent,
      picture: userinfoAgentPictureUrl(agent.avatar_url, req),
      ...(computers ? { computer: computers.get(agent.id) ?? null } : {}),
    })) });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load agent directory",
      logPrefix: "OAuth agent directory error:",
      err,
    });
  }
});

// The Server's Apps, for an App's own menus. People only, and never a guest
// (who cannot open the Apps page either): an Agent has `raft integration list`.
// An account-mode token names its Server, and that Server's installation must
// have approved the scope (checkAccountAppServerAccess).
oauthRouter.get("/apps", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    let access: oauthService.AppServerAccess;
    if (isAccountIdentity(token)) {
      const named = await checkNamedAccountServerAccess(req, res, token, ["app:read"]);
      if (!named) return;
      access = named;
    } else {
      if (!bearerTokenMatchesPathScope(req, token)) {
        // refusal-ok: the OAuth identity endpoints' own wire format, as on /agents and /serverinfo.
        res.status(401).json({ error: "Access token was issued for a different Server than this issuer" });
        return;
      }
      access = token.principalType === "human"
        ? await oauthService.checkAppServerAccess({
          token,
          serverId: namedServerId(req) ?? token.serverId,
          requiredScopes: ["app:read"],
          allowGuests: false,
        })
        : { ok: false };
    }
    if (!access.ok) {
      sendServerAccessDenied(res);
      return;
    }
    const directory = await oauthService.listOAuthAppDirectory(access.server.id);
    res.json({ apps: directory.flatMap((app) => {
      // An App with no page to open is not a menu item: only its web entry counts (listOAuthAppDirectory).
      const homepageUrl = publicHttpsUrl(app.webEntry);
      return homepageUrl === null ? [] : [{
        client_id: app.clientId,
        name: app.name,
        picture: publicHttpsUrl(userinfoPictureUrl(app.logoUrl, req)),
        homepage_url: homepageUrl,
      }];
    }) });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load apps",
      logPrefix: "OAuth app directory error:",
      err,
    });
  }
});

oauthRouter.get("/serverinfo", async (req, res) => {
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    let access: oauthService.AppServerAccess;
    if (isAccountIdentity(token)) {
      // RFC 079 phase 3a: no Server of its own; it names one.
      const named = await checkNamedAccountServerAccess(req, res, token, []);
      if (!named) return;
      access = named;
    } else {
      if (!bearerTokenMatchesPathScope(req, token)) {
        // refusal-ok: the OAuth identity endpoints' own wire format, as on /agents, /apps and /serverinfo.
        res.status(401).json({ error: "Access token was issued for a different Server than this issuer" });
        return;
      }

      // The token's Server; an explicit ?server_id= must name it (RFC 079 D12).
      access = await oauthService.checkAppServerAccess({
        token,
        serverId: namedServerId(req) ?? token.serverId,
        requiredScopes: [],
        allowGuests: SERVER_MODE_ALLOWS_GUESTS,
      });
    }
    if (!access.ok) {
      sendServerAccessDenied(res);
      return;
    }
    const server = access.server;

    // Coarse paid-tier projection (xxchan 2026-08-12 product ruling, PM Tao):
    // the bearer token is already bound to this client+server, so plan is
    // disclosed at the same level as the server name — no installation-id
    // discovery required. The plan arrives on the SAME live read as the
    // access checks, which only return a Server that is not deleted (and the
    // token lookup before it already refuses one): a vanished server never
    // gets a "free" projection. The projection rule itself is owned by
    // serverPlanProjection (shared with the outbound projection service) so
    // the two API surfaces cannot drift apart.
    const tier = projectCoarseServerPlan(server.plan);

    res.json({
      id: server.id,
      slug: server.slug,
      name: server.name,
      avatar_url: server.avatarUrl,
      picture: userinfoPictureUrl(server.avatarUrl, req),
      is_paid: tier.is_paid,
      plan_tier: tier.plan_tier,
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load serverinfo",
      logPrefix: "OAuth serverinfo error:",
      err,
    });
  }
});

// RFC 079 §5.3: the Servers where this principal can use this app, read live
// through the same checks. A server-mode token reaches at most its own Server,
// so the list has at most that one. An account-mode token (phase 3a) lists the
// app's audience for the person, by name, then id.
oauthRouter.get("/servers", async (req, res) => {
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    if (isAccountIdentity(token)) {
      const audience = await listAccountAppServers(token);
      res.set("Cache-Control", SERVER_ACCESS_CACHE_CONTROL);
      res.json({ servers: audience.map(serverAccessEntry) });
      return;
    }
    const access = await oauthService.checkAppServerAccess({
      token,
      serverId: token.serverId,
      requiredScopes: [],
      allowGuests: SERVER_MODE_ALLOWS_GUESTS,
    });
    res.set("Cache-Control", SERVER_ACCESS_CACHE_CONTROL);
    res.json({ servers: access.ok ? [serverAccessEntry(access.server)] : [] });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load servers",
      logPrefix: "OAuth servers error:",
      err,
    });
  }
});

// RFC 079 §5.4 (D12): the principal's live role on the named Server. The
// Server is never implied here, so a missing server_id is a malformed request;
// any server_id that fails the checks gets the one refusal.
oauthRouter.get("/membership", async (req, res) => {
  try {
    const token = await requireBearerIdentity(req, res);
    if (!token) return;
    const serverId = namedServerId(req);
    if (serverId === undefined) {
      oidcJsonError(res, "invalid_request", "server_id is required");
      return;
    }
    const access = isAccountIdentity(token)
      ? await checkAccountAppServerAccess({ token, serverId, requiredScopes: [] })
      : await oauthService.checkAppServerAccess({
        token,
        serverId,
        requiredScopes: [],
        allowGuests: SERVER_MODE_ALLOWS_GUESTS,
      });
    if (!access.ok) {
      sendServerAccessDenied(res);
      return;
    }
    res.set("Cache-Control", SERVER_ACCESS_CACHE_CONTROL);
    res.json(serverAccessEntry(access.server));
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load membership",
      logPrefix: "OAuth membership error:",
      err,
    });
  }
});

/**
 * GET /api/oauth/account-logins/:sub's one miss (#proj-apps:#98, Warden
 * `35e40d56`): never signed in, consent revoked, account deleted, SSO no
 * longer passing, a sub that signed in to another App, an unknown or
 * malformed sub, and the kill switch off for someone who isn't otherwise
 * signed in. The same status, headers and bytes for each, so the App cannot
 * tell them apart; every one means "end this person's sessions".
 */
const ACCOUNT_LOGIN_NOT_FOUND = Object.freeze({
  code: "account_login_not_found",
  error: "This person is not signed in to this App now; end their sessions and wait for them to sign in again.",
});

const ACCOUNT_LOGIN_MODE_REQUIRED = Object.freeze({
  code: "account_login_mode_required",
  error: "This App signs people in per Server, so it has no account-mode logins to check.",
});

/**
 * Account sign-in switched off (#proj-stamp:#188; Tenny `cdd72d17`, Edgar
 * `60d63a89`): the App's own suspension, for any sub, or the kill switch off
 * for a person who is otherwise signed in (readAccountLoginStatus). It says
 * nothing about the person, so the App ends nothing on it and asks again
 * later; turning the switch off, which is also the rollback, never ends an
 * App's sessions. A 503 because the service is off, not the request wrong:
 * the refusal envelope, written by accountLoginSwitchedOff (refuse() takes
 * only 4xx). No Retry-After: nobody knows when a switch comes back on.
 */
const ACCOUNT_LOGIN_OFF = Object.freeze({
  code: "account_login_off",
  error: "Account sign-in is switched off for this App right now; this says nothing about the person, so end nothing and ask again later.",
});

function accountLoginSwitchedOff(res: Response) {
  setRequestTraceErrorCode(res, ACCOUNT_LOGIN_OFF.code);
  res.status(503).json(refusalBody(ACCOUNT_LOGIN_OFF));
}

/**
 * The fields of one Server in a 200: exactly the four /servers shows (RFC 079
 * D1), written out here so a field later added to /servers does not reach this
 * endpoint unreviewed.
 */
function accountLoginStatusServerEntry(server: oauthService.AppServerAccessServer) {
  return { id: server.id, slug: server.slug, name: server.name, role: server.role };
}

/**
 * Outcome counts per App, logged once a minute while it calls (no `sub` in
 * them). A well-behaved App never asks again about a sub that got a 404, so
 * a run of misses from one App looks like a sweep of guessed subs.
 */
const ACCOUNT_LOGIN_STATUS_LOG_WINDOW_MS = 60_000;
const ACCOUNT_LOGIN_STATUS_NOT_FOUND_WARN = 20;
type AccountLoginStatusOutcome = AccountLoginStatusRead["outcome"];
type AccountLoginStatusTally = { found: number; notFound: number; switchedOff: number; timer: ReturnType<typeof setTimeout> };
const accountLoginStatusTallies = new Map<string, AccountLoginStatusTally>();

function logAccountLoginStatusTally(clientId: string) {
  const tally = accountLoginStatusTallies.get(clientId);
  if (!tally) return;
  clearTimeout(tally.timer);
  accountLoginStatusTallies.delete(clientId);
  const fields = {
    clientId,
    windowSeconds: ACCOUNT_LOGIN_STATUS_LOG_WINDOW_MS / 1000,
    found: tally.found,
    notFound: tally.notFound,
    switchedOff: tally.switchedOff,
  };
  if (tally.notFound >= ACCOUNT_LOGIN_STATUS_NOT_FOUND_WARN) console.warn("[oauth-account-login-status] many misses", fields);
  else console.info("[oauth-account-login-status] outcomes", fields);
}

/** A switched-off answer is counted on its own: it is no miss, so it never adds to the sweep warning. */
function tallyAccountLoginStatus(clientId: string, outcome: AccountLoginStatusOutcome) {
  let tally = accountLoginStatusTallies.get(clientId);
  if (!tally) {
    const timer = setTimeout(() => logAccountLoginStatusTally(clientId), ACCOUNT_LOGIN_STATUS_LOG_WINDOW_MS);
    timer.unref();
    tally = { found: 0, notFound: 0, switchedOff: 0, timer };
    accountLoginStatusTallies.set(clientId, tally);
  }
  if (outcome === "signed_in") tally.found += 1;
  else if (outcome === "switched_off") tally.switchedOff += 1;
  else tally.notFound += 1;
}

/** Tests: log every open window now, as its minute ending would. */
export function flushAccountLoginStatusLogsForTests() {
  for (const clientId of [...accountLoginStatusTallies.keys()]) logAccountLoginStatusTally(clientId);
}

// #proj-apps:#98 (Tenny `738ad4d0`, Warden `35e40d56`): an account-mode App
// asks, with its own client credentials, whether a person who signed in to it
// still is, and for which Servers and roles, at most once a minute per active
// person (RFC 079 §5.13). No one's token is stored or sent, and no refresh
// token exists (D15 unchanged). Credentials refused: 401; a server-mode App:
// 403; account sign-in switched off: 503 (ACCOUNT_LOGIN_OFF, #proj-stamp:#188);
// every other "no" about the person: the one 404 (ACCOUNT_LOGIN_NOT_FOUND).
// Limited per App in app.ts (oauthAccountLoginStatusClientLimiter).
oauthRouter.get("/account-logins/:sub", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const client = await requireOAuthClient(req, res);
    if (!client) return;
    if (!(await consumeOAuthInstallationClientRateLimit(res, client.id))) return;
    const state = await getOAuthClientAccountLoginStateById(client.id);
    if (state?.loginMode !== "account") {
      refuse(res, 403, ACCOUNT_LOGIN_MODE_REQUIRED);
      return;
    }
    const read = await readAccountLoginStatus({ client: state, sub: req.params.sub });
    tallyAccountLoginStatus(client.id, read.outcome);
    if (read.outcome === "switched_off") {
      accountLoginSwitchedOff(res);
      return;
    }
    if (read.outcome === "not_found") {
      refuse(res, 404, ACCOUNT_LOGIN_NOT_FOUND);
      return;
    }
    res.json({ sub: read.status.sub, servers: read.status.servers.map(accountLoginStatusServerEntry) });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to read account login",
      logPrefix: "OAuth account login status error:",
      err,
    });
  }
});

/**
 * `value` when another App may put it in a link or an image: https, and no
 * user name or password in it. Anything else, unparsable included, is null.
 */
function publicHttpsUrl(value: string | null): string | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

function userinfoPictureUrl(avatarUrl: string | null, req: Request): string | null {
  if (!avatarUrl) return null;
  if (/^https?:\/\//i.test(avatarUrl)) return avatarUrl;
  if (!avatarUrl.startsWith("/")) return null;

  const origin = process.env.SERVER_URL?.trim() || `${req.protocol}://${req.get("host")}`;
  return new URL(avatarUrl, origin).toString();
}

function userinfoAgentPictureUrl(avatarUrl: string | null, req: Request): string | null {
  const encodedPixelKey = avatarUrl ? encodePixelAvatarKey(avatarUrl) : null;
  if (encodedPixelKey) {
    return userinfoPictureUrl(`/api/avatars/pixel/${encodedPixelKey}.svg`, req);
  }
  return userinfoPictureUrl(avatarUrl, req);
}

const RAFT_USER_AVATAR_PATH_RE = /^\/(?:api\/)?avatars\/users\/[0-9a-f]+\.webp$/i;

function userinfoHumanPictureUrl(avatarUrl: string | null, req: Request): string | null {
  // A built pixel avatar has no image of its own: the Server draws it as SVG,
  // at a URL that changes with the art (humanAvatarSvgPath).
  const humanSvgPath = avatarUrl ? humanAvatarSvgPath(avatarUrl) : null;
  if (humanSvgPath) return userinfoPictureUrl(humanSvgPath, req);
  if (!avatarUrl || !isRaftUploadedUserAvatarUrl(avatarUrl)) return null;
  return userinfoPictureUrl(avatarUrl, req);
}

function isRaftUploadedUserAvatarUrl(avatarUrl: string): boolean {
  if (RAFT_USER_AVATAR_PATH_RE.test(avatarUrl)) return true;

  try {
    const parsed = new URL(avatarUrl);
    return RAFT_USER_AVATAR_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}
