import { MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, asServerId } from "@botiverse/raft-shared";
import { formatMessageChangeNotice, type MessageChangeNoticeSummaryFields } from "@botiverse/raft-shared/src/agentText/index";
import { and, between, eq, gte, inArray, isNull } from "drizzle-orm";
import { MESSAGE_MUTATION_WINDOW_MS } from "../config/messageMutationWindow";
import { firstPartyApps } from "../apps/firstPartyApps";
import { getDb, type DatabaseExecutor } from "../db";
import { afterAmbientCommit, isInTransaction } from "../db/ambientTransaction";
import { agents, messages, messageMutationStates, thirdPartyAgentEvents } from "../db/schema";
import { actorKey, actorNames, type ActorRef } from "../platform/actors";
import { APP_EVENT_SUMMARY_FIELDS_KEY } from "../platform/appEventSummary";
import { appEnabled } from "../platform/flags";
import { agentConversationTargets, currentConversationNoticeRecipients, localConversationIds } from "../platform/conversations";
import { inboxOnlyDeliveryUnavailableFor } from "./appItemWakeCoalescing";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { messageChangeActions } from "./messageChangeActions";
import { messagePreviewReaders } from "./messagePreviewReceipts";
import { messageChangeRecipients } from "./messageChangeRecipients";
import { createSystemAppAgentEvent, deliverSystemAppAgentEvent, type SystemAppAgentEvent } from "./systemAppAgentEvents";

const KIND = "message-change";
export const MESSAGE_CHANGE_NOTICE_TTL_MS = 10 * 60_000;
const LATE_PREVIEW_WINDOW_MS = MESSAGE_MUTATION_WINDOW_MS + MESSAGE_CHANGE_NOTICE_TTL_MS;
export type ChangeNoticeRuntime = Pick<AgentOrchestrator, "readLiveActivities" | "deliverMessage"> & {
  purgeAgentInboxesForDeletedMessage?: AgentOrchestrator["purgeAgentInboxesForDeletedMessage"];
  updateAgentInboxesForEditedMessage?: AgentOrchestrator["updateAgentInboxesForEditedMessage"];
};

/** Activity is a bounded cross-replica read. Take it outside the mutation
 * transaction. Evidence and permissions are selected again under the lock. */
export async function prepareMessageChangeReaders(
  source: Parameters<typeof messageChangeRecipients>[1], actor: ActorRef, runtime?: ChangeNoticeRuntime,
) {
  const busy = new Set<string>();
  if (!runtime) return { busy };
  const ids = await messageChangeRecipients(getDb(), source, actor, await messagePreviewReaders(source.messageId));
  if (!ids.size) return { busy };
  const running = await getDb().select({ id: agents.id, machineId: agents.machineId }).from(agents)
    .where(and(eq(agents.status, "active"), inArray(agents.id, [...ids])));
  if (!running.length) return { busy };
  const live = await runtime.readLiveActivities(running);
  for (const agent of running) if (live.get(agent.id) === "busy") busy.add(agent.id);
  return { busy };
}

