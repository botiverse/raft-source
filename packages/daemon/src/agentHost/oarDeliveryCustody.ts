// Delivery custody on the OAR host (#136, docs/contracts/agent-delivery-hold.md).
// To a server that advertises SERVER_CAPABILITY_DELIVERY_HOLD_V1 the host acks
// a server delivery only once the runtime took it, and keeps no delivery while
// the agent's sign-in is held: it states the hold (`agent:delivery:hold`) and
// hands the deliveries back (`agent:delivery:rejected`, reason `held`). The
// server keeps them and, at the stated `nextTrialAtMs`, sends one as a trial.
//
// This module is the trial's circuit breaker, one per sign-in on this machine
// (the provider-limit ledger's credential key): one trial at a time, whichever
// agent on the sign-in it is for; a passed trial releases every agent on it,
// a failed one delays them all. The waits are the sign-in trial's
// (credentialTrials.ts): CREDENTIAL_TRIAL_FIRST_DELAY_MS (5 min) doubling to
// CREDENTIAL_TRIAL_MAX_DELAY_MS (30 min). A used-up quota
// (#proj-runtime:#107) is tried during its wait too: QUOTA_TRIAL_FIRST_DELAY_MS
// (30 min) doubling to QUOTA_TRIAL_MAX_DELAY_MS (4 h), and never later than
// the wait's end (a reported reset, up to 8 days out). Any other provider
// limit (a rate limit's short backoff) is not tried before its wait ends.
//
// A trial has a deadline: the time `begin` states. Overdue (no verdict yet,
// e.g. a delivery behind a 40-minute turn), it stops blocking the sign-in and
// the next arrival may be a new trial; the overdue one is no trial any more
// (oarAgentHost.ts `supersedeTrial`).
//
// The open gate is bounded. From `nextTrialAtMs` the server lets every
// delivery, wake and start of the agent through until the daemon's next frame.
// - A delivery taken as the trial closes it: every agent on the sign-in is
//   stated again with a later `nextTrialAtMs` (DELIVERY_HOLD_TRIAL_WINDOW_MS
//   is not spent waiting for a verdict).
// - A delivery handed back while the gate is open (a second agent's trial
//   delivery, a trial still running) re-states that agent first, so a slow
//   trial costs at most one held rejection per agent and wait.
// - With no delivery at all, the gate closes DELIVERY_HOLD_TRIAL_WINDOW_MS
//   after it opened: the agents are stated again with the next wait (no
//   failure counted, nothing was tried).

import { CREDENTIAL_TRIAL_FIRST_DELAY_MS, CREDENTIAL_TRIAL_MAX_DELAY_MS } from "../credentialTrials";

/**
 * How long the server's gate stays open for a trial no delivery came for:
 * the server's trial timer, its send and the daemon's answer fit in it many
 * times over, and nothing waits behind it but the next restatement.
 */
export const DELIVERY_HOLD_TRIAL_WINDOW_MS = 2 * 60_000;

/**
 * #proj-runtime:#107: the first trial of a used-up quota, after the hit or
 * after a trial began. A wrong quota hold stops the agent entirely; a trial
 * costs one refused request (Tenny: 30 min, not 1 h).
 */
export const QUOTA_TRIAL_FIRST_DELAY_MS = 30 * 60_000;
/** #107: the longest wait between two trials of a used-up quota (30 min, 1 h, 2 h, 4 h, 4 h ...). */
export const QUOTA_TRIAL_MAX_DELAY_MS = 4 * 60 * 60_000;

export interface DeliveryCustodyTimings {
  trialFirstDelayMs: number;
  trialMaxDelayMs: number;
  /** #107: the waits of a used-up quota's trials (QUOTA_TRIAL_*). */
  quotaTrialFirstDelayMs: number;
  quotaTrialMaxDelayMs: number;
  trialWindowMs: number;
  /** AGENT_DELIVERY_PENDING_RENEW_MS: how often a delivery held for a busy runtime is reported pending again. */
  pendingRenewMs: number;
}

export const DEFAULT_DELIVERY_CUSTODY_TIMINGS: Omit<DeliveryCustodyTimings, "pendingRenewMs"> = {
  trialFirstDelayMs: CREDENTIAL_TRIAL_FIRST_DELAY_MS,
  trialMaxDelayMs: CREDENTIAL_TRIAL_MAX_DELAY_MS,
  quotaTrialFirstDelayMs: QUOTA_TRIAL_FIRST_DELAY_MS,
  quotaTrialMaxDelayMs: QUOTA_TRIAL_MAX_DELAY_MS,
  trialWindowMs: DELIVERY_HOLD_TRIAL_WINDOW_MS,
};

