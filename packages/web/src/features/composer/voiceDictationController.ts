// Transport-agnostic session controller for composer voice dictation
// (#raft-feature-flag:#24). Coordinates instant-listening mic capture,
// background permit/WS connect with fail-closed 10 s pre-ready buffering,
// non-blocking stop with silent background refinement, reload-hold safety,
// streaming composer text insertion, and zero-text session timing telemetry.
import { holdReload } from "../../utils/reloadHolds";
import { reportVoiceDictationSession } from "../../utils/voiceDictationTrace";
import type {
  VoiceDictationSessionMode,
  VoiceDictationSessionSummary,
  VoiceDictationStopReason,
} from "../../utils/voiceDictationTrace";
import {
  recordTranscriptFinal,
  recordTranscriptRefined,
  recordTranscriptSnapshot,
  reportVoiceDictationOutcome,
  VoiceDictationOutcomeTracker,
} from "./voiceDictationOutcome";
import {
  startVoiceDictationMicCapture,
  VoiceDictationMicError,
} from "./voiceDictationMic";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationMicCapture,
} from "./voiceDictationMic";
import { isVoiceDictationError } from "./voiceDictationDirectPermit";
import { VOICE_DICTATION_SAMPLE_RATE } from "./voiceDictationPcmMath";
import {
  normalizeDictationRms,
  smoothDictationAudioLevel,
} from "./voiceDictationPresentation";
import {
  attachDictationBackgroundInputGuard,
  createDictationSessionHandle,
  INITIAL_VOICE_DICTATION_STATE,
  resolveDictationStartCallerContext,
  settleDictationSessionStartMode,
  teardownDictationSessionResources,
  waitForDictationPostRoll,
} from "./voiceDictationSessionHandle";
import type {
  DictationSessionHandle,
  VoiceDictationComposerBridge,
  VoiceDictationControllerDeps,
  VoiceDictationStartRequest,
  VoiceDictationState,
} from "./voiceDictationSessionHandle";
import {
  buildVoiceDictationSessionSummary,
  freezeStopSessionMetrics,
  recordFinalSessionMetrics,
  recordPartialSessionMetrics,
  recordSnapshotSessionMetrics,
} from "./voiceDictationSessionMetrics";
import {
  applyDictationEditToField,
  VoiceDictationTextSession,
} from "./voiceDictationText";
import { attachDeferredFinalListeners } from "./voiceDictationTextHelpers";
import type { DictationTextEdit } from "./voiceDictationText";
import type {
  VoiceDictationError,
  VoiceDictationTransport,
} from "./voiceDictationTransport";

export type { VoiceDictationFeedbackTarget } from "./voiceDictationOutcome";
export type {
  VoiceDictationComposerBridge,
  VoiceDictationControllerDeps,
  VoiceDictationPhase,
  VoiceDictationStartRequest,
  VoiceDictationState,
} from "./voiceDictationSessionHandle";

/** Max PCM chunks buffered while transport connects (100 * 100 ms = 10 s). */
export const MAX_PRE_READY_CHUNKS = 100;
/** Max time composer submit waits for trailing words when Send is pressed while the mic is still active (1 s). */
export const SUBMIT_FINAL_WAIT_MS = 1_000;
/** Trailing mic capture window on normal button stop/release before flushing and sending `stop` (300 ms). */
export const STOP_POST_ROLL_MS = 300;
const WORKLET_CHUNK_MS = 100;

export class VoiceDictationController {
  private readonly transport: VoiceDictationTransport;
  private readonly composer: VoiceDictationComposerBridge;
  private readonly startMic: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  private readonly acquireReloadHold: () => () => void;
  private readonly now: () => number;
  private readonly onSessionComplete: (summary: VoiceDictationSessionSummary) => void;
  private readonly submitFinalWaitMs: number;
  private readonly stopPostRollMs: number;
  private readonly textSession: VoiceDictationTextSession;
  private readonly outcomeTracker: VoiceDictationOutcomeTracker;
  private readonly listeners = new Set<() => void>();

