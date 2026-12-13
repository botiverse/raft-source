import { and, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  asServerId,
  currentDate,
  type AgentInboxMessageUpdate,
  type AgentInboxRevalidateItem,
  type AgentInboxRevalidateResponse,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  agents,
  channels,
  jointChannels,
  jointChannelServers,
  messageMutationStates,
  messages,
  thirdPartyAgentEvents,
} from "../db/schema";
import * as agentPermalinkRenderService from "./agentPermalinkRenderService";
import * as channelService from "./channelService";
import { filterReadableSystemAppEvents } from "./systemAppDeliveryGuards";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type QuotedSystemAppMessageRef =
  | { kind: "none" }
  | { kind: "unverifiable" }
  | { kind: "quoted"; id: string };

function quotedMessageIdOfSystemAppPayload(payload: Record<string, unknown>): QuotedSystemAppMessageRef {
  const appEvent = payload.app_event;
  if (!appEvent || typeof appEvent !== "object") return { kind: "none" };
  const msg = (appEvent as { message?: unknown }).message;
  if (!msg || typeof msg !== "object") return { kind: "none" };
  const rec = msg as { id?: unknown; excerpt?: unknown };
  if (typeof rec.excerpt !== "string") return { kind: "none" };
  if (typeof rec.id === "string" && UUID_RE.test(rec.id)) {
    return { kind: "quoted", id: rec.id.toLowerCase() };
  }
  return { kind: "unverifiable" };
}

export interface RevalidateAgentHeldInboxInput {
  agentId: string;
  serverId: string;
  items: readonly AgentInboxRevalidateItem[];
}

/**
 * Revalidates message and third-party/system-app event references a Computer
 * still holds for `agentId` after a disconnect/reconnect window.
 *
 * Runs strictly under the calling agent's own identity (`agentId`, `serverId`):
 * - Non-UUID, missing, deleted, or cross-server/revoked messages are returned
 *   in `dropMessageIds` (with `deletedAtByMessageId` for deleted ones).
 * - Channel access is checked via `channelService.filterAgentAccessibleChannelIds`.
 * - Accessible non-deleted messages that have been edited are returned in
 *   `messageUpdates` with server-rendered permalinks so the agent sees the
 *   current text instead of stale pre-edit text.
 * - `third_party_event` items are verified against `third_party_agent_events`
 *   for `(agentId, serverId)`, active pending status, expiry, registered
 *   system-app delivery guards (`filterReadableSystemAppEvents`), source
 *   message non-deletion for reaction notices.
 */
