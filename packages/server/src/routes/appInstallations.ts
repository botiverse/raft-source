import { Router, type Request, type Response, type Router as RouterType } from "express";
import { refuse } from "../lib/refusal";
import type { Server as SocketServer } from "socket.io";
import { getDb, type DatabaseTransaction } from "../db/index";
import {
  APP_INSTALLATION_TOKEN_AUDIENCE,
  APP_INSTALLATION_TOKEN_PREFIX,
  verifyAppInstallationCredential,
  type VerifiedAppInstallationCredential,
} from "../services/appInstallationCredentialService";
import {
  AppOutboundProjectionError,
  getAppAgentLivenessStatus,
  getAppAgentProjection,
  getAppServerProjection,
  getAppHumanMemberRole,
  canAppHumanManageAgent,
  AppServerAdminListError,
  listAppServerAdmins,
  listAppAgentDirectory,
  listAppComputerProjections,
  listAppPublicChannelProjections,
  withAppAgentActivity,
  type AppAgentActivityReader,
} from "../services/appOutboundProjectionService";
import { AGENT_REMINDERS_DM_PEER, AGENT_REMINDERS_DM_TARGET } from "../services/agentPrivateSurfaces";
import {
  AppAgentReminderMessageError,
  deliverAppAgentReminderMessage,
  writeAppAgentReminderMessage,
  type AppAgentReminderWriteResult,
} from "../services/appAgentReminderMessageService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { agentIdHashAttrs } from "../tracing/traceIdentity";
import { withTraceChildSpan } from "../tracing/semanticTrace";
import { encodePixelAvatarKey } from "../services/pixelAvatarService";
import { sendJsonServerError } from "./errorResponse";
import { admitAppInstallationWrite, appInstallationWriteRefusal } from "../services/appInstallationWriteBudget";
import { setRequestTraceRateLimiter } from "../middleware/requestObservability";

export const appInstallationRouter: RouterType = Router();

// RFC 079 §5.8 (D1): an App may cache a person's role for at most 60 seconds
// so revocation lands within 60 seconds end to end. Error responses stay
// `private, no-store`.
const MEMBER_ROLE_CACHE_CONTROL = "private, max-age=60";

export const APP_INSTALLATION_READ_PATTERNS: readonly RegExp[] = [
  /^\/server$/i,
  /^\/members$/i,
  /^\/members\/[^/]+\/role$/i,
  /^\/members\/[^/]+\/agents\/[^/]+\/manage$/i,
  /^\/agents$/i,
  /^\/agents\/[^/]+$/i,
  /^\/agents\/[^/]+\/status$/i,
  /^\/channels$/i,
  /^\/computers$/i,
];

/**
 * Whether a request under `/api/app-installation` targets one of the read-only
 * projection endpoints covered by the per-installation read limiter (A3,
 * #proj-stamp:#130). Writes (e.g. `POST /agent-reminder-messages`) and unknown
 * paths (404s, including multiple trailing slashes `//`) stay on the per-IP
 * auth limiter; a write also spends its installation's write budget once its
 * credential is verified (appInstallationWriteBudget.ts). Patterns are case-insensitive to match Express's default router.
 */
export function isAppInstallationReadRateLimitedRoute(req: Pick<Request, "method" | "path">): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const path = req.path.length > 1 ? req.path.replace(/\/$/, "") : req.path;
  return APP_INSTALLATION_READ_PATTERNS.some((pattern) => pattern.test(path));
}

/**
 * Whether the request carries a syntactically present installation Bearer
 * token (`Bearer raft_installation_<non-empty>`). Missing or non-installation
 * headers stay on the per-IP auth limiter.
 */
export function hasAppInstallationBearerToken(req: Pick<Request, "headers">): boolean {
  const authorization = req.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) return false;
  const token = authorization.slice("Bearer ".length);
  return token.startsWith(APP_INSTALLATION_TOKEN_PREFIX) && token.length > APP_INSTALLATION_TOKEN_PREFIX.length;
}

export type AppInstallationRateLimitDecision =
  | { allowed: true }
  | { allowed: false; sendResponse: () => void };

export type AppInstallationRateLimitCheck = (installationId: string) => Promise<AppInstallationRateLimitDecision>;

