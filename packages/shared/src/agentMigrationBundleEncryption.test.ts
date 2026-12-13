import assert from "node:assert/strict";
import { createDecipheriv, createHash, createPublicKey, createSecretKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { test } from "vitest";
import {
  AGENT_MIGRATION_CHUNK_KEY_INFO,
  AgentMigrationBundleDecryptError,
  AgentMigrationBundleEncryptionInvalidError,
  AgentMigrationBundleKeyWrapError,
  AgentMigrationBundleTruncatedError,
  agentMigrationIdentityHash,
  agentMigrationX25519SharedSecret,
  createAgentMigrationBundleSealer,
  deriveAgentMigrationChunkKey,
  exportAgentMigrationTargetPrivateKey,
  generateAgentMigrationTargetKeyPair,
  importAgentMigrationTargetPrivateKey,
  importAgentMigrationX25519PublicKey,
  openAgentMigrationBundleEncryption,
  parseAgentMigrationBundleEncryption,
  sealAgentMigrationChunk,
  type AgentMigrationBundleIdentity,
  type AgentMigrationBundleSealer,
  type AgentMigrationTargetKeyPair,
} from "./agentMigrationBundleEncryption";
import {
  AgentMigrationChunkDigestMismatchError,
  readAgentMigrationBundle,
  readDecryptedAgentMigrationChunks,
  readVerifiedAgentMigrationChunks,
} from "./agentMigrationBundleReader";
import {
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
} from "./agentMigrationResumable";

const identity = (overrides: Partial<AgentMigrationBundleIdentity> = {}): AgentMigrationBundleIdentity => ({
  migrationId: "migration-enc",
  migrationGeneration: "generation-1",
  leaseId: "lease-1",
  agentId: "agent-1",
  sourceMachineId: "source-machine",
  targetMachineId: "target-machine",
  ...overrides,
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function tarGzip(files: Record<string, string>): Promise<Buffer> {
  const tar = pack();
  const parts: Buffer[] = [];
  tar.on("data", (chunk: Buffer) => parts.push(chunk));
  const done = new Promise<void>((resolve) => tar.on("end", () => resolve()));
  for (const [name, content] of Object.entries(files)) {
    await new Promise<void>((resolve, reject) => {
      tar.entry({ name: `workspace/${name}`, mode: 0o644 }, Buffer.from(content), (error) => error ? reject(error) : resolve());
    });
  }
  tar.finalize();
  await done;
  return gzipSync(Buffer.concat(parts));
}

interface SealedBundle {
  control: AgentMigrationControlManifest;
  sealed: Buffer[];
  target: AgentMigrationTargetKeyPair;
  sealer: AgentMigrationBundleSealer;
}

/** A small encrypted bundle cut into `pieceBytes` plaintext pieces, sealed in order with the last one final. */
async function sealedBundle(input: {
  files?: Record<string, string>;
  pieceBytes?: number;
  identity?: AgentMigrationBundleIdentity;
  target?: AgentMigrationTargetKeyPair;
  plaintext?: Buffer;
} = {}): Promise<SealedBundle> {
  const files = input.files ?? { "MEMORY.md": "hello\n", "notes/a.txt": "x".repeat(4000) + randomBytes(2000).toString("hex") };
  const plaintext = input.plaintext ?? await tarGzip(files);
  const target = input.target ?? generateAgentMigrationTargetKeyPair();
  const id = input.identity ?? identity();
  const sealer = createAgentMigrationBundleSealer({ identity: id, recipientPublicKey: target.publicKey });
  const pieceBytes = input.pieceBytes ?? 1024;
  const sealed: Buffer[] = [];
  for (let offset = 0, index = 0; offset < plaintext.byteLength; offset += pieceBytes, index += 1) {
    const piece = plaintext.subarray(offset, offset + pieceBytes);
    sealed.push(sealer.sealChunk(index, Buffer.from(piece), offset + pieceBytes >= plaintext.byteLength));
  }
  return { control: controlFor(id, sealed, sealer, files), sealed, target, sealer };
}

function controlFor(
  id: AgentMigrationBundleIdentity,
  sealed: Buffer[],
  sealer: AgentMigrationBundleSealer,
  files: Record<string, string>,
): AgentMigrationControlManifest {
  let offset = 0;
  const chunks: AgentMigrationControlChunk[] = sealed.map((bytes, index) => {
    const chunk = { index, offsetBytes: offset, sizeBytes: bytes.byteLength, sha256: sha256(bytes) };
    offset += bytes.byteLength;
    return chunk;
  });
  const whole = Buffer.concat(sealed);
  const contents = Object.values(files);
  return {
    identity: id,
    capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] },
    bundle: {
      contentType: AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
      totalBytes: whole.byteLength,
      sha256: sha256(whole),
      chunkSizeBytes: 8 * 1024 * 1024,
      chunks,
    },
    archive: {
      entryCount: contents.length,
      expandedBytes: contents.reduce((n, c) => n + Buffer.byteLength(c), 0),
      maxEntryBytes: Math.max(...contents.map((c) => Buffer.byteLength(c))),
    },
    encryption: sealer.encryption,
  } as unknown as AgentMigrationControlManifest;
}

/** Re-describes chunk `index` with new bytes, as a party controlling both R2 and the manifest could. */
function withChunk(bundle: SealedBundle, index: number, bytes: Buffer): { control: AgentMigrationControlManifest; sealed: Buffer[] } {
  const sealed = bundle.sealed.map((chunk, at) => at === index ? bytes : chunk);
  return { control: rewriteChunks(bundle.control, sealed), sealed };
}

function rewriteChunks(control: AgentMigrationControlManifest, sealed: Buffer[]): AgentMigrationControlManifest {
  let offset = 0;
  const chunks = sealed.map((bytes, index) => {
    const chunk = { index, offsetBytes: offset, sizeBytes: bytes.byteLength, sha256: sha256(bytes) };
    offset += bytes.byteLength;
    return chunk;
  });
  const whole = Buffer.concat(sealed);
  return { ...control, bundle: { ...control.bundle, chunks, totalBytes: whole.byteLength, sha256: sha256(whole) } };
}

async function* once(bytes: Buffer): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/** Reads the decrypted stream; `yielded` counts the plaintext bytes that got out (what gunzip would see). */
async function drainDecrypted(control: AgentMigrationControlManifest, sealed: Buffer[], target: AgentMigrationTargetKeyPair) {
  const opener = openAgentMigrationBundleEncryption({ control, keyPair: target });
  const out: Buffer[] = [];
  let error: unknown = null;
  try {
    for await (const piece of readDecryptedAgentMigrationChunks(control, opener, (chunk) => once(sealed[chunk.index]!))) out.push(piece);
  } catch (caught) {
    error = caught;
  }
  return { plaintext: Buffer.concat(out), yielded: out.length, error };
}

test("seal then open round-trips one chunk, many chunks, and an exact multiple of the piece size", async () => {
  const plaintext = await tarGzip({ "MEMORY.md": "m\n", "big.txt": randomBytes(9000).toString("base64") });
  for (const pieceBytes of [plaintext.byteLength + 10, 997, plaintext.byteLength / 2]) {
    if (!Number.isInteger(pieceBytes)) continue;
    const bundle = await sealedBundle({ plaintext, pieceBytes });
    const { plaintext: opened, error } = await drainDecrypted(bundle.control, bundle.sealed, bundle.target);
    assert.equal(error, null);
    assert.ok(opened.equals(plaintext), `pieceBytes=${pieceBytes}`);
  }
  // An exact multiple: the last full piece is the final one.
  const even = plaintext.subarray(0, 4096);
  const exact = await sealedBundle({ plaintext: Buffer.from(even), pieceBytes: 1024 });
  assert.equal(exact.sealed.length, 4);
  assert.ok((await drainDecrypted(exact.control, exact.sealed, exact.target)).plaintext.equals(even));
});

test("the decrypted stream feeds readAgentMigrationBundle; a plain stream for an encrypted manifest is refused", async () => {
  const bundle = await sealedBundle({ files: { "MEMORY.md": "hello\n" }, pieceBytes: 50 });
  const opener = openAgentMigrationBundleEncryption({ control: bundle.control, keyPair: bundle.target });
  const names: string[] = [];
  await readAgentMigrationBundle({
    control: bundle.control,
    chunks: readDecryptedAgentMigrationChunks(bundle.control, opener, (chunk) => once(bundle.sealed[chunk.index]!)),
    onEntry: async (entry) => {
      names.push(entry.relativePath);
    },
  });
  assert.deepEqual(names, ["MEMORY.md"]);
  await assert.rejects(readAgentMigrationBundle({
    control: bundle.control,
    chunks: readVerifiedAgentMigrationChunks(bundle.control, (chunk) => once(bundle.sealed[chunk.index]!)),
    onEntry: async () => undefined,
  }), /MIGRATION_BUNDLE_DECRYPT_REQUIRED/);
});

test("one changed byte or tag fails MIGRATION_BUNDLE_DECRYPT_FAILED before any plaintext of that chunk reaches gunzip", async () => {
  const bundle = await sealedBundle();
  assert.ok(bundle.sealed.length >= 3);
  for (const at of ["body", "tag"] as const) {
    const tampered = Buffer.from(bundle.sealed[0]!);
    const offset = at === "body" ? 7 : tampered.byteLength - 1;
    tampered[offset] = tampered[offset]! ^ 0x01;
    const forged = withChunk(bundle, 0, tampered);
    const result = await drainDecrypted(forged.control, forged.sealed, bundle.target);
    assert.ok(result.error instanceof AgentMigrationBundleDecryptError, at);
    assert.equal((result.error as AgentMigrationBundleDecryptError).message, "MIGRATION_BUNDLE_DECRYPT_FAILED:0");
    assert.equal(result.yielded, 0, `${at}: gunzip got nothing`);
  }
  // Tamper in the middle: only the chunks before it got out.
  const middle = Buffer.from(bundle.sealed[1]!);
  middle[0] = middle[0]! ^ 0x80;
  const forged = withChunk(bundle, 1, middle);
  const result = await drainDecrypted(forged.control, forged.sealed, bundle.target);
  assert.equal((result.error as Error).message, "MIGRATION_BUNDLE_DECRYPT_FAILED:1");
  assert.equal(result.yielded, 1);
  // Changed bytes the manifest does not describe fail the digest check first.
  const unchanged = await drainDecrypted(bundle.control, [middle, ...bundle.sealed.slice(1)], bundle.target);
  assert.ok(unchanged.error instanceof AgentMigrationChunkDigestMismatchError);
  assert.equal(unchanged.yielded, 0);
});

test("swapped chunks, and chunks from another migration or generation, fail", async () => {
  const bundle = await sealedBundle();
  const swapped = [bundle.sealed[1]!, bundle.sealed[0]!, ...bundle.sealed.slice(2)];
  const swap = await drainDecrypted(rewriteChunks(bundle.control, swapped), swapped, bundle.target);
  assert.ok(swap.error instanceof AgentMigrationBundleDecryptError);
  assert.equal(swap.yielded, 0);

  for (const other of [identity({ migrationId: "migration-other" }), identity({ migrationGeneration: "generation-2" })]) {
    // Same target key, same plaintext: only the identity differs.
    const foreign = await sealedBundle({ identity: other, target: bundle.target });
    const mixed = [foreign.sealed[0]!, ...bundle.sealed.slice(1)];
    const result = await drainDecrypted(rewriteChunks(bundle.control, mixed), mixed, bundle.target);
    assert.ok(result.error instanceof AgentMigrationBundleDecryptError);
    assert.equal(result.yielded, 0);
  }
});

test("truncation fails: last chunk dropped, last chunk not final, a non-last chunk final", async () => {
  const bundle = await sealedBundle();
  const n = bundle.sealed.length;
  // Last chunk dropped (manifest says fewer chunks): the new last one was sealed non-final.
  const dropped = bundle.sealed.slice(0, n - 1);
  const cut = await drainDecrypted(rewriteChunks(bundle.control, dropped), dropped, bundle.target);
  assert.ok(cut.error instanceof AgentMigrationBundleTruncatedError);
  assert.equal((cut.error as Error).message, `MIGRATION_BUNDLE_TRUNCATED:${n - 2}`);

  // Sealing with the wrong final flags, from the same key.
  const plaintext = Buffer.from(randomBytes(300));
  const target = generateAgentMigrationTargetKeyPair();
  const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey });
  const pieces = [plaintext.subarray(0, 100), plaintext.subarray(100, 200), plaintext.subarray(200)];
  const lastNotFinal = pieces.map((piece, index) => sealer.sealChunk(index, Buffer.from(piece), false));
  const base = controlFor(identity(), lastNotFinal, sealer, { a: "x" });
  const notFinal = await drainDecrypted(base, lastNotFinal, target);
  assert.ok(notFinal.error instanceof AgentMigrationBundleTruncatedError);
  const middleFinal = pieces.map((piece, index) => sealer.sealChunk(index, Buffer.from(piece), index >= 1));
  const early = await drainDecrypted(rewriteChunks(base, middleFinal), middleFinal, target);
  assert.ok(early.error instanceof AgentMigrationBundleDecryptError);
  assert.equal((early.error as Error).message, "MIGRATION_BUNDLE_DECRYPT_FAILED:1");
});

