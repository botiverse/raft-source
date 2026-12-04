// #22 part 6, Tenny's condition: a daemon rolled back to before holdings
// (part 1's parent, eb93e8a169) starts on the delegations.json this daemon
// writes, with a Worker that held two conversations, and runs its WHOLE
// hand-back, not only its reader: every unfinished message must come back to
// the parent, and nothing may throw.
//
// How the older code runs here (reliable in CI, which has no git history):
// - its delegation table is `delegationTable.eb93e8a169.fixture.ts`, `git show
//   eb93e8a169:packages/daemon/src/worker/delegationTable.ts` byte for byte
//   (pinned below by its sha256), beside this one so its imports are the same;
// - its start's hand-back (WorkerHost's constructor loop, `leftoverEnded`, and
//   `handleLeftovers`' release) and WorkerEnding's `addEndItem` /
//   `releaseHandBack` are copied below from that commit, `this.` replaced by
//   the values they read; nothing else is changed;
// - the parent's inbox (workerParentInbox.ts), handBackReadsOf
//   (workerLaunchConfig.ts) are unchanged since that commit, so the current
//   modules are that daemon's.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatWorkerEndItem,
  formatWorkerEndReport,
  workerEndItemSummary,
  type AgentMessage,
  type WorkerEndItemReason,
  type WorkerFollowedItem,
  type WorkerHandBackRead,
  type WorkerLastStep,
  type WorkerWorkState,
} from "@botiverse/raft-shared";
import { agentStateFile } from "../agentStateFiles";
import { DelegationTable, type TaskTarget, type ThreadTarget } from "./delegationTable";
import { DelegationTable as OlderDelegationTable, type Delegation as OlderDelegation, type DelegationObject as OlderDelegationObject } from "./delegationTable.eb93e8a169.fixture";
import { withEndLines, type AlsoGrant } from "./workerEnding";
import { parseWorkerName, type WorkerName } from "./workerIdentity";
import { handBackReadsOf } from "./workerLaunchConfig";
import { WorkerParentInbox } from "./workerParentInbox";

const OLDER_TABLE_SHA256 = "f3b6694d44da1a9592755f2a5b8a9f40058ca3cd0edd087c41e3fdbf1680fbc9";

const name = (value: string) => parseWorkerName(value)!;
const at = (n: number) => `2026-11-27T10:00:${String(n).padStart(2, "0")}.000Z`;
/** A delivered message of `#general:<short>` (a task's when `task`), with its seq. */
function message(id: string, short: string, seq: number, task?: number): AgentMessage {
  return {
    message_id: id, seq, channel_type: "thread", channel_name: `thread-${short}`, parent_channel_name: "general", parent_channel_type: "channel",
    sender_name: "richard", sender_type: "human", content: `message ${id}`, timestamp: at(seq % 60),
    ...(task !== undefined ? { task_conversation_number: task } : {}),
  } as AgentMessage;
}

/**
 * The older daemon's start, as at eb93e8a169: WorkerHost's constructor loop
 * over `leftovers()`, then `handleLeftovers`' release of each item and
 * hand-back (its repos' read left out: there are no Worker directories here).
 */
