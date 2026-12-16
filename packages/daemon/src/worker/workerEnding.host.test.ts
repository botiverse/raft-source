// Worker v1, through a WorkerHost (moved from workerHost.test.ts): a Worker's end
// (workerEnding.ts): the hand-back and end items, what it left in git, and the
// order of an end's steps.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import { WorkerParentInbox } from "./workerParentInbox";
import path from "node:path";
import { message, until } from "../testing/oarAgentHostHarness";
import type { Session } from "@botiverse/oar";
import { DelegationTable } from "./delegationTable";
import { WorkerHost, type WorkerEnded, type WorkerHostDeps } from "./workerHost";
import { endItemReasonOf, exitSignalOf, turnFailedItemReasonOf } from "./workerLaunchConfig";
import { parseWorkerName } from "./workerIdentity";
import { isWorkerLaunchId, WORKER_EVENT_END_REPORT_TAKEN_SEQ } from "@botiverse/raft-shared";
import { endItemOf, eventsHost, fixture, inTask, inThread, itemsOf, parseName, proxyCall, queuedIds, relatedNotice, routedTo, STAMP_ITEM, task7, thread, worker } from "../testing/workerHost.fixture";

// ── 1b review ──

test("a Worker's end splits what was acked and unfinished (handed back later) from mentions never acked (the Server sends them again)", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const mentionAcks: string[] = [];
    f.workers.deliverDelegated("agent-1", inTask("t-plain"));
    f.workers.deliverDelegated("agent-1", inTask("t-mention"), {
      mentionDelivery: { machineId: "machine-test", occurrenceId: "occ-1", messageId: "t-mention" } as never,
      onMentionAck: () => { mentionAcks.push("t-mention"); },
    });
    await f.workers.stopWorker("agent-1", parseName("w1"));
    assert.deepEqual(f.ended[0]!.unfinished.map((each) => each.message_id), ["t-plain"]);
    assert.deepEqual(f.ended[0]!.redelivered.map((each) => each.message_id), ["t-mention"]);
    assert.deepEqual(mentionAcks, [], "never acked");
  } finally {
    f.release();
    await f.cleanup();
  }
});

// ── Phase 2a: hand-back, end items, the travelling note ──

