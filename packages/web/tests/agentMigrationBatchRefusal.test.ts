// The batch confirm page's refusal reader (agentMigrationBatchApi.ts): the
// codes it branches on, the details it reads, and the server's sentence.
import assert from "node:assert/strict";
import { readAgentMigrationBatchRefusal } from "../src/components/actions/agentMigrationBatchApi";

const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

test("each listed code maps to its kind, with the server's sentence", () => {
  const precheck = { ok: false, checkedAt: "2026-11-29T10:50:00.000Z", items: [] };
  assert.deepEqual(readAgentMigrationBatchRefusal(refusal(409, { code: "BATCH_PRECHECK_FAILED", error: "Some moves cannot run now.", details: { precheck } }), "x"),
    { kind: "precheck_failed", message: "Some moves cannot run now.", precheck });
  assert.deepEqual(readAgentMigrationBatchRefusal(refusal(409, { code: "BATCH_MANIFEST_STALE", error: "This list is not the one on the card." }), "x"), { kind: "manifest_stale", message: "This list is not the one on the card.", precheck: null });
  assert.deepEqual(readAgentMigrationBatchRefusal(refusal(409, { code: "BATCH_MANIFEST_STALE", error: "An agent left the Computer the card names.", details: { precheck } }), "x"), { kind: "manifest_stale", message: "An agent left the Computer the card names.", precheck });
  assert.equal(readAgentMigrationBatchRefusal(refusal(409, { code: "BATCH_NOT_PENDING", error: "Done." }), "x").kind, "not_pending");
  assert.equal(readAgentMigrationBatchRefusal(refusal(410, { code: "BATCH_EXPIRED", error: "Expired." }), "x").kind, "expired");
  assert.deepEqual(readAgentMigrationBatchRefusal(refusal(403, { code: "BATCH_PERMISSION_DENIED", error: "You may not move one agent.", details: { items: [1, "2", 3.5] } }), "x"),
    { kind: "permission_denied", message: "You may not move one agent.", items: [1] });
});

test("any other refusal, or no answer, is its sentence or the fallback", () => {
  assert.deepEqual(readAgentMigrationBatchRefusal(refusal(403, { code: "BATCH_CONFIRM_HUMAN_ONLY", error: "Only a person can confirm." }), "x"),
    { kind: "other", message: "Only a person can confirm." });
  assert.deepEqual(readAgentMigrationBatchRefusal(new Error("network"), "Try again."), { kind: "other", message: "Try again." });
  assert.equal(readAgentMigrationBatchRefusal(refusal(409, { code: "BATCH_PRECHECK_FAILED", error: "No." }), "x").kind, "precheck_failed");
});
