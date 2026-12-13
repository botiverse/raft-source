// A move's hand-back (workerMovedHandBack.ts): packed into the workspace at the
// source's stop, queued again by the next start, wherever it runs.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { message } from "../testing/oarAgentHostHarness";
import { adoptMovedHandBack, packHandBackForMove, WORKER_MOVED_HAND_BACK_FILE, WORKER_MOVED_HAND_BACK_MAX_BYTES } from "./workerMovedHandBack";
import { WorkerParentInbox } from "./workerParentInbox";

const AGENT = "agent-1";
const entry = (id: string, worker = "w1") => ({ message: message(id), worker, object: "#general:#7" });

function withDirs(fn: (dirs: { source: string; target: string }) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-moved-hand-back-"));
  try {
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    mkdirSync(path.join(source, AGENT), { recursive: true });
    mkdirSync(target, { recursive: true });
    fn({ source, target });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ids = (inbox: WorkerParentInbox) => inbox.pendingHandBack(AGENT).map((each) => each.message.message_id);

test("packed at the source (out of its queue), only the workspace moves, the target's start queues them in order and removes the file", () => {
  withDirs(({ source, target }) => {
    const before = new WorkerParentInbox(source);
    before.addHandBack(AGENT, [entry("m-1"), entry("m-2", "w2")]);
    assert.deepEqual(packHandBackForMove(source, AGENT, before), { handBack: 2, items: 0, notes: 0 });
    assert.deepEqual(before.queuedHandBack(AGENT), [], "left the queue");
    assert.deepEqual(new WorkerParentInbox(source).queuedHandBack(AGENT), [], "on disk too");
    // The move carries the workspace, never `.agent-state`.
    cpSync(path.join(source, AGENT), path.join(target, AGENT), { recursive: true });
    const after = new WorkerParentInbox(target);
    assert.deepEqual(adoptMovedHandBack(target, AGENT, after), { handBack: 2, items: 0, notes: 0 });
    assert.deepEqual(ids(after), ["m-1", "m-2"]);
    assert.deepEqual(after.pendingHandBack(AGENT).map((each) => each.worker), ["w1", "w2"]);
    assert.equal(existsSync(path.join(target, AGENT, WORKER_MOVED_HAND_BACK_FILE)), false);
    assert.deepEqual(adoptMovedHandBack(target, AGENT, after), { handBack: 0, items: 0, notes: 0 }, "taken once");
  });
});

test("a cancelled move: the start here takes them back from the workspace (they were not marked handed back)", () => {
  withDirs(({ source }) => {
    const inbox = new WorkerParentInbox(source);
    inbox.addHandBack(AGENT, [entry("m-1")]);
    packHandBackForMove(source, AGENT, inbox);
    assert.equal(adoptMovedHandBack(source, AGENT, inbox).handBack, 1);
    assert.deepEqual(ids(inbox), ["m-1"]);
  });
});

test("one handed back already is not queued again; a second pack before any start keeps the first file's entries first", () => {
  withDirs(({ source }) => {
    const inbox = new WorkerParentInbox(source);
    inbox.addHandBack(AGENT, [entry("m-1")]);
    packHandBackForMove(source, AGENT, inbox);
    inbox.addHandBack(AGENT, [entry("m-2"), entry("m-1")]);
    assert.equal(packHandBackForMove(source, AGENT, inbox).handBack, 2);
    const file = JSON.parse(readFileSync(path.join(source, AGENT, WORKER_MOVED_HAND_BACK_FILE), "utf8")) as { handBack: Array<{ message: { message_id: string } }> };
    assert.deepEqual(file.handBack.map((each) => each.message.message_id), ["m-2", "m-1"], "one entry per id, the newer pack's");
    const fresh = new WorkerParentInbox(source);
    fresh.addHandBack(AGENT, [entry("m-2")]);
    fresh.handedBack(AGENT, "m-2");
    adoptMovedHandBack(source, AGENT, fresh);
    assert.deepEqual(ids(fresh), ["m-1"], "m-2 reached the agent already");
  });
});

test("nothing queued: no file; `.raft` a link out of the workspace: nothing written, they stay queued; another agent's file: dropped", () => {
  withDirs(({ source, target }) => {
    const inbox = new WorkerParentInbox(source);
    assert.deepEqual(packHandBackForMove(source, AGENT, inbox), { handBack: 0, items: 0, notes: 0 });
    assert.equal(existsSync(path.join(source, AGENT, ".raft")), false);

    const outside = path.join(target, "elsewhere");
    mkdirSync(outside);
    symlinkSync(outside, path.join(source, AGENT, ".raft"));
    inbox.addHandBack(AGENT, [entry("m-1")]);
    assert.equal(packHandBackForMove(source, AGENT, inbox).handBack, 0);
    assert.deepEqual(ids(inbox), ["m-1"], "still here, as before");
    assert.equal(existsSync(path.join(outside, "worker-hand-back.json")), false);
    rmSync(path.join(source, AGENT, ".raft"));

    mkdirSync(path.join(source, AGENT, ".raft"));
    writeFileSync(path.join(source, AGENT, WORKER_MOVED_HAND_BACK_FILE), JSON.stringify({ v: 1, agentId: "agent-2", handBack: [entry("x-1")] }));
    const other = new WorkerParentInbox(path.join(target, "fresh"));
    assert.deepEqual(adoptMovedHandBack(source, AGENT, other), { handBack: 0, items: 0, notes: 0 });
    assert.equal(existsSync(path.join(source, AGENT, WORKER_MOVED_HAND_BACK_FILE)), false);
  });
});

// Tenny (#raft-airwing-1:#23): each kind arrives on the target exactly once, the cancelled move's restart included.
test("an unread report item, an unread end item and a --waiting-on note move with the queue: each once on the target; read items stay", () => {
  withDirs(({ source, target }) => {
    const before = new WorkerParentInbox(source);
    before.addHandBack(AGENT, [entry("m-1")]);
    const read = before.addItem(AGENT, { target: "worker:w0", worker: "w0", object: "#general:#5", head: "w0 (#general:#5) ended: done.", summary: "ended: done" });
    before.delivered(AGENT, read.itemId);
    const report = before.addItem(AGENT, { target: "worker:w1", worker: "w1", object: "#general:#7", head: "w1 (#general:#7) reported needs_decision:", quote: "Ship it?", summary: "reported needs_decision" });
    const end = before.addItem(AGENT, { target: "worker:w2", worker: "w2", object: "#general:#8", launchId: "worker-w2-1", head: "w2 (#general:#8) ended: you moved to another Computer.", summary: "ended: you moved to another Computer" });
    before.leaveNote(AGENT, { worker: "w3", targets: ["#general:#9"], endedAt: "2026-11-30T09:00:00.000Z", text: "Waiting on @bob for the key." });
    assert.deepEqual(packHandBackForMove(source, AGENT, before), { handBack: 1, items: 2, notes: 1 });
    assert.deepEqual(before.unreadItems(AGENT), [], "left the source");
    assert.equal(before.noteFor(AGENT, "#general:#9"), null);
    assert.equal(before.launchItems(AGENT, "worker-w2-1").length, 0);

    cpSync(path.join(source, AGENT), path.join(target, AGENT), { recursive: true });
    const after = new WorkerParentInbox(target);
    assert.deepEqual(adoptMovedHandBack(target, AGENT, after), { handBack: 1, items: 2, notes: 1 });
    assert.deepEqual(after.unreadItems(AGENT).map((item) => [item.itemId, item.head]), [[report.itemId, report.head], [end.itemId, end.head]]);
    assert.equal(after.hasLaunchItem(AGENT, "worker-w2-1"), true, "a server end report of that launch is skipped after this");
    assert.equal(after.noteFor(AGENT, "#general:#9")?.text, "Waiting on @bob for the key.");
    assert.deepEqual(ids(after), ["m-1"]);
    // A second start: nothing twice.
    assert.deepEqual(adoptMovedHandBack(target, AGENT, after), { handBack: 0, items: 0, notes: 0 });
    // The same file adopted again (an older copy restored): nothing twice either.
    cpSync(path.join(source, AGENT), path.join(target, AGENT), { recursive: true });
    assert.deepEqual(adoptMovedHandBack(target, AGENT, after), { handBack: 0, items: 0, notes: 0 });
    assert.equal(after.unreadItems(AGENT).length, 2);
    assert.equal(after.rows(AGENT).length, 2);
  });
});

test("a cancelled move: the restart on the old Computer takes each kind back exactly once", () => {
  withDirs(({ source }) => {
    const inbox = new WorkerParentInbox(source);
    inbox.addHandBack(AGENT, [entry("m-1")]);
    const report = inbox.addItem(AGENT, { target: "worker:w1", worker: "w1", object: "#general:#7", head: "w1 (#general:#7) reported needs_parent:", quote: "The key?", summary: "reported needs_parent" });
    inbox.leaveNote(AGENT, { worker: "w3", targets: ["#general:#9"], endedAt: "2026-11-30T09:00:00.000Z", text: "Waiting on @bob." });
    packHandBackForMove(source, AGENT, inbox);
    // The daemon restarted meanwhile: only the disk speaks.
    const restarted = new WorkerParentInbox(source);
    assert.deepEqual(adoptMovedHandBack(source, AGENT, restarted), { handBack: 1, items: 1, notes: 1 });
    assert.deepEqual(restarted.unreadItems(AGENT).map((item) => item.itemId), [report.itemId]);
    assert.deepEqual(ids(restarted), ["m-1"]);
    assert.equal(restarted.noteFor(AGENT, "#general:#9")?.text, "Waiting on @bob.");
    assert.deepEqual(adoptMovedHandBack(source, AGENT, new WorkerParentInbox(source)), { handBack: 0, items: 0, notes: 0 });
  });
});

// Tenny (#raft-airwing-1:#23): adoption reads at most 4 MB, so a pack never writes past it nor overwrites a file it cannot read.
test("a pack that would pass the size adoption reads: nothing written, the entries stay in the record; a file too large to read is left, not overwritten", () => {
  withDirs(({ source }) => {
    const file = path.join(source, AGENT, WORKER_MOVED_HAND_BACK_FILE);
    const half = "x".repeat(Math.ceil(WORKER_MOVED_HAND_BACK_MAX_BYTES * 0.6));
    const big = (id: string) => ({ ...entry(id), message: message(id, { content: half }) });
    // A cancelled move's file no start took yet, merged by the next pack: together they pass the cap.
    const inbox = new WorkerParentInbox(source);
    inbox.addHandBack(AGENT, [big("m-1")]);
    assert.equal(packHandBackForMove(source, AGENT, inbox).handBack, 1);
    const first = readFileSync(file, "utf8");
    inbox.addHandBack(AGENT, [big("m-2")]);
    assert.deepEqual(packHandBackForMove(source, AGENT, inbox), { handBack: 0, items: 0, notes: 0 });
    assert.equal(readFileSync(file, "utf8"), first, "the earlier file is left as it was");
    assert.deepEqual(ids(inbox), ["m-2"], "still here, as on a failed write");
    assert.deepEqual(ids(new WorkerParentInbox(source)), ["m-2"], "on disk too");
    // The start still takes the earlier file.
    assert.equal(adoptMovedHandBack(source, AGENT, inbox).handBack, 1);
    assert.deepEqual(ids(inbox), ["m-2", "m-1"]);

    // A file already past the cap (adoption skips it): a pack does not replace it as if it were empty.
    const large = `${JSON.stringify({ v: 1, agentId: AGENT, handBack: [entry("m-0")], pad: "x".repeat(WORKER_MOVED_HAND_BACK_MAX_BYTES) })}\n`;
    writeFileSync(file, large);
    const other = new WorkerParentInbox(path.join(source, "other"));
    other.addHandBack(AGENT, [entry("m-3")]);
    assert.deepEqual(packHandBackForMove(source, AGENT, other), { handBack: 0, items: 0, notes: 0 });
    assert.equal(readFileSync(file, "utf8"), large, "left as it was");
    assert.deepEqual(ids(other), ["m-3"]);
  });
});
