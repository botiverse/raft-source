import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { getDb } from "../db/index";
import { users } from "../db/schema";
import { longConnectionsByIngress } from "../metrics";
import { AgentOrchestrator } from "./agentOrchestrator";
import { registerMachine } from "./machineService";
import type { ReplicaStateStore } from "./replicaStateStore";
import { createServer } from "./serverService";

// slock_long_connections_by_ingress{kind="computer"} (#371 relay sizing): a
// Computer connection counts once, with the ingress and country of its
// /daemon/connect upgrade, while it is the machine's registered connection.
// A replacement moves the count; a stale or repeated close never takes it
// below zero.

afterEach(async () => {
  await closeTestDatabase();
});

async function gauge(ingress: string, country: string): Promise<number> {
  const metric = await longConnectionsByIngress.get();
  return metric.values
    .filter((value) => value.labels.kind === "computer" && value.labels.ingress === ingress && value.labels.country === country)
    .reduce((sum, value) => sum + value.value, 0);
}

function makeFakeMachineWs() {
  return {
    readyState: 1,
    OPEN: 1,
    send: () => {},
    close() {
      this.readyState = 3;
    },
    terminate() {
      this.readyState = 3;
    },
  };
}

function makeReplicaStateStore(): ReplicaStateStore {
  let statusVersion = 0;
  return {
    isAvailable: () => true,
    registerMachineReplica: async () => "test-generation",
    restoreMachineReplicaGeneration: async () => {},
    unregisterMachineReplica: async () => {},
    refreshMachineReplica: async () => {},
    hasMachineReplica: async () => true,
    getMachineReplicaOwner: async () => "test-replica",
    bumpMachineStatusVersion: async () => {
      statusVersion += 1;
      return statusVersion;
    },
    getMachineStatusVersion: async () => statusVersion,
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
  };
}

async function seedMachine() {
  const [user] = await getDb()
    .insert(users)
    .values({ email: "long-connections@slock.test", name: "long-connections", passwordHash: "hash", emailVerified: true })
    .returning();
  const server = await createServer("Long connections", "long-connections", user!.id);
  const { machine } = await registerMachine(server.id, user!.id, "long-connections-machine");
  return { serverId: server.id, machineId: machine.id };
}

test("a Computer connection is counted while registered; a replacement moves it; stale and repeated closes never double-count", async ({ db: _db }) => {
  const { serverId, machineId } = await seedMachine();
  const orchestrator = new AgentOrchestrator(makeReplicaStateStore());
  const relayHk = () => gauge("relay", "HK");
  const cloudfrontCn = () => gauge("cloudfront", "CN");
  const relayBefore = await relayHk();
  const cloudfrontBefore = await cloudfrontCn();

  const ws1 = makeFakeMachineWs();
  await orchestrator.registerMachine(machineId, serverId, ws1 as never, undefined, "computer", undefined, { ingress: "relay", country: "HK" });
  assert.equal((await relayHk()) - relayBefore, 1);

  // The same machine connects again (e.g. it moved network): the old one is replaced, not added to.
  const ws2 = makeFakeMachineWs();
  await orchestrator.registerMachine(machineId, serverId, ws2 as never, undefined, "computer", undefined, { ingress: "cloudfront", country: "CN" });
  assert.equal((await relayHk()) - relayBefore, 0, "the replaced connection is uncounted");
  assert.equal((await cloudfrontCn()) - cloudfrontBefore, 1);
  assert.equal(orchestrator.machineConnectionCount, 1);

  // The replaced socket's close arrives late: it is not the registered connection, nothing moves.
  await orchestrator.handleMachineDisconnect(machineId, ws1 as never, { cause: "socket_close", closeCode: 1006 });
  assert.equal((await relayHk()) - relayBefore, 0);
  assert.equal((await cloudfrontCn()) - cloudfrontBefore, 1);

  // The live one ends (heartbeat timeout, then its own close): one decrement.
  await orchestrator.handleMachineDisconnect(machineId, ws2 as never, { cause: "heartbeat_timeout" });
  await orchestrator.handleMachineDisconnect(machineId, ws2 as never, { cause: "socket_close", closeCode: 1006 });
  assert.equal((await cloudfrontCn()) - cloudfrontBefore, 0);
  assert.equal((await relayHk()) - relayBefore, 0);
  assert.equal(orchestrator.machineConnectionCount, 0);

  // Registered without upgrade labels (not through /daemon/connect): not counted, and its removal takes nothing away.
  const ws3 = makeFakeMachineWs();
  const noneBefore = await gauge("direct", "none");
  await orchestrator.registerMachine(machineId, serverId, ws3 as never);
  await orchestrator.handleMachineDisconnect(machineId, ws3 as never, { cause: "socket_close", closeCode: 1000 });
  assert.equal(await gauge("direct", "none"), noneBefore);
  assert.equal((await cloudfrontCn()) - cloudfrontBefore, 0);
  orchestrator.shutdown();
});
