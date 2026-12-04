// The runtime process ledger and orphan sweep every agent host shares
// (runtimeProcessLedgerService.ts). Process access is faked: the real reap is
// drivers/runtimeProcessLedger.test.ts, the legacy host's wiring
// agentProcessManager.runtimeProcessLedger.test.ts.
//
// RED proof: drop the proc-job filter from the ledger's isForeignChild and the
// job is recorded as an OAR runtime; read the orphan sweep before it settles
// as done and the pending assertion fails; reap with the default deps instead
// of the bound host's and the reap never reaches the fake identity read.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RUNTIME_PROCESS_LEDGER_FILE, type RuntimeProcessLedgerDeps } from "./drivers/runtimeProcessLedger";
import { RuntimeProcessLedgerService } from "./runtimeProcessLedgerService";

async function withMachineDir(fn: (machineDir: string) => Promise<void>): Promise<void> {
  const machineDir = await mkdtemp(path.join(os.tmpdir(), "slock-runtime-process-ledger-service-"));
  try {
    await fn(machineDir);
  } finally {
    await rm(machineDir, { recursive: true, force: true });
  }
}

/** /proc/<pid>/stat of a group leader started at `startTime` ticks. */
function procStat(pid: number, startTime: string): string {
  return `${pid} (runtime) ${["S", "1", String(pid), ...Array<string>(16).fill("0"), startTime].join(" ")}`;
}

const DAEMON_PID = 4_000;
const RUNTIME_PID = 4_101;
const JOB_PID = 4_102;

/** The daemon's children (both group leaders) and their identities, faked. */
const ledgerDeps: RuntimeProcessLedgerDeps = {
  identity: { platform: "linux", readProcStat: (pid) => procStat(pid, `${pid}0`) },
  tree: {
    platform: "linux",
    ownPid: DAEMON_PID,
    listProcesses: async () => [RUNTIME_PID, JOB_PID].map((pid) => ({ pid, ppid: DAEMON_PID, pgid: pid })),
  },
  now: () => 1_000,
};

function bind(service: RuntimeProcessLedgerService, overrides: { readIdentity?: () => Promise<null> } = {}) {
  const events: Array<{ name: string; attrs: Record<string, unknown>; status: string }> = [];
  service.bindHost({
    orphanReap: { graceMs: 0, confirmMs: 0, ...overrides },
    ledger: ledgerDeps,
    recordEvent: (name, attrs, status) => events.push({ name, attrs, status }),
  });
  return events;
}

async function ledgerPids(machineDir: string): Promise<number[]> {
  const file = JSON.parse(await readFile(path.join(machineDir, RUNTIME_PROCESS_LEDGER_FILE), "utf8")) as { processes: Array<{ pid: number }> };
  return file.processes.map((record) => record.pid);
}

test("before it starts, the ledger has nothing and nothing waits", async () => {
  const service = new RuntimeProcessLedgerService();
  bind(service);
  service.recordLegacyRuntime(RUNTIME_PID, { agentId: "a", launchId: "l-1" });
  service.noteOarRuntimeOpened("a", "l-1");
  assert.deepEqual(service.runtimeProcessesForAgent("a"), []);
  assert.deepEqual(service.proxyCallerLaunchRoots(), []);
  assert.equal(service.pendingOrphanSweep(), null);
  await service.settle();
});

test("legacy runtimes are recorded until forgotten, for raft proc and the proxy caller check", async () => {
  await withMachineDir(async (machineDir) => {
    const service = new RuntimeProcessLedgerService();
    bind(service);
    service.start(machineDir);
    assert.equal(service.pendingOrphanSweep(), null, "nothing left over: no sweep");
    service.recordLegacyRuntime(RUNTIME_PID, { agentId: "a", launchId: "l-1" });
    await service.settle();
    assert.deepEqual(service.runtimeProcessesForAgent("a"), [{ pid: RUNTIME_PID, startIdentity: `linux:${RUNTIME_PID}0`, launchId: "l-1" }]);
    assert.deepEqual(service.runtimeProcessesForAgent("b"), []);
    assert.deepEqual(service.proxyCallerLaunchRoots(), [{ pid: RUNTIME_PID, startIdentity: `linux:${RUNTIME_PID}0`, owner: "a", launchId: "l-1" }]);
    assert.deepEqual(await ledgerPids(machineDir), [RUNTIME_PID]);

    service.forget(RUNTIME_PID);
    assert.deepEqual(service.proxyCallerLaunchRoots(), []);
    assert.deepEqual(await ledgerPids(machineDir), []);
  });
});

test("an OAR session's runtime is recorded from the daemon's children, never a raft proc job", async () => {
  await withMachineDir(async (machineDir) => {
    const service = new RuntimeProcessLedgerService();
    bind(service);
    service.setProcJobPidFilter((pid) => pid === JOB_PID);
    service.start(machineDir);
    service.noteOarRuntimeOpened("a", "l-1");
    await service.settle();
    assert.deepEqual(service.runtimeProcessesForAgent("a").map((record) => record.pid), [RUNTIME_PID]);

    // Still running (same identity): closing the session keeps its record.
    service.noteOarRuntimeClosed("a");
    await service.settle();
    assert.deepEqual(service.runtimeProcessesForAgent("a").map((record) => record.pid), [RUNTIME_PID]);
  });
});

test("the sweep of a previous daemon's runtimes runs once, with the bound host's deps, and starts wait while it runs", async () => {
  await withMachineDir(async (machineDir) => {
    await writeFile(path.join(machineDir, RUNTIME_PROCESS_LEDGER_FILE), JSON.stringify({
      version: 1,
      processes: [{ pid: 4_200, pgid: 4_200, startIdentity: "linux:42", agentId: "a", launchId: "l-old", host: "legacy", recordedAtMs: 1 }],
    }));
    let releaseRead!: () => void;
    const read = new Promise<void>((resolve) => { releaseRead = resolve; });
    let reads = 0;
    const service = new RuntimeProcessLedgerService();
    // Gone before the reap signals it: skipped, never signalled.
    const events = bind(service, { readIdentity: async () => { reads += 1; await read; return null; } });
    service.start(machineDir);
    service.start(machineDir);
    const sweep = service.pendingOrphanSweep();
    assert.ok(sweep, "a start waits while the sweep runs");
    assert.equal(service.pendingOrphanSweep(), sweep);

    releaseRead();
    await sweep;
    assert.equal(service.pendingOrphanSweep(), null);
    assert.equal(reads, 1, "one sweep");
    assert.deepEqual(events.map((event) => [event.name, event.status, event.attrs.recorded_count, event.attrs.skipped_count]), [
      ["daemon.agent.orphan.reaped", "ok", 1, 1],
    ]);
    await service.settle();
    assert.deepEqual(await ledgerPids(machineDir), []);
  });
});
