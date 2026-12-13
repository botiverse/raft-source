import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "../db/index";
import { migratePglite } from "../db/pgliteMigrations";
import * as schema from "../db/schema";
import {
  attachmentObjectArtifacts,
  attachmentObjectCharges,
  attachmentObjectGcJobs,
  attachmentObjectHolds,
  attachmentObjects,
  attachmentStorageArtifacts,
  attachmentUploadReservations,
  attachments,
  channels,
  messages,
  servers,
  users,
} from "../db/schema";
import type { StorageBackend } from "./storageService";
import {
  expireAttachmentReservation,
  getAttachmentFoundationReadiness,
  runAttachmentLifecycleSweep,
  runPriorityAttachmentGcJobs,
} from "./attachmentLifecycleService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { createPendingAttachmentProjectionWithExecutor } from "./attachmentProjectionWriterService";
import { AttachmentLinkError, linkAttachmentsToMessageWithExecutor } from "./attachmentLinkingService";
import {
  buildAttachmentTransferArtifactPlan,
  createAttachmentTransferIntent,
} from "./attachmentTransferIntentService";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "22222222-2222-4222-8222-222222222222";
const CHANNEL_ID = "33333333-3333-4333-8333-333333333333";
const MESSAGE_ID = "44444444-4444-4444-8444-444444444444";
const COMPLETED_AT = new Date("2026-08-12T00:00:00.000Z");
const EXPIRED_AT = new Date("2026-08-12T01:00:00.000Z");
const QUARANTINE_GC_ENABLED_ENV: NodeJS.ProcessEnv = {
  ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: "1",
  S3_BUCKET: "raft-active",
  S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-quarantine-14d",
  S3_ATTACHMENT_QUARANTINE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: "ak",
  S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: "sk",
  CF_MEDIA_ZONE_ID: "0123456789abcdef0123456789abcdef",
  CF_MEDIA_PURGE_TOKEN: "purge-token-test",
};
const QUARANTINE_GC_DISABLED_ENV: NodeJS.ProcessEnv = {};

class FakeStorage implements StorageBackend {
  readonly deletes: string[] = [];
  failDeletes = 0;
  onDelete?: (key: string) => Promise<void>;

  async put(): Promise<void> {}
  async get(): Promise<Readable> { return Readable.from([]); }
  async delete(key: string): Promise<void> {
    if (this.onDelete) await this.onDelete(key);
    this.deletes.push(key);
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      throw new Error("injected delete response loss");
    }
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const client = new PGlite();
  await migratePglite(client);
  const db = drizzle(client, { schema }) as unknown as Database;
  await db.insert(users).values({
    id: USER_ID,
    email: "attachment-lifecycle@slock.test",
    name: "attachment-lifecycle",
    passwordHash: "test",
  });
  await db.insert(servers).values({
    id: SERVER_ID,
    name: "Attachment lifecycle",
    slug: "attachment-lifecycle",
    ownerId: USER_ID,
  });
  await db.insert(channels).values({ id: CHANNEL_ID, serverId: SERVER_ID, name: "lifecycle" });
  await db.insert(messages).values({
    id: MESSAGE_ID,
    channelId: CHANNEL_ID,
    senderType: "user",
    senderId: USER_ID,
    content: "host",
  });
  return { client, db };
}

async function upload(db: Database, id: string, options: { mimeType?: string; thumbnailKey?: string } = {}) {
  const objectId = randomUUID();
  const transferIntentId = randomUUID();
  const mimeType = options.mimeType ?? "text/plain";
  const storageKey = `${SERVER_ID}/${id}`;
  await createAttachmentTransferIntent({
    id: transferIntentId,
    reservationId: id,
    objectId,
    serverId: SERVER_ID,
    channelId: CHANNEL_ID,
    uploaderId: USER_ID,
    uploaderType: "user",
    filename: `${id}.svg`,
    mimeType,
    declaredSizeBytes: 42,
    expiresAt: new Date(COMPLETED_AT.getTime() + 15 * 60 * 1000),
    artifacts: buildAttachmentTransferArtifactPlan({ storageKey, thumbnailKey: options.thumbnailKey, mimeType }),
  }, db, COMPLETED_AT);
  return db.transaction((tx) => createPendingAttachmentProjectionWithExecutor(tx, {
    id,
    objectId,
    transferIntentId,
    serverId: SERVER_ID,
    channelId: CHANNEL_ID,
    uploaderId: USER_ID,
    uploaderType: "user",
    filename: `${id}.svg`,
    mimeType,
    sizeBytes: 42,
    storageKey,
    thumbnailKey: options.thumbnailKey,
  }, COMPLETED_AT));
}

