import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import {
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  AgentMigrationChunkDigestMismatchError,
  AgentMigrationWholeBundleDigestMismatchError,
  AgentMigrationWorkspaceConflictError,
  assertAgentMigrationWorkspaceMayFit,
  classifyAgentMigrationTargetResidue,
  missingAgentMigrationChunks,
  pipeFileExactly,
  readFileExactly,
  AGENT_MIGRATION_DIRECTORY_MODES_PATH,
  restoreAgentMigrationDirectoryModes,
  stageAndCommitAgentMigrationResumableBundle,
  readAgentMigrationSkippedLinks,
  type AgentMigrationCreateSymlink,
  type AgentMigrationPlacementStep,
  streamAgentMigrationResumableBundle,
  validateAgentMigrationControlManifest,
  verifyAndStoreAgentMigrationChunk,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
  type StreamAgentMigrationResumableBundleInput,
} from "./agentMigrationResumableBundle";
import { readAgentMigrationBundle, readVerifiedAgentMigrationChunks } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { AgentMigrationKeyPathUnreadableError } from "./agentMigrationExport";
import { AgentMigrationObjectStoreEntryCountLimitError } from "./agentMigrationObjectStoreBundle";
import { archiveCompletedAgentMigrationSourceWorkspace } from "./agentMigrationWorkspaceArchive";

