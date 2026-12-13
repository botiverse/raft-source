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
import type { LiveCore } from "@holtjs/live/server/core";
import {
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
  normalizeVoiceDictationLanguage,
  VOICE_DICTATION_BURST_LIMIT,
  VOICE_DICTATION_DAILY_PERMIT_LIMITS,
  VOICE_DICTATION_DAILY_SECONDS_LIMITS,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_HTTP_FALLBACK_FLAG_KEY,
  VOICE_DICTATION_INTERNAL_FLAG_KEY,
  VOICE_DICTATION_OPUS_FLAG_KEY,
  VOICE_DICTATION_PERMIT_METERED_SECONDS,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
  VOICE_DICTATION_SESSION_MAX_SECONDS,
  VOICE_DICTATION_VIA_ACCEL_FLAG_KEY,
  type ServerId,
  type VoiceDictationPermitIssued,
  type VoiceDictationPermitMode,
  type VoiceDictationQuotaWarningLevel,
  type VoiceDictationV2PermitIssued,
} from "@botiverse/raft-shared";
import { and, eq, sql } from "drizzle-orm";
import { getConfiguredAppUrl, getWebCorsOrigins, RAFT_DESKTOP_APP_ORIGIN } from "../config/appUrl";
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
  type HoltLiveDictationClient,
} from "./holtLiveDictationClient";
import { getServerBillingEntitlement } from "./planService";
import {
  buildDictationRouteClientPolicy,
  normalizeViewerCountry,
  selectDictationStreamRoute,
} from "./voiceDictationAccelRouting";
import {
  buildVoiceDictationHints,
  loadVoiceDictationHints,
  resetVoiceDictationContextCacheForTests,
} from "./voiceDictationContext";
import { loadActiveVoiceDictationDictionaryTerms } from "./voiceDictationDictionaryService";
import {
  recordDictationSessionOwner,
  resetVoiceFeedbackStateForTests,
} from "./voiceFeedbackService";
import {
  resolveVoiceLiveEndpointUrls,
  resolveVoiceLivePublicOrigin,
} from "./voiceLive/config";
import { getRaftVoiceLiveCore } from "./voiceLive/core";

let clientOverride: HoltLiveDictationClient | null | undefined;
let internalCoreOverride: LiveCore | null | undefined;

export function getVoiceDictationClient(): HoltLiveDictationClient | null {
  if (clientOverride !== undefined) return clientOverride;
  const config = resolveHoltLiveDictationConfig();
  return config ? createHoltLiveDictationClient(config, fetch) : null;
}

function dictationClient(): HoltLiveDictationClient | null {
  return getVoiceDictationClient();
}

function internalVoiceLiveCore(): LiveCore | null {
  if (internalCoreOverride !== undefined) return internalCoreOverride;
  return getRaftVoiceLiveCore();
}

/** Test seam: override the holt-live dictation client (null = unconfigured; undefined = restore env). */
export function setHoltLiveDictationClientForTests(client: HoltLiveDictationClient | null | undefined): void {
  clientOverride = client;
}

/** Test seam: override Raft's built-in voice live core (null = unconfigured; undefined = restore process singleton). */
export function setVoiceLiveCoreForTests(core: LiveCore | null | undefined): void {
  internalCoreOverride = core;
}

const PERMIT_ORIGIN_RE = /^([a-z][a-z0-9+.-]{0,30}):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/;

function normalizePermitOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  const match = PERMIT_ORIGIN_RE.exec(lower);
  if (!match) return null;
  const [, scheme, host, port] = match;
  const portNum = port === undefined ? null : Number(port);
  if (portNum !== null && (portNum < 1 || portNum > 65535)) return null;
  const normalized = `${scheme}://${host}${portNum === null || (scheme === "https" && portNum === 443) || (scheme === "http" && portNum === 80) ? "" : `:${portNum}`}`;
  return normalized.length <= 100 ? normalized : null;
}

function originFromUrlOrOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = normalizePermitOrigin(trimmed);
  if (direct) return direct;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
    if (scheme !== "https:" && scheme !== "http:") return null;
    return normalizePermitOrigin(`${scheme}//${parsed.host}`);
  } catch {
    return null;
  }
}

