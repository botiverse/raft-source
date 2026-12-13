import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { users } from "../db/schema";
import { AgentOrchestrator } from "./agentOrchestrator";
import { registerMachine } from "./machineService";
import {
  __resetReconnectAdmissionForTests,
  type AdmissionRefusal,
  configureReconnectAdmission,
  daemonAdmissionGate,
  setAdmissionRefusalSink,
} from "./reconnectAdmission";
import type { ReplicaStateStore } from "./replicaStateStore";
import { CONNECT_EDGE_HOLD_MAX_FRAMES, holdsConnectEdgeFrame } from "./connectEdgeHold";
import { machinePreReadyFramesTotal } from "../metrics";
import { createServer } from "./serverService";

// Reconnect admission, Computer side (#raft-botiverse-deployment:#304): each
// `ready` reconcile holds one of this task's slots. /daemon/connect refuses
// while they are all taken (daemon.wsAuth.test.ts); a ready that still finds
// them taken waits for one, and past the wait its connection is closed.

afterEach(async () => {
  __resetReconnectAdmissionForTests();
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
    .values({ email: `rq-${label}@slock.test`, name: `rq-${label}`, passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer(`RQ ${label}`, `rq-${label}`, user!.id);
  const { machine } = await registerMachine(server.id, user!.id, `rq-${label}-machine`);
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
  return { orchestrator, ws, machineId: machine.id, serverId: server.id, sink, send, ready, connected, events };
}


const reconciled = (sink: MemoryTraceSink) => sink.getAllSpans().filter((span) => span.name === "server.machine.ready.reconcile").length;

async function until(condition: () => boolean, what: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a ready reconcile holds a slot while it runs and until the dispatch passes it started settle", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("holds");
  let finishArchiveDispatch!: () => void;
  const archiveDispatch = new Promise<void>((resolve) => { finishArchiveDispatch = resolve; });
  (c.orchestrator as unknown as { dispatchPendingAgentArchiveOpsForMachine: () => Promise<void> }).dispatchPendingAgentArchiveOpsForMachine = () => archiveDispatch;
  const done = c.ready();
  assert.equal(gate.inUse, 1, "taken as the reconcile starts");
  await done;
  assert.equal(reconciled(c.sink), 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gate.inUse, 1, "still held: the archive dispatch the ready started has not settled");
  finishArchiveDispatch();
  await until(() => gate.inUse === 0, "slot back once the started dispatches settle");
  assert.deepEqual(gate.snapshot(), { slots: 1, inUse: 0, waiting: 0, admitted: 1, refused: 0, fallbackTimeouts: 0 });
});

test("a ready claims queued lifecycle operations for its own Computer only", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const c = await connect("lifecycle-own");
  const orchestrator = c.orchestrator as unknown as {
    machineConnections: Map<string, unknown>;
    claimPendingComputerLifecycleDispatches: (machineIds: string[]) => Promise<unknown[]>;
  };
  // Another Computer connected to the same replica.
  orchestrator.machineConnections.set("other-machine", orchestrator.machineConnections.get(c.machineId));
  const claims: string[][] = [];
  orchestrator.claimPendingComputerLifecycleDispatches = async (machineIds) => { claims.push(machineIds); return []; };
  await c.ready();
  await until(() => claims.length > 0, "the ready dispatch ran");
  assert.deepEqual(claims, [[c.machineId]]);
  orchestrator.machineConnections.delete("other-machine");
});

test("a reconcile that throws still gives its slot back", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("throws");
  (c.orchestrator as unknown as { handleComputerLifecycleAcknowledgement: () => Promise<void> }).handleComputerLifecycleAcknowledgement = async () => { throw new Error("ack failed"); };
  await c.ready({ lifecycleAcks: [{ operationId: "op-1" }] }).catch(() => {});
  await until(() => gate.inUse === 0, "slot back after the failed reconcile");
});

