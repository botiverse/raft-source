// Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97, via
// `@botiverse/oar@0.146.0` `experimentalCodexRealtime`): the caller's browser
// connects directly to OpenAI over WebRTC (Opus audio track + `oai-events`
// DataChannel) while Raft Server and Raft Computer relay only SDP signaling,
// call lifecycle, and live caption/status events.
//
// Contract invariants:
// 1. v0 supports already-running OAR Codex sessions only; calling an asleep or
//    stopped agent returns `agent_not_running` (no implicit wake/recycle).
// 2. Active-turn behavior: starting a realtime call while the Codex agent is
//    already executing a turn is ALLOWED and never interrupts/aborts the
//    running turn. Codex's `thread/realtime/start` attaches as a sideband to
//    the active `threadId`, and any background task/turn handed off by the
//    voice session is queued/coordinated natively by `codex app-server` on
//    the thread while `OarAgentHost` observes its turns through the existing
//    session record stream. Only a second concurrent realtime call (or an
//    in-flight WebRTC handshake) on the same agent is rejected with `busy`.
// 3. While a realtime call is active, the Computer pauses idle/cold-idle and
//    warm-recycle stops for that agent and sends periodic `heartbeat` events
//    (`CODEX_REALTIME_HEARTBEAT_INTERVAL_MS`) so the Server renews its short
//    busy-lock / call-lease TTL (`CODEX_REALTIME_LOCK_TTL_SECONDS`). When the
//    Computer disconnects or the session exits, both sides tear down the call
//    and release the lock immediately rather than waiting for max duration.
// 4. Caller attribution: the Server passes the verified caller handle + server
//    role (`caller`) on start, and the Computer injects it into Codex via
//    `realtimeStartInstructions`, `realtimeEndInstructions`, and `initialItems`
//    so both the voice model and the backing Codex thread history record who
//    called and keep private voice context distinct from prior channel turns.

/**
 * The daemon answers `agent:codex-realtime:start` with
 * `agent:codex-realtime:start:result`, handles `agent:codex-realtime:stop`,
 * and pushes `agent:codex-realtime:event` frames while a call is active.
 */
export const DAEMON_CAPABILITY_CODEX_REALTIME_VOICE = "agent:codex-realtime-voice:v1";

/**
 * Machine-list field (GET /api/servers/:id/machines): true while the Computer
 * is connected and advertises DAEMON_CAPABILITY_CODEX_REALTIME_VOICE.
 */
export interface MachineCodexRealtimeVoiceFields {
  codexRealtimeVoice?: boolean;
}

/** Maximum accepted WebRTC SDP offer/answer payload length (chars). */
export const CODEX_REALTIME_SDP_MAX_CHARS = 64 * 1024;
/** Maximum length of one realtime call before daemon/server ends it. */
export const CODEX_REALTIME_CALL_MAX_MINUTES = 60;
/** Short Server-side busy-lock / call-lease TTL in seconds (renewed by heartbeats). */
export const CODEX_REALTIME_LOCK_TTL_SECONDS = 90;
/** How often the daemon sends a `heartbeat` event while a call is live. */
export const CODEX_REALTIME_HEARTBEAT_INTERVAL_MS = 30_000;
/** Default OAR `startWebrtc` handshake timeout (ms). */
export const CODEX_REALTIME_START_TIMEOUT_MS = 20_000;
/** Server-side relay timeout budget (handshake timeout + margin). */
export const CODEX_REALTIME_START_RELAY_BUDGET_MS = CODEX_REALTIME_START_TIMEOUT_MS + 5_000;
/** Maximum redacted error diagnostic length carried in start results / events. */
export const CODEX_REALTIME_ERROR_MAX_CHARS = 500;
/** Maximum transcript delta/done text length per event frame. */
export const CODEX_REALTIME_TRANSCRIPT_MAX_CHARS = 16_000;
/** Margin added above CODEX_REALTIME_CALL_MAX_MINUTES for pre-call gather and ICE restarts. */
export const CODEX_REALTIME_TURN_TTL_MARGIN_SECONDS = 600;
/** Default TTL (seconds) for ephemeral TURN credentials issued before a realtime call (max call + 10 min margin = 70 min). */
export const CODEX_REALTIME_TURN_TTL_SECONDS = CODEX_REALTIME_CALL_MAX_MINUTES * 60 + CODEX_REALTIME_TURN_TTL_MARGIN_SECONDS;
/** Server-side timeout (ms) when fetching ephemeral TURN credentials from Cloudflare Realtime. */
export const CODEX_REALTIME_TURN_FETCH_TIMEOUT_MS = 4_000;

/**
 * Server-verified human caller identity passed to Computer so Codex's thread
 * history and voice model know who is calling (never untrusted display text).
 */
