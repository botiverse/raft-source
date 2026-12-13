import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createAgentMigrationBundleSealer,
  generateAgentMigrationTargetKeyPair,
  openAgentMigrationBundleEncryption,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  AGENT_MIGRATION_PRECOPY_RECEIVED_FILE,
  AGENT_MIGRATION_PRECOPY_RECEIVED_SCHEMA_VERSION,
  AGENT_MIGRATION_PRECOPY_STAGED_FILE,
  AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION,
  agentMigrationPrecopyStagingPath,
  removeOtherGenerationPrecopyStaging,
  stageAgentMigrationPrecopy,
  type AgentMigrationPrecopyTargetDeps,
} from "./agentMigrationPrecopyTarget";
import {
  agentMigrationGenerationRootPath,
  streamAgentMigrationResumableBundle,
  type AgentMigrationControlManifest,
} from "./agentMigrationResumableBundle";
import { migrationTargetStagesPrecopy } from "./core";
import { DAEMON_MIGRATION_TRANSPORT_CAPABILITIES } from "./migrationTransportCapabilities";
import { AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY } from "@botiverse/raft-shared";
import { RAFT_MIGRATION_PRECOPY_STAGING_IDLE_MS, runRaftDiskJanitor } from "./raftDiskJanitor";

const identity = {
  migrationId: "migration-precopy-target",
  migrationGeneration: "generation-precopy-target",
  leaseId: "lease-precopy-target",
  agentId: "agent-precopy-target",
  sourceMachineId: "source-precopy-target",
  targetMachineId: "target-precopy-target",
};

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-precopy-target-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Pass 1 as the source packs it: a workspace with a file, a nested file and a symlink. */
async function buildPass1(root: string, options: { encrypted?: boolean } = {}) {
  const workspace = path.join(root, "source-workspace");
  await mkdir(path.join(workspace, "notes"), { recursive: true });
  await writeFile(path.join(workspace, "MEMORY.md"), "pass one\n");
  await writeFile(path.join(workspace, "notes", "a.txt"), "alpha\n");
  await symlink("MEMORY.md", path.join(workspace, "link"));
  const keyPair = options.encrypted ? generateAgentMigrationTargetKeyPair() : null;
  const sealer = keyPair ? createAgentMigrationBundleSealer({ identity, recipientPublicKey: keyPair.publicKey }) : null;
  const chunks = new Map<number, Buffer>();
  const built = await streamAgentMigrationResumableBundle({
    ...identity,
    workspacePath: workspace,
    maxBytes: 104857600,
    ...(sealer ? { encryption: sealer } : {}),
    async uploadChunk(chunk, bytes) {
      chunks.set(chunk.index, Buffer.from(bytes));
    },
  });
  sealer?.dispose();
  return { control: built.control, controlSha256: built.controlSha256, chunks, keyPair };
}

/** Target deps over a fake Server serving `pass1`; each test overrides the step it is about. */
function fakeDeps(
  root: string,
  pass1: { control: AgentMigrationControlManifest; controlSha256: string; chunks: Map<number, Buffer>; keyPair: ReturnType<typeof generateAgentMigrationTargetKeyPair> | null },
  overrides: Partial<AgentMigrationPrecopyTargetDeps> = {},
) {
  const calls = { reads: 0, downloads: 0, staged: [] as string[], failed: [] as string[], traces: [] as Array<{ outcome: string; attrs?: Record<string, unknown> }> };
  const deps: AgentMigrationPrecopyTargetDeps = {
    ...identity,
    generationRoot: agentMigrationGenerationRootPath(root, identity.migrationId, identity.migrationGeneration),
    deadlineAtMs: Date.now() + 60 * 60_000,
    readControl: async () => {
      calls.reads += 1;
      return calls.reads < 2 ? { kind: "wait" } : { kind: "ready", control: pass1.control, controlSha256: pass1.controlSha256 };
    },
    downloadChunks: async (control, chunksDirectory) => {
      calls.downloads += 1;
      await mkdir(chunksDirectory, { recursive: true });
      for (const chunk of control.bundle.chunks) await writeFile(path.join(chunksDirectory, `${chunk.index}.chunk`), pass1.chunks.get(chunk.index)!);
    },
    openBundle: (control) => (control.encryption ? openAgentMigrationBundleEncryption({ control, keyPair: pass1.keyPair! }) : null),
    reportStaged: async (controlSha256) => {
      calls.staged.push(controlSha256);
      return { recorded: true };
    },
    reportFailed: async (reason) => {
      calls.failed.push(reason);
      return { targetStagedAt: null };
    },
    trace: (outcome, attrs) => calls.traces.push({ outcome, ...(attrs ? { attrs } : {}) }),
    wait: async () => undefined,
    ...overrides,
  };
  return { deps, calls };
}

