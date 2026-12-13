import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { machines, users } from "../db/schema";
import { eq } from "drizzle-orm";
import { AgentOrchestrator } from "./agentOrchestrator";
import { ParkedRefusedConnections } from "./parkedRefusedConnections";
import { __resetMachineConnectRateLimitForTests, bindMachineConnectFingerprint, isMachineConnectVersionRefused } from "./machineConnectRateLimit";
import { clearMachineVersionRefused, getRecordedMachineComputerVersion, listMachines, recordMachineVersionRefused, registerMachine } from "./machineService";
import type { ReplicaStateStore } from "./replicaStateStore";
import { machineListVersionGate, refusedComputerVersionOf } from "./computerVersionFloorService";
import { buildMachineReadModel } from "./machineReadModel";
import { createServer } from "./serverService";

// A Computer below the built-in version floor (1.0.53), or one that reports no
// version, is refused on its `ready`: the server keeps no code for it and it
// cannot upgrade in place. The version is stored first, so the Computer page
// shows the "re-run the install command" notice while the machine is offline.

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

class FakeWs extends EventEmitter {
  readyState = 1;
  readonly OPEN = 1;
  closes: Array<[number, string]> = [];
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close(code = 1000, reason = "") {
    this.closes.push([code, reason]);
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }
  terminate() { this.readyState = 3; this.emit("close", 1006, Buffer.alloc(0)); }
}

function fakeWs(): FakeWs {
  return new FakeWs();
}

type ParkedInternals = { parkedRefusedConnections: { has(ws: object): boolean; size: number } };
const parkedOf = (orchestrator: AgentOrchestrator) => (orchestrator as unknown as ParkedInternals).parkedRefusedConnections;

async function seedMachine(label: string) {
  const [user] = await getDb()
    .insert(users)
    .values({ email: `vr-${label}@slock.test`, name: `vr-${label}`, passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer(`VR ${label}`, `vr-${label}`, user!.id);
  const { machine } = await registerMachine(server.id, user!.id, `vr-${label}-machine`);
  return { serverId: server.id, machineId: machine.id };
}

async function connectAndReady(label: string, computerVersion: string | undefined, seeded?: { serverId: string; machineId: string }, fingerprint?: string) {
  const { serverId, machineId } = seeded ?? await seedMachine(label);
  const sink = new MemoryTraceSink();
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink }));
  const ws = fakeWs();
  if (fingerprint) bindMachineConnectFingerprint(ws, fingerprint);
  const readyAccepted: Array<{ machineId: string; serverId: string }> = [];
  orchestrator.on("machine:ready-accepted", (event: { machineId: string; serverId: string }) => readyAccepted.push(event));
  await orchestrator.registerMachine(machineId, serverId, ws as never);
  const ready = () => orchestrator.handleMachineMessage(machineId, {
    type: "ready",
    runtimes: [],
    runningAgents: [],
    daemonVersion: computerVersion ?? "1.0.20",
    daemonInstanceId: `inst-${label}`,
    ...(computerVersion !== undefined ? { computerVersion } : {}),
  } as never, ws as never);
  await ready();
  const connected = (orchestrator as unknown as { machineConnections: Map<string, unknown> }).machineConnections.has(machineId);
  return { orchestrator, ws, machineId, serverId, sink, connected, readyAccepted, ready };
}