test("a ready whose connection closed while it waited is not reconciled and holds no slot", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("stale");
  const held = gate.tryAcquire()!;
  const done = c.ready();
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  c.ws.readyState = 3;
  held.release("recovered");
  await done;
  assert.equal(reconciled(c.sink), 0, "nothing reconciled for a gone connection");
  assert.equal(gate.inUse, 0);
  assert.ok(c.events("server.machine.ready.admission").some((e) => e.attrs?.reason === "connection_gone"));
});

test("a ready that finds every slot taken waits, and reconciles as soon as one frees", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("waits");
  const held = gate.tryAcquire()!;
  let finished = false;
  const done = c.ready().then(() => { finished = true; });
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(finished, false);
  assert.equal(reconciled(c.sink), 0, "no reconcile work while waiting");
  held.release("recovered");
  await done;
  assert.equal(reconciled(c.sink), 1);
  assert.deepEqual(c.ws.closes, [], "the connection stays open");
  await until(() => gate.inUse === 0, "slot back");
});

test("past the wait without a slot: closed with 1013 admission_wait_timeout, counted and reported, nothing reconciled, no slot held", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0, daemonReadyWaitMs: 30 });
  const refusals: AdmissionRefusal[] = [];
  setAdmissionRefusalSink((refusal) => { refusals.push(refusal); });
  const gate = daemonAdmissionGate();
  const c = await connect("timeout");
  const held = gate.tryAcquire()!;
  await c.ready();
  assert.deepEqual(c.ws.closes, [[1013, "admission_wait_timeout"]]);
  assert.equal(reconciled(c.sink), 0);
  assert.equal(gate.snapshot().fallbackTimeouts, 1);
  assert.deepEqual(refusals, [{ reason: "admission_wait_timeout", source: "computer", slotsInUse: 1, slots: 1 }]);
  const event = c.events("server.machine.ready.admission").find((e) => e.attrs?.reason === "admission_wait_timeout");
  assert.equal(event?.attrs?.outcome, "closed");
  held.release("recovered");
  assert.equal(gate.inUse, 0);
});

const DISK = { type: "machine:disk_status", availableBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 };

/** Records when the ready reconcile's per-agent pass ends and when a disk report is handled, in order. */
function traceOrder(c: Awaited<ReturnType<typeof connect>>): string[] {
  const order: string[] = [];
  const o = c.orchestrator as unknown as {
    reconcileForeignRunningAgents: (...args: unknown[]) => Promise<unknown>;
    recordEvent: (name: string, attrs?: Record<string, unknown>) => void;
  };
  const reconcileForeign = o.reconcileForeignRunningAgents.bind(c.orchestrator);
  o.reconcileForeignRunningAgents = async (...args) => {
    const result = await reconcileForeign(...args);
    order.push("agents-pass-done");
    return result;
  };
  const recordEvent = o.recordEvent.bind(c.orchestrator);
  o.recordEvent = (name, attrs) => {
    if (name === "server.machine.disk_sample") order.push(`disk@${String(attrs?.daemon_version)}`);
    recordEvent(name, attrs);
  };
  return order;
}

test("frames that follow a waiting ready wait behind it (pongs do not) and run only after its per-agent pass", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("frames");
  const order = traceOrder(c);
  const conn = () => (c.orchestrator as unknown as { machineConnections: Map<string, { lastPong: number; diskStatus?: unknown }> }).machineConnections.get(c.machineId)!;
  const held = gate.tryAcquire()!;
  const readyDone = c.ready({ daemonVersion: "1.52.0" });
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  let diskDone = false;
  const diskHandled = c.send(DISK).then(() => { diskDone = true; });
  const pongBefore = conn().lastPong;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await c.send({ type: "pong" });
  assert.ok(conn().lastPong > pongBefore, "a pong is handled while the ready waits");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(diskDone, false, "the disk report waits behind the ready");
  assert.equal(conn().diskStatus, undefined);

  held.release("recovered");
  await Promise.all([readyDone, diskHandled]);
  assert.equal(reconciled(c.sink), 1);
  assert.deepEqual(order, ["agents-pass-done", "disk@1.52.0"], "handled after the per-agent pass, with the ready's daemon version");
  await until(() => gate.inUse === 0, "slot back");
});

