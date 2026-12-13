import { applyInboxMessageMutation, type AgentMessage, type NormalizedAgentInboxPurgeFilter } from "@botiverse/raft-shared";
import type { RuntimeTraceCounters } from "./runtimeCommunicationTrace";

/**
 * Wake-loop guard: an agent woken again and again by the SAME message while
 * doing nothing (Cursor onboarding: 633 turns; Grok async-rejected retries:
 * 136 turns, 0 tool calls each). Runtime-independent: a turn is counted by
 * the messages that started it, whatever path started it.
 *
 * - A *wake turn* is a turn the daemon started with messages
 *   (`startRuntimeTrace` with a message list: spawn, idle stdin delivery,
 *   every idle retry). Its identity is the set of its messages' ids.
 * - It ends *counted* when the runtime reports a clean turn end (no error,
 *   interruption or sticky failure) or rejects the `turn/start` (unless only
 *   busy, or the same rejection repeats: the same-fingerprint fence owns that),
 *   and *uncounted* otherwise: a process exit before its turn end, crashes,
 *   errors and stalls have their own streaks and backoffs.
 * - Delivery entry (`deliverMessage`, transient deliveries included): a parked
 *   message is accepted and dropped; one in its backoff is held until it ends.
 * - A counted turn with no progress adds one to the streak of every message
 *   id that started it; a message that did not start it loses its streak
 *   (the streak is consecutive). Message-less turns are neutral.
 * - Progress — a tool call, a Raft send (accepted or held) or the agent's own
 *   read of its messages — clears every streak and backoff of the agent.
 * - At {@link WAKE_LOOP_BACKOFF_AT} the message is held for
 *   {@link WAKE_LOOP_BACKOFF_MS} before it is offered again (a pause); at
 *   {@link WAKE_LOOP_PARK_AT} it is parked: not offered again until the park
 *   ends (#proj-runtime:#108, every hold has an end).
 * - A park ends at the latest after {@link wakeLoopParkMs} (1 h, doubling on
 *   each park of the same message, at most 24 h): the message is offered
 *   once more, a trial. A turn it starts (alone or with others) that makes
 *   progress ends the park; a counted turn it starts without progress parks
 *   it again at once, for longer. A trial no counted turn settles within
 *   {@link WAKE_LOOP_TRIAL_MAX_MS} ("don't know") ends the park, and the
 *   next park of that message continues the doubling. Progress in turns the
 *   message did not start is no evidence about it and leaves it parked.
 * - The agent reading the message itself ends its park (it stays unread on
 *   the server until then), and so does a stop of the agent or a daemon
 *   restart: the start that follows offers it again from the server's
 *   unread catch-up.
 */
export const WAKE_LOOP_PARK_AT = 3;
/** One no-progress turn short of parking, the next offer waits. */
export const WAKE_LOOP_BACKOFF_AT = WAKE_LOOP_PARK_AT - 1;
/** Four times the 15 s idle-retry interval: lets a transient (server state catching up, a short provider hiccup) clear. */
export const WAKE_LOOP_BACKOFF_MS = 60_000;
/** How long a message's first park lasts; each later park of it doubles it. */
export const WAKE_LOOP_PARK_FIRST_MS = 60 * 60_000;
/** The longest a park lasts before its trial. */
export const WAKE_LOOP_PARK_MAX_MS = 24 * 60 * 60_000;
/** A trial no counted turn has settled by then ends its park (an unjudged trial is no reason to keep holding). */
export const WAKE_LOOP_TRIAL_MAX_MS = 30 * 60_000;
/** How many ended parks' counts one agent remembers. */
const WAKE_LOOP_PARK_HISTORY_MAX = 64;

/** How long the `parks`-th park of one message lasts (1 h, 2 h, 4 h, ... at most 24 h). */
export function wakeLoopParkMs(parks: number): number {
  return Math.min(WAKE_LOOP_PARK_FIRST_MS * 2 ** Math.max(0, Math.min(parks, 32) - 1), WAKE_LOOP_PARK_MAX_MS);
}

/** A message's identity for the guard: its id, else its seq. Null: not tracked (transient rows). */
export function wakeMessageKey(message: Pick<AgentMessage, "message_id" | "seq">): string | null {
  if (message.message_id) return message.message_id;
  if (typeof message.seq === "number" && message.seq > 0) return `seq:${message.seq}`;
  return null;
}

/** Tool calls and sends: what the daemon already counts per turn. */
export function turnProgressEvidence(counters: RuntimeTraceCounters): number {
  return counters.toolCalls + counters.raftMessagesSent + counters.raftMessageSendsHeld;
}

export type OpenWakeTurn = {
  keys: string[];
  /** The message behind each key, kept by a park for its trial. */
  messages: Map<string, AgentMessage>;
  reason: string;
  /** The counters the turn's evidence accumulates in, and their evidence when it started (a retry may join an open span). */
  counters: RuntimeTraceCounters;
  baseline: number;
  progressed: boolean;
};

