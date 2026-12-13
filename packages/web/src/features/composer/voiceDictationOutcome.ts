// Pure edit-distance computation and privacy-safe feedback submission for
// composer voice dictation (#wg-call:#6).
//
// Automatic implicit outcomes carry ONLY numbers, booleans, and closed enums
// (zero transcript text) and strictly obey `RAFT_PRIVACY_MODE`
// (`privacyAllowsSend()`). Explicit bad-case sample payloads are only sent
// when an internal user explicitly clicks submit with consent checked.
import type {
  VoiceDictationClientMetrics,
  VoiceDictationFeedbackRequest,
  VoiceFeedbackClientPlatform,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import { privacyAllowsSend } from "../../utils/webTelemetryPrivacyHold";

const MAX_EDIT_DISTANCE_CHARS = 2_000;

export interface DictationEditMetrics {
  dictatedChars: number;
  sentChars: number;
  editDistance: number;
  editRatio: number;
  sentAsIs: boolean;
}

/**
 * Bounded O(min(m, n))-memory Levenshtein distance over Unicode code points.
 * Compares trimmed strings so trailing dictation spacing does not inflate edits.
 */
export function computeDictationEditMetrics(
  dictatedText: string,
  finalText: string,
): DictationEditMetrics {
  const aChars = Array.from(dictatedText.trim());
  const bChars = Array.from(finalText.trim());
  const dictatedChars = aChars.length;
  const sentChars = bChars.length;

  if (dictatedChars === 0 && sentChars === 0) {
    return { dictatedChars: 0, sentChars: 0, editDistance: 0, editRatio: 0, sentAsIs: true };
  }
  if (dictatedChars === 0 || sentChars === 0) {
    const dist = Math.max(dictatedChars, sentChars);
    return { dictatedChars, sentChars, editDistance: dist, editRatio: 1, sentAsIs: false };
  }

  // Fast exact-match check before allocating DP rows.
  if (dictatedChars === sentChars && aChars.every((ch, idx) => ch === bChars[idx])) {
    return { dictatedChars, sentChars, editDistance: 0, editRatio: 0, sentAsIs: true };
  }

  // Bound DP work for unusually long drafts while preserving exact length diff.
  const aSlice = aChars.length > MAX_EDIT_DISTANCE_CHARS ? aChars.slice(0, MAX_EDIT_DISTANCE_CHARS) : aChars;
  const bSlice = bChars.length > MAX_EDIT_DISTANCE_CHARS ? bChars.slice(0, MAX_EDIT_DISTANCE_CHARS) : bChars;
  const short = aSlice.length <= bSlice.length ? aSlice : bSlice;
  const long = aSlice.length <= bSlice.length ? bSlice : aSlice;

  let prev = new Uint32Array(short.length + 1);
  let curr = new Uint32Array(short.length + 1);
  for (let j = 0; j <= short.length; j += 1) prev[j] = j;

  for (let i = 1; i <= long.length; i += 1) {
    curr[0] = i;
    const longCh = long[i - 1];
    for (let j = 1; j <= short.length; j += 1) {
      const cost = longCh === short[j - 1] ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const tailDiff = Math.abs(
    Math.max(0, dictatedChars - MAX_EDIT_DISTANCE_CHARS)
    - Math.max(0, sentChars - MAX_EDIT_DISTANCE_CHARS),
  );
  const editDistance = prev[short.length]! + tailDiff;
  const denom = Math.max(dictatedChars, sentChars, 1);
  const editRatio = Math.min(1, Math.round((editDistance / denom) * 10_000) / 10_000);
  return {
    dictatedChars,
    sentChars,
    editDistance,
    editRatio,
    sentAsIs: editDistance === 0,
  };
}

export function detectVoiceFeedbackClientPlatform(): VoiceFeedbackClientPlatform {
  try {
    return globalThis.location?.protocol === "app:" ? "desktop" : "web";
  } catch {
    return "web";
  }
}

export async function submitVoiceDictationFeedback(
  serverId: string,
  payload: VoiceDictationFeedbackRequest,
): Promise<void> {
  await api.post("/voice/dictation/feedback", payload, {
    headers: { "X-Server-Id": serverId },
  });
}

export interface VoiceDictationOutcomeReport {
  serverId: string;
  sessionId: string;
  clientMetrics: VoiceDictationClientMetrics;
}

type DictationOutcomeSender = (report: VoiceDictationOutcomeReport) => void;

const defaultOutcomeSender: DictationOutcomeSender = (report) => {
  if (!privacyAllowsSend()) return;
  void submitVoiceDictationFeedback(report.serverId, {
    sessionId: report.sessionId,
    clientMetrics: report.clientMetrics,
  }).catch(() => {
    // Telemetry must never interrupt the composer.
  });
};

let outcomeSender: DictationOutcomeSender = defaultOutcomeSender;

/** Test seam: observe implicit dictation outcome reports without hitting HTTP. */
export function __setVoiceDictationOutcomeSenderForTest(sender: DictationOutcomeSender | null): void {
  outcomeSender = sender ?? defaultOutcomeSender;
}

export function reportVoiceDictationOutcome(report: VoiceDictationOutcomeReport): void {
  try {
    outcomeSender(report);
  } catch {
    // Telemetry must never break dictation or message sending.
  }
}

/** Starting another dictation within this window without sending counts as a re-record. */
export const RE_RECORD_WINDOW_MS = 10_000;

/** In-memory snapshot of a completed dictation outcome (submitted or abandoned) for optional feedback (#wg-call:#6, #wg-live:#28). */
export interface VoiceDictationFeedbackTarget {
  readonly serverId: string;
  readonly sessionId: string;
  readonly raw: string;
  readonly refined: string;
  readonly sent?: string;
  readonly editRatio: number;
  readonly abandoned: boolean;
  readonly reRecorded: boolean;
}

/**
 * Ephemeral in-memory association from a submitted outcome target to the full
 * post-dictation composer snapshot (`pending.dictatedText`), used strictly on
 * device for local personal-dictionary edit-diff extraction (#wg-live:#47).
 * Held in a WeakMap so it never enters controller state, telemetry, or JSON.
 */
const submittedDictatedTextByTarget = new WeakMap<VoiceDictationFeedbackTarget, string>();

export function getSubmittedDictatedText(
  target: VoiceDictationFeedbackTarget | null,
): string | null {
  return target ? (submittedDictatedTextByTarget.get(target) ?? null) : null;
}

export interface DictationTranscriptCapture {
  rawFinals: string[];
  v2LastRawText: string;
  v2LastRefinedText: string | null;
  v1LastSessionRefined: string | null;
}

export function createDictationTranscriptCapture(): DictationTranscriptCapture {
  return {
    rawFinals: [],
    v2LastRawText: "",
    v2LastRefinedText: null,
    v1LastSessionRefined: null,
  };
}

export function recordTranscriptFinal(capture: DictationTranscriptCapture, text: string): void {
  const trimmed = text.trim();
  if (trimmed.length > 0) capture.rawFinals.push(trimmed);
}

export function recordTranscriptRefined(
  capture: DictationTranscriptCapture,
  scope: "utterance" | "session",
  text: string,
): void {
  if (scope === "session") capture.v1LastSessionRefined = text;
}

export function recordTranscriptSnapshot(
  capture: DictationTranscriptCapture,
  text: string,
  refined: boolean,
): void {
  if (refined) {
    capture.v2LastRefinedText = text;
  } else if (text.trim().length > 0) {
    capture.v2LastRawText = text;
  }
}

interface PendingDictationOutcome {
  readonly serverId: string;
  readonly sessionId: string;
  readonly endedAt: number;
  readonly dictatedText: string;
  readonly rawText: string;
  readonly refinedText: string;
  readonly clientConnectMs: number | null;
  readonly clientFirstPartialMs: number | null;
  readonly sentBeforeRefineDone: boolean;
  readonly usedFallback: boolean;
}

export interface VoiceDictationOutcomeTrackerDeps {
  getFieldElement: () => HTMLElement | null;
  getComposerValue: () => string;
  isApplyingEdit: () => boolean;
  now: () => number;
  onOutcomeReport: (report: VoiceDictationOutcomeReport) => void;
  onFeedbackTargetReady?: (target: VoiceDictationFeedbackTarget) => void;
}

/** Tracks post-dictation edit/abandon/re-record outcomes and feedback target snapshots. */
export class VoiceDictationOutcomeTracker {
  private readonly deps: VoiceDictationOutcomeTrackerDeps;
  private pending: PendingDictationOutcome | null = null;
  private detachClearListener: (() => void) | null = null;
  private pendingReRecordPriority = false;

  constructor(deps: VoiceDictationOutcomeTrackerDeps) {
    this.deps = deps;
  }

  onStartNewSession(nowMs: number): void {
    if (!this.pending) return;
    const isReRecord = nowMs - this.pending.endedAt <= RE_RECORD_WINDOW_MS;
    if (isReRecord) this.pendingReRecordPriority = true;
    this.flushAbandoned(isReRecord, false);
  }

  /** Clear pending re-record priority when a follow-up dictation is ignored/aborted without text (#wg-live:#46). */
  clearReRecordPriority(): void {
    this.pendingReRecordPriority = false;
  }

  capture(input: {
    serverId: string;
    sessionId: string | null;
    transcript: DictationTranscriptCapture;
    startedAt: number;
    connectedAt: number | null;
    firstPartialAt: number | null;
    sentBeforeRefineDone: boolean;
    usedFallback?: boolean;
  }): void {
    if (!input.sessionId) {
      this.pendingReRecordPriority = false;
      return;
    }
    const composerValue = this.deps.getComposerValue();
    const rawText = input.transcript.v2LastRawText || input.transcript.rawFinals.join(" ") || composerValue;
    const refinedText = input.transcript.v2LastRefinedText ?? input.transcript.v1LastSessionRefined ?? rawText;
    const dictatedText = composerValue.trim().length > 0 ? composerValue : refinedText;
    if (dictatedText.trim().length === 0) {
      this.pendingReRecordPriority = false;
      return;
    }

    this.clear();
    this.pending = {
      serverId: input.serverId,
      sessionId: input.sessionId,
      endedAt: this.deps.now(),
      dictatedText,
      rawText: rawText.trim(),
      refinedText: refinedText.trim(),
      clientConnectMs: input.connectedAt !== null
        ? Math.max(0, Math.round(input.connectedAt - input.startedAt))
        : null,
      clientFirstPartialMs: input.firstPartialAt !== null
        ? Math.max(0, Math.round(input.firstPartialAt - input.startedAt))
        : null,
      sentBeforeRefineDone: input.sentBeforeRefineDone,
      usedFallback: input.usedFallback === true,
    };
    this.attachClearWatcher();
  }

  reportSubmitted(sentText: string): VoiceDictationFeedbackTarget | null {
    const pending = this.pending;
    if (!pending) return null;
    this.clear();
    const metrics = computeDictationEditMetrics(pending.dictatedText, sentText);
    const carriedReRecord = this.pendingReRecordPriority;
    this.pendingReRecordPriority = false;
    this.deps.onOutcomeReport({
      serverId: pending.serverId,
      sessionId: pending.sessionId,
      clientMetrics: {
        dictatedChars: metrics.dictatedChars,
        sentChars: metrics.sentChars,
        editDistance: metrics.editDistance,
        editRatio: metrics.editRatio,
        sentAsIs: metrics.sentAsIs,
        abandoned: false,
        reRecorded: false,
        sentBeforeRefineDone: pending.sentBeforeRefineDone,
        clientConnectMs: pending.clientConnectMs,
        clientFirstPartialMs: pending.clientFirstPartialMs,
        clientPlatform: detectVoiceFeedbackClientPlatform(),
        usedFallback: pending.usedFallback,
      },
    });
    const target: VoiceDictationFeedbackTarget = {
      serverId: pending.serverId,
      sessionId: pending.sessionId,
      raw: pending.rawText.slice(0, 2_000),
      refined: pending.refinedText.slice(0, 2_000),
      sent: sentText.trim().slice(0, 2_000),
      editRatio: metrics.editRatio,
      abandoned: false,
      reRecorded: carriedReRecord,
    };
    submittedDictatedTextByTarget.set(target, pending.dictatedText);
    this.deps.onFeedbackTargetReady?.(target);
    return target;
  }

  flushAbandoned(reRecorded: boolean, emitFeedbackTarget = false): VoiceDictationFeedbackTarget | null {
    const pending = this.pending;
    if (!pending) return null;
    this.clear();
    const metrics = computeDictationEditMetrics(pending.dictatedText, "");
    this.deps.onOutcomeReport({
      serverId: pending.serverId,
      sessionId: pending.sessionId,
      clientMetrics: {
        dictatedChars: metrics.dictatedChars,
        sentChars: 0,
        editDistance: metrics.editDistance,
        editRatio: 1,
        sentAsIs: false,
        abandoned: true,
        reRecorded,
        sentBeforeRefineDone: pending.sentBeforeRefineDone,
        clientConnectMs: pending.clientConnectMs,
        clientFirstPartialMs: pending.clientFirstPartialMs,
        clientPlatform: detectVoiceFeedbackClientPlatform(),
        usedFallback: pending.usedFallback,
      },
    });
    if (!emitFeedbackTarget) return null;
    const carriedReRecord = this.pendingReRecordPriority;
    this.pendingReRecordPriority = false;
    const target: VoiceDictationFeedbackTarget = {
      serverId: pending.serverId,
      sessionId: pending.sessionId,
      raw: pending.rawText.slice(0, 2_000),
      refined: pending.refinedText.slice(0, 2_000),
      editRatio: 1,
      abandoned: true,
      reRecorded: reRecorded || carriedReRecord,
    };
    this.deps.onFeedbackTargetReady?.(target);
    return target;
  }

  clear(): void {
    this.pending = null;
    this.detachClearListener?.();
    this.detachClearListener = null;
  }

  reset(): void {
    this.clear();
    this.pendingReRecordPriority = false;
  }

  private attachClearWatcher(): void {
    this.detachClearListener?.();
    this.detachClearListener = null;
    const fieldEl = this.deps.getFieldElement();
    if (!fieldEl || !this.pending) return;
    const onInput = () => {
      if (this.deps.isApplyingEdit() || !this.pending) return;
      if (this.deps.getComposerValue().trim().length === 0) {
        this.flushAbandoned(false, true);
      }
    };
    fieldEl.addEventListener("input", onInput);
    this.detachClearListener = () => {
      fieldEl.removeEventListener("input", onInput);
    };
  }
}
