import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { MachineResponseRelay, redisMachineReplyStore, asMachineReplyRequestId, asMachineReplyReplicaId, type MachineReplyStore, type RelayedMachineResponse } from "./machineResponseRelay";
import { AgentOrchestrator } from "./services/agentOrchestrator";
import { asMachineId, type ServerToMachineMessage, type RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";

function memoryStore(): MachineReplyStore {
  const rows = new Map<string, Awaited<ReturnType<MachineReplyStore["read"]>>>();
  return {
    async open(request) { rows.set(request.requestId, { ...request }); },
    async write(machineId, response, sourceReplicaId) {
      const row = response.requestId ? rows.get(response.requestId) : undefined;
      if (!row || row.machineId !== machineId || row.type !== response.type) return null;
      if (row.agentId && (!("agentId" in response) || row.agentId !== response.agentId)) return null;
      if (row.migrationId && (!("migrationId" in response) || row.migrationId !== response.migrationId)) return null;
      if (!row.response) { row.response = response; row.sourceReplicaId = sourceReplicaId; }
      return row.replyReplicaId;
    },
    async read(id) { return rows.get(id) ?? null; },
    async remove(id) { rows.delete(id); },
  };
}
const observe = () => {};
function pair(store: MachineReplyStore, notify = true) {
  const requester = new MachineResponseRelay("requester", store, async () => {}, 10);
  const owner = new MachineResponseRelay("owner", store, async (_, id) => {
    if (notify) await requester.consume(id);
  }, 10);
  return { requester, owner };
}

class Replica extends AgentOrchestrator {
  send: (machine: string, message: ServerToMachineMessage) => Promise<void> = async () => {};
  constructor(private relay: MachineResponseRelay) { super(); }
  protected override getMachineResponseRelay() { return this.relay; }
  protected override async sendRequiredToMachine(machine: string, message: ServerToMachineMessage) {
    await this.send(machine, message);
    return "cross_replica" as const;
  }
}

async function orchestratorRoundtrip(store: MachineReplyStore, relays = pair(store)) {
  const { requester, owner } = relays;
  const a = new Replica(requester);
  const b = new Replica(owner);
  a.send = async (machineId, message) => {
    if (message.type === "machine:runtime_models:detect") {
      await b.handleMachineMessage(machineId, {
        type: "machine:runtime_models:result", requestId: message.requestId,
        outcome: { kind: "live", value: { models: [{ id: "kimi-code/k3", label: "K3", supportedReasoningEfforts: ["high"] }], default: undefined } },
      });
    } else if (message.type === "machine:migration:source_workspace_archive") {
      await b.handleMachineMessage(machineId, {
        type: "machine:migration:source_workspace_archive_result", requestId: message.requestId,
        agentId: message.agentId, migrationId: message.migrationId, outcome: "archived",
      });
    }
  };
  assert.deepEqual(await a.detectMachineRuntimeModels("machine-a", "kimi-sdk"), {
    kind: "live", value: { models: [{ id: "kimi-code/k3", label: "K3", supportedReasoningEfforts: ["high"] }], default: undefined },
  });
  assert.equal(await a.archiveAgentMigrationSourceWorkspace("machine-a", { agentId: "agent", migrationId: "migration" }), "archived");
  await assert.rejects(a.detectMachineRuntimeModelsWithAuthority("machine-a", "builtin"), /WebSocket not ready/);
}

test("different orchestrators return model and migration results to their exact requester", async () => {
  await orchestratorRoundtrip(memoryStore());
});

test("a workspace scan asked on a replica without the Computer's connection is answered by the replica holding it (batch migration checks)", async () => {
  const { requester, owner } = pair(memoryStore());
  const a = new Replica(requester);
  const b = new Replica(owner);
  const sent: ServerToMachineMessage[] = [];
  const directories = [{ directoryName: "agent-1", totalSizeBytes: 4096, lastModified: "2026-11-29T00:00:00.000Z", fileCount: 3 }];
  a.send = async (machineId, message) => {
    sent.push(message);
    if (message.type !== "machine:workspace:scan") return;
    // Another request's answer first: never this one's.
    await b.handleMachineMessage(machineId, { type: "machine:workspace:scan_result", requestId: randomUUID(), directories: [] });
    await b.handleMachineMessage(machineId, { type: "machine:workspace:scan_result", requestId: message.requestId, directories });
  };
  assert.deepEqual(await a.scanMachineWorkspaces("machine-a"), directories);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.type, "machine:workspace:scan");
  assert.equal(typeof (sent[0] as { requestId?: string }).requestId, "string");
  // Held by no replica: the send fails, so does the scan (the batch check reads it as unmeasured).
  a.send = async () => { throw new Error("no replica holds it"); };
  await assert.rejects(a.scanMachineWorkspaces("machine-a"));
});