test("completion atomically records the 1h reservation and every planned artifact", async () => {
  const { client, db } = await fixture();
  try {
    const id = "55555555-5555-4555-8555-555555555555";
    const thumbnailKey = `thumbs/${SERVER_ID}/${id}.webp`;
    const projection = await upload(db, id, { mimeType: "image/svg+xml", thumbnailKey });
    const [reservation] = await db.select().from(attachmentUploadReservations)
      .where(eq(attachmentUploadReservations.id, id));
    const artifacts = await db.select({
      role: attachmentObjectArtifacts.role,
      backend: attachmentStorageArtifacts.backend,
      key: attachmentStorageArtifacts.storageKey,
      availability: attachmentStorageArtifacts.availabilityState,
    }).from(attachmentObjectArtifacts)
      .innerJoin(
        attachmentStorageArtifacts,
        eq(attachmentStorageArtifacts.id, attachmentObjectArtifacts.artifactId),
      )
      .where(eq(attachmentObjectArtifacts.objectId, projection.objectId!));

    assert.equal(reservation?.state, "pending");
    assert.equal(reservation?.expiresAt.toISOString(), EXPIRED_AT.toISOString());
    artifacts.sort((left, right) => left.role.localeCompare(right.role));
    assert.deepEqual(artifacts, [
      {
        role: "original",
        backend: "attachment",
        key: `${SERVER_ID}/${id}`,
        availability: "verified",
      },
      {
        role: "svg_raster_preview",
        backend: "cdn",
        key: `previews/${SERVER_ID}/${id}.webp`,
        availability: "verified",
      },
      { role: "thumbnail", backend: "cdn", key: thumbnailKey, availability: "verified" },
    ]);
    assert.deepEqual(await getAttachmentFoundationReadiness(db), {
      eligible: true,
      activeObjectsWithoutVerifiedOriginal: 0,
      activeDetachedObjects: 0,
      objectBackedPendingWithoutReservation: 0,
      legacyObjectlessPending: 0,
      gcDeadLetters: 0,
    });

    await db.update(attachmentStorageArtifacts).set({ availabilityState: "missing" })
      .where(eq(attachmentStorageArtifacts.storageKey, `${SERVER_ID}/${id}`));
    const missingReadiness = await getAttachmentFoundationReadiness(db);
    assert.equal(missingReadiness.eligible, false);
    assert.equal(missingReadiness.activeObjectsWithoutVerifiedOriginal, 1);
  } finally {
    await client.close();
  }
});

test("an active object with neither projection nor pending reservation blocks readiness", async () => {
  const { client, db } = await fixture();
  try {
    const id = "56565656-5656-4656-8656-565656565656";
    await upload(db, id);
    await db.delete(attachments).where(eq(attachments.id, id));
    await db.delete(attachmentUploadReservations).where(eq(attachmentUploadReservations.id, id));

    assert.deepEqual(await getAttachmentFoundationReadiness(db), {
      eligible: false,
      activeObjectsWithoutVerifiedOriginal: 0,
      activeDetachedObjects: 1,
      objectBackedPendingWithoutReservation: 0,
      legacyObjectlessPending: 0,
      gcDeadLetters: 0,
    });
  } finally {
    await client.close();
  }
});

test("send wins the terminal transition and later expiry cannot claim object or bytes", async () => {
  const { client, db } = await fixture();
  try {
    const id = "66666666-6666-4666-8666-666666666666";
    const projection = await upload(db, id);
    await db.transaction((tx) => linkAttachmentsToMessageWithExecutor(
      tx,
      [id],
      MESSAGE_ID,
      USER_ID,
      "new",
      new Date("2026-08-12T00:30:00.000Z"),
    ));
    const result = await expireAttachmentReservation(id, new Date("2026-08-12T02:00:00.000Z"), db);
    const [object] = await db.select().from(attachmentObjects)
      .where(eq(attachmentObjects.id, projection.objectId!));
    assert.equal(result?.state, "consumed");
    assert.equal(object?.lifecycleState, "active");
    assert.equal((await db.select().from(attachmentObjectGcJobs)).length, 0);
    assert.equal((await db.select().from(attachments)).length, 1);
  } finally {
    await client.close();
  }
});

