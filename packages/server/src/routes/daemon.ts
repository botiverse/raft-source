import { HANDSHAKE_REFUSAL_CODE_HEADER, MACHINE_WS_MAX_PAYLOAD_BYTES, RAFT_SERVER_CAPABILITIES_HEADER, SERVER_DELETED_HANDSHAKE_CODE } from "@botiverse/raft-shared";
import { serverMachineContextCapabilities } from "../runtimeOutcomeOutboxIngest";
import { WebSocketServer, type WebSocket } from "ws";
import type http from "node:http";
import type { Duplex } from "node:stream";
import { URL } from "node:url";
import { noopTracer, asMachineId, type Tracer } from "@botiverse/raft-shared";
import {
  findMachineByApiKey,
  getMachine,
  extractApiKeyFingerprint,
} from "../services/machineService";
import {
  computerApiKeyFingerprint,
  findComputerByApiKeyWithReason,
  type ComputerAuthSubject,
  isComputerApiKey,
  type ComputerAuthDenyReason,
} from "../services/computerCredentialService";
import { getServer } from "../services/serverService";
import { legacyMachineKeyStanding } from "../lib/legacyMachineKeyStanding";
import type {
  AgentOrchestrator,
  MachineConnectionPrincipalKind,
} from "../services/agentOrchestrator";
import { newMachineConnectionEpochId, sendAuthenticatedMachineContext } from "../services/machineContext";
import { errorClassOf, recordTraceEvent, runWithTraceSpan } from "../tracing/semanticTrace";
import { argon2VerifyTraceAttrs, newArgon2VerifyStats, type Argon2VerifyStats } from "../services/argon2VerifyStats";
import { admitMachineConnect, admitMachineConnectFromAddress, bindMachineConnectFingerprint, cachedMachineConnectRejection, isMachineConnectVerified, isMachineConnectVersionRefused, recordMachineConnectAuthFailure, recordMachineConnectVerified, rememberMachineConnectRejection } from "../services/machineConnectRateLimit";
import { clientIpForRateLimit } from "../lib/clientIpForRateLimit";
import {
  COMPUTER_VERSION_HANDSHAKE_HEADER,
  handshakeComputerVersionTraceAttrs,
  handshakeStopExempt,
  handshakeStopOutcome,
  isComputerVersionStopRefusedEnabled,
  readStopRefusedAfterMs,
  stoppedRefusedMachine,
  supportedHandshakeComputerVersion,
} from "../services/computerHandshakeStop";
import { computerHandshakeStopsTotal, computerHandshakeStopUnblockedTotal } from "../metrics";
import { ingressMetricLabels, requestIngress, upgradeIngressRequest, type IngressMetricLabels } from "../lib/requestIngress";
import { isDraining, recordDrainRefusal } from "../services/drainState";
import { daemonAdmissionGate, RECONNECT_ADMISSION_REFUSAL_REASON, RECONNECT_ADMISSION_RETRY_AFTER_SECONDS } from "../services/reconnectAdmission";
import type { MachineToServerMessage } from "@botiverse/raft-shared";
import { fixedPoolHolder, runWithPoolHolder, type PoolHolder } from "../db/poolQueueSnapshot";
import {
  buildMachineConnectTraceContext,
  projectMachineConnectTraceAttrs,
  type MachineConnectTraceContext,
} from "../tracing/migrationTraceContext";

type MatchedMachine = {
  id: string;
  serverId: string;
  legacyKeyMigratedAt?: Date | null;
  // The rest of the row auth loaded, read by the #432 handshake stop.
  versionRefusedAt?: Date | null;
  computerVersion?: string | null;
  daemonVersion?: string | null;
  lastHeartbeat?: Date | null;
  createdAt?: Date | null;
};

// Closed-set principal kinds + deny reasons + stages for the `/daemon/connect`
// auth span (o11y review, Leiysky 2026-06-05). These are deliberately CLOSED
// unions, not `string`: the 401 reason is meant to be a stable, queryable,
// alertable enum, so the type structurally prevents any branch from leaking an
// arbitrary string into `Slock-Reason` or the trace. The computer-lookup
// sub-reasons fold in from `ComputerAuthDenyReason`. None of these strings
// carry an id, key, or prefix, so they are safe in both the span and the
// header. `legacy_machine_key_migrated` is byte-identical to the pre-existing
// header value older daemons already match on.
type PrincipalKind = MachineConnectionPrincipalKind;
type AuthDenyReason =
  | ComputerAuthDenyReason
  | "missing_key"
  | "invalid_key_format"
  | "computer_machine_unlinked"
  | "machine_not_found"
  | "machine_key_invalid"
  | "legacy_machine_key_migrated"
  | "exception";
