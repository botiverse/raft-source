import assert from "node:assert/strict";
import type { VoiceSummary } from "@holtjs/live/server/core";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import {
  buildVoiceDictationSummaryAttrs,
  buildVoiceDictationSummaryAttrsFromLiveSummary,
  emitVoiceDictationSummary,
  hashVoiceLiveId,
  isDictationOk,
  normalizeDictationEndReason,
  normalizeVoiceLiveCloseReason,
  redactVoiceLiveSecrets,
  VOICE_DICTATION_SUMMARY_ALLOWED_KEYS,
  VOICE_DICTATION_SUMMARY_EVENT,
  type VoiceDictationSummaryInput,
} from "./summary";

describe("voiceLive summary telemetry & privacy contract", () => {
  const ALLOWED_KEY_SET = new Set<string>(VOICE_DICTATION_SUMMARY_ALLOWED_KEYS);

  test("pins strict privacy boundary: never emits transcript text, hotwords, dictionary terms, drafts, raw IDs, permits, API keys, or free-form close reasons", () => {
    const sentinels = [
      "CONFIDENTIAL_TRANSCRIPT_TEXT_明天下午三点开会",
      "SECRET_HOTWORD_PROJECT_OMEGA",
      "PERSONAL_DICT_TERM_ACME_CORP",
      "COMPOSER_DRAFT_BEFORE_CURSOR_PRIVATE",
      "COMPOSER_DRAFT_AFTER_CURSOR_PRIVATE",
      "CHANNEL_CONTEXT_TEXT_INTERNAL_MEMO",
      "11111111-2222-4333-8444-555555555555",
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "snx_live_supersecretkey987654",
      "sk-refine-secret-token-abcdef",
      "rl1.eyJzdWIiOiJ1MSJ9.abcdef1234567890",
      "hv2.k1.eyJzdWIiOiJ1MSJ9.sigvalue",
      "opaque-soniox-key-without-prefix-9999",
    ];

    const dirtyInput = {
      transport: "ws" as const,
      pv: 2 as const,
      reusable: true,
      inputMode: "tap" as const,
      audioCodec: "opus" as const,
      sampleRate: 16000,
      provider: "soniox",
      model: "stt-rt-v6",
      sonioxRegion: "jp" as const,
      country: "CN",
      ingress: "cloudfront",
      serverId: "11111111-2222-4333-8444-555555555555",
      userId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      language: "zh",
      durationSeconds: 12.34,
      audioSeconds: 11.86,
      wireAudioBytes: 32_768,
      connectMs: 185,
      claimMs: 4,
      quotaMs: 12,
      waitForStartMs: 28,
      startToReadyMs: 92,
      firstPartialMs: 740,
      firstFinalMs: 2150,
      stopToAsrFinishedMs: 320,
      stopToDoneMs: 410,
      finalsCount: 2,
      partialsCount: 18,
      refineMode: "both",
      refineOkCount: 2,
      refineChangedCount: 1,
      refineFailedCount: 0,
      refineDurationsMs: [280, 620],
      clientMetrics: {
        client_permit_ms: 0,
        client_connect_ms: 0,
        client_mic_start_ms: 19,
        client_first_partial_ms: 910,
        client_finishing_ms: 460,
      },
      endReason: "done" as const,
      endBy: "upstream" as const,
      closeCode: 1000,
      // Raw JSON payload with unprefixed secret — MUST collapse strictly to closed enum "other":
      closeReason: `{"error":"bad","api_key":"${sentinels[12]}"}`,
      // Unauthorized extra fields that MUST be ignored by the allowlist builder:
      transcript: sentinels[0],
      rawText: sentinels[0],
      refinedText: sentinels[0],
      hotwords: { [sentinels[1]!]: 5 },
      personalDictionary: [sentinels[2]],
      draft_before: sentinels[3],
      draft_after: sentinels[4],
      context: { text: sentinels[5], terms: [sentinels[1], sentinels[2]] },
      apiKey: sentinels[8],
      refineApiKey: sentinels[9],
      permit: sentinels[10],
      legacyPermit: sentinels[11],
    } as unknown as VoiceDictationSummaryInput;

    const sink = new MemoryTraceSink();
    const tracer = new BasicTracer({ sink });
    const attrs = emitVoiceDictationSummary(tracer, dirtyInput);

    const logEvents = sink.getAllLogEvents();
    assert.equal(logEvents.length, 1);
    const emitted = logEvents[0]!;
    assert.equal(emitted.name, VOICE_DICTATION_SUMMARY_EVENT);
    assert.equal(emitted.surface, "server");

    for (const key of Object.keys(attrs)) {
      assert.ok(ALLOWED_KEY_SET.has(key), `unexpected summary attribute key: ${key}`);
    }

    const serialized = JSON.stringify({ attrs, emitted });
    for (const secret of sentinels) {
      assert.equal(
        serialized.includes(secret),
        false,
        `summary telemetry leaked sensitive sentinel: ${secret}`,
      );
    }

    assert.equal(attrs.close_reason, "other");
    assert.equal(attrs.scope_hash, hashVoiceLiveId("11111111-2222-4333-8444-555555555555"));
    assert.equal(attrs.user_hash, hashVoiceLiveId("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
    assert.match(String(attrs.scope_hash), /^[0-9a-f]{16}$/);
    assert.match(String(attrs.user_hash), /^[0-9a-f]{16}$/);
    assert.equal(attrs.soniox_region, "jp");
    assert.equal(attrs.dur_s, 12.3);
    assert.equal(attrs.audio_s, 11.9);
    assert.equal(attrs.refine_p50_ms, 280);
    assert.equal(attrs.refine_max_ms, 620);
    assert.equal(attrs.ok, true);
    assert.equal(attrs.short_hangup, true);
  });

  test("runtime-validates EVERY categorical enum field and rejects arbitrary free-form text stuffed via unsafe inputs", () => {
    const attrs = buildVoiceDictationSummaryAttrs({
      transport: "ws SECRET TRANSCRIPT" as unknown as "ws",
      pv: 99 as unknown as 2,
      inputMode: "tap SECRET" as unknown as "tap",
      audioCodec: "opus SECRET" as unknown as "opus",
      sampleRate: 16000,
      sonioxRegion: "jp SECRET" as unknown as "jp",
      provider: "soniox SECRET TRANSCRIPT TEXT",
      model: "stt-async-v6 with spaces and secret",
      country: "SECRET_TRANSCRIPT",
      language: "hello world secret text",
      ingress: "cloudfront secret text",
      refineMode: "SECRET_TEXT",
      refineModel: "deepseek-chat SECRET TRANSCRIPT",
      asrStarts: -1,
      ctxEstTokens: Number.NaN,
      ctxTextChars: Number.POSITIVE_INFINITY,
      ctxTermsCount: -5,
      transcriptChars: -2,
      refineCalls: Number.NaN,
      refineTokensIn: -10,
      refineTokensOut: Number.NEGATIVE_INFINITY,
      refineTokensCached: -1,
      fallbackReason: "secret text here",
      supersedeOutcome: "applied SECRET" as unknown as "applied",
      durationSeconds: 20,
      audioSeconds: 18,
      wireAudioBytes: 64000,
      finalsCount: 1,
      partialsCount: 0,
      endReason: "done SECRET TRANSCRIPT" as unknown as "done",
      endBy: "upstream SECRET" as unknown as "upstream",
      closeReason: "upstream raw error with user transcript text",
    });

    assert.equal(attrs.transport, undefined);
    assert.equal(attrs.pv, undefined);
    assert.equal(attrs.input_mode, undefined);
    assert.equal(attrs.audio_codec, undefined);
    assert.equal(attrs.soniox_region, undefined);
    assert.equal(attrs.provider, undefined);
    assert.equal(attrs.model, undefined);
    assert.equal(attrs.country, undefined);
    assert.equal(attrs.language, undefined);
    assert.equal(attrs.ingress, undefined);
    assert.equal(attrs.refine_mode, undefined);
    assert.equal(attrs.refine_model, undefined);
    assert.equal(attrs.asr_starts, undefined);
    assert.equal(attrs.ctx_est_tokens, undefined);
    assert.equal(attrs.ctx_text_chars, undefined);
    assert.equal(attrs.ctx_terms_count, undefined);
    assert.equal(attrs.transcript_chars, undefined);
    assert.equal(attrs.refine_calls, undefined);
    assert.equal(attrs.refine_tokens_in, undefined);
    assert.equal(attrs.refine_tokens_out, undefined);
    assert.equal(attrs.refine_tokens_cached, undefined);
    assert.equal(attrs.fallback_reason, undefined);
    assert.equal(attrs.supersede_outcome, undefined);
    assert.equal(attrs.end_reason, "other");
    assert.equal(attrs.end_by, "server");
    assert.equal(attrs.close_reason, "other");
    assert.equal(attrs.ok, false);
    assert.equal(attrs.short_hangup, false);
  });

  test("normalizes closed close_reason & end_reason enums (including Soniox rate_limited -> busy and server_draining) and redacts secrets", () => {
    assert.equal(normalizeVoiceLiveCloseReason("done"), "done");
    assert.equal(normalizeVoiceLiveCloseReason("Stream Gone"), "stream_gone");
    assert.equal(normalizeVoiceLiveCloseReason("rate_limited"), "busy");
    assert.equal(normalizeVoiceLiveCloseReason("server_draining"), "server_draining");
    assert.equal(normalizeVoiceLiveCloseReason("{\"api_key\":\"abc123\"}"), "other");
    assert.equal(normalizeVoiceLiveCloseReason("constructor"), "other");
    assert.equal(normalizeVoiceLiveCloseReason("__proto__"), "other");
    assert.equal(normalizeVoiceLiveCloseReason("toString"), "other");
    assert.equal(normalizeVoiceLiveCloseReason("valueOf"), "other");
    assert.equal(normalizeVoiceLiveCloseReason(""), null);
    const protoAttrs = buildVoiceDictationSummaryAttrs({
      transport: "ws",
      pv: 2,
      audioCodec: "opus",
      sampleRate: 16000,
      durationSeconds: 5,
      audioSeconds: 5,
      wireAudioBytes: 1000,
      finalsCount: 1,
      partialsCount: 0,
      endReason: "done",
      endBy: "upstream",
      closeReason: "constructor",
    });
    assert.equal(protoAttrs.close_reason, "other");

    assert.equal(normalizeDictationEndReason("upstream", 1011, "error", "rate_limited"), "busy");
    assert.equal(normalizeDictationEndReason("upstream", 4009, "busy", "busy_concurrency"), "busy");
    assert.equal(normalizeDictationEndReason("server", 1001, "going away", "server_draining"), "server_draining");
    assert.equal(normalizeDictationEndReason("upstream", 1000, "done"), "done");
    assert.equal(isDictationOk("done", 1000), true);
    assert.equal(isDictationOk("page_closed", 1001), true);
    assert.equal(isDictationOk("busy", 4009), false);
    assert.equal(isDictationOk("server_draining", 1001), false);

    const scrubbed = redactVoiceLiveSecrets(
      'err Authorization: Bearer snx_1234567890 ?permit=rl1.aaa.bbb {"api_key":"raw_opaque_key"} key=sk-abcdef1234',
    );
    assert.equal(scrubbed.includes("snx_1234567890"), false);
    assert.equal(scrubbed.includes("rl1.aaa.bbb"), false);
    assert.equal(scrubbed.includes("raw_opaque_key"), false);
    assert.equal(scrubbed.includes("sk-abcdef1234"), false);
  });

  test("maps @holtjs/live@0.6.1 VoiceSummary cost counters (including zero counts and refine_model) through allowlist (#wg-live:#74)", () => {
    const liveSummary: VoiceSummary = {
      kind: "dictation",
      transport: "ws",
      session_id: "sess_cost_1",
      trace_id: "0123456789abcdef0123456789abcdef",
      scope_hash: "1111222233334444",
      user_hash: "5555666677778888",
      country: "CN",
      ingress: "cloudfront",
      pv: 2,
      ru: 1,
      input_mode: "tap",
      provider: "soniox",
      soniox_region: "jp",
      sample_rate: 16000,
      audio_codec: "opus",
      wire_audio_bytes: 12_345,
      audio_s: 14.2,
      dur_s: 15.6,
      connect_ms: 210,
      wait_for_start_ms: 42,
      first_partial_ms: 820,
      first_final_ms: 2400,
      stop_to_done_ms: 310,
      partials: 9,
      finals: 2,
      retries: 1,
      asr_starts: 2,
      ctx_est_tokens: 2840,
      ctx_text_chars: 2600,
      ctx_terms_count: 96,
      transcript_chars: 88,
      refine_mode: "utterance",
      refine_provider: "deepseek",
      refine_model: "deepseek-chat",
      refine_calls: 3,
      refine_tokens_in: 1920,
      refine_tokens_out: 245,
      refine_tokens_cached: 1280,
      refine_ok: 2,
      refine_changed: 1,
      refine_failed: 1,
      refine_fail_reasons: { guardrail: 1 },
      grant_s: 3600,
      charged_s: 15,
      quota_degraded: false,
      ok: true,
      end_reason: "done",
      end_by: "upstream",
      close_code: 1000,
    };

    const attrs = buildVoiceDictationSummaryAttrsFromLiveSummary(liveSummary);
    for (const key of Object.keys(attrs)) {
      assert.ok(ALLOWED_KEY_SET.has(key), `unexpected summary attribute key: ${key}`);
    }
    assert.equal(attrs.asr_starts, 2);
    assert.equal(attrs.ctx_est_tokens, 2840);
    assert.equal(attrs.ctx_text_chars, 2600);
    assert.equal(attrs.ctx_terms_count, 96);
    assert.equal(attrs.transcript_chars, 88);
    assert.equal(attrs.refine_model, "deepseek-chat");
    assert.equal(attrs.refine_calls, 3);
    assert.equal(attrs.refine_tokens_in, 1920);
    assert.equal(attrs.refine_tokens_out, 245);
    assert.equal(attrs.refine_tokens_cached, 1280);

    // Pre-upstream rejection emits explicit zeros rather than dropping cost counters.
    const zeroAttrs = buildVoiceDictationSummaryAttrsFromLiveSummary({
      ...liveSummary,
      asr_starts: 0,
      ctx_est_tokens: 0,
      ctx_text_chars: 0,
      ctx_terms_count: 0,
      transcript_chars: 0,
      refine_model: null,
      refine_calls: 0,
      refine_tokens_in: 0,
      refine_tokens_out: 0,
      refine_tokens_cached: 0,
      ok: false,
      end_reason: "protocol_error",
      end_by: "protocol",
      close_code: 4003,
    });
    assert.equal(zeroAttrs.asr_starts, 0);
    assert.equal(zeroAttrs.ctx_est_tokens, 0);
    assert.equal(zeroAttrs.ctx_text_chars, 0);
    assert.equal(zeroAttrs.ctx_terms_count, 0);
    assert.equal(zeroAttrs.transcript_chars, 0);
    assert.equal(zeroAttrs.refine_model, undefined);
    assert.equal(zeroAttrs.refine_calls, 0);
    assert.equal(zeroAttrs.refine_tokens_in, 0);
    assert.equal(zeroAttrs.refine_tokens_out, 0);
    assert.equal(zeroAttrs.refine_tokens_cached, 0);
  });
});
