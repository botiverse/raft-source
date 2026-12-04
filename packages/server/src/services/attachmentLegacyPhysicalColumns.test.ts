import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import type { Database } from "../db/index";
import { migratePglite } from "../db/pgliteMigrations";
import * as schema from "../db/schema";
import { attachmentObjects, channels, messages, servers, users } from "../db/schema";
import { linkAttachmentsToMessageWithExecutor } from "./attachmentLinkingService";
import {
  createIdempotentPendingAttachmentProjectionForExistingObjectWithExecutor,
  createIdempotentPendingAttachmentProjectionWithExecutor,
  createPendingAttachmentProjectionWithExecutor,
  type PendingAttachmentProjectionInput,
} from "./attachmentProjectionWriterService";
import { buildAttachmentTransferArtifactPlan, createAttachmentTransferIntent } from "./attachmentTransferIntentService";

// Storage step 2c: the physical metadata lives only on attachment_objects.
// Part A stopped writing the legacy copies on `attachments` (mime_type,
// size_bytes, storage_key, thumbnail_key, content_hash, width, height) and
// removed them from the model; part B dropped them from the database.
const LEGACY_COLUMNS = ["mime_type", "size_bytes", "storage_key", "thumbnail_key", "content_hash", "width", "height"] as const;

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "22222222-2222-4222-8222-222222222222";
const CHANNEL_ID = "33333333-3333-4333-8333-333333333333";
const MESSAGE_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-10-26T12:00:00.000Z");

async function fixture() {
  const client = new PGlite();
  await migratePglite(client);
  const db = drizzle(client, { schema }) as unknown as Database;
  await db.insert(users).values({ id: USER_ID, email: "storage-2c@slock.test", name: "storage-2c", passwordHash: "test" });
  await db.insert(servers).values({ id: SERVER_ID, name: "Storage 2c", slug: "storage-2c", ownerId: USER_ID });
  await db.insert(channels).values({ id: CHANNEL_ID, serverId: SERVER_ID, name: "storage-2c" });
  await db.insert(messages).values({ id: MESSAGE_ID, channelId: CHANNEL_ID, senderType: "user", senderId: USER_ID, content: "host" });
  return { client, db };
}

function upload(id: string): PendingAttachmentProjectionInput {
  return {
    id,
    objectId: randomUUID(),
    transferIntentId: randomUUID(),
    serverId: SERVER_ID,
    channelId: CHANNEL_ID,
    uploaderId: USER_ID,
    uploaderType: "user",
    filename: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 12,
    storageKey: `storage-2c/${id}`,
    thumbnailKey: `storage-2c/${id}.thumb`,
    contentHash: "c".repeat(64),
    width: 4,
    height: 3,
  };
}

async function plan(db: Database, value: PendingAttachmentProjectionInput): Promise<void> {
  await createAttachmentTransferIntent({
    id: value.transferIntentId,
    reservationId: value.id,
    objectId: value.objectId,
    serverId: value.serverId,
    channelId: value.channelId,
    uploaderId: value.uploaderId,
    uploaderType: value.uploaderType,
    filename: value.filename,
    mimeType: value.mimeType,
    declaredSizeBytes: value.sizeBytes,
    expiresAt: new Date(NOW.getTime() + 15 * 60 * 1000),
    artifacts: buildAttachmentTransferArtifactPlan(value),
  }, db, NOW);
}

async function attachmentColumns(db: Database): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'attachments'
     ORDER BY column_name
  `);
  return (result.rows as Array<{ column_name: string }>).map((row) => row.column_name);
}

test("the legacy physical columns and their index are gone from the database", async () => {
  const { client, db } = await fixture();
  try {
    const columns = await attachmentColumns(db);
    assert.ok(columns.includes("object_id") && columns.includes("filename"), "the projection columns stay");
    assert.deepEqual(columns.filter((column) => (LEGACY_COLUMNS as readonly string[]).includes(column)), []);
    const indexes = await db.execute(sql`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_attachments_content_hash'
    `);
    assert.deepEqual(indexes.rows, []);
  } finally {
    await client.close();
  }
});

test("every projection writer answers with the object's metadata", async () => {
  const { client, db } = await fixture();
  try {
    const plain = upload("55555555-5555-4555-8555-555555555551");
    const idempotent = upload("55555555-5555-4555-8555-555555555552");
    await plan(db, plain);
    await plan(db, idempotent);

    const created = await db.transaction((tx) => createPendingAttachmentProjectionWithExecutor(tx, plain, NOW));
    const replayable = await db.transaction((tx) => createIdempotentPendingAttachmentProjectionWithExecutor(tx, idempotent, NOW));
    const replayed = await db.transaction((tx) => createIdempotentPendingAttachmentProjectionWithExecutor(tx, idempotent, NOW));
    const shared = await db.transaction((tx) => createIdempotentPendingAttachmentProjectionForExistingObjectWithExecutor(tx, {
      id: "55555555-5555-4555-8555-555555555553",
      objectId: plain.objectId,
      serverId: SERVER_ID,
      channelId: CHANNEL_ID,
      uploaderId: "external-actor",
      uploaderType: "external_projection",
      filename: "shared.png",
      mimeType: plain.mimeType,
      sizeBytes: plain.sizeBytes,
      contentHash: plain.contentHash!,
    }, NOW));
    const [linked] = await db.transaction((tx) => linkAttachmentsToMessageWithExecutor(tx, [plain.id], MESSAGE_ID, USER_ID, "new", NOW));

    const projections = await db.execute(sql`SELECT id::text AS id FROM attachments ORDER BY id`);
    assert.deepEqual(projections.rows, [
      { id: plain.id },
      { id: idempotent.id },
      { id: "55555555-5555-4555-8555-555555555553" },
    ]);

    const metadata = (value: PendingAttachmentProjectionInput) => ({
      storageKey: value.storageKey,
      thumbnailKey: value.thumbnailKey,
      contentHash: value.contentHash,
      mimeType: value.mimeType,
      sizeBytes: value.sizeBytes,
      width: value.width,
      height: value.height,
    });
    const pick = (row: Record<string, unknown>) => Object.fromEntries(
      ["storageKey", "thumbnailKey", "contentHash", "mimeType", "sizeBytes", "width", "height"].map((key) => [key, row[key]]),
    );
    assert.deepEqual(pick(created), metadata(plain));
    assert.deepEqual(pick(replayable), metadata(idempotent));
    assert.deepEqual(pick(replayed), metadata(idempotent), "a replay answers from the object too");
    assert.deepEqual(pick(shared), metadata(plain), "an occurrence of an existing object reads that object");
    assert.deepEqual(pick(linked!), metadata(plain), "the linked message attachment reads the object");
    assert.equal((await db.select().from(attachmentObjects)).length, 2);
  } finally {
    await client.close();
  }
});

test("a projection without an object cannot be stored", async () => {
  const { client, db } = await fixture();
  try {
    await assert.rejects(db.execute(sql`
      INSERT INTO attachments (id, channel_id, uploader_id, uploader_type, filename)
      VALUES (${randomUUID()}, ${CHANNEL_ID}, ${USER_ID}, 'user', 'orphan.png')
    `), (error: Error & { cause?: Error }) => /null value in column "object_id"/.test(error.cause?.message ?? error.message));
  } finally {
    await client.close();
  }
});
