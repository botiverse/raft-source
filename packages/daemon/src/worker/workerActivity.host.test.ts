// Worker v1, through a WorkerHost (moved from workerHost.test.ts): a Worker's
// timeline and activity (workerActivity.ts, workerEventLog.ts): turns, tokens, quiet.
import assert from "node:assert/strict";
import { until } from "../testing/oarAgentHostHarness";
import { SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1, WORKER_NO_OUTPUT_AFTER_DEFAULT_MS, workersSnapshotRowSchema } from "@botiverse/raft-shared";
import { WorkerHost } from "./workerHost";
import { WorkerObservedHub, type WorkerObserved } from "./workerObserved";
import { eventsHost, fixture, human, parseName, proxyCall, task7 } from "../testing/workerHost.fixture";

// ── Phase 1b: delegations and routing ──

test("a Worker's end records what it spent: its runtime, model and token totals, the session's when reported, else its root path's (per-Worker usage)", async () => {
 for (const withTotal of [false, true]) {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({
    ...f.deps,
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      const events = session.events.bind(session);
      // The runtime reports its session's running totals after a turn (OAR's cumulative `usage.tokens`).
      return new Proxy(session, { get: (target, key) => (key === "events" ? (observer: (event: never) => void, options: never) => events((event) => {
        observer(event as never);
        if ((event as { kind: string }).kind === "turn_ended") observer({ ...(event as object), kind: "usage", usage: withTotal ? { tokens: { input: 1200, output: 300, cacheRead: 800 }, total: { input: 5000, output: 900, cacheWrite: 100 } } : { tokens: { input: 1200, output: 300, cacheRead: 800 } } } as never);
      }, options) : Reflect.get(target, key, target)) });
    },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await workers.stopWorker("agent-1", parseName("w1"));
    const ended = events.find((event) => event.name === "daemon.worker.ended")!.attrs;
    assert.deepEqual([ended.runtime, ended.tokens_scope, ended.tokens_input, ended.tokens_output, ended.tokens_cache_read, ended.tokens_cache_write],
      withTotal ? ["grok", "session", 5000, 900, undefined, 100] : ["grok", "root", 1200, 300, 800, undefined]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
 }
});

/** `expected` appear in `actual` in this order (other events may come between). */
function assertInOrder(actual: readonly string[], expected: readonly string[]): void {
  let at = 0;
  for (const kind of actual) if (kind === expected[at]) at += 1;
  assert.equal(at, expected.length, `expected ${expected.join(" → ")} in order, got ${actual.join(" → ")}`);
}

// ── Worker observability: the timeline (docs/contracts/worker-events.md) ──

test("timeline: handed out → delivered → turn → reported → handed to the parent → answered by the parent → ended, one launch, seq 1, 2, 3…", async () => {
  const f = await fixture();
  const { workers, sent, kinds, of } = eventsHost(f, { humanAnswerWaitMs: 150 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, rule: "tasks\ngo out" });
    const key = workers.listWorkers("agent-1")[0]!.key;
    await until(() => of("turn_started").length === 1, "its first turn");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news on this?"), seq: 501 });
    workers.report(key, "progress", "Reading\nthe plan");
    // Taken: it waits, the Worker holds it.
    assert.deepEqual(workers.snapshotWaiting().map((entry) => [entry.messageId, entry.holder, entry.object]), [["p-1", "w1", "#general:#7"]]);
    const row = workers.snapshotRows(false, true)[0]!;
    assert.equal(row.oldestWaitingAt !== undefined && row.doing === "model" && row.turnStartedAt !== undefined, true, JSON.stringify(row));
    await until(() => of("handed_to_parent").length === 1, "handed back after the wait");
    assert.deepEqual(workers.snapshotWaiting().map((entry) => entry.holder), ["parent"], "still waiting, the parent's now");
    // The parent answers in the conversation through its proxy: settled, on the Worker's timeline.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "Checking now." })).status, 200);
    await until(() => of("human_settled").length === 1, "answered");
    assert.deepEqual(workers.snapshotWaiting(), []);
    f.release();
    await until(() => of("turn_ended").length >= 1, "its turn ended");
    workers.endFromWorker(key, { how: "done", text: "PR opened.\nWaiting on @Warden." });
    await until(() => of("ended").length === 1, "its end");

    assertInOrder(kinds(), ["handed_out", "turn_started", "delivered", "reported", "human_waiting", "handed_to_parent", "human_settled", "turn_ended", "ended"]);
    const launchId = sent[0]!.launchId;
    assert.ok(sent.every((event) => event.launchId === launchId && event.worker === "w1" && event.agentId === "agent-1"));
    assert.deepEqual(sent.map((event) => event.seq), sent.map((_, index) => index + 1), "no gaps, in order");
    assert.deepEqual(of("handed_out")[0]!.data, { object: "#general:#7", objectKind: "task", runtime: "grok", rule: "tasks go out" });
    assert.deepEqual(of("turn_started")[0]!.data, { turn: 1, inputs: [] }, "the brief is no Server message");
    assert.deepEqual(of("delivered")[0]!.data, { messageId: "p-1", sender: "human", via: "steered" });
    assert.deepEqual(of("reported")[0]!.data, { reportKind: "progress", text: "Reading the plan" });
    assert.equal(of("human_waiting")[0]!.data.messageId, "p-1");
    assert.deepEqual([of("handed_to_parent")[0]!.data.messageId, of("handed_to_parent")[0]!.data.reason], ["p-1", "overdue"]);
    // Timers may fire a little early: a margin, not the exact wait.
    assert.ok(of("handed_to_parent")[0]!.data.waitedMs >= 100);
    assert.deepEqual([of("human_settled")[0]!.data.by, of("human_settled")[0]!.data.how], ["parent", "replied"]);
    const turn = of("turn_ended")[0]!.data;
    assert.deepEqual([turn.turn, turn.outcome], [1, "completed"]);
    const ended = of("ended")[0]!.data;
    assert.deepEqual([ended.reason, ended.note, ended.handedBack], ["done", "PR opened.\nWaiting on @Warden.", 0]);
    assert.ok(ended.durationMs > 0);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("timeline: the Worker's own reply or reaction settles a waiting message by the Worker; a Stop names who stopped it and what went back", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => of("turn_started").length === 1, "its first turn");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    workers.deliverDelegated("agent-1", { ...human("p-2", "And this?"), seq: 502 });
    workers.deliverDelegated("agent-1", { ...human("p-3", "Hello?"), seq: 503 });
    await until(() => of("delivered").length === 3, "all three taken");
    assert.equal((await proxyCall(f, f.workerLaunches[0]!.token, "POST", "/internal/agent-api/messages/p-2/reactions", { emoji: "👍" })).status, 200);
    await until(() => of("human_settled").length === 1, "the reaction settles p-2");
    assert.deepEqual([of("human_settled")[0]!.data.messageId, of("human_settled")[0]!.data.by, of("human_settled")[0]!.data.how], ["p-2", "worker", "reacted"]);
    assert.equal((await proxyCall(f, f.workerLaunches[0]!.token, "POST", "/internal/agent-api/send", { target: "#general:#7", content: "On it." })).status, 200);
    await until(() => of("human_settled").length === 3, "its reply settles the rest");
    assert.deepEqual(of("human_settled").slice(1).map((event) => [event.data.messageId, event.data.by, event.data.how]), [["p-1", "worker", "replied"], ["p-3", "worker", "replied"]]);
    // A new one, then a person's Stop: it goes back with the end (handed_to_parent `ended`) and keeps waiting.
    workers.deliverDelegated("agent-1", { ...human("p-4", "Still there?"), seq: 504 });
    assert.equal(await workers.stopByPerson("agent-1", "w1", "alice"), "stopped");
    await until(() => of("ended").length === 1, "its end");
    assert.deepEqual([of("handed_to_parent")[0]!.data.messageId, of("handed_to_parent")[0]!.data.reason], ["p-4", "ended"]);
    const ended = of("ended")[0]!.data;
    // What its open turn had (p-1..p-3, never settled by a turn's end) goes back too, as the hand-back counts it.
    assert.deepEqual([ended.reason, ended.stoppedBy, ended.handedBack], ["stopped_by_person", "alice", 4]);
    assert.deepEqual(workers.snapshotWaiting().map((entry) => [entry.messageId, entry.holder]), [["p-4", "parent"]]);
    // The parent's reaction on it, after the Worker is gone, still lands on that Worker's timeline.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/messages/p-4/reactions", { emoji: "👀" })).status, 200);
    await until(() => of("human_settled").length === 4, "the parent's reaction settles p-4");
    const last = of("human_settled")[3]!;
    assert.deepEqual([last.data.messageId, last.data.by, last.data.how, last.launchId], ["p-4", "parent", "reacted", of("ended")[0]!.launchId]);
    assert.ok(last.seq > of("ended")[0]!.seq, "the same timeline, after its end");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("quiet: a running turn with no runtime event past the limit is quiet (its row says model); the next event is active", async () => {
  const f = await fixture();
  const { workers, of, traces } = eventsHost(f, { quietAfterMs: 150 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => of("quiet").length === 1, "quiet");
    assert.equal(of("quiet")[0]!.data.doing, "model");
    assert.ok(traces.some((trace) => trace.name === "daemon.worker.quiet"));
    const row = workers.snapshotRows(false, true)[0]!;
    assert.equal(row.doing, "model");
    assert.ok(row.lastEventAt && Date.parse(row.lastEventAt) <= Date.parse(of("quiet")[0]!.at));
    f.release();
    await until(() => of("active").length === 1, "active again");
    assert.equal(of("active")[0]!.data.quietSinceAt, of("quiet")[0]!.data.quietSinceAt);
    await until(() => of("turn_ended").length === 1, "its turn ended");
    assert.equal(workers.snapshotRows(false, true)[0]!.doing, "idle");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the snapshot's observability fields go only when asked for (a server that reads them); its own fields are unchanged", async () => {
  const f = await fixture();
  const { workers } = eventsHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const plain = workers.snapshotRows(false)[0]!;
    for (const field of ["launchId", "turnStartedAt", "lastEventAt", "doing", "tool", "queued", "oldestWaitingAt"]) assert.ok(!(field in plain), field);
    const observed = workers.snapshotRows(false, true)[0]!;
    assert.match(observed.launchId!, /^worker-w1-/);
    assert.equal(observed.queued, 0);
    const { launchId: _l, turnStartedAt: _t, lastEventAt: _e, doing: _d, queued: _q, ...rest } = observed;
    assert.deepEqual(rest, plain);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

/** A hub that hands the test each Worker's observer, on a 4-core Computer at load 7.8. */
function observingHub(platform: NodeJS.Platform = "linux") {
  const opened: WorkerObserved[] = [];
  const hub = new (class extends WorkerObservedHub {
    override open(...args: Parameters<WorkerObservedHub["open"]>): WorkerObserved {
      const observed = super.open(...args);
      opened.push(observed);
      return observed;
    }
  })({ platform, cores: () => 4, loadavg: () => 7.84 });
  return { hub, opened };
}

test("what the daemon saw goes only to a server with machine:worker-observed-v1: last output, CPU and memory, steps by name only; an older server gets the old row", async () => {
  const f = await fixture();
  const { hub, opened } = observingHub();
  const { workers } = eventsHost(f, { observedHub: hub });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.snapshotRows(false, true)[0]?.doing === "model", "its turn");
    const observed = opened[0]!;
    observed.noteToolCall("Edit", { file_path: "/somewhere/src/bench.ts" }, "c-1");
    observed.noteToolCall("Bash", { command: "npm test -- --grep secret" }, "c-2");
    observed.noteToolCall("Bash ls", {}, "c-3");
    observed.noteOutput("message", "#general:#7");
    observed.usage = { cpuPct: 95.4, rssBytes: 1_400_000_000 };
    const reads = [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1];
    const row = workers.snapshotRows(false, true, reads)[0]!;
    assert.ok(workersSnapshotRowSchema.safeParse(row).success);
    assert.equal(row.outputKind, "message");
    assert.ok(row.lastOutputAt && Math.abs(Date.parse(row.lastOutputAt) - Date.now()) < 5_000, row.lastOutputAt);
    assert.deepEqual([row.cpuPct, row.rssBytes], [95, 1_400_000_000]);
    // Newest first, names only: no path, no command, and a name that is not one is left out.
    assert.deepEqual(row.steps!.map((step) => step.tool), ["Bash", "Edit"]);
    assert.ok(row.steps!.every((step) => Object.keys(step).sort().join() === "at,tool"), JSON.stringify(row.steps));
    assert.ok(!JSON.stringify(row).includes("bench") && !JSON.stringify(row).includes("npm"), JSON.stringify(row));
    assert.ok(!("noOutputForMs" in row), "the daemon sends no duration");
    assert.equal(row.noOutputAfterMs, WORKER_NO_OUTPUT_AFTER_DEFAULT_MS, "its notice's threshold: the default when not given");
    assert.deepEqual(workers.snapshotComputer(), { cores: 4, load1: 7.8 });

    // Privacy mode: no steps (as no `tool`); the times and the usage stay.
    const quiet = workers.snapshotRows(true, true, reads)[0]!;
    assert.equal(quiet.steps, undefined);
    assert.equal(quiet.outputKind, "message");

    // An older server (events, not observed), or one not known yet: the row as before, field for field.
    const older = workers.snapshotRows(false, true, [SERVER_CAPABILITY_WORKER_EVENTS_V1])[0]!;
    for (const field of ["lastOutputAt", "outputKind", "cpuPct", "rssBytes", "steps", "noOutputAfterMs"]) {
      assert.ok(!(field in older), field);
      assert.ok(!(field in workers.snapshotRows(false, true, null)[0]!), `${field}, unknown server`);
    }
    const { lastOutputAt: _a, outputKind: _k, cpuPct: _c, rssBytes: _r, steps: _s, noOutputAfterMs: _n, ...rest } = row;
    assert.deepEqual(rest, older);
    // Without the events capability nothing observed goes at all, even with this one.
    assert.ok(!("outputKind" in workers.snapshotRows(false, false, reads)[0]!));
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("CPU and memory go only while a turn runs (a sample from a finished turn is not now's); nothing observed is sent as none", async () => {
  const f = await fixture();
  const { hub, opened } = observingHub("win32");
  const { workers } = eventsHost(f, { observedHub: hub });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7, noOutputAfterMs: 0 });
    await until(() => workers.snapshotRows(false, true)[0]?.doing === "idle", "its turn ended");
    opened[0]!.usage = { cpuPct: 50, rssBytes: 1_000 };
    const row = workers.snapshotRows(false, true, [SERVER_CAPABILITY_WORKER_EVENTS_V1, SERVER_CAPABILITY_WORKER_OBSERVED_V1])[0]!;
    for (const field of ["cpuPct", "rssBytes", "lastOutputAt", "outputKind"]) assert.ok(!(field in row), field);
    assert.equal(row.noOutputAfterMs, 0, "`--no-output-after off` goes as 0; a setting, not an observation: sent between turns too");
    assert.deepEqual(workers.snapshotComputer(), { cores: 4 }, "no load on Windows");
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a daemon restart: the timeline's unacked events and the waiting list come back; what a Worker held is the parent's, on its timeline", async () => {
  const f = await fixture();
  const first = new WorkerHost({ ...f.deps, eventLog: { writeDelayMs: 0 } });
  await first.leftoversHandled;
  let launchId = "";
  try {
    await first.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    first.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    launchId = first.events.queued("agent-1")[0]!.launchId;
  } finally {
    f.release();
    await first.stopAll();
  }
  try {
    const second = new WorkerHost({ ...f.deps });
    await second.leftoversHandled;
    const all = second.events.queued("agent-1");
    // The next start's end item goes too, as end_report, 16 seqs past the launch's (end-report commit).
    const report = all.filter((event) => event.kind === "end_report");
    const queued = all.filter((event) => event.kind !== "end_report");
    assert.deepEqual(report.map((event) => event.seq), [queued.at(-1)!.seq + 1 + 16]);
    assert.deepEqual(queued.slice(0, 2).map((event) => event.kind), ["handed_out", "turn_started"]);
    assert.ok(queued.some((event) => event.kind === "ended" && event.data.reason === "daemon_shutdown"), "its end on disk");
    const handed = queued.at(-1)!;
    assert.deepEqual([handed.kind, handed.launchId, handed.data.messageId, handed.data.reason], ["handed_to_parent", launchId, "p-1", "ended"]);
    assert.deepEqual(queued.map((event) => event.seq), queued.map((_, index) => index + 1), "seq goes on");
    assert.deepEqual(second.snapshotWaiting().map((entry) => [entry.messageId, entry.holder]), [["p-1", "parent"]]);
    await second.stopAll();
  } finally {
    await f.cleanup();
  }
});

test("the parent's reaction to a message its Worker still holds settles it for good: no hand-back after it, no handed_to_parent after human_settled", async () => {
  const f = await fixture();
  const { workers, kinds, of } = eventsHost(f, { humanAnswerWaitMs: 300 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => of("turn_started").length === 1, "its first turn");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/messages/p-1/reactions", { emoji: "👀" })).status, 200);
    await until(() => of("human_settled").length === 1, "settled by the parent");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!kinds().includes("handed_to_parent"), kinds().join(" → "));
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), [], "nothing handed back");
    // Its end does not hand it back as unanswered (it may still go back as unfinished: the turn that had it never ended).
    await workers.stopWorker("agent-1", parseName("w1"));
    assert.ok(!workers.parentInbox.pendingHandBack("agent-1").some((entry) => entry.message.message_id === "p-1" && entry.message.worker_unanswered));
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a task conversation answered by its thread name (#general:7a5c0000) settles like one by its task ref (#general:#7)", async () => {
  const f = await fixture();
  const { workers, of, traces } = eventsHost(f, { humanAnswerWaitMs: 60_000 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => of("turn_started").length === 1, "its first turn");
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    assert.deepEqual(workers.snapshotWaiting().map((entry) => entry.messageId), ["p-1"]);
    // While w1 holds it, the parent may not post there by either name without its one reply.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:7a5c0000", content: "Looking." })).status, 403);
    // With its one reply (as after a hand-back), a post by the thread name settles the wait.
    (workers as unknown as { allowParentReply(parentAgentId: string, object: string): void }).allowParentReply("agent-1", "#general:#7");
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target: "#general:7a5c0000", content: "Looking." })).status, 200);
    await until(() => of("human_settled").length === 1, "settled through the thread name");
    assert.deepEqual([of("human_settled")[0]!.data.messageId, of("human_settled")[0]!.data.by], ["p-1", "parent"]);
    // The Worker's own post by the thread name counts as a post in its object too.
    workers.deliverDelegated("agent-1", { ...human("p-2", "And now?"), seq: 502 });
    // Handed to it first: a post settles only what it was handed.
    await until(() => traces.filter((trace) => trace.name === "daemon.worker.input_steered").length >= 2, "p-2 in its turn");
    workers.noteWorkerSent(workers.listWorkers("agent-1")[0]!.key, { target: "#general:7a5c0000", messageId: "sent-2", content: "Done." });
    await until(() => of("human_settled").length === 2, "settled by the Worker's post");
    assert.deepEqual([of("human_settled")[1]!.data.messageId, of("human_settled")[1]!.data.by], ["p-2", "worker"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

// ── Archer / Tenny review (S1, S2, N3, N4) ──

test("timeline: an end --waiting-on @x names x on its ended event", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "on it", object: task7 });
    await until(() => of("turn_ended").length >= 1, "its first turn ended");
    workers.endFromWorker(workers.listWorkers("agent-1")[0]!.key, { how: "waiting_on", who: "@alice", text: "Asked about the window." });
    await until(() => of("ended").length === 1, "its end");
    assert.deepEqual([of("ended")[0]!.data.reason, of("ended")[0]!.data.waitingOn, of("ended")[0]!.data.note], ["waiting_on", "alice", "Asked about the window."]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("the snapshot's waiting list names each message's sender (a person's handle)", async () => {
  const f = await fixture();
  const { workers } = eventsHost(f, { humanAnswerWaitMs: 60_000 });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    workers.deliverDelegated("agent-1", { ...human("p-1", "Any news?"), seq: 501 });
    workers.deliverDelegated("agent-1", { ...human("p-2", "Hello?"), sender_name: "not a handle!", seq: 502 });
    assert.deepEqual(workers.snapshotWaiting().map((entry) => [entry.messageId, entry.from]), [["p-1", "bob"], ["p-2", undefined]]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
