import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentMigrationPrecopyDeltaPlanner } from "./agentMigrationPrecopyDelta";
import {
  AgentMigrationPrecopyStagingMissingError,
  AgentMigrationPrecopyVerifyError,
  mergeAgentMigrationPrecopyStaging,
  readAgentMigrationPrecopyStagingFor,
  type AgentMigrationPrecopyRetransmitBundle,
} from "./agentMigrationPrecopyMerge";
import { AgentMigrationPrecopyManifestWriter } from "./agentMigrationPrecopySource";
import {
  AGENT_MIGRATION_PRECOPY_RECEIVED_FILE,
  AGENT_MIGRATION_PRECOPY_STAGED_FILE,
  agentMigrationPrecopyStagingPath,
  removeAgentMigrationPrecopyStaging,
  stageAgentMigrationPrecopy,
} from "./agentMigrationPrecopyTarget";
import {
  agentMigrationGenerationRootPath,
  commitAgentMigrationStagedWorkspace,
  readAgentMigrationSkippedLinks,
  streamAgentMigrationPathListBundle,
  streamAgentMigrationResumableBundle,
  type AgentMigrationControlManifest,
  type AgentMigrationCreateSymlink,
} from "./agentMigrationResumableBundle";

const identity = {
  agentId: "agent-merge",
  migrationId: "migration-merge",
  migrationGeneration: "generation-merge",
  leaseId: "lease-merge",
  sourceMachineId: "source-merge",
  targetMachineId: "target-merge",
};
const FUTURE_T0_NS = BigInt(Date.now() + 3_600_000) * 1_000_000n;

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-precopy-merge-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function packTo<T extends { control: AgentMigrationControlManifest; controlSha256: string }>(chunksDirectory: string, build: (upload: (index: number, bytes: Buffer) => Promise<void>) => Promise<T>): Promise<T> {
  await mkdir(chunksDirectory, { recursive: true });
  return await build(async (index, bytes) => {
    await writeFile(path.join(chunksDirectory, `${index}.chunk`), bytes);
  });
}

/** The source workspace, as files, symlinks, modes and directories (empty ones included). */
async function seedWorkspace(workspace: string): Promise<void> {
  await mkdir(path.join(workspace, "notes", "deep"), { recursive: true });
  await mkdir(path.join(workspace, ".git", "refs"), { recursive: true });
  await mkdir(path.join(workspace, "goes-away"), { recursive: true });
  await writeFile(path.join(workspace, "MEMORY.md"), "memory v1\n");
  await writeFile(path.join(workspace, "notes", "same.md"), "same\n");
  await writeFile(path.join(workspace, "notes", "edit.md"), "before\n");
  await writeFile(path.join(workspace, "notes", "deep", "gone.md"), "gone\n");
  await writeFile(path.join(workspace, "notes", "run.sh"), "#!/bin/sh\n");
  await writeFile(path.join(workspace, "notes", "retype"), "a file first\n");
  await writeFile(path.join(workspace, "goes-away", "only.txt"), "only\n");
  await writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(workspace, ".git", "config"), "[core]\n");
  await writeFile(path.join(workspace, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 3));
  await symlink("notes/same.md", path.join(workspace, "link"));
}

/** While the agent ran: changed, added, deleted, mode-changed, retyped; a new empty directory, a directory gone. */
async function changeWorkspace(workspace: string): Promise<void> {
  await writeFile(path.join(workspace, "notes", "edit.md"), "after, longer\n");
  await writeFile(path.join(workspace, "notes", "added.md"), "added\n");
  await unlink(path.join(workspace, "notes", "deep", "gone.md"));
  await chmod(path.join(workspace, "notes", "run.sh"), 0o755);
  await unlink(path.join(workspace, "notes", "retype"));
  await symlink("same.md", path.join(workspace, "notes", "retype"));
  await mkdir(path.join(workspace, "empty-now"));
  await rm(path.join(workspace, "goes-away"), { recursive: true });
  await writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/feature\n");
}

type TreeEntry = { type: "dir"; mode: number } | { type: "file"; mode: number; sha256: string } | { type: "link"; target: string };

