// Worker v1: the Workers panel's snapshot (docs/contracts/worker-snapshot.md):
// the strict schema, the caps, the one-line cut and the nudge's digest.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  capWorkersSnapshot,
  capWorkersSnapshotRows,
  runningWorkersByAgent,
  workersSnapshotOmittedFrom,
  safeParseWorkersSnapshot,
  WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT,
  WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE,
  WORKERS_SNAPSHOT_TEXT_MAX_CHARS,
  workersRowsDigest,
  workersSnapshotText,
  type WorkersSnapshotRow,
} from "./workersSnapshot";

const row = (overrides: Partial<WorkersSnapshotRow> = {}): WorkersSnapshotRow => ({
  agentId: "agent-1",
  worker: "w1",
  object: "#eng:#7",
  objectKind: "task",
  since: "2026-11-23T10:00:00.000Z",
  state: "running",
  ...overrides,
});
const snapshot = (workers: unknown[]) => ({ protocolVersion: 1, reportedAt: "2026-11-23T10:05:00.000Z", workers });

test("the snapshot schema reads the fields it names", () => {
  const full = row({
    taskTitle: "Plan the DB migration",
    runtime: "claude",
    model: "claude-opus-5-5",
    rule: "task conversations always go out",
    progress: { text: "@bob moved the window to Sunday.", at: "2026-11-23T10:04:00.000Z" },
  });
  const parsed = safeParseWorkersSnapshot(snapshot([full, row({ worker: "w2", object: "#ops:5be3e1aa", objectKind: "thread", state: "starting", model: null, rule: null, progress: null })]));
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data.workers[0], full);
});

test("strict: a field it does not name (a brief, a directory, a pid) drops the snapshot whole; so does text over its limit or on two lines", () => {
  for (const extra of [{ brief: "x" }, { workingDirectory: "/home/x" }, { pid: 12 }]) {
    assert.equal(safeParseWorkersSnapshot(snapshot([{ ...row(), ...extra }])).success, false, Object.keys(extra)[0]);
  }
  assert.equal(safeParseWorkersSnapshot({ ...snapshot([row()]), extra: 1 }).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row({ rule: "x".repeat(WORKERS_SNAPSHOT_TEXT_MAX_CHARS + 1) })])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row({ rule: "two\nlines" })])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row({ worker: "../x" })])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row({ object: "#eng #7" })])).success, false);
  assert.equal(safeParseWorkersSnapshot(snapshot([row({ model: "a model with spaces" })])).success, false);
});

test("the one-line cut: whitespace folded, at most the limit with …, nothing left is null", () => {
  assert.equal(workersSnapshotText("  tasks\n  go   out "), "tasks go out");
  const cut = workersSnapshotText("y".repeat(300))!;
  assert.equal(cut.length, WORKERS_SNAPSHOT_TEXT_MAX_CHARS);
  assert.ok(cut.endsWith("…"));
  assert.equal(workersSnapshotText(" \n "), null);
  assert.equal(workersSnapshotText(null), null);
});

test("caps: only assigned agents, one row per Worker name, per-agent and per-machine limits, deterministic order", () => {
  const rows = [
    row({ agentId: "agent-b", worker: "w10" }),
    row({ agentId: "agent-b", worker: "w2" }),
    row({ agentId: "agent-a", worker: "w1" }),
    row({ agentId: "agent-a", worker: "w1", object: "#dup:#1" }),
    row({ agentId: "agent-x", worker: "w1" }),
  ];
  const kept = capWorkersSnapshotRows(rows, new Set(["agent-a", "agent-b"]));
  assert.deepEqual(kept.map((each) => `${each.agentId}/${each.worker}`), ["agent-a/w1", "agent-b/w2", "agent-b/w10"]);
  assert.equal(kept[0]!.object, "#eng:#7", "the first row of a name wins");
  const many = Array.from({ length: WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 10 }, (_, index) => row({ worker: `w${index + 1}` }));
  assert.equal(capWorkersSnapshotRows(many, new Set(["agent-1"])).length, WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT);
  const agents = Math.ceil(WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE / WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT) + 1;
  const machine = Array.from({ length: agents }, (_, agent) => Array.from({ length: WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT }, (_, index) => row({ agentId: `agent-${agent}`, worker: `w${index + 1}` }))).flat();
  assert.equal(capWorkersSnapshotRows(machine, new Set(machine.map((each) => each.agentId))).length, WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE);
});