test("local connection keeps model authority and bypasses Redis reply storage", async () => {
  const store = memoryStore();
  store.open = async () => { throw new Error("local discovery must not use Redis"); };
  const { requester } = pair(store);
  const a = new Replica(requester);
  (a as unknown as { machineConnections: Map<string, unknown> }).machineConnections.set("local", {
    ws: { readyState: 1 }, connectionEpochId: "epoch", replicaGeneration: "generation",
    lastPong: Date.now(), lastIngressAt: Date.now(), daemonVersion: "1", computerVersion: "1",
  });
  a.send = async (machineId, message) => {
    if (message.type === "machine:runtime_models:detect") {
      a.emit(`machine:response:${machineId}`, { type: "machine:runtime_models:result", requestId: message.requestId,
        outcome: { kind: "live", value: { models: [{ id: "model", label: "Model" }], default: undefined } } });
    }
  };
  assert.equal((await a.detectMachineRuntimeModels("local", "kimi-sdk")).kind, "live");
  assert.deepEqual((await a.detectMachineRuntimeModelsWithAuthority("local", "builtin")).authority,
    { connectionEpochId: "epoch", replicaGeneration: "generation" });
});

test("lost notification recovers from mailbox; duplicates and wrong identities cannot replace first result", async () => {
  const store = memoryStore();
  const { requester, owner } = pair(store, false);
  const id = asMachineReplyRequestId(randomUUID());
  const correct: RelayedMachineResponse = { type: "machine:migration:source_workspace_archive_result", requestId: id,
    agentId: "agent", migrationId: "migration", outcome: "archived" };
  const trace: Array<{event: string; attrs: Record<string, string | boolean>}> = [];
  const result = requester.request({ requestId: id, machineId: "machine-a", type: correct.type,
    agentId: "agent", migrationId: "migration" }, 500, async () => {
    await owner.forward("wrong-machine", correct, observe);
    await owner.forward("machine-a", { ...correct, requestId: "wrong-request" }, observe);
    await owner.forward("machine-a", { ...correct, migrationId: "wrong-migration" }, observe);
    assert.equal((await store.read(id))?.response, undefined);
    await owner.forward("machine-a", correct, observe);
    await owner.forward("machine-a", { ...correct, outcome: "error" }, observe);
  }, (event, attrs) => trace.push({event, attrs}));
  assert.deepEqual(await result, correct);
  await requester.consume(id);
  assert.equal(trace.filter(row => row.event === "consumed").length, 1);
  assert.equal(trace.find(row => row.event === "consumed")?.attrs.source_replica_id, "owner");
  assert.equal(await store.read(id), null);
});

test("deadline and send failure remove waiters; late responses cannot recreate replies", async () => {
  const store = memoryStore();
  const { requester, owner } = pair(store);
  const id = asMachineReplyRequestId(randomUUID());
  await assert.rejects(requester.request({ requestId: id, machineId: "machine", type: "machine:runtime_models:result" },
    25, async () => {}, observe), /timed out/);
  await owner.forward("machine", { type: "machine:runtime_models:result", requestId: id, models: [] }, observe);
  assert.equal(await store.read(id), null);
  const failed = asMachineReplyRequestId(randomUUID());
  await assert.rejects(requester.request({ requestId: failed, machineId: "machine", type: "machine:runtime_models:result" },
    500, async () => { throw new Error("send failed"); }, observe), /transport unavailable/);
  assert.equal(await store.read(failed), null);
});

test.skipIf(!process.env.MACHINE_REPLY_REDIS_URL)("real Redis atomic mailbox and orchestrator return path", async () => {
  const redis = new Redis(process.env.MACHINE_REPLY_REDIS_URL!);
  try {
    const store = redisMachineReplyStore(() => redis);
    const subscriber = redis.duplicate();
    const channel = `hao-test-reply:${randomUUID()}`;
    const requester = new MachineResponseRelay("requester", store, async () => {}, 250);
    let notifications = 0;
    subscriber.on("message", (_channel, id) => { notifications++; void requester.consume(id); });
    await subscriber.subscribe(channel);
    const owner = new MachineResponseRelay("owner", store, async (_target, id) => { await redis.publish(channel, id); });
    try {
      await orchestratorRoundtrip(store, { requester, owner });
      assert.equal(notifications, 2, "both real Redis notifications must arrive");
      await orchestratorRoundtrip(store, pair(store, false));
    } finally { subscriber.disconnect(); }
    const id = asMachineReplyRequestId(randomUUID());
    await store.open({ requestId: id, machineId: asMachineId("machine"), type: "machine:runtime_models:result", replyReplicaId: asMachineReplyReplicaId("requester") }, 500);
    assert.equal(await store.write("wrong", { type: "machine:runtime_models:result", requestId: id, models: [] }, asMachineReplyReplicaId("owner")), null);
    assert.equal(await store.write("machine", { type: "machine:runtime_models:result", requestId: id, models: [] }, asMachineReplyReplicaId("owner")), "requester");
    await store.remove(id);
    assert.equal(await store.write("machine", { type: "machine:runtime_models:result", requestId: id, models: [] }, asMachineReplyReplicaId("owner")), null);
  } finally { redis.disconnect(); }
});

