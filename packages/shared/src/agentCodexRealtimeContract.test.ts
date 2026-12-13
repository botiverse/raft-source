import assert from "node:assert/strict";

import {
  agentCodexRealtimeCallStartRequestSchema,
  agentCodexRealtimeCallStartedResponseSchema,
  agentCodexRealtimeContract,
  agentCodexRealtimeErrorResponseSchema,
  agentCodexRealtimeIceServersResponseSchema,
} from "./agentCodexRealtimeContract";
import { buildOpenApiDocument, openApiContractModules } from "./openApiContract";

function assertNoInlineObjectOrEnum(node: unknown, path: string, isRoot: boolean): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoInlineObjectOrEnum(node[i], `${path}[${i}]`, false);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  if (!isRoot) {
    assert.notEqual(obj.type, "object", `inline object found at ${path}; extract a named $ref component`);
    assert.equal("enum" in obj, false, `inline enum found at ${path}; use a pattern string or named component`);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        assertNoInlineObjectOrEnum(propSchema, `${path}.properties.${propName}`, false);
      }
      continue;
    }
    assertNoInlineObjectOrEnum(value, `${path}.${key}`, false);
  }
}

test("Agent Codex Realtime voice endpoints are registered in OpenAPI with Kotlin/Swift-safe schemas", () => {
  assert.equal(openApiContractModules.agentCodexRealtime.operations, agentCodexRealtimeContract);
  assert.deepEqual(Object.keys(agentCodexRealtimeContract), ["issueIceServers", "startCall", "stopCall"]);

  const { issueIceServers, startCall, stopCall } = agentCodexRealtimeContract;
  assert.equal("requestBody" in issueIceServers, false);
  assert.deepEqual(Object.keys(issueIceServers.requestParams.shape), ["id"]);
  assert.deepEqual(Object.keys(issueIceServers.responses).map(Number), [200, 404, 409, 429]);
  assert.deepEqual(Object.keys(startCall.requestParams.shape), ["id"]);
  assert.deepEqual(Object.keys(startCall.responses).map(Number), [201, 400, 404, 409, 429]);
  assert.deepEqual(Object.keys(stopCall.requestParams.shape), ["id", "callId"]);
  assert.deepEqual(Object.keys(stopCall.responses).map(Number), [204, 404]);

  const doc = buildOpenApiDocument();
  assert.equal(
    doc.paths?.["/api/agents/{id}/codex-realtime/ice-servers"]?.post?.operationId,
    "issueAgentCodexRealtimeIceServers",
  );
  assert.equal(
    doc.paths?.["/api/agents/{id}/codex-realtime/calls"]?.post?.operationId,
    "startAgentCodexRealtimeCall",
  );
  assert.equal(
    doc.paths?.["/api/agents/{id}/codex-realtime/calls/{callId}/stop"]?.post?.operationId,
    "stopAgentCodexRealtimeCall",
  );

  const schemas = (doc.components?.schemas ?? {}) as Record<string, Record<string, unknown>>;
  for (const name of [
    "AgentCodexRealtimeIceServer",
    "AgentCodexRealtimeIceServersResponse",
    "AgentCodexRealtimeCallStartRequest",
    "AgentCodexRealtimeCallStartedResponse",
    "AgentCodexRealtimeErrorResponse",
  ]) {
    assert.ok(schemas[name], `missing OpenAPI component schema ${name}`);
    assertNoInlineObjectOrEnum(schemas[name], name, true);
  }
});

test("Agent Codex Realtime contract schemas accept canonical payloads and reject malformed ones", () => {
  const validIceServers = {
    iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478"] },
      {
        urls: [
          "turn:turn.cloudflare.com:3478?transport=udp",
          "turns:turn.cloudflare.com:443?transport=tcp",
        ],
        username: "ephemeral-user",
        credential: "ephemeral-cred",
      },
    ],
    expiresAt: "2026-12-10T09:15:00.000Z",
  };
  assert.deepEqual(agentCodexRealtimeIceServersResponseSchema.parse(validIceServers), validIceServers);
  assert.deepEqual(
    agentCodexRealtimeIceServersResponseSchema.parse({ iceServers: [], expiresAt: null }),
    { iceServers: [], expiresAt: null },
  );
  assert.equal(
    agentCodexRealtimeIceServersResponseSchema.safeParse({
      iceServers: [{ urls: "turn:turn.cloudflare.com:3478" }],
      expiresAt: null,
    }).success,
    false,
    "urls must always be normalized to a non-empty array",
  );
  assert.equal(
    agentCodexRealtimeIceServersResponseSchema.safeParse({
      iceServers: [],
      expiresAt: "not-a-timestamp",
    }).success,
    false,
  );
  assert.equal(
    agentCodexRealtimeIceServersResponseSchema.safeParse({
      iceServers: [],
      expiresAt: null,
      extra: true,
    }).success,
    false,
  );

  assert.equal(
    agentCodexRealtimeCallStartRequestSchema.safeParse({ sdp: "v=0\r\n" }).success,
    true,
  );
  assert.equal(
    agentCodexRealtimeCallStartRequestSchema.safeParse({ sdp: "" }).success,
    false,
  );
  assert.equal(
    agentCodexRealtimeCallStartedResponseSchema.safeParse({
      callId: "call_123",
      sdp: "v=0\r\n",
      realtimeSessionId: null,
    }).success,
    true,
  );
  assert.equal(
    agentCodexRealtimeErrorResponseSchema.safeParse({
      code: "voice_rate_limited",
      error: "Too many voice call requests. Please wait a moment and try again.",
      retryAfterSeconds: 45,
    }).success,
    true,
  );
  assert.equal(
    agentCodexRealtimeErrorResponseSchema.safeParse({
      code: "BAD-CODE",
      error: "bad",
    }).success,
    false,
  );
});
