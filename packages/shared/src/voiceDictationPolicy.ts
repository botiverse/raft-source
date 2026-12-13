/**
 * Shared client-policy contract & fallback-switching rules for composer voice
 * dictation (`POST /api/voice/dictation/permits`, #raft-feature-flag:#35).
 *
 * Kept in a zero-dependency leaf module so Web/Desktop clients can import the
 * parser/normalizer without pulling `voiceDictation.ts` Zod schemas into cold
 * startup chunks.
 *
 * Fallback switching contract (shared identically by Web/Desktop and Mobile):
 * - Before `ready`: if the primary `url` hits `fallbackAfterMs`, errors, or
 *   closes, and `fallbackUrl` (`wss:`) is present, immediately dial
 *   `fallbackUrl` once with `connectTimeoutMs` as the connect-to-ready limit.
 * - After `ready`: never switch to `fallbackUrl`; handle disconnects normally.
 * - Attribution: clients record `usedFallback: boolean` in client telemetry and
 *   `POST /api/voice/dictation/feedback` `clientMetrics.usedFallback` so
 *   fallback-dialed sessions are separated from the primary route's metrics.
 * - Policy normalization: every numeric field is an optional integer (ms);
 *   non-integer / non-numeric / missing values fall back to local defaults,
 *   valid integers are clamped to local hard bounds, and when `fallbackUrl` is
 *   present the resolved policy always guarantees:
 *     `fallbackAfterMs + connectTimeoutMs <= preReadyBufferMs`
 *   (and `connectTimeoutMs <= preReadyBufferMs` when no `fallbackUrl` is set)
 *   so audio buffered since tap is never dropped before `ready`.
 * - Unknown `quotaWarning` values degrade safely to `"none"` without failing
 *   the permit.
 */

export const VOICE_DICTATION_QUOTA_WARNING_LEVELS = ["none", "low", "critical"] as const;
export type VoiceDictationQuotaWarningLevel = (typeof VOICE_DICTATION_QUOTA_WARNING_LEVELS)[number];

export const VOICE_DICTATION_AUDIO_CODECS = ["pcm16", "opus"] as const;
export type VoiceDictationAudioCodec = (typeof VOICE_DICTATION_AUDIO_CODECS)[number];

export const VOICE_DICTATION_TRANSPORTS = ["ws", "http_fallback"] as const;
export type VoiceDictationTransportKind = (typeof VOICE_DICTATION_TRANSPORTS)[number];

export const VOICE_DICTATION_FALLBACK_REASONS = [
  "connect_failed",
  "mid_stream_drop",
  "stop_timeout",
  "manual_retry",
] as const;
export type VoiceDictationFallbackReason = (typeof VOICE_DICTATION_FALLBACK_REASONS)[number];

export const VOICE_DICTATION_FALLBACK_ATTEMPTS = ["auto", "network_back", "manual"] as const;
export type VoiceDictationFallbackAttempt = (typeof VOICE_DICTATION_FALLBACK_ATTEMPTS)[number];

export const VOICE_DICTATION_FALLBACK_RESULTS = [
  "ok",
  "failed",
  "expired",
  "discarded_user_edited",
] as const;
export type VoiceDictationFallbackResult = (typeof VOICE_DICTATION_FALLBACK_RESULTS)[number];

const AUDIO_CODEC_TOKEN_RE = /^[a-z0-9_]{1,32}$/;
const MAX_AUDIO_CODECS = 16;

