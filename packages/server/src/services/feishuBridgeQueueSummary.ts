/**
 * The state of a Feishu pair's outbound queue head, shared by the owner's
 * delivery read (feishuBridgeDeliveryAdmin.ts, F5b) and the channel's
 * member-visible summary (channelService attachExternalBridgeMetadata, F6c;
 * peng #botiverse-raft-IM-bridge:#74). Both classify a head, and time it, with
 * the same functions; the worker's own sendability decides a never-sent one.
 * The summary says only "waiting" or "blocked" and since when: no delivery id,
 * attempt, decision or Feishu id.
 */
import { sql, type SQL } from "drizzle-orm";

import type { DatabaseExecutor } from "../db/index";
import { externalOutboundDeliveries } from "../db/schema";
import { parseFeishuBridgeFrozenSnapshot } from "./feishuBridgeFrozenSnapshot";
import { FEISHU_PENDING_REVIEW, feishuDeliveriesSendableNow, feishuDeliverySendableNow } from "./feishuBridgeOutboundRuntime";

export type FeishuDeliveryIssueKind = "awaiting_authorization" | "outcome_unknown" | "failed";

type DeliveryRow = typeof externalOutboundDeliveries.$inferSelect;

/**
 * The first time an attempt of the delivery may have created it in Feishu (null: never). The delivery is named
 * with its table, so the subquery stays correlated in a single-table select too (where Drizzle leaves columns
 * unqualified and a bare "id" would be the attempt's own; peng #17858).
 */
export const feishuFirstUnknownSql = sql<Date | null>`(SELECT min(a.provider_io_started_at) FROM external_delivery_attempts a
  WHERE a.delivery_id = ${externalOutboundDeliveries}.id AND a.outcome = 'outcome_unknown')`;

/**
 * What a head's own state settles: possibly sent with an unknown outcome (any earlier unknown outcome,
 * whatever came after), or failed and never possibly sent; null when it depends on whether the worker
 * would send it now, or it is fine.
 */
function headIssue(head: { state: string; stateReason: string | null }, firstUnknown: Date | null): "outcome_unknown" | "failed" | null {
  if (head.state === "accepted" || head.state === "skipped" || head.state === "dispatching") return null;
  if (firstUnknown || head.state === "outcome_unknown" || (head.stateReason ?? "").includes(FEISHU_PENDING_REVIEW)) return "outcome_unknown";
  if (head.state === "dead" || head.state === "quarantined") return "failed";
  return null;
}

/** The worker's own judgment of a never-sent head (the current pair, the switch, the channel, the sender), never a copy (Tenny #73). */
export async function feishuDeliverySendable(executor: DatabaseExecutor, delivery: DeliveryRow, at: Date): Promise<boolean> {
  const snapshot = parseFeishuBridgeFrozenSnapshot(delivery);
  return !!snapshot && feishuDeliverySendableNow(executor, snapshot, at);
}

/** A head its own state does not settle, never sent and not on its way: whether the worker would send it now decides. */
function asksSendability(delivery: DeliveryRow, firstUnknown: Date | null): boolean {
  return headIssue(delivery, firstUnknown) === null && delivery.providerAttempts === 0
    && !["accepted", "skipped", "dispatching"].includes(delivery.state);
}

/** The kind, given whether the worker would send the head now (only asked of one `asksSendability` names). */
function headKind(delivery: DeliveryRow, firstUnknown: Date | null, sendableNow: boolean): FeishuDeliveryIssueKind | null {
  return headIssue(delivery, firstUnknown) ?? (asksSendability(delivery, firstUnknown) && !sendableNow ? "awaiting_authorization" : null);
}

/**
 * The problem a queue head waits on a person for, if any: its own state, or, never sent, the worker would not
 * send it now (awaiting authorization).
 */
export async function feishuDeliveryHeadKind(
  executor: DatabaseExecutor,
  delivery: DeliveryRow,
  firstUnknown: Date | null,
  at: Date,
): Promise<FeishuDeliveryIssueKind | null> {
  const sendable = asksSendability(delivery, firstUnknown) ? await feishuDeliverySendable(executor, delivery, at) : true;
  return headKind(delivery, firstUnknown, sendable);
}