test("expiry wins with a stable code, durable GC, tombstones, and immutable charge", async () => {
  const { client, db } = await fixture();
  try {
    const id = "77777777-7777-4777-8777-777777777777";
    const projection = await upload(db, id);
    const expired = await expireAttachmentReservation(id, EXPIRED_AT, db);
    assert.equal(expired?.state, "expired");
    await assert.rejects(
      db.transaction((tx) => linkAttachmentsToMessageWithExecutor(
        tx,
        [id],
        MESSAGE_ID,
        USER_ID,
        "new",
        new Date("2026-08-12T01:01:00.000Z"),
      )),
      (error: unknown) => error instanceof AttachmentLinkError && error.code === "attachment_expired",
    );

    const storage = new FakeStorage();
    const sweep = await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
    });
    const [object] = await db.select().from(attachmentObjects)
      .where(eq(attachmentObjects.id, projection.objectId!));
    const [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.deepEqual(sweep, {
      expired: 0,
      gcCompleted: 1,
      transferArtifactsDeleted: 0,
      transferArtifactFailures: 0,
    });
    assert.deepEqual(storage.deletes, [`${SERVER_ID}/${id}`]);
    assert.equal(object?.lifecycleState, "deleted");
    assert.equal(job?.state, "completed");
    assert.equal((await db.select().from(attachments)).length, 0);
    assert.equal((await db.select().from(attachmentObjectCharges)).length, 1);
  } finally {
    await client.close();
  }
});

test("GC emits a token-and-lease trace without storage keys or object identities", async () => {
  const { client, db } = await fixture();
  try {
    const id = "78787878-7878-4878-8878-787878787878";
    const projection = await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    const sink = new MemoryTraceSink();
    const tracer = new BasicTracer({ sink });
    const span = tracer.startSpan("attachment.lifecycle.sweep", {
      surface: "server",
      kind: "consumer",
    });

    await runWithTraceSpan(span, () => runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      metrics: null,
    }), tracer);
    span.end();

    const [recorded] = sink.getAllSpans();
    assert.ok(recorded);
    assert.deepEqual(recorded.events.map((event) => event.name), [
      "attachment.gc.job.claimed",
      "attachment.gc.artifact.claimed",
      "attachment.gc.artifact.delete.finished",
      "attachment.gc.job.finished",
    ]);
    const values = JSON.stringify(recorded.events.map((event) => event.attrs));
    assert.equal(values.includes(`${SERVER_ID}/${id}`), false, "storage key stays out of tracing");
    assert.equal(values.includes(projection.objectId!), false, "object identity stays out of tracing");
    assert.match(values, /gc_token/);
    assert.match(values, /gc_lease_id/);
    assert.match(values, /artifact_delete_token/);
    assert.match(values, /artifact_delete_lease_id/);
  } finally {
    await client.close();
  }
});

test("GC publishes closed outcomes, per-state backlog, and oldest-pending age", async () => {
  const { client, db } = await fixture();
  try {
    const id = "69696969-6969-4969-8969-696969696969";
    await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    storage.failDeletes = 1;
    const outcomes: string[] = [];
    const backlog = new Map<string, number>();
    const oldestPendingSeconds: number[] = [];

    await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      metrics: {
        onGcOutcome: (outcome) => outcomes.push(outcome),
        onGcBacklog: (state, count) => backlog.set(state, count),
        onGcOldestPendingSeconds: (seconds) => oldestPendingSeconds.push(seconds),
      },
    });

    assert.deepEqual(outcomes, ["retry"]);
    assert.deepEqual(Object.fromEntries(backlog), {
      ready: 0,
      leased: 0,
      retry: 1,
      blocked: 0,
      dead_letter: 0,
      completed: 0,
    });
    assert.deepEqual(oldestPendingSeconds, [60]);
  } finally {
    await client.close();
  }
});

test("a lost delete response is retried from the durable token without duplicate state", async () => {
  const { client, db } = await fixture();
  try {
    const id = "88888888-8888-4888-8888-888888888888";
    const projection = await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    storage.failDeletes = 1;

    assert.deepEqual(await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
    }), { expired: 0, gcCompleted: 0, transferArtifactsDeleted: 0, transferArtifactFailures: 0 });
    let [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(job?.state, "retry");

    assert.deepEqual(await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:02:00.000Z"),
      storage,
      cdnStorage: null,
    }), { expired: 0, gcCompleted: 1, transferArtifactsDeleted: 0, transferArtifactFailures: 0 });
    [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(job?.state, "completed");
    assert.deepEqual(storage.deletes, [`${SERVER_ID}/${id}`, `${SERVER_ID}/${id}`]);
  } finally {
    await client.close();
  }
});

