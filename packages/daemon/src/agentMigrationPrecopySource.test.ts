import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS, type AgentMigrationTransportLeaseMessage } from "@botiverse/raft-shared";
import {
  AGENT_MIGRATION_PRECOPY_MANIFEST_FILE,
  AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION,
  AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE,
  AgentMigrationPrecopyManifestWriter,
  beginAgentMigrationPrecopy,
  probeAgentMigrationPrecopyFilesystem,
  runAgentMigrationPrecopyPass1,
  type AgentMigrationPrecopySourceDeps,
} from "./agentMigrationPrecopySource";
import { streamAgentMigrationResumableBundle } from "./agentMigrationResumableBundle";
import { migrationLeaseAfterPrecopy, migrationSourceRunsPrecopy, migrationSummaryPrecopy } from "./core";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-precopy-source-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type EndBody = Parameters<AgentMigrationPrecopySourceDeps["end"]>[0];

/** Pass-1 deps over a fake Server; each test overrides the step it is about. */
function fakeDeps(root: string, overrides: Partial<AgentMigrationPrecopySourceDeps> = {}) {
  const calls = { begin: 0, build: 0, readStaged: 0, ends: [] as EndBody[], traces: [] as string[] };
  const deps: AgentMigrationPrecopySourceDeps = {
    migrationId: "migration-precopy",
    migrationGeneration: "generation-precopy",
    workspacePath: path.join(root, "workspace"),
    stateDir: path.join(root, "state"),
    deadlineAtMs: Date.now() + 60 * 60_000,
    leaseSourceDrainUntilMs: Date.now() + 70 * 60_000,
    begin: async () => {
      calls.begin += 1;
      return { kind: "begun" };
    },
    buildAndUpload: async (manifest) => {
      calls.build += 1;
      return { controlSha256: "c".repeat(64) };
    },
    readStaged: async () => {
      calls.readStaged += 1;
      return { targetStagedAt: calls.readStaged >= 2 ? "2099-01-01T00:00:00.000Z" : null, precopyEndedAt: null };
    },
    end: async (body) => {
      calls.ends.push(body);
      return { sourceDrainUntil: "2099-01-01T00:10:00.000Z" };
    },
    trace: (outcome) => calls.traces.push(outcome),
    wait: async () => undefined,
    probeFilesystem: async () => ({ ok: true, t0Ns: 1_000_000_000_000n }),
    ...overrides,
  };
  return { deps, calls };
}

const signal = () => new AbortController().signal;

test("pass 1 manifest: every packed file and symlink in walk order, nanosecond lstat, racy-ctime suspects, footer", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory");
    await writeFile(path.join(workspace, "notes", "a.md"), "a".repeat(2_000_000));
    await symlink("a.md", path.join(workspace, "notes", "link"));
    const manifestPath = path.join(root, "state", AGENT_MIGRATION_PRECOPY_MANIFEST_FILE);
    // Pass 1 started before these files changed (T0 = 1 ns): all suspect; started well after: none.
    for (const [t0Ns, suspect] of [[1n, true], [BigInt(Date.now() + 60_000) * 1_000_000n, false]] as const) {
      const manifest = await AgentMigrationPrecopyManifestWriter.create({
        filePath: manifestPath,
        migrationId: "migration-precopy",
        migrationGeneration: "generation-precopy",
        t0Ns,
      });
      const streamed = await streamAgentMigrationResumableBundle({
        agentId: "agent-precopy",
        migrationId: "migration-precopy",
        migrationGeneration: "generation-precopy",
        leaseId: "lease-precopy",
        sourceMachineId: "source-machine",
        targetMachineId: "target-machine",
        workspacePath: workspace,
        maxBytes: 16 * 1024 * 1024,
        chunkSizeBytes: 1024 * 1024,
        precopyManifest: manifest,
        uploadChunk: async () => undefined,
      });
      await manifest.finish(streamed.controlSha256);
      const lines = (await readFile(manifestPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as unknown);
      const header = lines[0] as Record<string, unknown>;
      assert.equal(header.schemaVersion, AGENT_MIGRATION_PRECOPY_MANIFEST_SCHEMA_VERSION);
      assert.equal(header.t0Ns, t0Ns.toString());
      assert.deepEqual(lines.at(-1), { end: true, entries: 3, controlSha256: streamed.controlSha256 });
      const entries = lines.slice(1, -1) as Array<[string, string, number, string, string, string, string, string | null, number, number]>;
      assert.deepEqual(entries.map((entry) => [entry[0], entry[1], entry[2], entry[7]]), [
        ["MEMORY.md", "f", 6, null],
        ["notes/a.md", "f", 2_000_000, null],
        ["notes/link", "l", entries[2]![2], "a.md"],
      ], "walk order, types, sizes, the link target");
      for (const entry of entries) {
        assert.match(entry[3], /^\d+$/, "mtimeNs as a decimal string");
        assert.match(entry[4], /^\d+$/, "ctimeNs as a decimal string");
        assert.equal((entry[8] & 2) === 2, suspect, `${entry[0]} suspect`);
        assert.equal(entry[8] & 1, 0, "not resized");
      }
      assert.equal(manifest.suspectCount, suspect ? 3 : 0);
    }
  });
});

