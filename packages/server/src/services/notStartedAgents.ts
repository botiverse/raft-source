// Agents a write reached that can't start (`notStartedAgents` in the agent
// API's send, forward, task create and task assign answers): the sending agent
// learns it will not hear back from them, instead of reading them as plainly
// delivered or assigned. Today the one reason is a retired runtime: the server
// refuses its starts (agentOrchestrator `runtime_retired`) and what it is sent
// waits unread until its owner switches its runtime.

import { inArray } from "drizzle-orm";
import { getRuntimeDisplayName, isRuntimeRetired, type AgentApiNotStartedAgent } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { addTraceEvent } from "../tracing/semanticTrace";

/** The agent's `notStartedAgents` entry, or null when it can start. */
export function toNotStartedAgent(agent: { name: string; runtime: string | null }): AgentApiNotStartedAgent | null {
  if (!isRuntimeRetired(agent.runtime)) return null;
  return { name: agent.name, reason: "runtime_retired", runtime: getRuntimeDisplayName(agent.runtime) };
}

/**
 * The entries for those of these agents that can't start, sorted by name.
 * Callers run it after their write has committed, so it never throws: a failed
 * read is logged and answers `[]` (the write's answer then just lacks the
 * notice), as the send path's own lookup does. Throwing would turn a done
 * assign or create into an error the agent retries.
 */
export async function listNotStartedAgents(agentIds: readonly string[]): Promise<AgentApiNotStartedAgent[]> {
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return [];
  let rows: { name: string; runtime: string | null }[];
  try {
    rows = await getDb().select({ name: agents.name, runtime: agents.runtime }).from(agents).where(inArray(agents.id, ids));
  } catch (err) {
    addTraceEvent("agent_api.not_started_agents.degraded", { agent_count: ids.length });
    console.error("[notStartedAgents] lookup failed; answering without the notice:", serializeErrorForLog(err));
    return [];
  }
  return rows
    .map(toNotStartedAgent)
    .filter((entry): entry is AgentApiNotStartedAgent => entry !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}
