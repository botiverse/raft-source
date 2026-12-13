/**
 * #proj-deploy:#45 (incident R6): a short cache, shared by every server task
 * through Redis, of what the agent-api middleware reads to accept an
 * `sk_agent_*` key, so an agent's burst of calls does not pay its ~5 auth
 * queries on every request (credential row, agent row twice, server row,
 * RaftBench binding, plus the App Bot binding for an App's key). See
 * `authenticateAgentCredential` in middleware/auth.ts.
 *
 * Redis can now grant, not only deny, so an entry is trusted only when:
 *  - its signature verifies: HMAC-SHA256 under the agent-key HMAC secret
 *    (AGENT_API_KEY_HMAC_SECRET), with its own label (SIGNING_LABEL) in front
 *    of the signed bytes. Signed: the presented key's HMAC it was issued for,
 *    the agent and server ids, the agent's revocation counter at issue time,
 *    an absolute expiry and everything the middleware reads from it;
 *  - it was issued for this key (a copy in another key's slot fails);
 *  - its signed expiry (issue + AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS) has not
 *    passed, checked here, not only by the Redis TTL (a replayed old entry
 *    fails);
 *  - the credential's own `expires_at` has not passed;
 *  - the agent's revocation counter in Redis still equals the signed one.
 * Anything else is a miss: the database is read as if there were no cache.
 *
 * Revocation bound. `broadcastAgentCredentialRevocation(agentId)`
 * (replicaRouter.ts), which most revoke / delete writers call after commit
 * (not all: e.g. server soft-delete, App Bot disable/uninstall, RaftBench
 * reassignment; listed in the PR for #proj-deploy:#45), sets the agent's
 * counter to a fresh random 64-bit value: from the next request on every
 * task, each entry of that agent fails. A fresh value, not INCR: once the
 * counter key has expired or Redis was flushed, INCR would start over and
 * could repeat a value an entry was already signed with. A missing key reads
 * as MISSING_COUNTER, which no revocation ever writes. Without that write (a writer that doesn't
 * broadcast, a server soft-delete, a counter lost to a Redis flush or
 * failover) an entry still dies at its signed expiry: at most
 * AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS (30 s) after the read that filled it,
 * so at most 30 s after the change committed. The counter is read before the
 * database lookup that fills an entry, so a revocation that lands during the
 * lookup leaves the entry signed with the older counter: it never answers.
 * (A request that reads the cache between a revocation's commit and its
 * counter write is accepted, like one already past the database checks.)
 *
 * Never in Redis: the raw key (keys and values carry its HMAC), a refusal
 * (the refusal guard owns those, agentCredentialRefusalGuard.ts), a Computer
 * key's unclaimed first use.
 *
 * Fails toward the database: Redis slower than the guard's 50 ms deadline,
 * erroring, or a store write failing are all misses. Without Redis configured
 * (tests, local dev) a process-local store stands in. Without the HMAC
 * secret nothing is cached. Kill switch: the global flag
 * AGENT_AUTH_CACHE_FEATURE_FLAG_KEY; off (or failing to read) reads and
 * fills nothing.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type Redis from "ioredis";
import { getBoundedRedis, isRedisAvailable } from "../redis";
import type { AgentCredentialIssuedVia } from "../db/schema";
import type { AgentCredentialLookupResult } from "./agentCredentialService";

export const AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS = 30_000;
/** Distinct MAC context: no other value signed with the agent-key HMAC secret starts with this. */
export const AGENT_CREDENTIAL_AUTH_CACHE_SIGNING_LABEL = "raft.agent-credential-auth-cache.v1";
/** Each agent request waits on this read: past it, a miss (same deadline as the refusal guard). */
export const AGENT_CREDENTIAL_AUTH_CACHE_DEADLINE_MS = 50;
/** A counter outlives every entry signed against it (they last 30 s). */
const COUNTER_TTL_SECONDS = 3_600;
/** keyId → agentId is fixed for a key's life; past this many the map starts over. */
const MAX_AGENT_HINTS = 50_000;
const BOUNDED_REDIS_TIMEOUT_MS = 250;
/** What a missing counter key reads as: never a value `newCounterValue` returns (16 hex digits). */
export const MISSING_COUNTER = "0";
/** A revocation's counter value: random, so it never repeats one already signed, even after the key expired or a flush. */
const newCounterValue = () => randomBytes(8).toString("hex");
/** Inline retries of a counter write (ms before each); the bounded client has no offline queue. */
const COUNTER_BUMP_BACKOFF_MS = [0, 50, 150] as const;
/** Then it keeps retrying in the background this often, until the bound has passed anyway. */
const COUNTER_BUMP_BACKGROUND_RETRY_MS = 2_000;