export interface AgentCodexRealtimeCaller {
  /** Caller's stable Raft handle without leading `@` (e.g. `artin`). */
  name: string;
  /** Caller's live server role at call start (e.g. `owner`, `admin`, `member`). */
  role: string;
}

/** Server -> Daemon: start a WebRTC realtime sideband on the agent's live Codex OAR session. */
export interface AgentCodexRealtimeStartRequest {
  type: "agent:codex-realtime:start";
  agentId: string;
  requestId: string;
  callId: string;
  /** Caller's local WebRTC SDP offer (must include audio track + `oai-events` DataChannel). */
  sdp: string;
  /** Optional handshake timeout override (clamped to CODEX_REALTIME_START_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Server-verified caller identity for Codex realtime start/end context attribution. */
  caller?: AgentCodexRealtimeCaller;
}

/** Server -> Daemon: stop an active (or in-flight) realtime call on this agent. No answer. */
export interface AgentCodexRealtimeStopRequest {
  type: "agent:codex-realtime:stop";
  agentId: string;
  callId: string;
  /** Optional end reason (e.g. `caller_hangup`, `caller_disconnected`, `timeout`). */
  reason?: string;
}

export const AGENT_CODEX_REALTIME_START_OUTCOMES = [
  "ready",
  "agent_not_running",
  "unsupported_runtime",
  "busy",
  "auth_error",
  "timed_out",
  "failed",
] as const;
export type AgentCodexRealtimeStartOutcome = (typeof AGENT_CODEX_REALTIME_START_OUTCOMES)[number];

/** Daemon -> Server: response to `agent:codex-realtime:start`. */
export interface AgentCodexRealtimeStartResult {
  type: "agent:codex-realtime:start:result";
  agentId: string;
  requestId: string;
  callId: string;
  outcome: AgentCodexRealtimeStartOutcome;
  /** Remote OpenAI WebRTC SDP answer when `outcome === "ready"`. */
  sdp?: string;
  /** Codex realtime session id when `outcome === "ready"`. */
  realtimeSessionId?: string | null;
  /** Redacted diagnostic text when `outcome !== "ready"`. */
  error?: string;
}

/** Live sideband event forwarded from the Computer to the Server (and to the caller only). */
export type AgentCodexRealtimeEventPayload =
  | { kind: "transcript_delta"; role: string; delta: string }
  | { kind: "transcript_done"; role: string; text: string }
  | { kind: "heartbeat" }
  | { kind: "error"; message: string }
  | { kind: "closed"; reason: string | null };

/** Daemon -> Server: live event or lease heartbeat for an active Codex realtime call. */
export interface AgentCodexRealtimeEventMessage {
  type: "agent:codex-realtime:event";
  agentId: string;
  callId: string;
  event: AgentCodexRealtimeEventPayload;
}

/** Socket.IO event name emitted strictly to the caller's `user:<userId>` room. */
export const AGENT_CODEX_REALTIME_SOCKET_EVENT = "agent:codex_realtime:event";

/** Non-heartbeat sideband events forwarded from Server to the caller's browser. */
export type AgentCodexRealtimeSocketPayload = Exclude<AgentCodexRealtimeEventPayload, { kind: "heartbeat" }>;

/** Server -> Caller browser (user-scoped Socket.IO room): live captions, error, or close. */
export interface AgentCodexRealtimeSocketEvent {
  agentId: string;
  callId: string;
  event: AgentCodexRealtimeSocketPayload;
}

/** One normalized RTCIceServer entry returned by POST /api/agents/:id/codex-realtime/ice-servers. */
export interface AgentCodexRealtimeIceServer {
  /** Always normalized to a non-empty array of `stun:` / `turn:` / `turns:` URLs for Web/Kotlin/Swift parity. */
  urls: string[];
  username?: string;
  credential?: string;
}

/** HTTP 200 response from POST /api/agents/:id/codex-realtime/ice-servers (#proj-mobile:#611). */
export interface AgentCodexRealtimeIceServersResponse {
  iceServers: AgentCodexRealtimeIceServer[];
  /** ISO-8601 expiry of the issued ephemeral TURN credentials, or null when no TURN credentials were issued. */
  expiresAt: string | null;
}

/** HTTP 201 response from POST /api/agents/:id/codex-realtime/calls. */
export interface AgentCodexRealtimeCallStarted {
  callId: string;
  /** Remote OpenAI WebRTC SDP answer returned by Codex Realtime. */
  sdp: string;
  realtimeSessionId: string | null;
}

/** HTTP 409 refusal codes from POST /api/agents/:id/codex-realtime/calls. */
export const AGENT_CODEX_REALTIME_REFUSAL_CODES = [
  "agent_offline",
  "unsupported_runtime",
  "call_in_progress",
  "auth_error",
  "timed_out",
  "voice_call_unavailable",
] as const;
export type AgentCodexRealtimeRefusalCode = (typeof AGENT_CODEX_REALTIME_REFUSAL_CODES)[number];
