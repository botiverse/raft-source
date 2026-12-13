import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { asServerId } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import {
  attachmentObjectArtifacts,
  attachmentObjectGcJobs,
  attachmentObjects,
  attachmentStorageArtifacts,
  attachments,
  channels,
  messages,
  users,
} from "../db/schema";
import { attachmentQuarantineGcEnqueueFailuresTotal } from "../metrics";
import { createServer } from "../services/serverService";
import { addAttachmentObjectHoldWithExecutor } from "../services/attachmentObjectHoldService";
import {
  enqueueUnheldObjectsForQuarantineGcWithExecutor,
  runAttachmentLifecycleSweep,
} from "../services/attachmentLifecycleService";
import { revokeAttachmentProjection } from "../services/attachmentProjectionRevocationService";
import {
  __setAttachmentQuarantineStorageForTests,
  __setStorageForTests,
  resetStorageForTests,
} from "../services/storageService";
import {
  __setMediaCdnTwoPassSchedulerForTests,
  __setPublicCdnPurgeFetchForTests,
  resetPublicCdnPurgeForTests,
} from "../services/cloudflareCachePurge";
import {
  parseBackfillUnheldArgs,
  runBackfillUnheldAttachmentsToGc,
} from "../../scripts/backfill-unheld-attachments-to-gc";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const VALID_APPLY_ENV: NodeJS.ProcessEnv = {
  ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: "1",
  S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-quarantine-14d",
  S3_ATTACHMENT_QUARANTINE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: "ak",
  S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: "sk",
  CF_MEDIA_ZONE_ID: "0123456789abcdef0123456789abcdef",
  CF_MEDIA_PURGE_TOKEN: "test-media-purge-token",
};

test("parseBackfillUnheldArgs parses defaults, flags, and rejects invalid inputs", () => {
  assert.deepEqual(parseBackfillUnheldArgs([]), {
    apply: false,
    skipSharedKeys: false,
    olderThanMinutes: 60,
    batchSize: 20,
    batchDelayMs: 60_000,
  });
  assert.deepEqual(
    parseBackfillUnheldArgs([
      "--apply",
      "--skip-shared-keys",
      "--expect-candidates", "12",
      "--older-than-minutes", "30",
      "--batch-size", "25",
      "--limit", "10",
      "--batch-delay-ms", "5",
    ]),
    {
      apply: true,
      skipSharedKeys: true,
      expectCandidates: 12,
      olderThanMinutes: 30,
      batchSize: 25,
      limit: 10,
      batchDelayMs: 5,
    },
  );
  assert.throws(() => parseBackfillUnheldArgs(["--batch-size", "0"]), /between 1 and 500/);
  assert.throws(() => parseBackfillUnheldArgs(["--limit", "0"]), /positive integer/);
  assert.throws(() => parseBackfillUnheldArgs(["--unknown"]), /Unknown argument/);
});

