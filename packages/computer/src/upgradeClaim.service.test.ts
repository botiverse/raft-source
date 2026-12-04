// #140 upgrade dedupe: once the installer is spawned, a second upgrade
// request is answered `already-running` with the running request's id, in
// this service and in the next one (the installer restarts the service),
// until the installer writes its receipt, exits, or its deadline passes.
//
// RED proof: drop the claim written after the spawn (service.ts launch) and
// the second request below spawns a second installer ("Another installation
// is running" in production); drop any of the three expiry checks
// (upgradeClaim.ts readLiveInstallerClaim) and its test keeps answering
// already-running forever.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import * as externalInstaller from "./externalInstaller";
import { runService, type RunServiceDeps } from "./service";
import type { ServiceIpcMutations } from "./serviceIpcSeam";
import { INSTALLER_CLAIM_TTL_MS, installerClaimPath, readLiveInstallerClaim, writeInstallerClaim } from "./upgradeClaim";

const SERVER = "11111111-1111-4111-8111-111111111111";

async function withServiceHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "raft-upgrade-claim-"));
  const oldRaft = process.env.RAFT_HOME;
  const oldSlock = process.env.SLOCK_HOME;
  const oldOptIn = process.env.RAFT_COMPUTER_EXTERNAL_SUPERVISOR;
  process.env.RAFT_HOME = home;
  process.env.SLOCK_HOME = home;
  delete process.env.RAFT_COMPUTER_EXTERNAL_SUPERVISOR;
  mkdirSync(join(home, "computer"), { recursive: true });
  writeFileSync(join(home, "computer", "channel"), "latest");
  try {
    return await fn(home);
  } finally {
    if (oldRaft === undefined) delete process.env.RAFT_HOME; else process.env.RAFT_HOME = oldRaft;
    if (oldSlock === undefined) delete process.env.SLOCK_HOME; else process.env.SLOCK_HOME = oldSlock;
    if (oldOptIn === undefined) delete process.env.RAFT_COMPUTER_EXTERNAL_SUPERVISOR; else process.env.RAFT_COMPUTER_EXTERNAL_SUPERVISOR = oldOptIn;
    rmSync(home, { recursive: true, force: true });
  }
}

const remote = (requestId: string, targetVersion = "1.0.99") =>
  ({ scope: "remote" as const, requestId, originServerId: SERVER, trigger: "web" as const, targetVersion });

function fakeLaunch(pid: number | null = 4321) {
  return vi.spyOn(externalInstaller, "launchInstallerDetached").mockImplementation(
    async (_home, _args, _id, _env, stats, beforeSpawn) => {
      if (stats) stats.resolved = true;
      await beforeSpawn?.("/fake/raft-computer-installer");
      return pid;
    });
}

/** One service generation: its mutations, then it is gone (the next call is the next service). */
async function withService(fn: (mutations: ServiceIpcMutations) => Promise<void>, extra: Partial<RunServiceDeps> = {}): Promise<void> {
  let exercised = false;
  await runService({
    stopAfterMutationsReady: true,
    detectSystemdSupervisorFn: async () => null,
    upgradeDrainRunnersFn: () => [],
    ...extra,
    onMutationsReady: async (mutations) => {
      await fn(mutations);
      exercised = true;
    },
  });
  assert.equal(exercised, true);
}

