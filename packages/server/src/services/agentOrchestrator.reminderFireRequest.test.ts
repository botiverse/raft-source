import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import type { MachineToServerMessage, ServerToMachineMessage } from "@botiverse/raft-shared";
import { REMINDER_FIRE_REQUEST_CAPABILITY } from "@botiverse/raft-shared/src/apps/reminder/protocol";

import { getDb } from "../db/index";
import { agents, channels, servers, users } from "../db/schema";
import {
  createReminder,
  getReminderById,
  type ReminderRow,
} from "../apps/reminder/service";
import { AgentOrchestrator } from "./agentOrchestrator";


async function seed() {
  const [user] = await getDb().insert(users).values({
    id: "11111111-1111-4111-8111-111111118802",
    email: "fire-request-transition@example.com",
    name: "Reminder Fire Request",
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const [server] = await getDb().insert(servers).values({
    id: "22222222-2222-4222-8222-222222228802",
    name: "Reminder Fire Request",
    slug: "fire-request-transition",
    ownerId: user!.id,
  }).returning();
  const [agent] = await getDb().insert(agents).values({
    id: "33333333-3333-4333-8333-333333338802",
    serverId: server!.id,
    name: "fire-request-agent",
    status: "active",
    model: "sonnet",
    runtime: "claude",
    executionMode: "byoc",
  }).returning();
  const [channel] = await getDb().insert(channels).values({
    id: "44444444-4444-4444-8444-444444448802",
    serverId: server!.id,
    name: "fire-request-target",
    type: "channel",
  }).returning();
  return { user: user!, server: server!, agent: agent!, channel: channel! };
}

function request(
  agentId: string,
  reminderId: string,
  version: number,
  requestId = "request-1",
  firedAtClient = new Date().toISOString(),
): MachineToServerMessage {
  return {
    type: "reminder.fire_request",
    agentId,
    reminderId,
    version,
    requestId,
    firedAtClient,
  };
}

function bindConnection(
  orchestrator: AgentOrchestrator,
  input: {
    serverId: string;
    daemonVersion: string;
    computerVersion: string;
    capabilities?: string[];
  },
): void {
  (orchestrator as any).machineConnections.set("fire-request-machine", {
    ws: {},
    machineId: "fire-request-machine",
    serverId: input.serverId,
    principalKind: "computer",
    connectionEpochId: "fire-request-connection",
    heartbeatTimer: null,
    runtimeAccountUsageTimer: null,
    lastPong: Date.now(),
    lastIngressAt: Date.now(),
    daemonVersion: input.daemonVersion,
    capabilities: new Set(input.capabilities ?? []),
    runtimes: [],
    migrationTransport: null,
    shutdownIntent: null,
    computerVersion: input.computerVersion,
  });
}

function observeFireRequest(
  orchestrator: AgentOrchestrator,
  agent: { id: string; serverId: string },
) {
  const deliveries: Array<{ agentId: string; content: string }> = [];
  const upserts: ReminderRow[] = [];
  const cancels: Array<{ agentId: string; reminderId: string; version: number }> = [];
  const sink = new MemoryTraceSink();
  const results: ServerToMachineMessage[] = [];
  (orchestrator as any).validateMachineAgentMessage = async () => agent;
  (orchestrator as any).deliverMessage = async (
    agentId: string,
    message: { content: string },
  ) => {
    deliveries.push({ agentId, content: message.content });
    return { status: "queued" };
  };
  orchestrator.pushReminderUpsert = async (_agentId, row) => {
    upserts.push(row);
    return true;
  };
  orchestrator.pushReminderCancel = async (agentId, reminderId, version) => {
    cancels.push({ agentId, reminderId, version });
    return true;
  };
  (orchestrator as any).sendToMachine = async (_machineId: string, message: ServerToMachineMessage) => {
    results.push(message);
    return true;
  };
  (orchestrator as any).tracer = new BasicTracer({ sink });
  return {
    deliveries,
    upserts,
    cancels,
    results,
    get receiptOutcomes() {
      return sink.getAllSpans()
        .filter((span) => span.name === "server.app_source.receipt")
        .map((span) => span.attrs?.outcome)
        .filter((outcome): outcome is string => typeof outcome === "string");
    },
  };
}

test("fire-request returns a typed premature duration without changing row or waking", async ({ db }) => {

  const { user, server, agent, channel } = await seed();
  const row = await createReminder({
    serverId: server.id,
    ownerAgentId: agent.id,
    targetChannelId: channel.id,
    msgId: null,
    title: "typed premature",
    fireAt: new Date(Date.now() + 9_000),
    payload: null,
    createdBy: { type: "human", id: user.id },
  });
  const orchestrator = new AgentOrchestrator();
  bindConnection(orchestrator, {
    serverId: server.id,
    daemonVersion: "1.0.16",
    computerVersion: "99.0.0",
    capabilities: [REMINDER_FIRE_REQUEST_CAPABILITY],
  });
  const observed = observeFireRequest(orchestrator, agent);

  await orchestrator.handleMachineMessage(
    "fire-request-machine",
    request(agent.id, row.id, row.version),
  );
  const unchanged = await getReminderById(row.id);
  assert.ok(unchanged);
  assert.equal(unchanged.version, row.version);
  assert.equal(unchanged.status, "scheduled");
  assert.deepEqual(observed.deliveries, []);
  assert.deepEqual(observed.upserts, []);
  assert.deepEqual(observed.cancels, []);
  const [result] = observed.results;
  assert.equal(result?.type, "reminder.fire_request.result");
  if (result?.type === "reminder.fire_request.result") {
    assert.equal(result.outcome, "premature");
    if (result.outcome === "premature") {
      assert.equal(result.reason, "premature_fire");
      assert.ok(result.retryAfterMs > 0 && result.retryAfterMs <= 9_000);
      assert.equal(Date.parse(result.dueAt), row.fireAt.getTime());
    }
  }
});

test("fire-request commits once and replays the same accepted terminal after response loss", async ({ db }) => {

  const { user, server, agent, channel } = await seed();
  const row = await createReminder({
    serverId: server.id,
    ownerAgentId: agent.id,
    targetChannelId: channel.id,
    msgId: null,
    title: "typed accepted replay",
    fireAt: new Date(Date.now() - 5_000),
    payload: null,
    createdBy: { type: "human", id: user.id },
  });
  const orchestrator = new AgentOrchestrator();
  bindConnection(orchestrator, {
    serverId: server.id,
    daemonVersion: "1.0.16",
    computerVersion: "0.0.1",
    capabilities: [REMINDER_FIRE_REQUEST_CAPABILITY],
  });
  const observed = observeFireRequest(orchestrator, agent);
  const message = request(agent.id, row.id, row.version, "lost-response-request");

  await orchestrator.handleMachineMessage("fire-request-machine", message);
  await orchestrator.handleMachineMessage("fire-request-machine", message);

  const converged = await getReminderById(row.id);
  assert.ok(converged);
  assert.equal(converged.status, "fired");
  assert.equal(converged.version, row.version + 1);
  assert.equal(observed.deliveries.length, 0, "fire-request never delivers a Server-side wake");
  assert.equal(observed.cancels.length, 1, "duplicate request cannot repeat lifecycle transport");
  assert.deepEqual(
    observed.results.map((result) =>
      result.type === "reminder.fire_request.result"
        ? [result.outcome, result.requestId]
        : [result.type]
    ),
    [["accepted", "lost-response-request"], ["accepted", "lost-response-request"]],
  );
});

test("fire-request reports non-catchup when an on-time Computer fire reaches Server late", async ({ db }) => {

  const { user, server, agent, channel } = await seed();
  const dueAt = new Date(Date.now() - 5_000);
  const row = await createReminder({
    serverId: server.id,
    ownerAgentId: agent.id,
    targetChannelId: channel.id,
    msgId: null,
    title: "typed on-time with delayed Server arrival",
    fireAt: dueAt,
    payload: null,
    createdBy: { type: "human", id: user.id },
  });
  const orchestrator = new AgentOrchestrator();
  bindConnection(orchestrator, {
    serverId: server.id,
    daemonVersion: "1.0.16",
    computerVersion: "0.0.1",
    capabilities: [REMINDER_FIRE_REQUEST_CAPABILITY],
  });
  const observed = observeFireRequest(orchestrator, agent);

  await orchestrator.handleMachineMessage(
    "fire-request-machine",
    request(
      agent.id,
      row.id,
      row.version,
      "delayed-server-request",
      new Date(dueAt.getTime() + 250).toISOString(),
    ),
  );

  const [result] = observed.results;
  assert.equal(result?.type, "reminder.fire_request.result");
  if (result?.type === "reminder.fire_request.result") {
    assert.equal(result.outcome, "accepted");
    if (result.outcome === "accepted") {
      assert.equal(result.catchup, false);
    }
  }
});