/** What the ledger says about when a trial may come: the wait's end, and whether it is a reported reset. */
export interface DeliveryTrialBound {
  /** The ledger's wait ends then (a provider limit); no trial before it, except a used-up quota's (`quota`). */
  untilMs?: number;
  /** `untilMs` is the provider's reported reset: the trial comes then, not after the doubling wait. */
  reportedReset?: boolean;
  /**
   * #107: a used-up quota holds: trials come during its wait, at the quota
   * waits (30 min doubling to 4 h), and at its end at the latest.
   */
  quota?: boolean;
}

/** The trial of one sign-in in flight: for one agent, until its verdict. */
export interface DeliveryTrialInFlight {
  agentId: string;
  startedAtMs: number;
}

/**
 * One sign-in's breaker. `nextTrialAtMs` is what every held agent on it
 * states; `onWindowClosed` runs when a trial window passed with no trial (the
 * host states the agents again).
 */
export class DeliveryTrialBreaker {
  failures = 0;
  nextTrialAtMs: number;
  /** #107: the hold is a used-up quota's (the quota waits apply). */
  private quota: boolean;
  /** #107 review: the ledger's latest bound (a lapse or a postpone keeps to it too). */
  private bound: DeliveryTrialBound;
  trial: DeliveryTrialInFlight | null = null;
  private windowTimer: ReturnType<typeof setTimeout> | null = null;
  private dueTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  /**
   * `onDue` runs when the stated time comes (a host input held behind the
   * hold, a start's first input, may then be the trial: the server sends
   * nothing for it).
   */
  constructor(
    private readonly timings: Omit<DeliveryCustodyTimings, "pendingRenewMs">,
    private readonly now: () => number,
    private readonly onWindowClosed: () => void,
    bound: DeliveryTrialBound = {},
    private readonly onDue: () => void = () => {},
  ) {
    this.quota = bound.quota === true;
    this.bound = bound;
    this.nextTrialAtMs = this.nextAfterWait(bound);
    this.armWindow();
  }

  /** The wait after `failures` failed trials: 5 min doubling to 30 min. */
  delayMs(failures = this.failures): number {
    return Math.min(this.timings.trialMaxDelayMs, this.timings.trialFirstDelayMs * 2 ** Math.min(failures, 20));
  }

  /** #107: the longest a used-up quota waits for its next trial: 30 min doubling to 4 h. */
  quotaDelayMs(failures = this.failures): number {
    return Math.min(this.timings.quotaTrialMaxDelayMs, this.timings.quotaTrialFirstDelayMs * 2 ** Math.min(failures, 20));
  }

  /** A trial may start now: none runs and the stated time has come. */
  /**
   * A trial may start now: the stated time has come, and no trial runs or
   * the one running is overdue (no verdict by the time `begin` stated: a
   * delivery waiting behind a long turn, say). An overdue trial stops
   * blocking the sign-in: the next arrival may be a new trial
   * (`begin` returns the one it supersedes).
   */
  due(nowMs = this.now()): boolean {
    return !this.disposed && nowMs >= this.nextTrialAtMs;
  }

  /** Whether a trial runs and is not overdue. */
  running(nowMs = this.now()): boolean {
    return this.trial !== null && nowMs < this.nextTrialAtMs;
  }

  /**
   * The delivery taken now is the trial: the gate closes until the next wait,
   * which is also the trial's deadline. Returns the agent of an overdue trial
   * this one supersedes (it waits for its own verdict, which no longer counts
   * a failure), or null.
   */
  begin(agentId: string): string | null {
    const now = this.now();
    const superseded = this.trial?.agentId ?? null;
    this.trial = { agentId, startedAtMs: now };
    this.nextTrialAtMs = now + this.delayMs();
    this.clearWindow();
    this.armDue();
    return superseded;
  }

  /** The trial failed (or was given up): the waits double; a reported reset is tried at that reset. */
  fail(bound: DeliveryTrialBound = {}): void {
    this.trial = null;
    this.failures += 1;
    this.quota = bound.quota === true;
    this.bound = bound;
    this.nextTrialAtMs = this.nextAfterWait(bound);
    this.armWindow();
  }

