/**
 * Device-code login grant — task #30 PR-A2 (RFC v0.8 contract v3 §3/§5/§9).
 *
 * `POST /api/auth/device/authorize` — unauthenticated public, env/feature
 *     gated. Issues device_code + user_code, and records who asked (the
 *     visitor's IP and location when trusted, the user agent).
 * `POST /api/auth/device/describe`  — USER-authenticated. What the approval
 *     page shows about a typed code before anyone approves it: the client
 *     name it gave, when and where it was started; and the approval ticket.
 * `POST /api/auth/device/approve`   — USER-authenticated. Binds the
 *     approving user identity. Approving needs describe's approval ticket,
 *     so a page that approves a code straight from its link (any web bundle
 *     from before describe, still served from a service worker's cache) is
 *     refused and told to reload. An approval mails the person a one-time
 *     revoke link.
 * `POST /api/auth/device/revoke`    — unauthenticated, the revoke link's
 *     token. Mounted on its own (app.ts), outside the kill switch, so a link
 *     already mailed keeps working. A `dvcr_*` token is a Computer's revoke
 *     link instead (computerKeyRevocation.ts): it revokes that Computer only.
 * `POST /api/auth/device/token`     — unauthenticated public poll. On a
 *     legitimately approved + unconsumed grant, single-consumes it and
 *     issues a device session (accessToken + refreshToken), only while the
 *     web sign-in that approved it is live.
 *
 * OUT of the `routeAuthPolicy` registry BY DESIGN (contract v3 §3): these
 * are `/api/*` pre-credential surfaces, not claimed `/internal/*` principal
 * surfaces. Documented intentional — not an auth-policy omission. Mirrors
 * the `/api/agent/login` bootstrap-token surface 1:1 (public + gated +
 * stable fail-closed codes + zero existence enumeration); the shared grant
 * lifecycle lives in deviceAuthService (same pepper, no parallel auth path).
 *
 * Without `grant`, this login does NOT mint `sk_computer_*` / `sk_agent_*`
 * (contract §5): it establishes a device session; `raft-computer attach` /
 * external-agent bootstrap later consume that identity under their own
 * principal contract (the legacy path). Authorize refuses it (426
 * `device_login_upgrade_required`) unless the rollout switch is off
 * (services/deviceLoginGrantRequired.ts); every grantless authorize is
 * counted on the span either way.
 *
 * With `grant` (device-auth design v2, deviceLoginGrantService) it is a
 * one-time grant instead: describe lists what the person may pick, approve
 * requires the explicit pick, and token returns an attach token
 * (computer_attach), a migrate token (computer_migrate) or the `sk_agent_*`
 * itself (agent_key), once, and no session.
 *
 * With `loopback` too (RFC 8252, loopbackRedirect.ts) the same request
 * completes without a code to type: authorize returns `requestId` and
 * `approvalUrl` (`/login/device?request=<requestId>`) and no device or user
 * code; describe and approve take `requestId` instead of `userCode`; approve
 * answers `redirectUrl` (the client's 127.0.0.1 return URI with a one-time
 * `code`, or `error=access_denied`); and token takes `{requestId, code,
 * codeVerifier}` instead of polling. Everything else (step-up, approval
 * ticket, the pick, the grant, its notice) is the device code's.
 */