test("repeated physical-delete failures become a visible dead letter", async () => {
  const { client, db } = await fixture();
  try {
    const id = "79797979-7979-4979-8979-797979797979";
    const projection = await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    storage.failDeletes = 20;

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await runAttachmentLifecycleSweep({
        db,
        now: new Date(EXPIRED_AT.getTime() + 60_000 + attempt * 60_000),
        storage,
        cdnStorage: null,
      });
    }
    const [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(job?.attempts, 10);
    assert.equal(job?.state, "dead_letter");

    await runAttachmentLifecycleSweep({
      db,
      now: new Date(EXPIRED_AT.getTime() + 20 * 60_000),
      storage,
      cdnStorage: null,
    });
    assert.equal(storage.deletes.length, 10, "dead letters are not blindly retried");
  } finally {
    await client.close();
  }
});

test("an expired GC worker cannot finalize after another worker owns the durable lease", async () => {
  const { client, db } = await fixture();
  try {
    const id = "89898989-8989-4989-8989-898989898989";
    const projection = await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    const firstLeased = deferred();
    const releaseFirst = deferred();
    const secondLeased = deferred();
    const releaseSecond = deferred();

    const firstSweep = runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      hooks: {
        afterGcJobLease: async () => {
          firstLeased.resolve();
          await releaseFirst.promise;
        },
      },
    });
    await firstLeased.promise;

    const secondSweep = runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:03:00.000Z"),
      storage,
      cdnStorage: null,
      hooks: {
        afterGcJobLease: async () => {
          secondLeased.resolve();
          await releaseSecond.promise;
        },
      },
    });
    await secondLeased.promise;

    releaseFirst.resolve();
    assert.deepEqual(await firstSweep, {
      expired: 0,
      gcCompleted: 0,
      transferArtifactsDeleted: 0,
      transferArtifactFailures: 0,
    });
    let [object] = await db.select().from(attachmentObjects)
      .where(eq(attachmentObjects.id, projection.objectId!));
    let [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(object?.lifecycleState, "gc_pending");
    assert.equal(job?.state, "leased");
    assert.deepEqual(
      storage.deletes,
      [],
      "expired worker must detect lost job lease before deleting from storage",
    );

    releaseSecond.resolve();
    assert.deepEqual(await secondSweep, {
      expired: 0,
      gcCompleted: 1,
      transferArtifactsDeleted: 0,
      transferArtifactFailures: 0,
    });
    [object] = await db.select().from(attachmentObjects)
      .where(eq(attachmentObjects.id, projection.objectId!));
    [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(object?.lifecycleState, "deleted");
    assert.equal(job?.state, "completed");
    assert.deepEqual(storage.deletes, [`${SERVER_ID}/${id}`]);
  } finally {
    await client.close();
  }
});

test("historical shared artifacts remain blocked while any sibling object is active", async () => {
  const { client, db } = await fixture();
  try {
    const id = "99999999-9999-4999-8999-999999999999";
    const projection = await upload(db, id);
    const [artifact] = await db.select().from(attachmentStorageArtifacts);
    const siblingObjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await db.insert(attachmentObjects).values({
      id: siblingObjectId,
      originServerId: SERVER_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      storageKey: `${SERVER_ID}/${id}`,
      mimeType: "text/plain",
      sizeBytes: 42,
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachmentObjectArtifacts).values({
      objectId: siblingObjectId,
      artifactId: artifact.id,
      role: "original",
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachments).values({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      objectId: siblingObjectId,
      messageId: MESSAGE_ID,
      channelId: CHANNEL_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      filename: "sibling.txt",
      createdAt: COMPLETED_AT,
    });
    await expireAttachmentReservation(id, EXPIRED_AT, db);
    const storage = new FakeStorage();
    assert.deepEqual(await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
    }), { expired: 0, gcCompleted: 0, transferArtifactsDeleted: 0, transferArtifactFailures: 0 });
    const [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
    assert.equal(job?.state, "blocked");
    assert.deepEqual(storage.deletes, []);
    assert.equal((await db.select().from(attachmentStorageArtifacts))[0]?.lifecycleState, "active");
  } finally {
    await client.close();
  }
});

test("priority GC drains targeted objects immediately ahead of older FIFO backlog and pending reservations", async () => {
  const { client, db } = await fixture();
  try {
    const olderIds = [
      "10101010-1010-4010-8010-101010101010",
      "20202020-2020-4020-8020-202020202020",
    ];
    const olderObjectIds: string[] = [];
    for (const id of olderIds) {
      const proj = await upload(db, id);
      await expireAttachmentReservation(id, EXPIRED_AT, db);
      olderObjectIds.push(proj.objectId!);
    }

    // Leave another expired reservation still pending to confirm priority GC does not expire reservations.
    const pendingExpiredId = "30303030-3030-4030-8030-303030303030";
    await upload(db, pendingExpiredId);

    // Target object queued much later (and with +5s nextAttemptAt to simulate minor app-vs-DB clock skew).
    const priorityId = "40404040-4040-4040-8040-404040404040";
    const priorityProj = await upload(db, priorityId);
    const laterTime = new Date("2026-08-12T02:00:05.000Z");
    await expireAttachmentReservation(priorityId, laterTime, db);

    const storage = new FakeStorage();
    const res = await runPriorityAttachmentGcJobs({
      db,
      now: new Date("2026-08-12T02:00:00.000Z"),
      objectIds: [priorityProj.objectId!],
      storage,
      cdnStorage: null,
    });
    assert.deepEqual(res, { gcCompleted: 1 });
    assert.deepEqual(storage.deletes, [`${SERVER_ID}/${priorityId}`]);

    const [priorityJob] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, priorityProj.objectId!));
    assert.equal(priorityJob?.state, "completed");

    for (const oldObjId of olderObjectIds) {
      const [oldJob] = await db.select().from(attachmentObjectGcJobs)
        .where(eq(attachmentObjectGcJobs.objectId, oldObjId));
      assert.equal(oldJob?.state, "ready", "older FIFO backlog stays untouched by priority run");
    }
    const [pendingRes] = await db.select().from(attachmentUploadReservations)
      .where(eq(attachmentUploadReservations.id, pendingExpiredId));
    assert.equal(pendingRes?.state, "pending", "pending expired reservation stays untouched by priority run");
  } finally {
    await client.close();
  }
});

