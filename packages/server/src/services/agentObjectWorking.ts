/**
 * Ephemeral comment-triggered author-agent working state per object (#proj-mobile:#377).
 *
 * Uses a two-phase prepare → push → confirm/cancel handshake so:
 *   1. We mark BEFORE pushing to the agent (`SET ... NX`), so an ultra-fast
 *      reply/publish/turn-end that clears working state before `pushWake()` returns
 *      cannot be overwritten by a late post-push mark (`confirm` uses `SET ... XX`,
 *      so if `clear` already deleted the key, `confirm` does not recreate it and
 *      emits no ping).
 *   2. Interleaved comments for the same agent join the existing live token with
 *      `ownsPending: false`, so a coalesced second comment can confirm the shared
 *      token if it wakes, but never cancels the first comment's in-flight pending
 *      entry or confirmed working state.
 *   3. Tentative (`pending: true`) entries are invisible to `readAgentWorkingObject`
 *      and emit no `object:changed` ping until `confirmAgentWorkingObject` succeeds;
 *      offline, stopped, quota-blocked, version-refused, external, or held agents
 *      cancel silently with zero pings and zero presence exposure.
 *
 * Stored in Redis across replicas (one key per object with PX TTL, plus a
 * per-agent reverse index set for turn-end clearing), falling back to an
 * in-memory map when Redis is unavailable (single replica / unit tests).
 */
import { randomUUID } from "node:crypto";
import { getRedis, isRedisAvailable } from "../redis";
import { announceObjectChanged } from "./objectWatchRealtime";

export const AGENT_OBJECT_WORKING_TTL_MS = 5 * 60_000;
const TTL_SECONDS = Math.max(1, Math.round(AGENT_OBJECT_WORKING_TTL_MS / 1000));

export interface AgentObjectWorkingState {
  agentId: string;
  since: string;
  expiresAt: string;
}

export interface PreparedAgentObjectWorking {
  token: string;
  /** True only when this caller created a fresh pending entry (and therefore may cancel it if its push does not wake). */
  ownsPending: boolean;
}

interface StoredWorkingState extends AgentObjectWorkingState {
  token: string;
  pending?: boolean;
}

const objectKey = (kind: string, id: string) => `slock:obj-work:${kind}:${id}`;
const agentIndexKey = (agentId: string) => `slock:agent-work:${agentId}`;
const memberOf = (kind: string, id: string) => `${kind}\0${id}`;
const parseMember = (member: string): { kind: string; id: string } | null => {
  const sep = member.indexOf("\0");
  if (sep <= 0 || sep >= member.length - 1) return null;
  return { kind: member.slice(0, sep), id: member.slice(sep + 1) };
};

type MemoryEntry = StoredWorkingState & { expiresAtMs: number };
const memoryByObject = new Map<string, MemoryEntry>();
const memoryByAgent = new Map<string, Set<string>>();

function parseStored(raw: string, nowMs: number): StoredWorkingState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredWorkingState>;
    if (
      typeof parsed.agentId !== "string"
      || typeof parsed.since !== "string"
      || typeof parsed.expiresAt !== "string"
      || typeof parsed.token !== "string"
    ) {
      return null;
    }
    const expiresAtMs = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null;
    return {
      agentId: parsed.agentId,
      since: parsed.since,
      expiresAt: parsed.expiresAt,
      token: parsed.token,
      pending: parsed.pending === true,
    };
  } catch {
    return null;
  }
}

function removeMemoryIndex(agentId: string, member: string): void {
  const set = memoryByAgent.get(agentId);
  if (!set) return;
  set.delete(member);
  if (set.size === 0) memoryByAgent.delete(agentId);
}

function addMemoryEntry(member: string, entry: MemoryEntry): void {
  const previous = memoryByObject.get(member);
  if (previous && previous.agentId !== entry.agentId) removeMemoryIndex(previous.agentId, member);
  memoryByObject.set(member, entry);
  let set = memoryByAgent.get(entry.agentId);
  if (!set) {
    set = new Set();
    memoryByAgent.set(entry.agentId, set);
  }
  set.add(member);
}

/**
 * Phase 1 (before pushing the wake notice): atomically create a silent `pending`
 * entry (`SET ... NX`) if none is live for `(kind, id)`. If a live entry (pending
 * or confirmed) for the SAME `agentId` already exists, join its token with
 * `ownsPending: false` so a coalesced second comment can confirm it without ever
 * overwriting or canceling the first comment's wake. Never throws.
 */