test("the manifest refuses to run beside Phase 0 measuring (one lstat each)", async () => {
  await withRoot(async (root) => {
    await mkdir(path.join(root, "workspace"));
    const manifest = await AgentMigrationPrecopyManifestWriter.create({
      filePath: path.join(root, "m.ndjson"), migrationId: "m", migrationGeneration: "g", t0Ns: 1n,
    });
    await assert.rejects(() => streamAgentMigrationResumableBundle({
      agentId: "a", migrationId: "m", migrationGeneration: "g", leaseId: "l", sourceMachineId: "s", targetMachineId: "t",
      workspacePath: path.join(root, "workspace"),
      maxBytes: 1024 * 1024,
      precopyManifest: manifest,
      phase0Measure: { changeListing: null, regenerable: null },
      uploadChunk: async () => undefined,
    }), /MIGRATION_PRECOPY_PHASE0_EXCLUSIVE/);
    await manifest.discard();
  });
});

test("the file-system probe: T0 from the state directory's clock; unsupported platforms and file systems go single pass", async () => {
  await withRoot(async (root) => {
    const workspacePath = path.join(root, "workspace");
    await mkdir(workspacePath);
    const stateDir = path.join(root, "state");
    if (process.platform === "darwin" || process.platform === "linux") {
      const before = BigInt(Date.now() - 5_000) * 1_000_000n;
      const probe = await probeAgentMigrationPrecopyFilesystem({
        workspacePath,
        stateDir,
        ...(process.platform === "linux" ? { statfsType: async () => 0xef53 } : {}),
      });
      assert.equal(probe.ok, true, JSON.stringify(probe, (_key, value) => (typeof value === "bigint" ? value.toString() : value)));
      if (probe.ok) assert.ok(probe.t0Ns > before, "T0 is now on the file-system clock");
      assert.deepEqual(await readdir(stateDir), [], "the probe file is gone");
    }
    assert.deepEqual(await probeAgentMigrationPrecopyFilesystem({ workspacePath, stateDir, platform: "win32" }), { ok: false, detail: "platform" });
    assert.deepEqual(
      await probeAgentMigrationPrecopyFilesystem({ workspacePath, stateDir, platform: "linux", statfsType: async () => 0x6969 }),
      { ok: false, detail: "filesystem_type" },
      "nfs",
    );
    assert.deepEqual(
      await probeAgentMigrationPrecopyFilesystem({ workspacePath, stateDir, platform: "linux", statfsType: async () => 0x65735546 }),
      { ok: false, detail: "filesystem_type" },
      "fuse",
    );
    assert.deepEqual(
      await probeAgentMigrationPrecopyFilesystem({ workspacePath, stateDir, platform: "linux", statfsType: async () => 0x794c7630 }),
      { ok: false, detail: "filesystem_type" },
      "overlayfs: a file's st_dev is its layer's, never the workspace directory's",
    );
  });
});

