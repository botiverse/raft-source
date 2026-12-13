// Real-Redis teeth for the voiceLive LiveStore adapter (store.ts).
// Executes every Redis command and Lua script (claimOnce, putContext/takeContext,
// weighted acquire/touch/release/count/sum with release tombstones, addSeconds
// idempotency + PG rollback, noteEnded/claimSupersede, connecting client wait,
// and disconnected fail-closed anti-replay) against a real Redis server.
// Local / CI runs set VOICE_LIVE_REAL_REDIS_URL (and VOICE_LIVE_REAL_REDIS_REQUIRED=1).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runStoreConformance, type LiveStore, type QuotaKey } from "@holtjs/live/server/core";
import Redis from "ioredis";
import { dbTest as test } from "../../test/integration/dbTest";
import { getDb } from "../../db/index";
import { servers, users } from "../../db/schema";
import {
  createRedisVoiceLiveStore,
  VOICE_LIVE_SUPERSEDE_WINDOW_MS,
  type VoiceLiveQuotaKey,
} from "./store";

const REAL_REDIS_URL = process.env.VOICE_LIVE_REAL_REDIS_URL;
const REAL_REDIS_REQUIRED = process.env.VOICE_LIVE_REAL_REDIS_REQUIRED === "1";

function skipUnlessRealRedis(): boolean {
  if (REAL_REDIS_URL) return false;
  if (REAL_REDIS_REQUIRED) {
    throw new Error("VOICE_LIVE_REAL_REDIS_REQUIRED=1 but VOICE_LIVE_REAL_REDIS_URL is unset");
  }
  return true;
}

async function seedServerAndUser() {
  const db = getDb();
  const userId = randomUUID();
  const serverId = randomUUID();
  await db.insert(users).values({
    id: userId,
    name: `vlr-user-${userId.slice(0, 8)}`,
    email: `vlr-${userId.slice(0, 8)}@example.test`,
    passwordHash: "unused",
    emailVerified: true,
  });
  await db.insert(servers).values({
    id: serverId,
    name: "Voice Live Real Redis Server",
    slug: `vlr-${serverId.slice(0, 8)}`,
    ownerId: userId,
  });
  return { serverId, userId };
}