test("expiring a legacy reservation without artifact inventory converges artifacts and completes GC", async () => {
  const { client, db } = await fixture();
  try {
    const reservationId = "50505050-5050-4050-8050-505050505050";
    const objectId = "51515151-5151-4151-8151-515151515151";
    const storageKey = `${SERVER_ID}/legacy-expired.png`;
    await db.insert(attachmentObjects).values({
      id: objectId,
      originServerId: SERVER_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      storageKey,
      mimeType: "image/png",
      sizeBytes: 128,
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachmentUploadReservations).values({
      id: reservationId,
      objectId,
      originServerId: SERVER_ID,
      channelId: CHANNEL_ID,
      creatorId: USER_ID,
      creatorType: "user",
      filename: "legacy-expired.png",
      state: "pending",
      expiresAt: EXPIRED_AT,
      createdAt: COMPLETED_AT,
      updatedAt: COMPLETED_AT,
    });
    await db.insert(attachmentObjectHolds).values({
      holderType: "upload_reservation",
      holderId: reservationId,
      objectId,
      createdAt: COMPLETED_AT,
    });

    const expired = await expireAttachmentReservation(
      reservationId,
      EXPIRED_AT,
      db,
      {},
      false,
      QUARANTINE_GC_ENABLED_ENV,
    );
    assert.equal(expired?.state, "expired");

    const storage = new FakeStorage();
    const sweep = await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      env: QUARANTINE_GC_ENABLED_ENV,
    });
    assert.equal(sweep.gcCompleted, 1);
    assert.deepEqual(storage.deletes, [storageKey]);
    const [job] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, objectId));
    assert.equal(job?.state, "completed");
  } finally {
    await client.close();
  }
});

