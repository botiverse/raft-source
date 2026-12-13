/**
 * Configuration surface for Raft's internal voice dictation engine (#wg-live:#67).
 *
 * Design principles:
 * - Minimum viable config is a single `SONIOX_API_KEY`: every other knob has a
 *   sane default (`SONIOX_REGION=us`, HKDF permit secret derived from
 *   `JWT_SECRET`, endpoints derived from `SERVER_URL` or request origin).
 * - Zero domain/port/path allowlists on operator-configured URLs (`VOICE_DICTATION_PUBLIC_URL`,
 *   `VOICE_DICTATION_REFINE_BASE_URL`): whatever the deployer configured is used
 *   verbatim after basic URL parseability checks.
 * - Optional LLM transcript refinement accepts exactly ONE OpenAI-compatible
 *   config group (`VOICE_DICTATION_REFINE_API_KEY`, `VOICE_DICTATION_REFINE_BASE_URL`,
 *   `VOICE_DICTATION_REFINE_MODEL`) with NO multi-provider env fallbacks.
 */
import { hkdfSync } from "node:crypto";

export const SONIOX_REGIONS = ["us", "eu", "jp", "in"] as const;
export type SonioxRegion = (typeof SONIOX_REGIONS)[number];
const SONIOX_REGION_SET = new Set<string>(SONIOX_REGIONS);

export const DEFAULT_SONIOX_MODEL = "stt-rt-v6";
export const DEFAULT_SONIOX_ASYNC_MODEL = "stt-async-v6";
export const DEFAULT_VOICE_DICTATION_REFINE_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_VOICE_DICTATION_REFINE_MODEL = "deepseek-flash";
export const DEFAULT_DEEPSEEK_REFINE_EXTRA_BODY: Readonly<Record<string, unknown>> = {
  thinking: { type: "disabled" },
};
export const DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA = 50;
export const DEFAULT_MAX_WARM_STREAMS_PER_REPLICA = 150;

export const VOICE_LIVE_STREAM_PATH = "/api/voice/live/v1/stream";
export const VOICE_LIVE_DICTATE_PATH = "/api/voice/live/v1/dictate";
export const VOICE_LIVE_HEALTH_PATH = "/api/voice/live/health";

const PERMIT_HKDF_SALT = Buffer.from("raft-live", "utf8");
const PERMIT_HKDF_INFO = Buffer.from("raft-voice-dictation-permit-v1", "utf8");
const PERMIT_KEY_BYTES = 32;

export interface VoiceLiveSonioxConfig {
  apiKey: string;
  region: SonioxRegion;
  rtHost: string;
  rtUrl: string;
  apiOrigin: string;
  model: string;
  asyncModel: string;
}

export interface VoiceLiveRefineConfig {
  apiKey: string;
  baseUrl: string;
  chatCompletionsUrl: string;
  model: string;
  extraBody?: Readonly<Record<string, unknown>>;
}

export interface VoiceLiveCapacityConfig {
  maxActiveStreamsPerReplica: number;
  maxWarmStreamsPerReplica: number;
}

export interface VoiceLiveEndpointUrls {
  streamUrl: string;
  dictateUrl: string;
  healthUrl: string;
}

const warnedUnknownRegions = new Set<string>();

/** Clear unknown-region warning dedupe cache (tests only). */
export function resetVoiceLiveConfigWarningsForTests(): void {
  warnedUnknownRegions.clear();
}

export function sonioxHostsForRegion(region: SonioxRegion): { rtHost: string; rtUrl: string; apiOrigin: string } {
  const sub = region !== "us" ? `.${region}` : "";
  const rtHost = `stt-rt${sub}.soniox.com`;
  return {
    rtHost,
    rtUrl: `wss://${rtHost}/transcribe-websocket`,
    apiOrigin: `https://api${sub}.soniox.com`,
  };
}

export function resolveVoiceLiveSonioxConfig(
  env: NodeJS.ProcessEnv = process.env,
  onUnknownRegion?: (raw: string) => void,
): VoiceLiveSonioxConfig | null {
  const apiKey = env.SONIOX_API_KEY?.trim() ?? "";
  if (!apiKey) return null;

  const rawRegion = env.SONIOX_REGION?.trim().toLowerCase() ?? "";
  let region: SonioxRegion = "us";
  if (rawRegion) {
    if (SONIOX_REGION_SET.has(rawRegion)) {
      region = rawRegion as SonioxRegion;
    } else {
      const clipped = rawRegion.slice(0, 20);
      if (!warnedUnknownRegions.has(clipped)) {
        warnedUnknownRegions.add(clipped);
        if (onUnknownRegion) {
          onUnknownRegion(clipped);
        } else {
          console.warn(`[voice-live] unknown SONIOX_REGION=${JSON.stringify(clipped)}; falling back to "us"`);
        }
      }
    }
  }

  const hosts = sonioxHostsForRegion(region);
  const model = env.SONIOX_MODEL?.trim() || DEFAULT_SONIOX_MODEL;
  const asyncModel = env.SONIOX_ASYNC_MODEL?.trim() || DEFAULT_SONIOX_ASYNC_MODEL;
  return {
    apiKey,
    region,
    ...hosts,
    model,
    asyncModel,
  };
}

/** True when `SONIOX_API_KEY` is configured on this deployment. */
export function isVoiceLiveConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SONIOX_API_KEY?.trim());
}