export async function prepareAgentWorkingObject(
  kind: string,
  id: string,
  agentId: string,
  nowMs: number = Date.now(),
): Promise<PreparedAgentObjectWorking> {
  const member = memberOf(kind, id);
  const token = randomUUID();
  const since = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + AGENT_OBJECT_WORKING_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const pendingState: StoredWorkingState = { agentId, since, expiresAt, token, pending: true };

  try {
    if (isRedisAvailable()) {
      const redis = getRedis();
      const key = objectKey(kind, id);
      const created = await redis.set(key, JSON.stringify(pendingState), "PX", AGENT_OBJECT_WORKING_TTL_MS, "NX");
      if (created === "OK") {
        await redis.sadd(agentIndexKey(agentId), member);
        await redis.expire(agentIndexKey(agentId), TTL_SECONDS);
        return { token, ownsPending: true };
      }
      const raw = await redis.get(key);
      const existing = raw ? parseStored(raw, nowMs) : null;
      if (existing && existing.agentId === agentId) {
        return { token: existing.token, ownsPending: false };
      }
      // Existing key vanished or belonged to a different/expired entry: write fresh pending entry.
      await redis.set(key, JSON.stringify(pendingState), "PX", AGENT_OBJECT_WORKING_TTL_MS);
      await redis.sadd(agentIndexKey(agentId), member);
      await redis.expire(agentIndexKey(agentId), TTL_SECONDS);
      return { token, ownsPending: true };
    }

    const existing = memoryByObject.get(member);
    if (existing && existing.expiresAtMs > nowMs && existing.agentId === agentId) {
      return { token: existing.token, ownsPending: false };
    }
    addMemoryEntry(member, { ...pendingState, expiresAtMs });
    return { token, ownsPending: true };
  } catch (error) {
    console.error("[object-working] prepare failed", error instanceof Error ? error.message : error);
    return { token, ownsPending: true };
  }
}

/**
 * Phase 2a (after push actively woke/dispatched the agent): promote the matching
 * token to confirmed (using `SET ... XX` in Redis so a concurrent `clear` that
 * deleted the key is never resurrected) and ping watchers with `object:changed`
 * (`part: "working"`). If already cleared while push was in flight, does nothing
 * and returns false.
 */
export async function confirmAgentWorkingObject(
  kind: string,
  id: string,
  token: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const member = memberOf(kind, id);
  const expiresAtMs = nowMs + AGENT_OBJECT_WORKING_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();
  let confirmed = false;

  try {
    if (isRedisAvailable()) {
      const redis = getRedis();
      const key = objectKey(kind, id);
      const raw = await redis.get(key);
      const existing = raw ? parseStored(raw, nowMs) : null;
      if (existing && existing.token === token) {
        const next: StoredWorkingState = {
          agentId: existing.agentId,
          since: existing.since,
          expiresAt,
          token: existing.token,
          pending: false,
        };
        const written = await redis.set(key, JSON.stringify(next), "PX", AGENT_OBJECT_WORKING_TTL_MS, "XX");
        if (written === "OK") {
          await redis.sadd(agentIndexKey(existing.agentId), member);
          await redis.expire(agentIndexKey(existing.agentId), TTL_SECONDS);
          confirmed = true;
        }
      }
    } else {
      const existing = memoryByObject.get(member);
      if (existing && existing.expiresAtMs > nowMs && existing.token === token) {
        addMemoryEntry(member, {
          agentId: existing.agentId,
          since: existing.since,
          expiresAt,
          token: existing.token,
          pending: false,
          expiresAtMs,
        });
        confirmed = true;
      }
    }
  } catch (error) {
    console.error("[object-working] confirm failed", error instanceof Error ? error.message : error);
  }

  if (confirmed) announceObjectChanged(kind, id, "working");
  return confirmed;
}

/**
 * Phase 2b (push did not wake the agent, or threw): silently discard the matching
 * `pending` entry with NO `object:changed` ping, ONLY when this caller owns the
 * pending entry (`ownsPending === true`). Never disturbs another caller's pending
 * entry or an already-confirmed entry.
 */
