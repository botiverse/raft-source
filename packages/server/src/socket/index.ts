import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { errorClassOf, recordTraceEvent, safeAddTraceEvent } from "../tracing/semanticTrace";
import type http from "node:http";
import type { CorsOptions } from "cors";
import {
  AGENT_ACTIVITY_SUBSCRIBE_EVENT,
  AGENT_ACTIVITY_SUBSCRIBE_MAX_IDS,
  AGENT_ACTIVITY_SUBSCRIBED_EVENT,
  AGENT_ACTIVITY_SUBSCRIPTIONS_CAPABILITY,
  AGENT_ACTIVITY_UNSUBSCRIBE_EVENT,
  agentActivityCapableServerRoom,
  agentActivityRoom,
  asServerId,
  isSubConversationType,
  SOCKET_NOT_SERVER_MEMBER_ERROR,
  SOCKET_SSO_REQUIRED_ERROR,
  socketHandshakeCapabilities,
} from "@botiverse/raft-shared";
import { hostname } from "node:os";
import { Server, type Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { verifyActiveAccessTokenWithAccount, verifyToken } from "../middleware/auth";
import { isRedisAvailable, getRedisPub, getRedisSub } from "../redis";
import * as serverService from "../services/serverService";
import * as channelService from "../services/channelService";
import * as agentService from "../services/agentService";
import type { AgentFinder } from "../services/agentMemberListPolicy";
import * as messageService from "../services/messageService";
import { longConnectionsByIngress, socketConnectedClients, socketDisconnects } from "../metrics";
import { INGRESSES, ingressMetricLabels, requestIngress, upgradeIngressRequest } from "../lib/requestIngress";
import { attachSyncHandlers } from "./syncResume";
import { attachHeartbeatScopesHandler, type HeartbeatScopesController } from "./heartbeatScopes";
import { isSocketClientKind, parseSocketClientKind, SOCKET_CLIENT_KINDS, socketClientKindRoom, socketServerGuestsRoom, socketUserServerRoom, type SocketClientKind } from "./platformScope";
import { fanoutWithAck } from "./fanout";
import { attachPresenceActivityHandler } from "./presenceEvents";
import { registerNotificationSocketServer } from "../services/notifications/dispatcher";
import { onSocketAccessRevoked, type SocketAccessRevocation } from "./accessRevocation";
import { socketsFailingSso, SSO_SOCKET_RECHECK_MS } from "../services/sso/ssoEnforcement";
import { isDraining, recordDrainRefusal } from "../services/drainState";
import {
  admitWebHandshake,
  RECONNECT_ADMISSION_REFUSAL_REASON,
  RECONNECT_ADMISSION_RETRY_AFTER_SECONDS,
  type WebRecoveryLease,
  webAdmissionGate,
} from "../services/reconnectAdmission";
import { ipKeyGenerator } from "express-rate-limit";
import { clientIpForRateLimit } from "../lib/clientIpForRateLimit";
import { publishLocalChannelUpdate } from "../services/channelRealtimeEvents";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { registerThreadFollowerSocketServer, unregisterThreadFollowerSocketServer } from "../services/threadFollowerRealtimeService";
import { registeredObjectKind } from "../apps/firstPartyApps";
import { attachObjectWatchHandlers, type ObjectWatchResolver } from "./objectWatch";
import { scheduleCodexRealtimeCallerDisconnectCheck } from "../services/agentCodexRealtimeService";

const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * `object:watch`'s check (socket/objectWatch.ts): the registered kind's own
 * read rule (AppObjectKind.watch) as the socket's person in its server; a
 * kind that registered none is never watched.
 */
const resolveObjectWatch: ObjectWatchResolver = async (kind, viewer, ref) => {
  const watch = registeredObjectKind(kind)?.objectKind.watch;
  if (!watch) return null;
  return watch({ userId: viewer.userId, serverId: asServerId(viewer.serverId), sessionFamilyId: viewer.sessionFamilyId }, ref);
};
const socketHost = hostname();

type SocketHandshakeAuth =
  | { ok: true; token: string; serverId: string | null; clientKind: SocketClientKind }
  | { ok: false; reason: "auth_not_object" | "token_missing" | "server_id_invalid" | "client_kind_invalid" };

export function parseSocketHandshakeAuth(value: unknown): SocketHandshakeAuth {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "auth_not_object" };
  }

  const input = value as Record<string, unknown>;
  if (typeof input.token !== "string" || input.token.trim() === "") {
    return { ok: false, reason: "token_missing" };
  }

  if (input.serverId === undefined || input.serverId === null) {
    const clientKind = parseSocketClientKind(input.clientKind);
    if (!clientKind) return { ok: false, reason: "client_kind_invalid" };
    return { ok: true, token: input.token, serverId: null, clientKind };
  }
  if (typeof input.serverId !== "string" || input.serverId.trim() === "") {
    return { ok: false, reason: "server_id_invalid" };
  }

  const clientKind = parseSocketClientKind(input.clientKind);
  if (!clientKind) return { ok: false, reason: "client_kind_invalid" };
  return { ok: true, token: input.token, serverId: input.serverId, clientKind };
}