test("begin is the first step: begun goes on to pass 1; CLOSED is single pass with the Server's drain and no end", async () => {
  await withRoot(async (root) => {
    const begun = fakeDeps(root);
    assert.equal(await beginAgentMigrationPrecopy(begun.deps, signal()), null);
    assert.equal(begun.calls.begin, 1);
    assert.ok(await readFile(path.join(root, "state", AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE), "utf8"), "the restart marker is written first");
  });
  await withRoot(async (root) => {
    const closed = fakeDeps(root, { begin: async () => ({ kind: "closed", sourceDrainUntil: "2099-01-01T00:20:00.000Z" }) });
    assert.deepEqual(await beginAgentMigrationPrecopy(closed.deps, signal()), {
      staged: false,
      abandonedReason: "deadline",
      sourceDrainUntil: "2099-01-01T00:20:00.000Z",
    });
    assert.deepEqual(closed.calls.ends, [], "the Server already ended pass 1");
  });
  await withRoot(async (root) => {
    const failed = fakeDeps(root, { begin: async () => { throw new Error("MIGRATION_PRECOPY_BEGIN_FAILED:500:http_error"); } });
    const result = await beginAgentMigrationPrecopy(failed.deps, signal());
    assert.equal(result?.abandonedReason, "error");
    assert.deepEqual(failed.calls.ends, [{ outcome: "abandoned", abandonedReason: "error" }], "an unreadable begin still closes the window");
    assert.equal(result?.sourceDrainUntil, "2099-01-01T00:10:00.000Z");
  });
});

test("a source that restarted during pass 1 (its marker is there) goes single pass without a second begin", async () => {
  await withRoot(async (root) => {
    const { deps, calls } = fakeDeps(root);
    await mkdir(deps.stateDir, { recursive: true });
    await writeFile(path.join(deps.stateDir, AGENT_MIGRATION_PRECOPY_SOURCE_MARKER_FILE), "{}");
    const result = await beginAgentMigrationPrecopy(deps, signal());
    assert.equal(result?.abandonedReason, "source_restart");
    assert.equal(calls.begin, 0);
    assert.deepEqual(calls.ends, [{ outcome: "abandoned", abandonedReason: "source_restart" }]);
  });
});

test("pass 1 uploads, waits for the target to stage it, ends it staged and keeps the manifest", async () => {
  await withRoot(async (root) => {
    const { deps, calls } = fakeDeps(root, {
      buildAndUpload: async (manifest) => {
        calls.build += 1;
        assert.ok(manifest instanceof AgentMigrationPrecopyManifestWriter);
        return { controlSha256: "c".repeat(64) };
      },
    });
    const result = await runAgentMigrationPrecopyPass1(deps, signal());
    assert.equal(result.staged, true);
    assert.equal(result.abandonedReason, undefined);
    assert.equal(result.sourceDrainUntil, "2099-01-01T00:10:00.000Z", "the drain the end answered");
    assert.equal(result.controlSha256, "c".repeat(64));
    assert.equal(calls.readStaged, 2, "polled until the target staged it");
    assert.deepEqual(calls.ends, [{ outcome: "staged" }]);
    const manifest = (await readFile(result.manifestPath!, "utf8")).trimEnd().split("\n");
    assert.deepEqual(JSON.parse(manifest.at(-1)!), { end: true, entries: 0, controlSha256: "c".repeat(64) });
  });
});

