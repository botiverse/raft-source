/**
 * Server-authoritative session ownership & feedback proxy for composer voice
 * dictation (#wg-call:#6).
 *
 * Security & privacy boundaries (Tenny #wg-call:907b9061 msg=b7b29fa3):
 * 1. Session ownership is strictly verified by Raft server before forwarding:
 *    single-use permits bind `permit.jti` -> `{ userId, serverId, traceId, streamUrlSource }`
 *    at permit issuance, and internal reusable streams bind each utterance's
 *    server-generated `ready.session_id` -> `{ userId, serverId, traceId, streamUrlSource }`
 *    from the cryptographically verified reusable permit on `{ deck: "start" }`.
 *    Clients cannot forge another user's session or trace ID.
 * 2. Transcript `sample` payloads are gated by server feature flag
 *    `voice_feedback_sample_v0` (default off) + `rating === "bad"` +
 *    `sample.consent === true`; non-internal servers strip `sample` on Raft
 *    server BEFORE forwarding to holt-live.
 * 3. Neither `note` nor `sample` text is ever written to Raft logs or traces
 *    (boolean `has_note` / `has_sample` flags only).
 * 4. External fallback sessions forward with `HOLT_LIVE_DICTATION_API_TOKEN`
 *    (`voice:permit`); built-in dictation sessions (`streamUrlSource === "internal"`)
 *    stay inside Raft and never forward to `holt-live`.
 */
import {
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_FEEDBACK_BURST_LIMIT,
  VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
  VOICE_STREAM_URL_SOURCES,
  type ServerId,
  type VoiceDictationClientMetrics,
  type VoiceFeedbackRating,
  type VoiceFeedbackSample,
  type VoiceFeedbackTag,
  type VoiceStreamUrlSource,
} from "@botiverse/raft-shared";
import { isPrivacyModeOn } from "../config/privacyMode";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import { getRedis, isRedisAvailable } from "../redis";
import { addTraceEvent } from "../tracing/semanticTrace";
import { evaluateFeatureFlag } from "./featureFlagService";
import {
  HoltLiveError,
  type HoltLiveFeedbackClientMetrics,
  type HoltLiveFeedbackKind,
  type HoltLiveFeedbackPayload,
  type HoltLiveFeedbackTag,
} from "./holtLiveClient";
import type { HoltLiveDictationClient } from "./holtLiveDictationClient";
import { normalizeViewerCountry } from "./voiceDictationAccelRouting";

const DICTATION_SESSION_TTL_SECONDS = 2 * 60 * 60;
const SESSION_FEEDBACK_CAP_TTL_SECONDS = 24 * 60 * 60;
const MAX_FEEDBACK_UPDATES_PER_SESSION = 8;
const MAX_MEMORY_ENTRIES = 1_000;

