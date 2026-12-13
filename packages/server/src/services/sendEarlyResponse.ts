/**
 * Early send response (#proj-deploy:#67): a send is answered once its
 * transaction commits, and the work after the commit (socket broadcast, agent
 * delivery prep, delivery, the task-created line) goes on after the response
 * as one detached chain, in the same order as before.
 *
 * - `SLOCK_SEND_EARLY_RESPONSE`: `off` (default; the send path is exactly what
 *   it was), `allowlist` (only the servers in
 *   `SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS`, comma separated, `*` for all) or
 *   `on`. Read on every send, so a config rollout turns it without a deploy.
 * - Order (Tenny's condition 1): the chains of one conversation run one at a
 *   time, lowest seq first, so `message:new` and agent delivery for a
 *   conversation go out in seq order even when send 2 commits before chain 1
 *   is done. In-process only, as the per-channel freshness gate is: two sends
 *   of one conversation answered by different tasks were never ordered.
 * - Bounded and observed (condition 3): a chain never rejects (a failure is
 *   caught, logged, traced and counted), `slock_send_detached_chains_in_flight`
 *   counts the chains on this task, and graceful shutdown waits for them
 *   (`drainDetachedSendChains`) within its deadline.
 */
import { registerDatabaseCloseHookForTests } from "../db/index";
import { sendDetachedChainsInFlight, sendDetachedChainsTotal } from "../metrics";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { addTraceEvent, createTraceHandoff, errorClassOf, getCurrentTraceSpan } from "../tracing/semanticTrace";
import { currentTimeMs, type ActiveSpan } from "@botiverse/raft-shared";

export type SendEarlyResponseMode = "off" | "allowlist" | "on";

export const DEFAULT_SEND_EARLY_RESPONSE_MODE: SendEarlyResponseMode = "off";

export function readSendEarlyResponseMode(env: NodeJS.ProcessEnv = process.env): SendEarlyResponseMode {
  const raw = (env.SLOCK_SEND_EARLY_RESPONSE ?? DEFAULT_SEND_EARLY_RESPONSE_MODE).trim().toLowerCase();
  // Anything else (a typo included) is off: the switch only ever turns the new path on deliberately.
  return raw === "on" || raw === "allowlist" ? raw : "off";
}

/** Whether a send on this server is answered once committed. */
export function isSendEarlyResponseEnabled(serverId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = readSendEarlyResponseMode(env);
  if (mode === "on") return true;
  if (mode !== "allowlist" || !serverId) return false;
  const allowlist = new Set((env.SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean));
  return allowlist.has("*") || allowlist.has(serverId);
}

/**
 * Whether an early answer is held (up to 1 s from the commit) for what only
 * the pipeline after the commit knows (Tenny's review of #18534):
 * - every agent sender, whatever the conversation (channel, thread, task, DM):
 *   its receipt, the "Delivered to N agents" names and the "could not start"
 *   list, which agents read to know whom they woke;
 * - a person sending a DM: its delivery warnings, the web composer's "this
 *   agent can't be reached" notice, which reaches the web client only in the
 *   send response (packages/web MessageInput, `deliveryWarnings`).
 * Past the hold the answer goes without them; a person in a channel, thread
 * or task is never held (the web send answers them nothing more).
 */
export function holdsEarlyAnswer(senderType: "user" | "agent", channelType: string | null | undefined): boolean {
  return senderType === "agent" || channelType === "dm";
}

// ---------------------------------------------------------------------------
// Per-conversation lanes: one chain at a time, lowest seq first.
// ---------------------------------------------------------------------------

type LaneWaiter = { seq: number; start: () => void };
type Lane = { waiting: LaneWaiter[]; lastStartedSeq: number };

const lanes = new Map<string, Lane>();

/**
 * Wait for this conversation's turn. Resolves with the release, which the
 * caller must call exactly once when its chain is over. A chain whose seq is
 * lower than one already started here (it reached the lane after a later
 * send's chain began) runs next and is traced `out_of_order`: it cannot be
 * put back in front of a chain that already ran.
 */
export function acquireConversationLane(key: string, seq: number): Promise<() => void> {
  let lane = lanes.get(key);
  const release = () => {
    const current = lanes.get(key);
    if (!current) return;
    const next = current.waiting.shift();
    if (next) {
      next.start();
      return;
    }
    lanes.delete(key);
  };
  const started = (target: Lane) => {
    if (seq < target.lastStartedSeq) {
      addTraceEvent("message_pipeline.detached_chain.out_of_order", { seq, last_started_seq: target.lastStartedSeq });
    }
    target.lastStartedSeq = Math.max(target.lastStartedSeq, seq);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  };
  if (!lane) {
    lane = { waiting: [], lastStartedSeq: seq };
    lanes.set(key, lane);
    return Promise.resolve(started(lane));
  }
  const target = lane;
  return new Promise((resolve) => {
    const waiter: LaneWaiter = { seq, start: () => resolve(started(target)) };
    const index = target.waiting.findIndex((other) => other.seq > seq);
    if (index === -1) target.waiting.push(waiter);
    else target.waiting.splice(index, 0, waiter);
  });
}