type AuthStage =
  | "format"
  | "computer_lookup"
  | "machine_lookup"
  | "legacy_migration"
  | "server_lookup"
  | "registrant_membership"
  | "exception";
type UpgradeAuthResult =
  | {
    outcome: "accepted"; principalKind: PrincipalKind; machine: MatchedMachine; computerId?: string;
    /** A Computer key's computerApiKeyFingerprint: which key this connection runs on, for a later in-place rotation. */
    computerKeyFingerprint?: string;
  }
  | {
    outcome: "rejected"; principalKind: PrincipalKind; reason: AuthDenyReason; stage: AuthStage; subject?: ComputerAuthSubject;
    /**
     * The listed code sent beside the reason (Slock-Refusal-Code). Only where a
     * key that authenticated for its server found that server deleted or absent
     * (a failed lookup throws instead, and is never this).
     */
    refusalCode?: typeof SERVER_DELETED_HANDSHAKE_CODE;
  };

function rejectedSubjectTraceAttrs(subject: ComputerAuthSubject | undefined): Record<string, string> {
  if (!subject) return {};
  return {
    computer_id: subject.computerId,
    server_id: subject.serverId,
    ...(subject.machineId ? { machine_id: subject.machineId } : {}),
    ...(subject.revokedAt ? { revoked_at: subject.revokedAt } : {}),
  };
}

function extractBearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Resolve a `/daemon/connect` handshake to either an accepted machine or a
 * closed-set deny reason. The accept/deny DECISION is byte-for-byte the same
 * as before this seam landed — a computer is authorized iff its attachment is
 * live + verifies + its linked machine exists + its server is live; a legacy
 * key iff the machine exists, is not migrated, and its server is live. The
 * ONLY addition is the reason/stage, for tracing + Slock-Reason.
 */
async function resolveUpgradeAuth(apiKey: string | null, argon2Stats: Argon2VerifyStats): Promise<UpgradeAuthResult> {
  if (!apiKey) {
    return { outcome: "rejected", principalKind: "unknown", reason: "missing_key", stage: "format" };
  }
  const isComputer = isComputerApiKey(apiKey);
  const principalKind: PrincipalKind = isComputer
    ? "computer"
    : apiKey.startsWith("sk_machine_") || apiKey.startsWith("sk_daemon_")
      ? "legacy_machine"
      : "unknown";
  if (principalKind === "unknown") {
    return { outcome: "rejected", principalKind, reason: "invalid_key_format", stage: "format" };
  }

  if (isComputer) {
    const lookup = await findComputerByApiKeyWithReason(apiKey, argon2Stats);
    if (!lookup.ok) {
      // The lookup owns the machine-link decision; keep the historical stage
      // for the unlinked reason so the trace contract is unchanged.
      const stage = lookup.reason === "computer_machine_unlinked" ? "machine_lookup" : "computer_lookup";
      return {
        outcome: "rejected", principalKind, reason: lookup.reason, stage,
        ...(lookup.subject ? { subject: lookup.subject } : {}),
        ...(lookup.reason === "server_not_found" ? { refusalCode: SERVER_DELETED_HANDSHAKE_CODE } : {}),
      };
    }
    const subject: ComputerAuthSubject = {
      computerId: lookup.computer.computerId,
      serverId: lookup.computer.serverId,
      machineId: lookup.computer.machineId,
      revokedAt: null,
    };
    const machine = await getMachine(asMachineId(lookup.computer.machineId));
    if (!machine) {
      // Reachable only by a lookup/delete race; trace it distinctly.
      return { outcome: "rejected", principalKind, reason: "machine_not_found", stage: "machine_lookup", subject };
    }
    // Empty only for a deleted or absent server: a failed read throws.
    const server = await getServer(machine.serverId);
    if (!server) {
      return { outcome: "rejected", principalKind, reason: "server_not_found", stage: "server_lookup", subject, refusalCode: SERVER_DELETED_HANDSHAKE_CODE };
    }
    return { outcome: "accepted", principalKind, machine, computerId: lookup.computer.computerId, computerKeyFingerprint: computerApiKeyFingerprint(apiKey) };
  }

  const machine = await findMachineByApiKey(apiKey, argon2Stats);
  if (!machine) {
    return { outcome: "rejected", principalKind, reason: "machine_key_invalid", stage: "machine_lookup" };
  }
  const legacyKeyMigratedAt =
    "legacyKeyMigratedAt" in machine ? machine.legacyKeyMigratedAt ?? null : null;
  if (legacyKeyMigratedAt) {
    return { outcome: "rejected", principalKind, reason: "legacy_machine_key_migrated", stage: "legacy_migration" };
  }
  // A live server, and the person who registered the machine still a member
  // of it (#wg-rbac:#78). A departed registrant's key answers as an invalid
  // key, which a daemon stops retrying.
  const standing = await legacyMachineKeyStanding(machine);
  if (standing === "server_gone") {
    return { outcome: "rejected", principalKind, reason: "server_not_found", stage: "server_lookup" };
  }
  if (standing === "registrant_departed") {
    return { outcome: "rejected", principalKind, reason: "machine_key_invalid", stage: "registrant_membership" };
  }
  return { outcome: "accepted", principalKind, machine };
}