test.skipIf(skipUnlessRealRedis())("real Redis: executes all voiceLive Lua scripts, TTLs, weighted leases, tombstones, supersede, and PG idempotency/rollback", async ({ db }) => {
  void db;
  const prefix = `vltest:${randomUUID().slice(0, 8)}`;
  // Mirror getBoundedRedis options: no retries, no offline queue, starts still connecting.
  const client = new Redis(REAL_REDIS_URL!, {
    commandTimeout: 1_000,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
  });
  const { serverId, userId } = await seedServerAndUser();
  const qk: VoiceLiveQuotaKey = { project: "raft", scope: serverId, sub: userId, day: "2026-12-06" };

  try {
    assert.notEqual(client.status, "ready", "first call exercises readyClient on connecting client");
    const store = createRedisVoiceLiveStore({
      getDatabase: () => getDb(),
      getRedisClient: () => client,
      keyPrefix: prefix,
    });

    // 1. claimOnce: exact TTL (including >300s long permits AND fast 120ms expiry) + replay reject.
    const longJti = `long_${randomUUID()}`;
    assert.equal(await store.claimOnce(longJti, Date.now() + 3_600_000), true);
    assert.equal(await store.claimOnce(longJti, Date.now() + 3_600_000), false);
    const longPttl = await client.pttl(`${prefix}:jti:${longJti}`);
    assert.ok(longPttl > 3_500_000 && longPttl <= 3_600_000, `expected ~1h pttl, got ${longPttl}`);

    const shortJti = `short_${randomUUID()}`;
    assert.equal(await store.claimOnce(shortJti, Date.now() + 120), true);
    assert.equal(await store.claimOnce(shortJti, Date.now() + 120), false);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(await store.claimOnce(shortJti, Date.now() + 5_000), true, "short jti expires cleanly");

    // 2. putContext + atomic TAKE_CONTEXT_LUA single read.
    const ctxJti = `ctx_${randomUUID()}`;
    assert.equal(await store.putContext(ctxJti, { terms: ["Raft", "Soniox"], text: "live" }, Date.now() + 30_000), true);
    assert.deepEqual(await store.takeContext(ctxJti), { terms: ["Raft", "Soniox"], text: "live" });
    assert.equal(await store.takeContext(ctxJti), null);

    // 3. ACQUIRE_LEASE_LUA / TOUCH_LEASE_LUA / RELEASE_LEASE_LUA / COUNT_AND_SUM_LEASE_LUA
    const slotScope = `slots:${userId}`;
    assert.deepEqual(await store.acquire(slotScope, "s1", 2, 120_000), { ok: true, n: 1 });
    assert.deepEqual(await store.acquire(slotScope, "s2", 2, 120_000), { ok: true, n: 2 });
    assert.deepEqual(await store.acquire(slotScope, "s3", 2, 120_000), { ok: false, n: 2 });
    await store.release(slotScope, "s1");
    // Tombstone TTL aligns with the released lease's full 120s TTL (not truncated to 60s).
    const tombPttl = await client.pttl(`${prefix}:rel:${slotScope}:s1`);
    assert.ok(tombPttl > 110_000 && tombPttl <= 120_000, `expected ~120s tombstone pttl, got ${tombPttl}`);
    // Late touch on released s1 MUST hit tombstone and NOT resurrect.
    await store.touch(slotScope, "s1", 120_000);
    assert.equal(await store.count(slotScope), 1);
    // Re-acquiring s1 explicitly clears tombstone.
    assert.deepEqual(await store.acquire(slotScope, "s1", 2, 120_000), { ok: true, n: 2 });

    // Unknown id (post-Redis-restart) IS re-inserted by touch.
    const restartScope = `restart:${userId}`;
    await store.touch(restartScope, "live-1", 30_000, 65);
    assert.equal(await store.count(restartScope), 1);
    assert.equal(await store.sum(restartScope), 65);

    // Weighted quota leases: atomic overshoot prevention & expiry.
    const quotaScope = `quota:${userId}`;
    assert.deepEqual(await store.acquire(quotaScope, "q1", 100, 30_000, 75), { ok: true, n: 1 });
    await store.touch(quotaScope, "q1", 30_000); // preserves 75s weight
    assert.equal(await store.sum(quotaScope), 75);
    assert.deepEqual(await store.acquire(quotaScope, "q2", 100, 30_000, 30), { ok: false, n: 1 });
    assert.deepEqual(await store.acquire(quotaScope, "q2", 100, 120, 25), { ok: true, n: 2 });
    assert.equal(await store.sum(quotaScope), 100);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(await store.count(quotaScope), 1);
    assert.equal(await store.sum(quotaScope), 75);

    // 4. Atomic PostgreSQL addSeconds idempotency (zero Redis split-brain) + PG retry safety.
    assert.deepEqual(await store.addSeconds(qk, "stream-1", 25), { total: 25, duplicate: false });
    assert.deepEqual(await store.addSeconds(qk, "stream-1", 25), { total: 25, duplicate: true });
    assert.equal(await store.getSeconds(qk), 25);

    const brokenPgStore = createRedisVoiceLiveStore({
      getDatabase: () => {
        throw new Error("simulated pg outage");
      },
      getRedisClient: () => client,
      keyPrefix: prefix,
    });
    await assert.rejects(() => brokenPgStore.addSeconds(qk, "stream-retry", 10), /simulated pg outage/);
    // Because idempotency lives in PostgreSQL, failed attempt leaves no stray Redis marker; retry commits 10s!
    assert.deepEqual(await store.addSeconds(qk, "stream-retry", 10), { total: 35, duplicate: false });

    // 5. CLAIM_SUPERSEDE_LUA: single-use & window expiry.
    const nowMs = Date.now();
    await store.noteEnded(qk, "stream-1", 25, nowMs);
    assert.deepEqual(await store.claimSupersede(qk, "stream-1"), { seconds: 25 });
    assert.equal(await store.claimSupersede(qk, "stream-1"), null);

    // Backdated endedAtMs past 5-minute window produces no claimable record.
    await store.noteEnded(qk, "stream-old", 10, nowMs - VOICE_LIVE_SUPERSEDE_WINDOW_MS - 1_000);
    assert.equal(await store.claimSupersede(qk, "stream-old"), null);

    // 6. Disconnected Redis fails closed immediately on claimOnce, while PG-transactional addSeconds STILL works!
    client.disconnect();
    const start = Date.now();
    await assert.rejects(() => store.claimOnce(`after_disconnect_${randomUUID()}`, Date.now() + 60_000));
    assert.ok(Date.now() - start < 500, "disconnected client must fail immediately");
    assert.deepEqual(await store.addSeconds(qk, "stream-after-redis-down", 5), { total: 40, duplicate: false });
    assert.deepEqual(await store.addSeconds(qk, "stream-after-redis-down", 5), { total: 40, duplicate: true });
  } finally {
    const cleanup = new Redis(REAL_REDIS_URL!, { maxRetriesPerRequest: 0, enableOfflineQueue: false, lazyConnect: true });
    try {
      await cleanup.connect();
      const keys = await cleanup.keys(`${prefix}:*`);
      if (keys.length > 0) await cleanup.del(...keys);
    } finally {
      cleanup.disconnect();
    }
    client.disconnect();
  }
});