export function stripSocketTraceMetadata(value: unknown, depth = 0): unknown {
  if (depth > 20) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripSocketTraceMetadata(item, depth + 1));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(input)) {
    if (key === "_trace") continue;
    output[key] = stripSocketTraceMetadata(child, depth + 1);
  }
  return output;
}

/** The connect-time member room lookup retries from this, doubling, up to the max (plus jitter). */
export const MEMBER_ROOM_JOIN_RETRY_BASE_MS = 1_000;
export const MEMBER_ROOM_JOIN_RETRY_MAX_MS = 60_000;
/** Emitted once when the first member room lookup fails: the socket is degraded until `rooms:joined`. */
export const SOCKET_ROOMS_JOIN_FAILED_EVENT = "rooms:join_failed";

/** The wait before retry `failures` (1-based): exponential, capped, with jitter in [50%, 100%]. */
export function memberRoomJoinRetryDelayMs(failures: number, random: () => number = Math.random): number {
  const capped = Math.min(MEMBER_ROOM_JOIN_RETRY_BASE_MS * 2 ** (failures - 1), MEMBER_ROOM_JOIN_RETRY_MAX_MS);
  return Math.round(capped * (0.5 + random() * 0.5));
}

type MemberRoomSocket = {
  readonly connected: boolean;
  join(room: string): unknown;
  emit(event: string, ...args: unknown[]): unknown;
};

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Join every channel and DM room the member belongs to, then emit
 * `rooms:joined` (the client's signal that a gap sync is safe). A failed
 * lookup is retried in the background for the socket's lifetime (1 s
 * doubling to 60 s, with jitter) and the socket stays connected: dropping it
 * would have every client reconnect, and query again, in a loop while the
 * database is slow. The first failure emits `rooms:join_failed` once; the
 * client treats the connection as degraded (no channel `message:new` yet)
 * and re-reads what is on screen on each heartbeat until `rooms:joined`.
 * Stops when the socket disconnects (`signal`).
 */
export async function joinMemberConversationRooms(
  socket: MemberRoomSocket,
  listConversations: () => Promise<Array<{ id: string }>>,
  options: {
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    random?: () => number;
    onAttemptFailed?: (attempt: number, error: unknown) => void;
  } = {},
): Promise<"joined" | "gone"> {
  const sleep = options.sleep ?? sleepUnlessAborted;
  const live = () => socket.connected && !options.signal?.aborted;
  for (let failures = 0; live(); ) {
    try {
      const conversations = await listConversations();
      if (!live()) return "gone";
      for (const conversation of conversations) socket.join(`channel:${conversation.id}`);
      // Signal client that room setup is complete — safe to gap-sync
      socket.emit("rooms:joined");
      return "joined";
    } catch (error) {
      failures += 1;
      options.onAttemptFailed?.(failures, error);
      if (!live()) return "gone";
      if (failures === 1) socket.emit(SOCKET_ROOMS_JOIN_FAILED_EVENT);
      await sleep(memberRoomJoinRetryDelayMs(failures, options.random), options.signal);
    }
  }
  return "gone";
}

/** Every channel type goes through canUserAccessChannel on join:channel;
 * kept as an explicit contract for the socket tests. */
export function requiresSocketChannelAccessCheck(_channelType: string): boolean {
  return true;
}

/** The agent ids of a subscribe/unsubscribe body (`{ agentIds }`): strings only, deduped, at most AGENT_ACTIVITY_SUBSCRIBE_MAX_IDS. */
export function parseAgentActivitySubscriptionIds(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const ids = (value as Record<string, unknown>).agentIds;
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64))].slice(0, AGENT_ACTIVITY_SUBSCRIBE_MAX_IDS);
}

/**
 * Join this socket to the detailed-activity rooms of the agents it may see:
 * only a capable, non-guest member socket, and only agents of its own server
 * that its user may find (agentFindableBy: never a legacy personal assistant
 * row, whose events go to its owner only, agentEventRoom; joint agents keep
 * their stripped projection push). Answers with the ids joined.
 */
