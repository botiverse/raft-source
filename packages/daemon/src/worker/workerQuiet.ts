// Worker v1 observability: a running turn whose runtime has said nothing for
// WORKER_QUIET_AFTER_MS is quiet (design §3). One timer per Worker, armed for
// the moment the turn would turn quiet and re-armed for the rest when an
// event came meanwhile, so a stream of text costs no timer per event.

import { WORKER_QUIET_AFTER_MS } from "@botiverse/raft-shared";

export interface WorkerQuietWatchOptions {
  afterMs?: number;
  now(): number;
  /** The turn went quiet; its last runtime event was at `sinceMs`. False: not recorded (it is ending), so no `active` follows. */
  onQuiet(sinceMs: number): boolean | void;
  /** A runtime event after a quiet stretch that began at `sinceMs`. */
  onActive(sinceMs: number): void;
}

export class WorkerQuietWatch {
  private lastEventMs: number | null = null;
  private turnOpen = false;
  private quietSinceMs: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Stopped for good (the Worker ends): nothing is armed or said again. */
  private stopped = false;

  constructor(private readonly options: WorkerQuietWatchOptions) {}

  /** When the runtime last did anything; null before its first event. */
  get lastEventAt(): number | null {
    return this.lastEventMs;
  }

  get quiet(): boolean {
    return this.quietSinceMs !== null;
  }

  /** Any runtime event. */
  event(): void {
    const now = this.options.now();
    this.lastEventMs = now;
    if (this.stopped) return;
    if (this.quietSinceMs !== null) {
      const since = this.quietSinceMs;
      this.quietSinceMs = null;
      this.options.onActive(since);
    }
    this.arm();
  }

  /** A turn started (true) or ended (false): only a running turn can be quiet. */
  setTurnOpen(open: boolean): void {
    if (this.stopped) return;
    this.turnOpen = open;
    if (open) {
      // The turn's start is where its silence is counted from.
      this.lastEventMs = this.options.now();
      this.arm();
    } else {
      this.clear();
    }
  }

  stop(): void {
    this.stopped = true;
    this.turnOpen = false;
    this.quietSinceMs = null;
    this.clear();
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    if (this.stopped || !this.turnOpen || this.timer || this.quietSinceMs !== null) return;
    const afterMs = this.options.afterMs ?? WORKER_QUIET_AFTER_MS;
    const dueIn = Math.max(0, (this.lastEventMs ?? this.options.now()) + afterMs - this.options.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || !this.turnOpen || this.quietSinceMs !== null) return;
      const last = this.lastEventMs ?? this.options.now();
      if (this.options.now() - last < afterMs) return this.arm();
      // Quiet only once it was recorded: an `active` never follows a `quiet` that was not said.
      if (this.options.onQuiet(last) !== false) this.quietSinceMs = last;
    }, dueIn);
    this.timer.unref?.();
  }
}
