/**
 * Retention for the message text an IM bridge outbound delivery keeps in its
 * frozen render snapshot (external_outbound_deliveries.render_snapshot;
 * #botiverse-raft-IM-bridge:#75, Tenny #raft-architecture:#44 615b3258 and
 * #75 c15c279a). Slack and Feishu rows alike.
 *
 * - Final states: accepted and skipped (the only final states written), and
 *   revoked and not_queued (allowed by the schema, never written, never
 *   leave). dead, quarantined and outcome_unknown can still be retried,
 *   skipped or recovered by a person, so they are never cleared; the backlog
 *   gauges show whether they pile up.
 * - A final row is cleared 7 days after its last change (updated_at), once its
 *   queue's cursor has passed it (peng, #75 90df72fd: the worker re-reads a
 *   final head's snapshot to recover the cursor, so a head keeps it). A card
 *   message's delivery (messages.action_metadata kind `message-card`) also
 *   waits until 21 days after the message was sent: the card can be updated
 *   for 14 days (MESSAGE_CARD_LIMITS.updateWindowDays), and each update
 *   re-reads this snapshot to edit the Slack copy (slackCardEditWorkerService).
 * - Clearing rewrites the snapshot (a non-object one: to `{}`) to an allowlist of non-text keys
 *   (RETAINED_SNAPSHOT_KEYS) and sets render_snapshot_cleared_at. Text, author
 *   name, mention handles and attachment names go, along with any key a later
 *   snapshot schema adds. bindingAuthority stays: the inbound echo check
 *   (externalMessageReceiptScope.ts) and the 0500 attachment plan trigger
 *   match rows by it. id, state, digest and every timestamp are kept;
 *   updated_at is not touched.
 * - A cleared row fails closed everywhere: the contract readers reject it
 *   (the send worker blocks with invalid_frozen_snapshot, which it never
 *   reaches: a CHECK keeps a cleared row final), the attachment fallback's
 *   digest no longer matches, and a card edit ends as `original_expired`
 *   (also when the clear commits while the edit is being prepared: its I/O
 *   admission rereads the row under a share lock).
 *
 * Bounded batches under a short lock_timeout, rows taken FOR UPDATE SKIP
 * LOCKED, one replica at a time (a transaction advisory lock, as the other
 * retention sweeps). Idempotent: a cleared row leaves the candidate index.
 * Logs and traces carry counts only, never message text.
 */
import { sql } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";

import { getDb, type Database, type DatabaseExecutor } from "../db/index";
import { externalDeliveryPartitions, externalOutboundDeliveries, messages } from "../db/schema";
import {
  externalOutboundRenderSnapshotClearedTotal,
  externalOutboundUnfinishedOldestAgeSeconds,
  externalOutboundUnfinishedOver30d,
} from "../metrics";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { markSlackAttachmentPlanWriter } from "./slackAttachmentFallbackProtocol";

const DAY_MS = 24 * 60 * 60_000;
/** A final delivery keeps its text this long after its last change. */
export const EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_MS = 7 * DAY_MS;
/** A card message's delivery keeps its text at least this long after the message was sent (14-day update window + 7). */
export const EXTERNAL_OUTBOUND_CARD_SNAPSHOT_RETENTION_MS = 21 * DAY_MS;
export const EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_BATCH_SIZE = 100;
/** One hourly tick stops starting batches after this long. */
export const EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_BUDGET_MS = 20_000;
const PAUSE_MS = 100;
const UNFINISHED_BACKLOG_AGE_MS = 30 * DAY_MS;

/**
 * The snapshot keys a cleared row keeps: identifiers, coordinates and the
 * binding authority. Everything else (sanitizedText, authorName,
 * authorPresentation, externalMentions, raftMentionSubstitutions,
 * attachments, Feishu's feishuMentions, ...) is dropped.
 */
export const RETAINED_SNAPSHOT_KEYS = [
  "schema",
  "sourceMessageId",
  "sourceMessageSeq",
  "canonicalConversationId",
  "level",
  "canonicalRootMessageId",
  "sourcePermalink",
  "senderType",
  "senderId",
  "bindingAuthority",
  "enqueueRuntimeRevision",
] as const;

/** States no automatic or human step moves a delivery out of. Literal SQL: the candidate index's predicate must match. */
const FINAL_STATES_SQL = sql.raw(`('accepted', 'skipped', 'revoked', 'not_queued')`);
/** States only a person (retry, skip, recovery) can finish. */
const UNFINISHED_STATES = ["dead", "quarantined", "outcome_unknown"] as const;
const PROVIDERS = ["slack", "feishu"] as const;

function providerLabel(value: unknown): string {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value) ? value : "unknown";
}

export interface ExternalOutboundSnapshotRetentionResult {
  cleared: number;
  batches: number;
  durationMs: number;
  /** Another replica held the lock. */
  yielded: boolean;
}