test("a ready with lifecycleAcks (an await before the version is stored): held frames still see the ready's version, after the per-agent pass", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("frames-acks");
  const order = traceOrder(c);
  (c.orchestrator as unknown as { handleComputerLifecycleAcknowledgement: () => Promise<void> }).handleComputerLifecycleAcknowledgement = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const held = gate.tryAcquire()!;
  const readyDone = c.ready({ daemonVersion: "1.52.0", lifecycleAcks: [{ operationId: "op-1" }] });
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  const diskHandled = c.send(DISK);
  held.release("recovered");
  await Promise.all([readyDone, diskHandled]);
  assert.deepEqual(order, ["agents-pass-done", "disk@1.52.0"]);
  await until(() => gate.inUse === 0, "slot back");
});

test("a second ready queued behind the first: later frames wait for both, and see the second ready's snapshot applied first", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("frames-two-readies");
  const order = traceOrder(c);
  let finishFirstArchiveDispatch!: () => void;
  const firstArchiveDispatch = new Promise<void>((resolve) => { finishFirstArchiveDispatch = resolve; });
  let archiveDispatches = 0;
  (c.orchestrator as unknown as { dispatchPendingAgentArchiveOpsForMachine: () => Promise<void> }).dispatchPendingAgentArchiveOpsForMachine = () => {
    archiveDispatches += 1;
    return archiveDispatches === 1 ? firstArchiveDispatch : Promise.resolve();
  };
  const held = gate.tryAcquire()!;
  const first = c.ready({ daemonVersion: "1.52.0" });
  await until(() => gate.snapshot().waiting === 1, "the first ready waits for a slot");
  const second = c.ready({ daemonVersion: "1.53.0" });
  let diskDone = false;
  const diskHandled = c.send(DISK).then(() => { diskDone = true; });
  held.release("recovered");
  // The first reconciles and keeps its slot (its archive dispatch is still running): the second waits for one.
  await until(() => reconciled(c.sink) === 1 && gate.snapshot().waiting === 1, "the first reconciled, the second waits for a slot");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(diskDone, false, "the disk report waits behind the second ready too");
  finishFirstArchiveDispatch();
  await Promise.all([first, second, diskHandled]);
  assert.equal(reconciled(c.sink), 2);
  assert.deepEqual(order, ["agents-pass-done", "agents-pass-done", "disk@1.53.0"]);
  await until(() => gate.inUse === 0, "slot back");
});

test("frames held behind a ready that times out are handled once it gives up", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0, daemonReadyWaitMs: 40 });
  const gate = daemonAdmissionGate();
  const c = await connect("frames-timeout");
  const held = gate.tryAcquire()!;
  const readyDone = c.ready();
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  const diskHandled = c.send(DISK);
  await Promise.all([readyDone, diskHandled]);
  assert.deepEqual(c.ws.closes, [[1013, "admission_wait_timeout"]]);
  assert.equal(c.events("server.machine.disk_sample").length, 1, "not stuck behind the gone wait");
  held.release("recovered");
});

test("frames held behind a ready whose connection was replaced meanwhile are dropped, not run after the new connection's ready", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("frames-replaced");
  const held = gate.tryAcquire()!;
  const readyDone = c.ready();
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  const diskHandled = c.send(DISK);
  // The daemon reconnected: a new connection for the same machine.
  await c.orchestrator.registerMachine(c.machineId, c.serverId, fakeWs() as never);
  c.ws.readyState = 3;
  held.release("recovered");
  await Promise.all([readyDone, diskHandled]);
  assert.equal(reconciled(c.sink), 0, "the old connection's ready is not reconciled");
  assert.equal(c.events("server.machine.disk_sample").length, 0, "its held frame is dropped");
  const dropped = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "frame_dropped");
  assert.equal(dropped?.attrs?.frame_type, "machine:disk_status");
  await until(() => gate.inUse === 0, "slot back");
});

test("gate off (default): readies reconcile without any slot accounting", async ({ db: _db }) => {
  const c = await connect("off");
  await c.ready();
  await c.ready();
  assert.equal(reconciled(c.sink), 2);
  assert.deepEqual(daemonAdmissionGate().snapshot(), { slots: 0, inUse: 0, waiting: 0, admitted: 0, refused: 0, fallbackTimeouts: 0 });
});

