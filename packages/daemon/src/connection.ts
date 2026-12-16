import type { ClientRequest, IncomingMessage } from "node:http";
import WebSocket from "ws";
import {
  clearClockTimeout,
  currentTimeMs,
  errorClassOf,
  MACHINE_DUPLICATE_CONNECTION_CLOSE_CODE,
  MACHINE_DUPLICATE_CONNECTION_CLOSE_REASON,
  HANDSHAKE_REFUSAL_CODE_HEADER,
  MACHINE_DUPLICATE_CONNECTION_HELD_CLOSE_REASON,
  MACHINE_WS_MAX_PAYLOAD_BYTES,
  noopTracer,
  setClockTimeout,
  type ActiveSpan,
  type ServerToMachineMessage,
  type MachineToServerMessage,
  type TraceContext,
  type TraceStatus,
  type Tracer,
  RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER,
  RAFT_SERVER_CAPABILITIES_HEADER,
} from "@botiverse/raft-shared";
import { logger } from "./logger";
import { carriedAcrossReconnect, sendsBeforeReady } from "./preReadyFrames";
import { buildWebSocketOptions } from "./proxy";

type WebSocketOptions = import("ws").ClientOptions;
type AgentActivityMessage = Extract<MachineToServerMessage, { type: "agent:activity" }>;

export type DaemonConnectionControlPlaneTraceEvent =
  | "daemon.connection.disconnected"
  | "daemon.connection.reconnect_scheduled"
  | "daemon.connection.connected";

export interface DaemonConnectionTraceClassification {
  kind: "control_plane";
  eventClass: "control_plane_reconnect";
  traceEvent: DaemonConnectionControlPlaneTraceEvent;
  shouldAffectRuntimeState: false;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: Buffer) => void): unknown;
  on(event: "close", listener: (code: number, reasonBuffer: Buffer) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "unexpected-response", listener: (request: ClientRequest, response: IncomingMessage) => void): unknown;
  /** task #1268: the 101 response, emitted by `ws` before `open`; carries `RAFT_SERVER_CAPABILITIES_HEADER`. */
  on(event: "upgrade", listener: (response: IncomingMessage) => void): unknown;
}

/** task #1268: parse the space/comma-separated capability header value(s); unknown shapes yield []. */
export function parseServerCapabilitiesHeader(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(" ") : value ?? "";
  return [...new Set(raw.split(/[\s,]+/).map((token) => token.trim()).filter(Boolean))];
}

export const systemClock: Clock = {
  now: currentTimeMs,
  setTimeout: setClockTimeout,
  clearTimeout: clearClockTimeout,
};

export interface ConnectionOptions {
  serverUrl: string;
  apiKey: string;
  /**
   * task #432: the Computer's version, sent on the upgrade request as
   * `RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER`. Omitted when unknown (standalone daemon).
   */
  computerVersion?: string | null;
  onMessage: (msg: ServerToMachineMessage) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onHandshakeRejected?: (event: { statusCode: number; reason: string | null; code?: string | null }) => void;
  onTraceEvent?: (name: string, attrs?: Record<string, unknown>, status?: TraceStatus, parent?: TraceContext | null) => void;
  /** Records the connect attempt span and the inbound message span. Default: noop. */
  tracer?: Tracer;
  /** Override inbound watchdog timeout for testing. Default: 70_000 ms. */
  inboundWatchdogMs?: number;
  /** Override WebSocket connect-attempt timeout for testing. Default: 30_000 ms. */
  connectTimeoutMs?: number;
  /** Override minimum reconnect delay for testing. Default: 1_000 ms. */
  minReconnectDelayMs?: number;
  /** Maximum encoded UTF-8 byte size for a single outbound WS frame. Default: `MACHINE_WS_MAX_PAYLOAD_BYTES`. */
  maxPayloadBytes?: number;
  /** Override WebSocket constructor for testing. Default: ws.WebSocket. */
  wsFactory?: (url: string, options?: WebSocketOptions) => WebSocketLike;
  /** Override proxy env resolution for testing. Default: process.env. */
  proxyEnv?: NodeJS.ProcessEnv;
  /** Override clock / timer primitives for deterministic tests. */
  clock?: Clock;
  /**
   * Maps the current backoff to the actual reconnect delay. Default: full
   * jitter over max(backoff, RECONNECT_SPREAD_MS). Tests pin it to the backoff.
   */
  reconnectDelayFor?: (backoffMs: number) => number;
}

// A deploy stops a server task and drops every daemon connected to it at the
// same instant. Without jitter they all come back on the same schedule
// (1s, 2s, 4s…), and their reconnect work lands on the shared database pooler
// together: 2026-09-26 ~04:59Z, ~30s fleet-wide stall right after a release.
// Full jitter spreads each reconnect uniformly over the window; the first window
// is at least RECONNECT_SPREAD_MS so a mass disconnect is spread over seconds.
const RECONNECT_SPREAD_MS = 5_000;

function jitteredReconnectDelay(backoffMs: number): number {
  return Math.floor(Math.random() * Math.max(backoffMs, RECONNECT_SPREAD_MS));
}

// #proj-raft-computer:#162: the Server's admission signals.
/** The Server refused this Computer's `ready` (version floor, invalid daemon instance id). */
const READY_REFUSED_CLOSE_CODE = 4005;
/** WebSocket 1013 Try Again Later: the Server had no ready slot (`admission_wait_timeout`, `admission_queue_full`). */
const TRY_AGAIN_LATER_CLOSE_CODE = 1013;
/** A 1013 carries no Retry-After; wait at least the Server's own `server_busy` hint (5 s) before the jitter. */
const TRY_AGAIN_LATER_MIN_DELAY_MS = 5_000;
/** Handshake refusals whose Retry-After is honoured (409 version refusal, 429 rate limit, 503 busy/draining). */
const RETRY_AFTER_STATUS_CODES: ReadonlySet<number> = new Set([409, 429, 503]);
/** A Retry-After longer than this is capped, so a bad header cannot park a Computer for hours. */
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

const ASCTIME_FORM = 2;
const HTTP_DATE_PATTERNS: readonly RegExp[] = [
  // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  // obsolete RFC 850: Sunday, 06-Nov-94 08:49:37 GMT
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  // obsolete asctime: Sun Nov  6 08:49:37 1994
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/,
];

/**
 * RFC 9110 §10.2.3 Retry-After: delta-seconds or an HTTP-date, as milliseconds
 * from `nowMs`, capped at MAX_RETRY_AFTER_MS. Null when absent or invalid; a
 * date already past is 0.
 */
export function parseRetryAfterMs(value: string | string[] | undefined, nowMs: number): number | null {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!raw) return null;
  let ms: number;
  if (/^\d+$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    // Only the three HTTP-date forms (RFC 9110 §5.6.7); Date.parse alone accepts junk like "foo 2030".
    const form = HTTP_DATE_PATTERNS.findIndex((pattern) => pattern.test(raw));
    if (form < 0) return null;
    // asctime names no zone; HTTP dates are always GMT, never the host's local time.
    const at = Date.parse(form === ASCTIME_FORM ? `${raw} GMT` : raw);
    if (!Number.isFinite(at)) return null;
    ms = at - nowMs;
  }
  if (!Number.isFinite(ms)) return null;
  return Math.min(Math.max(0, Math.round(ms)), MAX_RETRY_AFTER_MS);
}

/** Why the next reconnect waits what it waits (`reason` on `daemon.connection.reconnect_scheduled`). */
type ReconnectReason =
  /** An accepted (or never-refused) connection closed: backoff reset, as before. */
  | "disconnected"
  /** 1001 `server_draining`: backoff reset, so the drain spread's 0-5 s jitter is unchanged. */
  | "server_draining"
  /** 4005: the Server refused the `ready`; the backoff keeps growing. */
  | "ready_refused"
  /** 1013: no admission slot; the backoff keeps growing, plus TRY_AGAIN_LATER_MIN_DELAY_MS. */
  | "try_again_later"
  /** `/daemon/connect` answered with a non-101; Retry-After (409/429/503) is a floor. */
  | "handshake_refused"
  /** The attempt failed before the socket opened (network error, connect timeout). */
  | "connect_failed";

interface NextReconnect {
  reason: ReconnectReason;
  /** Waited before the jittered backoff (Retry-After, or the 1013 minimum). */
  floorMs: number;
  retryAfterMs: number | null;
  statusCode: number | null;
  closeCode: number | null;
}

