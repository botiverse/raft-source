import assert from "node:assert/strict";
import {
  __setVoiceDictationTraceEmitterForTest,
  reportVoiceDictationSession,
  voiceDictationSessionAttrs,
} from "../src/utils/voiceDictationTrace";
import type { VoiceDictationSessionSummary } from "../src/utils/voiceDictationTrace";
import { buildWebEventRecord, buildWebTraceRecord } from "../src/utils/webAuthTrace";

afterEach(() => {
  __setVoiceDictationTraceEmitterForTest(null);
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
    micStartMs: 112.3,
    connectMs: 645.7,
    firstPartialMs: 890.4,
    finishingMs: 1180.1,
    streamUrlSource: "direct",
    errorCode: null,
    ...over,
  };
}

test("voiceDictationSessionAttrs serializes exact closed-set numeric/enum fields with zero text", () => {
  const attrs = voiceDictationSessionAttrs(sampleSummary());
  assert.deepEqual(Object.keys(attrs).sort(), [
    "client_scheme",
    "connect_ms",
    "duration_ms",
    "error_code",
    "finals_count",
    "finishing_ms",
    "first_partial_ms",
    "max_gap_between_finals_ms",
    "max_midsentence_gap_ms",
    "mic_start_ms",
    "mode",
    "pre_ready_chunks_queued",
    "pre_ready_chunks_sent",
    "stop_after_final_ms",
    "stop_after_last_partial_ms",
    "stopped_by",
    "stream_url_source",
    "utterances",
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
  assert.equal(attrs.mic_start_ms, 112);
  assert.equal(attrs.connect_ms, 646);
  assert.equal(attrs.first_partial_ms, 890);
  assert.equal(attrs.finishing_ms, 1180);
  assert.equal(attrs.stream_url_source, "direct");
  assert.equal(attrs.error_code, null);
});

test("voiceDictationSessionAttrs preserves nulls, clamps negatives, and attaches error_code only on error", () => {
  const attrs = voiceDictationSessionAttrs(sampleSummary({
    mode: "hold",
    stoppedBy: "error",
    durationMs: -50,
    stopAfterFinalMs: null,
    stopAfterLastPartialMs: Number.NaN,
    maxMidSentenceGapMs: null,
    maxGapBetweenFinalsMs: null,
    finishingMs: null,
    errorCode: "connection_lost",
  }));
  assert.equal(attrs.mode, "hold");
  assert.equal(attrs.stopped_by, "error");
  assert.equal(attrs.duration_ms, 0);
  assert.equal(attrs.stop_after_final_ms, null);
  assert.equal(attrs.stop_after_last_partial_ms, null);
  assert.equal(attrs.max_midsentence_gap_ms, null);
  assert.equal(attrs.max_gap_between_finals_ms, null);
  assert.equal(attrs.finishing_ms, null);
  assert.equal(attrs.error_code, "connection_lost");

  // Non-error stops always emit error_code: null even if an errorCode was passed.
  const blurAttrs = voiceDictationSessionAttrs(sampleSummary({
    stoppedBy: "blur",
    errorCode: "connection_lost",
  }));
  assert.equal(blurAttrs.error_code, null);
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
