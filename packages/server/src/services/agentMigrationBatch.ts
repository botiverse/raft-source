// Batch migration confirm card (#wg-agent-migration:#31, contract v2
// work/batchmig/CONTRACT.md): an agent prepares up to 10 moves to other
// Computers on one card; a person checks them live and confirms once; the
// server runs them one at a time (agentMigrationBatchExecutor.ts).
//
// This file is the batch's state: prepare (§1), withdraw, confirm (§3), stop,
// the expiry sweep (§2), and the item and batch transitions the executor and
// the target's readiness signal write. Every transition is a conditional
// update from the state it leaves, so two writers (two replicas, a stop and
// the executor, the readiness signal and the active timeout) never both win;
// whoever wins reports it (agentMigrationBatchReports.ts).
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  AGENT_MIGRATION_BATCH_MAX_ITEMS,
  agentMigrationBatchItems,
  agentMigrationBatches,
  agents,
  machines,
  type AgentMigrationBatchManifest,
} from "../db/schema";
import { lockActorMembershipRow, ServerMembershipRevokedError } from "../lib/actorMembershipFence";
import { getActorServerRoleInServer, userCanActOnAgentResource } from "../lib/actorPermissions";
import { evaluateFeatureFlag } from "./featureFlagService";
import { recordIntegrationAuditEvent } from "./integrationAuditService";

export type AgentMigrationBatchRow = typeof agentMigrationBatches.$inferSelect;
export type AgentMigrationBatchItemRow = typeof agentMigrationBatchItems.$inferSelect;

/** Expiry of a pending card (contract §1, Q5): default and bounds, minutes. */
export const AGENT_MIGRATION_BATCH_EXPIRY_MINUTES = { default: 60, min: 10, max: 24 * 60 } as const;

/** A batch refusal: the route answers it with refuse() (status, code, sentence, details). */
export class AgentMigrationBatchRefusal extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 422,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentMigrationBatchRefusal";
  }
}

export const batchNotFound = () => new AgentMigrationBatchRefusal(404, "BATCH_NOT_FOUND", "This batch migration card was not found on this server.");

/** Whether batch migration is on for this server (agent_migration_batch_v0; missing or failing = off). */
export async function isAgentMigrationBatchEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch (err) {
    console.warn("[migration-batch] flag evaluation failed; reading it as off", err instanceof Error ? err.message : err);
    return false;
  }
}

export async function requireAgentMigrationBatchEnabled(serverId: string): Promise<void> {
  if (!await isAgentMigrationBatchEnabled(serverId)) {
    throw new AgentMigrationBatchRefusal(404, "FEATURE_DISABLED", "Batch migration is not enabled on this server.");
  }
}

/** Canonical JSON (keys sorted at every level), the form manifest_sha256 hashes (contract §2). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function agentMigrationBatchManifestSha256(manifest: AgentMigrationBatchManifest): string {
  return createHash("sha256").update(canonicalJson(manifest)).digest("hex");
}

// ── Prepare (contract §1) ────────────────────────────────────────────────────

/** One move as the agent wrote it: handles or ids. */
export interface AgentMigrationBatchRequestItem {
  agent: string;
  from: string;
  to: string;
}

/** A checked batch, ready to be recorded once its card is posted (recordAgentMigrationBatch). */
export interface AgentMigrationBatchPlan {
  serverId: string;
  batchId: string;
  preparedByAgentId: string;
  manifest: AgentMigrationBatchManifest;
  manifestSha256: string;
  expiresAt: Date;
}

const handleOf = (value: string) => value.trim().replace(/^@/, "");
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Agents of these ids already in another batch still to run (pending and not
 * past its expiry, or running), with that batch. Joins the batch's state: an
 * item's own state alone is not enough (an expiry or withdraw the sweep has
 * not reached yet leaves it pending).
 */