import { Router, type Request, type Response, type Router as RouterType } from "express";
import {
  createDeviceAuthorization,
  createLoopbackDeviceAuthorization,
  parseLoginFallbackReason,
  describeDeviceAuthorization,
  approveDeviceAuthorization,
  consumeDeviceAuthorization,
  type ApproveDeviceAuthorizationResult,
  consumeLoopbackDeviceAuthorization,
  parseDeviceLoopbackRequest,
  type DeviceAuthorizationLocator,
  type DeviceLoopbackRequest,
  isDeviceAuthSurfaceEnabled,
  recordDeviceLoginSession,
  revokeDeviceLoginByLink,
  revokeDeviceLoginSession,
  sanitizeClientName,
  sendDeviceLoginNotice,
} from "../services/deviceAuthService";
import {
  issueAttachToken,
  mintGrantAgentKey,
  oneTimeGrantOf,
  parseDeviceLoginGrantRequest,
  sendDeviceGrantNotice,
  type DeviceLoginGrantRequest,
} from "../services/deviceLoginGrantService";
import { listAttachableServers, listKeyableAgents } from "../services/deviceLoginGrantChoices";
import {
  GRANTLESS_ALLOWED_TRACE_EVENT,
  GRANTLESS_REFUSAL,
  GRANTLESS_REFUSAL_STATUS,
  GRANTLESS_REFUSED_TRACE_EVENT,
  grantlessAuthorizeTraceAttrs,
  isGrantlessDeviceLoginRefused,
} from "../services/deviceLoginGrantRequired";
import { looksLikeComputerRevokeToken, revokeComputerByLink } from "../services/computerKeyRevocation";
import { noticeOwnersOfDetachedComputer } from "../services/computerDetachedNotices";
import { describeHandoverGrant, handoverBindable } from "../services/computerHandoverService";
import { linkComputerPairing, type ComputerPairingLinkOutcome } from "../services/computerPairingService";
import { recordComputerConnectRequested, recordComputerConnectRequestViewed, recordComputerConnectResolved } from "../services/computerConnectProgressEvents";
import type { Server as SocketServer } from "socket.io";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { addTraceEvent } from "../tracing/semanticTrace";
import { issueAccessTokenForSessionWithTtl, respondInvalidOrExpiredToken, requireAuth } from "../middleware/auth";
import { attachAuthTraceIdentity } from "../middleware/requestObservability";
import { getConfiguredAppUrl } from "../config/appUrl";
import { trustedViewerIp } from "../lib/clientIpForRateLimit";
import { visitorOrigin } from "../lib/visitorOrigin";
import { recordAuthSessionIssuedTrace } from "./authRefreshTrace";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";
import { refuseUnverifiedApprover } from "./secondFactor";

export const deviceAuthRouter: RouterType = Router();
const DEVICE_LOGIN_PATH = "/login/device";

function appUrl(): string | null {
  return getConfiguredAppUrl();
}

// The approval page's fixed address. There is no `verificationUriComplete`
// with the code in it: a link that carries the code lets someone send a
// person a login of theirs to approve in one click. The person types the code
// their own terminal shows. Clients older than this fall back to
// `verificationUri` plus the code (CLI and raft-computer both do).
function buildVerificationUri(): { verificationUri: string } | null {
  const base = appUrl();
  if (!base) return null;
  return { verificationUri: `${base}${DEVICE_LOGIN_PATH}` };
}

/**
 * Tells the pairing's owner (their own realtime connections only) that its
 * window has a request to show, or that the pairing was voided by a second
 * one. Carries the pairing's row id, never the raw id.
 */
function emitComputerPairingOutcome(io: SocketServer | undefined, outcome: ComputerPairingLinkOutcome): void {
  if (!io || outcome.outcome === "ignored") return;
  if (outcome.outcome === "linked") {
    io.to(`user:${outcome.userId}`).emit("computer_pairing:requested", { pairingRef: outcome.pairingRef });
  } else {
    io.to(`user:${outcome.userId}`).emit("computer_pairing:voided", { pairingRef: outcome.pairingRef, reason: "conflict" });
  }
}

/** 404 for every device-login route while the surface is off; Raft Computer and the CLI read the 404 and the code. */
const DEVICE_LOGIN_DISABLED_REFUSAL = { code: "device_login_disabled", error: "Device login is not enabled" } as const;
/** 401 on the person's describe/approve routes when requireAuth left no user (fail closed). */
const DEVICE_AUTH_REQUIRED_REFUSAL = { code: "auth_required", error: "Authentication required" } as const;

export function surfaceDisabled(res: import("express").Response): boolean {
  if (isDeviceAuthSurfaceEnabled()) return false;
  // Defense-in-depth: even though app.ts mounts this behind the same gate,
  // re-check so a misconfigured mount cannot expose the surface.
  refuse(res, 404, DEVICE_LOGIN_DISABLED_REFUSAL);
  return true;
}

