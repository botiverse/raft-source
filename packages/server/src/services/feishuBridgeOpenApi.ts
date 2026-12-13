import {
  classifyFeishuTenantTokenAttempt,
  type FeishuSendAttempt,
  type FeishuTenantTokenOutcome,
} from "./feishuBridgeSendOutcome";

// The Feishu Open API calls the control plane makes (design "飞书 bridge MVP"
// v5, 1.1 and 3.2): tenant_access_token, bot info, tenant, chats.
//
// The origin is fixed in code per region (飞书 / Lark) and never comes from a
// request; only tests pass `originOverride` (the fake Feishu server, F1). Each
// call times out after 10 s. A failure carries Feishu's numeric error code at
// most: never the response body, its message text, a token or a secret, so
// nothing Feishu says reaches a log line, an error or a client.

export const FEISHU_OPEN_API_ORIGINS = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
} as const;
export type FeishuOpenApiRegion = keyof typeof FEISHU_OPEN_API_ORIGINS;

const REQUEST_TIMEOUT_MS = 10_000;
/** A chat list is read at most 5 pages of 100 (the Slack bridge's 500 cap). */
const CHAT_PAGE_SIZE = 100;
const CHAT_PAGE_LIMIT = 5;
/** Feishu's activate_status for a bot that is installed and enabled in the tenant. */
const BOT_ACTIVE_STATUS = 2;

export type FeishuApiFailure =
  /** The tenant_access_token was not accepted: drop it and fetch another. */
  | { ok: false; kind: "token_invalid"; code: number | null }
  | { ok: false; kind: "rate_limited"; code: number | null }
  /** Transport failure, timeout, 5xx or an unreadable answer. */
  | { ok: false; kind: "unavailable"; code: number | null }
  /** Feishu answered with a definitive refusal (a 4xx or a non-zero code). */
  | { ok: false; kind: "refused"; code: number | null };
export type FeishuApiResult<T> = { ok: true; value: T } | FeishuApiFailure;

export interface FeishuBotInfo { openId: string; appName: string | null }
export interface FeishuTenantInfo { tenantKey: string; name: string | null }
export interface FeishuChatSummary { chatId: string; name: string | null; external: boolean }
export interface FeishuChatDetail {
  chatId: string;
  name: string | null;
  /** True unless Feishu said `external: false` (fail safe: pairing refuses anything not shown internal). */
  external: boolean;
  /** Whether Feishu sent `external` at all: a check that must tell "external" from "not said" reads this (F4b). */
  externalKnown: boolean;
  chatType: "private" | "public";
  chatMode: string | null;
}

/** A member of a group (`GET chats/:id/members`, open_id), as Feishu listed it. */
export interface FeishuChatMember { openId: string; name: string | null; tenantKey: string }

/**
 * A group's members (F4b, design 6.2): at most FEISHU_MEMBER_PAGE_LIMIT pages
 * of FEISHU_MEMBER_PAGE_SIZE. `complete` only when Feishu said there is no
 * next page within the limits, every page answered, and no page token went
 * missing or repeated: only a complete list may say who is absent.
 */
export interface FeishuChatMemberList { members: FeishuChatMember[]; complete: boolean }

/** Feishu's "the group is external" refusal (a bot of a self-built app in a cross-tenant group). */
export const FEISHU_CHAT_EXTERNAL_CODE = 232033;
export const FEISHU_MEMBER_PAGE_SIZE = 100;
export const FEISHU_MEMBER_PAGE_LIMIT = 5;
export const FEISHU_MEMBER_LIMIT = 500;

/**
 * 99991672: the app lacks the scope the call needs (通用错误码 "Access denied. One of the following scopes is
 * required"). For an upload this means `im:resource` is not granted (or not yet published): a missing scope the
 * owner fixes in the developer console, not a send failure.
 */
