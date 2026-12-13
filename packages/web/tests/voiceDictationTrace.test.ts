import assert from "node:assert/strict";
import {
  __resetVoiceDictationSessionSeqForTest,
  __setVoiceDictationTraceEmitterForTest,
  nextVoiceDictationSessionSeq,
  reportVoiceDictationSession,
  voiceDictationSessionAttrs,
} from "../src/utils/voiceDictationTrace";
import type { VoiceDictationSessionSummary } from "../src/utils/voiceDictationTrace";
import { buildWebEventRecord, buildWebTraceRecord } from "../src/utils/webAuthTrace";

afterEach(() => {
  __setVoiceDictationTraceEmitterForTest(null);
  __resetVoiceDictationSessionSeqForTest();
});

function sampleSummary(
  over: Partial<VoiceDictationSessionSummary> = {},
): VoiceDictationSessionSummary {
  return {
    mode: "tap",
    stoppedBy: "button",
    durationMs: 6420.4,
    utterances: 2,
    finalsCount: 2,
    stopAfterFinalMs: 1850.6,
    stopAfterLastPartialMs: 1850.6,
    maxMidSentenceGapMs: 620.2,
    maxGapBetweenFinalsMs: 2450.8,
    preReadyChunksQueued: 8,
    preReadyChunksSent: 8,
    sessionSeq: 1,
    enginePreloaded: true,
    engineLoadMs: 0,
    micWarmed: true,
    micStartMs: 112.3,
    connectMode: "parallel",
    micFailedAfterConnect: false,
    permitMs: 210.4,
    wsOpenMs: 184.7,
    readyWaitMs: 138.3,
    connectMs: 645.7,
    firstPartialMs: 890.4,
    finishingMs: 1180.1,
    streamUrlSource: "direct",
    audioCodec: "opus",
    wireAudioBytes: 2450.6,
    errorCode: null,
    ...over,
  };
}