// #proj-raft-computer:#188 (readyInventoryOnly.ts): a detection round's
// inventory ready on a connection whose reconcile settled takes no slot; one
// handled while the first ready is still queued for a slot reconciles in full.
const PENDING = { runtimeDetection: { status: "pending" } };
// No runtime the new machine's (empty) persisted inventory lacks: see the runtimes_added rule.
const COMPLETE = { runtimes: [], runtimeVersions: {}, runtimeDetection: { status: "complete", durationMs: 900 } };
const inventoryOnly = (sink: MemoryTraceSink) => sink.getAllSpans().filter((span) => span.name === "server.machine.ready.inventory_only").length;

test("#188: the inventory ready after a settled reconcile takes no slot and reloads no agents", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("inventory-only");
  await c.ready(PENDING);
  await until(() => gate.inUse === 0, "slot back after the pending reconcile");
  const held = gate.tryAcquire()!;
  // Every slot taken: a full reconcile would wait here; the inventory ready does not.
  await c.ready(COMPLETE);
  assert.equal(reconciled(c.sink), 1);
  assert.equal(inventoryOnly(c.sink), 1);
  assert.equal(c.events("machine.ready.agents.loaded").length, 1);
  assert.deepEqual(gate.snapshot(), { slots: 1, inUse: 1, waiting: 0, admitted: 2, refused: 0, fallbackTimeouts: 0 }, "admitted: the pending ready and this test's hold, nothing else");
  assert.equal(c.events("machine.capabilities.enqueued").length, 1, "the inventory still goes to the capabilities writer");
  held.release("recovered");
});

const reconcileOf = (sink: MemoryTraceSink, status: string) => sink.getAllSpans().find((span) => span.name === "server.machine.ready.reconcile" && span.attrs?.runtime_detection_status === status);
const settleWaiters = (c: Awaited<ReturnType<typeof connect>>) => (c.orchestrator as unknown as { machineConnections: Map<string, { readyReconcileSettle?: unknown }> }).machineConnections.get(c.machineId)?.readyReconcileSettle;

test("#188: an inventory ready handled while the first ready still waits for a slot waits for its reconcile to settle, then takes the light path", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("inventory-queued");
  const order = traceOrder(c);
  const o = c.orchestrator as unknown as { handleInventoryOnlyReady: (...args: unknown[]) => Promise<void> };
  const light = o.handleInventoryOnlyReady.bind(c.orchestrator);
  o.handleInventoryOnlyReady = (...args) => { order.push("inventory-only"); return light(...args); };
  const held = gate.tryAcquire()!;
  const first = c.ready(PENDING);
  await until(() => gate.snapshot().waiting === 1, "the pending ready waits for a slot");
  const second = c.ready(COMPLETE);
  // A frame after the second ready keeps its place behind it.
  const after = c.send(DISK);
  held.release("recovered");
  await Promise.all([first, second, after]);
  assert.equal(reconciled(c.sink), 1, "only the first reconciled");
  assert.equal(inventoryOnly(c.sink), 1, "the second took the light path once the first settled");
  const lightSpan = c.sink.getAllSpans().find((span) => span.name === "server.machine.ready.inventory_only");
  assert.equal(lightSpan?.attrs?.reconcile_settle_wait_outcome, "settled");
  assert.equal(typeof lightSpan?.attrs?.reconcile_settle_wait_ms, "number");
  assert.equal(c.events("machine.ready.agents.loaded").length, 1);
  assert.equal(settleWaiters(c), undefined, "nothing left waiting");
  await until(() => gate.inUse === 0, "slot back");
  assert.equal(gate.snapshot().admitted, 2, "the first ready and this test's hold: the second took no slot");
  // Load test: slot hold time per Computer, with its size.
  const slotReleased = c.events("server.machine.ready.admission").filter((e) => e.attrs?.outcome === "slot_released");
  assert.equal(slotReleased.length, 1);
  assert.equal(typeof slotReleased[0]?.attrs?.slot_held_ms, "number");
  assert.equal(slotReleased[0]?.attrs?.agents_count, 0);
  assert.equal(slotReleased[0]?.attrs?.running_agents_count, 0);
  assert.deepEqual(order, ["agents-pass-done", "inventory-only", "disk@1.41.0"], "the frame after the second ready ran only once that ready had decided");
});