function wrapStoreForPgConformance(inner: LiveStore): LiveStore {
  const scopeUuids = new Map<string, string>();
  const subUuids = new Map<string, string>();
  let ownerId: string | null = null;

  async function ensureOwner(): Promise<string> {
    if (ownerId) return ownerId;
    ownerId = randomUUID();
    await getDb().insert(users).values({
      id: ownerId,
      name: `rconf-owner-${ownerId.slice(0, 8)}`,
      email: `rconf-owner-${ownerId.slice(0, 8)}@example.test`,
      passwordHash: "unused",
      emailVerified: true,
    });
    return ownerId;
  }

  async function mapKey(k: QuotaKey): Promise<QuotaKey> {
    let serverUuid = scopeUuids.get(k.scope);
    if (!serverUuid) {
      serverUuid = randomUUID();
      const owner = await ensureOwner();
      await getDb().insert(servers).values({
        id: serverUuid,
        name: `Redis Conformance Server ${k.scope.slice(0, 12)}`,
        slug: `rconf-${serverUuid.slice(0, 8)}`,
        ownerId: owner,
      });
      scopeUuids.set(k.scope, serverUuid);
    }
    let userUuid = subUuids.get(k.sub);
    if (!userUuid) {
      userUuid = randomUUID();
      await getDb().insert(users).values({
        id: userUuid,
        name: `rconf-u-${userUuid.slice(0, 8)}`,
        email: `rconf-u-${userUuid.slice(0, 8)}@example.test`,
        passwordHash: "unused",
        emailVerified: true,
      });
      subUuids.set(k.sub, userUuid);
    }
    return { ...k, scope: serverUuid, sub: userUuid };
  }

  return {
    ...inner,
    async addSeconds(k, streamId, seconds) {
      return inner.addSeconds(await mapKey(k), streamId, seconds);
    },
    async getSeconds(k) {
      return inner.getSeconds(await mapKey(k));
    },
    async noteEnded(k, streamId, seconds, endedAtMs) {
      return inner.noteEnded(await mapKey(k), streamId, seconds, endedAtMs);
    },
    async claimSupersede(k, streamId) {
      return inner.claimSupersede(await mapKey(k), streamId);
    },
  };
}

let activeConformanceRedis: { client: Redis; prefix: string } | null = null;

runStoreConformance(
  (clock) => {
    const active = activeConformanceRedis;
    if (!active) throw new Error("conformance Redis client not initialized");
    return wrapStoreForPgConformance(
      createRedisVoiceLiveStore({
        getDatabase: () => getDb(),
        getRedisClient: () => active.client,
        now: clock,
        keyPrefix: active.prefix,
      }),
    );
  },
  {
    test: (name, fn) => test.skipIf(skipUnlessRealRedis())(name, async ({ db }) => {
      void db;
      const prefix = `vlconf:${randomUUID().slice(0, 8)}`;
      const client = new Redis(REAL_REDIS_URL!, {
        commandTimeout: 1_000,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
      });
      activeConformanceRedis = { client, prefix };
      try {
        await fn();
      } finally {
        activeConformanceRedis = null;
        const cleanup = new Redis(REAL_REDIS_URL!, { maxRetriesPerRequest: 0, enableOfflineQueue: false, lazyConnect: true });
        try {
          await cleanup.connect();
          const keys = await cleanup.keys(`${prefix}:*`);
          if (keys.length > 0) await cleanup.del(...keys);
        } finally {
          cleanup.disconnect();
        }
        client.disconnect();
      }
    }),
    assert,
    realTime: true,
    prefix: "voiceLive real-Redis LiveStore conformance: ",
  },
);