test("already-blocked ARTIFACT_INVENTORY_MISSING jobs self-heal on sweep while still protecting active shared siblings", async () => {
  const { client, db } = await fixture();
  try {
    // Case A: unshared legacy gc_pending object stuck blocked on ARTIFACT_INVENTORY_MISSING
    const unsharedObjId = "60606060-6060-4060-8060-606060606060";
    const unsharedToken = "61616161-6161-4161-8161-616161616161";
    const unsharedKey = `${SERVER_ID}/legacy-blocked-unshared.png`;
    await db.insert(attachmentObjects).values({
      id: unsharedObjId,
      originServerId: SERVER_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      storageKey: unsharedKey,
      mimeType: "image/png",
      sizeBytes: 64,
      lifecycleState: "gc_pending",
      gcToken: unsharedToken,
      gcStartedAt: COMPLETED_AT,
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachmentObjectGcJobs).values({
      objectId: unsharedObjId,
      gcToken: unsharedToken,
      state: "blocked",
      nextAttemptAt: EXPIRED_AT,
      attempts: 1,
      lastErrorClass: "ARTIFACT_INVENTORY_MISSING",
      createdAt: COMPLETED_AT,
      updatedAt: COMPLETED_AT,
    });

    // Case B: legacy gc_pending object sharing storageKey with an active sibling (neither has inventory rows yet)
    const sharedBlockedObjId = "62626262-6262-4262-8262-626262626262";
    const sharedBlockedToken = "63636363-6363-4363-8363-636363636363";
    const activeSiblingObjId = "64646464-6464-4464-8464-646464646464";
    const sharedKey = `${SERVER_ID}/legacy-blocked-shared.png`;
    await db.insert(attachmentObjects).values([
      {
        id: sharedBlockedObjId,
        originServerId: SERVER_ID,
        uploaderId: USER_ID,
        uploaderType: "user",
        storageKey: sharedKey,
        mimeType: "image/png",
        sizeBytes: 64,
        lifecycleState: "gc_pending",
        gcToken: sharedBlockedToken,
        gcStartedAt: COMPLETED_AT,
        createdAt: COMPLETED_AT,
      },
      {
        id: activeSiblingObjId,
        originServerId: SERVER_ID,
        uploaderId: USER_ID,
        uploaderType: "user",
        storageKey: sharedKey,
        mimeType: "image/png",
        sizeBytes: 64,
        lifecycleState: "active",
        createdAt: COMPLETED_AT,
      },
    ]);
    await db.insert(attachmentObjectGcJobs).values({
      objectId: sharedBlockedObjId,
      gcToken: sharedBlockedToken,
      state: "blocked",
      nextAttemptAt: EXPIRED_AT,
      attempts: 1,
      lastErrorClass: "ARTIFACT_INVENTORY_MISSING",
      createdAt: COMPLETED_AT,
      updatedAt: COMPLETED_AT,
    });

    const storage = new FakeStorage();
    const sweep = await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      env: QUARANTINE_GC_ENABLED_ENV,
    });
    assert.equal(sweep.gcCompleted, 1);
    assert.deepEqual(storage.deletes, [unsharedKey], "only unshared legacy object is deleted");

    const [unsharedJob] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, unsharedObjId));
    assert.equal(unsharedJob?.state, "completed");

    const [sharedJob] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, sharedBlockedObjId));
    assert.equal(sharedJob?.state, "blocked");
    assert.equal(sharedJob?.lastErrorClass, "ARTIFACT_STILL_SHARED");
  } finally {
    await client.close();
  }
});