const usageSnapshot: RuntimeAccountUsageSnapshot = {
  protocolVersion: 2,
  provider: "codex",
  collectedAt: "2026-09-27T00:00:00.000Z",
  staleAfter: "2026-09-27T00:30:00.000Z",
  collectorVersion: "test",
  accounts: [{
    accountKey: "a".repeat(64),
    maskedLabel: "acc****@example.com",
    health: "ok",
    windows: [{ id: "primary", label: "7 days", status: "ok", usedRatio: 0.2, resetsAt: "2026-10-04T00:00:00.000Z" }],
  }],
};

function seedUsageConnection(replica: Replica, machineId: string) {
  (replica as unknown as { machineConnections: Map<string, unknown> }).machineConnections.set(machineId, {
    ws: { readyState: 1 },
    serverId: "server-1",
    principalKind: "computer",
    connectionEpochId: "epoch",
    replicaGeneration: "generation",
    lastPong: Date.now(),
    lastIngressAt: Date.now(),
    daemonVersion: "1",
    computerVersion: "1",
  });
}

test("manual usage refresh: the switch writes the cache once, then the relay resolves with the same snapshot", async () => {
  const store = memoryStore();
  const { requester, owner } = pair(store);
  const a = new Replica(requester);
  const writes: Array<{ machineId: string; snapshot: unknown }> = [];
  const b = new class extends Replica {
    protected override async loadRuntimeAccountUsageAttacher() { return "user-1"; }
    protected override async writeRuntimeAccountUsageSnapshot(machineId: string, snapshot: unknown) {
      writes.push({ machineId, snapshot });
    }
  }(owner);
  seedUsageConnection(b, "machine-a");
  a.send = async (machineId, message) => {
    if (message.type === "machine:runtime_account_usage:refresh") {
      await b.handleMachineMessage(machineId, {
        type: "machine:runtime_account_usage:snapshot", requestId: message.requestId, snapshot: usageSnapshot,
      });
    }
  };
  const reply = await a.requestRuntimeAccountUsageRefreshAndAwait("machine-a", "codex");
  assert.equal(reply.type, "machine:runtime_account_usage:snapshot");
  assert.deepEqual(reply.snapshot, usageSnapshot);
  // The relay is a side channel: the inbound switch still saw the message and
  // performed the single cache write BEFORE the waiter resolved.
  assert.deepEqual(writes, [{ machineId: "machine-a", snapshot: usageSnapshot }]);
});

test("a usage snapshot failing the data-boundary check never reaches the relay mailbox", async () => {
  const store = memoryStore();
  const { owner } = pair(store);
  const writes: unknown[] = [];
  const b = new class extends Replica {
    protected override async loadRuntimeAccountUsageAttacher() { return null; } // no attaching human
    protected override async writeRuntimeAccountUsageSnapshot(_machineId: string, snapshot: unknown) {
      writes.push(snapshot);
    }
  }(owner);
  seedUsageConnection(b, "machine-a");
  const id = asMachineReplyRequestId(randomUUID());
  await b.handleMachineMessage("machine-a", {
    type: "machine:runtime_account_usage:snapshot", requestId: id, snapshot: usageSnapshot,
  });
  assert.equal(writes.length, 0, "unauthorized snapshots never enter the cache");
  assert.equal(await store.read(id), null, "unauthorized snapshots never cross into the relay either");
});

test("uncorrelated usage snapshots (no requestId) write the cache but skip the relay mailbox", async () => {
  const store = memoryStore();
  const { owner } = pair(store);
  const writes: unknown[] = [];
  const b = new class extends Replica {
    protected override async loadRuntimeAccountUsageAttacher() { return "user-1"; }
    protected override async writeRuntimeAccountUsageSnapshot(_machineId: string, snapshot: unknown) {
      writes.push(snapshot);
    }
  }(owner);
  seedUsageConnection(b, "machine-a");
  const events: string[] = [];
  const originalForward = owner.forward.bind(owner);
  owner.forward = (machineId, response, observe) => originalForward(machineId, response, (event, attrs) => {
    events.push(event);
    observe(event, attrs);
  });
  await b.handleMachineMessage("machine-a", {
    type: "machine:runtime_account_usage:snapshot", snapshot: usageSnapshot,
  });
  assert.equal(writes.length, 1, "unsolicited pushes still populate the cache");
  assert.deepEqual(events, ["unmatched"], "no waiter exists for a requestId-less snapshot");
});
