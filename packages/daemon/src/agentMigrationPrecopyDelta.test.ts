import {
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  type AgentMigrationControlManifest,
} from "@botiverse/raft-shared";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AGENT_MIGRATION_PRECOPY_DELTA_PATH,
  AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH,
  AgentMigrationPrecopyDeltaPlanner,
  agentMigrationPrecopyResendReason,
  parseAgentMigrationPrecopyDeltaMetadata,
  parseAgentMigrationPrecopyEntryLine,
  type AgentMigrationPrecopyPass1Entry,
} from "./agentMigrationPrecopyDelta";
import { AgentMigrationPrecopyManifestWriter } from "./agentMigrationPrecopySource";
import {
  agentMigrationControlRequiredCapabilities,
  extractAgentMigrationBundleInto,
  streamAgentMigrationResumableBundle,
  validateAgentMigrationControlManifest,
  type AgentMigrationExtractedEntry,
} from "./agentMigrationResumableBundle";

const identity = {
  agentId: "agent-delta",
  migrationId: "migration-delta",
  migrationGeneration: "generation-delta",
  leaseId: "lease-delta",
  sourceMachineId: "source-machine",
  targetMachineId: "target-machine",
};
/** Pass 1 started after every file here was written: nothing is racy-suspect. */
const FUTURE_T0_NS = BigInt(Date.now() + 3_600_000) * 1_000_000n;

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-precopy-delta-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Packs the workspace (as pass 1 with a manifest, or as pass 2 with a planner) into `chunksDirectory`. */
async function pack(workspacePath: string, chunksDirectory: string, extra: Partial<Parameters<typeof streamAgentMigrationResumableBundle>[0]>) {
  await mkdir(chunksDirectory, { recursive: true });
  return await streamAgentMigrationResumableBundle({
    ...identity,
    workspacePath,
    maxBytes: 64 * 1024 * 1024,
    chunkSizeBytes: 1024 * 1024,
    uploadChunk: async (chunk, bytes) => {
      await writeFile(path.join(chunksDirectory, `${chunk.index}.chunk`), bytes);
    },
    ...extra,
  });
}

async function runPass1(root: string, workspacePath: string) {
  const manifestPath = path.join(root, "state", "precopy-manifest.ndjson");
  const manifest = await AgentMigrationPrecopyManifestWriter.create({
    filePath: manifestPath,
    migrationId: identity.migrationId,
    migrationGeneration: identity.migrationGeneration,
    t0Ns: FUTURE_T0_NS,
  });
  const streamed = await pack(workspacePath, path.join(root, "pass1-chunks"), { precopyManifest: manifest });
  await manifest.finish(streamed.controlSha256);
  return { manifestPath, controlSha256: streamed.controlSha256 };
}

async function extract(control: Awaited<ReturnType<typeof pack>>["control"], chunksDirectory: string, into: string) {
  await mkdir(into, { recursive: true });
  const entries: AgentMigrationExtractedEntry[] = [];
  await extractAgentMigrationBundleInto({ control, chunksDirectory, workspacePath: into, onEntry: (entry) => void entries.push(entry) });
  return entries;
}

function pass1Entry(overrides: Partial<AgentMigrationPrecopyPass1Entry> = {}): AgentMigrationPrecopyPass1Entry {
  return {
    path: "a.txt",
    type: "f",
    size: 5,
    mtimeNs: 10n,
    ctimeNs: 20n,
    ino: 30n,
    dev: 40n,
    linkTarget: null,
    flags: 0,
    mode: 0o644,
    sha256: "a".repeat(64),
    ...overrides,
  };
}

function nowStat(overrides: Partial<Record<"size" | "mtimeNs" | "ctimeNs" | "ino" | "dev" | "mode", bigint>> & { link?: boolean } = {}) {
  const values = { size: 5n, mtimeNs: 10n, ctimeNs: 20n, ino: 30n, dev: 40n, mode: 0o100644n, ...overrides };
  return { ...values, isSymbolicLink: () => overrides.link === true } as unknown as BigIntStats;
}

