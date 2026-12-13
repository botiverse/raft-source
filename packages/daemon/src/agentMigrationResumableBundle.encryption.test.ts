// Bundle encryption on the daemon side (#wg-agent-migration:#35 §3, §5, §8.1/8.2):
// sealing while streaming, the manifest validator, decrypting placement, the
// target key file, and the janitor rules for it.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import {
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES,
} from "@botiverse/raft-shared";
import {
  AgentMigrationBundleDecryptError,
  createAgentMigrationBundleSealer,
  generateAgentMigrationTargetKeyPair,
  openAgentMigrationBundleEncryption,
  type AgentMigrationTargetKeyPair,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  StreamedChunkWriter,
  stageAndCommitAgentMigrationResumableBundle,
  streamAgentMigrationResumableBundle,
  validateAgentMigrationControlManifest,
  verifyAndStoreAgentMigrationChunk,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
} from "./agentMigrationResumableBundle";
import {
  AGENT_MIGRATION_TRANSPORT_KEY_FILE,
  AgentMigrationTargetKeyLostError,
  loadOrCreateAgentMigrationTargetKey,
  removeOtherGenerationTargetKeys,
} from "./agentMigrationTransportKey";
import { removeMigrationGenerationBulk, createRaftDiskWalkBudget, runRaftDiskJanitor } from "./raftDiskJanitor";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const posix = process.platform !== "win32";

function identityFor(generation: string) {
  return {
    agentId: "agent-enc",
    migrationId: "migration-enc",
    migrationGeneration: generation,
    leaseId: `lease-${generation}`,
    sourceMachineId: "source-machine",
    targetMachineId: "target-machine",
  };
}

async function buildEncrypted(input: {
  workspacePath: string;
  generation: string;
  target: AgentMigrationTargetKeyPair;
  /** Fails the upload of this chunk index, as a source that dies partway. */
  failAtChunk?: number;
}) {
  const identity = identityFor(input.generation);
  const sealer = createAgentMigrationBundleSealer({ identity, recipientPublicKey: input.target.publicKey });
  const chunks = new Map<number, Buffer>();
  try {
    const built = await streamAgentMigrationResumableBundle({
      ...identity,
      workspacePath: input.workspacePath,
      maxBytes: 200 * 1024 * 1024,
      encryption: sealer,
      async uploadChunk(chunk, bytes) {
        if (chunk.index === input.failAtChunk) throw new Error("MIGRATION_CHUNK_UPLOAD_FAILED:503");
        chunks.set(chunk.index, Buffer.from(bytes));
      },
    });
    return { ...built, chunks, sealer };
  } catch (error) {
    return { error, chunks, sealer };
  } finally {
    sealer.dispose();
  }
}

async function storeChunks(control: AgentMigrationControlManifest, chunks: Map<number, Buffer>, chunksDirectory: string) {
  for (const chunk of control.bundle.chunks) {
    await verifyAndStoreAgentMigrationChunk({ control, chunkIndex: chunk.index, chunk: Readable.from([chunks.get(chunk.index)!]), chunksDirectory });
  }
}

