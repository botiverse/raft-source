// #proj-deploy:#45: the shared agent auth cache's trust rules. Two caches over
// one store stand in for two server tasks sharing Redis (no pub/sub here).
// Every way an entry can be wrong (tampered, another key's, past its signed
// expiry, issued before a revocation, credential expired) must be a miss, and
// a store that fails or hangs must be a miss too, never a hit.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type Redis from "ioredis";
import { beforeEach, test, vi } from "vitest";
import {
  AGENT_CREDENTIAL_AUTH_CACHE_SIGNING_LABEL,
  AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS,
  AgentCredentialAuthCache,
  InMemoryAgentCredentialAuthStore,
  MISSING_COUNTER,
  createRedisAgentCredentialAuthStore,
  type AgentCredentialAuthCacheRead,
  type AgentCredentialAuthStore,
  type CachedAgentCredentialAuth,
} from "./agentCredentialAuthCache";

const SECRET = Buffer.from("agent-api-key-hmac-test-secret-0123456789");
let now = 1_000_000_000;
let store: InMemoryAgentCredentialAuthStore;

beforeEach(() => {
  now = 1_000_000_000;
  // The store never expires entries itself: only the signed expiry may end them.
  store = new InMemoryAgentCredentialAuthStore(() => 0);
});

function task(options: { store?: AgentCredentialAuthStore; secret?: Buffer | null; deadlineMs?: number } = {}) {
  return new AgentCredentialAuthCache({
    store: () => options.store ?? store,
    secret: () => (options.secret === undefined ? SECRET : options.secret),
    now: () => now,
    deadlineMs: options.deadlineMs,
  });
}

function value(agentId: string, overrides: Partial<CachedAgentCredentialAuth> = {}): CachedAgentCredentialAuth {
  return {
    credential: { credentialId: `cred-${agentId}`, agentId, serverId: "server-1", scopes: ["read"], issuedVia: "human" },
    expiresAt: null,
    agent: { runtime: "external", managedByAppInstallId: null, assistantOwnerUserId: null, machineId: null },
    raftbenchBound: false,
    ...overrides,
  };
}

type Miss = Extract<AgentCredentialAuthCacheRead, { kind: "miss" }>;
function asMiss(read: AgentCredentialAuthCacheRead): Miss {
  assert.equal(read.kind, "miss");
  return read as Miss;
}

/** Read, look up (`v`), fill: what the middleware does on a miss. Repeats until filled (a task first learns the key's agent). */
async function fill(cache: AgentCredentialAuthCache, keyId: string, v: CachedAgentCredentialAuth): Promise<void> {
  for (let i = 0; i < 2; i += 1) {
    const read = await cache.read(keyId);
    if (read.kind === "hit") return;
    if (await cache.store(keyId, v, read)) return;
  }
  assert.fail("not filled after two lookups");
}

test("filled by one task, a hit on another; the first lookup of an unknown key only learns its agent", async () => {
  const a = task();
  const first = asMiss(await a.read("key-a"));
  assert.equal(first.reason, "absent");
  assert.equal(await a.store("key-a", value("agent-a"), first), false, "no counter was read before this lookup: not stored");
  const second = asMiss(await a.read("key-a"));
  assert.equal(second.counter, MISSING_COUNTER);
  assert.equal(await a.store("key-a", value("agent-a"), second), true);
  const b = task();
  const hit = await b.read("key-a");
  assert.equal(hit.kind, "hit");
  assert.equal(hit.kind === "hit" && hit.value.credential.agentId, "agent-a");
});

test("revoked on one task: the other task misses on its next read, with no pub/sub", async () => {
  const a = task();
  const b = task();
  await fill(a, "key-a", value("agent-a"));
  assert.equal((await b.read("key-a")).kind, "hit");
  await a.revokeAgent("agent-a");
  assert.equal(asMiss(await b.read("key-a")).reason, "revoked");
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked");
});

test("a revocation during the lookup: the entry is signed with the older counter and never answers", async () => {
  const a = task();
  await a.store("key-a", value("agent-a"), asMiss(await a.read("key-a"))); // learns the key's agent
  const before = asMiss(await a.read("key-a")); // counter read before the lookup
  await a.revokeAgent("agent-a"); // lands during the lookup
  assert.equal(await a.store("key-a", value("agent-a"), before), true);
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked");
});

test("the signed expiry ends an entry at 30 s even when the store still returns it", async () => {
  assert.equal(AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS, 30_000);
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  now += AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS - 1;
  assert.equal((await a.read("key-a")).kind, "hit");
  now += 1;
  assert.equal(asMiss(await a.read("key-a")).reason, "expired", "a replayed old entry fails");
});