test("pass 2 resend rule: stat, type, flags, link, and a pass-1 entry on another device than the workspace root", () => {
  const rootDev = 40n;
  const reason = (pass1: AgentMigrationPrecopyPass1Entry | null, stat = nowStat(), linkTarget?: string) =>
    agentMigrationPrecopyResendReason(pass1, { stat, ...(linkTarget !== undefined ? { linkTarget } : {}) }, rootDev);
  assert.equal(reason(pass1Entry()), null, "same stat: kept (its sha256 is compared next)");
  assert.equal(reason(null), "new");
  assert.equal(reason(pass1Entry(), nowStat({ link: true })), "type");
  for (const field of ["size", "mtimeNs", "ctimeNs", "ino"] as const) {
    assert.equal(reason(pass1Entry(), nowStat({ [field]: 999n })), "stat", field);
  }
  assert.equal(reason(pass1Entry(), nowStat({ mode: 0o100600n })), "stat", "mode");
  assert.equal(reason(pass1Entry({ flags: 1 })), "resized");
  assert.equal(reason(pass1Entry({ flags: 2 })), "suspect");
  assert.equal(reason(pass1Entry({ sha256: null })), "stat", "a file pass 1 did not hash");
  const link = pass1Entry({ type: "l", linkTarget: "b", sha256: null });
  assert.equal(reason(link, nowStat({ link: true }), "b"), null);
  assert.equal(reason(link, nowStat({ link: true }), "c"), "link");
  // Archer on #17742: a mount under the workspace. Its entries' stat is
  // unchanged and on the same device as before, but pass 1's probe never
  // vouched for that device's clock: sent again whatever its stat says.
  const mounted = pass1Entry({ dev: 77n });
  assert.equal(reason(mounted, nowStat({ dev: 77n })), "other_device");
});

test("pass 2 packs only what the target lacks: changed, new, re-moded, retyped; deletions and the final manifest close the bundle", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await mkdir(path.join(workspace, "big"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "memory");
    await writeFile(path.join(workspace, "notes", "same.md"), "same");
    await writeFile(path.join(workspace, "notes", "edit.md"), "before");
    await writeFile(path.join(workspace, "notes", "gone.md"), "gone");
    await writeFile(path.join(workspace, "notes", "mode.sh"), "#!/bin/sh\n");
    await writeFile(path.join(workspace, "notes", "becomes-link"), "file");
    await writeFile(path.join(workspace, "big", "large.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
    await symlink("same.md", path.join(workspace, "notes", "link"));
    const pass1 = await runPass1(root, workspace);

    // While the agent ran (and before the stop): edits, an add, a delete, a chmod, a retype, an empty dir.
    await writeFile(path.join(workspace, "notes", "edit.md"), "after!");
    await writeFile(path.join(workspace, "notes", "new.md"), "new");
    await unlink(path.join(workspace, "notes", "gone.md"));
    await chmod(path.join(workspace, "notes", "mode.sh"), 0o755);
    await unlink(path.join(workspace, "notes", "becomes-link"));
    await symlink("same.md", path.join(workspace, "notes", "becomes-link"));
    await mkdir(path.join(workspace, "empty"));

    const planner = await AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath: pass1.manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: (await lstat(workspace, { bigint: true })).dev,
      finalManifestPath: path.join(root, "state", "precopy-final.ndjson"),
    });
    const chunksDirectory = path.join(root, "pass2-chunks");
    const streamed = await pack(workspace, chunksDirectory, { precopyDelta: planner });
    assert.deepEqual(streamed.control.precopy, { controlSha256: pass1.controlSha256 }, "the control names the pass-1 control it is a delta of");
    assert.equal(streamed.control.transferSummary.keyWorkspaceEntries.memoryMdPresent, true, "MEMORY.md is in the final view though not resent");

    const extracted = await extract(streamed.control, chunksDirectory, path.join(root, "delta"));
    const workspacePaths = extracted.map((entry) => entry.relativePath).filter((entryPath) => !entryPath.startsWith(".raft-migration/"));
    assert.deepEqual(workspacePaths.sort(), ["notes/becomes-link", "notes/edit.md", "notes/mode.sh", "notes/new.md"]);

    const metadata = parseAgentMigrationPrecopyDeltaMetadata(
      await readFile(path.join(root, "delta", AGENT_MIGRATION_PRECOPY_DELTA_PATH)),
      identity,
    );
    assert.equal(metadata.pass1ControlSha256, pass1.controlSha256);
    // A retyped path is sent, not deleted: the target writes every sent entry
    // delete-before-write, whatever was there.
    assert.deepEqual(metadata.deleted, ["notes/gone.md"]);

    const finalBytes = await readFile(path.join(root, "delta", AGENT_MIGRATION_PRECOPY_FINAL_MANIFEST_PATH));
    assert.equal(createHash("sha256").update(finalBytes).digest("hex"), metadata.final.manifestSha256);
    const lines = finalBytes.toString("utf8").trimEnd().split("\n");
    const finalEntries = lines.slice(1, -1).map((line) => parseAgentMigrationPrecopyEntryLine(line, "BAD"));
    assert.equal(metadata.final.entryCount, finalEntries.length);
    const byPath = new Map(finalEntries.map((entry) => [entry.path, entry]));
    assert.deepEqual([...byPath.keys()].sort(), [
      "MEMORY.md", "big/large.bin", "notes/becomes-link", "notes/edit.md", "notes/link", "notes/mode.sh", "notes/new.md", "notes/same.md",
    ]);
    assert.deepEqual(byPath.get("notes/edit.md"), { path: "notes/edit.md", type: "f", size: 6, sha256: sha("after!"), mode: (await lstat(path.join(workspace, "notes", "edit.md"))).mode & 0o777 });
    assert.deepEqual(byPath.get("notes/mode.sh"), { path: "notes/mode.sh", type: "f", size: 10, sha256: sha("#!/bin/sh\n"), mode: 0o755 });
    assert.deepEqual(byPath.get("notes/becomes-link"), { path: "notes/becomes-link", type: "l", linkTarget: "same.md" });
    const large = byPath.get("big/large.bin");
    assert.equal(large?.type === "f" && large.sha256, createHash("sha256").update(Buffer.alloc(2 * 1024 * 1024, 7)).digest("hex"), "a large unchanged file is hashed too");

    const counts = planner.summary();
    assert.equal(counts.keptCount, 4, "MEMORY.md, big/large.bin, notes/link, notes/same.md");
    assert.equal(counts.sentByReason.new, 1);
    assert.equal(counts.sentByReason.stat + counts.sentByReason.type, 3);
    assert.ok(counts.hashedBytes >= 2 * 1024 * 1024, "every file's bytes were hashed after the stop");
    await planner.discard();
  });
});

