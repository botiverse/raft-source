import assert from "node:assert/strict";
import { test } from "vitest";
import { runtimeCheckOf } from "./agentMigrationBatchPrecheck";
import type { MigrationPreflight } from "./agentMigrationPreflight";

// #wg-agent-migration:#41: a runtime with no sign-in on the Computer
// (`runtimeAuthStatusOnly`: DeepSeek Harness, Bottega) has nothing for the
// target to verify, so the batch passes it as the single move does.

const fromComputer = (result: MigrationPreflight["result"]): MigrationPreflight => ({ result, source: "computer" });

test("no_sign_in passes the runtime check", () => {
  assert.deepEqual(runtimeCheckOf(fromComputer({ kind: "no_sign_in" }), null, "dsh"), { check: "runtime", status: "pass", details: { preflight: "no_sign_in" } });
});

test("an older Computer's `unverified` passes for a status-only runtime, and still blocks for one with a sign-in", () => {
  assert.equal(runtimeCheckOf(fromComputer({ kind: "unverified" }), null, "dsh").status, "pass");
  assert.equal(runtimeCheckOf(fromComputer({ kind: "unverified" }), null, "bottega").status, "pass");
  for (const runtime of ["claude", "codex", "not-a-runtime"]) {
    const check = runtimeCheckOf(fromComputer({ kind: "unverified" }), null, runtime);
    assert.equal(check.status, "fail", runtime);
    assert.equal(check.code, "TARGET_RUNTIME_UNVERIFIED");
  }
});

test("a refusing answer still refuses a status-only runtime", () => {
  const check = runtimeCheckOf(fromComputer({ kind: "credential_invalid" }), null, "dsh");
  assert.equal(check.status, "fail");
  assert.equal(check.code, "TARGET_RUNTIME_NOT_READY");
});