async function snapshot(root: string, relative = ""): Promise<Map<string, TreeEntry>> {
  const tree = new Map<string, TreeEntry>();
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const entryPath = relative ? `${relative}/${name}` : name;
    if (entryPath === ".raft-migration") continue;
    const absolute = path.join(root, entryPath);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) {
      tree.set(entryPath, { type: "link", target: await readlink(absolute) });
    } else if (stat.isDirectory()) {
      tree.set(entryPath, { type: "dir", mode: (stat.mode & 0o777) | 0o700 });
      for (const [childPath, child] of await snapshot(root, entryPath)) tree.set(childPath, child);
    } else {
      tree.set(entryPath, { type: "file", mode: stat.mode & 0o777, sha256: createHash("sha256").update(await readFile(absolute)).digest("hex") });
    }
  }
  return tree;
}

/**
 * Pass 1 packed and staged on the target as stageAgentMigrationPrecopy does,
 * the workspace changed, pass 2 packed as a delta of it. Returns what the
 * merge needs and a retransmit that packs the asked entries from `workspace`.
 */
async function twoPasses(root: string, options: {
  afterStaged?: (staging: string) => Promise<void>;
  stageOnWindows?: AgentMigrationCreateSymlink;
  /** More source changes while the agent ran, after changeWorkspace. */
  alsoChange?: (workspace: string) => Promise<void>;
} = {}) {
  const workspace = path.join(root, "source");
  await seedWorkspace(workspace);
  const manifestPath = path.join(root, "source-state", "precopy-manifest.ndjson");
  const manifest = await AgentMigrationPrecopyManifestWriter.create({ filePath: manifestPath, migrationId: identity.migrationId, migrationGeneration: identity.migrationGeneration, t0Ns: FUTURE_T0_NS });
  const pass1Chunks = path.join(root, "pass1-chunks");
  const pass1 = await packTo(pass1Chunks, (upload) => streamAgentMigrationResumableBundle({
    ...identity, workspacePath: workspace, maxBytes: 64 * 1024 * 1024, chunkSizeBytes: 1024 * 1024, precopyManifest: manifest,
    uploadChunk: (chunk, bytes) => upload(chunk.index, bytes),
  }));
  await manifest.finish(pass1.controlSha256);

  const generationRoot = agentMigrationGenerationRootPath(path.join(root, "target-home"), identity.migrationId, identity.migrationGeneration);
  const stage = () => stageAgentMigrationPrecopy({
    ...identity,
    generationRoot,
    ...(options.stageOnWindows ? { createSymlink: options.stageOnWindows } : {}),
    deadlineAtMs: Date.now() + 60_000,
    readControl: async () => ({ kind: "ready", control: pass1.control, controlSha256: pass1.controlSha256 }),
    downloadChunks: async (control, chunksDirectory) => {
      await mkdir(chunksDirectory, { recursive: true });
      for (const chunk of control.bundle.chunks) await writeFile(path.join(chunksDirectory, `${chunk.index}.chunk`), await readFile(path.join(pass1Chunks, `${chunk.index}.chunk`)));
    },
    openBundle: () => null,
    reportStaged: async () => ({ recorded: true }),
    reportFailed: async () => ({ targetStagedAt: null }),
    trace: () => undefined,
    wait: async () => undefined,
  }, new AbortController().signal);
  const staged = options.stageOnWindows ? await onPlatform("win32", stage) : await stage();
  assert.equal(staged.outcome, "staged");
  const staging = agentMigrationPrecopyStagingPath(generationRoot);
  await options.afterStaged?.(staging);

  await changeWorkspace(workspace);
  await options.alsoChange?.(workspace);
  const planner = await AgentMigrationPrecopyDeltaPlanner.open({
    manifestPath,
    pass1ControlSha256: pass1.controlSha256,
    migrationId: identity.migrationId,
    migrationGeneration: identity.migrationGeneration,
    workspaceDev: (await lstat(workspace, { bigint: true })).dev,
    finalManifestPath: path.join(root, "source-state", "precopy-final.ndjson"),
  });
  const pass2Chunks = path.join(root, "pass2-chunks");
  const pass2 = await packTo(pass2Chunks, (upload) => streamAgentMigrationResumableBundle({
    ...identity, workspacePath: workspace, maxBytes: 64 * 1024 * 1024, chunkSizeBytes: 1024 * 1024, precopyDelta: planner,
    uploadChunk: (chunk, bytes) => upload(chunk.index, bytes),
  }));
  const finalLines = (await readFile(planner.finalManifestPath, "utf8")).trimEnd().split("\n").slice(1, -1);
  const finalIndex = (entryPath: string) => finalLines.findIndex((line) => (JSON.parse(line) as [string])[0] === entryPath);
  /** Packs the asked final-manifest entries from `from` (default: the source workspace). */
  const retransmitFrom = (from: string, asked: Array<{ round: number; entries: number[] }>) =>
    async (round: number, entries: number[]): Promise<AgentMigrationPrecopyRetransmitBundle> => {
      asked.push({ round, entries });
      const paths = entries.map((index) => (JSON.parse(finalLines[index]!) as [string])[0]);
      const chunksDirectory = path.join(root, `retransmit-${round}-chunks`);
      const built = await packTo(chunksDirectory, (upload) => streamAgentMigrationPathListBundle({
        ...identity, workspacePath: from, paths, maxBytes: 64 * 1024 * 1024, chunkSizeBytes: 1024 * 1024,
        uploadChunk: (chunk, bytes) => upload(chunk.index, bytes),
      }));
      return { control: built.control, chunksDirectory };
    };
  return { workspace, generationRoot, staging, pass1, pass2, pass2Chunks, planner, finalIndex, retransmitFrom };
}

