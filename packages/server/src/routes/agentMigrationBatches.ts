// /api/agent-migration-batches (#wg-agent-migration:#31 contract §3): the
// confirm page's reads and writes for a batch migration card.
//
// - GET /:batchId: the frozen list, its state and, while it waits for a
//   person, every check run live (agentMigrationBatchPrecheck). Only for a
//   member who can read the card's conversation (the checks show Computers'
//   disks); anyone else gets 404.
// - POST /:batchId/confirm {manifestSha256}: a person's own signed-in session
//   only (BATCH_CONFIRM_HUMAN_ONLY for any agent identity), migrateAgents on
//   every agent, the list it was shown, every check again, then pending →
//   running conditionally (one of two confirmations wins).
// - POST /:batchId/stop: after the move running now, nothing more starts.
// - POST /:batchId/withdraw: a server owner or admin withdraws the card before
//   anyone confirmed it (its preparing agent does so with `raft action
//   withdraw`); a person's own session only, as confirm.
//
// All of it answers 404 FEATURE_DISABLED while agent_migration_batch_v0 is off.
import { Router, type NextFunction, type Request, type Response, type Router as RouterType } from "express";
import type { Server as SocketServer } from "socket.io";
import { personsOwnFullSessionUserId } from "../lib/personSessionContext";
import { refuse } from "../lib/refusal";
import {
  AgentMigrationBatchRefusal,
  batchNotFound,
  getAgentMigrationBatch,
  getAgentMigrationBatchItems,
  markAgentMigrationBatchConfirmed,
  requireAgentMigrationBatchEnabled,
  stopAgentMigrationBatch,
  userMayMigrateAgent,
  type AgentMigrationBatchRow,
} from "../services/agentMigrationBatch";
import { withdrawAgentMigrationBatchCard } from "../services/agentMigrationBatchCard";
import { kickAgentMigrationBatches } from "../services/agentMigrationBatchKick";
import { precheckSourceChanged, runAgentMigrationBatchPrecheck } from "../services/agentMigrationBatchPrecheck";
import { threadReplyBatchReporter, type AgentMigrationBatchReporter } from "../services/agentMigrationBatchReports";
import { isAgentApiKey } from "../services/agentCredentialService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { canView } from "../services/visibilityService";
import { asServerId, formatHint, RAFT_HINTS } from "@botiverse/raft-shared";

export const agentMigrationBatchRouter: RouterType = Router();

export const BATCH_CONFIRM_HUMAN_ONLY = "BATCH_CONFIRM_HUMAN_ONLY";
const HUMAN_ONLY_SENTENCE = "Only a person signed in to Raft can confirm a batch migration; an agent, a Worker or the CLI cannot.";
/**
 * What the refused caller does next: the person confirms, or the preparing
 * agent takes the card back. `cardMessageId`: the card's message, where the
 * route has read the batch; before auth it has not, so the command's form.
 */
function humanOnlyNextStep(cardMessageId?: string): string {
  return `Ask the person the card names to open it and confirm. If you prepared this card, take it back with: ${formatHint(RAFT_HINTS.actionWithdraw(cardMessageId ?? "<card message id>"))}`;
}

/**
 * Before requireAuth on this mount: an agent's key (`sk_agent_*`, which the
 * CLI and Workers send) asking to confirm gets the contract's own refusal,
 * rather than the assistant-as-owner middleware's generic one.
 */
export function refuseAgentBatchConfirm(req: Request, res: Response, next: NextFunction): void {
  const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
  if (req.method === "POST" && /\/confirm\/?$/.test(req.path) && isAgentApiKey(bearer)) {
    refuse(res, 403, { code: BATCH_CONFIRM_HUMAN_ONLY, error: HUMAN_ONLY_SENTENCE, suggestedNextAction: humanOnlyNextStep() });
    return;
  }
  next();
}

function reporterOf(req: Request): AgentMigrationBatchReporter {
  return (req.app.get("agentMigrationBatchReporter") as AgentMigrationBatchReporter | undefined)
    ?? threadReplyBatchReporter({
      io: req.app.get("io") as SocketServer | undefined,
      orchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
    });
}

