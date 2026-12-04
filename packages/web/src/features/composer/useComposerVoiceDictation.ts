// React hook binding `ComposerVoiceDictationRuntime` to a composer surface
// (#raft-feature-flag:#24). Delegates dynamic engine loading and pre-load
// gesture/failure handling to `voiceDictationLazyHost.ts` so cold boot pays
// 0 KB for the dictation runtime and never constructs an AudioContext on paint.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { MouseEvent, PointerEvent, RefObject } from "react";
import { afterFirstScreen } from "../../boot/deferredUi";
import type { VoiceDictationFeedbackRequest } from "@botiverse/raft-shared";
import { useServerFeatureFlag, VOICE_FEEDBACK_SAMPLE_FLAG_KEY } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { usePrivacyModeState } from "../../store/usePrivacyModeState";
import type { ComposerField } from "./composerField";
import type { ComposerVoiceDictationControlsProps } from "./ComposerVoiceDictationControls";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationNotice";
import type { VoiceDictationPhase, VoiceDictationState } from "./voiceDictationController";
import { useVoiceDictationAvailable } from "./voiceDictationGate";
import type { VoiceDictationGestureMode } from "./voiceDictationGesture";
import { createLazyVoiceDictationHost } from "./voiceDictationLazyHost";
import type { VoiceDictationKeyEvent } from "./voiceDictationLazyHost";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "./voiceDictationMic";
import { submitVoiceDictationFeedback } from "./voiceDictationOutcome";
import type { VoiceDictationOutcomeReport } from "./voiceDictationOutcome";
import { isVoiceDictationQuotaExhausted, isVoiceDictationQuotaLow } from "./voiceDictationPresentation";
import type { VoiceDictationQuota, VoiceDictationTransport } from "./voiceDictationTransport";

export { __setVoiceDictationEngineLoaderForTest } from "./voiceDictationLazyHost";

const CRITICAL_LOW_QUOTA_PERMITS = 4;