async function agentsInActiveBatches(executor: DatabaseExecutor, agentIds: readonly string[], now: Date): Promise<Array<{ agentId: string; batchId: string }>> {
  if (agentIds.length === 0) return [];
  return await executor.select({ agentId: agentMigrationBatchItems.agentId, batchId: agentMigrationBatchItems.batchId })
    .from(agentMigrationBatchItems)
    .innerJoin(agentMigrationBatches, eq(agentMigrationBatches.id, agentMigrationBatchItems.batchId))
    .where(and(
      inArray(agentMigrationBatchItems.agentId, [...agentIds]),
      inArray(agentMigrationBatchItems.state, ["pending", "running"]),
      or(
        eq(agentMigrationBatches.state, "running"),
        and(eq(agentMigrationBatches.state, "pending"), gt(agentMigrationBatches.expiresAt, now)),
      ),
    ));
}

/**
 * Checks an agent's list and freezes it as a manifest (contract §1): 1–10
 * moves, each agent once, on this server, not deleted, not a personal
 * assistant, `from` its Computer now, `to` another Computer of this server,
 * in no other batch still to run; `expiresInMinutes` 10–1440 (default 60).
 * Refuses the whole list on the first problem (AgentMigrationBatchRefusal);
 * writes nothing.
 */
export async function planAgentMigrationBatch(input: {
  serverId: string;
  preparedByAgentId: string;
  items: unknown;
  expiresInMinutes?: unknown;
  now: Date;
}): Promise<AgentMigrationBatchPlan> {
  await requireAgentMigrationBatchEnabled(input.serverId);
  const items = input.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new AgentMigrationBatchRefusal(400, "BATCH_INVALID", "A batch needs a list of 1 to 10 moves, each with agent, from and to.");
  }
  if (items.length > AGENT_MIGRATION_BATCH_MAX_ITEMS) {
    throw new AgentMigrationBatchRefusal(422, "BATCH_TOO_LARGE", `A batch holds at most ${AGENT_MIGRATION_BATCH_MAX_ITEMS} moves; this one has ${items.length}. Split it into several cards.`, {
      maxItems: AGENT_MIGRATION_BATCH_MAX_ITEMS, items: items.length,
    });
  }
  const expiresInMinutes = input.expiresInMinutes ?? AGENT_MIGRATION_BATCH_EXPIRY_MINUTES.default;
  if (typeof expiresInMinutes !== "number" || !Number.isInteger(expiresInMinutes)
    || expiresInMinutes < AGENT_MIGRATION_BATCH_EXPIRY_MINUTES.min || expiresInMinutes > AGENT_MIGRATION_BATCH_EXPIRY_MINUTES.max) {
    throw new AgentMigrationBatchRefusal(400, "BATCH_INVALID", `The card's expiry must be a whole number of minutes from ${AGENT_MIGRATION_BATCH_EXPIRY_MINUTES.min} to ${AGENT_MIGRATION_BATCH_EXPIRY_MINUTES.max}.`);
  }
  const requested = items.map((item, index): AgentMigrationBatchRequestItem => {
    const fields = item && typeof item === "object" ? item as Record<string, unknown> : {};
    if (typeof fields.agent !== "string" || typeof fields.from !== "string" || typeof fields.to !== "string"
      || !handleOf(fields.agent) || !fields.from.trim() || !fields.to.trim()) {
      throw new AgentMigrationBatchRefusal(400, "BATCH_INVALID", `Move ${index + 1} needs an agent, a from Computer and a to Computer.`, { index });
    }
    return { agent: handleOf(fields.agent), from: fields.from.trim(), to: fields.to.trim() };
  });

  const db = getDb();
  const agentRefs = requested.map((item) => item.agent);
  const agentIdRefs = agentRefs.filter((ref) => UUID_PATTERN.test(ref)).map((ref) => ref.toLowerCase());
  const serverAgents = await db.select({
    id: agents.id, name: agents.name, machineId: agents.machineId, assistantOwnerUserId: agents.assistantOwnerUserId,
  }).from(agents).where(and(
    eq(agents.serverId, input.serverId),
    isNull(agents.deletedAt),
    agentIdRefs.length > 0 ? or(inArray(agents.name, agentRefs), inArray(agents.id, agentIdRefs)) : inArray(agents.name, agentRefs),
  ));
  const serverMachines = await db.select({ id: machines.id, name: machines.name }).from(machines).where(eq(machines.serverId, input.serverId));
  const agentFor = (ref: string) => serverAgents.find((agent) => (UUID_PATTERN.test(ref) && agent.id === ref.toLowerCase()) || agent.name === ref);
  const machineFor = (ref: string) => serverMachines.find((machine) => (UUID_PATTERN.test(ref) && machine.id === ref.toLowerCase()) || machine.name === ref);

  const seen = new Set<string>();
  const resolved = requested.map((item, index) => {
    const agent = agentFor(item.agent);
    if (!agent) throw new AgentMigrationBatchRefusal(422, "BATCH_INVALID", `Move ${index + 1}: no agent named ${item.agent} on this server.`, { index });
    if (seen.has(agent.id)) throw new AgentMigrationBatchRefusal(422, "BATCH_DUPLICATE_AGENT", `Move ${index + 1}: @${agent.name} is already in this batch; list each agent once.`, { index });
    seen.add(agent.id);
    if (agent.assistantOwnerUserId) throw new AgentMigrationBatchRefusal(422, "BATCH_INVALID", `Move ${index + 1}: @${agent.name} is a personal assistant, which is never on a Computer.`, { index });
    const from = machineFor(item.from);
    if (!from || agent.machineId !== from.id) {
      throw new AgentMigrationBatchRefusal(409, "BATCH_SOURCE_MISMATCH", `Move ${index + 1}: @${agent.name} is not on ${item.from} now; check where it runs and prepare the card again.`, { index });
    }
    const to = machineFor(item.to);
    if (!to) throw new AgentMigrationBatchRefusal(422, "TARGET_COMPUTER_NOT_IN_SERVER", `Move ${index + 1}: ${item.to} is not a Computer of this server (a batch moves to Computers only).`, { index });
    if (to.id === from.id) throw new AgentMigrationBatchRefusal(422, "TARGET_COMPUTER_MATCHES_SOURCE", `Move ${index + 1}: @${agent.name} would move to the Computer it is on.`, { index });
    return { agentId: agent.id, sourceMachineId: from.id, targetMachineId: to.id };
  });
  const busy = await agentsInActiveBatches(db, resolved.map((item) => item.agentId), input.now);
  if (busy.length > 0) {
    const index = resolved.findIndex((item) => item.agentId === busy[0]!.agentId);
    throw new AgentMigrationBatchRefusal(409, "BATCH_AGENT_IN_OTHER_BATCH", `Move ${index + 1}: @${agentFor(busy[0]!.agentId)?.name ?? busy[0]!.agentId} is already in another batch that has not finished.`, {
      index, batchId: busy[0]!.batchId,
    });
  }

  const batchId = randomUUID();
  const expiresAt = new Date(input.now.getTime() + expiresInMinutes * 60_000);
  const manifest: AgentMigrationBatchManifest = { v: 1, serverId: input.serverId, batchId, items: resolved, expiresAt: expiresAt.toISOString() };
  return {
    serverId: input.serverId,
    batchId,
    preparedByAgentId: input.preparedByAgentId,
    manifest,
    manifestSha256: agentMigrationBatchManifestSha256(manifest),
    expiresAt,
  };
}

