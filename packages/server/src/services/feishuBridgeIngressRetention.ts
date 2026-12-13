/**
 * Retention for the Feishu callback inbox (design "飞书 bridge MVP" v5, 2.4;
 * Tenny and peng, #botiverse-raft-IM-bridge:#71):
 *
 * - A finished row (handed_off, completed, discarded) holds no payload (the
 *   CHECK); 30 days after it finished it is compacted into
 *   feishu_ingress_dedupe, under its chat's partition lock (the callback
 *   checks for duplicates under the same lock, so a redelivery during
 *   compaction finds the row in one table or the other). A row whose
 *   thread-root wait still owes a reply, or whose shared event is still
 *   queued or processing (it may yet register a wait), is kept. One frozen
 *   batch of ids is locked (partitions, then rows) and rechecked before it moves.
 * - Dedupe rows are kept 30 more days.
 * - A quarantined payload is erased 30 days after the event was first
 *   received: the row becomes `discarded` (quarantine_retention_expired).
 * - So is a payload still waiting (queued or processing: a paused pair, the
 *   launch switch off, retries) 30 days after first receipt (design 6.4,
 *   peng #72 ba5e8d73): `discarded` (payload_retention_expired); pausing,
 *   switching off and retrying never extend it. The chat's next rows go on.
 * - Feishu's discard receipts (unpaired chats, unsupported events) are kept 7
 *   days and never compacted: discarding a redelivery again gives the same
 *   result (Tenny).
 * - Resolved thread-root waits that owe nothing are deleted after 30 days.
 *
 * Bounded batches, one replica at a time (a transaction advisory lock).
 * Disconnect (feishuBridgeControlPlane.ts) ends the registration's queued
 * rows and waits at once: endFeishuIngressOnDisconnect.
 */
import { and, eq, inArray, lt, sql } from "drizzle-orm";

import { getDb, type Database, type DatabaseTransaction } from "../db/index";
import {
  externalInboundEvents,
  externalIngressDiscardReceipts,
  feishuIngressDedupe,
  feishuIngressEvents,
  feishuIngressPartitions,
  feishuThreadRootWaits,
} from "../db/schema";
import { cancelFeishuThreadRootWaits } from "./feishuBridgeThreadRootWaits";

const DAY_MS = 24 * 60 * 60_000;
export const FEISHU_INGRESS_TERMINAL_RETENTION_MS = 30 * DAY_MS;
export const FEISHU_INGRESS_DEDUPE_RETENTION_MS = 30 * DAY_MS;
export const FEISHU_INGRESS_QUARANTINE_RETENTION_MS = 30 * DAY_MS;
/** Design 6.4: a payload the bridge has not finished with is kept at most this long after it was first received. */
export const FEISHU_INGRESS_PAYLOAD_RETENTION_MS = 30 * DAY_MS;
export const FEISHU_DISCARD_RECEIPT_RETENTION_MS = 7 * DAY_MS;
export const FEISHU_THREAD_ROOT_WAIT_RETENTION_MS = 30 * DAY_MS;
const BATCH = 200;
const MAX_BATCHES = 20;

export interface FeishuIngressRetentionResult {
  quarantineErased: number;
  pendingExpired: number;
  compacted: number;
  dedupeDeleted: number;
  receiptsDeleted: number;
  waitsDeleted: number;
  skipped: boolean;
}

/**
 * In the disconnect's transaction: every row of the registration still
 * holding a payload is discarded and its payload erased, and every waiting
 * thread-root wait is cancelled (its shared event ended).
 */
