// #22 part 2: the Worker host with a Worker that holds more than one
// conversation. A start still makes one full holding (and a post holding per
// `--also`); until `raft worker delegate` exists, each test hands the Worker
// its second conversation through the delegation table (`addThreadHolding`),
// as the verb will.
import assert from "node:assert/strict";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { until } from "../testing/oarAgentHostHarness";
import { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import type { TaskTarget, ThreadTarget } from "./delegationTable";
import { addThreadHolding, endItemOf, fixture, type Fixture, inTask, inThread, parseName, proxyCall, routedTo, SOURCE, tableOf, task7, worker } from "../testing/workerHost.fixture";

/** Hands w1 the task conversation `#general:#8` (asked in #7's source thread) as one more full holding, through the table. */
function addTask8(workers: Parameters<typeof tableOf>[0]): void {
  const w1 = parseName("w1");
  tableOf(workers).addHolding("agent-1", w1, { worker: w1, mode: "full", object: { kind: "task", target: "#general:#8" as TaskTarget, sourceThread: `#general:${SOURCE.slice(0, 8)}` as ThreadTarget } });
}
/** A message of task #8's conversation (its thread is `#general:8b8b0000`). */
const inTask8 = (id: string) => inThread(id, "8b8b0000", { task_conversation_number: 8 });

/** A host whose person's-answer wait is short (150 ms), with its trace events. */
function shortWaitHost(f: Fixture) {
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({ ...f.deps, humanAnswerWaitMs: 150, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  return { workers, events };
}

test("WorkerInfo.holdings: every copy the host hands out shows the table's holdings, with `object` the first full one and `also` the post ones; a copy keeps what it showed", async () => {
  const f = await fixture();
  const { workers } = f;
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7, also: ["#announcements"] });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const started = workers.listWorkers("agent-1")[0]!;
    assert.deepEqual(started.holdings.map((each) => [each.mode, each.mode === "full" ? each.object.target : each.target]), [["full", "#general:#7"], ["post", "#announcements"]], "a start: its object and its --also");
    assert.equal(started.holdings[0]!.since, started.since);
    addThreadHolding(workers, "bbbb0001");
    const info = workers.listWorkers("agent-1")[0]!;
    assert.deepEqual(info.holdings.map((each) => (each.mode === "full" ? each.object.target : each.target)), ["#general:#7", "#announcements", "#general:bbbb0001"]);
    assert.equal(info.object.target, "#general:#7", "object: the first full holding");
    assert.deepEqual(info.also, ["#announcements"]);
    assert.equal(started.holdings.length, 2, "an earlier copy keeps what it showed");
    // Found by any conversation it holds, as by its name.
    assert.equal(workers.findWorker("agent-1", "#general:bbbb0001")?.name, parseName("w1"));
    assert.equal(workers.findWorker("agent-1", "w1")?.holdings.length, 3);
    assert.equal(workers.workerOfKey(info.key)?.holdings.length, 3);
    // Its first conversation comes back: `object` follows the table.
    tableOf(workers).removeHolding("agent-1", parseName("w1"), "#general:#7");
    assert.equal(workers.listWorkers("agent-1")[0]!.object.target, "#general:bbbb0001");
    assert.equal(workers.findWorker("agent-1", "#general:#7"), null);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("per holding: a task conversation's thread form names that task, not the Worker's first (the parent's reply by it is refused naming #8)", async () => {
  const f = await fixture();
  const { workers } = f;
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addTask8(workers);
    workers.deliverDelegated("agent-1", { ...inTask("t7-1"), seq: 301 });
    workers.deliverDelegated("agent-1", { ...inTask8("t8-1"), seq: 302 });
    const send = (target: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target, content: "From the parent." });
    const by8 = await send("#general:8b8b00");
    assert.equal(by8.json.code, "worker_scope_refused", "#8's thread form (6 characters) is #8's");
    assert.match(String(by8.json.error), /#general:#8 is with w1\./);
    const by7 = await send("#general:7a5c00");
    assert.match(String(by7.json.error), /#general:#7 is with w1\./);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("per holding: waiting for @x is per conversation (her message in another one does not end it; the list shows the newest)", async () => {
  const f = await fixture();
  const { workers } = f;
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addThreadHolding(workers, "bbbb0001");
    const key = workers.listWorkers("agent-1")[0]!.key;
    const waits = () => {
      const info = workers.listWorkers("agent-1")[0]!;
      return [info.waitingFor?.who ?? null, ...info.holdings.map((each) => (each.mode === "full" ? each.waitingFor?.who ?? null : "post"))];
    };
    workers.noteWorkerSent(key, { target: "#general:bbbb0001", messageId: "s-1", content: "@alice does Saturday work?" });
    assert.deepEqual(waits(), ["@alice", null, "@alice"]);
    workers.noteWorkerSent(key, { target: "#general:#7", messageId: "s-2", content: "Working on it." });
    assert.deepEqual(waits(), ["@alice", null, "@alice"], "a post in #7 asks no one there, and leaves the thread's wait");
    workers.deliverDelegated("agent-1", { ...inTask("a-7"), sender_name: "alice", seq: 401 });
    assert.deepEqual(waits(), ["@alice", null, "@alice"], "her message in #7 is not her answer in the thread");
    workers.deliverDelegated("agent-1", { ...inThread("a-b", "bbbb0001"), sender_name: "Alice", seq: 402 });
    assert.deepEqual(waits(), [null, null, null], "she answered there");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("per holding: a status line in a second task conversation closes that task only (the first's end item says nothing of it)", async () => {
  const f = await fixture();
  const { workers } = f;
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addTask8(workers);
    const item = () => workers.stoppedByEndItem("agent-1", parseName("w1"), "@bob", "Stopped.", 0)?.head;
    workers.deliverDelegated("agent-1", { ...inTask8("l-8"), sender_type: "system", content: '✅ Bob moved #8 "Other" to Done', seq: 501 });
    assert.equal(item(), "w1 (#general:#7) ended: @bob told it to stop.", "#8 closed, not #7");
    workers.deliverDelegated("agent-1", { ...inTask("l-7"), sender_type: "system", content: '✅ Bob moved #7 "Plan" to Done', seq: 502 });
    assert.equal(item(), "w1 (#general:#7) ended: @bob closed the task.");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an overdue person in the Worker's second conversation goes back naming that conversation, and the parent's one reply is allowed there only", async () => {
  const f = await fixture();
  const { workers, events } = shortWaitHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addThreadHolding(workers, "bbbb0001");
    workers.deliverDelegated("agent-1", { ...inThread("q-1", "bbbb0001"), sender_type: "human", sender_name: "carol", content: "And this thread?", seq: 502 });
    await until(() => events.some((event) => event.name === "daemon.worker.handed_to_parent"), "handed back after the wait");
    const back = workers.parentInbox.pendingHandBack("agent-1");
    assert.deepEqual(back.map((entry) => [entry.message.message_id, entry.object, entry.message.worker_handed?.object]), [["q-1", "#general:bbbb0001", "#general:bbbb0001"]]);
    const send = (target: string) => proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/v2/send", { target, content: "From the parent." });
    assert.equal((await send("#general:#7")).json.code, "worker_scope_refused", "no reply of the parent's in #7");
    assert.equal((await send("#general:bbbb0001")).status, 200, "its one reply, in the thread");
    assert.equal((await send("#general:bbbb0001")).json.code, "worker_scope_refused", "used up");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker that held two conversations ends: each message goes back with its own, the item's head is its first's as before with a line for the other, and its token hears both", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addThreadHolding(f.workers, "bbbb0001");
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 601 });
    f.workers.deliverDelegated("agent-1", { ...inThread("b-1", "bbbb0001"), seq: 602 });
    f.workers.parentReleased("agent-1", { reason: "spec_restart", cause: "restarted" });
    await until(() => f.ended.length === 1, "its end");
    const [item] = endItemOf(f.workers);
    assert.equal(item!.head, "w1 (#general:#7) ended: your process restarted. #general:#7 is yours again; 1 message it had not handled comes to you next, as a message.", "the head counts its first conversation's");
    assert.ok(item!.tail!.split("\n").includes("w1 also held #general:bbbb0001 (1 message it had not handled comes to you next, as a message): it is yours again too."), item!.tail!);
    assert.deepEqual(f.workers.parentInbox.pendingHandBack("agent-1").map((entry) => [entry.message.message_id, entry.object]), [["t-1", "#general:#7"], ["b-1", "#general:bbbb0001"]]);
    assert.deepEqual(tableOf(f.workers).holdingsOf("agent-1", parseName("w1")), [], "it left the table, both holdings");
    assert.equal((await proxyCall(f, worker(f), "GET", "/internal/agent-api/history?channel=%23general%3A%237")).json.error, "You have ended: #general:#7 and #general:bbbb0001 are @oar-agent's again. End your turn now.");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker that held two conversations ends itself: its own item gets the line for the other, and a delivery of either is the parent's again", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    addThreadHolding(f.workers, "bbbb0001");
    const key = f.workers.listWorkers("agent-1")[0]!.key;
    f.workers.endFromWorker(key, { how: "done", text: "Both answered." });
    f.release();
    await until(() => f.ended.length === 1, "its end");
    let items: ReturnType<typeof endItemOf> = [];
    await until(() => (items = endItemOf(f.workers)).length === 1, "its item");
    const [item] = items;
    assert.match(item!.head, /^w1 \(#general:#7\) /u);
    assert.ok((item!.tail ?? "").split("\n").includes("w1 also held #general:bbbb0001: it is yours again too."), item!.tail ?? "(no tail)");
    assert.equal(f.workers.deliverDelegated("agent-1", inThread("b-2", "bbbb0001")), null);
    assert.equal(f.workers.deliverDelegated("agent-1", inTask("t-2")), null);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a daemon start after a crash: a Worker left holding no conversation gets the end item that says none comes back, with its trace, and its directory read and removed", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    tableOf(f.workers).removeHolding("agent-1", parseName("w1"), "#general:#7");
    // The daemon "crashes": the next one starts on the same data dir.
    const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const restarted = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
    await restarted.leftoversHandled;
    assert.deepEqual(events.find((event) => event.name === "daemon.worker.leftover_without_conversation")?.attrs, { agentId: "agent-1", worker: "w1", item_written: true, has_end_report: false, repos_count: 0, work_kept: false });
    assert.equal(events.find((event) => event.name === "daemon.worker.delegations_ended_at_start")?.attrs.without_conversation_count, 1);
    assert.ok(events.some((event) => event.name === "daemon.worker.leftover_removed" && event.attrs.worker === "w1"));
    assert.deepEqual(endItemOf(restarted), [{ head: "w1 ended: this Computer's daemon restarted. It held no conversation, so none comes back to you.", tail: "It ran git in no repo Raft could see." }]);
    await restarted.stopAll();
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a live Worker that holds no conversation when it ends gets the end item that says none comes back", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    tableOf(f.workers).removeHolding("agent-1", parseName("w1"), "#general:#7");
    f.exitHeld(1);
    let items: ReturnType<typeof endItemOf> = [];
    await until(() => (items = endItemOf(f.workers)).length === 1, "its item");
    assert.deepEqual(items, [{ head: "w1 ended: its process exited (code 1). It held no conversation, so none comes back to you.", tail: "It ran git in no repo Raft could see." }]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a DM thread as the Worker's second conversation: a delivery naming the peer with its ~human kind is of that holding (its hand-back and the line name it)", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const w1 = parseName("w1");
    tableOf(f.workers).addHolding("agent-1", w1, { worker: w1, mode: "full", object: { kind: "thread", target: "dm:@richard:abcd1234" as ThreadTarget } });
    const inDm = inThread("d-1", "abcd1234", { parent_channel_name: "Richard~human", parent_channel_type: "dm", seq: 701 });
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", inDm)), "w1", "routed by the same key");
    f.workers.parentReleased("agent-1", { reason: "spec_restart", cause: "restarted" });
    await until(() => f.ended.length === 1, "its end");
    assert.deepEqual(f.workers.parentInbox.pendingHandBack("agent-1").map((entry) => [entry.message.message_id, entry.object]), [["d-1", "dm:@richard:abcd1234"]], "not the first holding's");
    const [item] = endItemOf(f.workers);
    assert.equal(item!.head, "w1 (#general:#7) ended: your process restarted. #general:#7 is yours again.");
    assert.ok(item!.tail!.split("\n").includes("w1 also held dm:@richard:abcd1234 (1 message it had not handled comes to you next, as a message): it is yours again too."), item!.tail!);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the proxy reads the Worker's holdings per request: a conversation handed through the table is usable at once, and refused once given back", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const read = (channel: string) => proxyCall(f, worker(f), "GET", `/internal/agent-api/history?channel=${encodeURIComponent(channel)}`);
    assert.equal((await read("#general:bbbb0001")).json.code, "worker_scope_refused", "not its yet");
    addThreadHolding(f.workers, "bbbb0001");
    assert.notEqual((await read("#general:bbbb0001")).json.code, "worker_scope_refused", "its now");
    tableOf(f.workers).removeHolding("agent-1", parseName("w1"), "#general:bbbb0001");
    const back = await read("#general:bbbb0001");
    assert.equal(back.json.code, "worker_scope_refused");
    assert.match(String(back.json.error), /^You can only read #general:#7 while it is delegated to you\. #general:bbbb0001 is outside it\./u, "one holding again: today's text");
  } finally {
    f.release();
    await f.cleanup();
  }
});
