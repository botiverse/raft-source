import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runStoreConformance, type LiveStore, type QuotaKey } from "@holtjs/live/server/core";
import { and, eq } from "drizzle-orm";
import { dbTest as test } from "../../test/integration/dbTest";
import { getDb } from "../../db/index";
import { servers, users, voiceDictationQuotaBuckets, voiceDictationSettlements } from "../../db/schema";
import {
  createMemoryVoiceLiveStore,
  createRedisVoiceLiveStore,
  pruneExpiredVoiceDictationSettlements,
  resetVoiceLiveStoreWarningsForTests,
  VOICE_LIVE_SUPERSEDE_WINDOW_MS,
  voiceLiveUtcDay,
  type VoiceLiveQuotaKey,
  type VoiceLiveRedisClient,
  type VoiceLiveStoreBackend,
  type VoiceLiveStoreOperation,
} from "./store";

async function seedServerAndUser() {
  const db = getDb();
  const userId = randomUUID();
  const serverId = randomUUID();
  await db.insert(users).values({
    id: userId,
    name: `vl-user-${userId.slice(0, 8)}`,
    email: `vl-${userId.slice(0, 8)}@example.test`,
    passwordHash: "unused",
    emailVerified: true,
  });
  await db.insert(servers).values({
    id: serverId,
    name: "Voice Live Test Server",
    slug: `vl-${serverId.slice(0, 8)}`,
    ownerId: userId,
  });
  return { serverId, userId };
}

test("memory voiceLiveStore: full LiveStore conformance (claimOnce >300s TTL, context pop, weighted leases + release tombstone, PG daily quota by start day, 5-min single-use supersede)", async ({ db }) => {
  void db;
  const { serverId, userId } = await seedServerAndUser();
  let clock = Date.parse("2026-12-06T23:59:50.000Z");
  const startDay = voiceLiveUtcDay(clock);
  const qk: VoiceLiveQuotaKey = { project: "raft", scope: serverId, sub: userId, day: startDay };
  const store = createMemoryVoiceLiveStore({
    getDatabase: () => getDb(),
    now: () => clock,
  });

  // 1. claimOnce respects full untilMs > 300s (no 300s truncation!) and rejects replay until expiry.
  const longUntil = clock + 3_600_000;
  assert.equal(await store.claimOnce("jti_long", longUntil), true);
  clock += 400_000; // past old 300s cap, still inside 1h window
  assert.equal(await store.claimOnce("jti_long", longUntil), false, "must NOT expire at 300s for 1h token");
  clock = longUntil + 1;
  assert.equal(await store.claimOnce("jti_long", longUntil + 60_000), true, "claimOnce expires after untilMs");

  // 2. putContext / takeContext pops once and respects exact TTL.
  assert.equal(await store.putContext("jti_ctx", { terms: ["Raft", "Soniox"], text: "notes" }, clock + 60_000), true);
  assert.deepEqual(await store.takeContext("jti_ctx"), { terms: ["Raft", "Soniox"], text: "notes" });
  assert.equal(await store.takeContext("jti_ctx"), null);

  // 3. Concurrency slots (weight=1, limit=3) + release tombstone aligned to full lease TTL.
  const connScope = `user:${serverId}:${userId}`;
  assert.deepEqual(await store.acquire(connScope, "r1", 3, 120_000), { ok: true, n: 1 });
  assert.deepEqual(await store.acquire(connScope, "r2", 3, 120_000), { ok: true, n: 2 });
  assert.deepEqual(await store.acquire(connScope, "r3", 3, 120_000), { ok: true, n: 3 });
  assert.deepEqual(await store.acquire(connScope, "r4", 3, 120_000), { ok: false, n: 3 });
  await store.release(connScope, "r2");
  // Even 90s later (past 60s, still inside r2's 120s lease TTL), a late touch MUST NOT resurrect r2.
  clock += 90_000;
  await store.touch(connScope, "r2", 120_000);
  assert.equal(await store.count(connScope), 2);
  assert.deepEqual(await store.acquire(connScope, "r4", 3, 120_000), { ok: true, n: 3 });

  // Unknown never-released id (post-restart recovery) IS re-inserted by touch.
  await store.touch("restart-scope", "live-after-restart", 30_000, 45);
  assert.equal(await store.count("restart-scope"), 1);
  assert.equal(await store.sum("restart-scope"), 45);

  // 4. Weighted quota leases atomically block concurrent quota overshoot & touch preserves weight.
  const quotaScope = `quota:${serverId}:${userId}:${startDay}`;
  assert.deepEqual(await store.acquire(quotaScope, "s1", 100, 90_000, 80), { ok: true, n: 1 });
  // Heartbeat without explicit weight must keep the full 80s reservation (never drop to 1 or accrued).
  await store.touch(quotaScope, "s1", 90_000);
  assert.equal(await store.sum(quotaScope), 80);
  // Concurrent second stream requesting 30s exceeds remaining 20s -> atomically refused!
  assert.deepEqual(await store.acquire(quotaScope, "s2", 100, 90_000, 30), { ok: false, n: 1 });
  assert.deepEqual(await store.acquire(quotaScope, "s2", 100, 90_000, 20), { ok: true, n: 2 });
  assert.equal(await store.sum(quotaScope), 100);
  await store.release(quotaScope, "s1");
  await store.release(quotaScope, "s2");
  assert.equal(await store.sum(quotaScope), 0);

  // 5. Durable PG quota settlement honors startDay (even after clock crossed UTC midnight!),
  //    is idempotent by streamId, and leaves legacy v1 permit_count / metered_seconds untouched.
  assert.notEqual(voiceLiveUtcDay(clock), startDay, "clock has crossed UTC midnight");
  await getDb().insert(voiceDictationQuotaBuckets).values({
    id: randomUUID(),
    serverId,
    userId,
    bucketDate: startDay,
    permitCount: 3,
    meteredSeconds: 180,
    v2CommittedSeconds: 0,
  });

  assert.equal(await store.getSeconds(qk), 0);
  assert.deepEqual(await store.addSeconds(qk, "ws-1", 20), { total: 20, duplicate: false });
  assert.deepEqual(await store.addSeconds(qk, "ws-1", 20), { total: 20, duplicate: true });
  // Concurrent duplicate settlements for the same streamId commit atomically exactly once in PostgreSQL.
  const [c1, c2] = await Promise.all([
    store.addSeconds(qk, "http-1", 15),
    store.addSeconds(qk, "http-1", 15),
  ]);
  assert.equal([c1.duplicate, c2.duplicate].filter((d) => !d).length, 1);
  assert.equal([c1.duplicate, c2.duplicate].filter((d) => d).length, 1);
  assert.equal(await store.getSeconds(qk), 35);

  const [row] = await getDb()
    .select()
    .from(voiceDictationQuotaBuckets)
    .where(and(
      eq(voiceDictationQuotaBuckets.serverId, serverId),
      eq(voiceDictationQuotaBuckets.userId, userId),
      eq(voiceDictationQuotaBuckets.bucketDate, startDay),
    ))
    .limit(1);
  assert.equal(row?.permitCount, 3);
  assert.equal(row?.meteredSeconds, 180);
  assert.equal(row?.v2CommittedSeconds, 35);

  // 6. noteEnded / claimSupersede: single-use within 5-minute window, ignored after expiry.
  await store.noteEnded(qk, "ws-1", 20, clock);
  assert.deepEqual(await store.claimSupersede(qk, "ws-1"), { seconds: 20 });
  assert.equal(await store.claimSupersede(qk, "ws-1"), null, "supersede must be single-use");

  await store.noteEnded(qk, "ws-old", 12, clock);
  clock += VOICE_LIVE_SUPERSEDE_WINDOW_MS + 1_000;
  assert.equal(await store.claimSupersede(qk, "ws-old"), null, "supersede expires after 5 minutes");
});

