// Per-session resource handle, public controller types, and teardown for
// `VoiceDictationController` (#raft-feature-flag:#24, #wg-call:#6).
import {
  extractVoiceDictationDraftAfter,
  extractVoiceDictationDraftBefore,
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
} from "@botiverse/raft-shared";
import type { ComposerField } from "./composerField";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "./voiceDictationMic";
import { createDictationTranscriptCapture } from "./voiceDictationOutcome";
import type {
  DictationTranscriptCapture,
  VoiceDictationFeedbackTarget,
  VoiceDictationOutcomeReport,
} from "./voiceDictationOutcome";
import { createVoiceDictationSessionMetrics } from "./voiceDictationSessionMetrics";
import type { VoiceDictationSessionMetrics } from "./voiceDictationSessionMetrics";
import type { DictationRange } from "./voiceDictationText";
import type {
  VoiceDictationError,
  VoiceDictationQuota,
  VoiceDictationRefineMode,
  VoiceDictationTransport,
  VoiceDictationTransportSession,
} from "./voiceDictationTransport";
import type {
  VoiceDictationSessionMode,
  VoiceDictationSessionSummary,
} from "../../utils/voiceDictationTrace";

export type VoiceDictationPhase = "idle" | "starting" | "listening" | "error";

export interface VoiceDictationState {
  phase: VoiceDictationPhase;
  /** Smoothed perceptual microphone level in `[0, 1]` driving halo expansion & opacity. */
  audioLevel: number;
  provisionalRange: DictationRange | null;
  quota: VoiceDictationQuota | null;
  error: VoiceDictationError | null;
  /** True while submit is briefly waiting (<= 1 s) for a post-stop late `final`. */
  awaitingSubmitFinal: boolean;
  /** Most recent completed dictation eligible for internal-only opt-in bad-case reporting. */
  recentFeedbackTarget: VoiceDictationFeedbackTarget | null;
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
}

export interface VoiceDictationControllerDeps {
  transport: VoiceDictationTransport;
  composer: VoiceDictationComposerBridge;
  startMic?: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  acquireReloadHold?: () => () => void;
  now?: () => number;
  onSessionComplete?: (summary: VoiceDictationSessionSummary) => void;
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  /** Retained for caller compatibility; WYSIWYG submit returns synchronously without waiting. */
  submitFinalWaitMs?: number;
  /** Trailing mic capture window on normal button stop/release before flushing and sending `stop` (default 300 ms). */
  stopPostRollMs?: number;
}

export const INITIAL_VOICE_DICTATION_STATE: VoiceDictationState = Object.freeze({
  phase: "idle",
  audioLevel: 0,
  provisionalRange: null,
  quota: null,
  error: null,
  awaitingSubmitFinal: false,
  recentFeedbackTarget: null,
});

export interface DictationSessionHandle {
  readonly id: number;
  readonly serverId: string;
  readonly baseComposerText: string;
  readonly abortController: AbortController;
  readonly metrics: VoiceDictationSessionMetrics;
  readonly transcript: DictationTranscriptCapture;
  sessionId: string | null;
  mic: VoiceDictationMicCapture | null;
  transportSession: VoiceDictationTransportSession | null;
  releaseReloadHold: (() => void) | null;
  detachFinishingInputListener: (() => void) | null;
  transportReady: boolean;
  connectSettled: boolean;
  preReadyQueue: ArrayBuffer[];
  micFlushed: boolean;
  finishStarted: boolean;
  resolveStop: (() => void) | null;
  settledStartMode: VoiceDictationSessionMode | null;
  startModePromise: Promise<VoiceDictationSessionMode> | null;
  resolveStartMode: ((mode: VoiceDictationSessionMode) => void) | null;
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
  serverId: string;
  baseComposerText: string;
  mode: VoiceDictationSessionMode;
  deferStartMode?: boolean;
  startedAt: number;
  releaseReloadHold: () => void;
}): DictationSessionHandle {
  let resolveStartMode: ((mode: VoiceDictationSessionMode) => void) | null = null;
  const startModePromise = input.deferStartMode
    ? new Promise<VoiceDictationSessionMode>((resolve) => {
      resolveStartMode = resolve;
    })
    : null;

  return {
    id: input.id,
    serverId: input.serverId,
    baseComposerText: input.baseComposerText,
    abortController: new AbortController(),
    metrics: createVoiceDictationSessionMetrics(input.mode, input.startedAt),
    transcript: createDictationTranscriptCapture(),
    sessionId: null,
    mic: null,
    transportSession: null,
    releaseReloadHold: input.releaseReloadHold,
    detachFinishingInputListener: null,
    transportReady: false,
    connectSettled: false,
    preReadyQueue: [],
    micFlushed: false,
    finishStarted: false,
    resolveStop: null,
    settledStartMode: input.deferStartMode ? null : input.mode,
    startModePromise,
    resolveStartMode,
  };
}

