// The `agent:migrate_batch` card (#wg-agent-migration:#31, contract v2 §1–§2,
// docs/contracts/agent-migration-batch.md): how a batch becomes a card at
// prepare, and how the card is redrawn as the batch moves on.
//
// - Prepare (planAgentMigrationBatchCard): the agent's list is checked and
//   frozen (planAgentMigrationBatch), every move is checked once as it is now
//   (runAgentMigrationBatchPrecheck, no viewer: a snapshot the card shows and
//   prepare answers with, never what confirm goes by), and the card stores
//   ids only. actionCardsService posts it and records the batch in the card's
//   own transaction (recordAgentMigrationBatch), so a refusal there (another
//   batch took an agent meanwhile) posts no card.
// - Redraw (redrawAgentMigrationBatchCard): the batch's row and items decide
//   the card. Confirmed (running or ended after a confirmation): the card is
//   `executed` by the person who confirmed, its result the batch's state and
//   each move's. Withdrawn before anyone confirmed: `withdrawn`. Expired:
//   `expired`. Still pending: unchanged. Written under the card's source lock
//   (as every card write), then pushed to open clients.
import { and, eq, inArray } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import type {
  ActionCardMetadata,
  ActionCardResult,
  AgentMigrateBatchAction,
  AgentMigrateBatchAgentAction,
  AgentMigrationBatchCardState,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agentMigrationBatches, agents, messages, users } from "../db/schema";
import {
  batchNotFound,
  getAgentMigrationBatchItems,
  withdrawAgentMigrationBatch,
  planAgentMigrationBatch,
  type AgentMigrationBatchItemRow,
  type AgentMigrationBatchPlan,
  type AgentMigrationBatchRow,
} from "./agentMigrationBatch";
import { runAgentMigrationBatchPrecheck, TARGET_RUNTIME_UNVERIFIED, type BatchPrecheck } from "./agentMigrationBatchPrecheck";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { lockActionCardSourceInTransaction } from "./actionCardConversionService";
import { actionCardPresentationFor, storedActionCardSpecNames } from "./actionCardPresentation";

/** A checked batch ready to post as a card: what the card stores, the plan to record once posted, and the checks at prepare. */
export interface AgentMigrationBatchCardPlan {
  plan: AgentMigrationBatchPlan;
  precheck: BatchPrecheck;
  storedAction: AgentMigrateBatchAction;
  /** The moved agents' names (id -> name), for the card's fallbacks. */
  agentNames: Record<string, string>;
}

/**
 * A move's check at prepare, as the card marks it. Prepare has no person, so
 * whether one may move the agent is not known (it is the viewer's), and the
 * target is not asked about the runtime's sign-in: its stored status answers,
 * and "could not confirm" (TARGET_RUNTIME_UNVERIFIED) only means not checked
 * yet. Any other failing check marks the move failed, with its code.
 */
export function precheckMark(item: BatchPrecheck["items"][number]): Pick<AgentMigrateBatchAction["items"][number], "precheck" | "precheckCode"> {
  const failed = item.checks.find((check) => check.status === "fail" && check.code !== TARGET_RUNTIME_UNVERIFIED);
  if (failed) return { precheck: "fail", ...(failed.code ? { precheckCode: failed.code.slice(0, 80) } : {}) };
  // A `warn` (running Workers) is settled: it never blocks the move.
  const settled = item.checks.every((check) => check.check === "permission" || check.status === "pass" || check.status === "warn");
  return { precheck: settled ? "pass" : "unknown" };
}

/**
 * Checks and freezes an agent's batch for its card (contract §1). Refuses
 * the whole list on the first problem (AgentMigrationBatchRefusal: the
 * caller answers it as the card's refusal). Writes nothing.
 */