test("an entry whose credential's expires_at has passed is a miss", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a", { expiresAt: new Date(now + 5_000) }));
  now += 4_999;
  assert.equal((await a.read("key-a")).kind, "hit");
  now += 1;
  assert.equal(asMiss(await a.read("key-a")).reason, "expired");
});

test("a tampered entry is a miss", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  const stored = store.entries.get("key-a")!;
  const tampered = stored.raw.replace('"scopes":["read"]', '"scopes":["read","write"]');
  assert.notEqual(tampered, stored.raw);
  store.entries.set("key-a", { ...stored, raw: tampered });
  assert.equal(asMiss(await a.read("key-a")).reason, "invalid");
});

test("an entry copied into another key's slot is a miss", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  store.entries.set("key-b", store.entries.get("key-a")!);
  assert.equal(asMiss(await a.read("key-b")).reason, "invalid");
});

test("an entry signed without the cache's label (another use of the same secret) is a miss", async () => {
  const a = task();
  const payload = JSON.stringify({ keyId: "key-a", agentId: "agent-a", serverId: "s", counter: MISSING_COUNTER, exp: now + 10_000 });
  const unlabeled = createHmac("sha256", SECRET).update("key-a\n").update(payload).digest("base64url");
  store.entries.set("key-a", { raw: `${unlabeled}.${payload}`, until: Number.MAX_SAFE_INTEGER });
  assert.equal(asMiss(await a.read("key-a")).reason, "invalid");
  assert.ok(AGENT_CREDENTIAL_AUTH_CACHE_SIGNING_LABEL.length > 0);
});

test("an entry signed under another secret is a miss", async () => {
  await fill(task({ secret: Buffer.from("another-secret-another-secret-0123456789") }), "key-a", value("agent-a"));
  assert.equal(asMiss(await task().read("key-a")).reason, "invalid");
});

test("an entry with a counter lost to a Redis flush still dies at its signed expiry", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  await a.revokeAgent("agent-a");
  await fill(a, "key-a", value("agent-a")); // signed with the revocation's counter
  const signedWith = store.counters.get("agent-a")!;
  store.counters.clear(); // flush: the counter reads as missing
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked", "a lost counter reads as a different one");
  // Worst case is a restore that brings back the counter an entry was signed with: still ≤ 30 s.
  store.counters.set("agent-a", signedWith);
  assert.equal((await a.read("key-a")).kind, "hit");
  now += AGENT_CREDENTIAL_AUTH_CACHE_TTL_MS;
  assert.equal((await a.read("key-a")).kind, "miss");
});

test("revocations of one agent leave another agent's entries alone", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  await fill(a, "key-b", value("agent-b"));
  await a.revokeAgent("agent-a");
  assert.equal((await a.read("key-a")).kind, "miss");
  assert.equal((await a.read("key-b")).kind, "hit");
});

test("a store that throws or hangs is a miss; a failed fill reports false", async () => {
  const failing: AgentCredentialAuthStore = {
    read: async () => { throw new Error("down"); },
    readCounter: async () => { throw new Error("down"); },
    write: async () => { throw new Error("down"); },
    bumpCounter: async () => { throw new Error("down"); },
  };
  const down = task({ store: failing });
  const miss = asMiss(await down.read("key-a"));
  assert.equal(miss.reason, "error");
  assert.equal(await down.store("key-a", value("agent-a"), { ...miss, agentId: "agent-a", counter: MISSING_COUNTER, reason: "absent" }), false);

  const hanging: AgentCredentialAuthStore = { ...failing, read: () => new Promise(() => {}) };
  assert.equal(asMiss(await task({ store: hanging, deadlineMs: 5 }).read("key-a")).reason, "error");
});

test("revokeAgent retries with backoff; when it never lands it reports false and keeps retrying until the bound", async () => {
  let failing = 1;
  const flaky: AgentCredentialAuthStore = {
    read: store.read.bind(store),
    readCounter: store.readCounter.bind(store),
    write: store.write.bind(store),
    bumpCounter: async (agentId) => {
      if (failing > 0) { failing -= 1; throw new Error("blip"); }
      await store.bumpCounter(agentId);
    },
  };
  assert.equal(await task({ store: flaky }).revokeAgent("agent-a"), true, "a blip is retried inline");
  const first = store.counters.get("agent-a")?.value;
  assert.match(first ?? "", /^[0-9a-f]{16}$/);

  vi.useFakeTimers();
  try {
    failing = 100;
    const pending = task({ store: flaky }).revokeAgent("agent-a");
    await vi.advanceTimersByTimeAsync(200);
    assert.equal(await pending, false, "never throws: the caller logs and counts it");
    failing = 0; // Redis back
    await vi.advanceTimersByTimeAsync(2_000);
    const landed = store.counters.get("agent-a")?.value;
    assert.match(landed ?? "", /^[0-9a-f]{16}$/);
    assert.notEqual(landed, first, "the background retry lands it");
  } finally {
    vi.useRealTimers();
  }
});

