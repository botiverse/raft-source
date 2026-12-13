import type { Session } from "@botiverse/oar";
import type {
  CodexRealtimeEvent,
  CodexRealtimeInitialItem,
  CodexRealtimeSession,
} from "@botiverse/oar/runtimes/codex";
import {
  CODEX_REALTIME_CALL_MAX_MINUTES,
  CODEX_REALTIME_ERROR_MAX_CHARS,
  CODEX_REALTIME_HEARTBEAT_INTERVAL_MS,
  CODEX_REALTIME_SDP_MAX_CHARS,
  CODEX_REALTIME_START_TIMEOUT_MS,
  CODEX_REALTIME_TRANSCRIPT_MAX_CHARS,
  redactDiagnosticText,
  type AgentCodexRealtimeCaller,
  type AgentCodexRealtimeEventPayload,
  type AgentCodexRealtimeStartOutcome,
  type AgentCodexRealtimeStartRequest,
  type AgentCodexRealtimeStopRequest,
} from "@botiverse/raft-shared";
import { loadOarCodexRealtime } from "../oarLoader";

export interface CodexRealtimeStartResponse {
  outcome: AgentCodexRealtimeStartOutcome;
  sdp?: string;
  realtimeSessionId?: string | null;
  error?: string;
}

export interface CodexRealtimeTarget {
  session: Session | null;
  runtimeId: string;
}

export interface OarCodexRealtimeManagerDeps {
  /** Resolves the OAR `CodexRealtimeSession` for an open session (default: OAR 0.146.0 `experimentalCodexRealtime`). */
  getRealtimeSession?: (session: Session) => Promise<CodexRealtimeSession | null>;
  /** Emits a live event or lease heartbeat back to the Server for forwarding to the caller. */
  onEvent: (agentId: string, callId: string, event: AgentCodexRealtimeEventPayload) => void;
  /** Heartbeat interval override (tests). Defaults to `CODEX_REALTIME_HEARTBEAT_INTERVAL_MS`. */
  heartbeatIntervalMs?: number;
  /** Max call duration override (tests). Defaults to `CODEX_REALTIME_CALL_MAX_MINUTES * 60_000`. */
  maxDurationMs?: number;
}

interface ActiveCall {
  readonly agentId: string;
  readonly callId: string;
  readonly session: Session;
  readonly realtime: CodexRealtimeSession;
  readonly startAbort: AbortController;
  starting: boolean;
  unsubscribe: () => void;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  maxDurationTimer: ReturnType<typeof setTimeout> | null;
  closedEmitted: boolean;
}

function redactErrorText(raw: string): string {
  const cleaned = redactDiagnosticText(raw.trim(), { urls: "drop" }).replace(/\s+/g, " ").trim();
  if (!cleaned) return "Codex realtime session failed";
  return cleaned.length > CODEX_REALTIME_ERROR_MAX_CHARS
    ? `${cleaned.slice(0, CODEX_REALTIME_ERROR_MAX_CHARS - 3)}...`
    : cleaned;
}

function classifyStartError(error: unknown): { outcome: Exclude<AgentCodexRealtimeStartOutcome, "ready">; error: string } {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = redactErrorText(raw);
  const lower = raw.toLowerCase();
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return { outcome: "timed_out", error: message };
  }
  if (
    lower.includes("requires api key auth")
    || lower.includes("unauthorized")
    || lower.includes("401")
    || lower.includes("403")
    || lower.includes("not logged in")
    || lower.includes("login required")
    || lower.includes("authentication")
    || lower.includes("invalid_quicksilver_alpha_header")
  ) {
    return { outcome: "auth_error", error: message };
  }
  if (
    lower.includes("method not found")
    || lower.includes("-32601")
    || lower.includes("experimentalapi")
    || lower.includes("unsupported")
    || lower.includes("not supported")
  ) {
    return { outcome: "unsupported_runtime", error: message };
  }
  return { outcome: "failed", error: message };
}

