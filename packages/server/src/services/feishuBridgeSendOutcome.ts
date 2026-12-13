/**
 * Feishu (飞书) send results classified for the delivery worker (design
 * "飞书 bridge MVP" v5, 5.5 and 3.3). Pure; the send adapter that calls it is
 * F5, and maps these onto the worker's ExternalDeliveryProviderResult.
 *
 * Sources:
 * - 发送消息 / 回复消息 error codes:
 *   https://open.feishu.cn/document/server-docs/im-v1/message/create
 *   https://open.feishu.cn/document/server-docs/im-v1/message/reply
 * - 频控 (HTTP 429, 99991400, `x-ogw-ratelimit-reset` in seconds):
 *   https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control
 * - 通用错误码 (token and app credential codes):
 *   https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code
 * - tenant_access_token/internal:
 *   https://open.feishu.cn/document/ukTMukTMukTM/ukDNz4SO0MjL5QzM/auth-v3/auth/tenant_access_token_internal
 */

export const FEISHU_RATE_LIMIT_DEFAULT_MS = 5_000;
export const FEISHU_RATE_LIMIT_MIN_MS = 1_000;
export const FEISHU_RATE_LIMIT_MAX_MS = 60 * 60 * 1000;
export const FEISHU_TRANSIENT_BASE_DELAY_MS = 5_000;

/** 99991400 (generic), 230020 (send: chat rate limit). HTTP 429 is rate limited whatever the code. */
const RATE_LIMIT_CODES = new Set([99991400, 230020]);
/**
 * The access token sent was not accepted: drop the cached tenant_access_token,
 * fetch a new one and send once more (3.3).
 * 99991661 no token, 99991663 invalid/expired, 99991665 tenant token invalid,
 * 99991671 token format wrong.
 */
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991665, 99991671]);
/**
 * tenant_access_token/internal refused the App ID / App Secret, or the app is
 * disabled or not installed: the install becomes reauth_required (3.3).
 * 10014 app unavailable, 10015 wrong App
 * Secret, 20002 app_id/app_secret mismatch, 50003 invalid app_id, 99991543
 * app_id/secret does not exist, 99991662 app not in use, 99991673 app not
 * authorized for the tenant, 11207/11209/11210/20009 app not available or not
 * installed. The full list is confirmed on staging with a wrong Secret (3.3).
 */
const CREDENTIALS_INVALID_CODES = new Set([
  10014, 10015, 20002, 50003, 99991543, 99991662, 99991673, 11207, 11209, 11210, 20009,
]);

export type FeishuBindingPauseReason = "provider_bot_removed" | "provider_channel_deleted";

export type FeishuSendOutcome =
  | { kind: "accepted"; providerMessageId: string; providerThreadId: string | null }
  | { kind: "rate_limited"; retryAfterMs: number; reasonCode: string }
  | { kind: "transient_failure"; baseDelayMs: number; reasonCode: string }
  /** The token was refused: refresh it and send once more; a second refusal is transient_failure. */
  | { kind: "token_invalid"; reasonCode: string }
  /** Feishu said the message was not created; resend in the fallback shape with a new uuid (5.4). */
  | { kind: "fallback"; shape: FeishuSendFallback; reasonCode: string }
  | {
    kind: "deterministic_failure";
    reasonCode: string;
    pauseBinding?: FeishuBindingPauseReason;
    /** What the card or Raft's failure notice shows (5.5's 附带动作). */
    visible?: "permission_missing" | "chat_muted" | "content_rejected" | "content_too_long";
  }
  | { kind: "outcome_unknown"; reasonCode: string };

/** How a send request ended, as the adapter saw it. */
export type FeishuSendAttempt =
  /** Failed before any byte could reach Feishu (DNS, connection refused). */
  | { transport: "not_sent"; reason: string }
  /** Sent, then the connection dropped or timed out: Feishu may have created the message. */
  | { transport: "sent_no_response"; reason: string }
  | {
    transport: "response";
    httpStatus: number;
    /** `x-ogw-ratelimit-reset` header value, if any. */
    rateLimitReset?: string | null;
    /** The parsed JSON body, if it was JSON. */
    body: unknown;
  };

