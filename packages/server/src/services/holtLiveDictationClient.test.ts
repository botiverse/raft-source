import { describe, expect, it } from "vitest";
import { HoltLiveError, type HoltLiveTransport } from "./holtLiveClient";
import {
  createHoltLiveDictationClient,
  HoltLiveDictationQuotaError,
  resolveHoltLiveDictationConfig,
  resolveHoltLivePublicStreamUrl,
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

  it("validates optional HOLT_LIVE_PUBLIC_STREAM_URL strictly (wss or local ws, no creds/query/hash)", () => {
    expect(resolveHoltLivePublicStreamUrl({})).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({ HOLT_LIVE_PUBLIC_STREAM_URL: "   " })).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "  wss://api.raft.build/live/v1/stream  ",
    })).toBe("wss://api.raft.build/live/v1/stream");
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "ws://localhost:8787/live/v1/stream",
    })).toBe("ws://localhost:8787/live/v1/stream");
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "ws://api.raft.build/live/v1/stream",
    })).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "https://api.raft.build/live/v1/stream",
    })).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "wss://user:pass@api.raft.build/live/v1/stream",
    })).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "wss://api.raft.build/live/v1/stream?permit=forged",
    })).toBeNull();
    expect(resolveHoltLivePublicStreamUrl({
      HOLT_LIVE_PUBLIC_STREAM_URL: "wss://api.raft.build/live/v1/stream#frag",
    })).toBeNull();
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
