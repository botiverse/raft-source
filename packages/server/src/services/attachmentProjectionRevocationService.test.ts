import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { asServerId } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  attachmentObjectHolds,
  attachmentObjects,
  attachmentProjectionRevocations,
  attachments,
  channels,
  messages,
  users,
} from "../db/schema";
import { createServer } from "./serverService";
import {
  AttachmentProjectionRevocationError,
  revokeAttachmentProjection,
} from "./attachmentProjectionRevocationService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("projection revoke is atomic, idempotent, audited, and sibling-local", async ({ app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `projection-revoke-${randomUUID()}@slock.test`,
    name: `projection-revoke-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  const server = await createServer("Projection Revoke", `projection-revoke-${randomUUID()}`, owner.id);
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: `projection-revoke-${randomUUID()}`,
    type: "channel",
  }).returning();
  const [hostMessage, siblingMessage] = await db.insert(messages).values([
    { channelId: channel.id, senderType: "user", senderId: owner.id, content: "host" },
    { channelId: channel.id, senderType: "user", senderId: owner.id, content: "sibling" },
  ]).returning();
  const [object] = await db.insert(attachmentObjects).values({
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: `projection-revoke/${randomUUID()}`,
    mimeType: "text/plain",
    sizeBytes: 12,
  }).returning();
  const [projection, sibling] = await db.insert(attachments).values([
    {
      objectId: object.id,
      messageId: hostMessage.id,
      channelId: channel.id,
      createdById: owner.id,
      createdByType: "user",
      uploaderId: owner.id,
      uploaderType: "user",
      filename: "host.txt",
    },
    {
      objectId: object.id,
      messageId: siblingMessage.id,
      channelId: channel.id,
      createdById: owner.id,
      createdByType: "user",
      uploaderId: owner.id,
      uploaderType: "user",
      filename: "sibling.txt",
    },
  ]).returning();

  // Both linked projections hold the shared bytes (as the holds backfill writes them).
  await db.insert(attachmentObjectHolds).values([projection, sibling].map((row) => ({
    holderType: "attachment" as const,
    holderId: row.id,
    objectId: object.id,
  })));
  const holders = async () => (await db.select({ holderId: attachmentObjectHolds.holderId })
    .from(attachmentObjectHolds)
    .where(eq(attachmentObjectHolds.objectId, object.id))).map((row) => row.holderId).sort();

  const authorize = async ({ message }: { message: typeof messages.$inferSelect }) =>
    message.senderType === "user" && message.senderId === owner.id;
  const first = await revokeAttachmentProjection({
    projectionId: projection.id,
    requestServerId: asServerId(server.id),
    actor: { type: "user", id: owner.id },
    reason: "remove destination grant",
    authorize,
  });
  assert.equal(first.replayed, false);

  const [revoked, liveSibling, liveObject, audit] = await Promise.all([
    db.select().from(attachments).where(eq(attachments.id, projection.id)).then((rows) => rows[0]),
    db.select().from(attachments).where(eq(attachments.id, sibling.id)).then((rows) => rows[0]),
    db.select().from(attachmentObjects).where(eq(attachmentObjects.id, object.id)).then((rows) => rows[0]),
    db.select().from(attachmentProjectionRevocations)
      .where(eq(attachmentProjectionRevocations.projectionId, projection.id)).then((rows) => rows[0]),
  ]);
  assert.ok(revoked?.revokedAt);
  assert.equal(liveSibling?.revokedAt, null);
  assert.equal(liveObject?.lifecycleState, "active");
  assert.equal(audit?.objectId, object.id);
  assert.equal(audit?.hostMessageId, hostMessage.id);
  assert.equal(audit?.reason, "remove destination grant");
  assert.deepEqual(await holders(), [sibling.id], "the revoked projection released its hold; the sibling keeps the bytes");
  assert.equal(liveObject?.unheldSince, null);

  const replay = await revokeAttachmentProjection({
    projectionId: projection.id,
    requestServerId: asServerId(server.id),
    actor: { type: "user", id: owner.id },
    reason: "remove destination grant",
    authorize,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revokedAt.toISOString(), first.revokedAt.toISOString());
  assert.deepEqual(await holders(), [sibling.id], "a replay changes no hold");

  await assert.rejects(
    revokeAttachmentProjection({
      projectionId: projection.id,
      requestServerId: asServerId(server.id),
      actor: { type: "user", id: owner.id },
      reason: "different reason",
      authorize,
    }),
    (error: unknown) => error instanceof AttachmentProjectionRevocationError && error.code === "conflict",
  );

  const siblingRevoke = await revokeAttachmentProjection({
    projectionId: sibling.id,
    requestServerId: asServerId(server.id),
    actor: { type: "user", id: owner.id },
    authorize,
  });
  assert.deepEqual(await holders(), []);
  const [unheld] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, object.id));
  assert.equal(unheld?.lifecycleState, "active", "nothing deletes unheld bytes in this release");
  assert.equal(unheld?.unheldSince?.toISOString(), siblingRevoke.revokedAt.toISOString());
});

test("when Phase 2b quarantine GC is enabled, revoking the last projection queues GC, quarantines bytes, deletes active object, and leaves danglingProjectionCount at 0", async ({ app: _app }) => {
  const { Readable } = await import("node:stream");
  const {
    __setAttachmentQuarantineStorageForTests,
    __setStorageForTests,
    resetStorageForTests,
  } = await import("./storageService");
  const {
    __setPublicCdnPurgeFetchForTests,
    resetPublicCdnPurgeForTests,
  } = await import("./cloudflareCachePurge");
  const {
    waitForAttachmentLifecycleGcSweepKick,
  } = await import("./attachmentLifecycleService");
  const { inspectAttachmentArtifactInventory } = await import("./attachmentArtifactInventoryService");
  const { addAttachmentObjectHoldWithExecutor } = await import("./attachmentObjectHoldService");
  const { attachmentObjectArtifacts, attachmentStorageArtifacts } = await import("../db/schema");

  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `quarantine-owner-${randomUUID()}@slock.test`,
    name: `quarantine-owner-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  assert.ok(owner);
  const server = await createServer("Quarantine Server", `quarantine-server-${randomUUID()}`, owner.id);
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: `quarantine-ch-${randomUUID()}`,
    type: "channel",
  }).returning();
  assert.ok(channel);
  const [message] = await db.insert(messages).values({
    channelId: channel.id,
    senderType: "user",
    senderId: owner.id,
    content: "with file",
  }).returning();
  assert.ok(message);
  const objectId = randomUUID();
  const storageKey = `attachments/v2/${server.id}/server/${objectId}/doc.pdf`;
  const [object] = await db.insert(attachmentObjects).values({
    id: objectId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey,
    mimeType: "application/pdf",
    sizeBytes: 9,
  }).returning();
  assert.ok(object);
  const [artifact] = await db.insert(attachmentStorageArtifacts).values({
    backend: "attachment",
    storageKey,
    lifecycleState: "active",
    availabilityState: "verified",
    availabilityObservedAt: new Date(),
  }).returning();
  assert.ok(artifact);
  await db.insert(attachmentObjectArtifacts).values({
    objectId: object.id,
    artifactId: artifact.id,
    role: "original",
  });
  const [projection] = await db.insert(attachments).values({
    objectId: object.id,
    messageId: message.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    filename: "doc.pdf",
  }).returning();
  assert.ok(projection);
  await addAttachmentObjectHoldWithExecutor(db, {
    holderType: "attachment",
    holderId: projection.id,
    objectId: object.id,
  });

  const activeObjects = new Map<string, Buffer>([[storageKey, Buffer.from("pdf-bytes")]]);
  const quarantineObjects = new Map<string, Buffer>();
  const activeStorage = {
    async put(key: string, data: Buffer) { activeObjects.set(key, Buffer.from(data)); },
    async get(key: string) {
      const data = activeObjects.get(key);
      if (!data) { const e = new Error("NoSuchKey"); e.name = "NoSuchKey"; throw e; }
      return Readable.from([data]);
    },
    async delete(key: string) { activeObjects.delete(key); },
    async head(key: string) {
      const data = activeObjects.get(key);
      return data ? { sizeBytes: data.byteLength, contentType: "application/pdf", etag: null } : null;
    },
  };
  const quarantineStorage = {
    async put(key: string, data: Buffer) { quarantineObjects.set(key, Buffer.from(data)); },
    async get(key: string) { return Readable.from([quarantineObjects.get(key) ?? Buffer.alloc(0)]); },
    async delete(key: string) { quarantineObjects.delete(key); },
  };

  const savedEnv = {
    ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: process.env.ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED,
    S3_ATTACHMENT_QUARANTINE_BUCKET: process.env.S3_ATTACHMENT_QUARANTINE_BUCKET,
    S3_ATTACHMENT_QUARANTINE_ENDPOINT: process.env.S3_ATTACHMENT_QUARANTINE_ENDPOINT,
    S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: process.env.S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID,
    S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: process.env.S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY,
    CF_MEDIA_ZONE_ID: process.env.CF_MEDIA_ZONE_ID,
    CF_MEDIA_PURGE_TOKEN: process.env.CF_MEDIA_PURGE_TOKEN,
  };
  let mediaPurgeCalls = 0;
  process.env.ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED = "1";
  process.env.S3_ATTACHMENT_QUARANTINE_BUCKET = "raft-quarantine-14d";
  process.env.S3_ATTACHMENT_QUARANTINE_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID = "ak";
  process.env.S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY = "sk";
  process.env.CF_MEDIA_ZONE_ID = "0123456789abcdef0123456789abcdef";
  process.env.CF_MEDIA_PURGE_TOKEN = "test-media-purge-token";
  __setStorageForTests(activeStorage);
  __setAttachmentQuarantineStorageForTests(quarantineStorage);
  __setPublicCdnPurgeFetchForTests(async () => {
    mediaPurgeCalls += 1;
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });

  try {
    await revokeAttachmentProjection({
      projectionId: projection.id,
      requestServerId: asServerId(server.id),
      actor: { type: "user", id: owner.id },
      reason: "user_deleted",
      authorize: async () => true,
    });

    // Wait for the non-blocking post-commit GC kick triggered by revokeAttachmentProjection.
    await waitForAttachmentLifecycleGcSweepKick();

    const [deletedObj] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, object.id));
    assert.equal(deletedObj?.lifecycleState, "deleted");
    assert.equal(activeObjects.has(storageKey), false, "active object deleted");
    assert.equal(
      [...quarantineObjects.keys()].some((k) => k.endsWith(`/d/${storageKey}`)),
      true,
      "bytes copied to dedicated quarantine bucket",
    );
    assert.ok(mediaPurgeCalls >= 1, "first-pass media CDN Cache-Tag purge fired");

    // Inventory inspection MUST NOT count the revoked projection tombstone as dangling!
    const snapshot = await inspectAttachmentArtifactInventory(db, {
      evidenceSource: "test",
      sourceRevision: "test",
      scopeServerId: server.id,
      attachmentStorage: activeStorage,
      cdnStorage: null,
    });
    assert.equal(snapshot.danglingProjectionCount, 0);
  } finally {
    resetPublicCdnPurgeForTests();
    resetStorageForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
