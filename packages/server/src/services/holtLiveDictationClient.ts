/**
 * holt-live streaming dictation client (#raft-feature-flag:#24): mints short-lived,
 * single-use browser permits (`POST /v1/permits`) for `wss://.../v1/stream`.
 *
 * Deployment config: `HOLT_LIVE_URL` (the API origin) and a dedicated
 * `HOLT_LIVE_DICTATION_API_TOKEN` with `voice:permit` scope only. It NEVER
 * falls back to `HOLT_LIVE_API_TOKEN` (voice calls), keeping credential
 * boundaries separate. The token is never logged or returned, and an error
 * never carries holt-live's response text.
 */
import type { VoiceDictationContext, VoiceDictationV2Quota } from "@botiverse/raft-shared";
import { HoltLiveError, type HoltLiveConfig, type HoltLiveFeedbackPayload, type HoltLiveTransport } from "./holtLiveClient";

const REQUEST_TIMEOUT_MS = 10_000;

/** BCP-47 language pattern accepted by holt-live `POST /v1/permits` (PR #2394). */
const PERMIT_LANGUAGE_PATTERN = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;

/** Typed refusal thrown when holt-live rejects a v2 dictation permit with `429 E_QUOTA`. */
export class HoltLiveDictationQuotaError extends Error {
  readonly status = 429;
  readonly code = "E_QUOTA";
  readonly quota: VoiceDictationV2Quota;

  constructor(quota: VoiceDictationV2Quota) {
    super("holt-live dictation quota exceeded");
    this.name = "HoltLiveDictationQuotaError";
    this.quota = quota;
  }
}

function parseQuotaSummary(raw: unknown): VoiceDictationV2Quota | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const q = raw as Record<string, unknown>;
  const usedSeconds = typeof q.used_seconds === "number" && Number.isFinite(q.used_seconds) && q.used_seconds >= 0
    ? Math.floor(q.used_seconds)
    : null;
  const limitSeconds = typeof q.limit_seconds === "number" && Number.isFinite(q.limit_seconds) && q.limit_seconds >= 1
    ? Math.floor(q.limit_seconds)
    : null;
  const remainingSeconds = typeof q.remaining_seconds === "number" && Number.isFinite(q.remaining_seconds) && q.remaining_seconds >= 0
    ? Math.floor(q.remaining_seconds)
    : null;
  const resetsAt = typeof q.resets_at === "string" && q.resets_at.length > 0 && !Number.isNaN(Date.parse(q.resets_at))
    ? q.resets_at
    : null;
  if (usedSeconds === null || limitSeconds === null || remainingSeconds === null || resetsAt === null) {
    return null;
  }
  return { usedSeconds, limitSeconds, remainingSeconds, resetsAt };
}

function extractHoltErrorCode(json: Record<string, unknown> | null): string | null {
  const nested = json?.error && typeof json.error === "object" && !Array.isArray(json.error)
    ? (json.error as Record<string, unknown>).code
    : undefined;
  const rawCode = typeof nested === "string" ? nested : typeof json?.code === "string" ? json.code : null;
  return rawCode ? rawCode.slice(0, 64) : null;
}

function hasNonEmptyContext(context: VoiceDictationContext | undefined): context is VoiceDictationContext {
  if (!context) return false;
  return (context.general?.length ?? 0) > 0
    || Boolean(context.text && context.text.length > 0)
    || (context.terms?.length ?? 0) > 0
    || Boolean(context.draft_before && context.draft_before.length > 0)
    || Boolean(context.draft_after && context.draft_after.length > 0)
    || (context.contact_hints?.length ?? 0) > 0;
}

export function resolveHoltLiveDictationConfig(env: NodeJS.ProcessEnv = process.env): HoltLiveConfig | null {
  const token = env.HOLT_LIVE_DICTATION_API_TOKEN?.trim();
  const raw = env.HOLT_LIVE_URL?.trim();
  if (!token || !raw || /\s/.test(token)) return null;
  try {
    const url = new URL(raw);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    return { baseUrl: url.origin, token };
  } catch {
    return null;
  }
}

function validStreamUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "wss:" && !(local && url.protocol === "ws:")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Optional client-facing Raft edge WebSocket URL for composer voice dictation
 * (`HOLT_LIVE_PUBLIC_STREAM_URL`, e.g. `wss://api.raft.build/live/v1/stream`;
 * #wg-call:#3). Used only when `dictation_via_raft_edge_v0` is enabled for the
 * Server; unset or invalid values fail safe to holt-live's direct stream URL.
 */
export function resolveHoltLivePublicStreamUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HOLT_LIVE_PUBLIC_STREAM_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "wss:" && !(local && url.protocol === "ws:")) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export type HoltLiveDictationPermitInput = {
  sub: string;
  language?: string;
  /** Server-assembled hotwords (fixed Raft glossary + visible conversation terms), <= 3.5 KiB UTF-8 JSON. */
  hot?: Record<string, number>;
  /** Server-assembled structured ASR context stored by holt-live in memory by permit `jti` (PR #2399). */
  context?: VoiceDictationContext;
};

export type HoltLiveDictationPermit = {
  permit: string;
  jti?: string;
  url: string;
  ttlMs: number;
};