// The server sends a ping every 30 s. If the daemon receives nothing for
// INBOUND_WATCHDOG_MS it sends an application-level probe before forcing a
// TCP-level reset. Healthy idle links can answer the probe instead of churning.
const INBOUND_WATCHDOG_MS = 70_000;
const CONNECT_TIMEOUT_MS = 30_000;
const LEGACY_MACHINE_KEY_MIGRATED_REASON = "legacy_machine_key_migrated";

/**
 * #431: 401 handshake refusals only a person can undo: the server was deleted,
 * or a legacy key matches nothing or its registrant left the server
 * (packages/server/src/routes/daemon.ts). Not terminal (a re-added registrant
 * makes the key work again), but retrying every few seconds cannot help: on
 * 2026-12-07 35 machines sent 107k `server_not_found` handshakes and
 * `machine_key_invalid` ~49k.
 */
const PERSISTENT_HANDSHAKE_REFUSAL_REASONS: ReadonlySet<string> = new Set(["server_not_found", "machine_key_invalid"]);

function isTerminalMigratedKeyRejection(statusCode: number, reason: string | null): boolean {
  return statusCode === 401 && reason === LEGACY_MACHINE_KEY_MIGRATED_REASON;
}

function normalizeHandshakeReason(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[a-z0-9_:-]{1,80}$/i.test(trimmed)) return "invalid_header";
  return trimmed;
}

/** The `/daemon/connect` upgrade request headers: the key, plus the Computer version when known (task #432). */
export function handshakeRequestHeaders(apiKey: string, computerVersion: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  const version = computerVersion?.trim();
  if (version) headers[RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER] = version;
  return headers;
}

// CloudFront names the edge location (PoP) that served a request, e.g.
// `NRT57-P7`. Fleet-wide 1006 waves are suspected to follow particular PoPs,
// so connect and disconnect traces carry it. Absent (direct or local
// connection) -> null; anything that is not a short PoP code -> invalid_header.
const CLOUDFRONT_POP_HEADER = "x-amz-cf-pop";

function normalizeCfPopHeader(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[a-z0-9-]{1,32}$/i.test(trimmed)) return "invalid_header";
  return trimmed;
}

function durationMsBucket(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms === 0) return "0";
  if (ms <= 1_000) return "1s";
  if (ms <= 10_000) return "1s-10s";
  if (ms <= 30_000) return "10s-30s";
  if (ms <= 60_000) return "30s-60s";
  if (ms <= 120_000) return "60s-120s";
  return "120s+";
}

export function classifyDaemonConnectionTraceEvent(
  name: string,
  attrs: Record<string, unknown> | undefined,
): DaemonConnectionTraceClassification | null {
  if (name === "daemon.connection.reconnect_scheduled") {
    return {
      kind: "control_plane",
      eventClass: "control_plane_reconnect",
      traceEvent: name,
      shouldAffectRuntimeState: false,
    };
  }

  if (name === "daemon.connection.disconnected" && attrs?.reconnecting === true) {
    return {
      kind: "control_plane",
      eventClass: "control_plane_reconnect",
      traceEvent: name,
      shouldAffectRuntimeState: false,
    };
  }

  if (
    name === "daemon.connection.connected" &&
    typeof attrs?.reconnect_attempt === "number" &&
    attrs.reconnect_attempt > 0
  ) {
    return {
      kind: "control_plane",
      eventClass: "control_plane_reconnect",
      traceEvent: name,
      shouldAffectRuntimeState: false,
    };
  }

  return null;
}

/** One held `agent:credential:restored` per agent and reason. */
function credentialRestoredKey(msg: Extract<MachineToServerMessage, { type: "agent:credential:restored" }>): string {
  return `${msg.agentId}\u0000${msg.reason}`;
}

/**
 * What `send` did with a frame: put it on the socket, kept it to send later
 * (`held`; see DaemonConnection.send's `onLeave`), or dropped it.
 */
export type OutboundSendResult = "sent" | "held" | "dropped";
/** How a held frame left the hold: written to the socket, or dropped (socket closed, hold full, disconnect). */
export type HeldFrameFate = "sent" | "dropped";

/**
 * #185: the hold of frames off the server's pre-ready list (preReadyFrames.ts)
 * is bounded by count and by serialized size. Normally it holds a handful of
 * frames for the seconds between socket open and `ready`; the bound is for a
 * ready that does not come (a hung await before it) while timers and agents
 * keep producing.
 */
export const PRE_READY_HOLD_MAX_FRAMES = 1_000;
export const PRE_READY_HOLD_MAX_BYTES = 4 * 1024 * 1024;

interface PreparedOutboundFrame {
  msg: MachineToServerMessage;
  data: string;
  bytes: number;
}

/**
 * When a request/response frame exceeds the WebSocket `maxPayload` limit after
 * JSON encoding, build a small typed error result so the server caller fails
 * cleanly instead of hanging until timeout or getting disconnected with 1009.
 * Returns `null` for frames with no request/response error shape (caller drops).
 */
export function oversizedOutboundFrameFallback(
  msg: MachineToServerMessage,
  encodedBytes: number,
  maxPayloadBytes: number,
): MachineToServerMessage | null {
  const error = `Encoded frame (${encodedBytes} bytes) exceeds WebSocket max payload (${maxPayloadBytes} bytes)`;
  switch (msg.type) {
    case "agent:diagnostic:session_transcript_result":
      return {
        type: "agent:diagnostic:session_transcript_result",
        agentId: msg.agentId,
        requestId: msg.requestId,
        runtime: msg.runtime,
        sessionId: msg.sessionId,
        reachable: false,
        path: null,
        transcript: null,
        sizeBytes: msg.sizeBytes,
        truncated: false,
        redacted: false,
        tier: msg.tier,
        error,
      };
    case "agent:diagnostic:feedback_transcript_result":
      return {
        type: "agent:diagnostic:feedback_transcript_result",
        agentId: msg.agentId,
        feedbackReportId: msg.feedbackReportId,
        requestId: msg.requestId,
        ...(msg.traceBundleId ? { traceBundleId: msg.traceBundleId } : {}),
        reachable: false,
        error,
      };
    case "agent:workspace:file_content":
      return {
        type: "agent:workspace:file_content",
        agentId: msg.agentId,
        requestId: msg.requestId,
        content: null,
        binary: false,
        size: 0,
      };
    case "machine:runtime_models:result":
      return {
        type: "machine:runtime_models:result",
        requestId: msg.requestId,
        outcome: { kind: "error", retryable: false },
        error,
      };
    case "agent:skills:list_result":
      return {
        type: "agent:skills:list_result",
        agentId: msg.agentId,
        ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
        global: [],
        workspace: [],
        unavailable: { reason: "payload_too_large" },
      };
    default:
      return null;
  }
}

interface HeldFrame {
  msg: MachineToServerMessage;
  /** Serialized once, when it was produced: the hold sends what was sent to it. */
  data: string;
  /** UTF-8 size of `data`, counted against PRE_READY_HOLD_MAX_BYTES. */
  bytes: number;
  order: number;
  onLeave?: (fate: HeldFrameFate) => void;
}

type OutboundDisposition =
  | { kind: "queued"; agentId: string; launchIdPresent: boolean; replacedPending: boolean }
  | { kind: "superseded" }
  | { kind: "not_replayable" };

