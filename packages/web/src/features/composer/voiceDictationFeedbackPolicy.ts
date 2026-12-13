// Persisted frequency-cap, sampling, and auto-dismiss policy for the floating
// voice-dictation feedback overlay (#wg-live:#28, aligned across Web & Mobile).
import type { VoiceDictationFeedbackTarget } from "./voiceDictationOutcome";

/** Collapsed floating feedback prompt auto-dismiss delay on inactivity (10 s). */
export const DICTATION_FEEDBACK_AUTO_DISMISS_MS = 10_000;
/** Brief thank-you confirmation visibility after 👍 / 👎 submission (1.5 s). */
export const DICTATION_FEEDBACK_THANK_YOU_MS = 1_500;
/** Hard cooldown after explicit submit (👍 / 👎) or manual ✕ close (15 min). */
export const DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS = 15 * 60 * 1_000;
/** Time window after an uninteracted auto-fade before sampling resumes (5 min). */
export const DICTATION_FEEDBACK_IDLE_COOLDOWN_MS = 5 * 60 * 1_000;
/** Dictations after an uninteracted auto-fade before sampling resumes (1 in 3). */
export const DICTATION_FEEDBACK_IDLE_SESSION_INTERVAL = 3;
/** Post-dictation edit ratio threshold that triggers one early prompt during idle cooldown. */
export const DICTATION_FEEDBACK_PRIORITY_EDIT_RATIO = 0.15;

export const DICTATION_FEEDBACK_STORAGE_KEY = "raft.voiceDictation.feedbackPrompt.v1";

export type VoiceDictationFeedbackDismissReason = "manual" | "auto" | "submitted";

export interface VoiceDictationFeedbackPolicyState {
  readonly explicitCooldownUntilMs: number;
  readonly lastAutoDismissAtMs: number | null;
  readonly sessionsSinceAutoDismiss: number;
  readonly priorityUsedSinceAutoDismiss: boolean;
}

export interface VoiceDictationFeedbackTriggerSignal {
  readonly editRatio: number;
  readonly abandoned: boolean;
  readonly reRecorded: boolean;
}

export interface VoiceDictationFeedbackDecision {
  readonly show: boolean;
  readonly wasPriority: boolean;
  readonly nextState: VoiceDictationFeedbackPolicyState;
}

export interface FeedbackPolicyStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const INITIAL_FEEDBACK_POLICY_STATE: VoiceDictationFeedbackPolicyState = Object.freeze({
  explicitCooldownUntilMs: 0,
  lastAutoDismissAtMs: null,
  sessionsSinceAutoDismiss: 0,
  priorityUsedSinceAutoDismiss: false,
});

export function isPriorityFeedbackTrigger(signal: VoiceDictationFeedbackTriggerSignal): boolean {
  return (
    signal.abandoned
    || signal.reRecorded
    || (Number.isFinite(signal.editRatio) && signal.editRatio > DICTATION_FEEDBACK_PRIORITY_EDIT_RATIO)
  );
}

/**
 * Decide whether the floating feedback prompt should surface for a completed
 * dictation outcome (submitted or cleared/abandoned) and compute the next
 * persisted policy state.
 */
export function evaluateVoiceDictationFeedbackPrompt(
  state: VoiceDictationFeedbackPolicyState,
  signal: VoiceDictationFeedbackTriggerSignal,
  nowMs: number,
): VoiceDictationFeedbackDecision {
  // Guard against extreme backward system-clock jumps locking out the prompt forever.
  const effectiveExplicitUntil = state.explicitCooldownUntilMs > nowMs + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS
    ? nowMs + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS
    : state.explicitCooldownUntilMs;

  if (nowMs < effectiveExplicitUntil) {
    return {
      show: false,
      wasPriority: false,
      nextState: effectiveExplicitUntil === state.explicitCooldownUntilMs
        ? state
        : { ...state, explicitCooldownUntilMs: effectiveExplicitUntil },
    };
  }

  if (state.lastAutoDismissAtMs === null) {
    return {
      show: true,
      wasPriority: false,
      nextState: {
        explicitCooldownUntilMs: 0,
        lastAutoDismissAtMs: null,
        sessionsSinceAutoDismiss: 0,
        priorityUsedSinceAutoDismiss: false,
      },
    };
  }

  const effectiveLastAutoDismissAtMs = state.lastAutoDismissAtMs > nowMs
    ? nowMs
    : state.lastAutoDismissAtMs;
  const elapsedMs = nowMs - effectiveLastAutoDismissAtMs;
  const nextSessions = state.sessionsSinceAutoDismiss + 1;

  if (
    elapsedMs >= DICTATION_FEEDBACK_IDLE_COOLDOWN_MS
    || nextSessions >= DICTATION_FEEDBACK_IDLE_SESSION_INTERVAL
  ) {
    return {
      show: true,
      wasPriority: false,
      nextState: {
        explicitCooldownUntilMs: 0,
        lastAutoDismissAtMs: null,
        sessionsSinceAutoDismiss: 0,
        priorityUsedSinceAutoDismiss: false,
      },
    };
  }

  if (!state.priorityUsedSinceAutoDismiss && isPriorityFeedbackTrigger(signal)) {
    return {
      show: true,
      wasPriority: true,
      nextState: {
        explicitCooldownUntilMs: 0,
        lastAutoDismissAtMs: effectiveLastAutoDismissAtMs,
        sessionsSinceAutoDismiss: nextSessions,
        priorityUsedSinceAutoDismiss: true,
      },
    };
  }

  return {
    show: false,
    wasPriority: false,
    nextState: {
      explicitCooldownUntilMs: 0,
      lastAutoDismissAtMs: effectiveLastAutoDismissAtMs,
      sessionsSinceAutoDismiss: nextSessions,
      priorityUsedSinceAutoDismiss: state.priorityUsedSinceAutoDismiss,
    },
  };
}

