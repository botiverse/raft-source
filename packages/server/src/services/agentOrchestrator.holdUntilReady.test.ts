import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { BasicTracer, MemoryTraceSink, type ServerToMachineMessage } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agents, machines, users } from "../db/schema";
import { AgentOrchestrator } from "./agentOrchestrator";
import { registerMachine } from "./machineService";
import type { ReplicaStateStore } from "./replicaStateStore";
import { createServer } from "./serverService";

// #150: a machine connection gets no agent:start and no agent:deliver before
// its `ready` passed the version floor (the registration commit plays no part).
// Since 1.39.0 below-floor Computers reconnect every minute; the register-time
// retries sent them starts before their ready was refused, and old daemons
// acked and ran them. A machine refused for its version stays held while away.

afterEach(async () => {
  await closeTestDatabase();
});

function store(): ReplicaStateStore {
  return {
    isAvailable: () => false,
    registerMachineReplica: async () => "generation-1",
    restoreMachineReplicaGeneration: async () => {},
    unregisterMachineReplica: async () => {},
    refreshMachineReplica: async () => "refreshed",
    hasMachineReplica: async () => true,
    getMachineReplicaOwner: async () => "replica-1",
    bumpMachineStatusVersion: async () => 1,
    getMachineStatusVersion: async () => 1,
    acquireWakeLock: async () => true,
    releaseWakeLock: async () => {},
    setAgentActivity: async () => {},
    getAgentActivity: async () => null,
    getWakeCrashLoopState: async () => null,
    compareAndSetWakeCrashLoopState: async () => true,
    setAgentRuntimeError: async () => {},
    getAgentRuntimeError: async () => null,
    setAgentContextViewAvailability: async () => {},
    getAgentContextViewAvailability: async () => null,
    clearAgentContextViewAvailability: async () => {},
    setMachineMeta: async () => {},
    getMachineMeta: async () => null,
    clearMachineMeta: async () => {},
  } as ReplicaStateStore;
}

type Frame = ServerToMachineMessage;

function fakeWs() {
  const frames: Frame[] = [];
  return {
    frames,
    readyState: 1,
    OPEN: 1,
    send(raw: string) { frames.push(JSON.parse(raw) as Frame); },
    close() { this.readyState = 3; },
    terminate() { this.readyState = 3; },
    // A version-refused socket is parked (parkedRefusedConnections.ts), which listens on it.
    on() {},
    off() {},
  };
}

type Internals = {
  pendingAgentStartAcks: Map<string, { machineId: string; msg: { agentId: string } }>;
  pendingAgentDeliveryAcks: Map<string, { machineId: string; parked: boolean; parkedReason?: string }>;
  sendAgentDeliveryWithAckRetry(machineId: string, msg: Frame, errorContext: string): Promise<boolean>;
};