test("an encrypted streamed bundle: sealed chunks within 8 MiB, ciphertext digests, a valid manifest, placed only through the opener", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-enc-roundtrip-"));
  try {
    const workspace = path.join(root, "source");
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "encrypted move\n");
    // Incompressible and over two plaintext chunks: three sealed chunks.
    await writeFile(path.join(workspace, "notes", "payload.bin"), randomBytes(2 * AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES + 4096));
    const target = generateAgentMigrationTargetKeyPair();
    const built = await buildEncrypted({ workspacePath: workspace, generation: "generation-1", target });
    assert.ok(!("error" in built) || built.error === undefined);
    const { control, chunks } = built as Exclude<typeof built, { error: unknown }>;
    assert.deepEqual(control.capability.required, [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY]);
    assert.equal(control.bundle.contentType, AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE);
    assert.equal(control.bundle.chunkSizeBytes, AGENT_MIGRATION_DEFAULT_CHUNK_BYTES);
    assert.equal(control.encryption?.recipientPublicKey, target.publicKey);
    assert.ok(control.bundle.chunks.length >= 3);
    const whole: Buffer[] = [];
    for (const chunk of control.bundle.chunks) {
      const bytes = chunks.get(chunk.index)!;
      assert.ok(bytes.byteLength <= AGENT_MIGRATION_DEFAULT_CHUNK_BYTES);
      assert.equal(chunk.sha256, sha256(bytes), "the manifest describes ciphertext");
      assert.ok(!(bytes[0] === 0x1f && bytes[1] === 0x8b), "no stored object starts with the gzip magic");
      whole.push(bytes);
    }
    assert.equal(control.bundle.sha256, sha256(Buffer.concat(whole)));
    assert.equal(control.bundle.chunks[0]!.sizeBytes, AGENT_MIGRATION_DEFAULT_CHUNK_BYTES, "a full chunk is 8 MiB - 16 plaintext plus the tag");
    validateAgentMigrationControlManifest(control);

    const targetHome = path.join(root, "target");
    const chunksDirectory = path.join(targetHome, "chunks");
    await storeChunks(control, chunks, chunksDirectory);
    const finalWorkspacePath = path.join(targetHome, "agents", "agent-enc");
    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({ control, slockHome: targetHome, chunksDirectory, finalWorkspacePath }),
      /MIGRATION_BUNDLE_DECRYPT_REQUIRED/,
    );
    const bundleOpener = openAgentMigrationBundleEncryption({ control, keyPair: target });
    const committed = await stageAndCommitAgentMigrationResumableBundle({ control, slockHome: targetHome, chunksDirectory, finalWorkspacePath, bundleOpener });
    assert.equal(committed.outcome, "committed");
    assert.equal(await readFile(path.join(finalWorkspacePath, "MEMORY.md"), "utf8"), "encrypted move\n");
    assert.ok((await readFile(path.join(finalWorkspacePath, "notes", "payload.bin"))).equals(await readFile(path.join(workspace, "notes", "payload.bin"))));
    assert.equal(committed.marker.bundleSha256, control.bundle.sha256);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the chunk writer holds a full chunk back so an exact multiple still ends with a final chunk", async () => {
  const target = generateAgentMigrationTargetKeyPair();
  const identity = identityFor("generation-exact");
  const sealer = createAgentMigrationBundleSealer({ identity, recipientPublicKey: target.publicKey });
  const uploaded = new Map<number, Buffer>();
  const writer = new StreamedChunkWriter(AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES, 3, async (chunk, bytes) => {
    uploaded.set(chunk.index, Buffer.from(bytes));
  }, sealer);
  const plaintext = randomBytes(2 * AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES);
  await pipeline(Readable.from([plaintext.subarray(0, 1000), plaintext.subarray(1000)]), writer);
  assert.equal(writer.chunks.length, 2);
  const control = { identity, encryption: sealer.encryption } as AgentMigrationControlManifest;
  const opener = openAgentMigrationBundleEncryption({ control, keyPair: target });
  assert.ok(opener.openChunk(0, uploaded.get(0)!, false)?.equals(plaintext.subarray(0, AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES)));
  assert.equal(opener.openChunk(0, uploaded.get(0)!, true), null, "the first chunk is not final");
  assert.ok(opener.openChunk(1, uploaded.get(1)!, true)?.equals(plaintext.subarray(AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES)), "the last full chunk is final");
  assert.equal(writer.totalBytes, 2 * AGENT_MIGRATION_DEFAULT_CHUNK_BYTES);
});

