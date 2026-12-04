/**
 * Composer voice dictation (#raft-feature-flag:#24): mints single-use 60 s
 * holt-live dictation permits for authenticated non-guest server members when
 * `voice_dictation_v1` is enabled on the Server.
 *
 * Metering: each issued permit is atomically counted in
 * `voice_dictation_quota_buckets` per `(server_id, user_id, UTC date)` as
 * 1 permit and 60 metered seconds (upper-bound estimate until stream-end
 * actual-seconds callbacks land). Daily limits are enforced by permit count
 * (Free vs Paid plan tier), with a short-window burst guard (10 permits / 60 s)
 * and automatic refund if holt-live fails to issue the permit.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
  VOICE_DICTATION_BURST_LIMIT,
  VOICE_DICTATION_DAILY_PERMIT_LIMITS,
  VOICE_DICTATION_DAILY_SECONDS_LIMITS,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_PERMIT_METERED_SECONDS,
  VOICE_DICTATION_SESSION_MAX_SECONDS,
  VOICE_DICTATION_VIA_RAFT_EDGE_FLAG_KEY,
  type ServerId,
  type VoiceDictationLanguage,
  type VoiceDictationPermitIssued,
  type VoiceDictationV2PermitIssued,
} from "@botiverse/raft-shared";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { voiceDictationQuotaBuckets } from "../db/schema";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { getRedis, isRedisAvailable } from "../redis";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { addTraceEvent, tracePhase } from "../tracing/semanticTrace";
import { evaluateFeatureFlag } from "./featureFlagService";
import { HoltLiveError } from "./holtLiveClient";
import {
  createHoltLiveDictationClient,
  HoltLiveDictationQuotaError,
  resolveHoltLiveDictationConfig,
  resolveHoltLivePublicStreamUrl,
  type HoltLiveDictationClient,
} from "./holtLiveDictationClient";
import { getServerBillingEntitlement } from "./planService";
import {
  buildVoiceDictationHints,
  loadVoiceDictationHints,
  resetVoiceDictationContextCacheForTests,
} from "./voiceDictationContext";
import {
  recordDictationSessionOwner,
  resetVoiceFeedbackStateForTests,
} from "./voiceFeedbackService";

let clientOverride: HoltLiveDictationClient | null | undefined;

export function getVoiceDictationClient(): HoltLiveDictationClient | null {
  if (clientOverride !== undefined) return clientOverride;
  const config = resolveHoltLiveDictationConfig();
  return config ? createHoltLiveDictationClient(config) : null;
}

function dictationClient(): HoltLiveDictationClient | null {
  return getVoiceDictationClient();
}

/** Test seam: override the holt-live dictation client (null = unconfigured; undefined = restore env). */
export function setHoltLiveDictationClientForTests(client: HoltLiveDictationClient | null | undefined): void {
  clientOverride = client;
}

