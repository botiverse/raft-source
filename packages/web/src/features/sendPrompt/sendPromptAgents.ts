import type { SendPromptDefaultAgent } from "../../analytics/sendPrompt";

/** What the picker needs to know about an agent. */
export interface SendPromptAgentInfo {
  id: string;
  serverRole: string | null;
  deletedAt: string | null;
  raftbenchService?: boolean;
  assistantOwnerUserId?: string | null;
}

/** Agents a person can send a prompt to: live, a chat recipient, not someone else's personal assistant. */
export function sendPromptRecipients<A extends SendPromptAgentInfo>(agents: readonly A[], userId: string | undefined): A[] {
  return agents.filter(
    (agent) => !agent.deletedAt && !agent.raftbenchService && (!agent.assistantOwnerUserId || agent.assistantOwnerUserId === userId),
  );
}

/**
 * The agent the dialog suggests (Cindy, #wg-announcement:#40): the Server's
 * official onboarding agent, else the admin agent DM'd most recently, else
 * the agent DM'd most recently, else the first one listed.
 * `recentAgentIds` is most recent first.
 */
export function defaultSendPromptAgent<A extends SendPromptAgentInfo>(
  recipients: readonly A[],
  officialOnboardingAgentId: string | null | undefined,
  recentAgentIds: readonly string[],
): { agent: A | null; kind: SendPromptDefaultAgent } {
  const byId = new Map(recipients.map((agent) => [agent.id, agent]));
  const official = officialOnboardingAgentId ? byId.get(officialOnboardingAgentId) : undefined;
  if (official) return { agent: official, kind: "official_onboarding" };
  const recent = recentAgentIds.map((id) => byId.get(id)).filter((agent): agent is A => Boolean(agent));
  const admin = recent.find((agent) => agent.serverRole === "admin");
  if (admin) return { agent: admin, kind: "recent_admin" };
  if (recent[0]) return { agent: recent[0], kind: "recent_member" };
  if (recipients[0]) return { agent: recipients[0], kind: "first_agent" };
  return { agent: null, kind: "none" };
}

/**
 * The picker's order: the suggested agent first (no label on it, its place
 * says it), then the agents DM'd most recently, then the rest as listed.
 */
export function orderSendPromptAgents<A extends SendPromptAgentInfo>(
  recipients: readonly A[],
  suggestedId: string | null | undefined,
  recentAgentIds: readonly string[],
): A[] {
  const recency = new Map(recentAgentIds.map((id, index) => [id, index]));
  const rank = (agent: A) => (agent.id === suggestedId ? -1 : recency.get(agent.id) ?? recentAgentIds.length);
  // Array.prototype.sort is stable: equal ranks keep the listed order.
  return [...recipients].sort((a, b) => rank(a) - rank(b));
}