/** One batch, in its own transaction; null when another replica holds the lock. */
async function clearBatch(db: Database, input: { now: Date; batchSize: number }): Promise<Array<{ provider: string }> | null> {
  const cutoff = new Date(input.now.getTime() - EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_MS);
  const cardCutoff = new Date(input.now.getTime() - EXTERNAL_OUTBOUND_CARD_SNAPSHOT_RETENTION_MS);
  const retainedKeys = sql`ARRAY[${sql.join(RETAINED_SNAPSHOT_KEYS.map((key) => sql`${key}`), sql`, `)}]::text[]`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    const lock = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('external_outbound_deliveries.snapshot_retention')) AS locked`,
    );
    if (!lock.rows[0]?.locked) return null;
    // A row with a Slack attachment plan may be written only by a writer that knows plans (0500's fence); this
    // one touches neither the plan nor any column the fence protects.
    await markSlackAttachmentPlanWriter(tx);
    const rows = await tx.execute<{ provider: string | null }>(sql`
      UPDATE ${externalOutboundDeliveries} d SET
        -- A snapshot that is not a JSON object (the column allows any JSON; a historical row) keeps nothing.
        render_snapshot = CASE WHEN jsonb_typeof(d.render_snapshot) = 'object' THEN coalesce(
          (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(d.render_snapshot) e WHERE e.key = ANY(${retainedKeys})),
          '{}'::jsonb) ELSE '{}'::jsonb END,
        render_snapshot_cleared_at = ${input.now}
      WHERE d.id IN (
        SELECT c.id FROM ${externalOutboundDeliveries} c
        JOIN ${messages} m ON m.id = c.source_message_id
        WHERE c.render_snapshot_cleared_at IS NULL AND c.state IN ${FINAL_STATES_SQL}
          AND c.updated_at < ${cutoff}
          AND ((m.action_metadata ->> 'kind') IS DISTINCT FROM 'message-card' OR m.created_at < ${cardCutoff})
          -- Only a row its queue's cursor has passed: a final row still at the head is read again by the
          -- worker (accepted cursor recovery checks the snapshot against its link; a deleted destination's
          -- cleanup checks its authority) before the cursor moves past it. The cursor only moves forward.
          AND EXISTS (
            SELECT 1 FROM ${externalDeliveryPartitions} p
            WHERE p.binding_id = c.binding_id AND p.binding_epoch = c.binding_epoch
              AND p.cursor_position >= c.partition_position)
        ORDER BY c.updated_at, c.id
        LIMIT ${input.batchSize}
        FOR UPDATE OF c SKIP LOCKED)
      RETURNING d.render_snapshot #>> '{bindingAuthority,provider}' AS provider`);
    return rows.rows.map((row) => ({ provider: providerLabel(row.provider) }));
  });
}

/**
 * The backlog gauges: per provider and state, the oldest delivery only a
 * person can finish and how many are older than 30 days. A plain read on
 * every replica (the state index; these states hold few rows).
 */
export async function sampleExternalOutboundUnfinishedBacklog(executor: DatabaseExecutor, now: Date): Promise<void> {
  const over = new Date(now.getTime() - UNFINISHED_BACKLOG_AGE_MS);
  const states = sql.join(UNFINISHED_STATES.map((state) => sql`${state}`), sql`, `);
  const rows = await executor.execute<{ provider: string | null; state: string; oldest: Date | string | null; over_30d: number | string }>(sql`
    SELECT render_snapshot #>> '{bindingAuthority,provider}' AS provider, state,
      min(updated_at) AS oldest, count(*) FILTER (WHERE updated_at < ${over}) AS over_30d
    FROM ${externalOutboundDeliveries}
    WHERE state IN (${states})
    GROUP BY 1, 2`);
  const oldest = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const provider of [...PROVIDERS, "unknown"]) {
    for (const state of UNFINISHED_STATES) {
      oldest.set(`${provider}\u0000${state}`, 0);
      counts.set(`${provider}\u0000${state}`, 0);
    }
  }
  for (const row of rows.rows) {
    const key = `${providerLabel(row.provider)}\u0000${row.state}`;
    const at = row.oldest === null ? null : new Date(row.oldest).getTime();
    const age = at === null || !Number.isFinite(at) ? 0 : Math.max(0, (now.getTime() - at) / 1000);
    oldest.set(key, Math.max(oldest.get(key) ?? 0, age));
    counts.set(key, (counts.get(key) ?? 0) + Number(row.over_30d));
  }
  for (const [key, age] of oldest) {
    const [provider, state] = key.split("\u0000") as [string, string];
    externalOutboundUnfinishedOldestAgeSeconds.set({ provider, state }, age);
    externalOutboundUnfinishedOver30d.set({ provider, state }, counts.get(key) ?? 0);
  }
}

/**
 * The hourly maintenance (server.ts, `prune_external_outbound_render_snapshots`):
 * samples the backlog gauges, then clears final rows past retention, oldest
 * first, in batches until none is left, the time budget runs out, or another
 * replica holds the lock (`yielded`).
 */
export async function pruneExternalOutboundRenderSnapshots(opts: {
  db?: Database;
  now?: Date;
  batchSize?: number;
  budgetMs?: number;
  pauseMs?: number;
} = {}): Promise<ExternalOutboundSnapshotRetentionResult> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? currentDate();
  const batchSize = opts.batchSize ?? EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_BATCH_SIZE;
  const budgetMs = opts.budgetMs ?? EXTERNAL_OUTBOUND_SNAPSHOT_RETENTION_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? PAUSE_MS;
  const startedAt = Date.now();
  let cleared = 0;
  let batches = 0;
  let yielded = false;
  try {
    await sampleExternalOutboundUnfinishedBacklog(db, now);
    for (;;) {
      const rows = await clearBatch(db, { now, batchSize });
      if (!rows) {
        yielded = true;
        break;
      }
      batches += 1;
      cleared += rows.length;
      for (const row of rows) externalOutboundRenderSnapshotClearedTotal.inc({ provider: row.provider });
      if (rows.length < batchSize || Date.now() - startedAt >= budgetMs) break;
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  } finally {
    recordTraceEvent("external_outbound.snapshot_retention", {
      event_kind: "external_outbound_snapshot_retention",
      cleared,
      batches,
      yielded,
      duration_ms: Date.now() - startedAt,
    });
  }
  return { cleared, batches, durationMs: Date.now() - startedAt, yielded };
}