export async function endFeishuIngressOnDisconnect(
  tx: DatabaseTransaction,
  input: { registrationId: string; at: Date },
): Promise<{ discarded: number; waitsCancelled: number; sharedEnded: number }> {
  const discarded = await tx.update(feishuIngressEvents).set({
    state: "discarded",
    encryptedPayload: null,
    envelopeKeyId: null,
    outcomeReason: "registration_disconnected",
    leaseOwner: null,
    leaseExpiresAt: null,
    quarantinedAt: null,
    updatedAt: input.at,
  }).where(and(
    eq(feishuIngressEvents.registrationId, input.registrationId),
    inArray(feishuIngressEvents.state, ["queued", "processing", "quarantined"]),
  )).returning({ id: feishuIngressEvents.id });
  const waitsCancelled = await cancelFeishuThreadRootWaits(tx, input);
  // F4 (peng #72 89027859): the registration's messages already handed to the shared inbound queue and not
  // committed are ended too (revoked, body erased, lease cleared), so nothing is committed for an App ID
  // that may next belong to someone else, and a worker holding an old lease cannot commit (its commit needs
  // `processing` under its own lease, and takes the registration's row before the event's, after this).
  const sharedEnded = await tx.update(externalInboundEvents).set({
    status: "revoked",
    encryptedPayload: null,
    envelopeKeyId: null,
    payloadExpiresAt: null,
    payloadErasedAt: input.at,
    payloadTombstoneDigest: sql`encode(sha256(convert_to(${externalInboundEvents.id}::text || ':' || ${externalInboundEvents.normalizedPayloadDigest} || ':revoked:registration_disconnected', 'UTF8')), 'hex')`,
    committedMessageId: null,
    outcomeReason: "registration_disconnected",
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: input.at,
  }).where(and(
    eq(externalInboundEvents.provider, "feishu"),
    eq(externalInboundEvents.appRegistrationId, input.registrationId),
    inArray(externalInboundEvents.status, ["queued", "processing"]),
  )).returning({ id: externalInboundEvents.id });
  return { discarded: discarded.length, waitsCancelled, sharedEnded: sharedEnded.length };
}

