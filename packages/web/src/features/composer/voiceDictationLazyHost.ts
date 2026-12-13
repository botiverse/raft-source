// Imperative lazy host for `ComposerVoiceDictationRuntime` (#proj-desktop:#29 Wave 2):
// keeps the heavy dictation engine (controller, text session, direct WS transport,
// permit client, and AudioWorklet mic prewarm) out of the startup bundle and off
// first paint while preserving exact first-press semantics and failure visibility:
// - Pressing the mic before the engine chunk resolves immediately surfaces
//   `phase: "starting"` feedback and tracks the real physical `pressedAt` and
//   `holdThresholdMs` timer (with temporary window pointerup/pointercancel/blur
//   listeners so dropped pointer capture never sticks recording open).
// - Trailing synthetic `click` events from a pre-load pointer interaction are
//   consumed before forwarding to the newly-loaded runtime (with a 200 ms
//   suppression window plus unconditional `detail > 0` pointer-click guard).
// - Registered with `deferredModule` so `fetchDeferredUi()` prefetches the
//   engine chunk in idle time on every route while preserving app-wide
//   `vite:preloadError` stale-release detection; host-triggered loads
//   (`prewarm()` and user presses) run under `importHandledLocally` so
//   mid-flight user presses never raise the app-wide prompt, instead invoking
//   `noteChunkFailureShownInPlace`, rendering the synchronous recovery banner,
//   emitting `slock.composer.voice_dictation_session` error telemetry, and
//   retrying cleanly on the next press.
import { deferredModule } from "../../boot/deferredUi";
import { loadedModule, sharedModule } from "../../boot/sharedModule";
import { importHandledLocally, noteChunkFailureShownInPlace } from "../../utils/dynamicImportRecovery";
import { nextVoiceDictationSessionSeq, reportVoiceDictationSession } from "../../utils/voiceDictationTrace";
import { matchesShortcut } from "../shortcuts/dispatcher";
import type { VoiceDictationControllerDeps, VoiceDictationState } from "./voiceDictationController";
import type { ClickEventLike, PointerDownLike, VoiceDictationGestureMode } from "./voiceDictationGesture";
import type { VoiceDictationOutcomeReport } from "./voiceDictationOutcome";
import type {
  ComposerVoiceDictationRuntime,
  VoiceDictationRuntimeBridge,
  VoiceDictationRuntimeSnapshot,
  VoiceDictationStartContext,
} from "./voiceDictationRuntime";
import { syncSubmitReadyResult } from "./voiceDictationSubmitFlush";
import type { VoiceDictationSubmitResult } from "./voiceDictationSubmitFlush";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationError,
  VoiceDictationMicCapture,
  VoiceDictationTransport,
} from "./voiceDictationTransport";

type VoiceDictationEngineModule = typeof import("./voiceDictationEngine");

const DEFAULT_HOLD_THRESHOLD_MS = 350;
// Match VOICE_DICTATION_CLICK_SUPPRESSION_MS without statically pulling in the gesture module.
const CLICK_SUPPRESSION_WINDOW_MS = 200;
// Register with `deferredModule` (without inner `importHandledLocally`, matching
// `boot/deferredUi.tsx`) so `fetchDeferredUi()` preloads the dictation engine
// in idle time after the first screen on every route (including Activity, Tasks,
// and Artifacts) with 0 KB added to cold boot while preserving stale-release
// `vite:preloadError` recovery on background prefetch. Host-triggered loads in
// `triggerEngineLoad()` still wrap `importHandledLocally(() => loader())` so
// mid-flight user mic presses keep failures handled in place.
const defaultLoadVoiceDictationEngine = deferredModule<VoiceDictationEngineModule>(
  () => import("./voiceDictationEngine"),
);
let activeEngineLoader: () => Promise<VoiceDictationEngineModule> = defaultLoadVoiceDictationEngine;

/** Test seam: control engine chunk resolution/rejection deterministically. */
export function __setVoiceDictationEngineLoaderForTest(
  loader: (() => Promise<VoiceDictationEngineModule>) | null,
): void {
  activeEngineLoader = loader ? sharedModule(loader) : defaultLoadVoiceDictationEngine;
}