export type WakeLoopStep = {
  key: string;
  count: number;
  reasons: string[];
  /** A park: how many times this message has been parked (1: the first), and when its trial is due. */
  parks?: number;
  untilMs?: number;
};

/** One parked message: how many times parked, when its trial is due, and whether that trial is under way. */
type ParkRecord = { parks: number; untilMs: number; message: AgentMessage | null; trial: boolean };

export type WakeLoopVerdict = {
  progress: boolean;
  /** Message keys whose next offer waits WAKE_LOOP_BACKOFF_MS. */
  backoff: WakeLoopStep[];
  /** Message keys no longer offered until their trial. */
  park: WakeLoopStep[];
  /** Parked message keys whose trial turn made progress: their park ended. */
  released: string[];
};

const NO_VERDICT: WakeLoopVerdict = { progress: false, backoff: [], park: [], released: [] };

export class WakeLoopGuard {
  readonly #streaks = new Map<string, Map<string, { count: number; reasons: string[] }>>();
  readonly #parked = new Map<string, Map<string, ParkRecord>>();
  /** How many times a message was parked, kept after a park ended without evidence, so its next park continues the doubling. */
  readonly #parkHistory = new Map<string, Map<string, number>>();
  readonly #backoffUntil = new Map<string, Map<string, number>>();

  beginTurn(reason: string, messages: readonly AgentMessage[], counters: RuntimeTraceCounters): OpenWakeTurn | null {
    const byKey = new Map<string, AgentMessage>();
    for (const message of messages) {
      const key = wakeMessageKey(message);
      if (key !== null && !byKey.has(key)) byKey.set(key, message);
    }
    const keys = [...byKey.keys()].sort();
    if (keys.length === 0) return null;
    return { keys, messages: byKey, reason, counters, baseline: turnProgressEvidence(counters), progressed: false };
  }

