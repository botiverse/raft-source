// Worker v1: one Worker's deliveries of its delegated conversation (moved
// from workerHost.ts's HostedWorker): what it took and has not handed to its
// session yet (`queue`), what is being handed (`inFlight`), what the open
// turn was handed (`inTurn`), what a stop word's aborted turn was handed
// (`interrupted`), and a person's messages it has not answered
// (`unanswered`). The WorkerHost decides when to hand them over (its OAR
// delivery plan, retries, traces and ledger); this holds the collections and
// the steps that move a delivery between them, against a narrow session port.
// A mention it settles is reported through one callback (`onMentionSettled`).

import type { Session } from "@botiverse/oar";
import {
  applyInboxMessageMutation,
  type AgentMessage,
  type NormalizedAgentInboxPurgeFilter,
} from "@botiverse/raft-shared";
import type { AgentDeliveryContext } from "../agentHost/agentLifecycleHost";
import type { WorkerName } from "./workerIdentity";

/** A delivery in the Worker's custody. */
export interface WorkerDelivery {
  message: AgentMessage;
  context: AgentDeliveryContext;
  /** `raft worker send`: the parent's own text, never the Server's (never acked, never handed back). */
  fromParent?: boolean;
}

export const DELIVERY_ORIGIN = { kind: "notification", source: "raft" } as const;

/** What goes into a running turn (where the runtime can steer): a person's message, or the parent's. */
export function needsNow(delivery: WorkerDelivery): boolean {
  return delivery.fromParent === true || delivery.message.sender_type === "human";
}

/** The part of an OAR session the deliveries are handed through. */
export type WorkerDeliverySession = Pick<Session, "prompt" | "steer" | "abort">;

/** What became of the queue handed as one input (`drain`); every case but `landed` and `ended` put it back on the queue, oldest first. */
export type WorkerDrained =
  /** The Worker ended while the session answered (`ending`): its end counted them. */
  | { kind: "ended" }
  /** The prompt threw. */
  | { kind: "threw"; error: unknown; landed: WorkerDelivery[] }
  | { kind: "rejected"; outcome: Extract<Awaited<ReturnType<Session["prompt"]>>, { kind: "rejected" }>; landed: WorkerDelivery[] }
  /** A stop word aborted the turn it started. */
  | { kind: "stopped"; landed: WorkerDelivery[] }
  /** Handed: in `inTurn` now. */
  | { kind: "landed"; landed: WorkerDelivery[] };

/** What became of the queue put into the running turn (`steer`); as `WorkerDrained`, a throw and a rejection both `refused`. */
export type WorkerSteered =
  | { kind: "ended" }
  | { kind: "refused"; outcome: Awaited<ReturnType<NonNullable<Session["steer"]>>> | null; failure: string | null; landed: WorkerDelivery[] }
  | { kind: "stopped"; landed: WorkerDelivery[] }
  | { kind: "landed"; landed: WorkerDelivery[] };

export class WorkerDeliveryQueue {
  /** Taken, not yet handed to the session, in arrival order. */
  queue: WorkerDelivery[] = [];
  /** Handed to the session in the input whose turn is still open. */
  inTurn: WorkerDelivery[] = [];
  /** Handed over in a turn a person's stop word aborted: never handled, so they stay unfinished whatever ends it. */
  interrupted: WorkerDelivery[] = [];
  /** The aborted turn has not ended yet: its own end does not settle `interrupted`; the next turn's does. */
  interruptedTurnOpen = false;
  /** Message ids it took (a Server re-send is not taken twice). */
  taken = new Set<string>();
  prompting = false;
  /** Being handed to the session (a prompt or a steer not answered yet): in neither `queue` nor `inTurn` until it is. */
  inFlight: WorkerDelivery[] = [];
  /** Ids handed back to the parent while in flight: not put into `inTurn` when the input lands. */
  handedInFlight = new Set<string>();
  /** A stop word came while an input was in flight: when it lands it is not the aborted turn's to settle; it is offered again. */
  stopWhileInFlight = false;
  /** The abort `interruptTurn` asked for, until `--interrupt` reads its answer. */
  pendingAbort: Promise<unknown> | null = null;
  /**
   * A person's messages it took since it last posted in its object, in arrival
   * order: unanswered, so whatever ends it hands them back (with what it had
   * not handled), even ones a turn or its CLI read.
   */
  unanswered: WorkerDelivery[] = [];