test("a Computer below 1.0.53 is refused on ready with computer_version_unsupported; its version is stored for the notice", async ({ db: _db }) => {
  const { orchestrator, ws, machineId, sink, connected } = await connectAndReady("old", "1.0.52");
  assert.deepEqual(ws.closes, [], "parked, not closed: it would reconnect at once");
  assert.equal(parkedOf(orchestrator).has(ws), true);
  assert.equal(connected, false, "the machine is released all the same");
  assert.equal(await getRecordedMachineComputerVersion(machineId), "1.0.52", "the web reads the stored version while it is offline");
  const [row] = await getDb().select({ at: machines.versionRefusedAt, serverId: machines.serverId }).from(machines).where(eq(machines.id, machineId));
  assert.ok(row?.at instanceof Date, "the refusal is recorded, for the Notification Center");
  const listed = (await listMachines(row!.serverId)).find((machine) => machine.id === machineId);
  assert.equal(listed?.versionRefusedAt?.getTime(), row!.at!.getTime(), "and the machine list reads it");
  const disconnect = sink.getAllSpans().find((span) => span.name === "server.machine.connection.disconnect");
  assert.equal(disconnect?.attrs?.cause, "computer_version_unsupported");
  assert.equal(disconnect?.attrs?.close_code, 4005);
  await orchestrator.shutdown();
});

test("a parked socket drops every frame but answers {type:ping}; its late close never reaches a newer connection", async ({ db: _db }) => {
  const seeded = await seedMachine("parked-late");
  const old = await connectAndReady("parked-late", "1.0.40", seeded);
  assert.equal(parkedOf(old.orchestrator).has(old.ws), true);
  const sentBefore = old.ws.sent.length;

  // The daemon's watchdog probe is answered by the registry ...
  old.ws.emit("message", Buffer.from(JSON.stringify({ type: "ping" })), false);
  assert.deepEqual(old.ws.sent.slice(sentBefore).map((data) => JSON.parse(data).type), ["pong"]);
  // ... and nothing reaches the orchestrator: not a second ready (already queued or new).
  await old.ready();
  assert.deepEqual(old.readyAccepted, []);
  assert.equal((old.orchestrator as unknown as { machineConnections: Map<string, unknown> }).machineConnections.has(old.machineId), false);

  // The same machine reconnects on a new socket (a reinstalled Computer) and is accepted.
  const newer = fakeWs();
  await old.orchestrator.registerMachine(old.machineId, old.serverId, newer as never);
  await old.orchestrator.handleMachineMessage(old.machineId, {
    type: "ready", runtimes: [], runningAgents: [], daemonVersion: "1.0.60", computerVersion: "1.0.60", daemonInstanceId: "inst-parked-late-2",
  } as never, newer as never);
  const current = () => (old.orchestrator as unknown as { machineConnections: Map<string, { ws: unknown }> }).machineConnections.get(old.machineId);
  assert.equal(current()?.ws, newer);

  // The parked socket's close (the daemon route skips it; even if it ran) leaves the newer one alone.
  assert.equal(old.orchestrator.isParkedRefusedSocket(old.ws), true);
  await old.orchestrator.handleMachineDisconnect(old.machineId, old.ws as never, { cause: "socket_close", closeCode: 1006 });
  old.ws.terminate();
  assert.equal(parkedOf(old.orchestrator).has(old.ws), false, "removed on close");
  assert.equal(old.orchestrator.isParkedRefusedSocket(old.ws), true, "still known as parked, so its close is skipped");
  assert.equal(current()?.ws, newer);
  assert.deepEqual(newer.closes, []);
  await old.orchestrator.shutdown();
});

test("over the park cap a version refusal closes with 4005 as before", async ({ db: _db }) => {
  const { serverId, machineId } = await seedMachine("park-cap");
  const orchestrator = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  (orchestrator as unknown as { parkedRefusedConnections: ParkedRefusedConnections }).parkedRefusedConnections = new ParkedRefusedConnections({ maxConnections: 0 });
  const ws = fakeWs();
  await orchestrator.registerMachine(machineId, serverId, ws as never);
  await orchestrator.handleMachineMessage(machineId, {
    type: "ready", runtimes: [], runningAgents: [], daemonVersion: "1.0.40", computerVersion: "1.0.40", daemonInstanceId: "inst-park-cap",
  } as never, ws as never);
  assert.deepEqual(ws.closes, [[4005, "computer_version_unsupported"]]);
  assert.equal(orchestrator.isParkedRefusedSocket(ws), false);
  await orchestrator.shutdown();
});

