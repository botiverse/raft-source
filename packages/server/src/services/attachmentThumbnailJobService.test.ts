import { dbTestEveryCase as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { getDb } from "../db/index";
import {
  attachmentObjectArtifacts,
  attachmentObjects,
  attachmentStorageArtifacts,
  attachmentThumbnailJobs,
  attachmentTransferArtifacts,
  attachments,
  messages,
  users,
} from "../db/schema";
import { attachmentThumbnailRetriesTotal } from "../metrics";
import { canGenerateImagePreview, isSvgAttachmentMimeType } from "../routes/attachments";
import { createChannel } from "./channelService";
import { createServer } from "./serverService";
import { linkAttachmentsToMessageWithExecutor } from "./attachmentLinkingService";
import { uploadAttachmentBuffers, type AttachmentPreviewWriter } from "./attachmentUploadWriterService";
import { cleanupAttachmentTransferArtifacts } from "./attachmentTransferIntentService";
import { __setChannelWriterFenceTransactionTestAdapterForTests } from "./channelConversionFenceService";
import {
  AttachmentImageDecodeFailed,
  AttachmentImageDecodeUnavailable,
  nativeImageDecodeConfigFromEnv,
  renderAttachmentThumbnail,
  setNativeImageDecodeConfigForTests,
} from "./attachmentImageDecode/nativeThumbnail";
import {
  __setPublicContentStorageForTests,
  buildAttachmentThumbnailKey,
  buildPrivateAttachmentThumbnailKey,
  resetStorageForTests,
  type StorageBackend,
} from "./storageService";
import {
  ATTACHMENT_THUMBNAIL_FAILED_JOB_RETENTION_MS,
  ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS,
  cleanupSettledAttachmentThumbnailJobs,
  multipartThumbnailSource,
  setAttachmentThumbnailRetryForTests,
} from "./attachmentThumbnailJobService";
import {
  ATTACHMENT_THUMBNAIL_LEASE_MS,
  ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS,
  ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS,
  ATTACHMENT_THUMBNAIL_RETRY_DELAY_MAX_MS,
  ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES,
  processAttachmentThumbnail,
  processNextAttachmentThumbnail,
  startAttachmentThumbnailWorker,
  type AttachmentThumbnailClaim,
  type AttachmentThumbnailDeps,
  type AttachmentThumbnailSource,
  type AttachmentThumbnailSourceName,
} from "./attachmentThumbnailWorkerService";

// #raft-architecture:#75 step 3: a multipart thumbnail the inline attempt lost
// to a busy or unrunnable decoder is made later by the thumbnail worker.

afterEach(() => {
  setAttachmentThumbnailRetryForTests(null);
  __setChannelWriterFenceTransactionTestAdapterForTests(null);
  setNativeImageDecodeConfigForTests(null);
  resetStorageForTests();
  vi.unstubAllEnvs();
});

/** One bucket for originals and private previews, holding real bytes so the worker reads what the upload wrote. */
class ByteStorage implements StorageBackend {
  readonly objects = new Map<string, Buffer>();
  readonly deletes: string[] = [];
  async put(key: string, bytes: Buffer): Promise<void> { this.objects.set(key, bytes); }
  async get(key: string): Promise<Readable> {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error("missing");
    return Readable.from([bytes]);
  }
  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.objects.delete(key);
  }
}

type Inline = "busy" | "broken" | "unrunnable" | "decoded";

/** The multipart routes' preview writer, with the inline decode replaced by its outcome. */
function inlinePreview(inline: Inline): AttachmentPreviewWriter {
  const fail = async (): Promise<Buffer> => {
    if (inline === "decoded") return Buffer.from("webp");
    if (inline === "busy") throw new AttachmentImageDecodeUnavailable("queue_timeout", "decode queue wait timed out");
    if (inline === "unrunnable") throw new AttachmentImageDecodeUnavailable("spawn_error", "prlimit: not found");
    throw new AttachmentImageDecodeFailed("decode_error", "vips: not a PNG");
  };
  return {
    canGenerate: canGenerateImagePreview,
    generateThumbnail: fail,
    isSvg: isSvgAttachmentMimeType,
    generateSvgRasterPreview: fail,
  };
}

