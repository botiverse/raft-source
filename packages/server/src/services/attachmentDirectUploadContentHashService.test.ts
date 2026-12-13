import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { eq } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { attachmentObjects, attachments, attachmentUploadSessions, users } from "../db/schema";
import type { StorageBackend } from "./storageService";
import { resetStorageForTests } from "./storageService";
import { createChannel } from "./channelService";
import { createServer } from "./serverService";
import { DurableAttachmentUploadSessionService } from "./attachmentUploadSessionService";
import {
  DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS,
  claimNextDirectUploadContentHashForTests,
  processDirectUploadContentHash,
  processNextDirectUploadContentHash,
} from "./attachmentDirectUploadContentHashService";

// #wg-agent-migration:#32: an agent's direct upload gets its sha256 from a
// worker that reads the stored object back after completion.

afterEach(async () => {
  resetStorageForTests();
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Direct-upload bucket holding real bytes, so the worker reads what the client PUT. */
class ByteStorage implements StorageBackend {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();
  failGets = 0;
  /** Replaces the next read's body (a reset, short or stalled connection). */
  nextBody: (() => Readable) | null = null;
  readonly gets: string[] = [];
  async put(): Promise<void> {}
  async get(key: string): Promise<Readable> {
    this.gets.push(key);
    if (this.failGets > 0) {
      this.failGets -= 1;
      throw new Error("storage unavailable");
    }
    if (this.nextBody) {
      const body = this.nextBody();
      this.nextBody = null;
      return body;
    }
    const object = this.objects.get(key);
    if (!object) throw new Error("missing");
    // Several chunks, as a real body arrives.
    const half = Math.floor(object.bytes.length / 2);
    return Readable.from([object.bytes.subarray(0, half), object.bytes.subarray(half)]);
  }
  async delete(key: string): Promise<void> { this.objects.delete(key); }
  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { sizeBytes: object.bytes.length, contentType: object.contentType, etag: "etag" } : null;
  }
  async getPresignedPutUrl(key: string): Promise<string> { return `https://r2.example.test/${key}`; }
}

async function fixture() {
  const [owner] = await getDb().insert(users).values({
    email: `hash-${randomUUID()}@slock.test`,
    name: `hash-${randomUUID().slice(0, 8)}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Hashes", `hashes-${randomUUID()}`, owner.id);
  const channel = await createChannel(server.id, `hashes-${randomUUID()}`);
  const agentContext = { serverId: server.id as ServerId, agentId: randomUUID() };
  const userContext = { serverId: server.id as ServerId, userId: owner.id };
  const storage = new ByteStorage();
  const kicks: number[] = [];
  let now = new Date("2026-11-30T00:00:00Z");
  const clock = () => now;
  const service = new DurableAttachmentUploadSessionService(storage, clock, {}, {
    onContentHashPending: () => kicks.push(1),
  });
  const upload = async (
    bytes: Buffer,
    context: typeof agentContext | typeof userContext = agentContext,
  ) => {
    const created = await service.create(context, {
      channelId: channel.id,
      filename: "build.log",
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      clientRequestId: randomUUID(),
    });
    assert.equal(created.status, 201);
    const { uploadId, attachmentId } = created.body as { uploadId: string; attachmentId: string };
    const [session] = await getDb().select().from(attachmentUploadSessions).where(eq(attachmentUploadSessions.id, uploadId));
    storage.objects.set(session.storageKey, { bytes, contentType: "text/plain" });
    const completed = await service.complete(context, uploadId);
    assert.equal(completed.status, 200);
    return { uploadId, attachmentId };
  };
  const session = async (uploadId: string) =>
    (await getDb().select().from(attachmentUploadSessions).where(eq(attachmentUploadSessions.id, uploadId)))[0]!;
  const object = async (attachmentId: string) => {
    const [projection] = await getDb().select().from(attachments).where(eq(attachments.id, attachmentId));
    const [row] = await getDb().select().from(attachmentObjects).where(eq(attachmentObjects.id, projection!.objectId!));
    return row!;
  };
  return {
    userContext, storage, kicks, upload, session, object, clock,
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
  };
}

const bytesOf = (size: number) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31) % 251));

test("an agent's completed direct upload gets the sha256 of the stored bytes on its object", async () => {
  const { storage, kicks, upload, session, object, clock } = await fixture();
  const bytes = bytesOf(4096);
  const { uploadId, attachmentId } = await upload(bytes);

  assert.equal((await session(uploadId)).contentHashState, "pending");
  assert.equal((await object(attachmentId)).contentHash, null, "unknown until the worker has read it");
  assert.equal(kicks.length, 1, "completion wakes the worker without waiting for it");

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "done");
  const after = await session(uploadId);
  assert.equal(after.contentHashState, "done");
  assert.equal(after.contentHashLeaseExpiresAt, null);
  assert.equal((await object(attachmentId)).contentHash, sha256(bytes));

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "idle");
  assert.equal(storage.gets.length, 1);
});

test("a person's direct upload is skipped at completion and never read", async () => {
  const { storage, kicks, upload, session, object, userContext, clock } = await fixture();
  const { uploadId, attachmentId } = await upload(bytesOf(100), userContext);
  assert.equal((await session(uploadId)).contentHashState, "skipped");
  assert.equal(kicks.length, 0);
  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "idle");
  assert.equal(storage.gets.length, 0);
  assert.equal((await object(attachmentId)).contentHash, null);
});

test("a body whose length differs from the verified size stores no hash", async () => {
  const { storage, upload, session, object, clock } = await fixture();
  const bytes = bytesOf(1000);
  const { uploadId, attachmentId } = await upload(bytes);
  // A cut-short body, or not the object completion verified with HeadObject.
  storage.nextBody = () => Readable.from([bytes.subarray(0, 999)]);

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "failed");
  assert.equal((await session(uploadId)).contentHashState, "failed");
  assert.equal((await object(attachmentId)).contentHash, null);
});

test("a failing read is retried after a delay and given up after the last attempt, leaving the hash null", async () => {
  const { storage, upload, session, object, clock, advance } = await fixture();
  const { uploadId, attachmentId } = await upload(bytesOf(64));
  storage.failGets = DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS;

  for (let attempt = 1; attempt < DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS; attempt += 1) {
    assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "retry");
    assert.equal((await session(uploadId)).contentHashAttempts, attempt);
    assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "idle", "waits out the retry delay");
    advance(61_000);
  }
  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "failed");
  assert.equal((await session(uploadId)).contentHashState, "failed");
  assert.equal((await object(attachmentId)).contentHash, null);
});

test("a stalled read is abandoned at the timeout and retried", async () => {
  const { storage, upload, session, object, clock, advance } = await fixture();
  const bytes = bytesOf(256);
  const { uploadId, attachmentId } = await upload(bytes);
  storage.nextBody = () => new PassThrough();

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock, readTimeoutMs: 20 }), "retry");
  assert.equal((await session(uploadId)).contentHashState, "pending");
  advance(61_000);
  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "done");
  assert.equal((await object(attachmentId)).contentHash, sha256(bytes));
});

test("a worker that died mid-way is resumed once its lease expires, and its late write is dropped", async () => {
  const { storage, upload, session, object, clock, advance } = await fixture();
  const bytes = bytesOf(512);
  const { uploadId, attachmentId } = await upload(bytes);

  const stale = await claimNextDirectUploadContentHashForTests(clock());
  assert.ok(stale);
  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "idle", "the lease is held");
  advance(11 * 60 * 1000);
  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "done");
  assert.equal((await session(uploadId)).contentHashAttempts, 2);

  assert.equal(await processDirectUploadContentHash({ storage, now: clock }, stale), "lost_lease");
  assert.equal((await session(uploadId)).contentHashState, "done");
  assert.equal((await object(attachmentId)).contentHash, sha256(bytes));
});

test("an object deleted before it was read is skipped", async () => {
  const { storage, upload, session, object, clock } = await fixture();
  const { uploadId, attachmentId } = await upload(bytesOf(32));
  const row = await object(attachmentId);
  await getDb().update(attachmentObjects)
    .set({ lifecycleState: "gc_pending", gcToken: randomUUID(), gcStartedAt: clock() })
    .where(eq(attachmentObjects.id, row.id));

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "skipped");
  assert.equal((await session(uploadId)).contentHashState, "skipped");
  assert.equal(storage.gets.length, 0);
  assert.equal((await object(attachmentId)).contentHash, null);
});

test("an upload completed before this worker existed keeps a null hash and is never read", async () => {
  const { storage, upload, session, object, clock } = await fixture();
  const { uploadId, attachmentId } = await upload(bytesOf(32));
  // What an older replica (or the migration's existing rows) leaves: no state.
  await getDb().update(attachmentUploadSessions)
    .set({ contentHashState: null })
    .where(eq(attachmentUploadSessions.id, uploadId));

  assert.equal(await processNextDirectUploadContentHash({ storage, now: clock }), "idle");
  assert.equal((await session(uploadId)).contentHashState, null);
  assert.equal(storage.gets.length, 0);
  assert.equal((await object(attachmentId)).contentHash, null);
});