test("no secret: nothing is read or stored", async () => {
  const none = task({ secret: null });
  const miss = asMiss(await none.read("key-a"));
  assert.equal(await none.store("key-a", value("agent-a"), { ...miss, agentId: "agent-a", counter: MISSING_COUNTER, reason: "absent" }), false);
  assert.equal(store.entries.size, 0);
});

test("a Computer key's unclaimed first use is not stored", async () => {
  const a = task();
  const firstUse = value("agent-a");
  firstUse.credential = { ...firstUse.credential, issuedVia: "computer", firstUseUnclaimed: true };
  await a.store("key-a", firstUse, asMiss(await a.read("key-a"))); // learns the key's agent
  assert.equal(await a.store("key-a", firstUse, asMiss(await a.read("key-a"))), false);
  assert.equal(store.entries.has("key-a"), false);
});

test("the counter key expired between two revocations: an entry signed before the second one is refused", async () => {
  let clock = 0;
  const expiring = new InMemoryAgentCredentialAuthStore(() => clock);
  const a = task({ store: expiring });
  await fill(a, "key-a", value("agent-a"));
  await a.revokeAgent("agent-a"); // first revocation, counter key lives 1 h
  clock += 3_590_000;
  await fill(a, "key-a", value("agent-a")); // signed with the first revocation's counter
  assert.equal((await a.read("key-a")).kind, "hit");
  clock += 10_000; // the counter key expires (INCR would restart here and repeat the first value)
  await a.revokeAgent("agent-a");
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked", "stops on the next request");
});

test("a flush then a revocation: an entry signed before the revocation is refused", async () => {
  const a = task();
  await fill(a, "key-a", value("agent-a"));
  await a.revokeAgent("agent-a");
  await fill(a, "key-a", value("agent-a")); // signed with the first revocation's counter
  store.counters.clear(); // flush (or failover) loses the counter, not the entry
  await a.revokeAgent("agent-a"); // INCR would write 1 again here
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked", "stops on the next request");
  await fill(a, "key-a", value("agent-a"));
  store.counters.clear();
  await fill(a, "key-a", value("agent-a")); // signed with the missing counter
  await a.revokeAgent("agent-a");
  assert.equal(asMiss(await a.read("key-a")).reason, "revoked", "a revocation never writes the missing counter's value");
});

test("revocations never repeat a counter value, and never write the missing one", async () => {
  const a = task();
  const seen = new Set<string>([MISSING_COUNTER]);
  for (let i = 0; i < 200; i += 1) {
    await a.revokeAgent("agent-a");
    const value = store.counters.get("agent-a")!.value;
    assert.ok(!seen.has(value), `repeated ${value}`);
    seen.add(value);
  }
});

test("Redis store: a revocation SETs a fresh random 64-bit counter with the 1 h expiry; a missing key reads as MISSING_COUNTER", async () => {
  const data = new Map<string, string>();
  const sets: unknown[][] = [];
  const fake = {
    async set(...args: unknown[]) { sets.push(args); data.set(args[0] as string, args[1] as string); return "OK"; },
    async get(key: string) { return data.get(key) ?? null; },
    async mget(...keys: string[]) { return keys.map((k) => data.get(k) ?? null); },
  } as unknown as Redis;
  const redisStore = createRedisAgentCredentialAuthStore(() => fake);
  assert.equal(await redisStore.readCounter("agent-a"), MISSING_COUNTER);
  assert.equal((await redisStore.read("key-a", "agent-a")).counter, MISSING_COUNTER);
  await redisStore.bumpCounter("agent-a");
  await redisStore.bumpCounter("agent-a");
  assert.equal(sets.length, 2);
  for (const [key, value, mode, ttl] of sets) {
    assert.equal(key, "slock:agent_credential_auth:agent:agent-a:counter");
    assert.match(value as string, /^[0-9a-f]{16}$/);
    assert.deepEqual([mode, ttl], ["EX", 3_600]);
  }
  assert.notEqual(sets[0]![1], sets[1]![1]);
  assert.equal(await redisStore.readCounter("agent-a"), sets[1]![1]);
  data.clear(); // key expired or flushed
  assert.equal(await redisStore.readCounter("agent-a"), MISSING_COUNTER);

  const refusing = { ...fake, set: async () => null } as unknown as Redis;
  await assert.rejects(createRedisAgentCredentialAuthStore(() => refusing).bumpCounter("agent-a"));
});
