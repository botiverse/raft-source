// What a batch says while it runs (#wg-agent-migration:#31 contract §6):
// one line per finished move and one summary, as replies to the card in its
// own thread (in the task conversation when the card is in one), never at the
// channel's top level. Move lines @mention nobody; the summary and the expiry
// notice @mention the agent that prepared the card. The summary carries a
// ready-to-use list of what failed or was skipped, to prepare again.
//
// Behind AgentMigrationBatchReporter so the executor and tests do not depend
// on how a reply is posted. The card's own redraw (`cardChanged`, and after
// every finished move) is agentMigrationBatchCard.ts's.
import { asc, eq, inArray } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import { agentMigrations, agents, channelHumans, machines, messages } from "../db/schema";
import type { AgentOrchestrator } from "./agentOrchestrator";
import * as channelService from "./channelService";
import * as messageService from "./messageService";
import { recordTraceEvent } from "../tracing/semanticTrace";
import type { AgentMigrationBatchItemRow, AgentMigrationBatchRow } from "./agentMigrationBatch";
import { redrawAgentMigrationBatchCard } from "./agentMigrationBatchCard";

export interface AgentMigrationBatchReporter {
  /** A move ended (succeeded, failed); `total` moves in the batch. */
  itemFinished(batch: AgentMigrationBatchRow, item: AgentMigrationBatchItemRow): Promise<void>;
  /** The batch ended (completed, stopped_on_failure, cancelled), with every item as it ended. */
  batchFinished(batch: AgentMigrationBatchRow, items: readonly AgentMigrationBatchItemRow[]): Promise<void>;
  /** A pending card passed its expiry unconfirmed. */
  batchExpired(batch: AgentMigrationBatchRow): Promise<void>;
  /** The batch's state changed, or a move started: the card redraws (redrawAgentMigrationBatchCard). */
  cardChanged(batch: AgentMigrationBatchRow): Promise<void>;
}

interface Names {
  agents: Map<string, string>;
  machines: Map<string, string>;
  migrationRefs: Map<string, string>;
}

async function namesFor(batch: AgentMigrationBatchRow, items: readonly AgentMigrationBatchItemRow[]): Promise<Names> {
  const db = getDb();
  const agentIds = [...new Set([...items.map((item) => item.agentId), ...(batch.preparedByAgentId ? [batch.preparedByAgentId] : [])])];
  const machineIds = [...new Set(items.flatMap((item) => [item.sourceMachineId, item.targetMachineId]))];
  const migrationIds = items.map((item) => item.migrationId).filter((id): id is string => Boolean(id));
  const [agentRows, machineRows, migrationRows] = await Promise.all([
    agentIds.length ? db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds)) : [],
    machineIds.length ? db.select({ id: machines.id, name: machines.name }).from(machines).where(inArray(machines.id, machineIds)) : [],
    migrationIds.length ? db.select({ id: agentMigrations.id, ref: agentMigrations.supportRef }).from(agentMigrations).where(inArray(agentMigrations.id, migrationIds)) : [],
  ]);
  return {
    agents: new Map(agentRows.map((row) => [row.id, row.name])),
    machines: new Map(machineRows.map((row) => [row.id, row.name])),
    migrationRefs: new Map(migrationRows.map((row) => [row.id, row.ref])),
  };
}

/** `2/3 @b  hetzer-a → hetzer-x  ✗ failed · CODE: reason · ref` (contract §6). */
export function batchItemLine(item: AgentMigrationBatchItemRow, total: number, names: Names): string {
  const agent = `@${names.agents.get(item.agentId) ?? item.agentId.slice(0, 8)}`;
  const route = `${names.machines.get(item.sourceMachineId) ?? item.sourceMachineId.slice(0, 8)} → ${names.machines.get(item.targetMachineId) ?? item.targetMachineId.slice(0, 8)}`;
  const ref = item.migrationId ? names.migrationRefs.get(item.migrationId) ?? null : null;
  const outcome = item.state === "succeeded" ? "✓ succeeded"
    : item.state === "failed" ? `✗ failed · ${item.failureCode ?? "MIGRATION_FAILED"}: ${item.failureMessage ?? "no reason recorded"}`
      : item.state === "skipped" ? "– skipped"
        : item.state;
  return `${item.idx + 1}/${total} ${agent}  ${route}  ${[outcome, ref].filter(Boolean).join(" · ")}`;
}

/** The summary: counts, each move's line, and the moves to prepare again as a card's JSON (failed and skipped). */
export function batchSummaryText(batch: AgentMigrationBatchRow, items: readonly AgentMigrationBatchItemRow[], names: Names): string {
  const count = (state: AgentMigrationBatchItemRow["state"]) => items.filter((item) => item.state === state).length;
  const ended = batch.state === "completed" ? "completed" : batch.state === "cancelled" ? "stopped by a person" : "stopped on a failure";
  const lines = [
    `Batch migration ${ended}: ${count("succeeded")} succeeded, ${count("failed")} failed, ${count("skipped")} skipped.`,
    ...items.map((item) => batchItemLine(item, items.length, names)),
  ];
  const rest = items.filter((item) => item.state === "failed" || item.state === "skipped");
  if (rest.length > 0) {
    const card = {
      type: "agent:migrate_batch",
      items: rest.map((item) => ({
        agent: `@${names.agents.get(item.agentId) ?? item.agentId}`,
        from: names.machines.get(item.sourceMachineId) ?? item.sourceMachineId,
        to: names.machines.get(item.targetMachineId) ?? item.targetMachineId,
      })),
    };
    lines.push("To move the rest, prepare a new card with:", "```json", JSON.stringify(card, null, 2), "```");
  }
  return lines.join("\n");
}

