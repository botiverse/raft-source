import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  DELETED_HELD_MESSAGE_PLACEHOLDER,
  type AgentMessage,
  type AgentThreadContextMessage,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, channels, messageMutationStates, messages } from "../db/schema";
import { currentConversationNoticeRecipients } from "../platform/conversations";
import * as agentPermalinkRenderService from "./agentPermalinkRenderService";
import * as channelService from "./channelService";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CANDIDATE_PAGE_SIZE = 500;

export interface MessageMutationSurface {
  serverId: string;
  localChannelId: string;
  /** Local parent channel id for joint thread/task projections (whose own `parent_channel_id` is NULL). */
  parentChannelId?: string;
}

/**
 * Resolves every local `(serverId, localChannelId)` surface where agents may
 * hold deliveries of a mutated message — both the origin server's channel and
 * every active joint-channel / joint-thread projection sharing its storage channel.
 */
export async function resolveMessageMutationSurfaces(
  input: { serverId: string; localChannelId: string; storageChannelId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<MessageMutationSurface[]> {
  const seen = new Map<string, MessageMutationSurface>();
  const add = (serverId: string, localChannelId: string, parentChannelId?: string) => {
    if (!serverId || !localChannelId) return;
    const key = `${serverId}\u0000${localChannelId}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, { serverId, localChannelId, ...(parentChannelId ? { parentChannelId } : {}) });
    } else if (parentChannelId && !existing.parentChannelId) {
      existing.parentChannelId = parentChannelId;
    }
  };
  add(input.serverId, input.localChannelId);

  const channelProjections = await channelService.getActiveJointChannelProjectionsByLocalChannel(
    input.localChannelId,
    executor,
  );
  for (const projection of channelProjections) {
    add(projection.serverId, projection.localChannelId);
  }
  if (channelProjections.length === 0) {
    const threadProjections = await channelService.getActiveJointThreadProjectionsByCanonicalThread(
      input.storageChannelId,
      executor,
    );
    for (const projection of threadProjections) {
      add(projection.localServerId, projection.localThreadChannelId, projection.localParentChannelId);
    }
  }
  return [...seen.values()];
}

/**
 * Agents on `surface` that could currently hold a pending/held copy of `messageId`:
 * - members of `localChannelId` or its parent channel (`channel_agents`), including
 *   joint thread projections' `localParentChannelId`,
 * - all live server agents when `localChannelId` or its parent is an enabled `#all` channel,
 * - agents following `localChannelId` as a thread/task (`thread_follows`),
 * - agents following or mentioned in a thread whose `parent_message_id = messageId`
 *   (covers replies carrying `messageId` in `thread_join_context.parent_message`),
 * - agents with a recorded mention occurrence for `messageId` in `surface.serverId`
 *   (covers non-member `@mentions`).
 */
export async function listCandidateAgentIdsForMessageMutationSurface(
  surface: MessageMutationSurface,
  messageId: string,
  executor: DatabaseExecutor = getDb(),
  pageSize = DEFAULT_CANDIDATE_PAGE_SIZE,
): Promise<string[]> {
  if (!UUID_RE.test(surface.localChannelId) || !UUID_RE.test(surface.serverId) || !UUID_RE.test(messageId)) {
    return [];
  }
  const limit = Math.max(1, Math.floor(pageSize));
  const explicitParentId = surface.parentChannelId && UUID_RE.test(surface.parentChannelId)
    ? surface.parentChannelId
    : null;
  const ids = new Set<string>();

  // Keyset-page through all candidate agents so large servers never drop tail
  // agents behind a silent LIMIT cap.
  let afterId: string | null = null;
  for (;;) {
    const page: { rows: Array<{ id: string }> } = await executor.execute<{ id: string }>(sql`
      SELECT DISTINCT id FROM (
        SELECT ca.agent_id::text AS id
        FROM channels c
        JOIN channel_agents ca ON ca.channel_id = c.id
          OR ca.channel_id = c.parent_channel_id
          ${explicitParentId ? sql`OR ca.channel_id = ${explicitParentId}::uuid` : sql``}
        WHERE c.id = ${surface.localChannelId}::uuid
        UNION
        SELECT f.follower_id::text AS id
        FROM thread_follows f
        WHERE f.thread_channel_id = ${surface.localChannelId}::uuid
          AND f.follower_type = 'agent'
        UNION
        SELECT f.follower_id::text AS id
        FROM channels t
        JOIN thread_follows f ON f.thread_channel_id = t.id
        WHERE t.parent_message_id = ${messageId}::uuid
          AND t.server_id = ${surface.serverId}::uuid
          AND f.follower_type = 'agent'
        UNION
        SELECT mdo.agent_id::text AS id
        FROM mention_delivery_occurrences mdo
        WHERE mdo.message_id = ${messageId}::uuid
          AND mdo.server_id = ${surface.serverId}::uuid
        UNION
        SELECT mdo.agent_id::text AS id
        FROM channels t
        JOIN messages tm ON tm.channel_id = t.id
        JOIN mention_delivery_occurrences mdo ON mdo.message_id = tm.id
        WHERE t.parent_message_id = ${messageId}::uuid
          AND t.server_id = ${surface.serverId}::uuid
          AND mdo.server_id = ${surface.serverId}::uuid
      ) candidates
      ${afterId ? sql`WHERE id > ${afterId}` : sql``}
      ORDER BY id
      LIMIT ${limit}
    `);
    for (const row of page.rows) ids.add(row.id);
    if (page.rows.length < limit) break;
    afterId = page.rows[page.rows.length - 1]!.id;
  }

  // Enabled `#all` channels deliver to every live server agent without `channel_agents` rows.
  const [channel] = await executor
    .select({
      id: channels.id,
      serverId: channels.serverId,
      name: channels.name,
      type: channels.type,
      parentChannelId: channels.parentChannelId,
    })
    .from(channels)
    .where(eq(channels.id, surface.localChannelId))
    .limit(1);
  let isAllSurface = Boolean(channel && channelService.isEnabledAllChannel(channel));
  if (!isAllSurface && (channel?.parentChannelId || explicitParentId)) {
    const parentId = channel?.parentChannelId ?? explicitParentId!;
    const [parentChannel] = await executor
      .select({ id: channels.id, serverId: channels.serverId, name: channels.name, type: channels.type })
      .from(channels)
      .where(eq(channels.id, parentId))
      .limit(1);
    isAllSurface = Boolean(parentChannel && channelService.isEnabledAllChannel(parentChannel));
  }
  if (isAllSurface) {
    let afterAgentId: string | null = null;
    for (;;) {
      const serverAgents = await executor
        .select({ id: agents.id })
        .from(agents)
        .where(and(
          eq(agents.serverId, surface.serverId),
          isNull(agents.deletedAt),
          ...(afterAgentId ? [gt(agents.id, afterAgentId)] : []),
        ))
        .orderBy(asc(agents.id))
        .limit(limit);
      for (const row of serverAgents) ids.add(row.id);
      if (serverAgents.length < limit) break;
      afterAgentId = serverAgents[serverAgents.length - 1]!.id;
    }
  }
  return [...ids];
}

/**
 * RBAC gate for pushing edited message content: only live non-deleted agents
 * of `surface.serverId` that currently pass channel read access on
 * `surface.localChannelId` may receive replacement text. Batched in chunks of
 * 500 so large servers stay bounded per query without dropping tail agents.
 */
export async function filterAuthorizedMessageEditRecipients(
  surface: MessageMutationSurface,
  agentIds: readonly string[],
): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const deduped = [...new Set(agentIds)];
  const authorized = new Set<string>();
  for (let start = 0; start < deduped.length; start += DEFAULT_CANDIDATE_PAGE_SIZE) {
    const batch = deduped.slice(start, start + DEFAULT_CANDIDATE_PAGE_SIZE);
    const allowed = await currentConversationNoticeRecipients(surface.serverId, surface.localChannelId, batch);
    for (const id of allowed) authorized.add(id);
  }
  return authorized;
}

export async function renderEditedMessageContentForServer(
  content: string,
  serverId: string,
): Promise<string> {
  return agentPermalinkRenderService.renderAgentReadablePermalinks(content, serverId);
}

/**
 * Guards `redeliverUntrackedAfterMentionTerminal`: before re-delivering a stored
 * mention payload after a daemon terminal error (including `DELIVERY_REJECTED`
 * from an inbox purge), verify the agent still has channel access and the
 * message was not deleted, refresh its body if edited, and scrub/refresh any
 * carried `thread_join_context` entries.
 */
export async function loadFreshMentionRedeliveryPayload(
  agentId: string,
  serverId: string | undefined,
  payload: AgentMessage,
): Promise<AgentMessage | null> {
  const messageId = payload.message_id;
  const hasRealMessageId = Boolean(messageId && UUID_RE.test(messageId));
  // Fail closed for real DB messages if channel_id or agentId is missing/non-UUID.
  if (hasRealMessageId && (!UUID_RE.test(payload.channel_id) || !UUID_RE.test(agentId))) {
    return null;
  }
  if (UUID_RE.test(payload.channel_id) && UUID_RE.test(agentId)) {
    const canAccess = await channelService.canAgentAccessChannel(payload.channel_id, agentId);
    if (!canAccess) return null;
  }
  if (!hasRealMessageId || !messageId) return payload;

  const contextMessageIds = new Set<string>();
  const ctx = payload.thread_join_context;
  if (ctx) {
    if (ctx.parent_message.message_id && UUID_RE.test(ctx.parent_message.message_id)) {
      contextMessageIds.add(ctx.parent_message.message_id);
    }
    for (const item of ctx.recent_messages) {
      if (item.message_id && UUID_RE.test(item.message_id)) {
        contextMessageIds.add(item.message_id);
      }
    }
  }
  const lookupIds = [...new Set([messageId, ...contextMessageIds])];
  const rows = await getDb()
    .select({
      id: messages.id,
      content: messages.content,
      deletedAt: messages.deletedAt,
      editedAt: messageMutationStates.editedAt,
    })
    .from(messages)
    .leftJoin(messageMutationStates, eq(messageMutationStates.messageId, messages.id))
    .where(inArray(messages.id, lookupIds));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const row = byId.get(messageId);
  if (!row || row.deletedAt !== null) return null;

  let next: AgentMessage = payload;
  if (row.editedAt !== null) {
    const renderedContent = serverId
      ? await agentPermalinkRenderService.renderAgentReadablePermalinks(row.content, serverId)
      : row.content;
    next = {
      ...next,
      content: renderedContent,
      edited_at: row.editedAt.toISOString(),
    };
  }

  if (ctx && contextMessageIds.size > 0) {
    const refreshContextEntry = async (entry: AgentThreadContextMessage): Promise<{ changed: boolean; entry: AgentThreadContextMessage }> => {
      const id = entry.message_id;
      if (!id || !contextMessageIds.has(id)) return { changed: false, entry };
      const ctxRow = byId.get(id);
      if (!ctxRow || ctxRow.deletedAt !== null) {
        const scrubbed: AgentThreadContextMessage = {
          ...entry,
          content: DELETED_HELD_MESSAGE_PLACEHOLDER,
          ...(ctxRow?.deletedAt ? { deleted_at: ctxRow.deletedAt.toISOString() } : {}),
        };
        delete scrubbed.edited_at;
        return { changed: true, entry: scrubbed };
      }
      if (ctxRow.editedAt !== null) {
        const rendered = serverId
          ? await agentPermalinkRenderService.renderAgentReadablePermalinks(ctxRow.content, serverId)
          : ctxRow.content;
        return {
          changed: true,
          entry: { ...entry, content: rendered, edited_at: ctxRow.editedAt.toISOString() },
        };
      }
      return { changed: false, entry };
    };
    const parentRefreshed = await refreshContextEntry(ctx.parent_message);
    let recentChanged = false;
    const recentRefreshed: typeof ctx.recent_messages = [];
    for (const item of ctx.recent_messages) {
      const refreshed = await refreshContextEntry(item);
      if (refreshed.changed) recentChanged = true;
      recentRefreshed.push(refreshed.entry);
    }
    if (parentRefreshed.changed || recentChanged) {
      next = {
        ...next,
        thread_join_context: {
          ...ctx,
          parent_message: parentRefreshed.entry,
          recent_messages: recentRefreshed,
        },
      };
    }
  }
  return next;
}