/** Rewrites one received line (what the target holds for `entryPath`) and re-pins the staged record. */
async function tamperReceived(staging: string, entryPath: string, line: unknown[] | null): Promise<void> {
  const receivedPath = path.join(staging, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE);
  const lines = (await readFile(receivedPath, "utf8")).trimEnd().split("\n");
  const index = lines.findIndex((existing) => existing.startsWith("[") && (JSON.parse(existing) as [string])[0] === entryPath);
  if (index === -1) lines.splice(lines.length - 1, 0, JSON.stringify(line));
  else if (line === null) lines.splice(index, 1);
  else lines[index] = JSON.stringify(line);
  const text = `${lines.join("\n")}\n`;
  await writeFile(receivedPath, text);
  const stagedPath = path.join(staging, AGENT_MIGRATION_PRECOPY_STAGED_FILE);
  const record = JSON.parse(await readFile(stagedPath, "utf8")) as Record<string, unknown>;
  record.receivedSha256 = createHash("sha256").update(text).digest("hex");
  await writeFile(stagedPath, JSON.stringify(record));
}

test("pass 2 merges into the staging to an exact copy: changed, added, deleted, mode-changed, retyped, empty and removed directories", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root);
    const asked: Array<{ round: number; entries: number[] }> = [];
    const traces: string[] = [];
    const merged = await mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(run.workspace, asked),
      trace: (outcome) => traces.push(outcome),
    });
    assert.deepEqual(asked, [], "nothing to ask for again");
    assert.equal(merged.rounds, 0);
    assert.equal(merged.pass1ControlSha256, run.pass1.controlSha256);
    assert.deepEqual(await snapshot(merged.stagingWorkspacePath), await snapshot(run.workspace), "the staging is exactly the source after the stop");
    assert.deepEqual(traces, ["merged", "compared"]);
    assert.deepEqual((await readdir(run.staging)).filter((name) => name.startsWith("delta")), [], "the extracted delta is gone");
  });
});