/** The batch, for a member who can read the card's conversation; else not found. */
async function visibleBatch(req: Request): Promise<AgentMigrationBatchRow> {
  await requireAgentMigrationBatchEnabled(req.serverId!);
  const batch = await getAgentMigrationBatch(req.serverId!, String(req.params.batchId));
  if (!batch) throw batchNotFound();
  const [visible] = await canView({ type: "user", id: req.userId!, serverId: asServerId(req.serverId!) }, [{ kind: "conversation", channelId: batch.reportChannelId }]);
  if (!visible) throw batchNotFound();
  return batch;
}

function answerError(res: Response, err: unknown, what: string): void {
  if (err instanceof AgentMigrationBatchRefusal) {
    refuse(res, err.status, { code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) });
    return;
  }
  console.error(`[migration-batch] ${what} failed:`, err instanceof Error ? err.message : err);
  res.status(500).json({ error: "Internal server error" });
}

function batchView(batch: AgentMigrationBatchRow) {
  return {
    id: batch.id,
    state: batch.state,
    manifest: batch.manifest,
    manifestSha256: batch.manifestSha256,
    expiresAt: batch.expiresAt.toISOString(),
    preparedByAgentId: batch.preparedByAgentId,
    confirmedByUserId: batch.confirmedByUserId,
    confirmedAt: batch.confirmedAt?.toISOString() ?? null,
    stoppedByUserId: batch.stoppedByUserId,
    finishedAt: batch.finishedAt?.toISOString() ?? null,
    cardMessageId: batch.cardMessageId,
  };
}

agentMigrationBatchRouter.get("/:batchId", async (req, res) => {
  try {
    const batch = await visibleBatch(req);
    const items = await getAgentMigrationBatchItems(batch.id);
    const now = new Date();
    // Live checks only while a person may still confirm it.
    const precheck = batch.state === "pending" && batch.expiresAt.getTime() > now.getTime()
      ? await runAgentMigrationBatchPrecheck({
        serverId: batch.serverId,
        manifest: batch.manifest,
        orchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
        viewerUserId: req.userId!,
        now,
      })
      : null;
    res.json({
      batch: batchView(batch),
      items: items.map((item) => ({
        index: item.idx,
        agentId: item.agentId,
        sourceMachineId: item.sourceMachineId,
        targetMachineId: item.targetMachineId,
        state: item.state,
        migrationId: item.migrationId,
        failureCode: item.failureCode,
        failureMessage: item.failureMessage,
        startedAt: item.startedAt?.toISOString() ?? null,
        finishedAt: item.finishedAt?.toISOString() ?? null,
      })),
      precheck,
    });
  } catch (err) {
    answerError(res, err, "read");
  }
});