// --- authorize: unauthenticated public ---
deviceAuthRouter.post("/authorize", async (req, res) => {
  if (surfaceDisabled(res)) return;
  try {
    const body = (req.body ?? {}) as { clientName?: unknown; grant?: unknown; loopback?: unknown; pairingId?: unknown; serverSlug?: unknown; loginFallbackReason?: unknown };
    let grantRequest: DeviceLoginGrantRequest | null = null;
    if (body.grant !== undefined && body.grant !== null) {
      const parsed = parseDeviceLoginGrantRequest(body.grant);
      if (!parsed.ok) {
        refuse(res, 400, { code: parsed.code, error: parsed.error });
        return;
      }
      // A grant for `raft-computer handover accept` (#599 PR B) names the
      // Computer's open handover, as its key read it: refused unless it is one.
      if (parsed.grant.handover && !await handoverBindable(parsed.grant.handover)) {
        refuse(res, 400, { code: "grant_invalid", error: "grant.handoverId does not name a pending handover of that Computer" });
        return;
      }
      grantRequest = parsed.grant;
    }
    let clientName: string | null = null;
    if (body.clientName !== undefined && body.clientName !== null) {
      if (typeof body.clientName !== "string" || body.clientName.length > 200) {
        refuse(res, 400, { code: "client_name_invalid", error: "clientName must be a string up to 200 chars" });
        return;
      }
      clientName = body.clientName;
    }
    let loopback: DeviceLoopbackRequest | null = null;
    if (body.loopback !== undefined && body.loopback !== null) {
      const parsed = parseDeviceLoopbackRequest(body.loopback);
      if (!parsed.ok) {
        refuse(res, 400, { code: parsed.code, error: parsed.error });
        return;
      }
      // Loopback completes a one-time grant (what raft-computer asks for), never a device session.
      if (!grantRequest) {
        refuse(res, 400, { code: "loopback_grant_required", error: "A loopback login completes a one-time grant only. Send a grant with it, or start a device-code login." });
        return;
      }
      loopback = parsed.loopback;
    }
    if (!grantRequest) {
      // A grantless login ends in a full user session; current clients all ask for a grant.
      const refused = await isGrantlessDeviceLoginRefused();
      addTraceEvent(refused ? GRANTLESS_REFUSED_TRACE_EVENT : GRANTLESS_ALLOWED_TRACE_EVENT, grantlessAuthorizeTraceAttrs(req, clientName));
      if (refused) {
        refuse(res, GRANTLESS_REFUSAL_STATUS, GRANTLESS_REFUSAL);
        return;
      }
    }
    const verification = buildVerificationUri();
    if (!verification) {
      res.status(503).json({
        error: "Device login URL is not configured",
        code: "DEVICE_LOGIN_URL_UNAVAILABLE",
      });
      return;
    }
    const origin = visitorOrigin(req);
    if (loopback) {
      const created = await createLoopbackDeviceAuthorization({
        clientName,
        requester: origin,
        requesterUserAgent: req.get("user-agent") ?? null,
        ...(grantRequest ? { grant: grantRequest } : {}),
        loopback,
      });
      if (grantRequest?.kind === "computer_attach") recordComputerConnectRequested(req.app, sanitizeClientName(clientName));
      res.status(201).json({
        requestId: created.requestId,
        // The approval page for this request; the client opens it in the browser on its own machine.
        approvalUrl: `${verification.verificationUri}?request=${encodeURIComponent(created.requestId)}`,
        expiresIn: created.expiresInSeconds,
      });
      return;
    }
    const grant = await createDeviceAuthorization({
      clientName,
      requester: origin,
      requesterUserAgent: req.get("user-agent") ?? null,
      // Audit only: a malformed value is stored as null, never refused.
      loginFallbackReason: parseLoginFallbackReason(body.loginFallbackReason),
      ...(grantRequest ? { grant: grantRequest } : {}),
    });
    if (grant.grant?.kind === "computer_attach") recordComputerConnectRequested(req.app, sanitizeClientName(clientName));
    // A Computer started from an Add Computer window's command
    // (computerPairingService.ts): link this request to that window. Never
    // fails the request; older Computers never send it.
    const pairing = body.pairingId === undefined || body.pairingId === null
      ? null
      : await linkComputerPairing({
          rawPairingId: body.pairingId,
          serverSlug: body.serverSlug,
          authorizationId: grant.authorizationId,
          grantKind: grant.grant?.kind ?? null,
          grantId: grant.grant?.id ?? null,
        });
    if (pairing) emitComputerPairingOutcome(req.app.get("io") as SocketServer | undefined, pairing);
    res.status(201).json({
      ...(pairing ? { paired: pairing.outcome === "linked" } : {}),
      deviceCode: grant.deviceCode,
      userCode: grant.userCode,
      // Human approval happens on the web origin, not the API/server origin.
      ...verification,
      expiresIn: grant.expiresInSeconds,
      interval: grant.pollIntervalSeconds,
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to start device authorization",
      logPrefix: "api.auth.device.authorize error:",
      err,
    });
  }
});