export async function queueMessageChangeNotices(tx: DatabaseExecutor, input: {
  serverId: string; localChannelId: string; storageChannelId: string; messageId: string;
  seq: number; actor: ActorRef; createdAt: Date; changedAt: Date;
  lateReader?: string; change: "edited" | "deleted"; busy?: ReadonlySet<string>;
}) {
  const { messageId, localChannelId, changedAt, actor } = input;
  const serverId = asServerId(input.serverId);
  if (!await appEnabled(serverId, MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY, { executor: tx })) return [];
  const app = firstPartyApps().find(entry => entry.agentNotice?.kinds?.includes(KIND));
  if (!app) throw new Error("Missing message change delivery guard");
  const queuedAt = input.lateReader ? new Date(Date.now()) : changedAt;
  const objectRef = `msg/${messageId}`;
  // The message row lock serializes changes. Keep each event id immutable:
  // a buffered old id must never pass its guard with stale action targets.
  // The expiry index bounds this lookup to the ten-minute lifetime.
  const sameMessage = and(
    eq(thirdPartyAgentEvents.systemApp, app.systemApp), isNull(thirdPartyAgentEvents.clientId),
    eq(thirdPartyAgentEvents.objectRef, objectRef),
    between(thirdPartyAgentEvents.expiresAt, new Date(changedAt.getTime() - MESSAGE_CHANGE_NOTICE_TTL_MS),
      new Date(changedAt.getTime() + LATE_PREVIEW_WINDOW_MS + MESSAGE_CHANGE_NOTICE_TTL_MS)),
  );
  // Normal mutations replace the preceding revision's events under the message
  // lock. A late receipt only fills a missing recipient for the current one.
  if (input.lateReader) {
    if (actor.type === "agent" && actor.id === input.lateReader) return [];
    const [existing] = await tx.select({ id: thirdPartyAgentEvents.id }).from(thirdPartyAgentEvents)
      .where(and(sameMessage, eq(thirdPartyAgentEvents.agentId, input.lateReader))).limit(1);
    if (existing) return [];
  }
  const prior = input.lateReader ? [] : await tx.delete(thirdPartyAgentEvents).where(sameMessage)
    .returning({ agentId: thirdPartyAgentEvents.agentId, status: thirdPartyAgentEvents.status,
      delivery: thirdPartyAgentEvents.delivery, payload: thirdPartyAgentEvents.payload });
  const recipients = input.lateReader
    ? await currentConversationNoticeRecipients(serverId, localChannelId, [input.lateReader], tx)
    : await messageChangeRecipients(tx, input, actor, await messagePreviewReaders(messageId));
  const events: SystemAppAgentEvent[] = [];
  if (recipients.size === 0) return events;
  const author = { name: (await actorNames([actor], tx)).get(actorKey(actor)) };
  const candidateIds = [...recipients];
  const unavailable = await inboxOnlyDeliveryUnavailableFor(tx, app.systemApp,
    candidateIds.map(agentId => ({ serverId, agentId, objectRef })), queuedAt);
  for (const [index, agentId] of candidateIds.entries()) {
    const agent = { agentId, serverId };
    const target = (await agentConversationTargets(agent, [localChannelId])).get(localChannelId);
    if (!target) continue;
    const { actions, actionChannelIds } = await messageChangeActions(tx, {
      ...agent, messageId, storageChannelId: input.storageChannelId, sourceTarget: target,
      sourceSeq: input.seq, createdAt: input.createdAt, changedAt,
    });
    const previous = prior.find(event => event.agentId === agentId);
    const earlierEditPushed = previous?.payload.editWakeSpent === true || (previous?.payload.wakeForAction === true && previous.delivery === "wake"
      && (previous.status === "delivering" || previous.status === "delivered"));
    const wake = input.change === "deleted"
      ? actions.length > 0 || earlierEditPushed
      : actions.length > 0 && !earlierEditPushed;
    if (!wake && actions.length === 0 && !input.busy?.has(agentId) && unavailable[index]) continue;
    const notice = { messageId, target, at: changedAt.toISOString(), author, actedOn: actions };
    const summary = formatMessageChangeNotice(input.change === "edited"
      ? { ...notice, change: "edited", content: "" } : { ...notice, change: "deleted" });
    // What the summary was written from, kept with the event: its marks are rebuilt from the event alone (the app's summaryText).
    const summaryFields: MessageChangeNoticeSummaryFields = { target, at: notice.at, author: author.name ?? null, actedOn: actions };
    events.push(await createSystemAppAgentEvent({
      executor: tx, agentId, serverId, systemApp: app.systemApp, kind: "notification", objectRef,
      relatedChannelId: localChannelId, now: queuedAt, ttlMs: MESSAGE_CHANGE_NOTICE_TTL_MS,
      summary, delivery: wake ? "wake" : "inbox",
      payload: { readOnLegacyPull: !wake && !!unavailable[index], currentTurnOnly: !wake, editWakeSpent: earlierEditPushed, wakeForAction: actions.length > 0, app_event: { app: app.id, kind: KIND,
        channelId: localChannelId, messageId, change: input.change, actionChannelIds, [APP_EVENT_SUMMARY_FIELDS_KEY]: summaryFields } },
    }));
  }
  return events;
}

