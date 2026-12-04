// #132: server-side guard for Report issue diagnostics bundles, per machine.
// At most FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR requests in any rolling hour,
// and none while an earlier one is still being packed (Tenny a5eb3049 point 6).
// The daemon applies the same rule; this copy also covers daemons that would
// not, and keeps a flood of reports from ever reaching the machine.
//
// In memory is enough: the route only runs on the replica that holds the
// machine's connection (handleMachineLocalRouting), and the daemon's own
// limiter still holds across a server restart.
import { FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR } from "@botiverse/raft-shared";

const HOUR_MS = 60 * 60 * 1000;
/** A request the daemon never answered stops counting as "packing" after this. */
export const FEEDBACK_DIAGNOSTICS_BUNDLE_INFLIGHT_TTL_MS = 10 * 60 * 1000;

export type FeedbackDiagnosticsBundleAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "busy" | "rate_limited"; retryAfterMs: number };

export class FeedbackDiagnosticsBundleLimiter {
  private readonly started = new Map<string, number[]>();
  private readonly inflight = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxPerHour: number = FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_PER_HOUR,
  ) {}

  /** Take a slot for `machineId`; call `release` when the daemon answered or the request ended. */
  admit(machineId: string): FeedbackDiagnosticsBundleAdmission {
    const now = this.now();
    const inflightAt = this.inflight.get(machineId);
    if (inflightAt !== undefined && now - inflightAt < FEEDBACK_DIAGNOSTICS_BUNDLE_INFLIGHT_TTL_MS) {
      return { ok: false, reason: "busy", retryAfterMs: FEEDBACK_DIAGNOSTICS_BUNDLE_INFLIGHT_TTL_MS - (now - inflightAt) };
    }
    const recent = (this.started.get(machineId) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= this.maxPerHour) {
      this.started.set(machineId, recent);
      return { ok: false, reason: "rate_limited", retryAfterMs: HOUR_MS - (now - recent[0]!) };
    }
    recent.push(now);
    this.started.set(machineId, recent);
    this.inflight.set(machineId, now);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        if (this.inflight.get(machineId) === now) this.inflight.delete(machineId);
      },
    };
  }
}

export const feedbackDiagnosticsBundleLimiter = new FeedbackDiagnosticsBundleLimiter();