export async function subscribeSocketToAgentActivity(
  socket: Pick<Socket, "join" | "emit" | "connected">,
  input: { userId: string; serverId: string | null; serverRole: string | null | undefined; capable: boolean; body: unknown },
  filterAgentIdsInServer: (serverId: string, ids: readonly string[], finder: AgentFinder) => Promise<Set<string>> = agentService.filterAgentIdsInServer,
): Promise<string[]> {
  const ids = parseAgentActivitySubscriptionIds(input.body);
  let joined: string[] = [];
  if (input.serverId && input.capable && input.serverRole !== "guest" && ids.length > 0) {
    try {
      const allowed = await filterAgentIdsInServer(input.serverId, ids, { userId: input.userId });
      joined = ids.filter((id) => allowed.has(id));
    } catch {
      // A failed read fails closed: nothing joined.
      joined = [];
    }
  }
  if (!socket.connected) return [];
  for (const id of joined) socket.join(agentActivityRoom(id));
  socket.emit(AGENT_ACTIVITY_SUBSCRIBED_EVENT, { agentIds: joined });
  return joined;
}

export const SOCKET_DISCONNECTED_EVENT = "server.socket.disconnected";

// Every reason Socket.IO's server gives a "disconnect" listener. Anything else
// is reported as "other", so the attribute stays a short fixed set.
const SOCKET_DISCONNECT_REASONS: ReadonlySet<string> = new Set([
  "transport error",
  "transport close",
  "forced close",
  "ping timeout",
  "parse error",
  "server shutting down",
  "forced server close",
  "client namespace disconnect",
  "server namespace disconnect",
]);

/**
 * Attributes of the trace event for one browser or app socket disconnecting:
 * why, how long it had been connected, what kind of client it was, and which
 * ingress it came in through (#371: tell relayed sockets apart). No user,
 * server or socket id, and no country (that stays metric-only). The Prometheus counter beside it has the totals
 * by reason; this adds the time and the task, so drops can be set against a
 * deploy's drain (`slock.server.drain_started`) per old task.
 */
export function socketDisconnectTraceAttrs(input: {
  reason: unknown;
  transport: unknown;
  clientKind: unknown;
  ingress?: unknown;
  connectedAtMs: number;
  nowMs: number;
}): Record<string, string | number> {
  const reason = typeof input.reason === "string" && SOCKET_DISCONNECT_REASONS.has(input.reason)
    ? input.reason.replaceAll(" ", "_")
    : "other";
  return {
    event_kind: "socket_disconnect",
    reason,
    transport: input.transport === "websocket" || input.transport === "polling" ? input.transport : "other",
    client_kind: isSocketClientKind(input.clientKind) ? input.clientKind : "other",
    ingress: typeof input.ingress === "string" && (INGRESSES as readonly string[]).includes(input.ingress) ? input.ingress : "other",
    connected_ms: Math.max(0, Math.round(input.nowMs - input.connectedAtMs)),
  };
}

/** Sockets this process holds right now, by client kind, as flat trace attributes. */
export function countSocketClients(sockets: Iterable<{ data: { clientKind?: unknown } }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const kind of SOCKET_CLIENT_KINDS) counts[`socket_clients_${kind}`] = 0;
  for (const socket of sockets) {
    const key = `socket_clients_${isSocketClientKind(socket.data.clientKind) ? socket.data.clientKind : "other"}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * Engine.IO middleware: once this task is draining, a NEW session (a request
 * without a `sid`) is refused with 503 at the handshake. The going-away
 * spread only closes the sockets open at drain start, and for a few seconds
 * after it the ALB still routes reconnecting tabs here; a tab accepted then
 * was hard-cut ~190 s later at deregistration expiry, a second drop
 * (deployment thread 3f292dc3). Requests of sessions that already exist keep
 * working until the spread closes them.
 *
 * Refused at the engine level, not with an `io.use` error: socket.io-client
 * does not reconnect after a middleware error, but a failed handshake is a
 * transport connect failure, so the client's reconnection backoff applies
 * and keeps growing (the client never reached "connected", so it does not
 * reset): no connect/close loop against the draining task.
 */
export function refuseSocketHandshakeWhileDraining(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next: (err?: unknown) => void,
): void {
  if (!isDraining() || isExistingEngineSession(req)) {
    next();
    return;
  }
  recordDrainRefusal("socketio");
  refuseHandshake(req, res, "server_draining", "This server is restarting; reconnect");
}

/** A request of an Engine.IO session that already exists (polling, or its upgrade): never refused. */
function isExistingEngineSession(req: http.IncomingMessage): boolean {
  return new URL(req.url ?? "", "http://localhost").searchParams.has("sid");
}

/** 503 with the reason, before any session exists, on either handshake transport. */
function refuseHandshake(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reason: "server_draining" | typeof RECONNECT_ADMISSION_REFUSAL_REASON,
  message: string,
): void {
  const retryAfter = reason === RECONNECT_ADMISSION_REFUSAL_REASON ? `Retry-After: ${RECONNECT_ADMISSION_RETRY_AFTER_SECONDS}\r\n` : "";
  const isUpgrade = (req as http.IncomingMessage & { upgrade?: boolean }).upgrade === true
    || req.headers.upgrade?.toLowerCase() === "websocket";
  if (isUpgrade) {
    // WebSocket-first handshake: Engine.IO hands middlewares a stand-in
    // response whose writeHead is a no-op, so the 503 goes on the raw socket.
    const socket = res.socket;
    if (socket) {
      socket.on("error", () => {});
      if (socket.writable) socket.write(`HTTP/1.1 503 Service Unavailable\r\nSlock-Reason: ${reason}\r\n${retryAfter}Connection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    }
    return;
  }
  res.writeHead(503, {
    "Content-Type": "application/json",
    Connection: "close",
    ...(retryAfter ? { "Retry-After": String(RECONNECT_ADMISSION_RETRY_AFTER_SECONDS) } : {}),
  });
  res.end(JSON.stringify({ code: reason, message }));
}