function userCodeFailureStatus(error: "user_code_invalid" | "request_invalid" | "already_resolved" | "expired"): number {
  return error === "expired" ? 410 : error === "already_resolved" ? 409 : 404;
}

/** The approval page's sentence. The two 404s differ only by what the caller sent (a typed code or a link's id), never by whether the login exists. */
function userCodeFailureSentence(error: "user_code_invalid" | "request_invalid" | "already_resolved" | "expired"): string {
  if (error === "expired") return "This login code has expired. Start the login again where you began it.";
  if (error === "already_resolved") return "This login was already approved or denied. Start the login again if you still need it.";
  if (error === "request_invalid") return "This approval link isn't valid. Start the login again where you began it.";
  return "No login matches this code. Check the code shown where you started the login, and type it again.";
}

/** What the polling device reads (`code` is the RFC 8628 word; this is for the person watching it). */
function tokenFailureSentence(error: string): string {
  switch (error) {
    case "authorization_pending": return "This login hasn't been approved yet. Approve it in the browser; the device keeps checking.";
    case "expired_token": return "This login code has expired. Start the login again.";
    case "access_denied": return "This login was denied or revoked, or the account that approved it signed out. Start the login again.";
    case "device_code_consumed": return "This login code was already used.";
    case "pkce_mismatch": return "This login's answer doesn't match the device that started it. Start the login again on this device.";
    default: return "This login code isn't valid. Start the login again.";
  }
}

/**
 * describe and approve name the request by exactly one of `userCode` (the code
 * the person typed) or `requestId` (the loopback approval link's id). Without
 * `requestId` the answers are the device code's, as before.
 */
function requestLocator(res: Response, body: { userCode?: unknown; requestId?: unknown }): DeviceAuthorizationLocator | null {
  if (body.requestId !== undefined) {
    if (body.userCode !== undefined) {
      refuse(res, 400, { code: "user_code_or_request_id", error: "Name the login by userCode or by requestId, not both." });
      return null;
    }
    if (typeof body.requestId !== "string" || body.requestId.length === 0) {
      refuse(res, 400, { code: "request_id_required", error: "The requestId is missing. Open the approval link again." });
      return null;
    }
    return { requestId: body.requestId };
  }
  if (typeof body.userCode !== "string" || body.userCode.trim().length === 0) {
    refuse(res, 400, { code: "user_code_required", error: "userCode is required" });
    return null;
  }
  return { userCode: body.userCode };
}

// --- describe: USER-authenticated, read only ---
deviceAuthRouter.post("/describe", requireAuth, async (req, res) => {
  if (surfaceDisabled(res)) return;
  try {
    const body = (req.body ?? {}) as { userCode?: unknown; requestId?: unknown };
    const locator = requestLocator(res, body);
    if (!locator) return;
    const userId = req.userId;
    if (!userId) {
      refuse(res, 401, DEVICE_AUTH_REQUIRED_REFUSAL);
      return;
    }
    const result = await describeDeviceAuthorization({ ...locator, userId });
    if (!result.ok) {
      res.status(userCodeFailureStatus(result.error)).json({ error: userCodeFailureSentence(result.error), code: result.error });
      return;
    }
    // A one-time grant: what it asks for and what this person may pick. The
    // page must have the person pick one, even when there is only one.
    const grant = result.grant
      ? {
          kind: result.grant.kind,
          machineName: result.grant.machineName,
          hostname: result.grant.hostname,
          os: result.grant.os,
          ...(result.grant.kind === "computer_migrate" && result.grant.handoverBound
            // Bound to a handover (#599 PR B): no pick; the page names the
            // Computer and its server, only to the handover's designee (null
            // otherwise, or once its handover is gone: nothing to approve).
            ? { handover: result.grant.handoverId ? await describeHandoverGrant(result.grant.handoverId, userId) : null }
            : result.grant.kind === "computer_attach" || result.grant.kind === "computer_migrate"
            ? { servers: await listAttachableServers(userId) }
            : result.grant.kind === "agent_key"
              ? { requestedAgentId: result.grant.requestedAgentId, agents: await listKeyableAgents(userId) }
              : {}),
        }
      : null;
    if (result.grant?.kind === "computer_attach") {
      recordComputerConnectRequestViewed(req.app, {
        grantId: result.grant.id,
        userId,
        clientName: result.clientName,
        requestedAt: result.requestedAt,
      });
    }
    res.status(200).json({
      // Loopback: the approval link's id and mode, in place of a typed code.
      ...(result.mode === "loopback" ? { mode: result.mode, requestId: result.requestId } : { userCode: result.userCode }),
      clientName: result.clientName,
      requestedAt: result.requestedAt.toISOString(),
      requester: result.requester,
      approvalTicket: result.approvalTicket,
      ...(grant ? { grant } : {}),
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to read device authorization",
      logPrefix: "api.auth.device.describe error:",
      err,
    });
  }
});

