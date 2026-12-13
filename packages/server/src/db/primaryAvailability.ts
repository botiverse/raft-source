import { AsyncLocalStorage } from "node:async_hooks";
import { recordTraceEvent } from "../tracing/semanticTrace";

const requestScope = new AsyncLocalStorage<boolean>();
export function withPrimaryRequestGuard<T>(run: () => T): T {
  return requestScope.run(true, run);
}

const transportCodes = new Set([
  "57P01", "57P02", "57P03", "ECONNREFUSED", "ECONNRESET", "EPIPE",
  "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "CONNECT_TRANSPORT_TIMEOUT",
]);
function isTransportFailure(error: object): boolean {
  const { code, message } = error as { code?: string; message?: string };
  if (/waiting for a connect permit|timeout exceeded when trying to connect|too many .*connections/i.test(message ?? "")) return false;
  return transportCodes.has(code ?? "") || /^08[0-9A-Z]{3}$/.test(code ?? "")
    || /connection terminated unexpectedly|connection terminated due to connection timeout/i.test(message ?? "");
}

const observed = new WeakSet<object>();
export class PrimaryUnavailableError extends Error {
  constructor() { super("Primary database temporarily unavailable"); }
}

export function isPrimaryUnavailableError(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === "object" && !seen.has(error)) {
    if (error instanceof PrimaryUnavailableError || observed.has(error)) return true;
    seen.add(error);
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

export function primaryAvailabilityEnforced(): boolean {
  const override = process.env.PRIMARY_AVAILABILITY_ENFORCE;
  return override === undefined ? process.env.DEPLOYMENT_ENV === "staging" : override === "true";
}

type OutageReason = "request_burst_confirmed" | "consecutive_probe_failures";
type TransitionReason = OutageReason | "healthy_probes";

export class PrimaryAvailability {
  available = true;
  recoveredAt = 0;
  admissionEpoch = 0;
  private consecutiveProbeFailures = 0;
  private firstFailedProbeAtMs: number | null = null;
  private lastProbeAtMs: number | null = null;
  private requestFailures = 0;
  private successes = 0;

  private readonly transition: (available: boolean, reason: TransitionReason) => void;

  constructor(transition: (available: boolean, reason: TransitionReason) => void = () => {}) {
    this.transition = transition;
  }

  requestProbe?: () => void;

  recordFailure() {
    this.successes = 0;
    if (++this.requestFailures === 3 && this.available) this.requestProbe?.();
  }

  private trip(reason: OutageReason) {
    if (this.available) {
      this.available = false;
      this.admissionEpoch++;
      this.transition(false, reason);
    }
  }

  recordProbe(success: boolean, error?: unknown) {
    this.lastProbeAtMs = Date.now();
    if (!success) {
      if (!isPrimaryUnavailableError(error)) return; // Local pool pressure is inconclusive.
      this.firstFailedProbeAtMs ??= this.lastProbeAtMs;
      this.consecutiveProbeFailures++;
      this.successes = 0;
      if (this.requestFailures >= 3) this.trip("request_burst_confirmed");
      else if (this.consecutiveProbeFailures >= 3) this.trip("consecutive_probe_failures");
      return;
    }
    this.firstFailedProbeAtMs = null;
    this.consecutiveProbeFailures = 0;
    this.requestFailures = 0;
    if (++this.successes >= 2 && !this.available) {
      this.available = true;
      this.recoveredAt = Date.now();
      this.transition(true, "healthy_probes");
    }
  }

  snapshot() {
    return {
      admissionEpoch: this.admissionEpoch,
      consecutiveProbeFailures: this.consecutiveProbeFailures,
      firstFailedProbeAtMs: this.firstFailedProbeAtMs,
      lastProbeAtMs: this.lastProbeAtMs,
      fastFail: primaryAvailabilityEnforced() && !this.available,
    };
  }
}

export const primaryAvailability = new PrimaryAvailability((available, reason) => {
  const attrs = { available, enforcing: primaryAvailabilityEnforced(), reason };
  console.warn("[db] primary availability changed", attrs);
  recordTraceEvent("server.db.primary_availability.changed", attrs);
});

export function getPrimaryAvailabilitySnapshot() {
  return primaryAvailability.snapshot();
}

export function observePrimaryError(error: unknown) {
  if (!error || typeof error !== "object" || observed.has(error) || !isTransportFailure(error)) return;
  observed.add(error);
  if (requestScope.getStore() && !probeScope.getStore()) primaryAvailability.recordFailure();
}

// The owner initializes its vote state before registering. A failed check
// closes new primary checkouts, including jobs and socket-originated work.
type AdmissionCheck = (admissionEpoch: number) => boolean;
let admissionCheck: AdmissionCheck | undefined;
let acknowledgedEpoch: number | null = null;
export function registerPrimaryAdmissionCheck(check: AdmissionCheck): () => void {
  if (admissionCheck) throw new Error("Primary admission check already registered");
  admissionCheck = check;
  acknowledgedEpoch = null;
  return () => { if (admissionCheck === check) admissionCheck = undefined; };
}

function voteAdmitsPrimary(): boolean {
  if (!admissionCheck) return true;
  if (!primaryAvailability.available) return false;
  const epoch = primaryAvailability.admissionEpoch;
  if (acknowledgedEpoch === epoch) return true;
  try {
    if (!admissionCheck(epoch)) return false;
    acknowledgedEpoch = epoch;
    return true;
  } catch {
    return false;
  }
}

export function primaryAdmissionOpen(): boolean {
  return !primaryAvailabilityEnforced() || (primaryAvailability.available && voteAdmitsPrimary());
}

const probeScope = new AsyncLocalStorage<boolean>();
export function isPrimaryProbe(): boolean { return probeScope.getStore() === true; }

export function withPrimaryProbe<T>(run: () => T): T {
  return probeScope.run(true, run);
}

export function primaryCheckoutBlocked(): boolean {
  if (!primaryAvailabilityEnforced() || probeScope.getStore()) return false;
  return (!primaryAvailability.available && requestScope.getStore() === true) || !voteAdmitsPrimary();
}

/** Each scheduler draws its own offset. Skipped ticks are never queued or replayed. */
export function primaryJobReady(state = primaryAvailability, jitterMs = Math.floor(Math.random() * 5_000)) {
  return () => !primaryAvailabilityEnforced() || state.available && voteAdmitsPrimary() && (state.recoveredAt === 0 || Date.now() >= state.recoveredAt + jitterMs);
}
