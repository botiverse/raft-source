import assert from "node:assert/strict";
import { decodeActivityTypedCarriers } from "./replicaRouter";

const toolStuck = {
  toolName: "bash",
  toolDetailKind: "running_command",
  startedAtMs: 1_000,
  quietSinceMs: 1_000,
  thresholdMs: 600_000,
  queuedMessages: 2,
};

test("task #25: the mirrored toolStuck carrier is read back normalized, beside a kind carrier", () => {
  const raw = JSON.stringify({ toolStuck: { ...toolStuck, command: "pnpm dev" }, spawnFailure: { reason: "runtime_not_found" } });
  assert.deepEqual(decodeActivityTypedCarriers(raw), { spawnFailure: { reason: "runtime_not_found" }, toolStuck });
});

test("task #25: a malformed mirrored toolStuck carrier is dropped", () => {
  assert.equal(decodeActivityTypedCarriers(JSON.stringify({ toolStuck: { ...toolStuck, queuedMessages: -1 } })), undefined);
});

test("mirrored live serviceTier carrier round-trips valid tier ids and drops invalid values", () => {
  assert.deepEqual(decodeActivityTypedCarriers(JSON.stringify({ serviceTier: "default" })), { serviceTier: "default" });
  assert.deepEqual(decodeActivityTypedCarriers(JSON.stringify({ serviceTier: "priority", toolStuck })), { toolStuck, serviceTier: "priority" });
  assert.equal(decodeActivityTypedCarriers(JSON.stringify({ serviceTier: "INVALID TIER!" })), undefined);
  assert.equal(decodeActivityTypedCarriers(JSON.stringify({ serviceTier: "" })), undefined);
});

test("mirrored live appliedReasoningEffort carrier round-trips valid effort ids and drops invalid values", () => {
  assert.deepEqual(decodeActivityTypedCarriers(JSON.stringify({ appliedReasoningEffort: "medium" })), { appliedReasoningEffort: "medium" });
  assert.deepEqual(decodeActivityTypedCarriers(JSON.stringify({ appliedReasoningEffort: "xhigh", serviceTier: "default" })), { serviceTier: "default", appliedReasoningEffort: "xhigh" });
  assert.equal(decodeActivityTypedCarriers(JSON.stringify({ appliedReasoningEffort: "INVALID EFFORT!" })), undefined);
  assert.equal(decodeActivityTypedCarriers(JSON.stringify({ appliedReasoningEffort: "" })), undefined);
});