/** Explicit 👍/👎 submission or manual ✕ close starts a 15-minute hard cooldown. */
export function recordFeedbackExplicitAction(
  nowMs: number,
): VoiceDictationFeedbackPolicyState {
  return {
    explicitCooldownUntilMs: nowMs + DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS,
    lastAutoDismissAtMs: null,
    sessionsSinceAutoDismiss: 0,
    priorityUsedSinceAutoDismiss: false,
  };
}

/**
 * Uninteracted auto-fade starts the 3-dictation / 5-minute idle window.
 * If the fading prompt was itself a priority early trigger, keep
 * `priorityUsedSinceAutoDismiss` set so repeated heavy edits cannot loop.
 */
export function recordFeedbackAutoDismiss(
  state: VoiceDictationFeedbackPolicyState,
  nowMs: number,
  wasPriority: boolean,
): VoiceDictationFeedbackPolicyState {
  return {
    explicitCooldownUntilMs: state.explicitCooldownUntilMs > nowMs ? state.explicitCooldownUntilMs : 0,
    lastAutoDismissAtMs: nowMs,
    sessionsSinceAutoDismiss: 0,
    priorityUsedSinceAutoDismiss: wasPriority,
  };
}

let nullStorageFallbackState: VoiceDictationFeedbackPolicyState = INITIAL_FEEDBACK_POLICY_STATE;
const failedStorageFallback = new WeakMap<FeedbackPolicyStorageLike, VoiceDictationFeedbackPolicyState>();

function resolveDefaultStorage(): FeedbackPolicyStorageLike | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readVoiceDictationFeedbackPolicyState(
  storage: FeedbackPolicyStorageLike | null = resolveDefaultStorage(),
): VoiceDictationFeedbackPolicyState {
  if (!storage) return nullStorageFallbackState;
  const fallback = failedStorageFallback.get(storage);
  if (fallback) return fallback;
  try {
    const raw = storage.getItem(DICTATION_FEEDBACK_STORAGE_KEY);
    if (!raw) return INITIAL_FEEDBACK_POLICY_STATE;
    const parsed = JSON.parse(raw) as Partial<VoiceDictationFeedbackPolicyState> | null;
    if (!parsed || typeof parsed !== "object") return INITIAL_FEEDBACK_POLICY_STATE;
    const explicitCooldownUntilMs = typeof parsed.explicitCooldownUntilMs === "number" && Number.isFinite(parsed.explicitCooldownUntilMs) && parsed.explicitCooldownUntilMs > 0
      ? parsed.explicitCooldownUntilMs
      : 0;
    const lastAutoDismissAtMs = typeof parsed.lastAutoDismissAtMs === "number" && Number.isFinite(parsed.lastAutoDismissAtMs) && parsed.lastAutoDismissAtMs > 0
      ? parsed.lastAutoDismissAtMs
      : null;
    const sessionsSinceAutoDismiss = typeof parsed.sessionsSinceAutoDismiss === "number" && Number.isFinite(parsed.sessionsSinceAutoDismiss) && parsed.sessionsSinceAutoDismiss >= 0
      ? Math.floor(parsed.sessionsSinceAutoDismiss)
      : 0;
    const priorityUsedSinceAutoDismiss = parsed.priorityUsedSinceAutoDismiss === true;
    return {
      explicitCooldownUntilMs,
      lastAutoDismissAtMs,
      sessionsSinceAutoDismiss,
      priorityUsedSinceAutoDismiss,
    };
  } catch {
    return INITIAL_FEEDBACK_POLICY_STATE;
  }
}