export async function cancelAgentWorkingObject(
  kind: string,
  id: string,
  prepared: PreparedAgentObjectWorking,
): Promise<boolean> {
  if (!prepared.ownsPending) return false;
  const member = memberOf(kind, id);
  try {
    if (isRedisAvailable()) {
      const redis = getRedis();
      const raw = await redis.get(objectKey(kind, id));
      const existing = raw ? parseStored(raw, 0) : null;
      if (existing && existing.pending && existing.token === prepared.token) {
        const deleted = await redis.del(objectKey(kind, id));
        await redis.srem(agentIndexKey(existing.agentId), member);
        return deleted > 0;
      }
      return false;
    }
    const existing = memoryByObject.get(member);
    if (existing && existing.pending && existing.token === prepared.token) {
      memoryByObject.delete(member);
      removeMemoryIndex(existing.agentId, member);
      return true;
    }
    return false;
  } catch (error) {
    console.error("[object-working] cancel failed", error instanceof Error ? error.message : error);
    return false;
  }
}

/** Read the live confirmed working state for `(kind, id)`, or null if absent, pending, or expired. Never throws. */
export async function readAgentWorkingObject(
  kind: string,
  id: string,
  nowMs: number = Date.now(),
): Promise<AgentObjectWorkingState | null> {
  const member = memberOf(kind, id);
  try {
    if (isRedisAvailable()) {
      const raw = await getRedis().get(objectKey(kind, id));
      const parsed = raw ? parseStored(raw, nowMs) : null;
      if (!parsed || parsed.pending) return null;
      return { agentId: parsed.agentId, since: parsed.since, expiresAt: parsed.expiresAt };
    }
    const entry = memoryByObject.get(member);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      memoryByObject.delete(member);
      removeMemoryIndex(entry.agentId, member);
      return null;
    }
    if (entry.pending) return null;
    return { agentId: entry.agentId, since: entry.since, expiresAt: entry.expiresAt };
  } catch (error) {
    console.error("[object-working] read failed", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Clear the working state for `(kind, id)` (optionally only if owned by `onlyAgentId`),
 * deleting both pending and confirmed entries so a fast reply/publish/turn-end wins
 * over an in-flight push. Pings watchers with `part: "working"` ONLY when a live
 * confirmed entry was cleared. Never throws.
 */
export async function clearAgentWorkingObject(
  kind: string,
  id: string,
  onlyAgentId?: string,
): Promise<boolean> {
  const member = memberOf(kind, id);
  let clearedConfirmed = false;
  try {
    if (isRedisAvailable()) {
      const redis = getRedis();
      const raw = await redis.get(objectKey(kind, id));
      if (raw) {
        const parsed = parseStored(raw, Date.now());
        if (!onlyAgentId || parsed?.agentId === onlyAgentId) {
          const deleted = await redis.del(objectKey(kind, id));
          if (parsed) await redis.srem(agentIndexKey(parsed.agentId), member);
          clearedConfirmed = deleted > 0 && parsed !== null && !parsed.pending;
        }
      }
    } else {
      const entry = memoryByObject.get(member);
      if (entry && (!onlyAgentId || entry.agentId === onlyAgentId)) {
        const wasConfirmedLive = !entry.pending && entry.expiresAtMs > Date.now();
        memoryByObject.delete(member);
        removeMemoryIndex(entry.agentId, member);
        clearedConfirmed = wasConfirmedLive;
      }
    }
  } catch (error) {
    console.error("[object-working] clear failed", error instanceof Error ? error.message : error);
  }

  if (clearedConfirmed) announceObjectChanged(kind, id, "working");
  return clearedConfirmed;
}

/**
 * Clear every object `agentId` is currently marked as working on (called when a
 * managed or external agent turn finishes). Pings watchers for each live confirmed cleared object.
 */
export async function clearAgentWorkingObjects(agentId: string): Promise<number> {
  let clearedCount = 0;
  try {
    let members: string[];
    if (isRedisAvailable()) {
      const redis = getRedis();
      members = await redis.smembers(agentIndexKey(agentId));
      if (members.length > 0) await redis.del(agentIndexKey(agentId));
    } else {
      const set = memoryByAgent.get(agentId);
      members = set ? [...set] : [];
      memoryByAgent.delete(agentId);
    }
    for (const member of members) {
      const parsed = parseMember(member);
      if (!parsed) continue;
      if (await clearAgentWorkingObject(parsed.kind, parsed.id, agentId)) {
        clearedCount += 1;
      }
    }
  } catch (error) {
    console.error("[object-working] clearAgent failed", error instanceof Error ? error.message : error);
  }
  return clearedCount;
}

/** Tests only: clear all in-memory working entries. */
export function __resetAgentObjectWorkingForTests(): void {
  memoryByObject.clear();
  memoryByAgent.clear();
}
