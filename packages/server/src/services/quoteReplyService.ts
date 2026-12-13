import { visibleAfterPersonalHides } from "./personalMessageVisibility";
import {
  asServerId,
  buildWholeMessageQuoteExcerpt,
  parseMessageQuoteSegments,
  projectInlineQuoteContent,
  type InlineQuoteStatuses,
  extractSameConversationQuoteBlocks,
  isSubConversationType,
  MAX_INLINE_QUOTES_PER_MESSAGE,
  verifyQuoteExcerptInContent,
  type ResolvedInlineQuote,
  type ResolvedInlineQuotesMap,
} from "@botiverse/raft-shared";
import { and, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, channels, externalActorProjections, messages, messageMutationStates, messageRevisions, tasks, users } from "../db/schema";
import { isMessageShortId, messageIdShortPrefixConditions, UUID_RE } from "../lib/messageId";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import * as channelService from "./channelService";
import { personLocalConversationId } from "./messageResourceAccess";
import { canView } from "./visibilityService";

export interface QuoteResolvableMessage {
  id: string;
  channelId: string;
  content: string;
  deletedAt?: Date | string | null;
  messageType?: string | null;
}

export interface ResolveInlineQuotesViewer {
  serverId: string;
  userId?: string;
  agentId?: string;
  historyCutoff?: Date;
  /** Storage channels admitted by the anonymous public message query, including public thread parents. */
  publicChannelIds?: ReadonlySet<string>;
  /**
   * Canonical storage channel ID when all messages in the batch are known to
   * live in a single storage conversation (e.g. `GET /channel/:id` after joint
   * projection). Omit for multi-channel batches (`GET /sync`).
   */
  storageChannelId?: string;
}

function isRetracted(deletedAt: Date | string | null | undefined): boolean {
  return deletedAt !== null && deletedAt !== undefined;
}

async function resolveStorageChannelIdForViewer(
  localOrCanonicalChannelId: string,
  serverId: string,
): Promise<string> {
  const channel = await channelService.getChannel(localOrCanonicalChannelId);
  if (!channel) return localOrCanonicalChannelId;
  if (channel.type === "joint") {
    const access = await channelService.resolveChannelAccess({ serverId, channelId: channel.id });
    if (access?.kind === "joint") return access.canonicalChannelId;
  }
  if (isSubConversationType(channel.type)) {
    const jointThread = await channelService.getJointThreadProjectionByLocalThread(channel.id, serverId);
    if (jointThread) return jointThread.canonicalThreadChannelId;
  }
  return channel.id;
}

async function resolveViewableTargetChannels(distinctTargetChannelIds: string[], viewer: ResolveInlineQuotesViewer) {
  const db = getDb();
  const targetChannelRows = await db
    .select({
      id: channels.id,
      serverId: channels.serverId,
      type: channels.type,
    })
    .from(channels)
    .where(inArray(channels.id, distinctTargetChannelIds));

  const targetChannelById = new Map(targetChannelRows.map((row) => [row.id, row]));
  const localChannelEntries: Array<{ storageChannelId: string; localChannelId: string }> = [];
  await mapWithConcurrency(distinctTargetChannelIds, 4, async (cid) => {
    const ch = targetChannelById.get(cid);
    if (!ch) return;
    const localId = await personLocalConversationId(ch, viewer.serverId);
    if (localId) {
      localChannelEntries.push({ storageChannelId: cid, localChannelId: localId });
    }
  });

  const viewableStorageChannels = new Set<string>();
  if (localChannelEntries.length > 0 && (viewer.agentId || viewer.userId)) {
    const decisions = await canView(
      { type: viewer.agentId ? "agent" : "user", id: viewer.agentId ?? viewer.userId!, serverId: asServerId(viewer.serverId) },
      localChannelEntries.map((entry) => ({ kind: "conversation" as const, channelId: entry.localChannelId })),
    );
    localChannelEntries.forEach((entry, idx) => {
      if (decisions[idx]) viewableStorageChannels.add(entry.storageChannelId);
    });
  }
  return viewableStorageChannels;
}

/**
 * Resolve same-conversation inline quote blocks (`> <excerpt>\n> msg=<id>`) for
 * one authenticated viewer in a single batched pass.
 *
 * Resolve only targets in the storage conversation or its recorded root/source,
 * inside the reader's history window and permitted by canView. Unresolved
 * references retain only their supplied ID. Never persist this projection.
 */