/** Optional server-issued client timing, codec, and quota-hint policy returned in `201` permit responses. */
export type VoiceDictationClientPolicy = {
  /** Max connect-to-`ready` wait (integer ms) for any single dial (primary or `fallbackUrl`). */
  connectTimeoutMs?: number;
  /** When `fallbackUrl` is present: max wait (integer ms) for primary `url` to reach `ready` before switching once to `fallbackUrl`. */
  fallbackAfterMs?: number;
  /** Max wait (integer ms) after sending `stop`/`finish` for `done`/`finished`. */
  stopDrainTimeoutMs?: number;
  /** Trailing mic capture window (integer ms) after normal manual stop/release. */
  stopPostRollMs?: number;
  /** Logical pre-`ready` audio buffer window (integer ms; clients also enforce their own local OOM cap). */
  preReadyBufferMs?: number;
  /** Server-computed low-quota hint (`"none"` includes `holt-live` fail-open `quota_degraded`). */
  quotaWarning?: VoiceDictationQuotaWarningLevel;
  /** Server-permitted streaming audio codecs (e.g. `["pcm16"]` or `["opus", "pcm16"]`). Missing or lacking `"opus"` fails closed to PCM16. */
  audioCodecs?: readonly string[];
  /** Whether weak-network HTTP whole-utterance fallback (`POST /v1/dictate` via `mode: "http"` permits) is enabled. Defaults to `false` when omitted or non-boolean. */
  httpFallback?: boolean;
  /** Whether dictation v3 reusable 1-hour WebSocket tokens (`reusable: true` on `POST /api/voice/dictation/permits`) are enabled. Defaults to `false` when omitted or non-boolean (#wg-live:#62). */
  reusablePermit?: boolean;
};

/** Fully resolved & locally clamped client policy ready for transport/controller consumption. */
export type ResolvedVoiceDictationClientPolicy = Readonly<{
  connectTimeoutMs: number;
  fallbackAfterMs: number;
  stopDrainTimeoutMs: number;
  stopPostRollMs: number;
  preReadyBufferMs: number;
  quotaWarning: VoiceDictationQuotaWarningLevel;
  audioCodecs: readonly VoiceDictationAudioCodec[];
  httpFallback: boolean;
  reusablePermit: boolean;
}>;

/** Local client defaults applied when the server omits `clientPolicy` or individual fields. */
export const VOICE_DICTATION_CLIENT_POLICY_DEFAULTS: ResolvedVoiceDictationClientPolicy = Object.freeze({
  connectTimeoutMs: 10_000,
  fallbackAfterMs: 4_000,
  stopDrainTimeoutMs: 10_500,
  stopPostRollMs: 300,
  preReadyBufferMs: 10_000,
  quotaWarning: "none",
  audioCodecs: Object.freeze(["pcm16"] as const),
  httpFallback: false,
  reusablePermit: false,
});

/** Hard client-side min/max bounds (ms); server values outside these bounds are clamped locally. */
export const VOICE_DICTATION_CLIENT_POLICY_BOUNDS = Object.freeze({
  connectTimeoutMs: Object.freeze({ min: 2_000, max: 30_000 }),
  fallbackAfterMs: Object.freeze({ min: 1_000, max: 15_000 }),
  stopDrainTimeoutMs: Object.freeze({ min: 2_000, max: 30_000 }),
  stopPostRollMs: Object.freeze({ min: 0, max: 1_000 }),
  preReadyBufferMs: Object.freeze({ min: 2_000, max: 30_000 }),
});

function isKnownQuotaWarning(raw: unknown): raw is VoiceDictationQuotaWarningLevel {
  return raw === "none" || raw === "low" || raw === "critical";
}

function parseIntegerField(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
}

function parseBooleanField(raw: unknown): boolean | undefined {
  return typeof raw === "boolean" ? raw : undefined;
}

function clampInt(value: number, bounds: Readonly<{ min: number; max: number }>): number {
  return Math.min(bounds.max, Math.max(bounds.min, value));
}

function parseAudioCodecsField(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !AUDIO_CODEC_TOKEN_RE.test(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
    if (out.length >= MAX_AUDIO_CODECS) break;
  }
  return out.length > 0 ? out : undefined;
}

function resolveAudioCodecs(raw: readonly string[] | undefined): readonly VoiceDictationAudioCodec[] {
  if (!raw || raw.length === 0) return VOICE_DICTATION_CLIENT_POLICY_DEFAULTS.audioCodecs;
  const known: VoiceDictationAudioCodec[] = [];
  for (const token of raw) {
    if ((token === "opus" || token === "pcm16") && !known.includes(token)) {
      known.push(token);
    }
  }
  if (!known.includes("pcm16")) known.push("pcm16");
  return known;
}