test("#188: an inventory ready that waited on a reconcile whose tail pass failed reconciles in full", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("inventory-failed");
  (c.orchestrator as unknown as { pushReminderSnapshotsForMachine: () => Promise<void> }).pushReminderSnapshotsForMachine = async () => { throw new Error("reminder push failed"); };
  const held = gate.tryAcquire()!;
  const first = c.ready(PENDING);
  await until(() => gate.snapshot().waiting === 1, "the pending ready waits for a slot");
  const second = c.ready(COMPLETE);
  held.release("recovered");
  await Promise.all([first, second]);
  assert.equal(reconciled(c.sink), 2, "both reconciled, each in a slot");
  assert.equal(inventoryOnly(c.sink), 0);
  const full = reconcileOf(c.sink, "complete");
  assert.equal(full?.attrs?.inventory_only_refused, "not_reconciled");
  assert.equal(full?.attrs?.reconcile_settle_wait_outcome, "settled", "it waited for the first to settle, then decided");
  await until(() => gate.inUse === 0, "slot back");
  assert.equal(gate.snapshot().admitted, 3);
});

test("#188: the connection closes while an inventory ready waits for the reconcile to settle: it is dropped, nothing leaks", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("inventory-closed");
  // The first reconcile's tail stays open until the test lets it finish.
  let finishTail!: () => void;
  const tail = new Promise<void>((resolve) => { finishTail = resolve; });
  const o = c.orchestrator as unknown as { recoverDurableMentionDeliveriesForMachine: (machineId: string) => Promise<void> };
  o.recoverDurableMentionDeliveriesForMachine = () => tail;
  const first = c.ready(PENDING);
  await until(() => c.events("machine.ready.agents.loaded").length === 1, "the first reconcile is in its per-agent pass");
  let secondDone = false;
  const second = c.ready(COMPLETE).then(() => { secondDone = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondDone, false, "waiting for the first reconcile to settle");
  assert.notEqual(settleWaiters(c), undefined);
  await c.orchestrator.handleMachineDisconnect(c.machineId, c.ws as never);
  await second;
  assert.equal(inventoryOnly(c.sink), 0, "no light path");
  assert.equal(reconcileOf(c.sink, "complete"), undefined, "no full reconcile");
  assert.equal(c.events("machine.capabilities.enqueued").length, 0, "nothing of it ran");
  const skipped = c.events("server.machine.ready.admission").find((e) => e.attrs?.stage === "reconcile_settle_wait");
  assert.equal(skipped?.attrs?.reason, "connection_gone");
  finishTail();
  await first;
  await until(() => gate.inUse === 0, "slot back");
  assert.deepEqual(gate.snapshot(), { slots: 1, inUse: 0, waiting: 0, admitted: 1, refused: 0, fallbackTimeouts: 0 });
});

test("#188: admission off, an inventory ready handled during the first reconcile does not wait (unchanged)", async ({ db: _db }) => {
  const c = await connect("inventory-off");
  let finishTail!: () => void;
  const tail = new Promise<void>((resolve) => { finishTail = resolve; });
  let tails = 0;
  // Only the first reconcile's tail stays open.
  (c.orchestrator as unknown as { recoverDurableMentionDeliveriesForMachine: () => Promise<void> }).recoverDurableMentionDeliveriesForMachine = () => (++tails === 1 ? tail : Promise.resolve());
  const first = c.ready(PENDING);
  await until(() => c.events("machine.ready.agents.loaded").length === 1, "the first reconcile is in its per-agent pass");
  await c.ready(COMPLETE);
  const full = reconcileOf(c.sink, "complete");
  assert.equal(full?.attrs?.inventory_only_refused, "not_reconciled", "decided at once, as before");
  assert.equal(full?.attrs?.reconcile_settle_wait_outcome, undefined, "no wait");
  assert.equal(inventoryOnly(c.sink), 0);
  finishTail();
  await first;
  assert.equal(c.events("server.machine.ready.admission").length, 0);
});