export interface UseComposerVoiceDictationOptions {
  /** The conversation whose names and recent messages help recognition; none: the fixed vocabulary only. */
  channelId?: string;
  variant?: "full" | "compact";
  /** A compact box that takes dictation on purpose (voiceDictationGate `allowCompact`). */
  allowCompact?: boolean;
  disabled?: boolean;
  maxLength?: number;
  /** The active composer field. */
  fieldRef: RefObject<ComposerField | null>;
  getValue: () => string;
  syncComposerValue: (nextValue: string, caret: number) => void;
  onAfterCompositionEnd?: () => void;
  ownerWindow?: Window;
  /** Optional DI overrides for deterministic tests. */
  transport?: VoiceDictationTransport;
  startMic?: (options: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  holdThresholdMs?: number;
  postStartFocusCheckMs?: number;
  submitFinalWaitMs?: number;
  stopPostRollMs?: number;
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  onSubmitFeedback?: (serverId: string, payload: VoiceDictationFeedbackRequest) => Promise<void>;
  getContactHints?: (serverId: string) => readonly string[] | undefined;
}

export interface ComposerVoiceDictationBinding {
  enabled: boolean;
  isActive: boolean;
  awaitingSubmitFinal: boolean;
  phase: VoiceDictationPhase;
  gestureMode: VoiceDictationGestureMode;
  state: VoiceDictationState;
  lowQuota: VoiceDictationQuota | null;
  handlePointerDown: (e: PointerEvent<HTMLButtonElement>) => void;
  handlePointerUp: (e: PointerEvent<HTMLButtonElement>) => void;
  handlePointerCancel: (e: PointerEvent<HTMLButtonElement>) => void;
  handleClick: (e?: MouseEvent<HTMLButtonElement>) => void;
  cancel: () => void;
  dismissError: () => void;
  dismissLowQuota: () => void;
  handleKeyDown: (e: VoiceDictationKeyEvent) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  waitForPendingFinal: () => Promise<boolean> | false | null;
  endOnSubmit: () => boolean;
  reportSubmitted: (sentText: string) => void;
  controlProps: ComposerVoiceDictationControlsProps;
  noticeProps: ComposerVoiceDictationNoticeProps;
}

export function useComposerVoiceDictation({
  channelId,
  variant = "full",
  allowCompact = false,
  disabled = false,
  maxLength,
  fieldRef,
  getValue,
  syncComposerValue,
  onAfterCompositionEnd,
  ownerWindow = typeof window !== "undefined" ? window : undefined,
  transport,
  startMic,
  holdThresholdMs,
  postStartFocusCheckMs,
  submitFinalWaitMs,
  stopPostRollMs,
  onOutcomeReport,
  onSubmitFeedback = submitVoiceDictationFeedback,
  getContactHints,
}: UseComposerVoiceDictationOptions): ComposerVoiceDictationBinding {
  const enabled = useVoiceDictationAvailable({ variant, allowCompact, disabled, ownerWindow });
  const sampleFeedbackEnabled = useServerFeatureFlag(VOICE_FEEDBACK_SAMPLE_FLAG_KEY).enabled;
  const privacyMode = usePrivacyModeState();
  const serverId = useServerStore((s) => s.current?.id ?? null);

  const [host] = useState(() => createLazyVoiceDictationHost({
    transport,
    startMic,
    holdThresholdMs,
    maxLength,
    postStartFocusCheckMs,
    submitFinalWaitMs,
    stopPostRollMs,
    onOutcomeReport,
    getContactHints,
  }));

  // Keep the imperative runtime's composer bridge pointing at the latest callbacks.
  useEffect(() => {
    host.setBridge({
      getInput: () => fieldRef.current,
      getValue,
      syncComposerValue,
    });
  }, [getValue, host, fieldRef, syncComposerValue]);

  // Load the dictation engine + pre-warm suspended AudioContext/AudioWorklet
  // after first screen (or immediately when test DI overrides are passed).
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      host.prewarm(!startMic);
    };
    if (transport || startMic) {
      warm();
    } else {
      afterFirstScreen(warm, `voice-dictation-prewarm:${channelId}`);
    }
    return () => {
      cancelled = true;
    };
  }, [channelId, enabled, host, startMic, transport]);

  const subscribe = useCallback((listener: () => void) => host.subscribe(listener), [host]);
  const getSnapshot = useCallback(() => host.getSnapshot(), [host]);
  const { state, gestureMode, elapsedMs } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const [dismissedQuotaAt, setDismissedQuotaAt] = useState<number | null>(null);

  // Reset active dictation whenever switching channels, toggling gate off, or unmounting.
  useEffect(() => () => {
    host.resetSession();
  }, [channelId, enabled, host]);

  useEffect(() => () => {
    host.dispose();
  }, [host]);

  const handlePointerDown = useCallback((e: PointerEvent<HTMLButtonElement>) => {
    // Keep focus inside the textarea so the caret/selection stays untouched.
    e.preventDefault();
    const claimed = host.handlePointerDown(
      { button: e.button, pointerId: e.pointerId, isPrimary: e.isPrimary },
      { serverId, channelId, ownerWindow },
    );
    if (claimed) {
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic pointer events or browsers without capture still use window listeners.
      }
    }
  }, [channelId, host, ownerWindow, serverId]);

  const handlePointerUp = useCallback((e: PointerEvent<HTMLButtonElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Best-effort release.
    }
    host.handlePointerUp(e.pointerId);
  }, [host]);

  const handlePointerCancel = useCallback((e: PointerEvent<HTMLButtonElement>) => {
    host.handlePointerCancel(e.pointerId);
  }, [host]);

  const handleClick = useCallback((e?: MouseEvent<HTMLButtonElement>) => {
    host.handleClick({ serverId, channelId, ownerWindow }, e ? { detail: e.detail } : undefined);
  }, [channelId, host, ownerWindow, serverId]);

  const cancel = useCallback(() => {
    host.cancel();
  }, [host]);

  const dismissError = useCallback(() => {
    host.clearError();
  }, [host]);

  const dismissLowQuota = useCallback(() => {
    setDismissedQuotaAt(host.getSnapshot().state.quota?.remaining ?? null);
  }, [host]);

  const handleKeyDown = useCallback((e: VoiceDictationKeyEvent): boolean => host.handleKeyDown(e), [host]);

  const onCompositionStart = useCallback(() => {
    host.onCompositionStart();
  }, [host]);

  const onCompositionEnd = useCallback(() => {
    host.onCompositionEnd();
    onAfterCompositionEnd?.();
  }, [host, onAfterCompositionEnd]);

  const waitForPendingFinal = useCallback(() => host.waitForPendingFinal(), [host]);

  const endOnSubmit = useCallback(() => host.endActiveSession(), [host]);

  const reportSubmitted = useCallback((sentText: string) => {
    host.reportSubmitted(sentText);
  }, [host]);

  const dismissFeedback = useCallback(() => {
    host.dismissFeedbackTarget();
  }, [host]);

  const submitFeedback = useCallback(async (payload: VoiceDictationFeedbackRequest) => {
    const target = host.getSnapshot().state.recentFeedbackTarget;
    if (!target) return;
    await onSubmitFeedback(target.serverId, payload);
  }, [host, onSubmitFeedback]);

  const isActive = state.phase === "starting" || state.phase === "listening";
  const awaitingSubmitFinal = state.awaitingSubmitFinal;
  const quota = state.quota;
  const criticalLowThreshold = quota?.unit === "seconds" ? 120 : CRITICAL_LOW_QUOTA_PERMITS;
  const visibleLowQuota = state.phase !== "error"
    && quota !== null
    && isVoiceDictationQuotaLow(quota)
    && (
      dismissedQuotaAt === null
      || (quota.remaining <= criticalLowThreshold && quota.remaining < dismissedQuotaAt)
    )
    ? quota
    : null;
  const visibleFeedbackTarget = privacyMode === "off" && sampleFeedbackEnabled && !state.error && !isActive
    ? state.recentFeedbackTarget
    : null;

  const quotaExhausted = isVoiceDictationQuotaExhausted(state.error, quota);
  const quotaResetsAt = (state.error?.code === "quota_exceeded" ? state.error.quota?.resetsAt : undefined)
    ?? quota?.resetsAt;

  const controlProps = useMemo<ComposerVoiceDictationControlsProps>(() => ({
    phase: state.phase,
    gestureMode,
    audioLevel: state.audioLevel,
    elapsedMs,
    quotaExhausted,
    quotaResetsAt,
    onPointerDown: handlePointerDown,
    onPointerUp: handlePointerUp,
    onPointerCancel: handlePointerCancel,
    onClick: handleClick,
  }), [elapsedMs, gestureMode, handleClick, handlePointerCancel, handlePointerDown, handlePointerUp, quotaExhausted, quotaResetsAt, state.audioLevel, state.phase]);

  const noticeProps = useMemo<ComposerVoiceDictationNoticeProps>(() => ({
    error: state.error,
    lowQuota: visibleLowQuota,
    onDismissError: dismissError,
    onDismissLowQuota: dismissLowQuota,
    feedbackTarget: visibleFeedbackTarget,
    onDismissFeedback: dismissFeedback,
    onSubmitFeedback: submitFeedback,
  }), [dismissError, dismissFeedback, dismissLowQuota, state.error, submitFeedback, visibleFeedbackTarget, visibleLowQuota]);

  return {
    enabled,
    isActive,
    awaitingSubmitFinal,
    phase: state.phase,
    gestureMode,
    state,
    lowQuota: visibleLowQuota,
    handlePointerDown,
    handlePointerUp,
    handlePointerCancel,
    handleClick,
    cancel,
    dismissError,
    dismissLowQuota,
    handleKeyDown,
    onCompositionStart,
    onCompositionEnd,
    waitForPendingFinal,
    endOnSubmit,
    reportSubmitted,
    controlProps,
    noticeProps,
  };
}