test("the drain going-away closes parked sockets too (1001)", async ({ db: _db }) => {
  const old = await connectAndReady("park-drain", "1.0.40");
  assert.equal(parkedOf(old.orchestrator).size, 1);
  await old.orchestrator.closeMachineConnectionsForDrain({ spreadMs: 0 });
  assert.deepEqual(old.ws.closes, [[1001, "server_draining"]]);
  assert.equal(parkedOf(old.orchestrator).size, 0);
  await old.orchestrator.shutdown();
});

test("a Computer that reports no version is refused on ready", async ({ db: _db }) => {
  const { orchestrator, ws, connected } = await connectAndReady("unknown", undefined);
  assert.deepEqual(ws.closes, []);
  assert.equal(parkedOf(orchestrator).has(ws), true);
  assert.equal(connected, false);
  await orchestrator.shutdown();
});

test("1.0.53 (and its prereleases, release part only) is accepted on ready", async ({ db: _db }) => {
  for (const version of ["1.0.53", "1.0.53-rc.1"]) {
    const { orchestrator, ws, connected } = await connectAndReady(`ok-${version.replace(/\W/g, "")}`, version);
    assert.deepEqual(ws.closes, [], version);
    assert.equal(connected, true, version);
    await orchestrator.shutdown();
  }
});

test("a refusal remembers the key for the handshake short-circuit; a supported ready on that key clears it", async ({ db: _db }) => {
  __resetMachineConnectRateLimitForTests();
  const seeded = await seedMachine("remember");
  const fingerprint = "0123456789abcdef";
  const old = await connectAndReady("remember", "1.0.40", seeded, fingerprint);
  assert.deepEqual(old.ws.closes, []);
  assert.equal(await isMachineConnectVersionRefused(fingerprint), true);
  await old.orchestrator.shutdown();

  // The same key from a reinstalled Computer (e.g. through another replica or after the window).
  const current = await connectAndReady("remember", "1.0.60", seeded, fingerprint);
  assert.equal(current.connected, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await isMachineConnectVersionRefused(fingerprint), false);
  await current.orchestrator.shutdown();
});

test("a supported ready after a refusal records its version and clears versionRefusedAt (the web's reinstall notice ends)", async ({ db: _db }) => {
  const seeded = await seedMachine("cleared");
  const refused = await connectAndReady("cleared", undefined, seeded);
  assert.deepEqual(refused.ws.closes, []);
  const refusedAt = async () => (await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, seeded.machineId)))[0]?.at ?? null;
  assert.ok(await refusedAt() instanceof Date, "no version: refused and recorded");
  await refused.orchestrator.shutdown();

  const reinstalled = await connectAndReady("cleared", "1.0.60", seeded);
  assert.equal(reinstalled.connected, true);
  await vi.waitFor(async () => assert.equal(await refusedAt(), null));
  assert.equal(await getRecordedMachineComputerVersion(seeded.machineId), "1.0.60");
  await reinstalled.orchestrator.shutdown();
});

test("refusedComputerVersion for the list: the version an offline machine was refused with, until a supported ready clears the refusal", async ({ db: _db }) => {
  const seeded = await seedMachine("listed");
  const listed = async (orchestrator: AgentOrchestrator) => {
    const row = (await listMachines(seeded.serverId)).find((m) => m.id === seeded.machineId)!;
    const readModel = await buildMachineReadModel(row, orchestrator);
    return { computerVersion: readModel.computerVersion, refused: refusedComputerVersionOf(readModel.status, row, Date.now()), status: readModel.status };
  };
  const refused = await connectAndReady("listed", "1.0.40", seeded);
  assert.deepEqual(await listed(refused.orchestrator), { computerVersion: null, refused: "1.0.40", status: "offline" }, "computerVersion stays null offline");
  const policy = { minVersion: "1.0.53", enforceAt: null, enforcementEnabled: false, alwaysEnforcedMinVersion: "1.0.53" };
  const listedRefused = await listed(refused.orchestrator);
  assert.equal(
    machineListVersionGate({ computerVersion: listedRefused.computerVersion, refusedComputerVersion: listedRefused.refused }, policy, Date.now())?.reason,
    "computer_version_unsupported",
    "the list's versionGate names the reported version as unsupported, not unknown",
  );
  await refused.orchestrator.shutdown();

  const reinstalled = await connectAndReady("listed", "1.0.60", seeded);
  assert.equal(reinstalled.connected, true);
  await vi.waitFor(async () => {
    const [row] = await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, seeded.machineId));
    assert.equal(row?.at, null);
  });
  await reinstalled.orchestrator.shutdown();
  // Offline again (a fresh orchestrator sees no connection): nothing for the notice.
  const later = new AgentOrchestrator(store(), undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  assert.deepEqual(await listed(later), { computerVersion: null, refused: null, status: "offline" });
  await later.shutdown();
});

