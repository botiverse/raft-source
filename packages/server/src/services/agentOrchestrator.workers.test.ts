import assert from "node:assert/strict";
import { WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT, safeParseWorkersSnapshot, DAEMON_CAPABILITY_PROC_STOP, DAEMON_CAPABILITY_WORKER_END_REPORT, DAEMON_CAPABILITY_WORKER_HOLDINGS, DAEMON_CAPABILITY_WORKER_STOP, DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS } from "@botiverse/raft-shared";

import { AgentOrchestrator } from "./agentOrchestrator";
import { RunningWorkersPresence } from "./runningWorkersPresence";
import { WorkersCacheService, workersCacheKey, WORKERS_CACHE_TTL_SECONDS } from "./workersCacheService";

// docs/contracts/worker-snapshot.md, the server side: the snapshot is kept only
// from the current connection of an attached Computer, for agents assigned to
// it whose server has worker_v1 on, strictly parsed, capped, stamped with the
// server's receive time; each agent with rows (now or before) gets a nudge.
// A person's Stop reaches only a Computer that is online, reported within
// 30 s and offers it. RED proofs: drop the flag filter and the flag-off
// agent's row is kept; drop the staleness check and a stale Stop is sent.

type Proto = Record<string, (...args: unknown[]) => unknown>;
const proto = AgentOrchestrator.prototype as unknown as Proto;

type Agent = { id: string; serverId: string; assistantOwnerUserId: string | null };

function ingestHarness(options: { principalKind?: string; attachedBy?: string | null; agents?: Agent[]; on?: string[]; previous?: unknown } = {}) {
  const conn = { principalKind: options.principalKind ?? "computer", serverId: "server-1" };
  const writes: Array<{ machineId: string; snapshot: { workers: Array<{ agentId: string; worker: string }> }; receivedAt: string; omitted?: Record<string, number> }> = [];
  const nudges: Array<{ agent: Agent; event: { agentId: string; digest: string; receivedAt: string } }> = [];
  const self = {
    machineConnections: new Map<string, unknown>([["machine-1", conn]]),
    loadRuntimeAccountUsageAttacher: async () => (options.attachedBy === undefined ? "user-1" : options.attachedBy),
    isRuntimeAccountUsageDataBoundaryAuthorized: proto.isRuntimeAccountUsageDataBoundaryAuthorized,
    recordEvent: () => {},
    loadWorkersAssignedAgents: async () => options.agents ?? [{ id: "agent-1", serverId: "server-1", assistantOwnerUserId: null }],
    workerV1OnServers: async (serverIds: string[]) => new Set(serverIds.filter((id) => (options.on ?? ["server-1"]).includes(id))),
    readWorkersSnapshot: async () => options.previous ?? null,
    writeWorkersSnapshot: async (machineId: string, snapshot: never, receivedAt: string, omitted?: Record<string, number>) => { writes.push({ machineId, snapshot, receivedAt, omitted }); },
    emitWorkersChanged: (agent: Agent, event: never) => { nudges.push({ agent, event }); },
    // Presence (runningWorkersPresence.test.ts): no activity here, so nothing is re-sent.
    runningWorkersPresence: new RunningWorkersPresence(() => Date.now()),
    resendRunningWorkersIfChanged: proto.resendRunningWorkersIfChanged,
    agentStateCache: new Map(),
    agentActivity: new Map(),
    hasMachineLocally: () => true,
  };
  const ingest = (value: unknown, connection: unknown = conn) => proto.ingestWorkersSnapshot!.call(self, "machine-1", connection, value) as Promise<boolean>;
  return { conn, self, writes, nudges, ingest };
}

const row = (agentId: string, worker: string, extra: Record<string, unknown> = {}) => ({ agentId, worker, object: "#eng:#7", objectKind: "task", since: "2026-11-23T10:00:00.000Z", state: "running", ...extra });
const snapshot = (workers: unknown[], reportedAt = "2026-11-23T10:05:00.000Z") => ({ protocolVersion: 1, reportedAt, workers });

