import assert from "node:assert/strict";
import {
  DEFAULT_DEEPSEEK_REFINE_EXTRA_BODY,
  DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA,
  DEFAULT_MAX_WARM_STREAMS_PER_REPLICA,
  DEFAULT_SONIOX_ASYNC_MODEL,
  DEFAULT_SONIOX_MODEL,
  DEFAULT_VOICE_DICTATION_REFINE_BASE_URL,
  DEFAULT_VOICE_DICTATION_REFINE_MODEL,
  isVoiceLiveConfigured,
  resetVoiceLiveConfigWarningsForTests,
  resolveVoiceLiveCapacityConfig,
  resolveVoiceLiveEndpointUrls,
  resolveVoiceLivePermitKey,
  resolveVoiceLivePublicOrigin,
  resolveVoiceLiveRefineConfig,
  resolveVoiceLiveSonioxConfig,
  sonioxHostsForRegion,
} from "./config";

describe("voiceLive config", () => {
  beforeEach(() => {
    resetVoiceLiveConfigWarningsForTests();
  });

  test("resolves Soniox config from SONIOX_API_KEY alone, defaulting to US region and current models", () => {
    assert.equal(isVoiceLiveConfigured({}), false);
    assert.equal(resolveVoiceLiveSonioxConfig({}), null);

    const cfg = resolveVoiceLiveSonioxConfig({ SONIOX_API_KEY: "  snx_test_key  " });
    assert.deepEqual(cfg, {
      apiKey: "snx_test_key",
      region: "us",
      rtHost: "stt-rt.soniox.com",
      rtUrl: "wss://stt-rt.soniox.com/transcribe-websocket",
      apiOrigin: "https://api.soniox.com",
      model: DEFAULT_SONIOX_MODEL,
      asyncModel: DEFAULT_SONIOX_ASYNC_MODEL,
    });
    assert.equal(isVoiceLiveConfigured({ SONIOX_API_KEY: "snx_test_key" }), true);
  });

  test("supports jp/eu/in/us regional Soniox hosts and warns once on unknown SONIOX_REGION", () => {
    assert.deepEqual(sonioxHostsForRegion("jp"), {
      rtHost: "stt-rt.jp.soniox.com",
      rtUrl: "wss://stt-rt.jp.soniox.com/transcribe-websocket",
      apiOrigin: "https://api.jp.soniox.com",
    });
    const jp = resolveVoiceLiveSonioxConfig({
      SONIOX_API_KEY: "snx_jp",
      SONIOX_REGION: " JP ",
      SONIOX_MODEL: "stt-rt-custom",
      SONIOX_ASYNC_MODEL: "stt-async-custom",
    });
    assert.equal(jp?.region, "jp");
    assert.equal(jp?.rtUrl, "wss://stt-rt.jp.soniox.com/transcribe-websocket");
    assert.equal(jp?.apiOrigin, "https://api.jp.soniox.com");
    assert.equal(jp?.model, "stt-rt-custom");
    assert.equal(jp?.asyncModel, "stt-async-custom");

    const warned: string[] = [];
    const bad1 = resolveVoiceLiveSonioxConfig(
      { SONIOX_API_KEY: "snx_x", SONIOX_REGION: "mars" },
      (r) => warned.push(r),
    );
    const bad2 = resolveVoiceLiveSonioxConfig(
      { SONIOX_API_KEY: "snx_x", SONIOX_REGION: "mars" },
      (r) => warned.push(r),
    );
    assert.equal(bad1?.region, "us");
    assert.equal(bad2?.region, "us");
    assert.deepEqual(warned, ["mars"]);
  });

  test("refine config defaults to DeepSeek when VOICE_DICTATION_REFINE_API_KEY is set, allows overriding baseUrl/model, and never falls back to third-party provider keys", () => {
    // Legacy/other provider keys must never enable refinement.
    assert.equal(
      resolveVoiceLiveRefineConfig({
        OPENROUTER_API_KEY: "sk-or-123",
        DEEPSEEK_API_KEY: "sk-ds-123",
        GEMINI_API_KEY: "AIza1234567890",
        OPENAI_API_KEY: "sk-openai-123",
      }),
      null,
    );
    // Setting VOICE_DICTATION_REFINE_API_KEY alone defaults to DeepSeek with thinking disabled.
    assert.deepEqual(
      resolveVoiceLiveRefineConfig({
        VOICE_DICTATION_REFINE_API_KEY: "sk-ds-ref",
      }),
      {
        apiKey: "sk-ds-ref",
        baseUrl: DEFAULT_VOICE_DICTATION_REFINE_BASE_URL,
        chatCompletionsUrl: `${DEFAULT_VOICE_DICTATION_REFINE_BASE_URL}/chat/completions`,
        model: DEFAULT_VOICE_DICTATION_REFINE_MODEL,
        extraBody: DEFAULT_DEEPSEEK_REFINE_EXTRA_BODY,
      },
    );
    // Custom non-DeepSeek baseUrl without explicit model MUST return null (never send deepseek-flash there).
    assert.equal(
      resolveVoiceLiveRefineConfig({
        VOICE_DICTATION_REFINE_API_KEY: "sk-ref",
        VOICE_DICTATION_REFINE_BASE_URL: "https://llm.internal.example/v1",
      }),
      null,
    );
    // Explicit DeepSeek baseUrl without model still defaults cleanly to deepseek-flash + extraBody.
    assert.deepEqual(
      resolveVoiceLiveRefineConfig({
        VOICE_DICTATION_REFINE_API_KEY: "sk-ds-ref",
        VOICE_DICTATION_REFINE_BASE_URL: "https://api.deepseek.com/v1",
      }),
      {
        apiKey: "sk-ds-ref",
        baseUrl: "https://api.deepseek.com/v1",
        chatCompletionsUrl: "https://api.deepseek.com/v1/chat/completions",
        model: DEFAULT_VOICE_DICTATION_REFINE_MODEL,
        extraBody: DEFAULT_DEEPSEEK_REFINE_EXTRA_BODY,
      },
    );
    // Any valid http/https URL is accepted verbatim without domain allowlists.
    const local = resolveVoiceLiveRefineConfig({
      VOICE_DICTATION_REFINE_API_KEY: "sk-ref",
      VOICE_DICTATION_REFINE_BASE_URL: "http://127.0.0.1:11434/v1/",
      VOICE_DICTATION_REFINE_MODEL: "qwen3-local",
    });
    assert.deepEqual(local, {
      apiKey: "sk-ref",
      baseUrl: "http://127.0.0.1:11434/v1",
      chatCompletionsUrl: "http://127.0.0.1:11434/v1/chat/completions",
      model: "qwen3-local",
    });
    // Does not double-append /chat/completions.
    const full = resolveVoiceLiveRefineConfig({
      VOICE_DICTATION_REFINE_API_KEY: "sk-ref",
      VOICE_DICTATION_REFINE_BASE_URL: "https://custom.gateway.test/api/v1/chat/completions",
      VOICE_DICTATION_REFINE_MODEL: "deepseek-chat",
    });
    assert.equal(full?.chatCompletionsUrl, "https://custom.gateway.test/api/v1/chat/completions");
    // Rejects non-http(s) schemes.
    assert.equal(
      resolveVoiceLiveRefineConfig({
        VOICE_DICTATION_REFINE_API_KEY: "sk-ref",
        VOICE_DICTATION_REFINE_BASE_URL: "ftp://example.com/v1",
        VOICE_DICTATION_REFINE_MODEL: "m",
      }),
      null,
    );
  });

  test("derives domain-separated HKDF permit key from JWT_SECRET and honors explicit override", () => {
    assert.equal(resolveVoiceLivePermitKey({}), null);
    const fromJwt1 = resolveVoiceLivePermitKey({ JWT_SECRET: "super-secret-jwt-value" });
    const fromJwt2 = resolveVoiceLivePermitKey({ JWT_SECRET: "super-secret-jwt-value" });
    const fromOverride = resolveVoiceLivePermitKey({
      JWT_SECRET: "super-secret-jwt-value",
      VOICE_DICTATION_PERMIT_SECRET: "separate-dictation-secret",
    });
    assert.ok(fromJwt1 && fromJwt1.byteLength === 32);
    assert.deepEqual(fromJwt1, fromJwt2);
    assert.notEqual(fromJwt1.toString("utf8"), "super-secret-jwt-value");
    assert.ok(fromOverride && fromOverride.byteLength === 32);
    assert.notDeepEqual(fromJwt1, fromOverride);
  });

  test("capacity defaults to 50 active streams per replica and parses positive integer overrides", () => {
    assert.deepEqual(resolveVoiceLiveCapacityConfig({}), {
      maxActiveStreamsPerReplica: DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA,
      maxWarmStreamsPerReplica: DEFAULT_MAX_WARM_STREAMS_PER_REPLICA,
    });
    assert.equal(DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA, 50);
    assert.deepEqual(
      resolveVoiceLiveCapacityConfig({
        VOICE_DICTATION_MAX_ACTIVE_STREAMS_PER_REPLICA: "30",
        VOICE_DICTATION_MAX_WARM_STREAMS_PER_REPLICA: "120",
      }),
      { maxActiveStreamsPerReplica: 30, maxWarmStreamsPerReplica: 120 },
    );
    assert.deepEqual(
      resolveVoiceLiveCapacityConfig({
        VOICE_DICTATION_MAX_ACTIVE_STREAMS_PER_REPLICA: "-5",
        VOICE_DICTATION_MAX_WARM_STREAMS_PER_REPLICA: "not-a-number",
      }),
      {
        maxActiveStreamsPerReplica: DEFAULT_MAX_ACTIVE_STREAMS_PER_REPLICA,
        maxWarmStreamsPerReplica: DEFAULT_MAX_WARM_STREAMS_PER_REPLICA,
      },
    );
  });

  test("resolves /api/voice/live/v1/{stream,dictate} and /health URLs with zero domain allowlists", () => {
    assert.deepEqual(resolveVoiceLiveEndpointUrls("https://api.raft.build"), {
      streamUrl: "wss://api.raft.build/api/voice/live/v1/stream",
      dictateUrl: "https://api.raft.build/api/voice/live/v1/dictate",
      healthUrl: "https://api.raft.build/api/voice/live/health",
    });
    assert.deepEqual(resolveVoiceLiveEndpointUrls("http://192.168.1.50:3001/raft/"), {
      streamUrl: "ws://192.168.1.50:3001/raft/api/voice/live/v1/stream",
      dictateUrl: "http://192.168.1.50:3001/raft/api/voice/live/v1/dictate",
      healthUrl: "http://192.168.1.50:3001/raft/api/voice/live/health",
    });
    assert.deepEqual(resolveVoiceLiveEndpointUrls("wss://selfhosted.corp.local:8443/api/voice/live/v1/stream"), {
      streamUrl: "wss://selfhosted.corp.local:8443/api/voice/live/v1/stream",
      dictateUrl: "https://selfhosted.corp.local:8443/api/voice/live/v1/dictate",
      healthUrl: "https://selfhosted.corp.local:8443/api/voice/live/health",
    });
    assert.deepEqual(resolveVoiceLiveEndpointUrls("https://selfhosted.corp.local:8443/api/voice/live/"), {
      streamUrl: "wss://selfhosted.corp.local:8443/api/voice/live/v1/stream",
      dictateUrl: "https://selfhosted.corp.local:8443/api/voice/live/v1/dictate",
      healthUrl: "https://selfhosted.corp.local:8443/api/voice/live/health",
    });
    assert.equal(resolveVoiceLiveEndpointUrls("https://user:pass@api.raft.build"), null);
    assert.equal(resolveVoiceLiveEndpointUrls("javascript:alert(1)"), null);

    assert.equal(
      resolveVoiceLivePublicOrigin(
        { VOICE_DICTATION_PUBLIC_URL: "https://voice.example.test", SERVER_URL: "https://api.raft.build" },
        "https://req.example.test",
      ),
      "https://voice.example.test",
    );
    assert.equal(
      resolveVoiceLivePublicOrigin({ SERVER_URL: "https://api.raft.build" }, "https://req.example.test"),
      "https://api.raft.build",
    );
    assert.equal(resolveVoiceLivePublicOrigin({}, "https://req.example.test"), "https://req.example.test");
  });
});
