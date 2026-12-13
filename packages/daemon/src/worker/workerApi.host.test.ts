// Worker v1, through a WorkerHost and the proxy (moved from workerHost.test.ts):
// `raft worker` as each registration (workerApi.ts).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import { WorkerHost } from "./workerHost";
import { asAxSurfaceText, formatWorkerFrame, PARENT_WORKERS_PROMPT_SECTION } from "@botiverse/raft-shared";
import { withParentWorkersSection } from "../agentHost/oarAgentHost";
import { handleWorkerApiRequest } from "./workerApi";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { fixture, human, inTask, inThread, itemsOf, parseName, proxyCall, queuedIds, routedTo, SOURCE, task7, thread, worker } from "../testing/workerHost.fixture";

// ── Phase 2c: raft worker, through the proxy as each registration ──

test("start -> list -> send -> report -> end, through the proxy: the frame, the rows, worker:parent, the items and the note", async () => {
  const f = await fixture();
  try {
    const parent = f.parentLaunch.token;
    const started = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", {
      target: "#general:#7", brief: "HOLD the plan", rule: "task conversations always go out", taskSourceMessageId: SOURCE, taskTitle: "Plan the DB migration",
    });
    assert.deepEqual([started.status, started.json], [200, { worker: "w1", object: "#general:#7", sourceThread: `#general:${SOURCE.slice(0, 8)}`, runtime: "grok", model: null, reasoningEffort: null, sameAsYours: true }]);
    // Its first input: the task frame, then the brief.
    assert.equal(f.workerInputs[0], formatWorkerFrame({ parentHandle: "oar-agent", object: "#general:#7", kind: "task", taskTitle: "Plan the DB migration", brief: "HOLD the plan", sourceThread: `#general:${SOURCE.slice(0, 8)}` }));
    assert.match(f.workerInputs[0]!, /^You are working for @oar-agent on one task conversation: #general:#7 \(task "Plan the DB migration"\)\./);
    // Its standing prompt is the cut-down one, never the parent's.
    assert.match(f.workerLaunches[0]!.ctx.standingPrompt, /^You are a Worker of @oar-agent in Raft/);
    assert.doesNotMatch(f.workerLaunches[0]!.ctx.standingPrompt, /## Workers/);

    // list: its row (by object, by name; nothing for another).
    const listed = await proxyCall(f, parent, "GET", "/internal/agent-api/worker/list");
    const rows = listed.json.workers as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0], forMs: undefined, observed: undefined }, { object: "#general:#7", worker: "w1", doing: "starting", forMs: undefined, rule: "task conversations always go out", waitingFor: null, progress: null, runtime: "grok", model: null, reasoningEffort: null, sameAsYours: true, follows: [], observed: undefined });
    // What the daemon saw (Worker observability): no output in its first turn yet, and the Computer; its steps only for a list filtered to it.
    assert.equal((rows[0]!.observed as { noOutputThisTurn?: boolean }).noOutputThisTurn, true);
    assert.equal(typeof (listed.json.computer as { cores?: unknown }).cores, "number");
    assert.equal((rows[0]!.observed as { steps?: unknown }).steps, undefined);
    assert.equal(((await proxyCall(f, parent, "GET", "/internal/agent-api/worker/list?filter=w1")).json.workers as unknown[]).length, 1);
    assert.equal(((await proxyCall(f, parent, "GET", `/internal/agent-api/worker/list?filter=${encodeURIComponent(`#general:${SOURCE.slice(0, 8)}`)}`)).json.workers as unknown[]).length, 1, "a part of its task");
    assert.deepEqual((await proxyCall(f, parent, "GET", "/internal/agent-api/worker/list?filter=%23general%3A%239")).json.workers, []);

    // The Worker asks a person something in its object: the sent-on-behalf log, and "waiting for @alice".
    const asked = await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "@alice does Saturday 02:00 work?" });
    assert.equal(asked.status, 200);
    const waiting = ((await proxyCall(f, parent, "GET", "/internal/agent-api/worker/list")).json.workers as Array<{ waitingFor: { who: string; since: string } | null }>)[0]!;
    assert.equal(waiting.waitingFor?.who, "@alice");
    const log = readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "worker-sent-on-behalf.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(log.map(({ at: _at, ...line }) => line), [{ worker: "w1", object: "#general:#7", target: "#general:#7", rule: "task conversations always go out", messageId: "sent-1" }]);
    assert.ok(!Number.isNaN(Date.parse(log[0].at)));

    // send: from the parent, to its Worker, as worker:parent (put into its open turn: the scripted runtime steers).
    const sent = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/send", { to: "#general:#7", text: "The password is in the vault." });
    assert.deepEqual([sent.status, sent.json], [200, { worker: "w1", object: "#general:#7", landed: "into_turn" }]);
    const none = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/send", { to: "#general:#9", text: "x" });
    assert.deepEqual([none.status, none.json.error], [404, "No Worker holds #general:#9.\nNext: raft worker list"]);
    // Its turn ends: what the parent sent was in it, as a message from the parent with target worker:parent.
    f.release();
    await until(() => f.workerSteered.length === 1, "the parent's message put into its turn");
    assert.match(f.workerSteered[0]!, /\[target=worker:parent [^\]]*\] @oar-agent[^\n]*: The password is in the vault\./);
    // #30: answered with raft worker report, not a message (never the channel/thread line).
    assert.ok(f.workerSteered[0]!.endsWith("\nAnswer with raft worker report; do not send a message for this."), f.workerSteered[0]);
    assert.equal(f.workerInputs.length, 1, "no turn of its own");

    // report: an item in the parent's inbox; the Worker keeps going.
    const reported = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/report", { kind: "needs_parent", text: "I need the staging DB password." });
    assert.deepEqual([reported.status, reported.json], [200, { parentHandle: "oar-agent" }]);
    assert.deepEqual(f.workers.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "reported needs_parent" }]);
    const item = f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.deepEqual([item.head, item.quote, item.tail], ["w1 (#general:#7) reported needs_parent:", "I need the staging DB password.", "w1 still holds #general:#7. Answer it: raft worker send \"#general:#7\""]);
    assert.equal(f.workers.listWorkers("agent-1").length, 1, "a report never ends it");

    // end --waiting-on: the object is the parent's at once; its token is told it has ended; the process goes when its turn ends.
    const ended = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "waiting_on", who: "alice", text: "Asked @alice whether Saturday 02:00 works." });
    assert.deepEqual([ended.status, ended.json], [200, { object: "#general:#7", parentHandle: "oar-agent", waitingOn: "@alice" }]);
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inTask("after-1"))), null, "the parent's again");
    assert.equal((await proxyCall(f, worker(f), "GET", "/internal/agent-api/history?channel=%23general%3A%237")).json.error, "You have ended: #general:#7 is @oar-agent's again. End your turn now.");
    await until(() => f.ended.length === 1, "its end");
    assert.equal(f.ended[0]!.reason, "waiting_on");
    // What the parent sent is never handed back.
    assert.ok(!queuedIds(f.workers).some((id) => id?.startsWith("worker-parent-")));
    const endItem = f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.deepEqual([endItem.head, endItem.quote, endItem.tail], [
      "w1 (#general:#7) ended: waiting for @alice.",
      "Asked @alice whether Saturday 02:00 works.",
      // Its post was output (a progress report is not).
      "Its last output was less than a minute before it ended (a post in #general:#7).\n#general:#7 is yours again. When @alice answers, it comes to you with this note.",
    ]);
    assert.equal(f.workers.parentInbox.noteFor("agent-1", `#general:${SOURCE.slice(0, 8)}`)?.text, "Asked @alice whether Saturday 02:00 works.", "the note waits on the whole object");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("end --done and --stopped-by: their items (what it held handed back), the telemetry; a refused end ends nothing", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    const call = (body: unknown) => proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", body);
    assert.equal((await call({ how: "done", text: "Plan agreed." })).json.error, "--done needs a \"Worth remembering:\" section (in these English words, whatever language the rest is in), even if it only says \"nothing\".");
    assert.equal((await call({ how: "done", text: "  " })).json.error, "The text is empty. Write on stdin what came of it, or where you stopped.");
    assert.equal((await call({ how: "waiting_on", who: "", text: "x" })).json.error, "--waiting-on needs a name, e.g. --waiting-on @alice.");
    assert.equal(workers.listWorkers("agent-1").length, 1, "still running");
    assert.equal((await call({ how: "done", text: "Plan agreed.\nWorth remembering:\n- Fridays are frozen." })).status, 200);
    // The object is the parent's at once; its process waits for its turn to end (it was told to end it).
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("after-1"))), null);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(!events.some((event) => event.name === "daemon.worker.ended"), "still in its turn");
    f.release();
    await until(() => events.some((event) => event.name === "daemon.worker.ended"), "its end");
    const item = workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.deepEqual([item.head, item.quote, item.tail], [
      "w1 (#general:#7) ended: done.",
      "Plan agreed.\nWorth remembering:\n- Fridays are frozen.",
      "It made no output in its last turn.\n#general:#7 is yours again; 1 message it had not handled comes to you next, as a message.",
    ]);
    assert.deepEqual(workers.parentInbox.rows("agent-1"), []);
    assert.deepEqual(events.find((event) => event.name === "daemon.worker.reported")?.attrs.kind, "done");
    const ended = events.find((event) => event.name === "daemon.worker.ended")!.attrs;
    assert.deepEqual([ended.reason, ended.routed_count, ended.handed_back_count, typeof ended.delegated_ms], ["done", 1, 1, "number"]);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    g.workers.deliverDelegated("agent-1", { ...inTask("l-1"), sender_type: "system", content: "✅ Bob moved #7 \"Plan\" to Done" });
    assert.equal((await proxyCall(g, worker(g), "POST", "/internal/agent-api/worker/end", { how: "stopped_by", who: "@bob", text: "Stopped before posting the plan." })).status, 200);
    g.release();
    await until(() => g.ended.length === 1, "its end");
    assert.equal(g.ended[0]!.reason, "stopped_by");
    const item = g.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.deepEqual([item.head, item.quote], ["w1 (#general:#7) ended: @bob closed the task.", "Stopped before posting the plan."]);
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("--expires-in: the Worker ends when its lifetime runs out, with the 'ran out' item and what it held handed back", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, expiresInMs: 90 * 60_000 });
    assert.equal(f.workers.listWorkers("agent-1").length, 1);
    await f.workers.stopWorker("agent-1", parseName("w1"));
    // A lifetime this test can wait for: its item names it as the parent gave it.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(3), expiresInMs: 150 });
    f.workers.deliverDelegated("agent-1", { ...inThread("o-1", "00000003"), seq: 300 });
    await until(() => f.ended.some((end) => end.reason === "expired"), "the expiry");
    assert.deepEqual(itemsOf(f, "worker:w2"), ["w2 (#general:00000003) ended: its 1m ran out. #general:00000003 is yours again; 1 message it had not handled comes to you next, as a message."]);
    assert.deepEqual(queuedIds(f.workers), ["o-1"]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a person's stop word interrupts the Worker's turn at once; a question with the word in it does not", async () => {
  const f = await fixture();
  const events: string[] = [];
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name) => { events.push(name); } });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    workers.deliverDelegated("agent-1", human("q-1", "stop the build?"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!events.includes("daemon.worker.stop_word_interrupt"));
    assert.equal(f.workerInputs.length, 1, "its turn is still open");
    workers.deliverDelegated("agent-1", human("s-1", "停，先别发"));
    assert.ok(events.includes("daemon.worker.stop_word_interrupt"));
    // The turn ended at the interrupt: the stop is handed over next, for it to end itself.
    await until(() => f.workerInputs.some((input) => input.includes("停，先别发")), "the stop message handed over");
    assert.equal(workers.listWorkers("agent-1").length, 1, "the Worker ends itself (its frame says how)");
  } finally {
    await workers.stopAll();
    f.release();
    await f.cleanup();
  }
});

