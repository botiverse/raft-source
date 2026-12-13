// External-store runtime coordinating `VoiceDictationController`,
// `VoiceDictationButtonGesture`, hold-to-talk recording clock, window
// focus-loss safety (including post-start focus re-check after OS permission
// prompts), and session telemetry without React effect cascades
// (#raft-feature-flag:#24).
import type { VoiceDictationSessionSummary } from "../../utils/voiceDictationTrace";
import { VoiceDictationController } from "./voiceDictationController";
import type { VoiceDictationControllerDeps, VoiceDictationState } from "./voiceDictationController";
import type { VoiceDictationOutcomeReport } from "./voiceDictationOutcome";
import { VoiceDictationButtonGesture } from "./voiceDictationGesture";
import type { ClickEventLike, PointerDownLike, PointerEventLike, VoiceDictationGestureMode } from "./voiceDictationGesture";
import { collectLocalVoiceDictationContactHints } from "./voiceDictationLocalHints";
import { SYNC_SUBMIT_CANCELLED_RESULT } from "./voiceDictationSubmitFlush";
import type { VoiceDictationSubmitResult } from "./voiceDictationSubmitFlush";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture, VoiceDictationTransport } from "./voiceDictationTransport";
import type { ComposerField } from "./composerField";

export interface VoiceDictationRuntimeSnapshot {
  state: VoiceDictationState;
  gestureMode: VoiceDictationGestureMode;
  elapsedMs: number;
}

export interface VoiceDictationStartContext {
  serverId: string | null;
  /** Authenticated user ID used to key the memory-only dictation v3 reusable token pool. */
  userId?: string | null;
  /** True when server feature flag `dictation_reusable_permit_v0` is enabled for `serverId`. */
  reusablePermitEnabled?: boolean;
  /** None: no conversation context (the fixed vocabulary only). */
  channelId?: string;
  ownerWindow?: Window;
}

export interface VoiceDictationRuntimeDeps {
  transport?: VoiceDictationTransport;
  requestPermit?: VoiceDictationControllerDeps["requestPermit"];
  startMic?: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  resolvePreferredMic?: VoiceDictationControllerDeps["resolvePreferredMic"];
  workletUrl?: string;
  httpFallback?: boolean;
  retentionTtlMs?: number;
  slowFallbackDelayMs?: number;
  submitFlushMaxWaitMs?: number;
  fetch?: VoiceDictationControllerDeps["fetch"];
  createWebSocket?: VoiceDictationControllerDeps["createWebSocket"];
  reusablePool?: VoiceDictationControllerDeps["reusablePool"];
  opusEnv?: VoiceDictationControllerDeps["opusEnv"];
  holdThresholdMs?: number;
  maxLength?: number;
  /** Delay before re-checking `document.hasFocus()` when entering `listening` (default 300 ms). */
  postStartFocusCheckMs?: number;
  /** Trailing mic capture window on normal button stop/release before flushing and sending `stop` (default 300 ms). */
  stopPostRollMs?: number;
  deadMicSilenceMs?: number;
  minRecordingMs?: number;
  durationWarningThresholdSeconds?: number;
  parallelConnect?: boolean | "auto";
  now?: () => number;
  onSessionComplete?: (summary: VoiceDictationSessionSummary) => void;
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  /** Test seam: override synchronous local contact-hint collector. */
  getContactHints?: (serverId: string) => readonly string[] | undefined;
}

export interface VoiceDictationRuntimeBridge {
  getInput: () => ComposerField | null;
  getValue: () => string;
  syncComposerValue: (nextValue: string, caret: number) => void;
}

const TIMER_INTERVAL_MS = 500;
const DEFAULT_POST_START_FOCUS_CHECK_MS = 300;

const NOOP_BRIDGE: VoiceDictationRuntimeBridge = {
  getInput: () => null,
  getValue: () => "",
  syncComposerValue: () => undefined,
};

export class ComposerVoiceDictationRuntime {
  private readonly controller: VoiceDictationController;
  private readonly gesture: VoiceDictationButtonGesture;
  private readonly postStartFocusCheckMs: number;
  private readonly getContactHints: (serverId: string) => readonly string[] | undefined;
  private readonly listeners = new Set<() => void>();
  private unsubscribeController: (() => void) | null = null;