const ALLOWED_CALLER_ROLES = new Set(["owner", "admin", "member"]);
const MAX_CALLER_NAME_CHARS = 64;

export interface CodexRealtimeCallerContext {
  realtimeStartInstructions: string;
  realtimeEndInstructions: string;
  initialItems: CodexRealtimeInitialItem[];
}

/**
 * Build Codex realtime v3 caller-attribution instructions from the server-verified
 * caller handle and role so both the voice model (`initialItems`) and the backing
 * Codex thread history (`realtimeStartInstructions` / `realtimeEndInstructions`)
 * know who called and keep private voice context separate from prior channel turns.
 */
export function buildCodexRealtimeCallerContext(
  caller: AgentCodexRealtimeCaller | undefined,
): CodexRealtimeCallerContext | null {
  if (!caller || typeof caller.name !== "string") return null;
  const name = caller.name.trim().replace(/^@+/, "");
  // Reject whitespace or control characters so a malformed handle can never inject lines.
  if (!name || name.length > MAX_CALLER_NAME_CHARS || /[\s\u0000-\u001f\u007f]/.test(name)) {
    return null;
  }
  const normalizedRole = typeof caller.role === "string" ? caller.role.trim().toLowerCase() : "";
  const roleSuffix = ALLOWED_CALLER_ROLES.has(normalizedRole) ? ` (server role: ${normalizedRole})` : "";
  return {
    realtimeStartInstructions: [
      "Raft private voice call started.",
      `Caller (verified by Raft server): @${name}${roleSuffix}.`,
      `Privacy and context boundary: this is a private 1-on-1 voice call with @${name} (equivalent to dm:@${name}), not any Raft channel or DM thread you were previously replying in. All voice requests and background handoffs until this call ends come from @${name}. Do not disclose private voice call content to other channels or people unless @${name} asks.`,
    ].join("\n"),
    realtimeEndInstructions: [
      `Raft private voice call with @${name}${roleSuffix} has ended.`,
      "Subsequent Raft messages will again carry their normal [target=... type=...] sender headers.",
    ].join("\n"),
    initialItems: [
      {
        role: "developer",
        text: `You are on a private 1-on-1 Raft voice call with @${name}${roleSuffix}. Spoken requests during this call come privately from @${name}.`,
      },
    ],
  };
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return CODEX_REALTIME_START_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.floor(timeoutMs), 1_000), CODEX_REALTIME_START_TIMEOUT_MS);
}

/**
 * Manages active experimental Codex Realtime WebRTC sidebands across OAR-hosted
 * Codex agents (#oar-raft:#97):
 * - Single active realtime call (or in-flight handshake) per agent (`busy` on 2nd).
 * - Starting a realtime call while the agent is mid-turn is allowed (never
 *   interrupts or rejects the active turn; Codex coordinates background handoffs
 *   natively on the thread).
 * - Emits periodic `heartbeat` events while live so the Server renews its short
 *   call lease, and enforces a hard max-duration cap plus clean teardown on
 *   caller stop, agent stop, session exit, or Computer disconnect.
 */
export class OarCodexRealtimeManager {
  private readonly active = new Map<string, ActiveCall>();
  private readonly getRealtimeSession: (session: Session) => Promise<CodexRealtimeSession | null>;
  private readonly heartbeatIntervalMs: number;
  private readonly maxDurationMs: number;

  constructor(private readonly deps: OarCodexRealtimeManagerDeps) {
    this.getRealtimeSession = deps.getRealtimeSession ?? (async (session) => {
      const accessor = await loadOarCodexRealtime();
      return accessor(session);
    });
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? CODEX_REALTIME_HEARTBEAT_INTERVAL_MS;
    this.maxDurationMs = deps.maxDurationMs ?? CODEX_REALTIME_CALL_MAX_MINUTES * 60_000;
  }

  /** True while this agent has an active realtime call or in-flight WebRTC handshake. */
  isActive(agentId: string): boolean {
    return this.active.has(agentId);
  }