test("pass 2 resends a file whose stat is unchanged but whose bytes are not pass 1's", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "a.txt"), "hello");
    await writeFile(path.join(workspace, "b.txt"), "world");
    const manifestPath = path.join(root, "state", "m.ndjson");
    const manifest = await AgentMigrationPrecopyManifestWriter.create({
      filePath: manifestPath, migrationId: identity.migrationId, migrationGeneration: identity.migrationGeneration, t0Ns: FUTURE_T0_NS,
    });
    // Pass 1 read "a.txt" in a state the stat cannot tell apart (mtime and ctime unchanged since).
    await manifest.add({ path: "a.txt", type: "f", stat: await lstat(path.join(workspace, "a.txt"), { bigint: true }), resized: false, readAtMs: 0, sha256: sha("HELLO") });
    await manifest.add({ path: "b.txt", type: "f", stat: await lstat(path.join(workspace, "b.txt"), { bigint: true }), resized: false, readAtMs: 0, sha256: sha("world") });
    await manifest.finish("c".repeat(64));
    const planner = await AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath,
      pass1ControlSha256: "c".repeat(64),
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: (await lstat(workspace, { bigint: true })).dev,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
    });
    const chunksDirectory = path.join(root, "chunks");
    const streamed = await pack(workspace, chunksDirectory, { precopyDelta: planner });
    const extracted = await extract(streamed.control, chunksDirectory, path.join(root, "delta"));
    assert.deepEqual(extracted.map((entry) => entry.relativePath).filter((entryPath) => !entryPath.startsWith(".raft-migration/")), ["a.txt"]);
    assert.equal(planner.summary().sentByReason.content, 1);
    await planner.discard();
  });
});