export const FEISHU_SCOPE_MISSING_CODES = new Set([99991672]);
/** An upload (`POST im/v1/images` / `im/v1/files`) may carry up to 30 MB: a longer deadline than a JSON call. */
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * ② inbound (#botiverse-raft-IM-bridge:#81): Feishu's own cap on a message resource download (100 MB). The
 * inbound attachment adapter also applies the recipient plan's limit; this is the outer bound of any one read.
 */
export const FEISHU_RESOURCE_MAX_BYTES = 100 * 1024 * 1024;
/** A resource download streams up to 100 MB: a deadline for the whole read, headers and body. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** An error answer's JSON is read only this far (it carries a code and a short message). */
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/** `type` of `GET im/v1/messages/:message_id/resources/:file_key`: an image key, or a file/media/audio key. */
export type FeishuResourceType = "image" | "file";

/**
 * One resource download's answer. On success the body is not read yet: the caller streams it (counting bytes) or
 * cancels it; `contentLength` and `contentType` are the response headers as sent (null when absent).
 */
export type FeishuResourceDownload =
  | {
    ok: true;
    contentLength: number | null;
    contentType: string | null;
    body: AsyncIterable<Uint8Array>;
    /** Drop the body unread (the connection is closed). */
    cancel(): Promise<void>;
  }
  | { ok: false; kind: "token_invalid"; code: number | null }
  | { ok: false; kind: "rate_limited"; code: number | null; rateLimitReset: string | null }
  /** Transport failure, timeout, 5xx or an unreadable answer. */
  | { ok: false; kind: "unavailable"; code: number | null }
  /** The app lacks the read scope (FEISHU_SCOPE_MISSING_CODES). */
  | { ok: false; kind: "scope_missing"; code: number }
  /** Feishu refused this resource (a 4xx or a non-zero code; 234009: the group is external). */
  | { ok: false; kind: "refused"; code: number | null };

/** Feishu's `file_type` for `POST im/v1/files`. */
export type FeishuUploadFileType = "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

/**
 * One upload's answer. Uploads are private (nothing is visible in a chat until a message names the key), so any
 * failure, even a lost answer, created nothing anyone sees: the caller may upload again.
 */
export type FeishuUploadResult =
  | { ok: true; key: string }
  | { ok: false; kind: "token_invalid"; code: number | null }
  | { ok: false; kind: "rate_limited"; code: number | null; rateLimitReset: string | null }
  /** Transport failure, timeout, 5xx or an unreadable answer: try again later. */
  | { ok: false; kind: "unavailable"; code: number | null }
  /** The app lacks the upload scope (FEISHU_SCOPE_MISSING_CODES). */
  | { ok: false; kind: "scope_missing"; code: number }
  /** Feishu refused this file for good (size, format, an unreadable image): it stays unsynced. */
  | { ok: false; kind: "refused"; code: number | null };

/**
 * ③ (#botiverse-raft-IM-bridge:#81): a reaction call's answer, classified; never the body's message text.
 * `not_sent`: nothing reached Feishu (the connection never opened, or an id that is not a plain id).
 * `outcome_unknown`: sent, then no readable answer (a timeout, a reset, a 5xx): Feishu may have done it.
 */
export type FeishuReactionResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "not_sent" }
  | { ok: false; kind: "outcome_unknown"; code: number | null }
  | { ok: false; kind: "token_invalid"; code: number | null }
  | { ok: false; kind: "rate_limited"; code: number | null; rateLimitReset: string | null }
  /** The app lacks the reaction scope (FEISHU_SCOPE_MISSING_CODES). */
  | { ok: false; kind: "scope_missing"; code: number }
  /** Feishu refused it (a 4xx or a non-zero code: a recalled message, a sticker it does not know). */
  | { ok: false; kind: "refused"; code: number | null };

/** One reaction on a message: who put it there (`app`: operatorId is an app_id; `user`: an open_id). */
export interface FeishuMessageReaction { reactionId: string; operatorType: string; operatorId: string }

/**
 * A reaction list is read at most 4 pages of 50 (Feishu's largest page): 200 reactions of one sticker on one message,
 * and a whole attempt well inside the worker's 60 s lease.
 */
export const FEISHU_REACTION_PAGE_SIZE = 50;
export const FEISHU_REACTION_PAGE_LIMIT = 4;