/** Everything the middleware read from the database to accept the key. */
export interface CachedAgentCredentialAuth {
  credential: AgentCredentialLookupResult;
  /** Re-checked on every hit: an expired key is looked up again. */
  expiresAt: Date | null;
  agent: {
    runtime: string;
    managedByAppInstallId: string | null;
    assistantOwnerUserId: string | null;
    machineId: string | null;
  };
  raftbenchBound: boolean;
}

/** The signed payload (JSON). */
interface SignedEntry {
  keyId: string;
  agentId: string;
  serverId: string;
  counter: string;
  /** Absolute ms: the entry answers while now < exp. */
  exp: number;
  credentialId: string;
  scopes: readonly string[];
  issuedVia: AgentCredentialIssuedVia | null;
  credentialExpiresAt: number | null;
  runtime: string;
  managedByAppInstallId: string | null;
  assistantOwnerUserId: string | null;
  machineId: string | null;
  raftbenchBound: boolean;
}

/** Shared storage: Redis in production, a Map elsewhere. Every method may throw. */
export interface AgentCredentialAuthStore {
  /** The raw entry of a key and, when `agentId` is given, that agent's counter (absent = MISSING_COUNTER; unreadable = null). */
  read(keyId: string, agentId: string | null): Promise<{ raw: string | null; counter: string | null }>;
  readCounter(agentId: string): Promise<string | null>;
  write(keyId: string, raw: string, ttlMs: number): Promise<void>;
  /** Set the agent's counter to a fresh value no entry was signed with. */
  bumpCounter(agentId: string): Promise<void>;
}

const entryKey = (keyId: string) => `slock:agent_credential_auth:${keyId}`;
const counterKey = (agentId: string) => `slock:agent_credential_auth:agent:${agentId}:counter`;

export function createRedisAgentCredentialAuthStore(redis: () => Redis | null): AgentCredentialAuthStore {
  const client = () => {
    const c = redis();
    if (!c) throw new Error("redis unavailable");
    return c;
  };
  const counterOf = (value: unknown) => (value == null ? MISSING_COUNTER : typeof value === "string" && value !== "" ? value : null);
  return {
    async read(keyId, agentId) {
      const replies = agentId
        ? await client().mget(entryKey(keyId), counterKey(agentId))
        : await client().mget(entryKey(keyId));
      return { raw: replies[0] ?? null, counter: agentId ? counterOf(replies[1]) : null };
    },
    async readCounter(agentId) {
      return counterOf(await client().get(counterKey(agentId)));
    },
    async write(keyId, raw, ttlMs) {
      await client().set(entryKey(keyId), raw, "PX", ttlMs);
    },
    async bumpCounter(agentId) {
      const reply = await client().set(counterKey(agentId), newCounterValue(), "EX", COUNTER_TTL_SECONDS);
      if (reply !== "OK") throw new Error("counter write failed");
    },
  };
}

