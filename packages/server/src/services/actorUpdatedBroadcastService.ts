import { eq } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { ACTOR_INVALIDATED_EVENT, ACTOR_UPDATED_EVENT } from "@botiverse/raft-shared";
import type { ActorInvalidatedEvent, ActorUpdatedEvent } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents } from "../db/schema";
import { listJointActivityProjectionChannelIdsForAgent } from "./channelService";

type ChannelRoomEmitter = Pick<SocketServer, "to">;

/**
 * Push an agent's external profile (`actor:updated`) to the joint projection
 * channel rooms on other servers that see it through an active joint channel,
 * the same rooms `agent:activity` fans out to. Only members who can read a
 * projection channel are in its room. The payload is the external projection
 * (POST /api/actors/resolve), nothing only the home server sees. A deleted
 * agent gets no push here; its deletion sends `actor:invalidated` instead
 * (emitAgentInvalidatedToJointRooms). Never throws: a failure is logged, the write it follows
 * has already succeeded.
 */
export async function emitAgentProfileToJointRooms(
  io: ChannelRoomEmitter | null | undefined,
  homeServerId: string,
  agentId: string,
): Promise<void> {
  if (!io) return;
  try {
    const channelIds = await listJointActivityProjectionChannelIdsForAgent(agentId, homeServerId);
    if (channelIds.length === 0) return;
    const [agent] = await getDb()
      .select({
        id: agents.id,
        serverId: agents.serverId,
        name: agents.name,
        displayName: agents.displayName,
        avatarUrl: agents.avatarUrl,
        deletedAt: agents.deletedAt,
      })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (!agent || agent.deletedAt || agent.serverId !== homeServerId) return;
    const payload: ActorUpdatedEvent = {
      kind: "agent",
      id: agent.id,
      homeServerId: agent.serverId,
      name: agent.name,
      displayName: agent.displayName ?? null,
      avatarUrl: agent.avatarUrl ?? null,
    };
    for (const channelId of channelIds) io.to(`channel:${channelId}`).emit(ACTOR_UPDATED_EVENT, payload);
  } catch (err) {
    console.error("[actor:updated] Failed to push agent profile to joint channel rooms", { agentId, err });
  }
}

/**
 * The rooms `emitAgentProfileToJointRooms` would reach for this agent: the
 * joint projection channels on other servers it is seen through. Read inside
 * the deleting transaction, before its channel memberships are removed (the
 * audience comes from them). A personal assistant row has none, as it gets no
 * `actor:updated`.
 */
export async function listAgentJointAudienceChannelIds(
  executor: DatabaseExecutor,
  agent: { id: string; serverId: string; assistantOwnerUserId: string | null },
): Promise<string[]> {
  if (agent.assistantOwnerUserId) return [];
  return listJointActivityProjectionChannelIdsForAgent(agent.id, agent.serverId, executor);
}

/**
 * After the deletion commits: tell those rooms (`actor:invalidated`) to drop
 * and re-resolve the agent, so their clients learn it was deleted. Carries
 * only the ref; what a client then sees is what /actors/resolve allows it.
 */
export function emitAgentInvalidatedToJointRooms(
  io: ChannelRoomEmitter | null | undefined,
  agentId: string,
  channelIds: readonly string[],
): void {
  if (!io || channelIds.length === 0) return;
  const payload: ActorInvalidatedEvent = { actors: [{ kind: "agent", id: agentId }] };
  for (const channelId of channelIds) io.to(`channel:${channelId}`).emit(ACTOR_INVALIDATED_EVENT, payload);
}

/**
 * One removed agent and the joint rooms that saw it, read inside the removing
 * transaction (listAgentJointAudienceChannelIds) and carried to its caller's
 * post-commit emit (emitAgentInvalidatedToJointRooms).
 */
export interface AgentJointInvalidation {
  agentId: string;
  channelIds: string[];
}

/** emitAgentInvalidatedToJointRooms for each removed agent, after the removal commits. */
export function emitAgentsInvalidatedToJointRooms(
  io: ChannelRoomEmitter | null | undefined,
  invalidations: readonly AgentJointInvalidation[],
): void {
  for (const { agentId, channelIds } of invalidations) emitAgentInvalidatedToJointRooms(io, agentId, channelIds);
}
