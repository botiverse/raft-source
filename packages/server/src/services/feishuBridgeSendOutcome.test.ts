import { describe, expect, test } from "vitest";

import {
  classifyFeishuSendAttempt,
  classifyFeishuTenantTokenAttempt,
  feishuRateLimitRetryAfterMs,
  type FeishuSendAttempt,
} from "./feishuBridgeSendOutcome";

const topLevel = { shape: "create", threadRootMessageId: null } as const;
const reply = { shape: "reply_in_thread", threadRootMessageId: "om_root" } as const;
const plainReply = { shape: "reply", threadRootMessageId: "om_root" } as const;

function response(code: number, httpStatus = 400, extra: Partial<Extract<FeishuSendAttempt, { transport: "response" }>> = {}): FeishuSendAttempt {
  return { transport: "response", httpStatus, body: { code, msg: "x" }, ...extra };
}

describe("5.5 table, row by row", () => {
  test("code 0 → accepted with message_id; thread id is the replied-to root", () => {
    const ok: FeishuSendAttempt = { transport: "response", httpStatus: 200, body: { code: 0, data: { message_id: "om_new", thread_id: "omt_1" } } };
    expect(classifyFeishuSendAttempt(ok, topLevel)).toEqual({ kind: "accepted", providerMessageId: "om_new", providerThreadId: null });
    expect(classifyFeishuSendAttempt(ok, reply)).toEqual({ kind: "accepted", providerMessageId: "om_new", providerThreadId: "om_root" });
  });

  test("code 0 without message_id is not accepted", () => {
    expect(classifyFeishuSendAttempt({ transport: "response", httpStatus: 200, body: { code: 0, data: {} } }, topLevel))
      .toEqual({ kind: "outcome_unknown", reasonCode: "feishu_accepted_without_message_id" });
  });

  test.each([
    ["HTTP 429", { transport: "response", httpStatus: 429, body: null, rateLimitReset: "7" } as FeishuSendAttempt, 7_000, "feishu_http_429"],
    ["99991400", response(99991400, 400, { rateLimitReset: "2" }), 2_000, "feishu_99991400"],
    ["230020", response(230020), 5_000, "feishu_230020"],
  ])("%s → rate_limited", (_name, attempt, retryAfterMs, reasonCode) => {
    expect(classifyFeishuSendAttempt(attempt, topLevel)).toEqual({ kind: "rate_limited", retryAfterMs, reasonCode });
  });

  test("230049 → transient 5 s", () => {
    expect(classifyFeishuSendAttempt(response(230049), topLevel)).toEqual({ kind: "transient_failure", baseDelayMs: 5_000, reasonCode: "feishu_230049" });
  });

  test("230071 → reply without thread; 230011 / 230019 → top level", () => {
    expect(classifyFeishuSendAttempt(response(230071), reply)).toEqual({ kind: "fallback", shape: "reply_without_thread", reasonCode: "feishu_230071" });
    expect(classifyFeishuSendAttempt(response(230011), reply)).toEqual({ kind: "fallback", shape: "top_level", reasonCode: "feishu_230011" });
    expect(classifyFeishuSendAttempt(response(230019), reply)).toEqual({ kind: "fallback", shape: "top_level", reasonCode: "feishu_230019" });
    expect(classifyFeishuSendAttempt(response(230011), plainReply)).toEqual({ kind: "fallback", shape: "top_level", reasonCode: "feishu_230011" });
  });

  test("a fallback only for the shape it applies to, and each transition once", () => {
    // A top-level create has no thread to fall back from.
    for (const code of [230011, 230019, 230071]) {
      expect(classifyFeishuSendAttempt(response(code), topLevel)).toEqual({ kind: "deterministic_failure", reasonCode: `feishu_${code}` });
    }
    // 230071 is about thread replies only.
    expect(classifyFeishuSendAttempt(response(230071), plainReply)).toEqual({ kind: "deterministic_failure", reasonCode: "feishu_230071" });
    // Already fell back once: no second time.
    expect(classifyFeishuSendAttempt(response(230071), { ...reply, fallbacksTaken: ["reply_without_thread"] }))
      .toEqual({ kind: "deterministic_failure", reasonCode: "feishu_230071" });
    expect(classifyFeishuSendAttempt(response(230011), { ...plainReply, fallbacksTaken: ["reply_without_thread", "top_level"] }))
      .toEqual({ kind: "deterministic_failure", reasonCode: "feishu_230011" });
    // reply_in_thread → (230071) reply → (230011) top level is two different transitions.
    expect(classifyFeishuSendAttempt(response(230011), { ...plainReply, fallbacksTaken: ["reply_without_thread"] }))
      .toEqual({ kind: "fallback", shape: "top_level", reasonCode: "feishu_230011" });
  });

  test("HTTP status decides before the body: a 5xx stays outcome_unknown whatever code it carries", () => {
    for (const code of [230011, 230019, 230071, 230002, 232009, 230022, 99991663, 99991400, 230049, 0]) {
      expect(classifyFeishuSendAttempt(response(code, 503), reply)).toEqual({ kind: "outcome_unknown", reasonCode: `feishu_http_503_${code}` });
    }
    // The documented 400 answers for the same codes are definitive.
    expect(classifyFeishuSendAttempt(response(230011, 400), reply).kind).toBe("fallback");
    expect(classifyFeishuSendAttempt(response(230002, 400), reply)).toMatchObject({ pauseBinding: "provider_bot_removed" });
  });

  test.each([
    [230002, { pauseBinding: "provider_bot_removed" }],
    [232009, { pauseBinding: "provider_channel_deleted" }],
    [230006, { visible: "permission_missing" }],
    [230027, { visible: "permission_missing" }],
    [230018, { visible: "chat_muted" }],
    [230035, { visible: "chat_muted" }],
    [230022, { visible: "content_rejected" }],
    [230028, { visible: "content_rejected" }],
    [230025, { visible: "content_too_long" }],
  ])("%i → deterministic_failure", (code, extra) => {
    expect(classifyFeishuSendAttempt(response(code), topLevel)).toEqual({ kind: "deterministic_failure", reasonCode: `feishu_${code}`, ...extra });
  });

  test.each([99991661, 99991663, 99991665, 99991671])("token code %i → token_invalid (refresh once)", (code) => {
    expect(classifyFeishuSendAttempt(response(code), topLevel)).toEqual({ kind: "token_invalid", reasonCode: `feishu_${code}` });
  });

  test("not sent (DNS, refused) → transient", () => {
    expect(classifyFeishuSendAttempt({ transport: "not_sent", reason: "ECONNREFUSED" }, topLevel))
      .toEqual({ kind: "transient_failure", baseDelayMs: 5_000, reasonCode: "feishu_not_sent:ECONNREFUSED" });
  });

  test("sent, then timeout / disconnect / 5xx → outcome_unknown", () => {
    expect(classifyFeishuSendAttempt({ transport: "sent_no_response", reason: "timeout" }, reply)).toEqual({ kind: "outcome_unknown", reasonCode: "feishu_no_response:timeout" });
    expect(classifyFeishuSendAttempt({ transport: "response", httpStatus: 502, body: "<html>" }, reply)).toEqual({ kind: "outcome_unknown", reasonCode: "feishu_http_502" });
    expect(classifyFeishuSendAttempt(response(1000003, 500), reply)).toEqual({ kind: "outcome_unknown", reasonCode: "feishu_http_500_1000003" });
  });

  test("an unlisted 4xx code is deterministic", () => {
    expect(classifyFeishuSendAttempt(response(230001), topLevel)).toEqual({ kind: "deterministic_failure", reasonCode: "feishu_230001" });
  });
});