test("CK: the same DK with another runSalt or identity gives another chunk key", () => {
  const dataKey = createSecretKey(randomBytes(32));
  const salt = randomBytes(32);
  const id = agentMigrationIdentityHash(identity());
  const plaintext = Buffer.alloc(64, 7);
  const sealWith = (runSalt: Buffer, identityHash: Buffer) =>
    sealAgentMigrationChunk(deriveAgentMigrationChunkKey(dataKey, runSalt, identityHash), id, 0, plaintext, true);
  const base = sealWith(salt, id);
  assert.ok(sealWith(salt, id).equals(base), "deterministic for the same inputs");
  assert.ok(!sealWith(randomBytes(32), id).equals(base), "another runSalt");
  assert.ok(!sealWith(salt, agentMigrationIdentityHash(identity({ migrationGeneration: "generation-2" }))).equals(base), "another generation");
  assert.ok(!sealWith(salt, agentMigrationIdentityHash(identity({ leaseId: "lease-2" }))).equals(base), "another lease");
  assert.equal(AGENT_MIGRATION_CHUNK_KEY_INFO, "raft/agent-migration/chunk-key/v1");
});

/**
 * The data key, unwrapped by hand from the spec's formulas (§4.2) with plain
 * node:crypto: KEK = HKDF(X25519(target, eph), salt = eph || recipient,
 * info = "raft/agent-migration/key-wrap/v1" || identityHash), DK = AES-256-GCM-open(KEK, wrapNonce, wrappedKey, AAD = identityHash).
 */
