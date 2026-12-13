// Agent state history (#wg-rbac:#142/#144): the people's side of
// /api/servers/:id/agent-state-history (server routes/agentStateHistory.ts),
// the read log only. Owners and admins see every read; anyone else the reads
// of agents they created; Guests get 403.
import type { AgentStateReadLogCursor, AgentStateReadLogList } from "@botiverse/raft-shared";
import api from "../../../api/client";

/**
 * A list answer that isn't one (a proxy's page, an older server) throws, so
 * the section shows its retry banner instead of crashing the page around it.
 */
function listOf<T>(value: unknown, what: string): T[] {
  if (!Array.isArray(value)) throw new Error(`The ${what} answer has no list`);
  return value as T[];
}

const basePath = (serverId: string) => `/servers/${encodeURIComponent(serverId)}/agent-state-history`;

/** One page of the read log, newest first; `agentId` keeps the reads of that target. */
export async function listStateReads(
  serverId: string,
  options: { agentId?: string; before?: AgentStateReadLogCursor | null; limit: number },
): Promise<AgentStateReadLogList> {
  const params: Record<string, string | number> = { limit: options.limit };
  if (options.agentId) params.agentId = options.agentId;
  if (options.before) {
    params.before = options.before.readAt;
    params.beforeId = options.before.id;
  }
  const { data } = await api.get<AgentStateReadLogList>(`${basePath(serverId)}/reads`, { params });
  return { reads: listOf(data?.reads, "state-history reads"), nextBefore: data?.nextBefore ?? null };
}