/**
 * Records a planned batch once its card is posted (the card's message and the
 * conversation it is in), with its items, in one transaction. Locks the
 * agents' rows so two prepares of one agent run one after the other, and
 * checks "one active batch per agent" again under those locks.
 *
 * `executor`: the card's own transaction when prepare posts the card
 * (actionCardsService), so a refusal here rolls the card back too and no
 * card is left without its batch.
 */
export async function recordAgentMigrationBatch(
  plan: AgentMigrationBatchPlan,
  card: { messageId: string; channelId: string },
  now: Date,
  executor: DatabaseExecutor = getDb(),
): Promise<AgentMigrationBatchRow> {
  return await executor.transaction(async (tx) => {
    const agentIds = plan.manifest.items.map((item) => item.agentId);
    await tx.select({ id: agents.id }).from(agents).where(inArray(agents.id, agentIds)).orderBy(asc(agents.id)).for("update");
    const busy = await agentsInActiveBatches(tx, agentIds, now);
    if (busy.length > 0) {
      throw new AgentMigrationBatchRefusal(409, "BATCH_AGENT_IN_OTHER_BATCH", "An agent of this batch was put in another batch meanwhile; prepare the card again.", { batchId: busy[0]!.batchId });
    }
    const [batch] = await tx.insert(agentMigrationBatches).values({
      id: plan.batchId,
      serverId: plan.serverId,
      cardMessageId: card.messageId,
      reportChannelId: card.channelId,
      preparedByAgentId: plan.preparedByAgentId,
      manifest: plan.manifest,
      manifestSha256: plan.manifestSha256,
      state: "pending",
      expiresAt: plan.expiresAt,
      createdAt: now,
    }).returning();
    await tx.insert(agentMigrationBatchItems).values(plan.manifest.items.map((item, idx) => ({ batchId: plan.batchId, idx, ...item, state: "pending" as const })));
    await recordIntegrationAuditEvent({
      serverId: plan.serverId,
      eventType: "agent.migration_batch_prepared",
      outcome: "success",
      source: "api",
      actor: { type: "agent", id: plan.preparedByAgentId },
      target: { type: "agent_migration_batch", id: plan.batchId },
      metadata: { batchId: plan.batchId, items: plan.manifest.items.length, manifestSha256: plan.manifestSha256 },
    }, tx);
    return batch!;
  });
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function getAgentMigrationBatch(serverId: string, batchId: string, executor: DatabaseExecutor = getDb()): Promise<AgentMigrationBatchRow | null> {
  if (!UUID_PATTERN.test(batchId)) return null;
  const [batch] = await executor.select().from(agentMigrationBatches)
    .where(and(eq(agentMigrationBatches.id, batchId), eq(agentMigrationBatches.serverId, serverId))).limit(1);
  return batch ?? null;
}

export async function getAgentMigrationBatchItems(batchId: string, executor: DatabaseExecutor = getDb()): Promise<AgentMigrationBatchItemRow[]> {
  return await executor.select().from(agentMigrationBatchItems)
    .where(eq(agentMigrationBatchItems.batchId, batchId)).orderBy(asc(agentMigrationBatchItems.idx));
}

/** Whether the person may move this agent (the single move's rule: migrateAgents on it). */
export async function userMayMigrateAgent(serverId: string, userId: string, agentId: string): Promise<boolean> {
  const [agent] = await getDb().select({
    creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId,
  }).from(agents).where(and(eq(agents.id, agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt))).limit(1);
  if (!agent) return false;
  const role = await getActorServerRoleInServer(serverId, "user", userId);
  return userCanActOnAgentResource(role, userId, agent, "migrateAgents");
}

// ── Withdraw (contract §1), confirm (§3), stop ───────────────────────────────

/**
 * Withdraws a pending card: only its preparer, or a server owner or admin
 * (Tenny e63338e9). Its items are skipped, so they hold no agent any more.
 *
 * A person's owner/admin role is decided inside the writing transaction, under
 * the actor membership fence (lockActorMembershipRow, after `servers` FOR SHARE
 * as in lockAgentMigrationActorAuthority), so a role change or removal that
 * commits first is seen and one that comes later waits for this write: an admin
 * demoted before the write cannot withdraw (Tenny c906fcee; the route's `pure`
 * classification). The read before the transaction only answers early.
 */
export async function withdrawAgentMigrationBatch(input: {
  serverId: string;
  batchId: string;
  actor: { type: "agent" | "user"; id: string };
  now: Date;
}): Promise<AgentMigrationBatchRow> {
  const batch = await getAgentMigrationBatch(input.serverId, input.batchId);
  if (!batch) throw batchNotFound();
  const forbidden = () => new AgentMigrationBatchRefusal(403, "BATCH_WITHDRAW_FORBIDDEN", "Only the agent that prepared this card or a server owner or admin can withdraw it.");
  const isPreparer = input.actor.type === "agent" && batch.preparedByAgentId === input.actor.id;
  if (!isPreparer) {
    // Agents other than the preparer are refused whatever their role (an agent holds no owner/admin role).
    if (input.actor.type !== "user") throw forbidden();
    const role = await getActorServerRoleInServer(input.serverId, "user", input.actor.id);
    if (role !== "owner" && role !== "admin") throw forbidden();
  }
  const userId = input.actor.type === "user" ? input.actor.id : null;
  const ended = await endPendingBatch(batch.id, "cancelled", input.now, userId, userId === null ? undefined : async (tx) => {
    await tx.execute(sql`SELECT id FROM servers WHERE id = ${input.serverId} FOR SHARE`);
    let lockedRole: string;
    try {
      lockedRole = await lockActorMembershipRow(tx, input.serverId, userId, "share");
    } catch (err) {
      if (err instanceof ServerMembershipRevokedError) throw forbidden();
      throw err;
    }
    if (lockedRole !== "owner" && lockedRole !== "admin") throw forbidden();
  });
  if (!ended) throw new AgentMigrationBatchRefusal(409, "BATCH_NOT_PENDING", "This card was already confirmed, withdrawn or expired.");
  return ended;
}

/**
 * pending → expired | cancelled, items skipped; null when it was not pending (one end only).
 * `authorize` runs first in the transaction and throws to refuse (rolling it back).
 */
async function endPendingBatch(
  batchId: string,
  state: "expired" | "cancelled",
  now: Date,
  stoppedByUserId: string | null,
  authorize?: (tx: DatabaseExecutor) => Promise<void>,
): Promise<AgentMigrationBatchRow | null> {
  return await getDb().transaction(async (tx) => {
    if (authorize) await authorize(tx);
    const [ended] = await tx.update(agentMigrationBatches)
      .set({ state, finishedAt: now, ...(stoppedByUserId ? { stoppedByUserId } : {}) })
      .where(and(
        eq(agentMigrationBatches.id, batchId),
        eq(agentMigrationBatches.state, "pending"),
        ...(state === "expired" ? [lte(agentMigrationBatches.expiresAt, now)] : []),
      ))
      .returning();
    if (!ended) return null;
    await tx.update(agentMigrationBatchItems).set({ state: "skipped", finishedAt: now })
      .where(and(eq(agentMigrationBatchItems.batchId, batchId), eq(agentMigrationBatchItems.state, "pending")));
    await recordBatchFinishedAudit(tx, ended);
    return ended;
  });
}

/** Pending batches past their expiry, ended as expired (each reported once by the caller). */
export async function expireDueAgentMigrationBatches(now: Date, limit = 20): Promise<AgentMigrationBatchRow[]> {
  const due = await getDb().select({ id: agentMigrationBatches.id }).from(agentMigrationBatches)
    .where(and(eq(agentMigrationBatches.state, "pending"), lte(agentMigrationBatches.expiresAt, now)))
    .orderBy(asc(agentMigrationBatches.expiresAt)).limit(limit);
  const ended: AgentMigrationBatchRow[] = [];
  for (const { id } of due) {
    const batch = await endPendingBatch(id, "expired", now, null);
    if (batch) ended.push(batch);
  }
  return ended;
}

/**
 * The confirmation's write (contract §3 step 4): pending → running for this
 * person, only while still pending, unexpired and on this manifest, so of two
 * confirmations one wins. The caller ran every check before. Null: it lost.
 */
export async function markAgentMigrationBatchConfirmed(input: {
  batchId: string;
  manifestSha256: string;
  userId: string;
  now: Date;
}): Promise<AgentMigrationBatchRow | null> {
  return await getDb().transaction(async (tx) => {
    const [running] = await tx.update(agentMigrationBatches)
      .set({ state: "running", confirmedByUserId: input.userId, confirmedAt: input.now })
      .where(and(
        eq(agentMigrationBatches.id, input.batchId),
        eq(agentMigrationBatches.state, "pending"),
        gt(agentMigrationBatches.expiresAt, input.now),
        eq(agentMigrationBatches.manifestSha256, input.manifestSha256),
      ))
      .returning();
    if (!running) return null;
    await recordIntegrationAuditEvent({
      serverId: running.serverId,
      eventType: "agent.migration_batch_confirmed",
      outcome: "success",
      source: "web",
      actor: { type: "human", id: input.userId },
      requester: running.preparedByAgentId ? { type: "agent", id: running.preparedByAgentId } : null,
      target: { type: "agent_migration_batch", id: running.id },
      metadata: { batchId: running.id, items: running.manifest.items.length, manifestSha256: running.manifestSha256 },
    }, tx);
    return running;
  });
}

/**
 * Stop after the current item (contract §3, Q6): the confirmer, or a person
 * who may move every agent of the batch. Items still to run are skipped; the
 * running item (if any) goes on to its own end, then the batch is cancelled
 * (the executor finishes it). A running item not started yet (waiting out a
 * retryable refusal) is skipped by the executor's next pass. With no running
 * item it is cancelled now.
 */
export async function stopAgentMigrationBatch(input: { serverId: string; batchId: string; userId: string; now: Date }): Promise<{
  batch: AgentMigrationBatchRow;
  finished: boolean;
}> {
  const batch = await getAgentMigrationBatch(input.serverId, input.batchId);
  if (!batch) throw batchNotFound();
  if (batch.state !== "running") throw new AgentMigrationBatchRefusal(409, "BATCH_NOT_RUNNING", "Only a running batch can be stopped; a card not yet confirmed is withdrawn instead.");
  if (batch.confirmedByUserId !== input.userId) {
    for (const item of batch.manifest.items) {
      if (!await userMayMigrateAgent(input.serverId, input.userId, item.agentId)) {
        throw new AgentMigrationBatchRefusal(403, "BATCH_STOP_FORBIDDEN", "Only the person who confirmed this batch, or someone who may move each of its agents, can stop it.");
      }
    }
  }
  const stopped = await getDb().transaction(async (tx) => {
    const [row] = await tx.update(agentMigrationBatches).set({ stoppedByUserId: input.userId })
      .where(and(eq(agentMigrationBatches.id, batch.id), eq(agentMigrationBatches.state, "running"), isNull(agentMigrationBatches.stoppedByUserId)))
      .returning();
    if (!row) return null;
    await tx.update(agentMigrationBatchItems).set({ state: "skipped", finishedAt: input.now })
      .where(and(eq(agentMigrationBatchItems.batchId, batch.id), eq(agentMigrationBatchItems.state, "pending")));
    await recordIntegrationAuditEvent({
      serverId: row.serverId,
      eventType: "agent.migration_batch_stopped",
      outcome: "success",
      source: "web",
      actor: { type: "human", id: input.userId },
      target: { type: "agent_migration_batch", id: row.id },
      metadata: { batchId: row.id },
    }, tx);
    return row;
  });
  if (!stopped) throw new AgentMigrationBatchRefusal(409, "BATCH_NOT_RUNNING", "This batch already finished or was already stopped.");
  const finished = await finishAgentMigrationBatchIfDone(stopped.id, input.now);
  return { batch: finished ?? stopped, finished: finished !== null };
}

// ── Item and batch transitions (executor, readiness signal) ──────────────────

/** pending → running for the next item (the executor's, under its lease). False when it was not pending. */
export async function markAgentMigrationBatchItemRunning(batchId: string, idx: number, now: Date): Promise<boolean> {
  const rows = await getDb().update(agentMigrationBatchItems).set({ state: "running", startedAt: now })
    .where(and(
      eq(agentMigrationBatchItems.batchId, batchId),
      eq(agentMigrationBatchItems.idx, idx),
      eq(agentMigrationBatchItems.state, "pending"),
      // Only in a running batch nobody stopped.
      inArray(agentMigrationBatchItems.batchId, getDb().select({ id: agentMigrationBatches.id }).from(agentMigrationBatches)
        .where(and(eq(agentMigrationBatches.id, batchId), eq(agentMigrationBatches.state, "running"), isNull(agentMigrationBatches.stoppedByUserId)))),
    ))
    .returning({ idx: agentMigrationBatchItems.idx });
  return rows.length > 0;
}

/**
 * running → skipped for a move that never started (no migration): the batch
 * was stopped while it waited to start (a retryable refusal). False when it
 * was not running or a start claimed it first.
 */
export async function markAgentMigrationBatchItemSkippedUnstarted(batchId: string, idx: number, now: Date): Promise<boolean> {
  const rows = await getDb().update(agentMigrationBatchItems).set({ state: "skipped", finishedAt: now })
    .where(and(eq(agentMigrationBatchItems.batchId, batchId), eq(agentMigrationBatchItems.idx, idx), eq(agentMigrationBatchItems.state, "running"), isNull(agentMigrationBatchItems.migrationId)))
    .returning({ idx: agentMigrationBatchItems.idx });
  return rows.length > 0;
}

/** Recovery: the item records the migration its start wrote (a crash between the start's commit and the executor reading it). */
export async function linkAgentMigrationBatchItemMigration(batchId: string, idx: number, migrationId: string): Promise<boolean> {
  const rows = await getDb().update(agentMigrationBatchItems).set({ migrationId })
    .where(and(eq(agentMigrationBatchItems.batchId, batchId), eq(agentMigrationBatchItems.idx, idx), eq(agentMigrationBatchItems.state, "running"), isNull(agentMigrationBatchItems.migrationId)))
    .returning({ idx: agentMigrationBatchItems.idx });
  return rows.length > 0;
}

/** running → succeeded (the target reported the agent up). Null when it was not running. */
export async function markAgentMigrationBatchItemSucceeded(batchId: string, idx: number, now: Date): Promise<AgentMigrationBatchItemRow | null> {
  const [row] = await getDb().update(agentMigrationBatchItems).set({ state: "succeeded", finishedAt: now })
    .where(and(eq(agentMigrationBatchItems.batchId, batchId), eq(agentMigrationBatchItems.idx, idx), eq(agentMigrationBatchItems.state, "running")))
    .returning();
  return row ?? null;
}

/**
 * running → failed with the reason, and every item still to run skipped (stop
 * on failure, contract §5 step 3), in one transaction. Null when it was not running.
 */
export async function markAgentMigrationBatchItemFailed(input: {
  batchId: string;
  idx: number;
  code: string;
  message: string;
  migrationId?: string | null;
  now: Date;
}): Promise<AgentMigrationBatchItemRow | null> {
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.update(agentMigrationBatchItems)
      .set({
        state: "failed",
        failureCode: input.code.slice(0, 200),
        failureMessage: input.message.slice(0, 2000),
        finishedAt: input.now,
        ...(input.migrationId ? { migrationId: sql`coalesce(${agentMigrationBatchItems.migrationId}, ${input.migrationId}::uuid)` } : {}),
      })
      .where(and(eq(agentMigrationBatchItems.batchId, input.batchId), eq(agentMigrationBatchItems.idx, input.idx), eq(agentMigrationBatchItems.state, "running")))
      .returning();
    if (!row) return null;
    await tx.update(agentMigrationBatchItems).set({ state: "skipped", finishedAt: input.now })
      .where(and(eq(agentMigrationBatchItems.batchId, input.batchId), eq(agentMigrationBatchItems.state, "pending")));
    return row;
  });
}