const BURST_LUA = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1])) end
return { n, redis.call("TTL", KEYS[1]) }
`;

const memoryBurst = new Map<string, { count: number; resetAtMs: number }>();

/** Test seam: clear in-memory burst windows, context cache, and feedback ownership state. */
export function resetVoiceDictationRateLimitForTests(): void {
  memoryBurst.clear();
  resetVoiceDictationContextCacheForTests();
  resetVoiceFeedbackStateForTests();
}

async function checkBurstLimit(
  serverId: string,
  userId: string,
  nowMs: number,
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  const key = `voice:dictation:burst:${serverId}:${userId}`;
  const { max, windowSeconds } = VOICE_DICTATION_BURST_LIMIT;
  if (!isRedisAvailable()) {
    const existing = memoryBurst.get(key);
    const entry = existing && existing.resetAtMs > nowMs
      ? existing
      : { count: 0, resetAtMs: nowMs + windowSeconds * 1000 };
    entry.count += 1;
    memoryBurst.set(key, entry);
    if (entry.count > max) {
      return { admitted: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000)) };
    }
    return { admitted: true };
  }
  try {
    const result = await getRedis().eval(BURST_LUA, 1, key, String(windowSeconds)) as [number, number];
    const count = Number(result[0]);
    const ttlSeconds = Number(result[1]);
    if (count > max) {
      return { admitted: false, retryAfterSeconds: Math.max(1, Math.ceil(ttlSeconds > 0 ? ttlSeconds : windowSeconds)) };
    }
    return { admitted: true };
  } catch {
    // Spending upstream STT minutes: fail closed when Redis errors.
    return { admitted: false, retryAfterSeconds: windowSeconds };
  }
}

function utcDayWindow(now: Date): { bucketDate: string; resetsAt: string; secondsUntilReset: number } {
  const bucketDate = now.toISOString().slice(0, 10);
  const nextMidnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return {
    bucketDate,
    resetsAt: new Date(nextMidnightMs).toISOString(),
    secondsUntilReset: Math.max(1, Math.ceil((nextMidnightMs - now.getTime()) / 1000)),
  };
}

export type IssueVoiceDictationPermitResult =
  | { ok: true; version: 1; issued: VoiceDictationPermitIssued }
  | { ok: true; version: 2; issued: VoiceDictationV2PermitIssued }
  | { ok: false; code: "voice_dictation_disabled" }
  | { ok: false; code: "dictation_rate_limited"; retryAfterSeconds: number }
  | { ok: false; code: "dictation_quota_exceeded"; version: 1; used: number; limit: number; resetsAt: string; retryAfterSeconds: number }
  | { ok: false; code: "dictation_quota_exceeded"; version: 2; usedSeconds: number; limitSeconds: number; resetsAt: string; retryAfterSeconds: number }
  | { ok: false; code: "voice_dictation_unavailable" };

export async function issueVoiceDictationPermit(input: {
  serverId: ServerId;
  userId: string;
  language?: VoiceDictationLanguage;
  channelId?: string;
  version?: 1 | 2;
  /** Optional read-only composer text before caret; normalized per request, never cached/logged. */
  draftBefore?: string;
  /** Optional read-only composer text after caret/selection; normalized per request, never cached/logged. */
  draftAfter?: string;
  /** Optional caller-visible recent/frequent contact hints; vocabulary only, never cached/logged. */
  contactHints?: readonly string[];
  now?: Date;
  /** Test seam: override billing entitlement loader. */
  loadEntitlement?: typeof getServerBillingEntitlement;
}): Promise<IssueVoiceDictationPermitResult> {
  const { serverId, userId, language, channelId } = input;
  const draftBefore = normalizeVoiceDictationDraftBefore(input.draftBefore);
  const draftAfter = normalizeVoiceDictationDraftAfter(input.draftAfter);
  const contactHints = normalizeVoiceDictationContactHints(input.contactHints);
  const version: 1 | 2 = input.version ?? 1;
  const now = input.now ?? new Date();
  const loadEntitlement = input.loadEntitlement ?? getServerBillingEntitlement;
  const trace = (outcome: string, extra: Record<string, string | number | boolean> = {}) =>
    addTraceEvent("voice.dictation.permit", { server_id: serverId, user_id: userId, version, outcome, ...extra });

  const [flag, role] = await Promise.all([
    tracePhase(
      () => evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId }),
      (_durationMs, result) => ({
        name: "voice.dictation.permit.flag_checked",
        attrs: { enabled: result.enabled },
      }),
    ),
    tracePhase(
      () => getActorServerRoleInServer(serverId, "user", userId),
      (_durationMs, result) => ({
        name: "voice.dictation.permit.role_checked",
        attrs: { allowed: Boolean(result && result !== "guest") },
      }),
    ),
  ]);
  if (!flag.enabled) {
    trace("disabled");
    return { ok: false, code: "voice_dictation_disabled" };
  }
  if (!role || role === "guest") {
    trace("guest_refused");
    return { ok: false, code: "voice_dictation_disabled" };
  }

  const client = dictationClient();
  if (!client) {
    trace("unavailable", { reason: "not_configured" });
    return { ok: false, code: "voice_dictation_unavailable" };
  }

  // Run the cheap burst limiter before any entitlement, quota, or hint DB reads.
  const burst = await tracePhase(
    () => checkBurstLimit(serverId, userId, now.getTime()),
    (_durationMs, result) => ({
      name: "voice.dictation.permit.burst_checked",
      attrs: { admitted: result.admitted },
    }),
  );
  if (!burst.admitted) {
    trace("rate_limited");
    return { ok: false, code: "dictation_rate_limited", retryAfterSeconds: burst.retryAfterSeconds };
  }

  const db = getDb();
  const edgeFlagPromise = evaluateFeatureFlag({
    key: VOICE_DICTATION_VIA_RAFT_EDGE_FLAG_KEY,
    serverId,
    userId,
  }).catch(() => ({ enabled: false as const }));
  const entitlementPromise = tracePhase(
    () => loadEntitlement(db, serverId, now),
    (_durationMs, result) => ({
      name: "voice.dictation.permit.entitlement_loaded",
      attrs: { plan_tier: result.plan === "free" ? "free" : "paid" },
    }),
  );
  // Attach a no-op rejection handler on the derived promise so early exits in
  // loadVoiceDictationHints (e.g. no channelId) never emit an unhandledRejection
  // if entitlement loading throws.
  const planPromise = entitlementPromise.then((e) => e.plan);
  planPromise.catch(() => {});

  // Load conversation hints in parallel with entitlement and quota reserve
  // so cold context queries overlap with admission DB work (#raft-feature-flag:#24).
  const hintsPromise = tracePhase(
    () => loadVoiceDictationHints({
      serverId,
      userId,
      channelId,
      ...(draftBefore ? { draftBefore } : {}),
      ...(draftAfter ? { draftAfter } : {}),
      ...(contactHints ? { contactHints } : {}),
      plan: planPromise,
      nowMs: now.getTime(),
    }).catch((hintError) => {
      console.error("[voice] failed to load dictation context hints; falling back to fixed glossary", {
        serverId,
        userId,
        channelId,
        error: serializeErrorForLog(hintError),
      });
      return {
        ...buildVoiceDictationHints({
          hasConversation: false,
          ...(draftBefore ? { draftBefore } : {}),
          ...(draftAfter ? { draftAfter } : {}),
          ...(contactHints ? { contactHints } : {}),
        }),
        scope: "global" as const,
        cached: false,
      };
    }),
    (_durationMs, result) => ({
      name: "voice.dictation.permit.context_loaded",
      attrs: {
        scope: result.scope,
        cached: Boolean(result.cached),
        hot_count: Object.keys(result.hot).length,
        has_context: Boolean(result.context),
      },
    }),
  );

  let entitlement;
  try {
    entitlement = await entitlementPromise;
  } catch (error) {
    await hintsPromise;
    throw error;
  }

  const planTier = entitlement.plan === "free" ? "free" : "paid";
  const { bucketDate, resetsAt, secondsUntilReset } = utcDayWindow(now);
  const edgeFlag = await edgeFlagPromise;
  const edgeStreamUrl = edgeFlag.enabled ? resolveHoltLivePublicStreamUrl() : null;
  const streamUrlSource = edgeStreamUrl ? "raft_edge" : "direct";

  // Thin-client v2: holt-live owns daily seconds metering per (project, quota_scope, sub, UTC day).
  // Raft passes identity, server scope, plan daily limit, and 600 s session cap without writing quota buckets.
  if (version === 2) {
    const hints = await hintsPromise;
    const dailyLimitSeconds = VOICE_DICTATION_DAILY_SECONDS_LIMITS[planTier];
    const maxDurationMs = VOICE_DICTATION_SESSION_MAX_SECONDS * 1000;
    const holtStartedAt = Date.now();
    try {
      const minted = await client.issueDictationPermitV2({
        sub: userId,
        protocolVersion: 2,
        maxDurationMs,
        dailyLimitSeconds,
        quotaScope: serverId,
        refine: "both",
        ...(language ? { language } : {}),
        hot: hints.hot,
        ...(hints.context ? { context: hints.context } : {}),
      });
      addTraceEvent("voice.dictation.permit.holt_live_called", {
        duration_ms: Date.now() - holtStartedAt,
        version: 2,
        ok: true,
        status: 200,
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      const expiresAt = new Date(now.getTime() + minted.ttlMs).toISOString();
      const maxDurationSeconds = Math.max(1, Math.floor(minted.maxDurationMs / 1000));
      const traceId = randomBytes(16).toString("hex");
      await recordDictationSessionOwner({
        sessionId: minted.jti,
        userId,
        serverId,
        traceId,
        streamUrlSource,
      });
      trace("issued", {
        plan_tier: planTier,
        used_seconds: minted.quota.usedSeconds,
        limit_seconds: minted.quota.limitSeconds,
        max_duration_seconds: maxDurationSeconds,
        has_language: Boolean(language),
        context_scope: hints.scope,
        hot_count: Object.keys(hints.hot).length,
        stream_url_source: streamUrlSource,
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      return {
        ok: true,
        version: 2,
        issued: {
          permit: minted.permit,
          url: edgeStreamUrl ?? minted.url,
          expiresAt,
          maxDurationSeconds,
          quota: minted.quota,
          sessionId: minted.jti,
          traceId,
          streamUrlSource,
        },
      };
    } catch (error) {
      if (error instanceof HoltLiveDictationQuotaError) {
        addTraceEvent("voice.dictation.permit.holt_live_called", {
          duration_ms: Date.now() - holtStartedAt,
          version: 2,
          ok: false,
          status: 429,
          holt_code: "E_QUOTA",
        });
        const parsedResetMs = Date.parse(error.quota.resetsAt);
        const retryAfterSeconds = Number.isFinite(parsedResetMs) && parsedResetMs > now.getTime()
          ? Math.max(1, Math.ceil((parsedResetMs - now.getTime()) / 1000))
          : secondsUntilReset;
        trace("quota_exceeded", {
          plan_tier: planTier,
          used_seconds: error.quota.usedSeconds,
          limit_seconds: error.quota.limitSeconds,
        });
        return {
          ok: false,
          code: "dictation_quota_exceeded",
          version: 2,
          usedSeconds: error.quota.usedSeconds,
          limitSeconds: error.quota.limitSeconds,
          resetsAt: error.quota.resetsAt,
          retryAfterSeconds,
        };
      }
      addTraceEvent("voice.dictation.permit.holt_live_called", {
        duration_ms: Date.now() - holtStartedAt,
        version: 2,
        ok: false,
        status: error instanceof HoltLiveError ? error.status : 0,
        ...(error instanceof HoltLiveError && error.code ? { holt_code: error.code } : {}),
      });
      if (error instanceof HoltLiveError) {
        trace("unavailable", {
          plan_tier: planTier,
          holt_status: error.status,
          ...(error.code ? { holt_code: error.code } : {}),
        });
        return { ok: false, code: "voice_dictation_unavailable" };
      }
      throw error;
    }
  }

  const limit = VOICE_DICTATION_DAILY_PERMIT_LIMITS[planTier];

  // Atomically reserve 1 permit (+60 metered seconds) if under the daily permit cap.
  const quotaReservePromise = tracePhase(
    () => db
      .insert(voiceDictationQuotaBuckets)
      .values({
        id: randomUUID(),
        serverId,
        userId,
        bucketDate,
        permitCount: 1,
        meteredSeconds: VOICE_DICTATION_PERMIT_METERED_SECONDS,
      })
      .onConflictDoUpdate({
        target: [
          voiceDictationQuotaBuckets.serverId,
          voiceDictationQuotaBuckets.userId,
          voiceDictationQuotaBuckets.bucketDate,
        ],
        set: {
          permitCount: sql`${voiceDictationQuotaBuckets.permitCount} + 1`,
          meteredSeconds: sql`${voiceDictationQuotaBuckets.meteredSeconds} + ${VOICE_DICTATION_PERMIT_METERED_SECONDS}`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`${voiceDictationQuotaBuckets.permitCount} + 1 <= ${limit}`,
      })
      .returning({ permitCount: voiceDictationQuotaBuckets.permitCount }),
    (_durationMs, rows) => ({
      name: "voice.dictation.permit.quota_reserved",
      attrs: { admitted: rows.length > 0, plan_tier: planTier },
    }),
  );

  const [reserved, hints] = await Promise.all([quotaReservePromise, hintsPromise]);

  const reservedRow = reserved[0];
  if (!reservedRow) {
    const [existing] = await db
      .select({ permitCount: voiceDictationQuotaBuckets.permitCount })
      .from(voiceDictationQuotaBuckets)
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, serverId),
        eq(voiceDictationQuotaBuckets.userId, userId),
        eq(voiceDictationQuotaBuckets.bucketDate, bucketDate),
      ))
      .limit(1);
    const used = existing?.permitCount ?? limit;
    trace("quota_exceeded", { plan_tier: planTier, used, limit });
    return {
      ok: false,
      code: "dictation_quota_exceeded",
      version: 1,
      used,
      limit,
      resetsAt,
      retryAfterSeconds: secondsUntilReset,
    };
  }

  let minted;
  const holtStartedAt = Date.now();
  try {
    minted = await client.issueDictationPermit({
      sub: userId,
      ...(language ? { language } : {}),
      hot: hints.hot,
      ...(hints.context ? { context: hints.context } : {}),
    });
    addTraceEvent("voice.dictation.permit.holt_live_called", {
      duration_ms: Date.now() - holtStartedAt,
      ok: true,
      status: 200,
    });
  } catch (error) {
    addTraceEvent("voice.dictation.permit.holt_live_called", {
      duration_ms: Date.now() - holtStartedAt,
      ok: false,
      status: error instanceof HoltLiveError ? error.status : 0,
      ...(error instanceof HoltLiveError && error.code ? { holt_code: error.code } : {}),
    });
    // Refund the reserved permit so upstream outages do not consume the caller's daily quota.
    await db
      .update(voiceDictationQuotaBuckets)
      .set({
        permitCount: sql`GREATEST(0, ${voiceDictationQuotaBuckets.permitCount} - 1)`,
        meteredSeconds: sql`GREATEST(0, ${voiceDictationQuotaBuckets.meteredSeconds} - ${VOICE_DICTATION_PERMIT_METERED_SECONDS})`,
        updatedAt: sql`now()`,
      })
      .where(and(
        eq(voiceDictationQuotaBuckets.serverId, serverId),
        eq(voiceDictationQuotaBuckets.userId, userId),
        eq(voiceDictationQuotaBuckets.bucketDate, bucketDate),
      ))
      .catch((refundError) => {
        trace("refund_failed", { plan_tier: planTier });
        console.error("[voice] failed to refund dictation permit quota", {
          serverId,
          userId,
          bucketDate,
          error: serializeErrorForLog(refundError),
        });
      });

    if (error instanceof HoltLiveError) {
      trace("unavailable", {
        plan_tier: planTier,
        holt_status: error.status,
        ...(error.code ? { holt_code: error.code } : {}),
      });
      return { ok: false, code: "voice_dictation_unavailable" };
    }
    throw error;
  }

  const used = reservedRow.permitCount;
  const remaining = Math.max(0, limit - used);
  const expiresAt = new Date(now.getTime() + minted.ttlMs).toISOString();
  const traceId = minted.jti ? randomBytes(16).toString("hex") : undefined;
  if (minted.jti && traceId) {
    await recordDictationSessionOwner({
      sessionId: minted.jti,
      userId,
      serverId,
      traceId,
      streamUrlSource,
    });
  }
  trace("issued", {
    plan_tier: planTier,
    used,
    limit,
    has_language: Boolean(language),
    context_scope: hints.scope,
    hot_count: Object.keys(hints.hot).length,
    stream_url_source: streamUrlSource,
  });
  return {
    ok: true,
    version: 1,
    issued: {
      permit: minted.permit,
      url: edgeStreamUrl ?? minted.url,
      ttlMs: minted.ttlMs,
      expiresAt,
      quota: { used, limit, remaining, resetsAt },
      ...(hints.context ? { context: hints.context } : {}),
      ...(minted.jti && traceId ? { sessionId: minted.jti, traceId } : {}),
      streamUrlSource,
    },
  };
}
