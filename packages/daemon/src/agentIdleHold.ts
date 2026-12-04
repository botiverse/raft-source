// How long an idle-gated action (agentIdle.ts) has been held by the same
// reason. A gate that keeps being refused for the same reason (a background
// task count that never returns to zero, a delivery stuck in flight) is
// otherwise invisible: each refusal on its own looks routine. Past
// IDLE_HOLD_LONG_MS the APM traces `daemon.agent.idle_hold_long` once per
// hold episode.
//
// #proj-runtime:#108: past IDLE_HOLD_CAP_MS a `spec_restart` hold has its
// end (checked by reconcile, the 10-minute sweep at the latest). Legacy
// host: held only by a delivery or mention in flight, the restart goes ahead
// (what was not yet told wakes the next process; what was told stays unread
// on the server). Both hosts: held by a turn still running, it keeps waiting
// (a restart would lose the turn's work) and the owner is told (`waitNotice`
// `config_waiting`). The OAR host's in-flight deliveries are held deliveries
// with their own ends, so it never restarts at the cap. `session_rotation`
// and `cold_idle` hold nothing anyone waits for (no delivery, no config):
// traced only.

/** A hold this long, by one reason, is traced. */
export const IDLE_HOLD_LONG_MS = 30 * 60_000;
/** A hold this long, by one reason, reaches its cap (`stage: "cap"`). */
export const IDLE_HOLD_CAP_MS = 2 * 60 * 60_000;

/**
 * Past its cap, a legacy-host `spec_restart` held by this reason restarts
 * anyway: a delivery or mention in flight settles in seconds, so one still
 * open after the cap is bookkeeping stuck. The stop's close wakes the next
 * process for what was not yet told; what was told stays unread on the
 * server for the next wake. A running turn (`agent_busy`) keeps waiting (its owner
 * is told); background tasks (only a features drift waits for them) keep
 * waiting too, with their own health checks. Workers (the OAR host's only) have
 * their own, shorter cap there (`SPEC_RESTART_WORKERS_CAP_MS`).
 */
export function idleHoldCapRestarts(reason: string): boolean {
  return reason === "delivery_in_flight" || reason === "mention_in_flight";
}

/**
 * `spec_restart`: the runtime spec restart (reconcile, reconciler step 7;
 * `features_restart` before it). `cold_idle`: the cold-idle stop of a process
 * already past the cold gap (reconcile, reconciler step 8b).
 */
export type IdleHoldGate = "spec_restart" | "session_rotation" | "cold_idle";

export interface IdleHoldLong {
  gate: IdleHoldGate;
  reason: string;
  heldMs: number;
  /** `long`: past IDLE_HOLD_LONG_MS (traced); `cap`: past IDLE_HOLD_CAP_MS. */
  stage: "long" | "cap";
}

interface Hold {
  processKey: string;
  reason: string;
  sinceMs: number;
  emitted: boolean;
  capped: boolean;
}

/**
 * One hold per agent and gate. An episode lasts while every observation
 * names the same reason for the same process; a different reason, a pass
 * (null), or a new process starts over.
 */
export class AgentIdleHoldTracker {
  private readonly holds = new Map<string, Map<IdleHoldGate, Hold>>();

  constructor(
    private readonly longMs: number = IDLE_HOLD_LONG_MS,
    private readonly capMs: number = IDLE_HOLD_CAP_MS,
  ) {}

  /**
   * Record what held `gate` at `nowMs` (null: it passed). `processKey`
   * identifies the process (the APM passes its processInstanceId). Returns
   * the event the first time this episode reaches each threshold (the
   * long one, then the cap; one observation past both reports the cap).
   */
  observe(agentId: string, processKey: string, gate: IdleHoldGate, reason: string | null, nowMs: number): IdleHoldLong | null {
    let gates = this.holds.get(agentId);
    if (reason === null) {
      gates?.delete(gate);
      if (gates?.size === 0) this.holds.delete(agentId);
      return null;
    }
    if (!gates) {
      gates = new Map();
      this.holds.set(agentId, gates);
    }
    let hold = gates.get(gate);
    if (!hold || hold.processKey !== processKey || hold.reason !== reason) {
      hold = { processKey, reason, sinceMs: nowMs, emitted: false, capped: false };
      gates.set(gate, hold);
    }
    const heldMs = nowMs - hold.sinceMs;
    if (!hold.capped && heldMs >= this.capMs) {
      hold.capped = true;
      hold.emitted = true;
      return { gate, reason, heldMs, stage: "cap" };
    }
    if (hold.emitted || heldMs < this.longMs) return null;
    hold.emitted = true;
    return { gate, reason, heldMs, stage: "long" };
  }

  /** The gate's hold, once past its cap (null: none, or not yet). */
  capped(agentId: string, gate: IdleHoldGate): { reason: string; sinceMs: number } | null {
    const hold = this.holds.get(agentId)?.get(gate);
    return hold?.capped ? { reason: hold.reason, sinceMs: hold.sinceMs } : null;
  }

  /** Drop an agent's holds (its process is gone), or one gate's (nobody waits on it any more). */
  forget(agentId: string, gate?: IdleHoldGate): void {
    if (gate === undefined) {
      this.holds.delete(agentId);
      return;
    }
    const gates = this.holds.get(agentId);
    gates?.delete(gate);
    if (gates?.size === 0) this.holds.delete(agentId);
  }

  /** Agents with a hold being measured (tests, diagnostics). */
  trackedAgentIds(): string[] {
    return [...this.holds.keys()];
  }
}