function unwrapByHand(block: NonNullable<AgentMigrationControlManifest["encryption"]>, target: AgentMigrationTargetKeyPair, id: AgentMigrationBundleIdentity): Buffer {
  const identityHash = createHash("sha256").update(JSON.stringify({
    agentId: id.agentId,
    leaseId: id.leaseId,
    migrationGeneration: id.migrationGeneration,
    migrationId: id.migrationId,
    sourceMachineId: id.sourceMachineId,
    targetMachineId: id.targetMachineId,
  })).digest();
  const ephemeral = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: block.ephemeralPublicKey }, format: "jwk" });
  const shared = diffieHellman({ privateKey: target.privateKey, publicKey: ephemeral });
  const kek = Buffer.from(hkdfSync(
    "sha256",
    shared,
    Buffer.concat([Buffer.from(block.ephemeralPublicKey, "base64url"), Buffer.from(block.recipientPublicKey, "base64url")]),
    Buffer.concat([Buffer.from("raft/agent-migration/key-wrap/v1"), identityHash]),
    32,
  ));
  const wrapped = Buffer.from(block.wrappedKey, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(block.wrapNonce, "base64url"));
  decipher.setAAD(identityHash);
  decipher.setAuthTag(wrapped.subarray(32));
  return Buffer.concat([decipher.update(wrapped.subarray(0, 32)), decipher.final()]);
}

