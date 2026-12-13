// Pure SDK-to-Raft bridge helpers for `VoiceDictationController` (#wg-live:#50):
// adapts optional legacy test transports, merges `@holtjs/live/dictation`
// summaries into Raft telemetry metrics, normalizes user-facing error codes
// (protecting `http_fallback_disabled` from hiding the mic), and resolves
// quota-exhausted error state. Loaded strictly inside the lazy engine chunk.
import { createDictationClient, DictationMicError, startDictationMicCapture } from "@holtjs/live/dictation";
import type {
  DictationClient,
  DictationClientCallbacks,
  DictationDurationWarning,
  DictationError,
  DictationErrorContext,
  DictationFallbackState,
  DictationHttpFallbackResult,
  DictationPermitRequester,
  DictationReusablePool,
  DictationSessionMeta,
  DictationSessionSummary,
  DictationStartContext,
  DictationTransport,
  StartDictationMicOptions,
} from "@holtjs/live/dictation";
import { useAuthStore } from "../../store/authStore";
import type { VoiceDictationSessionSummary } from "../../utils/voiceDictationTrace";
import {
  allowInsecureLocalhostDictationEndpoint,
  createRaftDictationPermitRequester,
  hasRaftDictationCallerContext,
} from "./voiceDictationDirectPermit";
import type { DictationStartMicTarget } from "./voiceDictationMicPreferences";
import {
  buildVoiceDictationReusableScopeKey,
  getSharedVoiceDictationReusablePool,
} from "./voiceDictationReusablePool";
import { clearSlowFallbackTimer, exitDictationFinishingPhase, hasFallbackUserDiverged } from "./voiceDictationSessionHandle";
import type {
  DictationSessionHandle,
  VoiceDictationControllerDeps,
  VoiceDictationStartRequest,
  VoiceDictationState,
} from "./voiceDictationSessionHandle";
import { recordTranscriptSnapshot } from "./voiceDictationOutcome";
import { recordConnectStageTimings, recordFinalSessionMetrics } from "./voiceDictationSessionMetrics";
import type { DictationTextEdit, VoiceDictationTextSession } from "./voiceDictationText";
import type {
  VoiceDictationError,
  VoiceDictationFallbackNotice,
  VoiceDictationMicCapture,
  VoiceDictationTransport,
} from "./voiceDictationTransport";

/** Map normalized Raft composer caller context into a dictation v3 `{ deck: "start" }` `context` object. */
export function buildRaftDictationStartContext(
  callerContext: { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] },
): DictationStartContext | undefined {
  const ctx: DictationStartContext = {};
  let hasField = false;
  if (callerContext.draftBefore) {
    ctx.draft_before = callerContext.draftBefore;
    hasField = true;
  }
  if (callerContext.draftAfter) {
    ctx.draft_after = callerContext.draftAfter;
    hasField = true;
  }
  if (callerContext.contactHints && callerContext.contactHints.length > 0) {
    ctx.contact_hints = [...callerContext.contactHints];
    hasField = true;
  }
  return hasField ? ctx : undefined;
}

/** Build `client.start(...)` params for a Raft dictation session (mode, language, refine, context, preferred mic). */
export function buildRaftDictationClientStartParams(input: {
  session: DictationSessionHandle;
  request: VoiceDictationStartRequest;
  callerContext: { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] };
  micTarget: DictationStartMicTarget;
}): Parameters<DictationClient["start"]>[0] {
  const { session, request, callerContext, micTarget } = input;
  const startContext = buildRaftDictationStartContext(callerContext);
  return {
    mode: session.settledStartMode ?? session.startModePromise ?? session.metrics.mode,
    ...(request.language ? { language: request.language } : {}),
    refine: request.refine ?? "both",
    hasCallerContext: hasRaftDictationCallerContext(callerContext),
    ...(startContext ? { startContext } : {}),
    ...(micTarget.kind === "preferred" ? { audioConstraints: { deviceId: { exact: micTarget.deviceId } } } : {}),
  };
}