const signal = () => new AbortController().signal;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

for (const encrypted of [false, true]) {
  test(`pass 1 staged (${encrypted ? "encrypted" : "plaintext"}): extracted into <gen>/precopy/workspace, a received manifest with each file's sha256, precopy-staged.json last, chunks dropped, then target-staged`, async () => {
    await withRoot(async (root) => {
      const pass1 = await buildPass1(root, { encrypted });
      const { deps, calls } = fakeDeps(root, pass1);
      const result = await stageAgentMigrationPrecopy(deps, signal());
      const staging = agentMigrationPrecopyStagingPath(deps.generationRoot);
      assert.deepEqual(result, { outcome: "staged", controlSha256: pass1.controlSha256, stagingPath: staging, resumed: false });
      assert.deepEqual(calls.staged, [pass1.controlSha256]);
      assert.deepEqual(calls.failed, []);

      // The workspace as packed, never the agent's own directory.
      assert.equal(await readFile(path.join(staging, "workspace", "MEMORY.md"), "utf8"), "pass one\n");
      assert.equal(await readFile(path.join(staging, "workspace", "notes", "a.txt"), "utf8"), "alpha\n");
      assert.equal(await readlink(path.join(staging, "workspace", "link")), "MEMORY.md");
      assert.equal((await stat(staging)).mode & 0o777, 0o700, "the staging holds decrypted files: 0700");
      assert.ok(!(await readdir(staging)).includes("chunks"), "pass 1's chunks go once extracted (§C4)");

      const lines = (await readFile(path.join(staging, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown);
      assert.deepEqual(lines[0], {
        schemaVersion: AGENT_MIGRATION_PRECOPY_RECEIVED_SCHEMA_VERSION,
        migrationId: identity.migrationId,
        migrationGeneration: identity.migrationGeneration,
        controlSha256: pass1.controlSha256,
      });
      const entries = lines.slice(1, -1) as unknown[][];
      const byPath = new Map(entries.map((entry) => [entry[0] as string, entry]));
      assert.deepEqual(byPath.get("MEMORY.md")!.slice(1, 4), ["f", 9, sha256("pass one\n")]);
      assert.deepEqual(byPath.get("notes/a.txt")!.slice(1, 4), ["f", 6, sha256("alpha\n")]);
      assert.deepEqual(byPath.get("link"), ["link", "l", "MEMORY.md"]);
      assert.ok(![...byPath.keys()].some((name) => name.startsWith(".raft-migration/directory-modes")), "directory modes are applied, not listed");
      assert.deepEqual(lines.at(-1), { end: true, entries: entries.length, fileBytes: 15 });

      const record = JSON.parse(await readFile(path.join(staging, AGENT_MIGRATION_PRECOPY_STAGED_FILE), "utf8")) as Record<string, unknown>;
      const receivedBytes = await readFile(path.join(staging, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE));
      assert.equal(record.schemaVersion, AGENT_MIGRATION_PRECOPY_STAGED_SCHEMA_VERSION);
      assert.equal(record.controlSha256, pass1.controlSha256);
      assert.equal(record.bundleSha256, pass1.control.bundle.sha256);
      assert.equal(record.entryCount, entries.length);
      assert.equal(record.receivedSha256, createHash("sha256").update(receivedBytes).digest("hex"));
      assert.deepEqual(calls.traces.map((trace) => trace.outcome), ["chunks_downloaded", "extracted", "target_staged"]);
      assert.equal(calls.traces[1]!.attrs?.bundle_encryption, encrypted ? "aead-v1" : "none");
    });
  });
}

test("pass 1 on a restarted target: a complete staging for the same control is reported again, not redone; a cut-short one is redone", async () => {
  await withRoot(async (root) => {
    const pass1 = await buildPass1(root);
    const first = fakeDeps(root, pass1);
    await stageAgentMigrationPrecopy(first.deps, signal());

    const again = fakeDeps(root, pass1);
    assert.deepEqual(await stageAgentMigrationPrecopy(again.deps, signal()), {
      outcome: "staged",
      controlSha256: pass1.controlSha256,
      stagingPath: agentMigrationPrecopyStagingPath(again.deps.generationRoot),
      resumed: true,
    });
    assert.equal(again.calls.downloads, 0, "nothing downloaded again");
    assert.deepEqual(again.calls.staged, [pass1.controlSha256]);

    // The received manifest no longer matches the record (a crash mid-write): redone from the chunks.
    const staging = agentMigrationPrecopyStagingPath(again.deps.generationRoot);
    await writeFile(path.join(staging, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE), "cut short\n");
    await writeFile(path.join(staging, "workspace", "stray.txt"), "left by the crash\n");
    const redo = fakeDeps(root, pass1);
    const result = await stageAgentMigrationPrecopy(redo.deps, signal());
    assert.equal(result.outcome, "staged");
    assert.equal(redo.calls.downloads, 1);
    assert.ok(!(await readdir(path.join(staging, "workspace"))).includes("stray.txt"), "the workspace is extracted afresh");
  });
});

test("pass 1 fails on the target: the staging goes, /precopy/target-failed names the step, and the move is not failed", async () => {
  const cases: Array<{ name: string; reason: string; overrides: (pass1: Awaited<ReturnType<typeof buildPass1>>) => Partial<AgentMigrationPrecopyTargetDeps> }> = [
    { name: "control of another lease", reason: "control_invalid", overrides: (pass1) => ({ leaseId: "another-lease", readControl: async () => ({ kind: "ready", control: pass1.control, controlSha256: pass1.controlSha256 }) }) },
    { name: "control digest", reason: "control_invalid", overrides: (pass1) => ({ readControl: async () => ({ kind: "ready", control: pass1.control, controlSha256: "0".repeat(64) }) }) },
    { name: "download", reason: "download_failed", overrides: () => ({ downloadChunks: async () => { throw new Error("MIGRATION_CHUNK_DOWNLOAD_FAILED:403"); } }) },
    { name: "key", reason: "decrypt_failed", overrides: () => ({ openBundle: () => { throw new Error("MIGRATION_BUNDLE_DECRYPT_FAILED"); } }) },
    {
      name: "a corrupt chunk",
      reason: "extract_failed",
      overrides: (pass1) => ({
        downloadChunks: async (control, chunksDirectory) => {
          await mkdir(chunksDirectory, { recursive: true });
          for (const chunk of control.bundle.chunks) {
            const bytes = Buffer.from(pass1.chunks.get(chunk.index)!);
            bytes[0] = bytes[0]! ^ 0xff;
            await writeFile(path.join(chunksDirectory, `${chunk.index}.chunk`), bytes);
          }
        },
      }),
    },
    { name: "staged report", reason: "report_failed", overrides: () => ({ reportStaged: async () => { throw new Error("MIGRATION_PRECOPY_TARGET_STAGED_FAILED:500"); } }) },
  ];
  for (const each of cases) {
    await withRoot(async (root) => {
      const pass1 = await buildPass1(root);
      const { deps, calls } = fakeDeps(root, pass1);
      Object.assign(deps, each.overrides(pass1));
      const result = await stageAgentMigrationPrecopy(deps, signal());
      assert.deepEqual(result, { outcome: "not_staged", reason: "failed", failureReason: each.reason }, each.name);
      assert.deepEqual(calls.failed, [each.reason], each.name);
      assert.deepEqual(calls.staged, [], each.name);
      // #35 (Tenny 15962ae3): a control the lease refuses (a plaintext pass 1
      // for an encrypted generation) is refused before any chunk is fetched.
      // RED proof: open the bundle after the download and this count is 1.
      if (each.name === "key") assert.equal(calls.downloads, 0, "key: refused before the download");
      await assert.rejects(stat(agentMigrationPrecopyStagingPath(deps.generationRoot)), /ENOENT/, `${each.name}: the staging is gone`);
      const failedTrace = calls.traces.find((trace) => trace.outcome === "target_failed");
      assert.equal(failedTrace?.attrs?.reason, each.reason, each.name);
      assert.ok(!JSON.stringify(failedTrace).includes(root), `${each.name}: no path in the trace`);
    });
  }
});

// Tenny on #17750: every staged answer lost, but the Server recorded it.
// RED proof: drop the report-stage branch and the staging is removed while
// the Server holds "staged" (pass 2 then has nothing to merge into).
test("pass 1 whose staged report got no answer asks target-failed first, and keeps its staging when the Server says staged stands", async () => {
  for (const [targetStagedAt, kept] of [["2099-01-01T00:00:00.000Z", true], [null, false]] as const) {
    await withRoot(async (root) => {
      const pass1 = await buildPass1(root);
      const { deps, calls } = fakeDeps(root, pass1, {
        reportStaged: async () => { throw new Error("MIGRATION_PRECOPY_TARGET_STAGED_FAILED:502"); },
      });
      deps.reportFailed = async (reason) => {
        calls.failed.push(reason);
        // Asked before anything is dropped.
        await stat(path.join(agentMigrationPrecopyStagingPath(deps.generationRoot), AGENT_MIGRATION_PRECOPY_STAGED_FILE));
        return { targetStagedAt };
      };
      const result = await stageAgentMigrationPrecopy(deps, signal());
      const staging = agentMigrationPrecopyStagingPath(deps.generationRoot);
      assert.deepEqual(calls.failed, ["report_failed"]);
      if (kept) {
        assert.deepEqual(result, { outcome: "staged", controlSha256: pass1.controlSha256, stagingPath: staging, resumed: false });
        assert.equal(await readFile(path.join(staging, "workspace", "MEMORY.md"), "utf8"), "pass one\n");
      } else {
        assert.deepEqual(result, { outcome: "not_staged", reason: "failed", failureReason: "report_failed" });
        await assert.rejects(stat(staging), /ENOENT/);
      }
    });
  }
});

test("pass 1 a target cannot report failed: still not staged, and the move goes on", async () => {
  await withRoot(async (root) => {
    const pass1 = await buildPass1(root);
    const { deps, calls } = fakeDeps(root, pass1, {
      downloadChunks: async () => { throw new Error("MIGRATION_OBJECT_STORE_UNREACHABLE"); },
      reportFailed: async () => { throw new Error("MIGRATION_PRECOPY_TARGET_FAILED_REPORT_FAILED:401"); },
    });
    assert.deepEqual(await stageAgentMigrationPrecopy(deps, signal()), { outcome: "not_staged", reason: "failed", failureReason: "download_failed" });
    assert.ok(calls.traces.some((trace) => trace.outcome === "target_failed_report_failed"));
  });
});

test("pass 1 with nothing to stage: not offered, closed, ended before the upload completed, or an older Server; nothing is written or reported", async () => {
  for (const detail of ["not_offered", "closed", "ended", "unavailable"] as const) {
    await withRoot(async (root) => {
      const pass1 = await buildPass1(root);
      const { deps, calls } = fakeDeps(root, pass1, { readControl: async () => ({ kind: "over", detail }) });
      assert.deepEqual(await stageAgentMigrationPrecopy(deps, signal()), { outcome: "not_staged", reason: detail });
      assert.deepEqual([calls.downloads, calls.staged.length, calls.failed.length], [0, 0, 0], detail);
      await assert.rejects(stat(agentMigrationPrecopyStagingPath(deps.generationRoot)), /ENOENT/, detail);
    });
  }
});

test("pass 1 staged too late (the Server answers null: pass 2 is under way): the staging goes", async () => {
  await withRoot(async (root) => {
    const pass1 = await buildPass1(root);
    const { deps, calls } = fakeDeps(root, pass1, { reportStaged: async () => ({ recorded: false }) });
    assert.deepEqual(await stageAgentMigrationPrecopy(deps, signal()), { outcome: "not_staged", reason: "late" });
    assert.deepEqual(calls.failed, []);
    await assert.rejects(stat(agentMigrationPrecopyStagingPath(deps.generationRoot)), /ENOENT/);
  });
});

test("pass 1 past its budget: polling stops at precopy.deadlineAt, nothing is reported failed", async () => {
  await withRoot(async (root) => {
    const pass1 = await buildPass1(root);
    const past = fakeDeps(root, pass1, { deadlineAtMs: Date.now() - 1 });
    assert.deepEqual(await stageAgentMigrationPrecopy(past.deps, signal()), { outcome: "not_staged", reason: "deadline" });
    assert.equal(past.calls.reads, 0);

    const soon = fakeDeps(root, pass1, {
      deadlineAtMs: Date.now() + 50,
      readControl: async () => ({ kind: "wait" }),
      wait: (ms, waitSignal) => new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, Math.min(ms, 20));
        waitSignal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(waitSignal.reason);
        }, { once: true });
      }),
    });
    assert.deepEqual(await stageAgentMigrationPrecopy(soon.deps, signal()), { outcome: "not_staged", reason: "deadline" });
    assert.deepEqual(soon.calls.failed, []);
  });
});

