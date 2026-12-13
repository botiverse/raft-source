/**
 * Worker v1 observability, step 3b (docs/contracts/worker-events.md): a
 * Worker's ended record, the one system message (`worker.ended`) its end
 * leaves in the conversation it handled, with Sage's text. #22: one in each
 * full conversation it held at its end, and one when it gives a conversation
 * back (`undelegated`) in that one (planWorkerUndelegatedRecord).
 *
 * - Task conversations, and threads (and DM threads) where `worker_v1` is on
 *   for the agent's server: Workers have one flag. Until RisingWave reads
 *   `counts_unread`, it counts a thread's record as unread there; accepted
 *   while Workers are in internal testing (tygg, #raft-airwing-1 23b2e1eb).
 * - Written in the transaction that stores the `ended` event row
 *   (workerEventsService.ts), so a resend whose row already exists writes none.
 * - Not for an end the server receives more than an hour after it happened
 *   (server time, by the event's `ageMs`): that one is timeline only.
 * - Only where the agent may still post (not after it left the channel, nor
 *   in an archived one).
 * - Plain text, no metadata (the mobile app shows metadata as it is), not
 *   unread for anyone (`counts_unread` false, written here), no inbox fact
 *   (`history-only` in systemMessageBornReadRegistry, published with facts
 *   skipped), no mention: `@name` in the text is only text.
 * - The Worker's own note only from a daemon that told the Worker it is
 *   public (`agent:worker-ending-note`); otherwise reason, time and hand-back.
 */
import { eq } from "drizzle-orm";
import {
  formatWorkerDuration,
  formatWorkerEndedRecord,
  formatWorkerUndelegatedRecord,
  plainSystemText,
  storableText,
  storedSystemTextParts,
  systemTextStoredAs,
  WORKER_V1_FEATURE_FLAG_KEY,
  type SystemText,
  type StoredSystemTextPart,
  type WorkerEvent,
} from "@botiverse/raft-shared";

import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, channels } from "../db/schema";
import { MAX_MESSAGE_LENGTH } from "../routes/messages";
import * as channelService from "./channelService";
import { evaluateFeatureFlag } from "./featureFlagService";
import { broadcastSystemMessageToLocalSurfaces, createMessage } from "./messageService";
import type { WorkerConversation, WorkerEventsAgent } from "./workerEventsService";
import type { AgentOrchestrator } from "./agentOrchestrator";
import type { Server as SocketServer } from "socket.io";

/** An end received later than this after it happened goes on the timeline only. */
export const WORKER_ENDED_RECORD_MAX_AGE_MS = 60 * 60_000;
export const WORKER_ENDED_RECORD_SUBTYPE = "worker.ended";

export type WorkerEndedEvent = Extract<WorkerEvent, { kind: "ended" }>;
export type WorkerUndelegatedEvent = Extract<WorkerEvent, { kind: "undelegated" }>;

/** What to post, decided before the write: the conversation's (local) channel and the text. */
export interface WorkerEndedRecordPlan {
  channelId: string;
  content: string;
  /** The spans of `content` that are the Worker's note (shared systemText.ts), stored with the row; absent when it has none. */
  systemParts?: StoredSystemTextPart[];
  /** The parent agent: the record's causal actor. */
  agentId: string;
}

/** Why an end gets no record (telemetry). */
export type WorkerEndedRecordSkip = "no_conversation" | "too_old" | "not_a_task" | "worker_v1_off" | "cannot_post" | "too_long";

async function workerV1On(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: WORKER_V1_FEATURE_FLAG_KEY, serverId })).enabled === true;
  } catch {
    return false;
  }
}

/**
 * The record for this end, or why there is none. `endingNote`: the frame's
 * daemon advertised DAEMON_CAPABILITY_WORKER_ENDING_NOTE (the note is
 * already gone from `event` otherwise).
 */
export async function planWorkerEndedRecord(input: {
  agent: WorkerEventsAgent;
  event: WorkerEndedEvent;
  conversation: WorkerConversation | null;
  endingNote: boolean;
}, deps: { workerV1On?(serverId: string): Promise<boolean>; canPost?(channelId: string, agentId: string): Promise<boolean> } = {}): Promise<WorkerEndedRecordPlan | WorkerEndedRecordSkip> {
  const { agent, event } = input;
  const target = await recordTarget(agent, input.conversation, event.ageMs, deps);
  if (typeof target === "string") return target;
  return plannedRecord(agent, target.channelId, formatWorkerEndedRecord({
    worker: event.worker,
    parentHandle: target.parentHandle,
    reason: event.data.reason,
    stoppedBy: event.data.stoppedBy ?? null,
    waitingOn: event.data.waitingOn ?? null,
    durationMs: event.data.durationMs,
    note: input.endingNote ? event.data.note ?? null : null,
    handedBack: event.data.handedBack,
    formatDuration: formatWorkerDuration,
  }));
}