  /** A trial now, past the wait (a sign-in changed on disk, an agent started): false while one runs. */
  trialNow(): boolean {
    if (this.disposed || this.running()) return false;
    this.nextTrialAtMs = this.now();
    this.armWindow();
    return true;
  }

  /**
   * A delivery is handed back while the gate is open (the stated time came,
   * or a trial runs past it): the next time moves out by one wait so the
   * gate closes. True when it moved.
   */
  postpone(nowMs = this.now()): boolean {
    if (this.disposed || nowMs < this.nextTrialAtMs) return false;
    this.nextTrialAtMs = this.laterWait();
    if (this.trial === null) this.armWindow();
    else this.armDue();
    return true;
  }

  /** The trial's agent left before a verdict: no trial runs, the next is due now. */
  abandonTrial(): boolean {
    if (this.disposed) return false;
    this.trial = null;
    return this.trialNow();
  }

  /**
   * The ledger now names a reported reset (a usage read shortened the wait):
   * tried then, unless a trial runs. A used-up quota's mid-wait trial that
   * comes sooner stays (#107).
   */
  reportedReset(untilMs: number): boolean {
    if (this.disposed || this.trial !== null) return false;
    // A used-up quota's mid-wait trial already stated is never pushed out (a re-sync reads the same reset again).
    const next = this.quota ? Math.min(untilMs, this.nextTrialAtMs) : untilMs;
    if (next === this.nextTrialAtMs) return false;
    this.nextTrialAtMs = next;
    this.armWindow();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.trial = null;
    this.clearWindow();
  }

  /**
   * #107 review: the hold is now of another kind (a quota's, or no longer):
   * the next time follows the new bound, unless a trial runs. True when it moved.
   */
  rebound(bound: DeliveryTrialBound): boolean {
    if (this.disposed) return false;
    const quota = bound.quota === true;
    this.bound = bound;
    if (quota === this.quota) return false;
    this.quota = quota;
    if (this.trial !== null) return false;
    const next = this.nextAfterWait(bound);
    if (next === this.nextTrialAtMs) return false;
    this.nextTrialAtMs = next;
    this.armWindow();
    return true;
  }

  /** The next time after a lapse or a postpone (no failure counted): the bound's wait, never one already over. */
  private laterWait(): number {
    const next = this.nextAfterWait(this.bound);
    return next > this.now() ? next : this.now() + this.delayMs();
  }

  private nextAfterWait(bound: DeliveryTrialBound): number {
    const atWaitEnd = bound.reportedReset && bound.untilMs !== undefined ? bound.untilMs : Math.max(this.now() + this.delayMs(), bound.untilMs ?? 0);
    // #107: a used-up quota's long wait is tried during it, at the quota waits.
    return bound.quota ? Math.min(atWaitEnd, this.now() + this.quotaDelayMs()) : atWaitEnd;
  }

  /** The window from `nextTrialAtMs` for DELIVERY_HOLD_TRIAL_WINDOW_MS; passed with no trial, the next wait starts. */
  private armWindow(): void {
    this.clearWindow();
    if (this.disposed) return;
    this.armDue();
    const timer = setTimeout(() => {
      if (this.windowTimer !== timer) return;
      this.windowTimer = null;
      if (this.disposed || this.trial !== null) return;
      this.nextTrialAtMs = this.laterWait();
      this.armWindow();
      this.onWindowClosed();
    }, Math.max(0, this.nextTrialAtMs - this.now()) + this.timings.trialWindowMs);
    timer.unref?.();
    this.windowTimer = timer;
  }

  /** `onDue` at the stated time (also a running trial's deadline). */
  private armDue(): void {
    if (this.dueTimer) clearTimeout(this.dueTimer);
    const due = setTimeout(() => {
      if (this.dueTimer !== due) return;
      this.dueTimer = null;
      if (this.disposed) return;
      // A timer may fire a millisecond before the clock reads the time: armed again, never lost.
      if (this.now() < this.nextTrialAtMs) {
        this.armDue();
        return;
      }
      this.onDue();
    }, Math.max(0, this.nextTrialAtMs - this.now()));
    due.unref?.();
    this.dueTimer = due;
  }

  private clearWindow(): void {
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.dueTimer = null;
  }
}
