import { PRE_READY_ALLOWED_FRAME_CLASS } from "./readyAdmission";

/**
 * #proj-raft-computer:#188 (Tenny, #proj-deploy:#64): with reconnect
 * admission on, the frames a daemon replays at socket open before its ready
 * (readyAdmission.ts `connect_edge`: session ids, runtime profiles, reminder
 * and app-config snapshot requests, ...) wait for that ready's reconcile slot
 * instead of running at once: in rollout waves they held 15-18 of a task's
 * 40 DB connections outside any slot. They run in arrival order once the
 * ready holds its slot, and the slot is given back after them.
 *
 * Not held: `agent:session:invalidate` (a session must stop being resumed
 * at once), and everything off the connect edge (ready, ping, pong, the
 * machine:context replies, timers). Admission off: nothing is held.
 */
const NOT_HELD = new Set<string>(["agent:session:invalidate"]);

export function holdsConnectEdgeFrame(type: string): boolean {
  return PRE_READY_ALLOWED_FRAME_CLASS.get(type as never) === "connect_edge" && !NOT_HELD.has(type);
}

/**
 * Frames held per connection. A daemon replays a few per live agent (session,
 * runtime profile, reminder and app-config requests), so a Computer with
 * hundreds of agents stays well under it. At the bound the connection is
 * closed (1013 `admission_queue_full`) and its held frames dropped, counted:
 * never dropped one by one in silence.
 */
export const CONNECT_EDGE_HOLD_MAX_FRAMES = 4096;
export const CONNECT_EDGE_QUEUE_FULL_REASON = "admission_queue_full";

export type ConnectEdgeHoldState = "holding" | "released" | "dropped";

/**
 * One connection's held frames, in arrival order. Each frame runs after the
 * one before it settled (a throw does not stop the next).
 */
export class ConnectEdgeHold {
  private stateValue: ConnectEdgeHoldState = "holding";
  private settleVerdict!: (verdict: "run" | "dropped") => void;
  private readonly verdict = new Promise<"run" | "dropped">((resolve) => { this.settleVerdict = resolve; });
  private tail: Promise<void> = Promise.resolve();
  private heldCount = 0;
  readonly openedAtMs: number;
  private readonly maxFrames: number;

  constructor(nowMs: number, maxFrames = CONNECT_EDGE_HOLD_MAX_FRAMES) {
    this.openedAtMs = nowMs;
    this.maxFrames = maxFrames;
  }

  get state(): ConnectEdgeHoldState {
    return this.stateValue;
  }

  get held(): number {
    return this.heldCount;
  }

  /**
   * Hold one frame. `full`: the bound is reached (nothing queued). `dropped`:
   * the hold was already dropped. Otherwise the promise settles once the frame
   * ran (`ran`, or its handler's error) or was dropped (`dropped`).
   */
  enqueue(run: () => Promise<void>): Promise<"ran" | "dropped"> | "full" | "dropped" {
    if (this.stateValue === "dropped") return "dropped";
    if (this.stateValue === "holding" && this.heldCount >= this.maxFrames) return "full";
    this.heldCount += 1;
    const link = this.tail.then(async () => {
      if (await this.verdict === "dropped") return "dropped" as const;
      await run();
      return "ran" as const;
    });
    this.tail = link.then(() => {}, () => {});
    return link;
  }

  /** Let the held frames run; settles once every frame held so far has. */
  release(): Promise<void> {
    if (this.stateValue === "holding") {
      this.stateValue = "released";
      this.settleVerdict("run");
    }
    return this.tail;
  }

  /** Drop the held frames (none of them runs). Returns how many were held. */
  drop(): number {
    if (this.stateValue !== "holding") return 0;
    this.stateValue = "dropped";
    this.settleVerdict("dropped");
    return this.heldCount;
  }
}