test("a snapshot from the current connection of an attached Computer is kept for assigned agents with worker_v1 on, stamped with the server's time; each such agent with rows is nudged", async () => {
  const h = ingestHarness({
    agents: [{ id: "agent-1", serverId: "server-1", assistantOwnerUserId: null }, { id: "agent-off", serverId: "server-off", assistantOwnerUserId: null }, { id: "agent-quiet", serverId: "server-1", assistantOwnerUserId: "user-9" }],
  });
  assert.equal(await h.ingest(snapshot([row("agent-1", "w1"), row("agent-off", "w1"), row("agent-stranger", "w1")])), true);
  assert.deepEqual(h.writes.map((write) => write.snapshot.workers.map((entry) => `${entry.agentId}/${entry.worker}`)), [["agent-1/w1"]]);
  assert.ok(!Number.isNaN(Date.parse(h.writes[0]!.receivedAt)));
  // Only the agent with rows (agent-quiet had none, before or now; agent-off is off).
  assert.deepEqual(h.nudges.map((nudge) => nudge.event.agentId), ["agent-1"]);
  assert.match(h.nudges[0]!.event.digest, /^[0-9a-f]{8}$/);
  assert.equal(h.nudges[0]!.event.receivedAt, h.writes[0]!.receivedAt);
});

test("a heartbeat that changed nothing sends no nudge; a changed row does", async () => {
  const previous = { snapshot: snapshot([row("agent-1", "w1")]), receivedAt: "2026-11-23T10:04:45.000Z" };
  const same = ingestHarness({ previous });
  assert.equal(await same.ingest(snapshot([row("agent-1", "w1")], "2026-11-23T10:05:00.000Z")), true);
  assert.equal(same.writes.length, 1, "still stored: its receive time is the freshness");
  assert.deepEqual(same.nudges, []);
  const changed = ingestHarness({ previous });
  assert.equal(await changed.ingest(snapshot([row("agent-1", "w1", { progress: { text: "Asked @bob.", at: "2026-11-23T10:04:59.000Z" } })])), true);
  assert.deepEqual(changed.nudges.map((nudge) => nudge.event.agentId), ["agent-1"]);
});

test("an agent whose last Worker ended is nudged once more (its rows went), then not again", async () => {
  const previous = { snapshot: snapshot([row("agent-1", "w1")]), receivedAt: "2026-11-23T10:04:45.000Z" };
  const h = ingestHarness({ previous });
  assert.equal(await h.ingest(snapshot([])), true);
  assert.deepEqual(h.nudges.map((nudge) => nudge.event.agentId), ["agent-1"]);
  const later = ingestHarness({ previous: { snapshot: snapshot([]), receivedAt: "2026-11-23T10:05:00.000Z" } });
  assert.equal(await later.ingest(snapshot([], "2026-11-23T10:05:15.000Z")), true);
  assert.deepEqual(later.nudges, []);
});

test("worker_v1 off everywhere, a raw daemon, an unattached Computer, a replaced connection, an older or malformed snapshot write nothing", async () => {
  const off = ingestHarness({ on: [] });
  assert.equal(await off.ingest(snapshot([row("agent-1", "w1")])), false);
  assert.deepEqual([off.writes, off.nudges], [[], []]);
  for (const h of [ingestHarness({ principalKind: "legacy_machine" }), ingestHarness({ attachedBy: null })]) {
    assert.equal(await h.ingest(snapshot([row("agent-1", "w1")])), false);
    assert.deepEqual(h.writes, []);
  }
  const replaced = ingestHarness();
  assert.equal(await replaced.ingest(snapshot([row("agent-1", "w1")]), { principalKind: "computer", serverId: "server-1" }), false);
  assert.deepEqual(replaced.writes, []);
  const malformed = ingestHarness();
  for (const bad of [
    snapshot([row("agent-1", "w1", { brief: "secret" })]),
    snapshot([row("agent-1", "w1", { workingDirectory: "/home/q" })]),
    snapshot([row("agent-1", "../w1")]),
    { ...snapshot([]), extra: true },
    null,
  ]) {
    assert.equal(await malformed.ingest(bad), false, JSON.stringify(bad));
  }
  assert.deepEqual(malformed.writes, []);
  const ordered = ingestHarness();
  assert.equal(await ordered.ingest(snapshot([row("agent-1", "w1")], "2026-11-23T10:05:02.000Z")), true);
  assert.equal(await ordered.ingest(snapshot([], "2026-11-23T10:05:01.000Z")), false, "older than one already seen");
  assert.equal(ordered.writes.length, 1);
});