test("pass 1 stopped (cancel, or pass 2's control arrived): it throws, and reports nothing", async () => {
  await withRoot(async (root) => {
    const pass1 = await buildPass1(root);
    const controller = new AbortController();
    const { deps, calls } = fakeDeps(root, pass1, {
      downloadChunks: async () => {
        controller.abort(new Error("MIGRATION_CANCEL_REQUESTED"));
        throw new Error("aborted");
      },
    });
    await assert.rejects(stageAgentMigrationPrecopy(deps, controller.signal), /MIGRATION_CANCEL_REQUESTED/);
    assert.deepEqual([calls.failed.length, calls.staged.length], [0, 0]);
  });
});

test("a reprovision voids the old generation's staging; this generation's stays", async () => {
  await withRoot(async (root) => {
    const old = agentMigrationPrecopyStagingPath(agentMigrationGenerationRootPath(root, identity.migrationId, "generation-old"));
    const current = agentMigrationPrecopyStagingPath(agentMigrationGenerationRootPath(root, identity.migrationId, identity.migrationGeneration));
    await mkdir(path.join(old, "workspace"), { recursive: true });
    await mkdir(path.join(current, "workspace"), { recursive: true });
    assert.equal(await removeOtherGenerationPrecopyStaging({ slockHome: root, migrationId: identity.migrationId, migrationGeneration: identity.migrationGeneration }), 1);
    await assert.rejects(stat(old), /ENOENT/);
    await stat(current);
  });
});

