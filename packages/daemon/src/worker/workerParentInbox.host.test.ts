// Worker v1, through a WorkerHost (moved from workerHost.test.ts): the parent's
// `worker:<name>` items (workerParentInbox.ts): progress lines, reports that
// wake the parent, the travelling note.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { formatConcreteMessagesRuntimeInput } from "../agentRuntimeInput";
import { getDriver } from "../drivers/index";
import { WorkerParentInbox } from "./workerParentInbox";
import path from "node:path";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { message, until } from "../testing/oarAgentHostHarness";
import { parseDelegationObject } from "./delegationTable";
import { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";
import { WorkerItemWake } from "./workerItemWake";
import { fixture, inSource, inTask, parseName, proxyCall, SOURCE, task7, worker } from "../testing/workerHost.fixture";

// ── Phase 2a: hand-back, end items, the travelling note ──

test("a Worker's progress line: one per Worker, a new one replaces it, never an unread row, never erasing a report; read once, on disk, gone when it ends", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-parent-inbox-"));
  let clock = Date.parse("2026-11-22T10:00:00.000Z");
  try {
    const inbox = new WorkerParentInbox(dataDir, () => clock);
    const w1 = { target: "worker:w1", worker: "w1", object: "#general:#7" };
    assert.equal(inbox.setProgress("agent-1", { ...w1, text: "Drafting the plan." }).replaced, false, "its first");
    assert.deepEqual(inbox.rows("agent-1"), [], "a progress line is no unread row");
    clock += 60_000;
    // A report waits unread; a later progress line replaces only the progress line.
    inbox.addItem("agent-1", { ...w1, head: "w1 (#general:#7) reported needs_parent:", quote: "I need the password.", summary: "reported needs_parent" });
    clock += 60_000;
    assert.equal(inbox.setProgress("agent-1", { ...w1, text: "@bob moved the window to Sunday." }).replaced, true);
    assert.equal(inbox.setProgress("agent-1", { target: "worker:w2", worker: "w2", object: "#ops:5be3e1aa", text: "Asked @alice." }).replaced, false, "one per Worker");
    assert.deepEqual(inbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "reported needs_parent" }], "the report still waits; nothing for w2");
    assert.equal(new WorkerParentInbox(dataDir).progressOf("agent-1", "worker:w1")?.text, "@bob moved the window to Sunday.", "on disk");
    // A read: the report, then the latest progress line in its place by time.
    const page = inbox.read("agent-1", "worker:w1")!;
    assert.deepEqual(page.items.map((item) => [item.head, item.quote ?? null]), [
      ["w1 (#general:#7) reported needs_parent:", "I need the password."],
      ["w1 (#general:#7) progress:", "@bob moved the window to Sunday."],
    ]);
    assert.deepEqual(inbox.read("agent-1", "worker:w1")!.items, [], "seen once");
    assert.equal(inbox.progressOf("agent-1", "worker:w1")?.text, "@bob moved the window to Sunday.", "the list still has it");
    // A progress line alone is read too (no 404), and a newer one shows again.
    assert.deepEqual(inbox.read("agent-1", "worker:w2")!.items.map((item) => item.summary), ["reported progress"]);
    clock += 60_000;
    inbox.setProgress("agent-1", { ...w1, text: "Plan posted; waiting on @bob." });
    assert.deepEqual(inbox.read("agent-1", "worker:w1")!.items.map((item) => item.quote), ["Plan posted; waiting on @bob."]);
    inbox.clearProgress("agent-1", "worker:w1");
    assert.equal(inbox.progressOf("agent-1", "worker:w1"), null);
    assert.equal(new WorkerParentInbox(dataDir).progressOf("agent-1", "worker:w1"), null, "gone from disk too");
    inbox.forgetParent("agent-1");
    assert.equal(inbox.progressOf("agent-1", "worker:w2"), null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("report --kind progress through the proxy: no item, no wake, the list shows the latest with its age, telemetry says replaced; it goes with the Worker's end", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let handBacks = 0;
  const workers = new WorkerHost({ ...f.deps, recordEvent: (name, attrs) => { events.push({ name, attrs }); }, onHandBack: () => { handBacks += 1; } });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const framesBefore = f.h.frames.length;
    const report = (kind: string, text: string) => proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/report", { kind, text });
    assert.deepEqual([(await report("progress", "Drafting the plan.")).status], [200]);
    assert.deepEqual([(await report("needs_parent", "I need the staging DB password.")).status], [200]);
    const second = await report("progress", "@bob moved the window to Sunday; replanning.");
    assert.deepEqual([second.status, second.json], [200, { parentHandle: "oar-agent" }]);
    // Not a wake: no row of its own (only the report's), nothing sent for the parent, nothing handed to it.
    assert.deepEqual(workers.parentInbox.rows("agent-1"), [{ target: "worker:w1", unread: 1, object: "#general:#7", summary: "reported needs_parent" }]);
    assert.equal(f.h.frames.length, framesBefore, "nothing reported for the parent");
    assert.equal(handBacks, 0);
    assert.deepEqual(workers.parentInbox.pendingHandBack("agent-1"), []);
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.reported").map((event) => [event.attrs.kind, event.attrs.replaced]), [
      ["progress", false],
      ["needs_parent", undefined],
      ["progress", true],
    ]);
    // list: the latest line, with its age.
    const row = ((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/worker/list")).json.workers as Array<{ progress: { text: string; ageMs: number } | null }>)[0]!;
    assert.equal(row.progress?.text, "@bob moved the window to Sunday; replanning.");
    assert.ok(typeof row.progress?.ageMs === "number" && row.progress.ageMs >= 0);
    // The parent reads worker:w1: the report and the latest progress line, never the first one.
    const read = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/inbox/read", { target: "worker:w1" });
    assert.deepEqual((read.json.entries as Array<{ worker_item: { head: string; quote: string } }>).map((entry) => [entry.worker_item.head, entry.worker_item.quote]), [
      ["w1 (#general:#7) reported needs_parent:", "I need the staging DB password."],
      ["w1 (#general:#7) progress:", "@bob moved the window to Sunday; replanning."],
    ]);
    // Its end takes the progress line with it.
    assert.equal((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/stop", { to: "w1" })).status, 200);
    await until(() => events.some((event) => event.name === "daemon.worker.ended"), "its end");
    assert.equal(workers.parentInbox.progressOf("agent-1", "worker:w1"), null);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker's report and end wake its running parent with the item as inbox read prints it, read once taken; a progress line wakes nothing", async () => {
  const f = await fixture();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  let wake: WorkerItemWake | null = null;
  // As core.ts wires it: each new item, and each parent commit, flushes the items.
  const workers = new WorkerHost({ ...f.deps, onParentItem: (agentId) => wake?.flush(agentId), recordEvent: (name, attrs) => { events.push({ name, attrs }); } });
  wake = new WorkerItemWake({
    inbox: () => workers.parentInbox,
    running: (agentId) => f.h.host.getRunningAgentIds().includes(agentId),
    deliver: (agentId, text) => f.h.host.deliverWorkerItem(agentId, text),
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    const report = (kind: string, text: string) => proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/report", { kind, text });
    const parentInputs = () => f.h.inputs.filter((input) => input.includes("[target=worker:w1 "));
    const turnsBefore = f.h.framesOf("agent:turn:ended").length;
    // A progress line: no input for the parent, no turn.
    assert.equal((await report("progress", "Drafting the plan.")).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(parentInputs(), [], "a progress line wakes nothing");
    assert.equal(f.h.framesOf("agent:turn:ended").length, turnsBefore);
    // A waking report: the parent's next input is the item, as raft inbox read prints it; then it is read.
    assert.equal((await report("needs_parent", "I need the staging DB password.")).status, 200);
    await until(() => parentInputs().length === 1, "the parent woken by the report");
    assert.match(parentInputs()[0]!, /^\[target=worker:w1 msg=[0-9a-f]{8} time=[^\]]+ type=system\] w1 \(#general:#7\) reported needs_parent:\n  │ I need the staging DB password\.\nw1 still holds #general:#7\. Answer it: raft worker send "#general:#7"$/u);
    await until(() => workers.parentInbox.rows("agent-1").length === 0, "the item read once taken");
    await until(() => events.some((event) => event.name === "daemon.worker.parent_woken"), "its telemetry");
    const woken = events.find((event) => event.name === "daemon.worker.parent_woken")!.attrs;
    assert.deepEqual([woken.agentId, woken.worker, woken.item, woken.kind, typeof woken.wait_ms], ["agent-1", "w1", "report", "needs_parent", "number"]);
    // A later flush (the parent's next commit) does not hand it over again.
    wake.flush("agent-1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(parentInputs().length, 1, "once");
    // Its read shows no item again, only the progress line it has not seen.
    assert.deepEqual(workers.parentInbox.read("agent-1", "worker:w1")!.items.map((item) => item.summary), ["reported progress"]);
    // Its end wakes the parent too.
    const endAnswer = await proxyCall(f, worker(f), "POST", "/internal/agent-api/worker/end", { how: "done", text: "Plan posted.\nWorth remembering: nothing" });
    assert.deepEqual([endAnswer.status, endAnswer.json.error], [200, undefined]);
    await until(() => parentInputs().length === 2, "the parent woken by the end");
    assert.match(parentInputs()[1]!, /\] w1 \(#general:#7\) ended: done\.\n  │ Plan posted\.\n  │ Worth remembering: nothing\n#general:#7 is yours again\.$/u);
    await until(() => events.filter((event) => event.name === "daemon.worker.parent_woken").length === 2, "the end's telemetry");
    assert.deepEqual(events.filter((event) => event.name === "daemon.worker.parent_woken").map((event) => [event.attrs.item, event.attrs.kind]), [["report", "needs_parent"], ["end", undefined]]);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker item the parent could not take waits on disk and goes once its next session runs", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-item-wake-"));
  try {
    const inbox = new WorkerParentInbox(dataDir);
    inbox.addItem("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", head: "w1 (#general:#7) ended: daemon restarted.", summary: "ended: daemon restarted" });
    let running = false;
    const delivered: string[] = [];
    let take = true;
    const wake = new WorkerItemWake({
      inbox: () => inbox,
      running: () => running,
      deliver: async (_agentId, text) => { if (!take) return false; delivered.push(text); return true; },
    });
    wake.flush("agent-1");
    assert.equal(delivered.length, 0, "not running: it waits");
    running = true;
    take = false;
    wake.flush("agent-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(new WorkerParentInbox(dataDir).unreadItems("agent-1").length, 1, "not taken: still unread, on disk");
    take = true;
    // The daemon restarts: the item is read from disk and goes with the next session.
    const after = new WorkerParentInbox(dataDir);
    const next = new WorkerItemWake({ inbox: () => after, running: () => true, deliver: async (_agentId, text) => { delivered.push(text); return true; } });
    next.flush("agent-1");
    next.flush("agent-1");
    await until(() => after.unreadItems("agent-1").length === 0, "taken");
    assert.equal(delivered.length, 1, "once");
    assert.match(delivered[0]!, /\] w1 \(#general:#7\) ended: daemon restarted\.$/u);
    assert.deepEqual(new WorkerParentInbox(dataDir).rows("agent-1"), [], "read on disk");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a Worker's waiting note goes with each message of its object (its source thread too) until one is seen whole, and renders under it", async () => {
  const f = await fixture();
  try {
    const object = parseDelegationObject(task7);
    assert.ok(object.ok);
    f.workers.leaveNoteForParent("agent-1", parseName("w1"), object.object, "Asked @alice whether Saturday 02:00 works.");
    // Another conversation: no note.
    assert.equal(f.workers.parentInbox.withNote("agent-1", message("c-1")).worker_note, undefined);
    const first = f.workers.parentInbox.withNote("agent-1", inSource("s-9"));
    assert.equal(first.worker_note?.text, "Asked @alice whether Saturday 02:00 works.");
    // Attaching it is not seeing it (a notice may only preview the message).
    assert.equal(f.workers.parentInbox.withNote("agent-1", inTask("t-9")).worker_note?.text, "Asked @alice whether Saturday 02:00 works.");
    const rendered = formatConcreteMessagesRuntimeInput([{ ...first, timestamp: "2026-11-21T10:30:00.000Z" }], getDriver("grok"));
    assert.match(rendered, new RegExp(`\\n  \\(w1 left a note when it ended at \\d\\d:\\d\\dZ: Asked @alice whether Saturday 02:00 works\\.\\)`));
    assert.equal(f.workers.parentInbox.noteSeen("agent-1", "#general:#7"), true);
    assert.equal(f.workers.parentInbox.withNote("agent-1", inSource("s-10")).worker_note, undefined, "seen once: gone for the whole object");
    assert.equal(f.workers.parentInbox.noteSeen("agent-1", "#general:#7"), false);
  } finally {
    await f.cleanup();
  }
});

test("through the proxy: the parent's task read, message read or inbox read of the object shows the note under its newest message, once", async () => {
  const f = await fixture();
  try {
    const object = parseDelegationObject(task7);
    assert.ok(object.ok);
    const leave = () => f.workers.leaveNoteForParent("agent-1", parseName("w1"), object.object, "Asked @alice.");
    const page = { ok: true, messages: [{ message_id: "a" }, { message_id: "b" }] };
    f.server.respond.set("/internal/agent-api/tasks/read", page);
    f.server.respond.set("/internal/agent-api/history", page);
    f.server.respond.set("/internal/agent-api/inbox/read", { ok: true, kind: "conversation", target: "#general:#7", entries: [{ message_id: "a" }] });
    const notes = (json: Record<string, unknown>, list = "messages") => (json[list] as Array<{ worker_note?: { text: string } }>).map((each) => each.worker_note?.text ?? null);
    leave();
    // Another conversation's read: nothing, and the note stays.
    assert.deepEqual(notes((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/history?channel=%23random")).json), [null, null]);
    assert.deepEqual(notes((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/tasks/read?channel=%23general&task_number=7")).json), [null, "Asked @alice."]);
    assert.deepEqual(notes((await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/tasks/read?channel=%23general&task_number=7")).json), [null, null], "once");
    leave();
    assert.deepEqual(notes((await proxyCall(f, f.parentLaunch.token, "GET", `/internal/agent-api/history?channel=${encodeURIComponent(`#general:${SOURCE.slice(0, 8)}`)}`)).json), [null, "Asked @alice."], "its source thread");
    leave();
    assert.deepEqual(notes((await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/inbox/read", { target: "#general:#7" })).json, "entries"), ["Asked @alice."]);
    assert.equal(f.workers.parentInbox.noteFor("agent-1", "#general:#7"), null);
  } finally {
    await f.cleanup();
  }
});

test("the parent inbox: a hand-back waiting holds its conversation (not one already issued); a deleted parent's record goes", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-parent-inbox-"));
  try {
    const inbox = new WorkerParentInbox(dataDir);
    inbox.addHandBack("agent-1", [{ message: inTask("t-1"), worker: "w1", object: "#general:#7" }]);
    inbox.addItem("agent-1", { target: "worker:w1", worker: "w1", object: "#general:#7", head: "w1 ended.", summary: "ended: process exited" });
    assert.equal(inbox.pendingFor("agent-1", "#general:#7", new Set()), true);
    assert.equal(inbox.pendingFor("agent-1", "#general:#7", new Set(["t-1"])), false, "issued: on its way");
    assert.equal(inbox.pendingFor("agent-1", "#general", new Set()), false);
    inbox.forgetParent("agent-1");
    assert.deepEqual(inbox.pendingHandBack("agent-1"), []);
    assert.deepEqual(new WorkerParentInbox(dataDir).pendingHandBack("agent-1"), [], "gone from disk too");
    assert.deepEqual(new WorkerParentInbox(dataDir).rows("agent-1"), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