function stopHarness(options: { capabilities?: string[] | null; receivedAgoMs?: number | null; outcome?: unknown } = {}) {
  const sent: unknown[] = [];
  const relayed: Array<Record<string, unknown>> = [];
  const capabilities = options.capabilities === undefined ? [DAEMON_CAPABILITY_WORKER_STOP] : options.capabilities;
  const receivedAgoMs = options.receivedAgoMs === undefined ? 5_000 : options.receivedAgoMs;
  const self = {
    readProbeCarrierFact: async () => (capabilities ? { capabilities } : null),
    readWorkersSnapshot: async () => (receivedAgoMs === null ? null : { snapshot: snapshot([]), receivedAt: new Date(Date.now() - receivedAgoMs).toISOString() }),
    sendRequiredToMachine: async (_machineId: string, message: unknown) => { sent.push(message); },
    recordMachineResponseRelay: () => {},
    getMachineResponseRelay: () => ({
      request: async (request: Record<string, unknown>, _timeoutMs: number, send: () => Promise<unknown>) => {
        relayed.push(request);
        await send();
        return { type: "agent:worker:stop:result", requestId: request.requestId, agentId: request.agentId, worker: "w1", outcome: options.outcome ?? "stopped" };
      },
    }),
  };
  const stop = (machineId: string | null = "machine-1") => AgentOrchestrator.prototype.stopAgentWorker.call(self as never, "agent-1", machineId, "w1", "alice");
  return { sent, relayed, stop };
}

test("a person's Stop goes to an online Computer that reported within 30 s and offers it, named by agent and Worker with the stopper", async () => {
  const h = stopHarness();
  assert.deepEqual(await h.stop(), { outcome: "stopped" });
  assert.equal(h.relayed[0]!.type, "agent:worker:stop:result");
  assert.deepEqual(h.sent, [{ type: "agent:worker:stop", requestId: h.relayed[0]!.requestId, agentId: "agent-1", worker: "w1", stoppedBy: "alice" }]);
  assert.deepEqual(await stopHarness({ outcome: "not_found" }).stop(), { outcome: "not_found" }, "idempotent: already ended");
  assert.deepEqual(await stopHarness({ outcome: "weird" }).stop(), { outcome: "not_found" }, "an unknown outcome is not passed on");
});

test("offline, stale, unknown or older Computers get no request, each with its reason", async () => {
  const cases = [
    [stopHarness({ capabilities: null }), "computer_offline"],
    [stopHarness(), "computer_offline", null],
    [stopHarness({ receivedAgoMs: 31_000 }), "workers_snapshot_stale"],
    [stopHarness({ receivedAgoMs: null }), "workers_snapshot_stale"],
    [stopHarness({ capabilities: [DAEMON_CAPABILITY_PROC_STOP] }), "computer_upgrade_required"],
  ] as const;
  for (const [h, outcome, machineId] of cases) {
    assert.deepEqual(await h.stop(machineId === null ? null : "machine-1"), { outcome });
    assert.equal(h.sent.length, 0, outcome);
  }
});

test("#38: what the caps dropped is kept per agent beside the snapshot, counts as running, and a change in it alone nudges", async () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => row("agent-1", `w${index + 1}`));
  const h = ingestHarness();
  assert.equal(await h.ingest(snapshot(many(WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 3))), true);
  assert.equal(h.writes[0]!.snapshot.workers.length, WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT);
  assert.deepEqual(h.writes[0]!.omitted, { "agent-1": 3 });
  assert.equal((h.self.runningWorkersPresence as RunningWorkersPresence).countForPush("agent-1", "machine-1", true), WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 3);
  // The same kept rows, one more dropped: only the count changed, and the panel hears of it.
  const previous = { snapshot: snapshot(many(WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT)), receivedAt: "2026-11-23T10:04:45.000Z", omitted: { "agent-1": 3 } };
  const more = ingestHarness({ previous });
  assert.equal(await more.ingest(snapshot(many(WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 4))), true);
  assert.deepEqual(more.nudges.map((nudge) => nudge.event.agentId), ["agent-1"]);
  const same = ingestHarness({ previous });
  assert.equal(await same.ingest(snapshot(many(WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 3))), true);
  assert.deepEqual(same.nudges, []);
});

test("#38: the cache keeps omitted beside the snapshot, so an older replica's strict read of the snapshot still passes; one stored without it reads as none", async () => {
  const store = new Map<string, { value: string; ttl: number }>();
  const cache = new WorkersCacheService({
    get: async (key) => store.get(key)?.value ?? null,
    set: async (key, value, ttl) => { store.set(key, { value, ttl }); },
    getMany: async (keys) => keys.map((key) => store.get(key)?.value ?? null),
  });
  assert.ok(await cache.write("machine-1", snapshot([row("agent-1", "w1")]), "2026-11-23T10:05:01.000Z", { "agent-1": 4 }));
  assert.deepEqual((await cache.read("machine-1"))?.omitted, { "agent-1": 4 });
  const raw = JSON.parse(store.get(workersCacheKey("machine-1"))!.value) as { snapshot: unknown };
  assert.equal(safeParseWorkersSnapshot(raw.snapshot).success, true, "what an older replica reads");
  store.set(workersCacheKey("machine-2"), { value: JSON.stringify({ snapshot: snapshot([row("agent-1", "w1")]), receivedAt: "2026-11-23T10:05:01.000Z" }), ttl: 1 });
  assert.deepEqual((await cache.read("machine-2"))?.omitted, {});
});