test("voiceDictationSessionAttrs serializes exact closed-set numeric/enum fields with zero text", () => {
  const attrs = voiceDictationSessionAttrs(sampleSummary());
  assert.deepEqual(Object.keys(attrs).sort(), [
    "audio_codec",
    "buffered_ms",
    "client_scheme",
    "connect_mode",
    "connect_ms",
    "duration_ms",
    "engine_load_ms",
    "engine_preloaded",
    "error_code",
    "fallback_attempt",
    "fallback_reason",
    "fallback_result",
    "finals_count",
    "finishing_ms",
    "first_partial_ms",
    "max_gap_between_finals_ms",
    "max_midsentence_gap_ms",
    "mic_failed_after_connect",
    "mic_failure_step",
    "mic_start_ms",
    "mic_warmed",
    "mode",
    "permit_ms",
    "pre_ready_chunks_queued",
    "pre_ready_chunks_sent",
    "raw_error_name",
    "ready_wait_ms",
    "release_to_text_ms",
    "session_seq",
    "stop_after_final_ms",
    "stop_after_last_partial_ms",
    "stopped_by",
    "stream_url_source",
    "transport",
    "used_fallback",
    "utterances",
    "wire_audio_bytes",
    "ws_open_ms",
  ]);
  assert.equal(attrs.mode, "tap");
  assert.equal(attrs.stopped_by, "button");
  assert.equal(attrs.duration_ms, 6420);
  assert.equal(attrs.utterances, 2);
  assert.equal(attrs.finals_count, 2);
  assert.equal(attrs.stop_after_final_ms, 1851);
  assert.equal(attrs.stop_after_last_partial_ms, 1851);
  assert.equal(attrs.max_midsentence_gap_ms, 620);
  assert.equal(attrs.max_gap_between_finals_ms, 2451);
  assert.equal(attrs.pre_ready_chunks_queued, 8);
  assert.equal(attrs.pre_ready_chunks_sent, 8);
  assert.equal(attrs.session_seq, 1);
  assert.equal(attrs.engine_preloaded, true);
  assert.equal(attrs.engine_load_ms, 0);
  assert.equal(attrs.mic_warmed, true);
  assert.equal(attrs.mic_start_ms, 112);
  assert.equal(attrs.connect_mode, "parallel");
  assert.equal(attrs.mic_failed_after_connect, false);
  assert.equal(attrs.permit_ms, 210);
  assert.equal(attrs.ws_open_ms, 185);
  assert.equal(attrs.ready_wait_ms, 138);
  assert.equal(attrs.connect_ms, 646);
  assert.equal(attrs.first_partial_ms, 890);
  assert.equal(attrs.finishing_ms, 1180);
  assert.equal(attrs.stream_url_source, "direct");
  assert.equal(attrs.used_fallback, false);
  assert.equal(attrs.audio_codec, "opus");
  assert.equal(attrs.wire_audio_bytes, 2451);
  assert.equal(attrs.transport, "ws");
  assert.equal(attrs.fallback_reason, null);
  assert.equal(attrs.fallback_attempt, null);
  assert.equal(attrs.fallback_result, null);
  assert.equal(attrs.release_to_text_ms, null);
  assert.equal(attrs.buffered_ms, null);
  assert.equal(attrs.error_code, null);
  assert.equal(attrs.mic_failure_step, null);
  assert.equal(attrs.raw_error_name, null);

  // HTTP fallback observability fields (#wg-live:#42, Gogo msg=1873dc9f): closed sets + rounded non-negative numbers.
  const httpAttrs = voiceDictationSessionAttrs(sampleSummary({
    transport: "http_fallback",
    fallbackReason: "mid_stream_drop",
    fallbackAttempt: "auto",
    fallbackResult: "ok",
    releaseToTextMs: 1420.7,
    bufferedMs: 12345.4,
  }));
  assert.equal(httpAttrs.transport, "http_fallback");
  assert.equal(httpAttrs.fallback_reason, "mid_stream_drop");
  assert.equal(httpAttrs.fallback_attempt, "auto");
  assert.equal(httpAttrs.fallback_result, "ok");
  assert.equal(httpAttrs.release_to_text_ms, 1421);
  assert.equal(httpAttrs.buffered_ms, 12345);

  const badFallbackAttrs = voiceDictationSessionAttrs(sampleSummary({
    transport: "bogus" as unknown as "ws",
    fallbackReason: "secret_transcript" as unknown as "connect_failed",
    fallbackAttempt: "other" as unknown as "auto",
    fallbackResult: "other" as unknown as "ok",
    releaseToTextMs: -100,
    bufferedMs: Number.NaN,
  }));
  assert.equal(badFallbackAttrs.transport, "ws");
  assert.equal(badFallbackAttrs.fallback_reason, null);
  assert.equal(badFallbackAttrs.fallback_attempt, null);
  assert.equal(badFallbackAttrs.fallback_result, null);
  assert.equal(badFallbackAttrs.release_to_text_ms, 0);
  assert.equal(badFallbackAttrs.buffered_ms, null);

  assert.equal(voiceDictationSessionAttrs(sampleSummary({ audioCodec: "pcm16", wireAudioBytes: 32000 })).audio_codec, "pcm16");
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ audioCodec: undefined, wireAudioBytes: undefined })).audio_codec, null);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ audioCodec: undefined, wireAudioBytes: undefined })).wire_audio_bytes, 0);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ audioCodec: "invalid" as unknown as "opus", wireAudioBytes: -10 })).audio_codec, null);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ audioCodec: "invalid" as unknown as "opus", wireAudioBytes: -10 })).wire_audio_bytes, 0);

  assert.equal(voiceDictationSessionAttrs(sampleSummary({ usedFallback: true })).used_fallback, true);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ usedFallback: undefined })).used_fallback, false);

  // Parallel vs serial connect attribution (#wg-live:#57): closed-set enum + strict boolean.
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ connectMode: "serial" })).connect_mode, "serial");
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ connectMode: null })).connect_mode, null);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ connectMode: undefined })).connect_mode, null);
  assert.equal(
    voiceDictationSessionAttrs(sampleSummary({ connectMode: "secret_text" as unknown as "parallel" })).connect_mode,
    null,
  );
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ micFailedAfterConnect: true })).mic_failed_after_connect, true);
  assert.equal(voiceDictationSessionAttrs(sampleSummary({ micFailedAfterConnect: undefined })).mic_failed_after_connect, false);
  assert.equal(nextVoiceDictationSessionSeq(), 1);
  assert.equal(nextVoiceDictationSessionSeq(), 2);
  __resetVoiceDictationSessionSeqForTest();
  assert.equal(nextVoiceDictationSessionSeq(), 1);
});

