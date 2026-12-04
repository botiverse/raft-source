/**
 * Retired runtimes (old Kimi CLI, Gemini CLI, Copilot CLI): the server refuses
 * every start, a person's included, before anything is dispatched to the
 * Computer, whatever its version; a message sent meanwhile is kept unread and
 * reaches the agent once its owner switches its runtime and it starts. Real DB
 * rows and the real deliver/start paths; only the machine socket, Socket.IO
 * and the inbox-chain source are stubbed.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import type { Server as SocketServer } from "socket.io";
import { eq } from "drizzle-orm";

import { RETIRED_RUNTIME_IDS } from "@botiverse/raft-shared";
import type { ServerToMachineMessage } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, machines, serverMembers, servers, users } from "../db/schema";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { seedRunningConnection } from "../test/machineConnectionFixture";
import { AgentOrchestrator } from "./agentOrchestrator";
import * as channelService from "./channelService";
import { createMessage, deliverMessageToAgent } from "./messageService";

afterEach(async () => {
  await closeTestDatabase();
});

function fakeIo(): SocketServer {
  const operator = { in: () => operator, to: () => operator, except: () => operator, socketsJoin: () => undefined, emit: () => true };
  return { in: () => operator, to: () => operator } as unknown as SocketServer;
}

class CapturingOrchestrator extends AgentOrchestrator {
  readonly starts: Array<Extract<ServerToMachineMessage, { type: "agent:start" }>> = [];
  readonly events: Array<[string, Record<string, unknown>]> = [];
  readonly breakerCalls: string[] = [];

  constructor() {
    super();
    const recordEvent = (this as any).recordEvent.bind(this);
    (this as any).recordEvent = (name: string, attrs: Record<string, unknown> = {}) => {
      this.events.push([name, attrs]);
      return recordEvent(name, attrs);
    };
    const crashLoop = (this as any).wakeCrashLoopBreaker;
    for (const method of ["automaticWakeHold", "recordStart"] as const) {
      const original = crashLoop[method].bind(crashLoop);
      crashLoop[method] = (...args: unknown[]) => {
        this.breakerCalls.push(`wakeCrashLoop.${method}`);
        return original(...args);
      };
    }
  }

  protected override async sendToMachine(_machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
    if (msg.type === "agent:start") this.starts.push(msg);
    return true;
  }

  protected override async selectResumeInbox(agentId: string): Promise<channelService.AgentInboxChainSelection> {
    return { source: "chain", rows: await referenceAgentInboxChain(agentId) } as channelService.AgentInboxChainSelection;
  }

  pendingStarts(): number {
    return (this as any).pendingAgentStartAcks.size;
  }
}

async function seed(runtime: string, status: "active" | "inactive" = "inactive") {
  const db = getDb();
  const tag = `retired-${runtime}-${Math.random().toString(36).slice(2, 8)}`;
  const [owner] = await db.insert(users).values({ email: `${tag}@example.com`, name: tag, passwordHash: "hash", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "Retired", slug: tag, ownerId: owner!.id }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({ serverId: server!.id, userId: owner!.id, name: "box", apiKeyHash: `hash-${tag}` }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "oldtimer",
    status,
    runtime,
    model: "default",
    executionMode: "byoc",
    machineId: machine!.id,
    creatorType: "user",
    creatorId: owner!.id,
  }).returning();
  return { owner: owner!, server: server!, machine: machine!, agent: agent! };
}

/** A connected, current Computer that has every runtime: nothing but the runtime itself refuses the start. */
function bindMachine(orchestrator: AgentOrchestrator, machineId: string, serverId: string): void {
  seedRunningConnection(orchestrator, machineId, serverId, { runtimes: ["kimi", "gemini", "copilot", "kimi-sdk", "claude"] });
}

for (const runtime of RETIRED_RUNTIME_IDS) {
  test(`${runtime}: every start is refused before dispatch and the breakers, with a trace`, async ({ db: _db }) => {
    const { server, machine, agent } = await seed(runtime);
    const orchestrator = new CapturingOrchestrator();
    orchestrator.setIO(fakeIo());
    try {
      bindMachine(orchestrator, machine.id, server.id);
      const wakeMessage = { message_id: "m-1", channel_id: "channel-1", seq: 1, content: "hi" } as never;
      assert.deepEqual(await orchestrator.startAgent(agent.id, { wakeMessage }), { outcome: "skipped", reason: "runtime_retired" });
      assert.deepEqual(await orchestrator.startAgent(agent.id, { control: "human_start" }), { outcome: "skipped", reason: "runtime_retired" });
      assert.deepEqual(await orchestrator.startAgent(agent.id, { startCause: "app_inbox_wake" }), { outcome: "skipped", reason: "runtime_retired" });
      assert.equal(orchestrator.starts.length, 0, "no agent:start");
      assert.equal(orchestrator.pendingStarts(), 0, "no start kept for a replay");
      assert.deepEqual(orchestrator.breakerCalls, [], "neither breaker sees it");
      const suppressed = orchestrator.events.filter(([name, attrs]) => name === "server.agent.wake.suppressed" && attrs.reason === "runtime_retired");
      assert.deepEqual(suppressed.map(([, attrs]) => attrs.start_cause), ["message", "manual", "app_inbox_wake"]);
    } finally {
      await orchestrator.shutdown();
    }
  });
}

