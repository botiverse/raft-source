import assert from "node:assert/strict";
import {
  createVoiceDictationFeedbackCoordinator,
  DICTATION_FEEDBACK_AUTO_DISMISS_MS,
  DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS,
  DICTATION_FEEDBACK_IDLE_COOLDOWN_MS,
  DICTATION_FEEDBACK_IDLE_SESSION_INTERVAL,
  DICTATION_FEEDBACK_PRIORITY_EDIT_RATIO,
  DICTATION_FEEDBACK_STORAGE_KEY,
  DICTATION_FEEDBACK_THANK_YOU_MS,
  evaluateVoiceDictationFeedbackPrompt,
  INITIAL_FEEDBACK_POLICY_STATE,
  isPriorityFeedbackTrigger,
  readVoiceDictationFeedbackPolicyState,
  recordFeedbackAutoDismiss,
  recordFeedbackExplicitAction,
  writeVoiceDictationFeedbackPolicyState,
} from "../voiceDictationFeedbackPolicy";
import type { FeedbackPolicyStorageLike } from "../voiceDictationFeedbackPolicy";
import type { VoiceDictationFeedbackTarget } from "../voiceDictationOutcome";

function createMemoryStorage(): FeedbackPolicyStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

function makeTarget(
  sessionId: string,
  overrides?: Partial<VoiceDictationFeedbackTarget>,
): VoiceDictationFeedbackTarget {
  return {
    serverId: "srv-1",
    sessionId,
    raw: "hello world",
    refined: "Hello world.",
    sent: "Hello world.",
    editRatio: 0,
    abandoned: false,
    reRecorded: false,
    ...overrides,
  };
}

test("voice dictation feedback constants match Web & Mobile aligned spec (#wg-live:#28)", () => {
  assert.equal(DICTATION_FEEDBACK_AUTO_DISMISS_MS, 10_000);
  assert.equal(DICTATION_FEEDBACK_THANK_YOU_MS, 1_500);
  assert.equal(DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS, 900_000);
  assert.equal(DICTATION_FEEDBACK_IDLE_COOLDOWN_MS, 300_000);
  assert.equal(DICTATION_FEEDBACK_IDLE_SESSION_INTERVAL, 3);
  assert.equal(DICTATION_FEEDBACK_PRIORITY_EDIT_RATIO, 0.15);
});

test("explicit submit or manual dismiss enforces a 15-minute hard cooldown even on priority signals", () => {
  const t0 = 1_000_000;
  const afterExplicit = recordFeedbackExplicitAction(t0);
  assert.equal(afterExplicit.explicitCooldownUntilMs, t0 + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS);

  // Even heavy edits, abandons, and re-records stay suppressed inside the 15-minute hard window.
  const blocked = evaluateVoiceDictationFeedbackPrompt(
    afterExplicit,
    { editRatio: 0.9, abandoned: true, reRecorded: true },
    t0 + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS - 1,
  );
  assert.equal(blocked.show, false);

  // Immediately eligible once the 15-minute hard window expires.
  const allowed = evaluateVoiceDictationFeedbackPrompt(
    afterExplicit,
    { editRatio: 0, abandoned: false, reRecorded: false },
    t0 + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS,
  );
  assert.equal(allowed.show, true);
  assert.equal(allowed.wasPriority, false);
});

test("backward clock skew cannot permanently lock out the explicit cooldown", () => {
  const t0 = 10_000_000;
  const futureLocked = recordFeedbackExplicitAction(t0 + 60 * 60 * 1_000);
  const clamped = evaluateVoiceDictationFeedbackPrompt(
    futureLocked,
    { editRatio: 0, abandoned: false, reRecorded: false },
    t0,
  );
  assert.equal(clamped.show, false);
  assert.equal(clamped.nextState.explicitCooldownUntilMs, t0 + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS);

  // Backward clock jump on lastAutoDismissAtMs clamps to nowMs so the 5-min gate cannot freeze.
  const futureIdle = recordFeedbackAutoDismiss(INITIAL_FEEDBACK_POLICY_STATE, t0 + 60 * 60 * 1_000, false);
  const clampedIdle = evaluateVoiceDictationFeedbackPrompt(
    futureIdle,
    { editRatio: 0, abandoned: false, reRecorded: false },
    t0,
  );
  assert.equal(clampedIdle.show, false);
  assert.equal(clampedIdle.nextState.lastAutoDismissAtMs, t0);
  const unblockedAfterFiveMin = evaluateVoiceDictationFeedbackPrompt(
    clampedIdle.nextState,
    { editRatio: 0, abandoned: false, reRecorded: false },
    t0 + DICTATION_FEEDBACK_IDLE_COOLDOWN_MS,
  );
  assert.equal(unblockedAfterFiveMin.show, true);
});

