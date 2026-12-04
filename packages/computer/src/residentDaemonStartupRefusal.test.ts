import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerRecord } from "./lib/runnerStateMachine";
import { isDegraded, readCrashHistory, readFatalConfig } from "./health";
import { EX_CONFIG_EXIT_CODE, handleRunnerExitForSupervisor, residentDaemonStartupRefusalOrExit } from "./service";

// The daemon core's startup refusal (e.g. the retired RAFT_DAEMON_OAR_HOST_DISABLED)
// exits EX_CONFIG (degraded, not restarted on the crash budget), never a plain crash.
class Exited extends Error {
  constructor(readonly code: number) { super(`exit ${code}`); }
}
const exit = (code: number): never => { throw new Exited(code); };

test("no refusal: the runner goes on", () => {
  assert.doesNotThrow(() => residentDaemonStartupRefusalOrExit(null, "srv-1", exit));
});

test("a refusal exits EX_CONFIG with the reason and how to restart the server", () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  const written: string[] = [];
  process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    assert.throws(
      () => residentDaemonStartupRefusalOrExit("RAFT_DAEMON_OAR_HOST_DISABLED is set, but it is no longer supported", "srv-1", exit),
      (err: unknown) => err instanceof Exited && err.code === EX_CONFIG_EXIT_CODE,
    );
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(written.join(""), /RAFT_DAEMON_OAR_HOST_DISABLED is set[\s\S]*raft-computer restart srv-1/);
});

// What the service does with that exit: degraded at once, never respawned and
// never charged to the crash budget, so there is no restart loop on the machine.
// The installer's candidate start then fails on it (services/start.test.ts).
test("the service parks a runner that exited EX_CONFIG: degraded, no respawn, no crash charged", async () => {
  const home = await mkdtemp(join(tmpdir(), "computer-startup-refusal-"));
  const serverId = "33333333-3333-4333-8333-333333333333";
  try {
    const rec: RunnerRecord = { serverId, lifecycle: "running", stopping: false };
    const transitions: string[] = [];
    const reconciles: number[] = [];
    let stderr = "";
    await handleRunnerExitForSupervisor({
      slockHome: home,
      serverId,
      rec,
      code: EX_CONFIG_EXIT_CODE,
      signal: null,
      emitTransition: (_id, from, to, trigger) => transitions.push(`${from}->${to}:${trigger}`),
      scheduleReconcile: (ms) => reconciles.push(ms),
      writeStderr: (text) => { stderr += text; },
      nowMs: () => 1_000_000,
    });
    assert.equal(rec.lifecycle, "degraded");
    assert.deepEqual(transitions, ["running->degraded:exit-config-error"]);
    assert.deepEqual(reconciles, [], "not restarted");
    assert.match(stderr, /NOT auto-restarting/);
    assert.equal((await readFatalConfig(home, serverId))?.exitCode, EX_CONFIG_EXIT_CODE);
    assert.equal(await isDegraded(home, serverId), true);
    assert.deepEqual(await readCrashHistory(home, serverId, 1_000_000), [], "not a crash");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