test("backfill-unheld-attachments-to-gc dry-run, fail-closed guards, legacy artifact convergence, and full GC sweep", async ({ app: _app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `backfill-unheld-${randomUUID()}@slock.test`,
    name: `backfill-unheld-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  assert.ok(owner);
  const server = await createServer("Backfill Unheld", `backfill-unheld-${randomUUID()}`, owner.id);
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: `backfill-ch-${randomUUID()}`,
    type: "channel",
  }).returning();
  assert.ok(channel);
  const [msg] = await db.insert(messages).values({
    channelId: channel.id,
    senderType: "user",
    senderId: owner.id,
    content: "still referenced",
  }).returning();
  assert.ok(msg);

  const now = new Date("2026-12-06T08:00:00.000Z");
  const oldUnheldAt = new Date("2026-12-05T08:00:00.000Z");
  const recentUnheldAt = new Date("2026-12-06T07:45:00.000Z"); // within 60m safety margin

  // 1. Eligible legacy object (unheld_since > 60m ago, NO attachment_object_artifacts rows yet, has private thumb).
  const legacyObjId = randomUUID();
  const legacyKey = `attachments/v2/${server.id}/server/${legacyObjId}/old.png`;
  const legacyThumbKey = `attachments/v2/thumbs/${server.id}/${legacyObjId}.webp`;
  await db.insert(attachmentObjects).values({
    id: legacyObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: legacyKey,
    thumbnailKey: legacyThumbKey,
    mimeType: "image/png",
    sizeBytes: 11,
    lifecycleState: "active",
    unheldSince: oldUnheldAt,
  });

  // 2. Second eligible older object (to verify --limit canary batching).
  const secondObjId = randomUUID();
  const secondKey = `attachments/v2/${server.id}/server/${secondObjId}/second.txt`;
  await db.insert(attachmentObjects).values({
    id: secondObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: secondKey,
    mimeType: "text/plain",
    sizeBytes: 6,
    lifecycleState: "active",
    unheldSince: new Date("2026-12-05T09:00:00.000Z"),
  });

  // 3. Recent unheld object (newer than 60m cutoff -> must be ignored).
  const recentObjId = randomUUID();
  await db.insert(attachmentObjects).values({
    id: recentObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: `attachments/v2/${server.id}/server/${recentObjId}/recent.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
    lifecycleState: "active",
    unheldSince: recentUnheldAt,
  });

  // 4. Anomaly object: unheld_since set, but still has an active unrevoked projection -> must NOT be enqueued.
  const stillReferencedObjId = randomUUID();
  await db.insert(attachmentObjects).values({
    id: stillReferencedObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: `attachments/v2/${server.id}/server/${stillReferencedObjId}/live.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
    lifecycleState: "active",
    unheldSince: new Date("2026-12-05T10:00:00.000Z"),
  });
  await db.insert(attachments).values({
    objectId: stillReferencedObjId,
    messageId: msg.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    filename: "live.txt",
  });

  // 5. Held active object (unheld_since NULL) -> never a candidate.
  const heldObjId = randomUUID();
  await db.insert(attachmentObjects).values({
    id: heldObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: `attachments/v2/${server.id}/server/${heldObjId}/held.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
    lifecycleState: "active",
  });
  await addAttachmentObjectHoldWithExecutor(db, {
    holderType: "attachment",
    holderId: randomUUID(),
    objectId: heldObjId,
  });

  // Dry run: counts accurately without mutating anything.
  const dryRun = await runBackfillUnheldAttachmentsToGc({
    db,
    options: parseBackfillUnheldArgs([]),
    now,
  });
  assert.equal(dryRun.mode, "dry-run");
  assert.equal(dryRun.totalCandidates, 3);
  assert.equal(dryRun.candidatesMissingArtifacts, 3);
  assert.equal(dryRun.candidatesStillReferencedOrHeld, 1);
  assert.equal(dryRun.candidatesSharingKeyWithLiveRow, 0);
  assert.equal(dryRun.eligibleForGc, 2);
  assert.equal(dryRun.enqueued, 0);

  // Guard 1: refuses --apply when env is incomplete (e.g. missing CF_MEDIA_*).
  await assert.rejects(
    () => runBackfillUnheldAttachmentsToGc({
      db,
      options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "3"]),
      env: { ...VALID_APPLY_ENV, CF_MEDIA_PURGE_TOKEN: "" },
      now,
    }),
    /Refusing --apply/,
  );

  // Guard 2: refuses --apply without --expect-candidates.
  await assert.rejects(
    () => runBackfillUnheldAttachmentsToGc({
      db,
      options: parseBackfillUnheldArgs(["--apply"]),
      env: VALID_APPLY_ENV,
      now,
    }),
    /--expect-candidates/,
  );

  // Guard 3: refuses --apply when totalCandidates > --expect-candidates.
  await assert.rejects(
    () => runBackfillUnheldAttachmentsToGc({
      db,
      options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "2"]),
      env: VALID_APPLY_ENV,
      now,
    }),
    /exceeding --expect-candidates 2/,
  );

  // Canary --apply --limit 1: claims only the oldest object (legacyObjId) and converges its artifacts.
  const canary = await runBackfillUnheldAttachmentsToGc({
    db,
    options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "3", "--limit", "1"]),
    env: VALID_APPLY_ENV,
    now,
  });
  assert.equal(canary.processedCandidates, 1);
  assert.equal(canary.enqueued, 1);
  assert.equal(canary.skippedStillReferencedOrClaimed, 0);

  const [legacyAfterCanary] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, legacyObjId));
  assert.equal(legacyAfterCanary?.lifecycleState, "gc_pending");
  const legacyArtifactLinks = await db.select().from(attachmentObjectArtifacts).where(eq(attachmentObjectArtifacts.objectId, legacyObjId));
  assert.equal(legacyArtifactLinks.length, 2, "converged both original and thumbnail artifact rows");
  const [secondAfterCanary] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, secondObjId));
  assert.equal(secondAfterCanary?.lifecycleState, "active", "untouched by --limit 1 canary");

  // Full apply over remaining 2 candidates (secondObjId eligible + stillReferencedObjId skipped).
  const full = await runBackfillUnheldAttachmentsToGc({
    db,
    options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "2", "--batch-size", "1", "--batch-delay-ms", "0"]),
    env: VALID_APPLY_ENV,
    now,
  });
  assert.equal(full.processedCandidates, 2);
  assert.equal(full.enqueued, 1);
  assert.equal(full.skippedStillReferencedOrClaimed, 1);

  const [stillRefRow] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, stillReferencedObjId));
  assert.equal(stillRefRow?.lifecycleState, "active", "referenced object MUST remain active");
  const [recentRow] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, recentObjId));
  assert.equal(recentRow?.lifecycleState, "active", "recent unheld object MUST remain active");

  // Verify the server GC sweep drains the backfilled legacy object (original + thumb) cleanly without ARTIFACT_INVENTORY_MISSING.
  const activeObjects = new Map<string, Buffer>([
    [legacyKey, Buffer.from("legacy-orig")],
    [legacyThumbKey, Buffer.from("legacy-thumb")],
    [secondKey, Buffer.from("second")],
  ]);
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
      return data ? { sizeBytes: data.byteLength, contentType: "application/octet-stream", etag: null } : null;
    },
  };
  const quarantineStorage = {
    async put(key: string, data: Buffer) { quarantineObjects.set(key, Buffer.from(data)); },
    async get(key: string) { return Readable.from([quarantineObjects.get(key) ?? Buffer.alloc(0)]); },
    async delete(key: string) { quarantineObjects.delete(key); },
  };

  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(VALID_APPLY_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  const purgeBatches: string[][] = [];
  const scheduledPass2: Array<() => void> = [];
  __setStorageForTests(activeStorage);
  __setAttachmentQuarantineStorageForTests(quarantineStorage);
  __setMediaCdnTwoPassSchedulerForTests((fn) => scheduledPass2.push(fn));
  __setPublicCdnPurgeFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { tags?: string[] };
    purgeBatches.push(body.tags ?? []);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });

  try {
    await runAttachmentLifecycleSweep({ now });
    const [legacyFinal] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, legacyObjId));
    const [secondFinal] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, secondObjId));
    assert.equal(legacyFinal?.lifecycleState, "deleted");
    assert.equal(secondFinal?.lifecycleState, "deleted");
    assert.equal(activeObjects.size, 0, "all original + thumbnail active bytes deleted");
    assert.equal(quarantineObjects.size, 3, "all 3 artifacts copied to quarantine");

    // Cross-object batching across both objects (3 artifacts total):
    // Pass #1 sends 1 single request with all 3 tags; Pass #2 schedules 1 single timer with all 3 tags.
    assert.equal(purgeBatches.length, 1, "Pass #1 MUST batch all 3 artifacts across 2 objects into 1 request");
    assert.equal(purgeBatches[0]?.length, 3);
    assert.equal(scheduledPass2.length, 1, "Pass #2 MUST schedule 1 single batched timer");
    scheduledPass2[0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(purgeBatches.length, 2);
    assert.equal(purgeBatches[1]?.length, 3);

    const remainingJobs = await db.select().from(attachmentObjectGcJobs).where(eq(attachmentObjectGcJobs.objectId, legacyObjId));
    assert.equal(remainingJobs[0]?.state, "completed");
  } finally {
    resetPublicCdnPurgeForTests();
    resetStorageForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("shared storage_key across two legacy objects without artifact rows: backfill detects/skips and sibling convergence preserves live file across GC sweep", async ({ app: _app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `shared-key-${randomUUID()}@slock.test`,
    name: `shared-key-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  assert.ok(owner);
  const server = await createServer("Shared Key", `shared-key-${randomUUID()}`, owner.id);
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: `shared-ch-${randomUUID()}`,
    type: "channel",
  }).returning();
  assert.ok(channel);
  const [liveMsg] = await db.insert(messages).values({
    channelId: channel.id,
    senderType: "user",
    senderId: owner.id,
    content: "live sibling message",
  }).returning();
  assert.ok(liveMsg);

  const now = new Date("2026-12-06T08:00:00.000Z");
  const oldUnheldAt = new Date("2026-12-05T08:00:00.000Z");
  const sharedStorageKey = `attachments/v2/${server.id}/server/${randomUUID()}/shared.pdf`;

  // Legacy object A: unheld, NO attachment_object_artifacts row.
  const unheldObjId = randomUUID();
  await db.insert(attachmentObjects).values({
    id: unheldObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: sharedStorageKey,
    mimeType: "application/pdf",
    sizeBytes: 12,
    lifecycleState: "active",
    unheldSince: oldUnheldAt,
  });

  // Legacy object B: LIVE (active + linked attachment + hold), shares EXACT SAME storageKey, ALSO has NO attachment_object_artifacts row.
  const liveObjId = randomUUID();
  await db.insert(attachmentObjects).values({
    id: liveObjId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey: sharedStorageKey,
    mimeType: "application/pdf",
    sizeBytes: 12,
    lifecycleState: "active",
  });
  const [liveProj] = await db.insert(attachments).values({
    objectId: liveObjId,
    messageId: liveMsg.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    filename: "shared.pdf",
  }).returning();
  assert.ok(liveProj);
  await addAttachmentObjectHoldWithExecutor(db, {
    holderType: "attachment",
    holderId: liveProj.id,
    objectId: liveObjId,
  });

  // 1. Dry-run reports candidatesSharingKeyWithLiveRow === 1 and eligibleForGc === 0.
  const dryRun = await runBackfillUnheldAttachmentsToGc({
    db,
    options: parseBackfillUnheldArgs([]),
    now,
  });
  assert.equal(dryRun.totalCandidates, 1);
  assert.equal(dryRun.candidatesSharingKeyWithLiveRow, 1);
  assert.equal(dryRun.eligibleForGc, 0);

  // 2. Default --apply refuses when candidatesSharingKeyWithLiveRow > 0.
  await assert.rejects(
    () => runBackfillUnheldAttachmentsToGc({
      db,
      options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "1"]),
      env: VALID_APPLY_ENV,
      now,
    }),
    /sharing a physical key with another active object/,
  );

  // 3. --apply --skip-shared-keys skips A and counts skippedSharingKeyWithLiveRow === 1.
  const skippedRun = await runBackfillUnheldAttachmentsToGc({
    db,
    options: parseBackfillUnheldArgs(["--apply", "--expect-candidates", "1", "--skip-shared-keys"]),
    env: VALID_APPLY_ENV,
    now,
  });
  assert.equal(skippedRun.enqueued, 0);
  assert.equal(skippedRun.skippedSharingKeyWithLiveRow, 1);

  // 4. Online defense-in-depth: even if A is enqueued directly via
  //    enqueueUnheldObjectsForQuarantineGcWithExecutor while NEITHER A nor B has
  //    prior artifact rows, sibling B's ownership is converged in the same tx so
  //    GC sweep sees activeSibling=B and NEVER deletes the live file!
  const queued = await db.transaction((tx) =>
    enqueueUnheldObjectsForQuarantineGcWithExecutor(tx, [unheldObjId], now, VALID_APPLY_ENV),
  );
  assert.deepEqual(queued, [unheldObjId]);

  const liveSiblingArtifacts = await db
    .select()
    .from(attachmentObjectArtifacts)
    .where(eq(attachmentObjectArtifacts.objectId, liveObjId));
  assert.equal(liveSiblingArtifacts.length, 1, "live legacy sibling MUST have its artifact ownership converged");

  const activeObjects = new Map<string, Buffer>([[sharedStorageKey, Buffer.from("live-pdf-bin")]]);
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

  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(VALID_APPLY_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  __setStorageForTests(activeStorage);
  __setAttachmentQuarantineStorageForTests(quarantineStorage);
  __setPublicCdnPurgeFetchForTests(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));

  try {
    await runAttachmentLifecycleSweep({ now });
    assert.equal(activeObjects.has(sharedStorageKey), true, "live sibling's file MUST still exist after GC sweep");
    assert.equal(quarantineObjects.size, 0, "shared active file MUST NOT be moved/deleted");
    const [job] = await db.select().from(attachmentObjectGcJobs).where(eq(attachmentObjectGcJobs.objectId, unheldObjId));
    assert.equal(job?.state, "blocked");
    assert.equal(job?.lastErrorClass, "ARTIFACT_STILL_SHARED");
  } finally {
    resetPublicCdnPurgeForTests();
    resetStorageForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("artifact ownership conflict during GC enqueue rolls back only the object savepoint so user revocation still succeeds and object stays active with unheld_since", async ({ app: _app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `conflict-sp-${randomUUID()}@slock.test`,
    name: `conflict-sp-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  assert.ok(owner);
  const server = await createServer("Conflict Savepoint", `conflict-sp-${randomUUID()}`, owner.id);
  const [channel] = await db.insert(channels).values({
    serverId: server.id,
    name: `conflict-ch-${randomUUID()}`,
    type: "channel",
  }).returning();
  assert.ok(channel);
  const [message] = await db.insert(messages).values({
    channelId: channel.id,
    senderType: "user",
    senderId: owner.id,
    content: "delete me even if artifact ownership conflicts",
  }).returning();
  assert.ok(message);

  const objectId = randomUUID();
  const storageKey = `attachments/v2/${server.id}/server/${objectId}/real.pdf`;
  const conflictingKey = `attachments/v2/${server.id}/server/${objectId}/conflicting.pdf`;
  await db.insert(attachmentObjects).values({
    id: objectId,
    originServerId: server.id,
    uploaderId: owner.id,
    uploaderType: "user",
    storageKey,
    mimeType: "application/pdf",
    sizeBytes: 10,
    lifecycleState: "active",
  });
  // Seed a conflicting original artifact ownership row so ensureAttachmentArtifactOwnershipWithExecutor throws.
  const [conflictingArtifact] = await db.insert(attachmentStorageArtifacts).values({
    backend: "attachment",
    storageKey: conflictingKey,
    availabilityState: "unverified",
  }).returning();
  assert.ok(conflictingArtifact);
  await db.insert(attachmentObjectArtifacts).values({
    objectId,
    artifactId: conflictingArtifact.id,
    role: "original",
  });
  const [projection] = await db.insert(attachments).values({
    objectId,
    messageId: message.id,
    channelId: channel.id,
    uploaderId: owner.id,
    uploaderType: "user",
    filename: "real.pdf",
  }).returning();
  assert.ok(projection);
  await addAttachmentObjectHoldWithExecutor(db, {
    holderType: "attachment",
    holderId: projection.id,
    objectId,
  });

  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(VALID_APPLY_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }

  const beforeMetric = (await attachmentQuarantineGcEnqueueFailuresTotal.get()).values
    .find((v) => v.labels.reason === "ownership_conflict")?.value ?? 0;

  try {
    // User revokes/deletes the attachment — MUST succeed despite the ownership conflict!
    const result = await revokeAttachmentProjection({
      projectionId: projection.id,
      requestServerId: asServerId(server.id),
      actor: { type: "user", id: owner.id },
      reason: "user_deleted",
      authorize: async () => true,
    });
    assert.ok(result.revokedAt, "projection revocation MUST succeed");

    const [revokedProjection] = await db.select().from(attachments).where(eq(attachments.id, projection.id));
    assert.ok(revokedProjection?.revokedAt, "projection MUST remain revoked in DB");

    // Savepoint rollback leaves the object active with unheld_since intact (NOT gc_pending).
    const [objAfter] = await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, objectId));
    assert.equal(objAfter?.lifecycleState, "active");
    assert.equal(objAfter?.gcToken, null);
    assert.equal(objAfter?.gcStartedAt, null);
    assert.ok(objAfter?.unheldSince, "unheld_since MUST remain set so backfill/operator can see it");

    const jobs = await db.select().from(attachmentObjectGcJobs).where(eq(attachmentObjectGcJobs.objectId, objectId));
    assert.equal(jobs.length, 0, "rolled-back savepoint MUST leave zero GC jobs");

    const afterMetric = (await attachmentQuarantineGcEnqueueFailuresTotal.get()).values
      .find((v) => v.labels.reason === "ownership_conflict")?.value ?? 0;
    assert.equal(afterMetric, beforeMetric + 1);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("runAttachmentLifecycleSweep flushes Pass #1 incrementally every 30 tags during the sweep instead of waiting until the end", async ({ app: _app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `incr-purge-${randomUUID()}@slock.test`,
    name: `incr-purge-${randomUUID()}`,
    passwordHash: "test-only",
    emailVerified: true,
  }).returning();
  assert.ok(owner);
  const server = await createServer("Incremental Purge", `incr-purge-${randomUUID()}`, owner.id);

  const now = new Date("2026-12-06T08:30:00.000Z");
  const oldUnheldAt = new Date("2026-12-05T08:30:00.000Z");
  const activeObjects = new Map<string, Buffer>();
  const quarantineObjects = new Map<string, Buffer>();
  const objectIds: string[] = [];

  // Seed 31 unheld objects (1 original artifact each = 31 tags total).
  for (let i = 0; i < 31; i += 1) {
    const id = randomUUID();
    const key = `attachments/v2/${server.id}/server/${id}/file-${i}.bin`;
    objectIds.push(id);
    activeObjects.set(key, Buffer.from(`b-${i}`));
    await db.insert(attachmentObjects).values({
      id,
      originServerId: server.id,
      uploaderId: owner.id,
      uploaderType: "user",
      storageKey: key,
      mimeType: "application/octet-stream",
      sizeBytes: 4,
      lifecycleState: "active",
      unheldSince: oldUnheldAt,
    });
  }

  await db.transaction((tx) =>
    enqueueUnheldObjectsForQuarantineGcWithExecutor(tx, objectIds, now, VALID_APPLY_ENV),
  );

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
      return data ? { sizeBytes: data.byteLength, contentType: "application/octet-stream", etag: null } : null;
    },
  };
  const quarantineStorage = {
    async put(key: string, data: Buffer) { quarantineObjects.set(key, Buffer.from(data)); },
    async get(key: string) { return Readable.from([quarantineObjects.get(key) ?? Buffer.alloc(0)]); },
    async delete(key: string) { quarantineObjects.delete(key); },
  };

  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(VALID_APPLY_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }

  const pass1Batches: number[] = [];
  const scheduledPass2: Array<() => void> = [];
  let pass1BatchesBeforeJob31 = -1;
  let leasedCount = 0;

  __setStorageForTests(activeStorage);
  __setAttachmentQuarantineStorageForTests(quarantineStorage);
  __setMediaCdnTwoPassSchedulerForTests((fn) => scheduledPass2.push(fn));
  __setPublicCdnPurgeFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { tags?: string[] };
    pass1Batches.push(body.tags?.length ?? 0);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });

  try {
    const result = await runAttachmentLifecycleSweep({
      now,
      hooks: {
        afterGcJobLease: async () => {
          leasedCount += 1;
          if (leasedCount === 31) {
            pass1BatchesBeforeJob31 = pass1Batches.length;
          }
        },
      },
    });
    assert.equal(result.gcCompleted, 31);
    assert.equal(
      pass1BatchesBeforeJob31,
      1,
      "the first 30-tag Pass #1 batch MUST flush BEFORE job #31 is even leased",
    );
    assert.deepEqual(pass1Batches, [30, 1], "Pass #1 flushed 30 mid-sweep + 1 remainder in finally");
    assert.equal(scheduledPass2.length, 2, "Pass #2 scheduled once per flushed chunk (30 + 1)");
  } finally {
    resetPublicCdnPurgeForTests();
    resetStorageForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