async function plainControl(): Promise<AgentMigrationControlManifest> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "migration-enc-plain-"));
  try {
    await writeFile(path.join(workspace, "MEMORY.md"), "plain\n");
    const built = await streamAgentMigrationResumableBundle({
      ...identityFor("generation-v"),
      workspacePath: workspace,
      maxBytes: 1024 * 1024,
      async uploadChunk() {},
    });
    return built.control;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test("the manifest validator accepts plaintext and encrypted manifests and refuses any mix or a malformed encryption block", async () => {
  const plain = await plainControl();
  validateAgentMigrationControlManifest(plain);
  const target = generateAgentMigrationTargetKeyPair();
  const sealer = createAgentMigrationBundleSealer({ identity: plain.identity, recipientPublicKey: target.publicKey });
  const encrypted: AgentMigrationControlManifest = {
    ...plain,
    capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] },
    bundle: { ...plain.bundle, contentType: AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE },
    encryption: sealer.encryption,
  };
  validateAgentMigrationControlManifest(encrypted);

  const refuse = (control: unknown, pattern: RegExp) =>
    assert.throws(() => validateAgentMigrationControlManifest(control as AgentMigrationControlManifest), pattern);
  // What an older daemon (and the unchanged Server validator) checks: exactly one required capability.
  refuse({ ...encrypted, capability: { required: [AGENT_MIGRATION_CAPABILITY] } }, /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
  refuse({ ...plain, capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] } }, /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
  refuse({ ...encrypted, capability: { required: [AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY, AGENT_MIGRATION_CAPABILITY] } }, /MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED/);
  refuse({ ...encrypted, bundle: { ...encrypted.bundle, contentType: plain.bundle.contentType } }, /MIGRATION_CONTROL_BUNDLE_DIGEST_INVALID/);
  refuse({ ...plain, bundle: { ...plain.bundle, contentType: AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE } }, /MIGRATION_CONTROL_BUNDLE_DIGEST_INVALID/);
  refuse({ ...encrypted, bundle: { ...encrypted.bundle, chunkSizeBytes: 4 * 1024 * 1024 } }, /MIGRATION_CONTROL_CHUNK_SIZE_INVALID/);
  for (const field of ["runSalt", "recipientPublicKey", "ephemeralPublicKey"] as const) {
    for (const length of [31, 33]) {
      refuse(
        { ...encrypted, encryption: { ...encrypted.encryption, [field]: randomBytes(length).toString("base64url") } },
        /MIGRATION_CONTROL_ENCRYPTION_INVALID/,
      );
    }
  }
  refuse({ ...encrypted, encryption: null }, /MIGRATION_CONTROL_ENCRYPTION_INVALID/);
  // A sealed chunk is never shorter than its tag.
  const tiny = { ...encrypted.bundle, totalBytes: 16, chunks: [{ index: 0, offsetBytes: 0, sizeBytes: 16, sha256: plain.bundle.sha256 }] };
  refuse({ ...encrypted, bundle: tiny }, /MIGRATION_CONTROL_CHUNK_INVALID/);
});

test("a source restarted after uploading some chunks, with a file changed meanwhile: a new generation and new keys; the target never combines the two attempts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-enc-restart-"));
  try {
    const workspace = path.join(root, "source");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "MEMORY.md"), "attempt one\n");
    await writeFile(path.join(workspace, "payload.bin"), randomBytes(AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES + 100_000));

    // Attempt 1 (generation 1): dies after chunk 0 is up.
    const target1 = generateAgentMigrationTargetKeyPair();
    const first = await buildEncrypted({ workspacePath: workspace, generation: "generation-1", target: target1, failAtChunk: 1 });
    assert.ok("error" in first && first.error, "attempt one failed partway");
    assert.ok(first.chunks.has(0));

    // The workspace changes; the Server rotates the generation; the target makes a new key pair.
    await writeFile(path.join(workspace, "MEMORY.md"), "attempt two\n");
    const target2 = generateAgentMigrationTargetKeyPair();
    const second = await buildEncrypted({ workspacePath: workspace, generation: "generation-2", target: target2 });
    assert.ok(!("error" in second) || second.error === undefined);
    const { control, chunks } = second as Exclude<typeof second, { error: unknown }>;
    assert.notEqual(control.encryption!.runSalt, first.sealer.encryption.runSalt);
    assert.notEqual(control.encryption!.ephemeralPublicKey, first.sealer.encryption.ephemeralPublicKey);
    assert.notEqual(control.encryption!.wrappedKey, first.sealer.encryption.wrappedKey);

    const opener = openAgentMigrationBundleEncryption({ control, keyPair: target2 });
    // A bug (or a Server that also rewrites the manifest) puts attempt one's chunk 0 in place of attempt two's.
    const mixedChunks = new Map(chunks);
    mixedChunks.set(0, first.chunks.get(0)!);
    const mixedControl: AgentMigrationControlManifest = rewrite(control, mixedChunks);
    const targetHome = path.join(root, "target");
    const mixedDirectory = path.join(targetHome, "mixed-chunks");
    await storeChunks(mixedControl, mixedChunks, mixedDirectory);
    const finalWorkspacePath = path.join(targetHome, "agents", "agent-enc");
    await assert.rejects(
      stageAndCommitAgentMigrationResumableBundle({ control: mixedControl, slockHome: targetHome, chunksDirectory: mixedDirectory, finalWorkspacePath, bundleOpener: opener }),
      (error: unknown) => error instanceof AgentMigrationBundleDecryptError && error.message === "MIGRATION_BUNDLE_DECRYPT_FAILED:0",
    );
    await assert.rejects(stat(finalWorkspacePath), "nothing placed from a mix");
    // Attempt one's chunk in attempt two's manifest as is: the digest check refuses it before any decryption.
    await assert.rejects(
      verifyAndStoreAgentMigrationChunk({ control, chunkIndex: 0, chunk: Readable.from([first.chunks.get(0)!]), chunksDirectory: path.join(targetHome, "chunks") }),
      /MIGRATION_CHUNK_DIGEST_MISMATCH/,
    );

    // Attempt two alone: its own workspace, the changed file included.
    const ownDirectory = path.join(targetHome, "own-chunks");
    await storeChunks(control, chunks, ownDirectory);
    await stageAndCommitAgentMigrationResumableBundle({ control, slockHome: targetHome, chunksDirectory: ownDirectory, finalWorkspacePath, bundleOpener: opener });
    assert.equal(await readFile(path.join(finalWorkspacePath, "MEMORY.md"), "utf8"), "attempt two\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function rewrite(control: AgentMigrationControlManifest, chunks: Map<number, Buffer>): AgentMigrationControlManifest {
  let offset = 0;
  const described: AgentMigrationControlChunk[] = control.bundle.chunks.map((chunk) => {
    const bytes = chunks.get(chunk.index)!;
    const next = { index: chunk.index, offsetBytes: offset, sizeBytes: bytes.byteLength, sha256: sha256(bytes) };
    offset += bytes.byteLength;
    return next;
  });
  const whole = Buffer.concat(control.bundle.chunks.map((chunk) => chunks.get(chunk.index)!));
  return { ...control, bundle: { ...control.bundle, chunks: described, totalBytes: whole.byteLength, sha256: sha256(whole) } };
}

