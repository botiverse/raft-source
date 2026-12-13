/**
 * Thread-root wait records for Feishu replies (design "飞书 bridge MVP" v5,
 * 4.3; peng #botiverse-raft-IM-bridge:#71 2ed2d24d, 3c268a16). F3 ships the
 * table (db/schema.ts feishuThreadRootWaits) and these transactional
 * functions; the shared inbound worker (F4) calls them and commits the reply.
 *
 * Every function takes the caller's transaction, so what it decides commits
 * together with what the caller writes (the chosen root link or top-level
 * landing, the shared event's next state, the reply itself).
 *
 * - Scope lock. A reply registering ("no root link yet") and a root being
 *   linked take the same transaction-scoped advisory lock for (registration,
 *   binding, root id), so a root committed between a reply's lookup and its
 *   registration is never missed: whichever commits second sees the other.
 * - One decision, from the facts. settleFeishuThreadRootWait is the only way
 *   a wait gets `root_linked` or `timed_out`, and every path calls it
 *   (registration, the root's commit, the timeout scan): under the scope lock
 *   it looks up the real accepted root link in the wait's scope, and links the
 *   reply if that root was accepted by the deadline, else times it out once
 *   the deadline has passed (peng #71 e90c896a). The deadline rules are also
 *   CHECKs. So a late timeout scan never sends to the top level a reply whose
 *   root was accepted in time, and a root accepted after the deadline never
 *   takes the result.
 * - Same pair, same generation. A wait records registration, install,
 *   binding and both epochs; waiters are found only by all of them (a root in
 *   another generation never wakes it).
 * - Restart. A resolution is durable before the reply is committed;
 *   `delivered_at` is set in the reply's own commit, so
 *   listUndeliveredFeishuThreadRootWaits finds every resolution still owed.
 */
import { createHash } from "node:crypto";

import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";

import type { DatabaseExecutor, DatabaseTransaction } from "../db/index";
import {
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  externalInboundEvents,
  externalMessageLinks,
  feishuIngressEvents,
  feishuThreadRootWaits,
} from "../db/schema";

export const FEISHU_THREAD_ROOT_WAIT_MS = 10 * 60_000;

export type FeishuThreadRootWait = typeof feishuThreadRootWaits.$inferSelect;

/** The pair and generation a reply waits in, and the root it waits for. */
export interface FeishuThreadRootScope {
  registrationId: string;
  installId: string;
  bindingId: string;
  bindingEpoch: number;
  connectionEpoch: number;
  providerRootId: string;
}