export async function revalidateAgentHeldInboxMessages(
  input: RevalidateAgentHeldInboxInput,
  executor: DatabaseExecutor = getDb(),
): Promise<AgentInboxRevalidateResponse> {
  const { agentId, serverId, items } = input;
  const dropMessageIds = new Set<string>();
  const deletedAtByMessageId: Record<string, string> = {};
  const messageUpdates: AgentInboxMessageUpdate[] = [];

  if (items.length === 0) {
    return { dropMessageIds: [], messageUpdates: [] };
  }

  // Group items by normalized lowercase UUID while remembering the caller's raw
  // ids so response drop/update entries always match what the daemon holds.
  const expectedChannelIdsByMessageId = new Map<string, Set<string>>();
  const rawIdsByNormalizedId = new Map<string, Set<string>>();
  const validMessageIds = new Set<string>();
  const rawEventIdsByNormalizedId = new Map<string, Set<string>>();
  const validEventIds = new Set<string>();
  const addRawDropForNormalized = (normalizedId: string) => {
    const rawIds = rawIdsByNormalizedId.get(normalizedId);
    if (rawIds && rawIds.size > 0) {
      for (const raw of rawIds) dropMessageIds.add(raw);
    } else {
      dropMessageIds.add(normalizedId);
    }
  };
  const addRawEventDropForNormalized = (normalizedId: string) => {
    const rawIds = rawEventIdsByNormalizedId.get(normalizedId);
    if (rawIds && rawIds.size > 0) {
      for (const raw of rawIds) dropMessageIds.add(raw);
    } else {
      dropMessageIds.add(normalizedId);
    }
  };
  for (const item of items) {
    const rawId = typeof item?.messageId === "string" ? item.messageId : "";
    if (!rawId) continue;
    if (!UUID_RE.test(rawId)) {
      dropMessageIds.add(rawId);
      continue;
    }
    const normalizedId = rawId.toLowerCase();
    if (item.kind === "third_party_event") {
      validEventIds.add(normalizedId);
      let rawSet = rawEventIdsByNormalizedId.get(normalizedId);
      if (!rawSet) {
        rawSet = new Set<string>();
        rawEventIdsByNormalizedId.set(normalizedId, rawSet);
      }
      rawSet.add(rawId);
      continue;
    }
    validMessageIds.add(normalizedId);
    let rawSet = rawIdsByNormalizedId.get(normalizedId);
    if (!rawSet) {
      rawSet = new Set<string>();
      rawIdsByNormalizedId.set(normalizedId, rawSet);
    }
    rawSet.add(rawId);
    if (typeof item.channelId === "string" && item.channelId.length > 0) {
      let set = expectedChannelIdsByMessageId.get(normalizedId);
      if (!set) {
        set = new Set<string>();
        expectedChannelIdsByMessageId.set(normalizedId, set);
      }
      set.add(item.channelId);
    }
  }

  if (validMessageIds.size === 0 && validEventIds.size === 0) {
    return { dropMessageIds: [...dropMessageIds], messageUpdates: [] };
  }

  // Verify the calling agent is live and pinned to `serverId`. Fail closed if not.
  if (!UUID_RE.test(agentId) || !UUID_RE.test(serverId)) {
    for (const id of validMessageIds) addRawDropForNormalized(id);
    for (const id of validEventIds) addRawEventDropForNormalized(id);
    return { dropMessageIds: [...dropMessageIds], messageUpdates: [] };
  }
  const [agent] = await executor
    .select({
      id: agents.id,
      serverId: agents.serverId,
      deletedAt: agents.deletedAt,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt)))
    .limit(1);
  if (!agent) {
    for (const id of validMessageIds) addRawDropForNormalized(id);
    for (const id of validEventIds) addRawEventDropForNormalized(id);
    return { dropMessageIds: [...dropMessageIds], messageUpdates: [] };
  }

  // Revalidate held third-party & system-app events (`third_party_agent_events`).
  if (validEventIds.size > 0) {
    const nowMs = currentDate().getTime();
    const eventRows = await executor
      .select()
      .from(thirdPartyAgentEvents)
      .where(and(
        eq(thirdPartyAgentEvents.agentId, agentId),
        eq(thirdPartyAgentEvents.serverId, serverId),
        inArray(thirdPartyAgentEvents.id, [...validEventIds]),
      ));
    const livePending = eventRows.filter((row) =>
      (row.status === "queued" || row.status === "delivering")
      && row.expiresAt.getTime() > nowMs,
    );
    const systemRows = livePending.filter((row) => row.clientId === null && row.systemApp !== null);
    const oauthRows = livePending.filter((row) => row.clientId !== null && row.systemApp === null);

    // Run every registered system-app delivery guard (fail closed: vetoed AND
    // withheld rows are excluded from `allowed` without mutating DB status).
    const allowedSystemRows = systemRows.length > 0
      ? await filterReadableSystemAppEvents(systemRows, (row) => row)
      : [];

    // System-app notices that embed a quoted message excerpt (`app_event.message.{id,excerpt}`)
    // must also be dropped if that quoted message was deleted while offline or
    // carries a malformed source message id (fail closed).
    const quotedRefByEventId = new Map<string, QuotedSystemAppMessageRef>();
    const quotedSourceMessageIds = new Set<string>();
    for (const row of allowedSystemRows) {
      const ref = quotedMessageIdOfSystemAppPayload(row.payload);
      if (ref.kind !== "none") {
        quotedRefByEventId.set(row.id.toLowerCase(), ref);
        if (ref.kind === "quoted") quotedSourceMessageIds.add(ref.id);
      }
    }
    const undeletedQuotedMessageIds = new Set<string>();
    if (quotedSourceMessageIds.size > 0) {
      const sourceMsgRows = await executor
        .select({ id: messages.id, deletedAt: messages.deletedAt })
        .from(messages)
        .where(inArray(messages.id, [...quotedSourceMessageIds]));
      for (const msgRow of sourceMsgRows) {
        if (msgRow.deletedAt === null) {
          undeletedQuotedMessageIds.add(msgRow.id.toLowerCase());
        }
      }
    }

    const survivingEventIds = new Set<string>();
    for (const row of [...oauthRows, ...allowedSystemRows]) {
      const normalizedEventId = row.id.toLowerCase();
      const quotedRef = quotedRefByEventId.get(normalizedEventId);
      if (quotedRef?.kind === "unverifiable") continue;
      if (quotedRef?.kind === "quoted" && !undeletedQuotedMessageIds.has(quotedRef.id)) {
        continue;
      }
      survivingEventIds.add(normalizedEventId);
    }

    for (const id of validEventIds) {
      if (!survivingEventIds.has(id)) {
        addRawEventDropForNormalized(id);
      }
    }
  }

  if (validMessageIds.size === 0) {
    return {
      dropMessageIds: [...dropMessageIds],
      messageUpdates: [],
    };
  }

  const rows = await executor
    .select({
      id: messages.id,
      channelId: messages.channelId,
      content: messages.content,
      deletedAt: messages.deletedAt,
      editedAt: messageMutationStates.editedAt,
      channelServerId: channels.serverId,
      channelDeletedAt: channels.deletedAt,
    })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .leftJoin(messageMutationStates, eq(messageMutationStates.messageId, messages.id))
    .where(inArray(messages.id, [...validMessageIds]));

  const rowById = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const crossServerStorageChannelIds = new Set<string>();
  const checkedMessageIds: string[] = [];

  for (const id of validMessageIds) {
    const row = rowById.get(id);
    if (!row || row.channelDeletedAt !== null) {
      addRawDropForNormalized(id);
      continue;
    }
    const expectedChannelIds = expectedChannelIdsByMessageId.get(id);
    if (expectedChannelIds && expectedChannelIds.size > 1) {
      // Conflicting claimed channels for the same message id -> fail closed.
      addRawDropForNormalized(id);
      continue;
    }
    checkedMessageIds.push(id);
    if (row.channelServerId !== serverId) {
      crossServerStorageChannelIds.add(row.channelId);
    }
  }

  if (checkedMessageIds.length === 0) {
    return {
      dropMessageIds: [...dropMessageIds],
      messageUpdates: [],
    };
  }

  // Batch-resolve active local channel projections on `serverId` for any
  // cross-server storage channels (joint channels and joint threads).
  const localProjectionsByStorageChannelId = new Map<string, Set<string>>();
  const addProjection = (storageChannelId: string, localChannelId: string) => {
    let set = localProjectionsByStorageChannelId.get(storageChannelId);
    if (!set) {
      set = new Set<string>();
      localProjectionsByStorageChannelId.set(storageChannelId, set);
    }
    set.add(localChannelId);
  };

  if (crossServerStorageChannelIds.size > 0) {
    const storageIds = [...crossServerStorageChannelIds];

    // 1a. Joint channels where `storageChannelId` is `jointChannels.canonicalChannelId`.
    const canonicalJointRows = await executor
      .select({
        storageChannelId: jointChannels.canonicalChannelId,
        localChannelId: jointChannelServers.localChannelId,
      })
      .from(jointChannels)
      .innerJoin(jointChannelServers, and(
        eq(jointChannelServers.jointChannelId, jointChannels.id),
        eq(jointChannelServers.serverId, serverId),
        eq(jointChannelServers.status, "active"),
      ))
      .where(and(
        inArray(jointChannels.canonicalChannelId, storageIds),
        eq(jointChannels.status, "active"),
      ));
    for (const r of canonicalJointRows) {
      addProjection(r.storageChannelId, r.localChannelId);
    }

    // 1b. Joint channels where `storageChannelId` is an active origin `localChannelId`.
    const originProjection = alias(jointChannelServers, "origin_joint_projection");
    const targetProjection = alias(jointChannelServers, "target_joint_projection");
    const localJointRows = await executor
      .select({
        storageChannelId: originProjection.localChannelId,
        localChannelId: targetProjection.localChannelId,
      })
      .from(originProjection)
      .innerJoin(jointChannels, and(
        eq(jointChannels.id, originProjection.jointChannelId),
        eq(jointChannels.status, "active"),
      ))
      .innerJoin(targetProjection, and(
        eq(targetProjection.jointChannelId, originProjection.jointChannelId),
        eq(targetProjection.serverId, serverId),
        eq(targetProjection.status, "active"),
      ))
      .where(and(
        inArray(originProjection.localChannelId, storageIds),
        eq(originProjection.status, "active"),
      ));
    for (const r of localJointRows) {
      addProjection(r.storageChannelId, r.localChannelId);
    }

    // 2. Joint threads whose canonical storage thread matches `storageChannelId`.
    const unresolvedForThreads = storageIds.filter((id) => !localProjectionsByStorageChannelId.has(id));
    if (unresolvedForThreads.length > 0) {
      const threadProjections = await channelService.getActiveJointThreadProjectionsByCanonicalThreadsForServer(
        unresolvedForThreads,
        serverId,
        executor,
      );
      for (const tp of threadProjections) {
        addProjection(tp.canonicalThreadChannelId, tp.localThreadChannelId);
      }
    }
  }

  // Map each checked message to the local channel id(s) on `serverId` that must
  // pass channel access for `agentId`. Deleted messages go through the same
  // access check so `deletedAtByMessageId` is never exposed for inaccessible channels.
  const candidateLocalChannelsByMessageId = new Map<string, string[]>();
  const allCandidateLocalChannelIds = new Set<string>();

  for (const id of checkedMessageIds) {
    const row = rowById.get(id)!;
    const expectedChannelId = expectedChannelIdsByMessageId.get(id)?.values().next().value;

    let candidateChannels: string[];
    if (row.channelServerId === serverId) {
      if (expectedChannelId && expectedChannelId !== row.channelId) {
        addRawDropForNormalized(id);
        continue;
      }
      candidateChannels = [row.channelId];
    } else {
      const projections = localProjectionsByStorageChannelId.get(row.channelId);
      if (!projections || projections.size === 0) {
        addRawDropForNormalized(id);
        continue;
      }
      if (expectedChannelId) {
        if (!projections.has(expectedChannelId)) {
          addRawDropForNormalized(id);
          continue;
        }
        candidateChannels = [expectedChannelId];
      } else {
        candidateChannels = [...projections];
      }
    }

    candidateLocalChannelsByMessageId.set(id, candidateChannels);
    for (const chId of candidateChannels) {
      allCandidateLocalChannelIds.add(chId);
    }
  }

  // Canonical batch RBAC check on `serverId` for `agentId`.
  const accessibleChannelIds = allCandidateLocalChannelIds.size > 0
    ? await channelService.filterAgentAccessibleChannelIds(
      [...allCandidateLocalChannelIds],
      agentId,
      asServerId(serverId),
      { executor },
    )
    : new Set<string>();

  const editedEntries: Array<{ normalizedId: string; content: string; editedAtIso: string }> = [];
  for (const [id, candidateChannels] of candidateLocalChannelsByMessageId) {
    const hasAccess = candidateChannels.some((chId) => accessibleChannelIds.has(chId));
    if (!hasAccess) {
      addRawDropForNormalized(id);
      continue;
    }
    const row = rowById.get(id)!;
    if (row.deletedAt !== null) {
      const deletedIso = row.deletedAt.toISOString();
      for (const rawId of rawIdsByNormalizedId.get(id) ?? [id]) {
        dropMessageIds.add(rawId);
        deletedAtByMessageId[rawId] = deletedIso;
      }
      continue;
    }
    if (row.editedAt !== null) {
      editedEntries.push({
        normalizedId: id,
        content: row.content,
        editedAtIso: row.editedAt.toISOString(),
      });
    }
  }

  if (editedEntries.length > 0) {
    const renderedContents = await agentPermalinkRenderService.renderAgentReadablePermalinksInTexts(
      editedEntries.map((entry) => entry.content),
      serverId,
    );
    for (let i = 0; i < editedEntries.length; i += 1) {
      const entry = editedEntries[i]!;
      const rendered = renderedContents[i] ?? entry.content;
      for (const rawId of rawIdsByNormalizedId.get(entry.normalizedId) ?? [entry.normalizedId]) {
        messageUpdates.push({
          messageId: rawId,
          content: rendered,
          editedAt: entry.editedAtIso,
        });
      }
    }
  }

  return {
    dropMessageIds: [...dropMessageIds],
    messageUpdates,
    ...(Object.keys(deletedAtByMessageId).length > 0 ? { deletedAtByMessageId } : {}),
  };
}