/**
 * Reconnect admission for browser sessions (services/reconnectAdmission.ts):
 * a NEW Engine.IO session (no `sid`) takes one of this task's web slots, or
 * is refused with 503 `server_busy` when all are taken, the same way and at
 * the same point as a draining task's refusal above, so the client sees a
 * failed connect and keeps backing off. The slot is held by the request
 * (`webRecoveryLeaseOf`) until the session's recovery ends (WebRecoveryLease);
 * a handshake that never becomes a session gives it back at once
 * (`connection_error`) or at the auth cap (3 s), as does one the auth
 * middleware refuses (`gateSocketAuth`). One client IP
 * (`admissionClientKey`) holds at most one slot for a handshake not yet
 * authenticated; a second is refused `server_busy` too. No-op while the gate
 * is off.
 */
export function admitSocketHandshake(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next: (err?: unknown) => void,
): void {
  const gate = webAdmissionGate();
  if (!gate.enabled || req.method === "OPTIONS" || isExistingEngineSession(req) || webRecoveryLeases.has(req)) {
    next();
    return;
  }
  const lease = admitWebHandshake(admissionClientKey(req));
  if (!lease) {
    refuseHandshake(req, res, RECONNECT_ADMISSION_REFUSAL_REASON, "This server is busy reconnecting other sessions; retrying");
    return;
  }
  webRecoveryLeases.set(req, lease);
  next();
}

/**
 * The per-IP key of a handshake for reconnect admission: its
 * clientIpForRateLimit key as the IP rate limiters use it (IPv6 as its /56),
 * but only when that is the visitor's own address. Null when this server
 * cannot tell the visitor from a shared address (a CloudFront edge while
 * production has no origin secret, #353; a direct request): one key would
 * then stand for everyone behind that edge, so only the auth cap bounds such
 * handshakes.
 */
export function admissionClientKey(req: http.IncomingMessage): string | null {
  const ingressRequest = upgradeIngressRequest(req);
  if (requestIngress(ingressRequest).viewerIp === null) return null;
  return ipKeyGenerator(clientIpForRateLimit(ingressRequest));
}

/**
 * The auth middleware's `next`, wrapped for the handshake's admission slot:
 * a refusal (any error) gives the slot back at once. `authenticated()` marks
 * the token's signature verified (the auth cap stops, the no-resume cap
 * starts). A socket that authenticates on an Engine.IO connection whose slot
 * already went back (a second CONNECT after a refusal) runs without one:
 * socket.io-client closes the connection after its only namespace is refused,
 * so its retry is a new handshake and is admitted again.
 */
export function gateSocketAuth(
  recovery: Pick<WebRecoveryLease, "onAuthenticated" | "onAuthRefused"> | null,
  next: (err?: Error) => void,
): { next: (err?: Error) => void; authenticated: () => void } {
  return {
    next: (err) => {
      if (err) recovery?.onAuthRefused();
      next(err);
    },
    authenticated: () => recovery?.onAuthenticated(),
  };
}

