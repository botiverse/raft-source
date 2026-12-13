/**
 * An agent whose Worker is working shows as busy (docs/contracts/worker-snapshot.md
 * "Presence"): the count (its CURRENT Computer's snapshot, starting or running,
 * at most 45 s old, the Computer connected), the re-send only on a count
 * change, its expiry without per-agent timers, the joint channels' 0/1 and the
 * lists' one batched read.
 *
 * RED proofs: compare row digests instead of counts in `isDue` and the
 * progress-only heartbeat re-sends; drop the freshness check and the stale
 * snapshot keeps the agent busy; drop `forgetMachine` on disconnect and the
 * reconnect elsewhere leaves the old replica showing it busy; bring back the
 * fallback to the heartbeating Computer for an agent not cached and another
 * Computer's agent is re-sent on every heartbeat.
 */
import assert from "node:assert/strict";
import type { Server as SocketServer } from "socket.io";
import {
  AGENT_ACTIVITY_STATE_EVENT,
  RUNNING_WORKERS_FRESH_MS,
  agentRunningWorkersCount,
  runningWorkersPresence,
  type AgentActivityStatePayload,
} from "@botiverse/raft-shared";

import { AgentActivityStateFanout } from "./agentActivityStateFanout";
import { AgentOrchestrator } from "./agentOrchestrator";
import { RunningWorkersPresence } from "./runningWorkersPresence";
import { WorkersCacheService } from "./workersCacheService";

const row = (agentId: string, worker: string, extra: Record<string, unknown> = {}) => ({ agentId, worker, object: "#eng:#7", objectKind: "task", since: "2026-11-23T10:00:00.000Z", state: "running", ...extra });
const snapshot = (workers: unknown[], reportedAt: string) => ({ protocolVersion: 1, reportedAt, workers });

let nowMs = Date.parse("2026-11-23T10:05:00.000Z");
beforeEach(() => {
  nowMs = Date.parse("2026-11-23T10:05:00.000Z");
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
});
afterEach(() => {
  vi.restoreAllMocks();
});

test("the count: rows of the agent's current Computer, starting or running, received at most 45 s ago, the Computer connected; else 0", () => {
  const rows = [row("a", "w1"), row("a", "w2", { state: "starting" }), row("b", "w1")] as never[];
  const base = { agentId: "a", agentMachineId: "m1", snapshotMachineId: "m1", rows, receivedAtMs: nowMs - 10_000, nowMs, machineConnected: true };
  assert.equal(agentRunningWorkersCount(base), 2, "fresh");
  assert.equal(agentRunningWorkersCount({ ...base, receivedAtMs: nowMs - RUNNING_WORKERS_FRESH_MS }), 2, "45 s: still fresh");
  assert.equal(RUNNING_WORKERS_FRESH_MS, 45_000);
  assert.equal(agentRunningWorkersCount({ ...base, receivedAtMs: nowMs - RUNNING_WORKERS_FRESH_MS - 1 }), 0, "stale");
  assert.equal(agentRunningWorkersCount({ ...base, rows: null, receivedAtMs: null }), 0, "missing (unknown) counts as 0");
  assert.equal(agentRunningWorkersCount({ ...base, machineConnected: false }), 0, "disconnected");
  assert.equal(agentRunningWorkersCount({ ...base, agentMachineId: "m2" }), 0, "the agent moved: not its current Computer's snapshot");
  assert.equal(agentRunningWorkersCount({ ...base, agentId: "c" }), 0, "no rows of its own");
  assert.deepEqual([runningWorkersPresence(undefined), runningWorkersPresence(0), runningWorkersPresence(1), runningWorkersPresence(7)], [0, 0, 1, 1]);
});

test("the coarse state carries the count and re-sends only when the count changes", () => {
  const sent: AgentActivityStatePayload[] = [];
  let now = 1_000_000;
  const fanout = new AgentActivityStateFanout((_room, payload) => sent.push(payload), { now: () => now, setTimeout: () => null, clearTimeout: () => undefined });
  fanout.observe("s1", "a", "online", 1, 1);
  now += 5_000;
  fanout.observe("s1", "a", "online", 2, 2, null, { runningWorkers: 1 });
  assert.deepEqual(sent.map((p) => [p.state, p.runningWorkers]), [["online", undefined], ["online", 1]]);
  now += 5_000;
  fanout.observe("s1", "a", "online", 3, 3, null, { runningWorkers: 1 });
  assert.equal(sent.length, 2, "the same count: nothing");
  fanout.observe("s1", "a", "online", 4, 4, null, { runningWorkers: 2 });
  assert.deepEqual(sent.at(-1)?.runningWorkers, 2);
  now += 5_000;
  fanout.observe("s1", "a", "online", 5, 5, null, { runningWorkers: 0 });
  assert.equal(sent.length, 4);
  assert.equal("runningWorkers" in sent.at(-1)!, false, "back to none: sent without the field");
});