/** Conversations with a chain running or waiting (tests). */
export function getConversationLaneCountForTests(): number {
  return lanes.size;
}

// ---------------------------------------------------------------------------
// Detached chains: the answer at commit, the rest after it.
// ---------------------------------------------------------------------------

const chainsInFlight = new Set<Promise<void>>();

/**
 * How long one chain may hold its conversation's lane. Past it the next chain
 * goes (traced `message_pipeline.detached_chain.lane_timeout`): order gives way
 * to liveness only for a chain that is stuck.
 */
export const DETACHED_CHAIN_LANE_HOLD_MS = 30_000;

export type DetachedSendCommit<T> = {
  /** The conversation where the message was stored (its seq is assigned there). */
  laneKey: string;
  seq: number;
  /** The answer known at commit. */
  response: T;
  /**
   * Hold the answer up to this long after the commit for `answerWith`
   * (`holdsEarlyAnswer`: receipts, delivery warnings). 0: answer now.
   */
  holdAnswerMs: number;
  attrs?: Record<string, string | number | boolean>;
};

/**
 * One send's detached post-commit work. broadcastAndDeliver creates it before
 * the pipeline runs and calls `committed` right after the commit; everything
 * the pipeline does after that awaits this conversation's lane, runs under its
 * own `server.message.post_commit` span, and can no longer fail the send.
 */
export class DetachedSendChain<T> {
  private resolveAnswer!: (value: T) => void;
  private rejectAnswer!: (error: unknown) => void;
  private answered = false;
  private commit: DetachedSendCommit<T> | null = null;
  private committedAtMs = 0;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly handoff = createTraceHandoff();
  // The send's own span (the request's), still open while the sender waits:
  // the answer's attrs go there, wherever the pipeline is when it answers.
  private readonly sendSpan = getCurrentTraceSpan();
  private span: ActiveSpan | null = null;
  private releaseLane: (() => void) | null = null;
  private laneTimer: ReturnType<typeof setTimeout> | null = null;
  private laneWaitMs = 0;
  readonly answer: Promise<T>;

  constructor() {
    this.answer = new Promise<T>((resolve, reject) => {
      this.resolveAnswer = resolve;
      this.rejectAnswer = reject;
    });
  }

  /** Whether the sender is still waiting for the answer (the receipt / delivery-warning hold). */
  awaitingAnswer(): boolean {
    return !this.answered;
  }

  /** What is left of the hold budget, from the commit; 0 once answered. */
  remainingHoldMs(): number {
    if (this.answered || !this.commit) return 0;
    return Math.max(0, this.commit.holdAnswerMs - (currentTimeMs() - this.committedAtMs));
  }

  /**
   * Run the whole pipeline. Before `committed` it is the send itself: a throw
   * is the send's error. After it, the outcome is the chain's own.
   */
  run(pipeline: () => Promise<T>, afterChain?: (answer: T) => Promise<void>): Promise<T> {
    const work = this.handoff.run(pipeline);
    const settled = work.then(
      async (result) => {
        if (!this.commit) {
          // Every pipeline return is after the commit; keep the answer total anyway.
          this.answerNow(result);
          return;
        }
        this.answerNow(result);
        await this.finish("ok", null, afterChain);
      },
      async (error: unknown) => {
        if (!this.commit) {
          this.answered = true;
          this.rejectAnswer(error);
          return;
        }
        // The message is committed: the sender gets its answer, the failure stays here.
        this.answerNow(this.commit.response);
        await this.finish("failed", error, afterChain);
      },
    ).catch((error: unknown) => {
      // Backstop: finish() catches everything, so this is never reached; a
      // detached rejection must still never go unhandled (#426 failure shape).
      console.error("[SendEarlyResponse] detached chain bookkeeping failed", serializeErrorForLog(error));
    });
    this.track(settled);
    return this.answer;
  }

