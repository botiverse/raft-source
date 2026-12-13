/**
 * Client-side encryption of an agent migration bundle (#wg-agent-migration:#35,
 * design v3). Node-only, like ./agentMigrationBundleReader, which re-exports
 * it: import it from `@botiverse/raft-shared/src/agentMigrationBundleReader`.
 *
 * - The target makes an X25519 key pair per transport generation and hands the
 *   Server only the public key.
 * - The source makes a random 32-byte data key DK and a 32-byte `runSalt` per
 *   transfer run, wraps DK to the target's public key (X25519, HKDF-SHA256,
 *   AES-256-GCM) and derives the chunk key
 *   `CK = HKDF(DK, salt = runSalt, info = "raft/agent-migration/chunk-key/v1" || identityHash)`.
 * - Every chunk is AES-256-GCM under CK. The nonce is the chunk index; the AAD
 *   binds the migration identity, the index and whether the chunk is the last
 *   one, so chunks cannot be reordered, swapped across migrations or
 *   generations, or cut off.
 *
 * Only node:crypto. Key material lives in KeyObjects; every raw Buffer that
 * held a secret (DK, its export for wrapping, the X25519 shared secret, the
 * HKDF outputs, the unwrapped DK) is zeroed once used. Errors carry codes and
 * at most a chunk index, never bytes.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  createSecretKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES,
  type AgentMigrationBundleEncryption,
  type AgentMigrationControlManifest,
} from "./agentMigrationResumable";

export const AGENT_MIGRATION_CHUNK_KEY_INFO = "raft/agent-migration/chunk-key/v1";
export const AGENT_MIGRATION_KEY_WRAP_INFO = "raft/agent-migration/key-wrap/v1";
export const AGENT_MIGRATION_CHUNK_AAD_LABEL = "raft/agent-migration/chunk/v1";

const KEY_BYTES = 32;
const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const X25519_PUBLIC_KEY_BYTES = 32;
const WRAPPED_KEY_BYTES = KEY_BYTES + AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The source could not wrap the data key to the target's public key (bad key, low-order point). */
export class AgentMigrationBundleKeyWrapError extends Error {
  readonly code = "MIGRATION_BUNDLE_KEY_WRAP_FAILED";

  constructor() {
    super("MIGRATION_BUNDLE_KEY_WRAP_FAILED");
    this.name = "AgentMigrationBundleKeyWrapError";
  }
}

/** A chunk (or, without an index, the wrapped key) failed authentication or could not be opened. */
export class AgentMigrationBundleDecryptError extends Error {
  readonly code = "MIGRATION_BUNDLE_DECRYPT_FAILED";

  constructor(readonly chunkIndex: number | null = null) {
    super(chunkIndex === null ? "MIGRATION_BUNDLE_DECRYPT_FAILED" : `MIGRATION_BUNDLE_DECRYPT_FAILED:${chunkIndex}`);
    this.name = "AgentMigrationBundleDecryptError";
  }
}

/** The last chunk was not sealed as the last one: the bundle was cut short. */
export class AgentMigrationBundleTruncatedError extends Error {
  readonly code = "MIGRATION_BUNDLE_TRUNCATED";

  constructor(readonly chunkIndex: number) {
    super(`MIGRATION_BUNDLE_TRUNCATED:${chunkIndex}`);
    this.name = "AgentMigrationBundleTruncatedError";
  }
}

/** The manifest's `encryption` block is malformed (lengths, scheme, unknown fields). */
export class AgentMigrationBundleEncryptionInvalidError extends Error {
  readonly code = "MIGRATION_CONTROL_MANIFEST_INVALID";

  constructor(readonly reason: string) {
    super(`MIGRATION_CONTROL_ENCRYPTION_INVALID:${reason}`);
    this.name = "AgentMigrationBundleEncryptionInvalidError";
  }
}

export type AgentMigrationBundleIdentity = AgentMigrationControlManifest["identity"];

/**
 * Tests only: receives every raw Buffer that held secret bytes, after the code
 * is done with it, so a test can check it was zeroed.
 */
export type AgentMigrationSecretBufferProbe = (buffer: Buffer) => void;

