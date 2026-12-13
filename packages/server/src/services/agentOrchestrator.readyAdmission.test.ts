import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { machines, users } from "../db/schema";
import { machineConnectionsRefusedTotal, machinePreReadyFramesTotal, machineReadyInstanceIdInvalidTotal } from "../metrics";
import { AgentOrchestrator } from "./agentOrchestrator";
import { registerMachine } from "./machineService";
import { PRE_READY_ALLOWED_FRAME_CLASS, daemonInstanceIdProblem, missingInstanceIdExempt, preReadyFrameDisposition, preReadyFrameTypeLabel, readyInstanceIdAdmission } from "./readyAdmission";
import type { ReplicaStateStore } from "./replicaStateStore";
import { createServer } from "./serverService";

// Ready admission (readyAdmission.ts): a supported ready without a valid
// instance id is refused (4005; a missing one below Computer 1.25 is exempt
// until #151), and frames off the pre-ready list are dropped before an
// accepted ready. Both are counted and traced as #17193 did.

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

type FakeWs = { readyState: number; OPEN: number; closes: Array<[number, string]>; sent: string[]; send: (data: string) => void; close: (code?: number, reason?: string) => void; terminate: () => void; on: () => void; off: () => void };

function fakeWs(): FakeWs {
  return {
    readyState: 1,
    OPEN: 1,
    closes: [],
    sent: [],
    send(data: string) { this.sent.push(data); },
    close(code = 1000, reason = "") { this.closes.push([code, reason]); this.readyState = 3; },
    terminate() { this.readyState = 3; },
    // A version-refused socket is parked (parkedRefusedConnections.ts), which listens on it.
    on() {},
    off() {},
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
  const conn = () => (orchestrator as unknown as { machineConnections: Map<string, { capabilities: Set<string>; readyAccepted?: boolean }> }).machineConnections.get(machine.id);
  return { orchestrator, ws, machineId: machine.id, serverId: server.id, sink, send, ready, connected, events, statusIngested, conn };
}

type CounterLike = { get(): Promise<{ values: Array<{ labels: Record<string, string | number>; value: number }> }> };

async function counterValue(counter: CounterLike, labels: Record<string, string>): Promise<number> {
  const { values } = await counter.get();
  return values
    .filter((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))
    .reduce((sum, entry) => sum + entry.value, 0);
}

const statusFrame = { type: "agent:status", agentId: "00000000-0000-4000-8000-00000000a001", status: "active", launchId: "launch-1" };
const agentId = "00000000-0000-4000-8000-00000000a001";

const NEW_PRE_READY_TYPES = {
  "app_config.snapshot.request": "connect_edge",
  "reminder.armed": "connect_edge",
  "reminder.arm_rejected": "connect_edge",
  "machine:runtime_readiness": "machine_context",
  "agent:delivery:hold": "machine_context",
  "agent:delivery:pending": "machine_context",
  "server:features:request": "machine_context",
  "machine:proc_jobs:snapshot": "timer",
} as const;

test("the pre-ready list, dispositions and the instance-id rule", () => {
  for (const type of ["ready", "ping", "pong"]) assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.get(type as never), "handshake", type);
  for (const type of ["agent:session", "agent:session:invalidate", "agent:runtime_profile", "agent:wake:request", "computer:restart:done", "reminder.snapshot.request"]) {
    assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.get(type as never), "connect_edge", type);
  }
  for (const [type, cls] of Object.entries(NEW_PRE_READY_TYPES)) assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.get(type as never), cls, type);
  assert.equal(PRE_READY_ALLOWED_FRAME_CLASS.size, 17, "nothing else is allowed before ready");
  for (const type of ["agent:status", "agent:activity", "computer:upgrade:done", "machine:runtime_models:catalog", "reminder.fire_request"]) {
    assert.equal(preReadyFrameDisposition(type), "would_drop", type);
  }
  assert.equal(preReadyFrameDisposition("agent:session"), "allowed");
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
  // #151: the exemption reads computerVersion (the floor's field), release part only.
  for (const version of ["1.0.53", "1.0.99", "1.24.9", "1.24.9-rc.1"]) assert.equal(missingInstanceIdExempt(version), true, version);
  for (const version of ["1.25.0", "1.25.0-rc.1", "1.41.0", "1.99.99", "", null, undefined, "dev"]) assert.equal(missingInstanceIdExempt(version), false, String(version));
  assert.equal(readyInstanceIdAdmission("0b7f4c9e-2d1a-4f4e-9d55-3f3f6b1f3c11", "1.0.53"), null);
  assert.deepEqual(readyInstanceIdAdmission(undefined, "1.0.53"), { problem: "missing", outcome: "exempt" });
  assert.deepEqual(readyInstanceIdAdmission(undefined, "1.25.0"), { problem: "missing", outcome: "refused" });
  assert.deepEqual(readyInstanceIdAdmission("not an id", "1.0.53"), { problem: "malformed", outcome: "refused" }, "a malformed id is never exempt");
});