test("a refusal with no version after a supported report clears it and sends no refusedComputerVersion", async ({ db: _db }) => {
  const seeded = await seedMachine("stale");
  const ok = await connectAndReady("stale", "1.0.60", seeded);
  await ok.orchestrator.shutdown();
  const refused = await connectAndReady("stale", undefined, seeded);
  assert.deepEqual(refused.ws.closes, []);
  const row = (await listMachines(seeded.serverId)).find((m) => m.id === seeded.machineId)!;
  assert.equal(row.computerVersion, null, "the earlier 1.0.60 report is not what runs now");
  assert.ok(row.versionRefusedAt instanceof Date);
  assert.equal(refusedComputerVersionOf("offline", row, Date.now()), null);
  await refused.orchestrator.shutdown();
});

test("refused at 1.0.40, then refused with no version (within the write throttle): the stored version is cleared, so the list names none", async ({ db: _db }) => {
  const seeded = await seedMachine("then-none");
  const old = await connectAndReady("then-none", "1.0.40", seeded);
  await old.orchestrator.shutdown();
  assert.equal(await getRecordedMachineComputerVersion(seeded.machineId), "1.0.40");
  const none = await connectAndReady("then-none", undefined, seeded);
  assert.deepEqual(none.ws.closes, []);
  const row = (await listMachines(seeded.serverId)).find((m) => m.id === seeded.machineId)!;
  assert.equal(row.computerVersion, null, "the 1.0.40 report is not what runs now");
  assert.ok(row.versionRefusedAt instanceof Date, "still refused (the hold and legacy-key auth count no version as refused)");
  assert.equal(refusedComputerVersionOf("offline", row, Date.now()), null, "the web says it reports no version");
  await none.orchestrator.shutdown();
});

test("the accept-time clear keeps a refusal stamped after the accept (another daemon on the same key)", async ({ db: _db }) => {
  const { machineId } = await seedMachine("cas");
  const acceptedAt = new Date("2026-11-24T12:00:00.000Z");
  const refusedAt = async () => (await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, machineId)))[0]?.at ?? null;
  await recordMachineVersionRefused(machineId, new Date(acceptedAt.getTime() + 1_000));
  await clearMachineVersionRefused(machineId, acceptedAt);
  assert.equal((await refusedAt())?.getTime(), acceptedAt.getTime() + 1_000, "a later refusal survives");
  await clearMachineVersionRefused(machineId, new Date(acceptedAt.getTime() + 1_000));
  assert.equal(await refusedAt(), null, "one at or before the accept is cleared");
});

test("a parked socket's refresh moves a recorded refusal (throttled) but never re-sets one a supported ready cleared", async ({ db: _db }) => {
  const { machineId } = await seedMachine("still-refused");
  const refusedAt = async () => (await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, machineId)))[0]?.at ?? null;
  const t0 = new Date("2026-11-24T12:00:00.000Z");
  await recordMachineVersionRefused(machineId, t0);
  await recordMachineVersionRefused(machineId, new Date(t0.getTime() + 60_000), { stillRefused: true });
  assert.equal((await refusedAt())?.getTime(), t0.getTime(), "within the 10-minute write throttle: unchanged");
  const t1 = new Date(t0.getTime() + 60 * 60_000);
  await recordMachineVersionRefused(machineId, t1, { stillRefused: true });
  assert.equal((await refusedAt())?.getTime(), t1.getTime(), "an hour later: refreshed");
  await clearMachineVersionRefused(machineId, t1);
  await recordMachineVersionRefused(machineId, new Date(t1.getTime() + 2 * 60 * 60_000), { stillRefused: true });
  assert.equal(await refusedAt(), null, "cleared by a supported ready: stays cleared");
});