async function png(): Promise<Buffer> {
  return sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 140, b: 200 } } }).png().toBuffer();
}

async function fixture() {
  const [owner] = await getDb().insert(users).values({
    email: `thumb-job-${randomUUID()}@slock.test`,
    name: `thumb-job-${randomUUID().slice(0, 8)}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const server = await createServer("Thumb jobs", `thumb-jobs-${randomUUID()}`, owner.id);
  const channel = await createChannel(server.id, `thumb-jobs-${randomUUID()}`);
  const storage = new ByteStorage();
  const cdn = new ByteStorage();
  let now = new Date("2026-12-10T00:00:00Z");
  const clock = () => now;
  const notified: string[][] = [];
  const deps: AttachmentThumbnailDeps = {
    storage,
    cdnStorage: cdn,
    now: clock,
    notifyMessagesUpdated: async (ids) => { notified.push([...ids]); },
  };
  const upload = async (inline: Inline, files?: Array<{ bytes: Buffer; filename: string; mimeType: string }>) => uploadAttachmentBuffers({
    serverId: server.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    files: (files ?? [{ bytes: await png(), filename: "shot.png", mimeType: "image/png" }])
      .map((file) => ({ buffer: file.bytes, filename: file.filename, mimeType: file.mimeType })),
    storage,
    cdnStorage: cdn,
    preview: inlinePreview(inline),
    now: clock(),
  });
  const job = async (objectId: string) =>
    (await getDb().select().from(attachmentThumbnailJobs).where(eq(attachmentThumbnailJobs.objectId, objectId)))[0];
  const object = async (objectId: string) =>
    (await getDb().select().from(attachmentObjects).where(eq(attachmentObjects.id, objectId)))[0]!;
  const runNext = (extra: Partial<AttachmentThumbnailDeps> = {}) =>
    processNextAttachmentThumbnail({ ...deps, ...extra }, [multipartThumbnailSource]);
  const sendInMessage = async (attachmentId: string) => {
    const [message] = await getDb().insert(messages).values({
      channelId: channel.id,
      senderType: "user",
      senderId: owner.id,
      content: "look",
    }).returning();
    await getDb().transaction((tx) => linkAttachmentsToMessageWithExecutor(tx, [attachmentId], message!.id, owner.id, "new", clock()));
    return message!.id;
  };
  return {
    owner, server, channel, storage, cdn, clock, notified, upload, job, object, runNext, sendInMessage,
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
  };
}

async function retriesCount(outcome: string): Promise<number> {
  const metric = await attachmentThumbnailRetriesTotal.get();
  return metric.values.find((value) => value.labels.source === "multipart" && value.labels.outcome === outcome)?.value ?? 0;
}

test("a busy inline decode records a job with the attachment; the worker makes, publishes and broadcasts the thumbnail", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { cdn, upload, job, object, runNext, sendInMessage, notified, server } = await fixture();
  const [row] = await upload("busy");
  assert.equal(row!.thumbnailKey, null, "the upload itself has no thumbnail");
  const pending = await job(row!.objectId!);
  assert.equal(pending?.state, "pending");
  assert.equal(pending?.attachmentId, row!.id);
  assert.equal(pending?.attempts, 0);
  const messageId = await sendInMessage(row!.id);

  const doneBefore = await retriesCount("done");
  assert.equal(await runNext(), "done");
  const after = await object(row!.objectId!);
  const thumbnailKey = buildAttachmentThumbnailKey(server.id, row!.id, "legacy");
  assert.equal(after.thumbnailKey, thumbnailKey);
  const written = cdn.objects.get(thumbnailKey);
  assert.ok(written, "the thumbnail is in the preview bucket");
  assert.equal((await sharp(written).metadata()).format, "webp");
  const [owned] = await getDb().select({ key: attachmentStorageArtifacts.storageKey, availability: attachmentStorageArtifacts.availabilityState })
    .from(attachmentObjectArtifacts)
    .innerJoin(attachmentStorageArtifacts, eq(attachmentStorageArtifacts.id, attachmentObjectArtifacts.artifactId))
    .where(and(eq(attachmentObjectArtifacts.objectId, row!.objectId!), eq(attachmentObjectArtifacts.role, "thumbnail")));
  assert.deepEqual(owned, { key: thumbnailKey, availability: "verified" }, "owned by the object: deleting the attachment deletes it");
  assert.deepEqual(notified, [[messageId]]);
  assert.equal((await job(row!.objectId!))?.state, "done");
  assert.equal(await retriesCount("done"), doneBefore + 1);

  assert.equal(await runNext(), "idle");
});

test("a decoder that could not start inline is retried too", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job } = await fixture();
  const [row] = await upload("unrunnable");
  assert.equal((await job(row!.objectId!))?.state, "pending");
});

test("a decoded inline thumbnail whose write failed records a job", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, cdn } = await fixture();
  cdn.put = async () => { throw new Error("preview bucket unavailable"); };
  const [row] = await upload("decoded");
  assert.equal(row!.thumbnailKey, null, "nothing was written");
  assert.equal((await job(row!.objectId!))?.state, "pending");
});

test("bytes the decoder refused record no job", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, runNext } = await fixture();
  const [row] = await upload("broken");
  assert.equal(row!.thumbnailKey, null);
  assert.equal(await job(row!.objectId!), undefined);
  assert.equal(await runNext(), "idle");
});

test("with the flag off a busy inline decode records no job", async () => {
  setAttachmentThumbnailRetryForTests(false);
  const { upload, job } = await fixture();
  const [row] = await upload("busy");
  assert.equal(await job(row!.objectId!), undefined);
});

test("the flag is read from SLOCK_ATTACHMENT_THUMBNAIL_RETRY on first use", async () => {
  vi.stubEnv("SLOCK_ATTACHMENT_THUMBNAIL_RETRY", "1");
  setAttachmentThumbnailRetryForTests(null);
  const { upload, job } = await fixture();
  const [row] = await upload("busy");
  assert.equal((await job(row!.objectId!))?.state, "pending");
});

test("the job commits or rolls back with its attachment", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload } = await fixture();
  // Refuse the second file's projection once the first file's job is visible
  // in the transaction: the whole upload, that job included, rolls back.
  __setChannelWriterFenceTransactionTestAdapterForTests(async (tx) => {
    const jobs = await tx.select().from(attachmentThumbnailJobs);
    if (jobs.length > 0) throw new Error("channel is not writable");
  });
  const bytes = await png();
  await assert.rejects(upload("busy", [
    { bytes, filename: "one.png", mimeType: "image/png" },
    { bytes, filename: "two.png", mimeType: "image/png" },
  ]), /channel is not writable/);
  assert.equal((await getDb().select().from(attachmentThumbnailJobs)).length, 0);
  assert.equal((await getDb().select().from(attachments)).length, 0);
});

test("a second run of a done job is skipped and leaves the thumbnail as it was", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, object, runNext, cdn } = await fixture();
  const [row] = await upload("busy");
  assert.equal(await runNext(), "done");
  const thumbnailKey = (await object(row!.objectId!)).thumbnailKey!;
  const first = cdn.objects.get(thumbnailKey);
  // A duplicate (a replayed row): pending again, the object already has its thumbnail.
  await getDb().update(attachmentThumbnailJobs).set({ state: "pending", leaseExpiresAt: null })
    .where(eq(attachmentThumbnailJobs.objectId, row!.objectId!));
  assert.equal(await runNext(), "skipped");
  assert.equal((await job(row!.objectId!))?.state, "skipped");
  assert.equal((await object(row!.objectId!)).thumbnailKey, thumbnailKey);
  assert.equal(cdn.objects.get(thumbnailKey), first);
});

test("a run whose lease ran out while another published the same key does not delete that thumbnail", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, object, runNext, storage, cdn, clock, advance } = await fixture();
  const [row] = await upload("busy");
  const stale = await multipartThumbnailSource.claimNext(clock());
  assert.ok(stale);
  advance(ATTACHMENT_THUMBNAIL_LEASE_MS + 1_000);
  const outcome = await processAttachmentThumbnail({
    storage,
    cdnStorage: cdn,
    now: clock,
    // The stale run wrote its thumbnail; before it publishes, a second run
    // reclaims the row and publishes the same key.
    afterWrite: async () => { assert.equal(await runNext(), "done"); },
  }, stale);
  assert.equal(outcome, "lost_lease");
  const thumbnailKey = (await object(row!.objectId!)).thumbnailKey!;
  assert.ok(cdn.objects.has(thumbnailKey), "the published thumbnail is still there");
});

test("an attachment deleted before the worker runs gets no thumbnail and leaves no preview file", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, object, runNext, cdn, storage, clock } = await fixture();
  const [row] = await upload("busy");
  await getDb().update(attachmentObjects).set({ lifecycleState: "gc_pending", gcStartedAt: clock(), gcToken: randomUUID() })
    .where(eq(attachmentObjects.id, row!.objectId!));
  assert.equal(await runNext(), "skipped");
  assert.equal((await job(row!.objectId!))?.state, "skipped");
  assert.equal((await object(row!.objectId!)).thumbnailKey, null);
  assert.equal(cdn.objects.size, 0);
  assert.deepEqual([...storage.objects.keys()], [row!.storageKey], "only the original");
});

test("a private thumbnail takes the key the inline attempt planned, and the transfer sweep no longer deletes it", async () => {
  // Private signed thumbnails: written beside the original under a deterministic key.
  vi.stubEnv("MEDIA_CDN_BASE_URL", "https://media.example.test");
  vi.stubEnv("MEDIA_SIGNING_KEY", "server-media-signing-secret-0123456789abcdef");
  vi.stubEnv("S3_DIRECT_UPLOAD_ENDPOINT", "https://acct.r2.example.test");
  vi.stubEnv("S3_DIRECT_UPLOAD_BUCKET", "raft-direct");
  vi.stubEnv("S3_DIRECT_UPLOAD_ACCESS_KEY_ID", "ak");
  vi.stubEnv("S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY", "sk");
  setAttachmentThumbnailRetryForTests(true);
  const { upload, object, runNext, storage, cdn, server, clock, advance } = await fixture();
  const [row] = await upload("busy");
  const planned = buildPrivateAttachmentThumbnailKey(server.id, row!.id);
  const [plan] = await getDb().select().from(attachmentTransferArtifacts)
    .where(and(eq(attachmentTransferArtifacts.storageKey, planned), eq(attachmentTransferArtifacts.role, "thumbnail")));
  assert.equal(plan?.state, "planned", "the inline attempt planned it; nothing published it");

  assert.equal(await runNext(), "done");
  assert.equal((await object(row!.objectId!)).thumbnailKey, planned, "the worker's key is the planned one");
  assert.ok(storage.objects.has(planned));
  assert.equal(cdn.objects.size, 0);
  const [adopted] = await getDb().select().from(attachmentTransferArtifacts)
    .where(eq(attachmentTransferArtifacts.storageKey, planned));
  assert.equal(adopted?.state, "adopted");

  advance(60 * 60 * 1000);
  await cleanupAttachmentTransferArtifacts({ now: clock(), storage, cdnStorage: cdn });
  assert.ok(storage.objects.has(planned), "the published thumbnail survives the sweep");
  assert.equal(storage.deletes.includes(planned), false);
});

test("a planned key the transfer sweep is deleting right now is written after the sweep, at no attempt", async () => {
  vi.stubEnv("MEDIA_CDN_BASE_URL", "https://media.example.test");
  vi.stubEnv("MEDIA_SIGNING_KEY", "server-media-signing-secret-0123456789abcdef");
  vi.stubEnv("S3_DIRECT_UPLOAD_ENDPOINT", "https://acct.r2.example.test");
  vi.stubEnv("S3_DIRECT_UPLOAD_BUCKET", "raft-direct");
  vi.stubEnv("S3_DIRECT_UPLOAD_ACCESS_KEY_ID", "ak");
  vi.stubEnv("S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY", "sk");
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, object, runNext, storage, server, clock, advance } = await fixture();
  const [row] = await upload("busy");
  const planned = buildPrivateAttachmentThumbnailKey(server.id, row!.id);
  await getDb().update(attachmentTransferArtifacts).set({
    state: "deleting",
    deleteLeaseId: randomUUID(),
    deleteLeaseExpiresAt: new Date(clock().getTime() + 60_000),
  }).where(eq(attachmentTransferArtifacts.storageKey, planned));

  assert.equal(await runNext(), "busy");
  assert.equal(storage.objects.has(planned), false, "nothing written while the sweep may delete it");
  const after = await job(row!.objectId!);
  assert.equal(after?.state, "pending");
  assert.equal(after?.attempts, 0);
  assert.equal((await getDb().select().from(attachmentObjectArtifacts)
    .where(and(eq(attachmentObjectArtifacts.objectId, row!.objectId!), eq(attachmentObjectArtifacts.role, "thumbnail")))).length, 0,
  "the ownership rolled back with it");

  await getDb().update(attachmentTransferArtifacts).set({ state: "deleted", deleteLeaseId: null, deleteLeaseExpiresAt: null })
    .where(eq(attachmentTransferArtifacts.storageKey, planned));
  advance(ATTACHMENT_THUMBNAIL_RETRY_DELAY_MAX_MS + 1_000);
  assert.equal(await runNext(), "done");
  assert.equal((await object(row!.objectId!)).thumbnailKey, buildPrivateAttachmentThumbnailKey(server.id, row!.id, "retry"));
});

test("a planned key the sweep already deleted is not reused: a stale sweeper's late delete cannot take the thumbnail", async () => {
  vi.stubEnv("MEDIA_CDN_BASE_URL", "https://media.example.test");
  vi.stubEnv("MEDIA_SIGNING_KEY", "server-media-signing-secret-0123456789abcdef");
  vi.stubEnv("S3_DIRECT_UPLOAD_ENDPOINT", "https://acct.r2.example.test");
  vi.stubEnv("S3_DIRECT_UPLOAD_BUCKET", "raft-direct");
  vi.stubEnv("S3_DIRECT_UPLOAD_ACCESS_KEY_ID", "ak");
  vi.stubEnv("S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY", "sk");
  setAttachmentThumbnailRetryForTests(true);
  const { upload, object, runNext, storage, server, clock, advance } = await fixture();
  const [row] = await upload("busy");
  const planned = buildPrivateAttachmentThumbnailKey(server.id, row!.id);
  // Sweeper A claims the planned key and its delete hangs past its lease;
  // sweeper B reclaims it and marks it deleted.
  let releaseA!: () => void;
  const aDeleting = new Promise<void>((resolve) => { releaseA = resolve; });
  const realDelete = storage.delete.bind(storage);
  let hung = false;
  storage.delete = async (key) => {
    if (!hung) { hung = true; await aDeleting; }
    return realDelete(key);
  };
  advance(60 * 60 * 1000);
  const sweeperA = cleanupAttachmentTransferArtifacts({ now: clock(), storage, cdnStorage: null, limit: 1 });
  await vi.waitFor(() => assert.ok(hung));
  advance(10 * 60 * 1000);
  await cleanupAttachmentTransferArtifacts({ now: clock(), storage, cdnStorage: null, limit: 1 });
  const [swept] = await getDb().select().from(attachmentTransferArtifacts)
    .where(and(eq(attachmentTransferArtifacts.storageKey, planned), eq(attachmentTransferArtifacts.role, "thumbnail")));
  assert.equal(swept?.state, "deleted");

  // The worker publishes; then A's delete lands.
  assert.equal(await runNext(), "done");
  const published = (await object(row!.objectId!)).thumbnailKey!;
  releaseA();
  await sweeperA;
  assert.ok(storage.objects.has(published), "the published thumbnail survives the late delete");
  assert.equal(published, buildPrivateAttachmentThumbnailKey(server.id, row!.id, "retry"), "a fresh key, not the swept one");
  const [owned] = await getDb().select({ key: attachmentStorageArtifacts.storageKey })
    .from(attachmentObjectArtifacts)
    .innerJoin(attachmentStorageArtifacts, eq(attachmentStorageArtifacts.id, attachmentObjectArtifacts.artifactId))
    .where(and(eq(attachmentObjectArtifacts.objectId, row!.objectId!), eq(attachmentObjectArtifacts.role, "thumbnail")));
  assert.equal(owned?.key, published, "owned by the object: deleting the attachment deletes it");
});

test("a legacy CDN key planned inline under another generation is left to the transfer sweep", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, object, runNext, cdn, server, clock, advance } = await fixture();
  // Inline: no public-content domain, so the plan is a legacy key.
  vi.stubEnv("CDN_BASE_URL", "");
  vi.stubEnv("PUBLIC_CONTENT_BASE_URL", "");
  const [row] = await upload("busy");
  const legacy = buildAttachmentThumbnailKey(server.id, row!.id, "legacy");
  // The worker runs after public content v2 was configured.
  vi.stubEnv("CDN_BASE_URL", "https://cdn.example.test");
  const publicContent = new ByteStorage();
  __setPublicContentStorageForTests(publicContent);
  assert.equal(await runNext(), "done");
  const v2 = buildAttachmentThumbnailKey(server.id, row!.id, "v2");
  assert.notEqual(v2, legacy);
  assert.equal((await object(row!.objectId!)).thumbnailKey, v2);
  assert.ok(cdn.objects.has(v2));

  const [legacyPlan] = await getDb().select().from(attachmentTransferArtifacts)
    .where(eq(attachmentTransferArtifacts.storageKey, legacy));
  assert.equal(legacyPlan?.state, "planned", "the inline key stays a sweep duty");
  // A partial inline write under the legacy key is what the sweep removes.
  await cdn.put(legacy, Buffer.from("partial"));
  advance(60 * 60 * 1000);
  await cleanupAttachmentTransferArtifacts({ now: clock(), storage: new ByteStorage(), cdnStorage: cdn });
  assert.equal(cdn.objects.has(legacy), false);
  assert.ok(cdn.objects.has(v2), "the published thumbnail is not touched");
});

test("a busy worker decode costs no attempt and waits out a jittered delay", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, runNext, clock } = await fixture();
  const [row] = await upload("busy");
  const image = await png();
  // A slow decode holds the only slot and the queue has no room: the
  // worker's (background) decode is refused at once.
  const dir = await mkdtemp(path.join(tmpdir(), "thumb-job-tools-"));
  const vipsheader = path.join(dir, "vipsheader");
  await writeFile(vipsheader, "#!/bin/sh\nexec sleep 30\n");
  await chmod(vipsheader, 0o755);
  const config = nativeImageDecodeConfigFromEnv();
  setNativeImageDecodeConfigForTests({
    ...config,
    concurrency: 1,
    queueLimit: 0,
    timeoutMs: 2_000,
    headerTimeoutMs: 2_000,
    binaries: { ...config.binaries, vipsheader },
  });
  const busyBefore = await retriesCount("busy");
  try {
    for (const [random, delayMs] of [[0, 48_000], [0.5, 60_000]] as const) {
      await getDb().update(attachmentThumbnailJobs).set({ leaseExpiresAt: null }).where(eq(attachmentThumbnailJobs.objectId, row!.objectId!));
      const holder = renderAttachmentThumbnail(image, { svg: false }).catch(() => undefined);
      assert.equal(await runNext({ random: () => random }), "busy");
      await holder;
      const after = await job(row!.objectId!);
      assert.equal(after?.state, "pending");
      assert.equal(after?.attempts, 0);
      assert.equal(after?.leaseExpiresAt?.getTime(), clock().getTime() + delayMs, "60 s, ±20 %");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.equal(await retriesCount("busy"), busyBefore + 2);
});

test("an unrunnable worker decoder is retried up to the attempt limit, then failed", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, runNext, advance } = await fixture();
  const [row] = await upload("busy");
  setNativeImageDecodeConfigForTests({
    ...nativeImageDecodeConfigFromEnv(),
    binaries: { ...nativeImageDecodeConfigFromEnv().binaries, prlimit: "/nonexistent/prlimit" },
  });
  for (let attempt = 1; attempt < ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS; attempt += 1) {
    assert.equal(await runNext(), "retry");
    assert.equal((await job(row!.objectId!))?.attempts, attempt);
    assert.equal(await runNext(), "idle", "waits out the retry delay");
    advance(ATTACHMENT_THUMBNAIL_RETRY_DELAY_MAX_MS + 1_000);
  }
  assert.equal(await runNext(), "failed");
  assert.equal((await job(row!.objectId!))?.state, "failed");
});

test("a job still pending after 24 hours is failed at the claim, not processed", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, runNext, advance, storage } = await fixture();
  const [row] = await upload("busy");
  advance(ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS + 1_000);
  const reads = storage.get.bind(storage);
  let read = 0;
  storage.get = async (key) => { read += 1; return reads(key); };
  assert.equal(await runNext(), "idle");
  assert.equal((await job(row!.objectId!))?.state, "failed");
  assert.equal(read, 0);
});

test("settled done and skipped jobs are deleted after 7 days, failed ones after 30 (audit L5); recent ones stay", async () => {
  setAttachmentThumbnailRetryForTests(true);
  const { upload, job, clock } = await fixture();
  const bytes = await png();
  const names = ["old-done", "old-skipped", "week-old-failed", "month-old-failed", "new-done"];
  const rows = await upload("busy", names.map((name) => ({ bytes, filename: `${name}.png`, mimeType: "image/png" })));
  const ago = (ms: number) => new Date(clock().getTime() - ms - 1_000);
  const states = [
    ["done", ago(ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS)],
    ["skipped", ago(ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS)],
    ["failed", ago(ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS)],
    ["failed", ago(ATTACHMENT_THUMBNAIL_FAILED_JOB_RETENTION_MS)],
    ["done", clock()],
  ] as const;
  for (const [index, [state, updatedAt]] of states.entries()) {
    await getDb().update(attachmentThumbnailJobs).set({ state, updatedAt }).where(eq(attachmentThumbnailJobs.objectId, rows[index]!.objectId!));
  }
  assert.equal(await cleanupSettledAttachmentThumbnailJobs(clock()), 3);
  assert.deepEqual(
    await Promise.all(rows.map(async (row) => (await job(row.objectId!))?.state ?? null)),
    [null, null, "failed", null, "done"],
  );
});

test("the worker alternates sources: a direct-upload backlog does not starve multipart jobs", async () => {
  const { storage, cdn } = await fixture();
  const claimed: AttachmentThumbnailSourceName[] = [];
  let enough!: () => void;
  const done = new Promise<void>((resolve) => { enough = resolve; });
  const fake = (name: AttachmentThumbnailSourceName, backlog: number): AttachmentThumbnailSource => {
    let left = backlog;
    const source: AttachmentThumbnailSource = {
      name,
      claimNext: async (now) => {
        if (left <= 0 || claimed.length >= 6) return null;
        left -= 1;
        claimed.push(name);
        if (claimed.length === 6) enough();
        // Over the byte cap: settled as skipped at once, never read.
        const claim: AttachmentThumbnailClaim = {
          source, id: randomUUID(), attachmentId: randomUUID(), serverId: randomUUID(),
          uploaderType: "user", uploaderId: randomUUID(), storageKey: "k",
          sizeBytes: ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES + 1, attempts: 1,
          leaseExpiresAt: new Date(now.getTime() + ATTACHMENT_THUMBNAIL_LEASE_MS),
        };
        return claim;
      },
      release: async () => true,
      leaseHeld: () => sql`true`,
    };
    return source;
  };
  const worker = startAttachmentThumbnailWorker(
    { storage, cdnStorage: cdn },
    [fake("direct", Number.POSITIVE_INFINITY), fake("multipart", 3)],
    { intervalMs: 60 * 60 * 1000 },
  );
  try {
    await done;
  } finally {
    worker.stop();
  }
  assert.deepEqual(claimed, ["direct", "multipart", "direct", "multipart", "direct", "multipart"]);
});
