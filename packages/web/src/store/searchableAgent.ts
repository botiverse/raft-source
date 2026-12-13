import type { Agent } from "./agentStore";

/**
 * Whether search and pickers (quick search, the sender filter, task filters)
 * may offer this directory agent: a live agent that is not a legacy personal
 * assistant. The server no longer returns assistant agents to anyone; this is
 * the safety net for any record that still reaches the store.
 */
export function isSearchableAgent(agent: Pick<Agent, "deletedAt" | "assistantOwnerUserId">): boolean {
  return !agent.deletedAt && !agent.assistantOwnerUserId;
}