const APP_INSTALLATION_READ_RATE_LIMIT_CHECK_LOCAL = "appInstallationReadRateLimitCheck";

export function setAppInstallationReadRateLimitCheck(res: Response, check: AppInstallationRateLimitCheck): void {
  res.locals[APP_INSTALLATION_READ_RATE_LIMIT_CHECK_LOCAL] = check;
}

async function consumeAppInstallationReadRateLimit(
  res: Response,
  installationId: string,
): Promise<AppInstallationRateLimitDecision> {
  const check = res.locals[APP_INSTALLATION_READ_RATE_LIMIT_CHECK_LOCAL] as AppInstallationRateLimitCheck | undefined;
  if (!check) return { allowed: true };
  return check(installationId);
}

type InstallationProjection<T> = {
  credential: VerifiedAppInstallationCredential;
  projection: T;
};

async function readInstallationProjection<T>(
  req: Request,
  res: Response,
  read: (credential: VerifiedAppInstallationCredential, tx: DatabaseTransaction) => Promise<T>,
): Promise<InstallationProjection<T> | null> {
  res.setHeader("Cache-Control", "private, no-store");
  const authorization = req.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    refuse(res, 401, { code: "installation_credential_missing", error: "Installation bearer token is required" });
    return null;
  }

  const result = await getDb().transaction(async (tx) => {
    const credential = await verifyAppInstallationCredential(
      authorization.slice("Bearer ".length),
      APP_INSTALLATION_TOKEN_AUDIENCE,
      tx,
    );
    if (!credential) return { kind: "unauthorized" as const };
    const limitDecision = await consumeAppInstallationReadRateLimit(res, credential.installationId);
    if (!limitDecision.allowed) {
      return { kind: "rate_limited" as const, sendResponse: limitDecision.sendResponse };
    }
    return { kind: "ok" as const, credential, projection: await read(credential, tx) };
  }, {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
  if (result.kind === "rate_limited") {
    result.sendResponse();
    return null;
  }
  if (result.kind === "unauthorized") {
    refuse(res, 401, { code: "installation_credential_invalid", error: "Invalid, expired, or stale installation credential" });
    return null;
  }
  return { credential: result.credential, projection: result.projection };
}

function handleProjectionError(req: Request, error: unknown, res: Response, operation: string) {
  if (res.headersSent) return;
  if (error instanceof AppOutboundProjectionError) {
    refuse(res, 403, { code: "forbidden", error: error.message });
    return;
  }
  sendJsonServerError(req, res, {
    error: `Failed to ${operation.toLowerCase()}`,
    logPrefix: `${operation} error:`,
    err: error,
  });
}

appInstallationRouter.get("/server", async (req, res) => {
  try {
    const result = await readInstallationProjection(req, res, getAppServerProjection);
    if (!result) return;
    if (!result.projection) {
      refuse(res, 404, { code: "server_not_found", error: "Server not found" });
      return;
    }
    res.json({ installation_id: result.credential.installationId, server: result.projection });
  } catch (error) {
    handleProjectionError(req, error, res, "Read installation server projection");
  }
});

// App's installation names the only Server; sub cannot widen that scope.
// All user-level misses have the same response; app credential errors keep the
// existing 401/403 contract. Successful reads carry `private, max-age=60`
// (RFC 079 §5.8); error responses keep `private, no-store`.
appInstallationRouter.get("/members/:sub/role", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, (credential, tx) =>
      getAppHumanMemberRole(credential, req.params.sub, tx));
    if (!result) return;
    res.setHeader("Cache-Control", MEMBER_ROLE_CACHE_CONTROL);
    res.json({ role: result.projection?.role ?? null });
  } catch (error) {
    handleProjectionError(req, error, res, "Read installation member role");
  }
});