test("auto-dismiss waits 3 dictations or 5 minutes, with one early priority trigger that cannot nag-loop", () => {
  const t0 = 2_000_000;
  const idle = recordFeedbackAutoDismiss(INITIAL_FEEDBACK_POLICY_STATE, t0, false);

  // 1st and 2nd normal dictations within 5 minutes are skipped; 3rd surfaces again.
  const d1 = evaluateVoiceDictationFeedbackPrompt(idle, { editRatio: 0.15, abandoned: false, reRecorded: false }, t0 + 10_000);
  assert.equal(d1.show, false);
  assert.equal(d1.nextState.sessionsSinceAutoDismiss, 1);

  const d2 = evaluateVoiceDictationFeedbackPrompt(d1.nextState, { editRatio: 0.05, abandoned: false, reRecorded: false }, t0 + 20_000);
  assert.equal(d2.show, false);
  assert.equal(d2.nextState.sessionsSinceAutoDismiss, 2);

  const d3 = evaluateVoiceDictationFeedbackPrompt(d2.nextState, { editRatio: 0, abandoned: false, reRecorded: false }, t0 + 30_000);
  assert.equal(d3.show, true);
  assert.equal(d3.wasPriority, false);
  assert.equal(d3.nextState.lastAutoDismissAtMs, null);

  // Elapsed >= 5 minutes surfaces on the very next dictation.
  const afterTime = evaluateVoiceDictationFeedbackPrompt(
    idle,
    { editRatio: 0, abandoned: false, reRecorded: false },
    t0 + DICTATION_FEEDBACK_IDLE_COOLDOWN_MS,
  );
  assert.equal(afterTime.show, true);
  assert.equal(afterTime.wasPriority, false);

  // Priority early trigger (editRatio > 0.15 / abandoned / reRecorded) fires once.
  assert.equal(isPriorityFeedbackTrigger({ editRatio: 0.15, abandoned: false, reRecorded: false }), false);
  assert.equal(isPriorityFeedbackTrigger({ editRatio: 0.16, abandoned: false, reRecorded: false }), true);
  assert.equal(isPriorityFeedbackTrigger({ editRatio: 0, abandoned: true, reRecorded: false }), true);
  assert.equal(isPriorityFeedbackTrigger({ editRatio: 0, abandoned: false, reRecorded: true }), true);

  const early = evaluateVoiceDictationFeedbackPrompt(
    idle,
    { editRatio: 0.4, abandoned: false, reRecorded: false },
    t0 + 15_000,
  );
  assert.equal(early.show, true);
  assert.equal(early.wasPriority, true);
  assert.equal(early.nextState.priorityUsedSinceAutoDismiss, true);

  // If the user ALSO ignores the priority prompt and it auto-fades, another heavy edit
  // must NOT re-trigger immediately (prevents nag loops).
  const idleAfterPriorityFade = recordFeedbackAutoDismiss(early.nextState, t0 + 25_000, early.wasPriority);
  assert.equal(idleAfterPriorityFade.priorityUsedSinceAutoDismiss, true);
  const blockedPriority = evaluateVoiceDictationFeedbackPrompt(
    idleAfterPriorityFade,
    { editRatio: 0.8, abandoned: true, reRecorded: true },
    t0 + 35_000,
  );
  assert.equal(blockedPriority.show, false);
});