// Tenny on #17750. RED proof: skip the staged-record check and the merge
// extracts the delta over whatever is there.
test("a delta without the staging it names is refused, whatever else is there", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root);
    const otherPass1 = { ...run.pass2.control, precopy: { controlSha256: "e".repeat(64) } };
    await assert.rejects(
      mergeAgentMigrationPrecopyStaging({ control: otherPass1, chunksDirectory: run.pass2Chunks, generationRoot: run.generationRoot, retransmit: async () => { throw new Error("not asked"); } }),
      AgentMigrationPrecopyStagingMissingError,
      "another pass 1",
    );
    await rm(path.join(run.staging, AGENT_MIGRATION_PRECOPY_STAGED_FILE));
    await assert.rejects(
      mergeAgentMigrationPrecopyStaging({ control: run.pass2.control, chunksDirectory: run.pass2Chunks, generationRoot: run.generationRoot, retransmit: async () => { throw new Error("not asked"); } }),
      /MIGRATION_PRECOPY_STAGING_MISSING/,
      "no completion record (janitor, lost disk, cut short)",
    );
    await rm(run.staging, { recursive: true });
    await assert.rejects(
      mergeAgentMigrationPrecopyStaging({ control: run.pass2.control, chunksDirectory: run.pass2Chunks, generationRoot: run.generationRoot, retransmit: async () => { throw new Error("not asked"); } }),
      /MIGRATION_PRECOPY_STAGING_MISSING/,
      "no staging at all",
    );
  });
});

test("a merge that started is not merged again: the record is moved aside, so a restart refuses", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root);
    const input = { control: run.pass2.control, chunksDirectory: run.pass2Chunks, generationRoot: run.generationRoot, retransmit: async (): Promise<never> => { throw new Error("not asked"); } };
    await mergeAgentMigrationPrecopyStaging(input);
    await assert.rejects(mergeAgentMigrationPrecopyStaging(input), /MIGRATION_PRECOPY_STAGING_MISSING/);
  });
});

test("the final-manifest check: an entry the staging holds otherwise is asked for again and fixed in round 1; an extra one is deleted", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      afterStaged: async (staging) => {
        // What this target received of notes/same.md is not what the source has (a
        // bad disk, a bug): pass 2 keeps it (stat unchanged), only the check finds it.
        await tamperReceived(staging, "notes/same.md", ["notes/same.md", "f", 5, "0".repeat(64), 0o644]);
        await writeFile(path.join(staging, "workspace", "notes", "same.md"), "SAME\n");
        // An entry only the target holds.
        await writeFile(path.join(staging, "workspace", "stray.txt"), "stray\n");
        await tamperReceived(staging, "stray.txt", ["stray.txt", "f", 6, createHash("sha256").update("stray\n").digest("hex"), 0o644]);
      },
    });
    const asked: Array<{ round: number; entries: number[] }> = [];
    const merged = await mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(run.workspace, asked),
    });
    assert.deepEqual(asked, [{ round: 1, entries: [run.finalIndex("notes/same.md")] }], "asked by final-manifest index, never by path");
    assert.equal(merged.rounds, 1);
    assert.deepEqual(await snapshot(merged.stagingWorkspacePath), await snapshot(run.workspace));
    // Archer, #17756 4: the round's chunks went once extracted.
    assert.equal(existsSync(path.join(root, "retransmit-1-chunks")), false);
  });
});

// Archer, #17756 3. RED proof: comparing only the asked entries, the merge
// succeeds with notes/edit.md holding the round's other bytes.
test("a retransmit round is checked whole: an entry it carries unasked that differs from the final manifest fails the merge", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      afterStaged: async (staging) => {
        await tamperReceived(staging, "notes/same.md", ["notes/same.md", "f", 5, "0".repeat(64), 0o644]);
      },
    });
    // The round answers what was asked, right, and notes/edit.md, wrong.
    const answering = path.join(root, "answering");
    await mkdir(path.join(answering, "notes"), { recursive: true });
    await writeFile(path.join(answering, "notes", "same.md"), "same\n");
    await writeFile(path.join(answering, "notes", "edit.md"), "not the source's\n");
    const asked: number[][] = [];
    const failure = await mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: async (round, entries) => {
        asked.push(entries);
        const chunksDirectory = path.join(root, `retransmit-${round}-chunks`);
        const built = await packTo(chunksDirectory, (upload) => streamAgentMigrationPathListBundle({
          ...identity, workspacePath: answering, paths: ["notes/edit.md", "notes/same.md"], maxBytes: 64 * 1024 * 1024, chunkSizeBytes: 1024 * 1024,
          uploadChunk: (chunk, bytes) => upload(chunk.index, bytes),
        }));
        return { control: built.control, chunksDirectory };
      },
      maxRounds: 1,
    }).then(() => null, (error: unknown) => error);
    assert.deepEqual(asked, [[run.finalIndex("notes/same.md")]]);
    assert.ok(failure instanceof AgentMigrationPrecopyVerifyError, String(failure));
    assert.equal(failure.mismatched, 1, "notes/edit.md");
  });
});