const RATE_LUA = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1])) end
return { n, redis.call("TTL", KEYS[1]) }
`;

export type DictationSessionOwner = {
  userId: string;
  serverId: string;
  traceId: string;
  streamUrlSource: VoiceStreamUrlSource;
  /** Trusted viewer ISO-3166 alpha-2 country captured at permit issuance (#wg-live:#27). */
  viewerCountry?: string;
};

type MemoryTimed<T> = { value: T; expiresAtMs: number };

const memoryDictationSessions = new Map<string, MemoryTimed<DictationSessionOwner>>();
const memoryFeedbackBurst = new Map<string, { count: number; resetAtMs: number }>();
const memorySessionUpdates = new Map<string, { count: number; resetAtMs: number }>();

function setBoundedMemory<T>(map: Map<string, MemoryTimed<T>>, key: string, value: T, ttlSeconds: number): void {
  const now = Date.now();
  if (map.size >= MAX_MEMORY_ENTRIES) {
    for (const [k, entry] of map) {
      if (entry.expiresAtMs <= now) map.delete(k);
    }
    if (map.size >= MAX_MEMORY_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(key, { value, expiresAtMs: now + ttlSeconds * 1000 });
}

function getBoundedMemory<T>(map: Map<string, MemoryTimed<T>>, key: string): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

/** Test seam: reset all in-memory voice feedback session and rate-limit stores. */
export function resetVoiceFeedbackStateForTests(): void {
  memoryDictationSessions.clear();
  memoryFeedbackBurst.clear();
  memorySessionUpdates.clear();
}

export async function recordDictationSessionOwner(
  input: DictationSessionOwner & { sessionId: string },
): Promise<boolean> {
  const { sessionId, userId, serverId, traceId, streamUrlSource } = input;
  const viewerCountry = normalizeViewerCountry(input.viewerCountry) ?? undefined;
  const payload: DictationSessionOwner = {
    userId,
    serverId,
    traceId,
    streamUrlSource,
    ...(viewerCountry ? { viewerCountry } : {}),
  };
  if (!isRedisAvailable()) {
    setBoundedMemory(memoryDictationSessions, sessionId, payload, DICTATION_SESSION_TTL_SECONDS);
    return true;
  }
  try {
    await getRedis().set(
      `voice:dictation:session:${sessionId}`,
      JSON.stringify(payload),
      "EX",
      DICTATION_SESSION_TTL_SECONDS,
    );
    return true;
  } catch {
    // Best-effort: permit issuance and live stream ready paths must not fail on telemetry ownership cache errors.
    return false;
  }
}

export async function loadDictationSessionOwner(sessionId: string): Promise<DictationSessionOwner | null> {
  if (!isRedisAvailable()) {
    return getBoundedMemory(memoryDictationSessions, sessionId);
  }
  try {
    const raw = await getRedis().get(`voice:dictation:session:${sessionId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DictationSessionOwner>;
    if (
      typeof parsed.userId !== "string"
      || typeof parsed.serverId !== "string"
      || typeof parsed.traceId !== "string"
      || typeof parsed.streamUrlSource !== "string"
      || !(VOICE_STREAM_URL_SOURCES as readonly string[]).includes(parsed.streamUrlSource)
    ) {
      return null;
    }
    const viewerCountry = normalizeViewerCountry(parsed.viewerCountry) ?? undefined;
    return {
      userId: parsed.userId,
      serverId: parsed.serverId,
      traceId: parsed.traceId,
      streamUrlSource: parsed.streamUrlSource as VoiceStreamUrlSource,
      ...(viewerCountry ? { viewerCountry } : {}),
    };
  } catch {
    return null;
  }
}

async function checkCounterLimit(
  redisKey: string,
  memoryMap: Map<string, { count: number; resetAtMs: number }>,
  max: number,
  windowSeconds: number,
  nowMs: number,
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  if (!isRedisAvailable()) {
    const existing = memoryMap.get(redisKey);
    if (!existing && memoryMap.size >= MAX_MEMORY_ENTRIES) {
      for (const [k, item] of memoryMap) {
        if (item.resetAtMs <= nowMs) memoryMap.delete(k);
      }
      if (memoryMap.size >= MAX_MEMORY_ENTRIES) {
        const oldest = memoryMap.keys().next().value;
        if (oldest !== undefined) memoryMap.delete(oldest);
      }
    }
    const entry = existing && existing.resetAtMs > nowMs
      ? existing
      : { count: 0, resetAtMs: nowMs + windowSeconds * 1000 };
    entry.count += 1;
    memoryMap.set(redisKey, entry);
    if (entry.count > max) {
      return { admitted: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000)) };
    }
    return { admitted: true };
  }
  try {
    const result = await getRedis().eval(RATE_LUA, 1, redisKey, String(windowSeconds)) as [number, number];
    const count = Number(result[0]);
    const ttlSeconds = Number(result[1]);
    if (count > max) {
      return { admitted: false, retryAfterSeconds: Math.max(1, Math.ceil(ttlSeconds > 0 ? ttlSeconds : windowSeconds)) };
    }
    return { admitted: true };
  } catch {
    // Fail closed when Redis errors so feedback forwarding cannot be flooded.
    return { admitted: false, retryAfterSeconds: windowSeconds };
  }
}

export async function checkVoiceFeedbackLimits(
  serverId: string,
  userId: string,
  sessionId: string,
  nowMs = Date.now(),
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  const burst = await checkCounterLimit(
    `voice:feedback:burst:${serverId}:${userId}`,
    memoryFeedbackBurst,
    VOICE_FEEDBACK_BURST_LIMIT.max,
    VOICE_FEEDBACK_BURST_LIMIT.windowSeconds,
    nowMs,
  );
  if (!burst.admitted) return burst;

  return checkCounterLimit(
    `voice:feedback:session:${sessionId}`,
    memorySessionUpdates,
    MAX_FEEDBACK_UPDATES_PER_SESSION,
    SESSION_FEEDBACK_CAP_TTL_SECONDS,
    nowMs,
  );
}