export function writeVoiceDictationFeedbackPolicyState(
  state: VoiceDictationFeedbackPolicyState,
  storage: FeedbackPolicyStorageLike | null = resolveDefaultStorage(),
): void {
  if (!storage) {
    nullStorageFallbackState = state;
    return;
  }
  try {
    storage.setItem(DICTATION_FEEDBACK_STORAGE_KEY, JSON.stringify(state));
    failedStorageFallback.delete(storage);
  } catch {
    // Keep session-scoped in-memory fallback when storage is unavailable or full.
    failedStorageFallback.set(storage, state);
  }
}

/** Test helper: reset persisted and in-memory cooldown state between tests. */
export function resetVoiceDictationFeedbackPolicyForTest(
  storage: FeedbackPolicyStorageLike | null = resolveDefaultStorage(),
): void {
  nullStorageFallbackState = INITIAL_FEEDBACK_POLICY_STATE;
  if (!storage) return;
  failedStorageFallback.delete(storage);
  try {
    storage.removeItem(DICTATION_FEEDBACK_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

interface ActiveFeedbackEntry {
  readonly target: VoiceDictationFeedbackTarget;
  readonly wasPriority: boolean;
  readonly submitted: boolean;
}

export interface VoiceDictationFeedbackCoordinator {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => VoiceDictationFeedbackTarget | null;
  syncCandidate: (
    candidate: VoiceDictationFeedbackTarget | null,
    eligible: boolean,
    onRejected?: () => void,
  ) => void;
  markSubmitted: (sessionId: string) => void;
  dismiss: (reason: VoiceDictationFeedbackDismissReason, onCleared?: () => void) => void;
}

/**
 * Imperative external store mediating controller feedback targets against the
 * persisted frequency cap so React hooks consume it via `useSyncExternalStore`
 * without cascading effect `setState` calls or StrictMode double-counting.
 */
export function createVoiceDictationFeedbackCoordinator(options?: {
  now?: () => number;
  storage?: FeedbackPolicyStorageLike | null;
}): VoiceDictationFeedbackCoordinator {
  const now = options?.now ?? (() => Date.now());
  const getStorage = () => (options?.storage !== undefined ? options.storage : resolveDefaultStorage());
  const listeners = new Set<() => void>();
  let active: ActiveFeedbackEntry | null = null;
  let evaluatedSessionId: string | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return active?.target ?? null;
    },
    syncCandidate(candidate, eligible, onRejected) {
      if (!candidate) {
        if (active !== null) {
          if (!active.submitted) {
            const storage = getStorage();
            const current = readVoiceDictationFeedbackPolicyState(storage);
            writeVoiceDictationFeedbackPolicyState(
              recordFeedbackAutoDismiss(current, now(), active.wasPriority),
              storage,
            );
          }
          active = null;
          emit();
        }
        return;
      }

      if (!eligible) {
        if (active !== null) {
          active = null;
          emit();
        }
        return;
      }

      if (evaluatedSessionId === candidate.sessionId) {
        return;
      }
      evaluatedSessionId = candidate.sessionId;

      const storage = getStorage();
      const current = readVoiceDictationFeedbackPolicyState(storage);
      const decision = evaluateVoiceDictationFeedbackPrompt(
        current,
        {
          editRatio: candidate.editRatio,
          abandoned: candidate.abandoned,
          reRecorded: candidate.reRecorded,
        },
        now(),
      );
      writeVoiceDictationFeedbackPolicyState(decision.nextState, storage);

      if (decision.show) {
        active = { target: candidate, wasPriority: decision.wasPriority, submitted: false };
        emit();
      } else {
        if (active !== null) {
          active = null;
          emit();
        }
        onRejected?.();
      }
    },
    markSubmitted(sessionId) {
      const storage = getStorage();
      writeVoiceDictationFeedbackPolicyState(recordFeedbackExplicitAction(now()), storage);
      if (active?.target.sessionId === sessionId) {
        active = { ...active, submitted: true };
      }
    },
    dismiss(reason, onCleared) {
      if (active !== null) {
        if (!active.submitted) {
          const storage = getStorage();
          if (reason === "manual") {
            writeVoiceDictationFeedbackPolicyState(recordFeedbackExplicitAction(now()), storage);
          } else if (reason === "auto") {
            const current = readVoiceDictationFeedbackPolicyState(storage);
            writeVoiceDictationFeedbackPolicyState(
              recordFeedbackAutoDismiss(current, now(), active.wasPriority),
              storage,
            );
          }
        }
        active = null;
        emit();
      }
      onCleared?.();
    },
  };
}