/**
 * The address a `/daemon/connect` budget is keyed on: `req.ip` as an Express
 * route with `trust proxy 1` would see it (the right-most X-Forwarded-For hop,
 * else the socket peer), refined by the same ingress rule as every HTTP route
 * (lib/requestIngress.ts: CloudFront's viewer headers only with our
 * CloudFront's origin secret, never on the Global Accelerator port).
 */
// Pool holder per machine WS message type (`machine_ws:agent_status`), for the
// DB pool queue snapshot. One object per type; a type that is not a plain name
// (it comes off the wire) or beyond the cap is named `machine_ws:other`.
const MACHINE_WS_HOLDER_TYPE = /^[a-z][a-z0-9_:.-]{0,47}$/i;
const MACHINE_WS_HOLDER_LIMIT = 200;
const machineWsPoolHolders = new Map<string, PoolHolder>();
const machineWsOtherPoolHolder = fixedPoolHolder("machine_ws:other");

export function machineWsPoolHolder(msg: { type?: unknown } | null | undefined): PoolHolder {
  const type = msg?.type;
  if (typeof type !== "string" || !MACHINE_WS_HOLDER_TYPE.test(type)) return machineWsOtherPoolHolder;
  let holder = machineWsPoolHolders.get(type);
  if (!holder) {
    if (machineWsPoolHolders.size >= MACHINE_WS_HOLDER_LIMIT) return machineWsOtherPoolHolder;
    holder = fixedPoolHolder(`machine_ws:${type}`);
    machineWsPoolHolders.set(type, holder);
  }
  return holder;
}

export function upgradeRequestAddress(request: Pick<http.IncomingMessage, "headers" | "socket">): string {
  return clientIpForRateLimit(upgradeIngressRequest(request));
}

/**
 * Setup WebSocket endpoint for machine connections: ws://server/daemon/connect
 * Auth is Authorization: Bearer <api_key> only (every supported Computer sends
 * it). Accepts both sk_daemon_ and sk_machine_ API key prefixes.
 */
/** task #1268: `Raft-Server-Capabilities: <space-separated>` for the WebSocket 101, or null when the server advertises none. */
export function machineUpgradeCapabilitiesHeader(capabilities: readonly string[] = serverMachineContextCapabilities()): string | null {
  const list = capabilities.filter((capability) => typeof capability === "string" && capability.trim()).join(" ");
  return list ? `${RAFT_SERVER_CAPABILITIES_HEADER}: ${list}` : null;
}

export const MACHINE_PRE_UPGRADE_TIMEOUT_MS = 10_000;
export { MACHINE_WS_MAX_PAYLOAD_BYTES };

export interface CreateMachineWebSocketOptions {
  /** Maximum time to wait for pre-upgrade auth/admission before closing with 503. */
  preUpgradeTimeoutMs?: number;
  /** Maximum incoming WebSocket frame size in bytes (defaults to `MACHINE_WS_MAX_PAYLOAD_BYTES`). */
  maxPayloadBytes?: number;
  /** Optional DI override for pre-upgrade credential lookup (used by timeout/router tests). */
  resolveAuth?: (apiKey: string | null, stats?: Argon2VerifyStats) => Promise<UpgradeAuthResult>;
}

export interface MachineWebSocketUpgradeHandle {
  wss: WebSocketServer;
  handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): void;
}

/**
 * Create the `/daemon/connect` WebSocket upgrade handler without attaching
 * directly to an `http.Server` (mounted via `lib/httpUpgradeRouter.ts` in production).
 * Enforces its own per-path pre-upgrade handshake timeout (`preUpgradeTimeoutMs`)
 * so hung auth/DB lookups close cleanly with `503 handshake_timeout` without
 * relying on Socket.IO's cross-path timer.
 */
