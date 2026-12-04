import assert from "node:assert/strict";
import { vi } from "vitest";
import "../../../../tests/helpers/domSetup";
import api from "../../../api/client";
import { resetPrivacyModeForTests, setPrivacyMode } from "../../../store/privacyMode";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";
import { textareaComposerField } from "../composerField";
import { VoiceDictationController } from "../voiceDictationController";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "../voiceDictationMic";
import {
  __setVoiceDictationOutcomeSenderForTest,
  computeDictationEditMetrics,
  reportVoiceDictationOutcome,
} from "../voiceDictationOutcome";
import type { VoiceDictationOutcomeReport } from "../voiceDictationOutcome";
import type { VoiceDictationTransport, VoiceDictationTransportCallbacks } from "../voiceDictationTransport";

afterEach(() => {
  __setVoiceDictationOutcomeSenderForTest(null);
  resetPrivacyModeForTests();
  vi.restoreAllMocks();
});

function createTestComposer(initial = "") {
  const textarea = document.createElement("textarea");
  textarea.value = initial;
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(initial.length, initial.length);
  let value = initial;
  return {
    textarea,
    bridge: {
      getInput: () => textareaComposerField(textarea),
      getValue: () => value,
      getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
      syncComposerValue: (nextValue: string) => {
        value = nextValue;
        textarea.value = nextValue;
      },
    },
    setValue: (next: string) => {
      value = next;
      textarea.value = next;
    },
    cleanup: () => textarea.remove(),
  };
}

function createMockSessionHarness(initial = "") {
  const composer = createTestComposer(initial);
  const outcomes: VoiceDictationOutcomeReport[] = [];
  const summaries: VoiceDictationSessionSummary[] = [];
  let nowMs = 10_000;
  let callbacksRef: VoiceDictationTransportCallbacks | null = null;
  let resolveFinish: (() => void) | null = null;
  let manualFinish = false;

  const transport: VoiceDictationTransport = {
    connect: async (_params, callbacks) => {
      callbacksRef = callbacks;
      return {
        sendAudio: () => undefined,
        finish: async () => {
          if (manualFinish) {
            await new Promise<void>((resolve) => { resolveFinish = resolve; });
          } else {
            callbacks.onFinished();
          }
        },
        abort: () => {
          resolveFinish?.();
          resolveFinish = null;
        },
      };
    },
  };

  const startMic = async (_opts: StartVoiceDictationMicOptions): Promise<VoiceDictationMicCapture> => ({
    flushAndStop: async () => undefined,
    stopImmediately: () => undefined,
  });

  const controller = new VoiceDictationController({
    transport,
    composer: composer.bridge,
    startMic,
    acquireReloadHold: () => () => undefined,
    now: () => nowMs,
    onSessionComplete: (summary) => summaries.push(summary),
    onOutcomeReport: (report) => outcomes.push(report),
  });

  return {
    composer,
    controller,
    outcomes,
    summaries,
    advance: (ms: number) => { nowMs += ms; },
    callbacks: () => callbacksRef!,
    setManualFinish: (flag: boolean) => { manualFinish = flag; },
    settleFinish: () => {
      callbacksRef?.onFinished();
      resolveFinish?.();
      resolveFinish = null;
    },
  };
}

test("computeDictationEditMetrics computes exact match, CJK/Unicode edits, abandoned drafts, and bounded long-text diffs", () => {
  assert.deepEqual(computeDictationEditMetrics("  Hello Raft  ", "Hello Raft"), {
    dictatedChars: 10,
    sentChars: 10,
    editDistance: 0,
    editRatio: 0,
    sentAsIs: true,
  });

  const cjk = computeDictationEditMetrics("打开拉夫特文档", "打开Raft文档");
  assert.equal(cjk.dictatedChars, 7);
  assert.equal(cjk.sentChars, 8);
  assert.equal(cjk.editDistance, 4);
  assert.equal(cjk.editRatio, 0.5);
  assert.equal(cjk.sentAsIs, false);

  const cleared = computeDictationEditMetrics("discarded text", "");
  assert.deepEqual(cleared, {
    dictatedChars: 14,
    sentChars: 0,
    editDistance: 14,
    editRatio: 1,
    sentAsIs: false,
  });

  // Bounded tail length diff for drafts exceeding 2000 code points
  const longBase = "a".repeat(2_050);
  const longEdited = "a".repeat(2_060);
  const longMetrics = computeDictationEditMetrics(longBase, longEdited);
  assert.equal(longMetrics.dictatedChars, 2_050);
  assert.equal(longMetrics.sentChars, 2_060);
  assert.equal(longMetrics.editDistance, 10);
  assert.equal(longMetrics.sentAsIs, false);
});

test("default outcome sender strictly obeys RAFT_PRIVACY_MODE (unknown/on drop; off sends)", async () => {
  const postSpy = vi.spyOn(api, "post").mockResolvedValue({ status: 204 } as never);
  const sampleReport: VoiceDictationOutcomeReport = {
    serverId: "srv-1",
    sessionId: "jti_1",
    clientMetrics: { dictatedChars: 5, sentChars: 5, editDistance: 0, editRatio: 0, sentAsIs: true },
  };

  // Unknown -> blocked
  resetPrivacyModeForTests();
  reportVoiceDictationOutcome(sampleReport);
  assert.equal(postSpy.mock.calls.length, 0);

  // Privacy mode ON -> blocked
  setPrivacyMode(true);
  reportVoiceDictationOutcome(sampleReport);
  assert.equal(postSpy.mock.calls.length, 0);

  // Privacy mode OFF -> sent to Raft proxy with X-Server-Id
  resetPrivacyModeForTests();
  setPrivacyMode(false);
  reportVoiceDictationOutcome(sampleReport);
  assert.equal(postSpy.mock.calls.length, 1);
  assert.deepEqual(postSpy.mock.calls[0], [
    "/voice/dictation/feedback",
    {
      sessionId: "jti_1",
      clientMetrics: sampleReport.clientMetrics,
    },
    { headers: { "X-Server-Id": "srv-1" } },
  ]);
});