// --- approve: USER-authenticated ---
deviceAuthRouter.post("/approve", requireAuth, async (req, res) => {
  if (surfaceDisabled(res)) return;
  try {
    const body = (req.body ?? {}) as { userCode?: unknown; requestId?: unknown; approve?: unknown; approvalTicket?: unknown; serverId?: unknown; agentId?: unknown };
    const locator = requestLocator(res, body);
    if (!locator) return;
    const approve = body.approve === undefined ? true : body.approve === true;
    const userId = req.userId;
    if (!userId) {
      // requireAuth should guarantee this; fail closed if not.
      refuse(res, 401, DEVICE_AUTH_REQUIRED_REFUSAL);
      return;
    }
    // requireAuth admits only a person's own full session here (approve is
    // not a device-session route); the family it verified live.
    const approverSessionFamilyId = req.sessionScope === "full" ? req.sessionFamilyId ?? null : null;
    if (approve && await refuseUnverifiedApprover(res, userId, approverSessionFamilyId)) return;
    const result = await approveDeviceAuthorization({
      ...locator,
      userId,
      approve,
      approvalTicket: body.approvalTicket,
      selection: { serverId: body.serverId, agentId: body.agentId },
      approverSessionFamilyId,
    });
    await answerApproval(res, { userId, approve, result });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to update device authorization",
      logPrefix: "api.auth.device.approve error:",
      err,
    });
  }
});

/**
 * What approve answers, and what it records, for an approval's result: the
 * device route's, and the same for one approved through a computer pairing
 * (computerPairings.ts, whose traces also name the pairing).
 */
export async function answerApproval(
  res: Response,
  input: { userId: string; approve: boolean; result: ApproveDeviceAuthorizationResult; traceAttrs?: Record<string, string> },
): Promise<void> {
  const { userId, approve, result } = input;
  if (!result.ok) {
    const { error } = result;
    if (error === "approval_ticket_required") {
      // Older approval pages show `error` as is.
      refuse(res, 400, { code: error, error: "Reload this page and type the code again." });
      return;
    }
    if (error === "grant_selection_required") {
      // An approval page from before one-time grants never sends a pick.
      refuse(res, 400, { code: error, error: "Choose where this is for: reload this page and type the code again." });
      return;
    }
    if (error === "grant_selection_not_allowed") {
      refuse(res, 403, { code: error, error: "You can't approve this for that choice." });
      return;
    }
    if (error === "approver_session_revoked") {
      respondInvalidOrExpiredToken(res);
      return;
    }
    if (error === "grant_kind_unsupported") {
      refuse(res, 400, { code: error, error: "This kind of device login isn't supported." });
      return;
    }
    if (error === "pairing_unavailable") {
      refuse(res, 409, { code: "computer_pairing_unavailable", error: "This request can no longer be approved from this window. Make a new setup command, or enter the code the terminal shows." });
      return;
    }
    res.status(userCodeFailureStatus(error)).json({ error: userCodeFailureSentence(error), code: error });
    return;
  }
  if (result.oneTime) {
    addTraceEvent(approve ? "auth.device.grant.approved" : "auth.device.grant.denied", {
      grant_id: result.oneTime.id,
      kind: result.oneTime.kind,
      mode: result.mode,
      user_id: userId,
      ...input.traceAttrs,
      ...(result.oneTime.serverId ? { server_id: result.oneTime.serverId } : {}),
      ...(result.oneTime.agentId ? { agent_id: result.oneTime.agentId } : {}),
    });
    if (result.oneTime.kind === "computer_attach") {
      recordComputerConnectResolved(res.app, {
        approve,
        userId,
        serverId: result.oneTime.serverId,
        clientName: result.grant.clientName,
        requestedAt: result.grant.requestedAt,
      });
    }
  } else if (approve) {
    // A one-time grant mails when it is used (what it added), not here: the
    // device-session notice says the program can act for the person, which
    // a one-time grant never can.
    await sendDeviceLoginNotice({ userId, grant: result.grant, event: "approved" });
  }
  res.status(200).json({
    ok: true,
    action: approve ? "approved" : "denied",
    // Loopback: the page sends the browser here, back to the client's listener.
    ...(result.redirectUrl ? { redirectUrl: result.redirectUrl } : {}),
  });
}