type RecordDeps = { workerV1On?(serverId: string): Promise<boolean>; canPost?(channelId: string, agentId: string): Promise<boolean> };

/** Where a record may go now (the same rules for an end and an undelegate), with the parent's handle; or why not. */
async function recordTarget(agent: WorkerEventsAgent, conversation: WorkerConversation | null, ageMs: number, deps: RecordDeps): Promise<{ channelId: string; parentHandle: string } | WorkerEndedRecordSkip> {
  if (!conversation) return "no_conversation";
  if (ageMs > WORKER_ENDED_RECORD_MAX_AGE_MS) return "too_old";
  const [channel] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, conversation.channelId)).limit(1);
  if (channel?.type !== "task") {
    if (channel?.type !== "thread") return "not_a_task";
    if (!await (deps.workerV1On ?? workerV1On)(agent.serverId)) return "worker_v1_off";
  }
  // Now, not when the Worker started: it may have left the channel, or the channel been archived.
  const canPost = deps.canPost ?? (async (channelId: string, agentId: string) =>
    await channelService.canAgentPostToChannel(channelId, agentId) && !await channelService.isChannelArchived(channelId));
  if (!await canPost(conversation.channelId, agent.id)) return "cannot_post";
  const [row] = await getDb().select({ name: agents.name }).from(agents).where(eq(agents.id, agent.id)).limit(1);
  return { channelId: conversation.channelId, parentHandle: row?.name ?? "agent" };
}

function plannedRecord(agent: WorkerEventsAgent, channelId: string, text: SystemText): WorkerEndedRecordPlan | WorkerEndedRecordSkip {
  const content = storableText(text.content).trim();
  // As an agent's own send: never past the longest message.
  if (!content || content.length > MAX_MESSAGE_LENGTH) return "too_long";
  // The spans name characters of the text as built: kept only when what is stored is that text exactly.
  const systemParts = storedSystemTextParts(systemTextStoredAs(text, content));
  return { channelId, content, ...(systemParts ? { systemParts } : {}), agentId: agent.id };
}

/**
 * #22: the record an `undelegated` leaves in the conversation the Worker gave
 * back (a full holding; the caller passes none for a post-only one), with the
 * ended record's rules; or why there is none.
 */
export async function planWorkerUndelegatedRecord(input: {
  agent: WorkerEventsAgent;
  event: WorkerUndelegatedEvent;
  conversation: WorkerConversation | null;
  heldMs: number | null;
}, deps: RecordDeps = {}): Promise<WorkerEndedRecordPlan | WorkerEndedRecordSkip> {
  const target = await recordTarget(input.agent, input.conversation, input.event.ageMs, deps);
  if (typeof target === "string") return target;
  return plannedRecord(input.agent, target.channelId, plainSystemText(formatWorkerUndelegatedRecord({ worker: input.event.worker, parentHandle: target.parentHandle, heldMs: input.heldMs, formatDuration: formatWorkerDuration })));
}

/** The record's row, in the caller's transaction (the one that stores the `ended` row), where the conversation stores. */
export async function writeWorkerEndedRecord(tx: DatabaseExecutor, plan: WorkerEndedRecordPlan & { agentId: string }) {
  const [row] = await tx.select({ type: channels.type }).from(channels).where(eq(channels.id, plan.channelId)).for("key share");
  const storageChannelId = row && (row.type === "joint" || row.type === "thread" || row.type === "task")
    ? await channelService.lockAndResolveMessageStorage(tx, plan.channelId)
    : plan.channelId;
  return createMessage(storageChannelId, "user", "system", plan.content, "system", undefined, {
    // The agent caused it (its Worker ended): born-read for it, as every history-only notice.
    causalActorType: "agent",
    causalActorId: plan.agentId,
    systemSubtype: WORKER_ENDED_RECORD_SUBTYPE,
    // Nobody's unread, whatever system_messages_history_only says.
    countsUnread: false,
    systemParts: plan.systemParts ?? null,
  }, tx);
}

/** After the commit: the row reaches the conversation's viewers (every local face of a joint one); no inbox fact, no agent woken. */
export async function publishWorkerEndedRecord(io: SocketServer, orchestrator: AgentOrchestrator, plan: WorkerEndedRecordPlan, message: Awaited<ReturnType<typeof writeWorkerEndedRecord>>): Promise<void> {
  await broadcastSystemMessageToLocalSurfaces(io, orchestrator, plan.channelId, plan.content, {
    inboxFactPolicy: { mode: "skip", producer: WORKER_ENDED_RECORD_SUBTYPE, reason: "a Worker's ended record: history only, wakes no one", causalActor: { type: "agent", id: plan.agentId } },
    persistedMessage: message,
  });
}
