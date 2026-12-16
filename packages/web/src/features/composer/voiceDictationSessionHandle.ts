// Per-session resource handle, public controller types, and teardown for
// `VoiceDictationController` (#raft-feature-flag:#24, #wg-call:#6, #wg-live:#50).
import type {
  DictationClient,
  DictationFetchLike,
  DictationPermit,
  DictationPermitRequestParams,
  DictationReusablePool,
  DictationWebSocketFactory,
  WebCodecsAudioEncoderEnv,
} from "@holtjs/live/dictation";
import {
  extractVoiceDictationDraftAfter,
  extractVoiceDictationDraftBefore,
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
} from "@botiverse/raft-shared";
import type { VoiceDictationQuotaWarningLevel } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import type { ComposerField } from "./composerField";
import type { RaftDictationPermitContext } from "./voiceDictationDirectPermit";
import { createDictationTranscriptCapture } from "./voiceDictationOutcome";
import type {
  DictationTranscriptCapture,
  VoiceDictationFeedbackTarget,
  VoiceDictationOutcomeReport,
} from "./voiceDictationOutcome";
import { createVoiceDictationSessionMetrics } from "./voiceDictationSessionMetrics";
import type { VoiceDictationSessionMetrics } from "./voiceDictationSessionMetrics";
import type { DictationRange } from "./voiceDictationText";
import type { DictationStartMicTarget } from "./voiceDictationMicPreferences";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationDurationWarning,
  VoiceDictationError,
  VoiceDictationFallbackNotice,
  VoiceDictationInfoNotice,
  VoiceDictationMicCapture,
  VoiceDictationQuota,
  VoiceDictationRefineMode,
  VoiceDictationTransport,
} from "./voiceDictationTransport";
import type {
  VoiceDictationSessionMode,
  VoiceDictationSessionSummary,
} from "../../utils/voiceDictationTrace";

export type VoiceDictationPhase = "idle" | "starting" | "listening" | "finishing" | "error";

/** Map a `"finishing"` phase back to `"idle"` while leaving all other phases intact. */
export function exitDictationFinishingPhase(phase: VoiceDictationPhase): VoiceDictationPhase {
  return phase === "finishing" ? "idle" : phase;
}

/**
 * Compute the next UI state after a text edit lands: updates `provisionalRange`
 * and exits `"finishing"` in the exact same state update once final/refined/undo
 * text clears the provisional range (so button and dashed underline settle on the
 * same frame). Returns `null` when nothing in UI state changed.
 */
export function computeStateAfterDictationEdit(
  state: VoiceDictationState,
  provisionalRange: DictationRange | null,
  kind: "partial" | "final" | "refined" | "undo",
): VoiceDictationState | null {
  const nextPhase = !state.isSubmitFlushing && state.phase === "finishing" && provisionalRange === null && kind !== "partial"
    ? "idle"
    : state.phase;
  if (provisionalRange === state.provisionalRange && nextPhase === state.phase) return null;
  return { ...state, phase: nextPhase, provisionalRange };
}

/** Clear both `"finishing"` phase and `provisionalRange` in one state update (or `null` if already clear). */
export function clearDictationFinishingState(state: VoiceDictationState): VoiceDictationState | null {
  const nextPhase = state.isSubmitFlushing ? state.phase : exitDictationFinishingPhase(state.phase);
  if (state.provisionalRange === null && nextPhase === state.phase) return null;
  return { ...state, phase: nextPhase, provisionalRange: null };
}

/** True when a no-op v2 snapshot (`edit === null`) still signifies finishing settled. */
export function shouldExitFinishingOnNoopSnapshot(
  state: Pick<VoiceDictationState, "provisionalRange">,
  snapshot: { text: string; stableLen: number; refined?: boolean },
): boolean {
  return state.provisionalRange !== null
    || Boolean(snapshot.refined)
    || (snapshot.text.length > 0 && snapshot.stableLen >= snapshot.text.length);
}

export interface VoiceDictationState {
  phase: VoiceDictationPhase;
  /** Smoothed perceptual microphone level in `[0, 1]` driving halo expansion & opacity. */
  audioLevel: number;
  provisionalRange: DictationRange | null;
  quota: VoiceDictationQuota | null;
  /** Server-issued low-quota banner severity (`"none"` when absent/degraded/unrecognized). */
  quotaWarning: VoiceDictationQuotaWarningLevel;
  error: VoiceDictationError | null;
  /** Non-blocking informational notice (e.g. preferred mic fell back to system default). */
  infoNotice: VoiceDictationInfoNotice | null;
  /** Remaining-duration countdown notice in the final 60 s before session or daily quota cap (#wg-live:#46). */
  durationWarning: VoiceDictationDurationWarning | null;
  /** Weak-network HTTP whole-utterance fallback notice (State A slow upload / State B retry). */
  fallbackNotice: VoiceDictationFallbackNotice | null;
  /** Most recent completed dictation, used for silent outcome reporting and dictionary auto-learning. */
  recentFeedbackTarget: VoiceDictationFeedbackTarget | null;
  /** True during the bounded <= 700 ms tail flush triggered by submitting while speech is in flight (#wg-live:#71). */
  isSubmitFlushing: boolean;
}

