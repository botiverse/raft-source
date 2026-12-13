#!/usr/bin/env tsx
/**
 * One-off backfill script for Phase 2b Quarantine GC (#raft-architecture:#56):
 *
 * Online message deletions and projection revocations enqueue newly unheld
 * attachment objects once `ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED=1` is turned
 * on. Objects that lost their last holder BEFORE that switch was enabled still
 * sit in `attachment_objects` with `lifecycle_state = 'active'` and
 * `unheld_since IS NOT NULL`.
 *
 * This script scans those pre-existing unheld rows (dry-run by default) and,
 * with `--apply --expect-candidates <n>`, locks each batch `FOR UPDATE` and
 * enqueues genuinely unreferenced rows via
 * `enqueueUnheldObjectsForQuarantineGcWithExecutor` (which re-checks active
 * projections, pending reservations, and holds, and converges missing
 * `attachment_object_artifacts` rows for both the claimed object and every
 * non-deleted sibling sharing any of its storage/thumbnail/preview keys).
 * The server's periodic GC sweep then drains `attachment_object_gc_jobs`
 * through the normal Quarantine -> Active Delete -> Two-Pass Cache-Tag Purge
 * pipeline.
 *
 * Usage:
 *   # Dry run (read-only):
 *   pnpm --filter @botiverse/raft-server exec tsx scripts/backfill-unheld-attachments-to-gc.ts
 *
 *   # Apply (after reviewing dry-run counts and confirming Quarantine 14d lifecycle + CF_MEDIA_*):
 *   # Defaults (`--batch-size 20 --batch-delay-ms 60000`, <= 20 objects/min,
 *   # <= 60 tags/min worst-case at 3 tags/object) are paced for Cloudflare Free
 *   # tier's 5 req/min Cache-Tag purge quota (2 passes x 30 tags/req = 75 tags/min
 *   # ceiling), leaving headroom for live online message deletions.
 *   pnpm --filter @botiverse/raft-server exec tsx scripts/backfill-unheld-attachments-to-gc.ts \
 *     --apply --expect-candidates <dryRunTotalCandidates> [--skip-shared-keys] [--limit 50] [--batch-size 20] [--batch-delay-ms 60000] [--older-than-minutes 60]
 */
import { pathToFileURL } from "node:url";
import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { closeDatabase, initDatabase, type Database } from "../src/db/index";
import { attachmentObjects } from "../src/db/schema";
import { enqueueUnheldObjectsForQuarantineGcWithExecutor } from "../src/services/attachmentLifecycleService";
import { attachmentObjectHasHoldSql } from "../src/services/attachmentObjectHoldService";
import { isAttachmentUnheldQuarantineGcEnabled } from "../src/services/attachmentQuarantineService";
import { buildAttachmentTransferArtifactPlan } from "../src/services/attachmentTransferIntentService";

const DEFAULT_OLDER_THAN_MINUTES = 60;
// Paced for Cloudflare Free tier Tag Purge (5 req/min across Pass #1 + Pass #2
// = 75 tags/min ceiling; at up to 3 tags/object, 20 objects/min <= 60 tags/min
// leaves headroom for live online deletes).
export const DEFAULT_BACKFILL_BATCH_SIZE = 20;
export const DEFAULT_BACKFILL_BATCH_DELAY_MS = 60_000;
const MAX_BATCH_SIZE = 500;

export interface BackfillUnheldCliOptions {
  apply: boolean;
  expectCandidates?: number;
  skipSharedKeys: boolean;
  olderThanMinutes: number;
  batchSize: number;
  limit?: number;
  batchDelayMs: number;
}

export interface BackfillUnheldSummary {
  mode: "dry-run" | "apply";
  cutoffIso: string;
  olderThanMinutes: number;
  batchSize: number;
  limit: number | null;
  totalCandidates: number;
  candidatesMissingArtifacts: number;
  candidatesStillReferencedOrHeld: number;
  candidatesSharingKeyWithLiveRow: number;
  eligibleForGc: number;
  processedCandidates: number;
  enqueued: number;
  skippedStillReferencedOrClaimed: number;
  skippedSharingKeyWithLiveRow: number;
}

function parseNonNegativeInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return value;
}