/** Instantiate a configured `@holtjs/live/dictation` client for one Raft dictation session. */
export function createRaftDictationSdkClient(options: {
  deps: VoiceDictationControllerDeps;
  workletUrl: string;
  httpFallback: boolean;
  deadMicSilenceMs: number;
  minRecordingMs: number;
  durationWarningThresholdSeconds: number;
  request: VoiceDictationStartRequest;
  callerContext: { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] };
  now: () => number;
  startMic: (micOptions: StartDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  callbacks: DictationClientCallbacks;
  isSessionActive: () => boolean;
  onActiveServerFinished: () => void;
}): DictationClient {
  const {
    deps, workletUrl, httpFallback, deadMicSilenceMs, minRecordingMs,
    durationWarningThresholdSeconds, request, callerContext, now, startMic, callbacks,
  } = options;
  const permitContext = {
    serverId: request.serverId,
    ...(request.channelId ? { channelId: request.channelId } : {}),
    ...callerContext,
  };
  const requestPermit: DictationPermitRequester = deps.requestPermit
    ? (params) => deps.requestPermit!(params, permitContext)
    : createRaftDictationPermitRequester(permitContext);
  const transport = deps.transport
    ? adaptLegacyVoiceDictationTransport({
        transport: deps.transport,
        request,
        callerContext,
        isSessionActive: options.isSessionActive,
        onActiveServerFinished: options.onActiveServerFinished,
      })
    : undefined;
  let reusablePool: DictationReusablePool | undefined;
  let reusableScopeKey: string | undefined;
  if (!transport && (deps.reusablePool || request.reusablePermitEnabled)) {
    const userId = request.userId ?? useAuthStore.getState().user?.id ?? null;
    if (userId) {
      if (deps.reusablePool) {
        reusablePool = deps.reusablePool;
        reusableScopeKey = buildVoiceDictationReusableScopeKey(request.serverId, userId);
      } else {
        const managed = getSharedVoiceDictationReusablePool();
        reusablePool = managed.pool;
        reusableScopeKey = managed.trackScope(request.serverId, userId);
      }
    }
  }
  return createDictationClient({
    workletUrl,
    requestPermit,
    httpFallback,
    deadMicSilenceMs,
    minRecordingMs,
    durationWarningThresholdSeconds,
    allowInsecureLocalhost: allowInsecureLocalhostDictationEndpoint(),
    ...(reusablePool && reusableScopeKey ? { reusablePool, reusableScopeKey } : {}),
    ...(deps.retentionTtlMs !== undefined ? { retentionTtlMs: deps.retentionTtlMs } : {}),
    ...(deps.stopPostRollMs !== undefined ? { stopPostRollMs: deps.stopPostRollMs } : {}),
    ...(deps.parallelConnect !== undefined ? { parallelConnect: deps.parallelConnect } : {}),
    ...(transport ? { transport } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
    ...(deps.opusEnv !== undefined ? { opusEnv: deps.opusEnv } : {}),
    now,
    startMic,
    callbacks,
  });
}

/** Wrap a test-injected `VoiceDictationTransport` into `@holtjs/live/dictation`'s `DictationTransport`. */
function adaptLegacyVoiceDictationTransport(options: {
  transport: VoiceDictationTransport;
  request: VoiceDictationStartRequest;
  callerContext: { draftBefore?: string; draftAfter?: string; contactHints?: readonly string[] };
  isSessionActive: () => boolean;
  onActiveServerFinished: () => void;
}): DictationTransport {
  const { transport, request, callerContext, isSessionActive, onActiveServerFinished } = options;
  return {
    connect: (params, callbacks) => transport.connect(
      {
        serverId: request.serverId,
        channelId: request.channelId,
        sampleRate: params.sampleRate,
        language: params.language,
        refine: params.refine,
        mode: params.mode,
        ...callerContext,
        signal: params.signal,
      },
      {
        onReady: callbacks.onReady,
        onSessionMeta: callbacks.onSessionMeta,
        onConnectTimings: callbacks.onConnectTimings,
        onClientPolicy: callbacks.onClientPolicy,
        onWireAudioSent: callbacks.onWireAudioSent,
        onPartial: (text) => callbacks.onPartial?.(text),
        onFinal: (text, id) => callbacks.onFinal?.(text, id),
        onRefined: callbacks.onRefined,
        onSnapshot: callbacks.onSnapshot,
        onQuota: callbacks.onQuota,
        onFinished: () => {
          if (isSessionActive()) {
            onActiveServerFinished();
          } else {
            callbacks.onFinished({ reason: "done" });
          }
        },
        onError: callbacks.onError,
      },
    ),
  };
}

/** Record successful HTTP fallback result telemetry into the session metrics. */
export function applyFallbackResultToMetrics(
  session: DictationSessionHandle,
  result: DictationHttpFallbackResult,
): void {
  session.sessionId = result.sessionId;
  session.metrics.transport = "http_fallback";
  session.metrics.fallbackReason = result.reason;
  session.metrics.fallbackAttempt = result.attempt;
  session.metrics.fallbackResult = "ok";
  session.metrics.releaseToTextMs = result.releaseToTextMs;
  session.metrics.bufferedMs = result.bufferedMs;
  session.metrics.wireAudioBytes = result.wireAudioBytes;
  session.metrics.usedFallback = result.usedFallbackUrl;
}

/** Record terminal fallback expiry or user-edit discard telemetry into session metrics. */
export function applyFallbackTerminalToMetrics(
  session: DictationSessionHandle,
  result: "expired" | "discarded_user_edited",
  info: {
    bufferedMs: number;
    metrics: {
      fallbackReason: VoiceDictationSessionSummary["fallbackReason"];
      fallbackAttempt: VoiceDictationSessionSummary["fallbackAttempt"];
    };
  },
): void {
  session.metrics.transport = "http_fallback";
  session.metrics.fallbackReason = info.metrics.fallbackReason ?? session.metrics.fallbackReason;
  session.metrics.fallbackAttempt = info.metrics.fallbackAttempt ?? session.metrics.fallbackAttempt;
  session.metrics.fallbackResult = result;
  session.metrics.releaseToTextMs = null;
  session.metrics.bufferedMs = info.bufferedMs;
}

/** Record SDK `onSessionMeta` updates into Raft's session handle & metrics. */
export function applySessionMetaToHandle(
  session: DictationSessionHandle,
  meta: DictationSessionMeta,
): void {
  if (meta.sessionId) session.sessionId = meta.sessionId;
  if (meta.streamUrlSource) session.metrics.streamUrlSource = meta.streamUrlSource;
  if (meta.usedFallback !== undefined) session.metrics.usedFallback = meta.usedFallback;
  if (meta.audioCodec) session.metrics.audioCodec = meta.audioCodec;
  if (meta.transport) session.metrics.transport = meta.transport;
  if (meta.connectMode) session.metrics.connectMode = meta.connectMode;
}

/** Merge `@holtjs/live/dictation` `onFinished` summary fields into Raft's per-session metrics. */
export function mergeSdkSummaryIntoMetrics(
  session: DictationSessionHandle,
  summary: DictationSessionSummary,
): void {
  session.metrics.transport = summary.transport;
  if (summary.fallbackReason !== null) session.metrics.fallbackReason = summary.fallbackReason;
  if (summary.fallbackAttempt !== null) session.metrics.fallbackAttempt = summary.fallbackAttempt;
  if (session.metrics.fallbackResult !== "discarded_user_edited") {
    session.metrics.fallbackResult = summary.fallbackResult;
  }
  if (summary.releaseToTextMs !== null && summary.transport === "http_fallback") {
    session.metrics.releaseToTextMs = summary.releaseToTextMs;
  }
  if (summary.bufferedMs !== null) session.metrics.bufferedMs = summary.bufferedMs;
  session.metrics.audioCodec = summary.audioCodec;
  if (summary.wireAudioBytes > session.metrics.wireAudioBytes) {
    session.metrics.wireAudioBytes = summary.wireAudioBytes;
  }
  session.metrics.usedFallback = summary.usedFallbackUrl;
  if (summary.sessionId) session.sessionId = summary.sessionId;
  if (summary.connectMode) session.metrics.connectMode = summary.connectMode;
  if (summary.micFailedAfterConnect) session.metrics.micFailedAfterConnect = true;
  recordConnectStageTimings(session.metrics, summary.connectTimings);
}

/** Whether `StartDictationMicOptions` carries an explicit preferred microphone constraint. */
export function hasExplicitMicDeviceConstraint(
  options: Pick<StartDictationMicOptions, "deviceId" | "audioConstraints">,
): boolean {
  if (typeof options.deviceId === "string" && options.deviceId.trim().length > 0) return true;
  return options.audioConstraints?.deviceId !== undefined;
}

/** Return a copy of `StartDictationMicOptions` stripped of any preferred `deviceId` constraint (system default). */
export function stripMicDeviceConstraint(options: StartDictationMicOptions): StartDictationMicOptions {
  const { deviceId: _droppedDeviceId, audioConstraints, ...rest } = options;
  if (!audioConstraints) return rest;
  const { deviceId: _droppedConstraintDeviceId, ...otherConstraints } = audioConstraints;
  if (Object.keys(otherConstraints).length === 0) return rest;
  return { ...rest, audioConstraints: otherConstraints };
}

/**
 * Whether a microphone acquisition failure on a preferred `deviceId` should
 * trigger a single automatic fallback retry using the system default mic
 * (`mic_none`: OverconstrainedError/NotFoundError; `mic_busy`: NotReadableError).
 * Permission denials (`mic_permission`) never retry.
 */
export function isPreferredMicFallbackError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "mic_none" || code === "mic_busy") return true;
    if (typeof code === "string") return false;
  }
  if ("name" in error) {
    switch (String((error as { name?: unknown }).name ?? "")) {
      case "OverconstrainedError":
      case "NotFoundError":
      case "DevicesNotFoundError":
      case "NotReadableError":
      case "TrackStartError":
        return true;
      default:
        return false;
    }
  }
  return false;
}