/** Serialize registration and wake-up for one (registration, binding, root) until the transaction ends. */
export async function lockFeishuThreadRootScope(
  tx: DatabaseTransaction,
  scope: Pick<FeishuThreadRootScope, "registrationId" | "bindingId" | "providerRootId">,
): Promise<void> {
  const digest = createHash("sha256")
    .update(JSON.stringify(["feishu_thread_root", scope.registrationId, scope.bindingId, scope.providerRootId]))
    .digest();
  const key = digest.readBigInt64BE(0);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${key.toString()}::bigint)`);
}

/** A wait row, locked, after the scope lock. */
async function lockedWait(tx: DatabaseTransaction, waitId: string): Promise<FeishuThreadRootWait | null> {
  const [row] = await tx.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, waitId)).for("update").limit(1);
  return row ?? null;
}

/**
 * The accepted, active root link in exactly the wait's scope (provider,
 * install, binding, both epochs, root message id), and when it was accepted:
 * a link that first came from Feishu is created accepted (`created_at`); a
 * link of our own outbound message becomes accepted later and records no
 * time of its own, so its `updated_at` is used, which is never earlier
 * (conservative: an uncertain root lands top-level, never twice).
 */
export async function findFeishuAcceptedRootLink(
  tx: DatabaseTransaction,
  wait: Pick<FeishuThreadRootWait, "installId" | "bindingId" | "bindingEpoch" | "connectionEpoch" | "providerRootId">,
): Promise<{ id: string; raftMessageId: string; acceptedAt: Date } | null> {
  const [link] = await tx.select({
    id: externalMessageLinks.id,
    raftMessageId: externalMessageLinks.raftMessageId,
    firstDirection: externalMessageLinks.firstDirection,
    createdAt: externalMessageLinks.createdAt,
    updatedAt: externalMessageLinks.updatedAt,
  }).from(externalMessageLinks).where(and(
    eq(externalMessageLinks.provider, "feishu"),
    eq(externalMessageLinks.installId, wait.installId),
    eq(externalMessageLinks.bindingId, wait.bindingId),
    eq(externalMessageLinks.bindingEpoch, wait.bindingEpoch),
    eq(externalMessageLinks.connectionEpoch, wait.connectionEpoch),
    eq(externalMessageLinks.providerMessageId, wait.providerRootId),
    eq(externalMessageLinks.outcomeState, "accepted"),
    eq(externalMessageLinks.authorityState, "active"),
  )).limit(1);
  if (!link) return null;
  return {
    id: link.id,
    raftMessageId: link.raftMessageId,
    acceptedAt: link.firstDirection === "provider_inbound" ? link.createdAt : link.updatedAt,
  };
}

/** Decide a locked waiting row from the facts; null when it keeps waiting. */
async function decide(tx: DatabaseTransaction, wait: FeishuThreadRootWait, at: Date): Promise<FeishuThreadRootWait | null> {
  const root = await findFeishuAcceptedRootLink(tx, wait);
  const set = root && root.acceptedAt.getTime() <= wait.deadlineAt.getTime()
    ? { state: "root_linked" as const, resolvedAt: at, rootLinkId: root.id, rootAcceptedAt: root.acceptedAt }
    : at.getTime() >= wait.deadlineAt.getTime()
      ? { state: "timed_out" as const, resolvedAt: at }
      : null;
  if (!set) return null;
  const [row] = await tx.update(feishuThreadRootWaits).set(set)
    .where(and(eq(feishuThreadRootWaits.id, wait.id), eq(feishuThreadRootWaits.state, "waiting"))).returning();
  return row ?? null;
}

/**
 * Register a handed-off Feishu reply as waiting for its thread root. The
 * scope comes from the persisted hand-off, never from the caller: the inbox
 * row's registration, binding (and its install), both epochs, root id and
 * materialized shared event. Order: the scope lock, then the inbox row FOR
 * SHARE (retention locks inbox rows FOR UPDATE and never compacts a row whose
 * shared event is still queued or processing, which is when a wait can be
 * registered). Then it is settled at once: a root already accepted in the
 * scope links it now. Registering again returns the first row (its deadline
 * never moves). Null when the row is not a handed-off reply. The caller
 * follows the returned state: `waiting` (release the head and wait),
 * `root_linked` (commit into the thread).
 */
export async function registerFeishuThreadRootWait(
  tx: DatabaseTransaction,
  input: { ingressEventId: string; at: Date },
): Promise<FeishuThreadRootWait | null> {
  const [peek] = await tx.select({
    registrationId: feishuIngressEvents.registrationId,
    bindingId: feishuIngressEvents.bindingId,
    providerRootId: feishuIngressEvents.providerRootId,
  }).from(feishuIngressEvents).where(eq(feishuIngressEvents.id, input.ingressEventId)).limit(1);
  if (!peek?.providerRootId) return null;
  await lockFeishuThreadRootScope(tx, { registrationId: peek.registrationId, bindingId: peek.bindingId, providerRootId: peek.providerRootId });
  const [row] = await tx.select().from(feishuIngressEvents).where(and(
    eq(feishuIngressEvents.id, input.ingressEventId),
    inArray(feishuIngressEvents.state, ["handed_off", "completed"]),
  )).for("share").limit(1);
  if (!row?.providerRootId || !row.materializedInboundEventId) return null;
  // The hand-off must still be live (peng #71 2cce8106), checked under the locks disconnect and unpair /
  // pause / resume take FOR UPDATE, in their order (registration, install, binding): a disconnect, a
  // reinstall or a pair change that commits first leaves nothing to register; one that comes after waits
  // for this transaction and then cancels or ends what it wrote.
  const [registration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
    eq(externalAppRegistrations.id, row.registrationId),
    eq(externalAppRegistrations.provider, "feishu"),
    eq(externalAppRegistrations.state, "active"),
  )).for("share").limit(1);
  if (!registration) return null;
  const [binding] = await tx.select({ installId: externalChannelBindings.installId }).from(externalChannelBindings).where(and(
    eq(externalChannelBindings.id, row.bindingId),
    eq(externalChannelBindings.registrationId, row.registrationId),
    // The same generation of the pair: active, or paused without a newer epoch (4.1: a paused pair's events wait).
    inArray(externalChannelBindings.state, ["active", "paused"]),
    eq(externalChannelBindings.bindingEpoch, row.bindingEpoch),
    eq(externalChannelBindings.connectionEpoch, row.connectionEpoch),
  )).limit(1);
  if (!binding) return null;
  const [install] = await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(and(
    eq(externalAppInstalls.id, binding.installId),
    inArray(externalAppInstalls.state, ["active", "reauth_required"]),
    eq(externalAppInstalls.connectionEpoch, row.connectionEpoch),
  )).for("share").limit(1);
  if (!install) return null;
  const [lockedBinding] = await tx.select({ id: externalChannelBindings.id }).from(externalChannelBindings).where(and(
    eq(externalChannelBindings.id, row.bindingId),
    inArray(externalChannelBindings.state, ["active", "paused"]),
    eq(externalChannelBindings.bindingEpoch, row.bindingEpoch),
  )).for("share").limit(1);
  if (!lockedBinding) return null;
  // And its shared event can still be worked on.
  const [shared] = await tx.select({ id: externalInboundEvents.id }).from(externalInboundEvents).where(and(
    eq(externalInboundEvents.id, row.materializedInboundEventId),
    inArray(externalInboundEvents.status, ["queued", "processing"]),
  )).limit(1);
  if (!shared) return null;
  await tx.insert(feishuThreadRootWaits).values({
    registrationId: row.registrationId,
    ingressEventId: row.id,
    inboundEventId: row.materializedInboundEventId,
    installId: binding.installId,
    bindingId: row.bindingId,
    bindingEpoch: row.bindingEpoch,
    connectionEpoch: row.connectionEpoch,
    providerRootId: row.providerRootId,
    createdAt: input.at,
    deadlineAt: new Date(input.at.getTime() + FEISHU_THREAD_ROOT_WAIT_MS),
    state: "waiting",
  }).onConflictDoNothing({ target: feishuThreadRootWaits.ingressEventId });
  const [existing] = await tx.select({ id: feishuThreadRootWaits.id }).from(feishuThreadRootWaits)
    .where(eq(feishuThreadRootWaits.ingressEventId, row.id)).limit(1);
  if (!existing) throw new Error("Feishu thread-root wait was not written");
  return settleFeishuThreadRootWait(tx, { waitId: existing.id, at: input.at });
}

/**
 * The replies waiting for this root in exactly this pair and generation,
 * oldest first. Takes the scope lock: called in the transaction that accepts
 * a root link (inbound commit, outbound reconciliation), which then settles
 * each of them.
 */
export async function findFeishuThreadRootWaiters(
  tx: DatabaseTransaction,
  scope: FeishuThreadRootScope,
): Promise<FeishuThreadRootWait[]> {
  await lockFeishuThreadRootScope(tx, scope);
  return tx.select().from(feishuThreadRootWaits).where(and(
    eq(feishuThreadRootWaits.registrationId, scope.registrationId),
    eq(feishuThreadRootWaits.bindingId, scope.bindingId),
    eq(feishuThreadRootWaits.providerRootId, scope.providerRootId),
    eq(feishuThreadRootWaits.installId, scope.installId),
    eq(feishuThreadRootWaits.bindingEpoch, scope.bindingEpoch),
    eq(feishuThreadRootWaits.connectionEpoch, scope.connectionEpoch),
    eq(feishuThreadRootWaits.state, "waiting"),
  )).orderBy(asc(feishuThreadRootWaits.createdAt), asc(feishuThreadRootWaits.id)).for("update");
}

/**
 * Settle a wait from the facts, under its scope lock: `root_linked` to the
 * accepted root in its scope if that root was accepted by the deadline;
 * otherwise `timed_out` once `at` is at or past the deadline; otherwise it
 * keeps waiting. Returns the row as it now is (already-decided rows
 * unchanged), or null for an unknown id. The only path to `root_linked` and
 * `timed_out`: the root's commit and the timeout scan both call it.
 */
export async function settleFeishuThreadRootWait(
  tx: DatabaseTransaction,
  input: { waitId: string; at: Date },
): Promise<FeishuThreadRootWait | null> {
  const [peek] = await tx.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, input.waitId)).limit(1);
  if (!peek) return null;
  await lockFeishuThreadRootScope(tx, peek);
  const wait = await lockedWait(tx, input.waitId);
  if (!wait || wait.state !== "waiting") return wait;
  return (await decide(tx, wait, input.at)) ?? wait;
}

/**
 * The pair moved (unpaired, re-paired, reinstalled; the shared worker's
 * recheck): a wait that still owes a reply ends as `binding_changed`, whether
 * still waiting or with its result chosen but not delivered (peng #71
 * 2cce8106), and its uncommitted shared event is ended in the same
 * transaction. A delivered result keeps its state. Null when nothing was owed.
 */
export async function markFeishuThreadRootWaitBindingChanged(
  tx: DatabaseTransaction,
  input: { waitId: string; at: Date },
): Promise<FeishuThreadRootWait | null> {
  const [row] = await tx.update(feishuThreadRootWaits).set({
    state: "binding_changed",
    resolvedAt: sql`COALESCE(${feishuThreadRootWaits.resolvedAt}, ${input.at})`,
    rootLinkId: null,
    rootAcceptedAt: null,
  }).where(and(eq(feishuThreadRootWaits.id, input.waitId), owesReply())).returning();
  if (row) await endSharedEvents(tx, [row.inboundEventId], "binding_changed", input.at);
  return row ?? null;
}

/** A wait that still owes something: waiting, or a chosen result not yet delivered. */
function owesReply() {
  return sql`(${feishuThreadRootWaits.state} = 'waiting'
    OR (${feishuThreadRootWaits.state} IN ('root_linked', 'timed_out') AND ${feishuThreadRootWaits.deliveredAt} IS NULL))`;
}

/** End shared inbound events that are not committed yet: `revoked`, payload erased, never claimed again. */
async function endSharedEvents(tx: DatabaseTransaction, ids: string[], reason: string, at: Date): Promise<void> {
  if (ids.length === 0) return;
  await tx.update(externalInboundEvents).set({
    status: "revoked",
    encryptedPayload: null,
    envelopeKeyId: null,
    payloadExpiresAt: null,
    payloadErasedAt: at,
    payloadTombstoneDigest: sql`encode(sha256(convert_to(${externalInboundEvents.id}::text || ':' || ${externalInboundEvents.normalizedPayloadDigest} || ':revoked:' || ${reason}, 'UTF8')), 'hex')`,
    committedMessageId: null,
    outcomeReason: reason,
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: at,
  }).where(and(
    inArray(externalInboundEvents.id, ids),
    inArray(externalInboundEvents.status, ["queued", "processing"]),
  ));
}

/** In the reply's own commit: this resolution has been delivered. False when it already was. */
export async function markFeishuThreadRootWaitDelivered(
  tx: DatabaseTransaction,
  input: { waitId: string; at: Date },
): Promise<boolean> {
  const rows = await tx.update(feishuThreadRootWaits).set({ deliveredAt: input.at }).where(and(
    eq(feishuThreadRootWaits.id, input.waitId),
    inArray(feishuThreadRootWaits.state, ["root_linked", "timed_out"]),
    isNull(feishuThreadRootWaits.deliveredAt),
  )).returning({ id: feishuThreadRootWaits.id });
  return rows.length > 0;
}

/** Waits whose deadline has passed and are still waiting (the timeout scan), oldest first. */
export async function listDueFeishuThreadRootWaits(
  executor: DatabaseExecutor,
  input: { at: Date; limit: number },
): Promise<FeishuThreadRootWait[]> {
  return executor.select().from(feishuThreadRootWaits).where(and(
    eq(feishuThreadRootWaits.state, "waiting"),
    lte(feishuThreadRootWaits.deadlineAt, input.at),
  )).orderBy(asc(feishuThreadRootWaits.deadlineAt), asc(feishuThreadRootWaits.id)).limit(input.limit);
}

/** Resolutions chosen but not yet delivered (after a restart), oldest first. */
export async function listUndeliveredFeishuThreadRootWaits(
  executor: DatabaseExecutor,
  input: { limit: number },
): Promise<FeishuThreadRootWait[]> {
  return executor.select().from(feishuThreadRootWaits).where(and(
    inArray(feishuThreadRootWaits.state, ["root_linked", "timed_out"]),
    isNull(feishuThreadRootWaits.deliveredAt),
  )).orderBy(asc(feishuThreadRootWaits.resolvedAt), asc(feishuThreadRootWaits.id)).limit(input.limit);
}

/**
 * Disconnect (in its transaction): every wait of the registration that still
 * owes something is `cancelled`: those still waiting, and those whose result
 * was chosen (root_linked, timed_out) but not delivered yet (peng #71
 * 7fe37723), which a restart scan would otherwise pick up. Their shared
 * inbound events, if not committed, are ended (`revoked`, payload erased), so
 * no worker claims them again and nothing is sent for an App ID that may next
 * belong to someone else (Tenny #71 b48df8e0 item 4). Delivered results stay.
 */
export async function cancelFeishuThreadRootWaits(
  tx: DatabaseTransaction,
  input: { registrationId: string; at: Date },
): Promise<number> {
  const cancelled = await tx.update(feishuThreadRootWaits).set({
    state: "cancelled",
    // A chosen result keeps the time it was chosen; a waiting one is resolved now.
    resolvedAt: sql`COALESCE(${feishuThreadRootWaits.resolvedAt}, ${input.at})`,
    rootLinkId: null,
    rootAcceptedAt: null,
  }).where(and(
    eq(feishuThreadRootWaits.registrationId, input.registrationId),
    owesReply(),
  )).returning({ inboundEventId: feishuThreadRootWaits.inboundEventId });
  await endSharedEvents(tx, cancelled.map((row) => row.inboundEventId), "registration_disconnected", input.at);
  return cancelled.length;
}