// Who holds owner or admin on the installation's Server (#proj-apps:#137,
// Tenny 5b15d531): `?role=owner,admin` (owner, admin, or both; anything else
// is 400 invalid_role), people only, signed in to the App or not: `role` and
// `sub` for who signed in, `member_ref` for the rest (Tenny 51edd2d5). Needs
// the installer-approved `server_admins` group (403
// server_admins_not_granted until an admin of this Server approves it). For
// routing a request only: when someone approves, the App checks that
// person's role then with GET /members/:sub/role. Rate-limited per
// installation as every read here; a success is `private, max-age=60` like
// the per-person read, a refusal `private, no-store`.
appInstallationRouter.get("/members", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, (credential, tx) =>
      listAppServerAdmins(credential, req.query.role, tx));
    if (!result) return;
    res.setHeader("Cache-Control", MEMBER_ROLE_CACHE_CONTROL);
    res.json({ installation_id: result.credential.installationId, members: result.projection });
  } catch (error) {
    if (error instanceof AppServerAdminListError && !res.headersSent) {
      refuse(res, error.status, { code: error.code, error: error.message });
      return;
    }
    handleProjectionError(req, error, res, "List installation server owners and admins");
  }
});

appInstallationRouter.get("/members/:sub/agents/:agentId/manage", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, (credential, tx) =>
      canAppHumanManageAgent(credential, req.params.sub, req.params.agentId, tx));
    if (!result) return;
    res.json({ allowed: result.projection });
  } catch (error) {
    handleProjectionError(req, error, res, "Check installation Agent management");
  }
});

/** A directory entry as the App sees it: `avatar_url` an absolute URL or null. */
function renderAppAgentProjection<T extends { avatar_url: string | null }>(req: Request, agent: T): T {
  const origin = process.env.SERVER_URL?.trim() || `${req.protocol}://${req.get("host")}`;
  const pixelKey = agent.avatar_url ? encodePixelAvatarKey(agent.avatar_url) : null;
  const avatarPath = pixelKey ? `/api/avatars/pixel/${pixelKey}.svg` : agent.avatar_url;
  let avatarUrl: string | null = null;
  if (avatarPath && (/^https?:\/\//i.test(avatarPath) || avatarPath.startsWith("/"))) {
    try { avatarUrl = new URL(avatarPath, origin).toString(); }
    catch { /* An invalid stored avatar must not break the directory read. */ }
  }
  return { ...agent, avatar_url: avatarUrl };
}

/**
 * Where `activity` is read from (#proj-runtime:#129): this replica's
 * orchestrator, or none (every active agent then reads `unknown`).
 */
function appAgentActivityReader(req: Request): AppAgentActivityReader | null {
  return (req.app.get("agentOrchestrator") ?? null) as AgentOrchestrator | null;
}

// The directory, each entry with a best-effort live `activity` (#proj-runtime:#129):
// a point-in-time read, so every response is `private, no-store`.
appInstallationRouter.get("/agents", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, listAppAgentDirectory);
    if (!result) return;
    const entries = await withAppAgentActivity(result.projection.agents, appAgentActivityReader(req));
    res.json({
      installation_id: result.credential.installationId,
      // Which agents this installation reaches: `all`, or `selected` ones only (#proj-apps:#102).
      agent_access: result.projection.agent_access,
      agents: entries.map((agent) => renderAppAgentProjection(req, agent)),
    });
  } catch (error) {
    handleProjectionError(req, error, res, "List installation agent projections");
  }
});

// One directory Agent with its live Server role (#proj-stamp:#150, Tenny
// 0b8ddb41): a point-in-time authority read, so every response is
// `private, no-store`. Every miss (malformed or unknown id, foreign Server,
// unlisted Agent, an ordinary Agent that has left the Server) is the same 404.
appInstallationRouter.get("/agents/:agentId", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, (credential, tx) =>
      getAppAgentProjection(credential, req.params.agentId, tx));
    if (!result) return;
    if (!result.projection) {
      refuse(res, 404, { code: "AGENT_NOT_FOUND", error: "This Agent isn't in this installation's Agent directory on its Server." });
      return;
    }
    const [entry] = await withAppAgentActivity([result.projection], appAgentActivityReader(req));
    res.json({ installation_id: result.credential.installationId, agent: renderAppAgentProjection(req, entry!) });
  } catch (error) {
    handleProjectionError(req, error, res, "Read installation agent projection");
  }
});