agentMigrationBatchRouter.post("/:batchId/confirm", async (req, res) => {
  try {
    const batch = await visibleBatch(req);
    // 1. A person's own full sign-in, not an assistant acting as them nor a confirmed card's dispatch (contract §3, Tenny 42617582).
    if (personsOwnFullSessionUserId() !== req.userId) {
      refuse(res, 403, { code: BATCH_CONFIRM_HUMAN_ONLY, error: HUMAN_ONLY_SENTENCE, suggestedNextAction: humanOnlyNextStep(batch.cardMessageId) });
      return;
    }
    const denied: number[] = [];
    for (const [index, item] of batch.manifest.items.entries()) {
      if (!await userMayMigrateAgent(batch.serverId, req.userId!, item.agentId)) denied.push(index);
    }
    if (denied.length > 0) {
      throw new AgentMigrationBatchRefusal(403, "BATCH_PERMISSION_DENIED", `You may not move ${denied.length === 1 ? "one agent" : `${denied.length} agents`} of this batch (moves ${denied.map((i) => i + 1).join(", ")}).`, { items: denied });
    }
    // 2. Still waiting, unexpired, and the list the person was shown.
    const now = new Date();
    if (batch.state === "expired" || (batch.state === "pending" && batch.expiresAt.getTime() <= now.getTime())) {
      throw new AgentMigrationBatchRefusal(410, "BATCH_EXPIRED", "This batch migration card expired; ask for a new one.");
    }
    if (batch.state !== "pending") throw new AgentMigrationBatchRefusal(409, "BATCH_NOT_PENDING", "This batch migration card was already confirmed or withdrawn.");
    const manifestSha256 = typeof req.body?.manifestSha256 === "string" ? req.body.manifestSha256 : "";
    if (manifestSha256 !== batch.manifestSha256) {
      throw new AgentMigrationBatchRefusal(409, "BATCH_MANIFEST_STALE", "This card's list is not the one you checked; reload it and check again.");
    }
    // 3. Every check again, now (contract §4).
    const precheck = await runAgentMigrationBatchPrecheck({
      serverId: batch.serverId,
      manifest: batch.manifest,
      orchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
      viewerUserId: req.userId!,
      now,
    });
    if (precheckSourceChanged(precheck)) {
      throw new AgentMigrationBatchRefusal(409, "BATCH_MANIFEST_STALE", "An agent of this batch is no longer on the Computer the card names; ask for a new card.", { precheck });
    }
    if (!precheck.ok) throw new AgentMigrationBatchRefusal(409, "BATCH_PRECHECK_FAILED", "Some moves of this batch cannot run now; see which ones and fix them, or ask for a new card without them.", { precheck });
    // 4. pending → running, only if still so.
    const running = await markAgentMigrationBatchConfirmed({ batchId: batch.id, manifestSha256, userId: req.userId!, now: new Date() });
    if (!running) {
      const current = await getAgentMigrationBatch(batch.serverId, batch.id);
      if (current?.state === "expired" || (current?.state === "pending" && current.expiresAt.getTime() <= Date.now())) {
        throw new AgentMigrationBatchRefusal(410, "BATCH_EXPIRED", "This batch migration card expired; ask for a new one.");
      }
      throw new AgentMigrationBatchRefusal(409, "BATCH_NOT_PENDING", "This batch migration card was already confirmed or withdrawn.");
    }
    await reporterOf(req).cardChanged(running);
    kickAgentMigrationBatches();
    res.status(202).json({ batchId: running.id, state: running.state });
  } catch (err) {
    answerError(res, err, "confirm");
  }
});

agentMigrationBatchRouter.post("/:batchId/stop", async (req, res) => {
  try {
    const batch = await visibleBatch(req);
    const stopped = await stopAgentMigrationBatch({ serverId: batch.serverId, batchId: batch.id, userId: req.userId!, now: new Date() });
    const reporter = reporterOf(req);
    if (stopped.finished) await reporter.batchFinished(stopped.batch, await getAgentMigrationBatchItems(batch.id));
    await reporter.cardChanged(stopped.batch);
    kickAgentMigrationBatches();
    res.status(202).json({ batchId: stopped.batch.id, state: stopped.batch.state });
  } catch (err) {
    answerError(res, err, "stop");
  }
});

agentMigrationBatchRouter.post("/:batchId/withdraw", async (req, res) => {
  try {
    const batch = await visibleBatch(req);
    if (personsOwnFullSessionUserId() !== req.userId) {
      refuse(res, 403, { code: "BATCH_WITHDRAW_FORBIDDEN", error: "Only a server owner or admin signed in to Raft can withdraw a batch migration card here." });
      return;
    }
    const out = await withdrawAgentMigrationBatchCard({
      serverId: batch.serverId,
      messageId: batch.cardMessageId,
      actor: { type: "user", id: req.userId! },
      io: req.app.get("io") as SocketServer | undefined,
    });
    res.json({ batchId: out.batch.id, state: out.batch.state, ...(out.alreadyWithdrawn ? { alreadyWithdrawn: true } : {}) });
  } catch (err) {
    answerError(res, err, "withdraw");
  }
});
