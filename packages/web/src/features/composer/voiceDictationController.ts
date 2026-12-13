// Raft composer session controller backed by `@holtjs/live/dictation`
// (#raft-feature-flag:#24, #wg-live:#50). Delegates microphone AudioWorklet
// capture, WebCodecs Opus encoding, WS v2/v1 streaming, pre-ready buffering,
// post-roll, memory-only audio retention, and `POST /v1/dictate` HTTP fallback
// to `createDictationClient`, while keeping Raft's composer text span, undo,
// CJK IME safety, weak-network fallback UX (State A / State B), reload-hold
// safety, and zero-text session telemetry in a thin product layer.
import defaultDictationWorkletUrl from "@holtjs/live/dictation-worklet?url";
import {
  DEFAULT_DICTATION_DEAD_MIC_SILENCE_MS,
  DEFAULT_DICTATION_DURATION_WARNING_SECONDS,
} from "@holtjs/live/dictation";
import type {
  DictationDurationWarning, DictationError, DictationErrorContext, DictationFallbackState,
  DictationHttpFallbackResult, DictationSessionSummary, StartDictationMicOptions,
} from "@holtjs/live/dictation";
import { VOICE_DICTATION_CLIENT_POLICY_DEFAULTS } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import { holdReload } from "../../utils/reloadHolds";
import { nextVoiceDictationSessionSeq, reportVoiceDictationSession } from "../../utils/voiceDictationTrace";
import type {
  VoiceDictationFallbackAttempt, VoiceDictationSessionMode,
  VoiceDictationSessionSummary, VoiceDictationStopReason,
} from "../../utils/voiceDictationTrace";
import { resolvePreferredMicForDictationStartSyncOrAsync } from "./voiceDictationMicPreferences";
import {
  recordTranscriptFinal, recordTranscriptRefined, recordTranscriptSnapshot,
  reportVoiceDictationOutcome, VoiceDictationOutcomeTracker,
} from "./voiceDictationOutcome";
import { normalizeDictationRms, smoothDictationAudioLevel } from "./voiceDictationPresentation";
import {
  applyDictationFallbackResult, applyDictationFallbackStateChange, applyFallbackTerminalToMetrics,
  applySessionMetaToHandle, buildRaftDictationClientStartParams, classifyDictationSdkError,
  createRaftDictationSdkClient, mergeSdkSummaryIntoMetrics,
  resolveDictationFailureQuotaState, resolveNextDurationWarning,
  startTrackedDictationMicWithFallback,
} from "./voiceDictationSdkBridge";
import {
  attachDictationBackgroundInputGuard, clearDictationFinishingState,
  computeStateAfterDictationEdit, createDictationSessionHandle, exitDictationFinishingPhase,
  hasFallbackUserDiverged, INITIAL_VOICE_DICTATION_STATE, resetDictationTransientState,
  resolveDictationStartCallerContext, settleDictationSessionStartMode,
  shouldExitFinishingOnNoopSnapshot, teardownDictationSessionResources,
} from "./voiceDictationSessionHandle";
import type {
  DictationSessionHandle, VoiceDictationComposerBridge, VoiceDictationControllerDeps,
  VoiceDictationStartRequest, VoiceDictationState,
} from "./voiceDictationSessionHandle";
import {
  buildVoiceDictationSessionSummary, freezeStopSessionMetrics, recordConnectStageTimings,
  recordFinalSessionMetrics, recordPartialSessionMetrics, recordSnapshotSessionMetrics,
} from "./voiceDictationSessionMetrics";
import {
  isSpeechRmsAboveSubmitFlushThreshold, shouldFlushDictationOnSubmit, VoiceDictationSubmitFlushCoordinator,
} from "./voiceDictationSubmitFlush";
import type { PendingSubmitFlush, VoiceDictationSubmitResult } from "./voiceDictationSubmitFlush";
import { applyDictationEditToField, VoiceDictationTextSession } from "./voiceDictationText";
import { attachDeferredFinalListeners } from "./voiceDictationTextHelpers";
import type { DictationTextEdit } from "./voiceDictationText";
import type { VoiceDictationError, VoiceDictationMicCapture } from "./voiceDictationTransport";

export type { VoiceDictationFeedbackTarget } from "./voiceDictationOutcome";
export type {
  VoiceDictationComposerBridge, VoiceDictationControllerDeps, VoiceDictationPhase,
  VoiceDictationStartRequest, VoiceDictationState,
} from "./voiceDictationSessionHandle";
export { SUBMIT_FLUSH_MAX_WAIT_MS } from "./voiceDictationSubmitFlush";
export type { VoiceDictationSubmitFlushOutcome, VoiceDictationSubmitResult } from "./voiceDictationSubmitFlush";

const WORKLET_CHUNK_MS = 100;
/** Default max PCM chunks buffered while transport connects (100 * 100 ms = 10 s). */
export const MAX_PRE_READY_CHUNKS = Math.ceil(VOICE_DICTATION_CLIENT_POLICY_DEFAULTS.preReadyBufferMs / WORKLET_CHUNK_MS);
/** Default trailing mic capture window on normal button stop/release (300 ms). */
export const STOP_POST_ROLL_MS = VOICE_DICTATION_CLIENT_POLICY_DEFAULTS.stopPostRollMs;
/** Silent wait after stop/release before showing State A slow-transcribing banner (Kirby sign-off). */
export const SLOW_FALLBACK_NOTICE_DELAY_MS = 1_500;
/** Default minimum recording duration (ms) below which a textless tap is silently ignored (#wg-live:#46). */
export const DEFAULT_MIN_RECORDING_MS = 500;

