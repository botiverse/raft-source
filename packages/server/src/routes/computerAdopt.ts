/**
 * Computer legacy adoption — task #39 PR-J1 (RFC v0.8 v8.2 §5.11 / §10.13).
 *
 * `POST /api/computer/adopt-legacy` — USER-authenticated. The caller proves
 * authority for a legacy daemon either by supplying its raw `sk_machine_*`
 * key (legacy/manual path), by selecting a user-scoped legacy roster entry
 * (`serverSlug` + `legacyMachineId` + `apiKeyFingerprint`), or by using
 * `registerMachines` (owner / admin) to select a daemon row on the target
 * Server (`serverSlug` + `daemonId`): their own, or another member's. Moving
 * another member's machine is audited (`computer.legacy_adopted_by_other`)
 * and that member gets one email. Resuming a Computer whose key someone else
 * holds replaces it (`computer.key_rotated`), and that person gets one email
 * per takeover. Both only while they are still in the server. On success the
 * server exchanges it for a fresh `sk_computer_*` Computer attachment on the
 * same server. One-time per machine.
 *
 * OUT of the `routeAuthPolicy` registry BY DESIGN (same rationale as
 * `/api/computer/attach`): /api/* user-authed pre-attach, not an /internal/*
 * principal surface. Gated by `SLOCK_DEVICE_LOGIN_ENABLED` so it ships
 * together with login + attach.
 *
 * Outcomes (§10.13):
 *   201 success                          → { apiKey, computerId, machineId, serverId, resumed }
 *   401 legacy_key_invalid               → unknown / wrong-server / malformed key
 *   409 legacy_machine_key_migrated      → already migrated (canonical concurrent loser). Adds
 *                                          `reason`: computer_revoked (every Computer of the
 *                                          machine revoked) / attached_by_other (a live Computer
 *                                          someone else attached); `detail` (names, revokedAt,
 *                                          agentCount, canReattach) only for a member's roster /
 *                                          daemon-id selection, never a raw key replay
 *   403 not_authorized                   → user not a member of machine's server
 *   403 requires_admin                    → member lacks registerMachines (owner/admin)
 *   404 legacy_machine_not_found          → daemon-id row absent from target Server
 *   400 legacy_api_key_required          → request shape invalid
 *   404 computer_adopt_disabled          → feature flag off
 *   500 internal                         → unexpected
 *
 * Second principal: a computer_migrate grant's migrate token
 * (`Authorization: Bearer dvmt_*`, migrateTokenAuth.ts), what
 * `raft-computer setup` uses to move an old daemon over. The adoption then
 * runs as the approver, on the server they picked only (another `serverSlug`
 * answers 403 `migrate_token_server_mismatch`), under the same rule as a
 * session: one of the approver's own legacy machines (a roster or daemon-id
 * selection), or by daemon id another member's when the approver holds
 * `registerMachines` at adoption time (403 `requires_admin` otherwise). A raw
 * legacy key is refused (403 `migrate_token_selection_required`), the roster
 * a token reads stays the approver's own, and a machine that already has a
 * live Computer someone else attached is refused as already migrated (409):
 * a token moves old daemons, it never takes over a Computer. The token is checked and
 * consumed in the adoption's own transaction, and the key records the grant
 * (`computers.key_issued_by_grant_id`), not a session.
 *
 * Raw-key hygiene: the inbound legacy key is read once into the service
 * call and never logged, never written back, never echoed in any response.
 */
import { Router, type Router as RouterType } from "express";
import { respondInvalidOrExpiredToken } from "../middleware/auth";
import {
  adoptLegacyMachine,
  adoptLegacyMachineByDaemonId,
  adoptLegacyMachineByFingerprint,
  notifyComputerKeyReplacedByOther,
  notifyLegacyMachineMovedByOther,
} from "../services/computerAdoptionService";
import { legacyMachineMigratedMessage } from "../services/legacyMachineMigratedRefusal";
import { isDeviceAuthSurfaceEnabled, notifyDeviceSessionAction } from "../services/deviceAuthService";
import { sendDeviceGrantNotice } from "../services/deviceLoginGrantService";
import { addTraceEvent } from "../tracing/semanticTrace";
import { isMigrateTokenFailure, migrateGrantAllowsServer, migrateGrantOf, migrateTokenOrUserAuth, respondMigrateTokenFailure } from "./migrateTokenAuth";
import { deviceSessionFamilyOf, webSessionFamilyOf } from "../services/sessionService";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";
import { refuseWithoutRecentSecondFactor } from "./secondFactor";

export const computerAdoptRouter: RouterType = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

