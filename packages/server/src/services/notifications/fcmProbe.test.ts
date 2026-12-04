import assert from "node:assert/strict";
import { afterEach, vi } from "vitest";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";

import { getDb } from "../../db/index";
import { pushRegistrations, serverMembers, servers, sessionFamilies, sessions, users } from "../../db/schema";
import { dbTest as test } from "../../test/integration/dbTest";
import { installFakeRedis } from "../../test/fakeRedis";
import { runWithTraceSpan } from "../../tracing/semanticTrace";
import { traceIdentityHash } from "../../tracing/traceIdentity";
import { FcmDeliveryError } from "../fcmPushProvider";
import { upsertPushRegistration } from "../pushService";
import {
  __resetFcmProbeLimitsForTests,
  __setFcmProbeClockForTests,
  admitFcmProbeRate,
  FCM_PROBE_DAILY_LIMIT,
  FCM_PROBE_DAILY_WINDOW_SECONDS,
  FCM_PROBE_SHORT_LIMIT,
  FCM_PROBE_SHORT_WINDOW_SECONDS,
  sendFcmReachabilityProbe,
} from "./fcmProbe";
import { __resetFcmPushProviderForTests, __setFcmPushProviderForTests } from "./transports/fcm";

process.env.JWT_SECRET ||= "fcm-probe-unit-test-secret";

const PROBE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  __resetFcmPushProviderForTests();
  __resetFcmProbeLimitsForTests();
  __setFcmProbeClockForTests(null);
});

async function seedFcmRegistration(input: { installationId?: string; deviceToken?: string } = {}) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `fcm-probe-${Math.random().toString(16).slice(2)}@test.com`,
    name: "FcmProbeOwner",
    passwordHash: "x",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({
    name: "FCM Probe",
    slug: `fcm-probe-${Math.random().toString(16).slice(2)}`,
    ownerId: owner!.id,
  }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [family] = await db.insert(sessionFamilies).values({ userId: owner!.id }).returning();
  await db.insert(sessions).values({
    userId: owner!.id,
    familyId: family!.id,
    tokenHash: `token-${family!.id}`,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const installationId = input.installationId ?? "android-probe-install-1";
  const deviceToken = input.deviceToken ?? "secret-fcm-fid-token:APA91bXYZ";
  const registration = await upsertPushRegistration({
    installationId,
    provider: "fcm",
    userId: owner!.id,
    serverId: server!.id,
    sessionFamilyId: family!.id,
    deviceToken,
    topic: "build.raft.app",
    env: "production",
    appVersion: "1.24.0",
  });
  return { owner: owner!, server: server!, family: family!, registration, installationId, deviceToken };
}

test("probe rate limit enforces 3/10m and 12/24h in shared Redis without short rejections burning daily quota", async ({ db }) => {
  void db;
  const fake = installFakeRedis();
  cleanups.push(fake.restore);

  const userId = "11111111-1111-4111-8111-111111111111";
  const installA = "android:install-a";
  const installB = "android:install-b";
  fake.clock.now = 10_000_000;

  // Burst 1: 3 probes admitted; 4th and 5th rejected by short window without consuming daily quota.
  for (let i = 0; i < FCM_PROBE_SHORT_LIMIT; i += 1) {
    assert.deepEqual(await admitFcmProbeRate(userId, installA, fake.clock.now), { admitted: true });
  }
  const shortBlocked = await admitFcmProbeRate(userId, installA, fake.clock.now);
  assert.deepEqual(shortBlocked, {
    admitted: false,
    window: "short",
    retryAfterSeconds: FCM_PROBE_SHORT_WINDOW_SECONDS,
  });
  assert.equal((await admitFcmProbeRate(userId, installA, fake.clock.now)).admitted, false);
  assert.equal(fake.counters.get(`slock:fcm-probe:daily:${userId}:${installA}`)?.count, 3, "short rejections must not burn daily quota");

  // Another installation keeps its own independent budget.
  assert.deepEqual(await admitFcmProbeRate(userId, installB, fake.clock.now), { admitted: true });

  // Bursts 2, 3, 4 (after each 10m window expires) bring daily count to 12.
  for (let burst = 2; burst <= FCM_PROBE_DAILY_LIMIT / FCM_PROBE_SHORT_LIMIT; burst += 1) {
    fake.clock.now += FCM_PROBE_SHORT_WINDOW_SECONDS * 1000 + 1_000;
    for (let i = 0; i < FCM_PROBE_SHORT_LIMIT; i += 1) {
      assert.deepEqual(await admitFcmProbeRate(userId, installA, fake.clock.now), { admitted: true }, `burst ${burst} #${i + 1}`);
    }
  }
  assert.equal(fake.counters.get(`slock:fcm-probe:daily:${userId}:${installA}`)?.count, FCM_PROBE_DAILY_LIMIT);

  // Next 10m window: short window is fresh, but daily window rejects.
  fake.clock.now += FCM_PROBE_SHORT_WINDOW_SECONDS * 1000 + 1_000;
  const dailyBlocked = await admitFcmProbeRate(userId, installA, fake.clock.now);
  assert.equal(dailyBlocked.admitted, false);
  if (!dailyBlocked.admitted) {
    assert.equal(dailyBlocked.window, "daily");
    assert.ok(dailyBlocked.retryAfterSeconds > 0 && dailyBlocked.retryAfterSeconds <= FCM_PROBE_DAILY_WINDOW_SECONDS);
  }

  // After 24h from first probe, daily window resets and probes are admitted again.
  fake.clock.now = 10_000_000 + FCM_PROBE_DAILY_WINDOW_SECONDS * 1000 + 1_000;
  assert.deepEqual(await admitFcmProbeRate(userId, installA, fake.clock.now), { admitted: true });
});

test("probe rate limit falls back to per-replica memory when Redis errors (never fails open)", async ({ db }) => {
  void db;
  const fake = installFakeRedis({ failing: true });
  cleanups.push(fake.restore);

  const userId = "22222222-2222-4222-8222-222222222222";
  const install = "android-fallback";
  const now = 20_000_000;

  for (let i = 0; i < FCM_PROBE_SHORT_LIMIT; i += 1) {
    assert.deepEqual(await admitFcmProbeRate(userId, install, now), { admitted: true });
  }
  assert.deepEqual(await admitFcmProbeRate(userId, install, now), {
    admitted: false,
    window: "short",
    retryAfterSeconds: FCM_PROBE_SHORT_WINDOW_SECONDS,
  });
});

test("probe traces and failure logs never contain raw deviceToken or installationId", async ({ db }) => {
  void db;
  const installationId = "android-install-secret-marker-99";
  const deviceToken = "super-secret-fid:APA91bTokenMarker999";
  const { owner, family, registration } = await seedFcmRegistration({ installationId, deviceToken });

  const warnings: string[] = [];
  const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
    warnings.push(args.map(String).join(" "));
  });
  cleanups.push(() => warnSpy.mockRestore());

  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({
    sink,
    traceIdGenerator: () => "a".repeat(32),
    spanIdGenerator: () => "b".repeat(16),
  });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });

  __setFcmPushProviderForTests({
    isConfigured: () => true,
    async send() {
      throw new FcmDeliveryError(`FCM failed for token ${deviceToken} on ${installationId}`, {
        statusCode: 503,
        reason: "UNAVAILABLE",
      });
    },
  });

  await runWithTraceSpan(span, async () => {
    const failed = await sendFcmReachabilityProbe({
      userId: owner.id,
      sessionFamilyId: family.id,
      installationId,
      probeId: PROBE_ID,
    });
    assert.deepEqual(failed, {
      kind: "probed",
      result: { ok: true, probeId: PROBE_ID, status: "not_sent", reason: "provider_error" },
    });

    __setFcmPushProviderForTests({
      isConfigured: () => true,
      async send() {
        return { status: "sent" };
      },
    });
    const sent = await sendFcmReachabilityProbe({
      userId: owner.id,
      sessionFamilyId: family.id,
      installationId,
      probeId: PROBE_ID,
    });
    assert.deepEqual(sent, {
      kind: "probed",
      result: { ok: true, probeId: PROBE_ID, status: "sent" },
    });
  }, tracer);
  span.end();

  const events = sink.getAllSpans().flatMap((recorded) => recorded.events);
  const probeEvents = events.filter((event) => event.name === "push.fcm_probe");
  assert.equal(probeEvents.length, 2);
  assert.equal(probeEvents[0]?.attrs?.status, "not_sent");
  assert.equal(probeEvents[0]?.attrs?.reason, "provider_error");
  assert.equal(probeEvents[0]?.attrs?.provider_reason, "UNAVAILABLE");
  assert.equal(probeEvents[0]?.attrs?.http_status, 503);
  assert.equal(probeEvents[0]?.attrs?.registration_id, registration.id);
  assert.equal(probeEvents[0]?.attrs?.installation_id_hash, traceIdentityHash("installation_id_hash", installationId));
  assert.equal(probeEvents[1]?.attrs?.status, "sent");
  assert.equal(probeEvents[1]?.attrs?.reason, null);

  const combinedText = `${JSON.stringify(events)} ${warnings.join("\n")}`;
  assert.equal(combinedText.includes(deviceToken), false, "deviceToken must never appear in traces or logs");
  assert.equal(combinedText.includes(installationId), false, "raw installationId must never appear in traces or logs");
});