test("voiceDictationSessionAttrs preserves nulls, clamps negatives, and attaches error_code only on error", () => {
  const attrs = voiceDictationSessionAttrs(sampleSummary({
    mode: "hold",
    stoppedBy: "error",
    durationMs: -50,
    sessionSeq: 0,
    enginePreloaded: false,
    engineLoadMs: -12,
    micWarmed: null,
    permitMs: Number.NaN,
    wsOpenMs: null,
    readyWaitMs: -4,
    stopAfterFinalMs: null,
    stopAfterLastPartialMs: Number.NaN,
    maxMidSentenceGapMs: null,
    maxGapBetweenFinalsMs: null,
    finishingMs: null,
    errorCode: "connection_lost",
    micFailureStep: "worklet_load",
    rawErrorName: "AbortError",
  }));
  assert.equal(attrs.mode, "hold");
  assert.equal(attrs.stopped_by, "error");
  assert.equal(attrs.duration_ms, 0);
  assert.equal(attrs.session_seq, null);
  assert.equal(attrs.engine_preloaded, false);
  assert.equal(attrs.engine_load_ms, 0);
  assert.equal(attrs.mic_warmed, null);
  assert.equal(attrs.permit_ms, null);
  assert.equal(attrs.ws_open_ms, null);
  assert.equal(attrs.ready_wait_ms, 0);
  assert.equal(attrs.stop_after_final_ms, null);
  assert.equal(attrs.stop_after_last_partial_ms, null);
  assert.equal(attrs.max_midsentence_gap_ms, null);
  assert.equal(attrs.max_gap_between_finals_ms, null);
  assert.equal(attrs.finishing_ms, null);
  assert.equal(attrs.error_code, "connection_lost");
  assert.equal(attrs.mic_failure_step, "worklet_load");
  assert.equal(attrs.raw_error_name, "AbortError");

  // Invalid micFailureStep / free-form rawErrorName always drop to null (#wg-live:#72).
  const badMicErr = voiceDictationSessionAttrs(sampleSummary({
    stoppedBy: "error",
    errorCode: "mic_busy",
    micFailureStep: "secret_step" as unknown as "getUserMedia",
    rawErrorName: "NotReadableError: private device name",
  }));
  assert.equal(badMicErr.mic_failure_step, null);
  assert.equal(badMicErr.raw_error_name, null);

  // Non-error stops always emit error_code / mic_failure_step / raw_error_name: null.
  const blurAttrs = voiceDictationSessionAttrs(sampleSummary({
    stoppedBy: "blur",
    errorCode: "connection_lost",
    micFailureStep: "getUserMedia",
    rawErrorName: "NotReadableError",
  }));
  assert.equal(blurAttrs.error_code, null);
  assert.equal(blurAttrs.mic_failure_step, null);
  assert.equal(blurAttrs.raw_error_name, null);
});