function mapDictationClientMetrics(
  metrics: VoiceDictationClientMetrics,
  streamUrlSource: VoiceStreamUrlSource,
): HoltLiveFeedbackClientMetrics {
  return {
    ...(metrics.dictatedChars !== undefined ? { dictated_chars: metrics.dictatedChars } : {}),
    ...(metrics.sentChars !== undefined ? { sent_chars: metrics.sentChars } : {}),
    ...(metrics.editDistance !== undefined ? { edit_distance: metrics.editDistance } : {}),
    ...(metrics.editRatio !== undefined ? { edit_ratio: metrics.editRatio } : {}),
    ...(metrics.sentAsIs !== undefined ? { sent_as_is: metrics.sentAsIs } : {}),
    ...(metrics.abandoned !== undefined ? { abandoned: metrics.abandoned } : {}),
    ...(metrics.reRecorded !== undefined ? { re_recorded: metrics.reRecorded } : {}),
    ...(metrics.sentBeforeRefineDone !== undefined ? { sent_before_refine_done: metrics.sentBeforeRefineDone } : {}),
    ...(metrics.clientConnectMs !== undefined ? { client_connect_ms: metrics.clientConnectMs } : {}),
    ...(metrics.clientFirstPartialMs !== undefined ? { client_first_partial_ms: metrics.clientFirstPartialMs } : {}),
    ...(metrics.clientPlatform !== undefined ? { client_platform: metrics.clientPlatform } : {}),
    ...(metrics.usedFallback !== undefined ? { used_fallback: metrics.usedFallback } : {}),
    stream_url_source: streamUrlSource,
  };
}

const DICTATION_TAG_TO_HOLT_LIVE: Readonly<Record<VoiceFeedbackTag, HoltLiveFeedbackTag>> = {
  wrong_word: "wrong_words",
  bad_refine: "refine_worse",
  too_slow: "slow",
  wrong_answer: "wrong_answer",
  cut_off: "dropped",
  interrupted: "interrupted_wrong",
  other: "other",
};

const CALL_TAG_TO_HOLT_LIVE: Readonly<Record<VoiceFeedbackTag, HoltLiveFeedbackTag>> = {
  wrong_word: "wrong_words",
  bad_refine: "refine_worse",
  too_slow: "slow_reply",
  wrong_answer: "wrong_answer",
  cut_off: "dropped",
  interrupted: "interrupted_wrong",
  other: "other",
};

/**
 * Maps client-facing Raft `VOICE_FEEDBACK_TAGS` into holt-live's strict
 * `FEEDBACK_TAGS` enum (deduped, preserving first-seen order; #wg-live:#33).
 */
export function mapFeedbackTagsForHoltLive(
  tags: readonly VoiceFeedbackTag[] | undefined,
  kind: HoltLiveFeedbackKind,
): HoltLiveFeedbackTag[] | undefined {
  if (!tags || tags.length === 0) return undefined;
  const table = kind === "dictation" ? DICTATION_TAG_TO_HOLT_LIVE : CALL_TAG_TO_HOLT_LIVE;
  const deduped = new Set<HoltLiveFeedbackTag>();
  for (const tag of tags) {
    if (Object.hasOwn(table, tag)) {
      deduped.add(table[tag]);
    }
  }
  return deduped.size > 0 ? Array.from(deduped) : undefined;
}

