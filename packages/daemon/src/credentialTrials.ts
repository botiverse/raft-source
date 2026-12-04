// A sign-in held invalid heals on its own (the circuit breaker of a
// `user_reauth` record). While the ProviderLimitLedger holds a credential's
// `user_reauth` record, its sign-in is tried again with the cheapest probe the
// daemon has: the account-usage read of the runtime (one HTTP call to the
// provider with the same sign-in, no model turn). The first trial runs
// CREDENTIAL_TRIAL_FIRST_DELAY_MS after the record, each failed or
// inconclusive one doubles the wait, up to CREDENTIAL_TRIAL_MAX_DELAY_MS.
// - The sign-in reads as working (`valid`): the record is released
//   (`trial_passed`), on both hosts, as model output would release it. A
//   record again within one wait of that release (the usage read works, the
//   model calls do not) counts as a failed trial: the waits keep growing.
// - It is still refused (`invalid`): the record is recorded again (its time is
//   the trial's: a record that keeps being confirmed never ages out of the
//   readiness file) and the next trial waits longer.
// - The read says nothing (`inconclusive`: a network failure, a runtime with no
//   usage reading): the next trial waits longer.
// A trial also runs at once, past the wait, on a start of an agent the record
// holds (a person's start or restart, an agent that arrived on this machine:
// the record it inherits is not trusted) and on a record restored at startup
// (`trialNow`). One trial per credential (ledger key) at a time, whichever
// host or agent asks, and at most one asked-for trial per
// CREDENTIAL_TRIAL_MIN_GAP_MS. Who can probe a credential registers a prober
// (the daemon for machine logins, each host for its live agents); none
// available (no agent on the credential is live) means no trial until one
// starts (a backoff trial that finds none waits CREDENTIAL_TRIAL_MAX_DELAY_MS
// and looks again). Plan (`user_model_access`) and billing records are not tried: a
// usage read cannot tell whether the plan has the model or the balance is
// paid. Those are tried by a real delivery (both hosts' delivery trials) and
// end at the latest when the record expires (#proj-runtime:#107,
// CREDENTIAL_INVALID_HOLD_MAX_MS). `close` (the hosts' shutdown) ends every wait: no read runs after it.
//
// The coordinator also carries quota re-check requests to the hosts
// (`requestQuotaRecheck`): a credential that changed on disk to the same
// account keeps its quota hold, and the hosts read its usage again.

import { logger } from "./logger";
import type { CredentialInvalidRecord, ProviderLimitChange, ProviderLimitCredentialKey, ProviderLimitLedger } from "./providerLimitLedger";
import { providerLimitCredentialKeyKind } from "./providerLimitLedger";

export const CREDENTIAL_TRIAL_FIRST_DELAY_MS = 5 * 60_000;
export const CREDENTIAL_TRIAL_MAX_DELAY_MS = 30 * 60_000;
/** The least time between two trials of one credential that a start or a restore asks for. */
export const CREDENTIAL_TRIAL_MIN_GAP_MS = 60_000;

export type CredentialTrialVerdict = "valid" | "invalid" | "inconclusive";
export type CredentialTrialTrigger = "backoff" | "agent_start" | "restored";

export interface CredentialTrialProbe {
  host: "legacy" | "oar" | "daemon";
  agentId?: string;
  run: () => Promise<CredentialTrialVerdict>;
  /** The trial's trace, in the prober's own trace stream. */
  trace: (attrs: Record<string, unknown>) => void;
}

/** A probe of the sign-in `key`, or null when this prober cannot probe it now. */
export type CredentialTrialProber = (key: ProviderLimitCredentialKey) => CredentialTrialProbe | null;

export interface CredentialTrialOptions {
  firstDelayMs?: number;
  maxDelayMs?: number;
  minGapMs?: number;
  now?: () => number;
}

interface TrialState {
  /** Failed or inconclusive trials since the record began. */
  failures: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  lastTrialAtMs: number | null;
  /** When a passed trial released the record (kept to see it come back). */
  releasedAtMs: number | null;
}

/** The record a trial can end: the whole credential's `user_reauth` one. */
function trialRecord(ledger: ProviderLimitLedger, key: ProviderLimitCredentialKey): CredentialInvalidRecord | undefined {
  const record = ledger.invalidFor(key, null);
  return record?.invalidReason === "user_reauth" ? record : undefined;
}