test("sweep mints a fresh per-job lease expiry when explicit now is not pinned", async () => {
  const { client, db } = await fixture();
  try {
    const id1 = "70707070-7070-4070-8070-707070707070";
    const id2 = "71717171-7171-4171-8171-717171717171";
    const p1 = await upload(db, id1);
    const p2 = await upload(db, id2);
    await expireAttachmentReservation(id1, EXPIRED_AT, db);
    await expireAttachmentReservation(id2, EXPIRED_AT, db);

    const observedLeases: number[] = [];
    const storage = new FakeStorage();
    const sweep = await runAttachmentLifecycleSweep({
      db,
      storage,
      cdnStorage: null,
      hooks: {
        afterGcJobLease: async ({ objectId }) => {
          const [job] = await db.select({ leaseExpiresAt: attachmentObjectGcJobs.leaseExpiresAt })
            .from(attachmentObjectGcJobs)
            .where(eq(attachmentObjectGcJobs.objectId, objectId));
          if (job?.leaseExpiresAt) observedLeases.push(job.leaseExpiresAt.getTime());
          if (observedLeases.length === 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        },
      },
    });
    assert.equal(sweep.gcCompleted, 2);
    assert.equal(observedLeases.length, 2);
    assert.ok(
      observedLeases[1]! > observedLeases[0]!,
      `expected job 2 lease (${observedLeases[1]}) > job 1 lease (${observedLeases[0]})`,
    );
    assert.deepEqual(
      new Set(storage.deletes),
      new Set([`${SERVER_ID}/${id1}`, `${SERVER_ID}/${id2}`]),
    );
    assert.ok(p1.objectId && p2.objectId);
  } finally {
    await client.close();
  }
});

test("legacy convergence and self-heal are gated on quarantine GC switch", async () => {
  const { client, db } = await fixture();
  try {
    // Legacy reservation without inventory rows
    const reservationId = "72727272-7272-4272-8272-727272727272";
    const expiredObjId = "73737373-7373-4373-8373-737373737373";
    await db.insert(attachmentObjects).values({
      id: expiredObjId,
      originServerId: SERVER_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      storageKey: `${SERVER_ID}/legacy-gated-expired.png`,
      mimeType: "image/png",
      sizeBytes: 64,
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachmentUploadReservations).values({
      id: reservationId,
      objectId: expiredObjId,
      originServerId: SERVER_ID,
      channelId: CHANNEL_ID,
      creatorId: USER_ID,
      creatorType: "user",
      filename: "legacy-gated-expired.png",
      state: "pending",
      expiresAt: EXPIRED_AT,
      createdAt: COMPLETED_AT,
      updatedAt: COMPLETED_AT,
    });
    await db.insert(attachmentObjectHolds).values({
      holderType: "upload_reservation",
      holderId: reservationId,
      objectId: expiredObjId,
      createdAt: COMPLETED_AT,
    });

    // Already-blocked legacy gc_pending job without inventory rows
    const blockedObjId = "74747474-7474-4474-8474-747474747474";
    const blockedToken = "75757575-7575-4575-8575-757575757575";
    await db.insert(attachmentObjects).values({
      id: blockedObjId,
      originServerId: SERVER_ID,
      uploaderId: USER_ID,
      uploaderType: "user",
      storageKey: `${SERVER_ID}/legacy-gated-blocked.png`,
      mimeType: "image/png",
      sizeBytes: 64,
      lifecycleState: "gc_pending",
      gcToken: blockedToken,
      gcStartedAt: COMPLETED_AT,
      createdAt: COMPLETED_AT,
    });
    await db.insert(attachmentObjectGcJobs).values({
      objectId: blockedObjId,
      gcToken: blockedToken,
      state: "blocked",
      nextAttemptAt: EXPIRED_AT,
      attempts: 1,
      lastErrorClass: "ARTIFACT_INVENTORY_MISSING",
      createdAt: COMPLETED_AT,
      updatedAt: COMPLETED_AT,
    });

    const storage = new FakeStorage();
    const sweep = await runAttachmentLifecycleSweep({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      storage,
      cdnStorage: null,
      env: QUARANTINE_GC_DISABLED_ENV,
    });
    assert.equal(sweep.expired, 1);
    assert.equal(sweep.gcCompleted, 0);
    assert.deepEqual(
      storage.deletes,
      [],
      "legacy jobs must not be hard-deleted when quarantine/purge switch is disabled",
    );

    const [expiredJob] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, expiredObjId));
    const [blockedJob] = await db.select().from(attachmentObjectGcJobs)
      .where(eq(attachmentObjectGcJobs.objectId, blockedObjId));
    assert.equal(expiredJob?.state, "blocked");
    assert.equal(expiredJob?.lastErrorClass, "ARTIFACT_INVENTORY_MISSING");
    assert.equal(blockedJob?.state, "blocked");
    assert.equal(blockedJob?.lastErrorClass, "ARTIFACT_INVENTORY_MISSING");
  } finally {
    await client.close();
  }
});