export function normalizeFeedbackNote(note: string | undefined): string | undefined {
  if (typeof note !== "string") return undefined;
  const trimmed = note.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export type SubmitVoiceDictationFeedbackResult =
  | { ok: true }
  | { ok: false; code: "voice_dictation_disabled" | "voice_session_not_found" | "voice_feedback_unavailable" }
  | { ok: false; code: "voice_feedback_rate_limited"; retryAfterSeconds: number };

export async function submitVoiceDictationFeedback(input: {
  serverId: ServerId;
  userId: string;
  sessionId: string;
  /** Trusted viewer country from `requestIngress(req).country` as fallback when the permit predates country storage. */
  viewerCountry?: string | null;
  rating?: VoiceFeedbackRating;
  tags?: VoiceFeedbackTag[];
  note?: string;
  clientMetrics?: VoiceDictationClientMetrics;
  sample?: VoiceFeedbackSample;
  client: HoltLiveDictationClient | null;
}): Promise<SubmitVoiceDictationFeedbackResult> {
  const { serverId, userId, sessionId, rating, clientMetrics, client } = input;
  const trace = (outcome: string, extra: Record<string, string | number | boolean> = {}) =>
    addTraceEvent("voice.dictation.feedback", { server_id: serverId, user_id: userId, outcome, ...extra });

  if (isPrivacyModeOn()) {
    trace("privacy_mode");
    return { ok: false, code: "voice_feedback_unavailable" };
  }

  const [flag, role] = await Promise.all([
    evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId }),
    getActorServerRoleInServer(serverId, "user", userId),
  ]);
  if (!flag.enabled || !role || role === "guest") {
    trace("disabled");
    return { ok: false, code: "voice_dictation_disabled" };
  }

  const owner = await loadDictationSessionOwner(sessionId);
  if (!owner || owner.userId !== userId || owner.serverId !== serverId) {
    trace("not_found");
    return { ok: false, code: "voice_session_not_found" };
  }

  const limitCheck = await checkVoiceFeedbackLimits(serverId, userId, sessionId);
  if (!limitCheck.admitted) {
    trace("rate_limited");
    return { ok: false, code: "voice_feedback_rate_limited", retryAfterSeconds: limitCheck.retryAfterSeconds };
  }

  const sampleFlag = input.sample
    ? await evaluateFeatureFlag({ key: VOICE_FEEDBACK_SAMPLE_FLAG_KEY, serverId, userId }).catch(() => ({ enabled: false as const }))
    : { enabled: false as const };
  const allowSample = Boolean(
    input.sample
    && input.sample.consent === true
    && rating === "bad"
    && sampleFlag.enabled,
  );
  const sampleStripped = Boolean(input.sample && !allowSample);

  const tags = mapFeedbackTagsForHoltLive(input.tags, "dictation");
  const note = normalizeFeedbackNote(input.note);
  const country = owner.viewerCountry ?? normalizeViewerCountry(input.viewerCountry) ?? undefined;

  // Sessions minted by Raft's built-in voice dictation engine (`dictation_internal_v0`,
  // #wg-live:#67) stay 100% inside Raft: record sanitized privacy-safe telemetry in Raft's
  // own OTel sink (never raw note or sample text) and NEVER forward to external `holt-live`.
  if (owner.streamUrlSource === "internal") {
    trace("submitted", {
      has_rating: Boolean(rating),
      ...(rating ? { rating } : {}),
      ...(tags && tags.length > 0 ? { tags: tags.join(",") } : {}),
      has_client_metrics: Boolean(clientMetrics),
      has_note: Boolean(note),
      has_sample: allowSample,
      sample_stripped: sampleStripped,
      stream_url_source: "internal",
      ...(country ? { country } : {}),
      ...(clientMetrics?.usedFallback !== undefined ? { used_fallback: clientMetrics.usedFallback } : {}),
      ...(clientMetrics?.sentAsIs !== undefined ? { sent_as_is: clientMetrics.sentAsIs } : {}),
      ...(clientMetrics?.abandoned !== undefined ? { abandoned: clientMetrics.abandoned } : {}),
      ...(clientMetrics?.clientPlatform !== undefined ? { client_platform: clientMetrics.clientPlatform } : {}),
    });
    return { ok: true };
  }

  if (!client?.submitFeedback) {
    trace("unavailable", { reason: "not_configured" });
    return { ok: false, code: "voice_feedback_unavailable" };
  }
  const payload: HoltLiveFeedbackPayload = {
    kind: "dictation",
    session_id: sessionId,
    trace_id: owner.traceId,
    ...(country ? { country } : {}),
    ...(rating ? { rating } : {}),
    ...(tags ? { tags } : {}),
    ...(note ? { note } : {}),
    ...(clientMetrics ? { client_metrics: mapDictationClientMetrics(clientMetrics, owner.streamUrlSource) } : {}),
    ...(allowSample && input.sample
      ? {
        sample: {
          consent: true,
          raw: input.sample.raw,
          refined: input.sample.refined,
          ...(input.sample.sent !== undefined ? { sent: input.sample.sent } : {}),
        },
      }
      : {}),
  };

  try {
    await client.submitFeedback(payload);
  } catch (error) {
    if (error instanceof HoltLiveError) {
      trace("unavailable", {
        holt_status: error.status,
        ...(error.code ? { holt_code: error.code } : {}),
      });
      return { ok: false, code: "voice_feedback_unavailable" };
    }
    throw error;
  }

  trace("submitted", {
    has_rating: Boolean(rating),
    has_client_metrics: Boolean(clientMetrics),
    has_note: Boolean(note),
    has_sample: allowSample,
    sample_stripped: sampleStripped,
    stream_url_source: owner.streamUrlSource,
    ...(clientMetrics?.usedFallback !== undefined ? { used_fallback: clientMetrics.usedFallback } : {}),
  });
  return { ok: true };
}
