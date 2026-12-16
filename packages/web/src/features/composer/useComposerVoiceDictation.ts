// React hook binding `ComposerVoiceDictationRuntime` to a composer surface
// (#raft-feature-flag:#24). Delegates dynamic engine loading and pre-load
// gesture/failure handling to `voiceDictationLazyHost.ts` so cold boot pays
// 0 KB for the dictation runtime and never constructs an AudioContext on paint.
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent, PointerEvent, RefObject } from "react";
import { UNSAFE_NavigationContext as NavigationContext } from "react-router-dom";
import { afterFirstScreen } from "../../boot/deferredUi";
import { requestChannelNavigation } from "../../navigation/channelSwitchGuard";
import { whenIdle } from "../../utils/whenIdle";
import { useAuthStore } from "../../store/authStore";
import {
  prefetchServerFeatureFlags,
  readServerFeatureFlag,
  subscribeServerFeatureFlags,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
} from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { usePrivacyModeState } from "../../store/usePrivacyModeState";
import { hasStoredVoiceDictationDictionaryLearning } from "../../store/voiceDictationDictionaryPurge";
import type { ComposerField } from "./composerField";
import type { ComposerVoiceDictationControlsProps } from "./ComposerVoiceDictationControls";
import type { ComposerVoiceDictationNoticeProps } from "./ComposerVoiceDictationNotice";
import type { VoiceDictationControllerDeps, VoiceDictationPhase, VoiceDictationState } from "./voiceDictationController";
import {
  hasSeenVoiceDictationAutoLearnNotice,
  markVoiceDictationAutoLearnNoticeSeen,
} from "./voiceDictationAutoLearnNotice";
import type { DictionaryLearningStorageLike } from "./voiceDictationDictionaryLearning";
import { useVoiceDictationDictionaryStore } from "./voiceDictationDictionaryStore";
import type { VoiceDictationDictionaryAddResult } from "./voiceDictationDictionaryStore";
import { useVoiceDictationAvailable } from "./voiceDictationGate";
import type { VoiceDictationGestureMode } from "./voiceDictationGesture";
import { createLazyVoiceDictationHost } from "./voiceDictationLazyHost";
import type { VoiceDictationKeyEvent } from "./voiceDictationLazyHost";
import { getSubmittedDictatedText } from "./voiceDictationOutcome";
import type { VoiceDictationOutcomeReport } from "./voiceDictationOutcome";
import { isVoiceDictationQuotaExhausted, isVoiceDictationQuotaLow } from "./voiceDictationPresentation";
import type { VoiceDictationSubmitResult } from "./voiceDictationSubmitFlush";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationMicCapture,
  VoiceDictationQuota,
  VoiceDictationTransport,
} from "./voiceDictationTransport";
import { hasUsedVoiceDictation, markVoiceDictationUsed } from "./voiceDictationUsageMarker";
import type { VoiceDictationUsageStorageLike } from "./voiceDictationUsageMarker";

export { __setVoiceDictationEngineLoaderForTest } from "./voiceDictationLazyHost";

/** Minimum spacing between focus/window-focus prewarm attempts on one composer (#wg-live:#78). */
const REUSABLE_INTENT_PREWARM_COOLDOWN_MS = 10_000;
/** Shorter cooldown after a genuine `hidden -> visible` return, since `hidden` closes warm sockets. */
const REUSABLE_VISIBILITY_RETURN_COOLDOWN_MS = 2_000;

interface DismissedQuotaWarning {
  readonly serverId: string | null;
  readonly level: "low" | "critical";
  readonly unit: "permits" | "seconds";
  readonly remaining: number;
  readonly resetsAt: string;
}

type VoiceDictationAutoLearnModule = typeof import("./voiceDictationDictionaryAutoLearn");

let cachedAutoLearnModule: VoiceDictationAutoLearnModule | null = null;
let autoLearnModulePromise: Promise<VoiceDictationAutoLearnModule> | null = null;