test("the allow-listed current-daemon frames are handled before ready", async ({ db: _db }) => {
  const c = await connect("allowed-frames");
  const handled: string[] = [];
  const o = c.orchestrator as unknown as Record<string, unknown>;
  o.ingestRuntimeReadiness = async () => { handled.push("machine:runtime_readiness"); };
  o.handleAgentDeliveryHoldFrame = async () => { handled.push("agent:delivery:hold"); };
  o.ingestProcJobsSnapshot = async () => { handled.push("machine:proc_jobs:snapshot"); return true; };
  o.agentServerFeaturesStrict = async () => { handled.push("server:features:request"); throw new Error("stub"); };
  o.validateMachineAgentMessage = async (_m: string, _s: string, _a: string, type: string) => { handled.push(type); return null; };
  c.conn()!.capabilities.add("agent:deliver-ack-on-take-v1");
  const before = await counterValue(machinePreReadyFramesTotal, { disposition: "allowed" });

  await c.send({ type: "app_config.snapshot.request", agentId });
  // The daemon's replies to the reminder.snapshot the server answered before ready.
  await c.send({ type: "reminder.armed", agentId, reminderId: "rem-1", version: 1, armedAtClient: "2026-12-06T00:00:00.000Z" });
  await c.send({ type: "reminder.arm_rejected", agentId, reminderId: "rem-2", version: 1, reason: "invalid_fire_at" });
  await c.send({ type: "machine:runtime_readiness", runtimes: {} });
  await c.send({ type: "agent:delivery:hold", agentId, held: true });
  await c.send({ type: "agent:delivery:pending", agentId, seq: 1 });
  await c.send({ type: "server:features:request", requestId: "req-1" }).catch(() => {});
  await c.send({ type: "machine:proc_jobs:snapshot", snapshot: {} });

  assert.equal(c.conn()!.readyAccepted, false, "still before ready");
  assert.deepEqual(new Set(handled), new Set(Object.keys(NEW_PRE_READY_TYPES)));
  assert.equal(await counterValue(machinePreReadyFramesTotal, { disposition: "allowed" }) - before, 8);
  assert.equal(c.events("server.machine.frame.before_ready").length, 0, "allowed types are only counted");
  await c.orchestrator.shutdown();
});

test("a frame off the list before ready is dropped, counted and traced; after the accepted ready it is handled", async ({ db: _db }) => {
  const c = await connect("drop-frames");
  const wouldDrop = await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status", disposition: "would_drop" });
  const allowed = await counterValue(machinePreReadyFramesTotal, { message_type: "ping", disposition: "allowed" });

  await c.send(statusFrame);
  await c.send(statusFrame);
  await c.send({ type: "ping" });

  assert.equal(c.statusIngested(), false, "the status frame never reaches its handler");
  assert.ok(c.ws.sent.some((data) => JSON.parse(data).type === "ping"), "ping is answered");
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status", disposition: "would_drop" }) - wouldDrop, 2);
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "ping", disposition: "allowed" }) - allowed, 1);
  const traced = c.events("server.machine.frame.before_ready");
  assert.equal(traced.length, 1, "traced once per type per connection");
  assert.equal(traced[0]!.attrs?.message_type, "agent:status");
  assert.equal(traced[0]!.attrs?.disposition, "would_drop");
  assert.equal(traced[0]!.attrs?.machine_id, c.machineId);
  assert.equal(c.connected(), true, "dropping a frame does not close the connection");

  // After an accepted ready nothing is counted, and the frame is handled.
  await c.ready();
  const afterReady = await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status" });
  await c.send(statusFrame);
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "agent:status" }), afterReady);
  assert.equal(c.statusIngested(), true, "handled once the ready is accepted");
  await c.orchestrator.shutdown();
});

test("a reminder.fire_request before ready is dropped, not handled (its handler needs the ready's capabilities)", async ({ db: _db }) => {
  const c = await connect("drop-fire-request");
  const validated: string[] = [];
  (c.orchestrator as unknown as Record<string, unknown>).validateMachineAgentMessage = async (_m: string, _s: string, _a: string, type: string) => { validated.push(type); return null; };
  const wouldDrop = await counterValue(machinePreReadyFramesTotal, { message_type: "reminder.fire_request", disposition: "would_drop" });

  await c.send({ type: "reminder.fire_request", agentId, reminderId: "rem-1", version: 1, requestId: "req-1", firedAtClient: "2026-12-06T00:00:00.000Z" });

  assert.deepEqual(validated, [], "the built-in dispatch never ran");
  assert.equal(await counterValue(machinePreReadyFramesTotal, { message_type: "reminder.fire_request", disposition: "would_drop" }) - wouldDrop, 1);
  assert.equal(c.events("server.machine.frame.before_ready")[0]?.attrs?.message_type, "reminder.fire_request");
  await c.orchestrator.shutdown();
});

