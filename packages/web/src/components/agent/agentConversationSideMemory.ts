import { useEffect } from "react";
import type { AgentConversationSide } from "../../features/channel/AgentConversationHeading";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import { readUserLocalItem, writeUserLocalItem } from "../../store/userLocalStore";

/**
 * Agent Lounge v0: which of an agent's two conversations (its Lounge, or your
 * private DM with it) you last had open, per person, server and agent, kept in
 * this browser's localStorage (`raft:agent-conversation-side:v1:<userId>:<serverId>:<agentId>`,
 * "lounge" | "private"). Never synced. The agent's sidebar row reopens that
 * side (useSidebarRowHandlers › handleSelectAgentLounge); nothing remembered,
 * a value this build can't read or a storage that throws is the Lounge, the
 * row's default. Written by ChatPanel whenever it shows an agent's Lounge or
 * DM with the avatar's Lounge / Private chat menu, however it was opened (the
 * sidebar, the menu, a link, a chat window).
 */
export const AGENT_CONVERSATION_SIDE_STORAGE_PREFIX = "raft:agent-conversation-side:v1:";

function storageKey(userId: string, serverId: string, agentId: string): string {
  return `${AGENT_CONVERSATION_SIDE_STORAGE_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(serverId)}:${encodeURIComponent(agentId)}`;
}

/** The side last open for `agentId`; the Lounge when nothing (readable) is kept. */
export function readAgentConversationSide(
  userId: string | null | undefined,
  serverId: string | null | undefined,
  agentId: string,
): AgentConversationSide {
  if (!userId || !serverId || !agentId) return "lounge";
  return readUserLocalItem(storageKey(userId, serverId, agentId)) === "private" ? "private" : "lounge";
}

/** Keeps `side` for `agentId`; nothing without a person, a server, an agent and a side. */
export function writeAgentConversationSide(
  userId: string | null | undefined,
  serverId: string | null | undefined,
  agentId: string | null | undefined,
  side: AgentConversationSide | null,
): void {
  if (!userId || !serverId || !agentId || !side) return;
  writeUserLocalItem(storageKey(userId, serverId, agentId), side);
}

/** The side last open for `agentId`, for the signed-in person in the current server, read now. */
export function readAgentConversationSideNow(agentId: string): AgentConversationSide {
  return readAgentConversationSide(useAuthStore.getState().user?.id, useServerStore.getState().current?.id, agentId);
}

/** Remembers `side` for `agentId` while it is shown (null: not an agent conversation with the avatar's menu). */
export function useRememberAgentConversationSide(agentId: string | null | undefined, side: AgentConversationSide | null): void {
  const userId = useAuthStore((s) => s.user?.id);
  const serverId = useServerStore((s) => s.current?.id);
  useEffect(() => {
    writeAgentConversationSide(userId, serverId, agentId, side);
  }, [agentId, serverId, side, userId]);
}