test("a Worker that exits hands back what it took and did not finish, in order, with its end item", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 102 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-2"), seq: 103 });
    // Its process exits with them held.
    f.exitHeld(3);
    await until(() => f.ended.length === 1, "the exit");
    assert.equal(f.ended[0]!.reason, "exited");
    assert.deepEqual(queuedIds(f.workers), ["t-1", "s-1", "t-2"], "in their original order");
    assert.deepEqual(f.ended[0]!.handBackReads, [
      { target: "#general:#7", kind: "task", afterSeq: 100 },
    ]);
    assert.deepEqual(itemsOf(f), [`w1 (#general:#7) ended: its process exited (code 3). #general:#7 is yours again; 3 messages it had not handled come to you next, as messages.`]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a failed turn hands what it was given back to the parent unhandled, with an end item and a turn_failed event, and the Worker ends", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let handBacks = 0;
  let items = 0;
  const workers = new WorkerHost({
    ...f.deps,
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
    onHandBack: () => { handBacks += 1; },
    onParentItem: () => { items += 1; },
    onWorkerEnded: (end) => { f.ended.push(end); },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workerInputs.length === 1, "its brief");
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    // The message its next turn takes fails that turn (Simon's case: the account's usage limit).
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
    await until(() => f.ended.length === 1, "its end");
    assert.equal(f.ended[0]!.reason, "turn_failed");
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1"], "unhandled: the parent gets it as a message");
    assert.deepEqual(workers.parentInbox.read("agent-1", "worker:w1")?.items.map((item) => item.head), [
      "w1 (#general:#7) ended: its turn failed: unknown error: \"scripted turn failure\". #general:#7 is yours again; 1 message it had not handled comes to you next, as a message.",
    ]);
    assert.deepEqual([items, handBacks], [1, 1], "the parent is woken");
    const failed = events.find((event) => event.name === "daemon.worker.turn_failed");
    assert.deepEqual([failed?.attrs.failure, failed?.attrs.in_turn], ["unknown", 1]);
    // Routing ended: the next message of the object is the parent's again.
    assert.equal(workers.deliverDelegated("agent-1", { ...inTask("t-2"), seq: 102 }), null);
  } finally {
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a take-back on the parent's restart writes its item; nothing handed back leaves the sentence out; a stop writes none", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.h.host.deliverMessage("agent-1", message("m-crash", { content: "CRASH" }));
    await until(() => f.ended.length === 1, "the take-back");
    assert.deepEqual(itemsOf(f), ["w1 (#general:#7) ended: your process restarted. #general:#7 is yours again; 1 message it had not handled comes to you next, as a message."]);
  } finally {
    f.release();
    await f.cleanup();
  }
  const g = await fixture();
  try {
    // An exit with nothing held: no hand-back sentence.
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "EXIT 1", object: thread(5) });
    await until(() => g.ended.length === 1, "the exit");
    assert.deepEqual(itemsOf(g), ["w1 (#general:00000005) ended: its process exited (code 1). #general:00000005 is yours again."]);
    // A stop prints its own result (phase 2c): no item, but what it held still goes back.
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(6) });
    g.workers.deliverDelegated("agent-1", { ...inThread("o-1", "00000006"), seq: 300 });
    await g.workers.stopWorker("agent-1", parseName("w2"));
    assert.deepEqual(itemsOf(g, "worker:w2"), []);
    assert.deepEqual(queuedIds(g.workers), ["o-1"]);
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("a daemon restart hands back what its Workers held, from the delegation table, with the 'daemon restarted' item (crash and shutdown alike)", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 102 });
    // On disk with the delegation, as acked.
    const table = JSON.parse(readFileSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json"), "utf8"));
    assert.deepEqual(table.delegations[0].unfinished.map((message: { message_id: string }) => message.message_id), ["t-1", "s-1"]);
    // A crash: the next daemon finds the record.
    const crashed = new WorkerHost(f.deps);
    await crashed.leftoversHandled;
    assert.deepEqual(queuedIds(crashed), ["t-1", "s-1"]);
    assert.deepEqual(crashed.parentInbox.read("agent-1", "worker:w1")?.items.map((item) => item.head), [
      "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again; 2 messages it had not handled come to you next, as messages.",
    ]);
  } finally {
    f.release();
    await f.cleanup();
  }
  // A graceful shutdown: no item and no hand-back now; the next start does both.
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    g.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    await g.workers.stopAll();
    assert.deepEqual(queuedIds(g.workers), []);
    assert.deepEqual(g.workers.parentInbox.rows("agent-1"), []);
    const next = new WorkerHost(g.deps);
    await next.leftoversHandled;
    assert.deepEqual(queuedIds(next), ["t-1"]);
    assert.deepEqual(next.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "ended: daemon restarted" }]);
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("a daemon start removes the delegation record only after its hand-back is written: a failed write keeps it for the next start", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 102 });
    const state = path.join(f.h.dataDir, ".agent-state", "agent-1");
    const table = path.join(state, "delegations.json");
    const inbox = path.join(state, "worker-inbox.json");
    // The parent's inbox cannot be written: a directory where its file goes.
    rmSync(inbox, { force: true, recursive: true });
    mkdirSync(inbox);
    assert.throws(() => new WorkerHost(f.deps));
    assert.ok(existsSync(table), "the record stays");
    // The next start can write: everything comes back, and the record goes.
    rmSync(inbox, { recursive: true });
    const next = new WorkerHost(f.deps);
    await next.leftoversHandled;
    assert.deepEqual(queuedIds(next), ["t-1", "s-1"]);
    assert.deepEqual(next.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "ended: daemon restarted" }]);
    assert.ok(!existsSync(table));
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a daemon start that stopped between writing the hand-back and removing the record: the next start hands nothing back twice", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 102 });
    const table = path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json");
    const left = readFileSync(table, "utf8");
    const first = new WorkerHost(f.deps);
    await first.leftoversHandled;
    assert.deepEqual(queuedIds(first), ["t-1", "s-1"]);
    // The parent took one of them; then the start "crashed" before the record went.
    first.parentInbox.handedBack("agent-1", "t-1");
    writeFileSync(table, left);
    const events: string[] = [];
    let wakes = 0;
    const second = new WorkerHost({ ...f.deps, recordEvent: (name) => { events.push(name); }, onHandBack: () => { wakes += 1; }, onParentItem: () => { wakes += 1; } });
    await second.leftoversHandled;
    assert.deepEqual(queuedIds(second), ["s-1"], "t-1 not again, s-1 once");
    assert.equal(second.parentInbox.read("agent-1", "worker:w1")?.items.length, 1, "one end item");
    assert.equal(wakes, 0);
    assert.ok(!existsSync(table), "the record goes this time");
  } finally {
    f.release();
    await f.cleanup();
  }
  // Stopped after queueing the messages, before the end item: the item is written, the messages are not queued twice.
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    g.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    g.workers.deliverDelegated("agent-1", { ...inTask("s-1"), seq: 102 });
    new WorkerParentInbox(g.h.dataDir).addHandBack("agent-1", [{ message: { ...inTask("t-1"), seq: 101 }, worker: "w1", object: "#general:#7" }]);
    const next = new WorkerHost(g.deps);
    await next.leftoversHandled;
    assert.deepEqual(queuedIds(next), ["t-1", "s-1"]);
    assert.deepEqual(next.parentInbox.read("agent-1", "worker:w1")?.items.map((item) => item.head), [
      "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again; 2 messages it had not handled come to you next, as messages.",
    ]);
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("through the proxy: the parent's inbox lists worker:w1, and inbox read --target worker:w1 reads its items once", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "EXIT 2", object: task7 });
    await until(() => f.ended.length === 1, "the exit");
    const snapshot = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/inbox");
    assert.deepEqual(snapshot.json.workerRows, [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "ended: process exited" }]);
    const before = f.server.requests.length;
    const read = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/inbox/read", { target: "worker:w1" });
    assert.equal(read.json.kind, "worker");
    assert.deepEqual((read.json.entries as Array<{ worker_item: { head: string } }>).map((entry) => entry.worker_item.head), [
      "w1 (#general:#7) ended: its process exited (code 2). #general:#7 is yours again.",
    ]);
    assert.equal(f.server.requests.length, before, "answered by the Computer");
    // Read once: then nothing unread, and the row is gone.
    assert.deepEqual((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/inbox/read", { target: "worker:w1" })).json.entries, []);
    assert.equal((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/inbox")).json.workerRows, undefined);
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/inbox/read", { target: "worker:w9" })).status, 404);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a handed-back message is delivered once: a Server re-send of it is dropped, and one still queued is taken by the Server's copy", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-parent-inbox-"));
  try {
    const inbox = new WorkerParentInbox(dataDir);
    inbox.addHandBack("agent-1", [inTask("t-1"), inTask("t-2")].map((message) => ({ message, worker: "w1", object: "#general:#7" })));
    inbox.handedBack("agent-1", "t-1");
    assert.equal(inbox.serverDelivery("agent-1", "t-1"), "drop", "a re-send of one handed back");
    assert.equal(inbox.serverDelivery("agent-1", "t-2"), "deliver", "the Server's copy stands in for the queued one");
    assert.deepEqual(inbox.pendingHandBack("agent-1"), []);
    assert.equal(inbox.serverDelivery("agent-1", "t-2"), "drop");
    // Queueing one again changes nothing.
    inbox.addHandBack("agent-1", [{ message: inTask("t-1"), worker: "w1", object: "#general:#7" }]);
    assert.deepEqual(inbox.pendingHandBack("agent-1"), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a Worker killed by a signal says which: its item, its row", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    f.exitHeld(137);
    await until(() => f.ended.length === 1, "the kill");
    assert.deepEqual(f.workers.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "ended: process killed" }]);
    assert.deepEqual(itemsOf(f), ["w1 (#general:#7) ended: its process was killed (exit code 137). #general:#7 is yours again; 1 message it had not handled comes to you next, as a message."]);
  } finally {
    f.release();
    await f.cleanup();
  }
  // A signal is named only when the runtime reported it; a 128+n code is not a reported signal.
  assert.equal(exitSignalOf(null, "terminated by SIGTERM"), "SIGTERM");
  assert.equal(exitSignalOf(143, undefined), null);
  assert.deepEqual(endItemReasonOf("exited", null, "SIGKILL"), { kind: "killed", signal: "SIGKILL" });
  assert.deepEqual(endItemReasonOf("exited", 137, null), { kind: "killed", signal: null, exitCode: 137 });
  assert.deepEqual(endItemReasonOf("exited", 1, null), { kind: "exited", code: 1 });
  assert.deepEqual(endItemReasonOf("exited", null, null), { kind: "killed", signal: null });
  assert.deepEqual(turnFailedItemReasonOf({ kind: "failed", failure: "quota", reason: "limit", resetsAt: "2026-11-24T14:00:00.000Z" as never }), { kind: "turn_failed", failure: "quota", reason: "limit", resetsAt: "2026-11-24T14:00:00.000Z" });
  // A raw epoch in seconds (Claude's 1795899600), passed through as a number or a string, is read as seconds.
  for (const raw of [1795899600, "1795899600"]) {
    assert.equal(turnFailedItemReasonOf({ kind: "failed", failure: "quota", reason: "limit", resetsAt: raw as never }).resetsAt, "2026-11-28T21:00:00.000Z");
  }
  assert.equal(turnFailedItemReasonOf({ kind: "failed", failure: "quota", reason: "limit", resetsAt: "soon" as never }).resetsAt, undefined);
  assert.equal(exitSignalOf(1, undefined), null);
  assert.equal(exitSignalOf(null, undefined), null);
});

test("a daemon restart past the cap hands back the newest 200, names the older ones and where to read them, and traces the count", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    for (let i = 1; i <= 237; i += 1) f.workers.deliverDelegated("agent-1", { ...inTask(`t-${i}`), seq: 1000 + i });
    const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const crashed = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
    await crashed.leftoversHandled;
    assert.deepEqual(queuedIds(crashed), Array.from({ length: 200 }, (_, i) => `t-${i + 38}`), "the newest 200");
    assert.deepEqual(crashed.parentInbox.read("agent-1", "worker:w1")?.items.map((item) => item.head), [
      "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again; 200 messages it had not handled come to you next, as messages. 37 older ones are not handed back: read them with raft task read \"#general:#7\" --after 1000",
    ]);
    const capped = events.find((event) => event.name === "daemon.worker.handback_capped");
    assert.deepEqual(capped?.attrs, { agentId: "agent-1", worker: "w1", dropped_count: 37, handed_back_count: 200 });
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("the end item of a stop by a person says the task was closed when the last status line the Worker was handed closed it", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const statusLine = (id: string, to: string) => ({ ...inTask(id), sender_type: "system" as const, content: `✅ Bob moved #7 "Plan" to ${to}` });
    const item = () => f.workers.stoppedByEndItem("agent-1", parseName("w1"), "@bob", "Stopped.", 0)?.head;
    assert.equal(item(), "w1 (#general:#7) ended: @bob told it to stop.");
    f.workers.deliverDelegated("agent-1", statusLine("l-1", "Done"));
    assert.equal(item(), "w1 (#general:#7) ended: @bob closed the task.");
    // A later status line that does not close it, or a chat message, decides again / changes nothing.
    f.workers.deliverDelegated("agent-1", inTask("chat-1"));
    assert.equal(item(), "w1 (#general:#7) ended: @bob closed the task.");
    f.workers.deliverDelegated("agent-1", statusLine("l-2", "In Progress"));
    assert.equal(item(), "w1 (#general:#7) ended: @bob told it to stop.");
  } finally {
    f.release();
    await f.cleanup();
  }
});

