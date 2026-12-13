/**
 * The Feishu bridge's outbound problems for a server's owner or admin (design
 * "飞书 bridge MVP" 5.7, 5.6; F5b; peng #botiverse-raft-IM-bridge:#73
 * d2336793): the head of each of the server's Feishu pair queues that waits
 * on a person, in channels the person can open:
 *
 * - `outcome_unknown`: an attempt may have created it in Feishu (any earlier
 *   outcome was unknown, whatever came after: a rate limit, a refusal, the
 *   pair paused): timed from its first possible send;
 * - `awaiting_authorization`: never sent, and its pair cannot send it now
 *   (binding, connection, install, registration, switch); timed from queueing;
 * - `failed`: dead or quarantined, never possibly sent; timed from its last
 *   change.
 *
 * Problems are selected in SQL before the page limit, a page at a time
 * (`after`). A person retries (duplicate risk acknowledged: the recorded
 * request again) or skips (data loss acknowledged: the queue moves on;
 * nothing reaches Feishu for it, its link keeps no Feishu receipt). Each is a
 * persisted decision on exactly the head, attempt count and kind the page
 * showed, checked again under the head's lock, used once by the worker; a
 * double click is the same decision. A head quarantined before it was ever
 * sent (24 hours of a paused pair) is queued again by a retry once its pair
 * can send it. No message text, name or Feishu id is in the read.
 */
import { asServerId } from "@botiverse/raft-shared";
import { and, eq, isNull, ne, sql, type SQL } from "drizzle-orm";

import type { Database, DatabaseExecutor } from "../db/index";
import {
  channelHumans,
  channels,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  externalDeliveryOperatorDecisions,
  externalOutboundDeliveries,
  serverMembers,
} from "../db/schema";
import { canUserAccessChannel } from "./channelService";
import { FeishuBridgeError, type FeishuBridgeRequestAuthority } from "./feishuBridgeControlPlane";
import { lockPartitionAndHead, recordExternalDeliveryRetryDecision } from "./externalDeliveryWorkerService";
import { FEISHU_PENDING_REVIEW } from "./feishuBridgeOutboundRuntime";
import {
  feishuDeliveryHeadKind, feishuDeliveryHeadSince, feishuDeliverySendable, feishuFirstUnknownSql, type FeishuDeliveryIssueKind,
} from "./feishuBridgeQueueSummary";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** A person's retry of a never-sent quarantined head: recorded and settled with the requeue. */
const QUARANTINE_REQUEUE = "manager_requested_requeue_after_quarantine";
/** Problems per page. */
export const FEISHU_DELIVERY_ISSUE_PAGE = 100;

export type { FeishuDeliveryIssueKind };

export interface FeishuDeliveryIssue {
  deliveryId: string;
  bindingId: string;
  bindingEpoch: number;
  raftChannelId: string;
  kind: FeishuDeliveryIssueKind;
  /** ISO time: first possible send (outcome unknown), queued (awaiting authorization), last change (failed). */
  since: string;
  providerAttempts: number;
  /** The head's lease generation as read: a retry carries it back (a head quarantined again since is another page). */
  leaseGeneration: number;
  /** A reason code (no text from Feishu). */
  reason: string | null;
  retryRequested: boolean;
  skipRequested: boolean;
}

export interface FeishuDeliveryDecisionInput extends FeishuBridgeRequestAuthority {
  deliveryId: string;
  bindingId: string;
  bindingEpoch: number;
  /** The attempt count the person saw: another attempt since makes the page stale. */
  expectedProviderAttempts: number;
  /** The kind the person saw: the head must still be that kind (still waiting on a person). */
  expectedKind: FeishuDeliveryIssueKind;
  /** The lease generation the person saw (Tenny, peng #17850: tells an old page from a head quarantined again). */
  expectedLeaseGeneration: number;
  /** Retry: the person accepted that Feishu may show the message twice. */
  duplicateRiskAcknowledged?: boolean;
  /** Skip: the person accepted that the message will not reach Feishu. */
  dataLossAcknowledged?: boolean;
}