type Emitted = { to: string; event: string; payload: Record<string, unknown> };

function recordingIo(emitted: Emitted[]): SocketServer {
  const operatorFor = (to: string): any => ({
    except: () => operatorFor(to),
    to: () => operatorFor(to),
    in: () => operatorFor(to),
    socketsJoin: () => undefined,
    emit: (event: string, payload: Record<string, unknown>) => {
      emitted.push({ to, event, payload });
      return true;
    },
  });
  return { to: (room: string) => operatorFor(room), in: (room: string) => operatorFor(room) } as unknown as SocketServer;
}

class PresenceOrchestrator extends AgentOrchestrator {
  stored: { snapshot: unknown; receivedAt: string } | null = null;
  protected override async loadServerHasJointActivityProjection(): Promise<boolean> {
    return true;
  }

  protected override async loadJointActivityProjectionChannelIdsForAgent(): Promise<string[]> {
    return ["joint-1"];
  }
}

/** One replica with Computer m1 connected and agent `a` on it, its activity `activity`. */
function replica(activity = "online", detailKind = "idle") {
  const emitted: Emitted[] = [];
  const o = new PresenceOrchestrator(undefined, { now: () => nowMs, setTimeout: () => null, clearTimeout: () => undefined, scheduleRepeated: () => null, cancelRepeated: () => undefined } as never);
  o.setIO(recordingIo(emitted));
  const self = o as any;
  const conn = { principalKind: "computer", serverId: "s1", ws: { readyState: 1 }, replicaGeneration: 1, machineId: "m1", connectionEpochId: null, closedAsDuplicate: true };
  self.machineConnections.set("m1", conn);
  self.hasMachineLocally = (id: string) => self.machineConnections.has(id);
  // The agent's Computer, as cached here (agentStateCache); `getCachedAgent` reads the same.
  self.agentStateCache.set("a", { id: "a", machineId: "m1", serverId: "s1" });
  self.getCachedAgent = async (id: string) => ({ id, serverId: "s1", machineId: self.agentStateCache.get(id)?.machineId ?? "m1", assistantOwnerUserId: null });
  self.isRuntimeAccountUsageDataBoundaryAuthorized = async () => true;
  self.loadWorkersAssignedAgents = async () => [{ id: "a", serverId: "s1", assistantOwnerUserId: null }];
  self.workerV1OnServers = async (ids: string[]) => new Set(ids);
  self.readWorkersSnapshot = async () => o.stored;
  self.writeWorkersSnapshot = async (_m: string, value: unknown, receivedAt: string) => { o.stored = { snapshot: value, receivedAt }; };
  self.emitWorkersChanged = () => undefined;
  self.recordEvent = () => undefined;
  self.agentActivity.set("a", { activity, detail: "", detailKind, updatedAt: nowMs });
  const ingest = async (workers: unknown[]) => {
    const ok = await self.ingestWorkersSnapshot("m1", conn, snapshot(workers, new Date(nowMs).toISOString()));
    await settle();
    return ok;
  };
  /** What the Computer's heartbeat (pong) runs. */
  const heartbeat = async () => {
    self.resendRunningWorkersIfChanged("m1", self.runningWorkersPresence.agentsOf("m1"));
    await settle();
  };
  const coarse = () => emitted.filter((e) => e.event === AGENT_ACTIVITY_STATE_EVENT).map((e) => [e.payload.state, e.payload.runningWorkers]);
  const detailed = () => emitted.filter((e) => e.event === "agent:activity" && e.to !== "channel:joint-1").map((e) => e.payload.runningWorkers);
  const joint = () => emitted.filter((e) => e.event === "agent:activity" && e.to === "channel:joint-1").map((e) => e.payload.runningWorkers);
  return { o, self, conn, emitted, ingest, heartbeat, coarse, detailed, joint };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const advance = (ms: number) => { nowMs += ms; };

test("a Worker starting sends the agent's activity with its count (state unchanged); a heartbeat with only other row changes sends nothing; a second Worker does", async () => {
  const r = replica();
  assert.equal(await r.ingest([row("a", "w1", { state: "starting" })]), true);
  assert.deepEqual(r.coarse(), [["online", 1]], "the coarse state stays online: busy is the client's reading of the count");
  assert.deepEqual(r.detailed().at(-1), 1);
  const pushes = r.emitted.length;
  advance(15_000);
  await r.ingest([row("a", "w1", { progress: { text: "Asked @bob.", at: new Date(nowMs).toISOString() } })]);
  assert.equal(r.emitted.length, pushes, "rows changed, the count did not: no push");
  advance(5_000);
  await r.ingest([row("a", "w1"), row("a", "w2")]);
  assert.deepEqual(r.coarse().at(-1), ["online", 2]);
  assert.deepEqual(r.detailed().at(-1), 2);
});

test("stale: a snapshot that stops arriving drops the agent to 0 on the next heartbeat past 45 s, without a timer", async () => {
  const r = replica();
  await r.ingest([row("a", "w1")]);
  advance(RUNNING_WORKERS_FRESH_MS);
  await r.heartbeat();
  assert.deepEqual(r.coarse(), [["online", 1]], "45 s: still busy");
  advance(15_000);
  await r.heartbeat();
  assert.deepEqual(r.coarse(), [["online", 1], ["online", undefined]], "stale: re-sent with none");
  assert.equal(r.detailed().at(-1), undefined);
  const pushes = r.emitted.length;
  await r.heartbeat();
  assert.equal(r.emitted.length, pushes, "nothing more to send");
});

test("disconnect: the offline push carries no Workers; reconnecting on another replica never leaves the agent shown busy", async () => {
  const a = replica();
  await a.ingest([row("a", "w1")]);
  assert.deepEqual(a.coarse().at(-1), ["online", 1]);
  await (a.o as any).handleMachineDisconnect("m1");
  await (a.o as any).emitActivity("a", "offline", "", "none", nowMs);
  await settle();
  assert.equal(a.detailed().at(-1), undefined, "offline push: no Workers");
  assert.equal((a.o as any).runningWorkersPresence.count("a", "m1", true), 0, "the old replica forgot the Computer's snapshot");
  // Another replica takes the Computer. Its first snapshot says none.
  advance(5_000);
  const b = replica();
  await (b.o as any).emitActivity("a", "online", "", "idle", nowMs);
  await b.ingest([]);
  assert.ok(b.detailed().length > 0 && b.detailed().every((count) => count === undefined), "B starts from nothing; its none is sent as none");
  // A later Worker on B is sent from B.
  await b.ingest([row("a", "w9")]);
  assert.equal(b.detailed().at(-1), 1);
  // The old replica, should it emit anything for the agent, carries none.
  await (a.o as any).emitActivity("a", "online", "", "idle", nowMs);
  assert.equal(a.detailed().at(-1), undefined);
});

test("precedence: an agent in error (or working itself) keeps its own coarse state; the count rides along for the client", async () => {
  const r = replica("error", "runtime_error");
  await r.ingest([row("a", "w1")]);
  assert.deepEqual(r.coarse(), [["error", 1]], "never turned into busy by the server");
  const w = replica("working", "action");
  await w.ingest([row("a", "w1")]);
  assert.deepEqual(w.coarse(), [["busy", 1]], "its own busy state, the count for the tooltip");
});

test("joint channels get presence only: 1 for any number of Workers, nothing for none, never the count", async () => {
  const r = replica();
  await r.ingest([row("a", "w1"), row("a", "w2"), row("a", "w3")]);
  assert.equal(r.detailed().at(-1), 3);
  assert.deepEqual(r.joint(), [1]);
  advance(RUNNING_WORKERS_FRESH_MS + 1);
  await r.heartbeat();
  assert.deepEqual(r.joint(), [1, undefined]);
});

test("lists read every agent's count in one batch (one snapshot read, one connection read); a failed read is 0 for all", async () => {
  const o = new PresenceOrchestrator() as any;
  const reads: string[][] = [];
  o.readWorkersSnapshots = async (ids: string[]) => {
    reads.push([...ids]);
    return new Map([
      ["m1", { snapshot: snapshot([row("a", "w1"), row("a", "w2"), row("b", "w1")], ""), receivedAt: new Date(nowMs - 1_000).toISOString() }],
      ["m2", { snapshot: snapshot([row("c", "w1")], ""), receivedAt: new Date(nowMs - 60_000).toISOString() }],
      ["m3", { snapshot: snapshot([row("d", "w1")], ""), receivedAt: new Date(nowMs).toISOString() }],
    ]);
  };
  const ownerReads: string[][] = [];
  o.hasMachineLocally = (id: string) => id === "m1";
  o.replicaStateStore = { isAvailable: () => true, getMachineReplicaOwners: async (ids: string[]) => { ownerReads.push([...ids]); return new Map(ids.map((id) => [id, id === "m2" ? "replica-B" : null])); } };
  const rows = [
    { id: "a", machineId: "m1" },
    { id: "b", machineId: "m1" },
    { id: "c", machineId: "m2" },
    { id: "d", machineId: "m3" },
    { id: "e", machineId: null },
    { id: "f", machineId: "m1", deletedAt: new Date() },
  ];
  const counts: Map<string, number> = await o.getRunningWorkersCounts(rows);
  assert.deepEqual([...counts], [["a", 2], ["b", 1]], "c: stale; d: its Computer is connected nowhere; e: no Computer; f: deleted");
  assert.deepEqual(reads, [["m1", "m2", "m3"]], "one read for all");
  assert.deepEqual(ownerReads, [["m2", "m3"]], "one owner read for the Computers not here");
  o.readWorkersSnapshots = async () => { throw new Error("redis down"); };
  assert.deepEqual([...await o.getRunningWorkersCounts(rows)], [], "a failed read: 0 for all, no throw");
});

test("the workers cache reads several Computers in one getMany", async () => {
  const values = new Map<string, string>();
  const calls: string[][] = [];
  const cache = new WorkersCacheService({
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => { values.set(key, value); },
    getMany: async (keys) => { calls.push([...keys]); return keys.map((key) => values.get(key) ?? null); },
  });
  await cache.write("m1", snapshot([row("a", "w1")], "2026-11-23T10:05:00.000Z"), "2026-11-23T10:05:00.000Z");
  const found = await cache.readMany(["m1", "m2", "m1"]);
  assert.deepEqual([...found.keys()], ["m1"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["slock:workers:v1:m1", "slock:workers:v1:m2"]);
});

test("RunningWorkersPresence re-sends on a count change only, and keeps the Computer each push was read from", () => {
  const presence = new RunningWorkersPresence(() => nowMs);
  presence.record("m1", [{ agentId: "a", state: "running" }], nowMs);
  assert.equal(presence.isDue("a", "m1", true), true);
  presence.countForPush("a", "m1", true);
  assert.deepEqual(presence.lastPushed("a"), { count: 1, machineId: "m1" });
  assert.deepEqual(presence.agentsPushedOn("m1"), ["a"]);
  assert.deepEqual(presence.agentsPushedOn("m2"), []);
  assert.equal(presence.isDue("a", "m1", true), false);
  presence.record("m1", [{ agentId: "a", state: "running" }], nowMs);
  assert.equal(presence.isDue("a", "m1", true), false, "same count again");
  assert.equal(presence.isDue("a", "m1", false), true, "disconnected: 0 now");
  presence.forgetMachine("m1");
  assert.equal(presence.isDue("a", "m1", true), true);
  presence.countForPush("a", "m1", true);
  assert.equal(presence.lastPushed("a"), undefined, "0 pushed: nothing kept");
});

/** Computers m1 and m2 on one replica, each with one busy agent: `a` (cached) on m1, `b` (not cached here) on m2. */
async function twoComputers() {
  const r = replica();
  const conn2 = { ...r.conn, machineId: "m2" };
  r.self.machineConnections.set("m2", conn2);
  r.self.getCachedAgent = async (id: string) => ({ id, serverId: "s1", machineId: id === "b" ? "m2" : r.self.agentStateCache.get(id)?.machineId, assistantOwnerUserId: null });
  r.self.loadWorkersAssignedAgents = async () => [{ id: "a", serverId: "s1", assistantOwnerUserId: null }, { id: "b", serverId: "s1", assistantOwnerUserId: null }];
  r.self.agentActivity.set("b", { activity: "online", detail: "", detailKind: "idle", updatedAt: nowMs });
  const ingestOn = async (machineId: string, conn: unknown, workers: unknown[]) => {
    await r.self.ingestWorkersSnapshot(machineId, conn, snapshot(workers, new Date(nowMs).toISOString()));
    await settle();
  };
  const heartbeatOf = async (machineId: string) => {
    r.self.resendRunningWorkersIfChanged(machineId, r.self.runningWorkersPresence.agentsOf(machineId));
    await settle();
  };
  // One room's pushes (each push reaches several rooms).
  const pushesOf = (agentId: string) => {
    const pushes = r.emitted.filter((e) => e.event === "agent:activity" && e.to !== "channel:joint-1" && e.payload.agentId === agentId);
    return pushes.filter((e) => e.to === pushes[0]?.to).map((e) => e.payload.runningWorkers);
  };
  await ingestOn("m1", r.conn, [row("a", "w1")]);
  await ingestOn("m2", conn2, [row("b", "w1")]);
  // b is not cached: its snapshot re-sends nothing; its own activity push carries the count.
  await r.self.emitActivity("b", "online", "", "idle", nowMs);
  await settle();
  return { ...r, conn2, ingestOn, heartbeatOf, pushesOf };
}

test("a Computer's heartbeat looks at its own agents only: another Computer's agent, cached or not, is never re-sent", async () => {
  const r = await twoComputers();
  assert.deepEqual(r.pushesOf("a").at(-1), 1);
  assert.deepEqual(r.pushesOf("b"), [1]);
  assert.deepEqual(r.self.runningWorkersPresence.lastPushed("b"), { count: 1, machineId: "m2" });
  for (let i = 0; i < 3; i += 1) {
    advance(15_000);
    await r.ingestOn("m1", r.conn, [row("a", "w1")]);
    await r.heartbeatOf("m1");
  }
  assert.deepEqual(r.pushesOf("b"), [1], "m1's heartbeats never re-send m2's agent");
  assert.deepEqual(r.pushesOf("a"), [1], "nor its own, its count unchanged");
});

test("an agent shown busy from m1 that moved to m2 (connected here) is re-sent by m1's heartbeat with m2's count, once", async () => {
  const r = await twoComputers();
  await r.ingestOn("m2", r.conn2, [row("b", "w1"), row("a", "w7"), row("a", "w8")]);
  r.self.agentStateCache.set("a", { id: "a", machineId: "m2", serverId: "s1" });
  await r.heartbeatOf("m1");
  assert.deepEqual(r.pushesOf("a"), [1, 2], "its new Computer's count");
  assert.deepEqual(r.self.runningWorkersPresence.lastPushed("a"), { count: 2, machineId: "m2" });
  await r.heartbeatOf("m1");
  await r.heartbeatOf("m2");
  assert.deepEqual(r.pushesOf("a"), [1, 2], "nothing more from either Computer");
});

test("an agent shown busy from m1 that moved to a Computer held by another replica is re-sent with that Computer's shared count, then left to it", async () => {
  const r = await twoComputers();
  const reads: string[][] = [];
  r.self.readWorkersSnapshots = async (ids: string[]) => {
    reads.push([...ids]);
    return new Map([["m3", { snapshot: snapshot([row("a", "w1"), row("a", "w2"), row("a", "w3")], ""), receivedAt: new Date(nowMs).toISOString() }]]);
  };
  r.self.replicaStateStore = { isAvailable: () => true, getMachineReplicaOwners: async (ids: string[]) => new Map(ids.map((id) => [id, "replica-B"])) };
  r.self.agentStateCache.set("a", { id: "a", machineId: "m3", serverId: "s1" });
  await r.heartbeatOf("m1");
  await settle();
  assert.deepEqual(reads, [["m3"]]);
  assert.deepEqual(r.pushesOf("a"), [1, 3], "never a 0 its new Computer contradicts");
  assert.equal(r.self.runningWorkersPresence.lastPushed("a"), undefined, "no longer this replica's to keep");
  await r.heartbeatOf("m1");
  await settle();
  assert.deepEqual(r.pushesOf("a"), [1, 3], "m1 is done with it");
  assert.deepEqual(reads, [["m3"]]);
});

test("a re-send that fails is logged, never an unhandled rejection", async () => {
  const r = replica();
  await r.ingest([row("a", "w1")]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  r.self.getCachedAgent = async () => { throw new Error("db down"); };
  advance(RUNNING_WORKERS_FRESH_MS + 1);
  await r.heartbeat();
  await settle();
  assert.ok(warn.mock.calls.some((call) => String(call[0]).includes("Failed to re-send the running Workers of a")));
});