test("the cache: re-validated on write under slock:workers:v1:<machineId> for 15 minutes with the receive time; nothing or garbage reads as unknown", async () => {
  const store = new Map<string, { value: string; ttl: number }>();
  const cache = new WorkersCacheService({
    get: async (key) => store.get(key)?.value ?? null,
    set: async (key, value, ttl) => { store.set(key, { value, ttl }); },
    getMany: async (keys) => keys.map((key) => store.get(key)?.value ?? null),
  });
  assert.equal(await cache.read("machine-1"), null);
  assert.equal(await cache.write("machine-1", snapshot([row("agent-1", "w1", { pid: 3 })]), "2026-11-23T10:05:01.000Z"), null);
  assert.equal(await cache.write("machine-1", snapshot([row("agent-1", "w1")]), "not a time"), null);
  assert.equal(store.size, 0);
  assert.ok(await cache.write("machine-1", snapshot([row("agent-1", "w1")]), "2026-11-23T10:05:01.000Z"));
  assert.equal(store.get(workersCacheKey("machine-1"))?.ttl, WORKERS_CACHE_TTL_SECONDS);
  assert.equal(workersCacheKey("machine-1"), "slock:workers:v1:machine-1");
  const read = await cache.read("machine-1");
  assert.deepEqual([read?.receivedAt, read?.snapshot.workers.map((entry) => entry.worker)], ["2026-11-23T10:05:01.000Z", ["w1"]]);
  store.set(workersCacheKey("machine-2"), { value: "{not json", ttl: 1 });
  assert.equal(await cache.read("machine-2"), null);
});

// docs/contracts/worker-events.md: `agent:worker:events` is read only from the
// current connection of an attached Computer; its events count only for
// agents assigned to it with worker_v1 on; every launch it carried is acked.
function eventsHarness(options: { principalKind?: string; attachedBy?: string | null; agents?: Agent[]; on?: string[]; store?: (allowed: ReadonlyMap<string, unknown>) => unknown } = {}) {
  const sent: unknown[] = [];
  const conn = { principalKind: options.principalKind ?? "computer", serverId: "server-1", ws: { readyState: 1, send: (data: string) => { sent.push(JSON.parse(data)); } } };
  const allowedSeen: Array<string[]> = [];
  const movedOffAsked: Array<{ machineId: string; agentIds: string[]; nowMs: number }> = [];
  const self = {
    machineConnections: new Map<string, unknown>([["machine-1", conn]]),
    loadRuntimeAccountUsageAttacher: async () => (options.attachedBy === undefined ? "user-1" : options.attachedBy),
    isRuntimeAccountUsageDataBoundaryAuthorized: proto.isRuntimeAccountUsageDataBoundaryAuthorized,
    recordEvent: () => {},
    loadWorkersAssignedAgents: async () => options.agents ?? [{ id: "agent-1", serverId: "server-1", assistantOwnerUserId: null }, { id: "agent-off", serverId: "server-off", assistantOwnerUserId: null }],
    workerV1OnServers: async (serverIds: string[]) => new Set(serverIds.filter((id) => (options.on ?? ["server-1"]).includes(id))),
    loadWorkerMovedOffAgents: async (machineId: string, agentIds: readonly string[], nowMs: number) => { movedOffAsked.push({ machineId, agentIds: [...agentIds], nowMs }); return new Map(); },
    storeWorkerEvents: async (_frame: unknown, allowed: ReadonlyMap<string, unknown>, _receivedAtMs: number, _endingNote: boolean, movedOff?: (agentIds: readonly string[]) => Promise<unknown>) => {
      allowedSeen.push([...allowed.keys()]);
      if (movedOff) await movedOff(["agent-moved"]);
      return options.store ? options.store(allowed) : { acks: [{ launchId: "worker-w1-a", upToSeq: 3 }, { launchId: "worker-w1-refused", upToSeq: 1 }], stored: 3, skipped: { malformed: 0, notAllowed: 1, duplicate: 0, unstorable: 0 } };
    },
  };
  const ingest = (value: unknown, connection: unknown = conn) => proto.ingestWorkerEventsFrame!.call(self, "machine-1", connection, value) as Promise<boolean>;
  return { conn, sent, allowedSeen, movedOffAsked, ingest };
}