test("raft worker start retried with the same workerId while the first is still starting: both answer with the one Worker that holds it", async () => {
  // The launch waits: the retry comes while the first start has not resolved yet.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const f = await fixture();
  const workers = new WorkerHost({ ...f.deps, openSession: async (launch) => { await gate; return f.deps.openSession!(launch); } });
  try {
    const body = { target: "#general:#7", brief: "HOLD", taskSourceMessageId: SOURCE, workerId: "retry-2" };
    const first = handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", verb: "start", method: "POST", query: new URLSearchParams(), body });
    await until(() => workers.listWorkers("agent-1").length === 1, "the first start under way");
    const retried = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", verb: "start", method: "POST", query: new URLSearchParams(), body });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal((retried.body as { worker: string }).worker, "w1");
    open();
    const answered = await first;
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.deepEqual(retried.body, answered.body);
    assert.deepEqual(workers.listWorkers("agent-1").map((each) => [each.name, each.object.target]), [["w1", "#general:#7"]]);
    // A different workerId for the object already out: refused as delegated (409).
    const other = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", verb: "start", method: "POST", query: new URLSearchParams(), body: { ...body, brief: "other", workerId: "other" } });
    assert.equal(other.status, 409);
    assert.match(String((other.body as { error: string }).error), /^#general:#7 is already with w1 /);
    // The same workerId for another object: not that Worker's start, so not answered with it.
    const elsewhere = await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", verb: "start", method: "POST", query: new URLSearchParams(), body: { target: "#general:00000002", brief: "HOLD", workerId: "retry-2" } });
    assert.equal(elsewhere.status, 200, JSON.stringify(elsewhere.body));
    assert.equal((elsewhere.body as { worker: string; object: string }).worker, "w2");
  } finally {
    open();
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("raft worker refusals through the proxy: a Worker's parent verbs, a parent's Worker verbs, a channel, nothing to stop; stop's result", async () => {
  const f = await fixture();
  try {
    const parent = f.parentLaunch.token;
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general", brief: "x" })).json.error,
      "#general is a channel. A Worker can hold a thread or a task conversation, not a whole channel or DM.\nNext: hand out one thread in it (raft worker start --target \"#general:<shortid>\"), or answer there yourself.");
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: " " })).json.error,
      "The brief is empty. Give it with --brief-file <file> or on stdin: what to get done, what you already know, what not to touch.");
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/stop", { to: "#general:#7" })).json.error, "No Worker holds #general:#7.\nNext: raft worker list");
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/report", { kind: "needs_parent", text: "x" })).json.error,
      "raft worker report is for a Worker, not for you.\nNext: to tell a Worker something, raft worker send <conversation or worker>.");
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/end", { how: "done", text: "x" })).json.error,
      "raft worker end is for a Worker, not for you.\nNext: to take a conversation back, raft worker stop <conversation or worker>.");
    // Too long: which, and the limit.
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:00000002", brief: "x".repeat(64 * 1024 + 1) })).json.error, "The brief is too long: at most 64 KB. Put the long part in a file, give its path in the brief, and run the command again.");
    assert.equal((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:00000002", brief: "x", rule: "r".repeat(8 * 1024 + 1) })).json.error, "--rule is too long: at most 8 KB. Shorten it and run the command again.");
    // A task without its record: the CLI is asked for it (and reads it only then).
    const needsRecord = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#9", brief: "x" });
    assert.deepEqual([needsRecord.status, needsRecord.json.code], [428, "worker_task_record_needed"]);
    // A retry of the same start (its workerId) after it went through: that Worker again (200), never a second delegation.
    const first = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD", taskSourceMessageId: SOURCE, workerId: "retry-1" });
    const retried = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD", taskSourceMessageId: SOURCE, workerId: "retry-1" });
    assert.deepEqual(first.json, { worker: "w1", object: "#general:#7", sourceThread: `#general:${SOURCE.slice(0, 8)}`, runtime: "grok", model: null, reasoningEffort: null, sameAsYours: true });
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.json, first.json);
    // Another start of it (another id) is the usual refusal.
    assert.match(String((await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "other", taskSourceMessageId: SOURCE, workerId: "other" })).json.error), /^#general:#7 is already with w1 \(since \d\d:\d\dZ, on grok \/ its default model\)\.\nNext:/);
    assert.equal(f.workers.listWorkers("agent-1").length, 1);
    // A Worker's start is refused before anything about its target is asked (a task's record included).
    for (const target of ["#general:00000001", "#general:#9"]) {
      assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/start", { target, brief: "x" })).json.error,
        "raft worker start is not available to a Worker. A Worker cannot hand work to another Worker.\nNext: if this needs more hands, tell @oar-agent: raft worker report --kind needs_parent.");
    }
    assert.equal((await proxyCall(f, worker(f), "GET", "/internal/agent-api/worker/list")).json.error,
      "raft worker list is for @oar-agent, not for a Worker.\nNext: to tell @oar-agent something, raft worker report --kind <kind>; when you are finished, raft worker end.");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/report", { kind: "finished", text: "x" })).json.error,
      "--kind is one of out_of_scope, needs_decision, needs_parent, progress, delivered, heads_up. You gave \"finished\".\nNext: if you are finished, run raft worker end --done.");
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 2290115 });
    const stopped = await proxyCall(f, parent, "POST", "/internal/agent-api/worker/stop", { to: "w1", reason: "I'll answer it" });
    assert.deepEqual(stopped.json, { worker: "w1", object: "#general:#7", handedBack: 1, reads: [{ target: "#general:#7", kind: "task", afterSeq: 2290114 }] });
    assert.deepEqual(itemsOf(f), [], "a stop prints its result, no item");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the parent's ## Workers section is in its standing prompt only with worker_v1 on", async () => {
  const on = await fixture();
  try {
    assert.ok(on.parentLaunch.ctx.standingPrompt.endsWith(`\n\n${PARENT_WORKERS_PROMPT_SECTION}\n`), on.parentLaunch.ctx.standingPrompt.slice(-300));
  } finally {
    await on.cleanup();
  }
  const off = await fixture({ workerV1: false });
  try {
    assert.doesNotMatch(off.parentLaunch.ctx.standingPrompt, /## Workers/);
  } finally {
    await off.cleanup();
  }
  assert.equal(String(withParentWorkersSection(asAxSurfaceText("prompt\n"), { workerV1: true })), `prompt\n\n${PARENT_WORKERS_PROMPT_SECTION}\n`);
  assert.equal(String(withParentWorkersSection(asAxSurfaceText("prompt\n"), {})), "prompt\n");
});