test("redis voiceLiveStore: fails closed (throws, never falls back to memory) on disconnected or hanging Redis, and logs + meters PG errors", async () => {
  resetVoiceLiveStoreWarningsForTests();
  const recorded: Array<{ backend: VoiceLiveStoreBackend; operation: VoiceLiveStoreOperation }> = [];
  const onError = (backend: VoiceLiveStoreBackend, operation: VoiceLiveStoreOperation) => {
    recorded.push({ backend, operation });
  };

  // Disconnected Redis client fails immediately (status = "reconnecting") without falling back to memory.
  const disconnectedClient = {
    status: "reconnecting",
    connect: async () => {},
    once: () => disconnectedClient,
    off: () => disconnectedClient,
    get: async () => null,
    set: async () => "OK",
    del: async () => 0,
    eval: async () => null,
  } as unknown as VoiceLiveRedisClient;
  const disconnectedStore = createRedisVoiceLiveStore({
    getDatabase: () => {
      throw Object.assign(new Error("pg down"), { code: "08006" });
    },
    getRedisClient: () => disconnectedClient,
    deadlineMs: 100,
    onError,
  });

  await assert.rejects(() => disconnectedStore.claimOnce("jti_1", Date.now() + 60_000), /Redis is reconnecting/);
  await assert.rejects(() => disconnectedStore.acquire("scope", "s1", 3, 30_000), /Redis is reconnecting/);
  // PG error is logged/metered and rethrown so 0.4.0 core applies per-user degraded cap.
  await assert.rejects(
    () => disconnectedStore.getSeconds({ project: "raft", scope: randomUUID(), sub: randomUUID(), day: "2026-12-06" }),
    /pg down/,
  );

  // Hanging Redis client hits deadline promptly instead of hanging forever.
  const hangingClient = {
    status: "ready",
    connect: async () => {},
    once: () => hangingClient,
    off: () => hangingClient,
    get: () => new Promise(() => {}),
    set: () => new Promise(() => {}),
    del: () => new Promise(() => {}),
    eval: () => new Promise(() => {}),
  } as unknown as VoiceLiveRedisClient;
  const hangingStore = createRedisVoiceLiveStore({
    getRedisClient: () => hangingClient,
    deadlineMs: 40,
    onError,
  });

  const startedAt = Date.now();
  await assert.rejects(() => hangingStore.claimOnce("jti_hang", Date.now() + 60_000), /took over 40 ms/);
  assert.ok(Date.now() - startedAt < 500, "bounded deadline must reject promptly");

  assert.deepEqual(recorded, [
    { backend: "redis", operation: "claim_once" },
    { backend: "redis", operation: "lease" },
    { backend: "postgres", operation: "quota_read" },
    { backend: "redis", operation: "claim_once" },
  ]);
});