test("two runs never share DK or runSalt, even for the same migration, generation and target key", () => {
  const target = generateAgentMigrationTargetKeyPair();
  const dataKeys = new Set<string>();
  const salts = new Set<string>();
  const ephemerals = new Set<string>();
  const runs = 5;
  for (let run = 0; run < runs; run += 1) {
    const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey });
    const dataKey = unwrapByHand(sealer.encryption, target, identity());
    assert.equal(dataKey.byteLength, 32);
    dataKeys.add(dataKey.toString("hex"));
    salts.add(sealer.encryption.runSalt);
    ephemerals.add(sealer.encryption.ephemeralPublicKey);
  }
  assert.equal(dataKeys.size, runs);
  assert.equal(salts.size, runs);
  assert.equal(ephemerals.size, runs);
});

test("the chunk key follows the spec's formula: CK = HKDF(DK, runSalt, info || identityHash), nonce = index, AAD = label || id || u32 || u8", () => {
  const target = generateAgentMigrationTargetKeyPair();
  const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey });
  const dataKey = unwrapByHand(sealer.encryption, target, identity());
  const identityHash = agentMigrationIdentityHash(identity());
  const chunkKey = Buffer.from(hkdfSync(
    "sha256",
    dataKey,
    Buffer.from(sealer.encryption.runSalt, "base64url"),
    Buffer.concat([Buffer.from("raft/agent-migration/chunk-key/v1"), identityHash]),
    32,
  ));
  const plaintext = randomBytes(100);
  const sealed = sealer.sealChunk(3, plaintext, true);
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(3, 8);
  const aad = Buffer.concat([Buffer.from("raft/agent-migration/chunk/v1"), identityHash, Buffer.from([0, 0, 0, 3, 1])]);
  const decipher = createDecipheriv("aes-256-gcm", chunkKey, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.byteLength - 16));
  assert.ok(Buffer.concat([decipher.update(sealed.subarray(0, sealed.byteLength - 16)), decipher.final()]).equals(plaintext));
});