// Archer, #17756 2. RED proof: checking only the last component, the bundle
// carries outside/secret.md's bytes as notes/same.md.
test("a retransmit source never reads through a parent that became a symlink: the entry is left out and counted", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "source");
    const outside = path.join(root, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "same.md"), "outside the workspace\n");
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    // After the stop, notes/ was swapped for a symlink to a directory outside.
    await symlink(outside, path.join(workspace, "notes"));
    const chunksDirectory = path.join(root, "retransmit-chunks");
    const built = await packTo(chunksDirectory, (upload) => streamAgentMigrationPathListBundle({
      ...identity, workspacePath: workspace, paths: ["MEMORY.md", "notes/same.md"], maxBytes: 64 * 1024 * 1024, chunkSizeBytes: 1024 * 1024,
      uploadChunk: (chunk, bytes) => upload(chunk.index, bytes),
    }));
    assert.equal(built.packedCount, 1, "MEMORY.md only");
    assert.equal(built.unsafeParentCount, 1);
    assert.equal(built.control.archive.expandedBytes, "memory\n".length);
  });
});

// Archer, #17756 1. The invariant, not a RED proof: Node's recursive rm stops
// at the first entry it cannot remove, and on APFS the received manifest
// lists before workspace/, so a plain rm also keeps the workspace whole here.
// A crash between entries is what the record-first order is for.
test("a staging removal cut short never leaves the staged record beside a partial workspace", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root);
    const before = await snapshot(path.join(run.staging, "workspace"));
    // The staging directory itself is locked (EACCES on its entries); what is
    // under workspace/ could still be removed.
    await chmod(run.staging, 0o500);
    try {
      await assert.rejects(removeAgentMigrationPrecopyStaging(run.generationRoot));
    } finally {
      await chmod(run.staging, 0o700);
    }
    const recordKept = existsSync(path.join(run.staging, AGENT_MIGRATION_PRECOPY_STAGED_FILE));
    assert.equal(recordKept, true, "the record could not go");
    assert.deepEqual(await snapshot(path.join(run.staging, "workspace")), before, "so nothing else went: the staging is still whole");
    // Unlocked, the same removal finishes, the record first.
    await removeAgentMigrationPrecopyStaging(run.generationRoot);
    assert.equal(await readAgentMigrationPrecopyStagingFor(run.generationRoot, run.pass2.control), null);
    assert.equal(existsSync(run.staging), false);
  });
});

test("still not exact after two rounds: the merge fails with the count and the path classes, nothing committed", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      afterStaged: async (staging) => {
        await tamperReceived(staging, "notes/same.md", ["notes/same.md", "f", 5, "0".repeat(64), 0o644]);
        await tamperReceived(staging, "big.bin", ["big.bin", "f", 3 * 1024 * 1024, "1".repeat(64), 0o644]);
      },
    });
    // The source's answers keep differing from its own final manifest (a file
    // that changes after the stop): a copy with other bytes.
    const drifting = path.join(root, "drifting");
    await mkdir(path.join(drifting, "notes"), { recursive: true });
    await writeFile(path.join(drifting, "notes", "same.md"), "drift\n");
    await writeFile(path.join(drifting, "big.bin"), "drift\n");
    const asked: Array<{ round: number; entries: number[] }> = [];
    const failure = await mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(drifting, asked),
    }).then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof AgentMigrationPrecopyVerifyError, String(failure));
    assert.deepEqual(asked.map((round) => round.round), [1, 2], "two rounds, then no more");
    assert.equal(failure.mismatched, 2);
    assert.equal(failure.rounds, 2);
    assert.deepEqual(failure.classes, { onlyLocalGit: 0, onlyLocalPlain: 2 });
    assert.equal(failure.message, "MIGRATION_PRECOPY_VERIFY_MISMATCH:mismatched=2:rounds=2:onlyLocalGit=0:onlyLocalPlain=2");
    assert.ok(!failure.message.includes("same.md"), "no path in the receipt");
  });
});