export function parseBackfillUnheldArgs(argv: readonly string[]): BackfillUnheldCliOptions {
  const options: BackfillUnheldCliOptions = {
    apply: false,
    skipSharedKeys: false,
    olderThanMinutes: DEFAULT_OLDER_THAN_MINUTES,
    batchSize: DEFAULT_BACKFILL_BATCH_SIZE,
    batchDelayMs: DEFAULT_BACKFILL_BATCH_DELAY_MS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--skip-shared-keys") {
      options.skipSharedKeys = true;
    } else if (arg === "--expect-candidates") {
      options.expectCandidates = parseNonNegativeInt(argv[++i], "--expect-candidates");
    } else if (arg === "--older-than-minutes") {
      options.olderThanMinutes = parseNonNegativeInt(argv[++i], "--older-than-minutes");
    } else if (arg === "--batch-size") {
      const size = parseNonNegativeInt(argv[++i], "--batch-size");
      if (size < 1 || size > MAX_BATCH_SIZE) {
        throw new Error(`--batch-size must be between 1 and ${MAX_BATCH_SIZE}`);
      }
      options.batchSize = size;
    } else if (arg === "--limit") {
      const limit = parseNonNegativeInt(argv[++i], "--limit");
      if (limit < 1) {
        throw new Error("--limit must be a positive integer");
      }
      options.limit = limit;
    } else if (arg === "--batch-delay-ms") {
      options.batchDelayMs = parseNonNegativeInt(argv[++i], "--batch-delay-ms");
    } else if (arg === "--help" || arg === "-h") {
      console.log([
        "Usage: tsx scripts/backfill-unheld-attachments-to-gc.ts [options]",
        "  --apply                      Enqueue eligible unheld rows (dry-run by default)",
        "  --expect-candidates <n>      Required with --apply: abort if candidate count > n",
        "  --skip-shared-keys           With --apply: skip candidates sharing a key with another active row instead of aborting",
        `  --older-than-minutes <n>     Only include rows with unheld_since <= now - n min (default: ${DEFAULT_OLDER_THAN_MINUTES})`,
        `  --batch-size <n>             Rows locked per transaction (1..${MAX_BATCH_SIZE}, default: ${DEFAULT_BACKFILL_BATCH_SIZE}; Free-tier 5 req/min Tag Purge pace)`,
        "  --limit <n>                  Optional cap on rows processed in this run (for canary runs)",
        `  --batch-delay-ms <n>         Pause between batches in ms (default: ${DEFAULT_BACKFILL_BATCH_DELAY_MS}; <= 20 objects/min / <= 60 tags/min for CF Free tier)`,
      ].join("\n"));
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Find candidate IDs whose physical keys (storageKey, thumbnailKey, or derived
 * SVG raster preview key) are also referenced by another non-deleted
 * `attachment_objects` row (`other.id <> candidate.id AND lifecycle_state = 'active'`).
 * Note: `attachments.object_id` is NOT NULL in the schema and holds no key columns,
 * so every live attachment reference resolves through `attachment_objects`.
 */
async function findCandidatesSharingKeyWithActiveSibling(
  db: Database,
  candidates: ReadonlyArray<{ id: string; storageKey: string; thumbnailKey: string | null; mimeType: string }>,
): Promise<Set<string>> {
  const shared = new Set<string>();
  if (candidates.length === 0) return shared;

  const keyToCandidateIds = new Map<string, string[]>();
  const addKey = (key: string, candidateId: string) => {
    const list = keyToCandidateIds.get(key);
    if (list) list.push(candidateId);
    else keyToCandidateIds.set(key, [candidateId]);
  };

  for (const candidate of candidates) {
    const plan = buildAttachmentTransferArtifactPlan({
      storageKey: candidate.storageKey,
      thumbnailKey: candidate.thumbnailKey,
      mimeType: candidate.mimeType,
    });
    for (const item of plan) {
      addKey(item.storageKey, candidate.id);
    }
  }

  const lookupKeySet = new Set<string>(keyToCandidateIds.keys());
  for (const key of keyToCandidateIds.keys()) {
    if (key.startsWith("previews/")) lookupKeySet.add(`thumbs/${key.slice("previews/".length)}`);
    else if (key.startsWith("content/v2/previews/")) lookupKeySet.add(`content/v2/thumbs/${key.slice("content/v2/previews/".length)}`);
    else if (key.startsWith("attachments/v2/previews/")) lookupKeySet.add(`attachments/v2/thumbs/${key.slice("attachments/v2/previews/".length)}`);
  }
  const allKeys = [...lookupKeySet];
  const CHUNK_SIZE = 500;
  for (let start = 0; start < allKeys.length; start += CHUNK_SIZE) {
    const chunk = allKeys.slice(start, start + CHUNK_SIZE);
    const keyList = sql.join(chunk.map((k) => sql`${k}`), sql`, `);
    // Split into two separate indexable queries (no OR): storage_key and thumbnail_key.
    const byStorageKey = await db.execute(sql`
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state = 'active'
         AND storage_key IN (${keyList})
    `);
    const byThumbnailKey = await db.execute(sql`
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state = 'active'
         AND thumbnail_key IN (${keyList})
    `);
    const seenIds = new Set<string>();
    for (const row of [
      ...(byStorageKey.rows as Array<{
        id: string;
        storage_key: string;
        thumbnail_key: string | null;
        mime_type: string;
      }>),
      ...(byThumbnailKey.rows as Array<{
        id: string;
        storage_key: string;
        thumbnail_key: string | null;
        mime_type: string;
      }>),
    ]) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      const rowPlan = buildAttachmentTransferArtifactPlan({
        storageKey: row.storage_key,
        thumbnailKey: row.thumbnail_key,
        mimeType: row.mime_type,
      });
      for (const item of rowPlan) {
        const candidateIds = keyToCandidateIds.get(item.storageKey);
        if (!candidateIds) continue;
        for (const candidateId of candidateIds) {
          if (candidateId !== row.id) {
            shared.add(candidateId);
          }
        }
      }
    }
  }

  return shared;
}

export async function runBackfillUnheldAttachmentsToGc(params: {
  db: Database;
  options: BackfillUnheldCliOptions;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<BackfillUnheldSummary> {
  const env = params.env ?? process.env;
  const now = params.now ?? new Date();
  const { options } = params;

  if (options.apply) {
    if (!isAttachmentUnheldQuarantineGcEnabled(env)) {
      throw new Error(
        "Refusing --apply: ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED=1, complete S3_ATTACHMENT_QUARANTINE_*, and complete CF_MEDIA_* must all be configured.",
      );
    }
    if (options.expectCandidates === undefined) {
      throw new Error(
        "Refusing --apply without --expect-candidates <n> from an approved dry run.",
      );
    }
  }

  const cutoff = new Date(now.getTime() - options.olderThanMinutes * 60 * 1000);

  // Read-only candidate breakdown using the exact same eligibility criteria as
  // claimObjectGcIfUnreferencedWithExecutor (no active projection, no pending
  // reservation, no active hold).
  const statsRes = await params.db.execute(sql`
    SELECT
      COUNT(*)::int AS total_candidates,
      COUNT(*) FILTER (
        WHERE NOT EXISTS (
          SELECT 1 FROM attachment_object_artifacts aoa
           WHERE aoa.object_id = ao.id
        )
      )::int AS missing_artifacts,
      COUNT(*) FILTER (
        WHERE EXISTS (
          SELECT 1 FROM attachments a
           WHERE a.object_id = ao.id
             AND a.revoked_at IS NULL
             AND a.message_id IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM attachment_upload_reservations r
           WHERE r.object_id = ao.id
             AND r.state = 'pending'
        )
        OR ${attachmentObjectHasHoldSql(sql`ao.id`)}
      )::int AS still_referenced_or_held
    FROM attachment_objects ao
   WHERE ao.lifecycle_state = 'active'
     AND ao.unheld_since IS NOT NULL
     AND ao.unheld_since <= ${cutoff}
  `);

  const statsRow = (statsRes.rows as Array<{
    total_candidates: number;
    missing_artifacts: number;
    still_referenced_or_held: number;
  }>)[0];

  const totalCandidates = Number(statsRow?.total_candidates ?? 0);
  const candidatesMissingArtifacts = Number(statsRow?.missing_artifacts ?? 0);
  const candidatesStillReferencedOrHeld = Number(statsRow?.still_referenced_or_held ?? 0);

  const allCandidates = await params.db
    .select({
      id: attachmentObjects.id,
      storageKey: attachmentObjects.storageKey,
      thumbnailKey: attachmentObjects.thumbnailKey,
      mimeType: attachmentObjects.mimeType,
    })
    .from(attachmentObjects)
    .where(and(
      eq(attachmentObjects.lifecycleState, "active"),
      isNotNull(attachmentObjects.unheldSince),
      lte(attachmentObjects.unheldSince, cutoff),
    ))
    .orderBy(asc(attachmentObjects.unheldSince), asc(attachmentObjects.id));

  const sharedKeyCandidateIds = await findCandidatesSharingKeyWithActiveSibling(params.db, allCandidates);
  const candidatesSharingKeyWithLiveRow = sharedKeyCandidateIds.size;

  // Compute eligibleForGc as rows that are neither still-referenced/held nor sharing a key with another active row.
  const referencedRes = await params.db.execute(sql`
    SELECT ao.id::text AS id
      FROM attachment_objects ao
     WHERE ao.lifecycle_state = 'active'
       AND ao.unheld_since IS NOT NULL
       AND ao.unheld_since <= ${cutoff}
       AND (
         EXISTS (
           SELECT 1 FROM attachments a
            WHERE a.object_id = ao.id
              AND a.revoked_at IS NULL
              AND a.message_id IS NOT NULL
         )
         OR EXISTS (
           SELECT 1 FROM attachment_upload_reservations r
            WHERE r.object_id = ao.id
              AND r.state = 'pending'
         )
         OR ${attachmentObjectHasHoldSql(sql`ao.id`)}
       )
  `);
  const referencedIds = new Set((referencedRes.rows as Array<{ id: string }>).map((r) => r.id));
  const eligibleForGc = allCandidates.filter(
    (c) => !referencedIds.has(c.id) && !sharedKeyCandidateIds.has(c.id),
  ).length;

  if (!options.apply) {
    return {
      mode: "dry-run",
      cutoffIso: cutoff.toISOString(),
      olderThanMinutes: options.olderThanMinutes,
      batchSize: options.batchSize,
      limit: options.limit ?? null,
      totalCandidates,
      candidatesMissingArtifacts,
      candidatesStillReferencedOrHeld,
      candidatesSharingKeyWithLiveRow,
      eligibleForGc,
      processedCandidates: 0,
      enqueued: 0,
      skippedStillReferencedOrClaimed: 0,
      skippedSharingKeyWithLiveRow: 0,
    };
  }

  if (totalCandidates > options.expectCandidates!) {
    throw new Error(
      `Refusing --apply: found ${totalCandidates} candidate rows, exceeding --expect-candidates ${options.expectCandidates}. Re-run dry-run and verify database target.`,
    );
  }
  if (candidatesSharingKeyWithLiveRow > 0 && !options.skipSharedKeys) {
    throw new Error(
      `Refusing --apply: found ${candidatesSharingKeyWithLiveRow} candidate row(s) sharing a physical key with another active object. Inspect them first, or re-run with --skip-shared-keys to skip them safely.`,
    );
  }

  const targetCandidates = options.limit !== undefined
    ? allCandidates.slice(0, options.limit)
    : allCandidates;

  const idsToEnqueue: string[] = [];
  let skippedSharingKeyWithLiveRow = 0;
  for (const candidate of targetCandidates) {
    if (sharedKeyCandidateIds.has(candidate.id)) {
      skippedSharingKeyWithLiveRow += 1;
      continue;
    }
    idsToEnqueue.push(candidate.id);
  }

  let enqueued = 0;
  let skippedStillReferencedOrClaimed = 0;

  for (let offset = 0; offset < idsToEnqueue.length; offset += options.batchSize) {
    const batch = idsToEnqueue.slice(offset, offset + options.batchSize);
    const batchQueued = await params.db.transaction((tx) =>
      enqueueUnheldObjectsForQuarantineGcWithExecutor(tx, batch, now, env),
    );
    enqueued += batchQueued.length;
    skippedStillReferencedOrClaimed += batch.length - batchQueued.length;
    if (offset + options.batchSize < idsToEnqueue.length) {
      await sleep(options.batchDelayMs);
    }
  }

  return {
    mode: "apply",
    cutoffIso: cutoff.toISOString(),
    olderThanMinutes: options.olderThanMinutes,
    batchSize: options.batchSize,
    limit: options.limit ?? null,
    totalCandidates,
    candidatesMissingArtifacts,
    candidatesStillReferencedOrHeld,
    candidatesSharingKeyWithLiveRow,
    eligibleForGc,
    processedCandidates: targetCandidates.length,
    enqueued,
    skippedStillReferencedOrClaimed,
    skippedSharingKeyWithLiveRow,
  };
}

async function main(): Promise<void> {
  const options = parseBackfillUnheldArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }
  const db = await initDatabase(databaseUrl, undefined, { log: () => {} });
  try {
    const summary = await runBackfillUnheldAttachmentsToGc({ db, options });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await closeDatabase();
  }
}

const isDirectEntry = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]!).href;
if (isDirectEntry) {
  main().catch((err) => {
    console.error("[backfill-unheld-attachments-to-gc] Failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
