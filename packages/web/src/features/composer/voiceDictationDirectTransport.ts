// Direct-to-holt-live implementation of `VoiceDictationTransport` (#raft-feature-flag:#24).
//
// Primary protocol (`v: 2`, docs/contracts/voice-dictation-v2.md):
// 1. POST /api/voice/dictation/permits with `{ v: 2, channelId?, language? }`.
//    On HTTP 400 or 503 (e.g., server rolled back before #17150 or holt-live v2
//    unavailable), silently retry ONCE without `v` to fall back to v1.
// 2. Open WebSocket to `wss://.../v1/stream?permit=<permit>` and send
//    `{ deck: "start", v: 2, sample_rate, mode }` once gesture mode settles
//    (Option A: zero lost audio, zero extra connect RTT; no client context/refine/renewals).
// 3. Stream 16 kHz PCM16 mono binary frames after `{ deck: "ready" }`, receiving
//    whole-session `{ deck: "text", text, stable_len?, refined? }` snapshots.
// 4. On stop, send `{ deck: "stop" }` and await `{ deck: "done" }` (bounded).
//
// Fallback protocol (`v: 1`): preserves legacy 30 s renewal, context forwarding,
// and `partial`/`final`/`refined`/`finish`/`finished` frames seamlessly.
import { VOICE_DICTATION_SAMPLE_RATE } from "./voiceDictationPcmMath";
import {
  buildDictationStreamUrl,
  buildPermitRequestPayload,
  classifyPermitError,
  classifyUpstreamFrameError,
  defaultRequestPermit,
  hasPermitCallerContext,
  isAbortError,
  isV2PermitIssued,
  isVoiceDictationError,
  normalizeDictationLanguage,
  parsePermitIssued,
  parseV2PermitIssued,
  shouldFallbackToV1Permit,
  shouldStripPermitCallerContextOnError,
  stripPermitCallerContext,
} from "./voiceDictationDirectPermit";
import type {
  AnyVoiceDictationPermitIssued,
  VoiceDictationContext,
  VoiceDictationLanguage,
  VoiceDictationPermitIssued,
  VoiceDictationPermitRequest,
  VoiceDictationV2PermitIssued,
} from "./voiceDictationDirectPermit";
import type {
  VoiceDictationError,
  VoiceDictationRefineMode,
  VoiceDictationStartMode,
  VoiceDictationStartParams,
  VoiceDictationTransport,
  VoiceDictationTransportCallbacks,
  VoiceDictationTransportSession,
} from "./voiceDictationTransport";

export {
  buildDictationStreamUrl,
  buildPermitRequestPayload,
  classifyPermitError,
  hasPermitCallerContext,
  isV2PermitIssued,
  normalizeDictationLanguage,
  parsePermitIssued,
  parseV2PermitIssued,
  shouldFallbackToV1Permit,
  shouldStripPermitCallerContextOnError,
  stripPermitCallerContext,
};
export type {
  AnyVoiceDictationPermitIssued,
  VoiceDictationContext,
  VoiceDictationLanguage,
  VoiceDictationPermitIssued,
  VoiceDictationPermitRequest,
  VoiceDictationV2PermitIssued,
};

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_FINISH_TIMEOUT_MS = 3_000;
/** Extended v1 finish deadline when `refine` is enabled (ASR flush + 1.5 s utterance + 1.8 s session). */
const DEFAULT_REFINE_FINISH_TIMEOUT_MS = 6_500;
/** Bounded v2 stop drain deadline (slightly above holt-live `V2_STOP_TIMEOUT_MS = 10_000 ms`). */
const DEFAULT_V2_FINISH_TIMEOUT_MS = 10_500;
const DEFAULT_REFINE_MODE: VoiceDictationRefineMode = "both";
const MIN_RENEWAL_DELAY_MS = 5_000;
const MAX_RENEWAL_DELAY_MS = 30_000;
const TRANSIENT_RENEWAL_RETRY_MS = 5_000;
const MIN_EXPIRY_MARGIN_FOR_RETRY_MS = 10_000;
const WS_OPEN = 1;

export interface VoiceDictationWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
}