function olderDaemonStart(dataDir: string, parentInbox: WorkerParentInbox, onHandBack: (parentAgentId: string) => void): void {
  const delegations = new OlderDelegationTable(dataDir);
  const recordEvent = (_name: string, _attrs: Record<string, unknown>, _status?: string) => {};
  // ── WorkerEnding.addEndItem / releaseHandBack (workerEnding.ts at eb93e8a169) ──
  const addEndItem = (
    parentAgentId: string,
    worker: WorkerName,
    object: OlderDelegationObject,
    itemReason: WorkerEndItemReason,
    handedBack: number,
    olderNotHandedBack: { count: number; read: WorkerHandBackRead } | null,
    report: { workState: WorkerWorkState | null; lastStep: WorkerLastStep | null },
    launchId: string | null,
    followed: readonly WorkerFollowedItem[] = [],
    grant: AlsoGrant | null = null,
  ) => {
    const item = parentInbox.addItem(parentAgentId, {
      target: `worker:${worker}`,
      worker,
      object: object.target,
      ...(launchId ? { launchId } : {}),
      head: formatWorkerEndItem({ worker, object: object.target, reason: itemReason, handedBack, olderNotHandedBack }),
      // The app items it followed are the parent's again: the last line (handBack's too).
      tail: withEndLines(formatWorkerEndReport({ object: object.target, workState: report.workState, lastStep: report.lastStep, filesMoved: itemReason.kind === "parent_moved" }), worker, followed, grant),
      summary: workerEndItemSummary(itemReason),
    });
    return item;
  };
  const releaseHandBack = (parentAgentId: string, worker: WorkerName, handedBack: number): void => {
    if (parentInbox.releaseHandBack(parentAgentId, worker) && handedBack > 0) onHandBack(parentAgentId);
  };
  // ── WorkerHost.leftoverEnded (workerHost.ts at eb93e8a169) ──
  const leftoverEnded = (parentAgentId: string, delegation: OlderDelegation): boolean => {
    if (delegation.launchId) return parentInbox.hasLaunchItem(parentAgentId, delegation.launchId);
    return parentInbox.hasItem(parentAgentId, `worker:${delegation.worker}`, workerEndItemSummary({ kind: "daemon_restarted" }));
  };
  // ── WorkerHost's constructor (workerHost.ts at eb93e8a169) ──
  const ended: Array<{ parentAgentId: string; delegation: OlderDelegation; itemId: string; handedBack: number; older: { count: number; read: WorkerHandBackRead } | null; lastStep: WorkerLastStep | null }> = [];
  for (const { parentAgentId, delegations: rows } of delegations.leftovers()) {
    for (const delegation of rows) {
      const unfinished = delegation.unfinished ?? [];
      // Its progress line ended with it (a crash left it on disk): read for its item first.
      const progress = parentInbox.progressOf(parentAgentId, `worker:${delegation.worker}`);
      parentInbox.clearProgress(parentAgentId, `worker:${delegation.worker}`);
      // Handed back by a start that stopped before removing the record: its end item is written last, so
      // with it there everything is (a name is never given twice). Without it, addHandBack skips the
      // message ids already queued or handed back.
      if (leftoverEnded(parentAgentId, delegation)) continue;
      // The cap kept the newest: the rest are named in the item, read from just before the first of them.
      const dropped = delegation.olderDropped;
      const older = dropped ? { count: dropped.count, read: handBackReadsOf([dropped.first])[0] ?? null } : null;
      if (dropped) {
        recordEvent("daemon.worker.handback_capped", { agentId: parentAgentId, worker: delegation.worker, dropped_count: dropped.count, handed_back_count: unfinished.length }, "error");
      }
      const lastStep: WorkerLastStep | null = progress ? { progress: { text: progress.text, at: progress.createdAt }, doing: null } : delegation.endReport?.lastStep ?? null;
      const olderNotHandedBack = older?.read ? { count: older.count, read: older.read } : null;
      parentInbox.holdHandBack(parentAgentId, delegation.worker);
      parentInbox.addHandBack(parentAgentId, unfinished.map((message) => ({ message, worker: delegation.worker, object: delegation.object.target })));
      const item = addEndItem(parentAgentId, delegation.worker, delegation.object, { kind: "daemon_restarted" }, unfinished.length, olderNotHandedBack, { workState: delegation.endReport?.workState ?? null, lastStep }, delegation.launchId ?? null, OlderDelegationTable.followedItemsOf(delegation), delegation);
      parentInbox.holdItem(parentAgentId, item.itemId);
      ended.push({ parentAgentId, delegation, itemId: item.itemId, handedBack: unfinished.length, older: olderNotHandedBack, lastStep });
    }
    delegations.removeLeftover(parentAgentId);
  }
  // ── WorkerHost.handleLeftovers (workerHost.ts at eb93e8a169), without its repos' read ──
  for (const each of ended) {
    const { parentAgentId, delegation } = each;
    const workState = delegation.endReport?.workState ?? null;
    parentInbox.amendItem(parentAgentId, each.itemId, { tail: withEndLines(formatWorkerEndReport({ object: delegation.object.target, workState, lastStep: each.lastStep }), delegation.worker, OlderDelegationTable.followedItemsOf(delegation), delegation) });
    parentInbox.releaseItem(parentAgentId, each.itemId);
    releaseHandBack(parentAgentId, delegation.worker, each.handedBack);
  }
}