  private state: VoiceDictationState = INITIAL_VOICE_DICTATION_STATE;
  private nextSessionId = 0;
  private active: DictationSessionHandle | null = null;
  private background: DictationSessionHandle | null = null;
  private detachDeferredFinalListener: (() => void) | null = null;
  private pendingSubmitWait: { timer: ReturnType<typeof setTimeout>; resolve: (proceed: boolean) => void } | null = null;
  private applyingEdit = false;

  constructor(deps: VoiceDictationControllerDeps) {
    this.transport = deps.transport;
    this.composer = deps.composer;
    this.startMic = deps.startMic ?? startVoiceDictationMicCapture;
    this.acquireReloadHold = deps.acquireReloadHold ?? holdReload;
    this.now = deps.now ?? (() => Date.now());
    this.onSessionComplete = deps.onSessionComplete ?? reportVoiceDictationSession;
    this.submitFinalWaitMs = deps.submitFinalWaitMs ?? SUBMIT_FINAL_WAIT_MS;
    this.stopPostRollMs = deps.stopPostRollMs ?? STOP_POST_ROLL_MS;
    this.textSession = new VoiceDictationTextSession({ maxLength: deps.composer.maxLength });
    this.outcomeTracker = new VoiceDictationOutcomeTracker({
      getFieldElement: () => this.composer.getInput()?.element ?? null,
      getComposerValue: () => this.composer.getValue(),
      isApplyingEdit: () => this.applyingEdit,
      now: this.now,
      onOutcomeReport: deps.onOutcomeReport ?? reportVoiceDictationOutcome,
    });
  }

  getState(): VoiceDictationState { return this.state; }

  /** True while recording, finishing in background, or holding a deferred late final. */
  hasPendingWork(): boolean { return this.active !== null || this.background !== null || this.textSession.hasDeferredLateFinal; }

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

    // Starting a fresh dictation immediately discards any pending background refine, deferred final, or submit wait.
    this.resolveSubmitWait(false);
    if (this.background) {
      this.abortBackground("restarted", false);
    }
    this.discardDeferredFinal();

    const now = this.now();
    const startedAt = request.pressedAt !== undefined ? Math.min(now, request.pressedAt) : now;
    this.outcomeTracker.onStartNewSession(now);

    const value = this.composer.getValue();
    const { start, end } = this.composer.getSelection();
    const callerContext = resolveDictationStartCallerContext(request, value, start, end);
    const session = createDictationSessionHandle({
      id: ++this.nextSessionId,
      serverId: request.serverId,
      baseComposerText: value,
      mode: request.mode ?? "tap",
      deferStartMode: Boolean(request.deferStartMode),
      startedAt,
      releaseReloadHold: this.acquireReloadHold(),
    });
    this.active = session;

    this.textSession.begin(value, start, end);
    this.setState({ ...this.state, phase: "starting", audioLevel: 0, provisionalRange: null, error: null, recentFeedbackTarget: null });

    // Acquire microphone capture first so user gesture stays tightly bound to
    // getUserMedia and permission/device errors fail fast before minting a permit.
    let mic: VoiceDictationMicCapture;
    try {
      mic = await this.startMic({
        signal: session.abortController.signal,
        onChunk: (chunk) => {
          this.handleMicChunk(session, chunk.pcm16, chunk.rms);
        },
        onTrackEnded: () => {
          if (this.active === session) {
            this.failActiveSession(session, { code: "mic_ended" });
          }
        },
      });
    } catch (error) {
      if (this.active !== session) return;
      const code = error instanceof VoiceDictationMicError ? error.code : "failed";
      this.failActiveSession(session, { code });
      return;
    }

    if (this.active !== session || session.abortController.signal.aborted) {
      mic.stopImmediately();
      return;
    }

    session.mic = mic;
    session.metrics.micReadyAt = this.now();
    // Enter listening immediately once the mic is live; permit + WS connect run in background.
    this.setState({
      ...this.state,
      phase: "listening",
    });