test("janitor: a target's pass-1 staging idle over a day goes (decrypted files), a fresh one stays", async () => {
  await withRoot(async (root) => {
    const now = new Date("2026-12-01T12:00:00.000Z");
    const idle = agentMigrationPrecopyStagingPath(agentMigrationGenerationRootPath(root, "migration-idle", "generation-idle"));
    const fresh = agentMigrationPrecopyStagingPath(agentMigrationGenerationRootPath(root, "migration-fresh", "generation-fresh"));
    for (const staging of [idle, fresh]) {
      await mkdir(path.join(staging, "workspace"), { recursive: true });
      await writeFile(path.join(staging, "workspace", "secret.txt"), "decrypted\n");
    }
    const old = new Date(now.getTime() - RAFT_MIGRATION_PRECOPY_STAGING_IDLE_MS - 60_000);
    for (const entry of [path.join(idle, "workspace"), idle]) await utimes(entry, old, old);
    const recent = new Date(now.getTime() - 60_000);
    for (const entry of [path.join(fresh, "workspace"), fresh]) await utimes(entry, recent, recent);
    const result = await runRaftDiskJanitor({ slockHome: root, now });
    assert.equal(result.migrationPrecopyStagingsRemoved, 1);
    await assert.rejects(stat(idle), /ENOENT/);
    await stat(path.join(fresh, "workspace", "secret.txt"));
  });
});

test("target-precopy is advertised now that pass 2 merges (PLAN-twopass PR 5); a precopy target lease is staged only with the Server's routes", () => {
  assert.ok(
    DAEMON_MIGRATION_TRANSPORT_CAPABILITIES.includes(AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY),
    "the merge, the final-manifest check and the refusal of a delta without its staging ship together",
  );
  const lease = { role: "target" as const, precopy: { deadlineAt: "2099-01-01T01:00:00.000Z" } };
  assert.equal(migrationTargetStagesPrecopy(true, lease), true);
  assert.equal(migrationTargetStagesPrecopy(false, lease), false, "Server without migration:precopy-v1");
  assert.equal(migrationTargetStagesPrecopy(true, { ...lease, role: "source" }), false);
  assert.equal(migrationTargetStagesPrecopy(true, { role: "target", precopy: undefined }), false);
  assert.equal(migrationTargetStagesPrecopy(true, { role: "target", precopy: { deadlineAt: "2099-01-01T01:00:00.000Z", endedAt: "2099-01-01T00:30:00.000Z" } }), false);
  assert.equal(migrationTargetStagesPrecopy(true, { role: "target", precopy: { deadlineAt: "not a date" } }), false);
});
