import { formatRaftRefTarget } from "@botiverse/raft-shared";
import type { RaftRefTarget } from "@botiverse/raft-shared";
import type { Channel } from "../store/channelStore";

/**
 * `lounge:@<agent>` (#proj-chat:#15): an Agent Lounge addressed by its
 * agent's current name. The grammar is shared (raftRefs); this is the web's
 * half of resolving it: the agent by name in the agents store, then the
 * Lounge it has in the reader's stores (its row in the Lounge slice, or the
 * agent DM row's `lounge.channelId`), else none known yet: following the ref
 * finds it with GET /agents/:id/lounge (ensureLoungeChannel).
 */

/** The fields of an agent a Lounge ref reads. */
export interface LoungeRefAgent {
  id: string;
  name: string;
  deletedAt?: string | null;
}

/** An agent's Lounge as the reader's stores know it. */
export interface ResolvedLounge {
  agentId: string;
  /** The agent's current name: what the Lounge is addressed by. */
  agentName: string;
  /** Null: the reader's stores know no Lounge of the agent (never opened it here, no DM with it); found when followed. */
  channelId: string | null;
  /** The Lounge's own row, when the store holds it (null: known only from the agent's DM row, or not at all). */
  channel: Channel | null;
}

/**
 * The Lounge of `agentId` among `channels` (any mix of Lounge rows, agent DM
 * rows and others), or null when the reader's stores have none.
 */
export function findLoungeOfAgent(
  channels: readonly Channel[],
  agentId: string,
): { channelId: string; channel: Channel | null } | null {
  const row = channels.find((c) => c.loungeAgentId === agentId);
  if (row) return { channelId: row.id, channel: row };
  const dm = channels.find((c) => c.type === "dm" && c.peerType === "agent" && c.peerId === agentId && c.lounge?.channelId);
  return dm?.lounge ? { channelId: dm.lounge.channelId, channel: null } : null;
}

/**
 * The Lounge `lounge:@<agentName>` names, as the server resolves it: the
 * Lounge of the agent currently called that, matched case-insensitively among
 * agents that are not deleted and have a Lounge; an exact-case match wins.
 * An agent whose Lounge the reader's stores don't hold (they never opened it
 * here or DMed the agent) still names one, with no `channelId`: following the ref
 * finds it (GET), or says it isn't available. Agents with a known Lounge are
 * matched first. Null when no agent here is called that, or the name is
 * ambiguous. An old name after a rename names nothing (it is never matched
 * to anyone else).
 */
export function findLoungeByAgentName(
  agents: readonly LoungeRefAgent[],
  channels: readonly Channel[],
  agentName: string,
): ResolvedLounge | null {
  if (!agentName) return null;
  const lower = agentName.toLowerCase();
  const known: ResolvedLounge[] = [];
  const unknown: ResolvedLounge[] = [];
  for (const agent of agents) {
    if (agent.deletedAt || agent.name.toLowerCase() !== lower) continue;
    const lounge = findLoungeOfAgent(channels, agent.id);
    if (lounge) known.push({ agentId: agent.id, agentName: agent.name, ...lounge });
    else unknown.push({ agentId: agent.id, agentName: agent.name, channelId: null, channel: null });
  }
  return known.length > 0 ? pickByName(known, agentName) : pickByName(unknown, agentName);
}

/** The one exact-case match, else the one case-insensitive match, else null (ambiguous). */
function pickByName(candidates: readonly ResolvedLounge[], agentName: string): ResolvedLounge | null {
  const exact = candidates.filter((candidate) => candidate.agentName === agentName);
  if (exact.length === 1) return exact[0];
  return candidates.length === 1 ? candidates[0] : null;
}

/** The current name of the agent whose Lounge `channelId` is, or null (not a Lounge, or its agent is not loaded). */
export function loungeRefAgentName(
  agents: readonly LoungeRefAgent[],
  agentId: string | null | undefined,
): string | null {
  if (!agentId) return null;
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent && !agent.deletedAt ? agent.name : null;
}

/** A Lounge ref target: `lounge:@agent`, its thread, its message, or its task. */
export type LoungeRefTarget =
  | Extract<RaftRefTarget, { kind: "lounge" | "lounge-thread" | "lounge-message" }>
  | (Extract<RaftRefTarget, { kind: "task" }> & { loungeAgentName: string });

export function isLoungeRefTarget(target: RaftRefTarget): target is LoungeRefTarget {
  return target.kind === "lounge" || target.kind === "lounge-thread" || target.kind === "lounge-message"
    || (target.kind === "task" && target.loungeAgentName !== undefined);
}

export function loungeRefAgentNameOf(target: LoungeRefTarget): string {
  return target.kind === "task" ? target.loungeAgentName : target.agentName;
}

/**
 * What follows the Lounge in a Lounge ref's label: `lounge:@kirby:1a2b3c4d`
 * reads "Kirby's Lounge" + `:1a2b3c4d`, as `#proj:1a2b3c4d` reads `#proj` +
 * `:1a2b3c4d`. The Lounge itself is drawn as its title, never as the name typed.
 */
export function loungeRefSuffix(target: LoungeRefTarget): string {
  const prefix = `lounge:@${loungeRefAgentNameOf(target)}`;
  return formatRaftRefTarget(target).slice(prefix.length);
}