export function settleDictationSessionStartMode(
  session: DictationSessionHandle,
  mode: VoiceDictationSessionMode,
): void {
  if (session.settledStartMode !== null) return;
  session.settledStartMode = mode;
  const resolve = session.resolveStartMode;
  session.resolveStartMode = null;
  resolve?.(mode);
}

/**
 * Wait `postRollMs` before flushing the mic on normal button stop/release so
 * trailing audio in OS/Bluetooth/WebRTC pipelines is captured. Clears and
 * resolves immediately if `session.abortController.signal` aborts.
 */
export function waitForDictationPostRoll(
  session: DictationSessionHandle,
  postRollMs: number,
  isStillBackground: () => boolean,
): Promise<void> {
  if (postRollMs <= 0 || session.metrics.stoppedBy !== "button") {
    return Promise.resolve();
  }
  const signal = session.abortController.signal;
  if (signal.aborted || !isStillBackground()) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, postRollMs);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Listen for user edits during post-stop background refinement so refinement
 * never clobbers user typing and any stale composing underline clears immediately.
 */
export function attachDictationBackgroundInputGuard(
  session: DictationSessionHandle,
  field: HTMLElement | undefined,
  callbacks: {
    shouldIgnore: () => boolean;
    hasValueDiverged: () => boolean;
    onUserEdited: () => void;
  },
): void {
  session.detachFinishingInputListener?.();
  session.detachFinishingInputListener = null;
  if (!field) return;
  const markEdited = () => {
    if (callbacks.shouldIgnore()) return;
    callbacks.onUserEdited();
  };
  const isTextarea = field.tagName === "TEXTAREA";
  const onNonTextareaChange = () => {
    if (callbacks.shouldIgnore()) return;
    if (callbacks.hasValueDiverged()) callbacks.onUserEdited();
  };
  field.addEventListener("input", markEdited);
  if (!isTextarea) {
    field.addEventListener("keyup", onNonTextareaChange);
    field.addEventListener("paste", onNonTextareaChange);
    field.addEventListener("cut", onNonTextareaChange);
    field.addEventListener("drop", onNonTextareaChange);
  }
  session.detachFinishingInputListener = () => {
    field.removeEventListener("input", markEdited);
    if (!isTextarea) {
      field.removeEventListener("keyup", onNonTextareaChange);
      field.removeEventListener("paste", onNonTextareaChange);
      field.removeEventListener("cut", onNonTextareaChange);
      field.removeEventListener("drop", onNonTextareaChange);
    }
  };
}

export function teardownDictationSessionResources(
  session: DictationSessionHandle,
  closeReason = "aborted",
): void {
  session.detachFinishingInputListener?.();
  session.detachFinishingInputListener = null;
  session.abortController.abort();
  session.resolveStartMode = null;
  session.mic?.stopImmediately();
  session.mic = null;
  session.transportSession?.abort(closeReason);
  session.transportSession = null;
  session.preReadyQueue = [];
  session.releaseReloadHold?.();
  session.releaseReloadHold = null;
}