describe("x-ogw-ratelimit-reset", () => {
  test.each([
    [null, 5_000],
    ["", 5_000],
    ["abc", 5_000],
    ["-1", 5_000],
    ["0", 1_000],
    ["0.2", 1_000],
    ["3", 3_000],
    ["7200", 3_600_000],
  ])("%j → %i ms", (header, ms) => {
    expect(feishuRateLimitRetryAfterMs(header)).toBe(ms);
  });
});

describe("tenant_access_token (3.3)", () => {
  test("token", () => {
    expect(classifyFeishuTenantTokenAttempt({ transport: "response", httpStatus: 200, body: { code: 0, tenant_access_token: "t-1", expire: 7200 } }))
      .toEqual({ kind: "token", token: "t-1", expiresInSeconds: 7200 });
  });
  test.each([10014, 10015, 20002, 50003, 99991543, 99991662, 99991673, 11207, 11209, 11210, 20009])("%i → credentials_invalid", (code) => {
    expect(classifyFeishuTenantTokenAttempt(response(code))).toEqual({ kind: "credentials_invalid", reasonCode: `feishu_${code}` });
  });
  test("rate limit, 5xx, lost response, malformed → not a credential problem", () => {
    expect(classifyFeishuTenantTokenAttempt({ transport: "response", httpStatus: 429, body: null, rateLimitReset: "4" })).toMatchObject({ kind: "rate_limited", retryAfterMs: 4_000 });
    expect(classifyFeishuTenantTokenAttempt({ transport: "response", httpStatus: 503, body: null })).toMatchObject({ kind: "transient_failure", reasonCode: "feishu_http_503" });
    // Status first: a 5xx carrying a credential code is not a credential verdict.
    expect(classifyFeishuTenantTokenAttempt(response(10015, 503))).toEqual({ kind: "transient_failure", baseDelayMs: 5_000, reasonCode: "feishu_http_503_10015" });
    expect(classifyFeishuTenantTokenAttempt(response(99991400, 503))).toMatchObject({ kind: "transient_failure" });
    expect(classifyFeishuTenantTokenAttempt({ transport: "sent_no_response", reason: "timeout" })).toMatchObject({ kind: "transient_failure" });
    expect(classifyFeishuTenantTokenAttempt({ transport: "response", httpStatus: 200, body: { code: 0 } })).toMatchObject({ kind: "transient_failure", reasonCode: "feishu_token_malformed" });
  });
});