export interface VoiceDictationComposerBridge {
  /** The active composer field. */
  getInput: () => ComposerField | null;
  getValue: () => string;
  getSelection: () => { start: number; end: number };
  syncComposerValue: (nextValue: string, caret: number) => void;
  maxLength?: number;
}

export interface VoiceDictationStartRequest {
  serverId: string;
  /** Authenticated user ID used to key the memory-only dictation v3 reusable token pool (`${serverId}:${userId}`). */
  userId?: string;
  /** True when server feature flag `dictation_reusable_permit_v0` is enabled for `serverId`. */
  reusablePermitEnabled?: boolean;
  channelId?: string;
  language?: string;
  refine?: VoiceDictationRefineMode;
  mode?: VoiceDictationSessionMode;
  /**
   * When true, hold off sending the `v: 2` `{ deck: "start" }` frame until
   * `setSessionMode("tap" | "hold")` (or `stop()`) settles the press-vs-hold
   * gesture (Option A: mic + permit + WS start immediately in parallel).
   */
  deferStartMode?: boolean;
  /** Optional explicit draft-before-caret override (otherwise computed from composer value + selection). */
  draftBefore?: string;
  /** Optional explicit draft-after-caret override (otherwise computed from composer value + selection end). */
  draftAfter?: string;
  /** Optional local recent/frequent contact hints strictly scoped to `serverId`. */
  contactHints?: readonly string[];
  /** Physical press timestamp (ms) preserved across deferred chunk load so mic_start_ms / connect_ms include chunk wait honestly. */
  pressedAt?: number;
  /** True when the dictation engine chunk was already loaded before this press; false when the press waited on dynamic import. */
  enginePreloaded?: boolean;
}

export interface VoiceDictationControllerDeps {
  /** Optional custom transport override for unit/DOM tests; omitted uses `@holtjs/live/dictation` direct WS+HTTP. */
  transport?: VoiceDictationTransport;
  /** Optional DI override for permit minting (used by SDK/fallback tests). */
  requestPermit?: (
    params: DictationPermitRequestParams,
    context: RaftDictationPermitContext,
  ) => Promise<DictationPermit>;
  composer: VoiceDictationComposerBridge;
  startMic?: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  /** Optional DI override for preferred-microphone resolution at session start. */
  resolvePreferredMic?: () => DictationStartMicTarget | Promise<DictationStartMicTarget>;
  workletUrl?: string;
  /** Optional initial hint for offline `connect_failed` retention before permit arrival. */
  httpFallback?: boolean;
  /** Optional override for strict 3-minute retention TTL in tests. */
  retentionTtlMs?: number;
  /** Delay after stop/release before showing State A slow-upload banner (default `1_500` ms). */
  slowFallbackDelayMs?: number;
  /** Max wait (ms) for Submit conditional tail flush during active dictation (default `700` ms). */
  submitFlushMaxWaitMs?: number;
  fetch?: DictationFetchLike;
  createWebSocket?: DictationWebSocketFactory;
  /** Optional memory-only dictation v3 reusable token pool override (used by tests). */
  reusablePool?: DictationReusablePool;
  opusEnv?: WebCodecsAudioEncoderEnv | null;
  acquireReloadHold?: () => () => void;
  now?: () => number;
  onSessionComplete?: (summary: VoiceDictationSessionSummary) => void;
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  /** Trailing mic capture window on normal button stop/release before flushing and sending `stop` (default 300 ms). */
  stopPostRollMs?: number;
  /** Leading all-zero audio duration (ms) before emitting `mic_silent` (default 3,500 ms; 0 disables). */
  deadMicSilenceMs?: number;
  /** Minimum recording duration (ms) before stop without transcript is treated as real speech (default 500 ms; 0 disables). */
  minRecordingMs?: number;
  /** Final-seconds countdown window before session or daily quota cap (default 60 s; 0 disables). */
  durationWarningThresholdSeconds?: number;
  /** Optional override for concurrent `startMic` + `connectTransport` orchestration (default `"auto"`). */
  parallelConnect?: boolean | "auto";
}