test("the older daemon's table is eb93e8a169's, byte for byte", () => {
  const copy = readFileSync(path.join(import.meta.dirname, "delegationTable.eb93e8a169.fixture.ts"));
  assert.equal(createHash("sha256").update(copy).digest("hex"), OLDER_TABLE_SHA256);
});

test("a rollback: the older daemon's whole hand-back on this daemon's file, with a Worker of two conversations, hands every unfinished message back and throws nothing", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "raft-older-daemon-"));
  try {
    // This daemon's run: w1 holds thread #general:aaaa0001, then task #general:#7 (asked in #general:5ca1ab1e),
    // and may post in #announcements; w2 holds one thread; w3 holds none. Each has unfinished messages, and the
    // daemon crashes (the table's file is what is left).
    const table = new DelegationTable(dataDir);
    const [w1, w2, w3] = [name("w1"), name("w2"), name("w3")];
    table.addWorker("agent-1", { worker: w1, since: at(1), launchId: "worker-w1-11111111-1111-4111-8111-111111111111" }, [
      { worker: w1, mode: "full", object: { kind: "thread", target: "#general:aaaa0001" as ThreadTarget }, since: at(1) },
      { worker: w1, mode: "post", object: { kind: "post", target: "#announcements" }, since: at(1) },
    ]);
    table.addHolding("agent-1", w1, { worker: w1, mode: "full", object: { kind: "task", target: "#general:#7" as TaskTarget, sourceThread: "#general:5ca1ab1e" as ThreadTarget }, since: at(2) });
    table.addWorker("agent-1", { worker: w2, since: at(3), launchId: "worker-w2-22222222-2222-4222-8222-222222222222" }, [
      { worker: w2, mode: "full", object: { kind: "thread", target: "#general:bbbb0002" as ThreadTarget }, since: at(3) },
    ]);
    table.addWorker("agent-1", { worker: w3, since: at(4), launchId: "worker-w3-33333333-3333-4333-8333-333333333333" });
    const w1Messages = [message("a-1", "aaaa0001", 101), message("t-1", "7a7a0007", 102, 7), message("a-2", "aaaa0001", 103), message("t-2", "7a7a0007", 104, 7)];
    table.setUnfinished("agent-1", w1, w1Messages);
    table.setUnfinished("agent-1", w2, [message("b-1", "bbbb0002", 201)]);
    const file = agentStateFile(dataDir, "agent-1", "delegations.json");
    assert.ok(existsSync(file));

    // The older daemon starts on it.
    const parentInbox = new WorkerParentInbox(dataDir);
    const flushed: string[] = [];
    assert.doesNotThrow(() => olderDaemonStart(dataDir, parentInbox, (agent) => { flushed.push(agent); }));

    // Every unfinished message comes back, each once.
    const back = parentInbox.pendingHandBack("agent-1").map((entry) => entry.message.message_id);
    assert.deepEqual([...back].sort(), ["a-1", "a-2", "b-1", "t-1", "t-2"]);
    assert.equal(new Set(back).size, back.length, "none twice");
    assert.ok(flushed.length > 0, "the parent is told to take them");
    // One end item per Worker that held a conversation; w3, which held none, is skipped (design §9.3).
    // `read` takes what is unread: each Worker's items once.
    const heads = (worker: string) => parentInbox.read("agent-1", `worker:${worker}`)?.items.map((item) => item.head) ?? [];
    const w1Heads = heads("w1");
    assert.equal(w1Heads.length, 1);
    assert.equal(w1Heads[0], "w1 (#general:aaaa0001) ended: this Computer's daemon restarted. #general:aaaa0001 is yours again; 4 messages it had not handled come to you next, as messages.");
    assert.equal(heads("w2").length, 1);
    assert.deepEqual(heads("w3"), []);
    assert.equal(existsSync(file), false, "its record went once handed back");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