test("storage helpers round-trip valid state and recover safely from malformed JSON", () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(storage), INITIAL_FEEDBACK_POLICY_STATE);

  const saved = recordFeedbackAutoDismiss(INITIAL_FEEDBACK_POLICY_STATE, 50_000, true);
  writeVoiceDictationFeedbackPolicyState(saved, storage);
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(storage), saved);

  storage.setItem(DICTATION_FEEDBACK_STORAGE_KEY, "{not-json");
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(storage), INITIAL_FEEDBACK_POLICY_STATE);

  // When storage is unavailable (null) or throws QuotaExceededError on setItem
  // (even when an older entry already exists in storage), the in-memory fallback takes precedence.
  const staleSaved = recordFeedbackAutoDismiss(INITIAL_FEEDBACK_POLICY_STATE, 10_000, false);
  const throwingStorage: FeedbackPolicyStorageLike = {
    getItem: () => JSON.stringify(staleSaved),
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: () => undefined,
  };
  const locked = recordFeedbackExplicitAction(90_000);
  writeVoiceDictationFeedbackPolicyState(locked, throwingStorage);
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(throwingStorage), locked);

  // Null-storage fallback stays isolated from corrupted non-null storage reads.
  writeVoiceDictationFeedbackPolicyState(locked, null);
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(null), locked);
  storage.setItem(DICTATION_FEEDBACK_STORAGE_KEY, "{broken-json");
  assert.deepEqual(readVoiceDictationFeedbackPolicyState(storage), INITIAL_FEEDBACK_POLICY_STATE);
});

test("coordinator gates eligibility without burning cooldown, deduplicates evaluations, and persists across instances", () => {
  const storage = createMemoryStorage();
  let nowMs = 5_000_000;
  let rejectedCount = 0;

  const coord1 = createVoiceDictationFeedbackCoordinator({ now: () => nowMs, storage });

  // While ineligible (flag off / privacy mode on), never evaluate or write storage.
  const t1 = makeTarget("sess-1");
  coord1.syncCandidate(t1, false, () => { rejectedCount += 1; });
  assert.equal(coord1.getSnapshot(), null);
  assert.equal(storage.map.size, 0);

  // Turning eligible evaluates once; repeated StrictMode sync with the same sessionId is a no-op.
  coord1.syncCandidate(t1, true, () => { rejectedCount += 1; });
  assert.equal(coord1.getSnapshot()?.sessionId, "sess-1");
  coord1.syncCandidate(t1, true, () => { rejectedCount += 1; });
  assert.equal(coord1.getSnapshot()?.sessionId, "sess-1");

  // Starting a new dictation before 10 s clears an unsubmitted prompt and records auto-dismiss.
  nowMs += 4_000;
  coord1.syncCandidate(null, true);
  assert.equal(coord1.getSnapshot(), null);
  assert.equal(readVoiceDictationFeedbackPolicyState(storage).lastAutoDismissAtMs, nowMs);

  // A second coordinator (simulating channel switch) reads the same persisted storage.
  const coord2 = createVoiceDictationFeedbackCoordinator({ now: () => nowMs, storage });
  nowMs += 5_000;
  coord2.syncCandidate(makeTarget("sess-2"), true, () => { rejectedCount += 1; });
  assert.equal(coord2.getSnapshot(), null);
  assert.equal(rejectedCount, 1);

  // Submitting feedback locks 15-minute cooldown and keeps the snapshot visible until dismissed as "submitted".
  nowMs += DICTATION_FEEDBACK_IDLE_COOLDOWN_MS;
  coord2.syncCandidate(makeTarget("sess-3"), true, () => { rejectedCount += 1; });
  assert.equal(coord2.getSnapshot()?.sessionId, "sess-3");
  coord2.markSubmitted("sess-3");
  assert.equal(coord2.getSnapshot()?.sessionId, "sess-3");
  // Even if superseded before 1.5 s thank-you auto-closes, submitted state must NOT overwrite 15-min cooldown with auto-dismiss.
  coord2.syncCandidate(null, true);
  const persisted = readVoiceDictationFeedbackPolicyState(storage);
  assert.equal(persisted.explicitCooldownUntilMs, nowMs + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS);
  assert.equal(persisted.lastAutoDismissAtMs, null);
});