/**
 * Defense-in-depth upper bound (ms) for `deferStartMode`: settles `startModePromise`
 * to the session's default mode (`"tap"`) if the gesture layer ever fails to resolve
 * after the 350 ms hold threshold so `{ deck: "start" }` never stalls until stop (#wg-live:#52).
 */
export const VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS = 500;

export const INITIAL_VOICE_DICTATION_STATE: VoiceDictationState = Object.freeze({
  phase: "idle",
  audioLevel: 0,
  provisionalRange: null,
  quota: null,
  quotaWarning: "none",
  error: null,
  infoNotice: null,
  durationWarning: null,
  fallbackNotice: null,
  recentFeedbackTarget: null,
  isSubmitFlushing: false,
});

export interface DictationSessionHandle {
  readonly id: number;
  readonly serverId: string;
  readonly baseComposerText: string;
  readonly metrics: VoiceDictationSessionMetrics;
  readonly transcript: DictationTranscriptCapture;
  sessionId: string | null;
  client: DictationClient | null;
  micReady: boolean;
  lastSpeechAtMs: number | null;
  lastTranscriptAtMs: number | null;
  micFallbackRetried: boolean;
  micFallbackUsed: boolean;
  transportReady: boolean;
  preReadyMaxChunks: number;
  releaseReloadHold: (() => void) | null;
  detachFinishingInputListener: (() => void) | null;
  slowFallbackTimer: ReturnType<typeof setTimeout> | null;
  fallbackExpectedValue: string | null;
  fallbackSpan: DictationRange | null;
  fallbackAutoStarted: boolean;
  fallbackHasFailedOnce: boolean;
  fallbackBufferedMs: number;
  fallbackExpiresAtMs: number | null;
  userEditedAfterStop: boolean;
  resolveStop: (() => void) | null;
  settledStartMode: VoiceDictationSessionMode | null;
  startModePromise: Promise<VoiceDictationSessionMode> | null;
  resolveStartMode: ((mode: VoiceDictationSessionMode) => void) | null;
  startModeTimer: ReturnType<typeof setTimeout> | null;
}

export function resolveDictationStartCallerContext(
  request: Pick<VoiceDictationStartRequest, "draftBefore" | "draftAfter" | "contactHints">,
  composerValue: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] } {
  const safeEnd = Number.isFinite(selectionEnd) && Number.isFinite(selectionStart)
    ? Math.max(selectionStart, selectionEnd)
    : selectionEnd;
  const draftBefore = request.draftBefore !== undefined
    ? normalizeVoiceDictationDraftBefore(request.draftBefore)
    : extractVoiceDictationDraftBefore(composerValue, selectionStart);
  const draftAfter = request.draftAfter !== undefined
    ? normalizeVoiceDictationDraftAfter(request.draftAfter)
    : extractVoiceDictationDraftAfter(composerValue, safeEnd);
  const contactHints = normalizeVoiceDictationContactHints(request.contactHints);
  return {
    ...(draftBefore ? { draftBefore } : {}),
    ...(draftAfter ? { draftAfter } : {}),
    ...(contactHints ? { contactHints } : {}),
  };
}

export function createDictationSessionHandle(input: {
  id: number;
  sessionSeq: number;
  serverId: string;
  baseComposerText: string;
  mode: VoiceDictationSessionMode;
  deferStartMode?: boolean;
  startedAt: number;
  controllerStartedAt?: number;
  enginePreloaded?: boolean;
  releaseReloadHold: () => void;
}): DictationSessionHandle {
  let resolveStartMode: ((mode: VoiceDictationSessionMode) => void) | null = null;
  const startModePromise = input.deferStartMode
    ? new Promise<VoiceDictationSessionMode>((resolve) => {
      resolveStartMode = resolve;
    })
    : null;
  const enginePreloaded = input.enginePreloaded ?? true;
  const engineLoadMs = enginePreloaded
    ? 0
    : Math.max(0, (input.controllerStartedAt ?? input.startedAt) - input.startedAt);

  const session: DictationSessionHandle = {
    id: input.id,
    serverId: input.serverId,
    baseComposerText: input.baseComposerText,
    metrics: createVoiceDictationSessionMetrics(input.mode, input.startedAt, {
      sessionSeq: input.sessionSeq,
      enginePreloaded,
      engineLoadMs,
    }),
    transcript: createDictationTranscriptCapture(),
    sessionId: null,
    client: null,
    micReady: false,
    lastSpeechAtMs: null,
    lastTranscriptAtMs: null,
    micFallbackRetried: false,
    micFallbackUsed: false,
    transportReady: false,
    preReadyMaxChunks: 100,
    releaseReloadHold: input.releaseReloadHold,
    detachFinishingInputListener: null,
    slowFallbackTimer: null,
    fallbackExpectedValue: null,
    fallbackSpan: null,
    fallbackAutoStarted: false,
    fallbackHasFailedOnce: false,
    fallbackBufferedMs: 0,
    fallbackExpiresAtMs: null,
    userEditedAfterStop: false,
    resolveStop: null,
    settledStartMode: input.deferStartMode ? null : input.mode,
    startModePromise,
    resolveStartMode,
    startModeTimer: null,
  };
  if (input.deferStartMode) {
    session.startModeTimer = setTimeout(() => {
      session.startModeTimer = null;
      settleDictationSessionStartMode(session, input.mode);
    }, VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS);
  }
  return session;
}

