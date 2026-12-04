// Composer voice dictation (#raft-feature-flag:#24): POST /api/voice/dictation/permits
// mints a single-use 60 s holt-live permit for authenticated non-guest members,
// metered per (server, user, UTC day) in voice_dictation_quota_buckets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  asServerId,
  BasicTracer,
  ContentSafetyTraceSink,
  MemoryTraceSink,
  traceEventRowsForSpan,
  VOICE_DICTATION_BURST_LIMIT,
  VOICE_DICTATION_DAILY_PERMIT_LIMITS,
  VOICE_DICTATION_DAILY_SECONDS_LIMITS,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_FIXED_GLOSSARY,
  VOICE_DICTATION_PERMIT_METERED_SECONDS,
  VOICE_DICTATION_SESSION_MAX_SECONDS,
  VOICE_DICTATION_VIA_RAFT_EDGE_FLAG_KEY,
  VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
  type ActiveSpan,
  type TraceAttributes,
  type VoiceDictationContext,
  type VoiceDictationV2PermitIssued,
} from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import {
  channelHumans,
  channels,
  featureFlagRules,
  featureFlags,
  messages,
  serverMembers,
  servers,
  tasks,
  users,
  voiceDictationQuotaBuckets,
} from "../db/schema";
import { setPrivacyModeForTest } from "../config/privacyMode";
import { createServer } from "../services/serverService";
import { HoltLiveError, type HoltLiveFeedbackPayload } from "../services/holtLiveClient";
import {
  HoltLiveDictationQuotaError,
  type HoltLiveDictationClient,
  type HoltLiveDictationPermitInput,
  type HoltLiveDictationV2PermitInput,
} from "../services/holtLiveDictationClient";
import {
  issueVoiceDictationPermit,
  resetVoiceDictationRateLimitForTests,
  setHoltLiveDictationClientForTests,
} from "../services/voiceDictationService";
import { resetVoiceFeedbackStateForTests } from "../services/voiceFeedbackService";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { toOtlpSpan } from "../tracing/otlpHttpTraceSink";
import { seedBoundGuest } from "../test/guestFixture";