/**
 * Resolve the single optional OpenAI-compatible transcript refinement config.
 * Never falls back to `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, or `GEMINI_API_KEY`.
 * Setting `VOICE_DICTATION_REFINE_API_KEY` alone enables refinement using DeepSeek defaults
 * (`https://api.deepseek.com`, `deepseek-flash`, `thinking: { type: "disabled" }`).
 * When a non-DeepSeek custom `VOICE_DICTATION_REFINE_BASE_URL` is set,
 * `VOICE_DICTATION_REFINE_MODEL` MUST also be specified (so `deepseek-flash` is never
 * sent to an unrelated provider).
 */
export function resolveVoiceLiveRefineConfig(
  env: NodeJS.ProcessEnv = process.env,
): VoiceLiveRefineConfig | null {
  const apiKey = env.VOICE_DICTATION_REFINE_API_KEY?.trim() ?? "";
  if (!apiKey) return null;

  const rawBaseUrl = env.VOICE_DICTATION_REFINE_BASE_URL?.trim() || DEFAULT_VOICE_DICTATION_REFINE_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!parsed.hostname) return null;

  const host = parsed.hostname.toLowerCase();
  const isDeepSeek = host === "api.deepseek.com" || host.endsWith(".deepseek.com");
  const explicitModel = env.VOICE_DICTATION_REFINE_MODEL?.trim() ?? "";
  if (!explicitModel && !isDeepSeek) return null;
  const model = explicitModel || DEFAULT_VOICE_DICTATION_REFINE_MODEL;

  const trimmedBase = rawBaseUrl.replace(/\/+$/, "");
  const chatCompletionsUrl = trimmedBase.endsWith("/chat/completions")
    ? trimmedBase
    : `${trimmedBase}/chat/completions`;
  return {
    apiKey,
    baseUrl: trimmedBase,
    chatCompletionsUrl,
    model,
    ...(isDeepSeek ? { extraBody: DEFAULT_DEEPSEEK_REFINE_EXTRA_BODY } : {}),
  };
}

/**
 * Derive the 32-byte HMAC-SHA256 signing key for internal dictation permits.
 * Uses `VOICE_DICTATION_PERMIT_SECRET` if explicitly configured, otherwise derives a
 * domain-separated key from `JWT_SECRET` via HKDF-SHA256 so self-hosted deployments
 * need zero extra secret configuration.
 */
export function resolveVoiceLivePermitKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const explicit = env.VOICE_DICTATION_PERMIT_SECRET?.trim() ?? "";
  if (explicit) {
    return Buffer.from(hkdfSync("sha256", Buffer.from(explicit, "utf8"), PERMIT_HKDF_SALT, PERMIT_HKDF_INFO, PERMIT_KEY_BYTES));
  }
  const jwtSecret = env.JWT_SECRET?.trim() ?? "";
  if (!jwtSecret) return null;
  return Buffer.from(hkdfSync("sha256", Buffer.from(jwtSecret, "utf8"), PERMIT_HKDF_SALT, PERMIT_HKDF_INFO, PERMIT_KEY_BYTES));
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(max, parsed);
}

export function resolveVoiceLiveCapacityConfig(
  env: NodeJS.ProcessEnv = process.env,
): VoiceLiveCapacityConfig {
  return {
    maxActiveStreamsPerReplica: parsePositiveInt(
      env.VOICE_DICTATION_MAX_ACTIVE_STREAMS_PER_REPLICA,
      DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA,
      1_000,
    ),
    maxWarmStreamsPerReplica: parsePositiveInt(
      env.VOICE_DICTATION_MAX_WARM_STREAMS_PER_REPLICA,
      DEFAULT_MAX_WARM_STREAMS_PER_REPLICA,
      5_000,
    ),
  };
}

/**
 * Derive `/api/voice/live/v1/stream`, `/api/voice/live/v1/dictate`, and `/api/voice/live/health`
 * URLs from an operator-supplied `VOICE_DICTATION_PUBLIC_URL`, `SERVER_URL`, or request origin.
 * Intentionally enforces NO hostname, port, or domain allowlist.
 */
export function resolveVoiceLiveEndpointUrls(
  rawOrigin: string | null | undefined,
): VoiceLiveEndpointUrls | null {
  const trimmed = rawOrigin?.trim() ?? "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.hash) return null;

  let httpProtocol: "https:" | "http:";
  let wsProtocol: "wss:" | "ws:";
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    httpProtocol = "https:";
    wsProtocol = "wss:";
  } else if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    httpProtocol = "http:";
    wsProtocol = "ws:";
  } else {
    return null;
  }

  const basePath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/voice\/live\/v1\/(?:stream|dictate)$/, "")
    .replace(/\/api\/voice\/live\/health$/, "")
    .replace(/\/api\/voice\/live$/, "")
    .replace(/\/v1\/(?:stream|dictate)$/, "");

  const httpOrigin = `${httpProtocol}//${parsed.host}${basePath}`;
  const wsOrigin = `${wsProtocol}//${parsed.host}${basePath}`;
  return {
    streamUrl: `${wsOrigin}${VOICE_LIVE_STREAM_PATH}`,
    dictateUrl: `${httpOrigin}${VOICE_LIVE_DICTATE_PATH}`,
    healthUrl: `${httpOrigin}${VOICE_LIVE_HEALTH_PATH}`,
  };
}

/**
 * Resolve the public origin for internal dictation endpoints:
 * `VOICE_DICTATION_PUBLIC_URL` (explicit override) > `SERVER_URL` > fallback request origin.
 */
export function resolveVoiceLivePublicOrigin(
  env: NodeJS.ProcessEnv = process.env,
  fallbackOrigin?: string | null,
): string | null {
  const explicit = env.VOICE_DICTATION_PUBLIC_URL?.trim();
  if (explicit) return explicit;
  const serverUrl = env.SERVER_URL?.trim();
  if (serverUrl) return serverUrl;
  const fallback = fallbackOrigin?.trim();
  return fallback || null;
}
