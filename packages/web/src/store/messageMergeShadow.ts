/**
 * Sync Core 1B shadow compare, the part on the merge path (#raft-architecture:#61,
 * flag `message_sync_core_shadow_web_v0`). `mergeIncomingMessage` hands every
 * merge it decides to `shadowMessageMerge`, which returns the TypeScript result
 * unchanged. With the flag on for the current server, the pair is queued and,
 * off the merge path, compared with mobile's Kotlin merge
 * (store/messageMergeShadowCompare.ts, loaded on first use); differences are
 * reported as `slock.web.message_merge_shadow` events.
 *
 * - Flag off: one flag read per merge; the compare module (and the package it
 *   imports) is never downloaded.
 * - Nothing here can reach the merge: every step is caught, and a failure to
 *   load the compare module turns the shadow off for the rest of the page's
 *   life (reported once).
 * - Bounded: at most MAX_PENDING merges wait for a compare (more are counted
 *   and dropped); matches are sampled at MATCH_SAMPLE_RATE; each kind of
 *   divergence or error is reported at most MAX_PER_SIGNATURE times, and the
 *   page sends at most MAX_EVENTS events in all.
 * - So that no events can be read: a page's first compare sends one `active`,
 *   and the first time that page is hidden or closed after it sends one
 *   `summary` with every result counted (unsampled, uncapped). Both are outside
 *   the sampling and caps; two of MAX_EVENTS are kept for them.
 * - The events carry closed sets and counts only: no ids, no content.
 */
import { emitWebEvent, emitWebEventAndFlushBeforeUnload } from "../utils/webAuthTrace";
import type { Message } from "./messageStore";
import type { IncomingMessage, ShadowCompareResult } from "./messageMergeShadowCompare";
import { MESSAGE_SYNC_CORE_SHADOW_FLAG_KEY, readServerFeatureFlag } from "./serverFeatureFlags";
import { useServerStore } from "./serverStore";

export const MESSAGE_MERGE_SHADOW_EVENT = "slock.web.message_merge_shadow" as const;
export const MATCH_SAMPLE_RATE = 0.01;
export const MAX_PENDING = 32;
export const MAX_PER_SIGNATURE = 5;
export const MAX_EVENTS = 200;
/** What is left for divergences, errors, matches and load_failed once `active` and `summary` are set aside. */
const MAX_ORDINARY_EVENTS = MAX_EVENTS - 2;

const loadMessageMergeShadowCompare = () => import("./messageMergeShadowCompare");

type CompareModule = Awaited<ReturnType<typeof loadMessageMergeShadowCompare>>;
type Emitter = typeof emitWebEvent;
type Pending = { existing: Message; incoming: IncomingMessage; merged: Message };

let emitter: Emitter = emitWebEvent;
// The page may be on its way out: the keepalive send, not the 4 s batch queue.
let summaryEmitter: Emitter = emitSummaryBeforeUnload;
let randomFn: () => number = Math.random;
let enabledFn: () => boolean = flagOn;
let loader: () => Promise<CompareModule> = loadMessageMergeShadowCompare;

let compareModule: CompareModule | null = null;
let disabled = false;
let draining: Promise<void> | null = null;
let pending: Pending[] = [];
let dropped = 0;
let compared = 0;
let eventsSent = 0;
const signatureCounts = new Map<string, number>();
const resultCounts = { match: 0, diverged: 0, error: 0 };
let activeSent = false;
let removeHideListeners: (() => void) | null = null;

function flagOn(): boolean {
  return readServerFeatureFlag(useServerStore.getState().current?.id, MESSAGE_SYNC_CORE_SHADOW_FLAG_KEY);
}

function emitSummaryBeforeUnload(...[name, attrs]: Parameters<Emitter>): void {
  void emitWebEventAndFlushBeforeUnload(name as typeof MESSAGE_MERGE_SHADOW_EVENT, attrs);
}

function withTotals(attrs: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  return { ...attrs, compared_count: compared, dropped_count: dropped };
}

function emit(attrs: Record<string, string | number | boolean>): void {
  if (eventsSent >= MAX_ORDINARY_EVENTS) return;
  eventsSent += 1;
  emitter(MESSAGE_MERGE_SHADOW_EVENT, withTotals(attrs));
}

function sendSummary(): void {
  if (!removeHideListeners) return;
  removeHideListeners();
  removeHideListeners = null;
  summaryEmitter(MESSAGE_MERGE_SHADOW_EVENT, withTotals({
    outcome: "summary",
    sample_rate: 1,
    match_count: resultCounts.match,
    diverged_count: resultCounts.diverged,
    error_count: resultCounts.error,
  }));
}