test("worker events: the agents this Computer moved away are looked up for it, by this machine, when a frame asks", async () => {
  const h = eventsHarness();
  assert.equal(await h.ingest({ protocolVersion: 1, events: [] }), true);
  assert.deepEqual(h.movedOffAsked.map(({ machineId, agentIds }) => ({ machineId, agentIds })), [{ machineId: "machine-1", agentIds: ["agent-moved"] }]);
  assert.equal(typeof h.movedOffAsked[0]!.nowMs, "number");
});

test("a start carries Worker end reports only to a daemon that reads them, with worker_v1 on; an unreadable read carries none", async () => {
  const traced: string[] = [];
  const startSelf = (declares: boolean | Error, on: string[]) => ({
    machineDeclaresCapabilityForStart: async (_machineId: string, capability: string) => {
      if (declares instanceof Error) throw declares;
      return declares && capability === DAEMON_CAPABILITY_WORKER_END_REPORT;
    },
    workerV1OnServers: async (ids: string[]) => new Set(ids.filter((id) => on.includes(id))),
    recordEvent: (name: string) => { traced.push(name); },
  });
  const reports = (self: unknown) => proto.workerEndReportsForStart!.call(self, "agent-1", "server-1", "machine-1") as Promise<unknown[]>;
  assert.deepEqual(await reports(startSelf(false, ["server-1"])), [], "an older daemon: nothing new");
  assert.deepEqual(await reports(startSelf(true, [])), [], "worker_v1 off");
  assert.deepEqual(await reports(startSelf(new Error("redis down"), ["server-1"])), []);
  assert.deepEqual(traced, ["server.agent.start.worker_end_reports_unread"]);
});

test("worker events: from an attached Computer's current connection, only assigned agents with worker_v1 on count, and every launch is acked", async () => {
  const h = eventsHarness();
  assert.equal(await h.ingest({ protocolVersion: 1, events: [] }), true);
  assert.deepEqual(h.allowedSeen, [["agent-1"]], "the flag-off server's agent is not allowed");
  assert.deepEqual(h.sent, [{ type: "agent:worker:events:ack", acks: [{ launchId: "worker-w1-a", upToSeq: 3 }, { launchId: "worker-w1-refused", upToSeq: 1 }] }]);
  // worker_v1 off everywhere: still acked (nothing stored), so the daemon does not resend.
  const off = eventsHarness({ on: [] });
  assert.equal(await off.ingest({ protocolVersion: 1, events: [] }), true);
  assert.deepEqual(off.allowedSeen, [[]]);
  assert.equal(off.sent.length, 1);
});

test("worker events: a raw daemon, an unattached Computer or a replaced connection get no ack; a frame that is not one, or a failed write, neither", async () => {
  for (const h of [eventsHarness({ principalKind: "legacy_machine" }), eventsHarness({ attachedBy: null })]) {
    assert.equal(await h.ingest({ protocolVersion: 1, events: [] }), false);
    assert.deepEqual([h.sent, h.allowedSeen], [[], []]);
  }
  const replaced = eventsHarness();
  assert.equal(await replaced.ingest({ protocolVersion: 1, events: [] }, { principalKind: "computer", serverId: "server-1", ws: { readyState: 1, send: () => { throw new Error("not this one"); } } }), false);
  const invalid = eventsHarness({ store: () => null });
  assert.equal(await invalid.ingest({ nope: true }), false);
  assert.deepEqual(invalid.sent, []);
  const failing = eventsHarness({ store: () => { throw new Error("db down"); } });
  assert.equal(await failing.ingest({ protocolVersion: 1, events: [] }), false);
  assert.deepEqual(failing.sent, [], "not written: the daemon sends it again");
});

test("a snapshot's waiting list is kept for the same agents, at most 10 each", async () => {
  const h = ingestHarness();
  const waiting = (agentId: string, n: number) => ({ agentId, object: "#eng:#7", messageId: `m-${n}`, sinceAt: new Date(Date.parse("2026-11-23T10:00:00.000Z") + n * 1000).toISOString(), holder: "parent", launchId: "worker-w1-a" });
  const entries = [...Array.from({ length: 12 }, (_, n) => waiting("agent-1", n)), waiting("agent-stranger", 1)];
  assert.equal(await h.ingest({ ...snapshot([row("agent-1", "w1")]), waiting: entries }), true);
  const kept = (h.writes[0]!.snapshot as unknown as { waiting: Array<{ agentId: string; messageId: string }> }).waiting;
  assert.equal(kept.length, 10);
  assert.ok(kept.every((entry) => entry.agentId === "agent-1"));
});

