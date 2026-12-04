import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { users } from "../db/schema";
import { machinePreReadyFramesTotal, machineReadyInstanceIdInvalidTotal } from "../metrics";
import { AgentOrchestrator } from "./agentOrchestrator";
import { registerMachine } from "./machineService";
import { PRE_READY_ALLOWED_FRAME_CLASS, daemonInstanceIdProblem, preReadyFrameDisposition, preReadyFrameTypeLabel } from "./readyAdmission";
import type { ReplicaStateStore } from "./replicaStateStore";
import { createServer } from "./serverService";

// Ready admission, observe only (readyAdmission.ts): what an enforcing gate
// would refuse or drop is recorded; behaviour is unchanged.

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

type FakeWs = { readyState: number; OPEN: number; closes: Array<[number, string]>; sent: string[]; send: (data: string) => void; close: (code?: number, reason?: string) => void; terminate: () => void };

function fakeWs(): FakeWs {
  return {
    readyState: 1,
    OPEN: 1,
    closes: [],
    sent: [],
    send(data: string) { this.sent.push(data); },
    close(code = 1000, reason = "") { this.closes.push([code, reason]); this.readyState = 3; },
    terminate() { this.readyState = 3; },
  };
}

async function connect(label: string) {
  const [user] = await getDb()
    .insert(users)
    .values({ email: `ra-${label}@slock.test`, name: `ra-${label}`, passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer(`RA ${label}`, `ra-${label}`, user!.id);
  const { machine } = await registerMachine(server.id, user!.id, `ra-${label}-machine`);
  const sink = new MemoryTraceSink();
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink }));
  const ws = fakeWs();
  await orchestrator.registerMachine(machine.id, server.id, ws as never);
  const send = (msg: Record<string, unknown>) => orchestrator.handleMachineMessage(machine.id, msg as never, ws as never);
  const ready = (fields: Record<string, unknown> = {}) => send({
    type: "ready",
    runtimes: [],
    runningAgents: [],
    daemonVersion: "1.41.0",
    computerVersion: "1.41.0",
    daemonInstanceId: "0b7f4c9e-2d1a-4f4e-9d55-3f3f6b1f3c11",
    ...fields,
  });
  const connected = () => (orchestrator as unknown as { machineConnections: Map<string, unknown> }).machineConnections.has(machine.id);
  const events = (name: string) => sink.getAllLogEvents().filter((event) => event.name === name);
  const statusIngested = () => sink.getAllSpans().some((span) => span.name === "server.agent.status.ingest");
  return { orchestrator, ws, machineId: machine.id, serverId: server.id, sink, send, ready, connected, events, statusIngested };
}

type CounterLike = { get(): Promise<{ values: Array<{ labels: Record<string, string | number>; value: number }> }> };

async function counterValue(counter: CounterLike, labels: Record<string, string>): Promise<number> {
  const { values } = await counter.get();
  return values
    .filter((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))
    .reduce((sum, entry) => sum + entry.value, 0);
}

const statusFrame = { type: "agent:status", agentId: "00000000-0000-4000-8000-00000000a001", status: "active", launchId: "launch-1" };

test("the pre-ready list and dispositions", () => {
  for (const type of ["ready", "ping", "pong"]) assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.get(type as never), "handshake", type);
  for (const type of ["agent:session", "agent:session:invalidate", "agent:runtime_profile", "agent:wake:request", "computer:restart:done", "reminder.snapshot.request"]) {
    assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.get(type as never), "connect_edge", type);
  }
  assert.equal(preReadyFrameDisposition("agent:session"), "allowed");
  assert.equal(preReadyFrameDisposition("agent:status"), "would_drop");
  assert.equal(preReadyFrameTypeLabel("agent:status"), "agent:status");
  assert.equal(preReadyFrameTypeLabel("Not A Type!"), "other");
  assert.equal(preReadyFrameTypeLabel("agent:made-up"), "other", "an unknown lowercase type is not a label value");
  assert.equal(preReadyFrameTypeLabel("toString"), "other");
  assert.equal(preReadyFrameTypeLabel(42), "other");
  assert.equal(daemonInstanceIdProblem(undefined), "missing");
  assert.equal(daemonInstanceIdProblem(""), "missing");
  assert.equal(daemonInstanceIdProblem("has space"), "malformed");
  assert.equal(daemonInstanceIdProblem("x".repeat(65)), "malformed");
  assert.equal(daemonInstanceIdProblem("0b7f4c9e-2d1a-4f4e-9d55-3f3f6b1f3c11"), null);
});