/** sha256(canonicalJson(identity)) over the six identity fields, 32 bytes. */
export function agentMigrationIdentityHash(identity: AgentMigrationBundleIdentity): Buffer {
  const fields = {
    agentId: identity.agentId,
    leaseId: identity.leaseId,
    migrationGeneration: identity.migrationGeneration,
    migrationId: identity.migrationId,
    sourceMachineId: identity.sourceMachineId,
    targetMachineId: identity.targetMachineId,
  };
  return createHash("sha256").update(JSON.stringify(fields), "utf8").digest();
}

/** Strict base64url (no padding, canonical) of exactly `bytes` bytes, else null. */
function decodeFixedBase64url(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength !== bytes || decoded.toString("base64url") !== value) return null;
  return decoded;
}

const ENCRYPTION_FIELDS = new Set([
  "scheme",
  "aead",
  "plaintextChunkBytes",
  "runSalt",
  "recipientPublicKey",
  "ephemeralPublicKey",
  "wrapNonce",
  "wrappedKey",
]);

/**
 * Checks a manifest `encryption` block: known scheme and AEAD, the fixed
 * plaintext chunk size, `runSalt` and both public keys exactly 32 bytes, the
 * wrap nonce 12 and the wrapped key 48, and no other fields. Shared by every
 * validator of the manifest (daemon now, Server with the column, #35 part 2).
 */
export function parseAgentMigrationBundleEncryption(value: unknown): AgentMigrationBundleEncryption {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentMigrationBundleEncryptionInvalidError("shape");
  }
  const block = value as Record<string, unknown>;
  for (const key of Object.keys(block)) {
    if (!ENCRYPTION_FIELDS.has(key)) throw new AgentMigrationBundleEncryptionInvalidError("field");
  }
  if (block.scheme !== AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME) throw new AgentMigrationBundleEncryptionInvalidError("scheme");
  if (block.aead !== "aes-256-gcm") throw new AgentMigrationBundleEncryptionInvalidError("aead");
  if (block.plaintextChunkBytes !== AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES) {
    throw new AgentMigrationBundleEncryptionInvalidError("plaintext_chunk_bytes");
  }
  if (!decodeFixedBase64url(block.runSalt, SALT_BYTES)) throw new AgentMigrationBundleEncryptionInvalidError("run_salt");
  if (!decodeFixedBase64url(block.recipientPublicKey, X25519_PUBLIC_KEY_BYTES)) {
    throw new AgentMigrationBundleEncryptionInvalidError("recipient_public_key");
  }
  if (!decodeFixedBase64url(block.ephemeralPublicKey, X25519_PUBLIC_KEY_BYTES)) {
    throw new AgentMigrationBundleEncryptionInvalidError("ephemeral_public_key");
  }
  if (!decodeFixedBase64url(block.wrapNonce, NONCE_BYTES)) throw new AgentMigrationBundleEncryptionInvalidError("wrap_nonce");
  if (!decodeFixedBase64url(block.wrappedKey, WRAPPED_KEY_BYTES)) throw new AgentMigrationBundleEncryptionInvalidError("wrapped_key");
  return block as unknown as AgentMigrationBundleEncryption;
}

/**
 * An X25519 public key from its base64url form: exactly 32 bytes, and one
 * node:crypto imports as `x25519`. Null otherwise.
 */
export function importAgentMigrationX25519PublicKey(value: unknown): KeyObject | null {
  const raw = decodeFixedBase64url(value, X25519_PUBLIC_KEY_BYTES);
  if (!raw) return null;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") }, format: "jwk" });
    return key.asymmetricKeyType === "x25519" ? key : null;
  } catch {
    return null;
  }
}

function x25519PublicKeyText(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as { x?: string };
  if (typeof jwk.x !== "string") throw new Error("MIGRATION_BUNDLE_X25519_EXPORT_FAILED");
  return jwk.x;
}

/** Whether every byte is zero, without an early exit. */
export function isAllZeroBytes(buffer: Uint8Array): boolean {
  let any = 0;
  for (const byte of buffer) any |= byte;
  return any === 0;
}

/**
 * X25519(privateKey, publicKey), or null when it fails or comes out all zero
 * (a low-order or broken public key): no KEK is ever derived from that.
 */
export function agentMigrationX25519SharedSecret(privateKey: KeyObject, publicKey: KeyObject): Buffer | null {
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey });
  } catch {
    return null;
  }
  if (shared.byteLength !== KEY_BYTES || isAllZeroBytes(shared)) {
    shared.fill(0);
    return null;
  }
  return shared;
}