export async function planAgentMigrationBatchCard(input: {
  serverId: string;
  requesterAgentId: string;
  action: AgentMigrateBatchAgentAction;
  orchestrator: AgentOrchestrator | null | undefined;
  now: Date;
}): Promise<AgentMigrationBatchCardPlan> {
  const plan = await planAgentMigrationBatch({
    serverId: input.serverId,
    preparedByAgentId: input.requesterAgentId,
    items: input.action.items,
    expiresInMinutes: input.action.expiresInMinutes,
    now: input.now,
  });
  const precheck = await runAgentMigrationBatchPrecheck({
    serverId: input.serverId,
    manifest: plan.manifest,
    orchestrator: input.orchestrator ?? undefined,
    viewerUserId: null,
    now: input.now,
  });
  const agentIds = plan.manifest.items.map((item) => item.agentId);
  const named = await getDb().select({ id: agents.id, name: agents.name, displayName: agents.displayName }).from(agents).where(inArray(agents.id, agentIds));
  const storedAction: AgentMigrateBatchAction = {
    type: "agent:migrate_batch",
    batchId: plan.batchId,
    items: plan.manifest.items.map((item, index) => {
      const checked = precheck.items.find((candidate) => candidate.index === index);
      return { ...item, ...(checked ? precheckMark(checked) : { precheck: "unknown" as const }) };
    }),
    expiresAt: plan.expiresAt.toISOString(),
    ...(input.action.draftHint ? { draftHint: input.action.draftHint } : {}),
  };
  return {
    plan,
    precheck,
    storedAction,
    agentNames: Object.fromEntries(named.map((row) => [row.id, row.displayName || row.name])),
  };
}

/** What prepare answers about the batch (contract §1: batchId, manifestSha256, expiresAt, prechecks; the card is `messageId`). */
export function agentMigrationBatchPrepareEcho(card: AgentMigrationBatchCardPlan) {
  return {
    batchId: card.plan.batchId,
    manifestSha256: card.plan.manifestSha256,
    expiresAt: card.plan.expiresAt.toISOString(),
    // Plain objects (the Agent API's response schema is open-ended at every level).
    prechecks: {
      ok: card.precheck.ok,
      checkedAt: card.precheck.checkedAt,
      items: card.precheck.items.map((item) => ({ ...item, checks: item.checks.map((check) => ({ ...check })) })),
    },
  };
}

const CONFIRMED_STATES: ReadonlySet<string> = new Set<AgentMigrationBatchCardState>(["running", "completed", "stopped_on_failure", "cancelled"]);

/**
 * How the card shows a batch: null while it waits for a person (the card as
 * posted); else the card's state and, once a person confirmed it, the result.
 */
export function agentMigrationBatchCardOutcome(batch: AgentMigrationBatchRow, items: readonly AgentMigrationBatchItemRow[]):
  | { state: "executed"; result: Extract<ActionCardResult, { kind: "agent-migration-batch" }>; confirmedByUserId: string | null; confirmedAt: Date }
  | { state: "withdrawn"; at: Date }
  | { state: "expired" }
  | null {
  if (batch.state === "pending") return null;
  if (batch.state === "expired") return { state: "expired" };
  if (batch.confirmedAt && CONFIRMED_STATES.has(batch.state)) {
    return {
      state: "executed",
      confirmedByUserId: batch.confirmedByUserId,
      confirmedAt: batch.confirmedAt,
      result: {
        kind: "agent-migration-batch",
        batchId: batch.id,
        state: batch.state as AgentMigrationBatchCardState,
        items: [...items].sort((a, b) => a.idx - b.idx).map((item) => ({
          state: item.state,
          ...(item.state === "failed" && item.failureCode ? { failureCode: item.failureCode.slice(0, 80) } : {}),
        })),
      },
    };
  }
  // Cancelled before anyone confirmed: withdrawn by its preparer or an owner or admin.
  return { state: "withdrawn", at: batch.finishedAt ?? new Date() };
}

/**
 * Redraws the batch's card from the batch (see the top of this file). Under
 * the card's source lock; a card being moved with its conversation (frozen)
 * is left as it is and redrawn by the next change. Returns whether it wrote.
 */