function resolveInternalPermitOrigins(input: {
  browserOrigin?: string | null;
  publicOrigin?: string | null;
}): { origins: string[]; localhostOrigins: boolean } {
  const rawCors = getWebCorsOrigins();
  const wildcardCors = rawCors.includes("*");
  const candidates: Array<string | null | undefined> = [
    ...rawCors.filter((origin) => origin !== "*"),
    getConfiguredAppUrl(),
    RAFT_DESKTOP_APP_ORIGIN,
  ];
  const normalizedBrowserOrigin = normalizePermitOrigin(input.browserOrigin);
  const normalizedPublicOrigin = originFromUrlOrOrigin(input.publicOrigin);
  if (normalizedBrowserOrigin && (wildcardCors || normalizedBrowserOrigin === normalizedPublicOrigin)) {
    candidates.push(normalizedBrowserOrigin);
  }
  const origins: string[] = [];
  let localhostOrigins = process.env.NODE_ENV !== "production";
  for (const candidate of candidates) {
    const normalized = normalizePermitOrigin(candidate);
    if (!normalized) continue;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(normalized)) {
      localhostOrigins = true;
    }
    if (!origins.includes(normalized) && origins.length < 20) {
      origins.push(normalized);
    }
  }
  return { origins, localhostOrigins };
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
  | { ok: false; code: "invalid_request" }
  | { ok: false; code: "voice_dictation_disabled" }
  | { ok: false; code: "voice_dictation_http_fallback_disabled" }
  | { ok: false; code: "voice_dictation_reusable_disabled" }
  | { ok: false; code: "dictation_rate_limited"; retryAfterSeconds: number }
  | { ok: false; code: "dictation_quota_exceeded"; version: 1; used: number; limit: number; resetsAt: string; retryAfterSeconds: number }
  | { ok: false; code: "dictation_quota_exceeded"; version: 2; usedSeconds: number; limitSeconds: number; resetsAt: string; retryAfterSeconds: number }
  | { ok: false; code: "voice_dictation_unavailable" };

const LOW_QUOTA_FRACTION = 0.1;
const MIN_LOW_QUOTA_PERMITS = 5;
const MAX_LOW_QUOTA_PERMITS = 20;
const CRITICAL_LOW_QUOTA_PERMITS = 4;
const MIN_LOW_QUOTA_SECONDS = 150;
const MAX_LOW_QUOTA_SECONDS = 600;
const CRITICAL_LOW_QUOTA_SECONDS = 120;

/**
 * Compute server-authoritative low-quota banner severity for `clientPolicy.quotaWarning`
 * (#raft-feature-flag:#35). Replaces the client's 5 threshold constants and
 * 180 s fail-open heuristic using `holt-live`'s explicit `quotaDegraded` flag.
 */
export function computeVoiceDictationQuotaWarning(input: {
  unit: "seconds" | "permits";
  remaining: number;
  limit: number;
  degraded?: boolean;
}): VoiceDictationQuotaWarningLevel {
  if (input.degraded || input.limit <= 0 || input.remaining <= 0) {
    return "none";
  }
  const minLow = input.unit === "seconds" ? MIN_LOW_QUOTA_SECONDS : MIN_LOW_QUOTA_PERMITS;
  const maxLow = input.unit === "seconds" ? MAX_LOW_QUOTA_SECONDS : MAX_LOW_QUOTA_PERMITS;
  const critical = input.unit === "seconds" ? CRITICAL_LOW_QUOTA_SECONDS : CRITICAL_LOW_QUOTA_PERMITS;
  const lowThreshold = Math.min(maxLow, Math.max(minLow, Math.ceil(input.limit * LOW_QUOTA_FRACTION)));
  if (input.remaining > lowThreshold) return "none";
  return input.remaining <= critical ? "critical" : "low";
}