  async start(
    request: AgentCodexRealtimeStartRequest,
    target: CodexRealtimeTarget | null,
  ): Promise<CodexRealtimeStartResponse> {
    // Preserve raw SDP bytes (including trailing CRLF): RFC 4566 / OpenAI's SDP
    // unmarshaler requires the final `\r\n` and rejects trimmed offers with EOF.
    const sdp = typeof request.sdp === "string" ? request.sdp : "";
    if (!sdp.trim() || sdp.length > CODEX_REALTIME_SDP_MAX_CHARS) {
      return { outcome: "failed", error: "Invalid SDP offer" };
    }
    if (!target || !target.session) {
      return { outcome: "agent_not_running" };
    }
    if (target.runtimeId !== "codex") {
      return { outcome: "unsupported_runtime" };
    }
    if (this.active.has(request.agentId)) {
      return { outcome: "busy" };
    }

    let realtime: CodexRealtimeSession | null;
    try {
      realtime = await this.getRealtimeSession(target.session);
    } catch (error) {
      return classifyStartError(error);
    }
    if (!realtime) {
      return { outcome: "unsupported_runtime" };
    }
    // Re-check after async loader in case another start raced in.
    if (this.active.has(request.agentId) || realtime.active()) {
      return { outcome: "busy" };
    }

    const call: ActiveCall = {
      agentId: request.agentId,
      callId: request.callId,
      session: target.session,
      realtime,
      startAbort: new AbortController(),
      starting: true,
      unsubscribe: () => {},
      heartbeatTimer: null,
      maxDurationTimer: null,
      closedEmitted: false,
    };
    this.active.set(request.agentId, call);

    call.unsubscribe = realtime.onEvent((event) => {
      this.handleRealtimeEvent(call, event);
    });

    const callerContext = buildCodexRealtimeCallerContext(request.caller);

    try {
      const started = await realtime.startWebrtc({
        sdp,
        timeoutMs: clampTimeoutMs(request.timeoutMs),
        signal: call.startAbort.signal,
        ...(callerContext ?? {}),
      });
      // Stop, agent exit, or disconnect raced while startWebrtc was in flight.
      if (this.active.get(request.agentId) !== call) {
        this.cleanupCall(call);
        // Only stop the underlying realtime sideband if no newer call is now
        // active on this same session (otherwise stop() would kill the newer call).
        const current = this.active.get(request.agentId);
        if (!current || current.session !== call.session) {
          void realtime.stop().catch(() => {});
        }
        return { outcome: "failed", error: "Call stopped before WebRTC handshake completed" };
      }
      if (!started.sdp || started.sdp.length > CODEX_REALTIME_SDP_MAX_CHARS) {
        this.active.delete(request.agentId);
        this.cleanupCall(call);
        void realtime.stop().catch(() => {});
        return { outcome: "failed", error: "Codex realtime returned an invalid SDP answer" };
      }
      call.starting = false;
      this.armTimers(call);
      return {
        outcome: "ready",
        sdp: started.sdp,
        realtimeSessionId: started.realtimeSessionId,
      };
    } catch (error) {
      if (this.active.get(request.agentId) === call) {
        this.active.delete(request.agentId);
      }
      this.cleanupCall(call);
      return classifyStartError(error);
    }
  }

  /** Stops the specified active call (if still current for `agentId`). */
  stop(request: Pick<AgentCodexRealtimeStopRequest, "agentId" | "callId" | "reason">): void {
    const call = this.active.get(request.agentId);
    if (!call || call.callId !== request.callId) return;
    this.teardownCall(call, request.reason ?? "stopped", true);
  }