/**
 * Acquire the dictation microphone with one-shot automatic fallback to system
 * default when an explicit preferred `deviceId` fails with `mic_none` or
 * `mic_busy` (#wg-live:#48). Guaranteed at most one fallback retry per session.
 */
export async function startTrackedDictationMicWithFallback(input: {
  session: DictationSessionHandle;
  options: StartDictationMicOptions;
  customStartMic?: (options: StartDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  isActiveSession: () => boolean;
  isLiveSession: () => boolean;
}): Promise<VoiceDictationMicCapture> {
  const { session, options, customStartMic, isActiveSession, isLiveSession } = input;
  const startMicImpl = customStartMic ?? startDictationMicCapture;
  const wrap = (micOptions: StartDictationMicOptions): StartDictationMicOptions => ({
    ...micOptions,
    onChunk: (chunk) => {
      if (isLiveSession() && !session.transportReady) session.metrics.preReadyChunksQueued += 1;
      micOptions.onChunk(chunk);
    },
  });
  const hasPreferredDeviceConstraint = hasExplicitMicDeviceConstraint(options);
  let mic: VoiceDictationMicCapture;
  // Nested so the success path adds no ticks (session start timing); only a failure waits for the refinement.
  try {
    try {
      mic = await startMicImpl(wrap(options));
    } catch (error) {
      if (
        !hasPreferredDeviceConstraint
        || session.micFallbackRetried
        || !isActiveSession()
        || options.signal?.aborted
        || !isPreferredMicFallbackError(error)
      ) {
        throw error;
      }
      session.micFallbackRetried = true;
      mic = await startMicImpl(wrap(stripMicDeviceConstraint(options)));
      session.micFallbackUsed = true;
    }
  } catch (error) {
    throw await refineMicPermissionError(error, globalThis.navigator?.permissions);
  }
  session.metrics.micWarmed = mic.reusedWarmContext ?? null;
  return mic;
}

/** Chromium's message when the operating system, not the site's setting, refused the microphone. */
const SYSTEM_DENIED_MESSAGE = "Permission denied by system";
/** How long the error waits for the permission state before keeping the SDK's code. */
export const MIC_PERMISSION_STATE_TIMEOUT_MS = 300;

/**
 * `mic_permission` only for a refusal a permission setting explains: its copy sends the person to the browser's site
 * settings or the system's privacy settings. The SDK files every NotAllowedError / PermissionDeniedError /
 * SecurityError under it, so a refusal while the microphone permission still reads `granted` came from something no
 * setting controls (Raft Desktop's focus rule, #proj-workspace:#492) and becomes `failed`. Chromium's refusal by the
 * operating system ("Permission denied by system") reads `granted` too and stays. Where the state can't be read in
 * MIC_PERMISSION_STATE_TIMEOUT_MS, the SDK's code stays.
 */
export async function refineMicPermissionError(
  error: unknown,
  permissions: Pick<Permissions, "query"> | undefined,
): Promise<unknown> {
  if (!(error instanceof DictationMicError) || error.code !== "mic_permission") return error;
  const cause = error.cause;
  const causeMessage = typeof cause === "object" && cause !== null && "message" in cause ? String(cause.message) : "";
  if (causeMessage.includes(SYSTEM_DENIED_MESSAGE)) return error;
  if (!permissions) return error;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const state = await Promise.race([
    Promise.resolve().then(() => permissions.query({ name: "microphone" as PermissionName })).then((status) => status.state, () => null),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MIC_PERMISSION_STATE_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (state !== "granted") return error;
  return new DictationMicError("failed", "Microphone refused while its permission reads granted", {
    cause,
    ...(error.step ? { step: error.step } : {}),
    ...(error.rawErrorName ? { rawErrorName: error.rawErrorName } : {}),
  });
}

/**
 * Normalize an SDK error before rendering in Raft's composer banner.
 * Contract rules (#wg-live:#42, #wg-live:#62): `http_fallback_disabled` and
 * `reusable_disabled` MUST NEVER be mapped to `disabled` ("Voice dictation is
 * not enabled on this Server") or hide the mic.
 */
export function normalizeUserFacingDictationError(error: DictationError): VoiceDictationError {
  if (error.code === "http_fallback_disabled" || error.code === "reusable_disabled") {
    return { code: "connection_lost" };
  }
  return { ...error, code: error.code };
}

/** Enrich `quota_exceeded` errors with cached quota metadata and clamp remaining to 0. */
export function resolveDictationFailureQuotaState(
  state: Pick<VoiceDictationState, "quota" | "quotaWarning">,
  error: VoiceDictationError,
): {
  enriched: VoiceDictationError;
  nextQuota: VoiceDictationState["quota"];
  nextQuotaWarning: VoiceDictationState["quotaWarning"];
} {
  const enriched: VoiceDictationError = error.code === "quota_exceeded" && !error.quota && state.quota
    ? {
        ...error,
        quota: {
          used: state.quota.used,
          limit: state.quota.limit,
          resetsAt: state.quota.resetsAt,
          unit: state.quota.unit,
        },
      }
    : error;
  const nextQuota = enriched.code === "quota_exceeded"
    ? (enriched.quota ? { ...enriched.quota, remaining: 0 } : state.quota ? { ...state.quota, remaining: 0 } : null)
    : state.quota;
  const nextQuotaWarning = enriched.code === "quota_exceeded" ? "none" : state.quotaWarning;
  return { enriched, nextQuota, nextQuotaWarning };
}

export type FallbackNoticeTransition =
  | { readonly kind: "noop" }
  | { readonly kind: "schedule_slow"; readonly delayMs: number; readonly bufferedMs: number; readonly expiresAtMs: number | null }
  | { readonly kind: "set_notice"; readonly notice: VoiceDictationFallbackNotice | null; readonly resolveStop?: boolean };

/**
 * Pure state-transition rule mapping `@holtjs/live/dictation`'s `DictationFallbackState`
 * to Kirby's State A (`uploading_slow`, silent for first 1.5 s) and State B (`retry_available`).
 */
export function computeFallbackNoticeTransition(input: {
  session: DictationSessionHandle;
  fbState: DictationFallbackState;
  slowFallbackDelayMs: number;
  nowMs: number;
}): FallbackNoticeTransition {
  const { session, fbState, slowFallbackDelayMs, nowMs } = input;
  if (fbState.available && fbState.attemptInFlight) {
    if (!session.fallbackHasFailedOnce) {
      session.fallbackAutoStarted = true;
      session.metrics.fallbackAttempt = "auto";
      const elapsed = session.metrics.stopRequestedAt !== null
        ? Math.max(0, nowMs - session.metrics.stopRequestedAt)
        : 0;
      const remainingMs = Math.max(0, slowFallbackDelayMs - elapsed);
      if (remainingMs === 0) {
        return {
          kind: "set_notice",
          notice: { status: "uploading_slow", bufferedMs: fbState.bufferedMs, expiresAtMs: fbState.expiresAtMs },
        };
      }
      return {
        kind: "schedule_slow",
        delayMs: remainingMs,
        bufferedMs: fbState.bufferedMs,
        expiresAtMs: fbState.expiresAtMs,
      };
    }
    return {
      kind: "set_notice",
      notice: {
        status: "retry_available",
        bufferedMs: fbState.bufferedMs,
        expiresAtMs: fbState.expiresAtMs ?? nowMs,
        retrying: true,
      },
    };
  }

  if (fbState.available && !fbState.attemptInFlight) {
    // Ignore the synchronous pre-upload notification emitted right before the automatic attempt starts.
    if (!session.fallbackAutoStarted) return { kind: "noop" };
    session.fallbackHasFailedOnce = true;
    return {
      kind: "set_notice",
      notice: {
        status: "retry_available",
        bufferedMs: fbState.bufferedMs,
        expiresAtMs: fbState.expiresAtMs ?? nowMs,
        retrying: false,
      },
      resolveStop: true,
    };
  }

  return { kind: "set_notice", notice: null };
}

/** Apply a background SDK fallback state update (metrics, State A slow-upload timer, State B retry banner). */
export function applyDictationFallbackStateChange(input: {
  session: DictationSessionHandle;
  fbState: DictationFallbackState;
  slowFallbackDelayMs: number;
  nowMs: number;
  isCurrentBackground: () => boolean;
  getComposerValue: () => string;
  getState: () => VoiceDictationState;
  setState: (next: VoiceDictationState) => void;
  discardUserEdited: () => void;
  resolveStop: () => void;
}): void {
  const { session, fbState, slowFallbackDelayMs, nowMs } = input;
  if (fbState.available || fbState.attemptInFlight) {
    if (hasFallbackUserDiverged(session, input.getComposerValue())) {
      input.discardUserEdited();
      return;
    }
    session.metrics.transport = "http_fallback";
    if (fbState.reason) session.metrics.fallbackReason = fbState.reason;
    session.metrics.bufferedMs = fbState.bufferedMs;
    session.fallbackBufferedMs = fbState.bufferedMs;
    session.fallbackExpiresAtMs = fbState.expiresAtMs;
  }
  const transition = computeFallbackNoticeTransition({ session, fbState, slowFallbackDelayMs, nowMs });
  if (transition.kind === "noop") return;
  if (transition.kind === "schedule_slow") {
    if (session.slowFallbackTimer !== null) return;
    session.slowFallbackTimer = setTimeout(() => {
      session.slowFallbackTimer = null;
      if (!input.isCurrentBackground() || session.fallbackHasFailedOnce || session.userEditedAfterStop) return;
      if (session.fallbackExpectedValue !== null && input.getComposerValue() !== session.fallbackExpectedValue) return;
      const liveFb = session.client?.getFallbackState();
      if (!liveFb?.attemptInFlight) return;
      const prev = input.getState();
      input.setState({
        ...prev,
        phase: exitDictationFinishingPhase(prev.phase),
        error: null,
        fallbackNotice: { status: "uploading_slow", bufferedMs: liveFb.bufferedMs, expiresAtMs: liveFb.expiresAtMs },
      });
    }, transition.delayMs);
    return;
  }
  clearSlowFallbackTimer(session);
  const prev = input.getState();
  if (transition.notice !== null || prev.fallbackNotice !== null) {
    input.setState({
      ...prev,
      ...(transition.notice !== null ? { phase: exitDictationFinishingPhase(prev.phase), error: null } : {}),
      fallbackNotice: transition.notice,
    });
  }
  if (transition.resolveStop) input.resolveStop();
}

/** Apply a successful `POST /v1/dictate` HTTP fallback transcript back into the composer span. */
export function applyDictationFallbackResult(input: {
  session: DictationSessionHandle;
  result: DictationHttpFallbackResult;
  nowMs: number;
  textSession: VoiceDictationTextSession;
  getComposerValue: () => string;
  getSelection: () => { start: number; end: number };
  applyEdit: (edit: DictationTextEdit) => void;
  getState: () => VoiceDictationState;
  setState: (next: VoiceDictationState) => void;
}): void {
  const { session, result, nowMs, textSession } = input;
  clearSlowFallbackTimer(session);
  applyFallbackResultToMetrics(session, result);

  const currentValue = input.getComposerValue();
  const prev = input.getState();
  if (session.userEditedAfterStop || session.fallbackExpectedValue === null || currentValue !== session.fallbackExpectedValue) {
    session.metrics.fallbackResult = "discarded_user_edited";
    session.metrics.releaseToTextMs = null;
    input.setState({ ...prev, phase: exitDictationFinishingPhase(prev.phase), provisionalRange: null, fallbackNotice: null });
    return;
  }

  const span = session.fallbackSpan ?? textSession.getDictatedSpan(currentValue);
  const sel = input.getSelection();
  const edit = textSession.applyFallbackTranscript(result.text, currentValue, span, sel.start, sel.end);
  if (result.text.trim().length > 0) {
    recordTranscriptSnapshot(session.transcript, result.rawText ?? result.text, false);
    if (result.refined) recordTranscriptSnapshot(session.transcript, result.text, true);
    recordFinalSessionMetrics(session.metrics, result.text, nowMs, false);
  }
  if (edit) input.applyEdit(edit);
  input.setState({ ...prev, phase: exitDictationFinishingPhase(prev.phase), provisionalRange: null, fallbackNotice: null, error: null });
}

/** Return the next `durationWarning` state if changed, or `undefined` to skip redundant notifications. */
export function resolveNextDurationWarning(
  current: DictationDurationWarning | null,
  next: DictationDurationWarning | null,
  isActive: boolean,
  isLive: boolean,
): DictationDurationWarning | null | undefined {
  if (next === null) {
    return isLive && current !== null ? null : undefined;
  }
  if (!isActive) return undefined;
  if (
    current
    && current.remainingSeconds === next.remainingSeconds
    && current.maxDurationSeconds === next.maxDurationSeconds
    && current.capReason === next.capReason
  ) {
    return undefined;
  }
  return next;
}

export type SdkErrorResolution =
  | { readonly kind: "ignore" }
  | { readonly kind: "fail_active"; readonly error: VoiceDictationError }
  | { readonly kind: "complete_background" }
  | { readonly kind: "fail_background"; readonly error: VoiceDictationError; readonly discardFallback?: boolean };

/** Classify an SDK error event into controller state/telemetry actions without side effects on UI state. */
export function classifyDictationSdkError(input: {
  session: DictationSessionHandle;
  scope: "active" | "background";
  error: DictationError;
  context?: DictationErrorContext;
}): SdkErrorResolution {
  const { session, scope, error, context } = input;
  if (context?.connectMode) session.metrics.connectMode = context.connectMode;
  if (context?.micFailureStep) session.metrics.micFailureStep = context.micFailureStep;
  if (context?.rawErrorName) session.metrics.rawErrorName = context.rawErrorName;
  if (context?.micFailedAfterConnect) {
    session.metrics.micFailedAfterConnect = true;
    session.metrics.transport = "ws";
    session.metrics.fallbackReason = null;
  }
  if (scope === "active") {
    if (context?.retainedForFallback) {
      session.metrics.transport = "http_fallback";
      if (context.fallbackReason) session.metrics.fallbackReason = context.fallbackReason;
      return { kind: "ignore" };
    }
    return { kind: "fail_active", error: normalizeUserFacingDictationError(error) };
  }
  if (context?.retainedForFallback) {
    session.metrics.transport = "http_fallback";
    if (context.fallbackReason) session.metrics.fallbackReason = context.fallbackReason;
    if (error.code === "quota_exceeded") {
      session.metrics.fallbackResult = "failed";
      return { kind: "fail_background", error: normalizeUserFacingDictationError(error), discardFallback: true };
    }
    return { kind: "ignore" };
  }
  if (session.transportReady && !session.fallbackAutoStarted && error.code !== "http_fallback_disabled") {
    return { kind: "complete_background" };
  }
  if (session.fallbackAutoStarted) {
    session.metrics.transport = "http_fallback";
    if (context?.fallbackReason) session.metrics.fallbackReason = context.fallbackReason;
    if (session.metrics.fallbackResult === null) session.metrics.fallbackResult = "failed";
  }
  return { kind: "fail_background", error: normalizeUserFacingDictationError(error) };
}