test("a supported ready with a malformed or missing instance id is refused with 4005", async ({ db: _db }) => {
  for (const [label, fields, problem] of [
    ["refuse-malformed", { daemonInstanceId: "not an id" }, "malformed"],
    ["refuse-malformed-old", { daemonInstanceId: "not an id", computerVersion: "1.0.53", daemonVersion: "1.0.17" }, "malformed"],
    ["refuse-missing", { daemonInstanceId: undefined }, "missing"],
    ["refuse-missing-125", { daemonInstanceId: undefined, computerVersion: "1.25.0" }, "missing"],
    ["refuse-missing-dev", { daemonInstanceId: undefined, computerVersion: "1.99.99", daemonVersion: "1.99.99" }, "missing"],
  ] as const) {
    const c = await connect(label);
    const before = await counterValue(machineReadyInstanceIdInvalidTotal, { problem });
    const refusedBefore = await counterValue(machineConnectionsRefusedTotal, { reason: "daemon_instance_id_invalid" });
    await c.ready(fields);
    assert.deepEqual(c.ws.closes, [[4005, "daemon_instance_id_invalid"]], label);
    assert.equal(c.orchestrator.isParkedRefusedSocket(c.ws), false, `${label}: only a version refusal parks`);
    assert.equal(c.connected(), false, label);
    assert.equal(await counterValue(machineReadyInstanceIdInvalidTotal, { problem }) - before, 1, label);
    assert.equal(await counterValue(machineConnectionsRefusedTotal, { reason: "daemon_instance_id_invalid" }) - refusedBefore, 1, label);
    const [event] = c.events("server.machine.ready.admission");
    assert.equal(event?.attrs?.outcome, "refused", label);
    assert.equal(event?.attrs?.reason, "daemon_instance_id_invalid", label);
    assert.equal(event?.attrs?.daemon_instance_id_problem, problem, label);
    assert.equal(event?.attrs?.machine_id, c.machineId, label);
    assert.equal(c.events("server.computer.version_refused").length, 0, `${label}: not a version refusal`);
    const [row] = await getDb().select({ versionRefusedAt: machines.versionRefusedAt }).from(machines).where(eq(machines.id, c.machineId));
    assert.equal(row?.versionRefusedAt ?? null, null, `${label}: no reinstall notice`);
    await c.orchestrator.shutdown();
  }
});

test("#151: a missing instance id below Computer 1.25 is accepted, counted and traced as exempt", async ({ db: _db }) => {
  const c = await connect("exempt-missing");
  const before = await counterValue(machineReadyInstanceIdInvalidTotal, { problem: "missing", daemon_version: "1.0.17" });
  await c.ready({ daemonInstanceId: undefined, computerVersion: "1.0.53", daemonVersion: "1.0.17" });
  assert.deepEqual(c.ws.closes, []);
  assert.equal(c.connected(), true);
  assert.equal(c.conn()!.readyAccepted, true);
  assert.equal(await counterValue(machineReadyInstanceIdInvalidTotal, { problem: "missing", daemon_version: "1.0.17" }) - before, 1);
  const [event] = c.events("server.machine.ready.admission");
  assert.equal(event?.attrs?.outcome, "exempt");
  assert.equal(event?.attrs?.reason, "daemon_instance_id_invalid");
  assert.equal(event?.attrs?.daemon_instance_id_problem, "missing");
  assert.equal(event?.attrs?.computer_version, "1.0.53");
  assert.equal(event?.attrs?.daemon_version, "1.0.17");
  await c.orchestrator.shutdown();
});

test("a valid ready, and one below the floor, record no instance-id admission", async ({ db: _db }) => {
  const ok = await connect("valid");
  const before = await counterValue(machineReadyInstanceIdInvalidTotal, {});
  await ok.ready();
  assert.deepEqual(ok.ws.closes, []);
  assert.equal(ok.events("server.machine.ready.admission").length, 0);
  // A second ready on the accepted connection is not the admitting one.
  await ok.ready({ daemonInstanceId: undefined });
  assert.deepEqual(ok.ws.closes, []);
  assert.equal(ok.events("server.machine.ready.admission").length, 0);
  await ok.orchestrator.shutdown();

  // Below the floor the version refusal decides: the socket is parked, not
  // closed (an instance-id refusal above closes with 4005).
  const old = await connect("old");
  await old.ready({ computerVersion: "1.0.40", daemonVersion: "1.0.40", daemonInstanceId: undefined });
  assert.deepEqual(old.ws.closes, []);
  assert.equal(old.orchestrator.isParkedRefusedSocket(old.ws), true);
  assert.equal(old.connected(), false);
  assert.equal(old.events("server.machine.ready.admission").length, 0);
  assert.equal(old.events("server.computer.version_refused").length, 1);
  assert.equal(await counterValue(machineReadyInstanceIdInvalidTotal, {}), before);
  await old.orchestrator.shutdown();
});
