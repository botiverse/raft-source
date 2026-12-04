import type { ChannelHuman } from "../../hooks/useChannelMembers";
import type { Agent } from "../../store/agentStore";
import type { PendingMentionAction } from "../../store/messageStore";
import type { ServerMember } from "../../store/serverStore";
import type { MentionEntry } from "./messageMarkdownRefs";

/** Who a written name mentions, as a message body knows them (messageMarkdownRefs' MentionEntry, by buildMentionMap). */
type NamedMention = { displayName: string; type: string };

/**
 * How a mention reads: `@` and the display name of who it names; `@` and the
 * name written when it names nobody known. One rule for the mention in a sent
 * message (messageMarkdownRefs' mentionAnchor) and for the notices about it
 * (the pending mention strip), so the two read the same.
 */
export function mentionVisibleLabel(name: string, displayName: string | null | undefined): string {
  return displayName ? `@${displayName}` : `@${name}`;
}

/**
 * The display name of a pending mention's target. The server's row names only
 * the handle written, so it is looked up in the names a message body resolves
 * its mentions with (`mentionMap`, buildMentionMap: every agent and person of
 * the server and the channel's own, not the composer's @ list, which in a
 * private channel holds its members only). Of the row's own kind: a person's
 * handle that is an agent's name there names nobody. Null: nobody known.
 */
export function pendingMentionTargetDisplayName(
  action: Pick<PendingMentionAction, "targetType" | "targetHandle">,
  mentionMap: ReadonlyMap<string, NamedMention>,
): string | null {
  const handle = action.targetHandle.replace(/^@/, "");
  if (!handle) return null;
  const lower = handle.toLowerCase();
  const entry = mentionMap.get(handle) ?? [...mentionMap].find(([name]) => name.toLowerCase() === lower)?.[1];
  return entry && entry.type === action.targetType ? entry.displayName : null;
}

/**
 * The names a message body resolves its mentions with: every agent and person
 * of the server, and the channel's own (a joint channel's people of another
 * server). By the name written; the display name is the name itself for
 * someone who has none.
 */
export function buildMentionMap(
  agents: Agent[],
  humans: ServerMember[],
  channelAgents: Agent[] = [],
  channelHumans: ChannelHuman[] = [],
): Map<string, MentionEntry> {
  const map = new Map<string, MentionEntry>();
  for (const agent of [...agents, ...channelAgents]) {
    map.set(agent.name, {
      displayName: agent.displayName || agent.name,
      type: "agent",
      id: agent.id,
      agent,
    });
  }
  for (const human of humans) {
    map.set(human.name, {
      displayName: human.displayName || human.name,
      type: "user",
      id: human.userId,
    });
  }
  for (const human of channelHumans) {
    map.set(human.name, {
      displayName: human.displayName || human.name,
      type: "user",
      id: human.id,
    });
  }
  return map;
}