/**
 * Ends a running batch with no item running or still to run: `cancelled`
 * when someone stopped it, `stopped_on_failure` when an item failed, else
 * `completed`. Null when it was not running or still has work.
 */
export async function finishAgentMigrationBatchIfDone(batchId: string, now: Date): Promise<AgentMigrationBatchRow | null> {
  return await getDb().transaction(async (tx) => {
    const [batch] = await tx.select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batchId)).for("update").limit(1);
    if (!batch || batch.state !== "running") return null;
    const items = await getAgentMigrationBatchItems(batchId, tx);
    if (items.some((item) => item.state === "pending" || item.state === "running")) return null;
    const state = batch.stoppedByUserId ? "cancelled" as const
      : items.some((item) => item.state === "failed") ? "stopped_on_failure" as const
        : "completed" as const;
    const [ended] = await tx.update(agentMigrationBatches)
      .set({ state, finishedAt: now, leaseId: null, leaseExpiresAt: null })
      .where(and(eq(agentMigrationBatches.id, batchId), eq(agentMigrationBatches.state, "running")))
      .returning();
    if (!ended) return null;
    await recordBatchFinishedAudit(tx, ended, items);
    return ended;
  });
}

async function recordBatchFinishedAudit(executor: DatabaseExecutor, batch: AgentMigrationBatchRow, items?: readonly AgentMigrationBatchItemRow[]): Promise<void> {
  const count = (state: AgentMigrationBatchItemRow["state"]) => items?.filter((item) => item.state === state).length ?? 0;
  await recordIntegrationAuditEvent({
    serverId: batch.serverId,
    eventType: "agent.migration_batch_finished",
    outcome: batch.state === "completed" ? "success" : "failure",
    source: "system",
    actor: { type: "system" },
    target: { type: "agent_migration_batch", id: batch.id },
    metadata: {
      batchId: batch.id,
      state: batch.state,
      succeeded: count("succeeded"),
      failed: count("failed"),
      skipped: items ? count("skipped") : batch.manifest.items.length,
    },
  }, executor);
}
