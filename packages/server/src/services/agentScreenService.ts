import { AGENT_SCREEN_RETENTION_MS, agentScreenWireSchema, type AgentScreenReadResponse, type AgentScreenWire } from "@botiverse/raft-shared";

import { getRedis, isRedisAvailable } from "../redis";

// An agent's last screen (docs/contracts/agent-screen.md): one Redis key per
// agent, overwritten by every write, its 24-hour TTL reset each time, no
// history. The value names the Computer that sent it and the agent's session
// then: the read shows it only while the agent is not archived, is still on
// that Computer and still in that session, so a delete that was missed (Redis
// down at an archive, a reset or a move) never brings back a stale screen; the
// deletes are cleanup. Every Redis call is bounded by AGENT_SCREEN_REDIS_TIMEOUT_MS;
// Redis down, failing or slow: a write is dropped, a read is "no screen", a
// delete is skipped; none throws. The windows' text never goes into a log, a
// trace, an analytics event, a webhook or an integration: callers trace only
// its size. (v1 kept the screen as text under `slock:agent-screen:v1`; those
// keys are never read and go with their TTL.)

const KEY_PREFIX = "slock:agent-screen:v2";
export const AGENT_SCREEN_TTL_SECONDS = AGENT_SCREEN_RETENTION_MS / 1_000;
/** A Redis call for a screen that takes longer counts as Redis unavailable. */
export const AGENT_SCREEN_REDIS_TIMEOUT_MS = 1_000;

export function agentScreenKey(agentId: string): string {
  return `${KEY_PREFIX}:${agentId}`;
}

interface StoredAgentScreen {
  screen: AgentScreenWire;
  machineId: string;
  serverId: string;
  /** The session the screen was drawn in, equal to the agent's then (a null one, written before the frame said its session, is never served). */
  sessionId: string | null;
  /** When this server received it (ISO, the server's clock). */
  receivedAt: string;
}

/** The agent as it is now, which decides whether a kept screen is still its. */
export interface AgentScreenOwner {
  machineId: string | null;
  sessionId: string | null;
  deletedAt?: Date | string | null;
}

const UNAVAILABLE: unique symbol = Symbol("redis unavailable");

/** `op` against Redis, or UNAVAILABLE when Redis is not configured, fails, or takes longer than the bound. */
async function bounded<T>(op: () => Promise<T>): Promise<T | typeof UNAVAILABLE> {
  if (!isRedisAvailable()) return UNAVAILABLE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
    timer = setTimeout(() => resolve(UNAVAILABLE), AGENT_SCREEN_REDIS_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.resolve().then(op).catch((): typeof UNAVAILABLE => UNAVAILABLE), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** `stored`, or `unavailable`: Redis is not configured, failed or was too slow (nothing kept). */
export type AgentScreenWriteOutcome = "stored" | "unavailable";

/** Writes the agent's screen over the one kept, with a fresh 24-hour TTL. */
export async function writeAgentScreen(input: { agentId: string; serverId: string; machineId: string; sessionId: string; screen: AgentScreenWire; now?: Date }): Promise<AgentScreenWriteOutcome> {
  const stored: StoredAgentScreen = {
    screen: input.screen,
    machineId: input.machineId,
    serverId: input.serverId,
    sessionId: input.sessionId,
    receivedAt: (input.now ?? new Date()).toISOString(),
  };
  const result = await bounded(() => getRedis().set(agentScreenKey(input.agentId), JSON.stringify(stored), "EX", AGENT_SCREEN_TTL_SECONDS));
  return result === UNAVAILABLE ? "unavailable" : "stored";
}

function parseStored(raw: string | null): StoredAgentScreen | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const { screen, machineId, serverId, sessionId, receivedAt } = value;
    if (typeof machineId !== "string" || typeof serverId !== "string" || typeof receivedAt !== "string") return null;
    if (sessionId !== null && typeof sessionId !== "string") return null;
    const parsed = agentScreenWireSchema.safeParse(screen);
    return parsed.success ? { screen: parsed.data, machineId, serverId, sessionId, receivedAt } : null;
  } catch {
    return null;
  }
}

/**
 * The agent's screen as the Screen view reads it: `none` for an archived agent,
 * for an agent with no session now, and for a screen another Computer or
 * another session of the agent sent (a
 * delete that was missed); also when there is none, it no longer reads, or
 * Redis is down, failing or slow.
 */
export async function readAgentScreen(agentId: string, owner: AgentScreenOwner): Promise<AgentScreenReadResponse> {
  // No session now (a reset, before the new one is reported): no screen, whatever is kept.
  if (owner.deletedAt || !owner.machineId || !owner.sessionId) return { status: "none" };
  const raw = await bounded(() => getRedis().get(agentScreenKey(agentId)));
  if (raw === UNAVAILABLE) return { status: "none" };
  const stored = parseStored(raw);
  if (!stored || stored.machineId !== owner.machineId || !stored.sessionId || stored.sessionId !== owner.sessionId) return { status: "none" };
  return { status: "known", screen: stored.screen, receivedAt: stored.receivedAt };
}

/**
 * Deletes the agent's screen (archive, session reset, move to another
 * Computer); call it after the change commits. Cleanup only: the read already
 * refuses a screen of another Computer or session, or of an archived agent.
 * Redis down, failing or slow: skipped, the key is left to its TTL.
 */
export async function deleteAgentScreen(agentId: string): Promise<void> {
  await bounded(() => getRedis().del(agentScreenKey(agentId)));
}