// Witnessed liveness of one Agent on this installation's Server (#proj-stamp:#133).
// Covers personal assistants that have signed in to this App without exposing
// unlisted assistants: every miss returns the same `200 {"active":false}` with
// `Cache-Control: private, no-store`.
appInstallationRouter.get("/agents/:agentId/status", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const result = await readInstallationProjection(req, res, (credential, tx) =>
      getAppAgentLivenessStatus(credential, req.params.agentId, tx));
    if (!result) return;
    res.json({ active: result.projection.active });
  } catch (error) {
    handleProjectionError(req, error, res, "Read installation agent liveness status");
  }
});

appInstallationRouter.get("/channels", async (req, res) => {
  try {
    const result = await readInstallationProjection(req, res, listAppPublicChannelProjections);
    if (!result) return;
    res.json({ installation_id: result.credential.installationId, channels: result.projection });
  } catch (error) {
    handleProjectionError(req, error, res, "List installation channel projections");
  }
});

appInstallationRouter.get("/computers", async (req, res) => {
  try {
    const result = await readInstallationProjection(req, res, listAppComputerProjections);
    if (!result) return;
    res.json({ installation_id: result.credential.installationId, computers: result.projection });
  } catch (error) {
    handleProjectionError(req, error, res, "List installation computer projections");
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAgentReminderMessageBody(body: unknown): { agentId: string; idempotencyKey: string; text: string } | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be a JSON object";
  const { agentId, idempotencyKey, text } = body as Record<string, unknown>;
  if (typeof agentId !== "string" || !UUID_RE.test(agentId)) return "agentId must be an Agent ID";
  if (typeof idempotencyKey !== "string" || idempotencyKey.length < 1 || idempotencyKey.length > 200) {
    return "idempotencyKey must be a string of 1 to 200 characters";
  }
  if (typeof text !== "string" || text.trim().length < 1 || text.length > 8000) {
    return "text must be a non-empty string of at most 8000 characters";
  }
  return { agentId, idempotencyKey, text };
}

// Official apps only: write one reminder into an Agent's private
// `dm:@reminders` conversation. Idempotent per (app, agent, idempotencyKey).
appInstallationRouter.post("/agent-reminder-messages", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const traceAttrs: Record<string, string> = { outcome: "rejected" };
  try {
    await withTraceChildSpan("server.app_agent_message", { surface: "server", kind: "internal" }, async () => {
      const authorization = req.headers.authorization;
      const credential = authorization?.startsWith("Bearer ")
        ? await verifyAppInstallationCredential(authorization.slice("Bearer ".length), APP_INSTALLATION_TOKEN_AUDIENCE)
        : null;
      if (!credential) {
        refuse(res, 401, { code: "installation_credential_invalid", error: "Invalid, expired, or stale installation credential" });
        return;
      }
      traceAttrs.client_id = credential.clientId;
      const budget = await admitAppInstallationWrite("agentReminderMessages", credential.installationId);
      if (!budget.admitted) {
        traceAttrs.outcome = "rate_limited";
        setRequestTraceRateLimiter(res, "app_installation_write_agentReminderMessages");
        refuse(res, 429, appInstallationWriteRefusal(budget));
        return;
      }
      const body = parseAgentReminderMessageBody(req.body);
      if (typeof body === "string") {
        refuse(res, 400, { code: "invalid_request", error: body });
        return;
      }
      Object.assign(traceAttrs, agentIdHashAttrs(body.agentId));
      let result: AppAgentReminderWriteResult;
      try {
        result = await writeAppAgentReminderMessage({ credential, ...body });
      } catch (error) {
        if (error instanceof AppAgentReminderMessageError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        throw error;
      }
      traceAttrs.outcome = result.created ? "created" : "replayed";
      traceAttrs.delivery = await deliverAppAgentReminderMessage({
        io: (req.app.get("io") ?? null) as SocketServer | null,
        orchestrator: (req.app.get("agentOrchestrator") ?? null) as AgentOrchestrator | null,
        result,
      });
      res.json({
        messageId: result.messageId,
        created: result.created,
        surface: { channelType: "dm", channelName: AGENT_REMINDERS_DM_PEER, target: AGENT_REMINDERS_DM_TARGET },
      });
    }, { onSuccess: () => traceAttrs, onError: () => traceAttrs });
  } catch (error) {
    sendJsonServerError(req, res, {
      error: "Failed to write agent reminder message",
      logPrefix: "Write agent reminder message error:",
      err: error,
    });
  }
});