test("per-artifact claim refreshes DB time and extends parent job lease across multi-artifact deletes", async () => {
  const { client, db } = await fixture();
  try {
    const id = "76767676-7676-4676-8676-767676767676";
    const projection = await upload(db, id, {
      mimeType: "image/png",
      thumbnailKey: `thumbs/${SERVER_ID}/${id}.webp`,
    });
    await expireAttachmentReservation(id, EXPIRED_AT, db, {}, false, QUARANTINE_GC_ENABLED_ENV);

    let initialJobLeaseMs = 0;
    const jobLeaseAtDeleteMs: number[] = [];
    const storage = new FakeStorage();
    storage.onDelete = async () => {
      const [job] = await db.select({ leaseExpiresAt: attachmentObjectGcJobs.leaseExpiresAt })
        .from(attachmentObjectGcJobs)
        .where(eq(attachmentObjectGcJobs.objectId, projection.objectId!));
      if (job?.leaseExpiresAt) jobLeaseAtDeleteMs.push(job.leaseExpiresAt.getTime());
      if (jobLeaseAtDeleteMs.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const sweep = await runAttachmentLifecycleSweep({
      db,
      storage,
      cdnStorage: storage,
      env: QUARANTINE_GC_ENABLED_ENV,
      hooks: {
        afterGcJobLease: async ({ objectId }) => {
          const [job] = await db.select({ leaseExpiresAt: attachmentObjectGcJobs.leaseExpiresAt })
            .from(attachmentObjectGcJobs)
            .where(eq(attachmentObjectGcJobs.objectId, objectId));
          initialJobLeaseMs = job?.leaseExpiresAt?.getTime() ?? 0;
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      },
    });
    assert.equal(sweep.gcCompleted, 1);
    assert.equal(storage.deletes.length, 2);
    assert.equal(jobLeaseAtDeleteMs.length, 2);
    assert.ok(
      jobLeaseAtDeleteMs[0]! > initialJobLeaseMs,
      `expected first artifact claim to extend job lease (${jobLeaseAtDeleteMs[0]} > ${initialJobLeaseMs})`,
    );
    assert.ok(
      jobLeaseAtDeleteMs[1]! > jobLeaseAtDeleteMs[0]!,
      `expected second artifact claim to extend job lease (${jobLeaseAtDeleteMs[1]} > ${jobLeaseAtDeleteMs[0]})`,
    );
  } finally {
    await client.close();
  }
});

test("expired job lease aborts before destructive artifact delete even without a takeover", async () => {
  const { client, db } = await fixture();
  try {
    const id = "77777777-7777-4777-8777-777777777777";
    const projection = await upload(db, id);
    await expireAttachmentReservation(id, EXPIRED_AT, db);

    const outcomes: string[] = [];
    const storage = new FakeStorage();
    const res = await runPriorityAttachmentGcJobs({
      db,
      now: new Date("2026-08-12T01:01:00.000Z"),
      objectIds: [projection.objectId!],
      storage,
      cdnStorage: null,
      metrics: { onGcOutcome: (o) => outcomes.push(o) },
      hooks: {
        afterGcJobLease: async ({ objectId }) => {
          // Force the job lease to look already expired before artifact deletion begins.
          await db.update(attachmentObjectGcJobs).set({
            leaseExpiresAt: new Date("2026-08-12T01:00:30.000Z"),
          }).where(eq(attachmentObjectGcJobs.objectId, objectId));
        },
      },
    });
    assert.equal(res.gcCompleted, 0);
    assert.deepEqual(outcomes, ["lease_lost"]);
    assert.deepEqual(
      storage.deletes,
      [],
      "worker with expired job lease must not delete bytes from storage",
    );
    const [object] = await db.select().from(attachmentObjects)
      .where(eq(attachmentObjects.id, projection.objectId!));
    assert.equal(object?.lifecycleState, "gc_pending");
  } finally {
    await client.close();
  }
});

// Asserts on private CI/deploy files that the source-available snapshot does not
// carry; skipped when an exported snapshot's RELEASE_SOURCE marker is present.
const inSourceSnapshot = existsSync(new URL("../../../../RELEASE_SOURCE", import.meta.url));

test.skipIf(inSourceSnapshot)("staging integration CI pins the attachment lifecycle real-PostgreSQL lock contract", async () => {
  const workflow = await readFile(new URL("../../../../.github/workflows/test.yml", import.meta.url), "utf8");
  const integrationJob = workflow.match(/\n  integration-contracts-checks:\n(?<body>[\s\S]*?)(?=\n  [a-z][a-z0-9-]+:\n)/)?.groups?.body;
  assert.ok(integrationJob, "integration job must remain present");
  assert.match(integrationJob, /services:\s*\n\s+postgres:\s*\n\s+image: postgres:17-alpine/);
  assert.match(integrationJob, /--health-cmd "pg_isready -U read_mutation_ci -d postgres"/);
  const focusedStep = integrationJob.match(
    /- name: Attachment lifecycle real PostgreSQL object-first lock contract(?<body>[\s\S]*?)(?=\n\s+- name:)/,
  )?.groups?.body;
  assert.ok(focusedStep, "required integration job must execute the focused attachment lifecycle real-PG contract");
  assert.match(focusedStep, /working-directory: packages\/server/);
  assert.match(focusedStep, /timeout-minutes: 3/);
  assert.match(focusedStep, /ATTACHMENT_LIFECYCLE_REAL_PG_REQUIRED: "1"/);
  assert.match(
    focusedStep,
    /ATTACHMENT_LIFECYCLE_REAL_PG_URL: postgresql:\/\/read_mutation_ci:read_mutation_ci_password@127\.0\.0\.1:5432\/postgres/,
  );
  assert.match(
    focusedStep,
    /pnpm exec vitest run src\/services\/attachmentLifecycleService\.realPg\.test\.ts/,
  );
  assert.match(focusedStep, /src\/services\/attachmentObjectHoldService\.realPg\.test\.ts/, "the hold-vs-cleanup race runs too");
  assert.doesNotMatch(focusedStep, /continue-on-error/);
});