export async function issueVoiceDictationPermit(input: {
  serverId: ServerId;
  userId: string;
  /** Trusted viewer country from `requestIngress(req).country` (never raw headers). */
  viewerCountry?: string | null;
  /** Request origin (`protocol://host`) used as fallback when `VOICE_DICTATION_PUBLIC_URL` and `SERVER_URL` are unset. */
  requestOrigin?: string | null;
  /** Caller `Origin` header (already CORS-checked by Express), used on wildcard/same-origin self-hosted setups. */
  browserOrigin?: string | null;
  language?: string;
  channelId?: string;
  version?: 1 | 2;
  /** Permit transport mode: `"ws"` (default) or `"http"` (v2-only; #wg-live:#42). */
  mode?: VoiceDictationPermitMode;
  /** Dictation v3 reusable 1-hour WS token (v2 WS-only, no per-utterance context; #wg-live:#62). */
  reusable?: boolean;
  /** Optional read-only composer text before caret; normalized per request, never cached/logged. */
  draftBefore?: string;
  /** Optional read-only composer text after caret/selection; normalized per request, never cached/logged. */
  draftAfter?: string;
  /** Optional caller-visible recent/frequent contact hints; vocabulary only, never cached/logged. */
  contactHints?: readonly string[];
  now?: Date;
  /** Test seam: override billing entitlement loader. */
  loadEntitlement?: typeof getServerBillingEntitlement;
  /** Test seam: override personal dictionary loader. */
  loadPersonalDictionary?: typeof loadActiveVoiceDictationDictionaryTerms;
}): Promise<IssueVoiceDictationPermitResult> {
  const { serverId, userId, channelId } = input;
  const { language, ignoredLanguage } = normalizeVoiceDictationLanguage(input.language);
  const draftBefore = normalizeVoiceDictationDraftBefore(input.draftBefore);
  const draftAfter = normalizeVoiceDictationDraftAfter(input.draftAfter);
  const contactHints = normalizeVoiceDictationContactHints(input.contactHints);
  const version: 1 | 2 = input.version ?? 1;
  const mode: VoiceDictationPermitMode = input.mode ?? "ws";
  const reusable = input.reusable === true;
  const now = input.now ?? new Date();
  const loadEntitlement = input.loadEntitlement ?? getServerBillingEntitlement;
  const loadPersonalDictionary = input.loadPersonalDictionary ?? loadActiveVoiceDictationDictionaryTerms;
  const trace = (outcome: string, extra: Record<string, string | number | boolean> = {}) =>
    addTraceEvent("voice.dictation.permit", { server_id: serverId, user_id: userId, version, outcome, ...extra });

  if (mode === "http" && version !== 2) {
    trace("invalid_request", { permit_mode: mode });
    return { ok: false, code: "invalid_request" };
  }
  if (
    reusable
    && (
      version !== 2
      || mode === "http"
      || channelId !== undefined
      || input.draftBefore !== undefined
      || input.draftAfter !== undefined
      || input.contactHints !== undefined
    )
  ) {
    trace("invalid_request", { permit_mode: mode, reusable: true });
    return { ok: false, code: "invalid_request" };
  }

  const [flag, httpFallbackFlag, reusablePermitFlag, internalFlag, role] = await Promise.all([
    tracePhase(
      () => evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId }),
      (_durationMs, result) => ({
        name: "voice.dictation.permit.flag_checked",
        attrs: { enabled: result.enabled },
      }),
    ),
    version === 2
      ? evaluateFeatureFlag({
          key: VOICE_DICTATION_HTTP_FALLBACK_FLAG_KEY,
          serverId,
          userId,
        }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }))
      : Promise.resolve({ enabled: false as const, reason: "v1_unsupported" as const }),
    version === 2
      ? evaluateFeatureFlag({
          key: VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
          serverId,
          userId,
        }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }))
      : Promise.resolve({ enabled: false as const, reason: "v1_unsupported" as const }),
    version === 2
      ? evaluateFeatureFlag({
          key: VOICE_DICTATION_INTERNAL_FLAG_KEY,
          serverId,
          userId,
        }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }))
      : Promise.resolve({ enabled: false as const, reason: "v1_unsupported" as const }),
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
  const httpFallbackEnabled = httpFallbackFlag.enabled;
  if (mode === "http" && !httpFallbackEnabled) {
    trace("http_fallback_disabled", { permit_mode: mode });
    return { ok: false, code: "voice_dictation_http_fallback_disabled" };
  }
  const reusablePermitEnabled = reusablePermitFlag.enabled;
  if (reusable && !reusablePermitEnabled) {
    trace("reusable_disabled", { permit_mode: mode, reusable: true });
    return { ok: false, code: "voice_dictation_reusable_disabled" };
  }
  if (ignoredLanguage) {
    addTraceEvent("voice.dictation.permit.language_ignored", {
      server_id: serverId,
      user_id: userId,
      version,
      ignored_language: ignoredLanguage,
    });
  }

  const useInternalEngine = version === 2 && internalFlag.enabled;
  const internalCore = useInternalEngine ? internalVoiceLiveCore() : null;
  const internalPublicOrigin = useInternalEngine
    ? resolveVoiceLivePublicOrigin(process.env, input.requestOrigin)
    : null;
  const internalEndpoints = internalPublicOrigin ? resolveVoiceLiveEndpointUrls(internalPublicOrigin) : null;
  const client = useInternalEngine ? null : dictationClient();
  if (useInternalEngine) {
    if (!internalCore || !internalCore.health().ok || !internalEndpoints) {
      trace("unavailable", { reason: "internal_not_configured" });
      return { ok: false, code: "voice_dictation_unavailable" };
    }
  } else if (!client) {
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
  const accelFlagPromise = useInternalEngine
    ? Promise.resolve({ enabled: false as const, reason: "internal_engine" as const })
    : evaluateFeatureFlag({
        key: VOICE_DICTATION_VIA_ACCEL_FLAG_KEY,
        serverId,
        userId,
      }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }));
  const opusFlagPromise = evaluateFeatureFlag({
    key: VOICE_DICTATION_OPUS_FLAG_KEY,
    serverId,
    userId,
  }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }));
  const dictionaryFlagPromise = evaluateFeatureFlag({
    key: VOICE_DICTATION_DICTIONARY_FLAG_KEY,
    serverId,
    userId,
  }).catch(() => ({ enabled: false as const, reason: "evaluation_error" as const }));
  const personalTermsPromise: Promise<readonly string[]> = dictionaryFlagPromise.then(async (dictFlag) => {
    if (!dictFlag.enabled) return [];
    try {
      return await loadPersonalDictionary(userId);
    } catch (dictError) {
      const safe = serializeErrorForLog(dictError);
      // Fail-open without ever logging user dictionary terms or raw error text.
      console.error("[voice] failed to load personal dictation dictionary; continuing without personal terms", {
        serverId,
        userId,
        name: safe.name,
      });
      return [];
    }
  });
  personalTermsPromise.catch(() => {});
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

  // Load conversation hints in parallel with entitlement, personal dictionary,
  // and quota reserve so cold context queries overlap with admission DB work.
  // Reusable permits (#wg-live:#62) span a full hour across conversations and
  // send per-utterance context on each stream's `start` frame, so only fixed
  // glossary + active personal dictionary hotwords are assembled at mint time.
  const hintsPromise = tracePhase(
    () => (
      reusable
        ? personalTermsPromise.then((personalTerms) => ({
            ...buildVoiceDictationHints({
              hasConversation: false,
              ...(personalTerms.length > 0 ? { personalTerms } : {}),
            }),
            context: undefined,
            scope: "global" as const,
            cached: false,
          }))
        : loadVoiceDictationHints({
            serverId,
            userId,
            channelId,
            ...(draftBefore ? { draftBefore } : {}),
            ...(draftAfter ? { draftAfter } : {}),
            ...(contactHints ? { contactHints } : {}),
            personalTerms: personalTermsPromise,
            plan: planPromise,
            nowMs: now.getTime(),
          }).catch(async (hintError) => {
            console.error("[voice] failed to load dictation context hints; falling back to fixed glossary", {
              serverId,
              userId,
              channelId,
              error: serializeErrorForLog(hintError),
            });
            const fallbackPersonalTerms = await personalTermsPromise.catch(() => [] as readonly string[]);
            return {
              ...buildVoiceDictationHints({
                hasConversation: false,
                ...(draftBefore ? { draftBefore } : {}),
                ...(draftAfter ? { draftAfter } : {}),
                ...(contactHints ? { contactHints } : {}),
                ...(fallbackPersonalTerms.length > 0 ? { personalTerms: fallbackPersonalTerms } : {}),
              }),
              scope: "global" as const,
              cached: false,
            };
          })
    ),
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
  const accelFlag = await accelFlagPromise;
  const opusEnabled = (await opusFlagPromise).enabled;
  const viewerCountry = normalizeViewerCountry(input.viewerCountry);

  // Thin-client v2 & v3 reusable: holt-live owns daily seconds metering per
  // (project, quota_scope=serverId, sub=userId, UTC day) in one shared DictationQuota DO.
  // Raft passes identical quotaScope + dailyLimitSeconds + 600 s session cap for both
  // single-use and reusable permits; on reusable tokens, holt-live re-checks and settles
  // daily quota on every stream's `start` frame.
  if (version === 2) {
    const hints = await hintsPromise;
    const dailyLimitSeconds = VOICE_DICTATION_DAILY_SECONDS_LIMITS[planTier];
    const maxDurationMs = VOICE_DICTATION_SESSION_MAX_SECONDS * 1000;

    // Raft-internal dictation engine (`dictation_internal_v0`, #wg-live:#67):
    // mint permits locally via `@holtjs/live/server/core`, return Raft's own
    // `/api/voice/live/v1/{stream,dictate}` URLs (`streamUrlSource: "internal"`),
    // and never call external `holt-live`.
    if (useInternalEngine && internalCore && internalEndpoints) {
      const internalStartedAt = Date.now();
      const { origins, localhostOrigins } = resolveInternalPermitOrigins({
        browserOrigin: input.browserOrigin,
        publicOrigin: internalPublicOrigin,
      });
      const minted = await internalCore.issuePermit({
        sub: userId,
        scope: serverId,
        purpose: "dictation",
        mode,
        maxMs: maxDurationMs,
        dailyLimitS: dailyLimitSeconds,
        refineMode: "both",
        ...(language ? { language } : {}),
        ...(viewerCountry ? { country: viewerCountry } : {}),
        ...(reusable ? { reusable: true } : {}),
        hot: hints.hot,
        ...(!reusable && hints.context ? { context: hints.context } : {}),
        ...(origins.length > 0 ? { origins } : {}),
        ...(localhostOrigins ? { localhostOrigins: true } : {}),
      });
      if (!minted.ok) {
        addTraceEvent("voice.dictation.permit.internal_called", {
          duration_ms: Date.now() - internalStartedAt,
          version: 2,
          permit_mode: mode,
          ...(reusable ? { reusable: true } : {}),
          ok: false,
          status: minted.status,
          code: minted.code,
        });
        if (minted.code === "E_QUOTA") {
          const usedSeconds = minted.quota?.usedS ?? dailyLimitSeconds;
          const limitSeconds = minted.quota?.limitS ?? dailyLimitSeconds;
          const quotaResetsAt = minted.quota?.resetsAt ?? resetsAt;
          const parsedResetMs = Date.parse(quotaResetsAt);
          const retryAfterSeconds = Number.isFinite(parsedResetMs) && parsedResetMs > now.getTime()
            ? Math.max(1, Math.ceil((parsedResetMs - now.getTime()) / 1000))
            : secondsUntilReset;
          trace("quota_exceeded", {
            plan_tier: planTier,
            permit_mode: mode,
            ...(reusable ? { reusable: true } : {}),
            stream_url_source: "internal",
            used_seconds: usedSeconds,
            limit_seconds: limitSeconds,
          });
          return {
            ok: false,
            code: "dictation_quota_exceeded",
            version: 2,
            usedSeconds,
            limitSeconds,
            resetsAt: quotaResetsAt,
            retryAfterSeconds,
          };
        }
        trace("unavailable", {
          plan_tier: planTier,
          permit_mode: mode,
          ...(reusable ? { reusable: true } : {}),
          reason: "internal_issue_failed",
        });
        return { ok: false, code: "voice_dictation_unavailable" };
      }

      addTraceEvent("voice.dictation.permit.internal_called", {
        duration_ms: Date.now() - internalStartedAt,
        version: 2,
        permit_mode: mode,
        ...(reusable ? { reusable: true } : {}),
        ok: true,
        status: 200,
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      const expiresAt = new Date(minted.expiresAt).toISOString();
      const maxDurationSeconds = Math.max(1, Math.floor(minted.maxMs / 1000));
      const traceId = randomBytes(16).toString("hex");
      const targetUrl = mode === "http" ? internalEndpoints.dictateUrl : internalEndpoints.streamUrl;
      const quota = {
        usedSeconds: minted.quota.usedS,
        limitSeconds: minted.quota.limitS,
        remainingSeconds: minted.quota.remainingS,
        resetsAt: minted.quota.resetsAt,
      };
      if (!reusable) {
        await recordDictationSessionOwner({
          sessionId: minted.jti,
          userId,
          serverId,
          traceId,
          streamUrlSource: "internal",
          ...(viewerCountry ? { viewerCountry } : {}),
        });
      }
      const quotaWarning = computeVoiceDictationQuotaWarning({
        unit: "seconds",
        remaining: quota.remainingSeconds,
        limit: quota.limitSeconds,
        degraded: minted.quotaDegraded,
      });
      const clientPolicy = buildDictationRouteClientPolicy(
        { streamUrlSource: "internal" },
        {
          version: 2,
          quotaWarning,
          opusEnabled,
          httpFallbackEnabled,
          reusablePermitEnabled,
        },
      );
      trace("issued", {
        plan_tier: planTier,
        used_seconds: quota.usedSeconds,
        limit_seconds: quota.limitSeconds,
        max_duration_seconds: maxDurationSeconds,
        has_language: Boolean(language),
        ...(ignoredLanguage ? { ignored_language: ignoredLanguage } : {}),
        context_scope: hints.scope,
        hot_count: Object.keys(hints.hot).length,
        personal_dict_count: (await personalTermsPromise).length,
        stream_url_source: "internal",
        quota_warning: quotaWarning,
        opus_enabled: opusEnabled,
        http_fallback_enabled: httpFallbackEnabled,
        reusable_permit_enabled: reusablePermitEnabled,
        ...(reusable ? { reusable: true } : {}),
        permit_mode: mode,
        ...(viewerCountry ? { viewer_country: viewerCountry } : {}),
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      return {
        ok: true,
        version: 2,
        issued: {
          permit: minted.permit,
          url: targetUrl,
          ...(reusable ? { ttlMs: minted.ttlMs, reusable: true as const } : {}),
          expiresAt,
          maxDurationSeconds,
          quota,
          sessionId: minted.jti,
          traceId,
          streamUrlSource: "internal",
          clientPolicy,
        },
      };
    }

    const holtStartedAt = Date.now();
    try {
      const minted = await client!.issueDictationPermitV2({
        sub: userId,
        protocolVersion: 2,
        ...(mode === "http" ? { mode } : {}),
        ...(reusable ? { reusable: true } : {}),
        maxDurationMs,
        dailyLimitSeconds,
        quotaScope: serverId,
        refine: "both",
        ...(language ? { language } : {}),
        ...(viewerCountry ? { country: viewerCountry } : {}),
        hot: hints.hot,
        ...(!reusable && hints.context ? { context: hints.context } : {}),
      });
      addTraceEvent("voice.dictation.permit.holt_live_called", {
        duration_ms: Date.now() - holtStartedAt,
        version: 2,
        permit_mode: mode,
        ...(reusable ? { reusable: true } : {}),
        ok: true,
        status: 200,
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      const expiresAt = new Date(now.getTime() + minted.ttlMs).toISOString();
      const maxDurationSeconds = Math.max(1, Math.floor(minted.maxDurationMs / 1000));
      const traceId = randomBytes(16).toString("hex");
      const route = selectDictationStreamRoute({
        accelFlag,
        viewerCountry,
        baselineUrl: minted.url,
        sessionKey: minted.jti,
        mode,
      });
      // Reusable v3 tokens open many streams, each with its own holt-live `session_id`
      // on `ready`, and send client timings directly via `{deck:"metrics"}` instead of
      // Raft's `/api/voice/dictation/feedback` proxy (#wg-live:#62).
      if (!reusable) {
        await recordDictationSessionOwner({
          sessionId: minted.jti,
          userId,
          serverId,
          traceId,
          streamUrlSource: route.streamUrlSource,
          ...(viewerCountry ? { viewerCountry } : {}),
        });
      }
      const quotaWarning = computeVoiceDictationQuotaWarning({
        unit: "seconds",
        remaining: minted.quota.remainingSeconds,
        limit: minted.quota.limitSeconds,
        degraded: minted.quotaDegraded,
      });
      const clientPolicy = buildDictationRouteClientPolicy(route, {
        version: 2,
        quotaWarning,
        opusEnabled,
        httpFallbackEnabled,
        reusablePermitEnabled,
      });
      trace("issued", {
        plan_tier: planTier,
        used_seconds: minted.quota.usedSeconds,
        limit_seconds: minted.quota.limitSeconds,
        max_duration_seconds: maxDurationSeconds,
        has_language: Boolean(language),
        ...(ignoredLanguage ? { ignored_language: ignoredLanguage } : {}),
        context_scope: hints.scope,
        hot_count: Object.keys(hints.hot).length,
        personal_dict_count: (await personalTermsPromise).length,
        stream_url_source: route.streamUrlSource,
        quota_warning: quotaWarning,
        opus_enabled: opusEnabled,
        http_fallback_enabled: httpFallbackEnabled,
        reusable_permit_enabled: reusablePermitEnabled,
        ...(reusable ? { reusable: true } : {}),
        permit_mode: mode,
        ...(route.viewerCountry ? { viewer_country: route.viewerCountry } : {}),
        ...(minted.quotaDegraded ? { quota_degraded: true } : {}),
      });
      return {
        ok: true,
        version: 2,
        issued: {
          permit: minted.permit,
          url: route.url,
          ...(route.fallbackUrl ? { fallbackUrl: route.fallbackUrl } : {}),
          ...(reusable ? { ttlMs: minted.ttlMs, reusable: true as const } : {}),
          expiresAt,
          maxDurationSeconds,
          quota: minted.quota,
          sessionId: minted.jti,
          traceId,
          streamUrlSource: route.streamUrlSource,
          clientPolicy,
        },
      };
    } catch (error) {
      if (error instanceof HoltLiveDictationQuotaError) {
        addTraceEvent("voice.dictation.permit.holt_live_called", {
          duration_ms: Date.now() - holtStartedAt,
          version: 2,
          permit_mode: mode,
          ...(reusable ? { reusable: true } : {}),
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
          permit_mode: mode,
          ...(reusable ? { reusable: true } : {}),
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
        permit_mode: mode,
        ...(reusable ? { reusable: true } : {}),
        ok: false,
        status: error instanceof HoltLiveError ? error.status : 0,
        ...(error instanceof HoltLiveError && error.code ? { holt_code: error.code } : {}),
      });
      if (error instanceof HoltLiveError) {
        trace("unavailable", {
          plan_tier: planTier,
          permit_mode: mode,
          ...(reusable ? { reusable: true } : {}),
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
    minted = await client!.issueDictationPermit({
      sub: userId,
      ...(language ? { language } : {}),
      ...(viewerCountry ? { country: viewerCountry } : {}),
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
  const route = selectDictationStreamRoute({
    accelFlag,
    viewerCountry,
    baselineUrl: minted.url,
    sessionKey: minted.jti ?? randomBytes(16).toString("hex"),
  });
  if (minted.jti && traceId) {
    await recordDictationSessionOwner({
      sessionId: minted.jti,
      userId,
      serverId,
      traceId,
      streamUrlSource: route.streamUrlSource,
      ...(viewerCountry ? { viewerCountry } : {}),
    });
  }
  const quotaWarning = computeVoiceDictationQuotaWarning({
    unit: "permits",
    remaining,
    limit,
  });
  const clientPolicy = buildDictationRouteClientPolicy(route, {
    version: 1,
    quotaWarning,
    opusEnabled,
    httpFallbackEnabled: false,
    reusablePermitEnabled: false,
  });
  trace("issued", {
    plan_tier: planTier,
    used,
    limit,
    has_language: Boolean(language),
    ...(ignoredLanguage ? { ignored_language: ignoredLanguage } : {}),
    context_scope: hints.scope,
    hot_count: Object.keys(hints.hot).length,
    personal_dict_count: (await personalTermsPromise).length,
    stream_url_source: route.streamUrlSource,
    quota_warning: quotaWarning,
    opus_enabled: opusEnabled,
    http_fallback_enabled: false,
    permit_mode: mode,
    ...(route.viewerCountry ? { viewer_country: route.viewerCountry } : {}),
  });
  return {
    ok: true,
    version: 1,
    issued: {
      permit: minted.permit,
      url: route.url,
      ...(route.fallbackUrl ? { fallbackUrl: route.fallbackUrl } : {}),
      ttlMs: minted.ttlMs,
      expiresAt,
      quota: { used, limit, remaining, resetsAt },
      ...(hints.context ? { context: hints.context } : {}),
      ...(minted.jti && traceId ? { sessionId: minted.jti, traceId } : {}),
      streamUrlSource: route.streamUrlSource,
      clientPolicy,
    },
  };
}