/** Since when: first possible send (outcome unknown), queueing (awaiting authorization), last change (failed). */
export function feishuDeliveryHeadSince(kind: FeishuDeliveryIssueKind, delivery: DeliveryRow, firstUnknown: Date | null): Date {
  if (kind === "outcome_unknown") return firstUnknown ?? delivery.firstDispatchedAt ?? delivery.createdAt;
  return kind === "awaiting_authorization" ? delivery.createdAt : delivery.updatedAt;
}

/**
 * Per binding, the head of the partition the dispatcher works on (feishuBridgeOutboundRuntime pendingPartitions):
 * its oldest partition with work among the generations of its current connection. A pair paused and resumed
 * still sends its earlier queue first, so that head is the one the channel waits on; a replacement binding or
 * connection is another queue.
 */
const currentHeadSql = (bindingIds: readonly string[]): SQL => sql`(${externalOutboundDeliveries.bindingId},
  ${externalOutboundDeliveries.bindingEpoch}, ${externalOutboundDeliveries.partitionPosition}) IN (
  SELECT DISTINCT ON (p.binding_id) p.binding_id, p.binding_epoch, p.cursor_position + 1
  FROM external_delivery_partitions p
  JOIN external_channel_bindings b ON b.id::text = p.binding_id
  JOIN external_outbound_deliveries head ON head.binding_id = p.binding_id AND head.binding_epoch = p.binding_epoch
    AND head.partition_position = p.cursor_position + 1
  WHERE p.binding_id IN (${sql.join(bindingIds.map((id) => sql`${id}`), sql`, `)})
    AND p.last_enqueued_position > p.cursor_position
    AND (head.render_snapshot #>> '{bindingAuthority,connectionEpoch}') = b.connection_epoch::text
  ORDER BY p.binding_id, p.binding_epoch)`;

export type FeishuPairOutboundHold =
  | { status: "waiting"; reason: "connection"; since: string }
  | { status: "stalled"; since: string };

/**
 * For active Feishu pairs: what their channel shows while Raft messages for Feishu are held, from the head
 * the dispatcher works on, classified and timed as the owner's delivery read does. Blocked: it may have been
 * sent with an unknown outcome, or it failed (an owner decides in Settings). Waiting: never sent, and the
 * worker would not send it now (awaiting authorization). Nothing while it flows.
 */
export async function listFeishuPairOutboundHolds(
  executor: DatabaseExecutor,
  bindingIds: readonly string[],
): Promise<Map<string, FeishuPairOutboundHold>> {
  const holds = new Map<string, FeishuPairOutboundHold>();
  if (bindingIds.length === 0) return holds;
  const heads = (await executor.select({ delivery: externalOutboundDeliveries, firstUnknown: feishuFirstUnknownSql })
    .from(externalOutboundDeliveries).where(currentHeadSql(bindingIds)))
    .map((head) => ({ delivery: head.delivery, firstUnknown: head.firstUnknown ? new Date(head.firstUnknown) : null }));
  // Whether the worker would send each never-sent head now, all in one batch (a fixed set of queries for the
  // channel list, whatever the number of pairs; peng #17858). A snapshot that cannot be read is never sendable.
  const asked = heads.filter((head) => asksSendability(head.delivery, head.firstUnknown))
    .map((head) => ({ head, snapshot: parseFeishuBridgeFrozenSnapshot(head.delivery) }));
  const readable = asked.filter((entry) => entry.snapshot !== null);
  const answers = await feishuDeliveriesSendableNow(executor, readable.map((entry) => entry.snapshot!));
  const sendable = new Set(readable.filter((_, index) => answers[index]).map((entry) => entry.head.delivery.id));
  for (const { delivery, firstUnknown } of heads) {
    const kind = headKind(delivery, firstUnknown, sendable.has(delivery.id));
    if (!kind) continue;
    const since = feishuDeliveryHeadSince(kind, delivery, firstUnknown).toISOString();
    holds.set(delivery.bindingId, kind === "awaiting_authorization" ? { status: "waiting", reason: "connection", since } : { status: "stalled", since });
  }
  return holds;
}
