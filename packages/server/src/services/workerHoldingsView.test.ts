// #22 (docs/contracts/worker-holdings.md): the Workers panel's live rows as a
// viewer reads them. A Worker holding two conversations shows a viewer only
// the ones they read, and never the other one's name; a row of today's
// daemons (no list) reads as before.
import assert from "node:assert/strict";
import type { WorkersSnapshot, WorkersSnapshotRow, WorkersSnapshotWireRow } from "@botiverse/raft-shared";
import { workerRowForViewer, workerRowHoldings, workerRowsObjects, workerWaitingForViewer } from "./workerHoldingsView";

const row = (extra: Partial<WorkersSnapshotRow> = {}): WorkersSnapshotRow => ({ agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task", since: "2026-11-27T10:00:00.000Z", state: "running", ...extra } as WorkersSnapshotRow);
const two = row({ conversations: [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#hr:5be3e1aa", objectKind: "thread" }, { mode: "post", object: "#announcements" }] });

test("the objects to check: each row's first conversation and its holdings, once each; a post-only one is looked up as a channel or thread", () => {
  assert.deepEqual(workerRowsObjects([two, row({ worker: "w2" })]), [
    { object: "#eng:#7", objectKind: "task" },
    { object: "#hr:5be3e1aa", objectKind: "thread" },
    { object: "#announcements", objectKind: "thread" },
  ]);
  assert.deepEqual(workerRowHoldings(row()), [{ mode: "full", object: "#eng:#7", objectKind: "task" }]);
});

test("two holdings: a viewer of one sees only that one, never the other's name; a viewer of none of the first's sees no row", () => {
  const onlyFirst = workerRowForViewer(two, (object) => object === "#eng:#7")!;
  assert.deepEqual(onlyFirst.conversations, [{ mode: "full", object: "#eng:#7", objectKind: "task" }]);
  assert.ok(!JSON.stringify(onlyFirst).includes("#hr:"));
  assert.equal(workerRowForViewer(two, () => true)!.conversations!.length, 3);
  // The row's progress and title are its first conversation's: not shown to a viewer of the second alone.
  assert.equal(workerRowForViewer(two, (object) => object === "#hr:5be3e1aa"), null);
});

test("today's row (no list) reads as before: all or nothing, unchanged", () => {
  const today = row({ progress: { text: "Asked @bob.", at: "2026-11-27T10:00:00.000Z" } });
  assert.equal(workerRowForViewer(today, () => true), today);
  assert.equal(workerRowForViewer(today, () => false), null);
});

test("waiting messages only of conversations the viewer reads (whose sender the row may name)", () => {
  const waiting: WorkersSnapshot["waiting"] = [
    { agentId: "agent-1", object: "#eng:#7", messageId: "m-1", sinceAt: "2026-11-27T10:00:00.000Z", holder: "w1", launchId: "worker-w1-a", from: "alice" },
    { agentId: "agent-1", object: "#hr:5be3e1aa", messageId: "m-2", sinceAt: "2026-11-27T09:00:00.000Z", holder: "w1", launchId: "worker-w1-a", from: "hr-person" },
  ] as WorkersSnapshot["waiting"];
  assert.deepEqual(workerWaitingForViewer(waiting, (object) => object === "#eng:#7")!.map((entry) => entry.messageId), ["m-1"]);
  assert.equal(workerWaitingForViewer(undefined, () => true), undefined);
});

test("a Worker that holds nothing (conversations [], no object) is the parent's: every viewer the panel's gate let in sees it, with no conversation named", () => {
  const { object: _object, objectKind: _objectKind, ...rest } = row({ conversations: [] });
  const nothing = rest as WorkersSnapshotWireRow;
  assert.deepEqual(workerRowHoldings(nothing), []);
  assert.deepEqual(workerRowsObjects([nothing]), []);
  assert.deepEqual(workerRowForViewer(nothing, () => false), nothing);
  // Only post-only conversations: still no full one; each one shown only to its readers.
  const posts = { ...nothing, conversations: [{ mode: "post", object: "#announcements" }, { mode: "post", object: "#hr-private" }] } as WorkersSnapshotWireRow;
  assert.deepEqual(workerRowForViewer(posts, (object) => object === "#announcements")!.conversations, [{ mode: "post", object: "#announcements" }]);
});