export class CredentialTrials {
  private readonly states = new Map<ProviderLimitCredentialKey, TrialState>();
  private readonly probers: Array<{ prober: CredentialTrialProber; priority: number }> = [];
  private readonly quotaRecheckListeners = new Set<(key: ProviderLimitCredentialKey) => void>();
  private closed = false;
  private options: Required<CredentialTrialOptions>;
  /** Set while a trial itself records the record again: that is not a new record. */
  private reRecording = false;

  constructor(private readonly ledger: ProviderLimitLedger, options: CredentialTrialOptions = {}) {
    this.options = {
      firstDelayMs: CREDENTIAL_TRIAL_FIRST_DELAY_MS,
      maxDelayMs: CREDENTIAL_TRIAL_MAX_DELAY_MS,
      minGapMs: CREDENTIAL_TRIAL_MIN_GAP_MS,
      now: Date.now,
      ...options,
    };
    ledger.subscribe((change) => this.onLedgerChange(change));
  }

  configure(options: CredentialTrialOptions): void {
    this.options = { ...this.options, ...options };
  }

  /** Registers a prober; a lower `priority` is asked first. */
  addProber(prober: CredentialTrialProber, priority = 1): () => void {
    const entry = { prober, priority };
    this.probers.push(entry);
    this.probers.sort((a, b) => a.priority - b.priority);
    return () => {
      const at = this.probers.indexOf(entry);
      if (at >= 0) this.probers.splice(at, 1);
    };
  }

  /** Each host reads the quota of its agents on `key` again (`requestQuotaRecheck`). */
  onQuotaRecheck(listener: (key: ProviderLimitCredentialKey) => void): () => void {
    this.quotaRecheckListeners.add(listener);
    return () => { this.quotaRecheckListeners.delete(listener); };
  }