export interface FeishuDeliveryAdmin {
  list(input: FeishuBridgeRequestAuthority & { after?: string | null }): Promise<{ deliveries: FeishuDeliveryIssue[]; nextAfter: string | null }>;
  /**
   * Support's count (ops:feishu-bridge-health, F7): every page of the same problems `list` finds, in every channel of
   * the server (no person's channel access applies: no one is acting), as counts by kind only. Never exposed over HTTP.
   */
  countIssues(serverId: string): Promise<Record<FeishuDeliveryIssueKind, number>>;
  retry(input: FeishuDeliveryDecisionInput): Promise<void>;
  skip(input: FeishuDeliveryDecisionInput): Promise<void>;
}

/** Owner or admin; `lock` holds the membership row for the decision's transaction (the role cannot change under it). */
async function requireManager(executor: DatabaseExecutor, input: FeishuBridgeRequestAuthority, lock = false): Promise<void> {
  if (!UUID_PATTERN.test(input.serverId) || !UUID_PATTERN.test(input.requestingUserId)) throw new FeishuBridgeError("invalid_request");
  const query = executor.select({ role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, input.serverId), eq(serverMembers.userId, input.requestingUserId))).limit(1);
  const [membership] = lock ? await query.for("share") : await query;
  if (membership?.role !== "owner" && membership?.role !== "admin") throw new FeishuBridgeError("not_authorized");
}

function validDecision(input: FeishuDeliveryDecisionInput): boolean {
  return UUID_PATTERN.test(input.deliveryId) && UUID_PATTERN.test(input.bindingId)
    && Number.isSafeInteger(input.bindingEpoch) && input.bindingEpoch > 0
    && Number.isSafeInteger(input.expectedProviderAttempts) && input.expectedProviderAttempts >= 0
    && Number.isSafeInteger(input.expectedLeaseGeneration) && input.expectedLeaseGeneration >= 0
    && ["awaiting_authorization", "outcome_unknown", "failed"].includes(input.expectedKind);
}

/** A head's queueing time in whole microseconds since the epoch: the page order and cursor, exact. */
const createdMicrosSql = sql`(floor(extract(epoch from ${externalOutboundDeliveries.createdAt}) * 1000000))::bigint`;

/** The first time an attempt of the head may have created it (null: never); shared with the channel summary. */
const firstUnknownSql = feishuFirstUnknownSql;

/**
 * Another person's decision on this head that still waits on the worker (not used yet), of the other kind: the first
 * decision stands, and the second is refused as a page that changed (peng #17892: two admins deciding from equally
 * fresh pages must not leave both a retry and a skip). A person's retry the worker refused before sending is used up
 * at that refusal (refuseRetryDecisionAndRelease in the delivery worker), so it no longer waits and the latest page decides
 * again. Read under the head's partition lock (lockPartitionAndHead), which every decision takes first, so of two
 * decisions racing the second always sees the first.
 */
async function otherDecisionPending(executor: DatabaseExecutor, deliveryId: string, action: "retry_in_place" | "skip"): Promise<boolean> {
  const [other] = await executor.select({ id: externalDeliveryOperatorDecisions.id }).from(externalDeliveryOperatorDecisions).where(and(
    eq(externalDeliveryOperatorDecisions.deliveryId, deliveryId),
    ne(externalDeliveryOperatorDecisions.action, action),
    isNull(externalDeliveryOperatorDecisions.consumedAt),
  )).limit(1);
  return !!other;
}