/** True when the resolved server-issued `clientPolicy` permits streaming raw Opus packets. */
export function isVoiceDictationOpusAllowed(
  policy: Pick<ResolvedVoiceDictationClientPolicy, "audioCodecs">,
): boolean {
  return policy.audioCodecs.includes("opus");
}

/** True when the resolved server-issued `clientPolicy` permits weak-network HTTP whole-utterance fallback. */
export function isVoiceDictationHttpFallbackAllowed(
  policy: Pick<ResolvedVoiceDictationClientPolicy, "httpFallback">,
): boolean {
  return policy.httpFallback === true;
}

/** True when the resolved server-issued `clientPolicy` permits dictation v3 reusable 1-hour WebSocket permits (#wg-live:#62). */
export function isVoiceDictationReusablePermitAllowed(
  policy: Pick<ResolvedVoiceDictationClientPolicy, "reusablePermit">,
): boolean {
  return policy.reusablePermit === true;
}

/**
 * Leniently parse wire `clientPolicy` at the client trust boundary.
 * Never rejects a permit: non-object input returns `undefined`, non-integer
 * numeric fields are dropped as omitted, unrecognized `quotaWarning` values
 * degrade to `"none"`, non-array or malformed `audioCodecs` entries are
 * dropped, and non-boolean `httpFallback` / `reusablePermit` values are
 * dropped as omitted.
 */
export function parseVoiceDictationClientPolicy(raw: unknown): VoiceDictationClientPolicy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const connectTimeoutMs = parseIntegerField(record.connectTimeoutMs);
  const fallbackAfterMs = parseIntegerField(record.fallbackAfterMs);
  const stopDrainTimeoutMs = parseIntegerField(record.stopDrainTimeoutMs);
  const stopPostRollMs = parseIntegerField(record.stopPostRollMs);
  const preReadyBufferMs = parseIntegerField(record.preReadyBufferMs);
  const hasQuotaWarning = record.quotaWarning !== undefined;
  const quotaWarning = hasQuotaWarning
    ? (isKnownQuotaWarning(record.quotaWarning) ? record.quotaWarning : "none")
    : undefined;
  const audioCodecs = parseAudioCodecsField(record.audioCodecs);
  const httpFallback = parseBooleanField(record.httpFallback);
  const reusablePermit = parseBooleanField(record.reusablePermit);

  if (
    connectTimeoutMs === undefined
    && fallbackAfterMs === undefined
    && stopDrainTimeoutMs === undefined
    && stopPostRollMs === undefined
    && preReadyBufferMs === undefined
    && quotaWarning === undefined
    && audioCodecs === undefined
    && httpFallback === undefined
    && reusablePermit === undefined
  ) {
    return undefined;
  }

  return {
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(fallbackAfterMs !== undefined ? { fallbackAfterMs } : {}),
    ...(stopDrainTimeoutMs !== undefined ? { stopDrainTimeoutMs } : {}),
    ...(stopPostRollMs !== undefined ? { stopPostRollMs } : {}),
    ...(preReadyBufferMs !== undefined ? { preReadyBufferMs } : {}),
    ...(quotaWarning !== undefined ? { quotaWarning } : {}),
    ...(audioCodecs !== undefined ? { audioCodecs } : {}),
    ...(httpFallback !== undefined ? { httpFallback } : {}),
    ...(reusablePermit !== undefined ? { reusablePermit } : {}),
  };
}

/**
 * Resolve `clientPolicy` into complete, locally clamped timings and enforce
 * dial & buffer invariants:
 * - When `hasFallbackUrl` is true:
 *   - `fallbackAfterMs <= connectTimeoutMs` (primary dial cannot outlive the single-dial cap).
 *   - `fallbackAfterMs + connectTimeoutMs <= preReadyBufferMs` (opening speech is not evicted before fallback `ready`).
 * - Otherwise: `connectTimeoutMs <= preReadyBufferMs`.
 */
