/**
 * #proj-o11y:#48 — stops the database answering the same dead `sk_agent_*`
 * key over and over. On 11-20, 266k 401s came from 540 revoked or unknown keys,
 * 98% of them from loops that never stop (mostly old CLIs that send no
 * version, so a client fix cannot reach them).
 *
 * Per key, identified by its HMAC under the credential table's own secret
 * (`computeAgentApiKeyHmac`; never the prefix, which 7 random characters
 * would let a wrong key share with a live one):
 *  - a revoked or unknown verdict is cached for `verdictCacheSeconds`, and a
 *    request inside it gets the same 401 without a database read;
 *  - `limit` such refusals within `windowSeconds` (counted from the first)
 *    block the key for `blockSeconds`: 429 with Retry-After, no database read.
 *    After the block the next request is looked up again.
 * An expired key is never counted or cached: its holder renews and retries.
 *
 * Fails open: without the HMAC secret, or when Redis takes longer than 50 ms,
 * errors or is absent in production, requests go to the database as before. Without Redis
 * configured at all (tests, local dev) a process-local store stands in.
 *
 * Defaults are AndyLok's from the 11-20 data (#proj-o11y:#47 f2e6b4c8):
 * a client that tries a revoked key 1-3 times an hour never reaches 20.
 */
import type Redis from "ioredis";
import { getBoundedRedis, isRedisAvailable } from "../redis";

export type AgentCredentialRefusal = "revoked" | "unknown";

export interface AgentCredentialRefusalLimits {
  limit: number;
  windowSeconds: number;
  blockSeconds: number;
  verdictCacheSeconds: number;
}

export const DEFAULT_AGENT_CREDENTIAL_REFUSAL_LIMITS: AgentCredentialRefusalLimits = {
  limit: 20,
  windowSeconds: 600,
  blockSeconds: 600,
  verdictCacheSeconds: 60,
};

/**
 * `AGENT_CREDENTIAL_REFUSAL_LIMIT`, `_WINDOW_SECONDS`, `_BLOCK_SECONDS`,
 * `_VERDICT_CACHE_SECONDS`; an unset, non-numeric or out-of-range value keeps
 * its default.
 */
export function readAgentCredentialRefusalLimits(env: NodeJS.ProcessEnv = process.env): AgentCredentialRefusalLimits {
  const d = DEFAULT_AGENT_CREDENTIAL_REFUSAL_LIMITS;
  return {
    limit: boundedInt(env.AGENT_CREDENTIAL_REFUSAL_LIMIT, d.limit, 1, 10_000),
    windowSeconds: boundedInt(env.AGENT_CREDENTIAL_REFUSAL_WINDOW_SECONDS, d.windowSeconds, 1, 86_400),
    blockSeconds: boundedInt(env.AGENT_CREDENTIAL_REFUSAL_BLOCK_SECONDS, d.blockSeconds, 1, 86_400),
    verdictCacheSeconds: boundedInt(env.AGENT_CREDENTIAL_REFUSAL_VERDICT_CACHE_SECONDS, d.verdictCacheSeconds, 1, 3_600),
  };
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  return value >= min && value <= max ? value : fallback;
}

/** What is known about a key before it is looked up. */
export type AgentCredentialRefusalGuardState =
  | { kind: "blocked"; retryAfterSeconds: number }
  | { kind: "cached"; verdict: AgentCredentialRefusal }
  | { kind: "none" };

export interface AgentCredentialRefusalStore {
  read(keyId: string): Promise<AgentCredentialRefusalGuardState>;
  /** Count one refusal and cache its verdict; blocks the key on the `limit`th. */
  record(keyId: string, verdict: AgentCredentialRefusal, limits: AgentCredentialRefusalLimits): Promise<void>;
}

/** Process-local store, for tests and for a server without Redis configured. */
export class InMemoryAgentCredentialRefusalStore implements AgentCredentialRefusalStore {
  private readonly entries = new Map<string, { count: number; windowEndsAt: number; verdict: AgentCredentialRefusal | null; verdictEndsAt: number; blockedUntil: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async read(keyId: string): Promise<AgentCredentialRefusalGuardState> {
    const entry = this.entries.get(keyId);
    if (!entry) return { kind: "none" };
    const now = this.now();
    if (entry.blockedUntil > now) return { kind: "blocked", retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000) };
    if (entry.verdict && entry.verdictEndsAt > now) return { kind: "cached", verdict: entry.verdict };
    return { kind: "none" };
  }