export interface FeishuOpenApi {
  readonly origin: string;
  requestTenantToken(input: { appId: string; appSecret: string }): Promise<FeishuTenantTokenOutcome>;
  getBotInfo(token: string): Promise<FeishuApiResult<FeishuBotInfo>>;
  getTenant(token: string): Promise<FeishuApiResult<FeishuTenantInfo>>;
  /** The groups the bot is in, at most 500. */
  listChats(token: string): Promise<FeishuApiResult<FeishuChatSummary[]>>;
  /** `signal`: an overall deadline across several calls (F4b), on top of each request's own timeout. */
  getChat(token: string, chatId: string, signal?: AbortSignal): Promise<FeishuApiResult<FeishuChatDetail>>;
  /**
   * Whether the calling bot is in the group (GET im/v1/chats/:chat_id/members/is_in_chat, scope
   * im:chat:readonly). Only an explicit boolean answers; anything else is `unavailable` (F6b preflight:
   * a group's details can be readable from outside it, so membership is asked on its own; peng #74).
   */
  isBotInChat(token: string, chatId: string, signal?: AbortSignal): Promise<FeishuApiResult<boolean>>;
  /** A partial list (a later page failed) comes back `complete: false`; a failed first page is a failure. */
  listChatMembers(
    token: string,
    chatId: string,
    signal?: AbortSignal,
    /** Asked before each page is requested; false stops the listing (the list is then incomplete or failed). */
    mayContinue?: () => Promise<boolean>,
  ): Promise<FeishuApiResult<FeishuChatMemberList>>;
  /**
   * F5 (design 5.4): one send (`POST im/v1/messages`) or reply (`messages/:id/reply`), as a raw attempt for
   * classifyFeishuSendAttempt. Never throws. Only a failure that certainly sent nothing (the connection never
   * opened) is `not_sent`; a timeout, a reset or any other failure after that is `sent_no_response`, since
   * Feishu may have created the message.
   */
  sendMessage(token: string, request: { path: string; body: Record<string, unknown> }, signal?: AbortSignal): Promise<FeishuSendAttempt>;
  /**
   * ② (#botiverse-raft-IM-bridge:#81): upload one image for a message (`POST im/v1/images`, image_type=message,
   * scope im:resource, at most 10 MB). The answer's image_key.
   */
  uploadImage(token: string, input: { bytes: Uint8Array; signal?: AbortSignal }): Promise<FeishuUploadResult>;
  /** ②: upload one file for a message (`POST im/v1/files`, scope im:resource, at most 30 MB). The answer's file_key. */
  uploadFile(token: string, input: { fileType: FeishuUploadFileType; fileName: string; bytes: Uint8Array; signal?: AbortSignal }): Promise<FeishuUploadResult>;
  /**
   * ② inbound: one image or file of a message the bot received (`GET im/v1/messages/:message_id/resources/:file_key
   * ?type=image|file`, scope im:message:readonly). The only message read the bridge makes: by the ids an event
   * carried, never a list or a read by id (the inbound attachment adapter checks the event first). Ids that are not
   * plain opaque ids (a dot segment, a separator) are refused without a request.
   */
  downloadMessageResource(token: string, input: {
    messageId: string;
    fileKey: string;
    type: FeishuResourceType;
    signal?: AbortSignal;
  }): Promise<FeishuResourceDownload>;
  /**
   * ③: add the bot's reaction to a message (`POST im/v1/messages/:message_id/reactions`, scope
   * im:message.reactions:write_only). The answer's reaction_id.
   */
  addMessageReaction(token: string, input: { messageId: string; emojiType: string }): Promise<FeishuReactionResult<{ reactionId: string }>>;
  /**
   * ③: the reactions of one sticker on one message (`GET im/v1/messages/:message_id/reactions?reaction_type=`, scope
   * im:message:readonly, which the bridge already has). Only reactions: never the message itself. Used to find the
   * bot's own reaction to take back, and to learn whether an add whose answer was lost took effect. A page that fails
   * is that failure; more pages than FEISHU_REACTION_PAGE_LIMIT, or an entry that cannot be read, comes back
   * `complete: false`.
   */
  listMessageReactions(token: string, input: { messageId: string; emojiType: string }): Promise<FeishuReactionResult<{ reactions: FeishuMessageReaction[]; complete: boolean }>>;
  /** ③: take back one of the bot's reactions (`DELETE im/v1/messages/:message_id/reactions/:reaction_id`). */
  deleteMessageReaction(token: string, input: { messageId: string; reactionId: string }): Promise<FeishuReactionResult<null>>;
}

/**
 * An id written into a resource path: a plain opaque id (validFeishuOpaqueId), never a dot segment and never the
 * provider file id separator, so the path built from it is always exactly the resource endpoint.
 */
export function validFeishuResourcePathId(value: unknown, max = 160): value is string {
  return validFeishuOpaqueId(value, max) && !value.includes(":") && !/^\.+$/u.test(value);
}

/**
 * A reaction's id (#botiverse-raft-IM-bridge:#81 R5): Feishu's ids carry characters outside validFeishuOpaqueId (such
 * as base64's `=`, `+` and `/`), and the bridge only ever sends one back percent-encoded as one path segment. So any
 * printable ASCII, bounded, never a dot segment.
 */
export function validFeishuReactionId(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,320}$/u.test(value) && !/^\.+$/u.test(value);
}

/** The paths sendMessage posts to: create in a chat, or reply to one message (feishuBridgeOutboundRequest). */
export const FEISHU_SEND_PATH_PATTERNS: readonly RegExp[] = [
  /^\/open-apis\/im\/v1\/messages\?receive_id_type=chat_id$/u,
  /^\/open-apis\/im\/v1\/messages\/(?!\.{1,2}\/)[A-Za-z0-9_.:-]{1,160}\/reply$/u,
];

/** Errors raised before any byte of a request can have left (DNS, refused or unreachable connection). */
const NOT_SENT_ERROR_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

function errorCodeOf(error: unknown): string | null {
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export interface FeishuOpenApiOptions {
  region: FeishuOpenApiRegion;
  /** Tests only: the fake Feishu server's origin. */
  originOverride?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Tests only: an upload's deadline. */
  uploadTimeoutMs?: number;
  /** Tests only: a resource download's deadline. */
  downloadTimeoutMs?: number;
}

/** Feishu ids the bridge sends back to Feishu in a path or stores: printable, bounded. */
export function validFeishuOpaqueId(value: unknown, max = 160): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]+$/u.test(value) && value.length <= max;
}

