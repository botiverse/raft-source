import { managedMcpOAuthClientPolicy, type ServerCapability, type ServerRole } from "@botiverse/raft-shared";
import { setRequestTraceErrorCode, setRequestTraceManagedMcpFailure } from "../middleware/requestObservability";
import { Router, type NextFunction, type Request, type Response, type Router as RouterType } from "express";
import {
  MANAGED_MCP_OAUTH_RESULT_CHANNEL,
  type ManagedMcpOAuthAppCompleteResponse,
  type ManagedMcpOAuthAppStartResponse,
  type ManagedMcpOAuthWebStartResponse,
} from "@botiverse/raft-shared";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { getDb, type DatabaseTransaction } from "../db/index";
import { agents, managedMcpAssignments, managedMcpServers } from "../db/schema";
import { actorHasServerCapabilityInServer, actorRoleHasServerCapability, getActorServerRoleInServer, userCanActOnAgentResource } from "../lib/actorPermissions";
import { FencedAuthorizationDeniedError, ServerMembershipRevokedError, withActorMembershipFence } from "../lib/actorMembershipFence";
import {
  createManagedMcpServer,
  deleteManagedMcpServer,
  listAgentManagedMcpCatalog,
  listManagedMcpServerCatalog,
  mcpAppsAgentHas,
  refreshManagedMcpCatalog,
  setManagedMcpAssignment,
  testManagedMcpConfiguration,
  updateManagedMcpServer,
  writeManagedMcpAssignments,
} from "../services/managedMcpService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { bumpAgentConfigRevision } from "../services/agentConfigRevision";
import type { Server as SocketServer } from "socket.io";
import { announceResolvedActionCards } from "../services/actionCardsService";
import { ManagedMcpCredentialError } from "../services/managedMcpCredentialService";
import { normalizeManagedMcpOAuthClient } from "../services/managedMcpOAuthClient";
import { ManagedMcpGatewayError, managedMcpFailureTraceAttrs, managedMcpOAuthFailureDetail } from "../services/managedMcpGateway";
import {
  disconnectManagedMcpOAuthConnection,
  failManagedMcpOAuthAttempt,
  getManagedMcpOAuthAttemptStatus,
  MANAGED_MCP_OAUTH_ATTEMPT_TTL_SECONDS,
  ManagedMcpOAuthError,
  startManagedMcpOAuthConnection,
  type ManagedMcpOAuthIntent,
} from "../services/managedMcpOAuthService";
import {
  completeManagedMcpOAuthCallback,
  createManagedMcpHeaderConnection,
  describeManagedMcpDefaultImpact,
  listManagedMcpConnections,
  setServerDefaultConnection,
  updateManagedMcpConnection,
} from "../services/managedMcpConnectionService";
import { projectMcpConnectionAuthorization, resolveMcpConnectionViewerRole } from "../services/managedMcpConnectionCardService";
import {
  assertMayEditMcpConnection,
  auditSharedPinChanges,
  deleteMcpConnection,
  mcpConnectionKind,
  signOutMcpConnection,
  listMcpAccounts,
  listMcpAppAccountAgents,
  readSharedPins,
  setMcpConnectionAgents,
  setMembersCanConnect,
} from "../services/managedMcpAccountsService";
import { notifyAgentAccessRevoked, notifyMcpAccountRequestDeclined, notifyPersonalGrants, notifyPersonalGrantTakenBack } from "../services/managedMcpAccountNotices";
import {
  declineMcpAccountRequest,
  McpAccountRequestError,
  readMcpAccountRequest,
  useMcpAccountRequest,
} from "../services/managedMcpAccountRequests";
import { isOwnExistingPersonalConnection, mcpPersonalAccountsEnabled, PERSONAL_ACCOUNT_REFUSAL_MESSAGES, personalSignInRefusal } from "../services/managedMcpPersonalAccounts";
import { MAX_AGENTS_PER_WRITE, requireAgentsVisibleTo } from "../services/managedMcpPersonalGrants";
import { ManagedMcpServiceError } from "../services/managedMcpService";
import {
  accountSignInTarget,
  connectSharedHeaderAccount,
  deleteMcpAccount,
  setMcpDefaultSharedAccount,
  getMcpAppAccountsView,
  listAgentMcpApps,
  listMyMcpAccounts,
  MCP_ACCOUNT_MODEL_OFF_MESSAGE,
  personalAccountStartTarget,
  removeMcpAccountAgent,
  setMcpAccountAgents,
  setMcpAgentExclusion,
  setMcpAppExclusionsFenced,
  sharedAccountSignInTarget,
} from "../services/managedMcpAccountApi";
import { isMcpSharedAccountTaken, mcpAccountModelEnabled } from "../services/managedMcpAccountModel";
import { guardUuidPathParams } from "../lib/uuidPathParams";
import { agentIdAsFoundBy, hideUnfindableAgentsByParam } from "./unfindableAgentGate";
import { handleLogoUploadError, isPersonsOwnSession, runSingleLogoUpload } from "./integrations";
import { refuseUnverifiedApprover } from "./secondFactor";
import { webSessionFamilyOf } from "../services/sessionService";
import { refuse } from "../lib/refusal";
import rateLimit from "express-rate-limit";
import {
  createMcpApp,
  deleteMcpApp,
  getMcpAppView,
  listMcpApps,
  clearMcpAppLogo,
  refreshMcpApp,
  setMcpAppServerVouch,
  updateMcpApp,
  updateMcpAppLogo,
  applyMcpAppServerIcon,
  type McpAppProfileInput,
  type McpAppSource,
} from "../services/managedMcpAppService";
import { probeManagedMcpEndpoint } from "../services/managedMcpProbe";
import { getBundledMcpAppTemplates, listMcpAppTemplates } from "../services/mcpAppTemplates";
import { clientLogoUrl } from "../config/privacyMode";
import { UUID_RE } from "../lib/messageId";
import {
  completeManagedMcpOAuthFromApp,
  findManagedMcpOAuthAppAttempt,
  holdManagedMcpOAuthAppCallback,
  managedMcpAppCompletionUnavailable,
  managedMcpOAuthAppLoopbackRedirect,
  managedMcpOAuthLaunchUrl,
  mcpDesktopAppCompletionEnabled,
  parseManagedMcpOAuthAppCompletion,
  resolveManagedMcpOAuthLaunch,
} from "../services/managedMcpOAuthAppCompletion";
import {
  MANAGED_MCP_OAUTH_CALLBACK_PATH,
  clearManagedMcpOAuthBindingCookie,
  managedMcpOAuthBindingCookie,
  managedMcpOAuthCallbackIsBound,
} from "../services/managedMcpOAuthBrowserBinding";

export const managedMcpRouter: RouterType = Router();
export const managedMcpOAuthCallbackRouter: RouterType = Router();
// Recommended-App templates are validated when the routes load, not on the first request.
getBundledMcpAppTemplates();
// Uniform 404 for non-UUID path params (task #12).
guardUuidPathParams(managedMcpRouter, {
  agentId: "Agent",
  mcpServerId: "MCP server",
  appId: "MCP App",
  connectionId: "MCP connection",
  accountId: "MCP account",
  attemptId: "MCP OAuth attempt",
});
// Another person's personal assistant reads as an unknown agent (agentFindableBy).
hideUnfindableAgentsByParam(managedMcpRouter, "agentId");

function body(req: Request): Record<string, unknown> {
  return typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
}

function pathParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0] ?? "" : value;
}

function managedMcpServerOrigin(): string {
  return process.env.SERVER_URL?.trim() || `http://localhost:${process.env.PORT || 3001}`;
}

/**
 * Answers a started sign-in, binding it to this browser (see managedMcpOAuthBrowserBinding). A
 * desktop app sign-in (#proj-desktop:#63) sets no cookie (the desktop page is cross-site, so it
 * would never be stored; the app proves itself at completion instead) and gets its launch URL.
 */
function sendManagedMcpOAuthStart(
  res: Response,
  started: { authorizationUrl: string; attemptId: string; connectionId: string; state: string; launchToken: string | null },
  /** The account model's routes (#wg-apps-ux:#61) also name the Connection `accountId`. */
  asAccount = false,
  /**
   * A shared account signed in again through a new Connection (#proj-apps:#143): `accountId` stays
   * the account signed in again, and `connectionId` is the new Connection, which is the account's id
   * once the sign-in completes (the old one goes then). Otherwise both are the same Connection.
   */
  replacesAccountId?: string,
): void {
  const { state, launchToken, authorizationUrl, attemptId, connectionId } = started;
  const account = asAccount ? { accountId: replacesAccountId ?? connectionId } : {};
  if (launchToken) {
    // Only the launch URL: the authorization URL carries the state, which the desktop's renderer
    // never needs (the system browser gets it from the launch redirect).
    res.json({ attemptId, connectionId, launchUrl: managedMcpOAuthLaunchUrl(managedMcpServerOrigin(), launchToken), ...account } satisfies ManagedMcpOAuthAppStartResponse);
    return;
  }
  res.append("Set-Cookie", managedMcpOAuthBindingCookie(state, MANAGED_MCP_OAUTH_ATTEMPT_TTL_SECONDS));
  res.json({ authorizationUrl, attemptId, connectionId, ...account } satisfies ManagedMcpOAuthWebStartResponse);
}

type ManagedMcpOAuthResultPage = "connected" | "cancelled" | "failed";

function renderManagedMcpOAuthResultPage(result: ManagedMcpOAuthResultPage, attemptId: string | null): string {
  const copy = result === "connected"
    ? {
        eyebrow: "Connection complete",
        title: "MCP connected",
        message: "This MCP connection is ready in Raft.",
        marker: "&#10003;",
        tone: "success",
      }
    : result === "cancelled"
      ? {
          eyebrow: "Connection incomplete",
          title: "Authorization not completed",
          message: "Return to Raft and start Connect again when you are ready.",
          marker: "!",
          tone: "warning",
        }
      : {
          eyebrow: "Connection failed",
          title: "MCP was not connected",
          message: "The authorization attempt failed or expired. Return to Raft and try again. If the provider refused it, the Connection shows its reason.",
          marker: "!",
          tone: "error",
        };
  const script = `<script>(function(){if(typeof BroadcastChannel!=="undefined"){var channel=new BroadcastChannel("${MANAGED_MCP_OAUTH_RESULT_CHANNEL}");channel.postMessage({type:"${MANAGED_MCP_OAUTH_RESULT_CHANNEL}",result:"${result}"${attemptId && UUID_RE.test(attemptId) ? `,attemptId:"${attemptId}"` : ""}})}document.getElementById("close-window").addEventListener("click",function(){window.close()})})()</script>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${copy.title} | Raft</title>
<style>
:root{color-scheme:light;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f4f4f5;color:#111}
*{box-sizing:border-box}
body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;background:#f4f4f5}
main{width:min(100%,460px);border:2px solid #111;background:#fff;box-shadow:8px 8px 0 #111}
header{display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #111;padding:14px 16px;background:#fff}
.brand{font-size:14px;font-weight:900;letter-spacing:0}.product{font:700 11px ui-monospace,SFMono-Regular,Menlo,monospace;color:#666}
.content{padding:32px 28px 28px}.marker{display:grid;width:48px;height:48px;place-items:center;border:2px solid #111;font-size:24px;font-weight:900;box-shadow:4px 4px 0 #111}
.success{background:#b9f57b}.warning{background:#ffe071}.error{background:#ff9f9f}
.eyebrow{margin:24px 0 8px;font:800 11px ui-monospace,SFMono-Regular,Menlo,monospace;text-transform:uppercase;color:#555}
h1{margin:0;font-size:28px;line-height:1.15;letter-spacing:0}p{margin:12px 0 0;font-size:15px;line-height:1.55;color:#555}
button{width:100%;height:42px;margin-top:28px;border:2px solid #111;background:#ff4fa3;color:#111;font:900 14px inherit;cursor:pointer;box-shadow:3px 3px 0 #111}
button:hover{transform:translate(1px,1px);box-shadow:2px 2px 0 #111}button:focus-visible{outline:3px solid #6d5dfc;outline-offset:3px}
@media(max-width:520px){body{padding:16px;place-items:center}main{box-shadow:5px 5px 0 #111}.content{padding:28px 22px 24px}h1{font-size:24px}}
</style>
</head>
<body>
<main>
<header><span class="brand">RAFT</span><span class="product">MANAGED MCP</span></header>
<section class="content">
<div class="marker ${copy.tone}" aria-hidden="true">${copy.marker}</div>
<p class="eyebrow">${copy.eyebrow}</p>
<h1>${copy.title}</h1>
<p>${copy.message}</p>
<button id="close-window" type="button">Close window</button>
</section>
</main>
${script}
</body>
</html>`;
}