function hkdfKey(
  key: KeyObject | Buffer,
  salt: Buffer,
  info: Buffer,
  probe: AgentMigrationSecretBufferProbe | undefined,
): KeyObject {
  const raw = Buffer.from(hkdfSync("sha256", key, salt, info, KEY_BYTES));
  const secret = createSecretKey(raw);
  raw.fill(0);
  probe?.(raw);
  return secret;
}

function keyWrapKey(
  shared: Buffer,
  ephemeralPublicKey: string,
  recipientPublicKey: string,
  identityHash: Buffer,
  probe: AgentMigrationSecretBufferProbe | undefined,
): KeyObject {
  const salt = Buffer.concat([Buffer.from(ephemeralPublicKey, "base64url"), Buffer.from(recipientPublicKey, "base64url")]);
  const info = Buffer.concat([Buffer.from(AGENT_MIGRATION_KEY_WRAP_INFO, "utf8"), identityHash]);
  return hkdfKey(shared, salt, info, probe);
}

/**
 * CK = HKDF-SHA256(DK, salt = runSalt, info = "raft/agent-migration/chunk-key/v1" || identityHash).
 * Different `runSalt` or identity, different CK, even under the same DK.
 */
export function deriveAgentMigrationChunkKey(
  dataKey: KeyObject,
  runSalt: Buffer,
  identityHash: Buffer,
  probe?: AgentMigrationSecretBufferProbe,
): KeyObject {
  if (runSalt.byteLength !== SALT_BYTES || identityHash.byteLength !== 32) throw new Error("MIGRATION_BUNDLE_CHUNK_KEY_INPUT_INVALID");
  return hkdfKey(dataKey, runSalt, Buffer.concat([Buffer.from(AGENT_MIGRATION_CHUNK_KEY_INFO, "utf8"), identityHash]), probe);
}

/** 4 zero bytes and the chunk index as a big-endian u64. */
export function agentMigrationChunkNonce(index: number): Buffer {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("MIGRATION_BUNDLE_CHUNK_INDEX_INVALID");
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce.writeBigUInt64BE(BigInt(index), 4);
  return nonce;
}

/** "raft/agent-migration/chunk/v1" || identityHash || u32 index || u8 final. */
export function agentMigrationChunkAad(identityHash: Buffer, index: number, final: boolean): Buffer {
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff) throw new Error("MIGRATION_BUNDLE_CHUNK_INDEX_INVALID");
  const tail = Buffer.alloc(5);
  tail.writeUInt32BE(index, 0);
  tail.writeUInt8(final ? 1 : 0, 4);
  return Buffer.concat([Buffer.from(AGENT_MIGRATION_CHUNK_AAD_LABEL, "utf8"), identityHash, tail]);
}

/** One chunk sealed under CK: ciphertext || 16-byte tag. */
export function sealAgentMigrationChunk(
  chunkKey: KeyObject,
  identityHash: Buffer,
  index: number,
  plaintext: Buffer,
  final: boolean,
): Buffer {
  const cipher = createCipheriv("aes-256-gcm", chunkKey, agentMigrationChunkNonce(index), { authTagLength: AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES });
  cipher.setAAD(agentMigrationChunkAad(identityHash, index, final));
  const head = cipher.update(plaintext);
  const tail = cipher.final();
  return Buffer.concat([head, tail, cipher.getAuthTag()]);
}

/**
 * One chunk opened under CK, or null when it does not authenticate. Nothing
 * of the plaintext is returned before the tag has been checked.
 */
export function openAgentMigrationChunk(
  chunkKey: KeyObject,
  identityHash: Buffer,
  index: number,
  sealed: Buffer,
  final: boolean,
): Buffer | null {
  if (sealed.byteLength < AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES) return null;
  const tagOffset = sealed.byteLength - AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES;
  try {
    const decipher = createDecipheriv("aes-256-gcm", chunkKey, agentMigrationChunkNonce(index), { authTagLength: AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES });
    decipher.setAAD(agentMigrationChunkAad(identityHash, index, final));
    decipher.setAuthTag(sealed.subarray(tagOffset));
    const head = decipher.update(sealed.subarray(0, tagOffset));
    let tail: Buffer;
    try {
      tail = decipher.final();
    } catch {
      head.fill(0);
      return null;
    }
    return tail.byteLength === 0 ? head : Buffer.concat([head, tail]);
  } catch {
    return null;
  }
}