test("voiceDictationSessionAttrs passes valid ^[a-z0-9_]{1,32}$ streamUrlSource verbatim and maps missing/invalid to 'unknown' (#raft-feature-flag:#34)", () => {
  for (const valid of ["direct", "accel", "hk_edge", "hk_edge_fallback", "tokyo_cn2_01", "a".repeat(32)]) {
    assert.equal(voiceDictationSessionAttrs(sampleSummary({ streamUrlSource: valid })).stream_url_source, valid);
  }

  for (const invalid of [
    undefined,
    null,
    "",
    "DIRECT",
    "hk-edge",
    " direct",
    "direct\n",
    "direct/1",
    "直连",
    "\u0430ccel", // Cyrillic homoglyph 'а'
    "directé",
    "a".repeat(33),
  ]) {
    assert.equal(
      voiceDictationSessionAttrs(sampleSummary({ streamUrlSource: invalid })).stream_url_source,
      "unknown",
      `expected unknown for streamUrlSource=${JSON.stringify(invalid)}`,
    );
  }
});

test("reportVoiceDictationSession emits one slock.composer.voice_dictation_session event and swallows emitter throws", () => {
  const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  __setVoiceDictationTraceEmitterForTest((name, attrs) => {
    emitted.push({ name, attrs });
  });

  reportVoiceDictationSession(sampleSummary());
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.name, "slock.composer.voice_dictation_session");
  assert.equal(emitted[0]!.attrs.mode, "tap");

  __setVoiceDictationTraceEmitterForTest(() => {
    throw new Error("trace sink failure");
  });
  assert.doesNotThrow(() => reportVoiceDictationSession(sampleSummary()));
});

test("web trace builders drop draft_before/draftBefore/draft_after/draftAfter/contact_hints/contactHints including shared nested refs (#wg-call:#9, #wg-call:#19)", () => {
  const shared = { draftAfter: "SECRET_WEB_SHARED_AFTER", ok: true };
  const event = buildWebEventRecord("slock.composer.voice_dictation_session", {
    mode: "tap",
    draft_before: "SECRET_WEB_DRAFT_SNAKE",
    draftBefore: "SECRET_WEB_DRAFT_CAMEL",
    draft_after: "SECRET_WEB_AFTER_SNAKE",
    draftAfter: "SECRET_WEB_AFTER_CAMEL",
    contact_hints: ["SECRET_WEB_HINT_SNAKE"],
    contactHints: ["SECRET_WEB_HINT_CAMEL"],
    nested: { draftBefore: "SECRET_WEB_NESTED_DRAFT", draft_after: "SECRET_WEB_NESTED_AFTER" },
    sharedA: shared,
    sharedB: shared,
  });
  const span = buildWebTraceRecord(
    "web.http.client",
    {
      route_pattern: "/api/voice/dictation/permits",
      draft_before: "SECRET_WEB_SPAN_DRAFT",
      draft_after: "SECRET_WEB_SPAN_AFTER",
      contactHints: ["SECRET_WEB_SPAN_HINT"],
    },
    { startTime: "2026-11-27T00:00:00.000Z", endTime: "2026-11-27T00:00:01.000Z" },
  );
  const serialized = JSON.stringify({ event, span });
  for (const secret of [
    "SECRET_WEB_DRAFT_SNAKE",
    "SECRET_WEB_DRAFT_CAMEL",
    "SECRET_WEB_AFTER_SNAKE",
    "SECRET_WEB_AFTER_CAMEL",
    "SECRET_WEB_HINT_SNAKE",
    "SECRET_WEB_HINT_CAMEL",
    "SECRET_WEB_NESTED_DRAFT",
    "SECRET_WEB_NESTED_AFTER",
    "SECRET_WEB_SHARED_AFTER",
    "SECRET_WEB_SPAN_DRAFT",
    "SECRET_WEB_SPAN_AFTER",
    "SECRET_WEB_SPAN_HINT",
  ]) {
    assert.equal(serialized.includes(secret), false, `secret leaked into web trace record: ${serialized}`);
  }
  assert.equal(event.attrs?.mode, "tap");
  assert.deepEqual(event.attrs?.sharedA, { ok: true });
  assert.deepEqual(event.attrs?.sharedB, { ok: true });
  assert.equal(span.attrs?.route_pattern, "/api/voice/dictation/permits");
});