test("controller reports sentAsIs, edited, sentBeforeRefineDone, cleared-abandoned, and reRecorded outcomes + firstPartialMs/streamUrlSource", async () => {
  // 1. Sent as-is + firstPartialMs & streamUrlSource captured in session summary
  const h1 = createMockSessionHarness("");
  await h1.controller.start({ serverId: "srv-1", mode: "tap" });
  h1.callbacks().onSessionMeta?.({ sessionId: "jti_sent_asis", streamUrlSource: "raft_edge" });
  h1.advance(120);
  h1.callbacks().onReady();
  h1.advance(250);
  h1.callbacks().onSnapshot?.({ text: "Ship it", stableLen: 0 });
  h1.callbacks().onSnapshot?.({ text: "Ship it.", stableLen: 8, refined: true });
  await h1.controller.stop("button");

  assert.equal(h1.summaries.length, 1);
  assert.equal(h1.summaries[0]!.firstPartialMs, 370);
  assert.equal(h1.summaries[0]!.streamUrlSource, "raft_edge");
  assert.deepEqual(h1.controller.getState().recentFeedbackTarget, {
    serverId: "srv-1",
    sessionId: "jti_sent_asis",
    raw: "Ship it",
    refined: "Ship it.",
  });

  h1.controller.reportComposerSubmitted("Ship it.");
  assert.equal(h1.outcomes.length, 1);
  assert.equal(h1.outcomes[0]!.sessionId, "jti_sent_asis");
  assert.equal(h1.outcomes[0]!.clientMetrics.sentAsIs, true);
  assert.equal(h1.outcomes[0]!.clientMetrics.editDistance, 0);
  assert.equal(h1.outcomes[0]!.clientMetrics.abandoned, false);
  assert.equal(h1.outcomes[0]!.clientMetrics.reRecorded, false);
  assert.equal(h1.outcomes[0]!.clientMetrics.sentBeforeRefineDone, false);
  assert.equal(h1.outcomes[0]!.clientMetrics.clientConnectMs, 120);
  assert.equal(h1.outcomes[0]!.clientMetrics.clientFirstPartialMs, 370);
  assert.equal(h1.controller.getState().recentFeedbackTarget?.sent, "Ship it.");
  h1.composer.cleanup();

  // 2. Sent before background refine done -> sentBeforeRefineDone: true + edited ratio
  const h2 = createMockSessionHarness("");
  h2.setManualFinish(true);
  await h2.controller.start({ serverId: "srv-1", mode: "tap" });
  h2.callbacks().onSessionMeta?.({ sessionId: "jti_early_send", streamUrlSource: "direct" });
  h2.callbacks().onReady();
  h2.callbacks().onFinal("hello world", 1);
  const stopPromise = h2.controller.stop("button");
  await Promise.resolve();
  h2.controller.discardBackgroundFinish("submitted");
  await stopPromise;
  h2.controller.reportComposerSubmitted("hello Raft!");
  assert.equal(h2.outcomes.length, 1);
  assert.equal(h2.outcomes[0]!.clientMetrics.sentBeforeRefineDone, true);
  assert.equal(h2.outcomes[0]!.clientMetrics.sentAsIs, false);
  assert.ok((h2.outcomes[0]!.clientMetrics.editRatio ?? 0) > 0);
  h2.composer.cleanup();

  // 3. Clearing the composer after dictation reports abandoned: true, reRecorded: false
  const h3 = createMockSessionHarness("");
  await h3.controller.start({ serverId: "srv-1", mode: "tap" });
  h3.callbacks().onSessionMeta?.({ sessionId: "jti_abandoned" });
  h3.callbacks().onReady();
  h3.callbacks().onFinal("wrong words", 1);
  await h3.controller.stop("button");
  h3.composer.setValue("");
  h3.composer.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(h3.outcomes.length, 1);
  assert.equal(h3.outcomes[0]!.sessionId, "jti_abandoned");
  assert.equal(h3.outcomes[0]!.clientMetrics.abandoned, true);
  assert.equal(h3.outcomes[0]!.clientMetrics.reRecorded, false);
  h3.composer.cleanup();

  // 4. Starting a new dictation within 10 s without sending reports abandoned: true, reRecorded: true
  const h4 = createMockSessionHarness("");
  await h4.controller.start({ serverId: "srv-1", mode: "tap" });
  h4.callbacks().onSessionMeta?.({ sessionId: "jti_rerecord_1" });
  h4.callbacks().onReady();
  h4.callbacks().onFinal("first try", 1);
  await h4.controller.stop("button");
  h4.advance(4_000);
  await h4.controller.start({ serverId: "srv-1", mode: "tap" });
  assert.equal(h4.outcomes.length, 1);
  assert.equal(h4.outcomes[0]!.sessionId, "jti_rerecord_1");
  assert.equal(h4.outcomes[0]!.clientMetrics.abandoned, true);
  assert.equal(h4.outcomes[0]!.clientMetrics.reRecorded, true);
  h4.controller.dispose("reset");
  h4.composer.cleanup();
});