test("the unwrapped DK equals the one used to seal, and differs per run (checked through openChunk)", async () => {
  const a = await sealedBundle({ files: { f: "same" }, pieceBytes: 64 });
  const b = await sealedBundle({ files: { f: "same" }, pieceBytes: 64, target: a.target });
  const openerA = openAgentMigrationBundleEncryption({ control: a.control, keyPair: a.target });
  const openerB = openAgentMigrationBundleEncryption({ control: b.control, keyPair: a.target });
  assert.ok(openerA.openChunk(0, a.sealed[0]!, a.sealed.length === 1));
  assert.equal(openerB.openChunk(0, a.sealed[0]!, a.sealed.length === 1), null, "run B's key cannot open run A's chunk");
});

test("key wrap: wrong recipient key or wrong identity fails MIGRATION_BUNDLE_DECRYPT_FAILED", async () => {
  const bundle = await sealedBundle({ pieceBytes: 4096 });
  const other = generateAgentMigrationTargetKeyPair();
  // Another key pair: refused as not this generation's recipient.
  assert.throws(() => openAgentMigrationBundleEncryption({ control: bundle.control, keyPair: other }), AgentMigrationBundleDecryptError);
  // The manifest re-pointed at the other key: the unwrap fails.
  const repointed = { ...bundle.control, encryption: { ...bundle.control.encryption!, recipientPublicKey: other.publicKey } };
  assert.throws(() => openAgentMigrationBundleEncryption({ control: repointed, keyPair: other }), AgentMigrationBundleDecryptError);
  // Another identity (identityHash in the KEK info and the wrap AAD).
  const moved = { ...bundle.control, identity: identity({ migrationGeneration: "generation-9" }) };
  assert.throws(() => openAgentMigrationBundleEncryption({ control: moved, keyPair: bundle.target }), AgentMigrationBundleDecryptError);
  // A changed wrapped key.
  const wrapped = Buffer.from(bundle.control.encryption!.wrappedKey, "base64url");
  wrapped[3] = wrapped[3]! ^ 1;
  const bent = { ...bundle.control, encryption: { ...bundle.control.encryption!, wrappedKey: wrapped.toString("base64url") } };
  assert.throws(() => openAgentMigrationBundleEncryption({ control: bent, keyPair: bundle.target }), AgentMigrationBundleDecryptError);
});

test("X25519 input checks: all-zero, 31/33-byte and malformed keys are refused; an all-zero shared secret derives no KEK", () => {
  const zero = Buffer.alloc(32).toString("base64url");
  assert.throws(() => createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: zero }), AgentMigrationBundleKeyWrapError);
  for (const bad of [randomBytes(31).toString("base64url"), randomBytes(33).toString("base64url"), "not base64url!", `${randomBytes(32).toString("base64")}`, "", 42]) {
    assert.equal(importAgentMigrationX25519PublicKey(bad), null, String(bad));
    assert.throws(
      () => createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: bad as string }),
      (error: unknown) => error instanceof AgentMigrationBundleKeyWrapError && error.message === "MIGRATION_BUNDLE_KEY_WRAP_FAILED",
    );
  }
  // A probe sees no HKDF output when the recipient key is all zero: no KEK was derived.
  const seen: Buffer[] = [];
  assert.throws(() => createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: zero, probe: (b) => seen.push(b) }));
  assert.equal(seen.length, 0);
  // The shared-secret guard itself.
  const own = generateKeyPairSync("x25519");
  const zeroKey = importAgentMigrationX25519PublicKey(zero);
  if (zeroKey) assert.equal(agentMigrationX25519SharedSecret(own.privateKey, zeroKey), null);

  // Target side: an all-zero ephemeral key in the manifest.
  const target = generateAgentMigrationTargetKeyPair();
  const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey });
  const control = { identity: identity(), encryption: { ...sealer.encryption, ephemeralPublicKey: zero } } as AgentMigrationControlManifest;
  assert.throws(
    () => openAgentMigrationBundleEncryption({ control, keyPair: target }),
    (error: unknown) => error instanceof AgentMigrationBundleDecryptError && error.message === "MIGRATION_BUNDLE_DECRYPT_FAILED",
  );
  const short = { identity: identity(), encryption: { ...sealer.encryption, ephemeralPublicKey: randomBytes(31).toString("base64url") } } as AgentMigrationControlManifest;
  assert.throws(() => openAgentMigrationBundleEncryption({ control: short, keyPair: target }), AgentMigrationBundleEncryptionInvalidError);
});