test("a frame before ready is handled as before and counted; an allowed one is counted as allowed", async ({ db: _db }) => {
  const c = await connect("observe-frames");
  const wouldDrop = await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status", disposition: "would_drop" });
  const allowed = await counterValue(machinePreReadyFramesTotal, { message_type: "ping", disposition: "allowed" });

  await c.send(statusFrame);
  await c.send(statusFrame);
  await c.send({ type: "ping" });

  assert.equal(c.statusIngested(), true, "the status frame still reaches its handler");
  assert.ok(c.ws.sent.some((data) => JSON.parse(data).type === "ping"), "ping is answered");
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status", disposition: "would_drop" }) - wouldDrop, 2);
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "ping", disposition: "allowed" }) - allowed, 1);
  const traced = c.events("server.machine.frame.before_ready");
  assert.equal(traced.length, 1, "traced once per type per connection; allowed types are only counted");
  assert.equal(traced[0]!.attrs?.message_type, "agent:status");
  assert.equal(traced[0]!.attrs?.disposition, "would_drop");
  assert.equal(traced[0]!.attrs?.machine_id, c.machineId);

  // After an accepted ready nothing is counted any more.
  await c.ready();
  const afterReady = await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status" });
  await c.send(statusFrame);
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status" }), afterReady);
  await c.orchestrator.shutdown();
});

test("a supported ready without a valid instance id is accepted and recorded as would_refuse", async ({ db: _db }) => {
  for (const [label, fields, problem] of [
    ["observe-missing", { daemonInstanceId: undefined }, "missing"],
    ["observe-malformed", { daemonInstanceId: "not an id" }, "malformed"],
  ] as const) {
    const c = await connect(label);
    const before = await counterValue(machineReadyInstanceIdInvalidTotal, { problem });
    await c.ready(fields);
    assert.deepEqual(c.ws.closes, [], label);
    assert.equal(c.connected(), true, label);
    assert.equal(await counterValue(machineReadyInstanceIdInvalidTotal, { problem }) - before, 1, label);
    const [event] = c.events("server.machine.ready.admission");
    assert.equal(event?.attrs?.outcome, "would_refuse", label);
    assert.equal(event?.attrs?.reason, "daemon_instance_id_invalid", label);
    assert.equal(event?.attrs?.daemon_instance_id_problem, problem, label);
    assert.equal(event?.attrs?.computer_version, "1.41.0", label);
    assert.equal(event?.attrs?.machine_id, c.machineId, label);
    await c.orchestrator.shutdown();
  }
});

test("a valid ready, and one below the floor, record no instance-id admission", async ({ db: _db }) => {
  const ok = await connect("valid");
  const before = await counterValue(machineReadyInstanceIdInvalidTotal, {});
  await ok.ready();
  assert.deepEqual(ok.ws.closes, []);
  assert.equal(ok.events("server.machine.ready.admission").length, 0);
  // A second ready on the accepted connection is not the admitting one.
  await ok.ready({ daemonInstanceId: undefined });
  assert.equal(ok.events("server.machine.ready.admission").length, 0);
  await ok.orchestrator.shutdown();

  // Below the floor the existing version refusal (4005) decides, as before.
  const old = await connect("old");
  await old.ready({ computerVersion: "1.0.40", daemonVersion: "1.0.40", daemonInstanceId: undefined });
  assert.deepEqual(old.ws.closes, [[4005, "computer_version_unsupported"]]);
  assert.equal(old.events("server.machine.ready.admission").length, 0);
  assert.equal(await counterValue(machineReadyInstanceIdInvalidTotal, {}), before);
  await old.orchestrator.shutdown();
});