// Step 3b: the conversation's line (conversation:worker:state) and the end of a wait (agent:worker:waits:end).
function conversationHarness(options: { joint?: boolean; ownedElsewhere?: boolean; states?: Map<string, unknown>; emitted?: Array<Record<string, unknown>>; written?: Array<Record<string, unknown>>; machineId?: string } = {}) {
  const emitted: Array<Record<string, unknown>> = options.emitted ?? [];
  const written: Array<Record<string, unknown>> = options.written ?? [];
  const resolved: string[] = [];
  const machineId = options.machineId ?? "machine-1";
  const self = {
    conversationWorkerStates: options.states ?? new Map(),
    machineOwnedElsewhere: async () => options.ownedElsewhere === true,
    conversationWorkerTargets: new Map(),
    resolveWorkerConversationTarget: async (agent: { id: string }, object: string) => {
      resolved.push(`${agent.id}/${object}`);
      return { channelId: "ch-1", parentMessageId: null, taskId: "task-7", joint: options.joint === true };
    },
    emitConversationWorkerState: (state: Record<string, unknown>) => { emitted.push(state); },
    writeConversationWorkerState: async (state: Record<string, unknown>) => { written.push(state); },
  };
  const publish = (workers: unknown[], waiting: unknown[] = []) => proto.publishConversationWorkerStates!.call(self, machineId, new Map([["agent-1", { serverId: "server-1" }], ["agent-2", { serverId: "server-1" }]]),
    { protocolVersion: 1, reportedAt: new Date().toISOString(), workers, waiting }, new Date().toISOString()) as Promise<number>;
  const forget = () => proto.forgetConversationWorkerStates!.call(self, machineId) as Promise<void>;
  return { emitted, written, resolved, publish, forget, self };
}

const liveRow = (extra: Record<string, unknown> = {}) => row("agent-1", "w1", { launchId: "worker-w1-a", doing: "tool", tool: "Bash", lastEventAt: new Date().toISOString(), queued: 0, ...extra });

test("conversation state: pushed to its channel room only when it changed; kept for the read every snapshot; none when the Computer is gone; resolved once per launch", async () => {
  const h = conversationHarness();
  assert.equal(await h.publish([liveRow()]), 1);
  assert.deepEqual(h.emitted.map((each) => [each.state, each.channelId, each.taskId, each.worker, each.tool]), [["handling", "ch-1", "task-7", "w1", "Bash"]]);
  assert.equal(await h.publish([liveRow({ lastEventAt: new Date().toISOString() })]), 0, "a heartbeat pushes nothing");
  assert.equal(h.written.length, 2, "but is kept again for the read");
  assert.equal(await h.publish([liveRow({ tool: "Edit" })]), 1);
  assert.deepEqual(h.resolved, ["agent-1/#eng:#7"], "resolved once for the launch");
  await h.forget();
  assert.deepEqual(h.emitted.at(-1)!.state, "none");
  assert.equal(h.written.at(-1)!.state, "none");
});

test("conversation state: the cache is per launch and conversation, so one launch's two conversations each resolve to their own", async () => {
  const h = conversationHarness();
  await h.publish([liveRow(), liveRow({ object: "#eng:#8" })]);
  assert.deepEqual(h.resolved.sort(), ["agent-1/#eng:#7", "agent-1/#eng:#8"]);
  await h.publish([liveRow(), liveRow({ object: "#eng:#8" })]);
  assert.equal(h.resolved.length, 2, "each still cached");
});

test("conversation state: a joint channel's push has no worker, doing or tool", async () => {
  const h = conversationHarness({ joint: true });
  await h.publish([liveRow()]);
  assert.deepEqual(Object.keys(h.emitted[0]!).sort(), ["agentId", "channelId", "quietSinceAt", "sinceAt", "state", "taskId"]);
});

test("waits end: one agent:worker:waits:end per agent, only to a daemon that reads it", async () => {
  const sent: Array<{ machineId: string; msg: Record<string, unknown> }> = [];
  const self = {
    conversationWorkerTargets: new Map(),
    getCachedAgent: async (agentId: string) => ({ id: agentId, machineId: agentId === "agent-old" ? "machine-old" : "machine-1" }),
    readProbeCarrierFact: async (machineId: string) => ({ capabilities: machineId === "machine-1" ? [DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS] : [] }),
    sendBestEffortToMachine: (machineId: string, msg: Record<string, unknown>) => { sent.push({ machineId, msg }); },
    recordEvent: () => {},
  };
  const count = await (proto.endWorkerWaits!.call(self, ["agent-1", "agent-old", "agent-1"], { how: "deleted", messageIds: ["m-1"] }) as Promise<number>);
  assert.equal(count, 1);
  assert.deepEqual(sent, [{ machineId: "machine-1", msg: { type: "agent:worker:waits:end", agentId: "agent-1", how: "deleted", messageIds: ["m-1"] } }]);
});