  async record(keyId: string, verdict: AgentCredentialRefusal, limits: AgentCredentialRefusalLimits): Promise<void> {
    const now = this.now();
    const entry = this.entries.get(keyId) ?? { count: 0, windowEndsAt: 0, verdict: null, verdictEndsAt: 0, blockedUntil: 0 };
    if (entry.windowEndsAt <= now) {
      entry.count = 0;
      entry.windowEndsAt = now + limits.windowSeconds * 1000;
    }
    entry.count += 1;
    entry.verdict = verdict;
    entry.verdictEndsAt = now + limits.verdictCacheSeconds * 1000;
    if (entry.count >= limits.limit) {
      entry.blockedUntil = now + limits.blockSeconds * 1000;
      entry.count = 0;
      entry.windowEndsAt = 0;
    }
    this.entries.set(keyId, entry);
  }
}

/**
 * The bounded Redis client is one per process and keeps the command timeout
 * of whoever created it first, so this passes the same 250 ms as its other
 * callers and enforces its own, shorter deadline below.
 */
const BOUNDED_REDIS_TIMEOUT_MS = 250;
/** Every agent request reads the guard first: past this it fails open. */
export const AGENT_CREDENTIAL_REFUSAL_GUARD_DEADLINE_MS = 50;

/** `fallback` once `ms` pass; the operation may still finish in the background. */
function withDeadline<T>(operation: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  operation.catch(() => {});
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

const keyOf = (keyId: string, part: "count" | "verdict" | "block") => `slock:agent_credential_refusal:${keyId}:${part}`;

/**
 * KEYS = count, verdict, block. ARGV = window seconds, verdict, verdict TTL,
 * limit, block seconds. The window starts at the first refusal; the `limit`th
 * sets the block and starts the count over.
 */
export const RECORD_AGENT_CREDENTIAL_REFUSAL_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
if c >= tonumber(ARGV[4]) then
  redis.call('SET', KEYS[3], '1', 'EX', ARGV[5])
  redis.call('DEL', KEYS[1])
end
return c
`;

export function createRedisAgentCredentialRefusalStore(redis: () => Redis | null): AgentCredentialRefusalStore {
  return {
    async read(keyId) {
      const client = redis();
      if (!client) return { kind: "none" };
      // One round trip; every agent request pays it, so it stays two reads.
      const replies = await client.pipeline().ttl(keyOf(keyId, "block")).get(keyOf(keyId, "verdict")).exec();
      if (!replies || replies.some(([error]) => error)) return { kind: "none" };
      const blockTtl = Number(replies[0]?.[1]);
      const verdict = replies[1]?.[1];
      if (blockTtl > 0) return { kind: "blocked", retryAfterSeconds: blockTtl };
      if (verdict === "revoked" || verdict === "unknown") return { kind: "cached", verdict };
      return { kind: "none" };
    },
    async record(keyId, verdict, limits) {
      const client = redis();
      if (!client) return;
      await client.eval(
        RECORD_AGENT_CREDENTIAL_REFUSAL_LUA,
        3,
        keyOf(keyId, "count"),
        keyOf(keyId, "verdict"),
        keyOf(keyId, "block"),
        String(limits.windowSeconds),
        verdict,
        String(limits.verdictCacheSeconds),
        String(limits.limit),
        String(limits.blockSeconds),
      );
    },
  };
}

const localStore = new InMemoryAgentCredentialRefusalStore();
const redisStore = createRedisAgentCredentialRefusalStore(() => getBoundedRedis(BOUNDED_REDIS_TIMEOUT_MS));
let storeOverride: AgentCredentialRefusalStore | null = null;
let limitsOverride: AgentCredentialRefusalLimits | null = null;

function activeStore(): AgentCredentialRefusalStore {
  return storeOverride ?? (isRedisAvailable() ? redisStore : localStore);
}

function activeLimits(): AgentCredentialRefusalLimits {
  return limitsOverride ?? readAgentCredentialRefusalLimits();
}

/** Tests only: replace the store and limits; `null` restores the defaults. */
export function setAgentCredentialRefusalGuardForTests(store: AgentCredentialRefusalStore | null, limits: AgentCredentialRefusalLimits | null = null): void {
  storeOverride = store;
  limitsOverride = limits;
}

/** What is known about this key; `none` whenever the store can't say. */
export async function readAgentCredentialRefusalGuard(keyId: string): Promise<AgentCredentialRefusalGuardState> {
  try {
    return await withDeadline(activeStore().read(keyId), AGENT_CREDENTIAL_REFUSAL_GUARD_DEADLINE_MS, { kind: "none" } as AgentCredentialRefusalGuardState);
  } catch {
    return { kind: "none" };
  }
}

/** Count a revoked or unknown refusal; best effort, never fails the request. */
export async function recordAgentCredentialRefusal(keyId: string, verdict: AgentCredentialRefusal): Promise<void> {
  try {
    await withDeadline(activeStore().record(keyId, verdict, activeLimits()), AGENT_CREDENTIAL_REFUSAL_GUARD_DEADLINE_MS, undefined);
  } catch {
    // Fail open: the next request is looked up in the database as before.
  }
}
