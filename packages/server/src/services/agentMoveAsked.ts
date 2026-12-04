import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents } from "../db/schema";
import { getRedis, isRedisAvailable } from "../redis";
import { serializeErrorForLog } from "../tracing/safeErrorLog";

/**
 * #proj-raft-computer:#135 (Tenny 13b228ca): a move is forced, and the target
 * preflight never refuses it, when the system asked for it: the agent's
 * Computer is going away. Placing an agent whose Computer was detached or
 * removed (placeAgentWithoutSource) is forced on its own; this remembers the
 * two asks that come before that, while the Computer is still there: its
 * remover asked the owner to move the agent (`computer_detach_requested`) or
 * its owner is deleting their account (`computer_owner_leaving`)
 * (ownerNotices.ts notifyAgentOwners).
 *
 * Kept per agent with the machine the agent was on when asked, for as long
 * as the ask's own record (30 days): it counts only while the agent is still
 * on that machine. In Redis across replicas, else in this process's memory
 * (as ownerNotices.ts); losing it only means the preflight may refuse once
 * and the person presses "Move anyway".
 */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const key = (agentId: string) => `slock:agent-move-asked:${agentId}`;
const memory = new Map<string, { machineId: string; atMs: number }>();

export async function recordAgentMoveAsked(agentId: string, nowMs = Date.now()): Promise<void> {
  try {
    const [agent] = await getDb().select({ machineId: agents.machineId }).from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent?.machineId) return;
    if (isRedisAvailable()) {
      try {
        await getRedis().set(key(agentId), agent.machineId, "PX", RETENTION_MS);
        return;
      } catch (err) {
        console.warn("[agentMoveAsked] Redis write failed, using memory:", serializeErrorForLog(err));
      }
    }
    memory.set(agentId, { machineId: agent.machineId, atMs: nowMs });
    if (memory.size > 10_000) {
      for (const [id, entry] of memory) if (entry.atMs + RETENTION_MS <= nowMs) memory.delete(id);
    }
  } catch (err) {
    console.warn("[agentMoveAsked] record failed:", serializeErrorForLog(err));
  }
}

/** Whether the agent's move off `sourceMachineId` was asked for by the system (above). */
export async function agentMoveWasAsked(agentId: string, sourceMachineId: string | null, nowMs = Date.now()): Promise<boolean> {
  if (!sourceMachineId) return false;
  if (isRedisAvailable()) {
    try {
      return (await getRedis().get(key(agentId))) === sourceMachineId;
    } catch (err) {
      console.warn("[agentMoveAsked] Redis read failed, using memory:", serializeErrorForLog(err));
    }
  }
  const entry = memory.get(agentId);
  return Boolean(entry && entry.atMs + RETENTION_MS > nowMs && entry.machineId === sourceMachineId);
}

export function __clearAgentMoveAskedForTests(): void {
  memory.clear();
}