test("conversation state: two agents' Workers in one conversation each have their own state, on one Computer or two; one ending never pushes none over the other", async () => {
  const other = (extra: Record<string, unknown> = {}) => row("agent-2", "w1", { launchId: "worker-w1-b", doing: "model", lastEventAt: new Date().toISOString(), queued: 0, ...extra });
  const same = conversationHarness();
  assert.equal(await same.publish([liveRow(), other()]), 2);
  assert.deepEqual(same.emitted.map((each) => each.agentId).sort(), ["agent-1", "agent-2"]);
  assert.equal(await same.publish([liveRow(), other({ lastEventAt: new Date().toISOString() })]), 0, "no flip-flop between the two");
  // Two Computers on one replica: X's end pushes none for X's agent only.
  const emitted: Array<Record<string, unknown>> = [];
  const states = new Map();
  const x = conversationHarness({ emitted, states, machineId: "machine-x" });
  const y = conversationHarness({ emitted, states, machineId: "machine-y" });
  await x.publish([liveRow()]);
  await y.publish([other()]);
  await x.forget();
  assert.deepEqual(emitted.at(-1), { ...emitted.at(-1), agentId: "agent-1", state: "none" });
  assert.equal(emitted.filter((each) => each.state === "none").length, 1);
  assert.ok(states.has("machine-y"));
});

test("conversation state: a disconnect noticed late, when another replica holds the Computer now, pushes and keeps nothing", async () => {
  const h = conversationHarness({ ownedElsewhere: true });
  await h.publish([liveRow()]);
  const pushed = h.emitted.length;
  const kept = h.written.length;
  await h.forget();
  assert.deepEqual([h.emitted.length, h.written.length], [pushed, kept]);
  assert.equal((h.self.conversationWorkerStates as Map<string, unknown>).size, 0, "its own map goes all the same");
});

test("waits end: the agent's conversations are resolved again at the next snapshot (its cached targets go)", async () => {
  const targets = new Map<string, unknown>([["agent-1\u0000worker-w1-a\u0000#eng:#7", { target: null, atMs: Date.now() }], ["agent-2\u0000worker-w1-b\u0000#eng:#7", { target: null, atMs: Date.now() }]]);
  const self = {
    conversationWorkerTargets: targets,
    getCachedAgent: async () => null,
    readProbeCarrierFact: async () => null,
    sendBestEffortToMachine: () => {},
    recordEvent: () => {},
  };
  await (proto.endWorkerWaits!.call(self, ["agent-1"], { how: "agent_left", channelIds: ["ch-1"] }) as Promise<number>);
  assert.deepEqual([...targets.keys()], ["agent-2\u0000worker-w1-b\u0000#eng:#7"]);
});

test("#22: a row listing its conversations is kept with them (the read filters them per viewer), and a Worker that holds nothing too; a wrong list is refused", async () => {
  const h = ingestHarness();
  const conversations = [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, { mode: "post", object: "#announcements" }];
  // A Worker that holds no conversation (conversations [], no object): kept, the read shows it to the panel's gate.
  const { object: _object, objectKind: _objectKind, ...holdsNothing } = row("agent-1", "w3", { conversations: [] });
  assert.equal(await h.ingest(snapshot([row("agent-1", "w1", { conversations }), row("agent-1", "w2"), holdsNothing])), true);
  const kept = h.writes[0]!.snapshot.workers as Array<Record<string, unknown>>;
  assert.deepEqual(kept.map((entry) => [entry.worker, entry.object, entry.conversations]), [["w1", "#eng:#7", conversations], ["w2", "#eng:#7", undefined], ["w3", undefined, []]]);
  // A wrong list is a malformed snapshot, as any field that fails the strict parse.
  assert.equal(await h.ingest(snapshot([row("agent-1", "w1", { conversations: [{ mode: "full", object: "#eng:#7" }] })], "2026-11-23T10:06:00.000Z")), false);
});