  /** The quota hold on `key` is read again by the hosts (their usual cooldowns apply). */
  requestQuotaRecheck(key: ProviderLimitCredentialKey): void {
    for (const listener of [...this.quotaRecheckListeners]) {
      try {
        listener(key);
      } catch (error) {
        logger.warn(`[Daemon] quota re-check request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Shutdown: every wait ends and no trial starts any more. */
  close(): void {
    this.closed = true;
    for (const state of this.states.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    }
    this.states.clear();
  }

  /** The wait before the next trial after `failures` failed or inconclusive ones. */
  delayMs(failures: number): number {
    return Math.min(this.options.maxDelayMs, this.options.firstDelayMs * 2 ** Math.min(failures, 20));
  }

  /** Whether a trial of `key` is running now. */
  running(key: ProviderLimitCredentialKey): boolean {
    return this.states.get(key)?.inFlight === true;
  }

  /**
   * A trial of `key` now, past the wait (a start of an agent the record
   * holds, a record restored at startup), unless one runs or ran within
   * CREDENTIAL_TRIAL_MIN_GAP_MS. Nothing when no `user_reauth` record holds it.
   */
  trialNow(key: ProviderLimitCredentialKey, trigger: Exclude<CredentialTrialTrigger, "backoff">): void {
    if (this.closed || !trialRecord(this.ledger, key)) return;
    const state = this.state(key);
    if (state.inFlight) return;
    if (state.lastTrialAtMs !== null && this.options.now() - state.lastTrialAtMs < this.options.minGapMs) return;
    void this.run(key, trigger);
  }

  private state(key: ProviderLimitCredentialKey): TrialState {
    let state = this.states.get(key);
    if (!state) this.states.set(key, state = { failures: 0, timer: null, inFlight: false, lastTrialAtMs: null, releasedAtMs: null });
    return state;
  }

  private onLedgerChange(change: ProviderLimitChange): void {
    if (change.kind === "invalid_recorded") {
      if (this.closed || this.reRecording || change.record.invalidReason !== "user_reauth") return;
      const state = this.state(change.key);
      if (state.releasedAtMs !== null) {
        // Refused again within one wait of a passed trial: the trial proved nothing.
        state.failures = this.options.now() - state.releasedAtMs <= this.delayMs(state.failures) ? state.failures + 1 : 0;
        state.releasedAtMs = null;
      }
      if (!state.timer && !state.inFlight) this.schedule(change.key, state);
      return;
    }
    if (change.kind === "invalid_released" && !trialRecord(this.ledger, change.key)) this.forget(change.key);
  }

  private forget(key: ProviderLimitCredentialKey): void {
    const state = this.states.get(key);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    // A trial in flight finds the record gone and drops its reading.
    if (!state.inFlight) this.states.delete(key);
    else state.failures = 0;
  }

  private schedule(key: ProviderLimitCredentialKey, state: TrialState, delayMs = this.delayMs(state.failures)): void {
    if (state.timer) clearTimeout(state.timer);
    if (this.closed) return;
    const timer = setTimeout(() => {
      if (state.timer !== timer) return;
      state.timer = null;
      void this.run(key, "backoff");
    }, delayMs);
    timer.unref?.();
    state.timer = timer;
  }

  private probeFor(key: ProviderLimitCredentialKey): CredentialTrialProbe | null {
    for (const { prober } of this.probers) {
      try {
        const probe = prober(key);
        if (probe) return probe;
      } catch (error) {
        logger.warn(`[Daemon] credential trial prober failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return null;
  }

  private async run(key: ProviderLimitCredentialKey, trigger: CredentialTrialTrigger): Promise<void> {
    if (this.closed) return;
    const state = this.state(key);
    if (state.inFlight) return;
    if (!trialRecord(this.ledger, key)) {
      this.forget(key);
      return;
    }
    const probe = this.probeFor(key);
    // No live agent can probe it: the next start of one asks again; a backoff looks again at the longest wait.
    if (!probe) {
      if (trigger === "backoff") this.schedule(key, state, this.options.maxDelayMs);
      return;
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.inFlight = true;
    const startedAtMs = this.options.now();
    state.lastTrialAtMs = startedAtMs;
    let verdict: CredentialTrialVerdict;
    try {
      verdict = await probe.run();
    } catch {
      verdict = "inconclusive";
    } finally {
      state.inFlight = false;
    }
    const current = trialRecord(this.ledger, key);
    const base = {
      trigger,
      verdict,
      credential_key_kind: providerLimitCredentialKeyKind(key),
      host: probe.host,
      ...(probe.agentId ? { agentId: probe.agentId } : {}),
      duration_ms: this.options.now() - startedAtMs,
    };
    if (this.closed) return;
    if (!current) {
      // Released while the probe ran (a sign-in, model output, a stop).
      this.states.delete(key);
      probe.trace({ ...base, outcome: "already_released" });
      return;
    }
    if (verdict === "valid" && current.recordedAtMs <= startedAtMs) {
      this.ledger.releaseInvalid(key, "trial_passed", { host: probe.host, ...(probe.agentId ? { agentId: probe.agentId } : {}) },
        (record) => record.invalidReason === "user_reauth" && record.recordedAtMs <= startedAtMs, startedAtMs);
      // Kept after the release (which forgot it): a record soon after counts this trial as failed.
      this.states.set(key, { ...state, timer: null, inFlight: false, releasedAtMs: this.options.now() });
      probe.trace({ ...base, outcome: "released", failures: state.failures });
      return;
    }
    if (verdict === "invalid") {
      this.reRecording = true;
      try {
        this.ledger.recordInvalid(key, { invalidReason: "user_reauth", recordedAtMs: this.options.now(), ...(current.code ? { code: current.code } : {}) }, { host: probe.host === "daemon" ? "legacy" : probe.host });
      } finally {
        this.reRecording = false;
      }
    }
    // Still refused, unknown, or a newer record came in meanwhile: wait longer.
    if (verdict !== "valid") state.failures += 1;
    if (!this.states.has(key)) this.states.set(key, state);
    this.schedule(key, state);
    probe.trace({
      ...base,
      outcome: verdict === "invalid" ? "re_recorded" : verdict === "valid" ? "superseded" : "backoff",
      failures: state.failures,
      next_trial_in_ms: this.delayMs(state.failures),
    });
  }
}

const trialsByLedger = new WeakMap<ProviderLimitLedger, CredentialTrials>();

/** The one trial coordinator of `ledger` (both hosts and the daemon share it); `options` tune it (tests). */
export function credentialTrialsFor(ledger: ProviderLimitLedger, options?: CredentialTrialOptions): CredentialTrials {
  let trials = trialsByLedger.get(ledger);
  if (!trials) {
    trials = new CredentialTrials(ledger, options);
    trialsByLedger.set(ledger, trials);
  } else if (options) {
    trials.configure(options);
  }
  return trials;
}

/** What an OAR account-usage reading says about the sign-in it was read with. */
export function credentialTrialVerdictOfSnapshotKind(kind: string): CredentialTrialVerdict {
  if (kind === "available") return "valid";
  if (kind === "reauth_required") return "invalid";
  return "inconclusive";
}

/** The same for one account of the daemon's wire snapshot (its `health`). */
export function credentialTrialVerdictOfHealth(health: string | undefined): CredentialTrialVerdict {
  if (health === "ok" || health === "rate_limited") return "valid";
  if (health === "reauth_required") return "invalid";
  return "inconclusive";
}
