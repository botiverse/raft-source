// Experimental Codex Realtime WebRTC voice calls HTTP contract (#oar-raft:#97, #proj-mobile:#611):
// - POST /api/agents/{id}/codex-realtime/ice-servers
// - POST /api/agents/{id}/codex-realtime/calls
// - POST /api/agents/{id}/codex-realtime/calls/{callId}/stop
//
// Registered in the OpenAPI registry (`openApiContract.ts`); `scripts/generate-openapi.ts`
// generates `openapi/openapi.json` and `src/generated/openapi.ts` from this single
// Zod source of truth.
//
// Do not add `import "zod-openapi"` here: this file is reachable from the package barrel.
import { z } from "zod";
import { CODEX_REALTIME_SDP_MAX_CHARS } from "./agentCodexRealtime";
import { lazySchema } from "./lazySchema";

const OPEN_REFUSAL_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

export const agentCodexRealtimeAgentPathParamsSchema = lazySchema(
  "agentCodexRealtimeAgentPathParamsSchema",
  () => z.strictObject({
    id: z.string().min(1).meta({ description: "Target agent ID." }),
  }).meta({ id: "AgentCodexRealtimeAgentPathParams" }),
);

export const agentCodexRealtimeCallPathParamsSchema = lazySchema(
  "agentCodexRealtimeCallPathParamsSchema",
  () => z.strictObject({
    id: z.string().min(1).meta({ description: "Target agent ID." }),
    callId: z.string().min(1).meta({ description: "Active Codex Realtime call ID returned by start." }),
  }).meta({ id: "AgentCodexRealtimeCallPathParams" }),
);

export const agentCodexRealtimeIceServerSchema = lazySchema(
  "agentCodexRealtimeIceServerSchema",
  () => z.strictObject({
    urls: z.array(z.string().min(1).max(512)).min(1).max(16).meta({
      description: "Normalized list of stun:/turn:/turns: URLs (always an array for Web/Kotlin/Swift parity).",
    }),
    username: z.string().min(1).optional().meta({
      description: "Ephemeral TURN username (present for TURN servers; never log or persist).",
      readOnly: true,
    }),
    credential: z.string().min(1).optional().meta({
      description: "Ephemeral TURN credential (present for TURN servers; never log or persist).",
      readOnly: true,
    }),
  }).meta({ id: "AgentCodexRealtimeIceServer" }),
);

export const agentCodexRealtimeIceServersResponseSchema = lazySchema(
  "agentCodexRealtimeIceServersResponseSchema",
  () => z.strictObject({
    iceServers: z.array(agentCodexRealtimeIceServerSchema).max(8).meta({
      description: "Server-issued ICE/TURN servers to pass into RTCPeerConnection before gathering candidates. Empty when TURN is unconfigured or temporarily unavailable (clients fall back to direct WebRTC).",
    }),
    expiresAt: z.iso.datetime().nullable().meta({
      description: "Conservative ISO-8601 expiry timestamp for issued ephemeral TURN credentials, or null when no TURN credentials were issued.",
    }),
  }).meta({ id: "AgentCodexRealtimeIceServersResponse" }),
);

export const agentCodexRealtimeCallStartRequestSchema = lazySchema(
  "agentCodexRealtimeCallStartRequestSchema",
  () => z.strictObject({
    sdp: z.string().min(1).max(CODEX_REALTIME_SDP_MAX_CHARS).meta({
      description: "Client's gathered local WebRTC SDP offer (must include an audio track and the oai-events DataChannel).",
    }),
  }).meta({ id: "AgentCodexRealtimeCallStartRequest" }),
);

export const agentCodexRealtimeCallStartedResponseSchema = lazySchema(
  "agentCodexRealtimeCallStartedResponseSchema",
  () => z.strictObject({
    callId: z.string().min(1).meta({ description: "Server-assigned call ID used to correlate captions and stop the call." }),
    sdp: z.string().min(1).meta({ description: "Remote OpenAI WebRTC SDP answer returned through the agent's Codex runtime." }),
    realtimeSessionId: z.string().min(1).nullable().meta({ description: "Upstream Codex realtime session identifier, if reported." }),
  }).meta({ id: "AgentCodexRealtimeCallStartedResponse" }),
);

export const agentCodexRealtimeErrorResponseSchema = lazySchema(
  "agentCodexRealtimeErrorResponseSchema",
  () => z.strictObject({
    code: z.string().regex(OPEN_REFUSAL_CODE_PATTERN),
    error: z.string(),
    retryAfterSeconds: z.int().positive().optional(),
  }).meta({ id: "AgentCodexRealtimeErrorResponse" }),
);

const defineOperation = <const Operation>(operation: Operation) => operation;

export const agentCodexRealtimeContract = {
  issueIceServers: defineOperation({
    method: "post",
    path: "/api/agents/{id}/codex-realtime/ice-servers",
    operationId: "issueAgentCodexRealtimeIceServers",
    summary: "Issue short-lived WebRTC ICE/TURN servers before starting a Codex Realtime voice call",
    security: "bearerAndServer",
    requestParams: agentCodexRealtimeAgentPathParamsSchema,
    responses: {
      200: {
        description: "Ephemeral ICE/TURN servers (or an empty list when TURN is unconfigured or temporarily unreachable); response carries Cache-Control: no-store",
        schema: agentCodexRealtimeIceServersResponseSchema,
      },
      404: {
        description: "Uniform refusal when codex_realtime_voice_v0 is off, the agent is missing/not voice-callable, or the caller lacks owner/admin/creator access",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
      409: {
        description: "Agent is offline/stopped (agent_offline) or not running Codex runtime (unsupported_runtime)",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
      429: {
        description: "Per-user ICE server issuance rate limit exceeded (voice_rate_limited)",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
    },
  }),
  startCall: defineOperation({
    method: "post",
    path: "/api/agents/{id}/codex-realtime/calls",
    operationId: "startAgentCodexRealtimeCall",
    summary: "Start an experimental Codex Realtime WebRTC voice call by exchanging SDP offer/answer",
    security: "bearerAndServer",
    requestParams: agentCodexRealtimeAgentPathParamsSchema,
    requestBody: agentCodexRealtimeCallStartRequestSchema,
    responses: {
      201: {
        description: "Call started; returns callId and remote OpenAI WebRTC SDP answer with Cache-Control: no-store",
        schema: agentCodexRealtimeCallStartedResponseSchema,
      },
      400: {
        description: "Invalid or malformed WebRTC SDP offer (invalid_request)",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
      404: {
        description: "Uniform refusal when codex_realtime_voice_v0 is off, the agent is missing/not voice-callable, or the caller lacks owner/admin/creator access",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
      409: {
        description: "Call cannot start (agent_offline, unsupported_runtime, call_in_progress, auth_error, timed_out, voice_call_unavailable)",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
      429: {
        description: "Voice call rate limit exceeded (voice_rate_limited)",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
    },
  }),
  stopCall: defineOperation({
    method: "post",
    path: "/api/agents/{id}/codex-realtime/calls/{callId}/stop",
    operationId: "stopAgentCodexRealtimeCall",
    summary: "Stop an active Codex Realtime voice call owned by the authenticated caller",
    security: "bearerAndServer",
    requestParams: agentCodexRealtimeCallPathParamsSchema,
    responses: {
      204: {
        description: "Call stopped",
      },
      404: {
        description: "Active call not found or not owned by the authenticated caller",
        schema: agentCodexRealtimeErrorResponseSchema,
      },
    },
  }),
} as const;