/** `x-ogw-ratelimit-reset` (seconds) as a wait in ms, clamped to [1 s, 1 h]; 5 s when absent or unreadable. */
export function feishuRateLimitRetryAfterMs(rateLimitReset: string | null | undefined): number {
  const seconds = rateLimitReset === null || rateLimitReset === undefined || rateLimitReset.trim() === ""
    ? Number.NaN
    : Number(rateLimitReset);
  if (!Number.isFinite(seconds) || seconds < 0) return FEISHU_RATE_LIMIT_DEFAULT_MS;
  return Math.min(FEISHU_RATE_LIMIT_MAX_MS, Math.max(FEISHU_RATE_LIMIT_MIN_MS, Math.round(seconds * 1000)));
}

function readBody(body: unknown): { code: number | null; messageId: string | null; threadId: string | null; rootId: string | null } {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const code = typeof record.code === "number" && Number.isInteger(record.code) ? record.code : null;
  const data = record.data && typeof record.data === "object" ? record.data as Record<string, unknown> : {};
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  return { code, messageId: text(data.message_id), threadId: text(data.thread_id), rootId: text(data.root_id) };
}

/** The request shape that was sent (5.4); recorded before sending, so it is known here. */
export type FeishuSendShape = "create" | "reply_in_thread" | "reply";
export type FeishuSendFallback = "reply_without_thread" | "top_level";

export interface FeishuSendRequestShape {
  shape: FeishuSendShape;
  /** The Feishu root a reply was sent to; null for `create`. */
  threadRootMessageId: string | null;
  /** Fallback transitions this delivery already took: each is allowed once. */
  fallbacksTaken?: readonly FeishuSendFallback[];
}

/**
 * 5.5: classify one send (`POST im/v1/messages` or `messages/:id/reply`).
 *
 * Precedence: the HTTP status decides before the body. A request that was
 * sent and answered 5xx stays outcome_unknown whatever code the body carries
 * (5.6: keep the original target, shape and uuid), so a 5xx never pauses a
 * binding or triggers a fallback. A fallback (5.4) follows only Feishu's
 * definitive rejection of the shape it applies to: 230071 only for a reply
 * sent in a thread, 230011 / 230019 only for a reply; each transition once.
 */
export function classifyFeishuSendAttempt(
  attempt: FeishuSendAttempt,
  request: FeishuSendRequestShape,
): FeishuSendOutcome {
  if (attempt.transport === "not_sent") {
    return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: `feishu_not_sent:${attempt.reason}` };
  }
  if (attempt.transport === "sent_no_response") {
    return { kind: "outcome_unknown", reasonCode: `feishu_no_response:${attempt.reason}` };
  }
  const { code, messageId } = readBody(attempt.body);
  const codeReason = code === null ? `feishu_http_${attempt.httpStatus}` : `feishu_${code}`;
  if (attempt.httpStatus === 429) {
    return { kind: "rate_limited", retryAfterMs: feishuRateLimitRetryAfterMs(attempt.rateLimitReset), reasonCode: codeReason };
  }
  if (attempt.httpStatus >= 500) {
    // Sent, and the server failed: Feishu may still have created the message.
    return { kind: "outcome_unknown", reasonCode: code === null ? codeReason : `feishu_http_${attempt.httpStatus}_${code}` };
  }
  if (code === null) {
    // No Feishu code (a gateway page, an unreadable body) after the request was sent.
    return { kind: "outcome_unknown", reasonCode: codeReason };
  }
  if (RATE_LIMIT_CODES.has(code)) {
    return { kind: "rate_limited", retryAfterMs: feishuRateLimitRetryAfterMs(attempt.rateLimitReset), reasonCode: codeReason };
  }
  if (code === 0) {
    // code 0 without a message_id cannot become a thread root or a link: Feishu's
    // answer is not usable, so it is not "accepted" (5.6 keeps it for review).
    if (!messageId || attempt.httpStatus < 200 || attempt.httpStatus > 299) {
      return { kind: "outcome_unknown", reasonCode: "feishu_accepted_without_message_id" };
    }
    return {
      kind: "accepted",
      providerMessageId: messageId,
      providerThreadId: request.shape === "create" ? null : request.threadRootMessageId,
    };
  }
  const reasonCode = codeReason;
  if (TOKEN_INVALID_CODES.has(code)) return { kind: "token_invalid", reasonCode };
  const taken = request.fallbacksTaken ?? [];
  switch (code) {
    case 230049:
      return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode };
    case 230071:
      return request.shape === "reply_in_thread" && !taken.includes("reply_without_thread")
        ? { kind: "fallback", shape: "reply_without_thread", reasonCode }
        : { kind: "deterministic_failure", reasonCode };
    case 230011:
    case 230019:
      return request.shape !== "create" && !taken.includes("top_level")
        ? { kind: "fallback", shape: "top_level", reasonCode }
        : { kind: "deterministic_failure", reasonCode };
    case 230002:
      return { kind: "deterministic_failure", reasonCode, pauseBinding: "provider_bot_removed" };
    case 232009:
      return { kind: "deterministic_failure", reasonCode, pauseBinding: "provider_channel_deleted" };
    case 230006:
    case 230027:
      return { kind: "deterministic_failure", reasonCode, visible: "permission_missing" };
    case 230018:
    case 230035:
      return { kind: "deterministic_failure", reasonCode, visible: "chat_muted" };
    case 230022:
    case 230028:
      return { kind: "deterministic_failure", reasonCode, visible: "content_rejected" };
    case 230025:
      return { kind: "deterministic_failure", reasonCode, visible: "content_too_long" };
    default:
      return { kind: "deterministic_failure", reasonCode };
  }
}