test("a concurrent token rotation during an in-flight probe is not clobbered by UNREGISTERED for the old token", async ({ db }) => {
  void db;
  const { owner, server, family, registration, installationId } = await seedFcmRegistration({
    installationId: "android-race-install",
    deviceToken: "old-dead-token:APA91b1",
  });

  __setFcmPushProviderForTests({
    isConfigured: () => true,
    async send() {
      // Simulate the client rotating to a fresh token while the probe HTTP call is in flight.
      await upsertPushRegistration({
        installationId,
        provider: "fcm",
        userId: owner.id,
        serverId: server.id,
        sessionFamilyId: family.id,
        deviceToken: "fresh-new-token:APA91b2",
        topic: "build.raft.app",
        env: "production",
      });
      throw new FcmDeliveryError("gone", { statusCode: 404, reason: "UNREGISTERED" });
    },
  });

  const outcome = await sendFcmReachabilityProbe({
    userId: owner.id,
    sessionFamilyId: family.id,
    installationId,
    probeId: PROBE_ID,
  });
  assert.deepEqual(outcome, {
    kind: "probed",
    result: { ok: true, probeId: PROBE_ID, status: "not_sent", reason: "token_unregistered", reRegister: true },
  });

  const [row] = await getDb().select().from(pushRegistrations).where(eq(pushRegistrations.id, registration.id));
  assert.equal(row?.deviceToken, "fresh-new-token:APA91b2");
  assert.equal(row?.userId, owner.id, "fresh rotated registration must remain active");
  assert.equal(row?.revokedAt, null, "old UNREGISTERED must not revoke the newly rotated token");
});