/** The target's key pair for one transport generation. */
export interface AgentMigrationTargetKeyPair {
  /** base64url, 32 bytes: what the target posts to the Server. */
  publicKey: string;
  privateKey: KeyObject;
}

export function generateAgentMigrationTargetKeyPair(): AgentMigrationTargetKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: x25519PublicKeyText(publicKey), privateKey };
}

/** The private key as a JWK (`d` is secret), for the target's 0600 key file. */
export function exportAgentMigrationTargetPrivateKey(privateKey: KeyObject): { kty: "OKP"; crv: "X25519"; x: string; d: string } {
  const jwk = privateKey.export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string; d?: string };
  if (jwk.kty !== "OKP" || jwk.crv !== "X25519" || typeof jwk.x !== "string" || typeof jwk.d !== "string") {
    throw new Error("MIGRATION_TARGET_KEY_EXPORT_FAILED");
  }
  return { kty: "OKP", crv: "X25519", x: jwk.x, d: jwk.d };
}

/** The key pair back from the key file's JWK, or null if it is not a whole X25519 private key. */
export function importAgentMigrationTargetPrivateKey(jwk: unknown): AgentMigrationTargetKeyPair | null {
  if (!jwk || typeof jwk !== "object") return null;
  const value = jwk as Record<string, unknown>;
  if (value.kty !== "OKP" || value.crv !== "X25519" || typeof value.x !== "string" || typeof value.d !== "string") return null;
  try {
    const privateKey = createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: value.x, d: value.d }, format: "jwk" });
    if (privateKey.asymmetricKeyType !== "x25519") return null;
    const publicKey = x25519PublicKeyText(createPublicKey(privateKey));
    if (publicKey !== value.x) return null;
    return { publicKey, privateKey };
  } catch {
    return null;
  }
}

/** What a source run uses to seal its chunks; one per run, never stored. */
export interface AgentMigrationBundleSealer {
  /** The manifest's `encryption` block: public values and the wrapped key only. */
  readonly encryption: AgentMigrationBundleEncryption;
  readonly plaintextChunkBytes: number;
  /** The manifest's `bundle.chunkSizeBytes`: the ciphertext bound per chunk. */
  readonly chunkSizeBytes: number;
  sealChunk(index: number, plaintext: Buffer, final: boolean): Buffer;
  /** Drops the key objects; sealing afterwards throws. */
  dispose(): void;
}

/**
 * A source run's key material: checks the target's public key (32 bytes, an
 * X25519 key), makes a fresh DK, runSalt and ephemeral key pair, wraps DK to
 * the target, and derives CK. Throws AgentMigrationBundleKeyWrapError for a
 * bad public key or an all-zero shared secret, before any KEK is derived.
 */
