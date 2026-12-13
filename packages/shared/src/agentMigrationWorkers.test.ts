import assert from "node:assert/strict";
import { test } from "vitest";
import { agentMigrationRunningWorkers, formatAgentMigrationRunningWorkersWarning } from "./agentMigrationWorkers";
import { RUNNING_WORKERS_FRESH_MS } from "./workersSnapshot";

const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const row = (agentId: string, worker: string, extra: Record<string, unknown> = {}) => ({ agentId, worker, state: "running" as const, object: `#eng:#${worker.slice(1)}`, ...extra });

test("the running Workers of the agent, in snapshot order: starting ones too; another agent's, unknown or old snapshots give none", () => {
  const rows = [
    row("a1", "w1"),
    row("a2", "w2"),
    row("a1", "w3", { state: "starting" }),
    // #22: no `object`, its first full holding names it.
    row("a1", "w4", { object: undefined, conversations: [{ mode: "post", object: "#ops" }, { mode: "full", object: "#eng:abcd1234", objectKind: "thread" }] }),
    row("a1", "w5", { object: undefined, conversations: [] }),
  ];
  assert.deepEqual(agentMigrationRunningWorkers({ agentId: "a1", rows, receivedAtMs: NOW - 1_000, nowMs: NOW }), [
    { id: "w1", conversation: "#eng:#1" },
    { id: "w3", conversation: "#eng:#3" },
    { id: "w4", conversation: "#eng:abcd1234" },
    { id: "w5", conversation: null },
  ]);
  assert.deepEqual(agentMigrationRunningWorkers({ agentId: "a1", rows, receivedAtMs: NOW - RUNNING_WORKERS_FRESH_MS - 1, nowMs: NOW }), [], "too old to say what runs now");
  assert.deepEqual(agentMigrationRunningWorkers({ agentId: "a1", rows: null, receivedAtMs: NOW, nowMs: NOW }), []);
  assert.deepEqual(agentMigrationRunningWorkers({ agentId: "a1", rows, receivedAtMs: null, nowMs: NOW }), []);
});

test("the warning: one line, singular and plural, a Worker without a conversation by name only, at most five named", () => {
  assert.equal(formatAgentMigrationRunningWorkersWarning([]), null);
  assert.equal(formatAgentMigrationRunningWorkersWarning([{ id: "w1", conversation: "#eng:#7" }]),
    "1 Worker is running: w1 (#eng:#7). Moving ends it and cuts off its unfinished turn; work left in its directory and messages it had not finished go with the agent to the new Computer.");
  assert.equal(formatAgentMigrationRunningWorkersWarning([{ id: "w1", conversation: "#eng:#7" }, { id: "w2", conversation: null }]),
    "2 Workers are running: w1 (#eng:#7), w2. Moving ends them and cuts off their unfinished turn; work left in their directories and messages they had not finished go with the agent to the new Computer.");
  const seven = Array.from({ length: 7 }, (_, index) => ({ id: `w${index + 1}`, conversation: null }));
  assert.match(formatAgentMigrationRunningWorkersWarning(seven)!, /^7 Workers are running: w1, w2, w3, w4, w5 and 2 more\. /u);
  assert.ok(!formatAgentMigrationRunningWorkersWarning(seven)!.includes("\n"));
});