export function createMachineWebSocketUpgradeHandler(
  orchestrator: AgentOrchestrator,
  tracer: Tracer | null = null,
  options: CreateMachineWebSocketOptions = {},
): MachineWebSocketUpgradeHandle {
  const preUpgradeTimeoutMs = Math.max(10, Math.floor(options.preUpgradeTimeoutMs ?? MACHINE_PRE_UPGRADE_TIMEOUT_MS));
  const maxPayload = Math.max(1024, Math.floor(options.maxPayloadBytes ?? MACHINE_WS_MAX_PAYLOAD_BYTES));
  const resolveAuth = options.resolveAuth ?? resolveUpgradeAuth;
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  // task #1268: the daemon builds its first `ready` before it can read the
  // `machine:context` frame, so the 101 response carries the same capability
  // list as a pre-read (`machine:context` stays authoritative).
  wss.on("headers", (headers) => {
    const header = machineUpgradeCapabilitiesHeader();
    if (header) headers.push(header);
  });

  // Every machine WS lifecycle step (connection setup, each message, and
  // disconnect) runs in its own root span, so orchestrator spans nest under
  // it. When a step throws, the span ends with error and records the
  // `server.machine_ws.lifecycle_error` event (closed reason plus bounded
  // error identity) inside it.
  const traceLifecycleError = (machineId: string, reason: string, err: unknown) => {
    recordTraceEvent("server.machine_ws.lifecycle_error", {
      machine_id: machineId,
      outcome: "error",
      reason,
      error_class: errorClassOf(err),
    });
  };
  // The work starts right away (no await before it), so message order is kept.
  // The work reports its own failures and returns the span status.
  const runMachineWsStep = async (
    name: "server.machine_ws.connection_setup" | "server.machine_ws.message" | "server.machine_ws.disconnect",
    attrs: Record<string, string | number>,
    work: () => Promise<"ok" | "error">,
  ): Promise<void> => {
    const activeTracer = tracer ?? noopTracer;
    const span = activeTracer.startSpan(name, { surface: "server", kind: "internal", attrs });
    try {
      const status = await runWithTraceSpan(span, work, activeTracer);
      span.end(status);
    } catch (err) {
      console.error(`[MachineWS] ${name} failed:`, err);
      span.end("error", { attrs: { error_class: errorClassOf(err) } });
    }
  };

  const onUpgrade = async (request: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    let url: URL;
    try {
      url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    } catch {
      return;
    }
    if (url.pathname !== "/daemon/connect") {
      // Not a machine connection — do NOT open an auth span for non-/daemon/connect upgrades.
      return;
    }

    socket.on("error", () => {
      // Prevent EPIPE/ECONNRESET on pre-upgrade refusals/timeouts from crashing the process.
    });

    const apiKey = extractBearerToken(request.headers.authorization);
    const traceContext = buildMachineConnectTraceContext(request.headers.host);
    const traceAttrs = projectMachineConnectTraceAttrs(traceContext);
    // `apiKeyFingerprint` = sha256(key)[0..15] — an irreversible, offline-
    // reproducible join key. The raw key and the `sk_computer_*` prefix are
    // NEVER put in the span or the response.
    const span = (tracer ?? noopTracer).startSpan("server.daemon.connect.auth", {
      surface: "server",
      kind: "server",
      attrs: {
        ...traceAttrs,
        ...(apiKey ? { api_key_fingerprint: extractApiKeyFingerprint(apiKey) } : {}),
        // #432: every handshake, so the version header's arrival can be
        // confirmed per entry (request_host_class above, the ingress here)
        // before the stop flag goes on.
        ...handshakeComputerVersionTraceAttrs(request.headers[COMPUTER_VERSION_HANDSHAKE_HEADER]),
        "handshake.ingress": requestIngress(upgradeIngressRequest(request)).ingress,
      },
    });

    // A draining task refuses new daemon connections before any credential
    // work: the going-away spread only closes the connections open at drain
    // start, so one accepted in the seconds the ALB still routes here would
    // be hard-cut at deregistration expiry (deployment thread 3f292dc3). On
    // a non-101 the daemon reconnects with its jittered backoff.
    if (isDraining()) {
      recordDrainRefusal("daemon");
      socket.write("HTTP/1.1 503 Service Unavailable\r\nSlock-Reason: server_draining\r\nConnection: close\r\n\r\n");
      socket.destroy();
      span.end("ok", { attrs: { outcome: "refused", reason: "server_draining", ...traceAttrs } });
      return;
    }

    // Reconnect admission (services/reconnectAdmission.ts): while every ready
    // reconcile slot of this task is taken, a new Computer is refused before
    // any credential work and before the upgrade, so its socket never opens
    // and its backoff keeps growing (an open resets it, connection.ts).
    // 429, not 503 (#proj-deploy:#64): a refusal is "come back later", not a
    // failure, and the blue/green deploy alarms count target 5xx, so a drain
    // wave's own refusals rolled a staging deploy back. Every daemon in the
    // field treats 429 like 503 here: up to 1.60 any non-101 other than
    // 401/409 reconnects with a growing backoff; 1.61+ waits Retry-After.
    // The web handshake (socket/index.ts) stays 503: browser recovery reads it.
    const readyGate = daemonAdmissionGate();
    if (readyGate.full) {
      readyGate.recordRefusal("slots_full");
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nSlock-Reason: ${RECONNECT_ADMISSION_REFUSAL_REASON}\r\nRetry-After: ${RECONNECT_ADMISSION_RETRY_AFTER_SECONDS}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      // `slock.reason`: AndyLok's exclusion key for intentional refusals.
      span.end("ok", { attrs: { outcome: "refused", reason: RECONNECT_ADMISSION_REFUSAL_REASON, "slock.reason": RECONNECT_ADMISSION_REFUSAL_REASON, ...traceAttrs } });
      return;
    }

    // Wall time in argon2 (incl. the wait for a libuv pool thread), on every outcome.
    const argon2Stats = newArgon2VerifyStats();
    let handshakeSettled = false;
    let preUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearPreUpgradeTimer = (): void => {
      if (preUpgradeTimer !== null) {
        clearTimeout(preUpgradeTimer);
        preUpgradeTimer = null;
      }
      socket.off("close", onSocketClose);
    };
    const onSocketClose = (): void => {
      if (preUpgradeTimer !== null) {
        clearTimeout(preUpgradeTimer);
        preUpgradeTimer = null;
      }
    };
    socket.once("close", onSocketClose);
    preUpgradeTimer = setTimeout(() => {
      preUpgradeTimer = null;
      if (handshakeSettled) return;
      handshakeSettled = true;
      socket.off("close", onSocketClose);
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\nSlock-Reason: handshake_timeout\r\nConnection: close\r\n\r\n");
        }
        socket.destroy();
      } catch {
        // socket already torn down
      }
      span.addEvent("auth.timeout", {
        outcome: "error",
        reason: "handshake_timeout",
        timeout_ms: preUpgradeTimeoutMs,
        ...traceAttrs,
      });
      span.end("error", {
        attrs: { outcome: "error", reason: "handshake_timeout", ...traceAttrs, ...argon2VerifyTraceAttrs(argon2Stats) },
      });
    }, preUpgradeTimeoutMs);

    try {
      // Budgets before any credential work (argon2, DB, registry): a key in a
      // reconnect loop, and an address whose handshakes keep failing, get 429.
      // The address budget is read first (no write), so random keys from an
      // address already over it never create key counters; a key that verified
      // recently passes it. Then the key's own budget.
      const address = upgradeRequestAddress(request);
      const fingerprint = apiKey ? extractApiKeyFingerprint(apiKey) : null;
      // This key's Computer was refused on `ready` for being below the version
      // floor, or for naming no valid daemon instance (ready admission), less
      // than a minute ago (agentOrchestrator
      // refuseUnsupportedComputerAtReady): answer before any budget or
      // verification, with a handshake refusal, which never opens a socket, so
      // the daemon's reconnect backoff keeps growing instead of resetting.
      if (fingerprint && await isMachineConnectVersionRefused(fingerprint)) {
        if (handshakeSettled) return;
        handshakeSettled = true;
        clearPreUpgradeTimer();
        socket.write("HTTP/1.1 409 Conflict\r\nSlock-Reason: computer_version_unsupported\r\nConnection: close\r\n\r\n");
        socket.destroy();
        span.end("ok", { attrs: { outcome: "refused", reason: "computer_version_unsupported", ...traceAttrs } });
        return;
      }
      let addressAdmission = await admitMachineConnectFromAddress(address);
      if (handshakeSettled) return;
      if (!addressAdmission.admitted && fingerprint && await isMachineConnectVerified(fingerprint)) {
        addressAdmission = { admitted: true };
      }
      if (handshakeSettled) return;
      const admission = addressAdmission.admitted && fingerprint
        ? await admitMachineConnect(fingerprint)
        : { admitted: true as const };
      if (handshakeSettled) return;
      if (!addressAdmission.admitted || !admission.admitted) {
        handshakeSettled = true;
        clearPreUpgradeTimer();
        const limited = !addressAdmission.admitted ? addressAdmission : admission as Extract<typeof admission, { admitted: false }>;
        const reason = !addressAdmission.admitted ? "auth_failure_rate_limited" : "connect_rate_limited";
        socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${limited.retryAfterSeconds}\r\nSlock-Reason: ${reason}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        span.end("ok", { attrs: { outcome: "rate_limited", reason, retry_after_seconds: limited.retryAfterSeconds, ...traceAttrs } });
        return;
      }

      // A rejection that cannot turn into an accept by itself is answered from
      // the cache: same 401 and reason, no verify (machineConnectRateLimit.ts).
      const cachedRejection = fingerprint ? await cachedMachineConnectRejection(fingerprint) : null;
      if (handshakeSettled) return;
      const result: UpgradeAuthResult = cachedRejection
        ? {
          outcome: "rejected",
          principalKind: cachedRejection.principalKind as PrincipalKind,
          reason: cachedRejection.reason as AuthDenyReason,
          stage: cachedRejection.stage as AuthStage,
          ...(cachedRejection.subject ? { subject: cachedRejection.subject } : {}),
          ...(cachedRejection.refusalCode === SERVER_DELETED_HANDSHAKE_CODE ? { refusalCode: SERVER_DELETED_HANDSHAKE_CODE } : {}),
        }
        : await resolveAuth(apiKey, argon2Stats);
      if (handshakeSettled) return;

      if (result.outcome === "rejected") {
        handshakeSettled = true;
        clearPreUpgradeTimer();
        if (!cachedRejection) {
          void recordMachineConnectAuthFailure(address);
          if (fingerprint) {
            void rememberMachineConnectRejection(fingerprint, {
              reason: result.reason, stage: result.stage, principalKind: result.principalKind,
              ...(result.subject ? { subject: result.subject } : {}),
              ...(result.refusalCode ? { refusalCode: result.refusalCode } : {}),
            });
          }
        }
        span.addEvent("auth.rejected", {
          outcome: "rejected",
          reason: result.reason,
          principal_kind: result.principalKind,
          auth_stage: result.stage,
          ...traceAttrs,
        });
        // The listed code beside the reason, which older runners read and
        // which stays as it is (machineDuplicateConnection.ts).
        const refusalCode = result.refusalCode ? `${HANDSHAKE_REFUSAL_CODE_HEADER}: ${result.refusalCode}\r\n` : "";
        socket.write(`HTTP/1.1 401 Unauthorized\r\nSlock-Reason: ${result.reason}\r\n${refusalCode}\r\n`);
        socket.destroy();
        // auth_stage lives on the span ROOT (end) attrs, not only the event —
        // ScopeDB aggregates 401s by root attrs and must not have to crack the
        // event payload to slice by stage (o11y review, Leiysky).
        span.end("ok", {
          attrs: {
            outcome: "rejected",
            reason: result.reason,
            principal_kind: result.principalKind,
            auth_stage: result.stage,
            ...(cachedRejection ? { rejection_cached: true } : {}),
            // #triage:#602 B2: which Computer a refused key proved to be, so "still retrying with a
            // revoked key" is tellable from "not running". Ids and the revoke time only; absent when
            // the key matched no Computer (never guessed).
            ...rejectedSubjectTraceAttrs(result.subject),
            ...traceAttrs,
            ...argon2VerifyTraceAttrs(argon2Stats),
          },
        });
        return;
      }

      // #432 handshake stop (services/computerHandshakeStop.ts), flag
      // computer_version_stop_refused_v1: a machine refused below the version
      // floor with no accepted connection for N days is answered 401 with the
      // reason Computers 1.0.4-1.0.52 and 1.0.x daemons take as final, so
      // they stop reconnecting. Legacy keys of 0.x or unknown daemons are
      // exempt (they may never stop). Decided from the row auth just loaded
      // (no query); the flag is read only for such a machine. With the flag
      // off the same decision is only counted and traced (`mode=shadow`), so
      // the impact is visible before it is turned on. Here, after
      // verification, since only the verified row says so: a key still in its
      // 60 s 409 window above reaches this on its next handshake. A handshake
      // that names a supported version (Computer 1.54.0+) goes on as today,
      // and its accepted `ready` clears the refusal. Not remembered as a
      // rejection: that header can turn it into an accept.
      const machineRow = result.machine;
      if (stoppedRefusedMachine(machineRow, Date.now(), readStopRefusedAfterMs())) {
        const enforced = await isComputerVersionStopRefusedEnabled();
        if (handshakeSettled) return;
        const mode = enforced ? "enforced" : "shadow";
        const stopOutcome = handshakeStopOutcome(result.principalKind, machineRow.daemonVersion);
        const headerVersion = supportedHandshakeComputerVersion(request.headers[COMPUTER_VERSION_HANDSHAKE_HEADER]);
        // Versions as stored on the row (the refused Computer version, as
        // refusedComputerVersionOf reads it), for traces only: never labels.
        const stopAttrs = {
          handshake_stop: stopOutcome,
          mode,
          machine_id: machineRow.id,
          server_id: machineRow.serverId,
          computer_version: machineRow.computerVersion?.trim().slice(0, 64) || "",
          daemon_version: machineRow.daemonVersion?.trim().slice(0, 64) || "",
        };
        if (handshakeStopExempt(stopOutcome)) {
          // A legacy key of a 0.x (never stops) or unknown daemon: parked at
          // `ready` as today, only counted.
          computerHandshakeStopsTotal.inc({ outcome: stopOutcome, mode });
          span.addEvent("handshake_stop.exempt", { outcome: "exempt", ...stopAttrs });
        } else if (headerVersion) {
          computerHandshakeStopUnblockedTotal.inc({ outcome: stopOutcome, mode });
          span.addEvent("handshake_stop.unblocked", { outcome: "unblocked", ...stopAttrs, header_computer_version: headerVersion });
        } else {
          const slockReason = result.principalKind === "computer" ? "computer_revoked" : "legacy_machine_key_migrated";
          computerHandshakeStopsTotal.inc({ outcome: stopOutcome, mode });
          // The event the `ready` refusal records, on this auth span; in
          // shadow mode the 401 it would have sent.
          span.addEvent("server.computer.version_refused", {
            surface: "handshake_stop",
            reason: machineRow.computerVersion?.trim() ? "computer_version_unsupported" : "computer_version_unknown",
            slock_reason: slockReason,
            ...stopAttrs,
          });
          if (enforced) {
            handshakeSettled = true;
            clearPreUpgradeTimer();
            socket.write(`HTTP/1.1 401 Unauthorized\r\nSlock-Reason: ${slockReason}\r\n\r\n`);
            socket.destroy();
            // Its own reason on the span, so these stops never count as revoked
            // keys or migrated legacy keys; the header value is `slock.reason`.
            span.end("ok", {
              attrs: {
                outcome: "refused",
                reason: "computer_version_stopped",
                "slock.reason": slockReason,
                principal_kind: result.principalKind,
                handshake_stop: stopOutcome,
                machine_id: machineRow.id,
                server_id: machineRow.serverId,
                ...traceAttrs,
                ...argon2VerifyTraceAttrs(argon2Stats),
              },
            });
            return;
          }
        }
      }

      if (handshakeSettled) return;
      handshakeSettled = true;
      clearPreUpgradeTimer();

      if (fingerprint) void recordMachineConnectVerified(fingerprint);

      if (socket.destroyed || !socket.writable) {
        span.end("ok", {
          attrs: {
            outcome: "aborted",
            reason: "client_closed_before_upgrade",
            principal_kind: result.principalKind,
            machine_id: result.machine.id,
            server_id: result.machine.serverId,
            ...traceAttrs,
            ...argon2VerifyTraceAttrs(argon2Stats),
          },
        });
        return;
      }

      span.addEvent("auth.accepted", {
        outcome: "accepted",
        principal_kind: result.principalKind,
        server_id: result.machine.serverId,
        machine_id: result.machine.id,
        ...traceAttrs,
        ...(result.computerId ? { computer_id: result.computerId } : {}),
      });
      span.end("ok", {
        attrs: {
          outcome: "accepted",
          principal_kind: result.principalKind,
          machine_id: result.machine.id,
          server_id: result.machine.serverId,
          ...traceAttrs,
          ...argon2VerifyTraceAttrs(argon2Stats),
        },
      });

      // slock_long_connections_by_ingress: decided once from the upgrade
      // request, kept on the connection so its removal decrements the same
      // series. Metric only: never on the span.
      const ingressLabels = ingressMetricLabels(upgradeIngressRequest(request));
      wss.handleUpgrade(request, socket, head, (ws) => {
        if (fingerprint) bindMachineConnectFingerprint(ws, fingerprint);
        wss.emit("connection", ws, result.machine, traceContext, result.principalKind, ingressLabels, result.computerKeyFingerprint ?? null);
      });
    } catch (err) {
      clearPreUpgradeTimer();
      if (handshakeSettled) return;
      handshakeSettled = true;
      console.error("Machine WebSocket upgrade error:", err);
      span.addEvent("auth.exception", {
        outcome: "error",
        reason: "exception",
        auth_stage: "exception",
        error_class: errorClassOf(err),
        ...traceAttrs,
      });
      // Closed-set reason/stage on the root so an exploded auth path is
      // queryable/alertable the same way every other outcome is.
      span.end("error", {
        attrs: { outcome: "error", reason: "exception", auth_stage: "exception", ...traceAttrs, ...argon2VerifyTraceAttrs(argon2Stats) },
      });
      try {
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
      } catch {
        // socket already torn down
      }
    }
  };

  const handleUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    void onUpgrade(request, socket, head).catch(() => {
      if (!socket.destroyed) socket.destroy();
    });
  };

  wss.on("connection", (
    ws: WebSocket,
    machine: any,
    traceContext?: MachineConnectTraceContext,
    principalKind: MachineConnectionPrincipalKind = "unknown",
    ingressLabels: IngressMetricLabels | null = null,
    computerKeyFingerprint: string | null = null,
  ) => {
    let contextSent = true;
    const connectionEpochId = newMachineConnectionEpochId(machine.id);
    void runMachineWsStep("server.machine_ws.connection_setup", { machine_id: machine.id }, async () => {
      try {
        sendAuthenticatedMachineContext(ws, {
          machineId: machine.id,
          serverId: machine.serverId,
          connectionEpochId,
        });
      } catch (err) {
        console.error(`[Machine ${machine.id}] Failed to send authenticated context:`, err);
        traceLifecycleError(machine.id, "context_send_threw", err);
        try {
          ws.close(1011, "machine_context_send_failed");
        } catch {
          // The socket is already closed.
        }
        contextSent = false;
        return "error";
      }
      try {
        await orchestrator.registerMachine(machine.id, machine.serverId, ws, traceContext, principalKind, connectionEpochId, ingressLabels, computerKeyFingerprint);
        return "ok";
      } catch (err) {
        console.error(`[Machine ${machine.id}] Registration failed:`, err);
        traceLifecycleError(machine.id, "registration_threw", err);
        return "error";
      }
    });
    // The context send above runs before the first await, so contextSent is
    // already final here.
    if (!contextSent) return;

    ws.on("message", (data: Buffer) => {
      // A parked version-refused socket (agentOrchestrator
      // refuseUnsupportedComputerAtReady) is answered by its registry only.
      if (orchestrator.isParkedRefusedSocket(ws)) return;
      void runMachineWsStep("server.machine_ws.message", { machine_id: machine.id }, async () => {
        let msg: MachineToServerMessage;
        try {
          msg = JSON.parse(data.toString());
        } catch (err) {
          console.error(`[Machine ${machine.id}] Invalid message:`, err);
          traceLifecycleError(machine.id, "message_parse_threw", err);
          return "error";
        }
        try {
          await runWithPoolHolder(machineWsPoolHolder(msg), () => orchestrator.handleMachineMessage(machine.id, msg, ws));
          return "ok";
        } catch (err) {
          console.error(`[Machine ${machine.id}] Message handling failed:`, err);
          traceLifecycleError(machine.id, "message_handling_threw", err);
          return "error";
        }
      });
    });

    const handleDisconnect = (
      cause: "socket_close" | "socket_error",
      details: Parameters<AgentOrchestrator["handleMachineDisconnect"]>[2],
    ) => {
      // The refusal that parked this socket already released the machine; its
      // close later is not a disconnect of the machine (which may have a
      // newer connection by then).
      if (orchestrator.isParkedRefusedSocket(ws)) return;
      const attrs: Record<string, string | number> = { machine_id: machine.id, cause };
      if (details?.closeCode !== undefined) attrs.close_code = details.closeCode;
      void runMachineWsStep("server.machine_ws.disconnect", attrs, async () => {
        try {
          await orchestrator.handleMachineDisconnect(machine.id, ws, details);
          return "ok";
        } catch (err) {
          console.error(`[Machine ${machine.id}] Disconnect handling failed:`, err);
          traceLifecycleError(machine.id, "disconnect_handling_threw", err);
          return "error";
        }
      });
    };

    ws.on("close", (code, reasonBuffer) => {
      handleDisconnect("socket_close", {
        cause: "socket_close",
        closeCode: code,
        closeReason: reasonBuffer.toString("utf8"),
      });
    });

    ws.on("error", (err: Error) => {
      console.error(`[Machine ${machine.id}] WebSocket error:`, err);
      handleDisconnect("socket_error", {
        cause: "socket_error",
        errorMessage: err.message,
      });
    });
  });

  return {
    wss,
    handleUpgrade,
    close() {
      wss.close();
    },
  };
}

/**
 * Convenience wrapper for standalone tests that attach `/daemon/connect` directly to
 * `server` (production mounts through `lib/httpUpgradeRouter.ts`).
 */
export function setupMachineWebSocket(
  server: http.Server,
  orchestrator: AgentOrchestrator,
  tracer: Tracer | null = null,
  options: CreateMachineWebSocketOptions = {},
): WebSocketServer {
  const handle = createMachineWebSocketUpgradeHandler(orchestrator, tracer, options);
  server.on("upgrade", handle.handleUpgrade);
  return handle.wss;
}