  /**
   * Stops any active realtime call on `agentId` (e.g. agent stopped or session exited).
   * When `expectedSession` is supplied (e.g. from `detachStopped`), only tears down
   * if the active call belongs to that exact session so a late cleanup of an older
   * session never terminates a newer session's call.
   */
  stopForAgent(agentId: string, reason = "agent_stopped", expectedSession?: Session): void {
    const call = this.active.get(agentId);
    if (!call) return;
    if (expectedSession !== undefined && call.session !== expectedSession) return;
    this.teardownCall(call, reason, true);
  }

  /** Stops every active realtime call (e.g. Computer WS disconnect or daemon shutdown). */
  stopAll(reason = "daemon_shutdown", options?: { emitClosed?: boolean }): void {
    const emitClosed = options?.emitClosed ?? false;
    for (const call of [...this.active.values()]) {
      this.teardownCall(call, reason, emitClosed);
    }
  }

  private armTimers(call: ActiveCall): void {
    if (this.heartbeatIntervalMs > 0) {
      call.heartbeatTimer = setInterval(() => {
        if (this.active.get(call.agentId) !== call) return;
        if (!call.realtime.active()) {
          this.teardownCall(call, "realtime_inactive", true);
          return;
        }
        this.deps.onEvent(call.agentId, call.callId, { kind: "heartbeat" });
      }, this.heartbeatIntervalMs);
      call.heartbeatTimer.unref?.();
    }
    if (this.maxDurationMs > 0) {
      call.maxDurationTimer = setTimeout(() => {
        if (this.active.get(call.agentId) !== call) return;
        this.teardownCall(call, "max_duration", true);
      }, this.maxDurationMs);
      call.maxDurationTimer.unref?.();
    }
  }

  private handleRealtimeEvent(call: ActiveCall, event: CodexRealtimeEvent): void {
    if (this.active.get(call.agentId) !== call) return;
    // Handshake events while `startWebrtc` is still pending are settled by the RPC itself.
    if (call.starting) return;
    switch (event.kind) {
      case "transcript_delta":
        this.deps.onEvent(call.agentId, call.callId, {
          kind: "transcript_delta",
          role: event.role,
          delta: event.delta.slice(0, CODEX_REALTIME_TRANSCRIPT_MAX_CHARS),
        });
        break;
      case "transcript_done":
        this.deps.onEvent(call.agentId, call.callId, {
          kind: "transcript_done",
          role: event.role,
          text: event.text.slice(0, CODEX_REALTIME_TRANSCRIPT_MAX_CHARS),
        });
        break;
      case "error":
        this.deps.onEvent(call.agentId, call.callId, {
          kind: "error",
          message: redactErrorText(event.message),
        });
        break;
      case "closed":
        this.active.delete(call.agentId);
        this.cleanupCall(call);
        this.emitClosedOnce(call, event.reason);
        break;
      default:
        // `started`, `sdp`, `item_*`, `other` stay internal / in `session.records()`.
        break;
    }
  }

  private teardownCall(call: ActiveCall, reason: string | null, emitClosed: boolean): void {
    if (this.active.get(call.agentId) === call) {
      this.active.delete(call.agentId);
    }
    const wasStarting = call.starting;
    call.starting = false;
    call.startAbort.abort();
    this.cleanupCall(call);
    void call.realtime.stop().catch(() => {});
    if (emitClosed && !wasStarting) {
      this.emitClosedOnce(call, reason);
    }
  }

  private cleanupCall(call: ActiveCall): void {
    if (call.heartbeatTimer !== null) {
      clearInterval(call.heartbeatTimer);
      call.heartbeatTimer = null;
    }
    if (call.maxDurationTimer !== null) {
      clearTimeout(call.maxDurationTimer);
      call.maxDurationTimer = null;
    }
    try {
      call.unsubscribe();
    } catch {
      // Ignore cleanup errors from an already-disposed session.
    }
    call.unsubscribe = () => {};
  }

  private emitClosedOnce(call: ActiveCall, reason: string | null): void {
    if (call.closedEmitted) return;
    call.closedEmitted = true;
    this.deps.onEvent(call.agentId, call.callId, { kind: "closed", reason });
  }
}