  constructor(
    /** The Worker's name, as `unfinished` marks a person's message it never answered. */
    private readonly worker: WorkerName,
    /** A mention delivery is settled: the Worker's (handed over), or the parent's now (handed back). */
    private readonly onMentionSettled: (context: AgentDeliveryContext) => void,
  ) {}

  /** A delivery handed over or handed back: settled when it is a mention (never acked before). */
  settleMention(delivery: WorkerDelivery): void {
    if (!delivery.context.mentionDelivery) return;
    this.onMentionSettled(delivery.context);
  }

  /** Its end: a mention in flight goes back with the rest, settled here, so the Server does not send it to the parent again. */
  settleInFlightMentions(): void {
    for (const delivery of this.inFlight) {
      if (!delivery.context.mentionDelivery || (delivery.message.message_id && this.handedInFlight.has(delivery.message.message_id))) continue;
      this.onMentionSettled(delivery.context);
    }
  }

  /**
   * Hands what is queued to the session as one input (in arrival order). The
   * caller decided it goes now (its delivery plan); `ending` is read once the
   * session answered. `onLanded` gets what became of it synchronously, right
   * after `land` (no turn of the event loop in between: an end cannot come
   * between the queue's step and the caller's), and its answer is drain's.
   */
  async drain<T>(session: WorkerDeliverySession, input: (messages: AgentMessage[]) => string, ending: () => boolean, onLanded: (drained: WorkerDrained) => T | Promise<T>): Promise<T> {
    const batch = this.queue.splice(0);
    this.takeOff(batch);
    let outcome: Awaited<ReturnType<Session["prompt"]>>;
    try {
      outcome = await session.prompt(input(batch.map((delivery) => delivery.message)), { origin: DELIVERY_ORIGIN });
    } catch (error) {
      const { landed } = this.land(batch);
      if (ending()) return onLanded({ kind: "ended" });
      this.queue.unshift(...landed);
      return onLanded({ kind: "threw", error, landed });
    }
    const { landed, stopped } = this.land(batch);
    // It ended meanwhile: its end counted them (`unfinished` reads `inFlight`).
    if (ending()) return onLanded({ kind: "ended" });
    if (outcome.kind === "rejected") {
      // Kept, oldest first: a busy session drains at its turn end; with no turn open, offered again shortly.
      this.queue.unshift(...landed);
      return onLanded({ kind: "rejected", outcome, landed });
    }
    if (stopped) {
      // A stop word aborted the turn this started: never that turn's to settle; offered again with the next input.
      this.queue.unshift(...landed);
      return onLanded({ kind: "stopped", landed });
    }
    this.inTurn.push(...landed);
    return onLanded({ kind: "landed", landed });
  }