test("a pass-1 manifest pass 2 cannot vouch for is refused (cut short, another pass-1 control, another migration)", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "a.txt"), "a");
    const pass1 = await runPass1(root, workspace);
    const open = (manifestPath: string, overrides: Partial<Parameters<typeof AgentMigrationPrecopyDeltaPlanner.open>[0]> = {}) => AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: 0n,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
      ...overrides,
    });
    await assert.rejects(open(pass1.manifestPath, { pass1ControlSha256: "d".repeat(64) }), /MIGRATION_PRECOPY_MANIFEST_INVALID/);
    await assert.rejects(open(pass1.manifestPath, { migrationGeneration: "other" }), /MIGRATION_PRECOPY_MANIFEST_INVALID/);
    const text = await readFile(pass1.manifestPath, "utf8");
    const cut = path.join(root, "state", "cut.ndjson");
    await writeFile(cut, text.split("\n").slice(0, -2).join("\n"));
    await assert.rejects(open(cut), /MIGRATION_PRECOPY_MANIFEST_INVALID/);
    await assert.rejects(open(path.join(root, "state", "missing.ndjson")), /MIGRATION_PRECOPY_MANIFEST_INVALID/);
  });
});

// Archer, #17755 4. RED proof: with open() checking only the header and
// footer, each of these opens and pass 2 throws in match(), inside the stream.
test("open() reads every pass-1 line: a bad middle line, an out-of-order or unsafe path, or a wrong count is refused before the stream", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(path.join(workspace, name), name);
    const pass1 = await runPass1(root, workspace);
    const open = (manifestPath: string) => AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: 0n,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
    });
    const good = await open(pass1.manifestPath);
    await good.discard();
    const lines = (await readFile(pass1.manifestPath, "utf8")).split("\n");
    const entryLines = lines.slice(1, -2);
    assert.equal(entryLines.length, 3);
    const variant = async (name: string, edit: (copy: string[]) => void) => {
      const copy = [...lines];
      edit(copy);
      const filePath = path.join(root, "state", `${name}.ndjson`);
      await writeFile(filePath, copy.join("\n"));
      await assert.rejects(open(filePath), /MIGRATION_PRECOPY_MANIFEST_INVALID/, name);
    };
    await variant("cut-middle", (copy) => { copy[2] = copy[2]!.slice(0, 12); });
    await variant("wrong-shape", (copy) => { copy[2] = JSON.stringify(["b.txt", "f", 1]); });
    await variant("out-of-order", (copy) => { [copy[1], copy[2]] = [copy[2]!, copy[1]!]; });
    await variant("duplicate", (copy) => { copy[2] = copy[1]!; });
    // In walk order after b.txt, but not a path the target would take.
    await variant("unsafe-path", (copy) => {
      const parsed = JSON.parse(copy[3]!) as unknown[];
      parsed[0] = "c\\d.txt";
      copy[3] = JSON.stringify(parsed);
    });
    await variant("dropped-line", (copy) => { copy.splice(2, 1); });
    await variant("after-footer", (copy) => { copy.splice(-1, 0, copy[1]!); });
  });
});

// Archer, #17755 3. RED proof: without the bound in open(), the planner opens
// and the oversized deletion list is only seen by the target, after the stop.
test("open() refuses a delta whose deletion list could outgrow what the target takes: pass 2 is then whole", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const names = Array.from({ length: 40 }, (_, index) => `${String(index).padStart(2, "0")}-${"x".repeat(40)}.txt`);
    for (const name of names) await writeFile(path.join(workspace, name), name);
    const pass1 = await runPass1(root, workspace);
    const open = (deletedMaxBytes: number) => AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath: pass1.manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: 0n,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
      deletedMaxBytes,
    });
    // Every name deleted would weigh about 40 * 50 bytes: a 1 KiB bound cannot hold it.
    await assert.rejects(open(1024), /MIGRATION_PRECOPY_DELETED_TOO_LARGE/);
    // Under a bound that holds them all, every file deleted gives a delta inside it.
    const workspaceDev = (await lstat(workspace, { bigint: true })).dev;
    const planner = await AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath: pass1.manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
      deletedMaxBytes: 4096,
    });
    for (const name of names) await unlink(path.join(workspace, name));
    const streamed = await pack(workspace, path.join(root, "pass2-chunks"), { precopyDelta: planner });
    await extract(streamed.control, path.join(root, "pass2-chunks"), path.join(root, "out"));
    const deltaBytes = await readFile(path.join(root, "out", AGENT_MIGRATION_PRECOPY_DELTA_PATH));
    assert.ok(deltaBytes.byteLength <= 4096, String(deltaBytes.byteLength));
    const metadata = parseAgentMigrationPrecopyDeltaMetadata(deltaBytes, identity);
    assert.deepEqual([...metadata.deleted].sort(), [...names].sort());
    await planner.discard();
  });
});