export class VoiceDictationController {
  private readonly deps: VoiceDictationControllerDeps;
  private readonly composer: VoiceDictationComposerBridge;
  private readonly workletUrl: string;
  private readonly slowFallbackDelayMs: number;
  private readonly acquireReloadHold: () => () => void;
  private readonly now: () => number;
  private readonly onSessionComplete: (summary: VoiceDictationSessionSummary) => void;
  private readonly textSession: VoiceDictationTextSession;
  private readonly outcomeTracker: VoiceDictationOutcomeTracker;
  private readonly submitFlush: VoiceDictationSubmitFlushCoordinator;
  private readonly listeners = new Set<() => void>();
  private readonly lastHttpFallbackByServer = new Map<string, boolean>();

  private state: VoiceDictationState = INITIAL_VOICE_DICTATION_STATE;
  private nextSessionId = 0;
  private active: DictationSessionHandle | null = null;
  private background: DictationSessionHandle | null = null;
  private detachDeferredFinalListener: (() => void) | null = null;
  private applyingEdit = false;

  constructor(deps: VoiceDictationControllerDeps) {
    this.deps = deps;
    this.composer = deps.composer;
    this.workletUrl = deps.workletUrl ?? defaultDictationWorkletUrl;
    this.slowFallbackDelayMs = deps.slowFallbackDelayMs ?? SLOW_FALLBACK_NOTICE_DELAY_MS;
    this.acquireReloadHold = deps.acquireReloadHold ?? holdReload;
    this.now = deps.now ?? (() => Date.now());
    this.onSessionComplete = deps.onSessionComplete ?? reportVoiceDictationSession;
    this.textSession = new VoiceDictationTextSession({ maxLength: deps.composer.maxLength });
    this.submitFlush = new VoiceDictationSubmitFlushCoordinator(deps.submitFlushMaxWaitMs);
    this.outcomeTracker = new VoiceDictationOutcomeTracker({
      getFieldElement: () => this.composer.getInput()?.element ?? null,
      getComposerValue: () => this.composer.getValue(),
      isApplyingEdit: () => this.applyingEdit,
      now: this.now,
      onOutcomeReport: deps.onOutcomeReport ?? reportVoiceDictationOutcome,
      onFeedbackTargetReady: (target) => { this.setState({ ...this.state, recentFeedbackTarget: target }); },
    });
  }