    void this.connectSessionTransport(session, request, callerContext);
  }

  /**
   * Non-blocking stop: immediately returns the foreground button to `"idle"` so
   * the user can edit, send, or restart dictation right away, while retaining
   * any uncommitted `provisionalRange` underline until the final settled/refined
   * snapshot arrives (or background finishing ends / user edits).
   */
  stop(stoppedBy: VoiceDictationStopReason = "button"): Promise<void> {
    const session = this.active;
    if (!session) return Promise.resolve();

    this.active = null;
    this.freezeStopMetrics(session, stoppedBy);
    // Never hang waiting for press-vs-hold settlement if stopped while pending.
    settleDictationSessionStartMode(session, session.metrics.mode);

    // Stopped before mic acquisition even resolved: abort cleanly with no background work.
    if (!session.mic) {
      this.setState({ ...this.state, phase: "idle", audioLevel: 0, provisionalRange: null, error: null });
      this.teardownSessionResources(session);
      const currentValue = this.composer.getValue();
      const sel = this.composer.getSelection();
      const edit = this.textSession.finish(currentValue, sel.start, sel.end, { keepProvisional: true });
      if (edit) this.applyEdit(edit, false);
      this.emitSessionSummary(session, stoppedBy, null, null);
      return Promise.resolve();
    }

    this.background = session;
    this.attachBackgroundInputGuard(session);

    // Return button to idle immediately without any blocking "Finishing..." state,
    // while keeping any still-valid unfinalized underline visible during background refine.
    this.setState({
      ...this.state,
      phase: "idle",
      audioLevel: 0,
      provisionalRange: this.textSession.provisionalRange,
      error: null,
    });

    return new Promise<void>((resolve) => {
      session.resolveStop = resolve;
      void this.driveBackgroundStop(session);
    });
  }

  /**
   * Submit pre-check matching `@artin`'s split rule (`#wg-call:a1bba3db`):
   * - Already stopped (idle or post-stop refining): return `null` immediately (WYSIWYG).
   * - Mic still active: immediately stop & flush (skipping button post-roll), send `stop`,
   *   and wait up to `submitFinalWaitMs` (1 s) for trailing words before submitting.
   */
  waitForPendingFinal(): Promise<boolean> | false | null {
    if (this.pendingSubmitWait) return false;
    if (!this.active) return null;
    void this.stop("submit");
    const session = this.background;
    if (!session || !this.textSession.canAcceptLateFinal(this.composer.getValue())) return null;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.resolveSubmitWait(true), this.submitFinalWaitMs);
      this.pendingSubmitWait = { timer, resolve };
      this.setState({ ...this.state, awaitingSubmitFinal: true });
    });
  }

  /** Flush a late final deferred behind an overlapping selection (`force` for blur / pre-send). */
  flushDeferredLateFinal(force = false): boolean {
    if (!this.textSession.hasDeferredLateFinal) return false;
    const currentValue = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.flushDeferredLateFinal(currentValue, sel.start, sel.end, force);
    if (!this.textSession.hasDeferredLateFinal) {
      this.detachDeferredFinalWatcher();
    }
    if (!edit) return false;
    this.applyEdit(edit, this.active === null);
    return true;
  }

  /**
   * Abort any in-flight background refinement (e.g. when the user submits the
   * composer message right after clicking stop) so late frames never write into
   * the freshly cleared composer.
   */
  discardBackgroundFinish(closeReason = "submitted"): void {
    this.resolveSubmitWait(false);
    if (this.background) {
      this.abortBackground(closeReason, closeReason === "submitted");
    }
    this.discardDeferredFinal();
    this.textSession.clearUndoHistory();
  }

  /** Report that the user submitted the composer draft so implicit edit metrics are recorded (#wg-call:#6). */
  reportComposerSubmitted(sentText: string): void {
    const target = this.outcomeTracker.reportSubmitted(sentText);
    if (target) this.setState({ ...this.state, recentFeedbackTarget: target });
  }

  /** Clear the internal-only post-dictation feedback affordance. */
  dismissFeedbackTarget(): void {
    if (!this.state.recentFeedbackTarget) return;
    this.setState({ ...this.state, recentFeedbackTarget: null });
  }

  /** Cancel immediately: stop mic, abort transport, discard uncommitted partial span. */
  cancel(): void {
    this.resolveSubmitWait(false);
    const session = this.active;
    if (!session) return;
    this.active = null;
    this.freezeStopMetrics(session, "esc");
    this.teardownSessionResources(session, "cancelled");
    this.discardDeferredFinal();
    this.finishTextSession(false);
    this.setState({ ...this.state, phase: "idle", audioLevel: 0, provisionalRange: null, error: null });
    this.emitSessionSummary(session, "esc", null, null);
    this.capturePendingOutcome(session, false);
  }

  /** Clear transient error state back to idle. */
  clearError(): void {
    if (this.state.phase !== "error") return;
    this.setState({ ...this.state, phase: "idle", error: null });
  }

  onCompositionStart(): void {
    this.textSession.onCompositionStart();
    if (this.background !== null) {
      this.clearProvisionalRange();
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
    const currentValue = this.composer.getValue();
    const edit = this.textSession.undo(currentValue);
    if (!edit) return false;
    this.detachDeferredFinalWatcher();
    this.applyEdit(edit, this.active !== null || this.background !== null || this.state.provisionalRange !== null);
    return true;
  }

  /** Clean teardown on composer unmount, submit, or channel switch (preserves committed text). */
  dispose(reason: VoiceDictationStopReason = "reset"): void {
    this.resolveSubmitWait(false);
    const closeReason = reason === "submit" ? "submitted" : "reset";
    if (this.active) {
      const session = this.active;
      this.active = null;
      this.freezeStopMetrics(session, reason);
      this.teardownSessionResources(session, closeReason);
      const currentValue = this.composer.getValue();
      const sel = this.composer.getSelection();
      this.textSession.finish(currentValue, sel.start, sel.end, { keepProvisional: true });
      this.emitSessionSummary(session, reason, null, null);
      this.capturePendingOutcome(session, reason === "submit");
    }
    if (this.background) {
      this.abortBackground(closeReason, reason === "submit");
    }
    if (reason !== "submit") {
      this.outcomeTracker.flushAbandoned(false);
    }
    this.discardDeferredFinal();
    this.textSession.clearUndoHistory();
    this.setState({
      ...INITIAL_VOICE_DICTATION_STATE,
      ...(reason === "submit" ? { recentFeedbackTarget: this.state.recentFeedbackTarget } : {}),
    });
  }

  private isLiveSession(session: DictationSessionHandle): boolean {
    return this.active === session || this.background === session;
  }

  private handleMicChunk(
    session: DictationSessionHandle,
    pcm16: ArrayBuffer,
    rms: number,
  ): void {
    if (!this.isLiveSession(session)) return;

    if (this.active === session) {
      const targetLevel = normalizeDictationRms(rms);
      const smoothed = smoothDictationAudioLevel(this.state.audioLevel, targetLevel, WORKLET_CHUNK_MS);
      if (smoothed !== this.state.audioLevel) {
        this.setState({ ...this.state, audioLevel: smoothed });
      }
    }

    if (session.transportReady && session.transportSession) {
      session.transportSession.sendAudio(pcm16);
      return;
    }

    if (session.preReadyQueue.length >= MAX_PRE_READY_CHUNKS) {
      // Never drop the beginning of a sentence silently: fail closed instead.
      if (this.active === session) {
        this.failActiveSession(session, { code: "connection_lost" });
      } else if (this.background === session) {
        this.failBackgroundBeforeReady(session, { code: "connection_lost" });
      }
      return;
    }

    session.preReadyQueue.push(pcm16);
    session.metrics.preReadyChunksQueued += 1;
  }

  private async connectSessionTransport(
    session: DictationSessionHandle,
    request: VoiceDictationStartRequest,
    callerContext: { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] },
  ): Promise<void> {
    try {
      const transportSession = await this.transport.connect(
        {
          serverId: request.serverId,
          channelId: request.channelId,
          sampleRate: VOICE_DICTATION_SAMPLE_RATE,
          language: request.language,
          refine: request.refine ?? "both",
          mode: session.settledStartMode ?? session.startModePromise ?? session.metrics.mode,
          ...callerContext,
          signal: session.abortController.signal,
        },
        {
          onSessionMeta: (meta) => {
            if (!this.isLiveSession(session)) return;
            if (meta.sessionId) session.sessionId = meta.sessionId;
            if (meta.streamUrlSource) session.metrics.streamUrlSource = meta.streamUrlSource;
          },
          onReady: () => {
            if (!this.isLiveSession(session)) return;
            session.transportReady = true;
            session.metrics.connectedAt = this.now();
            this.flushPreReadyQueue(session);
            if (this.background === session && session.micFlushed && !session.finishStarted) {
              void this.runBackgroundFinish(session);
            }
          },
          onPartial: (text) => {
            if (!this.isLiveSession(session)) return;
            recordPartialSessionMetrics(session.metrics, text, this.now(), this.active === session);
            const currentValue = this.composer.getValue();
            const sel = this.composer.getSelection();
            const edit = this.textSession.onPartial(text, currentValue, sel.start, sel.end);
            if (edit) this.applyEdit(edit, true);
          },
          onFinal: (text, id) => {
            if (!this.isLiveSession(session)) return;
            recordTranscriptFinal(session.transcript, text);
            recordFinalSessionMetrics(session.metrics, text, this.now(), this.active === session);
            const currentValue = this.composer.getValue();
            const sel = this.composer.getSelection();
            const edit = this.textSession.onFinal(text, currentValue, sel.start, sel.end, id);
            this.syncDeferredFinalWatcher();
            if (edit) this.applyEdit(edit, true);
            if (this.background === session && session.finishStarted && text.trim().length > 0) {
              this.resolveSubmitWait(true);
            }
          },
          onRefined: (event) => {
            if (!this.isLiveSession(session)) return;
            recordTranscriptRefined(session.transcript, event.scope, event.text);
            const currentValue = this.composer.getValue();
            const sel = this.composer.getSelection();
            const edit = this.textSession.onRefined(event, currentValue, sel.start, sel.end);
            if (edit) this.applyEdit(edit, true);
          },
          onSnapshot: (snapshot) => {
            if (!this.isLiveSession(session)) return;
            recordTranscriptSnapshot(session.transcript, snapshot.text, Boolean(snapshot.refined));
            recordSnapshotSessionMetrics(session.metrics, snapshot.text, snapshot.stableLen, Boolean(snapshot.refined), this.now(), this.active === session);
            const currentValue = this.composer.getValue();
            const sel = this.composer.getSelection();
            const edit = this.textSession.onSnapshot(snapshot, currentValue, sel.start, sel.end);
            this.syncDeferredFinalWatcher();
            if (edit) {
              this.applyEdit(edit, true);
            } else if (this.textSession.provisionalRange === null) {
              this.clearProvisionalRange();
            }
            if (this.background === session && session.finishStarted && snapshot.text.trim().length > 0 && snapshot.stableLen >= snapshot.text.length) {
              this.resolveSubmitWait(true);
            }
          },
          onQuota: (quota) => {
            if (!this.isLiveSession(session)) return;
            this.setState({ ...this.state, quota });
          },
          onFinished: () => {
            if (this.active === session) {
              this.completeActiveSession(session, "server");
            } else if (this.background === session) {
              this.completeBackground(session);
            }
          },
          onError: (error) => {
            if (this.active === session) {
              this.failActiveSession(session, error);
            } else if (this.background === session) {
              if (!session.transportReady) {
                this.failBackgroundBeforeReady(session, error);
              } else {
                this.completeBackground(session);
              }
            }
          },
        },
      );

      session.connectSettled = true;
      if (!this.isLiveSession(session) || session.abortController.signal.aborted) {
        transportSession.abort();
        return;
      }
      session.transportSession = transportSession;
      if (session.transportReady) {
        this.flushPreReadyQueue(session);
        if (this.background === session && session.micFlushed && !session.finishStarted) {
          void this.runBackgroundFinish(session);
        }
      }
    } catch (error) {
      session.connectSettled = true;
      if (!this.isLiveSession(session)) return;
      const err: VoiceDictationError = isVoiceDictationError(error)
        ? error
        : { code: "failed" };
      if (this.active === session) {
        this.failActiveSession(session, err);
      } else if (this.background === session) {
        this.failBackgroundBeforeReady(session, err);
      }
    }
  }

  private flushPreReadyQueue(session: DictationSessionHandle): void {
    if (!session.transportReady || !session.transportSession || session.preReadyQueue.length === 0) {
      return;
    }
    const queued = session.preReadyQueue;
    session.preReadyQueue = [];
    for (const chunk of queued) {
      if (!this.isLiveSession(session)) return;
      session.transportSession.sendAudio(chunk);
      session.metrics.preReadyChunksSent += 1;
    }
  }

  private async driveBackgroundStop(session: DictationSessionHandle): Promise<void> {
    if (this.stopPostRollMs > 0 && session.metrics.stoppedBy === "button") {
      await waitForDictationPostRoll(session, this.stopPostRollMs, () => this.background === session);
      if (this.background !== session || session.abortController.signal.aborted) return;
    }

    const mic = session.mic;
    session.mic = null;
    if (mic) {
      try {
        await mic.flushAndStop();
      } catch {
        // Best-effort mic flush.
      }
    }
    session.micFlushed = true;
    if (this.background !== session) return;

    if (session.transportReady && session.transportSession) {
      await this.runBackgroundFinish(session);
      return;
    }

    // If connect already failed/closed without ever becoming ready, settle now.
    if (session.connectSettled && !session.transportSession) {
      this.completeBackground(session);
    }
    // Otherwise transport is still connecting: `onReady` / `onError` will finish or fail it.
  }

  private async runBackgroundFinish(session: DictationSessionHandle): Promise<void> {
    if (this.background !== session || session.finishStarted) return;
    session.finishStarted = true;
    this.flushPreReadyQueue(session);
    const transportSession = session.transportSession;
    if (transportSession) {
      try {
        await transportSession.finish();
      } catch {
        // Any spoken text stays preserved via completeBackground.
      }
    }
    if (this.background === session) {
      this.completeBackground(session);
    }
  }

  private completeActiveSession(
    session: DictationSessionHandle,
    stoppedBy: VoiceDictationStopReason,
  ): void {
    if (this.active !== session) return;
    this.active = null;
    this.freezeStopMetrics(session, stoppedBy);
    this.teardownSessionResources(session, "done");
    this.finishTextSession(true);
    this.setState({ ...this.state, phase: "idle", audioLevel: 0, provisionalRange: null, error: null });
    this.emitSessionSummary(session, stoppedBy, 0, null);
    this.capturePendingOutcome(session, false);
  }

  private completeBackground(session: DictationSessionHandle): void {
    if (this.background !== session) return;
    this.settleBackground(session, { closeReason: "done", applyFinishEdit: true, sentBeforeRefineDone: false, resolveSubmit: true });
  }

  private abortBackground(closeReason = "submitted", sentBeforeRefineDone = false): void {
    const session = this.background;
    if (!session) return;
    this.settleBackground(session, { closeReason, applyFinishEdit: false, sentBeforeRefineDone, resolveSubmit: false });
  }

  private settleBackground(
    session: DictationSessionHandle,
    opts: { closeReason: string; applyFinishEdit: boolean; sentBeforeRefineDone: boolean; resolveSubmit: boolean },
  ): void {
    this.background = null;
    this.teardownSessionResources(session, opts.closeReason);
    this.finishTextSession(true, opts.applyFinishEdit);
    if (opts.resolveSubmit) this.resolveSubmitWait(true);
    if (this.active === null) this.clearProvisionalRange();
    const finishingMs = session.metrics.stopRequestedAt !== null ? Math.max(0, this.now() - session.metrics.stopRequestedAt) : null;
    this.emitSessionSummary(session, session.metrics.stoppedBy ?? "button", finishingMs, null);
    this.capturePendingOutcome(session, opts.sentBeforeRefineDone);
    const resolveStop = session.resolveStop;
    session.resolveStop = null;
    resolveStop?.();
  }

  private failActiveSession(session: DictationSessionHandle, error: VoiceDictationError): void {
    if (this.active !== session) return;
    this.active = null;
    this.freezeStopMetrics(session, "error");
    this.teardownSessionResources(session);
    // Preserve any already-visible partial words on unexpected mid-stream failure.
    this.finishTextSession(true, false);
    const enriched: VoiceDictationError = error.code === "quota_exceeded" && !error.quota && this.state.quota
      ? { ...error, quota: { used: this.state.quota.used, limit: this.state.quota.limit, resetsAt: this.state.quota.resetsAt, unit: this.state.quota.unit } }
      : error;
    const nextQuota = enriched.code === "quota_exceeded"
      ? (enriched.quota ? { ...enriched.quota, remaining: 0 } : this.state.quota ? { ...this.state.quota, remaining: 0 } : null)
      : this.state.quota;
    this.setState({ ...this.state, phase: "error", audioLevel: 0, provisionalRange: null, quota: nextQuota, error: enriched });
    this.emitSessionSummary(session, "error", null, enriched.code);
  }

  private failBackgroundBeforeReady(session: DictationSessionHandle, error: VoiceDictationError): void {
    if (this.background !== session) return;
    this.background = null;
    this.teardownSessionResources(session);
    this.finishTextSession(true, false);
    this.resolveSubmitWait(true);
    if (this.active === null) this.setState({ ...this.state, phase: "error", audioLevel: 0, provisionalRange: null, error });
    this.emitSessionSummary(session, "error", null, error.code);
    const resolveStop = session.resolveStop;
    session.resolveStop = null;
    resolveStop?.();
  }

  private finishTextSession(keepProvisional: boolean, applyResult = true): void {
    const currentValue = this.composer.getValue();
    const sel = this.composer.getSelection();
    const edit = this.textSession.finish(currentValue, sel.start, sel.end, { keepProvisional });
    if (applyResult && edit) this.applyEdit(edit, false);
  }

  private freezeStopMetrics(session: DictationSessionHandle, stoppedBy: VoiceDictationStopReason): void {
    freezeStopSessionMetrics(session.metrics, stoppedBy, this.now());
  }

  private emitSessionSummary(
    session: DictationSessionHandle,
    stoppedBy: VoiceDictationStopReason,
    finishingMs: number | null,
    errorCode: VoiceDictationError["code"] | null,
  ): void {
    const summary = buildVoiceDictationSessionSummary(session.metrics, stoppedBy, finishingMs, errorCode, this.now());
    if (summary) this.onSessionComplete(summary);
  }

  private applyEdit(edit: DictationTextEdit, updateProvisionalState: boolean): void {
    this.applyingEdit = true;
    try {
      const input = this.composer.getInput();
      if (input) applyDictationEditToField(input, edit, this.composer);
      else this.composer.syncComposerValue(edit.nextValue, edit.selectionEnd);
    } finally {
      this.applyingEdit = false;
    }
    if (updateProvisionalState) this.setState({ ...this.state, provisionalRange: edit.provisionalRange });
  }

  private clearProvisionalRange(): void {
    if (this.state.provisionalRange === null) return;
    this.setState({ ...this.state, provisionalRange: null });
  }

  private attachBackgroundInputGuard(session: DictationSessionHandle): void {
    this.textSession.enterFinishing(this.composer.getValue());
    attachDictationBackgroundInputGuard(session, this.composer.getInput()?.element, {
      shouldIgnore: () => this.applyingEdit || this.background !== session,
      hasValueDiverged: () => {
        const last = this.textSession.lastAppliedText;
        return last !== null && this.composer.getValue() !== last;
      },
      onUserEdited: () => {
        this.textSession.markUserEditedDuringFinishing();
        this.clearProvisionalRange();
        this.resolveSubmitWait(true);
      },
    });
  }

  private resolveSubmitWait(proceed: boolean): void {
    const pending = this.pendingSubmitWait;
    if (!pending) return;
    this.pendingSubmitWait = null;
    clearTimeout(pending.timer);
    if (this.state.awaitingSubmitFinal) this.setState({ ...this.state, awaitingSubmitFinal: false });
    pending.resolve(proceed);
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
    const target = this.outcomeTracker.capture({
      serverId: session.serverId,
      sessionId: session.sessionId,
      transcript: session.transcript,
      startedAt: session.metrics.startedAt,
      connectedAt: session.metrics.connectedAt,
      firstPartialAt: session.metrics.firstPartialAt,
      sentBeforeRefineDone,
    });
    if (target) this.setState({ ...this.state, recentFeedbackTarget: target });
  }

  private teardownSessionResources(session: DictationSessionHandle, closeReason = "aborted"): void {
    teardownDictationSessionResources(session, closeReason);
  }

  private setState(next: VoiceDictationState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}