computerAdoptRouter.post("/adopt-legacy", migrateTokenOrUserAuth, async (req, res) => {
  if (!isDeviceAuthSurfaceEnabled()) {
    refuse(res, 404, { code: "computer_adopt_disabled", error: "Adopting legacy machines is not enabled on this server.", suggestedNextAction: "Ask whoever runs this Raft server to turn on device login." });
    return;
  }
  try {
    const grant = migrateGrantOf(req);
    const userId = grant ? grant.approverUserId : req.userId;
    if (!userId) {
      refuse(res, 401, { code: "auth_required", error: "Authentication required" });
      return;
    }
    const body = (req.body ?? {}) as {
      legacyApiKey?: unknown;
      serverSlug?: unknown;
      legacyMachineId?: unknown;
      daemonId?: unknown;
      apiKeyFingerprint?: unknown;
      name?: unknown;
    };
    const hasRawLegacyKey = typeof body.legacyApiKey === "string" && body.legacyApiKey.length > 0;
    const hasRosterIdentity =
      typeof body.serverSlug === "string" &&
      body.serverSlug.length > 0 &&
      typeof body.legacyMachineId === "string" &&
      body.legacyMachineId.length > 0 &&
      typeof body.apiKeyFingerprint === "string" &&
      body.apiKeyFingerprint.length > 0;
    const hasDaemonIdentity =
      typeof body.serverSlug === "string" &&
      body.serverSlug.length > 0 &&
      typeof body.daemonId === "string" &&
      body.daemonId.length > 0;
    if (!hasRawLegacyKey && !hasRosterIdentity && !hasDaemonIdentity) {
      refuse(res, 400, {
        code: "legacy_api_key_required",
        error: "legacyApiKey, fingerprint roster identity, or daemonId identity is required",
      });
      return;
    }
    if (grant) {
      // A migrate token adopts a legacy machine by its roster identity or its
      // machine id (the approver's own, or with registerMachines another
      // member's old daemon): never by a raw legacy key.
      if (!hasRosterIdentity && !hasDaemonIdentity) {
        addTraceEvent("auth.device.grant.migrate_rejected", { reason: "migrate_token_selection_required", grant_id: grant.id });
        refuse(res, 403, {
          code: "migrate_token_selection_required",
          error: "A migrate token adopts a legacy machine picked from your roster: send its roster identity, not its key.",
        });
        return;
      }
      if (!migrateGrantAllowsServer(res, grant, body.serverSlug)) return;
    }
    let name: string | undefined;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > 200) {
        refuse(res, 400, { code: "name_invalid", error: "name must be a non-empty string up to 200 chars" });
        return;
      }
      name = body.name;
    }

    const deviceSessionFamilyId = grant ? null : deviceSessionFamilyOf(req);
    const webSessionFamilyId = grant ? null : webSessionFamilyOf(req);
    const redemption = grant ? { grant: { id: grant.id, tokenLookupHash: grant.tokenLookupHash } } : {};
    // Adopting mints a computer key like attaching does: from a person's web
    // sign-in with two-step verification on, it passed the second factor in
    // the last 10 minutes (stepUpGate.ts). Not a device login's session
    // (`raft-computer login`) or a migrate token: their approval already
    // needed a verified sign-in.
    if (!grant && !deviceSessionFamilyId
      && await refuseWithoutRecentSecondFactor(res, userId, webSessionFamilyId, "computer_adopt")) return;
    const result = hasRosterIdentity
      ? await adoptLegacyMachineByFingerprint({
        userId,
        serverSlug: body.serverSlug as string,
        legacyMachineId: body.legacyMachineId as string,
        apiKeyFingerprint: body.apiKeyFingerprint as string,
        name,
        deviceSessionFamilyId,
        webSessionFamilyId,
        ...redemption,
      })
      : hasDaemonIdentity
        ? await adoptLegacyMachineByDaemonId({
          userId,
          serverSlug: body.serverSlug as string,
          daemonId: body.daemonId as string,
          name,
          deviceSessionFamilyId,
          webSessionFamilyId,
          ...redemption,
        })
      : await adoptLegacyMachine({
        userId,
        legacyApiKey: body.legacyApiKey as string,
        name,
        deviceSessionFamilyId,
        webSessionFamilyId,
      });

    // #triage:#602 B6: one event per adoption the service decided, refused or not, so a refused
    // `setup --machine` is on record by server and machine instead of only in the user's terminal.
    // Ids, closed codes and how the approver authenticated; never a key, token or fingerprint.
    const selection = hasRosterIdentity ? "roster" : hasDaemonIdentity ? "daemon_id" : "raw_key";
    addTraceEvent("computer.adoption_attempted", {
      selection,
      via: grant ? "migrate_grant" : deviceSessionFamilyId ? "device_session" : "web_session",
      ...(grant ? { grant_id: grant.id } : {}),
      approver_user_id: userId,
      outcome: result.ok ? "adopted" : "refused",
      ...(result.ok
        ? { resumed: result.resumed, machine_id: result.machineId, computer_id: result.computerId, server_id: result.serverId }
        : {
          code: result.code,
          ...(result.code === "legacy_machine_key_migrated" && result.refusal.reason ? { reason: result.refusal.reason } : {}),
          // Caller-supplied: only a well-formed id goes on the trace.
          ...(selection === "daemon_id" && UUID_RE.test(body.daemonId as string) ? { requested_machine_id: body.daemonId as string } : {}),
        }),
    });

    if (!result.ok) {
      if (isMigrateTokenFailure(result.code)) {
        addTraceEvent("auth.device.grant.migrate_rejected", { reason: result.code, ...(grant ? { grant_id: grant.id } : {}) });
        respondMigrateTokenFailure(res, result.code);
        return;
      }
      switch (result.code) {
        case "legacy_key_invalid":
          refuse(res, 401, { code: "legacy_key_invalid", error: "Invalid legacy machine key" });
          return;
        case "legacy_machine_key_migrated":
          // The code stays (older CLIs act on it); `reason` and `detail` are additive.
          // refusal-ok: top-level `reason` and `detail` are read by raft-computer (computer/src/lib/adoptLegacyResponse.ts parseLegacyMachineMigrated)
          res.status(409).json({
            error: legacyMachineMigratedMessage(result.refusal),
            code: "legacy_machine_key_migrated",
            ...(result.refusal.reason ? { reason: result.refusal.reason } : {}),
            ...(result.refusal.detail ? { detail: result.refusal.detail } : {}),
          });
          return;
        case "legacy_machine_not_found":
          refuse(res, 404, {
            code: "legacy_machine_not_found",
            error: "This legacy machine isn't on this server.",
            suggestedNextAction: "Open the server's Computers page, copy the machine's current Migrate command, and run that.",
          });
          return;
        case "not_authorized":
          refuse(res, 403, { code: "not_authorized", error: "Not authorized to adopt this machine.", suggestedNextAction: "Adopt it with an account that belongs to the machine's server." });
          return;
        case "requires_admin":
          refuse(res, 403, {
            code: "requires_admin",
            error: "Adopting a Computer requires the admin or owner role on this server.",
            suggestedNextAction: "Ask a server owner or admin to adopt this machine, or to make you an admin.",
          });
          return;
        case "session_revoked":
          respondInvalidOrExpiredToken(res);
          return;
      }
    }

    if (grant) {
      addTraceEvent("auth.device.grant.consumed", {
        grant_id: grant.id,
        kind: "computer_migrate",
        server_id: result.serverId,
        computer_id: result.computerId,
        user_id: userId,
      });
      // The same "You added X to Y" notice (with the Computer's revoke link) an attach token sends.
      void sendDeviceGrantNotice({ grantId: grant.id, event: "computer_attach", machineName: name ?? grant.machineName, serverId: result.serverId, computerId: result.computerId });
    } else {
      // Adopting mints a computer credential like attaching does.
      void notifyDeviceSessionAction({
        userId: req.userId,
        familyId: req.sessionFamilyId,
        scope: req.sessionScope,
        event: "computer_attach",
        ...(typeof body.serverSlug === "string" ? { target: { label: "Server", value: body.serverSlug } } : {}),
      });
    }
    if (result.movedMachineAddedByUserId) {
      void notifyLegacyMachineMovedByOther({
        serverId: result.serverId,
        machineId: result.machineId,
        machineAddedByUserId: result.movedMachineAddedByUserId,
        movedByUserId: userId,
      });
    }
    if (result.replacedKeyOf) {
      void notifyComputerKeyReplacedByOther({
        serverId: result.serverId,
        computerName: result.replacedKeyOf.computerName,
        keyHolderUserId: result.replacedKeyOf.userId,
        replacedByUserId: userId,
      });
    }
    res.status(201).json({
      apiKey: result.apiKey, // raw sk_computer_* — returned exactly once
      computerId: result.computerId,
      machineId: result.machineId,
      serverId: result.serverId,
      resumed: result.resumed,
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to adopt legacy machine",
      logPrefix: "api.computer.adopt-legacy error:",
      err,
    });
  }
});