/** The admitted handshake request's slot; Engine.IO keeps the same request object as `conn.request` and `socket.request`. */
const webRecoveryLeases = new WeakMap<http.IncomingMessage, WebRecoveryLease>();

export function webRecoveryLeaseOf(req: http.IncomingMessage): WebRecoveryLease | null {
  return webRecoveryLeases.get(req) ?? null;
}

/** `cors`: the API's (webCorsOptions), so a polling preflight is answered as any API path's. */
export function setupSocket(server: http.Server, cors: CorsOptions) {
  // Disable Engine.IO's cross-path 1 s `destroyUpgrade` timer (#wg-live:#67):
  // Raft routes all HTTP upgrades by path through `lib/httpUpgradeRouter.ts`
  // (`/socket.io/`, `/daemon/connect`, `/api/voice/live/v1/stream`), rejecting
  // unknown paths immediately with 404 while each async path enforces its own
  // pre-upgrade handshake timeout.
  const io = new Server(server, { cors, destroyUpgrade: false });
  io.engine.use(refuseSocketHandshakeWhileDraining);
  io.engine.use(admitSocketHandshake);
  // An admitted handshake's slot (admitSocketHandshake) goes back when the
  // session's transport closes, or at once if Engine.IO rejects the request
  // after the middleware (bad transport, protocol, origin).
  io.engine.on("connection", (conn: { request: http.IncomingMessage; once(event: "close", listener: () => void): unknown }) => {
    const lease = webRecoveryLeaseOf(conn.request);
    if (lease) conn.once("close", () => lease.onClosed());
  });
  io.engine.on("connection_error", (error: { req?: http.IncomingMessage }) => {
    if (error.req) webRecoveryLeaseOf(error.req)?.onClosed();
  });

  // Use Redis adapter for multi-replica broadcast when Redis is available
  if (isRedisAvailable()) {
    io.adapter(createAdapter(getRedisPub(), getRedisSub()));
    console.log("[Socket] Redis adapter enabled — multi-replica broadcasts active");
  }
  // The notification dispatcher's socket transports emit on this server.
  registerNotificationSocketServer(io);
  // So does a thread's `thread:followers-updated` when an agent follows it again.
  registerThreadFollowerSocketServer(io);
  server.once("close", () => unregisterThreadFollowerSocketServer(io));

  // Track only pending transports, not a global epoch or permanent per-user
  // tombstones. An unrelated user's revocation cannot poison this handshake.
  const pendingHandshakes = new Set<Socket>();
  const evict = (revocation: SocketAccessRevocation) => {
    const candidates = new Set([...pendingHandshakes, ...io.of("/").sockets.values()]);
    const members = "serverId" in revocation && revocation.scope === "non-members"
      ? new Set(revocation.memberUserIds)
      : null;
    for (const socket of candidates) {
      let affected: boolean;
      if ("serverId" in revocation) {
        affected = socket.data.serverId === revocation.serverId;
        // A handshake that has not resolved its role yet fails closed.
        if (affected && revocation.scope === "guests") affected = socket.data.serverRole === undefined || socket.data.serverRole === "guest";
        if (affected && members) affected = typeof socket.data.userId !== "string" || !members.has(socket.data.userId);
      } else {
        affected = socket.data.userId === revocation.userId
          && (!revocation.familyId || socket.data.familyId === revocation.familyId)
          && (!revocation.entryServerId || socket.data.serverId === revocation.entryServerId);
      }
      if (!affected) continue;
      socket.data.accessRevoked = true;
      if (!socket.connected) continue;
      // The route's own membership-removed emit comes after this close and
      // cannot reach the removed user, so the notice travels with the
      // eviction. It carries only the server id; the close that follows in
      // the same tick keeps revocation immediate.
      if ("userId" in revocation && revocation.removedFromServerId && socket.data.serverId === revocation.removedFromServerId) {
        socket.emit("server:membership-removed", { serverId: revocation.removedFromServerId });
      }
      socket.conn.close();
    }
  };
  io.on("access:revoked", (revocation: SocketAccessRevocation, acknowledge: () => void) => {
    evict(revocation);
    acknowledge();
  });
  const unsubscribeRevocation = onSocketAccessRevoked(async (revocation) => {
    evict(revocation);
    await fanoutWithAck(io, "access:revoked", revocation);
  });
  server.once("close", unsubscribeRevocation);
  // Require SSO (RFC 083 §6.2): this replica's own sockets, re-checked every few minutes.
  const ssoRecheck = setInterval(() => {
    const live = [...io.of("/").sockets.values()].filter((socket) => typeof socket.data.userId === "string" && typeof socket.data.familyId === "string");
    void socketsFailingSso(live.map((socket) => ({ socket, userId: socket.data.userId as string, familyId: socket.data.familyId as string })))
      .then((failing) => { for (const { socket } of failing) socket.conn.close(); })
      .catch((error) => console.error("[Socket] SSO re-check failed:", serializeErrorForLog(error)));
  }, SSO_SOCKET_RECHECK_MS);
  ssoRecheck.unref();
  server.once("close", () => clearInterval(ssoRecheck));
  io.on("channel:publish", async (
    channel: { id: string; serverId: string },
    acknowledge: (result: { ok: boolean }) => void,
  ) => {
    try {
      await publishLocalChannelUpdate(io, channel);
      acknowledge({ ok: true });
    } catch (error) {
      console.error("[Socket] Channel publication failed:", serializeErrorForLog(error));
      // Socket.IO handlers run outside request-scoped trace roots, so outside
      // one this is a deliberate no-op (same tradeoff as agentPermalinkRender).
      safeAddTraceEvent("socket.channel_publish.failed", () => ({
        event_kind: "socket_channel_publish",
        outcome: "error",
        reason: "publish_threw",
        error_class: errorClassOf(error),
      }));
      acknowledge({ ok: false });
    }
  });

  // Auth middleware — verify JWT + server membership
  io.use(async (socket, nextAfterAuth) => {
    // Reconnect admission: a refusal below gives the handshake's slot back at once.
    const admission = gateSocketAuth(webRecoveryLeaseOf(socket.request), nextAfterAuth);
    const next = admission.next;
    const auth = parseSocketHandshakeAuth(socket.handshake.auth);
    if (!auth.ok) {
      return next(new Error("Authentication required"));
    }
    const { token, serverId, clientKind } = auth;

    try {
      // Establish the signed identity synchronously before any DB await, so
      // revocation during live-token validation can find this pending socket.
      const identity = verifyToken(token);
      if (identity.type !== "access") return next(new Error("Invalid token type"));
      // A token we signed: past the auth cap. The checks below hit PG and keep the slot.
      admission.authenticated();
      socket.data.userId = identity.sub;
      socket.data.familyId = identity.familyId;
      socket.data.serverId = serverId;
      pendingHandshakes.add(socket);
      socket.conn.once("close", () => pendingHandshakes.delete(socket));
      const verified = await verifyActiveAccessTokenWithAccount(token, { ssoFresh: true });
      const payload = verified?.payload ?? null;
      if (!payload) {
        pendingHandshakes.delete(socket);
        return next(new Error("Invalid or expired token"));
      }

      socket.data.userId = payload.sub;
      socket.data.serverId = serverId;
      socket.data.clientKind = clientKind;
      socket.data.familyId = payload.familyId;

      // Verify server membership if serverId provided
      if (serverId) {
        const member = await serverService.isMember(serverId, payload.sub);
        if (!member) {
          pendingHandshakes.delete(socket);
          return next(new Error(SOCKET_NOT_SERVER_MEMBER_ERROR));
        }
        socket.data.serverRole = await getActorServerRoleInServer(serverId, "user", payload.sub);
      }
      // Require SSO (RFC 083 §6.2), for every socket of the person (its user room carries every
      // Server's DMs and thread replies): refused here, and closed when the SSO sign-in stops counting.
      if (verified!.ssoRequiredBy) {
        pendingHandshakes.delete(socket);
        return next(new Error(SOCKET_SSO_REQUIRED_ERROR));
      }
      socket.data.ssoExpiresAt = verified!.ssoExpiresAt?.getTime() ?? null;

      if (socket.data.accessRevoked) {
        pendingHandshakes.delete(socket);
        return next(new Error("Authentication changed; reconnect required"));
      }
      next();
    } catch (error) {
      // The client-visible error stays the generic one; the real failure is
      // logged and traced first so a throw here is not silently misreported
      // as an expired token. Socket.IO handshakes run outside request-scoped
      // trace roots, so the trace event is a deliberate no-op outside one
      // (same tradeoff as agentPermalinkRender).
      console.error("[Socket] Auth middleware validation failed:", serializeErrorForLog(error));
      safeAddTraceEvent("socket.auth.failed", () => ({
        event_kind: "socket_auth",
        outcome: "error",
        reason: "auth_validation_threw",
        error_class: errorClassOf(error),
      }));
      pendingHandshakes.delete(socket);
      next(new Error("Invalid or expired token"));
    }
  });

  io.on("connection", (socket) => {
    // Socket.IO schedules connection after middleware completion. An eviction
    // can run in that gap, before the socket enters the namespace registry.
    pendingHandshakes.delete(socket);
    if (socket.data.accessRevoked) {
      socket.conn.close();
      return;
    }
    const ssoExpiresAt = typeof socket.data.ssoExpiresAt === "number" ? socket.data.ssoExpiresAt : null;
    // setTimeout caps at ~24.8 days; a longer max age is re-checked at the next reconnect.
    const ssoTimer = ssoExpiresAt ? setTimeout(() => socket.conn.close(), Math.min(Math.max(0, ssoExpiresAt - Date.now()), 2_147_000_000)) : null;
    socket.use((packet, next) => {
      for (let idx = 1; idx < packet.length; idx += 1) {
        packet[idx] = stripSocketTraceMetadata(packet[idx]);
      }
      next();
    });

    const connectedAtMs = Date.now();
    const transport = socket.conn.transport.name; // "websocket" or "polling"
    socketConnectedClients.labels(transport).inc();
    // Decided once from the handshake request; the disconnect below
    // decrements this same series. Country is metric only, never on a span;
    // the ingress alone also goes on the disconnect event.
    const ingressLabels = { kind: "app", ...ingressMetricLabels(upgradeIngressRequest(socket.request)) };
    longConnectionsByIngress.labels(ingressLabels).inc();

    // Track transport upgrades (polling → websocket)
    socket.conn.on("upgrade", (newTransport: { name: string }) => {
      socketConnectedClients.labels(transport).dec();
      socketConnectedClients.labels(newTransport.name).inc();
    });

    const { userId, serverId, clientKind, serverRole } = socket.data;
    const agentActivityCapable = socketHandshakeCapabilities(socket.handshake.auth).has(AGENT_ACTIVITY_SUBSCRIPTIONS_CAPABILITY);
    const userRoom = `user:${userId}`;
    const clientKindRoom = socketClientKindRoom(userId, clientKind);

    // Join per-user room for targeted cross-replica operations (e.g. socketsJoin for new DMs/threads)
    socket.join(userRoom);
    socket.join(clientKindRoom);
    console.info("[Socket] user_rooms_joined", {
      host: socketHost,
      socketId: socket.id,
      serverId,
      clientKind,
      userRoom,
      clientKindRoom,
    });

    // Guests receive resource-scoped events only. The server room carries
    // metadata for public channels that may be hidden from them.
    if (serverId) {
      // Guests get their own room so publication paths that authorize per
      // socket (channelRealtimeEvents) can still reach every connection of
      // the server without exposing the server-room broadcasts to them.
      socket.join(serverRole === "guest" ? socketServerGuestsRoom(serverId) : `server:${serverId}`);
      socket.join(socketUserServerRoom(userId, serverId));
      // A client that declared the capability gets coarse agent state here
      // and detailed activity only for the agents it subscribes to.
      if (serverRole !== "guest" && agentActivityCapable) socket.join(agentActivityCapableServerRoom(serverId));

      // Join all channels and DMs so the client receives message:new for unread tracking
      const roomJoin = new AbortController();
      socket.once("disconnect", () => roomJoin.abort());
      void joinMemberConversationRooms(socket, async () => {
        const [chans, dms] = await Promise.all([
          channelService.listChannels(serverId, userId),
          channelService.listDMChannels(serverId, userId),
        ]);
        return [...chans, ...dms];
      }, {
        signal: roomJoin.signal,
        onAttemptFailed: (attempt, err) => {
          console.error("[Socket] Failed to join channel rooms:", { attempt, socketId: socket.id, serverId, error: serializeErrorForLog(err) });
        },
      });
    }

    // P0: Session resume — client sends last known seq (and its sync horizon),
    // server replays missed messages; `sync:horizon` returns the current
    // horizon. Contract and paging rule: ./syncResume.ts.
    attachSyncHandlers(socket, { userId, serverId, clientKind, recovery: webRecoveryLeaseOf(socket.request) });

    // P2 + #proj-frontend:#138: Application-layer heartbeat with server max seq
    // and optional per-visible-scope max seqs (Redis/memory only; zero DB reads on tick).
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatScopes: HeartbeatScopesController | null = null;
    if (serverId) {
      messageService.startMaxSeqRedisSync(serverId);
      heartbeatScopes = attachHeartbeatScopesHandler(socket, {
        serverId,
        getMaxSeq: messageService.getMaxSeq,
        getChannelMaxSeqs: messageService.getChannelMaxSeqs,
        readChannelMaxSeqFromDb: messageService.readChannelMaxSeqFromDb,
        seedChannelMaxSeq: messageService.seedChannelMaxSeq,
        authorizeScope: async (channelId) => {
          const channel = await channelService.getChannel(channelId);
          if (!channel || channel.serverId !== serverId) return null;
          if (!(await channelService.canUserAccessChannel(channelId, userId, serverId))) return null;
          if (channel.type === "joint") {
            const resolved = await channelService.resolveChannelAccess({ serverId, channelId });
            return resolved?.kind === "joint"
              ? { channelId, storageChannelId: resolved.canonicalChannelId }
              : null;
          }
          if (isSubConversationType(channel.type)) {
            const projection = await channelService.getJointThreadProjectionByLocalThread(channelId, serverId);
            return { channelId, storageChannelId: projection?.canonicalThreadChannelId ?? channelId };
          }
          return { channelId, storageChannelId: channelId };
        },
      });
      heartbeatTimer = setInterval(() => {
        void heartbeatScopes?.emitHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
    }

    // Acknowledges every join attempt with `channel:joined` or `channel:join_denied`
    // ({ channelId }). Rooms joined here (thread rooms, rooms of channels the user
    // is not a member of) are not covered by `rooms:joined`.
    // `channel:joined` means only that this socket is now in `channel:<id>` and will
    // receive every later broadcast TO THAT ROOM. It does not say what is broadcast
    // there: thread replies reach `channel:<threadId>` only when the parent is a
    // public channel (messageService); under a private/dm/joint parent they go to
    // the followers' `user:<id>` rooms instead. Clients must combine the ack with
    // that rule (mobile treats it as a delivery signal for public-parent threads only).
    socket.on("join:channel", async (channelId: string) => {
      if (typeof channelId !== "string" || !serverId) return;
      let joined = false;
      try {
        if (await channelService.canUserAccessChannel(channelId, userId, serverId) && socket.connected) {
          socket.join(`channel:${channelId}`);
          joined = true;
        }
      } catch {
        // Malformed IDs and failed authorization reads must fail closed.
      }
      if (socket.connected) socket.emit(joined ? "channel:joined" : "channel:join_denied", { channelId });
    });

    socket.on("leave:channel", (channelId: string) => {
      socket.leave(`channel:${channelId}`);
    });

    socket.on(AGENT_ACTIVITY_SUBSCRIBE_EVENT, (body: unknown) => {
      void subscribeSocketToAgentActivity(socket, { userId, serverId, serverRole, capable: agentActivityCapable, body });
    });

    socket.on(AGENT_ACTIVITY_UNSUBSCRIBE_EVENT, (body: unknown) => {
      for (const id of parseAgentActivitySubscriptionIds(body)) socket.leave(agentActivityRoom(id));
    });

    // An open page's object (an Artifact's viewer): its rooms, after the app's read check (./objectWatch.ts).
    attachObjectWatchHandlers(socket, { userId, serverId: serverId ?? null, sessionFamilyId: typeof socket.data.familyId === "string" ? socket.data.familyId : null }, resolveObjectWatch);

    // Agent read progress was removed (agent_read_progress_v0, #raft-feature-flag:#9).
    // Older web and desktop clients still send these; accept and ignore them.
    // They never needed an answer: the flag was off, and they ignore one.
    socket.on("read_progress:watch", () => {});
    socket.on("read_progress:unwatch", () => {});

    attachPresenceActivityHandler(socket, { userId, clientKind });

    socket.on("disconnect", (reason) => {
      if (ssoTimer) clearTimeout(ssoTimer);
      socketConnectedClients.labels(socket.conn.transport.name).dec();
      longConnectionsByIngress.labels(ingressLabels).dec();
      socketDisconnects.labels(reason).inc();
      // Handlers here run outside a request's trace root, so this is recorded
      // as an event of its own. It must never throw into the cleanup below.
      try {
        recordTraceEvent(SOCKET_DISCONNECTED_EVENT, socketDisconnectTraceAttrs({
          reason,
          transport: socket.conn.transport.name,
          clientKind,
          ingress: ingressLabels.ingress,
          connectedAtMs,
          nowMs: Date.now(),
        }));
      } catch (error) {
        console.warn("[Socket] Failed to record disconnect trace event:", serializeErrorForLog(error));
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      heartbeatScopes?.dispose();
      heartbeatScopes = null;
      if (serverId) {
        messageService.stopMaxSeqRedisSync(serverId);
      }
      void scheduleCodexRealtimeCallerDisconnectCheck(io, userId);
    });
  });

  return io;
}
