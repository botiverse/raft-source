import { describe, expect, it } from "vitest";
import { HoltLiveError, type HoltLiveTransport } from "./holtLiveClient";
import {
  createHoltLiveDictationClient,
  HoltLiveDictationQuotaError,
  resolveHoltLiveDictationConfig,
} from "./holtLiveDictationClient";

function transport(replies: Array<{ status: number; body?: unknown } | "network">) {
  const seen: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const fetchFn: HoltLiveTransport = async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(url),
      method: init?.method ?? "GET",
      auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const reply = replies.shift();
    if (!reply || reply === "network") throw new TypeError("fetch failed");
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
  };
  return { fetchFn, seen };
}

const config = { baseUrl: "https://live.test", token: "holt_dictation_secret" };

describe("holt-live dictation client", () => {
  it("resolves only from HOLT_LIVE_DICTATION_API_TOKEN (never falls back to HOLT_LIVE_API_TOKEN)", () => {
    expect(resolveHoltLiveDictationConfig({
      HOLT_LIVE_URL: "https://live.test/path",
      HOLT_LIVE_API_TOKEN: "call_token",
    })).toBeNull();
    expect(resolveHoltLiveDictationConfig({
      HOLT_LIVE_URL: "https://live.test/path",
      HOLT_LIVE_DICTATION_API_TOKEN: "dict_token",
    })).toEqual({ baseUrl: "https://live.test", token: "dict_token" });
    expect(resolveHoltLiveDictationConfig({
      HOLT_LIVE_URL: "http://live.test",
      HOLT_LIVE_DICTATION_API_TOKEN: "dict_token",
    })).toBeNull();
    expect(resolveHoltLiveDictationConfig({
      HOLT_LIVE_URL: "http://localhost:8787",
      HOLT_LIVE_DICTATION_API_TOKEN: "dict_token",
    })).toEqual({ baseUrl: "http://localhost:8787", token: "dict_token" });
  });

  it("mints a dictation permit, forwards BCP-47 languages and non-empty context, and validates wss stream URL", async () => {
    const t = transport([
      { status: 200, body: { permit: "hv2_abc", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      { status: 201, body: { permit: "hv2_def", ttl_ms: 60_000, url: "ws://localhost:8787/v1/stream" } },
      { status: 200, body: { permit: "hv2_ghi", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);

    const context = {
      general: [{ key: "channel", value: "#dictation" }],
      text: "Recent chat about Soniox streaming.",
      terms: ["Soniox", "Raft"],
    };
    const zh = await client.issueDictationPermit({ sub: "user-uuid-1", language: "zh", hot: { Raft: 4, Otter: 5 }, context });
    expect(zh).toEqual({ permit: "hv2_abc", ttlMs: 60_000, url: "wss://live.test/v1/stream" });
    expect(t.seen[0]).toEqual({
      url: "https://live.test/v1/permits",
      method: "POST",
      auth: "Bearer holt_dictation_secret",
      body: { sub: "user-uuid-1", purpose: "dictation", language: "zh", hot: { Raft: 4, Otter: 5 }, context },
    });

    // All valid BCP-47 languages (e.g. ja) are forwarded; empty hot/context objects are omitted.
    const ja = await client.issueDictationPermit({ sub: "user-uuid-2", language: "ja", hot: {}, context: {} });
    expect(ja).toEqual({ permit: "hv2_def", ttlMs: 60_000, url: "ws://localhost:8787/v1/stream" });
    expect(t.seen[1]?.body).toEqual({ sub: "user-uuid-2", purpose: "dictation", language: "ja" });

    // Malformed language tags are omitted rather than sent upstream.
    const badLang = await client.issueDictationPermit({ sub: "user-uuid-3", language: "english" });
    expect(badLang).toEqual({ permit: "hv2_ghi", ttlMs: 60_000, url: "wss://live.test/v1/stream" });
    expect(t.seen[2]?.body).toEqual({ sub: "user-uuid-3", purpose: "dictation" });
  });

  it("reads nested error.code without leaking response text and rejects malformed or non-wss URLs", async () => {
    const t = transport([
      { status: 403, body: { error: { code: "E_SCOPE", message: "token missing voice:permit secret-detail" } } },
      { status: 200, body: { permit: "hv2_x", ttl_ms: 60_000, url: "ws://live.test/v1/stream" } },
      { status: 200, body: { permit: "", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      "network",
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);

    const err = await client.issueDictationPermit({ sub: "u1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HoltLiveError);
    expect(err).toMatchObject({ status: 403, code: "E_SCOPE" });
    expect(String((err as Error).message)).not.toContain("secret-detail");

    await expect(client.issueDictationPermit({ sub: "u1" })).rejects.toMatchObject({ code: "malformed_reply" });
    await expect(client.issueDictationPermit({ sub: "u1" })).rejects.toMatchObject({ code: "malformed_reply" });
    await expect(client.issueDictationPermit({ sub: "u1" })).rejects.toMatchObject({ status: 0, code: null });
  });

  it("mints v2 permits with quota_scope/daily_limit_seconds/max_duration_ms/refine and parses quota + fail-open degraded flag", async () => {
    const t = transport([
      {
        status: 200,
        body: {
          permit: "hv2_v2_abc",
          jti: "jti_0123456789abcdef01",
          ttl_ms: 60_000,
          url: "wss://live.test/v1/stream",
          max_duration_ms: 600_000,
          quota: {
            used_seconds: 120,
            limit_seconds: 7200,
            remaining_seconds: 7080,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
      {
        status: 200,
        body: {
          permit: "hv2_v2_deg",
          jti: "jti_0123456789abcdef02",
          ttl_ms: 60_000,
          url: "wss://live.test/v1/stream",
          max_duration_ms: 180_000,
          quota_degraded: true,
          quota: {
            used_seconds: 0,
            limit_seconds: 7200,
            remaining_seconds: 180,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);

    const context = { general: [{ key: "channel", value: "#v2" }], terms: ["Raft"] };
    const normal = await client.issueDictationPermitV2({
      sub: "user-1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "server-1",
      refine: "both",
      language: "zh",
      hot: { Raft: 4 },
      context,
    });
    expect(normal).toEqual({
      permit: "hv2_v2_abc",
      jti: "jti_0123456789abcdef01",
      ttlMs: 60_000,
      url: "wss://live.test/v1/stream",
      maxDurationMs: 600_000,
      quota: {
        usedSeconds: 120,
        limitSeconds: 7200,
        remainingSeconds: 7080,
        resetsAt: "2026-11-27T00:00:00.000Z",
      },
    });
    expect(t.seen[0]?.body).toEqual({
      sub: "user-1",
      purpose: "dictation",
      protocol_version: 2,
      max_duration_ms: 600_000,
      daily_limit_seconds: 7200,
      quota_scope: "server-1",
      refine: "both",
      language: "zh",
      hot: { Raft: 4 },
      context,
    });

    const degraded = await client.issueDictationPermitV2({
      sub: "user-2",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "server-1",
    });
    expect(degraded.maxDurationMs).toBe(180_000);
    expect(degraded.quotaDegraded).toBe(true);
    expect(degraded.quota.remainingSeconds).toBe(180);
  });

  it("maps 429 E_QUOTA to HoltLiveDictationQuotaError and fails closed (v2_unsupported) when pre-v2 holt-live omits v2 fields", async () => {
    const t = transport([
      {
        status: 429,
        body: {
          error: { code: "E_QUOTA", message: "Daily dictation quota reached." },
          quota: {
            used_seconds: 7200,
            limit_seconds: 7200,
            remaining_seconds: 0,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
      // Legacy pre-v2 holt-live that ignores protocol_version: 2 and returns only { permit, ttl_ms, url }
      { status: 200, body: { permit: "hv2_legacy", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      // Legacy pre-v2 holt-live that rejects unknown fields with 400 E_INVALID
      { status: 400, body: { error: { code: "E_INVALID", message: "unknown field protocol_version" } } },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);
    const baseInput = {
      sub: "u1",
      protocolVersion: 2 as const,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
    };

    const quotaErr = await client.issueDictationPermitV2(baseInput).catch((e: unknown) => e);
    expect(quotaErr).toBeInstanceOf(HoltLiveDictationQuotaError);
    expect((quotaErr as HoltLiveDictationQuotaError).quota).toEqual({
      usedSeconds: 7200,
      limitSeconds: 7200,
      remainingSeconds: 0,
      resetsAt: "2026-11-27T00:00:00.000Z",
    });

    await expect(client.issueDictationPermitV2(baseInput)).rejects.toMatchObject({
      status: 200,
      code: "v2_unsupported",
    });
    await expect(client.issueDictationPermitV2(baseInput)).rejects.toMatchObject({
      status: 400,
      code: "E_INVALID",
    });
  });

  it("handles v2 mode: 'http' permits with strict https: validation and omits mode on ws for pre-upgrade holt-live compatibility (#wg-live:#42)", async () => {
    const quota = {
      used_seconds: 120,
      limit_seconds: 7200,
      remaining_seconds: 7080,
      resets_at: "2026-12-02T00:00:00.000Z",
    };
    const t = transport([
      // 1. mode: "http" succeeds with https://.../v1/dictate
      { status: 200, body: { permit: "hv2_http_1", jti: "jti_http_1", ttl_ms: 60_000, url: "https://live.test/v1/dictate", max_duration_ms: 600_000, quota } },
      // 2. mode: "http" allows local http://localhost:...
      { status: 200, body: { permit: "hv2_http_local", jti: "jti_http_local", ttl_ms: 60_000, url: "http://localhost:8787/v1/dictate", max_duration_ms: 600_000, quota } },
      // 3. mode: "ws" omits mode on the wire and validates wss:
      { status: 200, body: { permit: "hv2_ws_1", jti: "jti_ws_1", ttl_ms: 60_000, url: "wss://live.test/v1/stream", max_duration_ms: 600_000, quota } },
      // 4. mode: "http" fails closed if holt-live returns wss: (e.g. pre-upgrade holt-live ignoring mode)
      { status: 200, body: { permit: "hv2_bad_wss", jti: "jti_bad_wss", ttl_ms: 60_000, url: "wss://live.test/v1/stream", max_duration_ms: 600_000, quota } },
      // 5. mode: "http" rejects non-local http:
      { status: 200, body: { permit: "hv2_bad_http", jti: "jti_bad_http", ttl_ms: 60_000, url: "http://live.test/v1/dictate", max_duration_ms: 600_000, quota } },
      // 6. mode: "http" rejects query string (?permit=) or hash or credentials
      { status: 200, body: { permit: "hv2_bad_query", jti: "jti_bad_query", ttl_ms: 60_000, url: "https://live.test/v1/dictate?permit=leak", max_duration_ms: 600_000, quota } },
      { status: 200, body: { permit: "hv2_bad_hash", jti: "jti_bad_hash", ttl_ms: 60_000, url: "https://live.test/v1/dictate#frag", max_duration_ms: 600_000, quota } },
      { status: 200, body: { permit: "hv2_bad_cred", jti: "jti_bad_cred", ttl_ms: 60_000, url: "https://u:p@live.test/v1/dictate", max_duration_ms: 600_000, quota } },
      { status: 200, body: { permit: "hv2_bad_bs", jti: "jti_bad_bs", ttl_ms: 60_000, url: "https://live.test/v1\\dictate", max_duration_ms: 600_000, quota } },
      // 9. mode: "ws" rejects https: URL
      { status: 200, body: { permit: "hv2_ws_bad", jti: "jti_ws_bad", ttl_ms: 60_000, url: "https://live.test/v1/dictate", max_duration_ms: 600_000, quota } },
      // 10. pre-upgrade holt-live rejecting mode: "http" with 400 E_INVALID
      { status: 400, body: { error: { code: "E_INVALID", message: "unknown field mode" } } },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);
    const base = {
      sub: "user-1",
      protocolVersion: 2 as const,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      refine: "both" as const,
    };

    const httpRes = await client.issueDictationPermitV2({ ...base, mode: "http" });
    expect(httpRes.url).toBe("https://live.test/v1/dictate");
    expect((t.seen[0]?.body as Record<string, unknown>).mode).toBe("http");

    const localHttpRes = await client.issueDictationPermitV2({ ...base, mode: "http" });
    expect(localHttpRes.url).toBe("http://localhost:8787/v1/dictate");

    const wsRes = await client.issueDictationPermitV2({ ...base, mode: "ws" });
    expect(wsRes.url).toBe("wss://live.test/v1/stream");
    expect("mode" in (t.seen[2]?.body as Record<string, unknown>)).toBe(false);

    // Wrong schemes and forbidden URL components fail closed with malformed_reply.
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "ws" })).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({ status: 400, code: "E_INVALID" });
  });

  it("requires v2 mode: 'http' dictate URL pathname to end with /v1/dictate and rejects malformed/double-slash/traversal paths", async () => {
    const quota = {
      used_seconds: 120,
      limit_seconds: 7200,
      remaining_seconds: 7080,
      resets_at: "2026-12-02T00:00:00.000Z",
    };
    const reply = (url: string) => ({
      status: 200,
      body: { permit: "hv2_http_path", jti: "jti_http_path_001", ttl_ms: 60_000, url, max_duration_ms: 600_000, quota },
    });
    const acceptedUrls = [
      "https://live.test/v1/dictate",
      "https://live.test/prefix/v1/dictate",
      "http://localhost:8787/v1/dictate",
    ];
    const rejectedUrls = [
      "https://live.test/",
      "https://live.test",
      "https://live.test/v1/stream",
      "https://live.test/v1/dictate/",
      "https://live.test/v1/dictate/extra",
      "https://live.test/v1/dictate2",
      "https://live.test/foo-v1/dictate",
      "https://live.test//v1/dictate",
      "https://live.test/prefix//v1/dictate",
      "https://live.test/other/../v1/dictate",
      "https://live.test/./v1/dictate",
      "https://live.test/%2e%2e/v1/dictate",
      "https://live.test/a%2fv1/dictate",
      "https://live.test/a%5cv1/dictate",
      "https://live.test/prefix/..;/v1/dictate",
      "https://live.test/%252e%252e/v1/dictate",
      "https://live.test/a%3fb/v1/dictate",
      "https://live.test/a%23b/v1/dictate",
      "https:live.test/v1/dictate",
      "https:/live.test/v1/dictate",
      "https://@live.test/v1/dictate",
      "https://:@live.test/v1/dictate",
      "https:///live.test/v1/dictate",
    ];
    const t = transport([...acceptedUrls, ...rejectedUrls].map(reply));
    const client = createHoltLiveDictationClient(config, t.fetchFn);
    const base = {
      sub: "user-1",
      protocolVersion: 2 as const,
      mode: "http" as const,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
    };

    for (const url of acceptedUrls) {
      const issued = await client.issueDictationPermitV2(base);
      expect(issued.url).toBe(url);
    }
    for (const url of rejectedUrls) {
      await expect(client.issueDictationPermitV2(base), `expected rejection for ${url}`).rejects.toMatchObject({
        status: 200,
        code: "malformed_reply",
      });
    }
  });

  it("handles v3 reusable permits: sends reusable: true without context/mode and fails closed if holt-live omits reusable: true (#wg-live:#62)", async () => {
    const quota = {
      used_seconds: 120,
      limit_seconds: 7200,
      remaining_seconds: 7080,
      resets_at: "2026-12-07T00:00:00.000Z",
    };
    const t = transport([
      // 1. Upgraded holt-live confirms reusable: true with 1 h ttl_ms
      { status: 200, body: { permit: "hv2_ru_1", jti: "jti_ru_1", ttl_ms: 3_600_000, url: "wss://live.test/v1/stream", max_duration_ms: 600_000, quota, reusable: true } },
      // 2. Pre-upgrade holt-live silently ignores reusable: true and omits reusable in reply -> MUST fail closed
      { status: 200, body: { permit: "hv2_onetime_60s", jti: "jti_60s_1", ttl_ms: 60_000, url: "wss://live.test/v1/stream", max_duration_ms: 600_000, quota } },
      // 3. Upstream returns reusable: false -> MUST fail closed
      { status: 200, body: { permit: "hv2_ru_false", jti: "jti_ru_false", ttl_ms: 60_000, url: "wss://live.test/v1/stream", max_duration_ms: 600_000, quota, reusable: false } },
      // 4. Upstream returns non-wss URL -> fails closed malformed_reply
      { status: 200, body: { permit: "hv2_ru_https", jti: "jti_ru_https", ttl_ms: 3_600_000, url: "https://live.test/v1/dictate", max_duration_ms: 600_000, quota, reusable: true } },
      // 5. Upstream rejects reusable with 400 E_INVALID
      { status: 400, body: { error: { code: "E_INVALID", message: "unknown field reusable" } } },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);
    const base = {
      sub: "user-1",
      protocolVersion: 2 as const,
      reusable: true,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      refine: "both" as const,
      hot: { Raft: 4 },
      // Even if a caller accidentally passed context, reusable MUST omit it on the wire.
      context: { text: "must-not-be-sent" },
    };

    // Defense-in-depth: reusable + mode: "http" refuses immediately without hitting upstream.
    await expect(client.issueDictationPermitV2({ ...base, mode: "http" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    expect(t.seen).toHaveLength(0);

    const okRes = await client.issueDictationPermitV2(base);
    expect(okRes).toEqual({
      permit: "hv2_ru_1",
      jti: "jti_ru_1",
      url: "wss://live.test/v1/stream",
      ttlMs: 3_600_000,
      maxDurationMs: 600_000,
      quota: {
        usedSeconds: 120,
        limitSeconds: 7200,
        remainingSeconds: 7080,
        resetsAt: "2026-12-07T00:00:00.000Z",
      },
      reusable: true,
    });
    const wireBody = t.seen[0]?.body as Record<string, unknown>;
    expect(wireBody.reusable).toBe(true);
    expect(wireBody.hot).toEqual({ Raft: 4 });
    expect("mode" in wireBody).toBe(false);
    expect("context" in wireBody).toBe(false);

    // Pre-upgrade / non-confirming upstream responses fail closed.
    await expect(client.issueDictationPermitV2(base)).rejects.toMatchObject({ status: 200, code: "reusable_unsupported" });
    await expect(client.issueDictationPermitV2(base)).rejects.toMatchObject({ status: 200, code: "reusable_unsupported" });
    await expect(client.issueDictationPermitV2(base)).rejects.toMatchObject({ status: 200, code: "malformed_reply" });
    await expect(client.issueDictationPermitV2(base)).rejects.toMatchObject({ status: 400, code: "E_INVALID" });
  });

  it("submits dictation feedback to /v1/feedback using the dictation token", async () => {
    const t = transport([
      { status: 204 },
      { status: 503, body: { error: { code: "E_DOWN", message: "internal detail" } } },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);
    await client.submitFeedback!({
      kind: "dictation",
      session_id: "jti_0123456789abcdef",
      trace_id: "abcdef0123456789abcdef0123456789",
      rating: "bad",
      tags: ["wrong_words", "refine_worse"],
      client_metrics: {
        dictated_chars: 12,
        sent_chars: 12,
        edit_distance: 0,
        edit_ratio: 0,
        sent_as_is: true,
        stream_url_source: "direct",
      },
    });
    expect(t.seen[0]).toEqual({
      url: "https://live.test/v1/feedback",
      method: "POST",
      auth: "Bearer holt_dictation_secret",
      body: {
        kind: "dictation",
        session_id: "jti_0123456789abcdef",
        trace_id: "abcdef0123456789abcdef0123456789",
        rating: "bad",
        tags: ["wrong_words", "refine_worse"],
        client_metrics: {
          dictated_chars: 12,
          sent_chars: 12,
          edit_distance: 0,
          edit_ratio: 0,
          sent_as_is: true,
          stream_url_source: "direct",
        },
      },
    });
    const err = await client.submitFeedback!({
      kind: "dictation",
      session_id: "jti_0123456789abcdef",
      rating: "bad",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HoltLiveError);
    expect(err).toMatchObject({ status: 503, code: "E_DOWN" });
    expect(String((err as Error).message)).not.toContain("internal detail");
  });

  it("forwards normalized ISO-3166 alpha-2 country on v1/v2 permits and feedback while omitting invalid values (#wg-live:#27)", async () => {
    const v2Quota = { used_seconds: 0, limit_seconds: 7200, remaining_seconds: 7200, resets_at: "2026-11-29T00:00:00.000Z" };
    const t = transport([
      { status: 200, body: { permit: "hv2_v1_cn", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      { status: 200, body: { permit: "hv2_v1_bad", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      {
        status: 201,
        body: { permit: "hv2_v2_us", jti: "jti_us_001", ttl_ms: 60_000, max_duration_ms: 600_000, url: "wss://live.test/v1/stream", quota: v2Quota },
      },
      {
        status: 201,
        body: { permit: "hv2_v2_bad", jti: "jti_bad_001", ttl_ms: 60_000, max_duration_ms: 600_000, url: "wss://live.test/v1/stream", quota: v2Quota },
      },
      { status: 204 },
      { status: 204 },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);

    await client.issueDictationPermit({ sub: "u1", country: " cn " });
    await client.issueDictationPermit({ sub: "u1", country: "CHN" });
    await client.issueDictationPermitV2({
      sub: "u1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      country: "us",
    });
    await client.issueDictationPermitV2({
      sub: "u1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      country: "CHN",
    });
    await client.submitFeedback!({
      kind: "dictation",
      session_id: "jti_us_001",
      trace_id: "abcdef0123456789abcdef0123456789",
      country: " cn ",
      client_metrics: { sent_as_is: true, stream_url_source: "accel", used_fallback: true },
    });
    await client.submitFeedback!({
      kind: "dictation",
      session_id: "jti_bad_001",
      trace_id: "abcdef0123456789abcdef0123456789",
      country: "CHN",
      client_metrics: { sent_as_is: true, stream_url_source: "accel", used_fallback: false },
    });

    expect((t.seen[0]?.body as Record<string, unknown>).country).toBe("CN");
    expect("country" in (t.seen[1]?.body as Record<string, unknown>)).toBe(false);
    expect((t.seen[2]?.body as Record<string, unknown>).country).toBe("US");
    expect("country" in (t.seen[3]?.body as Record<string, unknown>)).toBe(false);
    expect((t.seen[4]?.body as Record<string, unknown>).country).toBe("CN");
    expect(((t.seen[4]?.body as Record<string, unknown>).client_metrics as Record<string, unknown>).used_fallback).toBe(true);
    expect("country" in (t.seen[5]?.body as Record<string, unknown>)).toBe(false);
    expect(((t.seen[5]?.body as Record<string, unknown>).client_metrics as Record<string, unknown>).used_fallback).toBe(false);
  });

  it("forwards context containing only draft_before, draft_after, or contact_hints on both v1 and v2 permits (#wg-call:#9, #wg-call:#19)", async () => {
    const t = transport([
      { status: 200, body: { permit: "hv2_v1_draft", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      { status: 200, body: { permit: "hv2_v1_after", ttl_ms: 60_000, url: "wss://live.test/v1/stream" } },
      {
        status: 200,
        body: {
          permit: "hv2_v2_draft",
          jti: "jti_draft_0123456789",
          ttl_ms: 60_000,
          url: "wss://live.test/v1/stream",
          max_duration_ms: 600_000,
          quota: {
            used_seconds: 0,
            limit_seconds: 7200,
            remaining_seconds: 7200,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
      {
        status: 200,
        body: {
          permit: "hv2_v2_after",
          jti: "jti_after_0123456789",
          ttl_ms: 60_000,
          url: "wss://live.test/v1/stream",
          max_duration_ms: 600_000,
          quota: {
            used_seconds: 0,
            limit_seconds: 7200,
            remaining_seconds: 7200,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
      {
        status: 200,
        body: {
          permit: "hv2_v2_hints",
          jti: "jti_hints_0123456789",
          ttl_ms: 60_000,
          url: "wss://live.test/v1/stream",
          max_duration_ms: 600_000,
          quota: {
            used_seconds: 0,
            limit_seconds: 7200,
            remaining_seconds: 7200,
            resets_at: "2026-11-27T00:00:00.000Z",
          },
        },
      },
    ]);
    const client = createHoltLiveDictationClient(config, t.fetchFn);

    await client.issueDictationPermit({
      sub: "u1",
      context: { draft_before: "Unsent prefix" },
    });
    expect(t.seen[0]?.body).toEqual({
      sub: "u1",
      purpose: "dictation",
      context: { draft_before: "Unsent prefix" },
    });

    await client.issueDictationPermit({
      sub: "u1",
      context: { draft_after: "\n下一段" },
    });
    expect(t.seen[1]?.body).toEqual({
      sub: "u1",
      purpose: "dictation",
      context: { draft_after: "\n下一段" },
    });

    await client.issueDictationPermitV2({
      sub: "u1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      context: { draft_before: "Unsent prefix" },
    });
    expect((t.seen[2]?.body as Record<string, unknown>).context).toEqual({ draft_before: "Unsent prefix" });

    await client.issueDictationPermitV2({
      sub: "u1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      context: { draft_after: "方案有没有问题" },
    });
    expect((t.seen[3]?.body as Record<string, unknown>).context).toEqual({ draft_after: "方案有没有问题" });

    await client.issueDictationPermitV2({
      sub: "u1",
      protocolVersion: 2,
      maxDurationMs: 600_000,
      dailyLimitSeconds: 7200,
      quotaScope: "srv-1",
      context: { contact_hints: ["Alice Chen"] },
    });
    expect((t.seen[4]?.body as Record<string, unknown>).context).toEqual({ contact_hints: ["Alice Chen"] });
  });
});