  private bridge: VoiceDictationRuntimeBridge = NOOP_BRIDGE;
  private startContext: VoiceDictationStartContext = { serverId: null, channelId: "" };
  private pendingStartPressedAt: number | undefined = undefined;
  private pendingStartEnginePreloaded: boolean | undefined = undefined;
  private gestureMode: VoiceDictationGestureMode = "idle";
  private lastPhase: VoiceDictationState["phase"] = "idle";
  private listeningStartedAt: number | null = null;
  private elapsedMs = 0;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private detachWindowListeners: (() => void) | null = null;
  private detachOnlineListener: (() => void) | null = null;
  private clearPostStartFocusCheck: (() => void) | null = null;
  private snapshot: VoiceDictationRuntimeSnapshot;

  constructor(deps: VoiceDictationRuntimeDeps) {
    this.postStartFocusCheckMs = deps.postStartFocusCheckMs ?? DEFAULT_POST_START_FOCUS_CHECK_MS;
    this.getContactHints = deps.getContactHints ?? collectLocalVoiceDictationContactHints;
    this.controller = new VoiceDictationController({
      transport: deps.transport,
      requestPermit: deps.requestPermit,
      startMic: deps.startMic,
      resolvePreferredMic: deps.resolvePreferredMic,
      workletUrl: deps.workletUrl,
      httpFallback: deps.httpFallback,
      retentionTtlMs: deps.retentionTtlMs,
      slowFallbackDelayMs: deps.slowFallbackDelayMs,
      submitFlushMaxWaitMs: deps.submitFlushMaxWaitMs,
      fetch: deps.fetch,
      createWebSocket: deps.createWebSocket,
      reusablePool: deps.reusablePool,
      opusEnv: deps.opusEnv,
      now: deps.now,
      onSessionComplete: deps.onSessionComplete,
      onOutcomeReport: deps.onOutcomeReport,
      stopPostRollMs: deps.stopPostRollMs,
      deadMicSilenceMs: deps.deadMicSilenceMs,
      minRecordingMs: deps.minRecordingMs,
      durationWarningThresholdSeconds: deps.durationWarningThresholdSeconds,
      parallelConnect: deps.parallelConnect,
      composer: {
        getInput: () => this.bridge.getInput(),
        getValue: () => this.bridge.getValue(),
        getSelection: () => {
          const input = this.bridge.getInput();
          if (input) return input.getSelection();
          const end = this.bridge.getValue().length;
          return { start: end, end };
        },
        syncComposerValue: (nextValue, caret) => this.bridge.syncComposerValue(nextValue, caret),
        maxLength: deps.maxLength,
      },
    });

    this.gesture = new VoiceDictationButtonGesture({
      holdThresholdMs: deps.holdThresholdMs,
      isActive: () => {
        const phase = this.controller.getState().phase;
        return phase === "starting" || phase === "listening";
      },
      onStart: () => {
        const { serverId, userId, reusablePermitEnabled, channelId } = this.startContext;
        const pressedAt = this.pendingStartPressedAt;
        const enginePreloaded = this.pendingStartEnginePreloaded;
        this.pendingStartPressedAt = undefined;
        this.pendingStartEnginePreloaded = undefined;
        if (!serverId) return;
        const contactHints = this.getContactHints(serverId);
        void this.controller.start({
          serverId,
          ...(userId ? { userId } : {}),
          ...(reusablePermitEnabled ? { reusablePermitEnabled: true } : {}),
          channelId,
          ...(contactHints ? { contactHints } : {}),
          mode: "tap",
          deferStartMode: this.gestureMode === "pending_hold",
          pressedAt,
          ...(enginePreloaded !== undefined ? { enginePreloaded } : {}),
        });
      },
      onStop: () => {
        void this.controller.stop("button");
      },
      onModeChange: (mode) => {
        this.gestureMode = mode;
        if (mode === "holding") {
          this.controller.setSessionMode("hold");
        } else if (mode === "locked") {
          this.controller.setSessionMode("tap");
        }
        this.syncWindowListeners();
        this.syncTimer();
        this.emit();
      },
    });

    this.snapshot = {
      state: this.controller.getState(),
      gestureMode: this.gestureMode,
      elapsedMs: this.elapsedMs,
    };

    this.ensureControllerSubscription();
  }