// --- token: unauthenticated public poll → issues user session on success ---
deviceAuthRouter.post("/token", async (req, res) => {
  if (surfaceDisabled(res)) return;
  try {
    const body = (req.body ?? {}) as { deviceCode?: unknown; requestId?: unknown; code?: unknown; codeVerifier?: unknown };
    // The visitor's address or nothing, never the edge's (lib/visitorOrigin.ts).
    const observe = { ip: trustedViewerIp(req), userAgent: req.get("user-agent") ?? null };
    let result: Awaited<ReturnType<typeof consumeDeviceAuthorization>>;
    if (typeof body.deviceCode === "string" && body.deviceCode.length > 0) {
      result = await consumeDeviceAuthorization(body.deviceCode, observe);
    } else if (body.requestId !== undefined) {
      // Loopback: the code the redirect carried, with the PKCE verifier.
      result = await consumeLoopbackDeviceAuthorization({ requestId: body.requestId, code: body.code, codeVerifier: body.codeVerifier }, observe);
    } else {
      refuse(res, 400, { code: "device_code_required", error: "deviceCode is required" });
      return;
    }
    if (!result.ok) {
      // RFC-8628-ish: pending/slow_down are 400; terminal failures map to
      // their own status. All are stable codes, zero enumeration.
      const status = result.error === "authorization_pending" ? 400
        : result.error === "expired_token" ? 410
        : result.error === "access_denied" ? 403
        : result.error === "device_code_consumed" ? 410
        : 400; // device_code_invalid, code_invalid, pkce_mismatch
      res.status(status).json({
        error: tokenFailureSentence(result.error),
        code: result.error,
        ...(result.error === "device_code_consumed" ? { suggestedNextAction: "Start the login again on this device to get a new code." } : {}),
      });
      return;
    }
    // A one-time grant: an attach token or the agent key, once; never a session.
    // The device code is already consumed here, so a failure below (grant
    // expired, server deleted, approver lost the permission) leaves this login
    // unusable: the client is told to start a new one (terminal codes, as for
    // an expired or denied code; a re-poll gets device_code_consumed).
    const oneTime = await oneTimeGrantOf(result.grantId);
    if (oneTime) {
      res.setHeader("Cache-Control", "no-store");
      const startAgain = (error: "expired_token" | "access_denied") => {
        res.status(error === "expired_token" ? 410 : 403).json({
          error: "This device login can't be completed. Start it again.",
          code: error,
        });
      };
      if (oneTime.kind === "computer_attach") {
        const issued = await issueAttachToken(oneTime);
        if (!issued.ok) {
          startAgain(issued.error);
          return;
        }
        res.status(200).json({
          kind: "computer_attach",
          attachToken: issued.attachToken, // raw dvat_* — returned exactly once
          expiresIn: Math.max(0, Math.floor((issued.expiresAt.getTime() - Date.now()) / 1000)),
          serverId: issued.server.id,
          serverSlug: issued.server.slug,
          serverName: issued.server.name,
        });
        return;
      }
      if (oneTime.kind === "computer_migrate") {
        const issued = await issueAttachToken(oneTime);
        if (!issued.ok) {
          startAgain(issued.error);
          return;
        }
        res.status(200).json({
          kind: "computer_migrate",
          migrateToken: issued.attachToken, // raw dvmt_* — returned exactly once
          expiresIn: Math.max(0, Math.floor((issued.expiresAt.getTime() - Date.now()) / 1000)),
          serverId: issued.server.id,
          serverSlug: issued.server.slug,
          serverName: issued.server.name,
        });
        return;
      }
      if (oneTime.kind === "agent_key") {
        const minted = await mintGrantAgentKey(oneTime);
        if (!minted.ok) {
          startAgain(minted.error);
          return;
        }
        void sendDeviceGrantNotice({
          grantId: oneTime.id,
          event: "agent_key",
          machineName: oneTime.machineName,
          serverId: minted.credential.serverId,
          agentName: minted.credential.agentName,
        });
        res.status(200).json({ kind: "agent_key", ...minted.credential }); // raw sk_agent_* — returned exactly once
        return;
      }
      startAgain("access_denied");
      return;
    }
    // Grant established a user identity: the consume issued its device
    // session (in its transaction, while the approving sign-in was live).
    // (This grant never mints sk_* itself — contract §5.) No session means the
    // code was a one-time grant's, handled above: fail closed if it wasn't.
    if (!result.session) {
      // refusal-ok: RFC 8628 device-flow error format
      res.status(403).json({ error: tokenFailureSentence("access_denied"), code: "access_denied" });
      return;
    }
    const { sessionId, familyId, scope, issuedClientPlatform, refreshToken, expiresAt } = result.session;
    const recorded = await recordDeviceLoginSession(result.grantId, { sessionId, familyId });
    if (recorded.revoked) {
      // The person used the revoke link while this poll was being answered.
      await revokeDeviceLoginSession(result.approvedByUserId, familyId);
      // refusal-ok: RFC 8628 device-flow error format
      res.status(403).json({ error: tokenFailureSentence("access_denied"), code: "access_denied" });
      return;
    }
    const { accessToken, ttlSeconds } = await issueAccessTokenForSessionWithTtl({
      userId: result.approvedByUserId,
      familyId,
      scope,
      issuedClientPlatform,
      sessionExpiresAt: expiresAt,
    });
    attachAuthTraceIdentity(req, {
      userId: result.approvedByUserId,
      sessionId,
      source: "device_auth",
      accessTokenTtlSeconds: ttlSeconds,
    });
    recordAuthSessionIssuedTrace({
      flow: "device_auth",
      userId: result.approvedByUserId,
      sessionId,
      accessTokenTtlSeconds: ttlSeconds,
    });
    res.status(200).json({ accessToken, refreshToken, userId: result.approvedByUserId });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to complete device authorization",
      logPrefix: "api.auth.device.token error:",
      err,
    });
  }
});