test("pruneExpiredVoiceDictationSettlements: deletes rows older than 7 days in bounded batches and preserves recent rows & quota buckets", async ({ db }) => {
  void db;
  const { serverId, userId } = await seedServerAndUser();
  const now = new Date("2026-12-15T12:00:00.000Z");
  const old8d = new Date(now.getTime() - 8 * 86_400_000);
  const old9d = new Date(now.getTime() - 9 * 86_400_000);
  const old10d = new Date(now.getTime() - 10 * 86_400_000);
  const recent2d = new Date(now.getTime() - 2 * 86_400_000);

  await getDb().insert(voiceDictationQuotaBuckets).values({
    id: randomUUID(),
    serverId,
    userId,
    bucketDate: "2026-12-05",
    permitCount: 0,
    meteredSeconds: 0,
    v2CommittedSeconds: 90,
  });

  await getDb().insert(voiceDictationSettlements).values([
    { serverId, userId, bucketDate: "2026-12-05", streamId: "old-1", committedSeconds: 30, createdAt: old10d },
    { serverId, userId, bucketDate: "2026-12-06", streamId: "old-2", committedSeconds: 30, createdAt: old9d },
    { serverId, userId, bucketDate: "2026-12-07", streamId: "old-3", committedSeconds: 30, createdAt: old8d },
    { serverId, userId, bucketDate: "2026-12-13", streamId: "recent-1", committedSeconds: 15, createdAt: recent2d },
  ]);

  const res = await pruneExpiredVoiceDictationSettlements({ now, batchSize: 2, pauseMs: 0 });
  assert.equal(res.deleted, 3);
  assert.equal(res.batches, 2);
  assert.equal(res.yielded, false);

  const remaining = await getDb()
    .select({ streamId: voiceDictationSettlements.streamId })
    .from(voiceDictationSettlements)
    .where(eq(voiceDictationSettlements.serverId, serverId));
  assert.deepEqual(remaining.map((r) => r.streamId), ["recent-1"]);

  // Daily quota bucket totals remain completely untouched.
  const [bucket] = await getDb()
    .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
    .from(voiceDictationQuotaBuckets)
    .where(and(
      eq(voiceDictationQuotaBuckets.serverId, serverId),
      eq(voiceDictationQuotaBuckets.userId, userId),
      eq(voiceDictationQuotaBuckets.bucketDate, "2026-12-05"),
    ))
    .limit(1);
  assert.equal(bucket?.v2CommittedSeconds, 90);
});

/**
 * `@holtjs/live`'s `runStoreConformance` passes arbitrary short strings (`"s..."`, `"other"`,
 * `"nobody"`) for `QuotaKey.scope` / `QuotaKey.sub`, while Raft's PostgreSQL tables store
 * UUID FKs to `servers.id` / `users.id`. Map each distinct conformance label deterministically
 * to a seeded PG row so every real PostgreSQL transaction and store invariant runs unmodified.
 */
function wrapStoreForPgConformance(inner: LiveStore): LiveStore {
  const scopeUuids = new Map<string, string>();
  const subUuids = new Map<string, string>();
  let ownerId: string | null = null;

  async function ensureOwner(): Promise<string> {
    if (ownerId) return ownerId;
    ownerId = randomUUID();
    await getDb().insert(users).values({
      id: ownerId,
      name: `conf-owner-${ownerId.slice(0, 8)}`,
      email: `conf-owner-${ownerId.slice(0, 8)}@example.test`,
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
        name: `Conformance Server ${k.scope.slice(0, 12)}`,
        slug: `conf-${serverUuid.slice(0, 8)}`,
        ownerId: owner,
      });
      scopeUuids.set(k.scope, serverUuid);
    }
    let userUuid = subUuids.get(k.sub);
    if (!userUuid) {
      userUuid = randomUUID();
      await getDb().insert(users).values({
        id: userUuid,
        name: `conf-u-${userUuid.slice(0, 8)}`,
        email: `conf-u-${userUuid.slice(0, 8)}@example.test`,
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

runStoreConformance(
  (clock) => wrapStoreForPgConformance(
    createMemoryVoiceLiveStore({
      getDatabase: () => getDb(),
      now: clock,
    }),
  ),
  {
    test: (name, fn) => test(name, async ({ db }) => {
      void db;
      await fn();
    }),
    assert,
    prefix: "voiceLive memory LiveStore conformance: ",
  },
);