  /** The end of a wake turn (null: none open). `counted`: it ended cleanly. */
  settleTurn(agentId: string, turn: OpenWakeTurn | null, counted: boolean, nowMs: number): WakeLoopVerdict {
    if (!turn) return NO_VERDICT;
    if (turn.progressed || turnProgressEvidence(turn.counters) > turn.baseline) {
      this.reset(agentId);
      // A trial that made progress: the evidence the park waited for.
      const released = turn.keys.filter((key) => this.endPark(agentId, key, "evidence"));
      return { ...NO_VERDICT, progress: true, released };
    }
    if (!counted) return NO_VERDICT;
    const previous = this.#streaks.get(agentId);
    const next = new Map<string, { count: number; reasons: string[] }>();
    const verdict: WakeLoopVerdict = { progress: false, backoff: [], park: [], released: [] };
    for (const key of turn.keys) {
      const before = previous?.get(key);
      const step = { count: (before?.count ?? 0) + 1, reasons: [...(before?.reasons ?? []), turn.reason].slice(-WAKE_LOOP_PARK_AT) };
      const parkedBefore = this.#parked.get(agentId)?.get(key);
      if (parkedBefore || step.count >= WAKE_LOOP_PARK_AT) {
        // A failed trial parks again at once, for longer.
        const parks = (parkedBefore?.parks ?? this.#parkHistory.get(agentId)?.get(key) ?? 0) + 1;
        const untilMs = nowMs + wakeLoopParkMs(parks);
        this.#park(agentId, key, { parks, untilMs, message: turn.messages.get(key) ?? parkedBefore?.message ?? null, trial: false });
        verdict.park.push({ key, ...step, parks, untilMs });
      } else {
        next.set(key, step);
        if (step.count >= WAKE_LOOP_BACKOFF_AT) {
          this.#setBackoff(agentId, key, nowMs + WAKE_LOOP_BACKOFF_MS);
          verdict.backoff.push({ key, ...step });
        }
      }
    }
    if (next.size > 0) this.#streaks.set(agentId, next);
    else this.#streaks.delete(agentId);
    return verdict;
  }

  /** Real progress: streaks and backoffs end. Parked messages stay parked (only their own trial or read ends them). */
  reset(agentId: string): void {
    this.#streaks.delete(agentId);
    this.#backoffUntil.delete(agentId);
  }

  /** The agent was stopped: everything, parked messages included, is released. */
  forget(agentId: string): void {
    this.reset(agentId);
    this.#parked.delete(agentId);
    this.#parkHistory.delete(agentId);
  }

  /** Parked and not on trial: not offered. */
  isParked(agentId: string, key: string): boolean {
    const record = this.#parked.get(agentId)?.get(key);
    return record !== undefined && !record.trial;
  }

  /** A newer copy of a parked message (a re-sent delivery) is the one its trial offers. */
  noteParkedMessage(agentId: string, key: string, message: AgentMessage): void {
    const record = this.#parked.get(agentId)?.get(key);
    if (record) record.message = message;
  }

  /**
   * The park's trial timer fired: its message is offered once more, so it is
   * no longer parked until a turn it starts settles. Not checked against
   * `untilMs`: a timer may fire a little before the wall clock reaches it.
   * Returns the message to offer, or null (not parked, already on trial, or
   * no copy kept: the park then ends, there is nothing to try).
   */
  startTrial(agentId: string, key: string): AgentMessage | null {
    const record = this.#parked.get(agentId)?.get(key);
    if (!record || record.trial) return null;
    if (!record.message) {
      this.endPark(agentId, key, "no_evidence");
      return null;
    }
    record.trial = true;
    return record.message;
  }

  /** Whether this message's park is on trial now. */
  onTrial(agentId: string, key: string): boolean {
    return this.#parked.get(agentId)?.get(key)?.trial === true;
  }

  /**
   * End a park. `evidence` (its trial made progress, or the agent read the
   * message) forgets its count; `no_evidence` (an unjudged trial, nothing to
   * try) keeps it for the next park. True when one ended.
   */
  endPark(agentId: string, key: string, why: "evidence" | "no_evidence"): boolean {
    const parked = this.#parked.get(agentId);
    const record = parked?.get(key);
    if (!parked || !record) return false;
    parked.delete(key);
    if (parked.size === 0) this.#parked.delete(agentId);
    let history = this.#parkHistory.get(agentId);
    if (why === "no_evidence") {
      if (!history) this.#parkHistory.set(agentId, (history = new Map()));
      history.set(key, record.parks);
      // Bounded: the oldest remembered count goes first.
      if (history.size > WAKE_LOOP_PARK_HISTORY_MAX) history.delete(history.keys().next().value!);
    } else if (history?.delete(key) && history.size === 0) {
      this.#parkHistory.delete(agentId);
    }
    return true;
  }

  /** The parked messages whose copy is kept (to end a park when the agent reads it). */
  parkedMessages(agentId: string): Array<{ key: string; message: AgentMessage }> {
    const out: Array<{ key: string; message: AgentMessage }> = [];
    for (const [key, record] of this.#parked.get(agentId) ?? []) if (record.message) out.push({ key, message: record.message });
    return out;
  }

  agentIdsWithParkedMessages(): string[] {
    const ids: string[] = [];
    for (const [agentId, byKey] of this.#parked) {
      for (const record of byKey.values()) {
        if (record.message) {
          ids.push(agentId);
          break;
        }
      }
    }
    return ids;
  }

  mutateParked(agentId: string, filter: NormalizedAgentInboxPurgeFilter): { removedKeys: string[]; updatedCount: number } {
    if (filter.isEmpty) return { removedKeys: [], updatedCount: 0 };
    const byKey = this.#parked.get(agentId);
    if (!byKey || byKey.size === 0) return { removedKeys: [], updatedCount: 0 };
    const removedKeys: string[] = [];
    let updatedCount = 0;
    for (const [key, record] of [...byKey.entries()]) {
      if (!record.message) continue;
      const outcome = applyInboxMessageMutation(record.message, filter);
      if (outcome.kind === "drop") {
        byKey.delete(key);
        this.#backoffUntil.get(agentId)?.delete(key);
        removedKeys.push(key);
      } else if (outcome.kind === "update") {
        record.message = outcome.message;
        updatedCount += 1;
      }
    }
    if (byKey.size === 0) this.#parked.delete(agentId);
    return { removedKeys, updatedCount };
  }

  /**
   * The park to tell the owner about: a message parked again after a failed
   * trial (it has waited at least {@link WAKE_LOOP_PARK_FIRST_MS}); the one
   * with the latest trial when several are. Undefined: none.
   */
  longPark(agentId: string): { key: string; parks: number; untilMs: number } | undefined {
    let found: { key: string; parks: number; untilMs: number } | undefined;
    for (const [key, record] of this.#parked.get(agentId) ?? []) {
      if (record.parks < 2 || record.trial) continue;
      if (!found || record.untilMs > found.untilMs) found = { key, parks: record.parks, untilMs: record.untilMs };
    }
    return found;
  }

  /** How long an offer of this message still waits (0: none). */
  backoffRemainingMs(agentId: string, key: string, nowMs: number): number {
    const until = this.#backoffUntil.get(agentId)?.get(key);
    if (until === undefined) return 0;
    if (until <= nowMs) {
      this.#backoffUntil.get(agentId)?.delete(key);
      return 0;
    }
    return until - nowMs;
  }

  /** The backoff of this message is over (its held offer is being made). */
  clearBackoff(agentId: string, key: string): void {
    this.#backoffUntil.get(agentId)?.delete(key);
  }

  #park(agentId: string, key: string, record: ParkRecord): void {
    let parked = this.#parked.get(agentId);
    if (!parked) this.#parked.set(agentId, (parked = new Map()));
    parked.set(key, record);
    this.#backoffUntil.get(agentId)?.delete(key);
  }

  #setBackoff(agentId: string, key: string, untilMs: number): void {
    let byKey = this.#backoffUntil.get(agentId);
    if (!byKey) this.#backoffUntil.set(agentId, (byKey = new Map()));
    byKey.set(key, untilMs);
  }
}