const test = createApiTest();

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function enableFlag(serverId: string) {
  await getDb().insert(featureFlags)
    .values({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: VOICE_DICTATION_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

function fakeDictationClient(options: { fail?: HoltLiveError } = {}) {
  const calls: HoltLiveDictationPermitInput[] = [];
  const v2Calls: HoltLiveDictationV2PermitInput[] = [];
  const feedbackCalls: HoltLiveFeedbackPayload[] = [];
  let failNext: Error | null = options.fail ?? null;
  let v2FailNext: Error | null = null;
  let feedbackFailNext: Error | null = null;
  let v2Degraded = false;
  const client: HoltLiveDictationClient = {
    async issueDictationPermit(input) {
      calls.push(input);
      if (failNext) throw failNext;
      return {
        permit: `hv2_permit_${calls.length}`,
        url: "wss://live.holt.test/v1/stream",
        ttlMs: 60_000,
      };
    },
    async issueDictationPermitV2(input) {
      v2Calls.push(input);
      if (v2FailNext) throw v2FailNext;
      if (failNext) throw failNext;
      const maxDurationMs = v2Degraded ? Math.min(input.maxDurationMs, 180_000) : input.maxDurationMs;
      return {
        permit: `hv2_v2_permit_${v2Calls.length}`,
        jti: `jti_v2_${String(v2Calls.length).padStart(16, "0")}`,
        url: "wss://live.holt.test/v1/stream",
        ttlMs: 60_000,
        maxDurationMs,
        quota: {
          usedSeconds: v2Degraded ? 0 : 120,
          limitSeconds: input.dailyLimitSeconds,
          remainingSeconds: v2Degraded
            ? Math.min(input.dailyLimitSeconds, 180)
            : Math.max(0, input.dailyLimitSeconds - 120),
          resetsAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        ...(v2Degraded ? { quotaDegraded: true } : {}),
      };
    },
    async submitFeedback(payload) {
      if (feedbackFailNext) throw feedbackFailNext;
      feedbackCalls.push(payload);
    },
  };
  return {
    client,
    calls,
    v2Calls,
    feedbackCalls,
    setFail: (err: Error | null) => { failNext = err; },
    setV2Fail: (err: Error | null) => { v2FailNext = err; },
    setFeedbackFail: (err: Error | null) => { feedbackFailNext = err; },
    setV2Degraded: (degraded: boolean) => { v2Degraded = degraded; },
  };
}

async function seed(options: { flag?: boolean; plan?: "free" | "pro" } = {}) {
  resetVoiceDictationRateLimitForTests();
  resetVoiceFeedbackStateForTests();
  const owner = await seedUser("dict-owner");
  const member = await seedUser("dict-member");
  const outsider = await seedUser("dict-outsider");
  const server = await createServer("Dictation", `dict-${randomUUID().slice(0, 8)}`, owner.id);
  if (options.plan === "pro") {
    await getDb().update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  }
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const guest = await seedUser("dict-guest");
  await seedBoundGuest({ serverId: server.id, userId: guest.id });
  if (options.flag !== false) await enableFlag(server.id);
  return { owner, member, outsider, guest, server };
}

async function postPermit(baseUrl: string, serverId: string, email: string, body: unknown = {}) {
  return fetch(`${baseUrl}/api/voice/dictation/permits`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await tokenForHuman(email)}`,
      "X-Server-Id": serverId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("POST /api/voice/dictation/permits enforces flag, non-guest membership, and dedicated config", async ({ app }) => {
  const f = await seed({ flag: false });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    // Flag off -> 404
    const off = await postPermit(app.baseUrl, f.server.id, f.member.email);
    assert.equal(off.status, 404);
    assert.equal((await off.json() as { code: string }).code, "voice_dictation_disabled");
    assert.equal(fake.calls.length, 0);

    // Enable flag; guest -> 404, outsider -> 403
    await enableFlag(f.server.id);
    const guestRes = await postPermit(app.baseUrl, f.server.id, f.guest.email);
    assert.equal(guestRes.status, 404);
    assert.equal((await guestRes.json() as { code: string }).code, "voice_dictation_disabled");

    const outsiderRes = await postPermit(app.baseUrl, f.server.id, f.outsider.email);
    assert.equal(outsiderRes.status, 403);

    // Unconfigured dictation token -> 503
    setHoltLiveDictationClientForTests(null);
    const unconf = await postPermit(app.baseUrl, f.server.id, f.member.email);
    assert.equal(unconf.status, 503);
    assert.equal((await unconf.json() as { code: string }).code, "voice_dictation_unavailable");
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits validates body strictly and rejects caller-supplied sub/purpose/hot", async ({ app }) => {
  const f = await seed();
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    for (const badBody of [
      { language: "xx" },
      { channelId: "not-a-uuid" },
      { v: 3 },
      { v: "2" },
      { quotaScope: "forged" },
      { dailyLimitSeconds: 99999 },
      { sub: "forged-user" },
      { purpose: "rooms" },
      { hot: { secret: 5 } },
    ]) {
      const res = await postPermit(app.baseUrl, f.server.id, f.member.email, badBody);
      assert.equal(res.status, 400);
      assert.equal((await res.json() as { code: string }).code, "invalid_request");
    }
    assert.equal(fake.calls.length, 0);
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits mints permit with immutable userId, meters daily quota by plan tier, and refunds on holt-live failure", async ({ app }) => {
  const freeFixture = await seed({ plan: "free" });
  const paidFixture = await seed({ plan: "pro" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    // 1. Free server start + renewal on same route
    const first = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, { language: "zh" });
    assert.equal(first.status, 201, await first.clone().text());
    assert.equal(first.headers.get("cache-control"), "no-store");
    const body1 = await first.json() as {
      permit: string;
      url: string;
      ttlMs: number;
      expiresAt: string;
      quota: { used: number; limit: number; remaining: number; resetsAt: string };
    };
    assert.equal(body1.permit, "hv2_permit_1");
    assert.equal(body1.url, "wss://live.holt.test/v1/stream");
    assert.equal(body1.ttlMs, 60_000);
    assert.ok(!Number.isNaN(Date.parse(body1.expiresAt)));
    assert.equal(body1.quota.used, 1);
    assert.equal(body1.quota.limit, VOICE_DICTATION_DAILY_PERMIT_LIMITS.free);
    assert.equal(body1.quota.remaining, VOICE_DICTATION_DAILY_PERMIT_LIMITS.free - 1);
    assert.equal(fake.calls[0]?.sub, freeFixture.member.id);
    assert.equal(fake.calls[0]?.language, "zh");
    assert.equal(Object.keys(fake.calls[0]?.hot ?? {}).length, VOICE_DICTATION_FIXED_GLOSSARY.length);
    assert.equal(fake.calls[0]?.hot?.Raft, 4);

    // Renewal increments permit_count and metered_seconds
    const second = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, {});
    assert.equal(second.status, 201);
    const body2 = await second.json() as typeof body1;
    assert.equal(body2.quota.used, 2);
    assert.equal(body2.quota.remaining, VOICE_DICTATION_DAILY_PERMIT_LIMITS.free - 2);
    assert.equal(fake.calls[1]?.sub, freeFixture.member.id);
    assert.equal(fake.calls[1]?.language, undefined);
    assert.equal(Object.keys(fake.calls[1]?.hot ?? {}).length, VOICE_DICTATION_FIXED_GLOSSARY.length);

    // Verify DB bucket stores both permit_count and metered_seconds
    const [bucket] = await getDb()
      .select()
      .from(voiceDictationQuotaBuckets)
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, freeFixture.server.id),
        eq(voiceDictationQuotaBuckets.userId, freeFixture.member.id),
      ));
    assert.equal(bucket?.permitCount, 2);
    assert.equal(bucket?.meteredSeconds, 2 * VOICE_DICTATION_PERMIT_METERED_SECONDS);

    // 2. Upstream holt-live failure returns 503 and refunds the reserved permit
    fake.setFail(new HoltLiveError(502, "E_UPSTREAM"));
    const failed = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, {});
    assert.equal(failed.status, 503);
    assert.equal((await failed.json() as { code: string }).code, "voice_dictation_unavailable");

    const [afterRefund] = await getDb()
      .select()
      .from(voiceDictationQuotaBuckets)
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, freeFixture.server.id),
        eq(voiceDictationQuotaBuckets.userId, freeFixture.member.id),
      ));
    assert.equal(afterRefund?.permitCount, 2, "failed upstream call must refund reserved permit");
    assert.equal(afterRefund?.meteredSeconds, 2 * VOICE_DICTATION_PERMIT_METERED_SECONDS);

    // 3. Paid server gets the paid daily permit limit (1200)
    fake.setFail(null);
    const paid = await postPermit(app.baseUrl, paidFixture.server.id, paidFixture.member.email, { language: "en" });
    assert.equal(paid.status, 201);
    const paidBody = await paid.json() as typeof body1;
    assert.equal(paidBody.quota.used, 1);
    assert.equal(paidBody.quota.limit, VOICE_DICTATION_DAILY_PERMIT_LIMITS.paid);
    assert.equal(paidBody.quota.remaining, VOICE_DICTATION_DAILY_PERMIT_LIMITS.paid - 1);
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits enforces daily quota and burst rate limit", async ({ app }) => {
  const f = await seed({ plan: "free" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    // Pre-fill member's bucket to the free daily limit (240)
    const today = new Date().toISOString().slice(0, 10);
    await getDb().insert(voiceDictationQuotaBuckets).values({
      id: randomUUID(),
      serverId: f.server.id,
      userId: f.member.id,
      bucketDate: today,
      permitCount: VOICE_DICTATION_DAILY_PERMIT_LIMITS.free,
      meteredSeconds: VOICE_DICTATION_DAILY_PERMIT_LIMITS.free * VOICE_DICTATION_PERMIT_METERED_SECONDS,
    });
    const exhausted = await postPermit(app.baseUrl, f.server.id, f.member.email, {});
    assert.equal(exhausted.status, 429);
    assert.ok(Number(exhausted.headers.get("retry-after")) >= 1);
    const exhaustedBody = await exhausted.json() as {
      code: string;
      details: { used: number; limit: number; resetsAt: string };
    };
    assert.equal(exhaustedBody.code, "dictation_quota_exceeded");
    assert.equal(exhaustedBody.details.used, VOICE_DICTATION_DAILY_PERMIT_LIMITS.free);
    assert.equal(exhaustedBody.details.limit, VOICE_DICTATION_DAILY_PERMIT_LIMITS.free);
    assert.ok(!Number.isNaN(Date.parse(exhaustedBody.details.resetsAt)));
    assert.equal(fake.calls.length, 0, "quota refusal must not call holt-live");

    // Burst rate limit: owner can issue VOICE_DICTATION_BURST_LIMIT.max (10) in 60s, 11th gets 429 dictation_rate_limited
    for (let i = 0; i < VOICE_DICTATION_BURST_LIMIT.max; i += 1) {
      const ok = await postPermit(app.baseUrl, f.server.id, f.owner.email, {});
      assert.equal(ok.status, 201, `permit ${i + 1} should succeed`);
    }
    const burstBlocked = await postPermit(app.baseUrl, f.server.id, f.owner.email, {});
    assert.equal(burstBlocked.status, 429);
    assert.ok(Number(burstBlocked.headers.get("retry-after")) >= 1);
    assert.equal((await burstBlocked.json() as { code: string }).code, "dictation_rate_limited");
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits assembles visible conversation hotwords & context and never leaks inaccessible private channels", async ({ app }) => {
  const f = await seed({ plan: "pro" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    const db = getDb();
    // 1. Public channel visible to member
    const publicChannelId = randomUUID();
    await db.insert(channels).values({
      id: publicChannelId,
      serverId: f.server.id,
      name: "dictation-lab",
      type: "channel",
    });
    await db.insert(channelHumans).values([
      { channelId: publicChannelId, userId: f.owner.id },
      { channelId: publicChannelId, userId: f.member.id },
    ]);
    await db.insert(messages).values([
      {
        channelId: publicChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "chat",
        content: "Let us verify Soniox dictation latency.",
      },
      {
        channelId: publicChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "chat",
        content: "Retracted secret phrase should never appear.",
        deletedAt: new Date(),
      },
      {
        channelId: publicChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "system",
        content: "System notice should not appear.",
      },
    ]);
    await db.insert(tasks).values([
      {
        channelId: publicChannelId,
        taskNumber: 1,
        title: "ShipComposerSTT",
        status: "in_progress",
        createdByType: "user",
        createdById: f.owner.id,
      },
      {
        channelId: publicChannelId,
        taskNumber: 2,
        title: "FinishedOldTask",
        status: "done",
        createdByType: "user",
        createdById: f.owner.id,
      },
    ]);

    // 2. Private channel ONLY owner can access (member is NOT a member)
    const privateChannelId = randomUUID();
    await db.insert(channels).values({
      id: privateChannelId,
      serverId: f.server.id,
      name: "secret-exec-room",
      type: "private",
    });
    await db.insert(channelHumans).values({ channelId: privateChannelId, userId: f.owner.id });
    await db.insert(messages).values({
      channelId: privateChannelId,
      senderType: "user",
      senderId: f.owner.id,
      messageType: "chat",
      content: "Confidential acquisition codename: ObsidianVault.",
    });
    await db.insert(tasks).values({
      channelId: privateChannelId,
      taskNumber: 1,
      title: "SecretDeal",
      status: "todo",
      createdByType: "user",
      createdById: f.owner.id,
    });

    // Accessible channel: includes conversation hotwords + structured context (excluding deleted/system/done)
    const visibleRes = await postPermit(app.baseUrl, f.server.id, f.member.email, { channelId: publicChannelId });
    assert.equal(visibleRes.status, 201);
    const visibleBody = await visibleRes.json() as { context?: VoiceDictationContext };
    const visibleHot = fake.calls[0]?.hot ?? {};
    assert.equal(visibleHot.Raft, 4);
    assert.equal(visibleHot["dictation-lab"], 5);
    assert.equal(visibleHot.ShipComposerSTT, 3);
    assert.equal(visibleHot.FinishedOldTask, undefined);
    assert.ok(visibleBody.context, "accessible channel should return structured context");
    assert.deepEqual(fake.calls[0]?.context, visibleBody.context);
    assert.ok(visibleBody.context.text?.includes("Soniox dictation latency"));
    assert.ok(!visibleBody.context.text?.includes("Retracted secret phrase"));
    assert.ok(!visibleBody.context.text?.includes("System notice"));
    assert.ok(visibleBody.context.general?.some((g) => g.key === "channel" && g.value === "#dictation-lab"));
    assert.ok(visibleBody.context.general?.some((g) => g.key === "task" && g.value === "ShipComposerSTT"));
    assert.ok(!visibleBody.context.general?.some((g) => g.value === "FinishedOldTask"));

    // Inaccessible private channel: falls back to fixed glossary ONLY, zero private data leaked
    const deniedRes = await postPermit(app.baseUrl, f.server.id, f.member.email, { channelId: privateChannelId });
    assert.equal(deniedRes.status, 201);
    const deniedBody = await deniedRes.json() as { context?: VoiceDictationContext };
    const deniedHot = fake.calls[1]?.hot ?? {};
    assert.equal(Object.keys(deniedHot).length, VOICE_DICTATION_FIXED_GLOSSARY.length);
    assert.equal(deniedHot["secret-exec-room"], undefined);
    assert.equal(deniedHot.SecretDeal, undefined);
    assert.equal(deniedBody.context, undefined);
    assert.equal(fake.calls[1]?.context, undefined);

    // 3. DM: includes full visible DM context & tasks (per artin card c8e7bcc6), while never leaking to non-participants
    const dmChannelId = randomUUID();
    await db.insert(channels).values({
      id: dmChannelId,
      serverId: f.server.id,
      name: `dm-${dmChannelId.slice(0, 8)}`,
      type: "dm",
    });
    await db.insert(channelHumans).values([
      { channelId: dmChannelId, userId: f.owner.id },
      { channelId: dmChannelId, userId: f.member.id },
    ]);
    await db.insert(messages).values({
      channelId: dmChannelId,
      senderType: "user",
      senderId: f.owner.id,
      messageType: "chat",
      content: "DM follow-up about Soniox streaming.",
    });
    await db.insert(tasks).values({
      channelId: dmChannelId,
      taskNumber: 1,
      title: "DmFollowUpTask",
      status: "todo",
      createdByType: "user",
      createdById: f.owner.id,
    });

    const dmRes = await postPermit(app.baseUrl, f.server.id, f.member.email, { channelId: dmChannelId });
    assert.equal(dmRes.status, 201);
    const dmBody = await dmRes.json() as { context?: VoiceDictationContext };
    const dmHot = fake.calls[2]?.hot ?? {};
    assert.equal(dmHot.Raft, 4);
    assert.equal(dmHot["dict-owner"], 5);
    assert.equal(dmHot.DmFollowUpTask, 3);
    assert.ok(dmBody.context?.text?.includes("DM follow-up about Soniox streaming."));
    assert.ok(dmBody.context?.general?.some((g) => g.key === "conversation" && g.value === "DM"));
    assert.ok(dmBody.context?.general?.some((g) => g.key === "task" && g.value === "DmFollowUpTask"));

    // 4. Renewal uses the 60 s cache, and revoking private-channel access takes effect immediately (never served from cache)
    await db.insert(channelHumans).values({ channelId: privateChannelId, userId: f.member.id });
    const grantedFirst = await postPermit(app.baseUrl, f.server.id, f.member.email, { channelId: privateChannelId });
    assert.equal(grantedFirst.status, 201);
    assert.ok((await grantedFirst.json() as { context?: VoiceDictationContext }).context?.text?.includes("ObsidianVault"));

    // Revoke membership before the 60 s cache expires -> access re-check must deny immediately
    await db.delete(channelHumans).where(and(
      eq(channelHumans.channelId, privateChannelId),
      eq(channelHumans.userId, f.member.id),
    ));
    const afterRevoke = await postPermit(app.baseUrl, f.server.id, f.member.email, { channelId: privateChannelId });
    assert.equal(afterRevoke.status, 201);
    assert.equal((await afterRevoke.json() as { context?: VoiceDictationContext }).context, undefined);
    assert.equal(fake.calls[4]?.hot?.["secret-exec-room"], undefined);
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("issueVoiceDictationPermit emits per-phase trace events with durations on both success and holt-live failure", async ({ app }) => {
  void app;
  const f = await seed({ plan: "pro" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  const events: Array<{ name: string; attrs?: TraceAttributes }> = [];
  const fakeSpan = {
    context: { traceId: "0".repeat(32), spanId: "0".repeat(16) },
    addEvent(name: string, attrs?: TraceAttributes) {
      events.push({ name, attrs });
    },
    setAttrs() {},
    end() {},
  } as unknown as ActiveSpan;

  try {
    const okResult = await runWithTraceSpan(fakeSpan, () =>
      issueVoiceDictationPermit({ serverId: asServerId(f.server.id), userId: f.member.id }),
    );
    assert.equal(okResult.ok, true);
    const byName = new Map(events.map((e) => [e.name, e.attrs]));
    for (const phase of [
      "voice.dictation.permit.flag_checked",
      "voice.dictation.permit.role_checked",
      "voice.dictation.permit.burst_checked",
      "voice.dictation.permit.entitlement_loaded",
      "voice.dictation.permit.quota_reserved",
      "voice.dictation.permit.context_loaded",
      "voice.dictation.permit.holt_live_called",
    ]) {
      const attrs = byName.get(phase);
      assert.ok(attrs, `missing trace phase event ${phase}`);
      assert.equal(typeof attrs.duration_ms, "number", `${phase}.duration_ms`);
    }
    assert.equal(byName.get("voice.dictation.permit.holt_live_called")?.ok, true);
    assert.equal(byName.get("voice.dictation.permit.holt_live_called")?.status, 200);

    // Failed holt-live call still emits holt_live_called with status + code + duration_ms.
    events.length = 0;
    fake.setFail(new HoltLiveError(502, "E_UPSTREAM"));
    const failResult = await runWithTraceSpan(fakeSpan, () =>
      issueVoiceDictationPermit({ serverId: asServerId(f.server.id), userId: f.member.id }),
    );
    assert.equal(failResult.ok, false);
    const failedHolt = events.find((e) => e.name === "voice.dictation.permit.holt_live_called")?.attrs;
    assert.ok(failedHolt);
    assert.equal(failedHolt.ok, false);
    assert.equal(failedHolt.status, 502);
    assert.equal(failedHolt.holt_code, "E_UPSTREAM");
    assert.equal(typeof failedHolt.duration_ms, "number");

    // Entitlement read throws with no channelId: rejects cleanly with zero unhandledRejections.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await assert.rejects(
        () => issueVoiceDictationPermit({
          serverId: asServerId(f.server.id),
          userId: f.member.id,
          loadEntitlement: async () => { throw new Error("entitlement boom"); },
        }),
        /entitlement boom/,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(unhandled.length, 0, "derived plan promise must not emit unhandledRejection");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits (v: 2) delegates daily quota to holt-live, omits context/ttlMs, and fails closed without breaking v1", async ({ app }) => {
  const freeFixture = await seed({ plan: "free" });
  const paidFixture = await seed({ plan: "pro" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    const db = getDb();
    const publicChannelId = randomUUID();
    await db.insert(channels).values({
      id: publicChannelId,
      serverId: freeFixture.server.id,
      name: "v2-dictation",
      type: "channel",
    });
    await db.insert(channelHumans).values({ channelId: publicChannelId, userId: freeFixture.member.id });
    await db.insert(messages).values({
      channelId: publicChannelId,
      senderType: "user",
      senderId: freeFixture.owner.id,
      messageType: "chat",
      content: "Verify holt-live v2 server-side context.",
    });

    // 1. Free server v: 2 passes serverId quotaScope, 7200 s daily limit, 600 s session cap, refine="both",
    //    and context/hot to holt-live while returning NO context and NO ttlMs to the client, and zero DB quota writes.
    const freeRes = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, {
      v: 2,
      language: "zh",
      channelId: publicChannelId,
    });
    assert.equal(freeRes.status, 201, await freeRes.clone().text());
    assert.equal(freeRes.headers.get("cache-control"), "no-store");
    const freeBody = await freeRes.json() as VoiceDictationV2PermitIssued & Record<string, unknown>;
    assert.equal(freeBody.permit, "hv2_v2_permit_1");
    assert.equal(freeBody.url, "wss://live.holt.test/v1/stream");
    assert.equal(freeBody.maxDurationSeconds, VOICE_DICTATION_SESSION_MAX_SECONDS);
    assert.ok(!Number.isNaN(Date.parse(freeBody.expiresAt)));
    assert.equal(freeBody.quota.usedSeconds, 120);
    assert.equal(freeBody.quota.limitSeconds, VOICE_DICTATION_DAILY_SECONDS_LIMITS.free);
    assert.equal(freeBody.quota.remainingSeconds, VOICE_DICTATION_DAILY_SECONDS_LIMITS.free - 120);
    assert.equal("context" in freeBody, false, "v2 response must not echo context to client");
    assert.equal("ttlMs" in freeBody, false, "v2 response must not include ttlMs");

    assert.equal(fake.v2Calls.length, 1);
    assert.equal(fake.v2Calls[0]?.sub, freeFixture.member.id);
    assert.equal(fake.v2Calls[0]?.quotaScope, freeFixture.server.id);
    assert.equal(fake.v2Calls[0]?.dailyLimitSeconds, VOICE_DICTATION_DAILY_SECONDS_LIMITS.free);
    assert.equal(fake.v2Calls[0]?.maxDurationMs, VOICE_DICTATION_SESSION_MAX_SECONDS * 1000);
    assert.equal(fake.v2Calls[0]?.refine, "both");
    assert.equal(fake.v2Calls[0]?.language, "zh");
    assert.ok(fake.v2Calls[0]?.context?.text?.includes("Verify holt-live v2 server-side context."));

    const v2Buckets = await db
      .select()
      .from(voiceDictationQuotaBuckets)
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, freeFixture.server.id),
        eq(voiceDictationQuotaBuckets.userId, freeFixture.member.id),
      ));
    assert.equal(v2Buckets.length, 0, "v2 must not write voice_dictation_quota_buckets");

    // 2. Paid server passes 36,000 s daily allowance and its own serverId quotaScope.
    const paidRes = await postPermit(app.baseUrl, paidFixture.server.id, paidFixture.member.email, { v: 2 });
    assert.equal(paidRes.status, 201);
    const paidBody = await paidRes.json() as VoiceDictationV2PermitIssued;
    assert.equal(paidBody.quota.limitSeconds, VOICE_DICTATION_DAILY_SECONDS_LIMITS.paid);
    assert.equal(fake.v2Calls[1]?.quotaScope, paidFixture.server.id);
    assert.equal(fake.v2Calls[1]?.dailyLimitSeconds, VOICE_DICTATION_DAILY_SECONDS_LIMITS.paid);

    // 3. Fail-open degraded 180 s permit passes through cleanly.
    fake.setV2Degraded(true);
    const degradedRes = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, { v: 2 });
    assert.equal(degradedRes.status, 201);
    const degradedBody = await degradedRes.json() as VoiceDictationV2PermitIssued;
    assert.equal(degradedBody.maxDurationSeconds, 180);
    assert.equal(degradedBody.quota.remainingSeconds, 180);
    fake.setV2Degraded(false);

    // 4. holt-live 429 E_QUOTA maps to 429 dictation_quota_exceeded with seconds details + Retry-After.
    const futureReset = new Date(Date.now() + 7200_000).toISOString();
    fake.setV2Fail(new HoltLiveDictationQuotaError({
      usedSeconds: 7200,
      limitSeconds: 7200,
      remainingSeconds: 0,
      resetsAt: futureReset,
    }));
    const quotaRes = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, { v: 2 });
    assert.equal(quotaRes.status, 429);
    assert.ok(Number(quotaRes.headers.get("retry-after")) >= 1);
    const quotaBody = await quotaRes.json() as {
      code: string;
      details: { usedSeconds: number; limitSeconds: number; resetsAt: string };
    };
    assert.equal(quotaBody.code, "dictation_quota_exceeded");
    assert.deepEqual(quotaBody.details, {
      usedSeconds: 7200,
      limitSeconds: 7200,
      resetsAt: futureReset,
    });

    // 5. Pre-v2 holt-live rejection (400 / v2_unsupported) returns 503 on v: 2 while v: 1 keeps working.
    fake.setV2Fail(new HoltLiveError(200, "v2_unsupported"));
    const unsupportedRes = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, { v: 2 });
    assert.equal(unsupportedRes.status, 503);
    assert.equal((await unsupportedRes.json() as { code: string }).code, "voice_dictation_unavailable");

    const v1Fallback = await postPermit(app.baseUrl, freeFixture.server.id, freeFixture.member.email, { v: 1 });
    assert.equal(v1Fallback.status, 201);
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits overrides stream URL with HOLT_LIVE_PUBLIC_STREAM_URL only when dictation_via_raft_edge_v0 is enabled for the Server", async ({ app }) => {
  const edgeFixture = await seed({ plan: "free" });
  const directFixture = await seed({ plan: "free" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  const previousPublicUrl = process.env.HOLT_LIVE_PUBLIC_STREAM_URL;
  try {
    const edgeUrl = "wss://api.raft.build/live/v1/stream";
    process.env.HOLT_LIVE_PUBLIC_STREAM_URL = edgeUrl;

    // 1. Env var set, but flag row absent (default off): returns holt-live direct URL for v2 and v1.
    const beforeFlagV2 = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 2 });
    assert.equal(beforeFlagV2.status, 201);
    assert.equal((await beforeFlagV2.json() as VoiceDictationV2PermitIssued).url, "wss://live.holt.test/v1/stream");

    const beforeFlagV1 = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 1 });
    assert.equal(beforeFlagV1.status, 201);
    assert.equal((await beforeFlagV1.json() as { url: string }).url, "wss://live.holt.test/v1/stream");

    // 2. Enable dictation_via_raft_edge_v0 ONLY for edgeFixture.server (default off globally).
    await getDb().insert(featureFlags)
      .values({ key: VOICE_DICTATION_VIA_RAFT_EDGE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
      .onConflictDoNothing();
    await getDb().insert(featureFlagRules).values({
      id: randomUUID(),
      flagKey: VOICE_DICTATION_VIA_RAFT_EDGE_FLAG_KEY,
      stage: "server",
      priority: 0,
      decision: "allow",
      values: [edgeFixture.server.id],
    });

    const onEdgeV2 = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 2 });
    assert.equal(onEdgeV2.status, 201);
    assert.equal((await onEdgeV2.json() as VoiceDictationV2PermitIssued).url, edgeUrl);

    const onEdgeV1 = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 1 });
    assert.equal(onEdgeV1.status, 201);
    assert.equal((await onEdgeV1.json() as { url: string }).url, edgeUrl);

    // Other server without allow rule stays on direct holt-live URL.
    const otherServerV2 = await postPermit(app.baseUrl, directFixture.server.id, directFixture.member.email, { v: 2 });
    assert.equal(otherServerV2.status, 201);
    assert.equal((await otherServerV2.json() as VoiceDictationV2PermitIssued).url, "wss://live.holt.test/v1/stream");

    // 3. Flag ON, but env var unset (or invalid): fails safe to holt-live direct URL.
    delete process.env.HOLT_LIVE_PUBLIC_STREAM_URL;
    const unsetEnvRes = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 2 });
    assert.equal(unsetEnvRes.status, 201);
    assert.equal((await unsetEnvRes.json() as VoiceDictationV2PermitIssued).url, "wss://live.holt.test/v1/stream");

    process.env.HOLT_LIVE_PUBLIC_STREAM_URL = "https://api.raft.build/not-wss";
    const invalidEnvRes = await postPermit(app.baseUrl, edgeFixture.server.id, edgeFixture.member.email, { v: 2 });
    assert.equal(invalidEnvRes.status, 201);
    assert.equal((await invalidEnvRes.json() as VoiceDictationV2PermitIssued).url, "wss://live.holt.test/v1/stream");
  } finally {
    if (previousPublicUrl === undefined) delete process.env.HOLT_LIVE_PUBLIC_STREAM_URL;
    else process.env.HOLT_LIVE_PUBLIC_STREAM_URL = previousPublicUrl;
    setHoltLiveDictationClientForTests(undefined);
  }
});

test("POST /api/voice/dictation/permits (v: 2) includes visible thread root and task source messages while filtering deleted/agentOnly/expired roots", async ({ app }) => {
  const f = await seed({ plan: "free" });
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    const db = getDb();
    const parentChannelId = randomUUID();
    await db.insert(channels).values({
      id: parentChannelId,
      serverId: f.server.id,
      name: "voice-context-threads",
      type: "channel",
    });
    await db.insert(channelHumans).values([
      { channelId: parentChannelId, userId: f.owner.id },
      { channelId: parentChannelId, userId: f.member.id },
    ]);

    // 1. Thread with a visible root message and 1 reply: context.text has root before reply.
    const visibleRootId = randomUUID();
    await db.insert(messages).values({
      id: visibleRootId,
      channelId: parentChannelId,
      senderType: "user",
      senderId: f.owner.id,
      messageType: "chat",
      content: "Parent topic: DictationQuota S3 failover.",
    });
    const visibleThreadId = randomUUID();
    await db.insert(channels).values({
      id: visibleThreadId,
      serverId: f.server.id,
      name: "thread-visible",
      type: "thread",
      parentMessageId: visibleRootId,
    });
    await db.insert(messages).values({
      channelId: visibleThreadId,
      senderType: "user",
      senderId: f.member.id,
      messageType: "chat",
      content: "Reply verifying tail truncation.",
    });

    const threadRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: visibleThreadId,
    });
    assert.equal(threadRes.status, 201);
    const threadText = fake.v2Calls[0]?.context?.text ?? "";
    const rootPos = threadText.indexOf("Parent topic: DictationQuota S3 failover.");
    const replyPos = threadText.indexOf("Reply verifying tail truncation.");
    assert.ok(rootPos >= 0, "thread context must include parent root message");
    assert.ok(replyPos > rootPos, "thread root message must precede replies chronologically");

    // 2. Deleted, agentOnly, and beyond-historyCutoff root messages must NEVER leak.
    const deletedRootId = randomUUID();
    const agentOnlyRootId = randomUUID();
    const expiredRootId = randomUUID();
    await db.insert(messages).values([
      {
        id: deletedRootId,
        channelId: parentChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "chat",
        content: "DeletedRootSecretPhrase",
        deletedAt: new Date(),
      },
      {
        id: agentOnlyRootId,
        channelId: parentChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "chat",
        content: "AgentOnlyRootSecretPhrase",
        agentOnly: true,
      },
      {
        id: expiredRootId,
        channelId: parentChannelId,
        senderType: "user",
        senderId: f.owner.id,
        messageType: "chat",
        content: "ExpiredHistoryCutoffPhrase",
        createdAt: new Date(Date.now() - 400 * 86_400_000),
      },
    ]);

    for (const [label, rootId, forbidden] of [
      ["deleted", deletedRootId, "DeletedRootSecretPhrase"],
      ["agentOnly", agentOnlyRootId, "AgentOnlyRootSecretPhrase"],
      ["expired", expiredRootId, "ExpiredHistoryCutoffPhrase"],
    ] as const) {
      const tid = randomUUID();
      await db.insert(channels).values({
        id: tid,
        serverId: f.server.id,
        name: `thread-${label}`,
        type: "thread",
        parentMessageId: rootId,
      });
      await db.insert(messages).values({
        channelId: tid,
        senderType: "user",
        senderId: f.member.id,
        messageType: "chat",
        content: `VisibleReplyFor_${label}`,
      });
      const res = await postPermit(app.baseUrl, f.server.id, f.member.email, { v: 2, channelId: tid });
      assert.equal(res.status, 201);
      const sentText = fake.v2Calls.at(-1)?.context?.text ?? "";
      assert.ok(sentText.includes(`VisibleReplyFor_${label}`), `${label} thread should still include visible replies`);
      assert.ok(!sentText.includes(forbidden), `${label} root message must never leak into dictation context`);
    }

    // 3. Task conversation includes sourceMessageId content and ranks currentTaskTitle ahead of members.
    const taskId = randomUUID();
    await db.insert(tasks).values({
      id: taskId,
      channelId: parentChannelId,
      taskNumber: 77,
      title: "PrioritizedTaskVocab",
      status: "in_progress",
      sourceMessageId: visibleRootId,
      createdByType: "user",
      createdById: f.owner.id,
    });
    const taskChannelId = randomUUID();
    await db.insert(channels).values({
      id: taskChannelId,
      serverId: f.server.id,
      name: "task-77",
      type: "task",
      parentChannelId,
      taskId,
    });

    const taskRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: taskChannelId,
    });
    assert.equal(taskRes.status, 201);
    const taskCall = fake.v2Calls.at(-1);
    assert.ok(taskCall?.context?.text?.includes("Parent topic: DictationQuota S3 failover."));
    const terms = taskCall?.context?.terms ?? [];
    assert.ok(terms.includes("PrioritizedTaskVocab"));
    assert.ok(terms.indexOf("PrioritizedTaskVocab") < terms.indexOf("dict-member"));

    // 4. Thread under a private channel the caller cannot access leaks zero context or root text.
    const privateParentId = randomUUID();
    await db.insert(channels).values({
      id: privateParentId,
      serverId: f.server.id,
      name: "private-thread-parent",
      type: "private",
    });
    await db.insert(channelHumans).values({ channelId: privateParentId, userId: f.owner.id });
    const privateRootId = randomUUID();
    await db.insert(messages).values({
      id: privateRootId,
      channelId: privateParentId,
      senderType: "user",
      senderId: f.owner.id,
      messageType: "chat",
      content: "PrivateThreadRootSecret",
    });
    const privateThreadId = randomUUID();
    await db.insert(channels).values({
      id: privateThreadId,
      serverId: f.server.id,
      name: "thread-private",
      type: "thread",
      parentMessageId: privateRootId,
    });
    const deniedThreadRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: privateThreadId,
    });
    assert.equal(deniedThreadRes.status, 201);
    assert.equal(fake.v2Calls.at(-1)?.context, undefined);
    assert.equal(Object.keys(fake.v2Calls.at(-1)?.hot ?? {}).length, VOICE_DICTATION_FIXED_GLOSSARY.length);

    // 5. Task on a public channel whose sourceMessageId points into an inaccessible private channel
    //    must keep visible task replies while dropping the inaccessible source message text (Tenny follow-up on #17188).
    const crossTaskId = randomUUID();
    await db.insert(tasks).values({
      id: crossTaskId,
      channelId: parentChannelId,
      taskNumber: 78,
      title: "CrossChannelSourceTask",
      status: "in_progress",
      sourceMessageId: privateRootId,
      createdByType: "user",
      createdById: f.owner.id,
    });
    const crossTaskChannelId = randomUUID();
    await db.insert(channels).values({
      id: crossTaskChannelId,
      serverId: f.server.id,
      name: "task-78",
      type: "task",
      parentChannelId,
      taskId: crossTaskId,
    });
    await db.insert(messages).values({
      channelId: crossTaskChannelId,
      senderType: "user",
      senderId: f.member.id,
      messageType: "chat",
      content: "VisibleTaskConversationReply",
    });
    const crossTaskRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: crossTaskChannelId,
    });
    assert.equal(crossTaskRes.status, 201);
    const crossTaskText = fake.v2Calls.at(-1)?.context?.text ?? "";
    assert.ok(crossTaskText.includes("VisibleTaskConversationReply"));
    assert.ok(!crossTaskText.includes("PrivateThreadRootSecret"), "inaccessible task source message must never leak");
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});

async function enableSampleFlag(serverId: string) {
  await getDb().insert(featureFlags)
    .values({ key: VOICE_FEEDBACK_SAMPLE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function postFeedback(baseUrl: string, serverId: string, email: string, body: unknown) {
  return fetch(`${baseUrl}/api/voice/dictation/feedback`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await tokenForHuman(email)}`,
      "X-Server-Id": serverId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("POST /api/voice/dictation/feedback enforces session ownership, injects authoritative trace/source, strips samples off-flag, and never logs text", async ({ app }) => {
  const f = await seed();
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  try {
    // 1. Mint a v2 permit for f.member so server records ownership for sessionId = permit.jti.
    const permitRes = await postPermit(app.baseUrl, f.server.id, f.member.email, { v: 2 });
    assert.equal(permitRes.status, 201);
    const permitBody = await permitRes.json() as VoiceDictationV2PermitIssued;
    assert.ok(permitBody.sessionId);
    assert.equal(permitBody.streamUrlSource, "direct");
    const sessionId = permitBody.sessionId!;

    // 2. Reject invalid payloads & spoofed server-authoritative fields.
    for (const bad of [
      { sessionId },
      { sessionId, rating: "good", traceId: "a".repeat(32) },
      { sessionId, clientMetrics: { sentAsIs: true, streamUrlSource: "raft_edge" } },
      { sessionId, rating: "bad", sample: { consent: false, raw: "a", refined: "b" } },
    ]) {
      const res = await postFeedback(app.baseUrl, f.server.id, f.member.email, bad);
      assert.equal(res.status, 400);
    }

    // 3. Another member on the same server cannot submit for f.member's sessionId; guest/outsider rejected.
    const otherMemberRes = await postFeedback(app.baseUrl, f.server.id, f.owner.email, {
      sessionId,
      rating: "bad",
    });
    assert.equal(otherMemberRes.status, 404);
    assert.equal((await otherMemberRes.json() as { code: string }).code, "voice_session_not_found");

    const guestRes = await postFeedback(app.baseUrl, f.server.id, f.guest.email, { sessionId, rating: "bad" });
    assert.equal(guestRes.status, 404);
    const outsiderRes = await postFeedback(app.baseUrl, f.server.id, f.outsider.email, { sessionId, rating: "bad" });
    assert.equal(outsiderRes.status, 403);
    assert.equal(fake.feedbackCalls.length, 0);

    // 4. Owner submits numeric-only clientMetrics -> 204, server injects trace_id & stream_url_source: "direct".
    const metricsRes = await postFeedback(app.baseUrl, f.server.id, f.member.email, {
      sessionId,
      clientMetrics: {
        dictatedChars: 24,
        sentChars: 24,
        editDistance: 0,
        editRatio: 0,
        sentAsIs: true,
        abandoned: false,
        reRecorded: false,
        sentBeforeRefineDone: false,
        clientConnectMs: 140,
        clientFirstPartialMs: 390,
        clientPlatform: "web",
      },
    });
    assert.equal(metricsRes.status, 204);
    assert.equal(fake.feedbackCalls.length, 1);
    assert.equal(fake.feedbackCalls[0]!.kind, "dictation");
    assert.equal(fake.feedbackCalls[0]!.session_id, sessionId);
    assert.match(fake.feedbackCalls[0]!.trace_id ?? "", /^[0-9a-f]{32}$/);
    assert.equal(fake.feedbackCalls[0]!.client_metrics?.stream_url_source, "direct");
    assert.equal(fake.feedbackCalls[0]!.client_metrics?.sent_as_is, true);

    // 5. With voice_feedback_sample_v0 OFF, sample payload is stripped before forwarding to holt-live.
    const strippedRes = await postFeedback(app.baseUrl, f.server.id, f.member.email, {
      sessionId,
      rating: "bad",
      tags: ["wrong_word"],
      note: "PRIVATE_NOTE_MUST_NOT_TRACE",
      sample: {
        consent: true,
        raw: "PRIVATE_RAW_SAMPLE",
        refined: "PRIVATE_REFINED_SAMPLE",
        sent: "PRIVATE_SENT_SAMPLE",
      },
    });
    assert.equal(strippedRes.status, 204);
    assert.equal(fake.feedbackCalls.length, 2);
    assert.equal(fake.feedbackCalls[1]!.rating, "bad");
    assert.equal(fake.feedbackCalls[1]!.note, "PRIVATE_NOTE_MUST_NOT_TRACE");
    assert.equal(fake.feedbackCalls[1]!.sample, undefined, "sample must be stripped when voice_feedback_sample_v0 is off");

    // 6. Enable voice_feedback_sample_v0: rating === "good" still strips sample; rating === "bad" + consent forwards sample.
    await enableSampleFlag(f.server.id);
    const goodWithSample = await postFeedback(app.baseUrl, f.server.id, f.member.email, {
      sessionId,
      rating: "good",
      sample: { consent: true, raw: "a", refined: "b" },
    });
    assert.equal(goodWithSample.status, 204);
    assert.equal(fake.feedbackCalls[2]!.sample, undefined, "sample must be stripped unless rating === bad");

    const traceEvents: Array<{ name: string; attrs?: TraceAttributes }> = [];
    const span = {
      context: { traceId: "11111111222222223333333344444444", spanId: "1234567890abcdef" },
      addEvent(name: string, attrs?: TraceAttributes) { traceEvents.push({ name, attrs }); },
      setAttrs() {},
      end() {},
    } as unknown as ActiveSpan;
    await runWithTraceSpan(span, async () => {
      const badWithSample = await postFeedback(app.baseUrl, f.server.id, f.member.email, {
        sessionId,
        rating: "bad",
        tags: ["bad_refine", "bad_refine"],
        note: "SUPER_SECRET_USER_NOTE",
        sample: {
          consent: true,
          raw: "SUPER_SECRET_RAW",
          refined: "SUPER_SECRET_REFINED",
          sent: "SUPER_SECRET_SENT",
        },
      });
      assert.equal(badWithSample.status, 204);
    });
    assert.deepEqual(fake.feedbackCalls[3]!.tags, ["bad_refine"]);
    assert.deepEqual(fake.feedbackCalls[3]!.sample, {
      consent: true,
      raw: "SUPER_SECRET_RAW",
      refined: "SUPER_SECRET_REFINED",
      sent: "SUPER_SECRET_SENT",
    });
    const serializedTraces = JSON.stringify(traceEvents);
    assert.ok(!serializedTraces.includes("SUPER_SECRET_"), "note and sample text must never appear in Raft traces");

    // 7. Under RAFT_PRIVACY_MODE=on, the server refuses before forwarding anything to holt-live.
    const callsBeforePrivacy = fake.feedbackCalls.length;
    setPrivacyModeForTest(true);
    try {
      const privacyRes = await postFeedback(app.baseUrl, f.server.id, f.member.email, {
        sessionId,
        rating: "bad",
        clientMetrics: { sentAsIs: false },
      });
      assert.equal(privacyRes.status, 503);
      assert.equal((await privacyRes.json() as { code: string }).code, "voice_feedback_unavailable");
      assert.equal(fake.feedbackCalls.length, callsBeforePrivacy, "nothing must reach holt-live when privacy mode is on");
    } finally {
      setPrivacyModeForTest(false);
    }

    // 8. Upstream holt-live failure maps to 503 voice_feedback_unavailable.
    fake.setFeedbackFail(new HoltLiveError(502, "E_UPSTREAM"));
    const failRes = await postFeedback(app.baseUrl, f.server.id, f.member.email, { sessionId, rating: "bad" });
    assert.equal(failRes.status, 503);
    assert.equal((await failRes.json() as { code: string }).code, "voice_feedback_unavailable");

    // 9. Per-session update cap (>8 requests for same session) returns 429 with Retry-After.
    fake.setFeedbackFail(null);
    let saw429 = false;
    for (let i = 0; i < 10; i += 1) {
      const res = await postFeedback(app.baseUrl, f.server.id, f.member.email, { sessionId, rating: "good" });
      if (res.status === 429) {
        saw429 = true;
        assert.equal((await res.json() as { code: string }).code, "voice_feedback_rate_limited");
        assert.ok(Number(res.headers.get("retry-after")) >= 1);
        break;
      }
    }
    assert.equal(saw429, true, "expected per-session feedback cap to trigger 429");
  } finally {
    setPrivacyModeForTest(false);
    setHoltLiveDictationClientForTests(undefined);
    resetVoiceFeedbackStateForTests();
  }
});

test("POST /api/voice/dictation/permits normalizes oversized draftBefore/draftAfter/contactHints without 400, handles global/denied scopes, and leaks zero content to traces/logs (#wg-call:#9, #wg-call:#19)", async ({ app }) => {
  const f = await seed();
  const fake = fakeDictationClient();
  setHoltLiveDictationClientForTests(fake.client);
  const db = getDb();

  // Seed a private channel accessible only to owner (denied for member).
  const privateChannelId = randomUUID();
  await db.insert(channels).values({
    id: privateChannelId,
    serverId: f.server.id,
    name: "secret-boardroom",
    type: "private",
  });
  await db.insert(channelHumans).values({ channelId: privateChannelId, userId: f.owner.id });
  await db.insert(messages).values({
    channelId: privateChannelId,
    senderType: "user",
    senderId: f.owner.id,
    messageType: "chat",
    content: "TopSecretBoardroomMessage",
  });

  // Seed an accessible public channel with a recent message and extra members.
  const publicChannelId = randomUUID();
  await db.insert(channels).values({
    id: publicChannelId,
    serverId: f.server.id,
    name: "wg-call",
    type: "channel",
  });
  await db.insert(channelHumans).values([
    { channelId: publicChannelId, userId: f.owner.id },
    { channelId: publicChannelId, userId: f.member.id },
  ]);
  await db.insert(messages).values({
    channelId: publicChannelId,
    senderType: "user",
    senderId: f.owner.id,
    messageType: "chat",
    content: "Aligning draftBefore, draftAfter, and contactHints contract.",
  });

  try {
    // 1. Oversized draftBefore (> 500 code points, control chars, astral emoji),
    //    oversized draftAfter (> 200 code points, leading newline, astral emoji), and
    //    oversized contactHints (> 20 items, > 64 code points, multiline, case dupes)
    //    MUST return 201 (NEVER 400) and forward normalized snake_case fields on v2.
    const emojiTail = `${"😀".repeat(490)}tail_end_0`; // 500 code points exactly
    const oversizedDraft = `OLD_PREFIX_${"x".repeat(400)}\u0000\u200B${emojiTail}`;
    const emojiHeadAfter = `\nhead_000${"😀".repeat(191)}`; // 200 code points exactly, preserving leading \n
    const oversizedDraftAfter = `\r${emojiHeadAfter}\u0000\u200B${"y".repeat(300)}`;
    const oversizedHints = [
      "  HintOne\nLine2\u200B ",
      "hintone line2",
      "z".repeat(65),
      ...Array.from({ length: 25 }, (_, i) => `ContactHint_${String(i + 2).padStart(2, "0")}`),
    ];

    const v2Res = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: publicChannelId,
      draftBefore: oversizedDraft,
      draftAfter: oversizedDraftAfter,
      contactHints: oversizedHints,
    });
    assert.equal(v2Res.status, 201, await v2Res.clone().text());
    const v2Call = fake.v2Calls.at(-1);
    assert.ok(v2Call?.context);
    assert.equal(v2Call.context.draft_before, emojiTail);
    assert.equal(Array.from(v2Call.context.draft_before ?? "").length, 500);
    assert.equal(v2Call.context.draft_after, emojiHeadAfter);
    assert.equal(Array.from(v2Call.context.draft_after ?? "").length, 200);
    assert.equal(v2Call.context.contact_hints?.length, 20);
    assert.equal(v2Call.context.contact_hints?.[0], "HintOne Line2");
    assert.equal(v2Call.context.contact_hints?.some((h) => h.length > 64), false);
    assert.equal(v2Call.hot?.["HintOne Line2"], 4);

    // 2. Global scope (no channelId) and denied scope (private channel) STILL attach
    //    caller draft_before, draft_after & contact_hints and merge contactHints into hot,
    //    with zero unauthorized channel data leaked.
    const globalRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      draftBefore: "Global draft prefix",
      draftAfter: "方案有没有问题",
      contactHints: ["GlobalPeer"],
    });
    assert.equal(globalRes.status, 201);
    const globalCall = fake.v2Calls.at(-1);
    assert.equal(globalCall?.context?.draft_before, "Global draft prefix");
    assert.equal(globalCall?.context?.draft_after, "方案有没有问题");
    assert.deepEqual(globalCall?.context?.contact_hints, ["GlobalPeer"]);
    assert.equal(globalCall?.context?.general, undefined);
    assert.equal(globalCall?.context?.text, undefined);
    assert.equal(globalCall?.hot?.GlobalPeer, 4);

    const deniedRes = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 2,
      channelId: privateChannelId,
      draftBefore: "Denied channel draft",
      draftAfter: "\nDenied channel suffix",
      contactHints: ["secret-boardroom", "LocalContactOnly"],
    });
    assert.equal(deniedRes.status, 201);
    const deniedCall = fake.v2Calls.at(-1);
    assert.equal(deniedCall?.context?.draft_before, "Denied channel draft");
    assert.equal(deniedCall?.context?.draft_after, "\nDenied channel suffix");
    assert.deepEqual(deniedCall?.context?.contact_hints, ["secret-boardroom", "LocalContactOnly"]);
    assert.equal(deniedCall?.context?.text, undefined);
    assert.equal(deniedCall?.context?.general, undefined);
    assert.equal(deniedCall?.hot?.LocalContactOnly, 4);
    assert.ok(!JSON.stringify(deniedCall).includes("TopSecretBoardroomMessage"));

    // 3. v1 permit also forwards context.draft_before, context.draft_after, and context.contact_hints.
    const v1Res = await postPermit(app.baseUrl, f.server.id, f.member.email, {
      v: 1,
      draftBefore: "V1 draft text",
      draftAfter: " V1 suffix text",
      contactHints: ["V1Peer"],
    });
    assert.equal(v1Res.status, 201);
    const v1Body = await v1Res.json() as { context?: VoiceDictationContext };
    assert.equal(v1Body.context?.draft_before, "V1 draft text");
    assert.equal(v1Body.context?.draft_after, " V1 suffix text");
    assert.deepEqual(v1Body.context?.contact_hints, ["V1Peer"]);
    assert.equal(fake.calls.at(-1)?.context?.draft_before, "V1 draft text");
    assert.equal(fake.calls.at(-1)?.context?.draft_after, " V1 suffix text");
    assert.deepEqual(fake.calls.at(-1)?.context?.contact_hints, ["V1Peer"]);

    // 4. Privacy & redaction proof: draftBefore, draftAfter, and contactHints never appear
    //    in semantic trace events, OTLP spans, ScopeDB trace rows, or console logs
    //    (tested across both success and upstream failure paths).
    const DRAFT_SENTINEL = "UNSENT_CONFIDENTIAL_DRAFT_991122";
    const DRAFT_AFTER_SENTINEL = "UNSENT_CONFIDENTIAL_AFTER_991122";
    const HINT_SENTINEL = "CONFIDENTIAL_CONTACT_991122";
    const memorySink = new MemoryTraceSink();
    const tracer = new BasicTracer({ sink: new ContentSafetyTraceSink(memorySink) });
    const capturedLogs: string[] = [];
    const origError = console.error;
    const origWarn = console.warn;
    const origLog = console.log;
    console.error = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); };
    console.warn = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); };
    console.log = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); };
    try {
      const okSpan = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
      await runWithTraceSpan(okSpan, () => issueVoiceDictationPermit({
        serverId: asServerId(f.server.id),
        userId: f.member.id,
        channelId: publicChannelId,
        version: 2,
        draftBefore: DRAFT_SENTINEL,
        draftAfter: DRAFT_AFTER_SENTINEL,
        contactHints: [HINT_SENTINEL],
      }), tracer);
      okSpan.end("ok");

      fake.setV2Fail(new HoltLiveError(502, "E_UPSTREAM"));
      const failSpan = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
      await runWithTraceSpan(failSpan, () => issueVoiceDictationPermit({
        serverId: asServerId(f.server.id),
        userId: f.member.id,
        channelId: publicChannelId,
        version: 2,
        draftBefore: DRAFT_SENTINEL,
        draftAfter: DRAFT_AFTER_SENTINEL,
        contactHints: [HINT_SENTINEL],
      }), tracer);
      failSpan.end("error");
    } finally {
      fake.setV2Fail(null);
      console.error = origError;
      console.warn = origWarn;
      console.log = origLog;
    }

    const spans = memorySink.getAllSpans();
    const otlpSpans = spans.map((s) => toOtlpSpan(s));
    const scopeDbRows = spans.flatMap((s) => traceEventRowsForSpan(s, { serviceName: "slock-server-test" }));
    const allTelemetry = JSON.stringify({
      spans,
      otlpSpans,
      scopeDbRows,
      logs: memorySink.getAllLogEvents(),
      console: capturedLogs,
    });
    assert.ok(allTelemetry.includes("voice.dictation.permit.context_loaded"));
    assert.equal(allTelemetry.includes(DRAFT_SENTINEL), false, "draftBefore must never leak into traces or logs");
    assert.equal(allTelemetry.includes(DRAFT_AFTER_SENTINEL), false, "draftAfter must never leak into traces or logs");
    assert.equal(allTelemetry.includes(HINT_SENTINEL), false, "contactHints must never leak into traces or logs");
  } finally {
    setHoltLiveDictationClientForTests(undefined);
  }
});