// --- revoke: the revoke link's token (unauthenticated, single use) ---
export async function deviceLoginRevokeHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as { token?: unknown };
    // The same page and route serve a Computer's revoke link (`dvcr_*`, mailed
    // with "You added X to Y"): it revokes that Computer only.
    const result = looksLikeComputerRevokeToken(body.token)
      ? await revokeComputerByLink(body.token)
      : await revokeDeviceLoginByLink(body.token);
    if (!result.ok) {
      const status = result.error === "revoke_link_invalid" ? 404 : result.error === "revoke_link_used" ? 409 : 410;
      const computer = looksLikeComputerRevokeToken(body.token);
      const error = result.error === "revoke_link_used"
        ? computer ? "This link was already used, so that Computer is already revoked." : "This link was already used, so that device login is already revoked."
        : result.error === "revoke_link_expired"
          ? computer ? "This link has expired. Remove the Computer from the server's Computers page instead." : "This link has expired. To sign out every device, change or reset your password."
          : computer ? "This link isn't valid. Remove the Computer from the server's Computers page instead." : "This link isn't valid. To sign out every device, change or reset your password.";
      res.status(status).json({ error, code: result.error });
      return;
    }
    if ("detached" in result) {
      const io = req.app.get("io") as SocketServer | undefined;
      await noticeOwnersOfDetachedComputer(
        io,
        req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
        result.detached,
      );
      // An open Computers page refreshes, as after a revoke from that page (servers.ts).
      if (result.detached) {
        io?.to(`server:${result.detached.serverId}`).emit("machine:updated", {
          serverId: result.detached.serverId,
          machineId: result.detached.machineId,
        });
      }
    }
    res.status(200).json({ ok: true, revoked: result.revoked });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to revoke device login",
      logPrefix: "api.auth.device.revoke error:",
      err,
    });
  }
}