/** Where a reply to the card goes, and the person a system reply is caused by. */
async function replySurface(batch: AgentMigrationBatchRow, causalUserId: string | null): Promise<{
  channelId: string;
  parentMessageId: string | null;
  parentTaskId: string | null;
  causalUserId: string;
} | null> {
  const [card] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, batch.cardMessageId)).limit(1);
  if (!card) return null;
  const channel = await channelService.getChannel(card.channelId);
  if (!channel) return null;
  // Nobody caused an expiry: the conversation's first person, as an expired card's reply (actionCardsService).
  const causal = causalUserId ?? (await getDb().select({ userId: channelHumans.userId }).from(channelHumans)
    .where(eq(channelHumans.channelId, card.channelId)).orderBy(asc(channelHumans.userId)).limit(1))[0]?.userId ?? null;
  if (!causal) return null;
  if (channel.type === "thread") {
    return channel.parentMessageId ? { channelId: channel.id, parentMessageId: channel.parentMessageId, parentTaskId: null, causalUserId: causal } : null;
  }
  // A card in a task conversation is answered there (a thread never nests under one).
  if (channel.type === "task") {
    return channel.taskId ? { channelId: channel.id, parentMessageId: null, parentTaskId: channel.taskId, causalUserId: causal } : null;
  }
  const thread = await channelService.getOrCreateThreadForChannel(card.channelId, batch.cardMessageId, causal, "user");
  return { channelId: thread.id, parentMessageId: batch.cardMessageId, parentTaskId: null, causalUserId: causal };
}

/** Posts replies in the card's thread as system messages (the action card result reply's path). */
export function threadReplyBatchReporter(deps: { io: SocketServer | null | undefined; orchestrator: AgentOrchestrator | null | undefined }): AgentMigrationBatchReporter {
  const post = async (batch: AgentMigrationBatchRow, kind: string, content: (names: Names, preparer: string | null) => string, items: readonly AgentMigrationBatchItemRow[], mentionPreparer: boolean) => {
    const trace = { batchId: batch.id, kind };
    if (!deps.io || !deps.orchestrator) return recordTraceEvent("server.agent_migration_batch.report.skipped", { ...trace, reason: "no_realtime" });
    try {
      const surface = await replySurface(batch, batch.confirmedByUserId);
      if (!surface) return recordTraceEvent("server.agent_migration_batch.report.skipped", { ...trace, reason: "no_surface" });
      const names = await namesFor(batch, items);
      const preparer = mentionPreparer && batch.preparedByAgentId ? names.agents.get(batch.preparedByAgentId) ?? null : null;
      if (preparer && batch.preparedByAgentId) {
        // Its follow at the current tail, so this reply is the unread item that wakes it.
        await channelService.recordThreadFollow("agent", batch.preparedByAgentId, surface.channelId, surface.parentMessageId, "mentioned", {
          parentTaskId: surface.parentTaskId, reactivateUnfollowed: true, preserveExistingReason: true, joinedThroughSeq: "latest",
        });
      }
      await messageService.broadcastSystemMessageToLocalSurfaces(deps.io, deps.orchestrator, surface.channelId, content(names, preparer), {
        inboxFactPolicy: {
          mode: "record",
          producer: "action_card.result_reply",
          reason: "the batch migration card's moves and outcome are reported to its conversation",
          causalActor: { type: "user", id: surface.causalUserId },
        },
        ...(preparer && batch.preparedByAgentId ? { personalAttentionTargets: [{ type: "agent" as const, id: batch.preparedByAgentId, name: preparer }] } : {}),
      });
      recordTraceEvent("server.agent_migration_batch.report.posted", trace);
    } catch (err) {
      recordTraceEvent("server.agent_migration_batch.report.failed", trace);
      console.error("[migration-batch] report failed:", err instanceof Error ? err.message : "unknown error");
    }
  };
  // A redraw that fails is logged, never thrown: the batch goes on, and the next change redraws the card.
  const redraw = async (batch: AgentMigrationBatchRow) => {
    try {
      await redrawAgentMigrationBatchCard({ batch, io: deps.io });
    } catch (err) {
      recordTraceEvent("server.agent_migration_batch.card_redraw.failed", { batchId: batch.id });
      console.error("[migration-batch] card redraw failed:", err instanceof Error ? err.message : "unknown error");
    }
  };
  return {
    itemFinished: async (batch, item) => {
      await post(batch, "item", (names) => batchItemLine(item, batch.manifest.items.length, names), [item], false);
      await redraw(batch);
    },
    batchFinished: (batch, items) => post(batch, "summary", (names, preparer) => `${preparer ? `@${preparer} ` : ""}${batchSummaryText(batch, items, names)}`, items, true),
    batchExpired: (batch) => post(batch, "expired", (_names, preparer) =>
      `${preparer ? `@${preparer} ` : ""}This batch migration card expired before anyone confirmed it; nothing was moved. Prepare a new card to move these agents.`, [], true),
    cardChanged: (batch) => redraw(batch),
  };
}