test("an agent running 30 Workers keeps all 30 (the panel once showed w1–w10 of 23)", () => {
  const rows = Array.from({ length: 30 }, (_, index) => row({ worker: `w${index + 1}` }));
  const kept = capWorkersSnapshotRows(rows, new Set(["agent-1"]));
  assert.deepEqual(kept.map((each) => each.worker), rows.map((each) => each.worker));
});

test("#38: the caps say what they dropped, per agent: rows past the per-agent cap, and an agent late in id order that the per-machine cap left with none", () => {
  const many = Array.from({ length: WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 7 }, (_, index) => row({ worker: `w${index + 1}` }));
  const perAgent = capWorkersSnapshot(many, new Set(["agent-1"]));
  assert.equal(perAgent.kept.length, WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT);
  assert.equal(perAgent.kept.at(-1)!.worker, `w${WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT}`, "the lowest names are kept");
  assert.deepEqual(perAgent.omitted, { "agent-1": 7 });
  // Full agents fill the Computer's cap; the next agent keeps part, the last none.
  const full = Math.floor(WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE / WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT);
  const machine = [
    ...Array.from({ length: full - 1 }, (_, agent) => Array.from({ length: WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT }, (_, index) => row({ agentId: `agent-${agent}`, worker: `w${index + 1}` }))).flat(),
    ...Array.from({ length: WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT + 5 }, (_, index) => row({ agentId: "agent-x", worker: `w${index + 1}` })),
    ...Array.from({ length: 4 }, (_, index) => row({ agentId: "agent-y", worker: `w${index + 1}` })),
  ];
  const capped = capWorkersSnapshot(machine, new Set(machine.map((each) => each.agentId)));
  assert.equal(capped.kept.length, WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE);
  assert.deepEqual(capped.omitted, { "agent-x": 5, "agent-y": 4 });
  assert.ok(!capped.kept.some((each) => each.agentId === "agent-y"));
  // Under the caps, and for agents not assigned here: nothing.
  assert.deepEqual(capWorkersSnapshot([row(), row({ agentId: "agent-x" })], new Set(["agent-1"])).omitted, {});
});

test("#38: what was dropped counts as running (a snapshot row is starting or running), and a stored omitted reads back only as whole positive counts", () => {
  assert.deepEqual([...runningWorkersByAgent([row()], { "agent-1": 2, "agent-2": 4 })].sort(), [["agent-1", 3], ["agent-2", 4]]);
  assert.deepEqual(workersSnapshotOmittedFrom({ "agent-1": 3, "agent-2": 0, "agent-3": -1, "agent-4": 1.5, "agent-5": "2", "bad id!": 1 }), { "agent-1": 3 });
  assert.deepEqual(workersSnapshotOmittedFrom(undefined), {});
  assert.deepEqual(workersSnapshotOmittedFrom([1]), {});
});

test("#38: the digest changes with what was dropped, and is today's when nothing was", () => {
  const rows = [row()];
  assert.equal(workersRowsDigest(rows, 0), workersRowsDigest(rows));
  assert.notEqual(workersRowsDigest(rows, 3), workersRowsDigest(rows));
  assert.notEqual(workersRowsDigest([], 3), workersRowsDigest([], 4));
});

test("the digest: stable for the same rows, different when one changes", () => {
  const rows = [row(), row({ worker: "w2" })];
  assert.equal(workersRowsDigest(rows), workersRowsDigest(rows.map((each) => ({ ...each }))));
  assert.match(workersRowsDigest(rows), /^[0-9a-f]{8}$/);
  assert.notEqual(workersRowsDigest(rows), workersRowsDigest([row(), row({ worker: "w2", progress: { text: "x", at: "2026-11-23T10:06:00.000Z" } })]));
  assert.notEqual(workersRowsDigest([]), workersRowsDigest(rows));
});

test("#40 a row's label: a name the CLI and the daemon take; reserved names and id-lookalikes drop the snapshot (Tenny b5e7e338)", () => {
  assert.ok(safeParseWorkersSnapshot(snapshot([row({ label: "reviewer" })])).success);
  for (const label of ["w9", "all", "parent", "Reviewer", "two words"]) {
    assert.equal(safeParseWorkersSnapshot(snapshot([row({ label })])).success, false, label);
  }
});