  /**
   * Puts what is queued into the running turn (OAR `steer`), in arrival order
   * (an agent's message queued before a person's goes in with it). A refused
   * or failed steer keeps it queued. `onLanded` as for `drain`: synchronously,
   * right after `land`.
   */
  async steer<T>(session: WorkerDeliverySession, input: (messages: AgentMessage[]) => string, ending: () => boolean, onLanded: (steered: WorkerSteered) => T | Promise<T>): Promise<T> {
    const batch = this.queue.splice(0);
    this.takeOff(batch);
    let outcome: Awaited<ReturnType<NonNullable<Session["steer"]>>> | null = null;
    let failure: string | null = null;
    try {
      outcome = await session.steer!(input(batch.map((delivery) => delivery.message)), { origin: DELIVERY_ORIGIN });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    // What went back to the parent meanwhile is not the Worker's any more.
    const { landed, stopped } = this.land(batch);
    // It ended meanwhile: its end counted them (`unfinished` reads `inFlight`).
    if (ending()) return onLanded({ kind: "ended" });
    if (failure !== null || !outcome || outcome.kind === "rejected") {
      this.queue.unshift(...landed);
      return onLanded({ kind: "refused", outcome, failure, landed });
    }
    if (stopped) {
      // A stop word aborted the turn it went into: never that turn's to settle; offered again with the next input.
      this.queue.unshift(...landed);
      return onLanded({ kind: "stopped", landed });
    }
    this.inTurn.push(...landed);
    return onLanded({ kind: "landed", landed });
  }

  /** A turn ended (not a failed one): the aborted turn's own end settles nothing; the next turn that ends (it was handed them again with the stop, and read them) handled them. */
  turnEnded(): void {
    if (this.interruptedTurnOpen) this.interruptedTurnOpen = false;
    else this.interrupted = [];
    this.inTurn = [];
  }

  /**
   * Aborts its running turn (a person's stop word, the parent's `send
   * --interrupt`). What the turn was handed was not handled: marked before the
   * abort, so its end cannot settle it; an input still in flight is offered
   * again when it lands.
   */
  interruptTurn(session: WorkerDeliverySession | null): () => void {
    const moved = this.inTurn;
    const before = { interruptedTurnOpen: this.interruptedTurnOpen, stopWhileInFlight: this.stopWhileInFlight };
    this.interrupted.push(...moved);
    this.inTurn = [];
    this.interruptedTurnOpen = true;
    if (this.inFlight.length > 0) this.stopWhileInFlight = true;
    this.pendingAbort = session?.abort() ?? null;
    this.pendingAbort?.catch(() => {});
    // For an abort that failed: its turn goes on with what it had.
    return () => {
      this.interrupted = this.interrupted.filter((delivery) => !moved.includes(delivery));
      this.inTurn = [...moved, ...this.inTurn];
      this.interruptedTurnOpen = before.interruptedTurnOpen;
      this.stopWhileInFlight = before.stopWhileInFlight;
    };
  }

  /** The answer to the abort `interruptTurn` asked for, within `ms`: accepted, refused (or threw), or not yet (late). */
  async abortWithin(ms: number): Promise<"accepted" | "refused" | "late"> {
    const pending = this.pendingAbort;
    this.pendingAbort = null;
    if (!pending) return "refused";
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      pending.then((result): "accepted" | "refused" => ((result as { kind?: string } | undefined)?.kind === "rejected" ? "refused" : "accepted"), (): "refused" => "refused"),
      new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), ms); }),
    ]);
    if (timer) clearTimeout(timer);
    return outcome;
  }

  /** An input goes out: off the queue, in flight until its answer (`land`). */
  takeOff(batch: WorkerDelivery[]): void {
    this.inFlight = batch;
    this.handedInFlight.clear();
    this.stopWhileInFlight = false;
    this.prompting = true;
  }

  /** Its answer came: what was not handed back to the parent meanwhile, and whether a stop word came in between. */
  land(batch: WorkerDelivery[]): { landed: WorkerDelivery[]; stopped: boolean } {
    const landed = batch.filter((delivery) => !delivery.message.message_id || !this.handedInFlight.has(delivery.message.message_id));
    const stopped = this.stopWhileInFlight;
    this.inFlight = [];
    this.handedInFlight.clear();
    this.stopWhileInFlight = false;
    this.prompting = false;
    return { landed, stopped };
  }

  /**
   * A person's message going back to the parent unanswered (`answerOverdue`):
   * taken from wherever it is (queued, in the open turn, in flight, or only
   * in the unanswered record of a turn that read it); null when none holds
   * it. One in flight is taken from its input when that lands; a queued or
   * in-flight mention is settled (the parent has it now).
   */
  takeForHandBack(messageId: string): WorkerDelivery | null {
    const inQueue = this.queue.findIndex((delivery) => delivery.message.message_id === messageId);
    const inTurn = this.inTurn.findIndex((delivery) => delivery.message.message_id === messageId);
    const steering = this.inFlight.find((delivery) => delivery.message.message_id === messageId);
    // Read by a turn that ended: only the unanswered record still holds it.
    const read = this.unanswered.find((delivery) => delivery.message.message_id === messageId);
    // Not queued, in a turn or in flight, and no longer unanswered (a reaction settled it): nothing to hand back.
    if (inQueue < 0 && inTurn < 0 && !steering && !read) return null;
    // One whose steer is still under way (a runtime stuck answering it) is taken from it when it lands.
    if (steering) this.handedInFlight.add(messageId);
    const delivery = inQueue >= 0 ? this.queue.splice(inQueue, 1)[0]! : inTurn >= 0 ? this.inTurn.splice(inTurn, 1)[0]! : steering ?? read!;
    // The parent has it now: not handed back again at the end.
    this.unanswered = this.unanswered.filter((each) => each.message.message_id !== messageId);
    // Queued (or mid-steer) mentions were never acked: settled here, the parent has it now.
    if ((inQueue >= 0 || steering) && delivery.context.mentionDelivery) this.onMentionSettled(delivery.context);
    return delivery;
  }

  /**
   * #22, `undelegate`: one holding comes back, as `end` takes all of them.
   * Its messages (`of`) leave every collection: what is unfinished (the
   * `unfinished` rule, a person's unanswered message marked) is returned for
   * the hand-back, oldest first; a queued mention is dropped and returned as
   * `redelivered` (never acked: the Server sends it again, to the parent once
   * routing ends); one in flight is taken from its input when that lands, and
   * a mention among them is settled (the parent has it now). Its other
   * holdings' messages stay where they are.
   */
  takeHolding(of: (message: AgentMessage) => boolean): { unfinished: AgentMessage[]; redelivered: AgentMessage[] } {
    const mine = (delivery: WorkerDelivery) => !delivery.fromParent && of(delivery.message);
    const steering = this.inFlight.filter((delivery) => mine(delivery) && (!delivery.message.message_id || !this.handedInFlight.has(delivery.message.message_id)));
    const queued = this.queue.filter(mine);
    const held = [...this.interrupted.filter(mine), ...this.inTurn.filter(mine), ...steering, ...queued.filter((delivery) => !delivery.context.mentionDelivery)];
    const ids = new Set(held.map((delivery) => delivery.message.message_id));
    const queuedMentions = queued.filter((delivery) => delivery.context.mentionDelivery);
    const mentionIds = new Set(queuedMentions.map((delivery) => delivery.message.message_id));
    const unanswered = this.unanswered.filter((delivery) => mine(delivery) && !ids.has(delivery.message.message_id) && !mentionIds.has(delivery.message.message_id));
    const marked = unanswered.map((delivery) => ({ ...delivery, message: { ...delivery.message, worker_unanswered: { worker: this.worker } } }));
    for (const delivery of steering) {
      if (delivery.message.message_id) this.handedInFlight.add(delivery.message.message_id);
      // In flight and not acked yet: the parent has it now.
      if (delivery.context.mentionDelivery) this.onMentionSettled(delivery.context);
    }
    this.queue = this.queue.filter((delivery) => !mine(delivery));
    this.inTurn = this.inTurn.filter((delivery) => !mine(delivery));
    this.interrupted = this.interrupted.filter((delivery) => !mine(delivery));
    this.unanswered = this.unanswered.filter((delivery) => !mine(delivery));
    return {
      unfinished: [...held, ...marked].map((delivery) => delivery.message).sort((a, b) => (typeof a.seq === "number" && typeof b.seq === "number" ? a.seq - b.seq : 0)),
      redelivered: queuedMentions.map((delivery) => delivery.message),
    };
  }

  /**
   * Acked and not finished, oldest first: what a turn a stop word aborted was
   * handed, what was handed to its session in a turn that never ended (unless
   * `turnHandled`: it ended itself in that turn), then the plain deliveries
   * still queued. Never the parent's own messages.
   */
  unfinished({ turnHandled = false }: { turnHandled?: boolean } = {}): AgentMessage[] {
    const steering = this.inFlight.filter((delivery) => !delivery.message.message_id || !this.handedInFlight.has(delivery.message.message_id));
    const held = [...this.interrupted, ...(turnHandled ? [] : this.inTurn), ...steering, ...this.queue.filter((delivery) => !delivery.context.mentionDelivery)]
      .filter((delivery) => !delivery.fromParent);
    // A person's message it took and never answered (no post in its object since) goes back too, even one it read:
    // whoever ends it, the person is still waiting. A queued mention the Server sends again is not added twice.
    const ids = new Set(held.map((delivery) => delivery.message.message_id));
    const queuedMentions = new Set(this.queue.filter((delivery) => delivery.context.mentionDelivery).map((delivery) => delivery.message.message_id));
    const unanswered = this.unanswered.filter((delivery) => !ids.has(delivery.message.message_id) && !queuedMentions.has(delivery.message.message_id));
    // Marked so the parent can tell it from what was merely unread: it has to answer it.
    const marked = unanswered.map((delivery) => ({ ...delivery, message: { ...delivery.message, worker_unanswered: { worker: this.worker } } }));
    return [...held, ...marked]
      .map((delivery) => delivery.message)
      .sort((a, b) => (typeof a.seq === "number" && typeof b.seq === "number" ? a.seq - b.seq : 0));
  }

  /**
   * Apply a server-issued purge/edit filter across every custody collection
   * (`queue`, `inFlight`, `inTurn`, `interrupted`, `unanswered`) so deleted or
   * pre-edit text is neither delivered to the Worker nor handed back to its
   * parent on timeout, undelegate, or exit.
   */
  mutate(filter: NormalizedAgentInboxPurgeFilter): {
    removedCount: number;
    updatedCount: number;
    dirty: boolean;
    droppedMessageIds: string[];
  } {
    if (filter.isEmpty) {
      return { removedCount: 0, updatedCount: 0, dirty: false, droppedMessageIds: [] };
    }
    let removedCount = 0;
    let updatedCount = 0;
    let dirty = false;
    const droppedMessageIds = new Set<string>();

    const mutateList = (
      list: WorkerDelivery[],
      options: { settleMentionTerminal?: boolean; markHandedInFlight?: boolean; countForResult?: boolean },
    ): WorkerDelivery[] => {
      const retained: WorkerDelivery[] = [];
      for (const delivery of list) {
        if (delivery.fromParent) {
          retained.push(delivery);
          continue;
        }
        const outcome = applyInboxMessageMutation(delivery.message, filter);
        if (outcome.kind === "drop") {
          const id = delivery.message.message_id;
          if (id) {
            droppedMessageIds.add(id);
            this.taken.delete(id);
            if (options.markHandedInFlight) this.handedInFlight.add(id);
          }
          if (options.settleMentionTerminal && delivery.context.mentionDelivery) {
            delivery.context.onMentionTerminalError?.("DELIVERY_REJECTED");
          }
          if (options.countForResult) removedCount += 1;
          dirty = true;
          continue;
        }
        if (outcome.kind === "update") {
          delivery.message = outcome.message;
          if (options.countForResult) updatedCount += 1;
          dirty = true;
        }
        retained.push(delivery);
      }
      return retained;
    };

    this.queue = mutateList(this.queue, { settleMentionTerminal: true, countForResult: true });
    this.inFlight = mutateList(this.inFlight, { settleMentionTerminal: true, markHandedInFlight: true, countForResult: true });
    this.inTurn = mutateList(this.inTurn, {});
    this.interrupted = mutateList(this.interrupted, {});
    this.unanswered = mutateList(this.unanswered, {});
    return { removedCount, updatedCount, dirty, droppedMessageIds: [...droppedMessageIds] };
  }

  /** All non-parent messages currently held across every custody collection. */
  listHeldMessages(): AgentMessage[] {
    const held: AgentMessage[] = [];
    for (const list of [this.queue, this.inFlight, this.inTurn, this.interrupted, this.unanswered]) {
      for (const delivery of list) {
        if (!delivery.fromParent) held.push(delivery.message);
      }
    }
    return held;
  }
}
