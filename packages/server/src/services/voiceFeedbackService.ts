/**
 * Server-authoritative session ownership & feedback proxy for composer voice
 * dictation and agent voice calls (#wg-call:#6).
 *
 * Security & privacy boundaries (Tenny #wg-call:907b9061 msg=b7b29fa3):
 * 1. Session ownership is strictly verified by Raft server before forwarding:
 *    dictation binds `permit.jti` -> `{ userId, serverId, traceId, streamUrlSource }`
 *    when the permit is minted; voice calls verify DB ownership on
 *    `agent_voice_calls`. Clients cannot forge another user's session or trace ID.
 * 2. Transcript `sample` payloads are gated by server feature flag
 *    `voice_feedback_sample_v0` (default off) + `rating === "bad"` +
 *    `sample.consent === true`; non-internal servers strip `sample` on Raft
 *    server BEFORE forwarding to holt-live.
 * 3. Neither `note` nor `sample` text is ever written to Raft logs or traces
 *    (boolean `has_note` / `has_sample` flags only).
 * 4. Reuses existing separated credentials (`HOLT_LIVE_DICTATION_API_TOKEN`
 *    for dictation `voice:permit`, `HOLT_LIVE_API_TOKEN` for calls `voice:agents`).
 */
import {
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_FEEDBACK_BURST_LIMIT,
  VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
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
  type HoltLiveFeedbackPayload,
} from "./holtLiveClient";
import type { HoltLiveDictationClient } from "./holtLiveDictationClient";

const DICTATION_SESSION_TTL_SECONDS = 2 * 60 * 60;
const VOICE_CALL_TRACE_TTL_SECONDS = 24 * 60 * 60;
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
};

type MemoryTimed<T> = { value: T; expiresAtMs: number };

const memoryDictationSessions = new Map<string, MemoryTimed<DictationSessionOwner>>();
const memoryCallTraces = new Map<string, MemoryTimed<string>>();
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

/** Test seam: reset all in-memory voice feedback session/trace/rate-limit stores. */
export function resetVoiceFeedbackStateForTests(): void {
  memoryDictationSessions.clear();
  memoryCallTraces.clear();
  memoryFeedbackBurst.clear();
  memorySessionUpdates.clear();
}

export async function recordDictationSessionOwner(
  input: DictationSessionOwner & { sessionId: string },
): Promise<void> {
  const { sessionId, userId, serverId, traceId, streamUrlSource } = input;
  const payload: DictationSessionOwner = { userId, serverId, traceId, streamUrlSource };
  if (!isRedisAvailable()) {
    setBoundedMemory(memoryDictationSessions, sessionId, payload, DICTATION_SESSION_TTL_SECONDS);
    return;
  }
  try {
    await getRedis().set(
      `voice:dictation:session:${sessionId}`,
      JSON.stringify(payload),
      "EX",
      DICTATION_SESSION_TTL_SECONDS,
    );
  } catch {
    // Best-effort: permit issuance must not fail on telemetry ownership cache errors.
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
      || (parsed.streamUrlSource !== "direct" && parsed.streamUrlSource !== "raft_edge")
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      serverId: parsed.serverId,
      traceId: parsed.traceId,
      streamUrlSource: parsed.streamUrlSource,
    };
  } catch {
    return null;
  }
}

export async function recordVoiceCallTraceId(callId: string, traceId: string): Promise<void> {
  if (!isRedisAvailable()) {
    setBoundedMemory(memoryCallTraces, callId, traceId, VOICE_CALL_TRACE_TTL_SECONDS);
    return;
  }
  try {
    await getRedis().set(`voice:call:trace:${callId}`, traceId, "EX", VOICE_CALL_TRACE_TTL_SECONDS);
  } catch {
    // Best-effort: call startup must not fail on trace cache errors.
  }
}

export async function loadVoiceCallTraceId(callId: string): Promise<string | null> {
  if (!isRedisAvailable()) {
    return getBoundedMemory(memoryCallTraces, callId);
  }
  try {
    const raw = await getRedis().get(`voice:call:trace:${callId}`);
    return typeof raw === "string" && /^[0-9a-f]{32}$/i.test(raw) ? raw.toLowerCase() : null;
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
    stream_url_source: streamUrlSource,
  };
}

export function normalizeFeedbackTags(tags: readonly VoiceFeedbackTag[] | undefined): VoiceFeedbackTag[] | undefined {
  if (!tags || tags.length === 0) return undefined;
  const deduped = Array.from(new Set(tags));
  return deduped.length > 0 ? deduped : undefined;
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

  if (!client?.submitFeedback) {
    trace("unavailable", { reason: "not_configured" });
    return { ok: false, code: "voice_feedback_unavailable" };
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

  const tags = normalizeFeedbackTags(input.tags);
  const note = normalizeFeedbackNote(input.note);
  const payload: HoltLiveFeedbackPayload = {
    kind: "dictation",
    session_id: sessionId,
    trace_id: owner.traceId,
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
  });
  return { ok: true };
}