export type HoltLiveDictationV2PermitInput = {
  sub: string;
  protocolVersion: 2;
  maxDurationMs: number;
  dailyLimitSeconds: number;
  quotaScope: string;
  refine?: "utterance" | "session" | "both" | "none";
  language?: string;
  hot?: Record<string, number>;
  context?: VoiceDictationContext;
};

export type HoltLiveDictationV2Permit = {
  permit: string;
  jti: string;
  url: string;
  ttlMs: number;
  maxDurationMs: number;
  quota: VoiceDictationV2Quota;
  quotaDegraded?: boolean;
};

export type HoltLiveDictationClient = {
  issueDictationPermit(input: HoltLiveDictationPermitInput): Promise<HoltLiveDictationPermit>;
  issueDictationPermitV2(input: HoltLiveDictationV2PermitInput): Promise<HoltLiveDictationV2Permit>;
  submitFeedback?(payload: HoltLiveFeedbackPayload): Promise<void>;
};

export function createHoltLiveDictationClient(
  config: HoltLiveConfig,
  transport: HoltLiveTransport = fetch,
): HoltLiveDictationClient {
  async function postJson(path: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> | null }> {
    let response: Response;
    try {
      response = await transport(`${config.baseUrl}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new HoltLiveError(0, null);
    }
    const json = await response.json().then(
      (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null),
      () => null,
    );
    return { status: response.status, json };
  }

  return {
    async issueDictationPermit(input) {
      const language = input.language && PERMIT_LANGUAGE_PATTERN.test(input.language) ? input.language : undefined;
      const { status, json } = await postJson("/v1/permits", {
        sub: input.sub,
        purpose: "dictation",
        ...(language ? { language } : {}),
        ...(input.hot && Object.keys(input.hot).length > 0 ? { hot: input.hot } : {}),
        ...(hasNonEmptyContext(input.context) ? { context: input.context } : {}),
      });
      if (status !== 200 && status !== 201) {
        throw new HoltLiveError(status, extractHoltErrorCode(json));
      }
      const permit = typeof json?.permit === "string" && json.permit.length > 0 ? json.permit : null;
      const jti = typeof json?.jti === "string" && json.jti.length > 0 ? json.jti : undefined;
      const url = validStreamUrl(json?.url);
      const ttlMs = typeof json?.ttl_ms === "number" && Number.isFinite(json.ttl_ms) && json.ttl_ms > 0 ? Math.floor(json.ttl_ms) : null;
      if (!permit || !url || ttlMs === null) {
        throw new HoltLiveError(status, "malformed_reply");
      }
      return { permit, ...(jti ? { jti } : {}), url, ttlMs };
    },

    async issueDictationPermitV2(input) {
      const language = input.language && PERMIT_LANGUAGE_PATTERN.test(input.language) ? input.language : undefined;
      const { status, json } = await postJson("/v1/permits", {
        sub: input.sub,
        purpose: "dictation",
        protocol_version: 2,
        max_duration_ms: input.maxDurationMs,
        daily_limit_seconds: input.dailyLimitSeconds,
        quota_scope: input.quotaScope,
        ...(input.refine ? { refine: input.refine } : {}),
        ...(language ? { language } : {}),
        ...(input.hot && Object.keys(input.hot).length > 0 ? { hot: input.hot } : {}),
        ...(hasNonEmptyContext(input.context) ? { context: input.context } : {}),
      });
      if (status !== 200 && status !== 201) {
        const code = extractHoltErrorCode(json);
        if (status === 429 && code === "E_QUOTA") {
          const quota = parseQuotaSummary(json?.quota);
          if (quota) throw new HoltLiveDictationQuotaError(quota);
        }
        throw new HoltLiveError(status, code);
      }
      const permit = typeof json?.permit === "string" && json.permit.length > 0 ? json.permit : null;
      const url = validStreamUrl(json?.url);
      const ttlMs = typeof json?.ttl_ms === "number" && Number.isFinite(json.ttl_ms) && json.ttl_ms > 0 ? Math.floor(json.ttl_ms) : null;
      if (!permit || !url || ttlMs === null) {
        throw new HoltLiveError(status, "malformed_reply");
      }
      // Fail closed if an older holt-live ignored protocol_version: 2 and returned a v1 payload.
      const jti = typeof json?.jti === "string" && json.jti.length > 0 ? json.jti : null;
      const maxDurationMs = typeof json?.max_duration_ms === "number" && Number.isFinite(json.max_duration_ms) && json.max_duration_ms > 0
        ? Math.floor(json.max_duration_ms)
        : null;
      const quota = parseQuotaSummary(json?.quota);
      if (!jti || maxDurationMs === null || !quota) {
        throw new HoltLiveError(status, "v2_unsupported");
      }
      return {
        permit,
        jti,
        url,
        ttlMs,
        maxDurationMs,
        quota,
        ...(json?.quota_degraded === true ? { quotaDegraded: true } : {}),
      };
    },

    async submitFeedback(payload) {
      const { status, json } = await postJson("/v1/feedback", payload as unknown as Record<string, unknown>);
      if (status < 200 || status >= 300) {
        throw new HoltLiveError(status, extractHoltErrorCode(json));
      }
    },
  };
}