function sendManagedMcpOAuthResultPage(res: Response, status: number, result: ManagedMcpOAuthResultPage, attemptId: string | null = null): void {
  res
    .status(status)
    .set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
    })
    .type("html")
    .send(renderManagedMcpOAuthResultPage(result, attemptId));
}

function requiredString(value: unknown, label: string, maxLength = 500): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new ManagedMcpCredentialError(`${label} is required`, "managed_mcp_credential_invalid");
  }
  return value.trim();
}

function optionalString(value: unknown, label: string, maxLength = 4_000): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > maxLength) {
    throw new ManagedMcpCredentialError(`${label} is invalid`, "managed_mcp_credential_invalid");
  }
  return value.trim();
}

/**
 * A new Connection's name: optional, null when omitted or null (the service names it after the
 * App); a provided one is validated as before (non-blank, at most 120 characters).
 */
function optionalConnectionName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return requiredString(value, "name", 120);
}

function optionalHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManagedMcpCredentialError("headers must be an object", "managed_mcp_credential_invalid");
  }
  return value as Record<string, string>;
}

function optionalProvider(value: unknown): "notion" | "linear" | "custom" | undefined {
  if (value === undefined) return undefined;
  if (value === "notion" || value === "linear" || value === "custom") return value;
  throw new ManagedMcpCredentialError("provider is invalid", "managed_mcp_credential_invalid");
}

function optionalAuthMode(value: unknown): "oauth" | "headers" | "none" | undefined {
  if (value === undefined) return undefined;
  if (value === "oauth" || value === "headers" || value === "none") return value;
  throw new ManagedMcpCredentialError("authMode is invalid", "managed_mcp_credential_invalid");
}

function optionalCredentialPatch(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManagedMcpCredentialError("credentialPatch is invalid", "managed_mcp_credential_invalid");
  }
  const patch = value as Record<string, unknown>;
  const upsertHeaders = optionalHeaders(patch.upsertHeaders);
  if (!upsertHeaders || !Array.isArray(patch.removeHeaderNames) || patch.removeHeaderNames.some((name) => typeof name !== "string")) {
    throw new ManagedMcpCredentialError("credentialPatch is invalid", "managed_mcp_credential_invalid");
  }
  return { upsertHeaders, removeHeaderNames: patch.removeHeaderNames as string[] };
}

/** `undefined` keeps the current restriction; `null` lifts it; an array sets it. */
function optionalAllowedTools(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new ManagedMcpCredentialError("allowedTools must be null or an array of tool names", "managed_mcp_credential_invalid");
  }
  return [...new Set(value.map((item) => (item as string).trim()))];
}

/**
 * The Connection an assignment is bound to (task #21, 0342).
 *
 * Three distinct answers, and the difference between the first two is the whole reason this is not
 * just `string | undefined`:
 *   absent  leave the existing binding alone -- an unrelated edit to `allowedTools` must not
 *           silently revoke someone's Connection
 *   null    unbind, explicitly
 *   string  pin to this Connection
 * Who may change it is the route's (`assertMayChangeBinding`: admins only, under the membership fence); what may be
 * pinned (a shared Connection of this App) is `resolveAssignmentBinding`'s, inside the same
 * transaction as the write.
 */
function optionalConnectionVisibility(value: unknown): "private" | "server_shared" | undefined {
  if (value === undefined) return undefined;
  if (value === "private" || value === "server_shared") return value;
  throw new ManagedMcpCredentialError("visibility is invalid", "managed_mcp_credential_invalid");
}

function optionalConnectionId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requiredString(value, "connectionId", 64);
}

function requiredUuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new ManagedMcpCredentialError(`${label} is invalid`, "managed_mcp_credential_invalid");
  }
  return value;
}

/** Where a sign-in was started from (an Agent, an action card). Stored with the attempt; secret-free. */
async function optionalOAuthIntentOrigin(serverId: string, value: unknown): Promise<Pick<ManagedMcpOAuthIntent, "agentId" | "actionCardMessageId">> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ManagedMcpCredentialError("intent is invalid", "managed_mcp_credential_invalid");
  }
  const intent = value as Record<string, unknown>;
  const agentId = intent.agentId === undefined ? undefined : requiredUuid(intent.agentId, "intent.agentId");
  const actionCardMessageId = intent.actionCardMessageId === undefined
    ? undefined
    : requiredUuid(intent.actionCardMessageId, "intent.actionCardMessageId");
  if (agentId !== undefined) {
    const [agent] = await getDb()
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId)))
      .limit(1);
    if (!agent) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
  }
  return {
    ...(agentId !== undefined ? { agentId } : {}),
    ...(actionCardMessageId !== undefined ? { actionCardMessageId } : {}),
  };
}

/** `agentIds` of a request: 0 to MAX_AGENTS_PER_WRITE Agent ids, deduplicated. */
function agentIdList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_AGENTS_PER_WRITE) {
    throw new ManagedMcpCredentialError(`${label} must be an array of at most ${MAX_AGENTS_PER_WRITE} agent ids`, "managed_mcp_credential_invalid");
  }
  return [...new Set(value.map((item) => requiredUuid(item, label)))];
}

/**
 * RFC 087 §6: every write about whose account an Agent uses (connecting, giving, revoking, the
 * toggle) is a person's own session, as the server vouch: never an assistant acting as its owner,
 * a confirmed card's dispatch or an agent's credential. Answers the refusal and returns true.
 */
function refuseUnlessPersonsOwnSession(req: Request, res: Response): boolean {
  if (isPersonsOwnSession(req)) return false;
  refuse(res, 403, { code: "MCP_ACCOUNT_PERSON_ONLY", error: "Only a person signed in themselves can connect, give or remove an App account." });
  return true;
}

/**
 * `refuseUnlessPersonsOwnSession` as route middleware: first in the chain, so a refused request
 * reads nothing, writes nothing and spends no rate-limit token. RFC 087 §6: a person's own session
 * for every sign-in start and every assignment write, shared or personal (defense in depth: today no
 * assistant owner action, card dispatch or device session reaches these routes).
 */
function requirePersonsOwnSession(req: Request, res: Response, next: NextFunction): void {
  if (refuseUnlessPersonsOwnSession(req, res)) return;
  next();
}

function requiredAssignmentUpdates(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    throw new ManagedMcpCredentialError("assignments must contain between 1 and 100 updates", "managed_mcp_credential_invalid");
  }
  return value.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new ManagedMcpCredentialError("assignment update is invalid", "managed_mcp_credential_invalid");
    }
    const assignment = item as Record<string, unknown>;
    if (assignment.enabled !== undefined && typeof assignment.enabled !== "boolean") {
      throw new ManagedMcpCredentialError("assignment enabled must be a boolean", "managed_mcp_credential_invalid");
    }
    return {
      mcpServerId: requiredString(assignment.mcpServerId, "mcpServerId", 64),
      enabled: assignment.enabled as boolean | undefined,
      allowedTools: optionalAllowedTools(assignment.allowedTools),
      connectionId: optionalConnectionId(assignment.connectionId),
    };
  });
}

const BAD_REQUEST_SERVICE_CODES = new Set<ManagedMcpServiceError["code"]>([
  "managed_mcp_headers_incomplete",
  "managed_mcp_app_section_not_supported",
  "managed_mcp_app_invalid",
  "managed_mcp_personal_oauth_only",
  "managed_mcp_connection_request_invalid",
]);

/**
 * Refusals of who may use what: pinning to a personal Connection, or pinning without being an admin;
 * a member's own account (RFC 087) where the App or the person does not allow it, or someone else's.
 * (`managed_mcp_personal_accounts_off`, the Server flag, is a 409.)
 */
const FORBIDDEN_SERVICE_CODES = new Set<ManagedMcpServiceError["code"]>([
  "managed_mcp_connection_not_usable",
  "managed_mcp_pin_forbidden",
  "managed_mcp_members_cannot_connect",
  "managed_mcp_personal_not_member",
  "managed_mcp_connection_forbidden",
  "managed_mcp_exclusion_forbidden",
]);

function sendManagedMcpError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof ManagedMcpCredentialError || error instanceof ManagedMcpGatewayError || error instanceof ManagedMcpOAuthError) {
    const status = error.code === "managed_mcp_endpoint_blocked"
      ? 403
      : error.code.endsWith("not_found")
      ? 404
      : error.code === "managed_mcp_credential_key_missing"
      ? 503
      : error.code === "managed_mcp_oauth_busy"
        ? 503
      : error.code === "managed_mcp_app_completion_unavailable" || error.code === "managed_mcp_legacy_write_retired" || error.code === "managed_mcp_account_exists"
        ? 409
        // 503, not 502: Cloudflare replaces an origin's 502 body with its own error page, so the
        // reason below never reached the browser and the UI fell back to "try again".
        : error.code === "managed_mcp_unreachable"
          ? 503
          : 400;
    setRequestTraceErrorCode(res, error.code);
    if (error instanceof ManagedMcpGatewayError) {
      setRequestTraceManagedMcpFailure(res, managedMcpFailureTraceAttrs(error));
      // The provider's OAuth error code (a fixed list, `oauth_error` otherwise) for a refused
      // automatic registration, so the client can name it. Added field; older clients ignore it.
      const oauthError = error.code === "managed_mcp_oauth_registration_rejected" ? error.oauthStart?.oauthError : undefined;
      res.status(status).json({ error: error.message, code: error.code, ...(oauthError ? { oauthError } : {}) });
      return;
    }
    res.status(status).json({ error: error.message, code: error.code });
    return;
  }
  // Two admins connecting the App's shared account at once: the loser meets the one-shared-account
  // index (any path that writes the row); a 409 to reload and replace it, never a 500 (Tenny 07699945).
  if (isMcpSharedAccountTaken(error)) {
    setRequestTraceErrorCode(res, "managed_mcp_account_exists");
    refuse(res, 409, { code: "managed_mcp_account_exists", error: "Someone just connected the App's shared account; reload and replace it instead." });
    return;
  }
  if (error instanceof ManagedMcpServiceError) {
    const status = error.code.endsWith("not_found")
      ? 404
      : BAD_REQUEST_SERVICE_CODES.has(error.code)
        ? 400
        : FORBIDDEN_SERVICE_CODES.has(error.code) ? 403 : 409;
    setRequestTraceErrorCode(res, error.code);
    res.status(status).json({ error: error.message, code: error.code });
    return;
  }
  next(error);
}

/** sendManagedMcpError for a write under the membership fence. */
function sendFencedManagedMcpError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof ServerMembershipRevokedError) {
    refuse(res, 403, { code: error.code, error: error.message });
    return;
  }
  if (error instanceof FencedAuthorizationDeniedError) {
    if (error.reason === "not_found") {
      refuse(res, 404, { code: "managed_mcp_connection_not_found", error: "This Connection does not exist on this server, or you cannot see it." });
    } else {
      refuse(res, 403, { code: "managed_mcp_forbidden", error: "You are not allowed to change this Connection; ask its owner or a server admin." });
    }
    return;
  }
  sendManagedMcpError(error, res, next);
}

/** Who may do what a capability allows on these routes, as a person reads it. */
const CAPABILITY_REFUSALS: Partial<Record<ServerCapability, string>> = {
  viewAgents: "Your role on this server can't see its Apps. Ask a server owner or admin to change your role.",
  manageIntegrations: "Only a server owner or admin can change this server's Apps.",
  manageExternalAuth: "Only a server owner or admin can manage this server's shared App accounts.",
};
const AGENT_APP_ACCOUNTS_FORBIDDEN = "Only this agent's creator or a server owner or admin can change which Apps it uses.";