export function resolveVoiceDictationClientPolicy(
  raw: unknown,
  options: { hasFallbackUrl?: boolean } = {},
): ResolvedVoiceDictationClientPolicy {
  const parsed = parseVoiceDictationClientPolicy(raw);
  const d = VOICE_DICTATION_CLIENT_POLICY_DEFAULTS;
  const b = VOICE_DICTATION_CLIENT_POLICY_BOUNDS;

  let connectTimeoutMs = parsed?.connectTimeoutMs !== undefined
    ? clampInt(parsed.connectTimeoutMs, b.connectTimeoutMs)
    : d.connectTimeoutMs;
  let fallbackAfterMs = parsed?.fallbackAfterMs !== undefined
    ? clampInt(parsed.fallbackAfterMs, b.fallbackAfterMs)
    : d.fallbackAfterMs;
  const stopDrainTimeoutMs = parsed?.stopDrainTimeoutMs !== undefined
    ? clampInt(parsed.stopDrainTimeoutMs, b.stopDrainTimeoutMs)
    : d.stopDrainTimeoutMs;
  const stopPostRollMs = parsed?.stopPostRollMs !== undefined
    ? clampInt(parsed.stopPostRollMs, b.stopPostRollMs)
    : d.stopPostRollMs;
  let preReadyBufferMs = parsed?.preReadyBufferMs !== undefined
    ? clampInt(parsed.preReadyBufferMs, b.preReadyBufferMs)
    : d.preReadyBufferMs;

  if (options.hasFallbackUrl) {
    if (fallbackAfterMs > connectTimeoutMs) {
      fallbackAfterMs = connectTimeoutMs;
    }
    const neededBufferMs = fallbackAfterMs + connectTimeoutMs;
    if (neededBufferMs > preReadyBufferMs) {
      preReadyBufferMs = Math.min(b.preReadyBufferMs.max, neededBufferMs);
    }
    if (fallbackAfterMs + connectTimeoutMs > preReadyBufferMs) {
      connectTimeoutMs = preReadyBufferMs - fallbackAfterMs;
    }
  } else if (connectTimeoutMs > preReadyBufferMs) {
    preReadyBufferMs = connectTimeoutMs;
  }

  return {
    connectTimeoutMs,
    fallbackAfterMs,
    stopDrainTimeoutMs,
    stopPostRollMs,
    preReadyBufferMs,
    quotaWarning: parsed?.quotaWarning ?? d.quotaWarning,
    audioCodecs: resolveAudioCodecs(parsed?.audioCodecs),
    httpFallback: parsed?.httpFallback ?? d.httpFallback,
    reusablePermit: parsed?.reusablePermit ?? d.reusablePermit,
  };
}

export type VoiceDictationFallbackSwitchDecision = Readonly<{
  action: "switch_to_fallback" | "fail_connection_lost";
  usedFallback: boolean;
}>;

/**
 * Shared fallback-switching decision rule (mirrored identically on Web/Desktop
 * and Mobile, pinned by `voiceDictationClientPolicy.vectors.json`):
 * - Before `ready` and not yet switched, if `hasFallbackUrl` is true, switch
 *   once to `fallbackUrl` (`usedFallback: true`).
 * - Otherwise fail with `connection_lost`, preserving `usedFallback: alreadySwitched`.
 */
export function decideVoiceDictationFallbackSwitch(input: {
  hasFallbackUrl: boolean;
  reachedReady: boolean;
  alreadySwitched: boolean;
}): VoiceDictationFallbackSwitchDecision {
  if (input.hasFallbackUrl && !input.reachedReady && !input.alreadySwitched) {
    return { action: "switch_to_fallback", usedFallback: true };
  }
  return { action: "fail_connection_lost", usedFallback: input.alreadySwitched };
}