/** Process-local store, for tests and a server without Redis configured. */
export class InMemoryAgentCredentialAuthStore implements AgentCredentialAuthStore {
  readonly entries = new Map<string, { raw: string; until: number }>();
  /** Like Redis: a counter key expires COUNTER_TTL_SECONDS after its last write. */
  readonly counters = new Map<string, { value: string; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  async read(keyId: string, agentId: string | null) {
    const entry = this.entries.get(keyId);
    const raw = entry && entry.until > this.now() ? entry.raw : null;
    return { raw, counter: agentId ? await this.readCounter(agentId) : null };
  }
  async readCounter(agentId: string) {
    const counter = this.counters.get(agentId);
    return counter && counter.until > this.now() ? counter.value : MISSING_COUNTER;
  }
  async write(keyId: string, raw: string, ttlMs: number) {
    this.entries.set(keyId, { raw, until: this.now() + ttlMs });
    if (this.entries.size > 10_000) this.entries.delete(this.entries.keys().next().value!);
  }
  async bumpCounter(agentId: string) {
    this.counters.set(agentId, { value: newCounterValue(), until: this.now() + COUNTER_TTL_SECONDS * 1000 });
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function withDeadline<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("deadline")), ms); });
  operation.catch(() => {});
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

export type AgentCredentialAuthCacheRead =
  | { kind: "hit"; value: CachedAgentCredentialAuth }
  /** `counter`: the agent's counter read before the lookup, for `store`; null when unknown. */
  | { kind: "miss"; agentId: string | null; counter: string | null; reason: "absent" | "invalid" | "revoked" | "expired" | "error" };

export interface AgentCredentialAuthCacheOptions {
  store: () => AgentCredentialAuthStore;
  secret: () => Buffer | null;
  now?: () => number;
  ttlMs?: number;
  deadlineMs?: number;
}

/**
 * One server task's view of the shared cache. Its only local state is the
 * keyId → agentId hint (which counter to read with the entry); a wrong hint
 * can only cause a miss, never a hit (the agent id is signed).
 */
export class AgentCredentialAuthCache {
  private readonly agentHints = new Map<string, string>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly deadlineMs: number;

