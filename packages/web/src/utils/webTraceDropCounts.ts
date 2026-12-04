// Counts of scheduled web trace records given up after network failures
// (#triage:#563, same event as the mobile app, #triage:#562). webAuthTrace.ts
// records them when it gives a record up (`aged_out`: 30 minutes after its
// first failed send; `queue_cap`: the oldest records over the 500-record queue
// cap) and reports them as `slock.client_trace.dropped` events in the next
// batch it sends, one event per reason with a count.
//
// - Counts belong to the (serverId, principalId) the dropped records were bound
//   to; reading or recording them under another pair resets them first, so one
//   account's drops are never reported under another.
// - A send takes a snapshot; only an accepted (2xx) send clears the counts, so
//   a failed send loses nothing. The events are rebuilt from the counts on
//   every send, never queued. Clearing (not subtracting) is safe because drops
//   are only recorded inside webAuthTrace.ts's single-flight flushAuthTraces,
//   so none can be recorded between a send's snapshot and its commit.
// - RAFT_PRIVACY_MODE: nothing is counted unless sends are allowed, and the
//   counts are cleared when privacy mode turns on.
// - `oldest_dropped_age_s`: whole seconds from the oldest dropped record's own
//   timestamp (event `time`, span `end_time`: when it was emitted) to when it
//   was given up.
//
// No import of webAuthTrace.ts (it imports this module).
import { subscribePrivacyMode } from "../store/privacyMode";
import { privacyAllowsSend } from "./webTelemetryPrivacyHold";

export type TraceDropReason = "aged_out" | "queue_cap";

const REASONS: readonly TraceDropReason[] = ["aged_out", "queue_cap"];

interface DropTally {
  count: number;
  /** Largest record age at drop time, ms; null when no record had a readable timestamp. */
  oldestAgeMs: number | null;
}

export interface TraceDropSnapshot {
  readonly serverId: string;
  readonly principalId: string;
  readonly tallies: Readonly<Record<TraceDropReason, DropTally>>;
}

let owner: { serverId: string; principalId: string } | null = null;
let tallies: Record<TraceDropReason, DropTally> = emptyTallies();

function emptyTallies(): Record<TraceDropReason, DropTally> {
  return { aged_out: { count: 0, oldestAgeMs: null }, queue_cap: { count: 0, oldestAgeMs: null } };
}

/** Forget every count (a principal/server change, privacy mode on, tests). */
export function resetTraceDropCounts(): void {
  owner = null;
  tallies = emptyTallies();
}

subscribePrivacyMode((state) => {
  if (state === "on") resetTraceDropCounts();
});

function claim(serverId: string, principalId: string): void {
  if (owner && owner.serverId === serverId && owner.principalId === principalId) return;
  tallies = emptyTallies();
  owner = { serverId, principalId };
}

/**
 * Count records of (serverId, principalId) given up for `reason`. `recordTimesMs`
 * holds each dropped record's own timestamp (NaN when unreadable).
 */
export function recordTraceDrops(
  serverId: string,
  principalId: string,
  reason: TraceDropReason,
  recordTimesMs: readonly number[],
  nowMs: number,
): void {
  if (recordTimesMs.length === 0 || !privacyAllowsSend()) return;
  claim(serverId, principalId);
  const tally = tallies[reason];
  tally.count += recordTimesMs.length;
  for (const timeMs of recordTimesMs) {
    if (!Number.isFinite(timeMs)) continue;
    const ageMs = Math.max(0, nowMs - timeMs);
    tally.oldestAgeMs = Math.max(tally.oldestAgeMs ?? 0, ageMs);
  }
}

/** The counts a send under (serverId, principalId) should report, or null when there are none. */
export function takeTraceDropSnapshot(serverId: string, principalId: string): TraceDropSnapshot | null {
  if (!owner) return null;
  if (owner.serverId !== serverId || owner.principalId !== principalId) {
    resetTraceDropCounts();
    return null;
  }
  if (REASONS.every((reason) => tallies[reason].count === 0)) return null;
  return { serverId, principalId, tallies: { aged_out: { ...tallies.aged_out }, queue_cap: { ...tallies.queue_cap } } };
}

/** Attrs of the `slock.client_trace.dropped` events for a snapshot: one per reason with a count. */
export function traceDropEventAttrs(snapshot: TraceDropSnapshot | null): Array<Record<string, unknown>> {
  if (!snapshot) return [];
  return REASONS.filter((reason) => snapshot.tallies[reason].count > 0).map((reason) => {
    const { count, oldestAgeMs } = snapshot.tallies[reason];
    return {
      dropped_count: count,
      reason,
      ...(oldestAgeMs === null ? {} : { oldest_dropped_age_s: Math.floor(oldestAgeMs / 1000) }),
    };
  });
}

/** The send carrying `snapshot` was accepted: clear the counts it reported (single flight: nothing came after). */
export function commitTraceDropSnapshot(snapshot: TraceDropSnapshot | null): void {
  if (!snapshot || !owner || owner.serverId !== snapshot.serverId || owner.principalId !== snapshot.principalId) return;
  tallies = emptyTallies();
}