function requireCapability(capability: ServerCapability) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!await actorHasServerCapabilityInServer(req.serverId!, "user", req.userId!, capability)) {
        refuse(res, 403, { code: "managed_mcp_forbidden", error: CAPABILITY_REFUSALS[capability] ?? "Your role on this server doesn't allow this. Ask a server owner or admin." });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Which shared account an Agent uses (pinned to a shared Connection, or following the default) is
 * managing the shared account, an admin's decision (RFC 087 §6): `manageExternalAuth`, read under the
 * caller's membership fence, for any write that CHANGES `connection_mode` / `bound_connection_id`.
 * A write that names the current choice again (a UI sending the whole row) is not a change, so the
 * Agent's creator may still send it; `enabled` and `allowedTools` keep their writers.
 */
async function assertMayChangeBinding(
  tx: DatabaseTransaction,
  callerRole: ServerRole | null,
  agentId: string,
  updates: ReadonlyArray<{ mcpServerId: string; connectionId: string | null | undefined }>,
): Promise<void> {
  if (actorRoleHasServerCapability(callerRole, "manageExternalAuth")) return;
  const asked = updates.filter((update) => update.connectionId !== undefined);
  if (asked.length === 0) return;
  const current = new Map((await tx
    .select({ mcpServerId: managedMcpAssignments.mcpServerId, connectionMode: managedMcpAssignments.connectionMode, boundConnectionId: managedMcpAssignments.boundConnectionId })
    .from(managedMcpAssignments)
    .where(and(eq(managedMcpAssignments.agentId, agentId), inArray(managedMcpAssignments.mcpServerId, asked.map((update) => update.mcpServerId)))))
    .map((row) => [row.mcpServerId, row]));
  const changes = asked.some(({ mcpServerId, connectionId }) => {
    const row = current.get(mcpServerId);
    // No row follows the default.
    const pinned = row?.connectionMode === "pinned";
    return connectionId === null ? pinned : !(pinned && row?.boundConnectionId === connectionId);
  });
  if (changes) {
    throw new ManagedMcpServiceError("Only a server admin can change which shared Connection an agent uses", "managed_mcp_pin_forbidden");
  }
}

function requireAgentCapabilityOrCreator(capability: ServerCapability) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const agentId = pathParam(req.params.agentId);
      const [agent] = await getDb()
        .select({ creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId })
        .from(agents)
        // A leftover personal assistant is no Agent here, its owner included (#proj-assistant:#41).
        .where(and(eq(agents.id, agentId), eq(agents.serverId, req.serverId!), isNull(agents.assistantOwnerUserId)));
      const callerRole = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
      if (!agent || !userCanActOnAgentResource(callerRole, req.userId!, agent, capability)) {
        refuse(res, 403, { code: "managed_mcp_forbidden", error: AGENT_APP_ACCOUNTS_FORBIDDEN });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}


/**
 * Connect cards this request's write closed (an Agent now admitted), announced once it committed:
 * the card redraws and the Agent that asked gets its result reply (#triage:#170).
 */
async function announceClosedConnectCards(req: Request, closedCards: readonly string[], confirmerUserId: string): Promise<void> {
  if (closedCards.length === 0) return;
  await announceResolvedActionCards({
    io: req.app.get("io") as SocketServer | undefined,
    orchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
    messageIds: closedCards,
    confirmerUserId,
  });
}

managedMcpRouter.get("/agents/:agentId", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    const agentId = pathParam(req.params.agentId);
    const [agent] = await getDb()
      .select({ creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId })
      .from(agents)
      // A leftover personal assistant is no Agent here, its owner included (#proj-assistant:#41).
      .where(and(eq(agents.id, agentId), eq(agents.serverId, req.serverId!), isNull(agents.assistantOwnerUserId)));
    if (!agent) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
    // Connection names only for someone who may change this Agent's Apps; an observer sees each
    // App's state and nothing about which Connection it uses.
    const viewerRole = await resolveMcpConnectionViewerRole(req.serverId!, req.userId!, agent ?? null);
    // The Agent was read just above; pass it on rather than reading it again.
    res.json(await listAgentManagedMcpCatalog(req.serverId!, agentId, {
      includeConnectionNames: viewerRole !== "observer",
      viewer: { userId: req.userId!, role: viewerRole },
      agent,
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

// The Server's MCP catalogue (endpoints, tool lists, credential header names, last errors) is
// member reading like the per-Agent catalogue beside it; a guest gets 403.
managedMcpRouter.get("/servers", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await listManagedMcpServerCatalog(req.serverId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * What THIS viewer may do about an Agent blocked on an MCP Connection: which Connections they may
 * bind, and whether they may create one or set a Server default.
 *
 * ⚠️ Deliberately NOT behind `requireCapability`. An Agent manager with no Server-wide capability is
 * precisely the person this endpoint exists for, and gating it on `manageIntegrations` is what left
 * them unable to authorize their own Agent (@Huarong). The authority lives in the projection, which
 * derives the viewer's role itself and degrades to an observer view -- no Connection ids, no counts
 * -- for anyone else. Route-level gating here would be a second, weaker copy of that decision.
 */
managedMcpRouter.get("/servers/:mcpServerId/connection-authorization", async (req, res, next) => {
  try {
    res.json(await projectMcpConnectionAuthorization({
      serverId: req.serverId!,
      viewerUserId: req.userId!,
      mcpServerId: pathParam(req.params.mcpServerId),
      agentId: await agentIdAsFoundBy(req.userId, requiredString(req.query.agentId, "agentId", 64)),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.post("/servers", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const input = body(req);
    const provider = optionalProvider(input.provider) ?? "custom";
    const authMode = optionalAuthMode(input.authMode) ?? (input.headers === undefined ? "none" : "headers");
    res.status(201).json(await createManagedMcpServer({
      serverId: req.serverId!,
      userId: req.userId!,
      // As POST /apps: a server owner or admin in their own session vouches for it.
      vouchAsCreator: isPersonsOwnSession(req),
      name: requiredString(input.name, "name", 120),
      description: optionalString(input.description, "description"),
      provider,
      authMode,
      endpointUrl: requiredString(input.endpointUrl, "endpointUrl", 2_000),
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      ...(input.headers !== undefined ? { headers: optionalHeaders(input.headers)! } : {}),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.post("/servers/test-configuration", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const input = body(req);
    const authMode = optionalAuthMode(input.authMode);
    if (authMode === "oauth") {
      throw new ManagedMcpCredentialError("OAuth connections must be saved before connecting", "managed_mcp_credential_invalid");
    }
    const tools = await testManagedMcpConfiguration({
      serverId: req.serverId!,
      ...(typeof input.mcpServerId === "string" && input.mcpServerId.trim()
        ? { mcpServerId: requiredString(input.mcpServerId, "mcpServerId", 64) }
        : {}),
      endpointUrl: requiredString(input.endpointUrl, "endpointUrl", 2_000),
      ...(authMode ? { authMode } : {}),
      ...(input.headers !== undefined ? { headers: optionalHeaders(input.headers)! } : {}),
      ...(input.credentialPatch !== undefined ? { credentialPatch: optionalCredentialPatch(input.credentialPatch)! } : {}),
    });
    res.json({ tools });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.patch("/servers/:mcpServerId", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const input = body(req);
    res.json(await updateManagedMcpServer({
      serverId: req.serverId!,
      userId: req.userId!,
      mcpServerId: pathParam(req.params.mcpServerId),
      ...(input.name !== undefined ? { name: requiredString(input.name, "name", 120) } : {}),
      ...(input.description !== undefined ? { description: optionalString(input.description, "description") } : {}),
      ...(input.provider !== undefined ? { provider: optionalProvider(input.provider)! } : {}),
      ...(input.authMode !== undefined ? { authMode: optionalAuthMode(input.authMode)! } : {}),
      ...(input.endpointUrl !== undefined ? { endpointUrl: requiredString(input.endpointUrl, "endpointUrl", 2_000) } : {}),
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      ...(input.headers !== undefined ? { headers: optionalHeaders(input.headers)! } : {}),
      ...(input.credentialPatch !== undefined ? { credentialPatch: optionalCredentialPatch(input.credentialPatch)! } : {}),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.delete("/servers/:mcpServerId", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    await deleteManagedMcpServer(req.serverId!, pathParam(req.params.mcpServerId));
    res.status(204).end();
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.post("/servers/:mcpServerId/test", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    res.json(await refreshManagedMcpCatalog(req.serverId!, pathParam(req.params.mcpServerId)));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.post("/servers/:mcpServerId/oauth/start", requirePersonsOwnSession, requireCapability("manageExternalAuth"), async (req, res, next) => {
  try {
    const redirectUrl = new URL(MANAGED_MCP_OAUTH_CALLBACK_PATH, managedMcpServerOrigin()).toString();
    sendManagedMcpOAuthStart(res, await startManagedMcpOAuthConnection({
      serverId: req.serverId!,
      userId: req.userId!,
      mcpServerId: pathParam(req.params.mcpServerId),
      redirectUrl,
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.delete("/servers/:mcpServerId/oauth", requireCapability("manageExternalAuth"), async (req, res, next) => {
  try {
    await disconnectManagedMcpOAuthConnection(req.serverId!, pathParam(req.params.mcpServerId));
    res.status(204).end();
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Starts a sign-in for one Connection of an App: a new Connection (`name`) or an existing one
 * (`connectionId`, reauthorize; the row is reused). A new Connection is written as `pending` before
 * the provider is contacted and is removed again if the start fails.
 */
/**
 * Member-triggered account writes (RFC 087), keyed by Server + person like the other per-person
 * limiters here (probeLimiter) and in assistantWeChat.ts: a personal sign-in start writes a pending
 * row and contacts the provider; the agents API writes grants and notifies people. In-memory, per
 * replica, as every limiter in this server.
 */
const personalStartRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `mcp-personal-start:${req.serverId ?? "none"}:${req.userId ?? "none"}`,
  message: { error: "Too many sign-ins started; wait a minute", code: "managed_mcp_rate_limited" },
});
const accountWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `mcp-account-agents:${req.serverId ?? "none"}:${req.userId ?? "none"}`,
  message: { error: "Too many account changes; wait a minute", code: "managed_mcp_rate_limited" },
});
/** Only a personal sign-in spends the personal start budget; a shared one is the admins' as before. */
const personalStartLimiter = (req: Request, res: Response, next: NextFunction) => {
  if (body(req).kind === "personal") {
    void personalStartRateLimit(req, res, next);
    return;
  }
  next();
};

/**
 * `kind: "personal"` (RFC 087 §7.1): the caller's own Connection, a member who is not a guest, in
 * their own session, while the Server flag and the App's members_can_connect are on (OAuth Apps
 * only); `intent.agentIds` are given it at the callback, re-checked then. Otherwise (`shared`, the
 * default) the admins' as before; while the flag is on a shared sign-in may name `intent.agentIds`
 * too (the Connect card's agent), pinned at the callback after the same re-check. Either way the
 * kind is stored in the attempt's intent.
 */
function oauthStartKind(req: Request): "personal" | "shared" {
  const kind = body(req).kind;
  if (kind === undefined || kind === "shared") return "shared";
  if (kind === "personal") return "personal";
  throw new ManagedMcpCredentialError("kind must be personal or shared", "managed_mcp_credential_invalid");
}

function requireOAuthStartAuthority() {
  const integrations = requireCapability("manageIntegrations");
  const externalAuth = requireCapability("manageExternalAuth");
  return (req: Request, res: Response, next: NextFunction) => {
    let kind: "personal" | "shared";
    try {
      kind = oauthStartKind(req);
    } catch (error) {
      sendManagedMcpError(error, res, next);
      return;
    }
    // A personal sign-in's authority is the person's own (checked in the handler).
    if (kind === "personal") {
      next();
      return;
    }
    void integrations(req, res, (error?: unknown) => (error ? next(error) : void externalAuth(req, res, next)));
  };
}

managedMcpRouter.post(
  "/apps/:appId/connections/oauth/start",
  requirePersonsOwnSession,
  requireOAuthStartAuthority(),
  personalStartLimiter,
  async (req, res, next) => {
    try {
      const input = body(req);
      const connectionId = input.connectionId === undefined ? undefined : requiredUuid(input.connectionId, "connectionId");
      if (input.makeDefault !== undefined && typeof input.makeDefault !== "boolean") {
        throw new ManagedMcpCredentialError("makeDefault must be a boolean", "managed_mcp_credential_invalid");
      }
      const rawIntent = typeof input.intent === "object" && input.intent !== null && !Array.isArray(input.intent)
        ? input.intent as Record<string, unknown>
        : null;
      await startOAuthSignIn(req, res, {
        appId: pathParam(req.params.appId),
        kind: oauthStartKind(req),
        connection: connectionId !== undefined
          ? { connectionId }
          // Optional: omitted (or null), the new Connection takes the App's name.
          : { newConnectionName: optionalConnectionName(input.name) },
        makeDefault: input.makeDefault === true,
        agentIds: rawIntent?.agentIds,
        unavailableAgents: "refuse",
        intentOrigin: rawIntent ? { ...rawIntent, agentIds: undefined } : input.intent,
      });
    } catch (error) {
      sendManagedMcpError(error, res, next);
    }
  },
);

/**
 * One OAuth sign-in start, for every route that starts one (the Connection routes above and the
 * account model's POST /apps/:appId/accounts and POST /accounts/:accountId/sign-in), so the checks,
 * the intent and the desktop app's completion (#proj-desktop:#63: body `appCompletion`, answered with
 * `launchUrl`) are one path. `connection`: an existing Connection, a new one, or (`undefined`) the
 * App's default (created and, under the account model, adopted as its shared account when it has none).
 * `unavailableAgents`: `refuse` answers 404 for an Agent the starter can't find; `skip` keeps every id
 * (the callback leaves those out and its `result` lists them `not_found`).
 */
async function startOAuthSignIn(req: Request, res: Response, spec: {
  appId: string;
  kind: "personal" | "shared";
  connection: { connectionId: string } | { newConnectionName: string | null } | undefined;
  makeDefault: boolean;
  agentIds: unknown;
  unavailableAgents: "refuse" | "skip";
  intentOrigin: unknown;
  /** The account model's routes name the Connection `accountId` too. */
  asAccount?: boolean;
  /**
   * The App's shared account, signed in again through a new Connection swapped in at the callback
   * (#proj-apps:#143): its tokens stay until then. Set by the account routes only.
   */
  replacesAccount?: { connectionId: string; name: string | null };
}): Promise<void> {
  const input = body(req);
  const { kind, appId } = spec;
  // A sign-in the desktop app finishes (#proj-desktop:#63). Off: a fixed refusal, never the
  // cookie path instead, which would leave the desktop waiting for a callback that never comes.
  let app: { codeChallenge: string; loopbackUrl: string; sessionFamilyId: string } | null = null;
  if (input.appCompletion !== undefined) {
    if (!await mcpDesktopAppCompletionEnabled(req.serverId!)) throw managedMcpAppCompletionUnavailable();
    // Completion is bound to this session family; a session without one can't finish it.
    const sessionFamilyId = webSessionFamilyOf(req);
    if (!sessionFamilyId) throw managedMcpAppCompletionUnavailable();
    app = { ...parseManagedMcpOAuthAppCompletion(input.appCompletion, req.get("x-raft-client-platform")), sessionFamilyId };
  }
  const connectionId = spec.connection && "connectionId" in spec.connection ? spec.connection.connectionId : undefined;
  const checkAgents = async (ids: string[]) => {
    if (spec.unavailableAgents === "refuse") await requireAgentsVisibleTo(getDb(), req.serverId!, req.userId!, ids);
  };
  let agentIds: string[] | undefined;
  if (kind === "personal") {
    // Signing in again one of the person's own personal Connections (one that was signed in
    // before, not a pending new one): allowed while `mcp_personal_accounts` is off, so an owner
    // can repair the account their Agents wait on. Choosing agents with it stays behind the flag.
    const existing = connectionId !== undefined && await isOwnExistingPersonalConnection(getDb(), { serverId: req.serverId!, appId, connectionId, userId: req.userId! });
    const refusal = await personalSignInRefusal(getDb(), { serverId: req.serverId!, appId, userId: req.userId!, existing });
    if (refusal) throw new ManagedMcpServiceError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES[refusal], refusal);
    if (existing && spec.agentIds !== undefined && !await mcpPersonalAccountsEnabled(req.serverId!)) {
      throw new ManagedMcpServiceError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES.managed_mcp_personal_accounts_off, "managed_mcp_personal_accounts_off");
    }
    if (spec.makeDefault) {
      throw new ManagedMcpServiceError("A member's own account can't be the App's default Connection.", "managed_mcp_connection_request_invalid");
    }
    if (spec.agentIds !== undefined) {
      agentIds = agentIdList(spec.agentIds, "intent.agentIds");
      // Checked now as the agents API would; the callback checks again.
      await checkAgents(agentIds);
    }
  } else if (spec.agentIds !== undefined) {
    // RFC 087 §7.1: the Connect card's "connect a new shared account" for its agent. Behind the
    // flag (off: refused as before). The starter manages external auth (requireOAuthStartAuthority);
    // the callback pins them, asking manageExternalAuth and the agents again then.
    if (!await mcpPersonalAccountsEnabled(req.serverId!)) {
      throw new ManagedMcpServiceError("A shared sign-in doesn't choose agents; pin them after it.", "managed_mcp_connection_request_invalid");
    }
    agentIds = agentIdList(spec.agentIds, "intent.agentIds");
    await checkAgents(agentIds);
  }
  const intent: ManagedMcpOAuthIntent = {
    kind,
    ...(spec.makeDefault ? { makeDefault: true } : {}),
    ...(await optionalOAuthIntentOrigin(req.serverId!, spec.intentOrigin)),
    ...(agentIds && agentIds.length > 0 ? { agentIds } : {}),
  };
  const redirectUrl = new URL(MANAGED_MCP_OAUTH_CALLBACK_PATH, managedMcpServerOrigin()).toString();
  sendManagedMcpOAuthStart(res, await startManagedMcpOAuthConnection({
    serverId: req.serverId!,
    userId: req.userId!,
    mcpServerId: appId,
    redirectUrl,
    oauthClient: normalizeManagedMcpOAuthClient(input.oauthClient),
    connection: spec.replacesAccount ? { newConnectionName: spec.replacesAccount.name } : spec.connection,
    intent,
    app,
    ...(spec.replacesAccount ? { replacesAccountConnectionId: spec.replacesAccount.connectionId } : {}),
  }), spec.asAccount === true, spec.replacesAccount?.connectionId);
}

/**
 * Signs a Connection out (tokens deleted, the Connection kept): a shared one by those who manage
 * integrations and external auth, as before; a member's own one by its owner, or by an admin (a
 * revoke: audited, the owner told), in the person's own session (signOutMcpConnection).
 */
managedMcpRouter.delete(
  "/apps/:appId/connections/:connectionId/oauth",
  async (req, res, next) => {
    try {
      const appId = pathParam(req.params.appId);
      const connectionId = pathParam(req.params.connectionId);
      if (await mcpConnectionKind(req.serverId!, connectionId, appId) === "personal" && refuseUnlessPersonsOwnSession(req, res)) return;
      await signOutMcpConnection({ serverId: req.serverId!, appId, connectionId, actorUserId: req.userId! });
      res.status(204).end();
    } catch (error) {
      sendFencedManagedMcpError(error, res, next);
    }
  },
);

// Raft's recommended Apps. listMcpAppTemplates reads the admin-curated catalog (mcp_app_templates)
// and falls back to the bundled JSON on a read error, so the route never 500s on a catalog miss.
// Each template is annotated `installed` when this server already has an App created from it, so the
// picker can mark it instead of letting the user hit the name-unique error on submit. The installed
// lookup is wrapped in its own try: a read error there must degrade to `installed: false`, never 500.
managedMcpRouter.get("/app-templates", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const templates = await listMcpAppTemplates();
    let installedKeys = new Set<string>();
    try {
      const rows = await getDb()
        .select({ templateKey: managedMcpServers.templateKey })
        .from(managedMcpServers)
        .where(and(eq(managedMcpServers.serverId, req.serverId!), isNotNull(managedMcpServers.templateKey)));
      installedKeys = new Set(rows.map((row) => row.templateKey!));
    } catch (installedLookupError) {
      console.error("mcp.app_templates.installed_lookup_failed", installedLookupError);
    }
    res.json({ templates: templates.map((template) => ({
      ...template,
      logoUrl: clientLogoUrl(template.logoUrl),
      // Google Workspace has its own setup steps in code (managedMcpOAuthClientPolicy), as in the App view.
      setupNote: managedMcpOAuthClientPolicy(template.endpointUrl) ? null : template.setupNote,
      installed: installedKeys.has(template.key),
    })) });
  } catch (error) {
    next(error);
  }
});

/**
 * Outbound-request budget for the routes that contact an arbitrary MCP server on a manager's behalf:
 * `POST /probe`, `POST /apps` with a URL source (it re-probes server-side) and
 * `POST /apps/:appId/refresh`. ONE limiter instance, so the three share one budget per key.
 *
 * Keyed by Raft server + user, on top of the capability gate. The store is express-rate-limit's
 * in-memory default, so the budget is per replica (N replicas allow up to N x max): the same trade-off
 * every other limiter in this server makes, as none uses a shared store. The SSRF-safe fetch, the
 * 15 s probe deadline and the manageIntegrations gate bound what one request can do.
 */
const probeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.serverId ?? "none"}:${req.userId ?? "none"}`,
  message: { error: "Too many MCP server checks; wait a minute", code: "managed_mcp_probe_rate_limited" },
});

managedMcpRouter.post("/probe", requireCapability("manageIntegrations"), probeLimiter, async (req, res, next) => {
  try {
    res.json(await probeManagedMcpEndpoint(requiredString(body(req).endpointUrl, "endpointUrl", 2_000)));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

function requiredAppSource(value: unknown): McpAppSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManagedMcpCredentialError("source is required", "managed_mcp_credential_invalid");
  }
  const source = value as Record<string, unknown>;
  if (source.kind === "url") return { kind: "url", endpointUrl: requiredString(source.endpointUrl, "source.endpointUrl", 2_000) };
  if (source.kind === "template") {
    return {
      kind: "template",
      templateKey: requiredString(source.templateKey, "source.templateKey", 64),
      ...(source.endpointUrl !== undefined ? { endpointUrl: String(source.endpointUrl) } : {}),
    };
  }
  throw new ManagedMcpCredentialError("source.kind must be url or template", "managed_mcp_credential_invalid");
}

function optionalProfile(value: unknown): McpAppProfileInput {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManagedMcpCredentialError("profile must be an object", "managed_mcp_credential_invalid");
  }
  return value as McpAppProfileInput;
}

managedMcpRouter.get("/apps", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json({ apps: await listMcpApps(req.serverId!, req.userId!) });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** Only a URL source makes outbound requests; creating from a template does not spend the budget. */
const probeLimiterForUrlSource = (req: Request, res: Response, next: NextFunction) => {
  const source = body(req).source;
  if (typeof source === "object" && source !== null && (source as { kind?: unknown }).kind === "url") {
    probeLimiter(req, res, next);
    return;
  }
  next();
};

managedMcpRouter.post("/apps", requireCapability("manageIntegrations"), probeLimiterForUrlSource, async (req, res, next) => {
  try {
    const input = body(req);
    res.status(201).json(await createMcpApp({
      serverId: req.serverId!,
      userId: req.userId!,
      // A server owner or admin creating it vouches for it; insertMcpAppRow checks the capability.
      vouchAsCreator: isPersonsOwnSession(req),
      source: requiredAppSource(input.source),
      profile: optionalProfile(input.profile),
      ...(input.authKind !== undefined ? { authKind: optionalAuthMode(input.authKind)! } : {}),
      ...(input.requiredHeaderNames !== undefined ? { requiredHeaderNames: input.requiredHeaderNames } : {}),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.get("/apps/:appId", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await getMcpAppView(req.serverId!, pathParam(req.params.appId), req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Candidate Agents for one MCP App's account agent-picker (RFC 087 web G2, G3, G13):
 * external-channel marker, explicit-off vs admin-layer enabled state, active personal grant owner
 * (display name only for non-admins, Q21), and (for admins) shared pin (Q25). Behind
 * `mcp_personal_accounts`; non-guest members only, and non-admins must either be allowed to connect
 * a personal account or already own one on this App.
 */
managedMcpRouter.get("/apps/:appId/account-agents", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await listMcpAppAccountAgents(req.serverId!, pathParam(req.params.appId), req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.patch("/apps/:appId", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    res.json(await updateMcpApp({
      serverId: req.serverId!,
      userId: req.userId!,
      appId: pathParam(req.params.appId),
      patch: body(req),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Vouch for this Server's MCP App, or end the vouch: `{ vouched: boolean }`. A vouched App is
 * granted to every agent here automatically (mcpAutoGrantCoversAgent), whatever its creator's role.
 * manageExternalAuth, as granting an agent an App; a person's own session only (never delegable,
 * no agent API); vouching asks the approver's second step. Ending it stops future automatic grants
 * only: assignment rows already written stay (setMcpAppServerVouch). Answers the App view.
 */
managedMcpRouter.put("/apps/:appId/server-vouch", requireCapability("manageExternalAuth"), async (req, res, next) => {
  try {
    if (!isPersonsOwnSession(req)) {
      refuse(res, 403, { code: "SERVER_VOUCH_PERSON_ONLY", error: "Only a server owner or admin, signed in themselves, can vouch for an App." });
      return;
    }
    const vouched = body(req).vouched;
    if (typeof vouched !== "boolean") {
      throw new ManagedMcpCredentialError("vouched must be a boolean", "managed_mcp_credential_invalid");
    }
    // Vouching lets every agent here use the App: the same second step as approving one agent's access.
    if (vouched && await refuseUnverifiedApprover(res, req.userId!, webSessionFamilyOf(req), "Confirm it's you with your second step before letting every agent use this app.")) return;
    const appId = pathParam(req.params.appId);
    const result = await setMcpAppServerVouch({ serverId: req.serverId!, appId, actorUserId: req.userId!, vouched });
    if (result.status === "not_found") throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
    res.json(await getMcpAppView(req.serverId!, appId, req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * "Members can connect their own account" for this App (RFC 087 D1): `{ enabled: boolean }`.
 * manageIntegrations + manageExternalAuth, a person's own session, while the Server flag
 * `mcp_personal_accounts` is on (409 otherwise). Off stops new personal Connections only; existing
 * ones and their agents stay (Q26). Audited when it changes. Answers the App view.
 */
managedMcpRouter.put(
  "/apps/:appId/members-can-connect",
  requireCapability("manageIntegrations"),
  requireCapability("manageExternalAuth"),
  async (req, res, next) => {
    try {
      if (refuseUnlessPersonsOwnSession(req, res)) return;
      const enabled = body(req).enabled;
      if (typeof enabled !== "boolean") {
        throw new ManagedMcpCredentialError("enabled must be a boolean", "managed_mcp_credential_invalid");
      }
      if (!await mcpPersonalAccountsEnabled(req.serverId!)) {
        throw new ManagedMcpServiceError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES.managed_mcp_personal_accounts_off, "managed_mcp_personal_accounts_off");
      }
      const appId = pathParam(req.params.appId);
      const { affectedAgentIds } = await withActorMembershipFence(req.serverId!, req.userId!, async (tx, lockedRole) => {
        if (!actorRoleHasServerCapability(lockedRole, "manageIntegrations") || !actorRoleHasServerCapability(lockedRole, "manageExternalAuth")) {
          throw new FencedAuthorizationDeniedError("forbidden");
        }
        return setMembersCanConnect(tx, { serverId: req.serverId!, appId, actorUserId: req.userId!, actorRole: lockedRole, enabled });
      });
      await applyChangedAgentConfigs(req, affectedAgentIds);
      res.json(await getMcpAppView(req.serverId!, appId, req.userId!));
    } catch (error) {
      sendFencedManagedMcpError(error, res, next);
    }
  },
);

/**
 * The details page's automatic check (`{ force: false }`) has its own, looser budget instead of the
 * outbound one: it contacts the server at most once an hour per App for everyone (refreshMcpApp), and
 * spending a manager's outbound budget on it would leave their next Refresh refused. This budget only
 * bounds how many such requests (each a few reads, or a bounded wait) one person can make.
 */
const autoCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.serverId ?? "none"}:${req.userId ?? "none"}`,
  message: { error: "Too many MCP server checks; wait a minute", code: "managed_mcp_probe_rate_limited" },
});

function refreshLimiter(req: Request, res: Response, next: NextFunction) {
  void (body(req).force === false ? autoCheckLimiter : probeLimiter)(req, res, next);
}

managedMcpRouter.post("/apps/:appId/refresh", requireCapability("manageIntegrations"), refreshLimiter, async (req, res, next) => {
  try {
    // `{ force: false }`: the details page's automatic check, deduplicated per App (see refreshMcpApp).
    // Anything else, the empty body included, is a manual check and always contacts the server.
    const force = body(req).force !== false;
    res.json(await refreshMcpApp(req.serverId!, pathParam(req.params.appId), req.userId!, { force }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.delete("/apps/:appId", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    await deleteMcpApp(req.serverId!, pathParam(req.params.appId));
    res.status(204).end();
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** An MCP App's logo: same upload, size limit, formats and storage as an ordinary App's. */
managedMcpRouter.post("/apps/:appId/logo", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const file = await runSingleLogoUpload(req);
    if (!file) {
      refuse(res, 400, { code: "invalid_request", error: "No logo file provided" });
      return;
    }
    res.json(await updateMcpAppLogo({ serverId: req.serverId!, userId: req.userId!, appId: pathParam(req.params.appId), fileBuffer: file.buffer }));
  } catch (error) {
    if (handleLogoUploadError(error, res)) return;
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Uses the icon the MCP server suggested for itself (the App view's `server.suggested.iconUrl`) as
 * the App's logo (list-02). Fetched server-side through the SSRF-safe fetch, so the browser never
 * loads a third-party address; spends the outbound-request budget of /probe.
 */
managedMcpRouter.post("/apps/:appId/logo/server-icon", requireCapability("manageIntegrations"), probeLimiter, async (req, res, next) => {
  try {
    res.json(await applyMcpAppServerIcon({ serverId: req.serverId!, userId: req.userId!, appId: pathParam(req.params.appId) }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.delete("/apps/:appId/logo", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    res.json(await clearMcpAppLogo({ serverId: req.serverId!, userId: req.userId!, appId: pathParam(req.params.appId) }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.get("/apps/:appId/connections", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    res.json({ connections: await listManagedMcpConnections(req.serverId!, pathParam(req.params.appId)) });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** An API-key Connection. The handshake runs first; a refused or unreachable server writes nothing. */
managedMcpRouter.post("/apps/:appId/connections", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const input = body(req);
    if (input.makeDefault !== undefined && typeof input.makeDefault !== "boolean") {
      throw new ManagedMcpCredentialError("makeDefault must be a boolean", "managed_mcp_credential_invalid");
    }
    const closedCards: string[] = [];
    const created = await createManagedMcpHeaderConnection({
      serverId: req.serverId!,
      userId: req.userId!,
      mcpServerId: pathParam(req.params.appId),
      // Optional: omitted (or null), the Connection takes the App's name.
      name: optionalConnectionName(input.name),
      headers: optionalHeaders(input.headers) ?? {},
      makeDefault: input.makeDefault === true,
    }, {}, closedCards);
    await announceClosedConnectCards(req, closedCards, req.userId!);
    res.status(201).json(created);
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Renames a Connection or replaces its key: a shared one by those who manage integrations; a
 * member's own one by its owner only (a name only), in their own session (RFC 087 §6).
 */
managedMcpRouter.patch("/apps/:appId/connections/:connectionId", async (req, res, next) => {
  try {
    const input = body(req);
    const kind = await assertMayEditMcpConnection({
      serverId: req.serverId!,
      appId: pathParam(req.params.appId),
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
      replacesKey: input.headers !== undefined,
    });
    if (kind === "personal" && refuseUnlessPersonsOwnSession(req, res)) return;
    const closedCards: string[] = [];
    const updated = await updateManagedMcpConnection({
      serverId: req.serverId!,
      userId: req.userId!,
      mcpServerId: pathParam(req.params.appId),
      connectionId: pathParam(req.params.connectionId),
      ...(input.name !== undefined ? { name: requiredString(input.name, "name", 120) } : {}),
      ...(input.headers !== undefined ? { headers: optionalHeaders(input.headers)! } : {}),
    }, {}, closedCards);
    await announceClosedConnectCards(req, closedCards, req.userId!);
    res.json(updated);
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Deletes a Connection (the App-scoped route), the same rule as DELETE /connections/:connectionId:
 * a shared one by those who manage integrations, a member's own by its owner or an admin (a revoke:
 * its owner told); a person's own session; tokens go first. Agents pinned to a deleted shared one
 * are refused from then on and do NOT fall back to the server default (the dead-pin rule); if it
 * was the default, the App has none until one is set.
 */
managedMcpRouter.delete("/apps/:appId/connections/:connectionId", async (req, res, next) => {
  try {
    if (refuseUnlessPersonsOwnSession(req, res)) return;
    await deleteMcpConnection({
      serverId: req.serverId!,
      appId: pathParam(req.params.appId),
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
    });
    res.status(204).end();
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/**
 * The accounts of this Server (RFC 087 §7.2): `{ mine, shared?, members?, personalAccounts }`.
 * Everyone who may view agents gets their own personal Connections; those who manage integrations
 * also every shared one and every other member's (D5). Agents a viewer can't find are left out.
 */
managedMcpRouter.get("/accounts", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await listMcpAccounts(req.serverId!, req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The account model's routes (#wg-apps-ux:#61, ea5cc160 as amended): live only while the Server flag
 * `mcp_account_model` is on; otherwise 404 `managed_mcp_account_model_off`, before anything else is
 * read. Shapes and who sees what: services/managedMcpAccountApi.ts.
 * ---------------------------------------------------------------------------------------------- */

async function requireMcpAccountModelRoute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!await mcpAccountModelEnabled(req.serverId!)) {
      refuse(res, 404, { code: "managed_mcp_account_model_off", error: MCP_ACCOUNT_MODEL_OFF_MESSAGE });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
}

/** The full exclusion set can be larger than one grant write (MAX_AGENTS_PER_WRITE). */
const MAX_EXCLUDED_AGENTS_PER_WRITE = 1_000;

function exclusionAgentIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_EXCLUDED_AGENTS_PER_WRITE) {
    throw new ManagedMcpCredentialError(`agentIds must be an array of at most ${MAX_EXCLUDED_AGENTS_PER_WRITE} agent ids`, "managed_mcp_credential_invalid");
  }
  return [...new Set(value.map((item) => requiredUuid(item, "agentIds")))];
}

/** App detail › 账号: the shared account, the personal ones the viewer may see, and each visible Agent. */
managedMcpRouter.get("/apps/:appId/accounts", requireMcpAccountModelRoute, requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await getMcpAppAccountsView(req.serverId!, pathParam(req.params.appId), req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * The Agents this App is not given to (the full set, as the admin sees them). An admin
 * (manageIntegrations + manageExternalAuth, re-read under the membership row lock) in their own
 * session. Ids the admin can't find or not on this Server come back in `notGiven` (not_found).
 */
managedMcpRouter.put(
  "/apps/:appId/exclusions",
  requireMcpAccountModelRoute,
  requirePersonsOwnSession,
  requireCapability("manageExternalAuth"),
  accountWriteLimiter,
  async (req, res, next) => {
    try {
      const agentIds = exclusionAgentIds(body(req).agentIds);
      res.json(await setMcpAppExclusionsFenced({
        serverId: req.serverId!,
        appId: pathParam(req.params.appId),
        actorUserId: req.userId!,
        agentIds,
      }));
    } catch (error) {
      sendFencedManagedMcpError(error, res, next);
    }
  },
);

/**
 * One Agent's exclusion from this App (Tenny 3d5aedcd, Kirby b440b5e7): `PUT` excludes it, `DELETE`
 * removes the exclusion. An admin for any Agent they can find; the Agent's creator for their own, and
 * removes only an exclusion a creator set (mcpExclusionPermissions, re-read under the membership row
 * lock). Anyone else: 404. A person's own session. → `{ agentId, excluded, setBy, canExclude, canUnexclude }`.
 */
function agentExclusionHandler(exclude: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { changed, ...result } = await setMcpAgentExclusion({
        serverId: req.serverId!,
        appId: pathParam(req.params.appId),
        agentId: pathParam(req.params.agentId),
        actorUserId: req.userId!,
        exclude,
      });
      if (changed) await applyChangedAgentConfigs(req, [result.agentId]);
      res.json(result);
    } catch (error) {
      sendFencedManagedMcpError(error, res, next);
    }
  };
}
managedMcpRouter.put("/apps/:appId/exclusions/:agentId", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, agentExclusionHandler(true));
managedMcpRouter.delete("/apps/:appId/exclusions/:agentId", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, agentExclusionHandler(false));

/** `?dryRun=1` (#61 round 2, Kirby 36df8533): judge a shared-account change without writing it. */
function dryRunQuery(req: Request): boolean {
  const raw = req.query.dryRun;
  if (raw === undefined) return false;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new ManagedMcpCredentialError("dryRun must be 1 or 0", "managed_mcp_credential_invalid");
}

/**
 * Removes an account: a member's own by its owner (204); any of the App's shared accounts by an owner
 * or admin → 200 `{ accountId, dryRun, impact }` (#61 round 2): `impact` counts every Agent that moves
 * to another account or is left with none, and lists those the caller can see. `?dryRun=1`: the same
 * check and answer, nothing removed.
 */
managedMcpRouter.delete("/accounts/:accountId", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const result = await deleteMcpAccount({ serverId: req.serverId!, accountId: pathParam(req.params.accountId), actorUserId: req.userId!, dryRun: dryRunQuery(req) });
    if (!result) {
      res.status(204).end();
      return;
    }
    const { changedAgentIds, ...answer } = result;
    await applyChangedAgentConfigs(req, changedAgentIds);
    res.json(answer);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/**
 * Makes this shared account the App's default (#61 round 2): an owner or admin, in their own session
 * → `{ accountId, previousDefaultAccountId, dryRun, impact }`. Its named list is cleared; the old
 * default keeps no list. `?dryRun=1`: the same check and answer, nothing written.
 */
managedMcpRouter.put("/accounts/:accountId/default", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const { changedAgentIds, ...answer } = await setMcpDefaultSharedAccount({ serverId: req.serverId!, accountId: pathParam(req.params.accountId), actorUserId: req.userId!, dryRun: dryRunQuery(req) });
    await applyChangedAgentConfigs(req, changedAgentIds);
    res.json(answer);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

function optionalAccountLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 100) {
    throw new ManagedMcpCredentialError("label must be 1 to 100 characters", "managed_mcp_credential_invalid");
  }
  return value.trim();
}

/** Each Agent whose config changed takes it now (as the old agents API does). */
async function applyChangedAgentConfigs(req: Request, agentIds: readonly string[]): Promise<void> {
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
  for (const agentId of agentIds) await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
}

/**
 * Connect an account on this App: `{ kind: "shared" | "personal", agentIds?, headers?, label? }`, in a
 * person's own session.
 * - `shared`: an owner or admin only (members_can_connect never opens it); it replaces the App's
 *   default shared account if it has one, unless `add: true` (#61 round 2): then a new, non-default
 *   shared account with no Agents (the App's first is the default either way). `accountId` with
 *   `headers`: replace that shared account's key. `headers` (API-key Apps): the key, checked by a
 *   handshake, never echoed or logged → 201 `{ accountId }` (200 when it replaced one). Otherwise an
 *   OAuth sign-in on the shared account.
 * - `personal` (OAuth only): the person's own, once per App (409 `managed_mcp_account_exists`);
 *   `agentIds` are given it at the callback (the attempt's `result` says what happened; ids not
 *   found are listed there `not_found`).
 * OAuth answers `{ attemptId, authorizationUrl, accountId }`, or with `appCompletion` (the desktop
 * app) `{ attemptId, launchUrl, accountId }`. `label`: typed, else a fixed name.
 */
managedMcpRouter.post("/apps/:appId/accounts", requireMcpAccountModelRoute, requirePersonsOwnSession, personalStartLimiter, async (req, res, next) => {
  try {
    const input = body(req);
    const appId = pathParam(req.params.appId);
    if (input.kind !== "shared" && input.kind !== "personal") {
      throw new ManagedMcpCredentialError("kind must be shared or personal", "managed_mcp_credential_invalid");
    }
    const label = optionalAccountLabel(input.label);
    if (input.kind === "shared") {
      if (input.agentIds !== undefined) {
        throw new ManagedMcpServiceError("A shared account is given to agents after it is connected (PUT /accounts/:accountId/agents); it doesn't take agentIds.", "managed_mcp_connection_request_invalid");
      }
      // #61 round 2: `add: true` adds another shared account; `accountId` replaces that one's key.
      if (input.add !== undefined && typeof input.add !== "boolean") {
        throw new ManagedMcpCredentialError("add must be a boolean", "managed_mcp_credential_invalid");
      }
      const add = input.add === true;
      const replaceAccountId = input.accountId === undefined ? undefined : requiredUuid(input.accountId, "accountId");
      if (replaceAccountId !== undefined && (add || input.headers === undefined)) {
        throw new ManagedMcpServiceError("accountId replaces an API-key shared account's key; sign an OAuth one in again with POST /accounts/:accountId/sign-in.", "managed_mcp_connection_request_invalid");
      }
      if (input.headers !== undefined) {
        const closedCards: string[] = [];
        const connected = await connectSharedHeaderAccount({
          serverId: req.serverId!,
          appId,
          actorUserId: req.userId!,
          headers: optionalHeaders(input.headers) ?? {},
          label,
          add,
          ...(replaceAccountId !== undefined ? { accountId: replaceAccountId } : {}),
        }, closedCards);
        await announceClosedConnectCards(req, closedCards, req.userId!);
        await applyChangedAgentConfigs(req, connected.changedAgentIds);
        res.status(connected.replaced ? 200 : 201).json({ accountId: connected.accountId });
        return;
      }
      const target = await sharedAccountSignInTarget(req.serverId!, appId, req.userId!, add);
      if (target) await applyChangedAgentConfigs(req, target.changedAgentIds);
      await startOAuthSignIn(req, res, {
        appId,
        kind: "shared",
        connection: target ? { connectionId: target.connectionId } : undefined,
        makeDefault: false,
        agentIds: undefined,
        unavailableAgents: "refuse",
        intentOrigin: undefined,
        asAccount: true,
        ...(target?.swapFrom ? { replacesAccount: target.swapFrom } : {}),
      });
      return;
    }
    if (input.headers !== undefined) {
      throw new ManagedMcpServiceError("A member's own account signs in with OAuth.", "managed_mcp_personal_oauth_only");
    }
    const target = await personalAccountStartTarget(req.serverId!, appId, req.userId!);
    await startOAuthSignIn(req, res, {
      appId,
      kind: "personal",
      connection: target ?? { newConnectionName: label },
      makeDefault: false,
      agentIds: input.agentIds,
      unavailableAgents: "skip",
      intentOrigin: undefined,
      asAccount: true,
    });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Sign an account in again: the App's shared account by an owner or admin, a member's own by its
 * owner. Answers as POST /apps/:appId/accounts' OAuth sign-in (desktop: `appCompletion` → `launchUrl`).
 */
managedMcpRouter.post("/accounts/:accountId/sign-in", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const target = await accountSignInTarget(req.serverId!, pathParam(req.params.accountId), req.userId!);
    await applyChangedAgentConfigs(req, target.changedAgentIds);
    await startOAuthSignIn(req, res, {
      appId: target.appId,
      kind: target.kind,
      connection: { connectionId: target.connectionId },
      makeDefault: false,
      agentIds: undefined,
      unavailableAgents: "refuse",
      intentOrigin: undefined,
      asAccount: true,
      ...(target.swapFrom ? { replacesAccount: target.swapFrom } : {}),
    });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * Exactly these Agents use the owner's own account: `{ agentIds }`, its owner only, in their own
 * session under the membership fence → `{ given, notGiven: [{agentId, reason}], removed }`. Ids the
 * owner can't find, or not on this Server, are `not_found`.
 */
managedMcpRouter.put("/accounts/:accountId/agents", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const agentIds = agentIdList(body(req).agentIds, "agentIds");
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, lockedRole) => setMcpAccountAgents(tx, {
      serverId: req.serverId!,
      accountId: pathParam(req.params.accountId),
      actorUserId: req.userId!,
      actorRole: lockedRole,
      agentIds,
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    if (written.notice) await notifyPersonalGrants(written.notice);
    await applyChangedAgentConfigs(req, written.changedAgentIds);
    res.json(written.result);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/**
 * Takes a member's own account off one Agent: its owner, an admin or the Agent's creator (the owner
 * is told when someone else did it); anyone else, or an Agent not on it, 404. → `{ removed }`.
 */
managedMcpRouter.delete("/accounts/:accountId/agents/:agentId", requireMcpAccountModelRoute, requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, lockedRole) => removeMcpAccountAgent(tx, {
      serverId: req.serverId!,
      accountId: pathParam(req.params.accountId),
      agentId: pathParam(req.params.agentId),
      actorUserId: req.userId!,
      actorRole: lockedRole,
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    await notifyPersonalAccountTakenBack(req, written.personal);
    await applyChangedAgentConfigs(req, written.changedAgentIds);
    res.json({ removed: written.removed });
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/** Settings › 我授权的账号: the viewer's own accounts. */
managedMcpRouter.get("/me/accounts", requireMcpAccountModelRoute, requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await listMyMcpAccounts(req.serverId!, req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** Agent profile › Apps: what this Agent uses on each App. 404 for an Agent the viewer can't find. */
managedMcpRouter.get("/agents/:agentId/apps", requireMcpAccountModelRoute, requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await listAgentMcpApps(req.serverId!, pathParam(req.params.agentId), req.userId!));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * A member took their own account back from Agents (PersonalGrantsResult.removed): each Agent's
 * owner is told, unless that is the member (notifyAgentAccessRevoked). After commit.
 */
async function notifyPersonalAccountTakenBack(req: Request, personal: { appId: string; removed: string[]; accountOwnerUserId?: string | null } | null): Promise<void> {
  if (!personal || personal.removed.length === 0) return;
  // Taken back by its owner, or (#wg-apps-ux:#61) by an admin or the Agent's creator: then the
  // owner is told too.
  const accountOwnerUserId = personal.accountOwnerUserId ?? req.userId!;
  await notifyAgentAccessRevoked({
    serverId: req.serverId!,
    appId: personal.appId,
    revokerUserId: req.userId!,
    kind: "account",
    agentIds: personal.removed,
    accountOwnerUserId,
  });
  await notifyPersonalGrantTakenBack({
    serverId: req.serverId!,
    appId: personal.appId,
    agentIds: personal.removed,
    accountOwnerUserId,
    takerUserId: req.userId!,
  });
}

/**
 * Which Agents use this Connection (RFC 087 §6, §7.2): `{ allAgents?: boolean, agentIds: string[] }`.
 * A member's own Connection: its owner, while the Server flag is on (personal grants, by
 * classifyPersonalGrantTarget: an Agent on another member's own account, or someone else's Agent
 * the App is turned off for, is refused and listed in `notGiven`, never moved; `allAgents` refused). A shared one: manageExternalAuth
 * (`allAgents: true` makes it the default; `agentIds` are its pins). A person's own session, under
 * the membership fence. Answers what changed, including the Agents moved from another account.
 */
managedMcpRouter.put("/connections/:connectionId/agents", accountWriteLimiter, async (req, res, next) => {
  try {
    if (refuseUnlessPersonsOwnSession(req, res)) return;
    const input = body(req);
    if (input.allAgents !== undefined && typeof input.allAgents !== "boolean") {
      throw new ManagedMcpCredentialError("allAgents must be a boolean", "managed_mcp_credential_invalid");
    }
    const agentIds = input.agentIds === undefined ? [] : agentIdList(input.agentIds, "agentIds");
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, lockedRole) => setMcpConnectionAgents(tx, {
      serverId: req.serverId!,
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
      actorRole: lockedRole,
      ...(input.allAgents !== undefined ? { allAgents: input.allAgents as boolean } : {}),
      agentIds,
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    if (written.personal?.notice) await notifyPersonalGrants(written.personal.notice);
    await notifyPersonalAccountTakenBack(req, written.personal);
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of written.changedAgentIds) {
      await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    }
    res.json(written.result);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/**
 * The Connect card's "use this account" (RFC 087 §7.1, D6): this Agent uses this Connection, and
 * the Connection keeps its other Agents (setMcpConnectionAgents `add`). No body.
 * A member's own Connection: its owner only, while the Server flag is on, an Agent they can find
 * (personal grant, by classifyPersonalGrantTarget: a refused Agent is in `notGiven`; someone else's
 * agent: its owner and the admins told). A shared one: manageExternalAuth (a pin; the App's default is not touched; `enabled` is
 * left alone). A person's own session, under the membership fence. Closes the card it satisfies.
 * An Agent the caller can't find answers 404 (hideUnfindableAgentsByParam).
 */
managedMcpRouter.put("/connections/:connectionId/agents/:agentId", requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, lockedRole) => setMcpConnectionAgents(tx, {
      serverId: req.serverId!,
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
      actorRole: lockedRole,
      agentIds: [pathParam(req.params.agentId)],
      mode: "add",
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    if (written.personal?.notice) await notifyPersonalGrants(written.personal.notice);
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of written.changedAgentIds) await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    res.json(written.result);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/**
 * Atomic single-agent take-back / unpin (RFC 087 W6 follow-up, #wg-apps-ux:#14): removes only this
 * Agent from this Connection without touching any other Agent or `allAgents`
 * (`setMcpConnectionAgents` `remove`). Idempotent for the account's owner when this Agent is not on
 * it; anyone else gets 404 then, and never the account's other Agents (#wg-apps-ux:#61).
 * A member's own Connection: its owner (including expired/non-ready Connections), an admin, or the
 * Agent's creator (#wg-apps-ux:#61, mayTakeBackPersonalGrant; the owner is told when someone else
 * did it). A shared one: `manageExternalAuth` (unpins back to the server default;
 * `enabled` is untouched). A person's own session, under the membership fence.
 * An Agent the caller can't find answers 404 (hideUnfindableAgentsByParam).
 */
managedMcpRouter.delete("/connections/:connectionId/agents/:agentId", requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, lockedRole) => setMcpConnectionAgents(tx, {
      serverId: req.serverId!,
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
      actorRole: lockedRole,
      agentIds: [pathParam(req.params.agentId)],
      mode: "remove",
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    await notifyPersonalAccountTakenBack(req, written.personal);
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of written.changedAgentIds) await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    res.json(written.result);
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

/* ------------------------------------------------------------------ account requests (#wg-apps-ux:#49 item 4) */

function sendAccountRequestError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof McpAccountRequestError) {
    refuse(res, error.status, { code: error.code, error: error.message });
    return;
  }
  sendFencedManagedMcpError(error, res, next);
}

/**
 * The addressee's own view of a card asking them for their own account (managedMcpAccountRequests.ts):
 * the App, the Agent, whether it is theirs, when the card expires, and their own answer (with the
 * account given). 404 for anyone else, as for a card that doesn't exist.
 */
managedMcpRouter.get("/account-requests/:messageId", requireCapability("viewAgents"), async (req, res, next) => {
  try {
    res.json(await readMcpAccountRequest({ serverId: req.serverId!, messageId: requiredUuid(req.params.messageId, "messageId"), userId: req.userId! }));
  } catch (error) {
    sendAccountRequestError(error, res, next);
  }
});

/**
 * "Use my account" (Tenny, #wg-apps-ux:#49 6e1f52a8): decided now, on the server. `granted` (one
 * tap: the person's own Agent and exactly one ready account of theirs; or the account they
 * confirmed, `connectionId`), `confirm` (someone else's Agent, or several accounts: the Agent's
 * owner and the accounts, then POST again with `connectionId`; someone else's Agent and no account:
 * `accounts: []`, then POST again with `confirmed: true`), or `sign_in` (none ready: the normal
 * personal sign-in with `intent: { agentIds: [agentId], actionCardMessageId }`). The addressee only
 * (anyone else: 404),
 * in their own session, under the membership fence and the account-write rate limit; the grant is
 * the agents API's own write (via `request_card`).
 */
managedMcpRouter.post("/account-requests/:messageId/use", requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const messageId = requiredUuid(req.params.messageId, "messageId");
    const input = body(req);
    const raw = input.connectionId;
    const connectionId = raw === undefined || raw === null ? undefined : requiredUuid(raw, "connectionId");
    if (input.confirmed !== undefined && typeof input.confirmed !== "boolean") {
      throw new ManagedMcpCredentialError("confirmed must be a boolean", "managed_mcp_credential_invalid");
    }
    const closedCards: string[] = [];
    const written = await withActorMembershipFence(req.serverId!, req.userId!, (tx, role) => useMcpAccountRequest(tx, {
      serverId: req.serverId!,
      messageId,
      userId: req.userId!,
      role,
      ...(connectionId ? { connectionId } : {}),
      ...(input.confirmed === true ? { confirmed: true } : {}),
    }, closedCards));
    await announceClosedConnectCards(req, written.ended ? [...closedCards, messageId] : closedCards, req.userId!);
    if (written.grantNotice) await notifyPersonalGrants(written.grantNotice);
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of written.changedAgentIds) await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    res.json(written.result);
  } catch (error) {
    sendAccountRequestError(error, res, next);
  }
});

/**
 * "Not now" (`stopAsking: true`: and don't ask again for this Agent and App; also accepted after a
 * "Not now" while the card lasts). 204. The Agent's owner is told the request wasn't granted,
 * unless they are the person; the channel sees only that the card was answered.
 */
managedMcpRouter.post("/account-requests/:messageId/decline", requirePersonsOwnSession, accountWriteLimiter, async (req, res, next) => {
  try {
    const messageId = requiredUuid(req.params.messageId, "messageId");
    const stopAsking = body(req).stopAsking;
    if (stopAsking !== undefined && typeof stopAsking !== "boolean") {
      throw new ManagedMcpCredentialError("stopAsking must be a boolean", "managed_mcp_credential_invalid");
    }
    const declined = await withActorMembershipFence(req.serverId!, req.userId!, (tx) => declineMcpAccountRequest(tx, {
      serverId: req.serverId!,
      messageId,
      userId: req.userId!,
      stopAsking: stopAsking === true,
    }));
    if (declined.ended) await announceClosedConnectCards(req, [messageId], req.userId!);
    if (declined.answered) {
      await notifyMcpAccountRequestDeclined({ serverId: req.serverId!, appId: declined.mcpServerId, agentId: declined.agentId, personUserId: req.userId! });
    }
    res.status(204).end();
  } catch (error) {
    sendAccountRequestError(error, res, next);
  }
});

/**
 * Deletes a Connection (RFC 087 §6, §7.2): a member's own by its owner or an admin (revoke; the
 * owner is told), a shared one by those who manage integrations. A person's own session. Tokens go
 * first, then the row; its personal grants go with it and those Agents fall back to their shared account.
 */
managedMcpRouter.delete("/connections/:connectionId", async (req, res, next) => {
  try {
    if (refuseUnlessPersonsOwnSession(req, res)) return;
    await deleteMcpConnection({
      serverId: req.serverId!,
      connectionId: pathParam(req.params.connectionId),
      actorUserId: req.userId!,
    });
    res.status(204).end();
  } catch (error) {
    sendFencedManagedMcpError(error, res, next);
  }
});

managedMcpRouter.get("/apps/:appId/default/impact", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const raw = req.query.connectionId;
    res.json(await describeManagedMcpDefaultImpact({
      serverId: req.serverId!,
      mcpServerId: pathParam(req.params.appId),
      connectionId: raw === undefined || raw === "" ? null : requiredUuid(raw, "connectionId"),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** `{connectionId}` becomes the App's server default (`null`: none). Closes the cards it satisfies. */
managedMcpRouter.put("/apps/:appId/default", requireCapability("manageIntegrations"), async (req, res, next) => {
  try {
    const input = body(req);
    if (!("connectionId" in input)) {
      throw new ManagedMcpCredentialError("connectionId is required (null for no default)", "managed_mcp_credential_invalid");
    }
    const connectionId = input.connectionId === null ? null : requiredUuid(input.connectionId, "connectionId");
    const mcpServerId = pathParam(req.params.appId);
    const closedCards: string[] = [];
    const actorRole = await getActorServerRoleInServer(req.serverId!, "user", req.userId!);
    // Audited by setServerDefaultConnection (`mcp_connection.agents_changed`, `allAgents`).
    const result = await getDb().transaction((tx) => setServerDefaultConnection(tx, {
      serverId: req.serverId!,
      mcpServerId,
      connectionId,
      userId: req.userId!,
      actorRole,
      via: "default",
    }, closedCards));
    await announceClosedConnectCards(req, closedCards, req.userId!);
    res.json({ ...result, connections: await listManagedMcpConnections(req.serverId!, mcpServerId) });
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/** Only the user who started the sign-in can read it; anyone else gets the not-found answer. */
managedMcpRouter.get("/oauth/attempts/:attemptId", async (req, res, next) => {
  try {
    res.json(await getManagedMcpOAuthAttemptStatus({
      serverId: req.serverId!,
      userId: req.userId!,
      attemptId: pathParam(req.params.attemptId),
    }));
  } catch (error) {
    sendManagedMcpError(error, res, next);
  }
});

/**
 * The desktop app finishes its sign-in (#proj-desktop:#63; services/managedMcpOAuthAppCompletion.ts):
 * the completion code its loopback received and its PKCE verifier, from the person's own session
 * that started it. Every refusal reads the same (expired, used, another person or session, a wrong
 * code); a wrong verifier also ends the sign-in. Then what the browser callback does after a
 * sign-in: the cards it satisfied closed, the agents it was given told.
 */
managedMcpRouter.post("/oauth/attempts/:attemptId/complete", requirePersonsOwnSession, async (req, res, next) => {
  try {
    if (!await mcpDesktopAppCompletionEnabled(req.serverId!)) throw managedMcpAppCompletionUnavailable();
    const input = body(req);
    const closedCards: string[] = [];
    const completion = await completeManagedMcpOAuthFromApp({
      serverId: req.serverId!,
      userId: req.userId!,
      sessionFamilyId: webSessionFamilyOf(req),
      attemptId: pathParam(req.params.attemptId),
      code: typeof input.code === "string" ? input.code : "",
      codeVerifier: typeof input.codeVerifier === "string" ? input.codeVerifier : "",
    }, closedCards);
    await announceClosedConnectCards(req, closedCards, completion.userId);
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of completion.changedAgentIds) {
      await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    }
    res.json({
      attemptId: completion.attemptId,
      status: "connected",
      connectionId: completion.connectionId,
      ...(completion.notGiven.length > 0 ? { notGiven: completion.notGiven } : {}),
    } satisfies ManagedMcpOAuthAppCompleteResponse);
  } catch (error) {
    if (!(error instanceof ManagedMcpOAuthError || error instanceof ManagedMcpCredentialError || error instanceof ManagedMcpGatewayError)) {
      sendManagedMcpError(error, res, next);
      return;
    }
    // As the callback logs it: the code and the provider's reason, never a code, verifier or token.
    console.warn("mcp.oauth.app_completion_failed", {
      code: error.code,
      detail: managedMcpOAuthFailureDetail(error) ?? error.name,
    });
    sendManagedMcpError(error, res, next);
  }
});

/**
 * The Apps an assignment write turned off (`enabled: false`) that the Agent had before it
 * (mcpAppsAgentHas, read in the write's transaction): its owner is told who did it, unless they did
 * it themselves (notifyAgentAccessRevoked). After commit.
 */
async function notifyAppTurnedOff(req: Request, agentId: string, hadApp: ReadonlySet<string>): Promise<void> {
  for (const appId of hadApp) {
    await notifyAgentAccessRevoked({ serverId: req.serverId!, appId, revokerUserId: req.userId!, kind: "app", agentIds: [agentId] });
  }
}

// Granting, revoking and choosing an MCP App's Connection for one Agent: the agent's creator or
// whoever manages external auth, exactly who may grant or revoke an ordinary App for it
// (`canManageAgentAccess` in routes/integrations.ts). Changing which shared Connection it uses (a pin,
// or back to the default) is the admins' alone (`assertMayChangeBinding`, RFC 087 §6).
managedMcpRouter.put("/agents/:agentId/assignments/:mcpServerId", requirePersonsOwnSession, requireAgentCapabilityOrCreator("manageExternalAuth"), async (req, res, next) => {
  try {
    const input = body(req);
    // Every field is optional and an omitted one is left as it is, so a control that only changes the
    // Connection cannot lift a tool restriction or switch an Agent back on.
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
      throw new ManagedMcpCredentialError("enabled must be a boolean", "managed_mcp_credential_invalid");
    }
    const agentId = pathParam(req.params.agentId);
    const allowedTools = optionalAllowedTools(input.allowedTools);
    const connectionId = optionalConnectionId(input.connectionId);
    const enabled = input.enabled as boolean | undefined;
    let hadApp = new Set<string>();
    // Task #91: re-authorize the assignment write inside the write transaction under a share lock on the caller's
    // membership row (member row first), then the agent row (same predicate as requireAgentCapabilityOrCreator).
    const closedCards: string[] = [];
    const view = await withActorMembershipFence(req.serverId!, req.userId!, async (tx, lockedRole) => {
      const [lockedAgent] = await tx
        .select({ creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.serverId, req.serverId!), isNull(agents.assistantOwnerUserId)))
        .for("share");
      if (!lockedAgent || !userCanActOnAgentResource(lockedRole, req.userId!, lockedAgent, "manageExternalAuth")) {
        throw new FencedAuthorizationDeniedError(lockedAgent ? "forbidden" : "not_found");
      }
      await assertMayChangeBinding(tx, lockedRole, agentId, [{ mcpServerId: pathParam(req.params.mcpServerId), connectionId }]);
      // Item 3 (#wg-apps-ux:#49): an off that takes the App away tells the Agent's owner, after commit.
      if (enabled === false) hadApp = await mcpAppsAgentHas(tx, req.serverId!, agentId, [pathParam(req.params.mcpServerId)]);
      const pinsAsked = connectionId === undefined ? [] : [{ agentId, mcpServerId: pathParam(req.params.mcpServerId) }];
      const pinsBefore = await readSharedPins(tx, req.serverId!, pinsAsked);
      const assigned = await setManagedMcpAssignment({
        serverId: req.serverId!,
        userId: req.userId!,
        agentId,
        mcpServerId: pathParam(req.params.mcpServerId),
        enabled,
        allowedTools,
        connectionId,
      }, { executor: tx, closedCards });
      // RFC 087 §7.4: a pin changed is `mcp_connection.agents_changed` (who added the Connection, too).
      await auditSharedPinChanges(tx, {
        serverId: req.serverId!,
        actorUserId: req.userId!,
        actorRole: lockedRole,
        before: pinsBefore,
        after: await readSharedPins(tx, req.serverId!, pinsAsked),
        via: "assignments",
      });
      await bumpAgentConfigRevision(tx, [agentId]);
      return assigned;
    });
    await announceClosedConnectCards(req, closedCards, req.userId!);
    await notifyAppTurnedOff(req, agentId, hadApp);
    // Reconciler step 11b + #proj-runtime:#80: push to capable daemons, or run
    // the idle-safe server fallback restart on older Computers.
    await (req.app.get("agentOrchestrator") as AgentOrchestrator | undefined)?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    // task #1357 item 1: the revision moved, so a limits status is pending now.
    await (req.app.get("agentOrchestrator") as AgentOrchestrator | undefined)?.notifyModelLimitsChanged?.({ agentIds: [agentId] });
    res.json(view);
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      refuse(res, 403, { code: "managed_mcp_forbidden", error: AGENT_APP_ACCOUNTS_FORBIDDEN });
      return;
    }
    sendManagedMcpError(error, res, next);
  }
});

managedMcpRouter.put("/agents/:agentId/assignments", requirePersonsOwnSession, requireAgentCapabilityOrCreator("manageExternalAuth"), async (req, res, next) => {
  try {
    const agentId = pathParam(req.params.agentId);
    const assignments = requiredAssignmentUpdates(body(req).assignments);
    let hadApp = new Set<string>();
    // Task #91: the bulk write re-authorizes inside its transaction exactly like the single assignment route (member
    // row share lock first, then the agent row). The catalog read-back and the Agent restart run after commit; the
    // restart is a runtime effect that task #93 fences.
    const closedCards: string[] = [];
    await withActorMembershipFence(req.serverId!, req.userId!, async (tx, lockedRole) => {
      const [lockedAgent] = await tx
        .select({ creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.serverId, req.serverId!), isNull(agents.assistantOwnerUserId)))
        .for("share");
      if (!lockedAgent || !userCanActOnAgentResource(lockedRole, req.userId!, lockedAgent, "manageExternalAuth")) {
        throw new FencedAuthorizationDeniedError(lockedAgent ? "forbidden" : "not_found");
      }
      await assertMayChangeBinding(tx, lockedRole, agentId, assignments);
      hadApp = await mcpAppsAgentHas(tx, req.serverId!, agentId, assignments.filter((assignment) => assignment.enabled === false).map((assignment) => assignment.mcpServerId));
      const pinsAsked = assignments
        .filter((assignment) => assignment.connectionId !== undefined)
        .map((assignment) => ({ agentId, mcpServerId: assignment.mcpServerId }));
      const pinsBefore = await readSharedPins(tx, req.serverId!, pinsAsked);
      await writeManagedMcpAssignments({
        serverId: req.serverId!,
        userId: req.userId!,
        agentId,
        assignments,
      }, { executor: tx, closedCards });
      await auditSharedPinChanges(tx, {
        serverId: req.serverId!,
        actorUserId: req.userId!,
        actorRole: lockedRole,
        before: pinsBefore,
        after: await readSharedPins(tx, req.serverId!, pinsAsked),
        via: "assignments",
      });
      await bumpAgentConfigRevision(tx, [agentId]);
    });
    await announceClosedConnectCards(req, closedCards, req.userId!);
    await notifyAppTurnedOff(req, agentId, hadApp);
    const catalog = await listAgentManagedMcpCatalog(req.serverId!, agentId);
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    // Reconciler step 11b + #proj-runtime:#80: push to capable daemons, or run
    // the idle-safe server fallback restart on older Computers (never kills a
    // running foreground turn).
    await agentOrchestrator.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    await agentOrchestrator.notifyModelLimitsChanged?.({ agentIds: [agentId] });
    res.json(catalog);
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      refuse(res, 403, { code: "managed_mcp_forbidden", error: AGENT_APP_ACCOUNTS_FORBIDDEN });
      return;
    }
    sendManagedMcpError(error, res, next);
  }
});

/**
 * A desktop app sign-in's way into the system browser (#proj-desktop:#63): the pending attempt's
 * authorization URL, found by the random launch token the start answered once (never the attempt
 * id). The desktop opens only API-origin URLs, so this keeps its host allowlist intact. The token is
 * a path segment: request spans record the route template, never the value.
 */
managedMcpOAuthCallbackRouter.get("/launch/:launchToken", async (req, res) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const target = await resolveManagedMcpOAuthLaunch(pathParam(req.params.launchToken));
  if (!target) {
    sendManagedMcpOAuthResultPage(res, 404, "failed");
    return;
  }
  res.redirect(302, target);
});

/**
 * A desktop app sign-in's callback (#proj-desktop:#63): no binding cookie to check (it was never
 * set). The provider's code is held for the app, not exchanged (holdManagedMcpOAuthAppCallback), and
 * the browser goes to the loopback URL stored at the start, never one from the request, with the
 * one-time completion code; a provider error (or a sign-in that can no longer be claimed) goes there
 * with a fixed `error` so the app stops waiting at once.
 */
async function handleManagedMcpOAuthAppCallback(
  req: Request,
  res: Response,
  app: { id: string; loopbackUrl: string },
  state: string,
  code: string,
): Promise<void> {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const providerError = typeof req.query.error === "string" ? req.query.error : null;
  if (!code || providerError !== null) {
    await failManagedMcpOAuthAttempt(state);
    res.redirect(302, managedMcpOAuthAppLoopbackRedirect(app.loopbackUrl, app.id, { error: providerError === "access_denied" ? "denied" : "failed" }));
    return;
  }
  const held = await holdManagedMcpOAuthAppCallback({ state, authorizationCode: code });
  res.redirect(302, held
    ? managedMcpOAuthAppLoopbackRedirect(held.loopbackUrl, held.attemptId, { code: held.completionCode })
    : managedMcpOAuthAppLoopbackRedirect(app.loopbackUrl, app.id, { error: "failed" }));
}

managedMcpOAuthCallbackRouter.get("/callback", async (req, res) => {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  // One callback per sign-in: whatever happens next, this browser's binding is spent.
  if (state) res.append("Set-Cookie", clearManagedMcpOAuthBindingCookie(state));
  const appAttempt = await findManagedMcpOAuthAppAttempt(state);
  if (appAttempt) {
    await handleManagedMcpOAuthAppCallback(req, res, appAttempt, state, code);
    return;
  }
  if (!state || !code || typeof req.query.error === "string") {
    await failManagedMcpOAuthAttempt(state);
    sendManagedMcpOAuthResultPage(res, 400, "cancelled");
    return;
  }
  // Only the browser that started the sign-in may finish it. Anyone else who
  // opens the authorization link would otherwise attach their own account to
  // the starter's Connection; the attempt fails and nothing is stored.
  if (!managedMcpOAuthCallbackIsBound(req.headers.cookie, state)) {
    await failManagedMcpOAuthAttempt(state);
    sendManagedMcpOAuthResultPage(res, 400, "failed");
    return;
  }
  try {
    const closedCards: string[] = [];
    const completion = await completeManagedMcpOAuthCallback({ state, authorizationCode: code }, closedCards);
    // The sign-in's starter is who satisfied the cards (the callback carries no session).
    await announceClosedConnectCards(req, closedCards, completion.userId);
    // Agents a personal sign-in was given to take their new config automatically.
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const agentId of completion.changedAgentIds) {
      await orchestrator?.applyAgentConfig(agentId, { fallbackRestartMode: "restart" });
    }
    sendManagedMcpOAuthResultPage(res, 200, "connected", completion.attemptId);
  } catch (error) {
    // The page stays generic; the Connection's status line and this log carry the provider's reason.
    console.warn("mcp.oauth.callback_failed", {
      code: (error as { code?: unknown } | null)?.code ?? null,
      detail: managedMcpOAuthFailureDetail(error) ?? (error instanceof Error ? error.name : "unknown"),
    });
    sendManagedMcpOAuthResultPage(res, 400, "failed");
  }
});

managedMcpOAuthCallbackRouter.get("/client-metadata", (_req, res) => {
  const clientId = new URL("/api/mcp/oauth/client-metadata", managedMcpServerOrigin()).toString();
  res.set("Cache-Control", "no-store");
  res.json({
    client_id: clientId,
    client_name: "Raft Managed MCP",
    redirect_uris: [new URL("/api/mcp/oauth/callback", managedMcpServerOrigin()).toString()],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});