/** The Redis receipt is recorded before taking the message lock. A mutation
 * taking that lock later will read the receipt itself. If it wins the lock,
 * read the committed revision here and fill only the reporting recipient. */
export async function notifyLatePreviewReader(serverId: string, agentId: string, ids: string[], runtime: ChangeNoticeRuntime) {
  if (!ids.length) return;
  const recent = new Date(Date.now() - LATE_PREVIEW_WINDOW_MS);
  const recentMessages = await getDb().select({ id: messages.id, channelId: messages.channelId })
    .from(messages).where(and(inArray(messages.id, ids), gte(messages.createdAt, recent)));
  if (!recentMessages.length) return;
  const local = await localConversationIds(asServerId(serverId), recentMessages.map(row => row.channelId));
  const [agent] = await getDb().select({ id: agents.id, machineId: agents.machineId }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.status, "active")));
  // Runtime activity only selects push versus inbox delivery. A reader can
  // become idle or stop between accepting the preview and reporting it.
  const busy = agent && (await runtime.readLiveActivities([agent])).get(agentId) === "busy"
    ? new Set([agentId]) : undefined;
  for (const candidate of recentMessages) {
    const localChannelId = local.get(candidate.channelId);
    if (!localChannelId) continue;
    const events = await getDb().transaction(async tx => {
      const [row] = await tx.select({ senderType: messages.senderType, senderId: messages.senderId,
        seq: messages.seq, createdAt: messages.createdAt, deletedAt: messages.deletedAt })
        .from(messages).where(eq(messages.id, candidate.id)).for("update");
      if (!row || row.senderType === "external_projection") return [];
      const [state] = await tx.select({ editedAt: messageMutationStates.editedAt }).from(messageMutationStates)
        .where(eq(messageMutationStates.messageId, candidate.id));
      const changedAt = row.deletedAt ?? state?.editedAt;
      if (!state || !changedAt) return [];
      return queueMessageChangeNotices(tx, { serverId, localChannelId, storageChannelId: candidate.channelId,
        messageId: candidate.id, seq: row.seq, createdAt: row.createdAt, changedAt,
        actor: { type: row.senderType, id: row.senderId }, change: row.deletedAt ? "deleted" : "edited",
        busy, lateReader: agentId });
    });
    await pushMessageChangeNotices(events, runtime);
  }
}

export async function pushMessageChangeNotices(events: readonly SystemAppAgentEvent[], runtime?: ChangeNoticeRuntime) {
  if (!runtime || events.length === 0) return;
  if (isInTransaction()) {
    // An enclosing request transaction can still roll back a savepoint.
    afterAmbientCommit(`message-change:${events[0]!.id}`, () => {
      void pushMessageChangeNotices(events, runtime).catch(error => console.error("Could not push committed message change notices", error));
    });
    return;
  }
  // An idle reader's durable row stays inbox-only forever. A foreground
  // reader can receive it in its existing turn after the commit. Neither a
  // restart nor the periodic wake sweep converts this row into a wake.
  const quiet = events.filter(event => event.delivery === "inbox").map(event => event.agentId);
  const running = quiet.length === 0 ? [] : await getDb().select({ id: agents.id, machineId: agents.machineId })
    .from(agents).where(and(eq(agents.status, "active"), inArray(agents.id, quiet)));
  const live = running.length === 0 ? new Map() : await runtime.readLiveActivities(running);
  for (const event of events) {
    if (event.delivery === "inbox" && live.get(event.agentId) !== "busy") continue;
    try {
      await deliverSystemAppAgentEvent({
        event,
        deliverer: event.delivery === "wake" ? runtime : {
          deliverMessage: (id, message) => runtime.deliverMessage(id, message, { transient: true }),
        },
      });
    } catch (error) {
      console.error("Could not push message change notice", event.id, error);
    }
  }
}