test("pass 1 given up: each cause ends it abandoned with its reason, drops the manifest, and never fails the move", async () => {
  const cases: Array<{ name: string; reason: string; overrides: (calls: { readStaged: number }) => Partial<AgentMigrationPrecopySourceDeps> }> = [
    { name: "fs", reason: "fs_unsupported", overrides: () => ({ probeFilesystem: async () => ({ ok: false, detail: "filesystem_type" }) }) },
    { name: "closed upload", reason: "deadline", overrides: () => ({ buildAndUpload: async () => { throw new Error("MIGRATION_CHUNK_PLAN_FAILED:409:migration_precopy_closed"); } }) },
    { name: "reprovisioned", reason: "reprovisioned", overrides: () => ({ buildAndUpload: async () => { throw new Error("MIGRATION_GENERATION_STALE"); } }) },
    { name: "upload", reason: "upload_failed", overrides: () => ({ buildAndUpload: async () => { throw new Error("MIGRATION_CHUNK_UPLOAD_FAILED:503"); } }) },
    { name: "target key", reason: "target_failed", overrides: () => ({ buildAndUpload: async () => { throw new Error("MIGRATION_TARGET_KEY_WAIT_TIMEOUT"); } }) },
    {
      name: "not staged in the wait",
      reason: "target_failed",
      overrides: () => {
        let now = Date.now();
        return {
          nowMs: () => now,
          wait: async (ms) => { now += ms; },
          readStaged: async () => ({ targetStagedAt: null, precopyEndedAt: null }),
          targetStagedWaitMs: 60_000,
        };
      },
    },
    {
      // The pass-1 budget ends before the staged wait would: the budget ran out, not the target.
      name: "budget caps the wait",
      reason: "deadline",
      overrides: () => {
        let now = Date.now();
        return {
          nowMs: () => now,
          wait: async (ms) => { now += ms; },
          readStaged: async () => ({ targetStagedAt: null, precopyEndedAt: null }),
          targetStagedWaitMs: 60_000,
          deadlineAtMs: now + 30_000,
        };
      },
    },
    {
      // The target reported /precopy/target-failed (PLAN-twopass PR 4): no 30-minute wait.
      name: "the Server ended it meanwhile",
      reason: "target_failed",
      overrides: () => ({ readStaged: async () => ({ targetStagedAt: null, precopyEndedAt: "2099-01-01T00:00:00.000Z" }) }),
    },
    { name: "budget already over", reason: "deadline", overrides: () => ({ deadlineAtMs: Date.now() - 1 }) },
  ];
  for (const each of cases) {
    await withRoot(async (root) => {
      const { deps, calls } = fakeDeps(root);
      Object.assign(deps, each.overrides(calls));
      const result = await runAgentMigrationPrecopyPass1(deps, signal());
      assert.equal(result.staged, false, each.name);
      assert.equal(result.abandonedReason, each.reason, each.name);
      assert.deepEqual(calls.ends, [{ outcome: "abandoned", abandonedReason: each.reason }], each.name);
      assert.equal(result.sourceDrainUntil, "2099-01-01T00:10:00.000Z", `${each.name}: the end's drain`);
      assert.equal(result.manifestPath, undefined, each.name);
      const left = await readdir(deps.stateDir).catch(() => [] as string[]);
      assert.equal(left.includes(AGENT_MIGRATION_PRECOPY_MANIFEST_FILE), false, `${each.name}: manifest dropped`);
    });
  }
});