test("#22: conversation state for each full holding of a Worker (two here), none for a post-only one; each resolved once per launch and object", async () => {
  const h = conversationHarness();
  h.self.resolveWorkerConversationTarget = async (agent: { id: string }, object: string) => {
    h.resolved.push(`${agent.id}/${object}`);
    return { channelId: `ch-${object}`, parentMessageId: null, taskId: `task-${object}`, joint: false };
  };
  const conversations = [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, { mode: "post", object: "#announcements" }];
  assert.equal(await h.publish([liveRow({ conversations })]), 2);
  assert.deepEqual(h.emitted.map((each) => [each.channelId, each.state, each.worker]), [["ch-#eng:#7", "handling", "w1"], ["ch-#eng:5be3e1aa", "handling", "w1"]]);
  await h.publish([liveRow({ conversations, tool: "Edit" })]);
  assert.deepEqual(h.resolved, ["agent-1/#eng:#7", "agent-1/#eng:5be3e1aa"], "each once, not the first one's for both");
  // The second one given back: its conversation goes to none, the first stays.
  await h.publish([liveRow({ conversations: conversations.slice(0, 1), tool: "Edit" })]);
  assert.deepEqual(h.emitted.at(-1), { ...h.emitted.at(-1), channelId: "ch-#eng:5be3e1aa", state: "none" });
  assert.equal(h.written.filter((each) => each.channelId === "ch-#eng:#7" && each.state === "handling").length, 3);
});

test("#22: each snapshot replaces each launch's record of what it holds (the resync source); an unchanged one is not rewritten", async () => {
  const records: Array<[string, string, unknown]> = [];
  const self = {
    workerHoldingsWritten: new Map(),
    writeWorkerHoldingsRecord: async (agentId: string, launchId: string, record: { holdings: unknown }) => { records.push([agentId, launchId, record.holdings]); },
  };
  const record = (rows: unknown[]) => proto.recordWorkerHoldings!.call(self, rows, "2026-11-27T10:00:00.000Z") as Promise<number>;
  const two = [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:#8", objectKind: "task" }];
  const { object: _object, objectKind: _objectKind, ...holdsNothing } = row("agent-1", "w3", { launchId: "worker-w3-c", conversations: [] });
  assert.equal(await record([row("agent-1", "w1", { launchId: "worker-w1-a", conversations: two }), row("agent-1", "w2", { launchId: "worker-w2-b" }), holdsNothing, row("agent-1", "w4")]), 3);
  assert.deepEqual(records, [
    ["agent-1", "worker-w1-a", two],
    // Today's row: its one object.
    ["agent-1", "worker-w2-b", [{ mode: "full", object: "#eng:#7", objectKind: "task" }]],
    ["agent-1", "worker-w3-c", []],
  ]);
  assert.equal(await record([row("agent-1", "w1", { launchId: "worker-w1-a", conversations: two })]), 0, "unchanged: not rewritten");
  // One given back: replaced, not added to.
  assert.equal(await record([row("agent-1", "w1", { launchId: "worker-w1-a", conversations: two.slice(0, 1) })]), 1);
  assert.deepEqual(records.at(-1), ["agent-1", "worker-w1-a", two.slice(0, 1)]);
});

test("#22: a Worker that holds nothing has no conversation state", async () => {
  const h = conversationHarness();
  const { object: _object, objectKind: _objectKind, ...holdsNothing } = liveRow({ conversations: [{ mode: "post", object: "#announcements" }] });
  assert.equal(await h.publish([holdsNothing]), 0);
  assert.deepEqual([h.emitted, h.resolved], [[], []]);
});

test("#22 B.3: end reports in the holdings shape only to a daemon that advertises agent:worker-holdings", async () => {
  const asked: boolean[] = [];
  const startSelf = (capabilities: string[]) => ({
    machineDeclaresCapabilityForStart: async (_machineId: string, capability: string) => capabilities.includes(capability),
    workerV1OnServers: async (ids: string[]) => new Set(ids),
    readUntakenWorkerEndReports: async (_agentId: string, holdings: boolean) => { asked.push(holdings); return []; },
    recordEvent: () => {},
  });
  const reports = (self: unknown) => proto.workerEndReportsForStart!.call(self, "agent-1", "server-1", "machine-1") as Promise<unknown[]>;
  await reports(startSelf([DAEMON_CAPABILITY_WORKER_END_REPORT]));
  await reports(startSelf([DAEMON_CAPABILITY_WORKER_END_REPORT, DAEMON_CAPABILITY_WORKER_HOLDINGS]));
  await reports(startSelf([DAEMON_CAPABILITY_WORKER_HOLDINGS]));
  assert.deepEqual(asked, [false, true], "the third reads no end reports at all");
});