/** The `capability.required` rule of every daemon before PR 5 (released 1.25.19 and PR 1-4 staging), verbatim in effect. */
function prePr5DaemonAcceptsRequired(required: readonly unknown[], encrypted: boolean): boolean {
  return !(
    required.length !== (encrypted ? 2 : 1)
    || required[0] !== AGENT_MIGRATION_CAPABILITY
    || (encrypted && required[1] !== AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY)
  );
}

// Tenny / Archer, #17756. RED proof: with `required` left at migration/v3 for a
// delta, prePr5DaemonAcceptsRequired accepts it and a downgraded target would
// extract the delta as the whole workspace.
test("a delta control names target-precopy in capability.required: a pre-PR-5 daemon refuses it, plaintext or encrypted", async () => {
  await withRoot(async (root) => {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "a.txt"), "a");
    const pass1 = await runPass1(root, workspace);
    const planner = await AgentMigrationPrecopyDeltaPlanner.open({
      manifestPath: pass1.manifestPath,
      pass1ControlSha256: pass1.controlSha256,
      migrationId: identity.migrationId,
      migrationGeneration: identity.migrationGeneration,
      workspaceDev: (await lstat(workspace, { bigint: true })).dev,
      finalManifestPath: path.join(root, "state", "final.ndjson"),
    });
    await writeFile(path.join(workspace, "b.txt"), "b");
    const { control } = await pack(workspace, path.join(root, "pass2-chunks"), { precopyDelta: planner });
    await planner.discard();
    assert.deepEqual(control.capability.required, [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY]);
    validateAgentMigrationControlManifest(control);
    assert.equal(prePr5DaemonAcceptsRequired(control.capability.required, false), false, "a downgraded plaintext target refuses the delta");
    const encryptedDelta = agentMigrationControlRequiredCapabilities({ encrypted: true, precopy: true });
    assert.deepEqual(encryptedDelta, [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY]);
    assert.equal(prePr5DaemonAcceptsRequired(encryptedDelta, true), false, "a downgraded encrypted target refuses the delta");
    // Whole bundles are unchanged, so every released daemon still takes them.
    assert.equal(prePr5DaemonAcceptsRequired(agentMigrationControlRequiredCapabilities({ encrypted: false, precopy: false }), false), true);
    assert.equal(prePr5DaemonAcceptsRequired(agentMigrationControlRequiredCapabilities({ encrypted: true, precopy: false }), true), true);

    // This daemon wants the entry exactly when `precopy` is there.
    const withRequired = (required: readonly string[], precopy: boolean): AgentMigrationControlManifest => {
      const { precopy: _ref, ...rest } = control;
      return { ...rest, ...(precopy ? { precopy: control.precopy } : {}), capability: { required: required as AgentMigrationControlManifest["capability"]["required"] } };
    };
    assert.throws(() => validateAgentMigrationControlManifest(withRequired([AGENT_MIGRATION_CAPABILITY], true)), /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
    assert.throws(() => validateAgentMigrationControlManifest(withRequired([AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY], false)), /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
    assert.throws(() => validateAgentMigrationControlManifest(withRequired([AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY, AGENT_MIGRATION_CAPABILITY], true)), /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
  });
});

test("the delta metadata parser refuses another migration's and unsafe deleted paths", () => {
  const good = {
    schemaVersion: "agent-migration-precopy-delta/v1",
    ...{ migrationId: identity.migrationId, migrationGeneration: identity.migrationGeneration },
    pass1ControlSha256: "c".repeat(64),
    deleted: ["a/b.txt"],
    final: { entryCount: 1, fileBytes: 1, manifestSha256: "f".repeat(64) },
  };
  const parse = (value: unknown) => parseAgentMigrationPrecopyDeltaMetadata(Buffer.from(JSON.stringify(value)), identity);
  assert.deepEqual(parse(good).deleted, ["a/b.txt"]);
  assert.throws(() => parse({ ...good, migrationId: "other" }), /MIGRATION_PRECOPY_DELTA_INVALID/);
  for (const unsafe of ["../x", "/etc/passwd", "a/../../x"]) {
    assert.throws(() => parse({ ...good, deleted: [unsafe] }), /MIGRATION_PRECOPY_DELTA_INVALID/, unsafe);
  }
});