export async function resolveInlineQuotesMapForViewer(
  inputMessages: readonly QuoteResolvableMessage[],
  viewer: ResolveInlineQuotesViewer,
  projections: Map<string, { excerpts: Map<number, string>; statuses: InlineQuoteStatuses }> = new Map(),
): Promise<Map<string, ResolvedInlineQuotesMap>> {
  const result = new Map<string, ResolvedInlineQuotesMap>();
  if (inputMessages.length === 0) return result;

  const candidatesByMsg: Array<{
    msg: QuoteResolvableMessage;
    blocks: ReturnType<typeof extractSameConversationQuoteBlocks>;
  }> = [];

  for (const msg of inputMessages) {
    if (isRetracted(msg.deletedAt)) continue;
    if (msg.messageType && msg.messageType !== "chat") continue;
    // Cap resolved quote blocks per message to bound SQL fan-out; excess blocks
    // stay omitted from resolvedQuotes and smoothly degrade to plain blockquotes.
    const blocks = extractSameConversationQuoteBlocks(msg.content).slice(0, MAX_INLINE_QUOTES_PER_MESSAGE);
    if (blocks.length > 0) {
      candidatesByMsg.push({ msg, blocks });
    }
  }
  if (candidatesByMsg.length === 0) return result;

  const db = getDb();

  // Map every quoting message's local/projected channelId to its stored storage channelId.
  const storageByInputChannelId = new Map<string, string>();
  if (viewer.storageChannelId) {
    for (const { msg } of candidatesByMsg) {
      storageByInputChannelId.set(msg.channelId, viewer.storageChannelId);
    }
  } else {
    const distinctInputChannelIds = [...new Set(candidatesByMsg.map(({ msg }) => msg.channelId))];
    await mapWithConcurrency(distinctInputChannelIds, 4, async (cid) => {
      storageByInputChannelId.set(cid, await resolveStorageChannelIdForViewer(cid, viewer.serverId));
    });
  }

  const distinctStorageChannelIds = [...new Set(storageByInputChannelId.values())];
  const storageChannelRows = await db
    .select({
      id: channels.id,
      serverId: channels.serverId,
      type: channels.type,
      parentMessageId: channels.parentMessageId,
    })
    .from(channels)
    .where(inArray(channels.id, distinctStorageChannelIds));

  const storageChannelById = new Map(storageChannelRows.map((row) => [row.id, row]));

  // Load `sourceMessageId` for any task v2 conversation channels in this batch.
  const taskStorageChannelIds = storageChannelRows
    .filter((row) => row.type === "task")
    .map((row) => row.id);
  const taskSourceByChannelId = new Map<string, string>();
  if (taskStorageChannelIds.length > 0) {
    const taskRows = await db
      .select({
        conversationChannelId: tasks.conversationChannelId,
        sourceMessageId: tasks.sourceMessageId,
      })
      .from(tasks)
      .where(inArray(tasks.conversationChannelId, taskStorageChannelIds));
    for (const row of taskRows) {
      if (row.conversationChannelId && row.sourceMessageId) {
        taskSourceByChannelId.set(row.conversationChannelId, row.sourceMessageId);
      }
    }
  }

  // Allowed parent message IDs (thread root or task source) per storageChannelId.
  const allowedParentMessageIdByStorage = new Map<string, string>();
  for (const ch of storageChannelRows) {
    if (ch.type === "thread" && ch.parentMessageId) {
      allowedParentMessageIdByStorage.set(ch.id, ch.parentMessageId);
    } else if (ch.type === "task") {
      const src = taskSourceByChannelId.get(ch.id);
      if (src) allowedParentMessageIdByStorage.set(ch.id, src);
    }
  }

  // Collect all unique referenced IDs across the batch to build ONE indexed query.
  const fullUuids = new Set<string>();
  const shortIds = new Set<string>();
  for (const { blocks } of candidatesByMsg) {
    for (const block of blocks) {
      if (UUID_RE.test(block.refId)) fullUuids.add(block.refId);
      else if (isMessageShortId(block.refId)) shortIds.add(block.refId);
    }
  }

  const idFilters: SQL[] = [];
  if (fullUuids.size > 0) {
    idFilters.push(inArray(messages.id, [...fullUuids]));
  }
  for (const shortId of shortIds) {
    const rangeConds = messageIdShortPrefixConditions(shortId);
    const combined = and(...rangeConds);
    if (combined) idFilters.push(combined);
  }
  if (idFilters.length === 0) return result;

  const allowedParentIds = [...new Set(allowedParentMessageIdByStorage.values())];
  const scopeCond =
    allowedParentIds.length > 0
      ? or(inArray(messages.channelId, distinctStorageChannelIds), inArray(messages.id, allowedParentIds))
      : inArray(messages.channelId, distinctStorageChannelIds);

  const personal = visibleAfterPersonalHides(viewer.agentId ? null : viewer.userId, messages.id);
  const targetRows = await db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      senderType: messages.senderType,
      senderId: messages.senderId,
      content: messages.content,
      createdAt: messages.createdAt,
      deletedAt: messages.deletedAt,
      messageType: messages.messageType,
      editedAt: messageMutationStates.editedAt,
      personallyHidden: personal ? sql<boolean>`NOT (${personal})` : sql<boolean>`false`,
    })
    .from(messages)
    .leftJoin(messageMutationStates, eq(messageMutationStates.messageId, messages.id))
    .where(
      and(
        scopeCond,
        ...(viewer.historyCutoff ? [gt(messages.createdAt, viewer.historyCutoff)] : []),
        or(...idFilters),
      ),
    );

  if (targetRows.length === 0) return result;

  // Verify viewer read access to every distinct target channel (including parent channels of thread roots/task sources).
  const distinctTargetChannelIds = [...new Set(targetRows.map((row) => row.channelId))];
  const viewableStorageChannels = viewer.publicChannelIds ??
    await resolveViewableTargetChannels(distinctTargetChannelIds, viewer);

  const viewableTargets = targetRows.filter((row) => {
    if (row.messageType && row.messageType !== "chat") return false;
    if (viewer.historyCutoff && row.createdAt.getTime() <= viewer.historyCutoff.getTime()) return false;
    return viewableStorageChannels.has(row.channelId);
  });
  if (viewableTargets.length === 0) return result;

  const editedIds = viewableTargets.filter(row => row.editedAt && !row.deletedAt).map(row => row.id);
  const previousBodies = new Map<string, string[]>();
  if (editedIds.length) {
    const revisions = await db.select({ id: messageRevisions.messageId, content: messageRevisions.content })
      .from(messageRevisions).where(inArray(messageRevisions.messageId, editedIds));
    for (const revision of revisions) {
      if (!revision.content) continue;
      const bodies = previousBodies.get(revision.id) ?? [];
      bodies.push(revision.content);
      previousBodies.set(revision.id, bodies);
    }
  }

  // Batch-resolve target author display names.
  const userIds = new Set<string>();
  const agentIds = new Set<string>();
  const extIds = new Set<string>();
  for (const row of viewableTargets) {
    if (row.senderType === "user" && UUID_RE.test(row.senderId)) userIds.add(row.senderId);
    else if (row.senderType === "agent" && UUID_RE.test(row.senderId)) agentIds.add(row.senderId);
    else if (row.senderType === "external_projection" && UUID_RE.test(row.senderId)) extIds.add(row.senderId);
  }

  const [userRows, agentRows, extRows] = await Promise.all([
    userIds.size > 0
      ? db
          .select({ id: users.id, displayName: users.displayName, name: users.name })
          .from(users)
          .where(inArray(users.id, [...userIds]))
      : Promise.resolve([]),
    agentIds.size > 0
      ? db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, [...agentIds]))
      : Promise.resolve([]),
    extIds.size > 0
      ? db
          .select({ id: externalActorProjections.id, displayName: externalActorProjections.displayName })
          .from(externalActorProjections)
          .where(inArray(externalActorProjections.id, [...extIds]))
      : Promise.resolve([]),
  ]);

  const userNameById = new Map(userRows.map((u) => [u.id, u.displayName || u.name || "User"]));
  const agentNameById = new Map(agentRows.map((a) => [a.id, a.name || "Agent"]));
  const extNameById = new Map(extRows.map((e) => [e.id, e.displayName || "External user"]));

  const authorOf = (row: (typeof viewableTargets)[number]): ResolvedInlineQuote["author"] => {
    if (row.senderType === "user") {
      return { name: userNameById.get(row.senderId) ?? "User", type: "user" };
    }
    if (row.senderType === "agent") {
      return { name: agentNameById.get(row.senderId) ?? "Agent", type: "agent" };
    }
    if (row.senderType === "external_projection") {
      return { name: extNameById.get(row.senderId) ?? "External user", type: "external_projection" };
    }
    return { name: "System", type: "system" };
  };

  for (const { msg, blocks } of candidatesByMsg) {
    const mStorageChannelId = storageByInputChannelId.get(msg.channelId);
    if (!mStorageChannelId || !storageChannelById.has(mStorageChannelId)) continue;
    const allowedParentId = allowedParentMessageIdByStorage.get(mStorageChannelId) ?? null;

    const excerpts = new Map<number, string>();
    const statuses: InlineQuoteStatuses = {};
    projections.set(msg.id, { excerpts, statuses });
    const mapForMsg: ResolvedInlineQuotesMap = {};
    for (const block of blocks) {
      const refIsFullUuid = UUID_RE.test(block.refId);
      const matches = viewableTargets.filter((candidate) => {
        const sameConversation =
          candidate.channelId === mStorageChannelId ||
          (allowedParentId !== null && candidate.id === allowedParentId);
        if (!sameConversation) return false;
        const candidateLower = candidate.id.toLowerCase();
        return refIsFullUuid ? candidateLower === block.refId : candidateLower.startsWith(block.refId);
      });

      if (matches.length !== 1) continue;
      const target = matches[0];
      if (target.personallyHidden || target.deletedAt) {
        statuses[block.blockIndex] = { index: block.blockIndex, msgId: block.refId, status: target.personallyHidden ? "hidden" : "deleted" };
        excerpts.set(block.blockIndex, "(quoted message deleted)");
        continue;
      }
      // Never quote an ancestor snapshot embedded inside the target.
      const body = parseMessageQuoteSegments(target.content)
        .filter(segment => segment.kind === "text").map(segment => segment.text).join("\n\n");
      const opening = buildWholeMessageQuoteExcerpt(body).excerpt;
      const verification = verifyQuoteExcerptInContent(block.excerpt, body);
      // Chromium inserts line breaks on either side of an inline-flex task chip
      // when copying a rendered selection, even mid-sentence. Accept the joined
      // passage only if it occurs verbatim in the current, reader-visible body.
      const joinedSelection = block.excerpt.replace(/\n?(#[1-9]\d*)\n?/g, "$1");
      const selectionStart = joinedSelection !== block.excerpt ? body.indexOf(joinedSelection) : -1;
      const previous = previousBodies.get(target.id) ?? [];
      const wasWhole = previous.some(text => buildWholeMessageQuoteExcerpt(text).excerpt === block.excerpt);
      if (opening && (block.excerpt === opening || wasWhole)) {
        excerpts.set(block.blockIndex, opening);
        verification.isPartial = false;
      } else if (verification.verified && (!target.editedAt || body.replace(/\s+/g, " ").includes(block.excerpt.replace(/\s+/g, " ")))) {
        excerpts.set(block.blockIndex, block.excerpt);
      } else if (selectionStart >= 0) {
        excerpts.set(block.blockIndex, body.slice(selectionStart, selectionStart + joinedSelection.length));
        verification.isPartial = true;
      } else if (target.editedAt) {
        statuses[block.blockIndex] = { index: block.blockIndex, msgId: block.refId, status: "edited" };
        excerpts.set(block.blockIndex, "(quoted text was edited)");
        if (!previous.some(text => verifyQuoteExcerptInContent(block.excerpt, text).verified)) continue;
        verification.isPartial = true;
      } else {
        continue;
      }

      mapForMsg[String(block.blockIndex)] = {
        messageId: target.id,
        shortId: target.id.slice(0, 8),
        author: authorOf(target),
        createdAt: target.createdAt.toISOString(),
        isPartial: verification.isPartial,
      };
    }

    if (Object.keys(mapForMsg).length > 0) {
      result.set(msg.id, mapForMsg);
    }
  }

  return result;
}

/**
 * Shallow-clone each message in `inputMessages` with its per-viewer `resolvedQuotes`
 * attached when non-empty. Never mutates input objects (preserving broadcast safety).
 */
export async function attachResolvedInlineQuotesForViewer<T extends QuoteResolvableMessage>(
  inputMessages: readonly T[],
  viewer: ResolveInlineQuotesViewer,
): Promise<Array<T & { resolvedQuotes?: ResolvedInlineQuotesMap; quoteStatuses?: InlineQuoteStatuses }>> {
  const projections = new Map<string, { excerpts: Map<number, string>; statuses: InlineQuoteStatuses }>();
  const map = await resolveInlineQuotesMapForViewer(inputMessages, viewer, projections);
  return inputMessages.map(msg => {
    const blocks = extractSameConversationQuoteBlocks(msg.content);
    if (!blocks.length) return msg;
    const projection = projections.get(msg.id);
    const quoteStatuses: InlineQuoteStatuses = { ...projection?.statuses };
    for (const block of blocks) {
      if (!projection?.excerpts.has(block.blockIndex)) quoteStatuses[block.blockIndex] = { index: block.blockIndex, msgId: block.refId, status: "unavailable" };
    }
    const resolvedQuotes = map.get(msg.id);
    return { ...msg, content: projectInlineQuoteContent(msg.content, projection?.excerpts),
      quoteStatuses, ...(resolvedQuotes && { resolvedQuotes }) };
  });
}


/** Agent envelopes carry only the projected Markdown. */
export async function projectAgentQuoteBodies<T extends QuoteResolvableMessage>(
  rows: readonly T[], viewer: ResolveInlineQuotesViewer,
): Promise<T[]> {
  const projected = await attachResolvedInlineQuotesForViewer(rows, viewer);
  return rows.map((row, i) => row.content === projected[i].content ? row : { ...row, content: projected[i].content });
}