test("a Worker's own end hands back only what was still queued: the message its last turn handled is not; a stop word's aborted turn is", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    // Handed over in a turn that stays open (the one it ends in), then one more still queued.
    f.workers.deliverDelegated("agent-1", { ...inTask("in-turn"), content: "HOLD here", seq: 101 });
    await until(() => f.workerInputs.length === 2, "the turn with it");
    f.workers.deliverDelegated("agent-1", { ...inTask("queued"), seq: 102 });
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "waiting_on", who: "@alice", text: "Asked @alice." })).status, 200);
    assert.deepEqual(queuedIds(f.workers), ["queued"], "the message it ended on counts as handled");
    const item = f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!;
    assert.equal(item.tail, "It made no output in its last turn.\n#general:#7 is yours again; 1 message it had not handled comes to you next, as a message. When @alice answers, it comes to you with this note.");
  } finally {
    f.release();
    await f.cleanup();
  }
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => g.workerInputs.length === 1, "its brief");
    g.workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 101 });
    await until(() => g.workerInputs.length === 2, "the turn with it");
    // A person's stop: the turn is aborted; what it was handed was never handled.
    // The stop's own turn stays open: the Worker ends in it, as its frame says.
    g.workers.deliverDelegated("agent-1", { ...human("stop-1", "stop! HOLD"), seq: 102 });
    await until(() => g.workerInputs.some((input) => input.includes("stop!")), "the stop handed over");
    assert.equal((await proxyCall(g, worker(g), "POST", "/internal/agent-api/worker/end", { how: "stopped_by", who: "@bob", text: "Stopped." })).status, 200);
    assert.deepEqual(queuedIds(g.workers), ["working"], "the aborted turn's message goes back; the stop it ended on does not");
    assert.equal(g.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!.tail, "It made no output in its last turn.\n#general:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("waiting for @x: cleared by that person's message; a ? in a link is no question; a held send is not sent on anyone's behalf", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const waitingFor = () => f.workers.listWorkers("agent-1")[0]!.waitingFor?.who ?? null;
    await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "@alice see https://example.com/plan?v=2 for the plan" });
    assert.equal(waitingFor(), null, "the ? is the link's");
    await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "@alice does Saturday work?" });
    assert.equal(waitingFor(), "@alice");
    f.workers.deliverDelegated("agent-1", { ...inTask("from-bob"), sender_name: "bob", seq: 201 });
    assert.equal(waitingFor(), "@alice", "someone else's message changes nothing");
    // A sender marked as not a live account is not her: that name is no one's handle now (#wg-ax:#113).
    f.workers.deliverDelegated("agent-1", { ...inTask("from-former-alice"), sender_name: "Alice", sender_no_current_handle: true, seq: 202 });
    assert.equal(waitingFor(), "@alice", "a former account of that name did not answer");
    f.workers.deliverDelegated("agent-1", { ...inTask("from-alice"), sender_name: "Alice", seq: 203 });
    assert.equal(waitingFor(), null, "she answered");
    // A person's message handed to the Worker waits under their handle; a marked sender's waits under no one's.
    f.workers.deliverDelegated("agent-1", { ...human("q-live", "which day?"), sender_name: "Alice", seq: 204 });
    f.workers.deliverDelegated("agent-1", { ...human("q-former", "which day?"), sender_name: "Alice", sender_no_current_handle: true, seq: 205 });
    const waits = new Map(f.workers.events.waitingOf("agent-1").map((entry) => [entry.messageId, entry.from]));
    assert.deepEqual([waits.has("q-live"), waits.get("q-live")], [true, "Alice"]);
    assert.deepEqual([waits.has("q-former"), waits.get("q-former")], [true, undefined], "no handle for a former account");
    // A held send (200, nothing posted): no line in the sent-on-behalf log.
    const log = path.join(f.h.dataDir, ".agent-state", "agent-1", "worker-sent-on-behalf.jsonl");
    const lines = () => readFileSync(log, "utf8").trim().split("\n").length;
    assert.equal(lines(), 2);
    f.server.respond.set("/internal/agent-api/v2/send", { ok: true, state: "held", reason: "new messages", messageId: "m-held" });
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/v2/send", { target: "#general:#7", content: "@alice and Sunday?" })).status, 200);
    assert.equal(lines(), 2);
    assert.equal(waitingFor(), null, "a held question asks nobody");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the sent-on-behalf log moves to .1 at 1 MB (one old copy) and keeps a rule's first 200 characters", async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.h.dataDir, ".agent-state", "agent-1");
    const log = path.join(dir, "worker-sent-on-behalf.jsonl");
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${log}.1`, "the oldest\n");
    writeFileSync(log, `${"x".repeat(1024 * 1024)}\n`);
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, rule: "r".repeat(300) });
    await proxyCall(f, worker(f), "POST", "/internal/agent-api/send", { target: "#general:#7", content: "on it" });
    assert.equal(readFileSync(`${log}.1`, "utf8").length, 1024 * 1024 + 1, "the full log is the old copy now (the one before it gone)");
    const line = JSON.parse(readFileSync(log, "utf8").trim());
    assert.equal(line.rule, `${"r".repeat(199)}…`);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker's standing prompt names no conversation, whatever the start (#22 part 7): no stale \"reaches outside\" line after a delegate", async () => {
  const { workerStandingPrompt } = await import("./workerPrompt");
  const prompt = workerStandingPrompt({ parentHandle: "tenny" });
  assert.match(prompt, /\n {2}raft message send --target "<thread>" <<'RAFTMSG'\n {2}text\n {2}RAFTMSG\n/);
  assert.doesNotMatch(prompt, /reaches outside|#eng|#ops/);
  // A detached job outlives it, unseen: told not to (raft proc is refused to a Worker).
  assert.ok(prompt.includes("\n- Don't detach jobs with nohup or setsid. Your end report can't list them, and nothing stops them when you end.\n"));
  // Its ending note (Sage's T22): the rule for none, one and several.
  assert.ok(prompt.includes("- Your ending note: if you have held exactly one conversation, it is posted there for the people there to read, and it wakes no one."), prompt);
  // What today's one-conversation prompt told a task Worker, in its general form.
  assert.ok(prompt.includes("`raft task update \"<task>\" --status <status>` (not who it is assigned to; a Worker cannot amend or delete the task). Marking it done or closed keeps it with you until you give it back (`raft worker end --object \"<task>\" --done`) or end (`raft worker end --done`)."), prompt);
  assert.ok(prompt.includes("\n- `raft worker report --kind progress|delivered|heads_up|needs_decision|needs_parent|out_of_scope` with the text on stdin: progress is one short line that wakes no one and replaces your last; delivered and heads_up wake @tenny and expect no answer: delivered is something ready to take now, heads_up is something that affects more than your work; the others wake @tenny. `raft worker end --done` (what came of it, then a \"Worth remembering:\" section), `--waiting-on @<name>` or `--stopped-by @<name>`, with the text on stdin. `raft worker end --object \"<conversation>\" --done` gives back one conversation and keeps the rest. Report only what you did: if a step was blocked or skipped, say so.\n"), prompt);
  // As WorkerHost launches it: the same for a start with a conversation and one without.
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    assert.equal(f.workerLaunches[0]!.ctx.standingPrompt, workerStandingPrompt({ parentHandle: "oar-agent" }));
    // #30: one source, word for word for every runtime: a native carrier gets it as it is; a runtime without one
    // gets the same bytes ahead of its first input (the report/end usage line included, so it outlives the brief).
    const { prependOarFirstInputStandingPrompt } = await import("../agentHost/oarLaunch");
    const standing = workerStandingPrompt({ parentHandle: "oar-agent" });
    const usage = "`raft worker report --kind progress|delivered|heads_up|needs_decision|needs_parent|out_of_scope` with the text on stdin: progress is one short line that wakes no one and replaces your last; delivered and heads_up wake @oar-agent and expect no answer: delivered is something ready to take now, heads_up is something that affects more than your work; the others wake @oar-agent.";
    assert.ok(standing.includes(usage));
    assert.equal(prependOarFirstInputStandingPrompt({ options: { cwd: "/w" } }, standing, "BRIEF"), "BRIEF", "a native carrier: the first input is the brief alone");
    const carried = prependOarFirstInputStandingPrompt({ standingPromptInFirstInput: true, options: { cwd: "/w" } }, standing, "BRIEF");
    assert.ok(carried.startsWith(standing) && carried.endsWith("BRIEF"), carried);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a stop word's interrupted messages are settled once the next turn ends normally: a later --done does not hand them back", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    f.workers.deliverDelegated("agent-1", { ...inTask("working"), content: "HOLD here", seq: 101 });
    await until(() => f.workerInputs.length === 2, "the turn with it");
    // A stop interrupts that turn; the next turn (handed the stop, and the Worker reads on) ends normally.
    f.workers.deliverDelegated("agent-1", { ...human("stop-1", "stop!"), seq: 102 });
    await until(() => f.workerInputs.some((input) => input.includes("stop!")), "the stop handed over");
    // That turn ("stop!": the scripted runtime answers and ends it) ends normally.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The aborted turn is OAR's `aborted`, not `failed`: the interrupt ends nothing.
    assert.deepEqual(f.ended, [], "an interrupted turn does not end the Worker (turn_failed)");
    assert.equal(f.workers.listWorkers("agent-1").length, 1);
    // It goes on (the person changed their mind): a later turn, in which it ends done.
    f.workers.deliverDelegated("agent-1", { ...inTask("later"), content: "go on, HOLD", seq: 103 });
    await until(() => f.workerInputs.some((input) => input.includes("go on, HOLD")), "the later turn");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\nWorth remembering:\n- nothing" })).status, 200);
    assert.deepEqual(queuedIds(f.workers), [], "handled: nothing goes back");
    assert.equal(f.workers.parentInbox.read("agent-1", "worker:w1")!.items[0]!.tail, "It made no output in its last turn.\n#general:#7 is yours again.");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("end --waiting-on its own parent is refused by the daemon (any case), and ends nothing", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    for (const who of ["@oar-agent", "OAR-Agent", "@Oar-Agent"]) {
      const refused = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "waiting_on", who, text: "Asked my parent." });
      assert.deepEqual([refused.status, refused.json.error], [400,
        "--waiting-on is for someone you asked in #general:#7, not @oar-agent: @oar-agent's answer comes to you as a message.\n"
        + "Next: finish your turn without raft worker end; if you have not asked @oar-agent yet, raft worker report --kind needs_parent first."], who);
    }
    assert.equal(f.workers.listWorkers("agent-1").length, 1, "still running");
    assert.deepEqual(f.workers.parentInbox.rows("agent-1"), []);
    // Someone else is waited on as before.
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "waiting_on", who: "@alice", text: "Asked @alice." })).status, 200);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a task Worker's frame names its source thread, with its read and send commands, and that Stamp records its conversation (moved from the standing prompt, #22 part 7)", async () => {
  const task = formatWorkerFrame({ parentHandle: "tenny", object: "#eng:#7", kind: "task", brief: "go", sourceThread: "#eng:9f8e7d6c" });
  assert.ok(task.includes('\nThe thread the task was created from, #eng:9f8e7d6c, is where it was asked: you may read and post there too (raft message read --target "#eng:9f8e7d6c", raft message send --target "#eng:9f8e7d6c"). Its new messages go to @tenny, not to you: read it before you post your result there, so you see what was added meanwhile.\n'), task);
  assert.ok(task.includes("\nIf you open a pull request with Stamp, its notices (CI, reviews, merge) come to you, not to @tenny, until you end.\n"), task);
  assert.doesNotMatch(formatWorkerFrame({ parentHandle: "tenny", object: "#eng:#7", kind: "task", brief: "go", sourceThread: null }), /created from/);
  assert.doesNotMatch(formatWorkerFrame({ parentHandle: "tenny", object: "#ops:5be3e1aa", kind: "thread", brief: "go" }), /created from/);
  // As WorkerHost passes it: the delegation's own source thread.
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workerInputs.length >= 1, "its frame");
    assert.ok(f.workerInputs[0]!.includes(`The thread the task was created from, #general:${SOURCE.slice(0, 8)}, is where it was asked`), f.workerInputs[0]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

// #37: `raft worker send --all / --to`, one message to several Workers (POST /worker/broadcast).
test("broadcast through the proxy: each Worker gets it once, as worker:parent under Raft's notice, told no reply is needed; a Worker is refused it", async () => {
  const f = await fixture();
  try {
    const parent = f.parentLaunch.token;
    await proxyCall(f, parent, "POST", "/internal/agent-api/worker/start", { target: "#general:#7", brief: "HOLD", taskSourceMessageId: SOURCE, taskTitle: "Plan" });
    const call = (body: unknown, token = parent) => proxyCall(f, token, "POST", "/internal/agent-api/worker/broadcast", body);
    // Named twice (its name and its conversation): one row, one delivery; one not of the caller's: a row, not sent.
    const sent = await call({ to: ["w1", "#general:#7", "w9"], text: "The API moved to v2." });
    assert.deepEqual([sent.status, sent.json], [200, { results: [{ to: "w1", worker: "w1", object: "#general:#7", landed: "into_turn" }, { to: "w9", refused: "no_worker" }] }]);
    f.release();
    await until(() => f.workerSteered.length === 1, "put into its (starting) turn");
    const input = f.workerSteered[0]!;
    assert.equal(input.split("[Raft notice: @oar-agent sent the message below to 1 Worker at once, you among them.]\n[target=worker:parent ").length, 2, input);
    assert.ok(input.endsWith("\nNo reply is needed: this went to several Workers. Take what it says into account and carry on. Use raft worker report only if it asks you for something, or if it means you cannot go on."), input);
    // Refusals: both ways, too many, nothing to say; a Worker cannot.
    assert.deepEqual([(await call({ all: true, to: ["w1"], text: "x" })).json.error, (await call({ text: "x" })).json.error], ["Name the Workers one way: a conversation or Worker, --to, or --all.", "Name the Workers one way: a conversation or Worker, --to, or --all."]);
    assert.equal((await call({ to: Array.from({ length: 51 }, (_, i) => `w${i + 1}`), text: "x" })).json.error, "--to names at most 50 Workers. Use --all, or split the list.");
    assert.equal((await call({ all: true, text: " " })).json.error, "The message is empty. Write it on stdin.");
    assert.equal((await call({ all: true, text: "x" }, worker(f))).json.error,
      "raft worker send is for @oar-agent, not for a Worker.\nNext: to tell @oar-agent something, raft worker report --kind <kind>; when you are finished, raft worker end.");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("broadcast: --all reaches every live Worker, starting ones too, in order of start; one ending is not sent; the parent's one event; none: refused", async () => {
  const traces: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const sends: Array<{ name: string; broadcast?: number }> = [];
  const infos = [
    { name: "w1", state: "running", holdings: [{ mode: "full", object: { target: "#eng:#7" } }] },
    { name: "w2", state: "starting", holdings: [] },
    { name: "w3", state: "running", holdings: [] },
  ];
  const host = {
    listWorkers: () => infos,
    findWorker: (_agent: string, what: string) => infos.find((info) => info.name === what) ?? null,
    sendFromParent: async (_agent: string, name: string, _text: string, options: { broadcast?: number }) => {
      sends.push({ name, broadcast: options.broadcast });
      return name === "w3" ? null : name === "w2" ? "after_turn" : "now";
    },
    traceParentBroadcast: (_agent: string, attrs: Record<string, unknown>) => traces.push({ name: "daemon.worker.parent_broadcast", attrs }),
  } as unknown as Parameters<typeof handleWorkerApiRequest>[0];
  const request = (body: Record<string, unknown>) => ({ owner: "agent-1", agentId: "agent-1", method: "POST", verb: "broadcast", query: new URLSearchParams(), body });
  const answer = await handleWorkerApiRequest(host, request({ all: true, text: "hello" }));
  assert.deepEqual(answer, { status: 200, body: { results: [
    { to: "w1", worker: "w1", object: "#eng:#7", landed: "now" },
    { to: "w2", worker: "w2", landed: "after_turn" },
    { to: "w3", worker: "w3", refused: "ending" },
  ] } });
  assert.deepEqual(sends, [{ name: "w1", broadcast: 3 }, { name: "w2", broadcast: 3 }, { name: "w3", broadcast: 3 }]);
  assert.deepEqual(traces, [{ name: "daemon.worker.parent_broadcast", attrs: { all: true, recipients_count: 3, sent_count: 2, refused_count: 1, bytes: 5 } }]);
  infos.length = 0;
  assert.deepEqual(await handleWorkerApiRequest(host, request({ all: true, text: "hello" })), { status: 404, body: { error: "No Workers. Nothing was sent.", code: "worker_scope_refused" } });
});
