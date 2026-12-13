import assert from "node:assert/strict";
import { vi } from "vitest";
import { createDictationSessionHandle } from "../voiceDictationSessionHandle";
import {
  isSpeechRmsAboveSubmitFlushThreshold,
  shouldFlushDictationOnSubmit,
  SUBMIT_FLUSH_MAX_WAIT_MS,
  SUBMIT_FLUSH_RECENT_SPEECH_MS,
  SUBMIT_FLUSH_RECENT_TRANSCRIPT_MS,
  SUBMIT_FLUSH_SPEECH_RMS_THRESHOLD,
  SYNC_SUBMIT_CANCELLED_RESULT,
  VoiceDictationSubmitFlushCoordinator,
} from "../voiceDictationSubmitFlush";

test("Option A constants match cross-platform contract (#wg-live:#71)", () => {
  assert.equal(SUBMIT_FLUSH_MAX_WAIT_MS, 700);
  assert.equal(SUBMIT_FLUSH_SPEECH_RMS_THRESHOLD, 0.022);
  assert.equal(SUBMIT_FLUSH_RECENT_SPEECH_MS, 800);
  assert.equal(SUBMIT_FLUSH_RECENT_TRANSCRIPT_MS, 600);
});

test("isSpeechRmsAboveSubmitFlushThreshold rejects noise floor and non-finite inputs", () => {
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(0), false);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(0.015), false);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(0.0219), false);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(0.022), true);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(0.08), true);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(-0.05), false);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(Number.NaN), false);
  assert.equal(isSpeechRmsAboveSubmitFlushThreshold(Number.POSITIVE_INFINITY), false);
});

test("shouldFlushDictationOnSubmit returns false for non-listening phases and unready mic", () => {
  for (const phase of ["idle", "error", "starting", "finishing"] as const) {
    assert.equal(
      shouldFlushDictationOnSubmit({
        phase,
        micReady: true,
        hasProvisional: true,
        lastSpeechAtMs: 1000,
        lastTranscriptAtMs: 1000,
        nowMs: 1000,
      }),
      false,
      `${phase} must stay 0 ms synchronous WYSIWYG`,
    );
  }
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: false,
      hasProvisional: true,
      lastSpeechAtMs: 1000,
      lastTranscriptAtMs: 1000,
      nowMs: 1000,
    }),
    false,
    "listening without micReady must stay 0 ms synchronous WYSIWYG",
  );
});

test("shouldFlushDictationOnSubmit enforces provisional, 800 ms speech, and 600 ms transcript boundaries", () => {
  // Settled listening: no provisional, no recent speech, no recent transcript.
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: false,
      lastSpeechAtMs: null,
      lastTranscriptAtMs: null,
      nowMs: 5000,
    }),
    false,
  );

  // Condition (a): provisionalRange !== null always triggers flush regardless of timestamps.
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: true,
      lastSpeechAtMs: 100,
      lastTranscriptAtMs: 100,
      nowMs: 10_000,
    }),
    true,
  );

  // Condition (b): recent speech <= 800 ms triggers; 801 ms is settled.
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: false,
      lastSpeechAtMs: 5000,
      lastTranscriptAtMs: null,
      nowMs: 5800,
    }),
    true,
  );
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: false,
      lastSpeechAtMs: 5000,
      lastTranscriptAtMs: null,
      nowMs: 5801,
    }),
    false,
  );

  // Condition (c): recent transcript update <= 600 ms triggers; 601 ms is settled.
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: false,
      lastSpeechAtMs: null,
      lastTranscriptAtMs: 5000,
      nowMs: 5600,
    }),
    true,
  );
  assert.equal(
    shouldFlushDictationOnSubmit({
      phase: "listening",
      micReady: true,
      hasProvisional: false,
      lastSpeechAtMs: null,
      lastTranscriptAtMs: 5000,
      nowMs: 5601,
    }),
    false,
  );
});

test("VoiceDictationSubmitFlushCoordinator guards re-entrancy and clears timeout on cancel", async () => {
  vi.useFakeTimers();
  try {
    const coordinator = new VoiceDictationSubmitFlushCoordinator(SUBMIT_FLUSH_MAX_WAIT_MS);
    const session = createDictationSessionHandle({
      id: 1,
      sessionSeq: 1,
      serverId: "srv-1",
      baseComposerText: "",
      mode: "tap",
      startedAt: 0,
      releaseReloadHold: () => undefined,
    });
    let timeouts = 0;
    const p1 = coordinator.execute({
      phase: "listening",
      activeSession: session,
      shouldFlush: true,
      disposeSyncActive: () => undefined,
      flushAndDiscardBackground: () => false,
      startStopFlush: () => undefined,
      onTimeout: () => { timeouts += 1; },
    });
    assert.ok("then" in p1);
    assert.equal(coordinator.isActive, true);
    assert.equal(coordinator.isForSession(session), true);

    // Re-entrant call returns cancelled synchronously without disturbing the active flush.
    const p2 = coordinator.execute({
      phase: "finishing",
      activeSession: null,
      shouldFlush: false,
      disposeSyncActive: () => undefined,
      flushAndDiscardBackground: () => false,
      startStopFlush: () => undefined,
      onTimeout: () => undefined,
    });
    assert.equal("then" in p2, false);
    assert.deepEqual(p2, SYNC_SUBMIT_CANCELLED_RESULT);
    assert.equal(coordinator.isActive, true);

    coordinator.cancel(null);
    assert.equal(coordinator.isActive, false);
    assert.deepEqual(await p1, { status: "cancelled", flushedDeferredFinal: false, waited: true });

    vi.advanceTimersByTime(SUBMIT_FLUSH_MAX_WAIT_MS + 100);
    assert.equal(timeouts, 0, "cancel must clear the 700 ms timeout");
  } finally {
    vi.useRealTimers();
  }
});