test("a mismatch inside .git is counted as git metadata; an entry the source no longer answers for stays mismatched", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      afterStaged: async (staging) => {
        await tamperReceived(staging, ".git/config", [".git/config", "f", 7, "0".repeat(64), 0o644]);
      },
    });
    const asked: Array<{ round: number; entries: number[] }> = [];
    const failure = await mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      // The answer holds nothing (the path is gone on the source): an empty round.
      retransmit: run.retransmitFrom(path.join(root, "nowhere"), asked),
      maxRounds: 1,
    }).then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof AgentMigrationPrecopyVerifyError, String(failure));
    assert.deepEqual(asked, [{ round: 1, entries: [run.finalIndex(".git/config")] }]);
    assert.deepEqual(failure.classes, { onlyLocalGit: 1, onlyLocalPlain: 0 });
  });
});

/** Runs `work` as if on `platform` (process.platform), restoring it after. */
async function onPlatform<T>(platform: NodeJS.Platform, work: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return await work();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

/** symlink() as Windows answers it without Developer Mode or an administrator. */
const windowsRefusesSymlinks: AgentMigrationCreateSymlink = async (_linkTarget, linkPath) => {
  throw Object.assign(new Error(`EPERM: operation not permitted, symlink -> '${linkPath}'`), { code: "EPERM" });
};

/** Files only (a Windows target applies no directory modes): path → sha256 and mode. */
async function filesOf(root: string): Promise<Map<string, TreeEntry>> {
  return new Map([...await snapshot(root)].filter(([, entry]) => entry.type === "file"));
}

// #wg-agent-migration:#47. RED proof: without the skipped mark the pass-1
// link is not extracted, so the staging fails (or, merged, mismatches).
test("a Windows target that may not create symlinks: pass 1 and pass 2 leave them out, the final check accepts exactly those, and the merge names them", async () => {
  await withRoot(async (root) => {
    // `link` comes in pass 1 (unchanged after), `notes/retype` turns into a link in pass 2.
    const run = await twoPasses(root, { stageOnWindows: windowsRefusesSymlinks });
    const received = await readFile(path.join(run.staging, AGENT_MIGRATION_PRECOPY_RECEIVED_FILE), "utf8");
    assert.ok(received.includes(`${JSON.stringify(["link", "l", "notes/same.md", "skipped"])}\n`), "pass 1 marks the link it left out");
    assert.equal(existsSync(path.join(run.staging, "workspace", "link")), false);

    const asked: Array<{ round: number; entries: number[] }> = [];
    const traces: string[] = [];
    const merged = await onPlatform("win32", () => mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(run.workspace, asked),
      trace: (outcome) => traces.push(outcome),
      createSymlink: windowsRefusesSymlinks,
    }));
    assert.deepEqual(asked, [], "a skipped link is not asked for again");
    assert.equal(merged.rounds, 0);
    assert.deepEqual(merged.skippedLinks, ["link", "notes/retype"]);
    assert.deepEqual(traces, ["merged", "compared", "links_skipped"]);
    assert.deepEqual(await filesOf(merged.stagingWorkspacePath), await filesOf(run.workspace), "every file arrived");
    assert.equal(existsSync(path.join(merged.stagingWorkspacePath, "notes", "retype")), false, "pass 1's file went, the link that replaced it was left out");

    // The commit records them before the rename, for /arrived (also after a restart past it).
    const committed = await commitAgentMigrationStagedWorkspace({
      control: run.pass2.control,
      controlSha256: run.pass2.controlSha256,
      stagingWorkspacePath: merged.stagingWorkspacePath,
      finalWorkspacePath: path.join(root, "target-home", "agents", identity.agentId),
      extraction: { entries: merged.entries, bytes: merged.bytes },
      precopyControlSha256: merged.pass1ControlSha256,
      skippedLinks: { generationRootPath: run.generationRoot, paths: merged.skippedLinks },
    });
    assert.equal(committed.outcome, "committed");
    assert.deepEqual(await readAgentMigrationSkippedLinks(run.generationRoot), { count: 2, paths: ["link", "notes/retype"] });
  });
});

