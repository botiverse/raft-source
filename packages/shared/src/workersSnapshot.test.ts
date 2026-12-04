// Worker v1: the Workers panel's snapshot (docs/contracts/worker-snapshot.md):
// the strict schema, the caps, the one-line cut and the nudge's digest.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  capWorkersSnapshotRows,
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
  const many = Array.from({ length: 30 }, (_, index) => row({ worker: `w${index + 1}` }));
  assert.equal(capWorkersSnapshotRows(many, new Set(["agent-1"])).length, WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT);
  const machine = Array.from({ length: 10 }, (_, agent) => Array.from({ length: 10 }, (_, index) => row({ agentId: `agent-${agent}`, worker: `w${index + 1}` }))).flat();
  assert.equal(capWorkersSnapshotRows(machine, new Set(machine.map((each) => each.agentId))).length, WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE);
});

test("the digest: stable for the same rows, different when one changes", () => {
  const rows = [row(), row({ worker: "w2" })];
  assert.equal(workersRowsDigest(rows), workersRowsDigest(rows.map((each) => ({ ...each }))));
  assert.match(workersRowsDigest(rows), /^[0-9a-f]{8}$/);
  assert.notEqual(workersRowsDigest(rows), workersRowsDigest([row(), row({ worker: "w2", progress: { text: "x", at: "2026-11-23T10:06:00.000Z" } })]));
  assert.notEqual(workersRowsDigest([]), workersRowsDigest(rows));
});