  constructor(private readonly options: AgentCredentialAuthCacheOptions) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS;
    this.deadlineMs = options.deadlineMs ?? AGENT_CREDENTIAL_AUTH_CACHE_DEADLINE_MS;
  }

  async read(keyId: string): Promise<AgentCredentialAuthCacheRead> {
    const secret = this.options.secret();
    if (!secret) return { kind: "miss", agentId: null, counter: null, reason: "error" };
    const hint = this.agentHints.get(keyId) ?? null;
    try {
      return await withDeadline(this.readWithin(keyId, hint, secret), this.deadlineMs);
    } catch {
      return { kind: "miss", agentId: null, counter: null, reason: "error" };
    }
  }

  private async readWithin(keyId: string, hint: string | null, secret: Buffer): Promise<AgentCredentialAuthCacheRead> {
    const store = this.options.store();
    const { raw, counter: hintedCounter } = await store.read(keyId, hint);
    const entry = raw ? verify(raw, keyId, secret) : null;
    const agentId = entry?.agentId ?? hint;
    // The counter of the agent this key belongs to, read now (before any lookup).
    let counter: string | null = null;
    if (agentId) counter = agentId === hint ? hintedCounter : await store.readCounter(agentId);
    if (!raw) return { kind: "miss", agentId, counter, reason: "absent" };
    if (!entry) return { kind: "miss", agentId, counter, reason: "invalid" };
    this.rememberHint(keyId, entry.agentId);
    const at = this.now();
    if (entry.exp <= at || entry.exp > at + this.ttlMs) return { kind: "miss", agentId, counter, reason: "expired" };
    if (entry.credentialExpiresAt !== null && entry.credentialExpiresAt <= at) return { kind: "miss", agentId, counter, reason: "expired" };
    if (counter === null || entry.counter !== counter) return { kind: "miss", agentId, counter, reason: "revoked" };
    return {
      kind: "hit",
      value: {
        credential: {
          credentialId: entry.credentialId,
          agentId: entry.agentId,
          serverId: entry.serverId,
          scopes: entry.scopes,
          issuedVia: entry.issuedVia,
        },
        expiresAt: entry.credentialExpiresAt === null ? null : new Date(entry.credentialExpiresAt),
        agent: {
          runtime: entry.runtime,
          managedByAppInstallId: entry.managedByAppInstallId,
          assistantOwnerUserId: entry.assistantOwnerUserId,
          machineId: entry.machineId,
        },
        raftbenchBound: entry.raftbenchBound,
      },
    };
  }

  /**
   * Fill after a database lookup accepted the key. Stored only when the
   * counter read before that lookup was this agent's (else the next request,
   * now knowing the agent, fills it). Best effort.
   */
  async store(keyId: string, value: CachedAgentCredentialAuth, miss: Extract<AgentCredentialAuthCacheRead, { kind: "miss" }>): Promise<boolean> {
    const agentId = value.credential.agentId;
    this.rememberHint(keyId, agentId);
    if (value.credential.firstUseUnclaimed) return false;
    if (miss.reason === "error" || miss.agentId !== agentId || miss.counter === null) return false;
    const secret = this.options.secret();
    if (!secret) return false;
    const entry: SignedEntry = {
      keyId,
      agentId,
      serverId: value.credential.serverId,
      counter: miss.counter,
      exp: this.now() + this.ttlMs,
      credentialId: value.credential.credentialId,
      scopes: value.credential.scopes,
      issuedVia: value.credential.issuedVia,
      credentialExpiresAt: value.expiresAt ? value.expiresAt.getTime() : null,
      runtime: value.agent.runtime,
      managedByAppInstallId: value.agent.managedByAppInstallId,
      assistantOwnerUserId: value.agent.assistantOwnerUserId,
      machineId: value.agent.machineId,
      raftbenchBound: value.raftbenchBound,
    };
    try {
      await withDeadline(this.options.store().write(keyId, sign(entry, secret), this.ttlMs), this.deadlineMs);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Invalidate every entry of `agentId` on every task: set its counter to a fresh value.
   * Retried with backoff; true once it lands. When it doesn't, the caller
   * reports it (it never throws: revocation callers run cleanup after it) and
   * it keeps retrying in the background until AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS
   * has passed, after which every entry signed before the revocation has
   * expired anyway.
   */
  async revokeAgent(agentId: string): Promise<boolean> {
    for (const delay of COUNTER_BUMP_BACKOFF_MS) {
      if (delay > 0) await sleep(delay);
      if (await this.tryBump(agentId)) return true;
    }
    const giveUpAt = this.now() + this.ttlMs;
    const retry = () => {
      const timer = setTimeout(() => {
        void this.tryBump(agentId).then((done) => {
          if (!done && this.now() < giveUpAt) retry();
        });
      }, COUNTER_BUMP_BACKGROUND_RETRY_MS);
      timer.unref?.();
    };
    retry();
    return false;
  }

  private async tryBump(agentId: string): Promise<boolean> {
    try {
      await this.options.store().bumpCounter(agentId);
      return true;
    } catch {
      return false;
    }
  }

  private rememberHint(keyId: string, agentId: string): void {
    if (this.agentHints.get(keyId) === agentId) return;
    if (this.agentHints.size >= MAX_AGENT_HINTS) this.agentHints.clear();
    this.agentHints.set(keyId, agentId);
  }
}

function mac(secret: Buffer, keyId: string, payload: string): Buffer {
  return createHmac("sha256", secret)
    .update(AGENT_CREDENTIAL_AUTH_CACHE_SIGNING_LABEL).update("\n")
    .update(keyId).update("\n")
    .update(payload)
    .digest();
}

function sign(entry: SignedEntry, secret: Buffer): string {
  const payload = JSON.stringify(entry);
  return `${mac(secret, entry.keyId, payload).toString("base64url")}.${payload}`;
}

/** The entry when its signature verifies for `keyId` and it names `keyId`; else null. */
function verify(raw: string, keyId: string, secret: Buffer): SignedEntry | null {
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const presented = Buffer.from(raw.slice(0, dot), "base64url");
  const payload = raw.slice(dot + 1);
  const expected = mac(secret, keyId, payload);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  try {
    const entry = JSON.parse(payload) as SignedEntry;
    return entry.keyId === keyId ? entry : null;
  } catch {
    return null;
  }
}

// --- process-wide instance -------------------------------------------------

const localStore = new InMemoryAgentCredentialAuthStore();
const redisStore = createRedisAgentCredentialAuthStore(() => getBoundedRedis(BOUNDED_REDIS_TIMEOUT_MS));
let secretSource: () => Buffer | null = () => null;
let instance: AgentCredentialAuthCache | null = null;
let override: AgentCredentialAuthCache | null = null;

/** Wired by agentCredentialService (it owns the secret) to avoid an import cycle. */
export function setAgentCredentialAuthCacheSecretSource(source: () => Buffer | null): void {
  secretSource = source;
}

export function agentCredentialAuthCache(): AgentCredentialAuthCache {
  if (override) return override;
  instance ??= new AgentCredentialAuthCache({
    store: () => (isRedisAvailable() ? redisStore : localStore),
    secret: () => secretSource(),
  });
  return instance;
}

/**
 * The kill switch: global flag AGENT_AUTH_CACHE_FEATURE_FLAG_KEY, read by
 * evaluateGlobalFeatureFlag (the row's kill switch, enabled and
 * default_enabled; not evaluateFeatureFlag, which answers any existing row off
 * without a server or user id) through the 30 s flag read cache
 * (featureFlagReadCache.ts, forgotten at once on a flag change). Off, missing
 * (production's default) or failing to read: no cache. Loaded lazily:
 * featureFlagService pulls in the database.
 */
export async function isAgentCredentialAuthCacheEnabled(): Promise<boolean> {
  if (enabledOverride !== null) return enabledOverride;
  try {
    const [{ AGENT_AUTH_CACHE_FEATURE_FLAG_KEY, evaluateGlobalFeatureFlag }, { cachedGlobalFlagEvaluation }] = await Promise.all([
      import("./featureFlagService"),
      import("./featureFlagReadCache"),
    ]);
    const answer = await cachedGlobalFlagEvaluation(AGENT_AUTH_CACHE_FEATURE_FLAG_KEY, async () => {
      const evaluation = await evaluateGlobalFeatureFlag(AGENT_AUTH_CACHE_FEATURE_FLAG_KEY);
      return { enabled: evaluation.enabled, variant: evaluation.variant ?? null };
    });
    return answer.enabled;
  } catch {
    return false;
  }
}

/** Off under NODE_ENV=test (tests revoke by writing rows directly); its own tests turn it on. */
const defaultEnabledOverride = (): boolean | null => (process.env.NODE_ENV === "test" ? false : null);
let enabledOverride: boolean | null = defaultEnabledOverride();
/** Tests only: force the kill switch; null restores the default. */
export function __setAgentCredentialAuthCacheEnabledForTests(enabled: boolean | null): void {
  enabledOverride = enabled ?? defaultEnabledOverride();
}

/** Tests only: a cache over a given store (e.g. two "tasks" sharing one); null restores the default. */
export function __setAgentCredentialAuthCacheForTests(cache: AgentCredentialAuthCache | null): void {
  override = cache;
}

/** Tests only: a cache like the process-wide one (same secret), over `options.store` and `options.now`. */
export function __newAgentCredentialAuthCacheForTests(options: Partial<AgentCredentialAuthCacheOptions>): AgentCredentialAuthCache {
  return new AgentCredentialAuthCache({ store: () => localStore, secret: () => secretSource(), ...options });
}

/** Tests only: sign an entry as a task would (to tamper with it). */
export const __signAgentCredentialAuthEntryForTests = sign;