test("every raw secret buffer (DK, its export, the shared secret, HKDF outputs, the unwrapped DK) is zero after use", () => {
  const target = generateAgentMigrationTargetKeyPair();
  const sourceBuffers: Buffer[] = [];
  const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey, probe: (b) => sourceBuffers.push(b) });
  // KEK, shared secret, DK raw, DK export, CK.
  assert.equal(sourceBuffers.length, 5);
  for (const buffer of sourceBuffers) assert.ok(buffer.every((byte) => byte === 0));
  const targetBuffers: Buffer[] = [];
  openAgentMigrationBundleEncryption({
    control: { identity: identity(), encryption: sealer.encryption } as AgentMigrationControlManifest,
    keyPair: target,
    probe: (b) => targetBuffers.push(b),
  });
  // KEK, shared secret, unwrapped DK, CK.
  assert.equal(targetBuffers.length, 4);
  for (const buffer of targetBuffers) assert.ok(buffer.every((byte) => byte === 0));
});

test("the encryption block: exact lengths, known scheme, no extra fields; it carries no secret", () => {
  const target = generateAgentMigrationTargetKeyPair();
  const sealer = createAgentMigrationBundleSealer({ identity: identity(), recipientPublicKey: target.publicKey });
  const block = sealer.encryption;
  assert.deepEqual(parseAgentMigrationBundleEncryption(block), block);
  const bad: Array<[string, unknown]> = [
    ["run_salt", { ...block, runSalt: randomBytes(31).toString("base64url") }],
    ["run_salt", { ...block, runSalt: randomBytes(33).toString("base64url") }],
    ["recipient_public_key", { ...block, recipientPublicKey: randomBytes(33).toString("base64url") }],
    ["ephemeral_public_key", { ...block, ephemeralPublicKey: randomBytes(31).toString("base64url") }],
    ["wrapped_key", { ...block, wrappedKey: randomBytes(47).toString("base64url") }],
    ["wrap_nonce", { ...block, wrapNonce: randomBytes(16).toString("base64url") }],
    ["scheme", { ...block, scheme: "agent-migration-aead/v2" }],
    ["aead", { ...block, aead: "chacha20-poly1305" }],
    ["plaintext_chunk_bytes", { ...block, plaintextChunkBytes: 1024 }],
    ["field", { ...block, dataKey: "x" }],
    ["shape", null],
  ];
  for (const [reason, value] of bad) {
    assert.throws(() => parseAgentMigrationBundleEncryption(value), new RegExp(`MIGRATION_CONTROL_ENCRYPTION_INVALID:${reason}$`));
  }
  assert.deepEqual(Object.keys(block).sort(), [
    "aead", "ephemeralPublicKey", "plaintextChunkBytes", "recipientPublicKey", "runSalt", "scheme", "wrapNonce", "wrappedKey",
  ]);
});

test("the target key pair survives its JWK file form; a mismatched public half is refused", () => {
  const pair = generateAgentMigrationTargetKeyPair();
  const jwk = exportAgentMigrationTargetPrivateKey(pair.privateKey);
  const back = importAgentMigrationTargetPrivateKey(jwk);
  assert.equal(back?.publicKey, pair.publicKey);
  assert.equal(importAgentMigrationTargetPrivateKey({ ...jwk, x: generateAgentMigrationTargetKeyPair().publicKey }), null);
  assert.equal(importAgentMigrationTargetPrivateKey({ ...jwk, d: "AAAA" }), null);
  assert.equal(importAgentMigrationTargetPrivateKey(null), null);
});