async function batch(db: Database, run: (tx: DatabaseTransaction) => Promise<number>): Promise<number | null> {
  return db.transaction(async (tx) => {
    const lock = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('feishu_ingress.retention')) AS locked`,
    );
    if (!lock.rows[0]?.locked) return null;
    return run(tx);
  });
}

/** One retention pass; `skipped` when another replica holds the lock. */
export async function pruneFeishuIngress(input: { db?: Database; now?: Date } = {}): Promise<FeishuIngressRetentionResult> {
  const db = input.db ?? getDb();
  const now = input.now ?? new Date();
  const result: FeishuIngressRetentionResult = {
    quarantineErased: 0, pendingExpired: 0, compacted: 0, dedupeDeleted: 0, receiptsDeleted: 0, waitsDeleted: 0, skipped: false,
  };
  const steps: Array<[keyof Omit<FeishuIngressRetentionResult, "skipped">, (tx: DatabaseTransaction) => Promise<number>]> = [
    ["quarantineErased", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_INGRESS_QUARANTINE_RETENTION_MS);
      const rows = await tx.execute<{ id: string }>(sql`
        UPDATE ${feishuIngressEvents} SET state = 'discarded', encrypted_payload = NULL, envelope_key_id = NULL,
          quarantined_at = NULL, outcome_reason = 'quarantine_retention_expired', updated_at = ${now}
        WHERE id IN (
          SELECT id FROM ${feishuIngressEvents}
          WHERE state = 'quarantined' AND (quarantined_at < ${before} OR received_at < ${before})
          ORDER BY quarantined_at, id LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
        RETURNING id`);
      return rows.rows.length;
    }],
    ["pendingExpired", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_INGRESS_PAYLOAD_RETENTION_MS);
      // A row a worker is working on right now is skipped (its lock); one leased but not locked is ended,
      // and that worker's settle then finds its lease gone.
      const rows = await tx.execute<{ id: string }>(sql`
        UPDATE ${feishuIngressEvents} SET state = 'discarded', encrypted_payload = NULL, envelope_key_id = NULL,
          lease_owner = NULL, lease_expires_at = NULL, outcome_reason = 'payload_retention_expired', updated_at = ${now}
        WHERE id IN (
          SELECT id FROM ${feishuIngressEvents}
          WHERE state IN ('queued', 'processing') AND received_at < ${before}
          ORDER BY received_at, id LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
        RETURNING id`);
      return rows.rows.length;
    }],
    ["compacted", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_INGRESS_TERMINAL_RETENTION_MS);
      // Compactable: finished 30 days ago; no thread-root wait still owing a reply; and no shared event that
      // can still register one (a hand-off whose shared event is queued or processing stays).
      const compactable = sql`e.state IN ('handed_off', 'completed', 'discarded') AND e.updated_at < ${before}
        AND NOT EXISTS (
          SELECT 1 FROM ${feishuThreadRootWaits} w
          WHERE w.ingress_event_id = e.id
            AND (w.state = 'waiting' OR (w.state IN ('root_linked', 'timed_out') AND w.delivered_at IS NULL)))
        AND NOT EXISTS (
          SELECT 1 FROM ${externalInboundEvents} i
          WHERE i.id = e.materialized_inbound_event_id AND i.status IN ('queued', 'processing'))`;
      // One frozen batch (peng #71): these ids are locked, rechecked and moved, nothing else.
      const picked = await tx.execute<{ id: string }>(sql`
        SELECT e.id FROM ${feishuIngressEvents} e WHERE ${compactable} ORDER BY e.updated_at, e.id LIMIT ${BATCH}`);
      if (picked.rows.length === 0) return 0;
      const ids = sql`ARRAY[${sql.join(picked.rows.map((row) => sql`${row.id}::uuid`), sql`, `)}]`;
      // Lock order: the chats' partitions (the callback's dedupe check holds the same lock), then the rows,
      // each in id order. Wait registration locks the same rows FOR SHARE after its scope lock.
      await tx.execute(sql`
        SELECT p.id FROM ${feishuIngressPartitions} p
        WHERE p.id IN (SELECT e.partition_id FROM ${feishuIngressEvents} e WHERE e.id = ANY(${ids}))
        ORDER BY p.id FOR UPDATE`);
      await tx.execute(sql`SELECT e.id FROM ${feishuIngressEvents} e WHERE e.id = ANY(${ids}) ORDER BY e.id FOR UPDATE`);
      const moved = await tx.execute<{ id: string }>(sql`
        WITH doomed AS (
          SELECT e.id, e.registration_id, e.event_id, e.provider_message_id, e.received_at
          FROM ${feishuIngressEvents} e
          WHERE e.id = ANY(${ids}) AND ${compactable}),
        kept AS (
          INSERT INTO ${feishuIngressDedupe} (registration_id, event_id, provider_message_id, received_at, compacted_at)
          SELECT registration_id, event_id, provider_message_id, received_at, ${now} FROM doomed
          ON CONFLICT DO NOTHING)
        DELETE FROM ${feishuIngressEvents} WHERE id IN (SELECT id FROM doomed)
        RETURNING id`);
      return moved.rows.length;
    }],
    ["dedupeDeleted", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_INGRESS_DEDUPE_RETENTION_MS);
      const rows = await tx.execute<{ event_id: string }>(sql`
        DELETE FROM ${feishuIngressDedupe} WHERE (registration_id, event_id) IN (
          SELECT registration_id, event_id FROM ${feishuIngressDedupe}
          WHERE compacted_at < ${before} ORDER BY compacted_at LIMIT ${BATCH})
        RETURNING event_id`);
      return rows.rows.length;
    }],
    ["receiptsDeleted", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_DISCARD_RECEIPT_RETENTION_MS);
      const rows = await tx.execute<{ id: string }>(sql`
        DELETE FROM ${externalIngressDiscardReceipts} WHERE id IN (
          SELECT id FROM ${externalIngressDiscardReceipts}
          WHERE provider = 'feishu' AND received_at < ${before} LIMIT ${BATCH})
        RETURNING id`);
      return rows.rows.length;
    }],
    ["waitsDeleted", async (tx) => {
      const before = new Date(now.getTime() - FEISHU_THREAD_ROOT_WAIT_RETENTION_MS);
      const rows = await tx.delete(feishuThreadRootWaits).where(and(
        inArray(feishuThreadRootWaits.id, tx.select({ id: feishuThreadRootWaits.id }).from(feishuThreadRootWaits).where(and(
          lt(feishuThreadRootWaits.resolvedAt, before),
          sql`(${feishuThreadRootWaits.state} IN ('binding_changed', 'cancelled') OR ${feishuThreadRootWaits.deliveredAt} IS NOT NULL)`,
        )).limit(BATCH)),
      )).returning({ id: feishuThreadRootWaits.id });
      return rows.length;
    }],
  ];
  for (const [key, run] of steps) {
    for (let index = 0; index < MAX_BATCHES; index += 1) {
      const count = await batch(db, run);
      if (count === null) {
        result.skipped = true;
        return result;
      }
      result[key] += count;
      if (count < BATCH) break;
    }
  }
  return result;
}