test("resumable chunks reuse verified receipts and commit the staged workspace atomically", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-roundtrip-"));
  const sourceHome = path.join(root, "source");
  const targetHome = path.join(root, "target");
  const workspace = path.join(sourceHome, "agents", "agent-1");
  const finalWorkspace = path.join(targetHome, "agents", "agent-1");
  try {
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "resume-nonce=phase-b\n");
    await writeFile(path.join(workspace, "notes", "payload.bin"), randomBytes(2_500_000));
    await writeFile(path.join(workspace, "notes", "small.txt"), "small\n");
    await symlink("../MEMORY.md", path.join(workspace, "notes", "memory-link"));
    const built = await buildBundle({
      agentId: "agent-1",
      migrationId: "migration-1",
      migrationGeneration: "generation-1",
      leaseId: "lease-1",
      sourceMachineId: "source-machine",
      targetMachineId: "target-machine",
      workspacePath: workspace,
      maxBytes: 8 * 1024 * 1024,
      chunkSizeBytes: 1024 * 1024,
    });
    assert.ok(built.control.bundle.chunks.length >= 3);
    assert.equal(built.control.archive.entryCount, 5, "4 workspace entries and the directory-modes entry");
    assert.equal(built.control.transferSummary.includedFileCount, built.control.archive.entryCount);
    assert.equal(built.control.transferSummary.includedBytes, built.control.archive.expandedBytes);
    assert.deepEqual(Object.keys(built.control.transferSummary).sort(), [
      "excludedRegenerableByCategory",
      "excludedRegenerableCount",
      "includedBytes",
      "includedFileCount",
      "keyWorkspaceEntries",
    ]);
    assert.ok(built.controlBytes < AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES);

    const initialResidue = await classifyAgentMigrationTargetResidue({
      control: built.control,
      controlSha256: built.controlSha256,
      slockHome: targetHome,
      finalWorkspacePath: finalWorkspace,
    });
    assert.equal(initialResidue.classification, "idle");
    const chunksDirectory = path.join(initialResidue.generationRootPath, "chunks");

    const first = await verifyAndStoreAgentMigrationChunk({
      control: built.control,
      chunkIndex: 0,
      chunk: built.openChunk(0),
      chunksDirectory,
    });
    assert.equal(first.outcome, "stored");
    const duplicate = await verifyAndStoreAgentMigrationChunk({
      control: built.control,
      chunkIndex: 0,
      chunk: Readable.from([Buffer.from("this body is never consumed")]),
      chunksDirectory,
    });
    assert.equal(duplicate.outcome, "reused");
    assert.deepEqual(
      await missingAgentMigrationChunks({ control: built.control, chunksDirectory }),
      built.control.bundle.chunks.slice(1).map((chunk) => chunk.index),
    );

    for (const chunk of built.control.bundle.chunks.slice(1).reverse()) {
      await verifyAndStoreAgentMigrationChunk({
        control: built.control,
        chunkIndex: chunk.index,
        chunk: built.openChunk(chunk.index),
        chunksDirectory,
      });
    }
    assert.deepEqual(await missingAgentMigrationChunks({ control: built.control, chunksDirectory }), []);
    assert.equal((await classifyAgentMigrationTargetResidue({
      control: built.control,
      slockHome: targetHome,
      finalWorkspacePath: finalWorkspace,
    })).classification, "failed-residue");

    const committed = await stageAndCommitAgentMigrationResumableBundle({
      control: built.control,
      controlSha256: built.controlSha256,
      slockHome: targetHome,
      chunksDirectory,
      finalWorkspacePath: finalWorkspace,
      now: new Date("2026-07-26T00:00:00.000Z"),
    });
    assert.equal(committed.outcome, "committed");
    assert.equal(await readFile(path.join(finalWorkspace, "MEMORY.md"), "utf8"), "resume-nonce=phase-b\n");
    assert.deepEqual(
      await readFile(path.join(finalWorkspace, "notes", "payload.bin")),
      await readFile(path.join(workspace, "notes", "payload.bin")),
    );
    assert.equal(await readlink(path.join(finalWorkspace, "notes", "memory-link")), "../MEMORY.md");
    assert.equal(await readFile(path.join(finalWorkspace, "notes", "memory-link"), "utf8"), "resume-nonce=phase-b\n");
    assert.equal(
      JSON.parse(await readFile(path.join(finalWorkspace, ...AGENT_MIGRATION_COMMIT_MARKER_PATH.split("/")), "utf8")).controlSha256,
      built.controlSha256,
    );

    const replay = await stageAndCommitAgentMigrationResumableBundle({
      control: built.control,
      controlSha256: built.controlSha256,
      slockHome: targetHome,
      chunksDirectory,
      finalWorkspacePath: finalWorkspace,
    });
    assert.equal(replay.outcome, "already-committed");
    assert.equal((await classifyAgentMigrationTargetResidue({
      control: built.control,
      slockHome: targetHome,
      finalWorkspacePath: finalWorkspace,
    })).classification, "complete-old-copy");

    assert.equal(await archiveCompletedAgentMigrationSourceWorkspace({
      slockHome: sourceHome,
      dataDir: path.join(sourceHome, "agents"),
      agentId: "agent-1",
      migrationId: "migration-1",
    }), "archived");

    const rebuilt = await buildBundle({
      agentId: "agent-1",
      migrationId: "migration-1-next",
      migrationGeneration: "generation-1-next",
      leaseId: "lease-1-next",
      sourceMachineId: "target-machine",
      targetMachineId: "next-machine",
      workspacePath: finalWorkspace,
      maxBytes: 8 * 1024 * 1024,
      chunkSizeBytes: 1024 * 1024,
    });
    assert.equal(rebuilt.control.archive.entryCount, 5, "prior transport marker is never copied as user content");

    const returnResidue = await classifyAgentMigrationTargetResidue({
      control: rebuilt.control,
      controlSha256: rebuilt.controlSha256,
      slockHome: sourceHome,
      finalWorkspacePath: workspace,
    });
    assert.equal(returnResidue.classification, "idle", "source archive must free the exact A workspace path for return migration");
    const returnChunksDirectory = path.join(returnResidue.generationRootPath, "chunks");
    for (const chunk of rebuilt.control.bundle.chunks) {
      await verifyAndStoreAgentMigrationChunk({
        control: rebuilt.control,
        chunkIndex: chunk.index,
        chunk: rebuilt.openChunk(chunk.index),
        chunksDirectory: returnChunksDirectory,
      });
    }
    assert.equal((await stageAndCommitAgentMigrationResumableBundle({
      control: rebuilt.control,
      controlSha256: rebuilt.controlSha256,
      slockHome: sourceHome,
      chunksDirectory: returnChunksDirectory,
      finalWorkspacePath: workspace,
      now: new Date("2026-07-26T01:00:00.000Z"),
    })).outcome, "committed");
    assert.equal(await readFile(path.join(workspace, "MEMORY.md"), "utf8"), "resume-nonce=phase-b\n");
    assert.equal(
      JSON.parse(await readFile(path.join(workspace, ...AGENT_MIGRATION_COMMIT_MARKER_PATH.split("/")), "utf8")).migrationId,
      "migration-1-next",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("chunk verification rejects a bad digest and never creates a reusable receipt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-bad-chunk-"));
  const workspace = path.join(root, "source", "agents", "agent-2");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "payload.bin"), randomBytes(1_500_000));
    const built = await buildBundle({
      agentId: "agent-2",
      migrationId: "migration-2",
      migrationGeneration: "generation-2",
      leaseId: "lease-2",
      sourceMachineId: "source-machine",
      targetMachineId: "target-machine",
      workspacePath: workspace,
      maxBytes: 4 * 1024 * 1024,
      chunkSizeBytes: 1024 * 1024,
    });
    const chunksDirectory = path.join(root, "chunks");
    await assert.rejects(
      verifyAndStoreAgentMigrationChunk({
        control: built.control,
        chunkIndex: 0,
        chunk: Readable.from([Buffer.alloc(built.control.bundle.chunks[0].sizeBytes, 0x78)]),
        chunksDirectory,
      }),
      AgentMigrationChunkDigestMismatchError,
    );
    assert.deepEqual(
      await missingAgentMigrationChunks({ control: built.control, chunksDirectory }),
      built.control.bundle.chunks.map((chunk) => chunk.index),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("streamed archive validation rejects traversal and unsafe symlink headers", async () => {
  for (const malicious of [
    { name: "workspace/../escape.txt", type: "file" as const, body: Buffer.from("escape") },
    { name: "workspace/link", type: "symlink" as const, linkname: "../../escape", body: Buffer.alloc(0) },
    { name: "workspace/drive-absolute", type: "symlink" as const, linkname: "C:\\Users\\alice\\source-local-secret", body: Buffer.alloc(0) },
    { name: "workspace/drive-relative", type: "symlink" as const, linkname: "C:source-local-secret", body: Buffer.alloc(0) },
    { name: "workspace/unc", type: "symlink" as const, linkname: "\\\\server\\share\\source-local-secret", body: Buffer.alloc(0) },
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-unsafe-"));
    try {
      const archive = await tarGzip(malicious);
      const control = controlForBundle(archive, {
        entryCount: 1,
        expandedBytes: malicious.type === "file" ? malicious.body.byteLength : 0,
        maxEntryBytes: malicious.type === "file" ? malicious.body.byteLength : 0,
      });
      const residue = await classifyAgentMigrationTargetResidue({
        control,
        slockHome: path.join(root, "home"),
        finalWorkspacePath: path.join(root, "home", "agents", "agent"),
      });
      const chunksDirectory = path.join(residue.generationRootPath, "chunks");
      await verifyAndStoreAgentMigrationChunk({
        control,
        chunkIndex: 0,
        chunk: Readable.from([archive]),
        chunksDirectory,
      });
      await assert.rejects(
        stageAndCommitAgentMigrationResumableBundle({
          control,
          slockHome: path.join(root, "home"),
          chunksDirectory,
          finalWorkspacePath: path.join(root, "home", "agents", "agent"),
        }),
        /MIGRATION_OBJECT_STORE_UNSAFE_(?:PATH|LINK)/,
      );
      assert.equal((await classifyAgentMigrationTargetResidue({
        control,
        slockHome: path.join(root, "home"),
        finalWorkspacePath: path.join(root, "home", "agents", "agent"),
      })).classification, "failed-residue");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("streamed archive validation rejects unsupported entry types and declared entry-size overflow", async () => {
  for (const malicious of [
    {
      entry: { name: "workspace/hard-link", type: "link" as const, linkname: "workspace/source", body: Buffer.alloc(0) },
      archive: { entryCount: 1, expandedBytes: 0, maxEntryBytes: 0 },
      expected: /MIGRATION_ARCHIVE_ENTRY_TYPE_UNSUPPORTED/,
    },
    {
      entry: { name: "workspace/too-large", type: "file" as const, body: Buffer.from("too large") },
      archive: { entryCount: 1, expandedBytes: 9, maxEntryBytes: 0 },
      expected: /MIGRATION_ARCHIVE_ENTRY_SIZE_INVALID/,
    },
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-entry-contract-"));
    try {
      const bundle = await tarGzip(malicious.entry);
      const control = controlForBundle(bundle, malicious.archive);
      const residue = await classifyAgentMigrationTargetResidue({
        control,
        slockHome: root,
        finalWorkspacePath: path.join(root, "agents", "agent"),
      });
      const chunksDirectory = path.join(residue.generationRootPath, "chunks");
      await verifyAndStoreAgentMigrationChunk({
        control,
        chunkIndex: 0,
        chunk: Readable.from([bundle]),
        chunksDirectory,
      });
      await assert.rejects(
        stageAndCommitAgentMigrationResumableBundle({
          control,
          slockHome: root,
          chunksDirectory,
          finalWorkspacePath: path.join(root, "agents", "agent"),
        }),
        malicious.expected,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("whole-bundle verification is independent from per-chunk receipts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-whole-digest-"));
  try {
    const bundle = await tarGzip({ name: "workspace/file.txt", type: "file", body: Buffer.from("ok") });
    const control = controlForBundle(bundle, { entryCount: 1, expandedBytes: 2, maxEntryBytes: 2 });
    control.bundle.sha256 = "f".repeat(64);
    const residue = await classifyAgentMigrationTargetResidue({
      control,
      slockHome: root,
      finalWorkspacePath: path.join(root, "agents", "agent"),
    });
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    await verifyAndStoreAgentMigrationChunk({
      control,
      chunkIndex: 0,
      chunk: Readable.from([bundle]),
      chunksDirectory,
    });
    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({
        control,
        slockHome: root,
        chunksDirectory,
        finalWorkspacePath: path.join(root, "agents", "agent"),
      }),
      AgentMigrationWholeBundleDigestMismatchError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("target residue classification distinguishes user-owned and complete old copies without deleting either", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-residue-classes-"));
  const archive = gzipSync(Buffer.from("not-read-in-this-test"));
  const control = controlForBundle(archive, { entryCount: 0, expandedBytes: 0, maxEntryBytes: 0 });
  try {
    const userOwned = path.join(root, "user-owned");
    await mkdir(userOwned, { recursive: true });
    await writeFile(path.join(userOwned, "MEMORY.md"), "user data\n");
    assert.equal((await classifyAgentMigrationTargetResidue({
      control,
      slockHome: root,
      finalWorkspacePath: userOwned,
    })).classification, "user-owned");
    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({
        control,
        slockHome: root,
        chunksDirectory: path.join(root, "missing-chunks"),
        finalWorkspacePath: userOwned,
      }),
      AgentMigrationWorkspaceConflictError,
    );
    assert.equal(await readFile(path.join(userOwned, "MEMORY.md"), "utf8"), "user data\n");

    const oldCopy = path.join(root, "old-copy");
    await mkdir(path.join(oldCopy, ".raft-migration"), { recursive: true });
    await writeFile(path.join(oldCopy, AGENT_MIGRATION_COMMIT_MARKER_PATH), JSON.stringify({
      schemaVersion: "agent-migration-commit/v1",
      migrationId: "old",
      migrationGeneration: "old-generation",
      leaseId: "old-lease",
      agentId: "agent",
      sourceMachineId: "source",
      targetMachineId: "target",
      controlSha256: "a".repeat(64),
      bundleSha256: "b".repeat(64),
      committedAt: "2026-07-25T00:00:00.000Z",
    }));
    assert.equal((await classifyAgentMigrationTargetResidue({
      control,
      slockHome: root,
      finalWorkspacePath: oldCopy,
    })).classification, "complete-old-copy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("commit rejects a target workspace created after the earlier idle classification", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-late-workspace-conflict-"));
  const finalWorkspacePath = path.join(root, "agents", "agent");
  try {
    const bundle = await tarGzip({
      name: "workspace/MEMORY.md",
      type: "file",
      body: Buffer.from("incoming\n"),
    });
    const control = controlForBundle(bundle, {
      entryCount: 1,
      expandedBytes: 9,
      maxEntryBytes: 9,
    });
    const residue = await classifyAgentMigrationTargetResidue({
      control,
      slockHome: root,
      finalWorkspacePath,
    });
    assert.equal(residue.classification, "idle", "earlier residue classification should observe no workspace");
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    await verifyAndStoreAgentMigrationChunk({
      control,
      chunkIndex: 0,
      chunk: Readable.from([bundle]),
      chunksDirectory,
    });

    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({
        control,
        slockHome: root,
        chunksDirectory,
        finalWorkspacePath,
      }, {
        renameWorkspace: async (sourcePath, targetPath) => {
          await mkdir(targetPath, { recursive: true });
          await writeFile(path.join(targetPath, "MEMORY.md"), "late user data\n");
          await rename(sourcePath, targetPath);
        },
      }),
      AgentMigrationWorkspaceConflictError,
    );
    assert.equal(
      await readFile(path.join(finalWorkspacePath, "MEMORY.md"), "utf8"),
      "late user data\n",
      "commit-time TOCTOU fence must preserve the late workspace",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a 10GB-shaped bundle keeps the O(chunks) control manifest inside its fixed budget", () => {
  const chunkSizeBytes = 8 * 1024 * 1024;
  const totalBytes = 10 * 1024 * 1024 * 1024;
  const chunkCount = totalBytes / chunkSizeBytes;
  const chunks = Array.from({ length: chunkCount }, (_, index) => ({
    index,
    offsetBytes: index * chunkSizeBytes,
    sizeBytes: chunkSizeBytes,
    sha256: createHash("sha256").update(`chunk-${index}`).digest("hex"),
  }));
  const control: AgentMigrationControlManifest = {
    ...baseControl(),
    bundle: {
      contentType: "application/vnd.raft.agent-migration-bundle+tar+gzip",
      totalBytes,
      sha256: "f".repeat(64),
      chunkSizeBytes,
      chunks,
    },
    archive: {
      format: "tar+gzip",
      entryCount: 250_000,
      expandedBytes: totalBytes,
      maxEntryBytes: totalBytes,
      allowedEntryTypes: ["file", "symlink"],
    },
    transferSummary: transferSummaryForArchive(250_000, totalBytes),
  };
  const validated = validateAgentMigrationControlManifest(control);
  assert.equal(chunkCount, 1_280);
  assert.ok(validated.bytes < AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES);
  assert.throws(
    () => validateAgentMigrationControlManifest({
      ...control,
      transferSummary: { ...control.transferSummary, includedBytes: totalBytes - 1 },
    }),
    /MIGRATION_CONTROL_TRANSFER_SUMMARY_INVALID/,
  );
  assert.throws(
    () => validateAgentMigrationControlManifest({
      ...control,
      schemaVersion: "agent-migration-control/v1",
    } as unknown as AgentMigrationControlManifest),
    /MIGRATION_CONTROL_MANIFEST_SCHEMA_UNSUPPORTED/,
  );
});

function baseControl(): Omit<AgentMigrationControlManifest, "bundle" | "archive" | "transferSummary"> {
  return {
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity: {
      migrationId: "migration",
      migrationGeneration: "generation",
      leaseId: "lease",
      agentId: "agent",
      sourceMachineId: "source",
      targetMachineId: "target",
    },
    capability: { required: [AGENT_MIGRATION_CAPABILITY] },
    commit: {
      mode: "atomic-rename",
      markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH,
      requireWholeBundleDigest: true,
      requireAllChunkDigests: true,
      existingWorkspace: "idle-or-same-commit",
    },
  };
}

function controlForBundle(
  bundle: Buffer,
  archive: Pick<AgentMigrationControlManifest["archive"], "entryCount" | "expandedBytes" | "maxEntryBytes">,
): AgentMigrationControlManifest {
  return {
    ...baseControl(),
    bundle: {
      contentType: "application/vnd.raft.agent-migration-bundle+tar+gzip",
      totalBytes: bundle.byteLength,
      sha256: createHash("sha256").update(bundle).digest("hex"),
      chunkSizeBytes: 1024 * 1024,
      chunks: [{
        index: 0,
        offsetBytes: 0,
        sizeBytes: bundle.byteLength,
        sha256: createHash("sha256").update(bundle).digest("hex"),
      }],
    },
    archive: {
      format: "tar+gzip",
      ...archive,
      allowedEntryTypes: ["file", "symlink"],
    },
    transferSummary: transferSummaryForArchive(archive.entryCount, archive.expandedBytes),
  };
}

function transferSummaryForArchive(includedFileCount: number, includedBytes: number) {
  return {
    includedFileCount,
    includedBytes,
    excludedRegenerableCount: 0,
    excludedRegenerableByCategory: {
      thirdPartyDependencies: 0,
      caches: 0,
      buildArtifacts: 0,
      otherRegenerable: 0,
    },
    keyWorkspaceEntries: { memoryMdPresent: false, notesPresent: false },
  };
}

async function tarGzip(...entries: {
  name: string;
  type: "file" | "symlink" | "link";
  linkname?: string;
  body: Buffer;
}[]): Promise<Buffer> {
  const tarPack = pack();
  const chunks: Buffer[] = [];
  const completion = new Promise<Buffer>((resolve, reject) => {
    tarPack.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    tarPack.on("end", () => resolve(gzipSync(Buffer.concat(chunks))));
    tarPack.on("error", reject);
  });
  for (const entry of entries) {
    tarPack.entry({
      name: entry.name,
      type: entry.type,
      linkname: entry.linkname,
      size: entry.body.byteLength,
    }, entry.body);
  }
  tarPack.finalize();
  return await completion;
}

test("bundle build reports progress in phase order with growing counts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-progress-"));
  const workspace = path.join(root, "source", "agents", "agent-3");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "a.bin"), randomBytes(600_000));
    await writeFile(path.join(workspace, "b.bin"), randomBytes(900_000));
    const reports: { phase: string; files: number; bytes: number }[] = [];
    await streamToMemory(workspace, { onProgress: (progress) => reports.push({ ...progress }) });
    const phases = ["scanning", "packing"];
    for (let index = 1; index < reports.length; index += 1) {
      const previous = reports[index - 1];
      const current = reports[index];
      const phaseOrder = phases.indexOf(current.phase) - phases.indexOf(previous.phase);
      assert.ok(phaseOrder >= 0, `phase went backwards at report ${index}`);
      if (phaseOrder === 0) {
        assert.ok(current.files >= previous.files && current.bytes >= previous.bytes, `counts shrank at report ${index}`);
      }
    }
    assert.ok(reports.every((report) => phases.includes(report.phase)), "nothing is re-read after packing");
    assert.deepEqual(reports.at(-1), { phase: "packing", files: 2, bytes: 1_500_000 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const streamIdentity = {
  agentId: "agent-stream",
  migrationId: "migration-stream",
  migrationGeneration: "generation-stream",
  leaseId: "lease-stream",
  sourceMachineId: "source-machine",
  targetMachineId: "target-machine",
};

/** Streams a workspace and keeps every uploaded chunk, in upload order. */
async function streamToMemory(
  workspacePath: string,
  overrides: Partial<StreamAgentMigrationResumableBundleInput> = {},
  uploadDelayMs = 5,
) {
  const uploaded = new Map<number, Buffer>();
  const uploadOrder: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const streamed = await streamAgentMigrationResumableBundle({
    ...streamIdentity,
    workspacePath,
    maxBytes: 16 * 1024 * 1024,
    maxEntries: 100,
    chunkSizeBytes: 1024 * 1024,
    async uploadChunk(chunk: AgentMigrationControlChunk, bytes: Buffer) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, uploadDelayMs));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), chunk.sha256);
      assert.equal(bytes.byteLength, chunk.sizeBytes);
      uploaded.set(chunk.index, Buffer.from(bytes));
      uploadOrder.push(chunk.index);
      inFlight -= 1;
    },
    ...overrides,
  });
  return { ...streamed, uploaded, uploadOrder, maxInFlight };
}

test("the streamed summary carries excludedIgnoredBySource only for a Server that accepts it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-ignore-sources-"));
  const workspace = path.join(root, "agents", "agent-ignore-sources");
  try {
    await mkdir(path.join(workspace, "scratch"), { recursive: true });
    await mkdir(path.join(workspace, "repo", "checkout"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, "scratch", "big.log"), "ignored\n");
    await writeFile(path.join(workspace, "repo", "checkout", "x"), "abc");
    await writeFile(path.join(workspace, ".raftmigrateignore"), "scratch\n");
    await writeFile(path.join(workspace, ".raftbackupignore"), "**/checkout\n");
    const excludedIgnored = {
      count: 2,
      fileCount: 2,
      bytes: 11,
      largest: [{ path: "scratch", bytes: 8 }, { path: "repo/checkout", bytes: 3 }],
    };

    const older = await streamToMemory(workspace, {}, 0);
    assert.deepEqual(older.control.transferSummary.excludedIgnored, excludedIgnored);
    assert.equal("excludedIgnoredBySource" in older.control.transferSummary, false);

    const current = await streamToMemory(workspace, { reportIgnoredBySource: () => true }, 0);
    assert.deepEqual(current.control.transferSummary.excludedIgnored, excludedIgnored);
    assert.deepEqual(current.control.transferSummary.excludedIgnoredBySource, {
      userFile: { count: 0, fileCount: 0, bytes: 0 },
      agentFile: { count: 1, fileCount: 1, bytes: 3 },
      legacyFile: { count: 1, fileCount: 1, bytes: 8 },
      wildcard: { count: 1, fileCount: 1, bytes: 3 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the streamed bundle does not size ignored paths while scanning, yet its summary still reports their sizes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-ignore-apart-"));
  const workspace = path.join(root, "agents", "agent-ignore-apart");
  try {
    await mkdir(path.join(workspace, "repo", "datasets"), { recursive: true });
    for (let i = 0; i < 40; i += 1) await writeFile(path.join(workspace, "repo", "datasets", `m${i}.js`), "abcd");
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, ".raftbackupignore"), "**/datasets\n");
    const reports: { phase: string; files: number }[] = [];
    const streamed = await streamToMemory(workspace, { onProgress: (progress) => reports.push({ ...progress }) }, 0);
    const scanned = reports.filter((report) => report.phase === "scanning");
    assert.ok(scanned.every((report) => report.files <= 2), `scan counts only what moves: ${JSON.stringify(scanned)}`);
    assert.deepEqual(streamed.control.transferSummary.excludedIgnored, {
      count: 1,
      fileCount: 40,
      bytes: 160,
      largest: [{ path: "repo/datasets", bytes: 160 }],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the streamed summary marks its ignored totals partial when sizing stopped early, only for ends that accept it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-ignore-partial-"));
  const workspace = path.join(root, "agents", "agent-ignore-partial");
  try {
    await mkdir(path.join(workspace, "datasets"), { recursive: true });
    for (let i = 0; i < 40; i += 1) await writeFile(path.join(workspace, "datasets", `d${i}.csv`), "abcd");
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, ".raftbackupignore"), "datasets\n");

    const cut = await streamToMemory(workspace, { ignoredFileMeasureLimit: 10, reportIgnoredPartial: () => true }, 0);
    assert.equal(cut.control.transferSummary.excludedIgnored?.fileCount, 10);
    assert.equal(cut.control.transferSummary.excludedIgnoredPartial, true);

    const older = await streamToMemory(workspace, { ignoredFileMeasureLimit: 10, reportIgnoredPartial: () => false }, 0);
    assert.equal(older.control.transferSummary.excludedIgnored?.fileCount, 10);
    assert.equal("excludedIgnoredPartial" in older.control.transferSummary, false, "an older end gets the summary it always got");

    const whole = await streamToMemory(workspace, { reportIgnoredPartial: () => true }, 0);
    assert.equal(whole.control.transferSummary.excludedIgnored?.fileCount, 40);
    assert.equal("excludedIgnoredPartial" in whole.control.transferSummary, false, "sized in full: no mark");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Streams a workspace to memory and serves its chunks back, for target-side tests. */
async function buildBundle(input: Partial<StreamAgentMigrationResumableBundleInput> & { workspacePath: string }) {
  const streamed = await streamToMemory(input.workspacePath, input, 0);
  return {
    ...streamed,
    openChunk: (chunkIndex: number) => Readable.from([streamed.uploaded.get(chunkIndex)!]),
  };
}

test("a streamed bundle commits on the target with its transfer summary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-roundtrip-"));
  const sourceHome = path.join(root, "source");
  const targetHome = path.join(root, "target");
  const workspace = path.join(sourceHome, "agents", "agent-stream");
  const finalWorkspace = path.join(targetHome, "agents", "agent-stream");
  try {
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await mkdir(path.join(workspace, "node_modules", "dep"), { recursive: true });
    await mkdir(path.join(workspace, "scratch"), { recursive: true });
    await mkdir(path.join(workspace, ".raft-migration"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "streamed\n");
    await writeFile(path.join(workspace, "notes", "payload.bin"), randomBytes(2_500_000));
    await writeFile(path.join(workspace, "notes", "empty.txt"), "");
    await symlink("../MEMORY.md", path.join(workspace, "notes", "memory-link"));
    await writeFile(path.join(workspace, "node_modules", "dep", "index.js"), "regenerable\n");
    await writeFile(path.join(workspace, "scratch", "big.log"), "ignored\n");
    await writeFile(path.join(workspace, ".raftmigrateignore"), "scratch\n");
    // A past migration's commit marker is never moved.
    await writeFile(path.join(workspace, ...AGENT_MIGRATION_COMMIT_MARKER_PATH.split("/")), "{}");

    const reports: { phase: string; files: number; bytes: number }[] = [];
    // Slow uploads, so packing runs ahead until every upload slot is taken.
    const streamed = await streamToMemory(workspace, { onProgress: (progress) => reports.push({ ...progress }) }, 300);

    assert.ok(streamed.control.bundle.chunks.length >= 3);
    assert.ok(streamed.maxInFlight > 1, "chunks upload concurrently");
    assert.ok(streamed.maxInFlight <= 3, "at most three chunks are held for upload");
    assert.deepEqual([...streamed.uploaded.keys()].sort((a, b) => a - b), streamed.control.bundle.chunks.map((chunk) => chunk.index));
    assert.equal(streamed.control.archive.entryCount, 6, "5 workspace entries and the directory-modes entry");
    assert.deepEqual(streamed.control.transferSummary, {
      includedFileCount: 6,
      includedBytes: streamed.control.archive.expandedBytes,
      excludedRegenerableCount: 1,
      excludedRegenerableByCategory: { thirdPartyDependencies: 1, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
      keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: true },
      excludedIgnored: { count: 1, fileCount: 1, bytes: 8, largest: [{ path: "scratch", bytes: 8 }] },
    });
    assert.equal(streamed.resizedEntryCount, 0);
    const wholeBundle = Buffer.concat(streamed.control.bundle.chunks.map((chunk) => streamed.uploaded.get(chunk.index)!));
    assert.equal(createHash("sha256").update(wholeBundle).digest("hex"), streamed.control.bundle.sha256);
    assert.equal(wholeBundle.byteLength, streamed.control.bundle.totalBytes);
    assert.deepEqual(reports.filter((report) => report.phase === "packing").at(-1), {
      phase: "packing",
      files: 5,
      // Progress counts workspace files; the directory-modes entry is not one.
      bytes: 2_500_017,
    });
    assert.equal(reports.some((report) => report.phase === "hashing"), false, "nothing is re-read after packing");

    const residue = await classifyAgentMigrationTargetResidue({
      control: streamed.control,
      controlSha256: streamed.controlSha256,
      slockHome: targetHome,
      finalWorkspacePath: finalWorkspace,
    });
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    const steps: string[] = [];
    const traceStep = async <T>(step: AgentMigrationPlacementStep, work: () => Promise<T>): Promise<T> => {
      try {
        const result = await work();
        steps.push(`${step}:ok`);
        return result;
      } catch (error) {
        steps.push(`${step}:failed`);
        throw error;
      }
    };
    const stage = () => stageAndCommitAgentMigrationResumableBundle({
      control: streamed.control,
      controlSha256: streamed.controlSha256,
      slockHome: targetHome,
      chunksDirectory,
      finalWorkspacePath: finalWorkspace,
    }, { traceStep });
    await assert.rejects(stage(), /MIGRATION_CHUNKS_MISSING/);
    assert.deepEqual(steps, ["verify:failed"], "nothing is unpacked while chunks are missing");
    steps.length = 0;
    for (const chunk of streamed.control.bundle.chunks) {
      await verifyAndStoreAgentMigrationChunk({
        control: streamed.control,
        chunkIndex: chunk.index,
        chunk: Readable.from([streamed.uploaded.get(chunk.index)!]),
        chunksDirectory,
      });
    }
    const committed = await stage();
    assert.equal(committed.outcome, "committed");
    assert.deepEqual(steps, ["verify:ok", "unpack:ok", "commit:ok"]);
    assert.equal(await readFile(path.join(finalWorkspace, "MEMORY.md"), "utf8"), "streamed\n");
    assert.deepEqual(
      await readFile(path.join(finalWorkspace, "notes", "payload.bin")),
      await readFile(path.join(workspace, "notes", "payload.bin")),
    );
    assert.equal(await readFile(path.join(finalWorkspace, "notes", "empty.txt"), "utf8"), "");
    assert.equal(await readlink(path.join(finalWorkspace, "notes", "memory-link")), "../MEMORY.md");
    await assert.rejects(readFile(path.join(finalWorkspace, "scratch", "big.log")), /ENOENT/);
    await assert.rejects(readFile(path.join(finalWorkspace, "node_modules", "dep", "index.js")), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unsafe symlink targets are never bundled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-unsafe-link-"));
  const workspace = path.join(root, "workspace");
  const unsafeTargets = [
    path.join(root, "source-local-secret"),
    "C:\\Users\\alice\\source-local-secret",
    "C:source-local-secret",
    "\\\\server\\share\\source-local-secret",
  ];
  try {
    await mkdir(path.join(workspace, "nested"), { recursive: true });
    await writeFile(path.join(workspace, "target-file"), "content\n");
    await symlink("../target-file", path.join(workspace, "nested", "safe-link"));
    for (const [index, target] of unsafeTargets.entries()) {
      await symlink(target, path.join(workspace, `unsafe-link-${index}`));
    }
    const streamed = await streamToMemory(workspace);
    assert.equal(streamed.control.archive.entryCount, 3, "2 links and the directory-modes entry");
    const tarBytes = gunzipSync(Buffer.concat(streamed.control.bundle.chunks.map((chunk) => streamed.uploaded.get(chunk.index)!)));
    assert.ok(tarBytes.includes("workspace/nested/safe-link"));
    assert.ok(tarBytes.includes("../target-file"));
    assert.equal(tarBytes.includes("unsafe-link-"), false);
    for (const target of unsafeTargets) assert.equal(tarBytes.includes(target), false, target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("streaming the same workspace twice yields the same chunks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-deterministic-"));
  try {
    await mkdir(path.join(root, "b"), { recursive: true });
    await writeFile(path.join(root, "a.bin"), randomBytes(1_500_000));
    await writeFile(path.join(root, "b", "c.txt"), "c\n");
    await symlink("a.bin", path.join(root, "link"));
    const first = await streamToMemory(root);
    const second = await streamToMemory(root);
    assert.deepEqual(second.control.bundle, first.control.bundle);
    assert.equal(second.controlSha256, first.controlSha256);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unreadable files and directories are left behind, and named only for ends that accept it", { skip: process.getuid?.() === 0 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-unreadable-"));
  const workspace = path.join(root, "agents", "agent-unreadable");
  const lockedFile = path.join(workspace, "gradle", "daemon.out.log");
  const lockedSmall = path.join(workspace, "a-small.txt");
  const lockedDir = path.join(workspace, "docker-data");
  try {
    await mkdir(path.join(workspace, "gradle"), { recursive: true });
    await mkdir(lockedDir, { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, "kept.txt"), "kept");
    await writeFile(lockedSmall, "small");
    // Over the read-ahead size, so it takes the streamed path.
    await writeFile(lockedFile, Buffer.alloc(2 * 1024 * 1024, 1));
    await writeFile(path.join(lockedDir, "inside"), "x");
    await chmod(lockedFile, 0o000);
    await chmod(lockedSmall, 0o000);
    await chmod(lockedDir, 0o000);

    const named = await streamToMemory(workspace, { reportSkippedUnreadable: () => true }, 0);
    assert.equal(named.control.transferSummary.includedFileCount, 3, "MEMORY.md, kept.txt and the directory-modes entry only");
    assert.deepEqual(named.control.transferSummary.skippedUnreadable, {
      count: 3,
      paths: ["a-small.txt", "docker-data/", "gradle/daemon.out.log"],
    });

    const older = await streamToMemory(workspace, { reportSkippedUnreadable: () => false }, 0);
    assert.equal(older.control.transferSummary.includedFileCount, 3, "skipped either way");
    assert.equal("skippedUnreadable" in older.control.transferSummary, false, "an older end gets the summary it always got");
  } finally {
    for (const locked of [lockedFile, lockedSmall]) await chmod(locked, 0o644).catch(() => undefined);
    await chmod(lockedDir, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("ignore lines that were not applied are named in the summary only when both ends accept it, and returned for the log either way", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-not-applied-"));
  const workspace = path.join(root, "agents", "agent-not-applied");
  try {
    await mkdir(path.join(workspace, "wt-a"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, "wt-a", "f.txt"), "x");
    await writeFile(path.join(workspace, "kept.txt"), "k");
    await writeFile(path.join(workspace, ".raftbackupignore"), ["wt-*/", "data/[ab", "*"].join("\n"));
    await writeFile(path.join(workspace, ".raftmigrateignore"), "a/**/drizzle\n");
    const expected = [
      { source: "agentFile", line: "data/[ab", reason: "pattern" },
      { source: "agentFile", line: "*", reason: "too_broad" },
      { source: "legacyFile", line: "a/**/drizzle", reason: "pattern" },
    ];

    const named = await streamToMemory(workspace, { reportIgnoreLinesNotApplied: () => true }, 0);
    assert.deepEqual(named.control.transferSummary.ignoreLinesNotApplied, { count: 3, lines: expected });
    assert.deepEqual(named.ignoreLinesNotApplied, expected);
    assert.equal(named.control.transferSummary.excludedIgnored?.count, 1, "wt-a/ through wt-*/");

    const older = await streamToMemory(workspace, { reportIgnoreLinesNotApplied: () => false }, 0);
    assert.equal("ignoreLinesNotApplied" in older.control.transferSummary, false, "an older end gets the summary it always got");
    assert.deepEqual(older.ignoreLinesNotApplied, expected, "still logged");
    assert.equal(older.control.transferSummary.excludedIgnored?.count, 1, "applied the same either way");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the largest moved paths are named in the summary only when both ends accept it, and returned either way", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-included-largest-"));
  const workspace = path.join(root, "agents", "agent-included-largest");
  try {
    await mkdir(path.join(workspace, "work", "repo", "src"), { recursive: true });
    await mkdir(path.join(workspace, "work", "skipped"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, "work", "repo", "src", "a.ts"), "x".repeat(3_000));
    await writeFile(path.join(workspace, "work", "repo", "b.bin"), "y".repeat(1_000));
    await writeFile(path.join(workspace, "work", "skipped", "big.bin"), "z".repeat(50_000));
    await writeFile(path.join(workspace, "work", "readme.md"), "r".repeat(100));
    await writeFile(path.join(workspace, ".raftbackupignore"), "work/skipped/\n");
    const expected = [
      { path: "work/", bytes: 4_100, fileCount: 3 },
      { path: ".raftbackupignore", bytes: 14, fileCount: 1 },
      { path: "MEMORY.md", bytes: 7, fileCount: 1 },
      { path: "work/repo/", bytes: 4_000, fileCount: 2 },
      { path: "work/readme.md", bytes: 100, fileCount: 1 },
    ];

    const named = await streamToMemory(workspace, { reportIncludedLargest: () => true }, 0);
    assert.deepEqual(named.control.transferSummary.includedLargest, expected, "an ignored path is not counted as moved");
    assert.deepEqual(named.includedLargest, expected);

    const older = await streamToMemory(workspace, { reportIncludedLargest: () => false }, 0);
    assert.equal("includedLargest" in older.control.transferSummary, false, "an older end gets the summary it always got");
    assert.deepEqual(older.includedLargest, expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase 0: the measures ride the summary only when both ends accept them, and never change what moves", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-phase0-"));
  const workspace = path.join(root, "agents", "agent-phase0");
  const listingPath = path.join(root, "migrations", "migration-1", "generation-1", "change-measure.ndjson");
  try {
    await mkdir(path.join(workspace, "repo", ".git", "objects"), { recursive: true });
    await mkdir(path.join(workspace, "repo", "node_modules", "dep"), { recursive: true });
    await mkdir(path.join(workspace, "wt"), { recursive: true });
    await mkdir(path.join(workspace, "scratch"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory\n");
    await writeFile(path.join(workspace, "repo", ".git", "objects", "pack.bin"), randomBytes(2_000_000));
    await writeFile(path.join(workspace, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(workspace, "repo", "node_modules", "dep", "index.js"), "x".repeat(5_000));
    await writeFile(path.join(workspace, "wt", ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
    await writeFile(path.join(workspace, "scratch", "data.bin"), "d".repeat(700));
    await writeFile(path.join(workspace, ".raftbackupignore"), "scratch/\n");
    await writeFile(path.join(workspace, "stays.txt"), "same");
    await writeFile(path.join(workspace, "edited.txt"), "before");
    await writeFile(path.join(workspace, "gone.txt"), "bye");
    await writeFile(path.join(workspace, "old-name.txt"), "renamed");

    const measured = await assertAgentMigrationWorkspaceMayFit({ workspacePath: workspace, phase0ChangeListingPath: listingPath });
    assert.ok(measured?.phase0Measure?.changeListing, "the listing was written");
    assert.equal(measured.phase0Measure.changeListing.filePath, listingPath);
    assert.ok(!path.relative(workspace, listingPath).match(/^[^.]/), "outside the workspace");
    const listed = (await readFile(listingPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown[]);
    assert.ok(listed.some((entry) => entry[0] === "edited.txt" && entry[1] === "f" && entry[2] === 6));
    assert.ok(!listed.some((entry) => String(entry[0]).startsWith("scratch/") || String(entry[0]).includes("node_modules")));

    // Between the size check and the pack, as if the agent were still working.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(path.join(workspace, "edited.txt"), "after, longer");
    // Created before anything is deleted: a file system may give a new file a
    // just-freed inode (ext4 does), which reads as a likely rename.
    await writeFile(path.join(workspace, "added.txt"), "fresh!");
    await rm(path.join(workspace, "gone.txt"));
    await rename(path.join(workspace, "old-name.txt"), path.join(workspace, "new-name.txt"));

    const named = await streamToMemory(workspace, { phase0Measure: measured.phase0Measure, reportPhase0Measure: () => true }, 0);
    const summary = named.control.transferSummary;
    const change = summary.changeMeasure!;
    assert.ok(change, "changeMeasure is sent");
    assert.ok(change.windowMs >= 20);
    assert.ok(Number.isInteger(change.finishMs) && change.finishMs! >= 0, "the compare's finish after packing is timed");
    assert.equal(change.changedFileCount, 1, "edited.txt");
    assert.equal(change.changedBytes, 13);
    assert.equal(change.newFileCount, 2, "added.txt and new-name.txt");
    assert.equal(change.newBytes, 6 + 7);
    assert.equal(change.deletedFileCount, 2, "gone.txt and old-name.txt");
    assert.equal(change.renamedLikelyFileCount, 1, "new-name.txt kept old-name.txt's inode");
    assert.equal(change.renamedLikelyBytes, 7);
    assert.deepEqual(change.changedLargest.map((entry) => entry.path).sort(), ["added.txt", "edited.txt", "new-name.txt"]);
    assert.deepEqual(change.lookback.map((window) => window.minutes), [5, 10, 20, 30, 60]);
    for (const window of change.lookback) {
      // Every moved entry was just written, so each window holds them all.
      assert.equal(window.fileCount, summary.includedFileCount - 1, "the directory-modes entry is not a workspace file");
    }

    const classes = summary.classBytes!;
    assert.deepEqual(classes.regenerable, { fileCount: 1, bytes: 5_000 });
    assert.deepEqual(classes.ignored, { fileCount: 1, bytes: 700 });
    const gitBytes = 2_000_000 + "ref: refs/heads/main\n".length + "gitdir: ../repo/.git/worktrees/wt\n".length;
    assert.deepEqual(classes.gitMetadata, { fileCount: 3, bytes: gitBytes });
    assert.equal(classes.unique.bytes, summary.includedBytes - gitBytes);
    assert.equal(classes.unique.fileCount, summary.includedFileCount - 3);

    const hashes = summary.hashMeasure!;
    // Every moved regular file (the directory-modes entry is not a workspace file).
    assert.equal(hashes.fileCount, summary.includedFileCount - 1);
    const movedFiles = ["MEMORY.md", "repo/.git/objects/pack.bin", "repo/.git/HEAD", "wt/.git", ".raftbackupignore", "stays.txt", "edited.txt", "new-name.txt", "added.txt"];
    let movedFileBytes = 0;
    for (const file of movedFiles) movedFileBytes += (await stat(path.join(workspace, file))).size;
    assert.equal(hashes.fileCount, movedFiles.length);
    assert.equal(hashes.bytes, movedFileBytes);
    assert.ok(hashes.ms >= 0);
    assert.deepEqual(named.phase0Measure, { changeMeasure: change, classBytes: classes, hashMeasure: hashes });

    // The same workspace, packed by a Computer that does not measure, or for an end that does not accept them.
    const plain = await streamToMemory(workspace, {}, 0);
    const unreported = await streamToMemory(workspace, { phase0Measure: { changeListing: null, regenerable: null }, reportPhase0Measure: () => false }, 0);
    for (const other of [plain, unreported]) {
      for (const key of ["changeMeasure", "classBytes", "hashMeasure"]) assert.equal(key in other.control.transferSummary, false, key);
      assert.equal(other.control.bundle.sha256, named.control.bundle.sha256, "the same bundle bytes move");
      assert.deepEqual(other.control.archive, named.control.archive);
    }
    assert.equal(plain.phase0Measure, undefined, "nothing measured when not asked");
    assert.equal(unreported.phase0Measure?.changeMeasure, undefined, "no listing, no change measure");
    assert.ok(unreported.phase0Measure?.hashMeasure, "measured, for the log");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase 0: packing never waits for the regenerable sizing, and the work before the stop is capped in time", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-phase0-caps-"));
  const workspace = path.join(root, "workspace");
  const listingPath = path.join(root, "state", "change-measure.ndjson");
  try {
    await mkdir(path.join(workspace, "node_modules", "dep"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "m");
    await writeFile(path.join(workspace, "node_modules", "dep", "index.js"), "x".repeat(50));

    // A sizing that never finishes: what is counted when packing ends is
    // reported as partial at once, with no grace wait (no ignored paths here).
    const stop = new AbortController();
    const started = Date.now();
    const packed = await streamToMemory(workspace, {
      phase0Measure: {
        changeListing: null,
        regenerable: {
          stop,
          measurement: {
            snapshot: () => ({ entries: [{ path: "node_modules", reason: "raftmigrateignore", fileCount: 3, sizeBytes: 30 }], complete: false }),
            finished: new Promise<void>(() => undefined),
          },
        },
      },
      reportPhase0Measure: () => true,
    }, 0);
    assert.ok(Date.now() - started < 1_500, "no 2 s grace for the regenerable sizing");
    assert.equal(stop.signal.aborted, true, "the sizing is stopped when packing ends");
    assert.deepEqual(packed.control.transferSummary.classBytes?.regenerable, { fileCount: 3, bytes: 30, partial: true });

    // Past the wall-clock cap: no listing (so no change measure), the sizing stopped; the size answer is unchanged.
    const capped = await assertAgentMigrationWorkspaceMayFit({ workspacePath: workspace, phase0ChangeListingPath: listingPath, phase0MaxMs: 0 });
    assert.deepEqual({ entries: capped?.entries, bytes: capped?.bytes }, { entries: 1, bytes: 1 });
    assert.equal(capped?.phase0Measure?.changeListing, null);
    await assert.rejects(stat(listingPath), { code: "ENOENT" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(capped?.phase0Measure?.regenerable?.stop.signal.aborted, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Phase 0: a size check that fails drops its listing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-phase0-too-large-"));
  const workspace = path.join(root, "workspace");
  const listingPath = path.join(root, "state", "change-measure.ndjson");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "big.bin"), Buffer.alloc(3_000_000));
    await assert.rejects(
      assertAgentMigrationWorkspaceMayFit({ workspacePath: workspace, maxExpandedBytes: 1_000_000, phase0ChangeListingPath: listingPath }),
      /MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE/,
    );
    await assert.rejects(stat(listingPath), { code: "ENOENT" });
    assert.equal(await assertAgentMigrationWorkspaceMayFit({ workspacePath: path.join(root, "missing"), phase0ChangeListingPath: listingPath }), null);
    await assert.rejects(stat(listingPath), { code: "ENOENT" });
    // Without the option, the answer is what it always was.
    assert.deepEqual(await assertAgentMigrationWorkspaceMayFit({ workspacePath: workspace }), { entries: 1, bytes: 3_000_000 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable MEMORY.md or notes/ still fails the move, naming the path", { skip: process.getuid?.() === 0 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-key-unreadable-"));
  const workspace = path.join(root, "agents", "agent-key-unreadable");
  const memory = path.join(workspace, "MEMORY.md");
  const notesFile = path.join(workspace, "notes", "a.md");
  const notesDir = path.join(workspace, "notes", "deep");
  try {
    await mkdir(notesDir, { recursive: true });
    await writeFile(memory, "memory\n");
    await writeFile(notesFile, "note");
    await writeFile(path.join(notesDir, "b.md"), "note");
    const fails = (relativePath: string) => assert.rejects(
      streamToMemory(workspace, { reportSkippedUnreadable: () => true }, 0),
      (error: unknown) => {
        assert.ok(error instanceof AgentMigrationKeyPathUnreadableError);
        assert.equal(error.message, `MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE:path=${encodeURIComponent(relativePath)}`);
        return true;
      },
    );

    await chmod(memory, 0o000);
    await fails("MEMORY.md");
    await chmod(memory, 0o644);

    await chmod(notesFile, 0o000);
    await fails("notes/a.md");
    await chmod(notesFile, 0o644);

    await chmod(notesDir, 0o000);
    await fails("notes/deep");
  } finally {
    await chmod(memory, 0o644).catch(() => undefined);
    await chmod(notesFile, 0o644).catch(() => undefined);
    await chmod(notesDir, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a streamed bundle over the entry limit fails with the exact count before reading or uploading anything", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-limit-"));
  const unreadable = path.join(root, "a", "1");
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    await mkdir(path.join(root, "node_modules"), { recursive: true });
    for (const name of ["1", "2", "3"]) await writeFile(path.join(root, "a", name), name);
    await writeFile(path.join(root, "node_modules", "x.js"), "x");
    await writeFile(path.join(root, "MEMORY.md"), "m");
    // The first file walked is unreadable: over the limit nothing may be read.
    await chmod(unreadable, 0o000);
    let uploads = 0;
    const reports: { phase: string; files: number; bytes: number }[] = [];
    await assert.rejects(
      streamAgentMigrationResumableBundle({
        ...streamIdentity,
        workspacePath: root,
        maxBytes: 1024 * 1024,
        maxEntries: 3,
        onProgress: (progress) => reports.push({ ...progress }),
        async uploadChunk() {
          uploads += 1;
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof AgentMigrationObjectStoreEntryCountLimitError);
        assert.equal(error.entryCount, 4);
        assert.equal(error.maxEntries, 3);
        return true;
      },
    );
    assert.equal(uploads, 0);
    assert.equal(reports.some((report) => report.phase !== "scanning"), false);
  } finally {
    await chmod(unreadable, 0o644).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a streamed bundle over the byte limit names the largest top-level paths in the whole workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-too-large-"));
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    await mkdir(path.join(root, "z"), { recursive: true });
    // Incompressible, so the limit trips inside a/ and z/ is never packed:
    // the largest path is still reported, by its uncompressed size.
    await writeFile(path.join(root, "a", "1.bin"), randomBytes(2_500_000));
    await writeFile(path.join(root, "z", "1.bin"), randomBytes(2_500_000));
    await writeFile(path.join(root, "z", "2.bin"), randomBytes(2_500_000));
    await writeFile(path.join(root, "MEMORY.md"), "m");
    await writeFile(path.join(root, ".env"), "SECRET=1");
    await assert.rejects(
      streamToMemory(root, { maxBytes: 2_000_000 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /^MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=\d+:maxBytes=2000000:topEntries=z%2F,5000000;a%2F,2500000;(MEMORY\.md|other%2F),\d+$/,
        );
        assert.doesNotMatch(error.message, /\.env/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a workspace that compresses under the byte limit but is over the summary's uncompressed cap fails as too large, not as a validation error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-expanded-too-large-"));
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    await mkdir(path.join(root, "z"), { recursive: true });
    // Zeros compress to almost nothing, so only the uncompressed total is over.
    await writeFile(path.join(root, "a", "1.bin"), Buffer.alloc(1_500_000));
    await writeFile(path.join(root, "z", "1.bin"), Buffer.alloc(1_500_000));
    await writeFile(path.join(root, "z", "2.bin"), Buffer.alloc(1_500_000));
    await writeFile(path.join(root, "MEMORY.md"), "m");
    await assert.rejects(
      streamToMemory(root, { maxBytes: 100_000_000, maxExpandedBytes: 2_000_000 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /^MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=45001\d\d:maxBytes=2000000:topEntries=z%2F,3000000;a%2F,1500000;MEMORY\.md,1$/,
        );
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the early size check fails a workspace whose uncompressed size is over the cap and its margin, naming the largest paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-early-too-large-"));
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    await mkdir(path.join(root, "z"), { recursive: true });
    await writeFile(path.join(root, "a", "1.bin"), Buffer.alloc(1_000_000));
    await writeFile(path.join(root, "z", "1.bin"), Buffer.alloc(1_000_000));
    await writeFile(path.join(root, "z", "2.bin"), Buffer.alloc(1_000_000));
    await writeFile(path.join(root, "MEMORY.md"), "m");
    await writeFile(path.join(root, ".env"), "SECRET=1");
    await assert.rejects(
      assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxExpandedBytes: 2_000_000 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        // The same wire format the packing checks send (receipt lines, "leave out" choices).
        assert.match(
          error.message,
          /^MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE:actualBytes=3000009:maxBytes=2000000:topEntries=z%2F,2000000;a%2F,1000000;(MEMORY\.md|other%2F),\d+$/,
        );
        assert.doesNotMatch(error.message, /\.env/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the early size check does not fail a workspace that would fit after compression, nor one only inside the margin", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-early-fits-"));
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    // 3 MB of zeros: far over a 1 MB compressed cap, yet it compresses under it.
    await writeFile(path.join(root, "a", "zeros.bin"), Buffer.alloc(3_000_000));
    await writeFile(path.join(root, "MEMORY.md"), "m");
    const measured = await assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxExpandedBytes: 100_000_000 });
    assert.deepEqual(measured, { entries: 2, bytes: 3_000_001 });
    const streamed = await streamToMemory(root, { maxBytes: 1_000_000, maxExpandedBytes: 100_000_000 });
    assert.ok(streamed.control.bundle.totalBytes < 1_000_000);

    // Over the uncompressed cap, but within the margin (the agent may still
    // delete files before the pack): left to the exact check after packing.
    await assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxExpandedBytes: 2_900_000 });
    // A walk that fails says nothing about size; packing meets it as before.
    assert.equal(await assertAgentMigrationWorkspaceMayFit({ workspacePath: path.join(root, "missing") }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the early size check ends with the cancel, not a size answer, when the migration is cancelled during the walk", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-early-cancel-"));
  try {
    await mkdir(path.join(root, "a"), { recursive: true });
    await writeFile(path.join(root, "a", "1.bin"), Buffer.alloc(3_000_000));
    await writeFile(path.join(root, "MEMORY.md"), "m");
    const cancel = new AbortController();
    cancel.abort(new Error("MIGRATION_TEST_CANCELLED"));
    await assert.rejects(
      assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxExpandedBytes: 1_000_000, signal: cancel.signal }),
      /^Error: MIGRATION_TEST_CANCELLED$/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the early size check leaves out ignored, user-ignored and regenerable paths, and counts entries like the packing walk", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-early-ignored-"));
  try {
    for (const dir of ["wt-old", "left-out", "node_modules", "keep"]) await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, "wt-old", "big.bin"), Buffer.alloc(3_000_000));
    await writeFile(path.join(root, "left-out", "big.bin"), Buffer.alloc(3_000_000));
    await writeFile(path.join(root, "node_modules", "big.js"), Buffer.alloc(3_000_000));
    await writeFile(path.join(root, "keep", "small.txt"), "x");
    await writeFile(path.join(root, "MEMORY.md"), "m");
    await writeFile(path.join(root, ".raftbackupignore"), "wt-*/\n");
    await writeFile(path.join(root, ".raftbackupignore.user"), "left-out/\n");
    const measured = await assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxExpandedBytes: 1_000_000, maxEntries: 5 });
    assert.ok(measured && measured.bytes < 1_000, `measured ${measured?.bytes} bytes`);

    await assert.rejects(
      assertAgentMigrationWorkspaceMayFit({ workspacePath: root, maxEntries: 2 }),
      (error: unknown) => {
        assert.ok(error instanceof AgentMigrationObjectStoreEntryCountLimitError);
        assert.equal(error.entryCount, measured.entries);
        assert.equal(error.maxEntries, 2);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed chunk upload fails the streamed bundle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-upload-failure-"));
  try {
    await writeFile(path.join(root, "payload.bin"), randomBytes(4_000_000));
    await assert.rejects(
      streamToMemory(root, {
        async uploadChunk(chunk) {
          if (chunk.index === 1) throw new Error("MIGRATION_CHUNK_UPLOAD_FAILED:503");
        },
      }),
      /MIGRATION_CHUNK_UPLOAD_FAILED:503/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file whose size changed after it was listed is cut or zero-padded to the size in its tar header", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-resized-"));
  try {
    const file = path.join(root, "file.txt");
    await writeFile(file, "0123456789");
    const collect = async (sizeBytes: number) => {
      const sink = new PassThrough();
      const chunks: Buffer[] = [];
      sink.on("data", (chunk: Buffer) => chunks.push(chunk));
      const handle = await open(file, "r");
      try {
        const result = await pipeFileExactly(handle, sizeBytes, sink);
        return { ...result, bytes: Buffer.concat(chunks) };
      } finally {
        await handle.close();
      }
    };
    const grown = await collect(4);
    assert.equal(grown.bytes.toString("utf8"), "0123");
    assert.equal(grown.sizeAfterRead, 10);
    const shrunk = await collect(14);
    assert.deepEqual(shrunk.bytes, Buffer.concat([Buffer.from("0123456789"), Buffer.alloc(4)]));
    assert.equal(shrunk.readBytes, 10);
    const unchanged = await collect(10);
    assert.equal(unchanged.bytes.toString("utf8"), "0123456789");
    assert.equal(unchanged.readBytes, 10);
    assert.equal(unchanged.sizeAfterRead, 10);
    // Small files take the in-memory path with the same rule.
    assert.deepEqual(await readFileExactly(file, 4), { bytes: Buffer.from("0123"), resized: true });
    assert.deepEqual(await readFileExactly(file, 12), { bytes: Buffer.from("0123456789\0\0"), resized: true });
    assert.deepEqual(await readFileExactly(file, 10), { bytes: Buffer.from("0123456789"), resized: false });
    assert.equal(await readFileExactly(path.join(root, "vanished.txt"), 3), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("archive validation rejects an entry under a symlink", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-symlink-ancestor-"));
  try {
    const tarPack = pack();
    const parts: Buffer[] = [];
    const tarDone = new Promise<Buffer>((resolve, reject) => {
      tarPack.on("data", (chunk: Buffer) => parts.push(Buffer.from(chunk)));
      tarPack.on("end", () => resolve(gzipSync(Buffer.concat(parts))));
      tarPack.on("error", reject);
    });
    tarPack.entry({ name: "workspace/dir/link", type: "symlink", linkname: "elsewhere", size: 0 }, Buffer.alloc(0));
    tarPack.entry({ name: "workspace/dir/link/inside.txt", type: "file", size: 1 }, Buffer.from("x"));
    tarPack.finalize();
    const archive = await tarDone;
    const control = controlForBundle(archive, { entryCount: 2, expandedBytes: 1, maxEntryBytes: 1 });
    const residue = await classifyAgentMigrationTargetResidue({
      control,
      slockHome: path.join(root, "home"),
      finalWorkspacePath: path.join(root, "home", "agents", "agent"),
    });
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    await verifyAndStoreAgentMigrationChunk({ control, chunkIndex: 0, chunk: Readable.from([archive]), chunksDirectory });
    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({
        control,
        slockHome: path.join(root, "home"),
        chunksDirectory,
        finalWorkspacePath: path.join(root, "home", "agents", "agent"),
      }),
      /MIGRATION_ARCHIVE_SYMLINK_ANCESTOR/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a large file deleted after it was listed is skipped, like a small one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-streamed-vanished-"));
  try {
    await writeFile(path.join(root, "a.txt"), "a\n");
    await writeFile(path.join(root, "b-large.bin"), randomBytes(1_500_000));
    await writeFile(path.join(root, "c.txt"), "c\n");
    // Delete the large file once packing has started (after the first entry).
    let deleted = false;
    const streamed = await streamToMemory(root, {
      onProgress(progress) {
        if (progress.phase === "packing" && !deleted) {
          deleted = true;
          unlinkSync(path.join(root, "b-large.bin"));
        }
      },
    });
    assert.ok(deleted);
    assert.equal(streamed.control.archive.entryCount, 2);
    assert.equal(streamed.control.archive.expandedBytes, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a chunk stream that breaks mid-body leaves no partial file; a digest mismatch keeps its partial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-resumable-partial-"));
  const workspace = path.join(root, "source", "agents", "agent-1");
  const chunksDirectory = path.join(root, "chunks");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "payload.bin"), randomBytes(1_500_000));
    const built = await buildBundle({ workspacePath: workspace, chunkSizeBytes: 1024 * 1024 });
    const listPartials = async () => (await readdir(chunksDirectory)).filter((name) => name.includes(".partial-"));

    // The connection drops after some bytes: the caller retries this chunk, so
    // each failed attempt must not leave its partial behind.
    // The break comes from the stream itself, never from a timer: a timer can
    // fire before the reader is attached, and the error then has no listener
    // (unhandled "socket hang up" on slow CI). It waits until the first bytes
    // are on disk, so the break really is mid-body.
    const partialHasData = async () => {
      for (const name of await listPartials()) {
        if ((await stat(path.join(chunksDirectory, name))).size > 0) return true;
      }
      return false;
    };
    const dropped = Readable.from((async function* () {
      yield randomBytes(4096);
      while (!(await partialHasData())) await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("socket hang up");
    })());
    await assert.rejects(
      verifyAndStoreAgentMigrationChunk({ control: built.control, chunkIndex: 0, chunk: dropped, chunksDirectory }),
      /socket hang up/,
    );
    assert.deepEqual(await listPartials(), []);

    // Wrong bytes of the right length are corrupt, not a network blip: keep them.
    const expected = built.control.bundle.chunks[0]!;
    await assert.rejects(
      verifyAndStoreAgentMigrationChunk({
        control: built.control,
        chunkIndex: 0,
        chunk: Readable.from([Buffer.alloc(expected.sizeBytes)]),
        chunksDirectory,
      }),
      AgentMigrationChunkDigestMismatchError,
    );
    assert.equal((await listPartials()).length, 1);

    const stored = await verifyAndStoreAgentMigrationChunk({
      control: built.control,
      chunkIndex: 0,
      chunk: built.openChunk(0),
      chunksDirectory,
    });
    assert.equal(stored.outcome, "stored");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Stores every chunk of a streamed bundle on the target and stages it. */
async function stageStreamed(built: Awaited<ReturnType<typeof buildBundle>>, targetHome: string, finalWorkspacePath: string) {
  const residue = await classifyAgentMigrationTargetResidue({
    control: built.control,
    slockHome: targetHome,
    finalWorkspacePath,
  });
  const chunksDirectory = path.join(residue.generationRootPath, "chunks");
  for (const chunk of built.control.bundle.chunks) {
    await verifyAndStoreAgentMigrationChunk({ control: built.control, chunkIndex: chunk.index, chunk: built.openChunk(chunk.index), chunksDirectory });
  }
  return await stageAndCommitAgentMigrationResumableBundle({
    control: built.control,
    controlSha256: built.controlSha256,
    slockHome: targetHome,
    chunksDirectory,
    finalWorkspacePath,
  });
}

async function permissionBits(filePath: string): Promise<number> {
  return (await stat(filePath)).mode & 0o777;
}

/** Makes every directory under `root` writable again, so `rm` can clean up after 500 directories. */
async function unlockTree(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true }).catch(() => []);
  await chmod(root, 0o755).catch(() => undefined);
  for (const entry of entries) {
    if (entry.isDirectory()) await chmod(path.join(entry.parentPath, entry.name), 0o755).catch(() => undefined);
  }
}

test("directory modes round-trip: 700 and 755 directories keep their modes, 500 parents still receive their files and arrive owner-writable (700), empty directories arrive", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-"));
  const workspace = path.join(root, "source", "agents", "agent-modes");
  const targetHome = path.join(root, "target");
  const finalWorkspace = path.join(targetHome, "agents", "agent-modes");
  try {
    await mkdir(path.join(workspace, "credentials", "vault"), { recursive: true });
    await mkdir(path.join(workspace, "tools", "bin"), { recursive: true });
    await mkdir(path.join(workspace, "locked", "inner"), { recursive: true });
    await mkdir(path.join(workspace, "empty"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "m\n");
    await writeFile(path.join(workspace, "credentials", "vault", "token"), "secret\n", { mode: 0o600 });
    await writeFile(path.join(workspace, "tools", "bin", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(path.join(workspace, "locked", "a.txt"), "a\n");
    await writeFile(path.join(workspace, "locked", "inner", "b.txt"), "b\n");
    await chmod(path.join(workspace, "credentials"), 0o700);
    await chmod(path.join(workspace, "credentials", "vault"), 0o700);
    await chmod(path.join(workspace, "tools"), 0o755);
    await chmod(path.join(workspace, "tools", "bin"), 0o755);
    await chmod(path.join(workspace, "empty"), 0o750);
    await chmod(path.join(workspace, "locked", "inner"), 0o500);
    await chmod(path.join(workspace, "locked"), 0o500);

    const built = await buildBundle({ workspacePath: workspace, ...streamIdentity, targetMachineId: "target-machine" });
    const committed = await stageStreamed(built, targetHome, finalWorkspace);
    assert.equal(committed.outcome, "committed");

    assert.equal(await permissionBits(path.join(finalWorkspace, "credentials")), 0o700);
    assert.equal(await permissionBits(path.join(finalWorkspace, "credentials", "vault")), 0o700);
    assert.equal(await permissionBits(path.join(finalWorkspace, "tools")), 0o755);
    assert.equal(await permissionBits(path.join(finalWorkspace, "tools", "bin")), 0o755);
    assert.equal(await permissionBits(path.join(finalWorkspace, "locked")), 0o700);
    assert.equal(await permissionBits(path.join(finalWorkspace, "locked", "inner")), 0o700);
    assert.equal(await permissionBits(path.join(finalWorkspace, "empty")), 0o750);
    assert.deepEqual(await readdir(path.join(finalWorkspace, "empty")), []);
    assert.equal(await readFile(path.join(finalWorkspace, "locked", "inner", "b.txt"), "utf8"), "b\n");
    assert.equal(await readFile(path.join(finalWorkspace, "credentials", "vault", "token"), "utf8"), "secret\n");
    assert.equal(await permissionBits(path.join(finalWorkspace, "credentials", "vault", "token")), 0o600);
    assert.equal(await permissionBits(path.join(finalWorkspace, "tools", "bin", "run.sh")), 0o755);
    // The modes list is kept out of the workspace: only the commit marker is there.
    assert.deepEqual(await readdir(path.join(finalWorkspace, ".raft-migration")), [path.basename(AGENT_MIGRATION_COMMIT_MARKER_PATH)]);

    // Moving on again from the new home packs a fresh list, not a stale copy.
    const again = await buildBundle({ workspacePath: finalWorkspace, ...streamIdentity, migrationId: "migration-again", sourceMachineId: "target-machine", targetMachineId: "third-machine" });
    assert.equal(again.control.archive.entryCount, built.control.archive.entryCount);
  } finally {
    await unlockTree(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("a new source's bundle still imports on an older target: the reader takes the modes list as a plain file", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-old-target-"));
  const workspace = path.join(root, "agents", "agent-old-target");
  try {
    await mkdir(path.join(workspace, "credentials"), { recursive: true });
    await chmod(path.join(workspace, "credentials"), 0o700);
    await writeFile(path.join(workspace, "credentials", "token"), "t\n");
    const built = await buildBundle({ workspacePath: workspace });
    // An older target validates the manifest unchanged and reads every entry with
    // the shared reader (unchanged by this feature), writing each file it gets.
    validateAgentMigrationControlManifest(built.control);
    const seen: Array<{ path: string; type: string }> = [];
    await readAgentMigrationBundle({
      control: built.control,
      chunks: readVerifiedAgentMigrationChunks(built.control, (chunk) => built.openChunk(chunk.index)),
      onEntry: async (entry) => {
        seen.push({ path: entry.relativePath, type: entry.type });
        if (entry.type === "file") for await (const _part of entry.stream) { /* drain */ }
      },
    });
    assert.deepEqual(seen, [
      { path: "credentials/token", type: "file" },
      { path: AGENT_MIGRATION_DIRECTORY_MODES_PATH, type: "file" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an older source's bundle (no modes list) imports on a new target with default directory modes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-old-source-"));
  try {
    const body = Buffer.from("x\n");
    const bundle = await tarGzip({ name: "workspace/nested/dir/file.txt", type: "file", body });
    const control = controlForBundle(bundle, { entryCount: 1, expandedBytes: body.byteLength, maxEntryBytes: body.byteLength });
    const finalWorkspacePath = path.join(root, "agents", "agent");
    const residue = await classifyAgentMigrationTargetResidue({ control, slockHome: root, finalWorkspacePath });
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    await verifyAndStoreAgentMigrationChunk({ control, chunkIndex: 0, chunk: Readable.from([bundle]), chunksDirectory });
    const committed = await stageAndCommitAgentMigrationResumableBundle({ control, slockHome: root, chunksDirectory, finalWorkspacePath });
    assert.equal(committed.outcome, "committed");
    assert.equal(await readFile(path.join(finalWorkspacePath, "nested", "dir", "file.txt"), "utf8"), "x\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a modes list with an unsafe path fails the import", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-unsafe-"));
  try {
    for (const directoryPath of ["../outside", "/abs", "a/../../b", "a//b"]) {
      const body = Buffer.from(JSON.stringify({
        schemaVersion: "agent-migration-directory-modes/v1",
        migrationId: baseControl().identity.migrationId,
        directories: [{ path: directoryPath, mode: 0o700 }],
      }));
      const bundle = await tarGzip({ name: `workspace/${AGENT_MIGRATION_DIRECTORY_MODES_PATH}`, type: "file", body });
      const control = controlForBundle(bundle, { entryCount: 1, expandedBytes: body.byteLength, maxEntryBytes: body.byteLength });
      const home = path.join(root, encodeURIComponent(directoryPath));
      const finalWorkspacePath = path.join(home, "agents", "agent");
      const residue = await classifyAgentMigrationTargetResidue({ control, slockHome: home, finalWorkspacePath });
      const chunksDirectory = path.join(residue.generationRootPath, "chunks");
      await verifyAndStoreAgentMigrationChunk({ control, chunkIndex: 0, chunk: Readable.from([bundle]), chunksDirectory });
      await assert.rejects(
        stageAndCommitAgentMigrationResumableBundle({ control, slockHome: home, chunksDirectory, finalWorkspacePath }),
        /MIGRATION_DIRECTORY_MODES_INVALID/,
        directoryPath,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a modes list packed by another migration (stale, carried by an older daemon) is ignored: nothing is created or chmodded", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-stale-"));
  try {
    const stale = Buffer.from(JSON.stringify({
      schemaVersion: "agent-migration-directory-modes/v1",
      migrationId: "an-earlier-migration",
      directories: [{ path: "gone", mode: 0o700 }, { path: "kept", mode: 0o701 }],
    }));
    const file = Buffer.from("x\n");
    const bundle = await tarGzip(
      { name: "workspace/kept/file.txt", type: "file", body: file },
      { name: `workspace/${AGENT_MIGRATION_DIRECTORY_MODES_PATH}`, type: "file", body: stale },
    );
    const control = controlForBundle(bundle, {
      entryCount: 2,
      expandedBytes: file.byteLength + stale.byteLength,
      maxEntryBytes: stale.byteLength,
    });
    assert.notEqual(control.identity.migrationId, "an-earlier-migration");
    const finalWorkspacePath = path.join(root, "agents", "agent");
    const residue = await classifyAgentMigrationTargetResidue({ control, slockHome: root, finalWorkspacePath });
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    await verifyAndStoreAgentMigrationChunk({ control, chunkIndex: 0, chunk: Readable.from([bundle]), chunksDirectory });
    const committed = await stageAndCommitAgentMigrationResumableBundle({ control, slockHome: root, chunksDirectory, finalWorkspacePath });
    assert.equal(committed.outcome, "committed");
    assert.equal(await readFile(path.join(finalWorkspacePath, "kept", "file.txt"), "utf8"), "x\n");
    await assert.rejects(stat(path.join(finalWorkspacePath, "gone")), { code: "ENOENT" });
    assert.notEqual(await permissionBits(path.join(finalWorkspacePath, "kept")), 0o701);
    await assert.rejects(stat(path.join(finalWorkspacePath, AGENT_MIGRATION_DIRECTORY_MODES_PATH)), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restoring directory modes never creates or changes anything through a symlink", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-symlink-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await chmod(outside, 0o755);
    await symlink(outside, path.join(workspace, "link"));
    await restoreAgentMigrationDirectoryModes(workspace, [
      { path: "link", mode: 0o700 },
      { path: "link/made", mode: 0o700 },
      { path: "real", mode: 0o711 },
    ]);
    assert.equal(await permissionBits(outside), 0o755);
    assert.deepEqual(await readdir(outside), []);
    assert.equal(await permissionBits(path.join(workspace, "real")), 0o711);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Windows source writes no modes list", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-directory-modes-win32-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    await mkdir(path.join(root, "dir"), { recursive: true });
    await writeFile(path.join(root, "dir", "f.txt"), "f");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const built = await buildBundle({ workspacePath: root });
    Object.defineProperty(process, "platform", platform);
    assert.equal(built.control.archive.entryCount, 1);
    assert.equal(built.control.transferSummary.includedFileCount, 1);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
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

/** A symlink() that fails as Windows does without Developer Mode or an administrator (or with another code). */
function refusingSymlink(code: string, created: string[] = []): AgentMigrationCreateSymlink {
  return async (_linkTarget, linkPath) => {
    created.push(linkPath);
    throw Object.assign(new Error(`${code}: operation not permitted, symlink -> '${linkPath}'`), { code });
  };
}

/** A workspace with two symlinks (a Python venv's `bin/python3 -> python` among them), bundled and its chunks stored on the target. */
async function windowsTargetFixture(root: string) {
  const workspace = path.join(root, "source", "agents", "agent-win");
  const targetHome = path.join(root, "target");
  const finalWorkspace = path.join(targetHome, "agents", "agent-win");
  await mkdir(path.join(workspace, "tools", "venv", "bin"), { recursive: true });
  await writeFile(path.join(workspace, "MEMORY.md"), "windows target\n");
  await writeFile(path.join(workspace, "tools", "venv", "bin", "python"), "#!python\n");
  await symlink("python", path.join(workspace, "tools", "venv", "bin", "python3"));
  await symlink("MEMORY.md", path.join(workspace, "memory-link"));
  const built = await buildBundle({ workspacePath: workspace, migrationId: "migration-win", migrationGeneration: "generation-win" });
  const residue = await classifyAgentMigrationTargetResidue({ control: built.control, slockHome: targetHome, finalWorkspacePath: finalWorkspace });
  const chunksDirectory = path.join(residue.generationRootPath, "chunks");
  for (const chunk of built.control.bundle.chunks) {
    await verifyAndStoreAgentMigrationChunk({ control: built.control, chunkIndex: chunk.index, chunk: built.openChunk(chunk.index), chunksDirectory });
  }
  const stage = (createSymlink: AgentMigrationCreateSymlink) => stageAndCommitAgentMigrationResumableBundle({
    control: built.control,
    controlSha256: built.controlSha256,
    slockHome: targetHome,
    chunksDirectory,
    finalWorkspacePath: finalWorkspace,
  }, { createSymlink });
  return { built, finalWorkspace, generationRoot: residue.generationRootPath, stage };
}

// #wg-agent-migration:#47. RED proof: without createExtractedSymlink the
// first symlink() rejects with EPERM and the move fails (NODE_EPERM).
test("a Windows target that may not create symlinks (EPERM) leaves them out, commits the rest, and records them for the arrival report", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-windows-symlink-"));
  try {
    const fixture = await windowsTargetFixture(root);
    const tried: string[] = [];
    const committed = await onPlatform("win32", () => fixture.stage(refusingSymlink("EPERM", tried)));
    assert.equal(committed.outcome, "committed");
    assert.equal(tried.length, 2, "each link was tried");
    assert.equal(committed.extractedEntries, fixture.built.control.archive.entryCount, "the archive's commit condition still holds");
    assert.equal(await readFile(path.join(fixture.finalWorkspace, "MEMORY.md"), "utf8"), "windows target\n");
    assert.equal(await readFile(path.join(fixture.finalWorkspace, "tools", "venv", "bin", "python"), "utf8"), "#!python\n");
    assert.equal(existsSync(path.join(fixture.finalWorkspace, "tools", "venv", "bin", "python3")), false);
    assert.equal(existsSync(path.join(fixture.finalWorkspace, "memory-link")), false);
    assert.deepEqual(await readAgentMigrationSkippedLinks(fixture.generationRoot), {
      count: 2,
      paths: ["memory-link", "tools/venv/bin/python3"],
    });

    // A restart that finds the workspace committed still has them to report.
    const replay = await onPlatform("win32", () => fixture.stage(refusingSymlink("EPERM")));
    assert.equal(replay.outcome, "already-committed");
    assert.equal((await readAgentMigrationSkippedLinks(fixture.generationRoot)).count, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Windows target that creates every symlink records none", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-windows-symlink-ok-"));
  try {
    const fixture = await windowsTargetFixture(root);
    const committed = await onPlatform("win32", () => fixture.stage((linkTarget, linkPath) => symlink(linkTarget, linkPath)));
    assert.equal(committed.outcome, "committed");
    assert.equal(await readlink(path.join(fixture.finalWorkspace, "tools", "venv", "bin", "python3")), "python");
    assert.deepEqual(await readAgentMigrationSkippedLinks(fixture.generationRoot), { count: 0, paths: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only Windows EPERM is skipped: another error on Windows, or EPERM elsewhere, still fails the move with nothing committed", async () => {
  for (const [platform, code] of [["win32", "EACCES"], ["win32", "EEXIST"], ["linux", "EPERM"], ["darwin", "EPERM"]] as const) {
    const root = await mkdtemp(path.join(os.tmpdir(), "migration-symlink-fails-"));
    try {
      const fixture = await windowsTargetFixture(root);
      await assert.rejects(
        onPlatform(platform, () => fixture.stage(refusingSymlink(code))),
        (error: NodeJS.ErrnoException) => error.code === code,
        `${platform} ${code}`,
      );
      assert.equal(existsSync(fixture.finalWorkspace), false, `${platform} ${code}: nothing committed`);
      assert.deepEqual(await readAgentMigrationSkippedLinks(fixture.generationRoot), { count: 0, paths: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