export type FeishuTenantTokenOutcome =
  | { kind: "token"; token: string; expiresInSeconds: number }
  | { kind: "rate_limited"; retryAfterMs: number; reasonCode: string }
  | { kind: "transient_failure"; baseDelayMs: number; reasonCode: string }
  /** 3.3: install → reauth_required (provider_credentials_invalid), binding paused, delivery deterministic_failure. */
  | { kind: "credentials_invalid"; reasonCode: string };

/**
 * 3.3: classify `POST auth/v3/tenant_access_token/internal`. No message can
 * be created by this call, so a lost response is just transient. As for
 * sends, the HTTP status decides first: only a definitive (non-5xx) answer
 * with an app-credential code means credentials_invalid.
 */
export function classifyFeishuTenantTokenAttempt(attempt: FeishuSendAttempt): FeishuTenantTokenOutcome {
  if (attempt.transport !== "response") {
    return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: `feishu_token_${attempt.transport}:${attempt.reason}` };
  }
  const record = attempt.body && typeof attempt.body === "object" ? attempt.body as Record<string, unknown> : {};
  const code = typeof record.code === "number" && Number.isInteger(record.code) ? record.code : null;
  if (attempt.httpStatus === 429 || (attempt.httpStatus < 500 && code !== null && RATE_LIMIT_CODES.has(code))) {
    return {
      kind: "rate_limited",
      retryAfterMs: feishuRateLimitRetryAfterMs(attempt.rateLimitReset),
      reasonCode: code === null ? "feishu_http_429" : `feishu_${code}`,
    };
  }
  if (attempt.httpStatus >= 500) {
    // A server failure says nothing about the credentials, whatever code the body carries.
    return {
      kind: "transient_failure",
      baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS,
      reasonCode: code === null ? `feishu_http_${attempt.httpStatus}` : `feishu_http_${attempt.httpStatus}_${code}`,
    };
  }
  if (code === 0) {
    const token = record.tenant_access_token;
    const expire = record.expire;
    if (typeof token === "string" && token !== "" && typeof expire === "number" && expire > 0) {
      return { kind: "token", token, expiresInSeconds: expire };
    }
    return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: "feishu_token_malformed" };
  }
  if (code !== null && CREDENTIALS_INVALID_CODES.has(code)) return { kind: "credentials_invalid", reasonCode: `feishu_${code}` };
  return {
    kind: "transient_failure",
    baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS,
    reasonCode: code === null ? `feishu_http_${attempt.httpStatus}` : `feishu_${code}`,
  };
}
