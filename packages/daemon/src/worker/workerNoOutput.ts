// Worker observability §2: one notice to the parent when a running turn makes
// no output. The facts are WorkerObserved's (workerObserved.ts); this watch
// only decides when to tell, and the host writes the `worker:<name>` item.
//
// - A stretch without output starts at the latest of: the turn's start, its
//   last output, and this watch's own start (a daemon restart starts the
//   clock again: nothing from before it is known, Archer).
// - Once the stretch is `afterMs` long (20 min by default, `--no-output-after`,
//   0: off) the watch scans once more (output may have come since the last
//   scan) and tells the parent once. It is told again only for a new stretch:
//   after new output, or in a new turn.
// - Inside one tool call whose own processes (its shell and what it started,
//   not the runtime) keep a core busy (CPU >= WORKER_NO_OUTPUT_BUSY_CPU_PCT), it
//   is a long build: the notice waits until that call ends, or the stretch is
//   2x `afterMs` long, and then says it waited.
// - Not while the Worker is ending; and not while that Worker already has an
//   unread item for the parent (its report waits there): it is tried again
//   later. Nothing is ever stopped.

import { WORKER_NO_OUTPUT_AFTER_DEFAULT_MS } from "@botiverse/raft-shared";
import type { WorkerObserved } from "./workerObserved";

/** The CPU (% of one core) of a tool call's own processes from which it is a long build the notice waits for. */
export const WORKER_NO_OUTPUT_BUSY_CPU_PCT = 50;
/** How often a notice held back (an unread item, a busy call) is looked at again. */
export const WORKER_NO_OUTPUT_RECHECK_MS = 60_000;

/** What the notice says beyond the observer's facts. */
export interface WorkerNoOutputFire {
  /** Where this stretch without output started. */
  since: number;
  /** The notice waited for one long busy tool call: its tool, whether it has ended, how long it waited. */
  waited: { tool: string; ended: boolean; ms: number } | null;
}

export interface WorkerNoOutputPort {
  now(): number;
  timer(fn: () => void, ms: number): { cancel(): void };
  /** Its end began. */
  ending(): boolean;
  /** One of its items waits unread for the parent. */
  hasUnreadItem(): boolean;
  /** Tell the parent (the host writes the item); false: it was not written (the notice stays due). */
  fire(fire: WorkerNoOutputFire): Promise<boolean> | boolean;
  /** Why a due notice was held back, for its trace. */
  held?(reason: "unread_item" | "busy_tool", attrs: Record<string, unknown>): void;
}

export class WorkerNoOutputWatch {
  /** The watch's start: a stretch never starts before it (a daemon restart starts the clock again). */
  private readonly startedAt: number;
  /** The start of the stretch it told about (none again for it). */
  private firedFor: number | null = null;
  /** The long busy call it waits for, and since when. */
  private waitingFor: { callId: string; tool: string; since: number } | null = null;
  private timer: { cancel(): void } | null = null;
  private checking = false;
  /** The check under way (tests await it). */
  pending: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly observed: WorkerObserved,
    private readonly port: WorkerNoOutputPort,
    /** 0: off. */
    readonly afterMs: number = WORKER_NO_OUTPUT_AFTER_DEFAULT_MS,
  ) {
    this.startedAt = port.now();
  }

  get on(): boolean {
    return this.afterMs > 0 && !this.stopped;
  }

  /** Where the running turn's stretch without output started; null between turns. */
  sinceOf(): number | null {
    const turn = this.observed.turnStartedAt;
    if (turn === null) return null;
    let since = Math.max(turn, this.startedAt);
    const output = this.observed.lastOutput;
    if (output && output.at > since) since = output.at;
    return since;
  }

  /** Anything that moves the clock or the wait: a turn started or ended, output, a tool call ended. */
  changed(): void {
    if (!this.on) return;
    const since = this.sinceOf();
    // A new stretch (output, a new turn) drops the wait for a call of the old one.
    if (since === null || (this.waitingFor && since > this.waitingFor.since)) this.waitingFor = null;
    if (since === null) {
      this.clear();
      return;
    }
    // The call it waited for ended: look now.
    if (this.waitingFor && !this.observed.callOpen(this.waitingFor.callId)) return this.arm(0);
    this.arm(Math.max(0, since + this.afterMs - this.port.now()));
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private clear(): void {
    this.timer?.cancel();
    this.timer = null;
  }

  private arm(ms: number): void {
    this.clear();
    if (!this.on) return;
    this.timer = this.port.timer(() => {
      this.timer = null;
      const pending = this.check().finally(() => {
        if (this.pending === pending) this.pending = null;
      });
      this.pending = pending;
    }, ms);
  }

  /** Whether the notice is due now, and if so tells (tests call it directly). */
  async check(): Promise<void> {
    if (!this.on || this.checking || this.port.ending()) return;
    this.checking = true;
    try {
      let since = this.sinceOf();
      if (since === null || this.firedFor === since) return;
      if (this.port.now() - since < this.afterMs) return this.changed();
      const cap = since + 2 * this.afterMs;
      // A long build: one tool call whose own processes keep a core busy. Wait for its end, up to 2x the threshold.
      if (!this.waitingFor) {
        const call = this.observed.openCall();
        if (call && (call.toolCpuPct ?? 0) >= WORKER_NO_OUTPUT_BUSY_CPU_PCT && this.port.now() < cap) {
          this.waitingFor = { callId: call.callId, tool: call.tool, since };
          this.port.held?.("busy_tool", { tool_cpu_pct: call.toolCpuPct, no_output_ms: this.port.now() - since });
        }
      }
      if (this.waitingFor && this.observed.callOpen(this.waitingFor.callId) && this.port.now() < cap) return this.arm(Math.min(WORKER_NO_OUTPUT_RECHECK_MS, cap - this.port.now()));
      // Output may have come since the last scan: one more first.
      await this.observed.scanNow();
      if (!this.on || this.port.ending()) return;
      since = this.sinceOf();
      if (since === null || this.firedFor === since) return;
      if (this.port.now() - since < this.afterMs) return this.changed();
      if (this.port.hasUnreadItem()) {
        this.port.held?.("unread_item", { no_output_ms: this.port.now() - since });
        return this.arm(WORKER_NO_OUTPUT_RECHECK_MS);
      }
      const wait = this.waitingFor;
      const waited = wait ? { tool: wait.tool, ended: !this.observed.callOpen(wait.callId), ms: Math.max(0, this.port.now() - (wait.since + this.afterMs)) } : null;
      if (!(await this.port.fire({ since, waited }))) return this.arm(WORKER_NO_OUTPUT_RECHECK_MS);
      this.firedFor = since;
      this.waitingFor = null;
      this.clear();
    } finally {
      this.checking = false;
    }
  }
}