export function createFeishuDeliveryAdmin(dependencies: { db: Database; now?: () => Date; pageSize?: number }): FeishuDeliveryAdmin {
  const { db } = dependencies;
  const pageSize = dependencies.pageSize ?? FEISHU_DELIVERY_ISSUE_PAGE;
  const now = () => dependencies.now?.() ?? new Date();
  /**
   * A never-sent head the worker would send now is not waiting on a person: decided by the worker's own judgment
   * (the current pair, the switch, the channel and the sender; feishuDeliverySendableNow), never a copy (Tenny #73).
   */
  const sendable = (executor: DatabaseExecutor, delivery: typeof externalOutboundDeliveries.$inferSelect) =>
    feishuDeliverySendable(executor, delivery, now());
  /** The channel as Raft's own channel reads allow it to this person (joint projections, membership, pending removal). */
  const canOpen = (executor: DatabaseExecutor, input: FeishuBridgeRequestAuthority, channelId: string) =>
    canUserAccessChannel(channelId, input.requestingUserId, asServerId(input.serverId), { executor });
  /** Shared with the channel's summary (feishuBridgeQueueSummary). */
  const classify = (executor: DatabaseExecutor, row: { delivery: typeof externalOutboundDeliveries.$inferSelect; firstUnknown: Date | null }) =>
    feishuDeliveryHeadKind(executor, row.delivery, row.firstUnknown, now());

  /** Heads of this server's Feishu queues in channels the person may open, joined with their pair. */
  const heads = (executor: DatabaseExecutor, input: { serverId: string }, ...also: Array<SQL | undefined>) => executor.select({
    delivery: externalOutboundDeliveries,
    raftChannelId: externalChannelBindings.channelId,
    firstUnknown: firstUnknownSql,
    createdMicros: sql<string>`${createdMicrosSql}::text`,
  }).from(externalOutboundDeliveries)
    .innerJoin(externalChannelBindings, sql`${externalChannelBindings.id}::text = ${externalOutboundDeliveries.bindingId}`)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
    .innerJoin(channels, eq(channels.id, externalChannelBindings.channelId))
    .where(and(
      eq(externalChannelBindings.serverId, input.serverId),
      eq(externalAppRegistrations.provider, "feishu"),
      sql`${channels.deletedAt} IS NULL`,
      // The queue's head: the next position after its cursor.
      sql`${externalOutboundDeliveries.partitionPosition} = (SELECT p.cursor_position + 1 FROM external_delivery_partitions p
        WHERE p.binding_id = ${externalOutboundDeliveries.bindingId} AND p.binding_epoch = ${externalOutboundDeliveries.bindingEpoch})`,
      ...also,
    ));

  /** The binding (FOR SHARE) and its queue's partition and head (locked), if the person may open its channel. */
  const lockScope = async (executor: DatabaseExecutor, input: FeishuDeliveryDecisionInput) => {
    const [binding] = await executor.select({ id: externalChannelBindings.id, channelId: externalChannelBindings.channelId }).from(externalChannelBindings)
      .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
      .innerJoin(channels, eq(channels.id, externalChannelBindings.channelId))
      .where(and(
        eq(externalChannelBindings.id, input.bindingId),
        eq(externalChannelBindings.serverId, input.serverId),
        eq(externalAppRegistrations.provider, "feishu"),
      )).for("share", { of: externalChannelBindings }).limit(1);
    if (!binding || !(await canOpen(executor, input, binding.channelId))) throw new FeishuBridgeError("state_changed");
    return lockPartitionAndHead(executor, input.bindingId, input.bindingEpoch);
  };
  /**
   * The head named by a decision, locked, if it is this server's Feishu head in a channel the person may open and,
   * under its lock, exactly what the page showed: the same delivery, attempt count, lease generation and kind
   * (Tenny #17850: a head that became sendable since is no longer waiting on a person; a head quarantined again
   * since another person's retry is a new page).
   */
  const lockedHead = async (executor: DatabaseExecutor, input: FeishuDeliveryDecisionInput,
    locked?: Awaited<ReturnType<typeof lockPartitionAndHead>>) => {
    if (locked === undefined) locked = await lockScope(executor, input);
    if (!locked?.delivery || locked.delivery.id !== input.deliveryId || locked.delivery.providerAttempts !== input.expectedProviderAttempts
      || locked.delivery.leaseGeneration !== input.expectedLeaseGeneration) {
      throw new FeishuBridgeError("state_changed");
    }
    const [current] = await heads(executor, input, eq(externalOutboundDeliveries.id, input.deliveryId)).limit(1);
    if (!current || (await classify(executor, current)) !== input.expectedKind) throw new FeishuBridgeError("state_changed");
    return current;
  };

  /**
   * One page of problem heads after `after`, as `list` shows them. `canSee`: the person's channel access (null: every
   * channel, for support's counts).
   */
  const scan = async (
    input: { serverId: string },
    after: { micros: string; id: string } | null,
    canSee: ((channelId: string) => Promise<boolean>) | null,
  ): Promise<{ deliveries: FeishuDeliveryIssue[]; nextAfter: string | null }> => {
    // Candidates in SQL before any limit (a head in a problem state, once possibly sent, or never sent); a never-sent
    // one is then kept only if the worker would not send it now. Pages of candidates until a page of problems.
    const deliveries: FeishuDeliveryIssue[] = [];
    const visible = new Map<string, boolean>();
    let cursor = after;
    let more = true;
    for (let round = 0; round < 10 && more && deliveries.length < pageSize; round += 1) {
      const rows = await heads(db, input,
        sql`${externalOutboundDeliveries.state} NOT IN ('accepted', 'skipped', 'dispatching')`,
        sql`(${externalOutboundDeliveries.state} IN ('outcome_unknown', 'dead', 'quarantined')
          OR coalesce(${externalOutboundDeliveries.stateReason}, '') LIKE ${`%${FEISHU_PENDING_REVIEW}%`}
          OR ${firstUnknownSql} IS NOT NULL
          OR ${externalOutboundDeliveries.providerAttempts} = 0)`,
        cursor ? sql`(${createdMicrosSql}, ${externalOutboundDeliveries.id}) > (${cursor.micros}::bigint, ${cursor.id}::uuid)` : undefined,
      ).orderBy(createdMicrosSql, externalOutboundDeliveries.id).limit(pageSize - deliveries.length);
      more = rows.length === pageSize - deliveries.length;
      for (const row of rows) {
        cursor = { micros: row.createdMicros, id: row.delivery.id };
        let open = visible.get(row.raftChannelId);
        if (open === undefined) {
          open = canSee ? await canSee(row.raftChannelId) : true;
          visible.set(row.raftChannelId, open);
        }
        if (!open) continue;
        const kind = await classify(db, row);
        if (!kind) continue;
        const delivery = row.delivery;
        const firstUnknown = row.firstUnknown ? new Date(row.firstUnknown) : null;
        const since = feishuDeliveryHeadSince(kind, delivery, firstUnknown);
        deliveries.push({
          deliveryId: delivery.id,
          bindingId: delivery.bindingId,
          bindingEpoch: delivery.bindingEpoch,
          raftChannelId: row.raftChannelId,
          kind,
          since: since.toISOString(),
          providerAttempts: delivery.providerAttempts,
          leaseGeneration: delivery.leaseGeneration,
          reason: delivery.stateReason,
          retryRequested: false,
          skipRequested: false,
        });
      }
    }
    return { deliveries, nextAfter: more && cursor ? `${cursor.micros}|${cursor.id}` : null };
  };

  return {
    async list(input) {
      await requireManager(db, input);
      // The page cursor is the last row's queueing time in whole microseconds (as the database keeps it, never
      // rounded through a JS Date; Tenny #17850) and its id.
      let after: { micros: string; id: string } | null = null;
      if (input.after) {
        const [micros, id] = input.after.split("|");
        if (!micros || !id || !/^[0-9]{1,18}$/u.test(micros) || !UUID_PATTERN.test(id)) throw new FeishuBridgeError("invalid_request");
        after = { micros, id };
      }
      const { deliveries, nextAfter } = await scan(input, after, (channelId) => canOpen(db, input, channelId));
      if (deliveries.length > 0) {
        const decisions = await db.select({
          deliveryId: externalDeliveryOperatorDecisions.deliveryId,
          action: externalDeliveryOperatorDecisions.action,
        }).from(externalDeliveryOperatorDecisions).where(and(
          sql`${externalDeliveryOperatorDecisions.deliveryId} IN (${sql.join(deliveries.map((issue) => sql`${issue.deliveryId}::uuid`), sql`, `)})`,
          sql`${externalDeliveryOperatorDecisions.consumedAt} IS NULL`,
        ));
        for (const issue of deliveries) {
          issue.retryRequested = decisions.some((decision) => decision.deliveryId === issue.deliveryId && decision.action === "retry_in_place");
          issue.skipRequested = decisions.some((decision) => decision.deliveryId === issue.deliveryId && decision.action === "skip");
        }
      }
      return { deliveries, nextAfter };
    },

    async countIssues(serverId) {
      if (!UUID_PATTERN.test(serverId)) throw new FeishuBridgeError("invalid_request");
      const counts: Record<FeishuDeliveryIssueKind, number> = { awaiting_authorization: 0, outcome_unknown: 0, failed: 0 };
      // Every page, including an empty one that still has a cursor (peng #80).
      let after: { micros: string; id: string } | null = null;
      for (;;) {
        const page = await scan({ serverId }, after, null);
        for (const issue of page.deliveries) counts[issue.kind] += 1;
        if (!page.nextAfter) return counts;
        const [micros, id] = page.nextAfter.split("|");
        after = { micros: micros!, id: id! };
      }
    },

    async retry(input) {
      if (!validDecision(input) || input.duplicateRiskAcknowledged !== true) throw new FeishuBridgeError("invalid_request");
      const expectedGeneration = input.expectedLeaseGeneration;
      await db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        if (input.expectedKind === "awaiting_authorization") throw new FeishuBridgeError("state_changed");
        // The same choice again (a double click, the same page after the head moved on) is the decision already
        // recorded for exactly what that page showed: answered as such (peng #17850). A quarantine requeue is that
        // page's lease generation (the attempt count stays 0, so a head quarantined again is a new page: Tenny
        // #17850); any other retry is its attempt count. Read under the partition lock, so a concurrent identical
        // click waiting on it sees the decision the first one just wrote (peng #17850).
        const locked = await lockScope(tx, input);
        const [replay] = await tx.select({ id: externalDeliveryOperatorDecisions.id }).from(externalDeliveryOperatorDecisions).where(and(
          eq(externalDeliveryOperatorDecisions.deliveryId, input.deliveryId),
          eq(externalDeliveryOperatorDecisions.bindingId, input.bindingId),
          eq(externalDeliveryOperatorDecisions.bindingEpoch, input.bindingEpoch),
          eq(externalDeliveryOperatorDecisions.action, "retry_in_place"),
          eq(externalDeliveryOperatorDecisions.decisionRevision, input.expectedProviderAttempts + 1),
          // A replay of this page: a quarantine requeue it made; otherwise a retry still waiting, one an attempt used,
          // or one the worker refused at a generation newer than the page (that page reads back its own decision).
          // A retry the worker refused at or before the generation this page shows is not this page's: the latest
          // page decides again (peng #17905).
          sql`((${externalDeliveryOperatorDecisions.reason} = ${QUARANTINE_REQUEUE}
              AND ${externalDeliveryOperatorDecisions.consumedLeaseGeneration} = ${expectedGeneration + 1})
            OR (${externalDeliveryOperatorDecisions.reason} <> ${QUARANTINE_REQUEUE}
              AND (${externalDeliveryOperatorDecisions.consumedAt} IS NULL
                OR EXISTS (SELECT 1 FROM external_delivery_attempts a WHERE a.operator_decision_id = ${externalDeliveryOperatorDecisions}.id)
                OR ${externalDeliveryOperatorDecisions.consumedLeaseGeneration} > ${expectedGeneration})))`,
        )).limit(1);
        if (replay) return;
        if (await otherDecisionPending(tx, input.deliveryId, "retry_in_place")) throw new FeishuBridgeError("state_changed");
        const head = await lockedHead(tx, input, locked);
        const delivery = head.delivery;
        if (delivery.state === "quarantined") {
          // 5.7: quarantined after 24 hours of authority blocks. Never sent: queued again, once its pair can send it.
          // Sent before (only a failed kind gets here: no unknown outcome): dead, and the decision below retries it.
          if (delivery.providerAttempts === 0) {
            if (!(await sendable(tx, delivery))) throw new FeishuBridgeError("state_changed");
            // The person's decision is recorded (who, the risk acknowledged) and settled here, with the requeue.
            const at = now();
            const generation = delivery.leaseGeneration + 1;
            await tx.insert(externalDeliveryOperatorDecisions).values({
              deliveryId: delivery.id,
              bindingId: delivery.bindingId,
              bindingEpoch: delivery.bindingEpoch,
              partitionPosition: delivery.partitionPosition,
              action: "retry_in_place",
              actorType: "user",
              actorId: input.requestingUserId,
              reason: QUARANTINE_REQUEUE,
              duplicateRiskAcknowledged: true,
              dataLossAcknowledged: false,
              decisionRevision: input.expectedProviderAttempts + 1,
              consumedAt: at,
              consumedLeaseGeneration: generation,
              createdAt: at,
            });
            await tx.update(externalOutboundDeliveries).set({
              state: "queued", stateReason: "operator_requeued", nextAttemptAt: null, leaseGeneration: generation, updatedAt: at,
            }).where(and(eq(externalOutboundDeliveries.id, delivery.id), eq(externalOutboundDeliveries.state, "quarantined")));
            return;
          }
          await tx.update(externalOutboundDeliveries).set({ state: "dead", stateReason: "operator_requested_retry", nextAttemptAt: null, updatedAt: now() })
            .where(and(eq(externalOutboundDeliveries.id, delivery.id), eq(externalOutboundDeliveries.state, "quarantined")));
        }
        // Never sent and not quarantined: nothing for a person to retry (the database allows no dead, unknown or
        // waiting head without an attempt), so the shared lookup below never meets a quarantine decision (Tenny #17850).
        if (delivery.providerAttempts === 0) throw new FeishuBridgeError("state_changed");
        // The shared rule: only a head a person may move (unknown, dead, or out of automatic budget); the same
        // revision again is the same decision (a double click).
        const recorded = await recordExternalDeliveryRetryDecision({
          executor: tx, bindingId: input.bindingId, bindingEpoch: input.bindingEpoch, deliveryId: input.deliveryId,
          expectedProviderAttempts: input.expectedProviderAttempts, actorId: input.requestingUserId, now: now(),
        });
        if (!recorded) throw new FeishuBridgeError("state_changed");
      });
    },

    async skip(input) {
      if (!validDecision(input) || input.dataLossAcknowledged !== true) throw new FeishuBridgeError("invalid_request");
      await db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        const { delivery: head } = await lockedHead(tx, input);
        const revision = input.expectedProviderAttempts + 1;
        const [existing] = await tx.select({ id: externalDeliveryOperatorDecisions.id }).from(externalDeliveryOperatorDecisions).where(and(
          eq(externalDeliveryOperatorDecisions.deliveryId, head.id),
          eq(externalDeliveryOperatorDecisions.action, "skip"),
          eq(externalDeliveryOperatorDecisions.decisionRevision, revision),
        )).limit(1);
        if (existing) return;
        if (await otherDecisionPending(tx, head.id, "skip")) throw new FeishuBridgeError("state_changed");
        await tx.insert(externalDeliveryOperatorDecisions).values({
          deliveryId: head.id,
          bindingId: head.bindingId,
          bindingEpoch: head.bindingEpoch,
          partitionPosition: head.partitionPosition,
          action: "skip",
          actorType: "user",
          actorId: input.requestingUserId,
          reason: "manager_requested_delivery_skip",
          duplicateRiskAcknowledged: false,
          dataLossAcknowledged: true,
          decisionRevision: revision,
          createdAt: now(),
        });
      });
    },
  };
}