function writeReceipt(home: string, requestId: string, fields: Record<string, unknown> = { outcome: "promoted", exitCode: 0 }): void {
  const dir = join(home, "computer", "installer", "receipts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${createHash("sha256").update(requestId).digest("hex")}.json`), JSON.stringify({ id: requestId, ...fields }));
}

test("a request while the spawned installer runs is already-running with its id, in this service and the next; one installer", async () => {
  await withServiceHome(async (home) => {
    const launch = fakeLaunch();
    try {
      const alive = { installerPidAliveFn: (pid: number) => pid === 4321 };
      await withService(async (mutations) => {
        assert.deepEqual(await mutations.upgradeStart(remote("req-a")), { status: "started", upgradeId: "req-a", targetVersion: "1.0.99" });
        assert.deepEqual(await mutations.upgradeStart(remote("req-b")), { status: "already-running", upgradeId: "req-a", targetVersion: "1.0.99" });
        assert.deepEqual(await mutations.upgradeStart(remote("req-a")), { status: "already-running", upgradeId: "req-a", targetVersion: "1.0.99" }, "the same request again: itself");
        assert.deepEqual(await mutations.upgradePrefetch!({ targetVersion: "1.0.99", diskAvailableBytes: null }),
          { outcome: "skipped", reason: "busy", bytes: 0, durationMs: 0, targetVersion: "1.0.99" }, "no prefetch (and no pruning) under a running installer");
      }, alive);
      // The installer stops this service and starts the next one.
      await withService(async (mutations) => {
        assert.deepEqual(await mutations.upgradeStart(remote("req-c")), { status: "already-running", upgradeId: "req-a", targetVersion: "1.0.99" });
        writeReceipt(home, "req-a");
        assert.deepEqual(await mutations.upgradeStart(remote("req-c")), { status: "started", upgradeId: "req-c", targetVersion: "1.0.99" }, "its receipt ends the claim");
      }, alive);
      assert.equal(launch.mock.calls.length, 2, "req-a and req-c only");
    } finally {
      launch.mockRestore();
    }
  });
});

test("an installer that never spawned leaves no claim", async () => {
  await withServiceHome(async (home) => {
    const launch = fakeLaunch(null);
    try {
      await withService(async (mutations) => {
        await assert.rejects(() => mutations.upgradeStart(remote("req-a")), /external_installer_launch_failed/);
        assert.equal(existsSync(installerClaimPath(home)), false);
        await assert.rejects(() => mutations.upgradeStart(remote("req-b")), /external_installer_launch_failed/, "tried again, not already-running");
        assert.equal(launch.mock.calls.length, 2);
      }, { installerPidAliveFn: () => true });
    } finally {
      launch.mockRestore();
    }
  });
});

test("the claim expires: installer gone, deadline passed, receipt written; unreadable is no claim", async () => {
  await withServiceHome(async (home) => {
    const write = (now = Date.now()) => writeInstallerClaim(home, { requestId: "req-a", targetVersion: "1.0.99", installerPid: 4321 }, { now: () => now });

    await write();
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true })?.requestId, "req-a");
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => false }), null, "the installer process is gone");
    assert.equal(existsSync(installerClaimPath(home)), false, "and the stale claim is removed");

    const spawnedAtMs = Date.now();
    await write(spawnedAtMs);
    assert.ok(readLiveInstallerClaim(home, { pidAlive: () => true, now: () => spawnedAtMs + INSTALLER_CLAIM_TTL_MS - 1 }));
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true, now: () => spawnedAtMs + INSTALLER_CLAIM_TTL_MS }), null, "a live pid past the deadline (a reused pid) does not hold it");

    await write();
    writeReceipt(home, "req-a", { outcome: "unresolved", exitCode: 3 });
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => false })?.requestId, "req-a", "an unresolved receipt is not the end: its recovery worker may still run");
    writeReceipt(home, "req-a", { outcome: "rolled-back", exitCode: 1 });
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true }), null, "the installer wrote its final receipt");

    const at = Date.now();
    writeFileSync(installerClaimPath(home), JSON.stringify({ requestId: "req-z", installerPid: 4321, spawnedAtMs: at, deadlineAtMs: at + 10 * INSTALLER_CLAIM_TTL_MS }));
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true, now: () => at + INSTALLER_CLAIM_TTL_MS }), null, "never longer than the TTL");
    writeFileSync(installerClaimPath(home), JSON.stringify({ requestId: "req-z", installerPid: 4321, spawnedAtMs: at + 3_600_000, deadlineAtMs: at + 3_600_000 + INSTALLER_CLAIM_TTL_MS }));
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true, now: () => at }), null, "a spawn time in the future is not trusted");

    writeFileSync(installerClaimPath(home), "{not json");
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true }), null);
    writeFileSync(installerClaimPath(home), JSON.stringify({ requestId: "req-x", installerPid: -1, spawnedAtMs: 0, deadlineAtMs: Number.MAX_SAFE_INTEGER }));
    assert.equal(readLiveInstallerClaim(home, { pidAlive: () => true }), null, "no valid pid, no claim");
  });
});