  getState(): VoiceDictationState { return this.state; }
  hasPendingWork(): boolean { return this.active !== null || this.background !== null || this.textSession.hasDeferredLateFinal; }
  isSubmitFlushing(): boolean { return this.submitFlush.isActive; }
  shouldFlushBeforeSubmit(): boolean {
    return shouldFlushDictationOnSubmit({
      phase: this.state.phase, micReady: Boolean(this.active?.micReady),
      hasProvisional: this.state.provisionalRange !== null,
      lastSpeechAtMs: this.active?.lastSpeechAtMs ?? null,
      lastTranscriptAtMs: this.active?.lastTranscriptAtMs ?? null, nowMs: this.now(),
    });
  }
  /** Option A submit gate (#wg-live:#71): 0 ms sync WYSIWYG unless active mic has in-flight speech/transcript. */
  flushBeforeSubmit(): VoiceDictationSubmitResult | Promise<VoiceDictationSubmitResult> {
    return this.submitFlush.execute({
      phase: this.state.phase,
      activeSession: this.active,
      shouldFlush: this.shouldFlushBeforeSubmit(),
      disposeSyncActive: () => this.dispose("submit"),
      flushAndDiscardBackground: () => { const f = this.flushDeferredLateFinal(true); this.discardBackgroundFinish("submitted"); return f; },
      startStopFlush: () => { void this.stop("submit"); },
      onTimeout: (session) => this.finishSubmitFlushEarly(session),
    });
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Update and settle the active session's gesture mode (`tap` or `hold`). */
  setSessionMode(mode: VoiceDictationSessionMode): void {
    if (!this.active) return;
    this.active.metrics.mode = mode;
    settleDictationSessionStartMode(this.active, mode);
  }

  /** Begin a new voice dictation session at the composer's current caret/selection. */
  async start(request: VoiceDictationStartRequest): Promise<void> {
    if (this.active) return;
    this.submitFlush.cancel(null);
    if (this.background) this.abortBackground("restarted", false);
    this.discardDeferredFinal();

    const now = this.now();
    const startedAt = request.pressedAt !== undefined ? Math.min(now, request.pressedAt) : now;
    this.outcomeTracker.onStartNewSession(now);

    const value = this.composer.getValue();
    const { start, end } = this.composer.getSelection();
    const callerContext = resolveDictationStartCallerContext(request, value, start, end);
    const session = createDictationSessionHandle({
      id: ++this.nextSessionId, sessionSeq: nextVoiceDictationSessionSeq(), serverId: request.serverId,
      baseComposerText: value, mode: request.mode ?? "tap", deferStartMode: Boolean(request.deferStartMode),
      startedAt, controllerStartedAt: now, enginePreloaded: request.enginePreloaded ?? true, releaseReloadHold: this.acquireReloadHold(),
    });
    this.active = session;
    this.textSession.begin(value, start, end);
    this.setState(resetDictationTransientState(this.state, { phase: "starting", infoNotice: null, recentFeedbackTarget: null }));

    const micTargetOrPromise = this.deps.resolvePreferredMic ? this.deps.resolvePreferredMic() : resolvePreferredMicForDictationStartSyncOrAsync();
    const micTarget = "then" in micTargetOrPromise ? await micTargetOrPromise : micTargetOrPromise;
    if (this.active !== session) return;
    if (micTarget.kind === "fallback_to_default") session.micFallbackUsed = true;

    const client = createRaftDictationSdkClient({
      deps: this.deps, workletUrl: this.workletUrl,
      httpFallback: this.deps.httpFallback ?? this.lastHttpFallbackByServer.get(request.serverId) ?? false,
      deadMicSilenceMs: this.deps.deadMicSilenceMs ?? DEFAULT_DICTATION_DEAD_MIC_SILENCE_MS,
      minRecordingMs: this.deps.minRecordingMs ?? DEFAULT_MIN_RECORDING_MS,
      durationWarningThresholdSeconds: this.deps.durationWarningThresholdSeconds ?? DEFAULT_DICTATION_DURATION_WARNING_SECONDS,
      request, callerContext, now: this.now,
      startMic: (micOptions) => this.runTrackedMicStart(session, micOptions),
      callbacks: this.createSdkCallbacks(session),
      isSessionActive: () => this.active === session,
      onActiveServerFinished: () => this.completeActiveSession(session, "server"),
    });

    session.client = client;
    await client.start(buildRaftDictationClientStartParams({ session, request, callerContext, micTarget }));
  }

  /** Non-blocking stop: enters `"finishing"` while awaiting background refinement/fallback. */
  stop(stoppedBy: VoiceDictationStopReason = "button"): Promise<void> {
    const session = this.active;
    if (!session) return Promise.resolve();

    this.active = null;
    this.freezeStopMetrics(session, stoppedBy);
    settleDictationSessionStartMode(session, session.metrics.mode);

    if (!session.micReady) {
      this.setState(resetDictationTransientState(this.state));
      teardownDictationSessionResources(session);
      this.finishTextSession(true, true);
      this.emitSessionSummary(session, stoppedBy, null, null);
      return Promise.resolve();
    }

    this.background = session;
    const stopValue = this.composer.getValue();
    const stopSel = this.composer.getSelection();
    session.fallbackExpectedValue = stopValue;
    session.fallbackSpan = this.textSession.getDictatedSpan(stopValue, stopSel.start, stopSel.end);
    this.attachBackgroundInputGuard(session);
    this.setState(resetDictationTransientState(this.state, {
      phase: this.state.fallbackNotice === null ? "finishing" : "idle",
      provisionalRange: this.textSession.provisionalRange,
      fallbackNotice: this.state.fallbackNotice,
      isSubmitFlushing: this.submitFlush.isForSession(session),
    }));

    return new Promise<void>((resolve) => {
      session.resolveStop = resolve;
      const client = session.client;
      if (!client) { this.completeBackground(session); return; }
      void client.stop({ skipPostRoll: stoppedBy !== "button" }).then(() => {
        if (this.background === session && !this.hasRetainedOrUploadingFallback(session)) {
          this.completeBackground(session);
        } else if (this.background === session && session.fallbackHasFailedOnce) {
          this.resolvePendingStop(session);
        }
      }, () => {
        if (this.background === session) this.completeBackground(session);
      });
    });
  }

  /** Manually retry or auto-retry (`"network_back"`) retained weak-network fallback audio. */
  async retryFallback(
    attempt: Exclude<VoiceDictationFallbackAttempt, "auto"> = "manual",
  ): Promise<DictationHttpFallbackResult | null> {
    const session = this.background;
    if (!session?.client) return null;
    if (hasFallbackUserDiverged(session, this.composer.getValue())) {
      this.discardBackgroundFallback(session, "discarded_user_edited");
      return null;
    }
    session.metrics.fallbackAttempt = attempt;
    return session.client.retryFallback(attempt);
  }

  /** Discard retained or uploading weak-network fallback audio immediately. */
  discardFallback(reason: "manual" | "discarded_user_edited" = "manual"): void {
    const session = this.background;
    if (!session) {
      if (this.state.fallbackNotice !== null) this.setState({ ...this.state, fallbackNotice: null });
      return;
    }
    this.discardBackgroundFallback(session, reason);
  }

  /** Flush a late final deferred behind an overlapping selection (`force` for blur / pre-send). */
  flushDeferredLateFinal(force = false): boolean {
    if (!this.textSession.hasDeferredLateFinal) return false;
    const currentValue = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.flushDeferredLateFinal(currentValue, sel.start, sel.end, force);
    if (!this.textSession.hasDeferredLateFinal) this.detachDeferredFinalWatcher();
    if (!edit) return false;
    this.applyEdit(edit, this.active === null);
    if (this.background) this.syncFallbackSpanAfterWsEdit(this.background);
    return true;
  }

  /** Abort any in-flight background refinement or HTTP fallback (e.g. on composer submit). */
  discardBackgroundFinish(closeReason = "submitted"): void {
    this.submitFlush.cancel(null);
    if (this.background) this.abortBackground(closeReason, closeReason === "submitted");
    this.discardDeferredFinal();
    this.textSession.clearUndoHistory();
    if (this.active === null) {
      if (this.state.isSubmitFlushing) this.setState({ ...this.state, phase: exitDictationFinishingPhase(this.state.phase), provisionalRange: null, isSubmitFlushing: false });
      else this.clearFinishingAndProvisional();
    }
  }

  /** Report that the user submitted the composer draft so implicit edit metrics are recorded (#wg-call:#6). */
  reportComposerSubmitted(sentText: string): void { this.outcomeTracker.reportSubmitted(sentText); }

  /** Clear the internal-only post-dictation feedback affordance. */
  dismissFeedbackTarget(): void {
    if (this.state.recentFeedbackTarget) this.setState({ ...this.state, recentFeedbackTarget: null });
  }

  /** Cancel immediately: stop mic, abort transport, discard uncommitted partial span & retained fallback. */
  cancel(): void {
    if (this.submitFlush.isActive) { this.cancelSubmitFlushAndAbort(); return; }
    const session = this.active;
    if (!session) return;
    this.active = null;
    this.freezeStopMetrics(session, "esc");
    teardownDictationSessionResources(session);
    this.discardDeferredFinal();
    this.finishTextSession(false);
    this.setState(resetDictationTransientState(this.state, { infoNotice: null }));
    this.emitSessionSummary(session, "esc", null, null);
    this.capturePendingOutcome(session, false);
  }

  /** Clear transient error state back to idle. */
  clearError(): void {
    if (this.state.phase === "error") this.setState({ ...this.state, phase: "idle", error: null });
  }

  /** Dismiss any non-blocking informational notice (e.g. preferred mic fallback). */
  clearInfoNotice(): void {
    if (this.state.infoNotice !== null) this.setState({ ...this.state, infoNotice: null });
  }

  onCompositionStart(): void {
    this.textSession.onCompositionStart();
    if (this.background !== null) {
      this.background.userEditedAfterStop = true;
      if (this.submitFlush.isForSession(this.background)) { this.cancelSubmitFlushAndAbort(); return; }
      this.clearFinishingAndProvisional();
      if (this.hasRetainedOrUploadingFallback(this.background)) this.discardBackgroundFallback(this.background, "discarded_user_edited");
    }
  }

  onCompositionEnd(): void {
    const currentValue = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.onCompositionEnd(currentValue, sel.start, sel.end);
    this.syncDeferredFinalWatcher();
    if (edit) this.applyEdit(edit, this.active !== null || this.background !== null);
  }

  /** Revert the most recent dictation session if the composer still matches it. */
  undo(): boolean {
    const edit = this.textSession.undo(this.composer.getValue());
    if (!edit) return false;
    if (this.background && this.submitFlush.isForSession(this.background)) {
      this.background.userEditedAfterStop = true;
      this.detachDeferredFinalWatcher();
      this.applyEdit(edit, false);
      this.cancelSubmitFlushAndAbort();
      return true;
    }
    if (this.background && this.hasRetainedOrUploadingFallback(this.background)) {
      this.background.userEditedAfterStop = true;
      this.discardBackgroundFallback(this.background, "discarded_user_edited");
    }
    this.detachDeferredFinalWatcher();
    this.applyEdit(edit, this.active !== null || this.background !== null || this.state.provisionalRange !== null || this.state.phase === "finishing");
    return true;
  }

  /** Clean teardown on composer unmount, submit, or channel switch (preserves committed text). */
  dispose(reason: VoiceDictationStopReason = "reset"): void {
    this.submitFlush.cancel(null);
    const closeReason = reason === "submit" ? "submitted" : "reset";
    if (this.active) {
      const session = this.active;
      this.active = null;
      this.freezeStopMetrics(session, reason);
      teardownDictationSessionResources(session);
      this.finishTextSession(true, false);
      this.emitSessionSummary(session, reason, null, null);
      this.capturePendingOutcome(session, reason === "submit");
    }
    if (this.background) this.abortBackground(closeReason, reason === "submit");
    if (reason !== "submit") {
      this.outcomeTracker.flushAbandoned(false, false);
      this.outcomeTracker.reset();
    }
    this.discardDeferredFinal();
    this.textSession.clearUndoHistory();
    this.setState({
      ...INITIAL_VOICE_DICTATION_STATE,
      ...(reason === "submit"
        ? { quota: this.state.quota, quotaWarning: this.state.quotaWarning, recentFeedbackTarget: this.state.recentFeedbackTarget }
        : {}),
    });
  }

  private createSdkCallbacks(session: DictationSessionHandle) {
    return {
      onRecordingStart: () => {
        if (this.active !== session) return;
        session.micReady = true;
        session.metrics.micReadyAt = this.now();
        this.setState({ ...this.state, phase: "listening", ...(session.micFallbackUsed ? { infoNotice: { kind: "mic_fallback_to_default" as const } } : {}) });
      },
      onAudioLevel: (_level: number, rms: number) => {
        if (this.active !== session) return;
        if (isSpeechRmsAboveSubmitFlushThreshold(rms)) session.lastSpeechAtMs = this.now();
        const smoothed = smoothDictationAudioLevel(this.state.audioLevel, normalizeDictationRms(rms), WORKLET_CHUNK_MS);
        if (smoothed !== this.state.audioLevel) this.setState({ ...this.state, audioLevel: smoothed });
      },
      onClientPolicy: (policy: { preReadyBufferMs: number; httpFallback: boolean; quotaWarning: VoiceDictationState["quotaWarning"] }) => {
        if (!this.isLiveSession(session)) return;
        session.preReadyMaxChunks = Math.max(1, Math.ceil(policy.preReadyBufferMs / WORKLET_CHUNK_MS));
        this.lastHttpFallbackByServer.set(session.serverId, policy.httpFallback);
        if (this.state.quotaWarning !== policy.quotaWarning) this.setState({ ...this.state, quotaWarning: policy.quotaWarning });
      },
      onQuota: (quota: NonNullable<VoiceDictationState["quota"]>) => {
        if (this.isLiveSession(session)) this.setState({ ...this.state, quota });
      },
      onDurationWarning: (warning: DictationDurationWarning | null) => {
        const next = resolveNextDurationWarning(this.state.durationWarning, warning, this.active === session, this.isLiveSession(session));
        if (next !== undefined) this.setState({ ...this.state, durationWarning: next });
      },
      onSessionMeta: (meta: Parameters<typeof applySessionMetaToHandle>[1]) => {
        if (this.isLiveSession(session)) applySessionMetaToHandle(session, meta);
      },
      onConnectTimings: (timings: { permitMs?: number | null; wsOpenMs?: number | null; readyWaitMs?: number | null }) => {
        if (this.isLiveSession(session)) recordConnectStageTimings(session.metrics, timings);
      },
      onWireAudioSent: (bytes: number) => {
        if (this.isLiveSession(session) && bytes > 0) session.metrics.wireAudioBytes += bytes;
      },
      onReady: () => {
        if (!this.isLiveSession(session)) return;
        session.transportReady = true;
        session.metrics.connectedAt = this.now();
        session.metrics.preReadyChunksSent = Math.min(session.metrics.preReadyChunksQueued, session.preReadyMaxChunks);
      },
      onPartial: (text: string) => this.handleTranscriptPartial(session, text),
      onFinal: (text: string, id?: number) => this.handleTranscriptFinal(session, text, id),
      onRefined: (event: { scope: "utterance"; id: number; text: string; raw: string } | { scope: "session"; text: string; raw: string }) => this.handleTranscriptRefined(session, event),
      onSnapshot: (snapshot: { text: string; stableLen: number; refined?: boolean }) => this.handleTranscriptSnapshot(session, snapshot),
      onFallbackStateChange: (fbState: DictationFallbackState) => this.handleFallbackStateChange(session, fbState),
      onFallbackResult: (result: DictationHttpFallbackResult) => this.handleFallbackResult(session, result),
      onFallbackExpired: (info: { bufferedMs: number; metrics: { fallbackReason: VoiceDictationSessionSummary["fallbackReason"]; fallbackAttempt: VoiceDictationSessionSummary["fallbackAttempt"] } }) => this.handleFallbackTerminal(session, "expired", info),
      onFallbackDiscarded: (info: { bufferedMs: number; metrics: { fallbackReason: VoiceDictationSessionSummary["fallbackReason"]; fallbackAttempt: VoiceDictationSessionSummary["fallbackAttempt"] } }) => this.handleFallbackTerminal(session, "discarded_user_edited", info),
      onFinished: (summary: DictationSessionSummary) => this.handleSdkFinished(session, summary),
      onError: (error: DictationError, context?: DictationErrorContext) => this.handleSdkError(session, error, context),
    };
  }

  private isLiveSession(session: DictationSessionHandle): boolean { return this.active === session || this.background === session; }

  private hasRetainedOrUploadingFallback(session: DictationSessionHandle): boolean {
    if (this.state.fallbackNotice !== null) return true;
    const fb = session.client?.getFallbackState();
    return Boolean(fb && (fb.available || fb.attemptInFlight));
  }

  private runTrackedMicStart(session: DictationSessionHandle, options: StartDictationMicOptions): Promise<VoiceDictationMicCapture> {
    return startTrackedDictationMicWithFallback({
      session, options, customStartMic: this.deps.startMic,
      isActiveSession: () => this.active === session, isLiveSession: () => this.isLiveSession(session),
    });
  }

  private handleTranscriptPartial(session: DictationSessionHandle, text: string): void {
    if (!this.isLiveSession(session)) return;
    const now = this.now();
    recordPartialSessionMetrics(session.metrics, text, now, this.active === session);
    const before = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.onPartial(text, before, sel.start, sel.end);
    if (edit) {
      if (this.active === session && edit.nextValue !== before) session.lastTranscriptAtMs = now;
      this.applyEdit(edit, true); this.syncFallbackSpanAfterWsEdit(session);
    }
  }

  private handleTranscriptFinal(session: DictationSessionHandle, text: string, id?: number): void {
    if (!this.isLiveSession(session)) return;
    const now = this.now();
    recordTranscriptFinal(session.transcript, text);
    recordFinalSessionMetrics(session.metrics, text, now, this.active === session);
    const before = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.onFinal(text, before, sel.start, sel.end, id);
    this.syncDeferredFinalWatcher();
    if (edit) {
      if (this.active === session && edit.nextValue !== before) session.lastTranscriptAtMs = now;
      this.applyEdit(edit, true); this.syncFallbackSpanAfterWsEdit(session);
    }
  }

  private handleTranscriptRefined(session: DictationSessionHandle, event: { scope: "utterance"; id: number; text: string; raw: string } | { scope: "session"; text: string; raw: string }): void {
    if (!this.isLiveSession(session)) return;
    recordTranscriptRefined(session.transcript, event.scope, event.text);
    const sel = this.composer.getSelection();
    const edit = this.textSession.onRefined(event, this.composer.getValue(), sel.start, sel.end);
    if (edit) { this.applyEdit(edit, true); this.syncFallbackSpanAfterWsEdit(session); }
    else if (event.scope === "session" && this.textSession.provisionalRange === null) this.clearFinishingAndProvisional();
  }

  private handleTranscriptSnapshot(session: DictationSessionHandle, snapshot: { text: string; stableLen: number; refined?: boolean }): void {
    if (!this.isLiveSession(session)) return;
    const now = this.now();
    recordTranscriptSnapshot(session.transcript, snapshot.text, Boolean(snapshot.refined));
    recordSnapshotSessionMetrics(session.metrics, snapshot.text, snapshot.stableLen, Boolean(snapshot.refined), now, this.active === session);
    const before = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.onSnapshot(snapshot, before, sel.start, sel.end);
    this.syncDeferredFinalWatcher();
    if (edit) {
      if (this.active === session && !snapshot.refined && edit.nextValue !== before) session.lastTranscriptAtMs = now;
      this.applyEdit(edit, true); this.syncFallbackSpanAfterWsEdit(session);
    } else if (this.textSession.provisionalRange === null && shouldExitFinishingOnNoopSnapshot(this.state, snapshot)) {
      this.clearFinishingAndProvisional();
    }
  }

  private syncFallbackSpanAfterWsEdit(session: DictationSessionHandle): void {
    if (this.background !== session || session.userEditedAfterStop) return;
    const nextValue = this.composer.getValue();
    session.fallbackExpectedValue = nextValue;
    session.fallbackSpan = this.textSession.getDictatedSpan(nextValue);
  }

  private handleFallbackStateChange(session: DictationSessionHandle, fbState: DictationFallbackState): void {
    if (this.background !== session) return;
    if (this.submitFlush.isForSession(session) && (fbState.available || fbState.attemptInFlight)) {
      this.finishSubmitFlushEarly(session);
      return;
    }
    applyDictationFallbackStateChange({
      session, fbState, slowFallbackDelayMs: this.slowFallbackDelayMs, nowMs: this.now(),
      isCurrentBackground: () => this.background === session,
      getComposerValue: () => this.composer.getValue(),
      getState: () => this.state, setState: (next) => this.setState(next),
      discardUserEdited: () => this.discardBackgroundFallback(session, "discarded_user_edited"),
      resolveStop: () => this.resolvePendingStop(session),
    });
  }

  private handleFallbackResult(session: DictationSessionHandle, result: DictationHttpFallbackResult): void {
    if (this.background !== session) return;
    applyDictationFallbackResult({
      session, result, nowMs: this.now(), textSession: this.textSession,
      getComposerValue: () => this.composer.getValue(),
      getSelection: () => this.composer.getSelection(),
      applyEdit: (edit) => this.applyEdit(edit, false),
      getState: () => this.state, setState: (next) => this.setState(next),
    });
  }

  private handleFallbackTerminal(
    session: DictationSessionHandle,
    result: "expired" | "discarded_user_edited",
    info: { bufferedMs: number; metrics: { fallbackReason: VoiceDictationSessionSummary["fallbackReason"]; fallbackAttempt: VoiceDictationSessionSummary["fallbackAttempt"] } },
  ): void {
    if (this.background !== session) return;
    const pendingFlush = this.submitFlush.take(session);
    this.background = null;
    teardownDictationSessionResources(session);
    this.finishTextSession(true, false);
    applyFallbackTerminalToMetrics(session, result, info);
    if (this.active === null) this.setState({ ...this.state, phase: exitDictationFinishingPhase(this.state.phase), provisionalRange: null, fallbackNotice: null, isSubmitFlushing: false, ...(result === "expired" ? { error: null } : {}) });
    this.emitSessionSummary(session, session.metrics.stoppedBy ?? "button", null, null);
    this.resolvePendingStop(session);
    if (pendingFlush) this.resolveSettledSubmitFlush(pendingFlush);
  }

  private handleSdkFinished(session: DictationSessionHandle, summary: DictationSessionSummary): void {
    mergeSdkSummaryIntoMetrics(session, summary);
    if (this.active === session) this.completeActiveSession(session, "server");
    else if (this.background === session) {
      if (summary.ignoredShortTap) this.settleBackground(session, { applyFinishEdit: false, sentBeforeRefineDone: false, skipOutcomeCapture: true });
      else this.completeBackground(session);
    }
  }

  private handleSdkError(session: DictationSessionHandle, error: DictationError, context?: DictationErrorContext): void {
    if (error.code === "http_fallback_disabled") this.lastHttpFallbackByServer.set(session.serverId, false);
    const scope = this.active === session ? "active" : this.background === session ? "background" : null;
    if (!scope) return;
    if (scope === "background" && this.submitFlush.isForSession(session)) {
      this.finishSubmitFlushEarly(session);
      return;
    }
    const resolution = classifyDictationSdkError({ session, scope, error, context });
    if (resolution.kind === "fail_active") this.failSession(session, resolution.error, "active");
    else if (resolution.kind === "complete_background") this.completeBackground(session);
    else if (resolution.kind === "fail_background") {
      if (resolution.discardFallback) session.client?.discardFallback("manual");
      this.failSession(session, resolution.error, "background");
    }
  }

  private discardBackgroundFallback(session: DictationSessionHandle, reason: "manual" | "discarded_user_edited"): void {
    if (this.background !== session) return;
    this.submitFlush.cancel(null);
    if (reason === "discarded_user_edited") {
      session.client?.discardFallback("discarded_user_edited");
      if (this.background !== session) return;
    } else {
      session.client?.discardFallback("manual");
      if (session.metrics.transport === "http_fallback" && session.metrics.fallbackResult === null) {
        session.metrics.fallbackResult = "failed";
      }
    }
    this.background = null;
    teardownDictationSessionResources(session);
    this.finishTextSession(true, false);
    if (this.active === null) this.setState({ ...this.state, phase: exitDictationFinishingPhase(this.state.phase), provisionalRange: null, fallbackNotice: null, isSubmitFlushing: false });
    this.emitSessionSummary(session, session.metrics.stoppedBy ?? "button", null, null);
    this.resolvePendingStop(session);
  }

  private completeActiveSession(session: DictationSessionHandle, stoppedBy: VoiceDictationStopReason): void {
    if (this.active !== session) return;
    this.active = null;
    this.freezeStopMetrics(session, stoppedBy);
    teardownDictationSessionResources(session);
    this.finishTextSession(true);
    this.setState(resetDictationTransientState(this.state));
    this.emitSessionSummary(session, stoppedBy, 0, null);
    this.capturePendingOutcome(session, false);
  }

  private completeBackground(session: DictationSessionHandle): void {
    if (this.background !== session) return;
    this.settleBackground(session, { applyFinishEdit: true, sentBeforeRefineDone: false });
  }

  private abortBackground(closeReason = "submitted", sentBeforeRefineDone = false): void {
    const session = this.background;
    if (!session) return;
    const suppressStateEmit = closeReason === "restarted";
    if (suppressStateEmit) this.background = null;
    if (this.hasRetainedOrUploadingFallback(session)) {
      session.client?.discardFallback("manual");
      if (session.metrics.transport === "http_fallback" && session.metrics.fallbackResult === null) {
        session.metrics.fallbackResult = "failed";
      }
    }
    this.settleBackground(session, { applyFinishEdit: false, sentBeforeRefineDone, clearFallbackNotice: !suppressStateEmit, suppressStateEmit });
  }

  private settleBackground(
    session: DictationSessionHandle,
    opts: { applyFinishEdit: boolean; sentBeforeRefineDone: boolean; clearFallbackNotice?: boolean; skipOutcomeCapture?: boolean; suppressStateEmit?: boolean },
  ): void {
    const pendingFlush = this.submitFlush.take(session);
    const pendingFlushDiverged = pendingFlush ? hasFallbackUserDiverged(session, this.composer.getValue()) : false;
    const preFlushedDeferred = pendingFlush && !pendingFlushDiverged ? this.flushDeferredLateFinal(true) : false;
    this.background = null;
    teardownDictationSessionResources(session);
    this.finishTextSession(true, opts.applyFinishEdit);
    const nextPhase = exitDictationFinishingPhase(this.state.phase);
    if (!opts.suppressStateEmit && this.active === null && (opts.clearFallbackNotice || nextPhase !== this.state.phase || this.state.provisionalRange !== null || this.state.fallbackNotice !== null || this.state.durationWarning !== null || this.state.isSubmitFlushing)) {
      this.setState({ ...this.state, phase: nextPhase, provisionalRange: null, fallbackNotice: null, durationWarning: null, isSubmitFlushing: false });
    }
    const finishingMs = session.metrics.stopRequestedAt !== null ? Math.max(0, this.now() - session.metrics.stopRequestedAt) : null;
    this.emitSessionSummary(session, session.metrics.stoppedBy ?? "button", finishingMs, null);
    if (opts.skipOutcomeCapture) this.outcomeTracker.clearReRecordPriority();
    else this.capturePendingOutcome(session, opts.sentBeforeRefineDone);
    this.resolvePendingStop(session);
    if (pendingFlush) this.resolveSettledSubmitFlush(pendingFlush, pendingFlushDiverged, preFlushedDeferred);
  }

  private cancelSubmitFlushAndAbort(): void {
    this.submitFlush.cancel((session) => {
      if (this.background === session) this.abortBackground("cancelled", false);
      else if (this.state.isSubmitFlushing) this.setState({ ...this.state, phase: exitDictationFinishingPhase(this.state.phase), isSubmitFlushing: false });
    });
  }

  private finishSubmitFlushEarly(session: DictationSessionHandle): void {
    this.submitFlush.finishEarly(session, {
      hasDiverged: (s) => hasFallbackUserDiverged(s, this.composer.getValue()),
      abortCancelled: (s) => { if (this.background === s) this.abortBackground("cancelled", false); },
      flushDeferred: () => this.flushDeferredLateFinal(true),
      discardSubmitted: () => this.discardBackgroundFinish("submitted"),
    });
  }

  private resolveSettledSubmitFlush(pending: PendingSubmitFlush, preCheckedDiverged?: boolean, preFlushedDeferred?: boolean): void {
    this.submitFlush.resolveSettled(pending, {
      hasDiverged: (s) => hasFallbackUserDiverged(s, this.composer.getValue()),
      flushDeferred: () => this.flushDeferredLateFinal(true),
      clearUndo: () => this.textSession.clearUndoHistory(),
      ...(preCheckedDiverged !== undefined ? { preCheckedDiverged } : {}),
      ...(preFlushedDeferred !== undefined ? { preFlushedDeferred } : {}),
    });
  }

  private resolvePendingStop(session: DictationSessionHandle): void {
    const resolveStop = session.resolveStop;
    session.resolveStop = null;
    resolveStop?.();
  }

  private failSession(session: DictationSessionHandle, error: VoiceDictationError, scope: "active" | "background"): void {
    if (scope === "active") {
      if (this.active !== session) return;
      this.active = null;
      this.freezeStopMetrics(session, "error");
    } else {
      if (this.background !== session) return;
      this.background = null;
    }
    teardownDictationSessionResources(session);
    this.finishTextSession(true, false);
    const { enriched, nextQuota, nextQuotaWarning } = resolveDictationFailureQuotaState(this.state, error);
    if (scope === "active" || this.active === null) {
      this.setState(resetDictationTransientState(this.state, {
        phase: "error", infoNotice: null, quota: nextQuota, quotaWarning: nextQuotaWarning, error: enriched,
      }));
    }
    this.emitSessionSummary(session, "error", null, enriched.code);
    if (scope === "background") this.resolvePendingStop(session);
  }

  private finishTextSession(keepProvisional: boolean, applyResult = true): void {
    const sel = this.composer.getSelection();
    const edit = this.textSession.finish(this.composer.getValue(), sel.start, sel.end, { keepProvisional });
    if (applyResult && edit) this.applyEdit(edit, false);
  }

  private freezeStopMetrics(session: DictationSessionHandle, stoppedBy: VoiceDictationStopReason): void {
    freezeStopSessionMetrics(session.metrics, stoppedBy, this.now());
  }

  private emitSessionSummary(session: DictationSessionHandle, stoppedBy: VoiceDictationStopReason, finishingMs: number | null, errorCode: VoiceDictationError["code"] | null): void {
    const summary = buildVoiceDictationSessionSummary(session.metrics, stoppedBy, finishingMs, errorCode, this.now());
    if (summary) this.onSessionComplete(summary);
  }

  private applyEdit(edit: DictationTextEdit, updateProvisionalState: boolean): void {
    this.applyingEdit = true;
    try {
      const input = this.composer.getInput();
      if (input) applyDictationEditToField(input, edit, this.composer);
      else this.composer.syncComposerValue(edit.nextValue, edit.selectionEnd);
    } finally { this.applyingEdit = false; }
    if (updateProvisionalState) {
      const next = computeStateAfterDictationEdit(this.state, edit.provisionalRange, edit.kind);
      if (next) this.setState(next);
    }
  }

  private clearFinishingAndProvisional(): void {
    const next = clearDictationFinishingState(this.state);
    if (next) this.setState(next);
  }

  private attachBackgroundInputGuard(session: DictationSessionHandle): void {
    this.textSession.enterFinishing(this.composer.getValue());
    attachDictationBackgroundInputGuard(session, this.composer.getInput(), {
      shouldIgnore: () => this.applyingEdit || this.background !== session,
      hasValueDiverged: () => {
        const expected = this.hasRetainedOrUploadingFallback(session) ? session.fallbackExpectedValue : (this.textSession.lastAppliedText ?? session.fallbackExpectedValue);
        return expected !== null && this.composer.getValue() !== expected;
      },
      onUserEdited: () => {
        session.userEditedAfterStop = true;
        this.textSession.markUserEditedDuringFinishing();
        if (this.submitFlush.isForSession(session)) { this.cancelSubmitFlushAndAbort(); return; }
        this.clearFinishingAndProvisional();
        if (this.hasRetainedOrUploadingFallback(session)) this.discardBackgroundFallback(session, "discarded_user_edited");
      },
    });
  }

  private syncDeferredFinalWatcher(): void {
    if (!this.textSession.hasDeferredLateFinal) { this.detachDeferredFinalWatcher(); return; }
    if (this.detachDeferredFinalListener) return;
    const input = this.composer.getInput();
    if (!input) return;
    this.detachDeferredFinalListener = attachDeferredFinalListeners(input, {
      onSelectionOrInput: () => { if (!this.applyingEdit) this.flushDeferredLateFinal(false); },
      onBlur: () => { if (!this.applyingEdit) this.flushDeferredLateFinal(true); },
    });
  }

  private detachDeferredFinalWatcher(): void { this.detachDeferredFinalListener?.(); this.detachDeferredFinalListener = null; }
  private discardDeferredFinal(): void { this.textSession.clearDeferredLateFinal(); this.detachDeferredFinalWatcher(); }

  private capturePendingOutcome(session: DictationSessionHandle, sentBeforeRefineDone: boolean): void {
    this.outcomeTracker.capture({
      serverId: session.serverId, sessionId: session.sessionId, transcript: session.transcript,
      startedAt: session.metrics.startedAt, connectedAt: session.metrics.connectedAt,
      firstPartialAt: session.metrics.firstPartialAt, sentBeforeRefineDone, usedFallback: session.metrics.usedFallback,
    });
  }

  private setState(next: VoiceDictationState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}