test("a message to a stopped retired-runtime agent does not wake it, waits unread, and reaches it once its runtime is switched and it starts", async ({ db: _db }) => {
  const { owner, server, machine, agent } = await seed("kimi");
  const orchestrator = new CapturingOrchestrator();
  orchestrator.setIO(fakeIo());
  try {
    bindMachine(orchestrator, machine.id, server.id);
    const dm = await channelService.findOrCreateDM(server.id, owner.id, agent.id);
    assert.ok(dm);
    const message = await createMessage(dm.id, "user", owner.id, "are you there?");
    assert.deepEqual(await deliverMessageToAgent(orchestrator, message.id, agent.id), { status: "dropped", reason: "wake_suppressed" });
    assert.equal(orchestrator.starts.length, 0, "the message does not start it");
    assert.equal(orchestrator.events.filter(([name, attrs]) => name === "server.agent.wake.suppressed" && attrs.reason === "runtime_retired").length, 1);

    // The owner switches it to Kimi Code (the settings route writes the row and evicts the cache).
    await getDb().update(agents).set({ runtime: "kimi-sdk" }).where(eq(agents.id, agent.id));
    orchestrator.evictCache(agent.id);

    const started = await orchestrator.startAgent(agent.id, { control: "human_start" });
    assert.equal(started.outcome, "dispatched");
    assert.equal(orchestrator.starts.length, 1);
    assert.equal(orchestrator.starts[0]!.config.runtime, "kimi-sdk");
    const carried = [
      ...(orchestrator.starts[0]!.wakeMessage ? [orchestrator.starts[0]!.wakeMessage] : []),
      ...(orchestrator.starts[0]!.resumeMessages ?? []),
    ];
    assert.ok(carried.some((m) => m.message_id === message.id), `the start carries the message that waited; carried ${JSON.stringify(carried.map((m) => m.message_id))}`);
  } finally {
    await orchestrator.shutdown();
  }
});

test("an agent last seen running when its runtime retired: a delivery its Computer hands back is not turned into a start, and the message reaches it after the switch", async ({ db: _db }) => {
  const { owner, server, machine, agent } = await seed("gemini", "active");
  const orchestrator = new CapturingOrchestrator();
  orchestrator.setIO(fakeIo());
  try {
    bindMachine(orchestrator, machine.id, server.id);
    const dm = await channelService.findOrCreateDM(server.id, owner.id, agent.id);
    assert.ok(dm);
    const message = await createMessage(dm.id, "user", owner.id, "still there?");
    // Sent to the Computer as to a running agent; it has no process and hands it back.
    assert.equal((await deliverMessageToAgent(orchestrator, message.id, agent.id)).status, "queued");
    const deliver = { type: "agent:deliver", agentId: agent.id, seq: 1, deliveryId: "delivery-1", message: { message_id: message.id, channel_id: dm.id, seq: 1, content: "still there?" } } as never;
    (orchestrator as any).trackPendingAgentDeliveryAck(machine.id, deliver, { scheduleTimeout: false });
    await orchestrator.handleMachineMessage(machine.id, { type: "agent:delivery:rejected", agentId: agent.id, seq: 1, deliveryId: "delivery-1", reason: "no_process" } as never);
    assert.equal(orchestrator.starts.length, 0, "the handed-back delivery does not start it");
    assert.deepEqual(
      orchestrator.events.filter(([name, attrs]) => name === "server.agent.wake.suppressed" && attrs.reason === "runtime_retired").map(([, attrs]) => attrs.start_cause),
      ["message"],
      "its start was asked for and refused",
    );

    await getDb().update(agents).set({ runtime: "antigravity" }).where(eq(agents.id, agent.id));
    orchestrator.evictCache(agent.id);
    assert.equal((await orchestrator.startAgent(agent.id, { control: "human_start" })).outcome, "dispatched");
    const carried = [
      ...(orchestrator.starts[0]!.wakeMessage ? [orchestrator.starts[0]!.wakeMessage] : []),
      ...(orchestrator.starts[0]!.resumeMessages ?? []),
    ];
    assert.ok(carried.some((m) => m.message_id === message.id), `the start carries the message that waited; carried ${JSON.stringify(carried.map((m) => m.message_id))}`);
  } finally {
    await orchestrator.shutdown();
  }
});