function clearStartModeTimer(session: DictationSessionHandle): void {
  if (session.startModeTimer !== null) {
    clearTimeout(session.startModeTimer);
    session.startModeTimer = null;
  }
}

export function settleDictationSessionStartMode(
  session: DictationSessionHandle,
  mode: VoiceDictationSessionMode,
): void {
  clearStartModeTimer(session);
  if (session.settledStartMode !== null) return;
  session.settledStartMode = mode;
  const resolve = session.resolveStartMode;
  session.resolveStartMode = null;
  resolve?.(mode);
}

export function clearSlowFallbackTimer(session: DictationSessionHandle): void {
  if (session.slowFallbackTimer !== null) {
    clearTimeout(session.slowFallbackTimer);
    session.slowFallbackTimer = null;
  }
}

/**
 * Listen for user text edits during post-stop background refinement or HTTP
 * fallback waiting/retry so neither refinement nor late fallback responses
 * overwrite user typing. Caret-only moves / blur without value divergence are
 * explicitly ignored so State A / State B stay alive across focus switches.
 */
export function attachDictationBackgroundInputGuard(
  session: DictationSessionHandle,
  input: ComposerField | null | undefined,
  callbacks: {
    shouldIgnore: () => boolean;
    hasValueDiverged: () => boolean;
    onUserEdited: () => void;
  },
): void {
  session.detachFinishingInputListener?.();
  session.detachFinishingInputListener = null;
  if (!input) return;

  const field = input.element;
  const onDirectInput = () => {
    if (callbacks.shouldIgnore()) return;
    callbacks.onUserEdited();
  };
  const onPossibleChange = () => {
    if (callbacks.shouldIgnore()) return;
    if (callbacks.hasValueDiverged()) callbacks.onUserEdited();
  };

  const unsubscribeField = input.subscribe?.(onPossibleChange) ?? null;
  const isTextarea = field.tagName === "TEXTAREA";
  field.addEventListener("input", onDirectInput);
  if (!isTextarea) {
    field.addEventListener("keyup", onPossibleChange);
    field.addEventListener("paste", onPossibleChange);
    field.addEventListener("cut", onPossibleChange);
    field.addEventListener("drop", onPossibleChange);
  }
  session.detachFinishingInputListener = () => {
    unsubscribeField?.();
    field.removeEventListener("input", onDirectInput);
    if (!isTextarea) {
      field.removeEventListener("keyup", onPossibleChange);
      field.removeEventListener("paste", onPossibleChange);
      field.removeEventListener("cut", onPossibleChange);
      field.removeEventListener("drop", onPossibleChange);
    }
  };
}

export function teardownDictationSessionResources(
  session: DictationSessionHandle,
  options: { disposeClient?: boolean } = {},
): void {
  clearSlowFallbackTimer(session);
  clearStartModeTimer(session);
  session.detachFinishingInputListener?.();
  session.detachFinishingInputListener = null;
  session.resolveStartMode = null;
  if (options.disposeClient !== false && session.client) {
    const client = session.client;
    session.client = null;
    client.dispose();
  }
  session.releaseReloadHold?.();
  session.releaseReloadHold = null;
}

/** Build a clean idle/starting/error UI state snapshot while preserving server quota metadata. */
export function resetDictationTransientState(
  state: VoiceDictationState,
  overrides: Partial<VoiceDictationState> = {},
): VoiceDictationState {
  return {
    ...state,
    phase: "idle",
    audioLevel: 0,
    provisionalRange: null,
    error: null,
    durationWarning: null,
    fallbackNotice: null,
    isSubmitFlushing: false,
    ...overrides,
  };
}

/** True when the user modified the composer since stopping, invalidating retained fallback insertion. */
export function hasFallbackUserDiverged(
  session: DictationSessionHandle,
  currentValue: string,
): boolean {
  return (
    session.userEditedAfterStop
    || (session.fallbackExpectedValue !== null && currentValue !== session.fallbackExpectedValue)
  );
}