const IDLE_STATE: VoiceDictationState = Object.freeze({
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

const IDLE_SNAPSHOT: VoiceDictationRuntimeSnapshot = Object.freeze({
  state: IDLE_STATE,
  gestureMode: "idle",
  elapsedMs: 0,
});

type PendingPress =
  | {
      kind: "pointer";
      pointer: PointerDownLike;
      pointerId: number;
      ctx: VoiceDictationStartContext;
      pressedAt: number;
      released: boolean;
      stopOnPointerUp: boolean;
      heldPastThreshold: boolean;
      holdTimer: ReturnType<typeof setTimeout> | null;
    }
  | {
      kind: "click";
      ctx: VoiceDictationStartContext;
      pressedAt: number;
    };

export interface LazyVoiceDictationHostConfig {
  transport?: VoiceDictationTransport;
  requestPermit?: VoiceDictationControllerDeps["requestPermit"];
  startMic?: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  resolvePreferredMic?: VoiceDictationControllerDeps["resolvePreferredMic"];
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
  postStartFocusCheckMs?: number;
  stopPostRollMs?: number;
  deadMicSilenceMs?: number;
  minRecordingMs?: number;
  durationWarningThresholdSeconds?: number;
  parallelConnect?: boolean | "auto";
  now?: () => number;
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  getContactHints?: (serverId: string) => readonly string[] | undefined;
}

/** The keys dictation reads (toggle shortcut, Esc cancels, Undo takes back): from the textarea or the live Markdown editor. */
export type VoiceDictationKeyEvent = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "preventDefault"> & {
  code?: string;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
};

export interface VoiceDictationKeyDownOptions {
  enabled?: boolean;
  quotaExhausted?: boolean;
  ctx?: VoiceDictationStartContext;
}

function isDictationImeComposing(e: VoiceDictationKeyEvent): boolean {
  return !!(
    e.isComposing
    || e.nativeEvent?.isComposing
    || e.keyCode === 229
    || e.nativeEvent?.keyCode === 229
    || e.key === "Process"
  );
}

export interface VoiceDictationReusablePrewarmTarget {
  readonly serverId: string;
  readonly userId: string;
}

export interface LazyVoiceDictationHost {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => VoiceDictationRuntimeSnapshot;
  setBridge: (bridge: VoiceDictationRuntimeBridge) => void;
  prewarm: (prewarmMic: boolean, reusableTarget?: VoiceDictationReusablePrewarmTarget | null) => void;
  handlePointerDown: (pointer: PointerDownLike, ctx: VoiceDictationStartContext) => boolean;
  handlePointerUp: (pointerId: number) => void;
  handlePointerCancel: (pointerId: number) => void;
  handleClick: (ctx: VoiceDictationStartContext, event?: ClickEventLike) => void;
  toggle: (ctx: VoiceDictationStartContext) => void;
  cancel: () => void;
  clearError: () => void;
  clearInfoNotice: () => void;
  retryFallback: (attempt?: "manual" | "network_back") => void;
  discardFallback: (reason?: "manual" | "discarded_user_edited") => void;
  handleKeyDown: (e: VoiceDictationKeyEvent, options?: VoiceDictationKeyDownOptions) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  endActiveSession: () => boolean;
  flushBeforeSubmit: () => VoiceDictationSubmitResult | Promise<VoiceDictationSubmitResult>;
  reportSubmitted: (sentText: string) => void;
  dismissFeedbackTarget: () => void;
  resetSession: () => void;
  dispose: () => void;
}

export function createLazyVoiceDictationHost(config: LazyVoiceDictationHostConfig): LazyVoiceDictationHost {
  const holdThresholdMs = config.holdThresholdMs ?? DEFAULT_HOLD_THRESHOLD_MS;
  const listeners = new Set<() => void>();
  let runtime: ComposerVoiceDictationRuntime | null = null;
  let loading = false;
  let pendingPrewarmMic = false;
  let pendingReusableTarget: VoiceDictationReusablePrewarmTarget | null = null;
  let disposed = false;
  let unsubscribeRuntime: (() => void) | null = null;
  let bridge: VoiceDictationRuntimeBridge = {
    getInput: () => null,
    getValue: () => "",
    syncComposerValue: () => undefined,
  };
  let pendingPress: PendingPress | null = null;
  let detachPendingWindowListeners: (() => void) | null = null;
  let suppressNextClick = false;
  let clickResetTimer: ReturnType<typeof setTimeout> | null = null;
  let chunkLoadError: VoiceDictationError | null = null;
  let fallbackSnapshot: VoiceDictationRuntimeSnapshot = IDLE_SNAPSHOT;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const detachPendingWindow = () => {
    detachPendingWindowListeners?.();
    detachPendingWindowListeners = null;
  };

  const clearClickResetTimer = () => {
    if (clickResetTimer !== null) {
      clearTimeout(clickResetTimer);
      clickResetTimer = null;
    }
  };

  const scheduleClickSuppressionReset = () => {
    clearClickResetTimer();
    clickResetTimer = setTimeout(() => {
      clickResetTimer = null;
      suppressNextClick = false;
    }, CLICK_SUPPRESSION_WINDOW_MS);
  };

  const clearPendingHoldTimer = (press: PendingPress | null) => {
    if (press && press.kind === "pointer" && press.holdTimer !== null) {
      clearTimeout(press.holdTimer);
      press.holdTimer = null;
    }
  };

  const takePendingPress = (): PendingPress | null => {
    const taken = pendingPress;
    clearPendingHoldTimer(taken);
    detachPendingWindow();
    pendingPress = null;
    return taken;
  };

  const syncFallbackSnapshot = () => {
    if (pendingPress) {
      const gestureMode: VoiceDictationGestureMode = pendingPress.kind === "click"
        ? "locked"
        : pendingPress.heldPastThreshold
          ? "holding"
          : pendingPress.released
            ? "locked"
            : "pending_hold";
      fallbackSnapshot = {
        state: {
          ...IDLE_STATE,
          phase: "starting",
        },
        gestureMode,
        elapsedMs: 0,
      };
    } else if (chunkLoadError) {
      fallbackSnapshot = {
        state: {
          ...IDLE_STATE,
          phase: "error",
          error: chunkLoadError,
        },
        gestureMode: "idle",
        elapsedMs: 0,
      };
    } else {
      fallbackSnapshot = IDLE_SNAPSHOT;
    }
    notify();
  };

  const instantiate = (engine: VoiceDictationEngineModule): ComposerVoiceDictationRuntime => {
    if (runtime) return runtime;
    const rt = new engine.ComposerVoiceDictationRuntime({
      transport: config.transport,
      requestPermit: config.requestPermit,
      startMic: config.startMic,
      resolvePreferredMic: config.resolvePreferredMic,
      httpFallback: config.httpFallback,
      retentionTtlMs: config.retentionTtlMs,
      slowFallbackDelayMs: config.slowFallbackDelayMs,
      submitFlushMaxWaitMs: config.submitFlushMaxWaitMs,
      fetch: config.fetch,
      createWebSocket: config.createWebSocket,
      reusablePool: config.reusablePool,
      opusEnv: config.opusEnv,
      holdThresholdMs: config.holdThresholdMs,
      maxLength: config.maxLength,
      postStartFocusCheckMs: config.postStartFocusCheckMs,
      stopPostRollMs: config.stopPostRollMs,
      deadMicSilenceMs: config.deadMicSilenceMs,
      minRecordingMs: config.minRecordingMs,
      durationWarningThresholdSeconds: config.durationWarningThresholdSeconds,
      parallelConnect: config.parallelConnect,
      now: config.now,
      onOutcomeReport: config.onOutcomeReport,
      getContactHints: config.getContactHints,
    });
    rt.setBridge(bridge);
    runtime = rt;
    chunkLoadError = null;
    fallbackSnapshot = IDLE_SNAPSHOT;
    unsubscribeRuntime = rt.subscribe(notify);

    const pending = takePendingPress();
    if (pending) {
      if (pending.kind === "click" || pending.released) {
        rt.startLockedFromDeferredPress(pending.ctx, pending.pressedAt, false);
      } else {
        const elapsed = Math.max(0, Date.now() - pending.pressedAt);
        const remainingHoldMs = pending.heldPastThreshold
          ? 0
          : Math.max(0, holdThresholdMs - elapsed);
        rt.handlePointerDown(pending.pointer, pending.ctx, {
          pressedAt: pending.pressedAt,
          remainingHoldMs,
          enginePreloaded: false,
        });
      }
    }
    notify();
    return rt;
  };

  const ensureSyncRuntime = (): ComposerVoiceDictationRuntime | null => {
    if (runtime) return runtime;
    const loaded = loadedModule(activeEngineLoader);
    return loaded ? instantiate(loaded) : null;
  };

  const runEnginePrewarm = (engine: VoiceDictationEngineModule) => {
    void engine.prewarmVoiceDictationOpus?.();
    if (pendingPrewarmMic) {
      pendingPrewarmMic = false;
      void engine.prewarmVoiceDictationMic();
    }
    const reusableTarget = pendingReusableTarget;
    if (reusableTarget) {
      pendingReusableTarget = null;
      if (!config.transport) {
        const customRequester = config.requestPermit
          ? (params: Parameters<NonNullable<LazyVoiceDictationHostConfig["requestPermit"]>>[0]) =>
              config.requestPermit!(params, { serverId: reusableTarget.serverId })
          : undefined;
        if (config.reusablePool && customRequester) {
          void config.reusablePool.prewarm(
            `${encodeURIComponent(reusableTarget.serverId)}:${encodeURIComponent(reusableTarget.userId)}`,
            customRequester,
          );
        } else {
          void engine.prewarmVoiceDictationReusable?.({
            serverId: reusableTarget.serverId,
            userId: reusableTarget.userId,
            ...(customRequester ? { requestPermit: customRequester } : {}),
          });
        }
      }
    }
  };

  const triggerEngineLoad = (
    prewarmMic = false,
    reusableTarget?: VoiceDictationReusablePrewarmTarget | null,
  ) => {
    if (disposed) return;
    if (prewarmMic) pendingPrewarmMic = true;
    if (reusableTarget) pendingReusableTarget = reusableTarget;
    const alreadyLoaded = loadedModule(activeEngineLoader);
    if (alreadyLoaded) {
      runEnginePrewarm(alreadyLoaded);
      if (!runtime) instantiate(alreadyLoaded);
      return;
    }
    if (runtime || loading) return;
    loading = true;
    const loader = activeEngineLoader;
    // Always wrap in importHandledLocally: if a user clicks mic while a
    // background prewarm fetch is already in flight, a rejection must stay
    // handled in place (via noteChunkFailureShownInPlace + recovery banner)
    // instead of triggering main.tsx's app-wide vite:preloadError prompt.
    void importHandledLocally(() => loader()).then((engine) => {
      loading = false;
      if (disposed) return;
      runEnginePrewarm(engine);
      instantiate(engine);
    }).catch((error: unknown) => {
      loading = false;
      pendingPrewarmMic = false;
      pendingReusableTarget = null;
      if (disposed) return;
      const pending = takePendingPress();
      if (!pending) return;
      noteChunkFailureShownInPlace(error);
      chunkLoadError = { code: "failed" };
      syncFallbackSnapshot();
      reportVoiceDictationSession({
        mode: pending.kind === "pointer" && pending.heldPastThreshold ? "hold" : "tap",
        stoppedBy: "error",
        durationMs: Math.max(0, Date.now() - pending.pressedAt),
        utterances: 0,
        finalsCount: 0,
        stopAfterFinalMs: null,
        stopAfterLastPartialMs: null,
        maxMidSentenceGapMs: null,
        maxGapBetweenFinalsMs: null,
        preReadyChunksQueued: 0,
        preReadyChunksSent: 0,
        sessionSeq: nextVoiceDictationSessionSeq(),
        enginePreloaded: false,
        engineLoadMs: null,
        micWarmed: null,
        micStartMs: null,
        connectMode: null,
        micFailedAfterConnect: false,
        permitMs: null,
        wsOpenMs: null,
        readyWaitMs: null,
        connectMs: null,
        finishingMs: null,
        audioCodec: null,
        wireAudioBytes: 0,
        errorCode: "failed",
      });
    });
  };

  const attachPendingWindow = (win: Window | undefined) => {
    detachPendingWindow();
    if (!win) return;
    const onPointerUp = (ev: globalThis.PointerEvent) => {
      handlePendingPointerUp(ev.pointerId);
    };
    const onPointerCancel = (ev: globalThis.PointerEvent) => {
      handlePendingPointerCancel(ev.pointerId);
    };
    const onBlur = () => {
      if (pendingPress?.kind === "pointer" && pendingPress.heldPastThreshold) {
        takePendingPress();
        syncFallbackSnapshot();
      }
    };
    win.addEventListener("pointerup", onPointerUp, true);
    win.addEventListener("pointercancel", onPointerCancel, true);
    win.addEventListener("blur", onBlur);
    detachPendingWindowListeners = () => {
      win.removeEventListener("pointerup", onPointerUp, true);
      win.removeEventListener("pointercancel", onPointerCancel, true);
      win.removeEventListener("blur", onBlur);
    };
  };

  const handlePendingPointerUp = (pointerId: number) => {
    if (!pendingPress || pendingPress.kind !== "pointer" || pendingPress.pointerId !== pointerId) return;
    clearPendingHoldTimer(pendingPress);
    detachPendingWindow();
    scheduleClickSuppressionReset();
    if (pendingPress.stopOnPointerUp || pendingPress.heldPastThreshold) {
      takePendingPress();
      syncFallbackSnapshot();
      return;
    }
    pendingPress.released = true;
    syncFallbackSnapshot();
  };

  const handlePendingPointerCancel = (pointerId: number) => {
    if (!pendingPress || pendingPress.kind !== "pointer" || pendingPress.pointerId !== pointerId) return;
    clearPendingHoldTimer(pendingPress);
    detachPendingWindow();
    clearClickResetTimer();
    suppressNextClick = false;
    if (pendingPress.stopOnPointerUp || pendingPress.heldPastThreshold) {
      takePendingPress();
      syncFallbackSnapshot();
      return;
    }
    // Permission-prompt safe: matches VoiceDictationButtonGesture.handlePointerCancel.
    pendingPress.released = true;
    syncFallbackSnapshot();
  };

  const toggleSession = (ctx: VoiceDictationStartContext) => {
    if (disposed) return;
    const rt = ensureSyncRuntime();
    if (rt) {
      rt.toggle(ctx);
      return;
    }
    if (pendingPress) {
      takePendingPress();
      syncFallbackSnapshot();
      return;
    }
    chunkLoadError = null;
    pendingPress = {
      kind: "click",
      ctx,
      pressedAt: Date.now(),
    };
    syncFallbackSnapshot();
    triggerEngineLoad(false);
  };

  // Bind synchronously if the engine chunk was already prefetched or used earlier.
  ensureSyncRuntime();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return runtime ? runtime.getSnapshot() : fallbackSnapshot;
    },
    setBridge(nextBridge) {
      bridge = nextBridge;
      runtime?.setBridge(nextBridge);
    },
    prewarm(prewarmMic, reusableTarget) {
      triggerEngineLoad(prewarmMic, reusableTarget);
    },
    handlePointerDown(pointer, ctx) {
      if (disposed) return false;
      const rt = ensureSyncRuntime();
      if (rt) return rt.handlePointerDown(pointer, ctx);
      if (pointer.isPrimary === false) return false;
      if (typeof pointer.button === "number" && pointer.button !== 0) return false;

      const pointerId = typeof pointer.pointerId === "number" ? pointer.pointerId : 0;
      clearClickResetTimer();
      suppressNextClick = true;
      chunkLoadError = null;

      // Second tap while already waiting to start in locked mode: cancel on release.
      if (pendingPress) {
        if (pendingPress.kind === "pointer") {
          pendingPress.pointerId = pointerId;
          pendingPress.stopOnPointerUp = true;
        } else {
          pendingPress = {
            kind: "pointer",
            pointer,
            pointerId,
            ctx,
            pressedAt: pendingPress.pressedAt,
            released: true,
            stopOnPointerUp: true,
            heldPastThreshold: false,
            holdTimer: null,
          };
        }
        attachPendingWindow(ctx.ownerWindow);
        return true;
      }

      const press: Extract<PendingPress, { kind: "pointer" }> = {
        kind: "pointer",
        pointer,
        pointerId,
        ctx,
        pressedAt: Date.now(),
        released: false,
        stopOnPointerUp: false,
        heldPastThreshold: false,
        holdTimer: null,
      };
      press.holdTimer = setTimeout(() => {
        press.holdTimer = null;
        if (pendingPress !== press || press.released) return;
        press.heldPastThreshold = true;
        syncFallbackSnapshot();
      }, holdThresholdMs);
      pendingPress = press;
      attachPendingWindow(ctx.ownerWindow);
      syncFallbackSnapshot();
      triggerEngineLoad(false);
      return true;
    },
    handlePointerUp(pointerId) {
      if (disposed) return;
      if (runtime) {
        runtime.handlePointerUp({ pointerId });
        return;
      }
      handlePendingPointerUp(pointerId);
    },
    handlePointerCancel(pointerId) {
      if (disposed) return;
      if (runtime) {
        runtime.handlePointerCancel({ pointerId });
        return;
      }
      handlePendingPointerCancel(pointerId);
    },
    handleClick(ctx, event) {
      if (disposed) return;
      // Consume a trailing synthetic click from a pre-load pointer interaction
      // BEFORE forwarding to `runtime`, because the engine chunk can resolve in
      // the microtask between `pointerup` and `click` on warm cache / Desktop.
      if (suppressNextClick) {
        clearClickResetTimer();
        suppressNextClick = false;
        return;
      }
      const rt = ensureSyncRuntime();
      if (rt) {
        rt.handleClick(ctx, event);
        return;
      }
      if (event && typeof event.detail === "number" && event.detail > 0) {
        return;
      }
      if (pendingPress) {
        takePendingPress();
        syncFallbackSnapshot();
        return;
      }
      chunkLoadError = null;
      pendingPress = {
        kind: "click",
        ctx,
        pressedAt: Date.now(),
      };
      syncFallbackSnapshot();
      triggerEngineLoad(false);
    },
    toggle(ctx) {
      toggleSession(ctx);
    },
    cancel() {
      if (runtime) {
        runtime.cancel();
        return;
      }
      if (pendingPress) {
        takePendingPress();
        syncFallbackSnapshot();
      }
    },
    clearError() {
      if (runtime) {
        runtime.clearError();
        return;
      }
      if (chunkLoadError) {
        chunkLoadError = null;
        syncFallbackSnapshot();
      }
    },
    clearInfoNotice() {
      runtime?.clearInfoNotice();
    },
    retryFallback(attempt = "manual") {
      runtime?.retryFallback(attempt);
    },
    discardFallback(reason = "manual") {
      runtime?.discardFallback(reason);
    },
    handleKeyDown(e, options) {
      if (isDictationImeComposing(e)) return false;

      if (options?.enabled && options.ctx && matchesShortcut(e, "voice-dictation")) {
        // Always preventDefault so browsers (Firefox / Edge) never open screenshot tools on Ctrl+Shift+S,
        // including while held down (auto-repeat).
        e.preventDefault();
        if (!e.repeat) {
          const isActive = runtime
            ? (runtime.getSnapshot().state.phase === "starting" || runtime.getSnapshot().state.phase === "listening")
            : pendingPress !== null;
          if (isActive || !options.quotaExhausted) {
            toggleSession(options.ctx);
          }
        }
        return true;
      }

      if (runtime) {
        const snapState = runtime.getSnapshot().state;
        const phase = snapState.phase;
        if (e.key === "Escape" && (phase === "starting" || phase === "listening" || snapState.isSubmitFlushing)) {
          e.preventDefault();
          runtime.cancel();
          return true;
        }
        if (!e.shiftKey && matchesShortcut(e, "undo-mention") && runtime.undo()) {
          e.preventDefault();
          return true;
        }
        return false;
      }
      if (e.key === "Escape" && pendingPress) {
        e.preventDefault();
        takePendingPress();
        syncFallbackSnapshot();
        return true;
      }
      return false;
    },
    onCompositionStart() {
      runtime?.onCompositionStart();
    },
    onCompositionEnd() {
      runtime?.onCompositionEnd();
    },
    endActiveSession() {
      if (runtime) return runtime.endActiveSession();
      if (pendingPress) {
        takePendingPress();
        syncFallbackSnapshot();
      }
      return false;
    },
    flushBeforeSubmit() {
      if (runtime) return runtime.flushBeforeSubmit();
      if (pendingPress) {
        takePendingPress();
        syncFallbackSnapshot();
      }
      return syncSubmitReadyResult(false);
    },
    reportSubmitted(sentText) {
      runtime?.reportSubmitted(sentText);
    },
    dismissFeedbackTarget() {
      runtime?.dismissFeedbackTarget();
    },
    resetSession() {
      if (pendingPress || chunkLoadError) {
        takePendingPress();
        chunkLoadError = null;
        if (!runtime) syncFallbackSnapshot();
      }
      runtime?.resetSession();
    },
    dispose() {
      disposed = true;
      pendingPrewarmMic = false;
      pendingReusableTarget = null;
      takePendingPress();
      clearClickResetTimer();
      chunkLoadError = null;
      unsubscribeRuntime?.();
      unsubscribeRuntime = null;
      runtime?.dispose();
    },
  };
}