/** Once a page: report that the compare ran, and wait for the page to be hidden to say how it went. */
function becomeActive(): void {
  activeSent = true;
  emitter(MESSAGE_MERGE_SHADOW_EVENT, withTotals({ outcome: "active", sample_rate: 1 }));
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") sendSummary();
  };
  window.addEventListener("pagehide", sendSummary);
  document.addEventListener("visibilitychange", onVisibilityChange);
  removeHideListeners = () => {
    window.removeEventListener("pagehide", sendSummary);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

function signatureOf(result: ShadowCompareResult): string {
  if (result.outcome === "error") return `error|${result.errorName}|${result.incomingShape}`;
  if (result.outcome === "diverged") return `diverged|${result.ktDecision}|${result.incomingShape}|${result.diffFields.join(",")}`;
  return "match";
}

function report(result: ShadowCompareResult): void {
  if (result.outcome === "match") {
    if (randomFn() < MATCH_SAMPLE_RATE) {
      emit({ outcome: "match", kt_decision: result.ktDecision, incoming_shape: result.incomingShape, sample_rate: MATCH_SAMPLE_RATE });
    }
    return;
  }
  const signature = signatureOf(result);
  const seen = (signatureCounts.get(signature) ?? 0) + 1;
  signatureCounts.set(signature, seen);
  if (seen > MAX_PER_SIGNATURE) return;
  emit(result.outcome === "diverged"
    ? {
      outcome: "diverged",
      kt_decision: result.ktDecision,
      incoming_shape: result.incomingShape,
      diff_fields: result.diffFields.join(","),
      diff_count: result.diffFields.length,
      signature_seen: seen,
      sample_rate: 1,
    }
    : { outcome: "error", error_name: result.errorName, incoming_shape: result.incomingShape, signature_seen: seen, sample_rate: 1 });
}

async function drain(): Promise<void> {
  if (!compareModule) {
    try {
      compareModule = await loader();
    } catch {
      disabled = true;
      pending = [];
      emit({ outcome: "load_failed", sample_rate: 1 });
      return;
    }
  }
  const batch = pending;
  pending = [];
  for (const { existing, incoming, merged } of batch) {
    compared += 1;
    const result = compareModule.compareMessageMerge(existing, incoming, merged);
    resultCounts[result.outcome] += 1;
    report(result);
    if (!activeSent) becomeActive();
  }
}

function scheduleDrain(): void {
  if (draining) return;
  draining = new Promise<void>((resolve) => setTimeout(resolve, 0))
    .then(drain)
    .catch(() => {
      disabled = true;
    })
    .finally(() => {
      draining = null;
      if (pending.length > 0 && !disabled) scheduleDrain();
    });
}

/** Queue a merge for the shadow compare when the flag is on. Returns `merged`, always. */
export function shadowMessageMerge(existing: Message, incoming: IncomingMessage, merged: Message): Message {
  // Nothing more can be reported once the page's events are spent: stop comparing too.
  if (disabled || eventsSent >= MAX_ORDINARY_EVENTS) return merged;
  try {
    if (!enabledFn()) return merged;
    if (pending.length >= MAX_PENDING) {
      dropped += 1;
      return merged;
    }
    pending.push({ existing, incoming, merged });
    scheduleDrain();
  } catch {
    disabled = true;
  }
  return merged;
}

export interface MessageMergeShadowTestOverrides {
  emitter?: Emitter;
  /** Where `summary` goes (the keepalive path in the app); `emitter` when not given. */
  summaryEmitter?: Emitter;
  random?: () => number;
  enabled?: () => boolean;
  loader?: () => Promise<CompareModule>;
}

/** Test seam: resets every counter, then applies the overrides. */
export function __setMessageMergeShadowForTest(overrides: MessageMergeShadowTestOverrides | null): void {
  emitter = overrides?.emitter ?? emitWebEvent;
  summaryEmitter = overrides?.summaryEmitter ?? overrides?.emitter ?? emitSummaryBeforeUnload;
  randomFn = overrides?.random ?? Math.random;
  enabledFn = overrides?.enabled ?? flagOn;
  loader = overrides?.loader ?? loadMessageMergeShadowCompare;
  compareModule = null;
  disabled = false;
  draining = null;
  pending = [];
  dropped = 0;
  compared = 0;
  eventsSent = 0;
  signatureCounts.clear();
  resultCounts.match = 0;
  resultCounts.diverged = 0;
  resultCounts.error = 0;
  activeSent = false;
  removeHideListeners?.();
  removeHideListeners = null;
}

/** Test seam: resolves once every queued compare has run. */
export async function __flushMessageMergeShadowForTest(): Promise<void> {
  while (draining) await draining;
}