test("the orchestrator's parked sockets refresh their machine's refusal through machineService", async ({ db: _db }) => {
  const parked = await connectAndReady("parked-refresh", "1.0.40");
  assert.equal(parkedOf(parked.orchestrator).has(parked.ws), true);
  const onStillRefused = (parkedOf(parked.orchestrator) as unknown as { onStillRefused: (machineId: string) => Promise<unknown> }).onStillRefused;
  const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
  await getDb().update(machines).set({ versionRefusedAt: old }).where(eq(machines.id, parked.machineId));
  await onStillRefused(parked.machineId);
  const [row] = await getDb().select({ at: machines.versionRefusedAt }).from(machines).where(eq(machines.id, parked.machineId));
  assert.ok(row?.at && row.at.getTime() > Date.now() - 60_000, "refreshed to now");
  await parked.orchestrator.shutdown();
});

// #149: `machine:online` fires at the handshake, before this refusal; the onboarding owner
// facts woke Cindy on every refused reconnect. Work for a running Computer waits for this event.
test("machine:ready-accepted: not emitted for a refused ready; once per connection for an accepted one", async ({ db: _db }) => {
  const refused = await connectAndReady("ra-old", "1.0.13");
  assert.deepEqual(refused.ws.closes, []);
  assert.deepEqual(refused.readyAccepted, [], "a below-floor Computer is told nothing");
  await refused.orchestrator.shutdown();

  const unknown = await connectAndReady("ra-unknown", undefined);
  assert.deepEqual(unknown.readyAccepted, []);
  await unknown.orchestrator.shutdown();

  const accepted = await connectAndReady("ra-ok", "1.0.60");
  assert.deepEqual(accepted.readyAccepted, [{ machineId: accepted.machineId, serverId: accepted.serverId }]);
  // A later ready on the same connection (e.g. the complete one after a pending one).
  await accepted.ready();
  assert.equal(accepted.readyAccepted.length, 1, "once per connection");
  await accepted.orchestrator.shutdown();
});

test("machine:ready-accepted waits for the replica registration commit when the ready lands first", async ({ db: _db }) => {
  const { serverId, machineId } = await seedMachine("ra-inflight");
  let commit!: (generation: string) => void;
  const slowStore = {
    ...store(),
    registerMachineReplica: () => new Promise<string>((resolve) => { commit = resolve; }),
  } as ReplicaStateStore;
  const orchestrator = new AgentOrchestrator(slowStore, undefined, new BasicTracer({ sink: new MemoryTraceSink() }));
  const readyAccepted: Array<{ machineId: string; serverId: string }> = [];
  orchestrator.on("machine:ready-accepted", (event: { machineId: string; serverId: string }) => readyAccepted.push(event));
  const ws = fakeWs();
  const registering = orchestrator.registerMachine(machineId, serverId, ws as never);
  await vi.waitFor(() => assert.equal(typeof commit, "function"));
  await orchestrator.handleMachineMessage(machineId, {
    type: "ready",
    runtimes: [],
    runningAgents: [],
    daemonVersion: "1.0.60",
    computerVersion: "1.0.60",
    daemonInstanceId: "inst-ra-inflight",
  } as never, ws as never);
  assert.deepEqual(readyAccepted, [], "a connection whose registration may still lose is not announced");
  commit("generation-1");
  await registering;
  assert.deepEqual(readyAccepted, [{ machineId, serverId }], "announced once the commit lands");
  await orchestrator.shutdown();
});