function loadVoiceDictationDictionaryAutoLearn(): Promise<VoiceDictationAutoLearnModule> {
  if (cachedAutoLearnModule) return Promise.resolve(cachedAutoLearnModule);
  if (!autoLearnModulePromise) {
    autoLearnModulePromise = import("./voiceDictationDictionaryAutoLearn")
      .then((mod) => {
        cachedAutoLearnModule = mod;
        return mod;
      })
      .catch((error) => {
        autoLearnModulePromise = null;
        throw error;
      });
  }
  return autoLearnModulePromise;
}

export interface UseComposerVoiceDictationOptions {
  /** The conversation whose names and recent messages help recognition; none: the fixed vocabulary only. */
  channelId?: string;
  /** Prior draft key when a pending thread adopts its durable thread ID in the same mounted composer. */
  adoptedFromChannelId?: string;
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
  postStartFocusCheckMs?: number;
  stopPostRollMs?: number;
  deadMicSilenceMs?: number;
  minRecordingMs?: number;
  durationWarningThresholdSeconds?: number;
  parallelConnect?: boolean | "auto";
  onOutcomeReport?: (report: VoiceDictationOutcomeReport) => void;
  onAddDictionaryTerm?: (term: string) => Promise<VoiceDictationDictionaryAddResult>;
  onOpenVoiceDictationSettings?: () => void;
  dictionaryLearningStorage?: DictionaryLearningStorageLike | null;
  usageStorage?: VoiceDictationUsageStorageLike | null;
  getContactHints?: (serverId: string) => readonly string[] | undefined;
  now?: () => number;
}

export interface ComposerVoiceDictationBinding {
  enabled: boolean;
  isActive: boolean;
  isSubmitFlushing: boolean;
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
  dismissInfoNotice: () => void;
  dismissLowQuota: () => void;
  retryFallback: () => void;
  discardFallback: () => void;
  handleKeyDown: (e: VoiceDictationKeyEvent) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  endOnSubmit: () => boolean;
  flushBeforeSubmit: () => VoiceDictationSubmitResult | Promise<VoiceDictationSubmitResult>;
  reportSubmitted: (sentText: string) => void;
  controlProps: ComposerVoiceDictationControlsProps;
  noticeProps: ComposerVoiceDictationNoticeProps;
}