test("pass 1 stops at its budget's end even mid-upload", async () => {
  await withRoot(async (root) => {
    const { deps, calls } = fakeDeps(root, {
      deadlineAtMs: Date.now() + 30,
      buildAndUpload: (_manifest, pass1Signal) => new Promise((_resolve, reject) => {
        pass1Signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    const result = await runAgentMigrationPrecopyPass1(deps, signal());
    assert.equal(result.abandonedReason, "deadline");
    assert.deepEqual(calls.ends, [{ outcome: "abandoned", abandonedReason: "deadline" }]);
  });
});

test("a cancelled run stops pass 1 without ending it", async () => {
  await withRoot(async (root) => {
    const controller = new AbortController();
    const { deps, calls } = fakeDeps(root, {
      buildAndUpload: (_manifest, pass1Signal) => new Promise((_resolve, reject) => {
        pass1Signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        controller.abort(new Error("cancelled"));
      }),
    });
    await assert.rejects(() => runAgentMigrationPrecopyPass1(deps, controller.signal), /cancelled/);
    assert.deepEqual(calls.ends, []);
  });
});

// RED proof (Archer on #17742): without drainUntilAfterEnd the result has no
// sourceDrainUntil and the drain runs to the lease's start + 70 min.
test("begin ok, /precopy/end fails 3 times: the drain runs to now + the ordinary window, not the lease's deadline", async () => {
  const now = Date.parse("2099-01-01T00:30:00.000Z");
  const failingEnd = () => {
    const counter = { attempts: 0 };
    return {
      counter,
      end: async () => {
        counter.attempts += 1;
        throw new Error("MIGRATION_PRECOPY_END_FAILED:503:http_error");
      },
    };
  };
  for (const path1 of ["staged", "abandoned"] as const) {
    await withRoot(async (root) => {
      const { counter, end } = failingEnd();
      const { deps } = fakeDeps(root, {
        nowMs: () => now,
        deadlineAtMs: now + 30 * 60_000,
        leaseSourceDrainUntilMs: now + 40 * 60_000,
        end,
        ...(path1 === "abandoned" ? { probeFilesystem: async () => ({ ok: false, detail: "platform" }) } : {}),
      });
      assert.equal(await beginAgentMigrationPrecopy(deps, signal()), null, "begun");
      const result = await runAgentMigrationPrecopyPass1(deps, signal());
      assert.equal(counter.attempts, 3, path1);
      assert.equal(result.staged, path1 === "staged");
      assert.equal(result.sourceDrainUntil, new Date(now + AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS).toISOString(), `${path1}: now + the ordinary window`);
    });
  }
  // A lease deadline nearer than that stays.
  await withRoot(async (root) => {
    const { end } = failingEnd();
    const { deps } = fakeDeps(root, {
      nowMs: () => now,
      leaseSourceDrainUntilMs: now + 60_000,
      end,
      probeFilesystem: async () => ({ ok: false, detail: "platform" }),
    });
    const result = await runAgentMigrationPrecopyPass1(deps, signal());
    assert.equal(result.sourceDrainUntil, new Date(now + 60_000).toISOString(), "min with the lease's");
  });
});

const lease = (overrides: Partial<AgentMigrationTransportLeaseMessage> = {}) => ({
  role: "source",
  sourceDrainUntil: "2099-01-01T01:10:00.000Z",
  precopy: { deadlineAt: "2099-01-01T01:00:00.000Z" },
  ...overrides,
}) as AgentMigrationTransportLeaseMessage;

test("a source runs pass 1 only on a precopy lease not yet ended, with a drain, from a Server with the routes", () => {
  assert.equal(migrationSourceRunsPrecopy(true, lease()), true);
  assert.equal(migrationSourceRunsPrecopy(false, lease()), false, "Server without migration:precopy-v1");
  assert.equal(migrationSourceRunsPrecopy(true, lease({ precopy: undefined })), false, "single pass");
  assert.equal(migrationSourceRunsPrecopy(true, lease({ precopy: { deadlineAt: "2099-01-01T01:00:00.000Z", endedAt: "2099-01-01T00:30:00.000Z" } })), false, "already ended");
  assert.equal(migrationSourceRunsPrecopy(true, lease({ sourceDrainUntil: undefined })), false, "no drain");
  assert.equal(migrationSourceRunsPrecopy(true, lease({ sourceDrainUntil: "not a date" })), false, "an unreadable drain");
  assert.equal(migrationSourceRunsPrecopy(true, lease({ role: "target" })), false, "the target");
});

test("the drain after pass 1 runs to the Server's answer; the summary says why pass 1 was given up, to ends that accept it", () => {
  const base = lease();
  assert.equal(migrationLeaseAfterPrecopy(base, null), base);
  assert.equal(migrationLeaseAfterPrecopy(base, { sourceDrainUntil: undefined }), base);
  assert.equal(migrationLeaseAfterPrecopy(base, { sourceDrainUntil: "2099-01-01T00:20:00.000Z" }).sourceDrainUntil, "2099-01-01T00:20:00.000Z");
  assert.equal("sourceDrainUntil" in migrationLeaseAfterPrecopy(base, { sourceDrainUntil: null }), false, "null: stop at once");

  const given = { staged: false, abandonedReason: "deadline" as const };
  assert.deepEqual(migrationSummaryPrecopy(true, base, given), { used: false, abandonedReason: "deadline" });
  const delta = {
    sentByReason: { new: 2, type: 0, stat: 3, link: 0, resized: 0, suspect: 1, other_device: 0, content: 1 },
    keptCount: 450_000,
    keptBytes: 9_000_000_000,
    deletedCount: 41,
    finalFileBytes: 9_180_000_000,
  };
  const used = migrationSummaryPrecopy(true, base, { staged: true }, delta);
  assert.deepEqual(used, {
    used: true,
    keptFileCount: 450_000,
    keptBytes: 9_000_000_000,
    resentFileCount: 7,
    resentBytes: 180_000_000,
    deletedCount: 41,
  }, "pass 2 is a delta of the staged pass 1: what it came to");
  assert.deepEqual(
    migrationSummaryPrecopy(true, base, { staged: true }, null),
    { used: false, abandonedReason: "error" },
    "staged, but pass 2 could not read its manifest: the bundle is whole",
  );
  assert.equal(migrationSummaryPrecopy(true, base, null), undefined);
  assert.equal(migrationSummaryPrecopy(false, base, given), undefined, "Server without the field");
  assert.equal(migrationSummaryPrecopy(true, lease({ precopy: undefined }), given), undefined, "target without the field");
});