function optionalName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991665, 99991671]);
const RATE_LIMIT_CODES = new Set([99991400]);

export function createFeishuOpenApi(options: FeishuOpenApiOptions): FeishuOpenApi {
  const origin = options.originOverride ?? FEISHU_OPEN_API_ORIGINS[options.region];
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;

  const call = async (path: string, init: { method: "GET" | "POST"; token?: string; body?: unknown; signal?: AbortSignal }): Promise<FeishuSendAttempt> => {
    if (init.signal?.aborted) return { transport: "not_sent", reason: "timeout" };
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method: init.method,
        headers: {
          ...(init.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        redirect: "error",
        signal: init.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), init.signal]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // No request body or URL in the reason: only what kind of failure it was.
      const name = error instanceof Error ? error.name : "error";
      return { transport: "not_sent", reason: name === "TimeoutError" ? "timeout" : "fetch_failed" };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { transport: "response", httpStatus: response.status, rateLimitReset: response.headers.get("x-ogw-ratelimit-reset"), body };
  };

  /** A data call's answer: the body when code 0, else a failure with only the code. */
  const read = async (path: string, token: string, signal?: AbortSignal): Promise<FeishuApiResult<Record<string, unknown>>> => {
    const attempt = await call(path, { method: "GET", token, ...(signal ? { signal } : {}) });
    if (attempt.transport !== "response") return { ok: false, kind: "unavailable", code: null };
    const record = attempt.body && typeof attempt.body === "object" && !Array.isArray(attempt.body)
      ? attempt.body as Record<string, unknown>
      : null;
    const code = record && typeof record.code === "number" && Number.isInteger(record.code) ? record.code : null;
    if (attempt.httpStatus === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) return { ok: false, kind: "rate_limited", code };
    if (attempt.httpStatus >= 500 || !record) return { ok: false, kind: "unavailable", code };
    if (code !== null && TOKEN_INVALID_CODES.has(code)) return { ok: false, kind: "token_invalid", code };
    if (code !== 0 || attempt.httpStatus >= 400) return { ok: false, kind: "refused", code };
    return { ok: true, value: record };
  };

  /** A multipart upload's answer, classified; never the body or its message text. */
  const upload = async (path: string, token: string, form: FormData, keyField: "image_key" | "file_key", signal?: AbortSignal): Promise<FeishuUploadResult> => {
    if (signal?.aborted) return { ok: false, kind: "unavailable", code: null };
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method: "POST",
        // fetch writes the multipart content-type with its boundary.
        headers: { authorization: `Bearer ${token}` },
        body: form,
        redirect: "error",
        signal: signal ? AbortSignal.any([AbortSignal.timeout(uploadTimeoutMs), signal]) : AbortSignal.timeout(uploadTimeoutMs),
      });
    } catch {
      return { ok: false, kind: "unavailable", code: null };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const code = record && typeof record.code === "number" && Number.isInteger(record.code) ? record.code : null;
    if (response.status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
      return { ok: false, kind: "rate_limited", code, rateLimitReset: response.headers.get("x-ogw-ratelimit-reset") };
    }
    if (response.status >= 500 || !record || code === null) return { ok: false, kind: "unavailable", code };
    if (TOKEN_INVALID_CODES.has(code)) return { ok: false, kind: "token_invalid", code };
    if (FEISHU_SCOPE_MISSING_CODES.has(code)) return { ok: false, kind: "scope_missing", code };
    if (code !== 0 || response.status >= 400) return { ok: false, kind: "refused", code };
    const key = dataOf(record)[keyField];
    // A key the bridge later sends back in a message body: printable and bounded, or the answer is unusable.
    return validFeishuOpaqueId(key, 320) ? { ok: true, key } : { ok: false, kind: "unavailable", code: null };
  };

  const dataOf = (record: Record<string, unknown>): Record<string, unknown> =>
    record.data && typeof record.data === "object" && !Array.isArray(record.data) ? record.data as Record<string, unknown> : {};

  /**
   * Up to ERROR_BODY_MAX_BYTES of an answer's body (the chunk that passes the bound included); `done` when the body
   * ended within it. Null when the connection failed while reading.
   */
  const readPrefix = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<{ chunks: Uint8Array[]; done: boolean } | null> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { chunks, done: true };
        chunks.push(value);
        total += value.byteLength;
        if (total > ERROR_BODY_MAX_BYTES) return { chunks, done: false };
      }
    } catch {
      return null;
    }
  };

  /** The integer `code` of a JSON object; null when the bytes are not one. */
  const jsonCode = (chunks: Uint8Array[]): number | null => {
    try {
      const record = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      const code = record && typeof record === "object" && !Array.isArray(record) ? (record as Record<string, unknown>).code : null;
      return typeof code === "number" && Number.isInteger(code) ? code : null;
    } catch {
      return null;
    }
  };

  /**
   * The code of a 200 answer that is exactly Feishu's error envelope (an object with an integer non-zero `code`, a
   * string `msg`, and nothing else but `error` and an empty `data`); null for anything else, which is the file. A user's own
   * JSON file can still look like one, so the caller never lets this code drop the token, mark a scope missing or
   * hold the group as a rate limit.
   */
  const envelopeCode = (chunks: Uint8Array[]): number | null => {
    try {
      const record = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (!record || typeof record !== "object" || Array.isArray(record)) return null;
      const fields = record as Record<string, unknown>;
      const emptyData = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
      if (Object.keys(fields).some((key) => key !== "code" && key !== "msg" && key !== "error" && !(key === "data" && emptyData(fields.data)))) {
        return null;
      }
      if (typeof fields.msg !== "string") return null;
      const code = fields.code;
      return typeof code === "number" && Number.isInteger(code) && code !== 0 ? code : null;
    } catch {
      return null;
    }
  };

  /** A non-2xx answer's code, read from at most ERROR_BODY_MAX_BYTES of JSON; null when there is none. */
  const errorCode = async (response: Response): Promise<number | null> => {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const prefix = await readPrefix(reader);
    if (!prefix?.done) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    return jsonCode(prefix.chunks);
  };

  /** A resource download refused by status and Feishu code. */
  const resourceFailure = (
    status: number,
    code: number | null,
    rateLimitReset: string | null,
  ): Exclude<FeishuResourceDownload, { ok: true }> => {
    if (status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
      return { ok: false, kind: "rate_limited", code, rateLimitReset };
    }
    if (status >= 500) return { ok: false, kind: "unavailable", code };
    if (code !== null && TOKEN_INVALID_CODES.has(code)) return { ok: false, kind: "token_invalid", code };
    if (code !== null && FEISHU_SCOPE_MISSING_CODES.has(code)) return { ok: false, kind: "scope_missing", code };
    if (status >= 400) return { ok: false, kind: "refused", code };
    return { ok: false, kind: "unavailable", code };
  };

  /** One JSON request whose loss must be told apart from never sending it (a send, a reaction). Never throws. */
  const jsonRequest = async (
    method: "POST" | "GET" | "DELETE",
    path: string,
    token: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<FeishuSendAttempt> => {
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
          authorization: `Bearer ${token}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Only the error's kind, never its message (it can quote the URL or headers).
      const code = errorCodeOf(error);
      if (code && NOT_SENT_ERROR_CODES.has(code)) return { transport: "not_sent", reason: code.toLowerCase() };
      const name = error instanceof Error ? error.name : "error";
      return { transport: "sent_no_response", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : (code ?? "fetch_failed").toLowerCase() };
    }
    let answer: unknown = null;
    try {
      answer = await response.json();
    } catch {
      answer = null;
    }
    return { transport: "response", httpStatus: response.status, rateLimitReset: response.headers.get("x-ogw-ratelimit-reset"), body: answer };
  };

  /** ③: a reaction call's answer: its `data` when code 0, else the classified failure with only the code. */
  const reactionCall = async (
    method: "POST" | "GET" | "DELETE",
    path: string,
    token: string,
    body?: Record<string, unknown>,
  ): Promise<FeishuReactionResult<Record<string, unknown>>> => {
    const attempt = await jsonRequest(method, path, token, body);
    if (attempt.transport === "not_sent") return { ok: false, kind: "not_sent" };
    if (attempt.transport === "sent_no_response") return { ok: false, kind: "outcome_unknown", code: null };
    const record = attempt.body && typeof attempt.body === "object" && !Array.isArray(attempt.body)
      ? attempt.body as Record<string, unknown>
      : null;
    const code = record && typeof record.code === "number" && Number.isInteger(record.code) ? record.code : null;
    if (attempt.httpStatus === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
      return { ok: false, kind: "rate_limited", code, rateLimitReset: attempt.rateLimitReset ?? null };
    }
    if (attempt.httpStatus >= 500 || !record || code === null) return { ok: false, kind: "outcome_unknown", code };
    if (TOKEN_INVALID_CODES.has(code)) return { ok: false, kind: "token_invalid", code };
    if (FEISHU_SCOPE_MISSING_CODES.has(code)) return { ok: false, kind: "scope_missing", code };
    if (code !== 0 || attempt.httpStatus >= 400) return { ok: false, kind: "refused", code };
    return { ok: true, value: dataOf(record) };
  };

  /** The path of a message's reactions; null (nothing is requested) for an id that is not a plain id. */
  const reactionsPath = (messageId: string, reactionId?: string): string | null => {
    if (!validFeishuResourcePathId(messageId)) return null;
    if (reactionId !== undefined && !validFeishuReactionId(reactionId)) return null;
    return reactionId === undefined
      ? `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`
      : `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`;
  };
  const validEmojiType = (value: string) => /^[A-Za-z0-9_]{1,64}$/u.test(value);

  return {
    origin,
    async requestTenantToken(input) {
      const attempt = await call("/open-apis/auth/v3/tenant_access_token/internal", {
        method: "POST",
        body: { app_id: input.appId, app_secret: input.appSecret },
      });
      return classifyFeishuTenantTokenAttempt(attempt);
    },
    async getBotInfo(token) {
      const result = await read("/open-apis/bot/v3/info", token);
      if (!result.ok) return result;
      const bot = result.value.bot && typeof result.value.bot === "object" ? result.value.bot as Record<string, unknown> : {};
      if (!validFeishuOpaqueId(bot.open_id) || bot.activate_status !== BOT_ACTIVE_STATUS) {
        return { ok: false, kind: "refused", code: null };
      }
      return { ok: true, value: { openId: bot.open_id, appName: optionalName(bot.app_name) } };
    },
    async getTenant(token) {
      const result = await read("/open-apis/tenant/v2/tenant/query", token);
      if (!result.ok) return result;
      const tenant = dataOf(result.value).tenant;
      const record = tenant && typeof tenant === "object" ? tenant as Record<string, unknown> : {};
      if (!validFeishuOpaqueId(record.tenant_key)) return { ok: false, kind: "unavailable", code: null };
      return { ok: true, value: { tenantKey: record.tenant_key, name: optionalName(record.name) } };
    },
    async listChats(token) {
      const chats: FeishuChatSummary[] = [];
      let pageToken = "";
      for (let page = 0; page < CHAT_PAGE_LIMIT; page += 1) {
        const query = new URLSearchParams({ page_size: String(CHAT_PAGE_SIZE) });
        if (pageToken) query.set("page_token", pageToken);
        const result = await read(`/open-apis/im/v1/chats?${query.toString()}`, token);
        if (!result.ok) return result;
        const data = dataOf(result.value);
        const items = Array.isArray(data.items) ? data.items : [];
        for (const item of items) {
          const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
          if (!validFeishuOpaqueId(record.chat_id)) continue;
          chats.push({ chatId: record.chat_id, name: optionalName(record.name), external: record.external !== false });
        }
        pageToken = data.has_more === true && typeof data.page_token === "string" && data.page_token.length <= 512 ? data.page_token : "";
        if (!pageToken) break;
      }
      return { ok: true, value: chats };
    },
    async getChat(token, chatId, signal) {
      if (!validFeishuOpaqueId(chatId)) return { ok: false, kind: "refused", code: null };
      const result = await read(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, token, signal);
      if (!result.ok) return result;
      const data = dataOf(result.value);
      const chatType = data.chat_type === "public" ? "public" : data.chat_type === "private" ? "private" : null;
      if (!chatType) return { ok: false, kind: "unavailable", code: null };
      return {
        ok: true,
        value: {
          chatId,
          name: optionalName(data.name),
          // Anything but an explicit false is treated as external: MVP pairs only tenant-internal groups.
          external: data.external !== false,
          externalKnown: typeof data.external === "boolean",
          chatType,
          chatMode: typeof data.chat_mode === "string" ? data.chat_mode.slice(0, 32) : null,
        },
      };
    },
    async isBotInChat(token, chatId, signal) {
      if (!validFeishuOpaqueId(chatId)) return { ok: false, kind: "refused", code: null };
      const result = await read(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`, token, signal);
      if (!result.ok) return result;
      const inChat = dataOf(result.value).is_in_chat;
      return typeof inChat === "boolean" ? { ok: true, value: inChat } : { ok: false, kind: "unavailable", code: null };
    },
    async listChatMembers(token, chatId, signal, mayContinue) {
      if (!validFeishuOpaqueId(chatId)) return { ok: false, kind: "refused", code: null };
      const byOpenId = new Map<string, FeishuChatMember>();
      const seenTokens = new Set<string>();
      let sawUnreadable = false;
      let pageToken = "";
      for (let page = 0; page < FEISHU_MEMBER_PAGE_LIMIT; page += 1) {
        if (mayContinue && !(await mayContinue())) {
          return page === 0 ? { ok: false, kind: "unavailable", code: null } : { ok: true, value: { members: [...byOpenId.values()], complete: false } };
        }
        const query = new URLSearchParams({ member_id_type: "open_id", page_size: String(FEISHU_MEMBER_PAGE_SIZE) });
        if (pageToken) query.set("page_token", pageToken);
        const result = await read(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?${query.toString()}`, token, signal);
        // Feishu saying the group is external (232033), on any page, is that answer: the list is dropped. So is
        // a refused token on any page: the caller drops that token, and the next window gets a fresh one.
        if (!result.ok && result.kind === "refused" && result.code === FEISHU_CHAT_EXTERNAL_CODE) return result;
        if (!result.ok && result.kind === "token_invalid") return result;
        // A later page that fails leaves what was read, never complete; the first page failing is the failure.
        if (!result.ok) return page === 0 ? result : { ok: true, value: { members: [...byOpenId.values()], complete: false } };
        const data = dataOf(result.value);
        // A page without an `items` list is not a page (peng #72): failed, like any other.
        if (!Array.isArray(data.items)) {
          return page === 0 ? { ok: false, kind: "unavailable", code: null } : { ok: true, value: { members: [...byOpenId.values()], complete: false } };
        }
        const items = data.items;
        // An entry that cannot be read could be anyone: the list can no longer prove an absence (peng #72).
        let unreadable = false;
        for (const item of items) {
          const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
          if (record.member_id_type !== "open_id" || !validFeishuOpaqueId(record.member_id) || !validFeishuOpaqueId(record.tenant_key)) {
            unreadable = true;
            continue;
          }
          if (byOpenId.size >= FEISHU_MEMBER_LIMIT && !byOpenId.has(record.member_id)) {
            return { ok: true, value: { members: [...byOpenId.values()], complete: false } };
          }
          byOpenId.set(record.member_id, { openId: record.member_id, name: optionalName(record.name), tenantKey: record.tenant_key });
        }
        // A short or empty page can still have more: only has_more decides (Feishu filters bots out of pages),
        // and only an explicit false ends a complete list; a missing has_more proves nothing.
        if (data.has_more === false) return { ok: true, value: { members: [...byOpenId.values()], complete: !unreadable && !sawUnreadable } };
        if (unreadable) sawUnreadable = true;
        if (data.has_more !== true) return { ok: true, value: { members: [...byOpenId.values()], complete: false } };
        const next = typeof data.page_token === "string" && data.page_token.length > 0 && data.page_token.length <= 512 ? data.page_token : "";
        if (!next || seenTokens.has(next)) return { ok: true, value: { members: [...byOpenId.values()], complete: false } };
        seenTokens.add(next);
        pageToken = next;
      }
      // Still more after the last page allowed: truncated.
      return { ok: true, value: { members: [...byOpenId.values()], complete: false } };
    },
    async sendMessage(token, request, signal) {
      if (signal?.aborted) return { transport: "not_sent", reason: "aborted" };
      // Only the two message endpoints (FEISHU_SEND_PATH_PATTERNS): a caller can never turn this into another call.
      if (!FEISHU_SEND_PATH_PATTERNS.some((pattern) => pattern.test(request.path))) return { transport: "not_sent", reason: "path_not_allowed" };
      return jsonRequest("POST", request.path, token, request.body, signal);
    },
    uploadImage(token, input) {
      const form = new FormData();
      form.set("image_type", "message");
      form.set("image", new Blob([input.bytes as Uint8Array<ArrayBuffer>]), "image");
      return upload("/open-apis/im/v1/images", token, form, "image_key", input.signal);
    },
    uploadFile(token, input) {
      const form = new FormData();
      form.set("file_type", input.fileType);
      form.set("file_name", input.fileName);
      form.set("file", new Blob([input.bytes as Uint8Array<ArrayBuffer>]), input.fileName);
      return upload("/open-apis/im/v1/files", token, form, "file_key", input.signal);
    },
    async downloadMessageResource(token, input) {
      if (input.signal?.aborted) return { ok: false, kind: "unavailable", code: null };
      if (!validFeishuResourcePathId(input.messageId) || !validFeishuResourcePathId(input.fileKey, 320)
        || (input.type !== "image" && input.type !== "file")) {
        return { ok: false, kind: "refused", code: null };
      }
      const path = `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}/resources/${encodeURIComponent(input.fileKey)}?type=${input.type}`;
      let response: Response;
      try {
        response = await doFetch(`${origin}${path}`, {
          method: "GET",
          // Uncompressed: Content-Length is then the file's own size (fetch would otherwise ask for gzip/br and
          // decompress, leaving the compressed length in the header).
          headers: { authorization: `Bearer ${token}`, "accept-encoding": "identity" },
          redirect: "error",
          // The whole read, body included: aborting the signal ends the stream.
          signal: input.signal ? AbortSignal.any([AbortSignal.timeout(downloadTimeoutMs), input.signal]) : AbortSignal.timeout(downloadTimeoutMs),
        });
      } catch {
        return { ok: false, kind: "unavailable", code: null };
      }
      const rateLimitReset = response.headers.get("x-ogw-ratelimit-reset");
      if (response.status !== 200) return resourceFailure(response.status, await errorCode(response), rateLimitReset);
      // An encoded answer (Feishu compressed it anyway) is decompressed by fetch: its Content-Length is not the
      // file's size, so the size is counted instead.
      const encoding = response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
      const rawLength = encoding !== "" && encoding !== "identity" ? null : response.headers.get("content-length");
      const contentLength = rawLength !== null && /^\d{1,16}$/u.test(rawLength.trim()) ? Number(rawLength.trim()) : null;
      if (rawLength !== null && (contentLength === null || !Number.isSafeInteger(contentLength))) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, kind: "unavailable", code: null };
      }
      const contentType = response.headers.get("content-type");
      const reader = response.body?.getReader() ?? null;
      // A JSON answer without Content-Disposition may be Feishu's error with a 200 status: read up to 64 KB, and
      // only Feishu's exact error envelope is refused. Its bytes could be a user's own .json file, so the code
      // only refuses this file (never a token drop, a missing-scope banner or a group-wide rate-limit wait).
      // Anything else is the file; what was read is handed on first.
      let prefix: Uint8Array[] = [];
      let ended = false;
      if (reader && response.headers.get("content-disposition") === null
        && contentType?.split(";", 1)[0]!.trim().toLowerCase() === "application/json") {
        const read = await readPrefix(reader);
        if (!read) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, kind: "unavailable", code: null };
        }
        const code = read.done ? envelopeCode(read.chunks) : null;
        if (code !== null) return { ok: false, kind: "refused", code };
        prefix = read.chunks;
        ended = read.done;
      }
      async function* chunks(): AsyncGenerator<Uint8Array> {
        if (!reader) return;
        try {
          for (const chunk of prefix) {
            if (chunk.byteLength > 0) yield chunk;
          }
          if (ended) return;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            if (value.byteLength > 0) yield value;
          }
        } finally {
          // A reader that stops early (a bound passed, an abort) closes the connection.
          await reader.cancel().catch(() => undefined);
        }
      }
      return {
        ok: true,
        contentLength,
        contentType,
        body: chunks(),
        cancel: async () => { await reader?.cancel().catch(() => undefined); },
      };
    },
    async addMessageReaction(token, input) {
      const path = reactionsPath(input.messageId);
      if (!path || !validEmojiType(input.emojiType)) return { ok: false, kind: "not_sent" };
      const result = await reactionCall("POST", path, token, { reaction_type: { emoji_type: input.emojiType } });
      if (!result.ok) return result;
      // The id a later DELETE sends back: plain and bounded, or the answer is unusable (Feishu did add it).
      const reactionId = result.value.reaction_id;
      return validFeishuReactionId(reactionId)
        ? { ok: true, value: { reactionId } }
        : { ok: false, kind: "outcome_unknown", code: null };
    },
    async listMessageReactions(token, input) {
      const base = reactionsPath(input.messageId);
      if (!base || !validEmojiType(input.emojiType)) return { ok: false, kind: "not_sent" };
      const reactions: FeishuMessageReaction[] = [];
      const seenTokens = new Set<string>();
      let pageToken = "";
      for (let page = 0; page < FEISHU_REACTION_PAGE_LIMIT; page += 1) {
        const query = new URLSearchParams({ reaction_type: input.emojiType, page_size: String(FEISHU_REACTION_PAGE_SIZE) });
        if (pageToken) query.set("page_token", pageToken);
        const result = await reactionCall("GET", `${base}?${query.toString()}`, token);
        // A failed page is that failure, on any page: its rate-limit wait and missing scope stay what they are (peng).
        if (!result.ok) return result;
        const items = Array.isArray(result.value.items) ? result.value.items : null;
        if (!items) return page === 0 ? { ok: false, kind: "outcome_unknown", code: null } : { ok: true, value: { reactions, complete: false } };
        let unreadable = false;
        for (const item of items) {
          const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
          const operator = record.operator && typeof record.operator === "object" ? record.operator as Record<string, unknown> : {};
          if (!validFeishuReactionId(record.reaction_id) || typeof operator.operator_type !== "string"
            || !validFeishuOpaqueId(operator.operator_id)) {
            unreadable = true;
            continue;
          }
          reactions.push({ reactionId: record.reaction_id, operatorType: operator.operator_type.slice(0, 16), operatorId: operator.operator_id });
        }
        // Only an explicit has_more: false ends a complete list; an entry that cannot be read could be the bot's.
        if (result.value.has_more === false) return { ok: true, value: { reactions, complete: !unreadable } };
        const next = result.value.has_more === true && typeof result.value.page_token === "string"
          && result.value.page_token.length > 0 && result.value.page_token.length <= 512 ? result.value.page_token : "";
        if (unreadable || !next || seenTokens.has(next)) return { ok: true, value: { reactions, complete: false } };
        seenTokens.add(next);
        pageToken = next;
      }
      return { ok: true, value: { reactions, complete: false } };
    },
    async deleteMessageReaction(token, input) {
      const path = reactionsPath(input.messageId, input.reactionId);
      if (!path) return { ok: false, kind: "not_sent" };
      const result = await reactionCall("DELETE", path, token);
      return result.ok ? { ok: true, value: null } : result;
    },
  };
}