export function useComposerVoiceDictation({
  channelId,
  adoptedFromChannelId,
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
  requestPermit,
  startMic,
  resolvePreferredMic,
  httpFallback,
  retentionTtlMs,
  slowFallbackDelayMs,
  submitFlushMaxWaitMs,
  fetch: fetchImpl,
  createWebSocket,
  reusablePool,
  opusEnv,
  holdThresholdMs,
  postStartFocusCheckMs,
  stopPostRollMs,
  deadMicSilenceMs,
  minRecordingMs,
  durationWarningThresholdSeconds,
  parallelConnect,
  onOutcomeReport,
  onAddDictionaryTerm,
  onOpenVoiceDictationSettings,
  dictionaryLearningStorage,
  usageStorage,
  getContactHints,
  now,
}: UseComposerVoiceDictationOptions): ComposerVoiceDictationBinding {
  const enabled = useVoiceDictationAvailable({ variant, allowCompact, disabled, ownerWindow });
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  const privacyMode = usePrivacyModeState();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const serverSlug = useServerStore((s) => s.current?.slug ?? null);
  // Transport optimization (no UI to hold steady): react immediately to live
  // on -> off transitions (including `server:features-changed` / focus re-reads)
  // rather than staying held on until unmount (`#wg-live:#62`, Tenny msg=7a71977b).
  const subscribeReusablePermitFlag = useCallback((listener: () => void) => {
    const unsubscribe = subscribeServerFeatureFlags(listener);
    if (serverId) void prefetchServerFeatureFlags(serverId);
    return unsubscribe;
  }, [serverId]);
  const reusablePermitFlagEnabled = useSyncExternalStore(
    subscribeReusablePermitFlag,
    () => readServerFeatureFlag(serverId, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY),
    () => false,
  );
  const navigationContext = useContext(NavigationContext);
  const dictionaryAutoLearnEligible = useVoiceDictationDictionaryStore(
    (s) => s.status === "ready" && s.userId === userId && s.settings.enabled && s.settings.autoLearnEnabled,
  );
  const dictionaryAutoLearnExplicitlyDisabled = useVoiceDictationDictionaryStore(
    (s) => s.status === "ready" && s.userId === userId && (!s.settings.enabled || !s.settings.autoLearnEnabled),
  );

  const [host] = useState(() => createLazyVoiceDictationHost({
    transport,
    requestPermit,
    startMic,
    resolvePreferredMic,
    httpFallback,
    retentionTtlMs,
    slowFallbackDelayMs,
    submitFlushMaxWaitMs,
    fetch: fetchImpl,
    createWebSocket,
    reusablePool,
    opusEnv,
    holdThresholdMs,
    maxLength,
    postStartFocusCheckMs,
    stopPostRollMs,
    deadMicSilenceMs,
    minRecordingMs,
    durationWarningThresholdSeconds,
    parallelConnect,
    now,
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

  const reusablePrewarmTarget = useMemo(
    () => (reusablePermitFlagEnabled && serverId && userId && !transport ? { serverId, userId } : null),
    [reusablePermitFlagEnabled, serverId, transport, userId],
  );

  // Load the dictation engine + pre-warm suspended AudioContext/AudioWorklet
  // (plus reusable 1h token + warm WS when `dictation_reusable_permit_v0` is ON
  // AND this browser/device has previously used voice dictation) in idle time
  // after first screen (or immediately when test DI overrides are passed).
  // Never-used pages keep 0 `/permits` + 0 warm WS on idle load and instead
  // warm on mic hover/focus/press (#wg-live:#69).
  // Deliberately omit a shared `afterFirstScreen` string key and `channelId` dep
  // so concurrent/remounted composers never overwrite each other's prewarm callback.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      const idleReusableTarget = hasUsedVoiceDictation(usageStorage) ? reusablePrewarmTarget : null;
      host.prewarm(!startMic, idleReusableTarget);
    };
    if (transport || requestPermit || startMic) {
      warm();
    } else {
      afterFirstScreen(() => {
        if (cancelled) return;
        whenIdle(warm);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [enabled, host, requestPermit, reusablePrewarmTarget, startMic, transport, usageStorage]);

  const subscribe = useCallback((listener: () => void) => host.subscribe(listener), [host]);
  const getSnapshot = useCallback(() => host.getSnapshot(), [host]);
  const { state, gestureMode, elapsedMs } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const [dismissedQuota, setDismissedQuota] = useState<DismissedQuotaWarning | null>(null);
  const [autoLearnNoticeRequestedForUserId, setAutoLearnNoticeRequestedForUserId] = useState<string | null>(null);

  // Prune >14d expired local learning buckets & >90d expired delete cooldowns
  // even when dictation or privacy mode is off (#17802).
  // Skip loading the learning chunk on cold boot when storage has no entries.
  useEffect(() => {
    if (!userId) return;
    if (!hasStoredVoiceDictationDictionaryLearning({ userId, storage: dictionaryLearningStorage })) {
      return;
    }
    let cancelled = false;
    void import("./voiceDictationDictionaryLearning").then((mod) => {
      if (cancelled) return;
      mod.pruneExpiredVoiceDictationDictionaryLearning({
        userId,
        nowMs: now ? now() : Date.now(),
        storage: dictionaryLearningStorage,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [dictionaryLearningStorage, now, userId]);

  // Lazily warm the cached personal dictionary settings + term set once per user
  // session when privacy mode allows local learning.
  useEffect(() => {
    if (!enabled || privacyMode !== "off" || !userId) return;
    void useVoiceDictationDictionaryStore.getState().ensureLoaded();
  }, [enabled, privacyMode, userId]);

  const isActive = state.phase === "starting" || state.phase === "listening";

  // Preload the post-send auto-learn diff/storage chunk once dictation actually
  // begins so candidate recording runs synchronously on message submit while
  // staying completely off the cold startup bundle.
  useEffect(() => {
    if (!isActive) return;
    void loadVoiceDictationDictionaryAutoLearn();
  }, [isActive]);
  const quota = state.quota;
  const quotaWarning = state.quotaWarning;
  const quotaUnit = quota?.unit ?? "permits";
  const visibleLowQuota = state.phase !== "error"
    && !state.fallbackNotice
    && !state.durationWarning
    && quota !== null
    && isVoiceDictationQuotaLow(quota, quotaWarning)
    && (
      dismissedQuota === null
      || dismissedQuota.serverId !== serverId
      || dismissedQuota.resetsAt !== quota.resetsAt
      || dismissedQuota.unit !== quotaUnit
      || (
        quotaWarning === "critical"
        && (dismissedQuota.level !== "critical" || quota.remaining < dismissedQuota.remaining)
      )
    )
    ? quota
    : null;

  // Clear first-time auto-learn notice without marking it seen if user switches,
  // auto-learn/the dictionary is turned off, privacy mode turns on, or a higher-priority
  // notice (error / fallback / info / lowQuota) suppresses it.
  const shouldClearAutoLearnNotice = autoLearnNoticeRequestedForUserId !== null && (
    autoLearnNoticeRequestedForUserId !== userId
    || privacyMode !== "off"
    || dictionaryAutoLearnExplicitlyDisabled
    || state.error !== null
    || state.fallbackNotice !== null
    || state.infoNotice !== null
    || visibleLowQuota !== null
  );
  if (shouldClearAutoLearnNotice) {
    setAutoLearnNoticeRequestedForUserId(null);
  }

  const maybeTriggerAutoLearnFirstUseNotice = useCallback(() => {
    if (!enabled || privacyMode !== "off" || !userId) return;
    const dictState = useVoiceDictationDictionaryStore.getState();
    if (
      dictState.status === "ready"
      && dictState.userId === userId
      && (!dictState.settings.enabled || !dictState.settings.autoLearnEnabled)
    ) {
      return;
    }
    if (hasSeenVoiceDictationAutoLearnNotice({ userId, storage: dictionaryLearningStorage })) {
      return;
    }
    const snap = host.getSnapshot().state;
    if (
      snap.error
      || snap.fallbackNotice
      || snap.durationWarning
      || snap.infoNotice
      || visibleLowQuota
    ) {
      return;
    }
    setAutoLearnNoticeRequestedForUserId(userId);
  }, [dictionaryLearningStorage, enabled, host, privacyMode, userId, visibleLowQuota]);

  const dismissAutoLearnFirstUseNotice = useCallback(() => {
    if (userId) {
      markVoiceDictationAutoLearnNoticeSeen({ userId, storage: dictionaryLearningStorage });
    }
    setAutoLearnNoticeRequestedForUserId(null);
  }, [dictionaryLearningStorage, userId]);

  const openAutoLearnSettings = useCallback(() => {
    if (userId) {
      markVoiceDictationAutoLearnNoticeSeen({ userId, storage: dictionaryLearningStorage });
    }
    setAutoLearnNoticeRequestedForUserId(null);
    if (onOpenVoiceDictationSettings) {
      onOpenVoiceDictationSettings();
      return;
    }
    const targetPath = serverSlug
      ? `/s/${encodeURIComponent(serverSlug)}/settings/voice-dictation`
      : "/settings/voice-dictation";
    const navigator = navigationContext?.navigator;
    if (navigator && typeof navigator.push === "function") {
      requestChannelNavigation(targetPath, () => {
        navigator.push(targetPath);
      });
    }
  }, [dictionaryLearningStorage, navigationContext, onOpenVoiceDictationSettings, serverSlug, userId]);

  // Reset active dictation whenever switching channels or toggling gate off,
  // except when an idle pending-thread composer adopts its newly-created thread ID
  // (matching MessageInput's authoritative `migrateDraftFromChannelId` identity).
  const prevScopeRef = useRef<{ channelId: string | undefined; enabled: boolean }>({ channelId, enabled });
  useEffect(() => {
    const prev = prevScopeRef.current;
    prevScopeRef.current = { channelId, enabled };
    if (prev.channelId === channelId && prev.enabled === enabled) return;
    const isPendingThreadAdoption = prev.enabled === enabled
      && typeof adoptedFromChannelId === "string"
      && prev.channelId === adoptedFromChannelId
      && channelId !== adoptedFromChannelId;
    if (isPendingThreadAdoption && host.getSnapshot().state.phase === "idle") {
      return;
    }
    host.resetSession();
  }, [adoptedFromChannelId, channelId, enabled, host]);

  useEffect(() => () => {
    host.dispose();
  }, [host]);

  const markAndPrewarmOnStart = useCallback(() => {
    markVoiceDictationUsed(usageStorage);
    if (reusablePrewarmTarget) {
      host.prewarm(false, reusablePrewarmTarget);
    }
  }, [host, reusablePrewarmTarget, usageStorage]);

  const handlePointerDown = useCallback((e: PointerEvent<HTMLButtonElement>) => {
    // Keep focus inside the textarea so the caret/selection stays untouched.
    e.preventDefault();
    const prevPhase = host.getSnapshot().state.phase;
    const wasActive = prevPhase === "starting" || prevPhase === "listening";
    const claimed = host.handlePointerDown(
      { button: e.button, pointerId: e.pointerId, isPrimary: e.isPrimary },
      { serverId, userId, reusablePermitEnabled: reusablePermitFlagEnabled, channelId, ownerWindow },
    );
    if (claimed) {
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic pointer events or browsers without capture still use window listeners.
      }
      const nextPhase = host.getSnapshot().state.phase;
      if (!wasActive && (nextPhase === "starting" || nextPhase === "listening")) {
        markAndPrewarmOnStart();
        maybeTriggerAutoLearnFirstUseNotice();
      }
    }
  }, [channelId, host, markAndPrewarmOnStart, maybeTriggerAutoLearnFirstUseNotice, ownerWindow, reusablePermitFlagEnabled, serverId, userId]);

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
    const prevPhase = host.getSnapshot().state.phase;
    const wasActive = prevPhase === "starting" || prevPhase === "listening";
    host.handleClick(
      { serverId, userId, reusablePermitEnabled: reusablePermitFlagEnabled, channelId, ownerWindow },
      e ? { detail: e.detail } : undefined,
    );
    const nextPhase = host.getSnapshot().state.phase;
    if (!wasActive && (nextPhase === "starting" || nextPhase === "listening")) {
      markAndPrewarmOnStart();
      maybeTriggerAutoLearnFirstUseNotice();
    }
  }, [channelId, host, markAndPrewarmOnStart, maybeTriggerAutoLearnFirstUseNotice, ownerWindow, reusablePermitFlagEnabled, serverId, userId]);

  const cancel = useCallback(() => {
    host.cancel();
  }, [host]);

  const dismissError = useCallback(() => {
    host.clearError();
  }, [host]);

  const dismissInfoNotice = useCallback(() => {
    host.clearInfoNotice();
  }, [host]);

  const retryFallback = useCallback(() => {
    host.retryFallback("manual");
  }, [host]);

  const discardFallback = useCallback(() => {
    host.discardFallback("manual");
  }, [host]);

  const dismissLowQuota = useCallback(() => {
    const snap = host.getSnapshot().state;
    if (!snap.quota || snap.quotaWarning === "none") {
      return;
    }
    setDismissedQuota({
      serverId,
      level: snap.quotaWarning,
      unit: snap.quota.unit ?? "permits",
      remaining: snap.quota.remaining,
      resetsAt: snap.quota.resetsAt,
    });
  }, [host, serverId]);

  const onCompositionStart = useCallback(() => {
    host.onCompositionStart();
  }, [host]);

  const onCompositionEnd = useCallback(() => {
    host.onCompositionEnd();
    onAfterCompositionEnd?.();
  }, [host, onAfterCompositionEnd]);

  const endOnSubmit = useCallback(() => host.endActiveSession(), [host]);
  const flushBeforeSubmit = useCallback(() => host.flushBeforeSubmit(), [host]);

  const reportSubmitted = useCallback((sentText: string) => {
    const prevTarget = host.getSnapshot().state.recentFeedbackTarget;
    host.reportSubmitted(sentText);
    const nextTarget = host.getSnapshot().state.recentFeedbackTarget;
    if (!nextTarget || nextTarget === prevTarget || nextTarget.abandoned) {
      return;
    }

    const dictatedText = getSubmittedDictatedText(nextTarget);
    const dictState = useVoiceDictationDictionaryStore.getState();
    if (
      !enabled
      || !dictatedText
      || privacyMode !== "off"
      || !userId
      || !serverId
      || dictState.status !== "ready"
      || dictState.userId !== userId
      || !dictState.settings.enabled
      || !dictState.settings.autoLearnEnabled
    ) {
      return;
    }

    // Silent auto-learning (#wg-live:#53): use the module preloaded during
    // dictation synchronously on submit (or lazy-load on first submit fallback).
    const autoLearnParams = {
      dictatedText,
      sentText,
      userId,
      serverId,
      now,
      dictionaryLearningStorage,
      onAddDictionaryTerm,
      isStillEnabled: () => enabledRef.current,
      onAutoLearnDisabled: (disabledUserId: string) => {
        setAutoLearnNoticeRequestedForUserId((prev) => (prev === disabledUserId ? null : prev));
      },
    };
    if (cachedAutoLearnModule) {
      void cachedAutoLearnModule.runVoiceDictationDictionaryAutoLearn(autoLearnParams);
    } else {
      void loadVoiceDictationDictionaryAutoLearn().then((mod) =>
        mod.runVoiceDictationDictionaryAutoLearn(autoLearnParams),
      );
    }
  }, [dictionaryLearningStorage, enabled, host, now, onAddDictionaryTerm, privacyMode, serverId, userId]);

  const visibleAutoLearnFirstUseNotice = autoLearnNoticeRequestedForUserId !== null
    && autoLearnNoticeRequestedForUserId === userId
    && privacyMode === "off"
    && dictionaryAutoLearnEligible
    && !state.error
    && !state.fallbackNotice
    && !state.durationWarning
    && !state.infoNotice
    && !visibleLowQuota
    && !hasSeenVoiceDictationAutoLearnNotice({ userId, storage: dictionaryLearningStorage });

  const quotaExhausted = isVoiceDictationQuotaExhausted(state.error, quota);
  const quotaResetsAt = (state.error?.code === "quota_exceeded" ? state.error.quota?.resetsAt : undefined)
    ?? quota?.resetsAt;

  // For returning dictation users (`hasUsedVoiceDictation`), re-warm ONLY the
  // Raft v3 reusable WebSocket (never Soniox — upstream starts only on `start`
  // when pressed; unused warm WS closes automatically at 50s client / 60s
  // server without renewing) when the composer field gains focus or Raft
  // returns to the foreground (#wg-live:#78). Never-used browsers remain at
  // 0 `/permits` + 0 warm WS (#wg-live:#69).
  useEffect(() => {
    if (!enabled || quotaExhausted || !reusablePrewarmTarget || !ownerWindow) return;
    const ownerDocument = ownerWindow.document;
    if (!ownerDocument) return;

    let lastIntentPrewarmAt = -Infinity;
    let wasHidden = ownerDocument.visibilityState === "hidden";

    const maybeWarm = (cooldownMs: number) => {
      if (!enabledRef.current) return;
      if (ownerDocument.visibilityState === "hidden") return;
      if (ownerWindow.navigator?.onLine === false) return;
      if (host.getSnapshot().state.phase !== "idle") return;
      if (!hasUsedVoiceDictation(usageStorage)) return;
      const currentNow = now ? now() : Date.now();
      if (currentNow - lastIntentPrewarmAt < cooldownMs) return;
      lastIntentPrewarmAt = currentNow;
      host.prewarm(false, reusablePrewarmTarget);
    };

    const onFocusIn = (event: FocusEvent) => {
      const field = fieldRef.current;
      if (!field || !field.isEditable()) return;
      const target = event.target;
      const isFieldTarget = target === field.element
        || field.hasFocus()
        || (target !== null && typeof (target as Node).nodeType === "number" && field.element.contains(target as Node));
      if (isFieldTarget) {
        maybeWarm(REUSABLE_INTENT_PREWARM_COOLDOWN_MS);
      }
    };

    const onVisibilityChange = () => {
      if (ownerDocument.visibilityState === "hidden") {
        wasHidden = true;
        return;
      }
      if (ownerDocument.visibilityState === "visible" && wasHidden) {
        wasHidden = false;
        if (fieldRef.current?.isEditable()) {
          maybeWarm(REUSABLE_VISIBILITY_RETURN_COOLDOWN_MS);
        }
      }
    };

    const onWindowFocus = () => {
      if (ownerDocument.visibilityState === "hidden") return;
      if (fieldRef.current?.isEditable()) {
        maybeWarm(REUSABLE_INTENT_PREWARM_COOLDOWN_MS);
      }
    };

    ownerDocument.addEventListener("focusin", onFocusIn);
    ownerDocument.addEventListener("visibilitychange", onVisibilityChange);
    ownerWindow.addEventListener("focus", onWindowFocus);
    return () => {
      ownerDocument.removeEventListener("focusin", onFocusIn);
      ownerDocument.removeEventListener("visibilitychange", onVisibilityChange);
      ownerWindow.removeEventListener("focus", onWindowFocus);
    };
  }, [enabled, fieldRef, host, now, ownerWindow, quotaExhausted, reusablePrewarmTarget, usageStorage]);

  const handleKeyDown = useCallback((e: VoiceDictationKeyEvent): boolean => {
    const prevPhase = host.getSnapshot().state.phase;
    const wasActive = prevPhase === "starting" || prevPhase === "listening";
    const handled = host.handleKeyDown(e, {
      enabled,
      quotaExhausted,
      ctx: { serverId, userId, reusablePermitEnabled: reusablePermitFlagEnabled, channelId, ownerWindow },
    });
    if (handled) {
      const nextPhase = host.getSnapshot().state.phase;
      if (!wasActive && (nextPhase === "starting" || nextPhase === "listening")) {
        markAndPrewarmOnStart();
        maybeTriggerAutoLearnFirstUseNotice();
      }
    }
    return handled;
  }, [channelId, enabled, host, markAndPrewarmOnStart, maybeTriggerAutoLearnFirstUseNotice, ownerWindow, quotaExhausted, reusablePermitFlagEnabled, serverId, userId]);

  const handlePointerEnter = useCallback(() => {
    if (!enabled || (!isActive && quotaExhausted)) return;
    host.prewarm(!startMic, reusablePrewarmTarget);
  }, [enabled, host, isActive, quotaExhausted, reusablePrewarmTarget, startMic]);

  const handleFocus = handlePointerEnter;

  const controlProps = useMemo<ComposerVoiceDictationControlsProps>(() => ({
    phase: state.phase,
    gestureMode,
    audioLevel: state.audioLevel,
    elapsedMs,
    quotaExhausted,
    quotaResetsAt,
    onPointerEnter: handlePointerEnter,
    onFocus: handleFocus,
    onPointerDown: handlePointerDown,
    onPointerUp: handlePointerUp,
    onPointerCancel: handlePointerCancel,
    onClick: handleClick,
  }), [elapsedMs, gestureMode, handleClick, handleFocus, handlePointerCancel, handlePointerDown, handlePointerEnter, handlePointerUp, quotaExhausted, quotaResetsAt, state.audioLevel, state.phase]);

  const noticeProps = useMemo<ComposerVoiceDictationNoticeProps>(() => ({
    error: state.error,
    infoNotice: state.infoNotice,
    lowQuota: visibleLowQuota,
    durationWarning: state.durationWarning,
    fallbackNotice: state.fallbackNotice,
    onDismissError: dismissError,
    onDismissInfoNotice: dismissInfoNotice,
    onDismissLowQuota: dismissLowQuota,
    onRetryFallback: retryFallback,
    onDiscardFallback: discardFallback,
    autoLearnFirstUseNotice: visibleAutoLearnFirstUseNotice,
    onDismissAutoLearnFirstUseNotice: dismissAutoLearnFirstUseNotice,
    onOpenAutoLearnSettings: openAutoLearnSettings,
  }), [discardFallback, dismissAutoLearnFirstUseNotice, dismissError, dismissInfoNotice, dismissLowQuota, openAutoLearnSettings, retryFallback, state.durationWarning, state.error, state.fallbackNotice, state.infoNotice, visibleAutoLearnFirstUseNotice, visibleLowQuota]);

  return {
    enabled,
    isActive,
    isSubmitFlushing: state.isSubmitFlushing,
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
    dismissInfoNotice,
    dismissLowQuota,
    retryFallback,
    discardFallback,
    handleKeyDown,
    onCompositionStart,
    onCompositionEnd,
    endOnSubmit,
    flushBeforeSubmit,
    reportSubmitted,
    controlProps,
    noticeProps,
  };
}