  subscribe(listener: () => void): () => void {
    this.ensureControllerSubscription();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.detachControllerSubscription();
      }
    };
  }

  private ensureControllerSubscription(): void {
    if (this.unsubscribeController) return;
    this.lastPhase = this.controller.getState().phase;
    this.unsubscribeController = this.controller.subscribe(() => {
      const phase = this.controller.getState().phase;
      const prevPhase = this.lastPhase;
      this.lastPhase = phase;
      const isActive = phase === "starting" || phase === "listening";
      const wasActive = prevPhase === "starting" || prevPhase === "listening";
      if (!isActive && wasActive) {
        this.cancelPostStartFocusCheck();
        this.gesture.syncSessionInactive();
      } else if (phase === "listening" && prevPhase === "starting") {
        this.schedulePostStartFocusCheck();
      }
      this.syncWindowListeners();
      this.syncOnlineListener();
      this.syncTimer();
      this.emit();
    });
  }

  private detachControllerSubscription(): void {
    this.unsubscribeController?.();
    this.unsubscribeController = null;
  }

  getSnapshot(): VoiceDictationRuntimeSnapshot {
    return this.snapshot;
  }

  setBridge(bridge: VoiceDictationRuntimeBridge): void {
    this.bridge = bridge;
  }

  handlePointerDown(
    event: PointerDownLike,
    context: VoiceDictationStartContext,
    options?: { pressedAt?: number; remainingHoldMs?: number; enginePreloaded?: boolean },
  ): boolean {
    this.startContext = context;
    this.pendingStartPressedAt = options?.pressedAt;
    this.pendingStartEnginePreloaded = options?.enginePreloaded;
    try {
      return this.gesture.handlePointerDown(
        event,
        options?.remainingHoldMs !== undefined ? { holdThresholdMs: options.remainingHoldMs } : undefined,
      );
    } finally {
      this.pendingStartPressedAt = undefined;
      this.pendingStartEnginePreloaded = undefined;
    }
  }

  startLockedFromDeferredPress(
    context: VoiceDictationStartContext,
    pressedAt?: number,
    enginePreloaded?: boolean,
  ): void {
    this.startContext = context;
    this.pendingStartPressedAt = pressedAt;
    this.pendingStartEnginePreloaded = enginePreloaded;
    try {
      this.gesture.startLocked();
    } finally {
      this.pendingStartPressedAt = undefined;
      this.pendingStartEnginePreloaded = undefined;
    }
  }

  handlePointerUp(event: PointerEventLike): void {
    this.gesture.handlePointerUp(event);
  }

  handlePointerCancel(event: PointerEventLike): void {
    this.gesture.handlePointerCancel(event);
  }

  handleClick(context: VoiceDictationStartContext, event?: ClickEventLike): void {
    this.startContext = context;
    this.gesture.handleClick(event);
  }

  toggle(context: VoiceDictationStartContext): void {
    this.startContext = context;
    this.gesture.toggle();
  }

  cancel(): void {
    this.cancelPostStartFocusCheck();
    this.controller.cancel();
    this.gesture.syncSessionInactive();
  }

  clearError(): void {
    this.controller.clearError();
  }

  clearInfoNotice(): void {
    this.controller.clearInfoNotice();
  }

  retryFallback(attempt: "manual" | "network_back" = "manual"): void {
    void this.controller.retryFallback(attempt);
  }

  discardFallback(reason: "manual" | "discarded_user_edited" = "manual"): void {
    this.controller.discardFallback(reason);
  }

  undo(): boolean {
    return this.controller.undo();
  }

  onCompositionStart(): void {
    this.controller.onCompositionStart();
  }

  onCompositionEnd(): void {
    this.controller.onCompositionEnd();
  }

  /** Called before submitting the composer: flush any selection-deferred final, then abort active/background dictation immediately (WYSIWYG). */
  endActiveSession(): boolean {
    const phase = this.controller.getState().phase;
    this.detachOnline();
    if (phase === "starting" || phase === "listening") {
      this.stopTimer();
      this.cancelPostStartFocusCheck();
      this.detachWindow();
      this.controller.dispose("submit");
      this.gesture.syncSessionInactive();
      return false;
    }
    const flushed = this.controller.flushDeferredLateFinal(true);
    this.controller.discardBackgroundFinish("submitted");
    return flushed;
  }

  /** Option A submit gate (#wg-live:#71): 0 ms sync WYSIWYG unless active mic has in-flight speech/transcript. */
  flushBeforeSubmit(): VoiceDictationSubmitResult | Promise<VoiceDictationSubmitResult> {
    if (this.controller.isSubmitFlushing()) return SYNC_SUBMIT_CANCELLED_RESULT;
    // Let the controller evaluate `shouldFlushBeforeSubmit()` once and leave `"listening"`
    // before syncing gesture/window listeners so no intermediate snapshot or listener churn fires.
    const result = this.controller.flushBeforeSubmit();
    this.detachOnline();
    this.stopTimer();
    this.cancelPostStartFocusCheck();
    this.detachWindow();
    this.gesture.syncSessionInactive();
    return result;
  }

  /** Report that the user submitted the composer draft so implicit edit metrics are recorded (#wg-call:#6). */
  reportSubmitted(sentText: string): void {
    this.controller.reportComposerSubmitted(sentText);
  }

  /** Dismiss the internal-only post-dictation bad-case feedback affordance. */
  dismissFeedbackTarget(): void {
    this.controller.dismissFeedbackTarget();
  }

  resetSession(): void {
    this.stopTimer();
    this.cancelPostStartFocusCheck();
    this.detachWindow();
    this.detachOnline();
    this.controller.dispose("reset");
    this.gesture.syncSessionInactive();
  }

  dispose(): void {
    this.stopTimer();
    this.cancelPostStartFocusCheck();
    this.detachWindow();
    this.detachOnline();
    this.detachControllerSubscription();
    this.controller.dispose("reset");
    this.gesture.dispose();
    this.lastPhase = "idle";
    this.gestureMode = "idle";
    this.snapshot = {
      state: this.controller.getState(),
      gestureMode: this.gestureMode,
      elapsedMs: this.elapsedMs,
    };
  }

  private syncTimer(): void {
    const phase = this.controller.getState().phase;
    if (phase !== "listening") {
      this.stopTimer();
      return;
    }
    if (this.listeningStartedAt === null) {
      this.listeningStartedAt = Date.now();
      this.elapsedMs = 0;
    }
    // Only tick for the hold-to-talk popover clock; short-tap mode shows no timer.
    if (this.gestureMode !== "holding") {
      if (this.timerId !== null) {
        clearInterval(this.timerId);
        this.timerId = null;
      }
      return;
    }
    this.elapsedMs = Math.max(0, Date.now() - this.listeningStartedAt);
    if (this.timerId !== null) return;
    this.timerId = setInterval(() => {
      if (this.listeningStartedAt === null) return;
      this.elapsedMs = Math.max(0, Date.now() - this.listeningStartedAt);
      this.emit();
    }, TIMER_INTERVAL_MS);
  }

  private stopTimer(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.listeningStartedAt = null;
    this.elapsedMs = 0;
  }

  /**
   * Because window `blur` during `starting` is intentionally ignored (an OS /
   * browser mic permission prompt briefly steals focus), someone who switches
   * away while mic acquisition is in flight could otherwise enter `listening`
   * unfocused with no later `blur` arriving. Give the permission prompt a short
   * moment to hand focus back, then stop cleanly if the window is still unfocused.
   */
  private schedulePostStartFocusCheck(): void {
    this.cancelPostStartFocusCheck();
    const win = this.startContext.ownerWindow;
    const doc = win?.document;
    if (!win || !doc) return;
    const isUnfocused = () => doc.visibilityState === "hidden"
      || (typeof doc.hasFocus === "function" && !doc.hasFocus());
    if (!isUnfocused()) return;

    const onFocus = () => {
      this.cancelPostStartFocusCheck();
    };
    const timer = setTimeout(() => {
      this.cancelPostStartFocusCheck();
      if (this.controller.getState().phase === "listening" && isUnfocused()) {
        this.gesture.syncSessionInactive();
        void this.controller.stop("blur");
      }
    }, this.postStartFocusCheckMs);
    win.addEventListener("focus", onFocus, { once: true });
    this.clearPostStartFocusCheck = () => {
      clearTimeout(timer);
      win.removeEventListener("focus", onFocus);
    };
  }

  private cancelPostStartFocusCheck(): void {
    this.clearPostStartFocusCheck?.();
    this.clearPostStartFocusCheck = null;
  }

  private syncWindowListeners(): void {
    const phase = this.controller.getState().phase;
    const needsWindow = this.gestureMode === "pending_hold"
      || this.gestureMode === "holding"
      || phase === "listening";
    const win = this.startContext.ownerWindow;
    if (!needsWindow || !win) {
      this.detachWindow();
      return;
    }
    if (this.detachWindowListeners) return;
    const onPointerUp = (ev: globalThis.PointerEvent) => {
      if (this.gestureMode === "pending_hold" || this.gestureMode === "holding") {
        this.gesture.handlePointerUp({ pointerId: ev.pointerId });
      }
    };
    const onPointerCancel = (ev: globalThis.PointerEvent) => {
      if (this.gestureMode === "pending_hold" || this.gestureMode === "holding") {
        this.gesture.handlePointerCancel({ pointerId: ev.pointerId });
      }
    };
    const stopListeningOnFocusLoss = () => {
      const currentPhase = this.controller.getState().phase;
      if (this.gestureMode === "holding") {
        this.gesture.syncSessionInactive();
        void this.controller.stop("blur");
        return;
      }
      if (this.gestureMode === "pending_hold") {
        this.gesture.handlePointerCancel({});
        // Keep starting sessions alive when a native/browser mic permission
        // prompt briefly steals window focus before the mic is live.
        if (currentPhase !== "listening") return;
      }
      if (this.controller.getState().phase === "listening") {
        this.gesture.syncSessionInactive();
        void this.controller.stop("blur");
      }
    };
    const onBlur = () => {
      stopListeningOnFocusLoss();
    };
    const onVisibilityChange = () => {
      if (win.document?.visibilityState === "hidden") {
        stopListeningOnFocusLoss();
      }
    };
    win.addEventListener("pointerup", onPointerUp);
    win.addEventListener("pointercancel", onPointerCancel);
    win.addEventListener("blur", onBlur);
    win.document?.addEventListener("visibilitychange", onVisibilityChange);
    this.detachWindowListeners = () => {
      win.removeEventListener("pointerup", onPointerUp);
      win.removeEventListener("pointercancel", onPointerCancel);
      win.removeEventListener("blur", onBlur);
      win.document?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }

  private detachWindow(): void {
    this.detachWindowListeners?.();
    this.detachWindowListeners = null;
  }

  private syncOnlineListener(): void {
    const notice = this.controller.getState().fallbackNotice;
    const needsOnline = notice?.status === "retry_available" && !notice.retrying;
    const win = this.startContext.ownerWindow ?? (typeof window !== "undefined" ? window : undefined);
    if (!needsOnline || !win) {
      this.detachOnline();
      return;
    }
    if (this.detachOnlineListener) return;
    const onOnline = () => {
      const current = this.controller.getState().fallbackNotice;
      if (current?.status === "retry_available" && !current.retrying) {
        void this.controller.retryFallback("network_back");
      }
    };
    win.addEventListener("online", onOnline);
    this.detachOnlineListener = () => {
      win.removeEventListener("online", onOnline);
    };
  }

  private detachOnline(): void {
    this.detachOnlineListener?.();
    this.detachOnlineListener = null;
  }

  private emit(): void {
    this.snapshot = {
      state: this.controller.getState(),
      gestureMode: this.gestureMode,
      elapsedMs: this.elapsedMs,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }
}
