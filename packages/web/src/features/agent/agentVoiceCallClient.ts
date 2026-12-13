/**
 * Shared call state & refusal vocabulary for agent voice calls
 * (`codex_realtime_voice_v0`, #oar-raft:#97).
 *
 * The retired `holt-live` LiveKit call routes were removed in #wg-live:#68;
 * `EndReason` and `MicBlocked` are defined locally here so `codexRealtimeCallClient`
 * and `agentVoiceCallStore` have no dependency on `@holtjs/live-client`.
 */

/** Why a call ended: the caller left, the server/agent closed it, or the connection was lost. */
export type EndReason = "left" | "closed" | "lost";

/** Why the microphone isn't sending: refused by the person/browser, held by another app, or absent. */
export type MicBlocked = "permission" | "busy" | "none";

/** Why a call didn't start or didn't connect, as the call window says it. */
export type AgentVoiceCallProblem =
  | "not_allowed"
  | "agent_offline"
  | "unavailable"
  | "unsupported_runtime"
  | "rate_limited"
  | "failed"
  | "mic_permission"
  | "mic_busy"
  | "mic_none";
