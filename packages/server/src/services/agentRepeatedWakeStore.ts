/**
 * #proj-runtime:#62: what an enforced repeated-wake trip leaves behind
 * (agentRepeatedWakeGuard.ts), shared across replicas through Redis.
 *
 * - The exclusion: the one message the agent kept being woken by is left out
 *   of its starts' unread catch-up, so a fresh process is not offered it first
 *   and the loop does not repeat on every wake. The message stays unread in
 *   its conversation; the agent can still read it, and every other message
 *   wakes it as usual. A person starting the agent (Start, Resume, Stop then
 *   Start) clears it; reading past the message ends it by itself, because the
 *   catch-up holds only unread messages. Otherwise it expires.
 * - The notice claim: the owner is told once per agent and message.
 *
 * Without Redis (one replica) both live in this process.
 */
import { getRedis, isRedisAvailable } from "../redis";

const EXCLUSION_PREFIX = "agent:repeated-wake:excluded:";
const NOTICE_PREFIX = "agent:repeated-wake:notified:";
const WAIT_NOTICE_PREFIX = "agent:wait-notice:notified:";
const TTL_SECONDS = 7 * 24 * 60 * 60;
const WAKE_LOOP_AGENT_PREFIX = "agent:wait-notice:wake-loop-agent:";
/** #proj-runtime:#108 (Tenny): at most one parked-message notice per agent in this long. */
export const WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS = 24 * 60 * 60_000;
/** Without Redis: per agent, until when its parked-message notice window is closed. */
const localWakeLoopAgentUntil = new Map<string, number>();

const localExclusions = new Map<string, string>();
const localNotices = new Set<string>();

export async function setRepeatedWakeExclusion(agentId: string, messageId: string): Promise<void> {
  localExclusions.set(agentId, messageId);
  if (!isRedisAvailable()) return;
  await getRedis().set(`${EXCLUSION_PREFIX}${agentId}`, messageId, "EX", TTL_SECONDS);
}

/** The message left out of this agent's catch-up, if any. A failed read leaves nothing out. */
export async function repeatedWakeExclusion(agentId: string): Promise<string | null> {
  if (!isRedisAvailable()) return localExclusions.get(agentId) ?? null;
  try {
    return (await getRedis().get(`${EXCLUSION_PREFIX}${agentId}`)) || null;
  } catch {
    return null;
  }
}

export async function clearRepeatedWakeExclusion(agentId: string): Promise<void> {
  localExclusions.delete(agentId);
  if (!isRedisAvailable()) return;
  await getRedis().del(`${EXCLUSION_PREFIX}${agentId}`);
}

/** True the first time for this agent and message (then the caller tells the owner). */
export async function claimRepeatedWakeNotice(agentId: string, messageId: string): Promise<boolean> {
  const key = `${NOTICE_PREFIX}${agentId}:${messageId}`;
  if (!isRedisAvailable()) {
    if (localNotices.has(key)) return false;
    localNotices.add(key);
    return true;
  }
  return (await getRedis().set(key, "1", "EX", TTL_SECONDS, "NX")) === "OK";
}

/**
 * #proj-runtime:#108: true the first time for this agent and key (then the
 * caller tells the owner): `wake_loop_parked` per message, `config_waiting`
 * per episode. Kept apart from claimRepeatedWakeNotice, so a pause told here
 * never silences the later notice that the process was stopped.
 */
export async function claimAgentWaitNotice(kind: "wake_loop_parked" | "config_waiting", agentId: string, key: string): Promise<boolean> {
  const claim = `${WAIT_NOTICE_PREFIX}${kind}:${agentId}:${key}`;
  if (!isRedisAvailable()) {
    if (localNotices.has(claim)) return false;
    localNotices.add(claim);
    return true;
  }
  return (await getRedis().set(claim, "1", "EX", TTL_SECONDS, "NX")) === "OK";
}

/**
 * #proj-runtime:#108 (Tenny): the per-agent limit on parked-message notices,
 * taken after the per-message claim. An agent that does nothing with any
 * message (a broken runtime in a busy channel), or a daemon naming any
 * number of message ids, tells its owner at most once per
 * WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS. True: this notice may be sent.
 */
export async function claimWakeLoopParkedAgentNotice(agentId: string, nowMs: number = Date.now()): Promise<boolean> {
  if (!isRedisAvailable()) {
    const until = localWakeLoopAgentUntil.get(agentId);
    if (until !== undefined && until > nowMs) return false;
    localWakeLoopAgentUntil.set(agentId, nowMs + WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS);
    return true;
  }
  return (await getRedis().set(`${WAKE_LOOP_AGENT_PREFIX}${agentId}`, "1", "PX", WAKE_LOOP_PARKED_AGENT_NOTICE_WINDOW_MS, "NX")) === "OK";
}

/** Give the per-agent limit back (the post failed), so a later notice may go. */
export async function releaseWakeLoopParkedAgentNotice(agentId: string): Promise<void> {
  localWakeLoopAgentUntil.delete(agentId);
  if (!isRedisAvailable()) return;
  await getRedis().del(`${WAKE_LOOP_AGENT_PREFIX}${agentId}`);
}

/** Give a claim back (its post failed), so a later frame tries again. */
export async function releaseAgentWaitNotice(kind: "wake_loop_parked" | "config_waiting", agentId: string, key: string): Promise<void> {
  const claim = `${WAIT_NOTICE_PREFIX}${kind}:${agentId}:${key}`;
  localNotices.delete(claim);
  if (!isRedisAvailable()) return;
  await getRedis().del(claim);
}

/** Tests only. */
export function resetRepeatedWakeStoreForTests(): void {
  localExclusions.clear();
  localNotices.clear();
  localWakeLoopAgentUntil.clear();
}