async function setup(label: string) {
  const db = getDb();
  const [user] = await db.insert(users)
    .values({ email: `hold-${label}@slock.test`, name: `hold-${label}`, passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer(`Hold ${label}`, `hold-${label}`, user!.id);
  const { machine } = await registerMachine(server.id, user!.id, `hold-${label}-machine`);
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `hold-${label}-agent`, machineId: machine.id, status: "inactive",
  }).returning();
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const internals = orchestrator as unknown as Internals;
  const ws = fakeWs();
  await orchestrator.registerMachine(machine.id, server.id, ws as never);
  const ready = (computerVersion: string | undefined) => orchestrator.handleMachineMessage(machine.id, {
    type: "ready",
    runtimes: ["claude"],
    runningAgents: [],
    daemonVersion: computerVersion ?? "1.0.20",
    daemonInstanceId: `inst-${label}`,
    ...(computerVersion !== undefined ? { computerVersion } : {}),
  } as never, ws as never);
  const deliver = (seq: number) => internals.sendAgentDeliveryWithAckRetry(machine.id, {
    type: "agent:deliver",
    agentId: agent!.id,
    seq,
    deliveryId: `delivery-${label}-${seq}`,
    message: {
      id: `message-${label}-${seq}`, channel_id: `channel-${label}`, channel_name: "general", channel_type: "channel",
      sender_name: "owner", sender_type: "human", content: "hello", timestamp: new Date().toISOString(), seq,
    },
  } as never, "test");
  const sent = (type: Frame["type"]) => ws.frames.filter((frame) => frame.type === type && "agentId" in frame && frame.agentId === agent!.id);
  const pendingStarts = () => [...internals.pendingAgentStartAcks.values()].filter((pending) => pending.msg.agentId === agent!.id);
  return { orchestrator, internals, ws, ready, deliver, sent, pendingStarts, machineId: machine.id, serverId: server.id, agentId: agent!.id };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

for (const [label, version] of [["below", "1.0.13"], ["unknown", undefined]] as const) {
  test(`a ${label}-floor Computer: nothing requested before its ready is refused reaches it`, async ({ db: _db }) => {
    const t = await setup(`refused-${label}`);
    await t.orchestrator.startAgent(t.agentId);
    await t.deliver(1);
    assert.deepEqual(t.sent("agent:start"), [], "no start before the ready");
    assert.deepEqual(t.sent("agent:deliver"), [], "no delivery before the ready");
    await t.ready(version);
    await settle();
    assert.deepEqual(t.sent("agent:start"), [], "a refused ready gets no start");
    assert.deepEqual(t.sent("agent:deliver"), [], "nor a delivery");
    assert.deepEqual(t.pendingStarts(), [], "the held start ended with the refusal");
    const [row] = await getDb().select({ status: agents.status }).from(agents).where(eq(agents.id, t.agentId));
    assert.equal(row?.status, "inactive");
    // Away now, its refusal recorded: still held, and a start makes no pending start.
    assert.equal(await t.orchestrator.isMachineAgentWorkHeld(t.machineId), true, "a refused machine stays held while away");
    const skipped = await t.orchestrator.startAgent(t.agentId);
    assert.equal((skipped as { reason?: string }).reason, "computer_version_unsupported");
    assert.deepEqual(t.pendingStarts(), []);
    await t.orchestrator.shutdown();
  });
}

test("a supported Computer: a start and a delivery requested before its ready go out once, after it is accepted", async ({ db: _db }) => {
  const t = await setup("supported");
  assert.equal(await t.orchestrator.isMachineAgentWorkHeld(t.machineId), false, "the agent list and readiness do not call it too old meanwhile");
  await t.orchestrator.startAgent(t.agentId);
  await t.deliver(1);
  assert.deepEqual(t.sent("agent:start"), [], "the start is held");
  assert.deepEqual(t.sent("agent:deliver"), [], "the delivery is held");
  assert.equal(t.pendingStarts().length, 1, "the start waits here, pending");
  const parked = [...t.internals.pendingAgentDeliveryAcks.values()].filter((pending) => pending.machineId === t.machineId);
  assert.equal(parked.length, 1);
  assert.equal(parked[0]!.parked, true, "the delivery waits parked");
  await t.ready("1.0.60");
  await settle();
  assert.equal(t.sent("agent:start").length, 1, "the start goes out exactly once");
  assert.equal(t.sent("agent:deliver").length, 1, "the delivery goes out exactly once");
  assert.equal(await t.orchestrator.isMachineAgentWorkHeld(t.machineId), false);
  await t.orchestrator.shutdown();
});

test("a ready before the registration commit: exactly one start, once the commit lands", async ({ db: _db }) => {
  const db = getDb();
  const [user] = await db.insert(users)
    .values({ email: "hold-inflight@slock.test", name: "hold-inflight", passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer("Hold inflight", "hold-inflight", user!.id);
  const { machine } = await registerMachine(server.id, user!.id, "hold-inflight-machine");
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "hold-inflight-agent", machineId: machine.id, status: "inactive" }).returning();
  let commit!: (generation: string) => void;
  const slowStore = { ...store(), registerMachineReplica: () => new Promise<string>((resolve) => { commit = resolve; }) } as ReplicaStateStore;
  const orchestrator = new AgentOrchestrator(slowStore, undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const accepted: string[] = [];
  orchestrator.on("machine:ready-accepted", (event: { machineId: string }) => accepted.push(event.machineId));
  const ws = fakeWs();
  const registering = orchestrator.registerMachine(machine.id, server.id, ws as never);
  await vi.waitFor(() => assert.equal(typeof commit, "function"));
  await orchestrator.startAgent(agent!.id);
  const starts = () => ws.frames.filter((frame) => frame.type === "agent:start");
  assert.deepEqual(starts(), [], "not before the ready");
  await orchestrator.handleMachineMessage(machine.id, {
    type: "ready", runtimes: ["claude"], runningAgents: [], daemonVersion: "1.0.60", computerVersion: "1.0.60", daemonInstanceId: "inst-inflight",
  } as never, ws as never);
  await settle();
  // Not local yet (no generation): the ready's reconcile parks the start.
  assert.deepEqual(starts(), [], "nothing before the commit");
  assert.deepEqual(accepted, [], "the event waits for the commit");
  commit("generation-1");
  await registering;
  await settle();
  assert.equal(starts().length, 1, "exactly one start, at the commit");
  assert.deepEqual(accepted, [machine.id], "the event fires once, at the commit");
  await orchestrator.shutdown();
});

test("a ready during the replica repair after a quick reconnect: work goes out, and the event fires once", async ({ db: _db }) => {
  const db = getDb();
  const [user] = await db.insert(users)
    .values({ email: "hold-repair@slock.test", name: "hold-repair", passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer("Hold repair", "hold-repair", user!.id);
  const { machine } = await registerMachine(server.id, user!.id, "hold-repair-machine");
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "hold-repair-agent", machineId: machine.id, status: "inactive" }).returning();
  let unregistered: (() => void) | undefined;
  let repaired: ((generation: string) => void) | undefined;
  let registrations = 0;
  const repairStore = {
    ...store(),
    // The first two (each socket's registration) commit at once; the third is the repair.
    registerMachineReplica: () => {
      registrations += 1;
      if (registrations <= 2) return Promise.resolve(`generation-${registrations}`);
      return new Promise<string>((resolve) => { repaired = resolve; });
    },
    // The old generation's unregister waits; later ones (shutdown) do not.
    unregisterMachineReplica: () => (unregistered ? Promise.resolve() : new Promise<void>((resolve) => { unregistered = resolve; })),
  } as ReplicaStateStore;
  const orchestrator = new AgentOrchestrator(repairStore, undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const internals = orchestrator as unknown as {
    pendingMachineDisconnects: Map<string, unknown>;
    applyMachineDisconnectProjection(machineId: string, pending: unknown): Promise<void>;
  };
  const accepted: string[] = [];
  orchestrator.on("machine:ready-accepted", (event: { machineId: string }) => accepted.push(event.machineId));
  const ws1 = fakeWs();
  await orchestrator.registerMachine(machine.id, server.id, ws1 as never);
  await orchestrator.handleMachineDisconnect(machine.id, ws1 as never, { cause: "socket_close" });
  const pending = internals.pendingMachineDisconnects.get(machine.id);
  assert.ok(pending, "the disconnect projection is scheduled");
  // The projection runs (its grace elapsed) and waits on the old generation's unregister.
  const projection = internals.applyMachineDisconnectProjection(machine.id, pending);
  await vi.waitFor(() => assert.equal(typeof unregistered, "function"));
  // The quick reconnect commits and makes its register-time emit while no ready is in.
  const ws2 = fakeWs();
  await orchestrator.registerMachine(machine.id, server.id, ws2 as never);
  await orchestrator.startAgent(agent!.id);
  const starts = () => ws2.frames.filter((frame) => frame.type === "agent:start");
  assert.deepEqual(starts(), [], "not before the ready");
  // The projection sees the new connection and repairs its mapping: generation cleared, re-registering.
  unregistered!();
  await vi.waitFor(() => assert.equal(typeof repaired, "function"));
  await orchestrator.handleMachineMessage(machine.id, {
    type: "ready", runtimes: ["claude"], runningAgents: [], daemonVersion: "1.0.60", computerVersion: "1.0.60", daemonInstanceId: "inst-repair",
  } as never, ws2 as never);
  await settle();
  // No generation during the repair: the ready's reconcile parks the start.
  assert.deepEqual(accepted, [], "the event waits for the repaired generation");
  repaired!("generation-3");
  await projection;
  await settle();
  assert.equal(starts().length, 1, "exactly one start, once the repair sets the generation");
  assert.deepEqual(accepted, [machine.id], "the event fires once, when the repair sets the generation");
  await orchestrator.shutdown();
});

test("a ready that arrives while its socket is still registering is handled once registration has the socket", async ({ db: _db }) => {
  const db = getDb();
  const [user] = await db.insert(users)
    .values({ email: "hold-early@slock.test", name: "hold-early", passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer("Hold early", "hold-early", user!.id);
  const { machine } = await registerMachine(server.id, user!.id, "hold-early-machine");
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "hold-early-agent", machineId: machine.id, status: "inactive" }).returning();
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const accepted: string[] = [];
  orchestrator.on("machine:ready-accepted", (event: { machineId: string }) => accepted.push(event.machineId));
  const ws = fakeWs();
  // registerMachine yields before the socket becomes the machine's connection.
  const registering = orchestrator.registerMachine(machine.id, server.id, ws as never);
  await orchestrator.handleMachineMessage(machine.id, {
    type: "ready", runtimes: ["claude"], runningAgents: [], daemonVersion: "1.0.60", computerVersion: "1.0.60", daemonInstanceId: "inst-early",
  } as never, ws as never);
  await registering;
  await settle();
  assert.deepEqual(accepted, [machine.id], "the early ready was not lost");
  await orchestrator.startAgent(agent!.id);
  await settle();
  assert.equal(ws.frames.filter((frame) => frame.type === "agent:start").length, 1, "work flows on this connection");
  await orchestrator.shutdown();
});

test("a disconnected machine refused for its version in the last day is held; an old refusal or a supported version is not", async ({ db: _db }) => {
  const db = getDb();
  const [user] = await db.insert(users)
    .values({ email: "hold-offline@slock.test", name: "hold-offline", passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer("Hold offline", "hold-offline", user!.id);
  const machineIds: Record<string, string> = {};
  const now = Date.now();
  const cases = {
    refused: { computerVersion: "1.0.40", versionRefusedAt: new Date(now - 60_000) },
    stale: { computerVersion: "1.0.40", versionRefusedAt: new Date(now - 25 * 60 * 60 * 1000) },
    reinstalled: { computerVersion: "1.0.60", versionRefusedAt: new Date(now - 60_000) },
    never: { computerVersion: "1.0.40", versionRefusedAt: null },
  };
  for (const [name, fields] of Object.entries(cases)) {
    const { machine } = await registerMachine(server.id, user!.id, `hold-offline-${name}`);
    await db.update(machines).set(fields).where(eq(machines.id, machine.id));
    machineIds[name] = machine.id;
  }
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: "hold-offline-agent", machineId: machineIds.refused!, status: "inactive" }).returning();
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  assert.equal(await orchestrator.isMachineAgentWorkHeld(machineIds.refused!), true);
  assert.equal(await orchestrator.isMachineAgentWorkHeld(machineIds.stale!), false, "a refusal over a day old");
  assert.equal(await orchestrator.isMachineAgentWorkHeld(machineIds.reinstalled!), false, "its recorded version is supported now");
  assert.equal(await orchestrator.isMachineAgentWorkHeld(machineIds.never!), false, "never refused");
  // Another replica holds it on a supported version now (the mirrored fact): not held.
  const mirrored = new AgentOrchestrator({
    ...store(),
    isAvailable: () => true,
    getMachineMeta: async () => ({ computerVersion: "1.0.60", computerVersionObservedAt: new Date().toISOString() }),
  } as ReplicaStateStore, undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  assert.equal(await mirrored.isMachineAgentWorkHeld(machineIds.refused!), false, "a live supported version outranks the refusal row");
  await mirrored.shutdown();
  const result = await orchestrator.startAgent(agent!.id);
  assert.equal((result as { reason?: string }).reason, "computer_version_unsupported");
  const pending = (orchestrator as unknown as Internals).pendingAgentStartAcks;
  assert.equal([...pending.values()].filter((entry) => entry.msg.agentId === agent!.id).length, 0, "no pending start");
  await orchestrator.shutdown();
});