const GIT_TEST_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

const runTestGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_TEST_ENV, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** A repo on no remote at `dir`: one commit, one untracked file. Its commit's short sha. */
function scratchRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  runTestGit(dir, "init", "-b", "main");
  writeFileSync(path.join(dir, "s.txt"), "s\n");
  runTestGit(dir, "add", "s.txt");
  runTestGit(dir, "commit", "-m", "s");
  writeFileSync(path.join(dir, "untracked.txt"), "u\n");
  return runTestGit(dir, "rev-parse", "--short", "HEAD");
}

// ── What a Worker left in git when it ended (workerWorkState.ts): its end item's report, and its kept directory ──

test("a Worker whose turn failed: its end item says where it got to and what it left in git, its directory is kept in workers-ended/, and its hand-back follows the item", async () => {
  const f = await fixture();
  const order: string[] = [];
  const workers = new WorkerHost({
    ...f.deps,
    onParentItem: () => { order.push("item"); },
    onHandBack: (agentId) => { order.push(`hand-back after ${workers.parentInbox.unreadItems(agentId).length} item(s)`); },
    onWorkerEnded: (end) => { f.ended.push(end); },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const cwd = f.workerLaunches[0]!.ctx.workingDirectory;
    const sha = scratchRepo(path.join(cwd, "scratch"));
    workers.parentInbox.setProgress("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", text: "Drafting the fix." });
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
    await until(() => f.ended.length === 1, "its end");
    assert.equal(f.ended[0]!.reason, "turn_failed");
    const [item] = endItemOf(workers);
    assert.match(item!.head, /^w1 \(#general:#7\) ended: its turn failed/);
    const tail = item!.tail!.split("\n");
    // What the daemon saw comes first (Worker observability), then where it got to.
    assert.equal(tail[0], "It made no output in its last turn.");
    assert.match(tail[1]!, /^Last step \(\d\d:\d\dZ\): "Drafting the fix\."\./, "its last progress line, read before it was cleared");
    assert.deepEqual(tail.slice(2), [
      "It left work in 1 repo:",
      `  repo workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed (${sha}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
      "Next: cd workers-ended/w1/scratch && git status, then commit and push main, or finish it yourself.",
    ]);
    assert.ok(existsSync(path.join(f.h.dataDir, "agent-1", "workers-ended", "w1", "scratch", ".git")), "its work is kept, in the parent's workspace");
    assert.equal(existsSync(cwd), false);
    assert.equal(existsSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "workers", "w1")), false, "its state directory goes as before");
    assert.deepEqual(order.filter((each) => each !== "item").slice(0, 1), ["hand-back after 1 item(s)"], "the item is there before its hand-back goes");
    assert.deepEqual(queuedIds(workers), ["t-1"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker that ended with nothing in git (its parent restarted): its directory is removed, and the item says so", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const cwd = f.workerLaunches[0]!.ctx.workingDirectory;
    writeFileSync(path.join(cwd, "notes.txt"), "not a repo\n");
    f.workers.parentReleased("agent-1", { reason: "spec_restart", cause: "restarted" });
    await until(() => f.ended.length === 1, "its end");
    const [item] = endItemOf(f.workers);
    assert.equal(item!.head, "w1 (#general:#7) ended: your process restarted. #general:#7 is yours again.");
    // Its "doing" is the scripted runtime's; what follows is the report's own.
    assert.deepEqual(item!.tail!.split("\n").filter((line) => !line.startsWith("Last step")), [
      "It made no output in its last turn.",
      "It ran git in no repo Raft could see.",
      "Next: read what it posted: raft task read \"#general:#7\"",
    ]);
    assert.equal(existsSync(cwd), false, "removed as before");
    assert.equal(existsSync(path.join(f.h.dataDir, "agent-1", "workers-ended")), false);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a crash: the next daemon start reads what its Worker left before anything is removed, keeps it, and its item says so; a shutdown's read goes with its kept record", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const sha = scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    f.workers.parentInbox.setProgress("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", text: "Half way." });
    const events: string[] = [];
    const crashed = new WorkerHost({ ...f.deps, recordEvent: (name) => { events.push(name); } });
    // Written at once (the record is gone), held until its repos are read.
    assert.equal(existsSync(path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json")), false, "the record went after the hand-back and the item");
    assert.deepEqual(crashed.parentInbox.rows("agent-1").map((row) => row.summary), ["ended: daemon restarted"]);
    assert.deepEqual(crashed.parentInbox.unreadItems("agent-1"), [], "not handed to the parent before its report");
    await crashed.leftoversHandled;
    assert.equal(crashed.parentInbox.unreadItems("agent-1").length, 1);
    assert.ok(events.includes("daemon.worker.leftover_kept"));
    const [item] = endItemOf(crashed);
    assert.equal(item!.head, "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again.");
    assert.deepEqual(item!.tail!.split("\n").slice(1), [
      "It left work in 1 repo:",
      `  repo workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed (${sha}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
      "Next: cd workers-ended/w1/scratch && git status, then commit and push main, or finish it yourself.",
    ]);
    assert.match(item!.tail!.split("\n")[0]!, /^Last step \(\d\d:\d\dZ\): "Half way\."\.$/, "the progress line a crash left on disk");
  } finally {
    f.release();
    await f.cleanup();
  }
  const g = await fixture();
  try {
    await g.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    scratchRepo(path.join(g.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    await g.workers.stopAll();
    assert.ok(existsSync(path.join(g.h.dataDir, "agent-1", "workers-ended", "w1", "scratch")), "kept at the shutdown");
    assert.deepEqual(g.workers.parentInbox.rows("agent-1"), [], "no item yet");
    const next = new WorkerHost(g.deps);
    await next.leftoversHandled;
    const tail = endItemOf(next)[0]!.tail!.split("\n");
    assert.ok(tail.includes("Its working directory was kept at workers-ended/w1 (removed after 7 days)."), tail.join("\n"));
    assert.ok(tail.some((line) => line.startsWith("  repo workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed")));
  } finally {
    g.release();
    await g.cleanup();
  }
});

test("kept directories go after 7 days at a daemon start; newer ones and the parent's own folders stay", async () => {
  const f = await fixture();
  try {
    const ended = path.join(f.h.dataDir, "agent-1", "workers-ended");
    for (const name of ["w8", "w9", "w9-2", "notes"]) mkdirSync(path.join(ended, name), { recursive: true });
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    for (const name of ["w9", "w9-2", "notes"]) utimesSync(path.join(ended, name), old, old);
    const next = new WorkerHost(f.deps);
    await next.leftoversHandled;
    assert.deepEqual(readdirSync(ended).sort(), ["notes", "w8"]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("raft worker end --done with commits not pushed: refused once, before anything ends; the same command again ends; a note that names the branch, or no such commits, is not refused", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    // #30 (Sage): no upstream, so no count; the end is refused and it still runs.
    const note = { how: "done", text: "Fixed; the rest remains.\nWorth remembering: nothing" };
    const refused = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", note);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, "Not ended: main (workers/w1/scratch) has no upstream, so its commits are not pushed. Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.");
    assert.equal(f.workers.listWorkers("agent-1")[0]?.state, "running");
    assert.equal(f.ended.length, 0);
    // Once only: the same command again ends, with no line about it.
    const again = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", note);
    assert.equal(again.status, 200);
    assert.equal(again.json.warning, undefined);
    assert.equal(again.json.object, "#general:#7");
    await until(() => f.ended.length === 1, "it ends");
    // Its mark goes with it (Sage): the set does not grow with the daemon's uptime.
    assert.equal((f.workers as unknown as { unpushedRefused: Set<string> }).unpushedRefused.size, 0);
    // A note that names the branch: never refused.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "the second runs");
    scratchRepo(path.join(f.workerLaunches[1]!.ctx.workingDirectory, "scratch"));
    const named = await proxyCall(f, worker(f, 1), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Fixed; one commit on main in workers/w2/scratch, not pushed.\nWorth remembering: nothing" });
    assert.equal(named.status, 200);
    await until(() => f.ended.length === 2, "the second ends");
    // No such commits: never refused.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(3) });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "the third runs");
    const clean = await proxyCall(f, worker(f, 2), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Fixed.\nWorth remembering: nothing" });
    assert.equal(clean.status, 200);
    assert.equal(clean.json.warning, undefined);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a held hand-back waits for its Worker's item, and nothing after it of the same object passes it; other objects go", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "held-handback-"));
  try {
    const inbox = new WorkerParentInbox(dir);
    inbox.holdHandBack("agent-1", "w1");
    inbox.addHandBack("agent-1", [{ message: inTask("t-1"), worker: "w1", object: "#general:#7" }]);
    inbox.addHandBack("agent-1", [{ message: inTask("t-2"), worker: "w2", object: "#general:#7" }, { message: inThread("o-1", "00000003"), worker: "w3", object: "#general:00000003" }]);
    assert.deepEqual(inbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["o-1"]);
    assert.equal(inbox.pendingFor("agent-1", "#general:#7", new Set()), true, "a newer delivery of the object still waits behind it");
    assert.equal(inbox.releaseHandBack("agent-1", "w1"), true);
    assert.deepEqual(inbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1", "t-2", "o-1"]);
    assert.equal(inbox.releaseHandBack("agent-1", "w1"), false);
    assert.deepEqual(new WorkerParentInbox(dir).pendingHandBack("agent-1").map((entry) => entry.message.message_id), ["t-1", "t-2", "o-1"], "a restart holds nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a delegation keeps where its Worker ran git, and a shutdown's end report, for the next daemon start", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "delegation-git-dirs-"));
  try {
    const table = new DelegationTable(dir);
    const object = { kind: "thread" as const, target: "#general:00000001" as never };
    table.add("agent-1", { worker: parseWorkerName("w1")!, object });
    table.add("agent-1", { worker: parseWorkerName("w2")!, object: { kind: "thread" as const, target: "#general:00000002" as never } });
    table.setGitDirs("agent-1", parseWorkerName("w1")!, ["/a/agent-1/repos/slock", "relative/is/dropped"]);
    table.remove("agent-1", parseWorkerName("w2")!, { keepForRestart: [] });
    const workState = { repos: [{ path: "repos/x", branch: "main", upstream: null, unpushed: { count: 1, shas: ["abc1234"] }, changed: 0, untracked: 0 }], more: 0 };
    table.setRetiredReport("agent-1", parseWorkerName("w2")!, { workState, lastStep: { progress: null, doing: "running git push" } });
    const [left] = new DelegationTable(dir).leftovers();
    const byWorker = new Map(left!.delegations.map((each) => [each.worker, each]));
    assert.deepEqual(byWorker.get(parseWorkerName("w1")!)?.gitDirs, ["/a/agent-1/repos/slock"]);
    assert.deepEqual(byWorker.get(parseWorkerName("w2")!)?.endReport, { workState, lastStep: { progress: null, doing: "running git push" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a move's stop: its Workers end parent_moved, with their report and kept directory, within the bound even when the dispose and git hang; on the wire it is `stopped`", async () => {
  const f = await fixture();
  const hangingGit: NonNullable<WorkerHostDeps["workState"]>["runGit"] = (_args, _cwd, timeoutMs) => new Promise((resolve) => { setTimeout(() => resolve({ stdout: null, timedOut: true }), timeoutMs); });
  const { workers, of } = eventsHost(f, {
    workState: { runGit: hangingGit },
    openSession: async (launch) => {
      const session = await f.deps.openSession!(launch);
      return new Proxy(session, {
        get(target, property, receiver) {
          // Its dispose never answers.
          if (property === "dispose") return () => new Promise<void>(() => {});
          const result = Reflect.get(target, property, receiver) as unknown;
          return typeof result === "function" ? (result as (...args: unknown[]) => unknown).bind(target) : result;
        },
      }) as Session;
    },
    onWorkerEnded: (end) => { f.ended.push(end); },
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    const startedMs = Date.now();
    workers.parentMoving("agent-1", 800);
    workers.parentReleased("agent-1", { reason: "explicit_stop", cause: "stopped" });
    const ended = await workers.endWorkersForMove("agent-1");
    const tookMs = Date.now() - startedMs;
    assert.equal(ended.count, 1);
    assert.equal(ended.timedOut, false, "its end finished within the bound");
    assert.ok(tookMs < 800 + 500 + 300, `bounded: ${tookMs} ms`);
    assert.equal(f.ended[0]?.reason, "parent_moved");
    const [item] = endItemOf(workers);
    assert.equal(item!.head, "w1 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.");
    const tail = item!.tail!.split("\n").filter((line) => !line.startsWith("Last step"));
    // The read had what was left of the move's bound, not 5 s: the text says how long.
    const timedOut = tail.find((line) => line.startsWith("Some of its repos"))!;
    assert.match(timedOut, /^Some of its repos could not be read \(timed out after [\d.]+s\)\.$/);
    assert.deepEqual(tail.filter((line) => line !== timedOut), [
      "It made no output in its last turn.",
      "Its files moved with you.",
      "It left work in 1 repo:",
      "  repo workers-ended/w1/scratch, detached HEAD: could not be read",
      "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
      "Next: cd workers-ended/w1/scratch && git status, then finish it yourself.",
    ]);
    assert.ok(existsSync(path.join(f.h.dataDir, "agent-1", "workers-ended", "w1", "scratch", ".git")), "kept, unread: what it holds is unknown");
    await until(() => of("ended").length === 1, "its timeline's end");
    assert.equal(of("ended")[0]!.data.reason, "stopped", "the wire's reasons have no parent_moved");
  } finally {
    f.release();
    // Its own host writes its event log into the fixture's data directory: stop it before that goes.
    await workers.stopAll();
    await f.cleanup();
  }
});

// Open item (a), docs/contracts/worker-migration.md (Tenny, #raft-airwing-1:#23): an end that runs past the move's
// deadline keeps its directory after the pack, on the Computer the agent left. Its item (and the end report the
// server carries to the new Computer) must say so and name the directory, never "Its files moved with you."
test("a move's end that runs past the deadline: its item says its files did not move and names the kept directory there", async () => {
  const f = await fixture();
  // Its git read overruns the move's bound (a hung git that is not stopped in time).
  const slowGit: NonNullable<WorkerHostDeps["workState"]>["runGit"] = (_args, _cwd, timeoutMs) => new Promise((resolve) => { setTimeout(() => resolve({ stdout: null, timedOut: true }), timeoutMs + 1_200); });
  const { workers, of } = eventsHost(f, { workState: { runGit: slowGit }, onWorkerEnded: (end) => { f.ended.push(end); } });
  workers.events.setServerEndReports(true);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    workers.parentMoving("agent-1", 300);
    workers.parentReleased("agent-1", { reason: "explicit_stop", cause: "stopped" });
    const ended = await workers.endWorkersForMove("agent-1");
    assert.equal(ended.timedOut, true, "the move went ahead without it");
    assert.deepEqual(workers.parentInbox.rows("agent-1"), [], "no item yet: the pack would not have it");
    await until(() => workers.parentInbox.rows("agent-1").length === 1, "its late end item", 5_000);
    const [item] = endItemOf(workers);
    assert.equal(item!.head, "w1 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.");
    const tail = item!.tail!.split("\n");
    assert.ok(!tail.includes("Its files moved with you."), item!.tail!);
    assert.equal(tail[0], "It made no output in its last turn.");
    assert.equal(tail[1], "Its files did not move with you: its end finished after your workspace was packed, so its working directory is still on the Computer you moved from, at workers-ended/w1. It is removed there after 7 days.");
    assert.ok(existsSync(path.join(f.h.dataDir, "agent-1", "workers-ended", "w1", "scratch", ".git")), "kept here, on the old Computer");
    // The server carries the same words to the new Computer.
    await until(() => of("ended").length === 1, "its timeline's end", 5_000);
    const report = (of("ended")[0]!.data as { report?: { tail?: string } }).report;
    assert.ok(report?.tail?.includes("Its files did not move with you"), JSON.stringify(report));
  } finally {
    f.release();
    // Its own host writes its event log into the fixture's data directory: stop it before that goes.
    await workers.stopAll();
    await f.cleanup();
  }
});

test("an end it chose, a parent's stop, an agent's stop: a kept working directory is named in the item, the stop's answer, or an item of its own", async () => {
  const f = await fixture();
  try {
    // --done with a repo under its directory: the item waits for the read, and names where it was kept.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const sha = scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Fixed; left on main.\nWorth remembering: nothing" })).status, 200);
    await until(() => f.ended.length === 1, "its end");
    const [done] = endItemOf(f.workers);
    assert.equal(done!.head, "w1 (#general:#7) ended: done.");
    assert.equal(done!.tail, [
      "It made no output in its last turn.",
      "#general:#7 is yours again.",
      `  repo workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed (${sha}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
    ].join("\n"));

    // raft worker stop: its answer names it.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(2) });
    const sha2 = scratchRepo(path.join(f.workerLaunches[1]!.ctx.workingDirectory, "scratch"));
    const stopped = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/stop", { to: "w2" });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.kept, [
      `  repo workers-ended/w2/scratch, branch main: no upstream, 1 commit not pushed (${sha2}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w2 (removed after 7 days).",
    ].join("\n"));
    assert.deepEqual(endItemOf(f.workers, "worker:w2"), [], "no item says it again");

    // The agent stopped (no answer): an item of its own.
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: thread(3) });
    scratchRepo(path.join(f.workerLaunches[2]!.ctx.workingDirectory, "scratch"));
    f.workers.parentReleased("agent-1", { reason: "explicit_stop", cause: "stopped" });
    await until(() => f.ended.length === 3, "the third end");
    const [own] = endItemOf(f.workers, "worker:w3");
    assert.equal(own!.head, "w3 (#general:00000003) was stopped. #general:00000003 is yours again.");
    assert.ok(own!.tail!.endsWith("Its working directory was kept at workers-ended/w3 (removed after 7 days)."), own!.tail!);
    assert.equal(f.workers.parentInbox.rows("agent-1").length, 0, "read already");
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a replayed daemon start finds its end item by the Worker's launch id: another end item of the same Worker (not its restart's) does not count; a record from before launch ids falls back to the row", async () => {
  const f = await fixture();
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    f.workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101 });
    const table = path.join(f.h.dataDir, ".agent-state", "agent-1", "delegations.json");
    const left = JSON.parse(readFileSync(table, "utf8")) as { delegations: Array<{ launchId?: string }> };
    const launchId = left.delegations[0]!.launchId!;
    assert.ok(isWorkerLaunchId(launchId));
    // An earlier item of the same worker:w1 with the restart's summary, but of no launch: not this launch's end.
    new WorkerParentInbox(f.h.dataDir).addItem("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", head: "an older note", summary: "ended: daemon restarted" });
    const first = new WorkerHost(f.deps);
    await first.leftoversHandled;
    assert.deepEqual(queuedIds(first), ["t-1"], "handed back: the summary alone does not make it a replay");
    assert.ok(first.parentInbox.hasLaunchItem("agent-1", launchId));
    // A crash before the record went: the replay finds the launch's item and writes nothing again.
    writeFileSync(table, JSON.stringify(left));
    const second = new WorkerHost(f.deps);
    await second.leftoversHandled;
    assert.equal(second.parentInbox.read("agent-1", "worker:w1")?.items.filter((item) => item.launchId === launchId).length, 1);
    // A record from before launch ids: the row decides, as before.
    const { launchId: _launchId, ...old } = left.delegations[0]!;
    writeFileSync(table, JSON.stringify({ ...left, delegations: [old] }));
    const third = new WorkerHost(f.deps);
    await third.leftoversHandled;
    assert.equal(third.parentInbox.read("agent-1", "worker:w1")?.items.length ?? 0, 0, "nothing new: its row is there");
    assert.ok(!existsSync(table));
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("a Worker that follows an app item (itself, or on its own for a PR it opened) and leaves work in git: its end item says what it left, and the followed line is last (an end it chose, held for the read; one it did not)", async () => {
  const f = await fixture();
  const followedLine = (worker: string, item: string) => new RegExp(`\\n${worker} followed ${item.replace(/[/#]/g, "\\$&")}: its notices come to you again\\.$`);
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
    scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    assert.equal((await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Fixed; left on main.\nWorth remembering: nothing" })).status, 200);
    await until(() => f.ended.length === 1, "its end");
    const [done] = endItemOf(f.workers);
    assert.match(done!.tail!, /\nIts working directory was kept at workers-ended\/w1 \(removed after 7 days\)\.\nw1 followed /);
    assert.match(done!.tail!, followedLine("w1", STAMP_ITEM));

    const OTHER = "app:stamp/github/botiverse/slock#17000";
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2) });
    await until(() => f.workers.listWorkers("agent-1").some((info) => info.name === "w2" && info.state === "running"), "w2 runs");
    assert.equal((await proxyCall(f, worker(f, 1), "POST", "/internal/agent-api/worker/follow", { target: OTHER })).status, 200);
    scratchRepo(path.join(f.workerLaunches[1]!.ctx.workingDirectory, "scratch"));
    f.workers.deliverDelegated("agent-1", { ...inThread("o-1", "00000002"), seq: 102, content: "FAIL please" });
    await until(() => f.ended.length === 2, "w2's end");
    const [failed] = endItemOf(f.workers, "worker:w2");
    assert.match(failed!.head, /^w2 \(#general:00000002\) ended: its turn failed/);
    assert.match(failed!.tail!, /\nNext: cd workers-ended\/w2\/scratch && git status, then commit and push main, or finish it yourself\.\nw2 followed /);
    assert.match(failed!.tail!, followedLine("w2", OTHER));

    // Followed on its own (a PR it opened with Stamp: the notice names its conversation): the same line, under its report.
    const AUTO = "app:stamp/github/botiverse/slock#17001";
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(3) });
    await until(() => f.workers.listWorkers("agent-1").some((info) => info.name === "w3" && info.state === "running"), "w3 runs");
    assert.equal(routedTo(f.workers.deliverDelegated("agent-1", relatedNotice("eeeeeeee-0000-4000-8000-000000000030", "#general:00000003", AUTO))), "w3");
    assert.deepEqual(f.workers.followsOf("agent-1", parseWorkerName("w3")!), [AUTO]);
    scratchRepo(path.join(f.workerLaunches[2]!.ctx.workingDirectory, "scratch"));
    f.workers.deliverDelegated("agent-1", { ...inThread("o-3", "00000003"), seq: 103, content: "FAIL please" });
    await until(() => f.ended.length === 3, "w3's end");
    const [auto] = endItemOf(f.workers, "worker:w3");
    // The PR it opened got a notice: the followed lines say what it said last.
    assert.ok(auto!.tail!.endsWith(`\nNext: cd workers-ended/w3/scratch && git status, then commit and push main, or finish it yourself.\nw3 opened or followed this app item; its notices come to you again.\nLeft open:\n  ${AUTO}: checks failed on 9ed73d5 (08:00Z). See: raft message read --target "agent-event:eeeeeeee"`), auto!.tail!);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("--also, raft worker follow and work left in git: its own tail, then what it left (the end report, or its kept directory), then what it posted under --also, then the followed items last", async () => {
  const f = await fixture();
  try {
    f.server.respond.set("/internal/agent-api/tasks/reply", { ok: true, state: "sent", messageId: "reply-1" });
    // An end it chose, with a repo under its directory (its item waits for the read).
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(1), also: ["#general:#9"] });
    await until(() => f.workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const token = worker(f);
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 9, content: "done here" })).status, 200);
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/worker/follow", { target: STAMP_ITEM })).status, 200);
    const sha = scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    assert.equal((await proxyCall(f, token, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Posted; left on main.\nWorth remembering:\n- nothing" })).status, 200);
    await until(() => f.ended.length === 1, "its end");
    assert.equal(endItemOf(f.workers)[0]!.tail, [
      "It made no output in its last turn.",
      `${thread(1).target} is yours again.`,
      `  repo workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed (${sha}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w1 (removed after 7 days).",
      "It posted under --also: #general:#9 msg=reply-1.",
      `w1 followed ${STAMP_ITEM}: its notices come to you again.`,
    ].join("\n"));

    // One it did not choose (its turn failed): the end report, then the same two lines.
    const OTHER = "app:stamp/github/botiverse/slock#17000";
    f.server.respond.set("/internal/agent-api/tasks/reply", { ok: true, state: "sent", messageId: "reply-2" });
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: thread(2), also: ["#general:#9"] });
    await until(() => f.workers.listWorkers("agent-1").some((info) => info.name === "w2" && info.state === "running"), "w2 runs");
    const token2 = worker(f, 1);
    assert.equal((await proxyCall(f, token2, "POST", "/internal/agent-api/tasks/reply", { channel: "#general", task_number: 9, content: "more" })).status, 200);
    assert.equal((await proxyCall(f, token2, "POST", "/internal/agent-api/worker/follow", { target: OTHER })).status, 200);
    const sha2 = scratchRepo(path.join(f.workerLaunches[1]!.ctx.workingDirectory, "scratch"));
    f.workers.deliverDelegated("agent-1", { ...inThread("o-2", "00000002"), seq: 102, content: "FAIL please" });
    await until(() => f.ended.length === 2, "w2's end");
    const tail = endItemOf(f.workers, "worker:w2")[0]!.tail!.split("\n").filter((line) => !line.startsWith("Last step"));
    assert.deepEqual(tail, [
      "It made no output in its last turn.",
      "It left work in 1 repo:",
      `  repo workers-ended/w2/scratch, branch main: no upstream, 1 commit not pushed (${sha2}), 1 untracked file`,
      "Its working directory was kept at workers-ended/w2 (removed after 7 days).",
      "Next: cd workers-ended/w2/scratch && git status, then commit and push main, or finish it yourself.",
      "It posted under --also: #general:#9 msg=reply-2.",
      `w2 followed ${OTHER}: its notices come to you again.`,
    ]);
  } finally {
    f.release();
    await f.cleanup();
  }
});

test("an ended carries its end report (the item as the parent reads it, and counts) to a server that keeps it; the parent taking the item sends end_report_taken once", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f, { onWorkerEnded: (end) => { f.ended.push(end); } });
  workers.events.setServerEndReports(true);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "go", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const sha = scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    workers.deliverDelegated("agent-1", { ...inTask("t-1"), seq: 101, content: "FAIL please" });
    await until(() => of("ended").length === 1, "its end on the timeline");
    const report = of("ended")[0]!.data.report!;
    const [item] = workers.parentInbox.unreadItems("agent-1");
    assert.deepEqual({ head: report.head, tail: report.tail, summary: report.summary }, { head: item!.head, tail: item!.tail, summary: "ended: turn failed" });
    assert.ok(report.tail!.includes(`1 commit not pushed (${sha})`));
    assert.deepEqual(report.counts, { repos: 1, reposWithWork: 1, unpushed: 1, changed: 0, untracked: 1, kept: true, incomplete: false });
    workers.parentInbox.read("agent-1", "worker:w1");
    workers.parentInbox.read("agent-1", "worker:w1");
    await until(() => of("end_report_taken").length === 1, "taken");
    assert.equal(of("end_report_taken")[0]!.launchId, of("ended")[0]!.launchId);
  } finally {
    f.release();
    // Its own host writes its event log into the fixture's data directory: stop it before that goes.
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a start's end reports from the server: each becomes the parent's item (counts-only ones in words), never one of a launch already here; taking it has its own seq, past any a daemon numbers", async () => {
  const f = await fixture();
  const { workers, of } = eventsHost(f);
  workers.events.setServerEndReports(true);
  try {
    const counts = { repos: 2, reposWithWork: 1, unpushed: 3, changed: 1, untracked: 0, kept: true, incomplete: false };
    const textLaunch = "worker-w4-5f0c1d2e-0000-4000-8000-000000000004";
    const countsLaunch = "worker-w5-5f0c1d2e-0000-4000-8000-000000000005";
    const localLaunch = "worker-w6-5f0c1d2e-0000-4000-8000-000000000006";
    workers.parentInbox.addItem("agent-1", { target: "worker:w6", worker: "w6", object: "#general:#7", launchId: localLaunch, head: "w6 local", summary: "ended: done" });
    const added = workers.addServerEndReports("agent-1", [
      { launchId: textLaunch, worker: "w4", object: "#general:#7", endedAt: "2026-11-26T10:00:00.000Z", reason: "stopped", report: { head: "w4 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.", tail: "Its files moved with you.", summary: "ended: you moved to another Computer", counts } },
      { launchId: countsLaunch, worker: "w5", object: "#general:00000003", endedAt: "2026-11-26T10:00:00.000Z", reason: "turn_failed", report: { counts } },
      { launchId: localLaunch, worker: "w6", object: "#general:#7", endedAt: "2026-11-26T10:00:00.000Z", reason: "done", report: { counts } },
      { launchId: "not-a-launch", worker: "w7", object: "#general:#7", reason: "done", report: { counts } },
    ]);
    assert.equal(added, 2);
    const items = workers.parentInbox.unreadItems("agent-1").filter((each) => each.launchId !== localLaunch);
    assert.deepEqual(items.map((each) => ({ head: each.head, tail: each.tail ?? null, summary: each.summary })), [
      { head: "w4 (#general:#7) ended: you moved to another Computer. #general:#7 is yours again.", tail: "Its files moved with you.", summary: "ended: you moved to another Computer" },
      {
        head: "w5 (#general:00000003) ended: its turn failed. #general:00000003 is yours again.",
        tail: ["It left work in 1 repo: 3 commits not pushed, 1 changed file.", "Its working directory was kept in workers-ended/ (removed after 7 days).", "Next: cd workers-ended/w5 && git status"].join("\n"),
        summary: "ended: turn failed",
      },
    ]);
    workers.parentInbox.read("agent-1", "worker:w4");
    workers.parentInbox.read("agent-1", "worker:w5");
    await until(() => of("end_report_taken").length === 2, "both taken");
    assert.deepEqual(of("end_report_taken").map((event) => [event.launchId, event.seq]).sort(), [[textLaunch, WORKER_EVENT_END_REPORT_TAKEN_SEQ], [countsLaunch, WORKER_EVENT_END_REPORT_TAKEN_SEQ]].sort());
    assert.equal(workers.addServerEndReports("agent-1", [{ launchId: textLaunch, worker: "w4", object: "#general:#7", endedAt: "x", reason: "stopped", report: { counts } }]), 0, "the same report at the next start: already here");
  } finally {
    f.release();
    // Its own host writes its event log into the fixture's data directory: stop it before that goes.
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a daemon start's end item (its Worker's ended went before, or never): its report goes to the server as end_report, numbered past the launch's seqs", async () => {
  const f = await fixture();
  let extra: WorkerHost | undefined;
  try {
    await f.workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const sha = scratchRepo(path.join(f.workerLaunches[0]!.ctx.workingDirectory, "scratch"));
    // What the crashed run numbered is on disk.
    f.workers.events.flush();
    const launchId = f.workers.events.queued("agent-1")[0]!.launchId;
    const next = f.workers.events.nextSeqOf("agent-1", launchId)!;
    const { workers, of } = eventsHost(f);
    extra = workers;
    workers.events.setServerEndReports(true);
    await workers.leftoversHandled;
    await until(() => of("end_report").length === 1, "the report sent");
    const [sent] = of("end_report");
    assert.equal(sent!.launchId, launchId);
    assert.ok(sent!.seq >= next + 16, `past the crashed run's seqs: ${sent!.seq} after ${next}`);
    assert.equal(sent!.data.report.head, "w1 (#general:#7) ended: this Computer's daemon restarted. #general:#7 is yours again.");
    assert.ok(sent!.data.report.tail!.includes(`1 commit not pushed (${sha})`));
    assert.deepEqual(of("ended"), [], "never a second ended");
  } finally {
    f.release();
    await extra?.stopAll();
    await f.cleanup();
  }
});

/** Its three stops: `raft worker stop`, a person's Stop, the parent's release (a stop of the parent). */
const STOPS = ["api", "person", "release"] as const;

async function stopBy(workers: WorkerHost, how: (typeof STOPS)[number]) {
  if (how === "api") return workers.stopWorkerAndWait("agent-1", parseName("w1"), null);
  if (how === "person") assert.equal(await workers.stopByPerson("agent-1", "w1", "alice"), "stopped");
  else workers.parentReleased("agent-1", { reason: "explicit_stop", cause: "stopped" });
  return null;
}

// ── A Worker's end: the order its steps keep (workerEnding.ts) ──

test("every stop queues the hand-back before routing ends (core.ts holds a newer message of the object behind it), and what a stop answers is what its end hands back", async () => {
  for (const how of STOPS) {
    const f = await fixture();
    const ended: WorkerEnded[] = [];
    const atRoutingEnd: Array<{ pending: boolean; delegated: boolean }> = [];
    const held = inTask("t-1");
    const target = formatAgentMessageVisibleTarget(held);
    let workers!: WorkerHost;
    workers = new WorkerHost({
      ...f.deps,
      onWorkerEnded: (end) => { ended.push(end); },
      // The moment routing ends: the object's next delivery is the parent's, and the hand-back must already wait for it.
      onDelegationEnded: (agentId) => { atRoutingEnd.push({ pending: workers.parentInbox.pendingFor(agentId, target, new Set()), delegated: workers.isDelegated(agentId, held) }); },
    });
    try {
      await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
      await until(() => workers.listWorkers("agent-1")[0]?.state === "running", `${how}: it runs`);
      assert.equal(routedTo(workers.deliverDelegated("agent-1", held)), "w1");
      const answered = await stopBy(workers, how);
      await until(() => ended.length === 1, `${how}: its end`);
      assert.deepEqual(atRoutingEnd, [{ pending: true, delegated: false }], how);
      assert.deepEqual(ended[0]!.unfinished.map((each) => each.message_id), ["t-1"], how);
      // The stop's answer is taken before its end, as its end takes it.
      if (answered) assert.deepEqual([answered.unfinished, answered.handBackReads], [ended[0]!.unfinished, ended[0]!.handBackReads], how);
    } finally {
      f.release();
      await workers.stopAll();
      await f.cleanup();
    }
  }
});

test("an end keeps its steps in order: routing ends with the hand-back held, the process goes, then its repos' item, then the hand-back, then it leaves the table, then onWorkerEnded", async () => {
  const f = await fixture();
  const steps: string[] = [];
  let recording = false;
  const step = (name: string) => { if (recording && !steps.includes(name)) steps.push(name); };
  const workers = new WorkerHost({
    ...f.deps,
    onDelegationEnded: () => step("routing_ended"),
    runtimeProcesses: {
      opened: (key, launchId) => f.deps.runtimeProcesses!.opened(key, launchId),
      closed: (key) => { step("process_closed"); f.deps.runtimeProcesses!.closed(key); },
    },
    onParentItem: () => step("end_item"),
    onHandBack: () => step("hand_back"),
    onParentWorkersEnded: (agentId) => { step("left_table"); f.deps.onParentWorkersEnded!(agentId); },
    onWorkerEnded: () => step("worker_ended"),
  });
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    workers.deliverDelegated("agent-1", inTask("t-1"));
    recording = true;
    // Not a stop: the parent's session ended otherwise (`parent_restarted`), so its item waits for its repos' read.
    workers.parentReleased("agent-1", { reason: "runtime_exited", cause: "restarted" });
    assert.deepEqual(steps, ["routing_ended"], "the end's first, synchronous part");
    await until(() => steps.includes("worker_ended"), "its end");
    assert.deepEqual(steps, ["routing_ended", "process_closed", "end_item", "hand_back", "left_table", "worker_ended"]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
