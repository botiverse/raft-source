/**
 * Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97):
 * - POST /api/agents/:id/codex-realtime/calls
 * - POST /api/agents/:id/codex-realtime/calls/:callId/stop
 * - GET /api/servers/:id/machines (`codexRealtimeVoice` projection)
 * - Short-TTL lease renewal, single-call busy lock, caller-only Socket.IO events,
 *   Computer disconnect & caller disconnect cleanup, and audit logging.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  AGENT_CODEX_REALTIME_SOCKET_EVENT,
  CODEX_REALTIME_SDP_MAX_CHARS,
  CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY,
  agentCodexRealtimeIceServersResponseSchema,
} from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import { agents, featureFlagRules, featureFlags, integrationAuditEvents, machines, serverMembers, users } from "../db/schema";
import {
  AGENT_CODEX_REALTIME_CALL_ENDED,
  AGENT_CODEX_REALTIME_CALL_STARTED,
  handleCodexRealtimeDaemonEvent,
  handleCodexRealtimeMachineDisconnected,
  registerCodexRealtimeStopSender,
  resetCodexRealtimeStateForTests,
  scheduleCodexRealtimeCallerDisconnectCheck,
  setCodexRealtimeCallerDisconnectGraceMsForTests,
  type CodexRealtimeStartOrchestratorResult,
} from "../services/agentCodexRealtimeService";
import { setCodexRealtimeIceServersProviderForTests } from "../services/codexRealtimeIceServers";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { createServer } from "../services/serverService";
import { seedBoundGuest } from "../test/guestFixture";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest();
const SAMPLE_OFFER_SDP = "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_ANSWER_SDP = "v=0\r\no=- 456 2 IN IP4 198.51.100.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function enableFlag(serverId: string, key: string) {
  await getDb().insert(featureFlags)
    .values({ key, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(), flagKey: key, stage: "server", priority: 0, decision: "allow", values: [serverId],
  });
}

async function seedFixture(options: {
  flag?: boolean;
  agentVoiceFlag?: boolean;
  runtime?: "codex" | "claude";
  status?: "active" | "stopped";
  voiceCallable?: boolean;
} = {}) {
  resetCodexRealtimeStateForTests();
  const owner = await seedUser("cr-owner");
  const admin = await seedUser("cr-admin");
  const creator = await seedUser("cr-creator");
  const member = await seedUser("cr-member");
  const outsider = await seedUser("cr-outsider");
  const server = await createServer("CodexVoice", `cr-${randomUUID().slice(0, 8)}`, owner.id);
  await getDb().insert(serverMembers).values([
    { serverId: server.id, userId: admin.id, role: "admin" },
    { serverId: server.id, userId: creator.id, role: "member" },
    { serverId: server.id, userId: member.id, role: "member" },
  ]);
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id,
    userId: owner.id,
    name: `codex-box-${randomUUID().slice(0, 6)}`,
    apiKeyHash: `hash-${randomUUID()}`,
  }).returning();
  const [agent] = await getDb().insert(agents).values({
    serverId: server.id,
    machineId: machine!.id,
    name: `codex${randomUUID().slice(0, 6)}`,
    displayName: "Codex Voice",
    status: options.status ?? "active",
    runtime: options.runtime ?? "codex",
    model: "gpt-5.4",
    executionMode: "byoc",
    creatorType: "user",
    creatorId: creator.id,
    voiceCallable: options.voiceCallable ?? true,
  }).returning();
  if (options.flag !== false) await enableFlag(server.id, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY);
  if (options.agentVoiceFlag) await enableFlag(server.id, "agent_voice_v1");
  return { owner, admin, creator, member, outsider, server, machine: machine!, agent: agent! };
}

type Fixture = Awaited<ReturnType<typeof seedFixture>>;

function fakeCodexOrchestrator(options: {
  startResult?: CodexRealtimeStartOrchestratorResult;
  capable?: boolean;
  machineStatus?: "online" | "offline";
} = {}) {
  let nextResult: CodexRealtimeStartOrchestratorResult = options.startResult ?? {
    outcome: "ready",
    sdp: SAMPLE_ANSWER_SDP,
    realtimeSessionId: "rt_sess_1",
  };
  const starts: Array<{
    agentId: string;
    machineId: string | null;
    callId: string;
    sdp: string;
    caller?: { name: string; role: string };
  }> = [];
  const stops: Array<{ agentId: string; machineId: string | null; callId: string; reason?: string }> = [];
  return {
    starts,
    stops,
    setStartResult(result: CodexRealtimeStartOrchestratorResult) {
      nextResult = result;
    },
    overrides: {
      codexRealtimeCapable: async () => options.capable ?? true,
      getMachineStatus: async () => options.machineStatus ?? "online",
      startAgentCodexRealtime: async (
        agentId: string,
        machineId: string | null,
        call: { callId: string; sdp: string; caller?: { name: string; role: string } },
      ) => {
        starts.push({ agentId, machineId, callId: call.callId, sdp: call.sdp, ...(call.caller ? { caller: call.caller } : {}) });
        return nextResult;
      },
      stopAgentCodexRealtime: async (agentId: string, machineId: string | null, callId: string, reason?: string) => {
        stops.push({ agentId, machineId, callId, ...(reason ? { reason } : {}) });
        return true;
      },
    },
  };
}

function fakeIo() {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  const socketsByRoom = new Map<string, number>();
  const io = {
    to(room: string) {
      return {
        emit(event: string, payload: unknown) {
          emitted.push({ room, event, payload });
        },
      };
    },
    in(room: string) {
      return {
        async fetchSockets() {
          const count = socketsByRoom.get(room) ?? 0;
          return Array.from({ length: count }, (_, idx) => ({ id: `sock-${idx}` }));
        },
      };
    },
  } as unknown as SocketServer;
  return { io, emitted, socketsByRoom };
}

function attachOrchestrator(app: { app: { get: (k: string) => unknown; set: (k: string, v: unknown) => void } }, overrides: Record<string, unknown>) {
  const current = app.app.get("agentOrchestrator") as AgentOrchestrator;
  app.app.set("agentOrchestrator", { ...current, ...overrides });
}

async function postIceServers(baseUrl: string, f: Fixture, email: string) {
  const res = await fetch(`${baseUrl}/api/agents/${f.agent.id}/codex-realtime/ice-servers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await tokenForHuman(email)}`,
      "X-Server-Id": f.server.id,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    retryAfter: res.headers.get("retry-after"),
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

async function postStart(baseUrl: string, f: Fixture, email: string, body: Record<string, unknown> = { sdp: SAMPLE_OFFER_SDP }) {
  const res = await fetch(`${baseUrl}/api/agents/${f.agent.id}/codex-realtime/calls`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await tokenForHuman(email)}`,
      "X-Server-Id": f.server.id,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

async function postStop(baseUrl: string, f: Fixture, email: string, callId: string) {
  const res = await fetch(`${baseUrl}/api/agents/${f.agent.id}/codex-realtime/calls/${encodeURIComponent(callId)}/stop`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await tokenForHuman(email)}`,
      "X-Server-Id": f.server.id,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

test("codex_realtime_voice_v0 stays separate from agent_voice_v1 and returns uniform 404 when off", async ({ app }) => {
  const f = await seedFixture({ flag: false, agentVoiceFlag: true });
  const fake = fakeCodexOrchestrator();
  attachOrchestrator(app, fake.overrides);

  const res = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(res.status, 404);
  assert.equal(res.body.code, "agent_not_found");
  assert.equal(fake.starts.length, 0);
});

test("authorization is stricter than agent_voice_v1: owner/admin/creator allowed; ordinary member, guest, outsider, and voiceCallable=false get uniform 404", async ({ app }) => {
  const f = await seedFixture({ flag: true });
  const fake = fakeCodexOrchestrator();
  attachOrchestrator(app, fake.overrides);

  const guestUser = await seedUser("cr-guest");
  await seedBoundGuest({ serverId: f.server.id, userId: guestUser.id });

  // Ordinary non-creator member -> 404 (even with invalid SDP, uniform 404 before payload check)
  assert.equal((await postStart(app.baseUrl, f, f.member.email, { sdp: "" })).status, 404);
  // Guest -> rejected (403 by guest router middleware or uniform 404 in service)
  const guestRes = await postStart(app.baseUrl, f, guestUser.email);
  assert.ok(guestRes.status === 403 || guestRes.status === 404);
  // Outsider -> 403/404 rejected before route or uniform 404
  const outsiderRes = await postStart(app.baseUrl, f, f.outsider.email);
  assert.ok(outsiderRes.status === 403 || outsiderRes.status === 404);
  assert.equal(fake.starts.length, 0);

  // Owner, admin, and non-admin creator are each admitted (hang up between calls)
  // and server forwards each verified caller's handle + server role to Computer.
  const expectedCallers = [
    { user: f.owner, role: "owner" },
    { user: f.admin, role: "admin" },
    { user: f.creator, role: "member" },
  ];
  for (const { user: caller, role } of expectedCallers) {
    const started = await postStart(app.baseUrl, f, caller.email);
    assert.equal(started.status, 201, `expected 201 for ${caller.displayName}`);
    assert.equal(started.cacheControl, "no-store");
    assert.equal(started.body.sdp, SAMPLE_ANSWER_SDP);
    assert.equal(started.body.realtimeSessionId, "rt_sess_1");
    assert.deepEqual(fake.starts.at(-1)?.caller, { name: caller.name, role });
    assert.equal((await postStop(app.baseUrl, f, caller.email, String(started.body.callId))).status, 204);
  }

  // voiceCallable=false -> uniform 404 even for owner
  await getDb().update(agents).set({ voiceCallable: false }).where(eq(agents.id, f.agent.id));
  assert.equal((await postStart(app.baseUrl, f, f.owner.email)).status, 404);
});

test("SDP validation, runtime/status checks, sleeping agent_not_running refusal, single-call busy lock, and caller-only stop", async ({ app }) => {
  const f = await seedFixture({ flag: true });
  const fake = fakeCodexOrchestrator();
  attachOrchestrator(app, fake.overrides);

  // Invalid / oversized SDP -> 400
  assert.equal((await postStart(app.baseUrl, f, f.owner.email, { sdp: "" })).status, 400);
  assert.equal((await postStart(app.baseUrl, f, f.owner.email, { sdp: "not-an-sdp" })).status, 400);
  assert.equal((await postStart(app.baseUrl, f, f.owner.email, { sdp: `v=0\r\n${"a".repeat(CODEX_REALTIME_SDP_MAX_CHARS)}` })).status, 400);

  // Asleep agent (v0 choice B: agent_not_running) -> 409 agent_offline and releases lock for retry
  fake.setStartResult({ outcome: "agent_not_running" });
  const asleep = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(asleep.status, 409);
  assert.equal(asleep.body.code, "agent_offline");

  // Ready call succeeds; concurrent 2nd caller gets 409 call_in_progress
  fake.setStartResult({ outcome: "ready", sdp: SAMPLE_ANSWER_SDP, realtimeSessionId: "rt_sess_2" });
  const first = await postStart(app.baseUrl, f, f.creator.email);
  assert.equal(first.status, 201);
  const callId = String(first.body.callId);

  const busy = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, "call_in_progress");

  // Another user (even server owner) cannot stop creator's active call via stop route -> 404
  assert.equal((await postStop(app.baseUrl, f, f.owner.email, callId)).status, 404);
  assert.equal(fake.stops.length, 0);

  // Creator stops -> 204, dispatches stop to Computer, releases busy lock
  assert.equal((await postStop(app.baseUrl, f, f.creator.email, callId)).status, 204);
  assert.equal(fake.stops.length, 1);
  assert.deepEqual(fake.stops[0], {
    agentId: f.agent.id,
    machineId: f.machine.id,
    callId,
    reason: "caller_hangup",
  });

  // Audit trail records caller, agent, timestamps, duration, and endReason — never SDP or transcript
  const auditRows = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, f.server.id),
    eq(integrationAuditEvents.targetId, f.agent.id),
  ));
  const startedAudit = auditRows.find((r) => r.eventType === AGENT_CODEX_REALTIME_CALL_STARTED);
  const endedAudit = auditRows.find((r) => r.eventType === AGENT_CODEX_REALTIME_CALL_ENDED);
  assert.ok(startedAudit, "expected started audit row");
  assert.ok(endedAudit, "expected ended audit row");
  assert.equal(startedAudit.actorId, f.creator.id);
  assert.equal(endedAudit.actorId, f.creator.id);
  const endedMeta = (endedAudit.metadata ?? {}) as Record<string, unknown>;
  assert.equal(endedMeta.callId, callId);
  assert.equal(endedMeta.endReason, "caller_hangup");
  assert.equal(typeof endedMeta.durationMs, "number");
  assert.ok(!JSON.stringify(startedAudit.metadata).includes("198.51.100.1"), "SDP must never be audited");
  assert.ok(!JSON.stringify(endedAudit.metadata).includes("198.51.100.1"), "SDP must never be audited");

  // Non-Codex runtime -> 409 unsupported_runtime; stopped agent -> 409 agent_offline
  await getDb().update(agents).set({ runtime: "claude" }).where(eq(agents.id, f.agent.id));
  const wrongRuntime = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(wrongRuntime.status, 409);
  assert.equal(wrongRuntime.body.code, "unsupported_runtime");

  await getDb().update(agents).set({ runtime: "codex", status: "stopped" }).where(eq(agents.id, f.agent.id));
  const stoppedRes = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(stoppedRes.status, 409);
  assert.equal(stoppedRes.body.code, "agent_offline");
});

test("daemon events renew lease, emit strictly to caller user room, ignore spoofed machineId, and close cleanly on daemon closed / Computer disconnect / caller disconnect", async ({ app }) => {
  const f = await seedFixture({ flag: true });
  const fake = fakeCodexOrchestrator();
  attachOrchestrator(app, fake.overrides);
  const { io, emitted, socketsByRoom } = fakeIo();
  registerCodexRealtimeStopSender(fake.overrides.stopAgentCodexRealtime);
  setCodexRealtimeCallerDisconnectGraceMsForTests(20);

  // 1. Daemon events: heartbeat (no socket emit), spoofed machine (ignored), transcript (caller room only), closed (single teardown)
  const call1 = await postStart(app.baseUrl, f, f.creator.email);
  assert.equal(call1.status, 201);
  const callId1 = String(call1.body.callId);

  await handleCodexRealtimeDaemonEvent(io, "wrong-machine-id", {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: callId1,
    event: { kind: "transcript_delta", role: "assistant", delta: "spoofed" },
  });
  assert.equal(emitted.length, 0);

  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: callId1,
    event: { kind: "heartbeat" },
  });
  assert.equal(emitted.length, 0, "heartbeats are never forwarded to browsers");

  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: callId1,
    event: { kind: "transcript_delta", role: "assistant", delta: "Hello from Codex" },
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.room, `user:${f.creator.id}`);
  assert.equal(emitted[0]!.event, AGENT_CODEX_REALTIME_SOCKET_EVENT);

  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: callId1,
    event: { kind: "closed", reason: "remote_closed" },
  });
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted[1]!.payload, {
    agentId: f.agent.id,
    callId: callId1,
    event: { kind: "closed", reason: "remote_closed" },
  });

  // 2. Computer disconnect releases lock immediately and emits closed(computer_disconnected) to caller only
  emitted.length = 0;
  const call2 = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(call2.status, 201);
  const callId2 = String(call2.body.callId);
  await handleCodexRealtimeMachineDisconnected(io, f.machine.id);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.room, `user:${f.owner.id}`);
  assert.deepEqual(emitted[0]!.payload, {
    agentId: f.agent.id,
    callId: callId2,
    event: { kind: "closed", reason: "computer_disconnected" },
  });

  // 3. Caller browser disconnect after grace releases lock and stops daemon call
  const call3 = await postStart(app.baseUrl, f, f.creator.email);
  assert.equal(call3.status, 201);
  const callId3 = String(call3.body.callId);
  socketsByRoom.set(`user:${f.creator.id}`, 0);
  await scheduleCodexRealtimeCallerDisconnectCheck(io, f.creator.id);
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(fake.stops.length, 1);
  assert.equal(fake.stops[0]!.callId, callId3);
  assert.equal(fake.stops[0]!.reason, "caller_disconnected");

  // Lock is released so a fresh call succeeds immediately
  const call4 = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(call4.status, 201);
  await postStop(app.baseUrl, f, f.owner.email, String(call4.body.callId));
  registerCodexRealtimeStopSender(null);
});

test("GET /api/servers/:id/machines projects codexRealtimeVoice only when flag is on, machine is online, and capability is advertised", async ({ app }) => {
  const f = await seedFixture({ flag: true });
  const fake = fakeCodexOrchestrator({ capable: true, machineStatus: "online" });
  attachOrchestrator(app, fake.overrides);

  const res = await fetch(`${app.baseUrl}/api/servers/${f.server.id}/machines`, {
    headers: { Authorization: `Bearer ${await tokenForHuman(f.owner.email)}`, "X-Server-Id": f.server.id },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { machines: Array<{ id: string; codexRealtimeVoice?: boolean }> };
  const row = body.machines.find((m) => m.id === f.machine.id);
  assert.equal(row?.codexRealtimeVoice, true);

  // Without capability -> false
  attachOrchestrator(app, fakeCodexOrchestrator({ capable: false, machineStatus: "online" }).overrides);
  const resNoCap = await fetch(`${app.baseUrl}/api/servers/${f.server.id}/machines`, {
    headers: { Authorization: `Bearer ${await tokenForHuman(f.owner.email)}`, "X-Server-Id": f.server.id },
  });
  const bodyNoCap = await resNoCap.json() as { machines: Array<{ id: string; codexRealtimeVoice?: boolean }> };
  assert.equal(bodyNoCap.machines.find((m) => m.id === f.machine.id)?.codexRealtimeVoice, false);
});

test("heartbeat re-checks authorization: turning codex_realtime_voice_v0 off or demoting an admin stops the live call with authorization_revoked and writes one ended audit", async ({ app }) => {
  const f = await seedFixture({ flag: true });
  const fake = fakeCodexOrchestrator();
  attachOrchestrator(app, fake.overrides);
  const { io, emitted } = fakeIo();
  registerCodexRealtimeStopSender(fake.overrides.stopAgentCodexRealtime);

  // Case 1: admin starts a call, then is demoted to ordinary member mid-call -> next heartbeat stops it
  const adminCall = await postStart(app.baseUrl, f, f.admin.email);
  assert.equal(adminCall.status, 201);
  const adminCallId = String(adminCall.body.callId);

  await getDb().update(serverMembers)
    .set({ role: "member" })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));

  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: adminCallId,
    event: { kind: "heartbeat" },
  });

  assert.equal(fake.stops.length, 1);
  assert.deepEqual(fake.stops[0], {
    agentId: f.agent.id,
    machineId: f.machine.id,
    callId: adminCallId,
    reason: "authorization_revoked",
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.room, `user:${f.admin.id}`);
  assert.deepEqual(emitted[0]!.payload, {
    agentId: f.agent.id,
    callId: adminCallId,
    event: { kind: "closed", reason: "authorization_revoked" },
  });

  // A subsequent daemon `closed` for the same call does not double-emit or write a second ended audit
  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: adminCallId,
    event: { kind: "closed", reason: "authorization_revoked" },
  });
  assert.equal(emitted.length, 1);
  assert.equal(fake.stops.length, 1, "closed event for unknown call must not trigger stop loop");

  // Case 2: owner starts a call, then codex_realtime_voice_v0 is turned off -> next heartbeat stops it
  emitted.length = 0;
  fake.stops.length = 0;
  const ownerCall = await postStart(app.baseUrl, f, f.owner.email);
  assert.equal(ownerCall.status, 201);
  const ownerCallId = String(ownerCall.body.callId);

  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY));

  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: ownerCallId,
    event: { kind: "heartbeat" },
  });

  assert.equal(fake.stops.length, 1);
  assert.deepEqual(fake.stops[0], {
    agentId: f.agent.id,
    machineId: f.machine.id,
    callId: ownerCallId,
    reason: "authorization_revoked",
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.room, `user:${f.owner.id}`);
  assert.deepEqual(emitted[0]!.payload, {
    agentId: f.agent.id,
    callId: ownerCallId,
    event: { kind: "closed", reason: "authorization_revoked" },
  });

  // Exactly one ended audit per call (2 calls -> 2 ended rows total)
  const endedRows = await getDb().select().from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, f.server.id),
    eq(integrationAuditEvents.eventType, AGENT_CODEX_REALTIME_CALL_ENDED),
  ));
  assert.equal(endedRows.length, 2);
  for (const row of endedRows) {
    assert.equal((row.metadata as Record<string, unknown>).endReason, "authorization_revoked");
  }

  // Case 3: unknown / lease-expired callId on daemon heartbeat sends stop("unknown_call") to Computer
  fake.stops.length = 0;
  await handleCodexRealtimeDaemonEvent(io, f.machine.id, {
    type: "agent:codex-realtime:event",
    agentId: f.agent.id,
    callId: "cr_expired_unknown_call",
    event: { kind: "heartbeat" },
  });
  assert.equal(fake.stops.length, 1);
  assert.deepEqual(fake.stops[0], {
    agentId: f.agent.id,
    machineId: f.machine.id,
    callId: "cr_expired_unknown_call",
    reason: "unknown_call",
  });

  registerCodexRealtimeStopSender(null);
});

test("POST /api/agents/:id/codex-realtime/ice-servers enforces authorization, offline/runtime guards, OpenAPI shape, no-store, fallback, and independent rate limits (#proj-mobile:#611)", async ({ app }) => {
  try {
    // 1. Flag off -> uniform 404 (never invokes TURN provider)
    const fOff = await seedFixture({ flag: false, agentVoiceFlag: true });
    let mintCalls = 0;
    setCodexRealtimeIceServersProviderForTests(async () => {
      mintCalls += 1;
      return { iceServers: [], expiresAt: null };
    });
    const offRes = await postIceServers(app.baseUrl, fOff, fOff.owner.email);
    assert.equal(offRes.status, 404);
    assert.equal(offRes.body.code, "agent_not_found");
    assert.equal(offRes.cacheControl, "no-store");
    assert.equal(mintCalls, 0);

    // 2. Authorization parity: ordinary member, guest, outsider, voiceCallable=false -> 404/403; owner/admin/creator -> 200
    const f = await seedFixture({ flag: true });
    const guestUser = await seedUser("cr-ice-guest");
    await seedBoundGuest({ serverId: f.server.id, userId: guestUser.id });

    setCodexRealtimeIceServersProviderForTests(async () => {
      mintCalls += 1;
      return {
        iceServers: [
          {
            urls: [
              "stun:stun.cloudflare.com:3478",
              "turn:turn.cloudflare.com:3478?transport=udp",
              "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            username: "u_ephemeral",
            credential: "c_ephemeral",
          },
        ],
        expiresAt: "2026-12-10T09:00:00.000Z",
      };
    });

    assert.equal((await postIceServers(app.baseUrl, f, f.member.email)).status, 404);
    const guestRes = await postIceServers(app.baseUrl, f, guestUser.email);
    assert.ok(guestRes.status === 403 || guestRes.status === 404);
    const outsiderRes = await postIceServers(app.baseUrl, f, f.outsider.email);
    assert.ok(outsiderRes.status === 403 || outsiderRes.status === 404);
    const fNoVoice = await seedFixture({ flag: true, voiceCallable: false });
    assert.equal((await postIceServers(app.baseUrl, fNoVoice, fNoVoice.owner.email)).status, 404);
    assert.equal(mintCalls, 0);

    for (const caller of [f.owner, f.admin, f.creator]) {
      const okRes = await postIceServers(app.baseUrl, f, caller.email);
      assert.equal(okRes.status, 200);
      assert.equal(okRes.cacheControl, "no-store");
      const parsed = agentCodexRealtimeIceServersResponseSchema.parse(okRes.body);
      assert.equal(parsed.iceServers.length, 1);
      assert.equal(parsed.iceServers[0]!.urls[2], "turns:turn.cloudflare.com:443?transport=tcp");
      assert.equal(parsed.expiresAt, "2026-12-10T09:00:00.000Z");
    }
    assert.equal(mintCalls, 3);

    // 3. Stopped agent -> 409 agent_offline; non-codex runtime -> 409 unsupported_runtime (no TURN mint)
    const fStopped = await seedFixture({ flag: true, status: "stopped" });
    const stoppedRes = await postIceServers(app.baseUrl, fStopped, fStopped.owner.email);
    assert.equal(stoppedRes.status, 409);
    assert.equal(stoppedRes.body.code, "agent_offline");
    assert.equal(mintCalls, 3);

    const fClaude = await seedFixture({ flag: true, runtime: "claude" });
    const claudeRes = await postIceServers(app.baseUrl, fClaude, fClaude.owner.email);
    assert.equal(claudeRes.status, 409);
    assert.equal(claudeRes.body.code, "unsupported_runtime");
    assert.equal(mintCalls, 3);

    // 4. Unconfigured TURN env (default provider) returns 200 with empty list & null expiresAt
    setCodexRealtimeIceServersProviderForTests(null);
    const fEmpty = await seedFixture({ flag: true });
    const prevId = process.env.CF_TURN_TOKEN_ID;
    const prevTok = process.env.CF_TURN_API_TOKEN;
    delete process.env.CF_TURN_TOKEN_ID;
    delete process.env.CF_TURN_API_TOKEN;
    try {
      const emptyRes = await postIceServers(app.baseUrl, fEmpty, fEmpty.owner.email);
      assert.equal(emptyRes.status, 200);
      assert.equal(emptyRes.cacheControl, "no-store");
      assert.deepEqual(emptyRes.body, { iceServers: [], expiresAt: null });
    } finally {
      if (prevId !== undefined) process.env.CF_TURN_TOKEN_ID = prevId;
      if (prevTok !== undefined) process.env.CF_TURN_API_TOKEN = prevTok;
    }

    // 5. Rate-limited after 12 ice-servers mints per agent/hour without consuming POST /calls budget
    const fRate = await seedFixture({ flag: true });
    const fake = fakeCodexOrchestrator();
    attachOrchestrator(app, fake.overrides);
    setCodexRealtimeIceServersProviderForTests(async () => ({ iceServers: [], expiresAt: null }));
    for (let i = 0; i < 12; i += 1) {
      assert.equal((await postIceServers(app.baseUrl, fRate, fRate.owner.email)).status, 200);
    }
    const limited = await postIceServers(app.baseUrl, fRate, fRate.owner.email);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "voice_rate_limited");
    assert.ok(Number(limited.retryAfter) >= 1);

    // POST /calls still succeeds because ice-servers uses a separate rate-limit bucket
    const callRes = await postStart(app.baseUrl, fRate, fRate.owner.email);
    assert.equal(callRes.status, 201);
    assert.equal((await postStop(app.baseUrl, fRate, fRate.owner.email, String(callRes.body.callId))).status, 204);
  } finally {
    setCodexRealtimeIceServersProviderForTests(null);
  }
});