test("#188: an inventory ready after a ready that timed out waiting for a slot is not light", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0, daemonReadyWaitMs: 30 });
  const gate = daemonAdmissionGate();
  const c = await connect("inventory-timeout");
  const held = gate.tryAcquire()!;
  await c.ready(PENDING);
  assert.deepEqual(c.ws.closes, [[1013, "admission_wait_timeout"]]);
  await c.ready(COMPLETE);
  assert.equal(inventoryOnly(c.sink), 0);
  held.release("recovered");
});

// #proj-raft-computer:#188 (connectEdgeHold.ts): admission on, the
// connect-edge frames a daemon replays before its ready wait for that ready's
// slot and run inside it, in arrival order, before its reconcile.
// Agents this server does not know (uuid ids): each handler validates and stops there.
const AGENT = (name: string) => `00000000-0000-4000-8000-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
const LABEL = new Map<string, string>();
const SESSION = (name: string) => { LABEL.set(AGENT(name), name); return { type: "agent:session", agentId: AGENT(name), sessionId: `session-${name}` }; };
const PROFILE = { type: "agent:runtime_profile", agentId: AGENT("p"), source: "connect", facts: {} };
LABEL.set(AGENT("p"), "agent-p");
const REMINDERS = { type: "reminder.snapshot.request", agentId: AGENT("r") };
const INVALIDATE = { type: "agent:session:invalidate", agentId: AGENT("i"), sessionId: "session-i" };
LABEL.set(AGENT("i"), "agent-i");
LABEL.set(AGENT("r"), "agent-r");

type Internal = { releasedFromConnectEdgeHold?: true } | undefined;
type Handle = (machineId: string, msg: { type: string; agentId?: string }, ws?: unknown, internal?: Internal) => Promise<void>;

/** Whether this call of handleMachineMessage goes on to the frame's handler (not into the connect-edge hold). */
function runsNow(c: Awaited<ReturnType<typeof connect>>, msg: { type: string }, internal: Internal): boolean {
  if (internal?.releasedFromConnectEdgeHold) return true;
  const conn = (c.orchestrator as unknown as { machineConnections: Map<string, { readyAccepted?: boolean }> }).machineConnections.get(c.machineId);
  return !(holdsConnectEdgeFrame(msg.type) && daemonAdmissionGate().enabled && conn?.readyAccepted === false);
}

/** The frames that reached their handlers past every admission hold, in order. */
function handledFrames(c: Awaited<ReturnType<typeof connect>>, order: string[]): void {
  const o = c.orchestrator as unknown as { handleMachineMessage: Handle };
  const handle = o.handleMachineMessage.bind(c.orchestrator);
  o.handleMachineMessage = async (machineId, msg, ws, internal) => {
    if (msg.type !== "ready" && runsNow(c, msg, internal)) order.push(msg.agentId ? `${msg.type}:${LABEL.get(msg.agentId) ?? msg.agentId}` : msg.type);
    return handle(machineId, msg, ws, internal);
  };
}

test("#188: connect-edge frames sent before the ready wait for its slot, run in arrival order inside it, before its reconcile", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("edge-held");
  const order = traceOrder(c);
  handledFrames(c, order);
  const held = gate.tryAcquire()!;
  const frames = [c.send(SESSION("agent-a")), c.send(PROFILE), c.send(INVALIDATE), c.send(REMINDERS), c.send(SESSION("agent-b"))];
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["agent:session:invalidate:agent-i"], "only the invalidation ran: the rest wait, untouched");
  const readyDone = c.ready();
  await until(() => gate.snapshot().waiting === 1, "the ready waits for a slot");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["agent:session:invalidate:agent-i"], "still waiting while every slot is taken");
  held.release("recovered");
  await Promise.all([readyDone, ...frames]);
  assert.deepEqual(order, [
    "agent:session:invalidate:agent-i",
    "agent:session:agent-a",
    "agent:runtime_profile:agent-p",
    "reminder.snapshot.request:agent-r",
    "agent:session:agent-b",
    "agents-pass-done",
  ]);
  const released = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "frames_released");
  assert.equal(released?.attrs?.reason, "slot_held");
  assert.equal(released?.attrs?.held_count, 4);
  await until(() => gate.inUse === 0, "slot back");
});

test("#188: the slot is held until the released connect-edge frames finish", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("edge-slot");
  let finishSession!: () => void;
  const sessionGate = new Promise<void>((resolve) => { finishSession = resolve; });
  const o = c.orchestrator as unknown as { handleMachineMessage: Handle };
  const handle = o.handleMachineMessage.bind(c.orchestrator);
  o.handleMachineMessage = async (machineId, msg, ws, internal) => {
    if (msg.type === "agent:session" && internal?.releasedFromConnectEdgeHold) await sessionGate;
    return handle(machineId, msg, ws, internal);
  };
  const frame = c.send(SESSION("agent-a"));
  let readyFinished = false;
  const readyDone = c.ready().then(() => { readyFinished = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gate.inUse, 1, "the ready holds its slot");
  assert.equal(readyFinished, false, "its reconcile waits for the held frame");
  assert.equal(reconciled(c.sink), 0);
  finishSession();
  await Promise.all([readyDone, frame]);
  assert.equal(reconciled(c.sink), 1);
  await until(() => gate.inUse === 0, "slot back");
});

test("#188: held connect-edge frames are dropped, counted, when the connection closes before its ready", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const c = await connect("edge-closed");
  const order: string[] = [];
  handledFrames(c, order);
  const frames = [c.send(SESSION("agent-a")), c.send(REMINDERS)];
  await new Promise((resolve) => setTimeout(resolve, 10));
  await c.orchestrator.handleMachineDisconnect(c.machineId, c.ws as never);
  await Promise.all(frames);
  assert.deepEqual(order, [], "none ran");
  const dropped = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "frames_dropped");
  assert.equal(dropped?.attrs?.dropped_count, 2);
});

test("#188: held connect-edge frames are dropped, counted, when their ready times out waiting for a slot", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0, daemonReadyWaitMs: 30 });
  const gate = daemonAdmissionGate();
  const c = await connect("edge-timeout");
  const order: string[] = [];
  handledFrames(c, order);
  const held = gate.tryAcquire()!;
  const frame = c.send(SESSION("agent-a"));
  await c.ready();
  await frame;
  assert.deepEqual(c.ws.closes, [[1013, "admission_wait_timeout"]]);
  assert.deepEqual(order, []);
  const dropped = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "frames_dropped");
  assert.equal(dropped?.attrs?.reason, "admission_wait_timeout");
  assert.equal(dropped?.attrs?.dropped_count, 1);
  held.release("recovered");
});

test("#188: at the bound the connection is closed with 1013 admission_queue_full and its held frames dropped, counted", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const c = await connect("edge-full");
  const order: string[] = [];
  handledFrames(c, order);
  // A small bound: thousands of frames in a burst would meet the ingress rate limit first.
  (c.orchestrator as unknown as { connectEdgeHoldMaxFrames: number }).connectEdgeHoldMaxFrames = 3;
  assert.ok(CONNECT_EDGE_HOLD_MAX_FRAMES >= 1024, "the real bound leaves room for hundreds of agents");
  const frames: Promise<unknown>[] = [];
  for (let i = 0; i <= 3; i += 1) frames.push(c.send(SESSION("agent-a")));
  await Promise.all(frames);
  assert.deepEqual(c.ws.closes, [[1013, "admission_queue_full"]]);
  assert.deepEqual(order, [], "none ran");
  const closed = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "closed");
  assert.equal(closed?.attrs?.reason, "admission_queue_full");
  assert.equal(closed?.attrs?.held_count, 3);
  const dropped = c.events("server.machine.ready.admission").find((e) => e.attrs?.outcome === "frames_dropped");
  assert.equal(dropped?.attrs?.reason, "admission_queue_full");
  assert.equal(dropped?.attrs?.dropped_count, 3);
});

test("#188: no ready comes: after the guard period the held frames reach their handlers once and are not held again", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const c = await connect("edge-no-ready");
  // Long enough that the "held" check below cannot race it on a slow runner.
  const GUARD_MS = 250;
  (c.orchestrator as unknown as { connectEdgeHoldGuardMs: () => number }).connectEdgeHoldGuardMs = () => GUARD_MS;
  // The handlers themselves: each frame's first step validates its agent.
  const reached: string[] = [];
  const o = c.orchestrator as unknown as { validateMachineAgentMessage: (machineId: string, serverId: string | null, agentId: string, type: string) => Promise<unknown> };
  const validate = o.validateMachineAgentMessage.bind(c.orchestrator);
  o.validateMachineAgentMessage = async (machineId, serverId, agentId, type) => {
    reached.push(`${type}:${LABEL.get(agentId) ?? agentId}`);
    return validate(machineId, serverId, agentId, type);
  };
  const sessionAllowedBefore = (await machinePreReadyFramesTotal.get()).values.find((v) => v.labels.message_type === "agent:session" && v.labels.disposition === "allowed")?.value ?? 0;
  let settled = 0;
  const frames = [c.send(SESSION("agent-a")), c.send(REMINDERS), c.send(SESSION("agent-b"))].map((frame) => frame.then(() => { settled += 1; }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(reached, [], "held: no ready yet");
  await until(() => settled === frames.length, "the held frames ran after the guard period", GUARD_MS * 8);
  await Promise.all(frames);
  // Several more guard periods: nothing is held again, nothing runs twice.
  await new Promise((resolve) => setTimeout(resolve, GUARD_MS * 4));
  assert.deepEqual(reached, ["agent:session:agent-a", "reminder.snapshot.request:agent-r", "agent:session:agent-b"]);
  const admission = c.events("server.machine.ready.admission");
  assert.deepEqual(admission.map((e) => [e.attrs?.outcome, e.attrs?.reason, e.attrs?.held_count]), [["frames_released", "no_ready", 3]], "one release, no second hold");
  const preReady = await machinePreReadyFramesTotal.get();
  const sessionAllowed = preReady.values.find((v) => v.labels.message_type === "agent:session" && v.labels.disposition === "allowed")?.value ?? 0;
  assert.equal(sessionAllowed - sessionAllowedBefore, 2, "each pre-ready frame counted once, when it arrived");
  const conn = (c.orchestrator as unknown as { machineConnections: Map<string, { connectEdgeHold?: unknown; connectEdgeHoldGuard?: unknown }> }).machineConnections.get(c.machineId);
  assert.equal(conn?.connectEdgeHold, undefined);
  assert.equal(conn?.connectEdgeHoldGuard, undefined);
});

test("#188: admission off, connect-edge frames before the ready run at once, as before", async ({ db: _db }) => {
  const c = await connect("edge-off");
  const order: string[] = [];
  handledFrames(c, order);
  await c.send(SESSION("agent-a"));
  await c.send(REMINDERS);
  assert.deepEqual(order, ["agent:session:agent-a", "reminder.snapshot.request:agent-r"]);
  await c.ready();
  assert.equal(c.events("server.machine.ready.admission").length, 0);
});

test("#188: after the ready is accepted, connect-edge frames are not held by this (they follow the ready as any frame)", async ({ db: _db }) => {
  configureReconnectAdmission({ webSlots: 0, daemonSlots: 1, webTailMs: 0 });
  const gate = daemonAdmissionGate();
  const c = await connect("edge-after");
  const order: string[] = [];
  handledFrames(c, order);
  await c.ready();
  await until(() => gate.inUse === 0, "slot back");
  await c.send(SESSION("agent-a"));
  assert.deepEqual(order, ["agent:session:agent-a"]);
  assert.equal(c.events("server.machine.ready.admission").some((e) => e.attrs?.outcome === "frames_released"), false);
});