export async function redrawAgentMigrationBatchCard(input: {
  batch: AgentMigrationBatchRow;
  io: SocketServer | null | undefined;
}): Promise<boolean> {
  const { batch } = input;
  const items = await getAgentMigrationBatchItems(batch.id);
  const outcome = agentMigrationBatchCardOutcome(batch, items);
  if (!outcome) return false;
  const confirmerName = outcome.state === "executed" && outcome.confirmedByUserId
    ? await getDb().select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, outcome.confirmedByUserId)).limit(1)
      .then(([row]) => (row ? row.displayName || row.name : null))
    : null;
  const written = await getDb().transaction(async (tx) => {
    await lockActionCardSourceInTransaction(tx, batch.cardMessageId);
    const [card] = await tx.select({ state: actionCards.state, freezeState: actionCards.freezeState, actionMetadata: messages.actionMetadata })
      .from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId))
      .where(and(eq(actionCards.messageId, batch.cardMessageId), eq(actionCards.actionType, "agent:migrate_batch")))
      .limit(1);
    const meta = card?.actionMetadata as ActionCardMetadata | null | undefined;
    if (!card || !meta || meta.action.type !== "agent:migrate_batch" || card.freezeState !== "ready") return false;
    // An ended card stays ended; an executed one only moves on with its batch.
    if (card.state !== "prepared" && !(card.state === "executed" && outcome.state === "executed")) return false;
    const now = new Date();
    let next: ActionCardMetadata;
    if (outcome.state === "executed") {
      next = {
        ...meta,
        presentation: actionCardPresentationFor(meta.action, {
          result: outcome.result,
          names: storedActionCardSpecNames(meta.presentation),
          ...(meta.requesterAgentId ? { requesterAgentId: meta.requesterAgentId } : {}),
          ...(meta.targetServerName ? { serverName: meta.targetServerName } : {}),
        }),
        state: "executed",
        executedAt: outcome.confirmedAt.toISOString(),
        executedByUserId: outcome.confirmedByUserId,
        executedByUserName: confirmerName,
        result: outcome.result,
      };
      await tx.update(actionCards).set({
        state: "executed",
        executedAt: outcome.confirmedAt,
        executedByUserId: outcome.confirmedByUserId,
        result: outcome.result as unknown as object,
        updatedAt: now,
      }).where(eq(actionCards.messageId, batch.cardMessageId));
    } else {
      next = {
        ...meta,
        state: outcome.state,
        ...(outcome.state === "withdrawn" ? { withdrawnAt: outcome.at.toISOString() } : {}),
      };
      await tx.update(actionCards).set({ state: outcome.state, updatedAt: now }).where(eq(actionCards.messageId, batch.cardMessageId));
    }
    await tx.update(messages).set({ actionMetadata: next, updatedAt: now }).where(eq(messages.id, batch.cardMessageId));
    return true;
  });
  if (written && input.io) {
    const { emitActionCardMessageUpdated } = await import("./actionCardsService");
    await emitActionCardMessageUpdated(input.io, { id: batch.cardMessageId });
  }
  return written;
}

/**
 * Withdraws a batch card before anyone confirmed it (contract §1): by its
 * preparing agent (`raft action withdraw`) or a server owner or admin (the
 * confirm page's Withdraw). The batch ends cancelled, its moves skipped, and
 * the card reads withdrawn. A card already withdrawn says so
 * (`alreadyWithdrawn`); one confirmed or expired is refused (409
 * BATCH_NOT_PENDING / the batch's own refusal).
 */
export async function withdrawAgentMigrationBatchCard(input: {
  serverId: string;
  messageId: string;
  actor: { type: "agent" | "user"; id: string };
  io: SocketServer | null | undefined;
}): Promise<{ batch: AgentMigrationBatchRow; alreadyWithdrawn: boolean }> {
  const [batch] = await getDb().select().from(agentMigrationBatches)
    .where(and(eq(agentMigrationBatches.cardMessageId, input.messageId), eq(agentMigrationBatches.serverId, input.serverId))).limit(1);
  if (!batch) throw batchNotFound();
  if (batch.state === "cancelled" && !batch.confirmedAt) {
    // Redrawn again in case the first withdraw's redraw was lost.
    await redrawAgentMigrationBatchCard({ batch, io: input.io });
    return { batch, alreadyWithdrawn: true };
  }
  const ended = await withdrawAgentMigrationBatch({ serverId: input.serverId, batchId: batch.id, actor: input.actor, now: new Date() });
  await redrawAgentMigrationBatchCard({ batch: ended, io: input.io });
  return { batch: ended, alreadyWithdrawn: false };
}