export function createAgentMigrationBundleSealer(input: {
  identity: AgentMigrationBundleIdentity;
  recipientPublicKey: string;
  /** Tests only. */
  probe?: AgentMigrationSecretBufferProbe;
}): AgentMigrationBundleSealer {
  const recipient = importAgentMigrationX25519PublicKey(input.recipientPublicKey);
  if (!recipient) throw new AgentMigrationBundleKeyWrapError();
  const identityHash = agentMigrationIdentityHash(input.identity);
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublicKey = x25519PublicKeyText(ephemeral.publicKey);
  const shared = agentMigrationX25519SharedSecret(ephemeral.privateKey, recipient);
  if (!shared) throw new AgentMigrationBundleKeyWrapError();
  const kek = keyWrapKey(shared, ephemeralPublicKey, input.recipientPublicKey, identityHash, input.probe);
  shared.fill(0);
  input.probe?.(shared);

  const rawDataKey = randomBytes(KEY_BYTES);
  let dataKey: KeyObject | null = createSecretKey(rawDataKey);
  rawDataKey.fill(0);
  input.probe?.(rawDataKey);
  const runSalt = randomBytes(SALT_BYTES);
  const wrapNonce = randomBytes(NONCE_BYTES);
  const exported = dataKey.export();
  let wrapped: Buffer;
  try {
    const cipher = createCipheriv("aes-256-gcm", kek, wrapNonce, { authTagLength: AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES });
    cipher.setAAD(identityHash);
    wrapped = Buffer.concat([cipher.update(exported), cipher.final(), cipher.getAuthTag()]);
  } finally {
    exported.fill(0);
    input.probe?.(exported);
  }
  let chunkKey: KeyObject | null = deriveAgentMigrationChunkKey(dataKey, runSalt, identityHash, input.probe);
  // DK is only for deriving CK; nothing needs it after this.
  dataKey = null;
  const encryption: AgentMigrationBundleEncryption = {
    scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
    aead: "aes-256-gcm",
    plaintextChunkBytes: AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES,
    runSalt: runSalt.toString("base64url"),
    recipientPublicKey: input.recipientPublicKey,
    ephemeralPublicKey,
    wrapNonce: wrapNonce.toString("base64url"),
    wrappedKey: wrapped.toString("base64url"),
  };
  return {
    encryption,
    plaintextChunkBytes: AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES,
    chunkSizeBytes: AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
    sealChunk(index, plaintext, final) {
      if (!chunkKey) throw new Error("MIGRATION_BUNDLE_SEALER_DISPOSED");
      if (plaintext.byteLength > AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES) throw new Error("MIGRATION_BUNDLE_CHUNK_TOO_LARGE");
      return sealAgentMigrationChunk(chunkKey, identityHash, index, plaintext, final);
    },
    dispose() {
      chunkKey = null;
      dataKey = null;
    },
  };
}

/** What a target uses to open one encrypted bundle. */
export interface AgentMigrationBundleOpener {
  readonly identityHash: Buffer;
  openChunk(index: number, sealed: Buffer, final: boolean): Buffer | null;
}

/**
 * Unwraps an encrypted manifest's data key with the target's key pair and
 * derives CK. Checks the manifest names this target's public key and that the
 * ephemeral key is a 32-byte X25519 key whose shared secret is not all zero;
 * any failure is MIGRATION_BUNDLE_DECRYPT_FAILED (no chunk index).
 */
export function openAgentMigrationBundleEncryption(input: {
  control: AgentMigrationControlManifest;
  keyPair: AgentMigrationTargetKeyPair;
  /** Tests only. */
  probe?: AgentMigrationSecretBufferProbe;
}): AgentMigrationBundleOpener {
  const encryption = parseAgentMigrationBundleEncryption(input.control.encryption);
  if (encryption.recipientPublicKey !== input.keyPair.publicKey) throw new AgentMigrationBundleDecryptError();
  const ephemeral = importAgentMigrationX25519PublicKey(encryption.ephemeralPublicKey);
  if (!ephemeral) throw new AgentMigrationBundleDecryptError();
  const identityHash = agentMigrationIdentityHash(input.control.identity);
  const shared = agentMigrationX25519SharedSecret(input.keyPair.privateKey, ephemeral);
  if (!shared) throw new AgentMigrationBundleDecryptError();
  const kek = keyWrapKey(shared, encryption.ephemeralPublicKey, encryption.recipientPublicKey, identityHash, input.probe);
  shared.fill(0);
  input.probe?.(shared);

  const wrapped = Buffer.from(encryption.wrappedKey, "base64url");
  let rawDataKey: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(encryption.wrapNonce, "base64url"), { authTagLength: AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES });
    decipher.setAAD(identityHash);
    decipher.setAuthTag(wrapped.subarray(KEY_BYTES));
    const head = decipher.update(wrapped.subarray(0, KEY_BYTES));
    try {
      const tail = decipher.final();
      rawDataKey = tail.byteLength === 0 ? head : Buffer.concat([head, tail]);
    } catch (error) {
      head.fill(0);
      throw error;
    }
  } catch {
    throw new AgentMigrationBundleDecryptError();
  }
  const dataKey = createSecretKey(rawDataKey);
  rawDataKey.fill(0);
  input.probe?.(rawDataKey);
  const chunkKey = deriveAgentMigrationChunkKey(dataKey, Buffer.from(encryption.runSalt, "base64url"), identityHash, input.probe);
  return {
    identityHash,
    openChunk: (index, sealed, final) => openAgentMigrationChunk(chunkKey, identityHash, index, sealed, final),
  };
}