test("the target key file: 0600 in a 0700 directory, written once (wx), read back after a restart, unusable is lost", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "migration-enc-key-"));
  try {
    const ids = { slockHome: home, migrationId: "migration-enc", migrationGeneration: "generation-1" };
    const first = await loadOrCreateAgentMigrationTargetKey(ids);
    assert.equal(first.created, true);
    assert.equal(path.basename(first.keyPath), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
    if (posix) {
      assert.equal((await stat(first.keyPath)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(first.keyPath))).mode & 0o777, 0o700);
    }
    await assert.rejects(writeFile(first.keyPath, "x", { flag: "wx" }), /EEXIST/);
    // A restarted daemon reads the same key back.
    const again = await loadOrCreateAgentMigrationTargetKey(ids);
    assert.equal(again.created, false);
    assert.equal(again.keyPair.publicKey, first.keyPair.publicKey);
    // Another generation's file in this directory, or a broken one, is a lost key.
    const text = await readFile(first.keyPath, "utf8");
    await writeFile(first.keyPath, text.replace("generation-1", "generation-0"));
    await assert.rejects(loadOrCreateAgentMigrationTargetKey(ids), AgentMigrationTargetKeyLostError);
    await writeFile(first.keyPath, "{not json");
    await assert.rejects(loadOrCreateAgentMigrationTargetKey(ids), AgentMigrationTargetKeyLostError);

    // A newer generation drops the older generations' keys, not its own.
    const newer = await loadOrCreateAgentMigrationTargetKey({ ...ids, migrationGeneration: "generation-2" });
    assert.equal(await removeOtherGenerationTargetKeys({ ...ids, migrationGeneration: "generation-2" }), 1);
    await assert.rejects(stat(first.keyPath));
    await stat(newer.keyPath);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the janitor removes key files idle over a day, and removing a generation's bulk removes its key", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "migration-enc-janitor-"));
  try {
    const old = await loadOrCreateAgentMigrationTargetKey({ slockHome: home, migrationId: "m-old", migrationGeneration: "g" });
    const fresh = await loadOrCreateAgentMigrationTargetKey({ slockHome: home, migrationId: "m-new", migrationGeneration: "g" });
    const now = new Date();
    const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    await utimes(old.keyPath, twoDaysAgo, twoDaysAgo);
    const result = await runRaftDiskJanitor({ slockHome: home, now });
    assert.equal(result.migrationTransportKeysRemoved, 1);
    await assert.rejects(stat(old.keyPath));
    await stat(fresh.keyPath);

    await mkdir(path.join(path.dirname(fresh.keyPath), "chunks"), { recursive: true });
    await writeFile(path.join(path.dirname(fresh.keyPath), "arrival-report-v2.json"), "{}");
    await removeMigrationGenerationBulk(path.dirname(fresh.keyPath), createRaftDiskWalkBudget());
    await assert.rejects(stat(fresh.keyPath));
    await stat(path.join(path.dirname(fresh.keyPath), "arrival-report-v2.json"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
