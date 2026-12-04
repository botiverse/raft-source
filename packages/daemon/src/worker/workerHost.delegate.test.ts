// #22 part 6: the daemon's verbs. `raft worker delegate` / `undelegate`
// through the parent's proxy, a Worker's `raft worker end --object`, a start
// with no conversation, and the snapshot's rows by what the server reads
// (docs/contracts/worker-holdings.md). The server's capability is given to
// each host here (core.ts reads it from `machine:context`).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { SERVER_CAPABILITY_WORKER_HOLDINGS_V1, type AgentMessage } from "@botiverse/raft-shared";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import { WorkerHost, type WorkerHostDeps } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { workerStateDir } from "./workerIdentity";
import { endItemOf, fixture, type Fixture, inSource, inTask, inThread, parseName, proxyCall, queuedIds, routedTo, SOURCE, tableOf, task7 } from "../testing/workerHost.fixture";

const THREAD_B = "#general:bbbb0001";
const inB = (id: string, extra: Partial<AgentMessage> = {}) => ({ ...inThread(id, "bbbb0001"), ...extra });

/** A Worker host whose server reads holdings (or not, `capable: false`), scoping the proxy; its events and Focus calls recorded. */
function hostOf(f: Fixture, { capable = true, extra = {} }: { capable?: boolean | (() => readonly string[] | null); extra?: Partial<WorkerHostDeps> } = {}) {
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const focus: string[] = [];
  const workers = new WorkerHost({
    ...f.deps,
    serverCapabilities: typeof capable === "function" ? capable : () => (capable ? [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] : []),
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
    onDelegated: (_agent, worker, object) => { focus.push(`focus ${worker} ${object}`); },
    onDelegationEnded: (_agent, worker, target) => { focus.push(`release ${worker} ${target ?? "*"}`); },
    ...extra,
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  return { workers, events, focus };
}

const delegate = (f: Fixture, body: Record<string, unknown>) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/delegate", body);
const undelegate = (f: Fixture, body: Record<string, unknown>) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/undelegate", body);
/** Everything the Worker's session was handed (its inputs, and what went into its turn), once the turn ends. */
const handed = (f: Fixture) => [...f.workerInputs, ...f.workerSteered].join("\n");

async function running(workers: WorkerHost, request: Parameters<WorkerHost["startWorker"]>[0]): Promise<void> {
  await workers.startWorker(request);
  await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
}

test("delegate: a thread to a running Worker routes to it at once, with its Focus, its event and the Worker's notice (the note too); a retry is `already`", async () => {
  const f = await fixture();
  const { workers, events, focus } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-0"))), null, "the parent's before");
    const answer = await delegate(f, { worker: "w1", targets: [THREAD_B], note: "Answer Richard's question about the release." });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { worker: "w1", results: [{ target: THREAD_B, outcome: "delegated", object: THREAD_B, mode: "full" }], objects: ["#general:#7", THREAD_B] });
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-1"))), "w1");
    assert.deepEqual(focus, ["focus w1 #general:#7", `focus w1 ${THREAD_B}`], "the start's, then the delegate's");
    assert.ok(events.some((event) => event.name === "daemon.worker.delegated" && event.attrs.mode === "full" && event.attrs.held_count === 2 && event.attrs.has_note === true));
    assert.deepEqual(workers.listWorkers("agent-1")[0]!.holdings.map((each) => (each.mode === "full" ? each.object.target : each.target)), ["#general:#7", THREAD_B]);
    // The same again: nothing changes.
    const again = await delegate(f, { worker: "w1", targets: [THREAD_B] });
    assert.deepEqual((again.json.results as unknown[])[0], { target: THREAD_B, outcome: "already", object: THREAD_B, mode: "full" });
    f.release();
    await until(() => handed(f).includes("handed you #general:bbbb0001"), "the notice reached the Worker");
    // Its lines, as the Worker's input shows a system line (continuation lines under `│`).
    assert.ok(handed(f).includes([
      "@raft: @oar-agent handed you #general:bbbb0001 (a thread). Read it first: raft message read --target \"#general:bbbb0001\"",
      "  │ When you are finished with it: raft worker end --object \"#general:bbbb0001\" --done (you keep any other conversation you hold; what you write with it goes only to @oar-agent).",
      // Its second conversation: its ending note will be posted in none (#22 part 5's server rule).
      "  │ You have now held more than one conversation, so the note you write when you end (raft worker end) is posted in none of them: only @oar-agent reads it. Before you end, tell the people in each conversation yourself what you did and what is still open there.",
      // It holds two now (#22 part 6b): its conversation file is empty, so a PR names its own.
      "  │ You now hold more than one conversation, so updates on a PR you open arrive in none of them unless you name one: stamp pr create --conversation \"#general:bbbb0001\" for this one (--conversation \"\" names none).",
      "  │ @oar-agent's note: Answer Richard's question about the release.",
    ].join("\n")), handed(f));
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("delegate: a second conversation needs both sides (the gate), and nothing is recorded without them", async () => {
  const f = await fixture();
  const { workers } = hostOf(f, { capable: false });
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const gated = await delegate(f, { worker: "w1", targets: [THREAD_B] });
    assert.deepEqual((gated.json.results as unknown[])[0], {
      target: THREAD_B, outcome: "refused", code: "upgrade_required",
      error: "The Raft server doesn't support handing a Worker a second conversation yet.\nNext: start another Worker for it: raft worker start --target \"#general:bbbb0001\". An upgrade of the Raft server, by its admin, lifts this limit.",
    });
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-1"))), null, "nothing recorded");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("delegate: another Worker's holding is refused naming it; the Worker's own scope may overlap (design Q10); post-only", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    // w1: the thread task #7 was asked in. w2: task #7 itself.
    const source = `#general:${SOURCE.slice(0, 8)}`;
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: source } });
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: { target: THREAD_B } });
    await until(() => workers.listWorkers("agent-1").every((each) => each.state === "running"), "both run");
    // Another Worker's thread is refused, naming its holder and the step.
    const held = await delegate(f, { worker: "w1", targets: [THREAD_B] });
    assert.deepEqual((held.json.results as unknown[])[0], { target: THREAD_B, outcome: "refused", code: "held", holder: "w2", error: "#general:bbbb0001 is with w2.\nNext: take it back there first: raft worker undelegate w2 \"#general:bbbb0001\"" });
    // A task without its record: the CLI reads it and asks again.
    assert.equal(((await delegate(f, { worker: "w1", targets: ["#general:#7"] })).json.results as Array<{ code?: string }>)[0]!.code, "task_record_needed");
    // Task #7 was asked in w1's own thread: allowed (Archer: refusalOf refused it), and the parent is told the link.
    const own = await delegate(f, { worker: "w1", targets: ["#general:#7"], tasks: [{ target: "#general:#7", sourceMessageId: SOURCE, title: "Plan it" }] });
    assert.deepEqual((own.json.results as unknown[])[0], { target: "#general:#7", outcome: "delegated", object: "#general:#7", mode: "full", linked: [{ target: source, relation: "source_thread", holder: "w1" }] });
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inSource("s-1"))), "w1", "its thread stays its own");
    // A post-only conversation: another Worker's thread is refused; a channel is granted.
    const post = await delegate(f, { worker: "w1", targets: [THREAD_B, "#announcements"], postOnly: true });
    assert.deepEqual((post.json.results as Array<{ outcome: string; code?: string }>).map((each) => [each.outcome, each.code]), [["refused", "held"], ["delegated", undefined]]);
    assert.deepEqual(post.json.postOnly, ["#announcements"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("undelegate with work under way: that conversation's unfinished messages go back to the parent and its routing ends; the other's stay with the Worker, which is told and keeps running", async () => {
  const f = await fixture();
  const { workers, focus } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await delegate(f, { worker: "w1", targets: [THREAD_B] });
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 301 });
    workers.deliverDelegated("agent-1", inB("b-1", { seq: 302 }));
    workers.deliverDelegated("agent-1", inB("b-2", { seq: 303, sender_type: "human", sender_name: "richard", content: "Is it out?" }));
    const answer = await undelegate(f, { worker: "w1", targets: [THREAD_B, "#general:cccc0001"] });
    assert.equal(answer.status, 200);
    const results = answer.json.results as Array<Record<string, unknown>>;
    assert.deepEqual([results[0]!.outcome, results[0]!.mode, results[0]!.handedBack], ["undelegated", "full", 2]);
    assert.deepEqual(results[0]!.reads, [{ target: THREAD_B, kind: "thread", afterSeq: 301 }]);
    assert.deepEqual(results[1], { target: "#general:cccc0001", outcome: "not_held" });
    assert.deepEqual(answer.json.objects, ["#general:#7"]);
    assert.deepEqual(queuedIds(workers), ["b-1", "b-2"], "B's go back; #7's stays");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-3"))), null, "B is the parent's again");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-2"))), "w1");
    assert.deepEqual(focus.filter((each) => each.startsWith("release")), [`release w1 ${THREAD_B}`]);
    assert.equal(workers.listWorkers("agent-1").length, 1, "it keeps running");
    // Its proxy refuses B at once.
    const read = await proxyCall(f, f.workerLaunches[0]!.token, "GET", `/internal/agent-api/v2/history?target=${encodeURIComponent(THREAD_B)}`);
    assert.equal(read.json.code, "worker_scope_refused");
    f.release();
    await until(() => handed(f).includes("@raft: #general:bbbb0001 is @oar-agent's again; don't post there. What you had not handled there went back to @oar-agent."), "the Worker is told");
    // Its last conversation: it holds none and runs on.
    const last = await undelegate(f, { worker: "w1", targets: ["#general:#7"] });
    assert.deepEqual([last.json.objects, workers.listWorkers("agent-1")[0]!.holdings], [[], []]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("raft worker end --object: that one comes back with its own item, the Worker keeps the rest; one it does not hold is refused", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await delegate(f, { worker: "w1", targets: [THREAD_B] });
    workers.deliverDelegated("agent-1", inB("b-1", { seq: 302 }));
    const token = f.workerLaunches[0]!.token;
    const end = (body: Record<string, unknown>) => proxyCall(f, token, "POST", "/internal/agent-api/worker/end", body);
    const wrong = await end({ how: "done", object: "#general:cccc0001", text: "Done.\n\nWorth remembering:\n- none" });
    assert.equal(wrong.status, 404);
    assert.equal(wrong.json.error, "You don't hold #general:cccc0001.\nNext: give back one you hold (#general:#7 and #general:bbbb0001): raft worker end --object \"#general:#7\" --done; or all of them: raft worker end --done.");
    const one = await end({ how: "done", object: THREAD_B, text: "Answered Richard.\n\nWorth remembering:\n- the release is Friday" });
    assert.deepEqual(one.json, { object: THREAD_B, objects: ["#general:#7"], kept: true, parentHandle: "oar-agent", waitingOn: null });
    assert.deepEqual(endItemOf(workers), [{ head: "w1 gave back #general:bbbb0001: done. It keeps working on #general:#7.", tail: "#general:bbbb0001 is yours again; 1 message it had not handled comes to you next, as a message." }]);
    assert.deepEqual(queuedIds(workers), ["b-1"]);
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-2"))), null);
    assert.equal(workers.listWorkers("agent-1").length, 1, "it runs on");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a start with no conversation: refused unless the server reads holdings; then it holds none, has no RAFT_CONVERSATION, and its first delegate needs no gate", async () => {
  const f = await fixture();
  const old = hostOf(f, { capable: false });
  try {
    await assert.rejects(old.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD" }), (error: Error) => error.message === "The Raft server doesn't support starting a Worker with no conversation yet.\nNext: start it with its conversation: raft worker start --target <conversation>. An upgrade of the Raft server, by its admin, lifts this limit.");
    await old.workers.stopAll();
    const { workers } = hostOf(f);
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD" });
    const info = workers.listWorkers("agent-1")[0]!;
    assert.deepEqual(info.holdings, []);
    assert.equal(f.workerLaunches.at(-1)!.ctx.worker?.conversation, undefined, "no conversation in its environment");
    await until(() => f.workerInputs.length > 0, "its first input");
    assert.match(f.workerInputs[0]!, /You hold no conversation yet: work on the brief\./);
    assert.deepEqual(workers.snapshotRows(false, false, [SERVER_CAPABILITY_WORKER_HOLDINGS_V1]).map((row) => [row.worker, row.object, row.conversations]), [["w1", undefined, []]]);
    assert.deepEqual(workers.snapshotRows(false, false, []), [], "left out for an older server");
    assert.match(f.workerLaunches.at(-1)!.ctx.standingPrompt ?? "", /Your ending note: if you have held exactly one conversation, it is posted there for the people there to read, and it wakes no one\. Say what you did and what is still open, and send anything meant only for @oar-agent in a report instead\. If you have held none, or more than one, only @oar-agent reads it\. At most 500 characters\./u);
    const first = await delegate(f, { worker: "w1", targets: [THREAD_B] });
    assert.equal((first.json.results as Array<{ outcome: string }>)[0]!.outcome, "delegated");
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-1"))), "w1");
    // Given back and handed another: two held, ever (as the server counts them), so this notice says the note goes nowhere; the first did not.
    await undelegate(f, { worker: "w1", targets: [THREAD_B] });
    await delegate(f, { worker: "w1", targets: ["#general:cccc0001"] });
    await delegate(f, { worker: "w1", targets: ["#general:dddd0001"] });
    f.release();
    await until(() => handed(f).includes("handed you #general:dddd0001"), "the third notice");
    assert.equal(handed(f).split("You have now held more than one conversation").length - 1, 1, "said once, with the second");
    const second = handed(f).indexOf("handed you #general:cccc0001");
    assert.ok(second > handed(f).indexOf("handed you #general:bbbb0001") && handed(f).indexOf("You have now held more than one conversation") > second, "with the second, not the first");
  } finally {
    f.release();
    await old.workers.stopAll();
    await f.cleanup();
  }
});

test("the snapshot to an older server keeps the first conversation: the rest is taken back as an undelegate, and the parent is told", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await delegate(f, { worker: "w1", targets: [THREAD_B] });
    const capable = workers.snapshotRows(false, false, [SERVER_CAPABILITY_WORKER_HOLDINGS_V1])[0]!;
    assert.deepEqual([capable.object, capable.conversations], ["#general:#7", [{ mode: "full", object: "#general:#7", objectKind: "task" }, { mode: "full", object: THREAD_B, objectKind: "thread" }]]);
    // Unknown (no context yet): the old shape, nothing taken back.
    assert.equal(workers.snapshotRows(false, false, null)[0]!.conversations, undefined);
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-1", { seq: 302 }))), "w1");
    const row = workers.snapshotRows(false, false, [])[0]!;
    assert.deepEqual([row.object, row.objectKind, row.conversations], ["#general:#7", "task", undefined]);
    assert.equal(routedTo(workers.deliverDelegated("agent-1", inB("b-2"))), null, "B is the parent's");
    assert.deepEqual(queuedIds(workers), ["b-1"]);
    assert.deepEqual(endItemOf(workers), [{ head: "#general:bbbb0001 was taken back from w1: this Raft server allows a Worker one conversation until it is upgraded. w1 keeps working on #general:#7.", tail: "#general:bbbb0001 is yours again; 1 message it had not handled comes to you next, as a message." }]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("stop by a conversation of a Worker that holds several is refused with both steps (design §10.2); stop by its name ends it, naming all it held", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await delegate(f, { worker: "w1", targets: [THREAD_B] });
    const stop = (to: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/stop", { to });
    const refused = await stop(THREAD_B);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, "w1 holds 2 conversations: #general:#7 and #general:bbbb0001.\nNext: to take back only #general:bbbb0001: raft worker undelegate w1 \"#general:bbbb0001\"; to end w1 and take back all of them: raft worker stop w1");
    const stopped = await stop("w1");
    assert.deepEqual([stopped.json.object, stopped.json.objects], ["#general:#7", ["#general:#7", THREAD_B]]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a daemon start after a crash of a Worker holding two conversations: each message goes back with its own (follow-up), the head counts its first's", async () => {
  const f = await fixture();
  try {
    await running(f.workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const w1 = parseName("w1");
    tableOf(f.workers).addHolding("agent-1", w1, { worker: w1, mode: "full", object: { kind: "thread", target: THREAD_B as never } });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 301 });
    f.workers.deliverDelegated("agent-1", inB("b-1", { seq: 302 }));
    // The daemon "crashes": the next one starts on the same data dir.
    const restarted = new WorkerHost(f.deps);
    await restarted.leftoversHandled;
    assert.deepEqual(restarted.parentInbox.pendingHandBack("agent-1").map((entry) => [entry.message.message_id, entry.object]), [["t-1", "#general:#7"], ["b-1", THREAD_B]]);
    const [item] = endItemOf(restarted);
    assert.equal(item!.head, "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again; 1 message it had not handled comes to you next, as a message.");
    assert.match(item!.tail ?? "", /w1 also held #general:bbbb0001 \(1 message it had not handled comes to you next, as a message\): it is yours again too\./);
    await restarted.stopAll();
  } finally {
    f.release();
    await f.cleanup();
  }
});

const LAST_REFUSED = "This Raft server does not support a Worker that holds no conversation, and #general:#7 is the only one w1 holds.\nNext: to take it back on this server, end w1: raft worker stop w1. An upgrade of the Raft server, by its admin, lifts this limit.";

test("Tenny: undelegate of the Worker's last full conversation is refused where the server can't show a Worker holding none (an older one, or no context yet), and changes nothing", async () => {
  const f = await fixture();
  let capabilities: readonly string[] | null = [SERVER_CAPABILITY_WORKER_HOLDINGS_V1];
  const { workers, events } = hostOf(f, { capable: () => capabilities });
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await delegate(f, { worker: "w1", targets: [THREAD_B] });
    // An older server's record now (a rollback): giving back one of two is allowed; it gets no `undelegated` event.
    capabilities = [];
    assert.equal(((await undelegate(f, { worker: "w1", targets: [THREAD_B] })).json.results as Array<{ outcome: string }>)[0]!.outcome, "undelegated");
    assert.ok(events.some((event) => event.name === "daemon.worker.holding_event_skipped" && event.attrs.kind === "undelegated"));
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 301 });
    for (const known of [[], null] as const) {
      capabilities = known;
      const last = await undelegate(f, { worker: "w1", targets: ["#general:#7"] });
      assert.deepEqual(last.json, {
        worker: "w1",
        results: [{ target: "#general:#7", outcome: "refused", object: "#general:#7", mode: "full", code: "upgrade_required", error: LAST_REFUSED }],
        objects: ["#general:#7"],
      }, `refused (${known === null ? "no context yet" : "an older server"})`);
      assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-2"))), "w1", "it still holds #7");
      assert.deepEqual(queuedIds(workers), [], "nothing handed back");
    }
    capabilities = [SERVER_CAPABILITY_WORKER_HOLDINGS_V1];
    const allowed = await undelegate(f, { worker: "w1", targets: ["#general:#7"] });
    assert.equal((allowed.json.results as Array<{ outcome: string }>)[0]!.outcome, "undelegated");
    assert.deepEqual(allowed.json.objects, []);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("Tenny: raft worker end --object of the Worker's last full conversation is refused the same way (its step is a whole end), and changes nothing", async () => {
  const f = await fixture();
  let capabilities: readonly string[] | null = [SERVER_CAPABILITY_WORKER_HOLDINGS_V1];
  const { workers } = hostOf(f, { capable: () => capabilities });
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const end = (object: string) => proxyCall(f, f.workerLaunches[0]!.token, "POST", "/internal/agent-api/worker/end", { how: "done", object, text: "Done.\n\nWorth remembering:\n- none" });
    for (const known of [[], null] as const) {
      capabilities = known;
      const refused = await end("#general:#7");
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error, "This Raft server does not support a Worker that holds no conversation, and #general:#7 is the only one you hold.\nNext: keep it until your work there is finished, then: raft worker end --done (it hands #general:#7 back).");
      assert.equal(routedTo(workers.deliverDelegated("agent-1", inTask("t-1"))), "w1");
      assert.deepEqual(endItemOf(workers), [], "no item");
    }
    capabilities = [SERVER_CAPABILITY_WORKER_HOLDINGS_V1];
    const ok = await end("#general:#7");
    assert.deepEqual([ok.status, ok.json.objects], [200, []]);
    assert.equal(workers.listWorkers("agent-1").length, 1, "it runs on, holding none");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("Archer: a start on a conversation a Worker holding no full one may post in (--also) is refused before anything is made (it was a 500, its directories left)", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", also: ["#general:cccc0001"] });
    const started = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/start", { brief: "Do it.", target: "#general:cccc0001" });
    assert.equal(started.status, 400);
    // Sage's wording (T25, #22 part 7); its Next: works on a Worker holding no full conversation too.
    assert.equal(started.json.error, "#general:cccc0001 is with w1 (post-only), and only one Worker posts in a conversation.\nNext: take it back there first: raft worker undelegate w1 \"#general:cccc0001\"");
    assert.deepEqual(workers.listWorkers("agent-1").map((each) => each.name), ["w1"], "no second Worker");
    assert.equal(existsSync(path.join(workerStateDir(f.deps.dataDir, "agent-1", parseName("w2")), "cli-state")), false, "no directory made for it");
    const back = await undelegate(f, { worker: "w1", targets: ["#general:cccc0001"] });
    assert.deepEqual(back.json.results, [{ target: "#general:cccc0001", outcome: "undelegated", object: "#general:cccc0001", mode: "post" }]);
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/start", { brief: "Do it.", target: "#general:cccc0001" })).status, 200);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("Archer's blind spot, in the end item too: a Worker holding no full conversation still lists what it posted under --also", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    await running(workers, { parentAgentId: "agent-1", brief: "HOLD", also: ["#general:cccc0001"] });
    workers.noteWorkerSent(workers.listWorkers("agent-1")[0]!.key, { target: "#general:cccc0001", messageId: "0123abcd-0000-4000-8000-000000000001", content: "Posted." });
    f.exitHeld(1);
    let items: ReturnType<typeof endItemOf> = [];
    await until(() => (items = endItemOf(workers)).length === 1, "its item");
    assert.equal(items[0]!.head, "w1 ended: its process exited (code 1). It held no conversation, so none comes back to you.");
    assert.match(items[0]!.tail ?? "", /It posted under --also: #general:cccc0001 msg=0123abcd\./u);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("part 5b's end reports (to this daemon, with `objects`): one that held none is carried, from its counts too; one that held several names the others", async () => {
  const f = await fixture();
  const { workers } = hostOf(f);
  try {
    const counts = { repos: 0, reposWithWork: 0, unpushed: 0, changed: 0, untracked: 0, kept: false, incomplete: false };
    const none = "worker-w4-5f0c1d2e-0000-4000-8000-000000000004";
    const several = "worker-w5-5f0c1d2e-0000-4000-8000-000000000005";
    const added = workers.addServerEndReports("agent-1", [
      // A Worker started with no conversation, privacy mode: counts only, `objects: []`, no `object`.
      { launchId: none, worker: "w4", objects: [], endedAt: "2026-11-26T10:00:00.000Z", reason: "done", report: { counts } },
      { launchId: several, worker: "w5", object: "#general:#7", objects: ["#general:#7", THREAD_B], endedAt: "2026-11-26T10:00:00.000Z", reason: "expired", report: { counts } },
      // Neither `object` nor `objects`: skipped, as before.
      { launchId: "worker-w6-5f0c1d2e-0000-4000-8000-000000000006", worker: "w6", reason: "done", report: { counts } },
    ]);
    assert.equal(added, 2);
    assert.deepEqual(workers.parentInbox.unreadItems("agent-1").map((each) => ({ object: each.object, head: each.head, tail: each.tail ?? null })), [
      { object: "", head: "w4 ended: done. It held no conversation, so none comes back to you.", tail: null },
      { object: "#general:#7", head: "w5 (#general:#7) ended: it ran out of time. #general:#7 is yours again.", tail: "Next: read what it posted: raft task read \"#general:#7\"\nw5 also held #general:bbbb0001: it is yours again too." },
    ]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