export class DaemonConnection {
  /** task #1268: server capabilities read from the current connection's 101 response header. */
  private handshakeServerCapabilitiesValue: string[] = [];
  get handshakeServerCapabilities(): readonly string[] {
    return this.handshakeServerCapabilitiesValue;
  }
  /** CloudFront PoP from the current connection's handshake response; null when absent. */
  private cfPopValue: string | null = null;
  get cfPop(): string | null {
    return this.cfPopValue;
  }
  private ws: WebSocketLike | null = null;
  private options: ConnectionOptions;
  private readonly clock: Clock;
  private readonly tracer: Tracer;
  private readonly maxPayloadBytes: number;
  private reconnectTimer: unknown = null;
  private watchdogTimer: unknown = null;
  private connectTimeoutTimer: unknown = null;
  private reconnectDelay: number;
  private readonly maxReconnectDelay = 30000;
  /**
   * Task #374: the server closed this connection as the older of two that use
   * the same machine key. Reconnecting every few seconds would only be refused
   * again (or, against an older server, kick the other process off), so wait
   * this long instead; never stop reconnecting, the other process may exit.
   */
  static readonly DUPLICATE_RECONNECT_DELAY_MS = 5 * 60_000;
  /** How long a duplicate close keeps "refused while the other holds the key" on the long delay. */
  static readonly DUPLICATE_MEMORY_MS = 30 * 60_000;
  private duplicateClosedAt: number | null = null;
  private nextReconnectDelayOverrideMs: number | null = null;
  /** #162: set by the handshake refusal / close that ends an attempt, read by scheduleReconnect. */
  private nextReconnect: NextReconnect | null = null;
  private shouldConnect = true;
  private reconnectAttempt = 0;
  private connectAttempt: ConnectAttemptSpan | null = null;
  private lastDroppedSendLogAt = 0;
  private lastQueuedSendLogAt = 0;
  private lastInboundAt: number | null = null;
  private lastInboundMessageKind: string | null = null;
  private inboundProbeInFlight = false;
  private readonly pendingActivityByAgent = new Map<string, AgentActivityMessage>();
  private readonly pendingSessionInvalidationByAgent = new Map<
    string,
    Extract<MachineToServerMessage, { type: "agent:session:invalidate" }>
  >();
  /**
   * RFC 069 §8: the latest status per agent is replayed after a reconnect, so
   * the server's view of whether a runtime exists never depends on activity.
   */
  private readonly pendingStatusByAgent = new Map<string, Extract<MachineToServerMessage, { type: "agent:status" }>>();
  /**
   * The latest `agent:runtime:ready` per agent (newest launch wins), held
   * and replayed like status: the server ends a failed-start streak only on
   * it, and the failures it would end are themselves replayed.
   */
  private readonly pendingRuntimeReadyByAgent = new Map<string, Extract<MachineToServerMessage, { type: "agent:runtime:ready" }>>();
  /**
   * Reconciler step 4b: `agent:credential:restored` per agent and reason
   * (latest kept), held and replayed in order with that agent's status and
   * activity: the server lifts a wake block on it, and the runtime error that
   * set the block may itself be held or replayed.
   */
  private readonly pendingCredentialRestored = new Map<string, Extract<MachineToServerMessage, { type: "agent:credential:restored" }>>();
  /**
   * When each held frame was queued. A readiness frame has no client
   * sequence, and a daemon-local restart or a per-turn continuation reuses
   * the launch, so ready(L) and a failure of L can come in either order; the
   * replay keeps the order they were produced.
   */
  private readonly enqueueOrder = new WeakMap<MachineToServerMessage, number>();
  private nextEnqueueOrder = 0;
  /**
   * RFC 069 §8: the socket this daemon has sent `ready` on. The server learns
   * the connection's daemon instance id and capabilities from `ready`; before
   * that it takes a status frame as unsequenced and lets activity drive agent
   * state (legacy). So status and activity are held (latest per agent) until
   * `ready` has gone out on the current socket.
   */
  private readySentOn: WebSocketLike | null = null;
  /**
   * #431: the same persistent refusal for this long switches to the long
   * delay. The server answers a repeat refusal from a 10-minute cache
   * (machineConnectRateLimit.ts), so this spans three of its verdicts: one
   * wrong verdict (a failed hash check, a registrant briefly removed) is not
   * enough.
   */
  static readonly PERSISTENT_REFUSAL_CONFIRM_MS = 30 * 60_000;
  /** #431: the reconnect delay once a persistent refusal is confirmed, ±10% jitter. */
  static readonly PERSISTENT_REFUSAL_RECONNECT_DELAY_MS = 30 * 60_000;
  /** #431: the persistent refusal answered since the last open, and since when. */
  private persistentRefusal: { reason: string; firstAtMs: number; longDelay: boolean } | null = null;
  /**
   * #185: every other frame off the server's pre-ready list, held in arrival
   * order while the current socket has no `ready` sent on it (and, for the
   * carried types, while there is no socket). Flushed right after the ready,
   * merged with the latest-per-agent holds above by arrival order.
   */
  private heldFrames: HeldFrame[] = [];
  private heldBytes = 0;
  private readonly latestObservedLaunchIdByAgent = new Map<string, string>();

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.tracer = options.tracer ?? noopTracer;
    this.maxPayloadBytes = Math.max(1024, Math.floor(options.maxPayloadBytes ?? MACHINE_WS_MAX_PAYLOAD_BYTES));
    this.reconnectDelay = options.minReconnectDelayMs ?? 1000;
  }

  connect() {
    this.shouldConnect = true;
    if (this.reconnectTimer) return;
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) return;
    this.doConnect();
  }

  disconnect() {
    this.shouldConnect = false;
    this.dropHeldFrames(() => true, "disconnect_requested");
    this.pendingActivityByAgent.clear();
    this.pendingStatusByAgent.clear();
    this.pendingRuntimeReadyByAgent.clear();
    this.pendingCredentialRestored.clear();
    this.pendingSessionInvalidationByAgent.clear();
    this.clearWatchdog();
    this.clearConnectTimeout();
    if (this.reconnectTimer) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // The socket handlers ignore events once `this.ws` is cleared, so end a
    // pending connect attempt here.
    this.connectAttempt?.end("cancelled", { outcome: "disconnect_requested" });
    this.connectAttempt = null;
    if (this.ws) {
      logger.info("[Daemon] Disconnect requested");
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Send a frame to the server, or hold it until it may go.
   *
   * #185: a frame whose type is not on the server's pre-ready list
   * (preReadyFrames.ts) never goes on a socket before this daemon's `ready`
   * has: the server would drop it. It is held, in arrival order, and written
   * right after the ready (flushHeldUntilReady). The hold is bounded
   * (PRE_READY_HOLD_MAX_FRAMES / _BYTES; full: the oldest held frame that is
   * not carried across a reconnect is dropped first). A socket that closes
   * before its ready keeps the carried types for the next one and drops the
   * rest; with no socket the carried types are held too.
   *
   * `onLeave` is called once, later, exactly when the result is `held`: when
   * the frame is written (`sent`) or dropped. Senders that start an ack or
   * resend timer start it then, not at `send`, so a hold never eats into it.
   * Not called for `agent:status` / `agent:activity` / `agent:runtime:ready`
   * / `agent:credential:restored`, which are coalesced latest-per-agent.
   */
  send(msg: MachineToServerMessage, onLeave?: (fate: HeldFrameFate) => void): OutboundSendResult {
    if (
      this.ws?.readyState === WebSocket.OPEN
      && (msg.type === "agent:status" || msg.type === "agent:activity" || msg.type === "agent:runtime:ready" || msg.type === "agent:credential:restored")
      && this.readySentOn !== this.ws
    ) {
      const prepared = this.encodeOutboundFrame(msg);
      if (!prepared) return "dropped";
      this.observeLaunchIdentity(prepared.msg);
      const disposition = this.queueReplayableMessage(prepared.msg);
      this.trace(disposition.kind === "queued" ? "daemon.connection.outbound_queued" : "daemon.connection.outbound_dropped", {
        outbound_message_kind: prepared.msg.type,
        ...(disposition.kind === "queued"
          ? {
              agentId: disposition.agentId,
              launch_id_present: disposition.launchIdPresent,
              replaced_pending: disposition.replacedPending,
            }
          : { reason: "superseded_launch" }),
        ws_ready_state: this.ws.readyState,
        held_until_ready: true,
      });
      return disposition.kind === "queued" ? "held" : "dropped";
    }
    if (this.ws?.readyState === WebSocket.OPEN && this.readySentOn !== this.ws && !sendsBeforeReady(msg.type)) {
      const prepared = this.encodeOutboundFrame(msg);
      if (!prepared) return "dropped";
      this.observeLaunchIdentity(prepared.msg);
      this.holdFrame(prepared, onLeave);
      return "held";
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      const prepared = this.encodeOutboundFrame(msg);
      if (!prepared) return "dropped";
      const outbound = prepared.msg;
      this.observeLaunchIdentity(outbound);
      if (outbound.type === "agent:activity") {
        this.pendingActivityByAgent.delete(outbound.agentId);
      }
      if (outbound.type === "agent:status") {
        this.pendingStatusByAgent.delete(outbound.agentId);
      }
      if (outbound.type === "agent:runtime:ready") {
        this.pendingRuntimeReadyByAgent.delete(outbound.agentId);
      }
      if (outbound.type === "agent:credential:restored") {
        this.pendingCredentialRestored.delete(credentialRestoredKey(outbound));
      }
      if (outbound.type === "agent:session:invalidate") {
        this.pendingSessionInvalidationByAgent.delete(outbound.agentId);
      }
      this.ws.send(prepared.data);
      this.traceActivitySent(outbound, "websocket_open");
      if (outbound.type === "ready") {
        this.readySentOn = this.ws;
        this.flushHeldUntilReady(this.ws);
      }
      return "sent";
    }

    this.observeLaunchIdentity(msg);
    // Not after disconnect(): there is no next socket to carry it to.
    if (carriedAcrossReconnect(msg.type) && this.shouldConnect) {
      const prepared = this.encodeOutboundFrame(msg);
      if (!prepared) return "dropped";
      this.holdFrame(prepared, onLeave);
      return "held";
    }
    const disposition = this.queueReplayableMessage(msg);
    const now = this.clock.now();

    // Three outcomes, three names (task #1129 observability): a replayable
    // message (agent:activity, agent:session:invalidate) is QUEUED — the
    // latest per agent is kept and replayed on reconnect — a replayable one
    // for a superseded launch is dropped as stale, and anything else is
    // dropped because it has no replay path. The old single "Dropping
    // outbound" line made a queued activity frame read as lost evidence.
    if (disposition.kind === "queued") {
      if (now - this.lastQueuedSendLogAt > 5000) {
        this.lastQueuedSendLogAt = now;
        logger.info(`[Daemon] Queued outbound ${msg.type} for replay while disconnected (latest per agent kept)`);
      }
      this.trace("daemon.connection.outbound_queued", {
        outbound_message_kind: msg.type,
        agentId: disposition.agentId,
        launch_id_present: disposition.launchIdPresent,
        replaced_pending: disposition.replacedPending,
        ws_ready_state: this.ws?.readyState ?? null,
      });
      return "held";
    }
    if (disposition.kind === "not_replayable" && now - this.lastDroppedSendLogAt > 5000) {
      this.lastDroppedSendLogAt = now;
      logger.warn(`[Daemon] Dropping outbound message while disconnected (no replay path): ${msg.type}`);
    }
    this.trace("daemon.connection.outbound_dropped", {
      outbound_message_kind: msg.type,
      reason: disposition.kind === "superseded" ? "superseded_launch" : "not_replayable",
      ws_ready_state: this.ws?.readyState ?? null,
    });
    return "dropped";
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** The socket is open and this daemon's `ready` has gone out on it: every frame type is sent at once. */
  get readySent(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.readySentOn === this.ws;
  }

  /** #185: frames held until ready (or for the next socket); for tests and diagnostics. */
  get heldFrameCount(): number {
    return this.heldFrames.length;
  }

  private encodeOutboundFrame(msg: MachineToServerMessage): PreparedOutboundFrame | null {
    const data = JSON.stringify(msg);
    const bytes = Buffer.byteLength(data, "utf8");
    if (bytes <= this.maxPayloadBytes) {
      return { msg, data, bytes };
    }
    const fallback = oversizedOutboundFrameFallback(msg, bytes, this.maxPayloadBytes);
    if (fallback) {
      const fallbackData = JSON.stringify(fallback);
      const fallbackBytes = Buffer.byteLength(fallbackData, "utf8");
      if (fallbackBytes <= this.maxPayloadBytes) {
        logger.warn(
          `[Daemon] Outbound ${msg.type} frame (${bytes} bytes) exceeds ${this.maxPayloadBytes}-byte WebSocket limit; sending error result instead`,
        );
        this.trace("daemon.connection.outbound_dropped", {
          outbound_message_kind: msg.type,
          reason: "payload_too_large",
          payload_bytes: bytes,
          max_payload_bytes: this.maxPayloadBytes,
          fallback_sent: true,
          ws_ready_state: this.ws?.readyState ?? null,
        });
        return { msg: fallback, data: fallbackData, bytes: fallbackBytes };
      }
    }
    logger.warn(
      `[Daemon] Dropping oversized outbound ${msg.type} frame (${bytes} bytes > ${this.maxPayloadBytes}-byte WebSocket limit)`,
    );
    this.trace("daemon.connection.outbound_dropped", {
      outbound_message_kind: msg.type,
      reason: "payload_too_large",
      payload_bytes: bytes,
      max_payload_bytes: this.maxPayloadBytes,
      fallback_sent: false,
      ws_ready_state: this.ws?.readyState ?? null,
    });
    return null;
  }

  private holdFrame(prepared: PreparedOutboundFrame, onLeave: ((fate: HeldFrameFate) => void) | undefined) {
    const order = this.nextEnqueueOrder++;
    const { msg, data, bytes } = prepared;
    this.heldFrames.push({ msg, data, bytes, order, ...(onLeave ? { onLeave } : {}) });
    this.heldBytes += bytes;
    this.trace("daemon.connection.outbound_queued", {
      outbound_message_kind: msg.type,
      ws_ready_state: this.ws?.readyState ?? null,
      held_until_ready: true,
      held_count: this.heldFrames.length,
    });
    this.enforceHoldBound();
  }

  /**
   * Over PRE_READY_HOLD_MAX_FRAMES or _BYTES: drop held frames, oldest first,
   * until it fits; a type carried across reconnects only once none other is
   * left. The frame just held is never the one dropped (a single frame over
   * the byte bound is kept alone). Each drop is traced and counted
   * (`daemon.connection.outbound_dropped`, reason `pre_ready_hold_full`) and
   * its `onLeave` told, so a resend timer starts.
   */
  private enforceHoldBound() {
    const dropped: HeldFrame[] = [];
    while (
      this.heldFrames.length > 1
      && (this.heldFrames.length > PRE_READY_HOLD_MAX_FRAMES || this.heldBytes > PRE_READY_HOLD_MAX_BYTES)
    ) {
      const candidates = this.heldFrames.length - 1;
      let index = this.heldFrames.findIndex((held, i) => i < candidates && !carriedAcrossReconnect(held.msg.type));
      if (index < 0) index = 0;
      const [held] = this.heldFrames.splice(index, 1);
      this.heldBytes -= held!.bytes;
      dropped.push(held!);
    }
    if (dropped.length === 0) return;
    const now = this.clock.now();
    if (now - this.lastDroppedSendLogAt > 5000) {
      this.lastDroppedSendLogAt = now;
      logger.warn(`[Daemon] Outbound hold before ready is full (${PRE_READY_HOLD_MAX_FRAMES} frames / ${PRE_READY_HOLD_MAX_BYTES} bytes): dropped the oldest`);
    }
    this.traceHeldDrops(dropped, "pre_ready_hold_full");
    for (const held of dropped) this.notifyLeave(held, "dropped");
  }

  /** Drop the held frames `drops` selects (traced and counted per type), keep the others in order. */
  private dropHeldFrames(drops: (held: HeldFrame) => boolean, reason: "closed_before_ready" | "disconnect_requested") {
    if (this.heldFrames.length === 0) return;
    const dropped = this.heldFrames.filter(drops);
    if (dropped.length === 0) return;
    this.heldFrames = this.heldFrames.filter((held) => !drops(held));
    this.heldBytes = this.heldFrames.reduce((total, held) => total + held.bytes, 0);
    this.traceHeldDrops(dropped, reason);
    for (const held of dropped) this.notifyLeave(held, "dropped");
  }

  private traceHeldDrops(dropped: readonly HeldFrame[], reason: "pre_ready_hold_full" | "closed_before_ready" | "disconnect_requested" | "flush_failed") {
    const countByType = new Map<string, number>();
    for (const held of dropped) countByType.set(held.msg.type, (countByType.get(held.msg.type) ?? 0) + 1);
    for (const [type, count] of countByType) {
      this.trace("daemon.connection.outbound_dropped", {
        outbound_message_kind: type,
        reason,
        message_count: count,
        held_until_ready: true,
        held_count: this.heldFrames.length,
      });
    }
  }

  /** A sender's `onLeave` never breaks the hold (the other frames' callbacks still run). */
  private notifyLeave(held: HeldFrame, fate: HeldFrameFate) {
    if (!held.onLeave) return;
    try {
      held.onLeave(fate);
    } catch (err) {
      logger.warn(`[Daemon] Held ${held.msg.type} ${fate}: its sender's callback failed (${errorClassOf(err)})`);
    }
  }

  /**
   * The current socket closed (or was given up) before or after its ready:
   * whatever is still held was never written. The carried types wait for the
   * next socket; the rest is dropped.
   */
  private settleHeldFramesOnSocketLoss() {
    this.dropHeldFrames((held) => !carriedAcrossReconnect(held.msg.type), "closed_before_ready");
  }

  private doConnect() {
    if (!this.shouldConnect) return;
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) return;

    const wsUrl = this.options.serverUrl.replace(/^http/, "ws") + "/daemon/connect";
    const wsOptions = {
      ...buildWebSocketOptions(wsUrl, this.options.proxyEnv ?? process.env),
      headers: handshakeRequestHeaders(this.options.apiKey, this.options.computerVersion),
    };

    logger.info(`[Daemon] Connecting to ${this.options.serverUrl}...`);
    if (wsOptions?.agent) {
      logger.info("[Daemon] Using configured proxy for WebSocket connection");
    }
    const connectStartedAt = this.clock.now();
    const connectAttempt = new ConnectAttemptSpan(this.tracer.startSpan("daemon.connection.connect", {
      surface: "daemon",
      kind: "client",
      startTimeMs: connectStartedAt,
      attrs: {
        reconnect_attempt: this.reconnectAttempt,
        server_url_present: Boolean(this.options.serverUrl),
        proxy_present: Boolean(wsOptions?.agent),
      },
    }));
    this.connectAttempt = connectAttempt;

    const ws: WebSocketLike = this.options.wsFactory ? this.options.wsFactory(wsUrl, wsOptions) : new WebSocket(wsUrl, wsOptions);
    this.ws = ws;
    // task #1268: capabilities are per connection; a previous connection's header
    // must never describe this one.
    this.handshakeServerCapabilitiesValue = [];
    this.cfPopValue = null;
    let handshakeRejected = false;
    let opened = false;
    // An attempt that ends without a more specific reason failed before it opened.
    this.nextReconnect = null;
    ws.on("upgrade", (response) => {
      if (this.ws !== ws) return;
      this.handshakeServerCapabilitiesValue = parseServerCapabilitiesHeader(response.headers[RAFT_SERVER_CAPABILITIES_HEADER]);
      this.cfPopValue = normalizeCfPopHeader(response.headers[CLOUDFRONT_POP_HEADER]);
    });
    this.armConnectTimeout(ws, connectStartedAt, connectAttempt);

    ws.on("open", () => {
      if (this.ws !== ws) return;
      if (!this.shouldConnect) {
        // disconnect() was called before open fired
        connectAttempt.end("cancelled", { outcome: "disconnect_requested" });
        return;
      }
      this.clearConnectTimeout();
      logger.info(`[Daemon] Connected to server${this.cfPopLogField()}`);
      this.reconnectAttempt = 0;
      this.persistentRefusal = null;
      // #162: the backoff is no longer reset here. An open is not an accepted
      // `ready`: the Server may still refuse it (4005) or close it for lack of
      // an admission slot (1013), and resetting on open kept refused
      // Computers in a fast loop. The close handler resets it for every other
      // close of an opened socket (the Server sends no ready acknowledgement).
      opened = true;
      this.markInbound("websocket_open");
      this.resetWatchdog();
      connectAttempt.end("ok", {
        outcome: "connected",
        cf_pop: this.cfPopValue,
        inbound_watchdog_ms: this.options.inboundWatchdogMs ?? INBOUND_WATCHDOG_MS,
      });
      this.flushPendingSessionInvalidations(ws);
      // Pending status/activity replay waits for `ready` (see readySentOn).
      this.options.onConnect();
    });

    ws.on("message", (data: Buffer) => {
      if (this.ws !== ws) return;
      let msg: ServerToMachineMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch (err) {
        this.markInbound("invalid_json");
        this.resetWatchdog();
        logger.error("[Daemon] Invalid message from server", err);
        this.trace("daemon.connection.invalid_message", {
          error_class: errorClassOf(err),
          last_inbound_message_kind: "invalid_json",
        }, "error");
        return;
      }
      this.markInbound(msg.type);
      this.resetWatchdog();
      if (msg.type === "ping") {
        this.dispatchInbound(msg);
        return;
      }
      // The span covers only the synchronous handler call. It is not made
      // active, so async work started by the handler does not attach to it.
      const span = this.tracer.startSpan("daemon.connection.inbound", {
        surface: "daemon",
        kind: "consumer",
        attrs: { inbound_message_kind: msg.type },
      });
      const errorClass = this.dispatchInbound(msg);
      if (errorClass) {
        span.end("error", { attrs: { error_class: errorClass } });
      } else {
        span.end("ok");
      }
    });

    ws.on("close", (code, reasonBuffer) => {
      if (this.ws !== ws) return;
      connectAttempt.end("cancelled", { outcome: "closed", close_code: code });
      this.ws = null;
      this.clearConnectTimeout();
      this.clearWatchdog();
      const reason = reasonBuffer.toString("utf8");
      logger.warn(
        `[Daemon] Disconnected from server (code=${code}, reason=${JSON.stringify(reason)}, reconnecting=${this.shouldConnect}${this.cfPopLogField()})`,
      );
      this.trace("daemon.connection.disconnected", {
        close_code: code,
        close_reason_present: Boolean(reason),
        reconnecting: this.shouldConnect,
        reconnect_attempt: this.reconnectAttempt,
        last_inbound_message_kind: this.lastInboundMessageKind,
        last_inbound_age_ms_bucket: this.lastInboundAgeBucket(),
        cf_pop: this.cfPopValue,
      }, this.shouldConnect ? "cancelled" : "ok");
      if (code === MACHINE_DUPLICATE_CONNECTION_CLOSE_CODE) this.noteDuplicateMachineClose(reason);
      if (opened) this.noteOpenedSocketClose(code);
      // Before onDisconnect: a dropped frame's onLeave may start a resend
      // timer that the owner's own disconnect handling then resets.
      this.settleHeldFramesOnSocketLoss();
      this.options.onDisconnect();
      this.scheduleReconnect();
    });

    ws.on("unexpected-response", (_request, response) => {
      if (this.ws !== ws) return;
      this.clearConnectTimeout();
      handshakeRejected = true;
      const reason = normalizeHandshakeReason(response.headers["slock-reason"]);
      // The listed code beside the reason, where the Server sends one (HANDSHAKE_REFUSAL_CODE_HEADER).
      const code = normalizeHandshakeReason(response.headers[HANDSHAKE_REFUSAL_CODE_HEADER.toLowerCase()]);
      const statusCode = response.statusCode ?? 0;
      const reasonText = `${reason ? `, slock_reason=${reason}` : ""}${code ? `, slock_refusal_code=${code}` : ""}`;
      this.cfPopValue = normalizeCfPopHeader(response.headers[CLOUDFRONT_POP_HEADER]);
      logger.error(`[Daemon] WebSocket handshake rejected (status=${statusCode}${reasonText}${this.cfPopLogField()})`);
      this.trace("daemon.connection.handshake_rejected", {
        status_code: statusCode,
        slock_reason_present: Boolean(reason),
        slock_reason: reason,
        slock_refusal_code: code,
        cf_pop: this.cfPopValue,
      }, "error", connectAttempt.context);
      connectAttempt.end("error", { outcome: "handshake_rejected", status_code: statusCode });
      if (isTerminalMigratedKeyRejection(statusCode, reason)) {
        // The server has permanently retired this legacy key. Retrying cannot
        // recover, and a stale/copy host may not have local Computer state for
        // the startup migration guard to recognize. Stop the connection loop
        // here and point the user to the server-aware install/setup commands.
        this.shouldConnect = false;
        logger.error(
          "[Daemon] This legacy machine key was already migrated to Raft Computer. " +
            "Reconnects are stopped because this key cannot authenticate again.\n" +
            "Stop and disable this legacy raft-daemon process. In Raft, open this offline Computer and choose " +
            '"raft-computer: command not found? Install or re-run setup" to copy the install and setup commands for this server.',
        );
        this.trace("daemon.connection.reconnect_stopped", {
          status_code: statusCode,
          slock_reason: reason,
          terminal: true,
        }, "error");
      }
      this.notePersistentRefusal(statusCode, reason);
      // Task #374: a server that refuses a held duplicate during the handshake
      // answers 409 instead of opening and closing with 4003; it gets the same
      // duplicate handling, so a recently displaced loser keeps its long delay.
      if (statusCode === 409 && reason !== null && reason === MACHINE_DUPLICATE_CONNECTION_HELD_CLOSE_REASON) {
        this.noteDuplicateMachineClose(reason);
      }
      // #162: the Server's Retry-After on a refused handshake is a floor for the next attempt.
      const retryAfterMs = RETRY_AFTER_STATUS_CODES.has(statusCode)
        ? parseRetryAfterMs(response.headers["retry-after"], this.clock.now())
        : null;
      this.nextReconnect = {
        reason: "handshake_refused",
        floorMs: retryAfterMs ?? 0,
        retryAfterMs,
        statusCode,
        closeCode: null,
      };
      this.options.onHandshakeRejected?.({ statusCode, reason, code });
      response.resume();
      try { ws.terminate(); } catch { /* ignore */ }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      if (handshakeRejected) return;
      logger.error(`[Daemon] WebSocket error: ${err.message}`);
      this.trace("daemon.connection.error", {
        error_class: err.name || "Error",
        cf_pop: this.cfPopValue,
      }, "error", connectAttempt.isOpen ? connectAttempt.context : null);
      connectAttempt.end("error", { outcome: "error", error_class: err.name || "Error" });
      // 'close' will fire after this
    });
  }

  private dispatchInbound(msg: ServerToMachineMessage): string | null {
    try {
      this.options.onMessage(msg);
      return null;
    } catch (err) {
      logger.error(`[Daemon] Failed to handle message from server: ${msg.type}`, err);
      return errorClassOf(err);
    }
  }

  private armConnectTimeout(ws: WebSocketLike, startedAt: number, connectAttempt: ConnectAttemptSpan) {
    this.clearConnectTimeout();
    const ms = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.connectTimeoutTimer = this.clock.setTimeout(() => {
      if (this.ws !== ws) return;
      if (!this.shouldConnect) return;
      if (ws.readyState !== WebSocket.CONNECTING) return;

      this.clearConnectTimeout();
      logger.warn(`[Daemon] WebSocket connection attempt timed out after ${ms}ms — forcing reconnect`);
      this.trace("daemon.connection.handshake_timeout", {
        connect_timeout_ms: ms,
        reconnect_attempt: this.reconnectAttempt,
        connect_age_ms_bucket: durationMsBucket(this.clock.now() - startedAt),
        ws_ready_state: ws.readyState,
        reconnecting: this.shouldConnect,
      }, "error", connectAttempt.context);
      connectAttempt.end("error", { outcome: "handshake_timeout" });

      try {
        ws.terminate();
      } catch (err) {
        // #6248: a throwing terminate() may never emit 'close', which is what
        // clears `this.ws` and schedules the reconnect; without that the daemon
        // stays offline on the dead CONNECTING socket. Do the close handler's
        // part here. Clearing `this.ws` first makes a late 'close' from this
        // socket a no-op, so the reconnect is scheduled once.
        if (this.ws !== ws) return;
        logger.warn(`[Daemon] Terminating the timed-out WebSocket failed (${errorClassOf(err)}) — reconnecting without its close event`);
        this.ws = null;
        this.clearWatchdog();
        this.settleHeldFramesOnSocketLoss();
        this.options.onDisconnect();
        this.scheduleReconnect();
      }
    }, ms);
  }

  /**
   * Task #374. Closed as the duplicate: log it once (this close) and wait the
   * long delay. Refused because the other connection still holds the key: wait
   * the long delay only if this process was itself closed as the duplicate
   * recently; otherwise this is a winner whose own socket dropped, which keeps
   * the normal backoff so it is back within the server's hold window.
   */
  private noteDuplicateMachineClose(reason: string) {
    const now = this.clock.now();
    if (reason === MACHINE_DUPLICATE_CONNECTION_CLOSE_REASON) {
      this.duplicateClosedAt = now;
      logger.error(
        "[Daemon] The server closed this connection: the same machine key is connected from another process. "
        + "Stop the other daemon or give this one its own machine key. "
        + `Reconnecting in ${Math.round(DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS / 60_000)} minutes.`,
      );
      this.nextReconnectDelayOverrideMs = DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS;
    } else {
      const recentlyClosedAsDuplicate = this.duplicateClosedAt !== null
        && now - this.duplicateClosedAt < DaemonConnection.DUPLICATE_MEMORY_MS;
      logger.warn(
        "[Daemon] The server refused this connection: another process holds this machine key"
        + (recentlyClosedAsDuplicate ? "; keeping the long reconnect delay." : "."),
      );
      if (recentlyClosedAsDuplicate) this.nextReconnectDelayOverrideMs = DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS;
    }
    this.trace("daemon.connection.duplicate_machine_close", {
      close_reason: reason === MACHINE_DUPLICATE_CONNECTION_CLOSE_REASON ? "closed_as_duplicate" : "refused_held",
      long_delay: this.nextReconnectDelayOverrideMs !== null,
    });
  }

  /**
   * #431. A 401 `server_not_found` / `machine_key_invalid` answered on every
   * attempt for PERSISTENT_REFUSAL_CONFIRM_MS (no open and no other HTTP
   * answer in between; an attempt with no answer at all keeps the clock) waits
   * about PERSISTENT_REFUSAL_RECONNECT_DELAY_MS between attempts instead of the
   * 30 s backoff cap; logged and traced once when it starts. Never stops: the
   * refusal may be undone. Any other answer (a 429, a 503 while the server
   * drains) starts the clock over, erring toward reconnecting. A Computer
   * runner stops on `server_not_found` after 5 minutes on its own
   * (packages/computer/src/terminalRejectionConfirm.ts); `machine_key_invalid`
   * is only ever sent to legacy keys, which no Computer runner holds.
   */
  private notePersistentRefusal(statusCode: number, reason: string | null) {
    if (statusCode !== 401 || reason === null || !PERSISTENT_HANDSHAKE_REFUSAL_REASONS.has(reason)) {
      this.persistentRefusal = null;
      return;
    }
    const now = this.clock.now();
    if (this.persistentRefusal?.reason !== reason) {
      this.persistentRefusal = { reason, firstAtMs: now, longDelay: false };
      return;
    }
    const refusal = this.persistentRefusal;
    if (now - refusal.firstAtMs < DaemonConnection.PERSISTENT_REFUSAL_CONFIRM_MS) return;
    // ±10%, so machines refused by one fleet-wide verdict do not come back together.
    const longDelayMs = Math.round(DaemonConnection.PERSISTENT_REFUSAL_RECONNECT_DELAY_MS * (0.9 + 0.2 * Math.random()));
    this.nextReconnectDelayOverrideMs = Math.max(this.nextReconnectDelayOverrideMs ?? 0, longDelayMs);
    if (refusal.longDelay) return;
    refusal.longDelay = true;
    logger.error(
      `[Daemon] The server has refused this machine key (${reason}) for ${Math.round((now - refusal.firstAtMs) / 60_000)} minutes. `
        + (reason === "server_not_found"
          ? "The server it belongs to no longer exists: stop this daemon, or set it up again for a server that exists. "
          : "The key is not valid on this server (unknown, or whoever registered it left): stop this daemon, or set it up again with a new key. ")
        + `Retrying every ${Math.round(DaemonConnection.PERSISTENT_REFUSAL_RECONNECT_DELAY_MS / 60_000)} minutes.`,
    );
    this.trace("daemon.connection.persistent_refusal", {
      status_code: statusCode,
      slock_reason: reason,
      refused_for_ms: now - refusal.firstAtMs,
      reconnect_delay_ms: longDelayMs,
    }, "error");
  }

  /**
   * #162. An opened socket closed. 4005 (ready refused) and 1013 (no
   * admission slot) keep the backoff growing; any other close of an opened
   * socket resets it, as an open used to, so an accepted connection that
   * drops (1001 drain included) comes back on the shortest window.
   */
  private noteOpenedSocketClose(code: number) {
    if (code === READY_REFUSED_CLOSE_CODE) {
      this.nextReconnect = { reason: "ready_refused", floorMs: 0, retryAfterMs: null, statusCode: null, closeCode: code };
      return;
    }
    if (code === TRY_AGAIN_LATER_CLOSE_CODE) {
      this.nextReconnect = { reason: "try_again_later", floorMs: TRY_AGAIN_LATER_MIN_DELAY_MS, retryAfterMs: null, statusCode: null, closeCode: code };
      return;
    }
    this.reconnectDelay = this.options.minReconnectDelayMs ?? 1000;
    this.nextReconnect = {
      reason: code === 1001 ? "server_draining" : "disconnected",
      floorMs: 0,
      retryAfterMs: null,
      statusCode: null,
      closeCode: code,
    };
  }

  private scheduleReconnect() {
    if (!this.shouldConnect) return;
    if (this.reconnectTimer) return;

    this.reconnectAttempt += 1;
    const override = this.nextReconnectDelayOverrideMs;
    this.nextReconnectDelayOverrideMs = null;
    const next = this.nextReconnect ?? { reason: "connect_failed", floorMs: 0, retryAfterMs: null, statusCode: null, closeCode: null };
    this.nextReconnect = null;
    const backoffDelayMs = next.floorMs + (this.options.reconnectDelayFor ?? jitteredReconnectDelay)(this.reconnectDelay);
    const delayMs = override === null ? backoffDelayMs : Math.max(override, backoffDelayMs);
    logger.info(`[Daemon] Reconnecting to server in ${delayMs}ms (attempt ${this.reconnectAttempt}, reason=${next.reason}${next.retryAfterMs !== null ? `, retry_after_ms=${next.retryAfterMs}` : ""})`);
    this.trace("daemon.connection.reconnect_scheduled", {
      reconnect_attempt: this.reconnectAttempt,
      delay_ms: delayMs,
      backoff_ms: this.reconnectDelay,
      reason: next.reason,
      floor_ms: next.floorMs,
      // Task #374's duplicate-machine delay when one is set; the wait is max(override_ms, floor + jitter).
      override_ms: override,
      retry_after_ms: next.retryAfterMs,
      status_code: next.statusCode,
      close_code: next.closeCode,
    });
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.doConnect();
    }, delayMs);

    // Exponential backoff
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
  }

  private resetWatchdog() {
    this.clearWatchdog();
    this.inboundProbeInFlight = false;
    this.scheduleWatchdogDeadline();
  }

  private scheduleWatchdogDeadline() {
    const ms = this.options.inboundWatchdogMs ?? INBOUND_WATCHDOG_MS;
    this.watchdogTimer = this.clock.setTimeout(() => {
      if (!this.inboundProbeInFlight && this.ws?.readyState === WebSocket.OPEN) {
        this.inboundProbeInFlight = true;
        logger.info(`[Daemon] No inbound traffic for ${ms / 1000}s — sending liveness probe`);
        this.trace("daemon.connection.inbound_probe_sent", {
          inbound_watchdog_ms: ms,
          last_inbound_message_kind: this.lastInboundMessageKind,
          last_inbound_age_ms_bucket: this.lastInboundAgeBucket(),
          ws_ready_state: this.ws.readyState,
          reconnecting: this.shouldConnect,
          cf_pop: this.cfPopValue,
        });
        try {
          this.ws.send(JSON.stringify({ type: "ping" } satisfies MachineToServerMessage));
        } catch (err) {
          this.trace("daemon.connection.inbound_probe_send_failed", {
            inbound_watchdog_ms: ms,
            error_class: errorClassOf(err),
            ws_ready_state: this.ws?.readyState ?? null,
            reconnecting: this.shouldConnect,
          }, "error");
          try { this.ws?.terminate(); } catch { /* ignore */ }
          return;
        }
        this.scheduleWatchdogDeadline();
        return;
      }

      logger.warn(`[Daemon] No inbound traffic after liveness probe — forcing reconnect${this.cfPopLogField()}`);
      this.trace("daemon.connection.watchdog_timeout", {
        inbound_watchdog_ms: ms,
        probe_in_flight: this.inboundProbeInFlight,
        last_inbound_message_kind: this.lastInboundMessageKind,
        last_inbound_age_ms_bucket: this.lastInboundAgeBucket(),
        ws_ready_state: this.ws?.readyState ?? null,
        reconnecting: this.shouldConnect,
        cf_pop: this.cfPopValue,
      }, "error");
      try { this.ws?.terminate(); } catch { /* ignore */ }
      // The close event will fire and scheduleReconnect() will run.
    }, ms);
  }

  private clearWatchdog() {
    if (this.watchdogTimer) {
      this.clock.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearConnectTimeout() {
    if (this.connectTimeoutTimer) {
      this.clock.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private markInbound(messageKind: string) {
    this.lastInboundAt = this.clock.now();
    this.lastInboundMessageKind = messageKind;
  }

  private queueReplayableMessage(msg: MachineToServerMessage): OutboundDisposition {
    this.enqueueOrder.set(msg, this.nextEnqueueOrder++);
    if (msg.type === "agent:session:invalidate") {
      const latestLaunchId = this.latestObservedLaunchIdByAgent.get(msg.agentId);
      if (msg.launchId && latestLaunchId && msg.launchId !== latestLaunchId) {
        return { kind: "superseded" };
      }
      const replacedPending = this.pendingSessionInvalidationByAgent.has(msg.agentId);
      this.pendingSessionInvalidationByAgent.set(msg.agentId, msg);
      return { kind: "queued", agentId: msg.agentId, launchIdPresent: Boolean(msg.launchId), replacedPending };
    }
    if (msg.type === "agent:status") {
      // Latest status wins: it is the agent's current instance state, and the
      // server orders it against activity by the shared client sequence.
      const replacedPending = this.pendingStatusByAgent.has(msg.agentId);
      this.pendingStatusByAgent.set(msg.agentId, msg);
      return { kind: "queued", agentId: msg.agentId, launchIdPresent: Boolean(msg.launchId), replacedPending };
    }
    if (msg.type === "agent:runtime:ready") {
      // Latest wins, like status: a newer launch's readiness supersedes an older one's.
      const replacedPending = this.pendingRuntimeReadyByAgent.has(msg.agentId);
      this.pendingRuntimeReadyByAgent.set(msg.agentId, msg);
      return { kind: "queued", agentId: msg.agentId, launchIdPresent: true, replacedPending };
    }
    if (msg.type === "agent:credential:restored") {
      const key = credentialRestoredKey(msg);
      const replacedPending = this.pendingCredentialRestored.has(key);
      this.pendingCredentialRestored.set(key, msg);
      return { kind: "queued", agentId: msg.agentId, launchIdPresent: Boolean(msg.launchId), replacedPending };
    }
    if (msg.type !== "agent:activity") return { kind: "not_replayable" };
    const latestLaunchId = this.latestObservedLaunchIdByAgent.get(msg.agentId);
    if (msg.launchId && latestLaunchId && msg.launchId !== latestLaunchId) {
      this.trace("daemon.connection.pending_activity_invalidated", {
        reason: "launch_changed",
        outbound_message_kind: msg.type,
        agentId: msg.agentId,
        stale_launch_id_present: true,
        next_launch_id_present: true,
      });
      return { kind: "superseded" };
    }
    const replacedPending = this.pendingActivityByAgent.has(msg.agentId);
    this.pendingActivityByAgent.set(msg.agentId, msg);
    return { kind: "queued", agentId: msg.agentId, launchIdPresent: Boolean(msg.launchId), replacedPending };
  }

  private observeLaunchIdentity(msg: MachineToServerMessage) {
    const identity = this.agentLaunchIdentity(msg);
    if (!identity?.launchId) return;
    const latestLaunchId = this.latestObservedLaunchIdByAgent.get(identity.agentId);
    if (msg.type === "agent:session:invalidate" && latestLaunchId && latestLaunchId !== identity.launchId) {
      return;
    }
    if (msg.type !== "agent:activity" && msg.type !== "agent:session:invalidate") {
      this.latestObservedLaunchIdByAgent.set(identity.agentId, identity.launchId);
    }

    const pending = this.pendingActivityByAgent.get(identity.agentId);
    if (pending && pending.launchId !== identity.launchId) {
      this.pendingActivityByAgent.delete(identity.agentId);
      this.trace("daemon.connection.pending_activity_invalidated", {
        reason: "launch_changed",
        outbound_message_kind: msg.type,
        agentId: identity.agentId,
        stale_launch_id_present: Boolean(pending.launchId),
        next_launch_id_present: true,
      });
    }

    const pendingInvalidation = this.pendingSessionInvalidationByAgent.get(identity.agentId);
    if (!pendingInvalidation || pendingInvalidation.launchId === identity.launchId) return;
    this.pendingSessionInvalidationByAgent.delete(identity.agentId);
  }

  private agentLaunchIdentity(msg: MachineToServerMessage): { agentId: string; launchId?: string } | null {
    switch (msg.type) {
      case "agent:activity":
      case "agent:status":
      case "agent:session":
      case "agent:session:invalidate":
      case "agent:runtime_profile":
      case "agent:runtime_profile:migration:ack":
      case "agent:runtime_profile:migration_done":
      case "agent:runtime_profile:daemon_release_notice:ack":
        return { agentId: msg.agentId, launchId: msg.launchId };
      default:
        return null;
    }
  }

  /**
   * Right after `ready` went out on `ws`: everything held for it, in the
   * order it was produced. The latest-per-agent holds (status, activity,
   * runtime ready, credential restored) take the position of their latest
   * frame, so the server sees one arrival order across them and the #185
   * hold; within one agent that is also the shared client sequence. All of
   * it is written before any `onLeave` runs, so a callback that sends cannot
   * overtake a held frame.
   */
  private flushHeldUntilReady(ws: WebSocketLike) {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    const held = this.heldFrames;
    if (
      held.length === 0
      && this.pendingActivityByAgent.size === 0
      && this.pendingStatusByAgent.size === 0
      && this.pendingRuntimeReadyByAgent.size === 0
      && this.pendingCredentialRestored.size === 0
    ) return;
    this.heldFrames = [];
    this.heldBytes = 0;

    const statuses = [...this.pendingStatusByAgent.values()];
    const activities = [...this.pendingActivityByAgent.values()];
    const readies = [...this.pendingRuntimeReadyByAgent.values()];
    const restored = [...this.pendingCredentialRestored.values()];
    this.pendingStatusByAgent.clear();
    this.pendingActivityByAgent.clear();
    this.pendingRuntimeReadyByAgent.clear();
    this.pendingCredentialRestored.clear();
    const pending: Array<{ msg: MachineToServerMessage; data: string; order: number }> = [
      ...[...activities, ...statuses, ...readies, ...restored].map((msg) => ({
        msg,
        data: JSON.stringify(msg),
        order: this.enqueueOrder.get(msg) ?? 0,
      })),
      ...held,
    ].sort((a, b) => a.order - b.order);
    // A write that throws ends the flush. Of the held frames not written, the
    // types carried across a reconnect go back into the hold, in their order,
    // for the next socket's ready; the rest is dropped (traced, its sender
    // told, so its resend timer starts) instead of leaving an outbox or
    // Worker-event send without a timer.
    const written = new Set<object>();
    try {
      for (const frame of pending) {
        ws.send(frame.data);
        written.add(frame);
        this.traceActivitySent(frame.msg, "replay");
      }
    } catch (err) {
      logger.warn(`[Daemon] Flushing the frames held until ready failed (${errorClassOf(err)})`);
      const unwritten = held.filter((frame) => !written.has(frame));
      const carried = unwritten.filter((frame) => carriedAcrossReconnect(frame.msg.type));
      const dropped = unwritten.filter((frame) => !carriedAcrossReconnect(frame.msg.type));
      // Ahead of anything held since: these are older.
      this.heldFrames = [...carried, ...this.heldFrames];
      this.heldBytes += carried.reduce((total, frame) => total + frame.bytes, 0);
      this.enforceHoldBound();
      this.traceHeldDrops(dropped, "flush_failed");
      for (const frame of dropped) this.notifyLeave(frame, "dropped");
      for (const frame of held) if (written.has(frame)) this.notifyLeave(frame, "sent");
      return;
    }
    if (held.length > 0) {
      const countByType = new Map<string, number>();
      for (const frame of held) countByType.set(frame.msg.type, (countByType.get(frame.msg.type) ?? 0) + 1);
      for (const [type, count] of countByType) {
        this.trace("daemon.connection.outbound_replayed", {
          outbound_message_kind: type,
          message_count: count,
          held_until_ready: true,
        });
      }
    }
    if (readies.length > 0) {
      this.trace("daemon.connection.outbound_replayed", {
        outbound_message_kind: "agent:runtime:ready",
        message_count: readies.length,
      });
    }
    if (restored.length > 0) {
      this.trace("daemon.connection.outbound_replayed", {
        outbound_message_kind: "agent:credential:restored",
        message_count: restored.length,
      });
    }
    if (activities.length > 0) {
      this.trace("daemon.connection.outbound_replayed", {
        outbound_message_kind: "agent:activity",
        message_count: activities.length,
      });
    }
    if (statuses.length > 0) {
      this.trace("daemon.connection.outbound_replayed", {
        outbound_message_kind: "agent:status",
        message_count: statuses.length,
      });
    }
    for (const frame of held) this.notifyLeave(frame, "sent");
  }

  private flushPendingSessionInvalidations(ws: WebSocketLike) {
    if (this.pendingSessionInvalidationByAgent.size === 0) return;
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;

    const pending = [...this.pendingSessionInvalidationByAgent.values()];
    this.pendingSessionInvalidationByAgent.clear();
    for (const msg of pending) {
      ws.send(JSON.stringify(msg));
    }
  }

  private traceActivitySent(msg: MachineToServerMessage, sendPath: "websocket_open" | "replay"): void {
    if (msg.type !== "agent:activity") return;
    this.trace("daemon.agent.activity.sent", {
      agentId: msg.agentId,
      agent_id: msg.agentId,
      activity: msg.activity,
      detail_present: Boolean(msg.detail),
      entry_kinds: (msg.entries ?? []).map((entry) => entry.kind).join(","),
      launchId: msg.launchId,
      launch_id: msg.launchId,
      launch_id_present: Boolean(msg.launchId),
      daemonInstanceId: msg.daemonInstanceId,
      daemon_instance_id: msg.daemonInstanceId,
      daemon_instance_id_present: Boolean(msg.daemonInstanceId),
      clientSeq: msg.clientSeq,
      client_seq: msg.clientSeq,
      client_seq_present: typeof msg.clientSeq === "number",
      // The fact id and its presence flag used to be emitted here. Both were
      // dead: this span has no contract entry, so the local sink is what
      // decides, and it scrubs `producer_fact_id` under the #460 ruling —
      // leaving a flag that asserted a field the record did not carry.
      // Removed per @Leiysky's #422 item-3 determination; a "blocked key was
      // seen" signal belongs to the dropped-attribute counter (#422 item 1),
      // not to a span flag that only the emitter can read.
      //
      // correlation_id is always the synthetic key, as on `.produced`
      // (activitySink.ts). The fact id is a banned join key (#460), so writing
      // it here put the same value on disk under an allowed name (task #423).
      correlation_id: `agent:${msg.agentId}:daemonActivity:${msg.launchId ?? "legacy"}:${msg.clientSeq ?? "unsequenced"}`,
      probe_id_present: Boolean(msg.probeId),
      send_path: sendPath,
    });
  }

  /** Log suffix naming the CloudFront PoP; empty when the connection has none. */
  private cfPopLogField(): string {
    return this.cfPopValue ? `, cf_pop=${this.cfPopValue}` : "";
  }

  private lastInboundAgeBucket(): string {
    return durationMsBucket(this.lastInboundAt == null ? null : this.clock.now() - this.lastInboundAt);
  }

  private trace(name: string, attrs?: Record<string, unknown>, status: TraceStatus = "ok", parent?: TraceContext | null) {
    this.options.onTraceEvent?.(name, attrs, status, parent);
  }
}

// One connect attempt ends at the first of open, error, handshake reject,
// handshake timeout or close. Later calls to end are ignored.
class ConnectAttemptSpan {
  private open = true;

  constructor(private readonly span: ActiveSpan) {}

  get context(): TraceContext {
    return this.span.context;
  }

  get isOpen(): boolean {
    return this.open;
  }

  end(status: TraceStatus, attrs: Record<string, unknown>): void {
    if (!this.open) return;
    this.open = false;
    this.span.end(status, { attrs });
  }
}

export { buildWebSocketOptions };
