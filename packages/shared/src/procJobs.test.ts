// `raft proc` restart policies (#proj-raft-computer:#166): the policy words
// both sides read, the backoff, and the ledger's restart fields.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  formatProcExitStatus,
  formatProcRestartPolicy,
  parseProcJobLedger,
  parseProcRestartPolicy,
  PROC_CAPABILITIES,
  PROC_CAPABILITY,
  PROC_RESTART_CAPABILITY,
  procJobSpecPathSegments,
  procRestartBackoffMs,
} from "./procJobs";

test("--restart takes no, on-failure, on-failure:N (1-1000) and always, and nothing else", () => {
  assert.deepEqual(parseProcRestartPolicy("no"), { mode: "no" });
  assert.deepEqual(parseProcRestartPolicy("always"), { mode: "always" });
  assert.deepEqual(parseProcRestartPolicy("on-failure"), { mode: "on-failure", maxRetries: null });
  assert.deepEqual(parseProcRestartPolicy("on-failure:5"), { mode: "on-failure", maxRetries: 5 });
  assert.deepEqual(parseProcRestartPolicy("on-failure:1000"), { mode: "on-failure", maxRetries: 1000 });
  for (const bad of ["", "yes", "unless-stopped", "on-failure:0", "on-failure:1001", "on-failure:05", "on-failure:-1", "on-failure:", "ALWAYS", 5, null, undefined]) {
    assert.equal(parseProcRestartPolicy(bad), null, String(bad));
  }
  for (const text of ["no", "always", "on-failure", "on-failure:7"]) assert.equal(formatProcRestartPolicy(parseProcRestartPolicy(text)!), text);
});

test("the backoff: 1 s, doubling, at most 60 s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 40].map(procRestartBackoffMs), [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
});

test("proc@2 is declared next to proc@1, which every answer keeps for older CLIs", () => {
  assert.equal(PROC_CAPABILITY, "proc@1");
  assert.equal(PROC_RESTART_CAPABILITY, "proc@2");
  assert.deepEqual([...PROC_CAPABILITIES], ["proc@1", "proc@2"]);
});

test("a run's end in words: the memory cap, a code, a signal, or unknown", () => {
  assert.equal(formatProcExitStatus({ exitCode: 1, exitSignal: null }), "code 1");
  assert.equal(formatProcExitStatus({ exitCode: null, exitSignal: "SIGKILL" }), "SIGKILL");
  assert.equal(formatProcExitStatus({ exitCode: null, exitSignal: "SIGKILL", exitReason: "memory_limit", memoryMaxBytes: 4 * 1024 ** 3 }), "memory_limit (4 GB)");
  assert.equal(formatProcExitStatus({ exitCode: null, exitSignal: "kill me\nnow" }), "an unknown status");
  assert.equal(formatProcExitStatus({ exitCode: null, exitSignal: null }), "an unknown status");
});

test("the spec's path segments: built only from the agent id (made safe) and the name", () => {
  assert.deepEqual(procJobSpecPathSegments("agent-1", "web"), ["proc", "agent-1", "web.spec.json"]);
  assert.deepEqual(procJobSpecPathSegments("../x/y", "web"), ["proc", ".._x_y", "web.spec.json"]);
});

test("the ledger's restart fields: kept when well formed, dropped otherwise; a policy of no is never written", () => {
  const base = {
    agentId: "a", name: "web", pid: 10, pgid: 10, startIdentity: "linux:1", command: "node", startedAtMs: 1, logPath: "/l",
    scope: "none", state: "exited", exitCode: 1, exitSignal: null, exitedAtMs: 2, adopted: false,
  };
  const [good, bad, no] = parseProcJobLedger(JSON.stringify({
    version: 1,
    jobs: [
      { ...base, restart: "on-failure:5", restartCount: 2, restartStreak: 1, restartAtMs: 5, restartGaveUp: true, lastExitCode: 3, lastExitSignal: null },
      { ...base, restart: "sometimes", restartCount: -1, restartStreak: 1.5, restartAtMs: 5, restartGaveUp: "yes", lastExitCode: "3", lastExitSignal: "rm -rf" },
      { ...base, restart: "no", restartAtMs: 5 },
    ],
  }));
  assert.deepEqual(
    [good?.restart, good?.restartCount, good?.restartStreak, good?.restartAtMs, good?.restartGaveUp, good?.lastExitCode, good?.lastExitSignal],
    ["on-failure:5", 2, 1, 5, true, 3, null],
  );
  for (const field of ["restart", "restartCount", "restartStreak", "restartAtMs", "restartGaveUp", "lastExitCode", "lastExitSignal"] as const) {
    assert.equal(field in bad!, false, field);
  }
  assert.equal("restart" in no!, false);
  assert.equal("restartAtMs" in no!, false, "no due restart without a policy");
});
