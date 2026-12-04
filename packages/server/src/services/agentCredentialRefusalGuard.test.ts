// #proj-o11y:#48 refusal guard: a revoked or unknown key is answered from the
// cache for a while, blocked with Retry-After after `limit` refusals, and looked
// up again once the block ends. The Redis adapter makes one pipelined read and
// one EVAL with the documented arguments.
import assert from "node:assert/strict";
import type Redis from "ioredis";
import {
  createRedisAgentCredentialRefusalStore,
  DEFAULT_AGENT_CREDENTIAL_REFUSAL_LIMITS,
  InMemoryAgentCredentialRefusalStore,
  readAgentCredentialRefusalGuard,
  readAgentCredentialRefusalLimits,
  recordAgentCredentialRefusal,
  RECORD_AGENT_CREDENTIAL_REFUSAL_LUA,
  setAgentCredentialRefusalGuardForTests,
  type AgentCredentialRefusalStore,
} from "./agentCredentialRefusalGuard";

const LIMITS = DEFAULT_AGENT_CREDENTIAL_REFUSAL_LIMITS;

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (seconds: number) => { now += seconds * 1000; } };
}

afterEach(() => setAgentCredentialRefusalGuardForTests(null));

test("the defaults are AndyLok's: 20 refusals in 10 minutes block for 10 minutes; a verdict is cached for 60 s", () => {
  assert.deepEqual(LIMITS, { limit: 20, windowSeconds: 600, blockSeconds: 600, verdictCacheSeconds: 60 });
  assert.deepEqual(readAgentCredentialRefusalLimits({}), LIMITS);
  assert.deepEqual(
    readAgentCredentialRefusalLimits({ AGENT_CREDENTIAL_REFUSAL_LIMIT: "5", AGENT_CREDENTIAL_REFUSAL_BLOCK_SECONDS: "abc", AGENT_CREDENTIAL_REFUSAL_WINDOW_SECONDS: "0" }),
    { ...LIMITS, limit: 5 },
    "an unusable value keeps its default",
  );
});

test("the 20th refusal blocks the key: Retry-After counts down from 600, then the key is looked up again", async () => {
  const time = clock();
  const store = new InMemoryAgentCredentialRefusalStore(time.now);
  for (let i = 1; i < LIMITS.limit; i += 1) {
    await store.record("k", "revoked", LIMITS);
    assert.equal((await store.read("k")).kind, "cached", `refusal ${i} only caches the verdict`);
  }
  await store.record("k", "revoked", LIMITS);
  assert.deepEqual(await store.read("k"), { kind: "blocked", retryAfterSeconds: 600 });
  time.advance(599);
  assert.deepEqual(await store.read("k"), { kind: "blocked", retryAfterSeconds: 1 });
  time.advance(1);
  assert.deepEqual(await store.read("k"), { kind: "none" }, "after the block (and the 60 s verdict) the database answers again");
  await store.record("k", "revoked", LIMITS);
  assert.deepEqual(await store.read("k"), { kind: "cached", verdict: "revoked" }, "the count started over: one refusal does not block again");
});

test("a verdict is cached for 60 s; refusals spread wider than the window never block", async () => {
  const time = clock();
  const store = new InMemoryAgentCredentialRefusalStore(time.now);
  await store.record("k", "unknown", LIMITS);
  time.advance(59);
  assert.deepEqual(await store.read("k"), { kind: "cached", verdict: "unknown" });
  time.advance(1);
  assert.deepEqual(await store.read("k"), { kind: "none" });

  // One refusal a minute: 10 in each 10-minute window, never 20.
  for (let i = 0; i < 60; i += 1) {
    await store.record("slow", "unknown", LIMITS);
    time.advance(60);
  }
  assert.notEqual((await store.read("slow")).kind, "blocked");
});

test("keys are counted apart", async () => {
  const store = new InMemoryAgentCredentialRefusalStore(clock().now);
  for (let i = 0; i < LIMITS.limit; i += 1) await store.record("a", "unknown", LIMITS);
  assert.equal((await store.read("a")).kind, "blocked");
  assert.deepEqual(await store.read("b"), { kind: "none" });
});

test("fails open: a store that throws reads as nothing known and recording never throws", async () => {
  const broken: AgentCredentialRefusalStore = {
    read: async () => { throw new Error("redis down"); },
    record: async () => { throw new Error("redis down"); },
  };
  setAgentCredentialRefusalGuardForTests(broken);
  assert.deepEqual(await readAgentCredentialRefusalGuard("k"), { kind: "none" });
  await recordAgentCredentialRefusal("k", "revoked");
});

test("a guard read slower than 50 ms fails open as nothing known; a slow record does not hold the request", async () => {
  const never = new Promise<never>(() => {});
  setAgentCredentialRefusalGuardForTests({ read: () => never, record: () => never });
  const started = Date.now();
  assert.deepEqual(await readAgentCredentialRefusalGuard("k"), { kind: "none" });
  await recordAgentCredentialRefusal("k", "unknown");
  assert.ok(Date.now() - started < 400, "both gave up at their 50 ms deadline");
});

test("Redis adapter: one pipelined read of the block TTL and the verdict; one EVAL to record", async () => {
  const calls: unknown[][] = [];
  let replies: [Error | null, unknown][] = [[null, -2], [null, "revoked"]];
  const fake = {
    pipeline() {
      const ops: string[] = [];
      const chain = {
        ttl(key: string) { ops.push(`ttl ${key}`); return chain; },
        get(key: string) { ops.push(`get ${key}`); return chain; },
        async exec() { calls.push(["pipeline", ...ops]); return replies; },
      };
      return chain;
    },
    async eval(...args: unknown[]) { calls.push(["eval", ...args]); return 1; },
  } as unknown as Redis;
  const store = createRedisAgentCredentialRefusalStore(() => fake);

  assert.deepEqual(await store.read("abc"), { kind: "cached", verdict: "revoked" });
  replies = [[null, 42], [null, "revoked"]];
  assert.deepEqual(await store.read("abc"), { kind: "blocked", retryAfterSeconds: 42 });
  replies = [[new Error("timeout"), null], [null, null]];
  assert.deepEqual(await store.read("abc"), { kind: "none" });
  await store.record("abc", "unknown", LIMITS);

  assert.deepEqual(calls[0], ["pipeline", "ttl slock:agent_credential_refusal:abc:block", "get slock:agent_credential_refusal:abc:verdict"]);
  assert.deepEqual(calls.at(-1), [
    "eval",
    RECORD_AGENT_CREDENTIAL_REFUSAL_LUA,
    3,
    "slock:agent_credential_refusal:abc:count",
    "slock:agent_credential_refusal:abc:verdict",
    "slock:agent_credential_refusal:abc:block",
    "600",
    "unknown",
    "60",
    "20",
    "600",
  ]);
  assert.deepEqual(await createRedisAgentCredentialRefusalStore(() => null).read("abc"), { kind: "none" }, "no client: nothing known");
});