test("a Windows target: a skipped link the source deletes or turns into a directory drops out; one it points elsewhere is sent again and stays skipped", async () => {
  for (const [label, change, expected] of [
    ["deleted", (workspace: string) => unlink(path.join(workspace, "link")), ["notes/retype"]],
    ["now a directory", async (workspace: string) => {
      await unlink(path.join(workspace, "link"));
      await mkdir(path.join(workspace, "link"));
      await writeFile(path.join(workspace, "link", "inside.txt"), "inside\n");
    }, ["notes/retype"]],
    ["retargeted", async (workspace: string) => {
      await unlink(path.join(workspace, "link"));
      await symlink("MEMORY.md", path.join(workspace, "link"));
    }, ["link", "notes/retype"]],
  ] as const) {
    await withRoot(async (root) => {
      const run = await twoPasses(root, { stageOnWindows: windowsRefusesSymlinks, alsoChange: change });
      const asked: Array<{ round: number; entries: number[] }> = [];
      const merged = await onPlatform("win32", () => mergeAgentMigrationPrecopyStaging({
        control: run.pass2.control,
        chunksDirectory: run.pass2Chunks,
        generationRoot: run.generationRoot,
        retransmit: run.retransmitFrom(run.workspace, asked),
        createSymlink: windowsRefusesSymlinks,
      }));
      assert.deepEqual(asked, [], label);
      assert.deepEqual(merged.skippedLinks, expected, label);
      assert.deepEqual(await filesOf(merged.stagingWorkspacePath), await filesOf(run.workspace), label);
    });
  }
});

test("a Windows target: a link the staging lacks without the skipped mark is still asked for, and still fails when it never arrives", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      stageOnWindows: windowsRefusesSymlinks,
      // As if pass 1 had never received `link` (not skipped: missing).
      afterStaged: (staging) => tamperReceived(staging, "link", null),
    });
    // The source's answers never carry it (the copy has no `link`).
    const without = path.join(root, "without-link");
    await mkdir(without, { recursive: true });
    const asked: Array<{ round: number; entries: number[] }> = [];
    const failure = await onPlatform("win32", () => mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(without, asked),
      createSymlink: windowsRefusesSymlinks,
    })).then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof AgentMigrationPrecopyVerifyError, String(failure));
    assert.deepEqual(asked, [{ round: 1, entries: [run.finalIndex("link")] }, { round: 2, entries: [run.finalIndex("link")] }]);
    assert.equal(failure.mismatched, 1);
  });
});

test("a Windows target: a link that is missing is resent, and a resent link Windows refuses again is accepted as skipped", async () => {
  await withRoot(async (root) => {
    const run = await twoPasses(root, {
      stageOnWindows: windowsRefusesSymlinks,
      afterStaged: (staging) => tamperReceived(staging, "link", null),
    });
    const asked: Array<{ round: number; entries: number[] }> = [];
    const merged = await onPlatform("win32", () => mergeAgentMigrationPrecopyStaging({
      control: run.pass2.control,
      chunksDirectory: run.pass2Chunks,
      generationRoot: run.generationRoot,
      retransmit: run.retransmitFrom(run.workspace, asked),
      createSymlink: windowsRefusesSymlinks,
    }));
    assert.deepEqual(asked, [{ round: 1, entries: [run.finalIndex("link")] }]);
    assert.equal(merged.rounds, 1);
    assert.deepEqual(merged.skippedLinks, ["link", "notes/retype"]);
  });
});