export interface DirectVoiceDictationTransportDeps {
  requestPermit?: (
    serverId: string,
    payload: VoiceDictationPermitRequest,
    signal: AbortSignal,
  ) => Promise<AnyVoiceDictationPermitIssued>;
  createWebSocket?: (url: string) => VoiceDictationWebSocketLike;
  handshakeTimeoutMs?: number;
  finishTimeoutMs?: number;
  now?: () => number;
}

function renewalDelayMs(ttlMs: number): number {
  return Math.max(MIN_RENEWAL_DELAY_MS, Math.min(MAX_RENEWAL_DELAY_MS, Math.floor(ttlMs / 2)));
}

function parsePositiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function parseStableLen(value: unknown, textLength: number): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return Math.max(0, Math.min(value, textLength));
  }
  return textLength;
}

export function createDirectVoiceDictationTransport(
  deps: DirectVoiceDictationTransportDeps = {},
): VoiceDictationTransport {
  const requestPermit = deps.requestPermit ?? defaultRequestPermit;
  const createWebSocket = deps.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as VoiceDictationWebSocketLike);
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const finishTimeoutOverrideMs = deps.finishTimeoutMs;
  const now = deps.now ?? (() => Date.now());

  return {
    connect: async (
      params: VoiceDictationStartParams,
      callbacks: VoiceDictationTransportCallbacks,
    ): Promise<VoiceDictationTransportSession> => {
      if (params.signal.aborted) {
        const err: VoiceDictationError = { code: "failed" };
        throw err;
      }

      // Option A gesture-settled start mode: attach to any pending mode Promise
      // immediately so it can settle while permit + WS connect run in parallel.
      // Omitted or string modes settle synchronously (`"tap"` default).
      let resolvedMode: VoiceDictationStartMode | null =
        params.mode === undefined
          ? "tap"
          : typeof params.mode === "string"
            ? params.mode
            : null;
      let modeRejected = false;
      let onModeSettled: (() => void) | null = null;
      if (params.mode !== undefined && typeof params.mode !== "string") {
        void params.mode.then(
          (mode) => {
            resolvedMode = mode;
            onModeSettled?.();
          },
          () => {
            modeRejected = true;
            onModeSettled?.();
          },
        );
      }

      const v2PermitPayload = buildPermitRequestPayload({
        channelId: params.channelId,
        language: params.language,
        v: 2,
        draftBefore: params.draftBefore,
        draftAfter: params.draftAfter,
        contactHints: params.contactHints,
      });
      const v1InitialPermitPayload = buildPermitRequestPayload({
        channelId: params.channelId,
        language: params.language,
        draftBefore: params.draftBefore,
        draftAfter: params.draftAfter,
        contactHints: params.contactHints,
      });
      // v1 30 s lease renewals never re-send initial draftBefore, draftAfter, or contactHints.
      const v1PermitPayload = buildPermitRequestPayload({
        channelId: params.channelId,
        language: params.language,
      });
      const startLanguage = normalizeDictationLanguage(params.language);
      const refineMode: VoiceDictationRefineMode = params.refine ?? DEFAULT_REFINE_MODE;

      // Rollback/older-server compatibility (#wg-call:#9, #wg-call:#19): if a
      // permit request carrying `draftBefore`/`draftAfter`/`contactHints` gets
      // 400 invalid_request from an older strict schema, silently retry ONCE
      // without caller context fields while preserving `v: 2` (and coexisting
      // cleanly with `v: 2 -> v: 1` fallback).
      let callerContextStripped = false;
      const requestWithCallerContextFallback = async (
        payload: VoiceDictationPermitRequest,
      ): Promise<AnyVoiceDictationPermitIssued> => {
        try {
          return await requestPermit(params.serverId, payload, params.signal);
        } catch (error) {
          if (params.signal.aborted || isAbortError(error)) {
            const err: VoiceDictationError = { code: "failed" };
            throw err;
          }
          if (
            !callerContextStripped
            && hasPermitCallerContext(payload)
            && shouldStripPermitCallerContextOnError(error)
          ) {
            callerContextStripped = true;
            return requestPermit(params.serverId, stripPermitCallerContext(payload), params.signal);
          }
          throw error;
        }
      };

      let initialPermit: AnyVoiceDictationPermitIssued;
      try {
        initialPermit = await requestWithCallerContextFallback(v2PermitPayload);
      } catch (v2Error) {
        if (params.signal.aborted || isAbortError(v2Error)) {
          const err: VoiceDictationError = { code: "failed" };
          throw err;
        }
        // Arkbriar release-safety rule: on 400 or 503, silently fall back once to v1 (no `v` field).
        if (shouldFallbackToV1Permit(v2Error)) {
          const v1FallbackPayload = callerContextStripped ? v1PermitPayload : v1InitialPermitPayload;
          try {
            initialPermit = await requestWithCallerContextFallback(v1FallbackPayload);
          } catch (v1Error) {
            if (params.signal.aborted || isAbortError(v1Error)) {
              const err: VoiceDictationError = { code: "failed" };
              throw err;
            }
            if (isVoiceDictationError(v1Error)) throw v1Error;
            throw classifyPermitError(v1Error);
          }
        } else {
          if (isVoiceDictationError(v2Error)) throw v2Error;
          throw classifyPermitError(v2Error);
        }
      }

      if (params.signal.aborted) {
        const err: VoiceDictationError = { code: "failed" };
        throw err;
      }

      const v2Permit = isV2PermitIssued(initialPermit) ? initialPermit : null;
      const v1Permit = v2Permit ? null : (initialPermit as VoiceDictationPermitIssued);
      const isV2 = v2Permit !== null;
      const finishTimeoutMs = finishTimeoutOverrideMs
        ?? (isV2
          ? DEFAULT_V2_FINISH_TIMEOUT_MS
          : refineMode === false
            ? DEFAULT_FINISH_TIMEOUT_MS
            : DEFAULT_REFINE_FINISH_TIMEOUT_MS);

      if (v2Permit) {
        callbacks.onQuota?.({
          used: v2Permit.quota.usedSeconds,
          limit: v2Permit.quota.limitSeconds,
          remaining: v2Permit.quota.remainingSeconds,
          resetsAt: v2Permit.quota.resetsAt,
          unit: "seconds",
        });
      } else if (v1Permit) {
        callbacks.onQuota?.(v1Permit.quota);
      }

      if (initialPermit.sessionId || initialPermit.traceId || initialPermit.streamUrlSource) {
        callbacks.onSessionMeta?.({
          ...(initialPermit.sessionId ? { sessionId: initialPermit.sessionId } : {}),
          ...(initialPermit.traceId ? { traceId: initialPermit.traceId } : {}),
          ...(initialPermit.streamUrlSource ? { streamUrlSource: initialPermit.streamUrlSource } : {}),
        });
      }

      let streamUrl: string;
      try {
        streamUrl = buildDictationStreamUrl(initialPermit.url, initialPermit.permit, initialPermit.traceId);
      } catch {
        const err: VoiceDictationError = { code: "failed" };
        throw err;
      }

      const ws = createWebSocket(streamUrl);
      ws.binaryType = "arraybuffer";

      const internalAbort = new AbortController();
      let renewalAbort: AbortController | null = null;
      let ready = false;
      let finishing = false;
      let settled = false;
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
      let renewalTimer: ReturnType<typeof setTimeout> | null = null;
      let finishTimer: ReturnType<typeof setTimeout> | null = null;
      let resolveFinishPromise: (() => void) | null = null;
      let finishPromise: Promise<void> | null = null;

      const clearTimers = () => {
        if (handshakeTimer !== null) { clearTimeout(handshakeTimer); handshakeTimer = null; }
        if (renewalTimer !== null) { clearTimeout(renewalTimer); renewalTimer = null; }
        if (finishTimer !== null) { clearTimeout(finishTimer); finishTimer = null; }
        renewalAbort?.abort();
        renewalAbort = null;
      };

      const closeSocketSilently = (code = 1000, reason?: string) => {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === 0 || ws.readyState === WS_OPEN) {
            if (reason) ws.close(code, reason.slice(0, 64));
            else ws.close(code);
          }
        } catch {
          // Best-effort close.
        }
      };

      const settleCleanly = (emitFinished: boolean, closeReason = "done") => {
        if (settled) return;
        settled = true;
        onModeSettled = null;
        clearTimers();
        params.signal.removeEventListener("abort", handleOuterAbort);
        internalAbort.abort();
        closeSocketSilently(1000, closeReason);
        resolveFinishPromise?.();
        resolveFinishPromise = null;
        if (emitFinished) callbacks.onFinished();
      };

      const failStream = (error: VoiceDictationError) => {
        if (settled) return;
        settled = true;
        onModeSettled = null;
        clearTimers();
        params.signal.removeEventListener("abort", handleOuterAbort);
        internalAbort.abort();
        closeSocketSilently(1000, error.code);
        resolveFinishPromise?.();
        resolveFinishPromise = null;
        callbacks.onError(error);
      };

      const handleOuterAbort = () => {
        settleCleanly(false, "aborted");
      };
      params.signal.addEventListener("abort", handleOuterAbort, { once: true });

      const schedulePermitRenewal = (current: VoiceDictationPermitIssued, retryUsed = false) => {
        if (settled || finishing) return;
        if (renewalTimer !== null) clearTimeout(renewalTimer);
        const delay = retryUsed ? TRANSIENT_RENEWAL_RETRY_MS : renewalDelayMs(current.ttlMs);
        renewalTimer = setTimeout(() => {
          renewalTimer = null;
          void performRenewal(current, retryUsed);
        }, delay);
      };

      const performRenewal = async (current: VoiceDictationPermitIssued, retryUsed: boolean) => {
        if (settled || finishing || internalAbort.signal.aborted) return;
        renewalAbort?.abort();
        const attemptAbort = new AbortController();
        renewalAbort = attemptAbort;
        try {
          const renewed = await requestPermit(params.serverId, v1PermitPayload, attemptAbort.signal);
          if (settled || finishing || internalAbort.signal.aborted || attemptAbort.signal.aborted) return;
          if (isV2PermitIssued(renewed)) {
            failStream({ code: "failed" });
            return;
          }
          callbacks.onQuota?.(renewed.quota);
          if (ws.readyState !== WS_OPEN) {
            failStream({ code: "connection_lost" });
            return;
          }
          ws.send(JSON.stringify({ deck: "permit", permit: renewed.permit }));
          schedulePermitRenewal(renewed, false);
        } catch (error) {
          if (settled || finishing || internalAbort.signal.aborted || attemptAbort.signal.aborted || isAbortError(error)) return;
          const mapped = isVoiceDictationError(error) ? error : classifyPermitError(error);
          const expiresAtMs = Date.parse(current.expiresAt);
          const remainingMs = Number.isFinite(expiresAtMs) ? expiresAtMs - now() : 0;
          if (!retryUsed && mapped.code === "connection_lost" && remainingMs >= MIN_EXPIRY_MARGIN_FOR_RETRY_MS) {
            schedulePermitRenewal(current, true);
            return;
          }
          failStream(mapped);
        } finally {
          if (renewalAbort === attemptAbort) renewalAbort = null;
        }
      };

      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        if (!ready && !settled) {
          failStream({ code: "connection_lost" });
        }
      }, handshakeTimeoutMs);

      let wsOpened = false;
      let startSent = false;

      const sendV2StartIfReady = () => {
        if (settled || startSent || !wsOpened || ws.readyState !== WS_OPEN) return;
        if (modeRejected) {
          failStream({ code: "failed" });
          return;
        }
        if (resolvedMode === null) return;
        startSent = true;
        onModeSettled = null;
        const startFrame: Record<string, unknown> = {
          deck: "start",
          v: 2,
          sample_rate: params.sampleRate || VOICE_DICTATION_SAMPLE_RATE,
          mode: resolvedMode,
        };
        try {
          ws.send(JSON.stringify(startFrame));
        } catch {
          failStream({ code: "connection_lost" });
        }
      };

      if (isV2 && resolvedMode === null && !modeRejected) {
        onModeSettled = sendV2StartIfReady;
      }

      ws.onopen = () => {
        if (settled) return;
        wsOpened = true;
        if (isV2) {
          sendV2StartIfReady();
          return;
        }
        startSent = true;
        const startFrame: Record<string, unknown> = {
          deck: "start",
          v: 1,
          sample_rate: params.sampleRate || VOICE_DICTATION_SAMPLE_RATE,
          ...(startLanguage ? { language: startLanguage } : {}),
          ...(v1Permit?.context ? { context: v1Permit.context } : {}),
          ...(refineMode !== false ? { refine: refineMode } : {}),
        };
        try {
          ws.send(JSON.stringify(startFrame));
        } catch {
          failStream({ code: "connection_lost" });
        }
      };

      ws.onmessage = (event: MessageEvent) => {
        if (settled || typeof event.data !== "string") return;
        let frame: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          frame = parsed as Record<string, unknown>;
        } catch {
          return;
        }

        const deck = frame.deck;
        if (deck === "ready") {
          if (ready) return;
          ready = true;
          if (handshakeTimer !== null) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
          }
          if (v1Permit) {
            schedulePermitRenewal(v1Permit, false);
          }
          callbacks.onReady();
          return;
        }

        if (isV2) {
          if (deck === "text" && typeof frame.text === "string") {
            callbacks.onSnapshot?.({
              text: frame.text,
              stableLen: parseStableLen(frame.stable_len, frame.text.length),
              ...(frame.refined === true ? { refined: true } : {}),
            });
            return;
          }
          if (deck === "done") {
            settleCleanly(true);
            return;
          }
          if (deck === "error") {
            if (finishing) {
              settleCleanly(true);
            } else {
              failStream(classifyUpstreamFrameError(frame.code));
            }
          }
          return;
        }

        if (deck === "partial" && typeof frame.text === "string") {
          callbacks.onPartial(frame.text);
          return;
        }
        if (deck === "final" && typeof frame.text === "string") {
          callbacks.onFinal(frame.text, parsePositiveSafeInt(frame.id));
          return;
        }
        if (deck === "refined" && typeof frame.text === "string" && typeof frame.raw === "string") {
          if (frame.scope === "utterance") {
            const id = parsePositiveSafeInt(frame.id);
            if (id !== undefined) {
              callbacks.onRefined?.({
                scope: "utterance",
                id,
                text: frame.text,
                raw: frame.raw,
              });
            }
            return;
          }
          if (frame.scope === "session" && frame.id === undefined) {
            callbacks.onRefined?.({
              scope: "session",
              text: frame.text,
              raw: frame.raw,
            });
          }
          return;
        }
        if (deck === "finished") {
          settleCleanly(true);
          return;
        }
        if (deck === "failed" || deck === "error") {
          if (finishing) {
            settleCleanly(true);
          } else {
            failStream(classifyUpstreamFrameError(frame.code));
          }
        }
      };

      ws.onerror = () => {
        if (settled) return;
        if (finishing) {
          settleCleanly(true);
        } else {
          failStream({ code: "connection_lost" });
        }
      };

      ws.onclose = () => {
        if (settled) return;
        if (finishing) {
          settleCleanly(true);
        } else {
          failStream({ code: "connection_lost" });
        }
      };

      return {
        sendAudio: (pcm16Chunk: ArrayBuffer) => {
          if (settled || finishing || !ready || ws.readyState !== WS_OPEN) return;
          try {
            ws.send(pcm16Chunk);
          } catch {
            failStream({ code: "connection_lost" });
          }
        },
        finish: () => {
          if (settled) return Promise.resolve();
          if (finishPromise) return finishPromise;
          finishing = true;
          if (renewalTimer !== null) {
            clearTimeout(renewalTimer);
            renewalTimer = null;
          }
          renewalAbort?.abort();
          renewalAbort = null;
          if (ws.readyState !== WS_OPEN || !ready) {
            settleCleanly(true);
            return Promise.resolve();
          }

          finishPromise = new Promise<void>((resolve) => {
            resolveFinishPromise = resolve;
            finishTimer = setTimeout(() => {
              finishTimer = null;
              settleCleanly(true);
            }, finishTimeoutMs);
            try {
              ws.send(JSON.stringify({ deck: isV2 ? "stop" : "finish" }));
            } catch {
              settleCleanly(true);
            }
          });
          return finishPromise;
        },
        abort: (reason = "aborted") => {
          settleCleanly(false, reason);
        },
      };
    },
  };
}