  /**
   * Called by the pipeline right after the commit: answers (or starts the
   * hold), moves the trace to the chain's span, and waits for the lane.
   */
  async committed(input: Omit<DetachedSendCommit<T>, "response"> & ({ response: T } | { buildResponse: () => Promise<T> })): Promise<void> {
    const committedAtMs = currentTimeMs();
    // The lane place is taken first, before any await, so a later send of the
    // same conversation cannot get ahead of this one while its answer is built.
    const lane = acquireConversationLane(input.laneKey, input.seq);
    let response: T;
    try {
      response = "buildResponse" in input ? await input.buildResponse() : input.response;
    } catch (error) {
      // Not committed as far as the chain goes: the error is the send's (as with the
      // switch off), and the lane place is given back once it comes up.
      void lane.then((release) => release());
      throw error;
    }
    const commit: DetachedSendCommit<T> = {
      laneKey: input.laneKey,
      seq: input.seq,
      response,
      holdAnswerMs: input.holdAnswerMs,
      ...(input.attrs ? { attrs: input.attrs } : {}),
    };
    this.commit = commit;
    this.committedAtMs = committedAtMs;
    sendDetachedChainsInFlight.inc();
    if (commit.holdAnswerMs > 0) {
      this.holdTimer = setTimeout(() => this.answerNow(commit.response), commit.holdAnswerMs);
      this.holdTimer.unref?.();
    } else {
      this.answerNow(commit.response);
    }
    this.span = this.handoff.handOff("server.message.post_commit", {
      surface: "server",
      kind: "internal",
      attrs: { ...commit.attrs, seq: commit.seq },
    });
    const waitStart = currentTimeMs();
    this.releaseLane = await lane;
    this.laneWaitMs = currentTimeMs() - waitStart;
    // A chain that hangs (a stalled query, a stuck stage) must not hold every
    // later send of its conversation forever: past the bound its lane goes to
    // the next chain, and the stuck one keeps running (still in the gauge).
    this.laneTimer = setTimeout(() => {
      if (!this.releaseLane) return;
      addTraceEvent("message_pipeline.detached_chain.lane_timeout", { seq: commit.seq, lane_hold_ms: DETACHED_CHAIN_LANE_HOLD_MS });
      console.warn("[SendEarlyResponse] post-commit chain held its conversation lane too long; giving the lane to the next chain", { seq: commit.seq });
      this.releaseLane();
      this.releaseLane = null;
    }, DETACHED_CHAIN_LANE_HOLD_MS);
    this.laneTimer.unref?.();
  }

  /** The full answer, when the pipeline has it within the hold (receipts, delivery warnings). */
  answerWith(value: T): void {
    this.answerNow(value);
  }

  private answerNow(value: T): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.answered) return;
    this.answered = true;
    if (this.commit) {
      this.sendSpan?.addEvent("message_pipeline.early_response", {
        early_response: true,
        commit_to_response_ms: currentTimeMs() - this.committedAtMs,
        held_for_delivery_warnings: this.commit.holdAnswerMs > 0,
      });
    }
    this.resolveAnswer(value);
  }

  private async finish(outcome: "ok" | "failed", error: unknown, afterChain?: (answer: T) => Promise<void>): Promise<void> {
    let finalOutcome = outcome;
    let failure = error;
    try {
      if (afterChain && this.commit) {
        try {
          await afterChain(this.commit.response);
        } catch (afterError) {
          if (finalOutcome === "ok") {
            finalOutcome = "failed";
            failure = afterError;
          }
        }
      }
      const durationMs = currentTimeMs() - this.committedAtMs;
      if (finalOutcome === "failed") {
        console.error("[SendEarlyResponse] post-commit chain failed after the send was answered", {
          seq: this.commit?.seq,
          error: serializeErrorForLog(failure),
        });
      }
      sendDetachedChainsTotal.inc({ outcome: finalOutcome });
      this.span?.end(finalOutcome === "ok" ? "ok" : "error", {
        attrs: {
          duration_ms: durationMs,
          lane_wait_ms: this.laneWaitMs,
          outcome: finalOutcome,
          ...(finalOutcome === "failed" ? { error_class: errorClassOf(failure) } : {}),
        },
      });
    } finally {
      sendDetachedChainsInFlight.dec();
      if (this.laneTimer) clearTimeout(this.laneTimer);
      this.laneTimer = null;
      this.releaseLane?.();
      this.releaseLane = null;
    }
  }

  private track(task: Promise<void>): void {
    chainsInFlight.add(task);
    void task.finally(() => chainsInFlight.delete(task));
  }
}

/** Chains not yet over on this task (committed or still before their commit). */
export function getDetachedSendChainCount(): number {
  return chainsInFlight.size;
}

/**
 * Graceful shutdown: wait for the chains in flight until `deadlineAtMs`.
 * Returns how many there were and how many were still running at the deadline
 * (their sends are committed; what they had left is covered by the existing
 * recovery: notification outbox, mention occurrences, unread catch-up,
 * sync:resume).
 */
export async function drainDetachedSendChains(deadlineAtMs: number): Promise<{ pendingAtStart: number; pendingAtDeadline: number }> {
  const pendingAtStart = chainsInFlight.size;
  if (pendingAtStart === 0) return { pendingAtStart, pendingAtDeadline: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadlineAtMs - Date.now()));
  });
  // A chain registered while draining (a request already past the drain
  // check) is waited for too, within the same deadline.
  const allSettled = (async () => {
    while (chainsInFlight.size > 0) {
      await Promise.allSettled(chainsInFlight);
    }
  })();
  await Promise.race([allSettled, deadline]);
  clearTimeout(timer);
  return { pendingAtStart, pendingAtDeadline: chainsInFlight.size };
}

registerDatabaseCloseHookForTests(async () => {
  await drainDetachedSendChains(Date.now() + 30_000);
});
