/**
 * #proj-runtime:#62: the server's guard against an agent that is woken again
 * and again by the same message and does nothing with it, on any Computer
 * version and either runtime host.
 *
 * The causes we found are fixed where they live: the per-turn clean-exit
 * restart (#14982) and the daemon's wake guard (#14983) in Computer 1.25.3,
 * the same-error fence that an empty turn end kept resetting in 1.25.4, and
 * the onboarding wake on the server (#14955). A Computer that never takes
 * those keeps looping, and the server sees every turn it runs; this is the one
 * place that reaches all of them, including the OAR host (#proj-runtime:#61).
 *
 * Two rules, built on the same definition of progress the daemon fence uses:
 * - A turn is one working → idle cycle of the agent's activity (thinking is
 *   working; a start or a reconnect does not open one, a heartbeat is not a
 *   frame here). Only an `idle` frame (or a legacy daemon's detail-less
 *   online) ends it cleanly. A turn that ends any other way (an error, an
 *   exit, a ready or restart frame) is neutral: a rate limit or a quota
 *   refusal costs no tokens, so it neither counts nor clears the count.
 * - Reminder-driven wakes (`reminder.fire_request.result` accepted & fired,
 *   `agent:wake:request` for `system.reminder`, `dm:@reminders`, or reminder
 *   `third_party_event`) do not count toward a streak and do not reset an
 *   active one: scheduled agents woken by their own reminders never accumulate,
 *   and a reminder firing during a real loop cannot hide the loop.
 * - Zero-tool empty rule (fast path, any input including UNOFFERED_INPUT):
 *   a turn is empty when the agent neither ran tools (`TOOL_ACTIVITY_KINDS`)
 *   nor made server-visible progress since its previous turn ended
 *   (agentProgressMarks.ts: a successful Agent API call that changes
 *   something, a consumed app event, or its read position moving). An inbox
 *   check that finds nothing new is not progress. REPEATED_WAKE_THRESHOLD (10)
 *   empty turns in a row with gap <= REPEATED_WAKE_MAX_GAP_MS (2 min) spanning
 *   at least REPEATED_WAKE_MIN_STREAK_MS (2 min) at a minimum rate of
 *   REPEATED_WAKE_MIN_RATE_PER_HOUR (60 turns/h) trip once.
 *   AndyLok's 7-day replay (#62 msg c9f5389e): no agent outside a loop got
 *   past 8; 28 of the 30 loops were at 23 or more. The 60 turns/h floor
 *   excludes slow 6–12 turns/h agents, and the 2 min minimum streak excludes
 *   sub-minute think-only bursts on busy agents (e.g. `de70c541`: 10 turns
 *   over 51 s), while catching all real loops (74–373/h).
 * - Named-input no-progress fallback (catches tool-calling loops like 9d0bb52f):
 *   on a named message (`input.messageId !== null`), REPEATED_WAKE_NO_PROGRESS_THRESHOLD
 *   (25) fast turns in a row (each < REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS = 5 min,
 *   gap <= 2 min) spanning at least REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS (10 min)
 *   at >= REPEATED_WAKE_MIN_RATE_PER_HOUR (60 turns/h) with zero server-visible
 *   progress trip even when the turns call local tools. Turns >= 5 min (stuck
 *   15–16 min turns), short local polling bursts under 10 min (e.g. `5e142938`'s
 *   4–7 min polling streaks), slow < 60 turns/h streaks, and unnamed/unoffered
 *   inputs do not trip this streak.
 * - Streak resets on new input: only a wake carrying a new DM (or DM thread,
 *   excluding `dm:@reminders` and `third_party_event` app notifications) or
 *   direct `@mention` to the agent — or a manual human start / unnamed
 *   non-reminder wake — resets an active streak.
 *   Ordinary channel traffic does NOT reset an active streak (the 9d0bb52f and
 *   3cce0c18 loops had ordinary channel messages and were still loops); its
 *   single initial turn does not count as a repeat, so a quiet agent ignoring
 *   a stream of ordinary channel messages never accumulates, while a loop with
 *   incidental channel chatter keeps counting and keeps naming the loop driver.
 *   Re-offering the same ids again is never new input.
 * - Only a turn that starts within REPEATED_WAKE_MAX_GAP_MS of the previous
 *   one's end continues a streak. The server can't see wakes the Computer
 *   makes itself (a periodic reminder, an `app-inbox-notice`, a background
 *   job), so 5–10 min periodic wakes must not add up (AndyLok #62 11-20 24h
 *   replay: 45–91 min streaks on 5–10 min wakes were all false positives,
 *   while true loops restarted in 0.4 s–10 s and earlier loops in 15 s–90 s).
 *   Slow loops across restarts (onboarding) are fixed at their source (#14955).
 *
 * State is in memory on the replica that holds the agent's Computer
 * connection, where activity arrives, and nothing here is durable. A replica
 * restart starts every count again; a Computer that reconnects to another
 * replica starts again there. So a reconnect storm only delays a trip, never
 * causes one: a count can only grow from turns this replica saw end empty.
 */
import type { AgentActivityDetailKind, AgentActivityKind, AgentMessage } from "@botiverse/raft-shared";

export const REPEATED_WAKE_THRESHOLD = 10;
/**
 * Minimum streak span for the 10-turn zero-tool rule (#62, 11-25 replay):
 * clears brief think-only bursts on busy agents (e.g. `de70c541`: 10 turns
 * over 51 s) without delaying real loops.
 */
export const REPEATED_WAKE_MIN_STREAK_MS = 2 * 60_000;
/**
 * Secondary cap for loops that call tools every turn without ever making
 * server-visible progress on the same named message (e.g. `9d0bb52f`: Cursor on
 * Computer 1.25.0 ran 204 turns at ~12.7 s/turn calling ~2 tools/turn on one
 * message). AndyLok's 24h prod replay (11-20): legitimate named-message streaks
 * peaked at 9 turns; turns >= 5 min are stuck/long-running (15–16 min) rather
 * than fast loops and are excluded. Unnamed/unoffered turns keep relying on the
 * zero-tool rule alone.
 */
export const REPEATED_WAKE_NO_PROGRESS_THRESHOLD = 25;
export const REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS = 10 * 60_000;
export const REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS = 5 * 60_000;
export const REPEATED_WAKE_MAX_GAP_MS = 2 * 60_000;
/**
 * Minimum sustained turn rate required for either rule to trip (#62, 11-25).
 * Real loops ran 74–373 launches/h; slow unclear/scheduled agents ran 5–12 turns/h.
 */
export const REPEATED_WAKE_MIN_RATE_PER_HOUR = 60;

const MS_PER_HOUR = 3_600_000;
const SEEN_IDS_CAP = 256;
const STREAK_HISTORY_CAP = 500;
const REMINDER_CLIENT_ID_PATTERN = /^reminder-[0-9a-f]+$/i;

/**
 * Working kinds that show the agent executed local tool or subagent work during
 * the turn. A turn with any of these clears the fast 10-turn zero-tool streak
 * (preventing false positives on normal multi-turn local work); runaway
 * tool-calling loops on a named message are still caught by the higher 25-turn
 * no-progress fallback above.
 */
const TOOL_ACTIVITY_KINDS: ReadonlySet<AgentActivityDetailKind> = new Set<AgentActivityDetailKind>([
  "tool_started",
  "running_command",
  "tool_end",
  "subagent_activity",
]);

/**
 * Working kinds that are not the agent working on input: a start or a
 * reconnect opens no turn, and neither does a compaction (#proj-runtime:#67):
 * the daemon's own turn-end compaction (a `/compact` turn after the agent's
 * turn ended) shows only these two, so it is no empty turn of its own. A
 * compaction inside a real turn changes nothing: that turn is opened by its
 * other frames.
 */
const NOT_A_TURN: ReadonlySet<AgentActivityDetailKind> = new Set<AgentActivityDetailKind>([
  "starting",
  "runtime_starting",
  "runtime_reconnecting",
  "stalled_recovery",
  "compacting_context",
  "compaction_finished",
]);

/** What the server last offered the agent: the ids, the newest one named. */
export type RepeatedWakeInput = {
  /** The offered message ids, sorted and joined: equal keys are the same input. */
  key: string;
  /**
   * The one message that drives the loop, which an enforced trip leaves out
   * of later catch-ups: a delivery's message, a start's wake message. Null for
   * a start that offered only its catch-up: that is the agent's unread
   * backlog, and leaving it out would hide real messages (Archer, #62).
   */
  excludeId: string | null;
  /**
   * The newest offered message, the one a notice names. Null when the input
   * names none: UNOFFERED_INPUT, or a frame without message ids.
   */
  messageId: string | null;
  channelId: string | null;
};

/**
 * Turns before this replica offered the agent anything (after a deploy, a
 * replica restart, or the Computer reconnecting here) still count: an old
 * daemon loops on its own inbox with no frame from the server (1.0.42's
 * async-rejected retry), so waiting for a frame could wait for hours (Archer,
 * #62). The first real offer replaces it and starts the count over. A trip on
 * it can't name a message, so it only stops the process.
 */
export const UNOFFERED_INPUT: RepeatedWakeInput = { key: "", excludeId: null, messageId: null, channelId: null };

export type RepeatedWakeTurn = { startedAtMs: number; endedAtMs: number; toolStarts: number; skipped?: boolean };

export type RepeatedWakeTrip = {
  input: RepeatedWakeInput;
  emptyTurns: number;
  /** Tool activity count across the tripped streak (0 for zero-tool trips; >0 for named-input no-progress fallback trips). */
  toolStarts: number;
  /** When the first turn of the tripped streak started. */
  streakStartedAtMs: number;
  /** When the tripping turn ended. */
  streakEndedAtMs?: number;
};

type NoProgressTurnEntry = { startedAtMs: number; toolStarts: number };

type AgentState = {
  input: RepeatedWakeInput | null;
  turnStartedAtMs: number | null;
  turnToolStarts: number;
  turnSkip: boolean;
  lastTurnEndedAtMs: number | null;
  emptyTurnStarts: number[];
  /** O(1) full-streak aggregates so ultra-fast sub-second zero-tool loops cannot evict past the 2 min window. */
  emptyStreakStartedAtMs: number | null;
  emptyTotalTurns: number;
  noProgressTurns: NoProgressTurnEntry[];
  /** O(1) full-streak aggregates so fast < 1.2 s/turn loops cannot evict past the 10 min window. */
  noProgressStreakStartedAtMs: number | null;
  noProgressTotalTurns: number;
  noProgressTotalToolStarts: number;
  seenDirectIds: Set<string>;
  seenChannelIds: Set<string>;
  seenReminderIds: Set<string>;
  pendingReminderWake: boolean;
  pendingFreshChannelTurn: boolean;
  tripped: boolean;
};

export type OfferedMessage = {
  message_id?: string | null;
  channel_id?: string | null;
  channel_type?: AgentMessage["channel_type"];
  channel_name?: string | null;
  parent_channel_type?: AgentMessage["parent_channel_type"];
  sender_type?: AgentMessage["sender_type"];
  mentioned?: boolean;
  personal_mention?: boolean;
  third_party_event?: Pick<NonNullable<AgentMessage["third_party_event"]>, "client_id" | "system_app"> | null;
};

/** True when this offered message is a reminder wake for the agent. */
export function isReminderOfferedMessage(message: OfferedMessage): boolean {
  if (message.channel_type === "dm" && message.channel_name === "reminders" && message.sender_type === "system") {
    return true;
  }
  const event = message.third_party_event;
  if (!event) return false;
  if (event.system_app === "system.reminder") return true;
  const clientId = event.client_id;
  return (
    clientId === "system.reminder"
    || clientId === "reminder"
    || clientId === "reminder-app"
    || REMINDER_CLIENT_ID_PATTERN.test(clientId)
  );
}

/**
 * True when this offered message is a direct DM / DM-thread or @mention to the
 * agent. Excludes `dm:@reminders` and `third_party_event` app notifications
 * (which `buildThirdPartyAgentMessage` wraps with `channel_type: "dm"`).
 */
export function isDirectWakeOfferedMessage(message: OfferedMessage): boolean {
  if (isReminderOfferedMessage(message)) return false;
  if (message.third_party_event) return false;
  if (message.personal_mention === true || message.mentioned === true) return true;
  return message.channel_type === "dm" || (message.channel_type === "thread" && message.parent_channel_type === "dm");
}

function addBounded(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > SEEN_IDS_CAP) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

function pushBounded<T>(items: T[], item: T, cap: number): void {
  items.push(item);
  if (items.length > cap) items.splice(0, items.length - cap);
}

/**
 * Find the longest suffix of `starts` with at least `minTurns` turns spanning at
 * least `minStreakMs` and averaging at least `minRatePerHour` turns/hour.
 */
function findQualifyingWindow(
  starts: readonly number[],
  minTurns: number,
  minStreakMs: number,
  minRatePerHour: number,
  endedAtMs: number,
): { startIndex: number; turns: number; startedAtMs: number } | null {
  if (starts.length < minTurns) return null;
  const maxStart = starts.length - minTurns;
  for (let i = 0; i <= maxStart; i += 1) {
    const startedAtMs = starts[i]!;
    const streakMs = Math.max(0, endedAtMs - startedAtMs);
    if (streakMs < minStreakMs) continue;
    const turns = starts.length - i;
    if (minRatePerHour <= 0 || turns * MS_PER_HOUR >= minRatePerHour * streakMs) {
      return { startIndex: i, turns, startedAtMs };
    }
  }
  return null;
}

export class RepeatedWakeGuard {
  private readonly states = new Map<string, AgentState>();
  /** One verdict at a time per agent, in turn order. */
  private readonly verdicts = new Map<string, Promise<unknown>>();
  private readonly threshold: number;
  private readonly minStreakMs: number;
  private readonly noProgressThreshold: number;
  private readonly noProgressMinStreakMs: number;
  private readonly minRatePerHour: number;
  private unnamedInputs = 0;

  constructor(private readonly deps: {
    /** When the agent last made progress (agentProgressAtMs). */
    progressAtMs: (agentId: string) => Promise<number | null>;
    threshold?: number;
    minStreakMs?: number;
    noProgressThreshold?: number;
    noProgressMinStreakMs?: number;
    minRatePerHour?: number;
  }) {
    this.threshold = deps.threshold ?? REPEATED_WAKE_THRESHOLD;
    this.minStreakMs = deps.minStreakMs ?? REPEATED_WAKE_MIN_STREAK_MS;
    this.noProgressThreshold = deps.noProgressThreshold ?? REPEATED_WAKE_NO_PROGRESS_THRESHOLD;
    this.noProgressMinStreakMs = deps.noProgressMinStreakMs ?? REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS;
    this.minRatePerHour = deps.minRatePerHour ?? REPEATED_WAKE_MIN_RATE_PER_HOUR;
  }

  private state(agentId: string): AgentState {
    let state = this.states.get(agentId);
    if (!state) {
      state = {
        input: null,
        turnStartedAtMs: null,
        turnToolStarts: 0,
        turnSkip: false,
        lastTurnEndedAtMs: null,
        emptyTurnStarts: [],
        emptyStreakStartedAtMs: null,
        emptyTotalTurns: 0,
        noProgressTurns: [],
        noProgressStreakStartedAtMs: null,
        noProgressTotalTurns: 0,
        noProgressTotalToolStarts: 0,
        seenDirectIds: new Set(),
        seenChannelIds: new Set(),
        seenReminderIds: new Set(),
        pendingReminderWake: false,
        pendingFreshChannelTurn: false,
        tripped: false,
      };
      this.states.set(agentId, state);
    }
    return state;
  }

  private static clearEmptyStreak(state: AgentState): void {
    state.emptyTurnStarts = [];
    state.emptyStreakStartedAtMs = null;
    state.emptyTotalTurns = 0;
  }

  private static clearNoProgressStreak(state: AgentState): void {
    state.noProgressTurns = [];
    state.noProgressStreakStartedAtMs = null;
    state.noProgressTotalTurns = 0;
    state.noProgressTotalToolStarts = 0;
  }

  private static clearStreak(state: AgentState): void {
    RepeatedWakeGuard.clearEmptyStreak(state);
    RepeatedWakeGuard.clearNoProgressStreak(state);
    state.tripped = false;
  }

  private static buildInput(
    messages: readonly (OfferedMessage & { message_id: string })[],
    drivesLoop: boolean,
  ): RepeatedWakeInput {
    const newest = messages[messages.length - 1]!;
    return {
      key: [...new Set(messages.map((m) => m.message_id))].sort().join(","),
      excludeId: drivesLoop ? newest.message_id : null,
      messageId: newest.message_id,
      channelId: newest.channel_id ?? null,
    };
  }

  /**
   * The server authorized or dispatched a reminder wake (`reminder.fire_request`
   * accepted & fired, or `agent:wake:request` for `system.reminder`): the next
   * turn opened for this agent does not count toward a repeated-wake streak and
   * does not reset an active one.
   */
  noteReminderWake(agentId: string): void {
    this.state(agentId).pendingReminderWake = true;
  }

  /**
   * The server handed the agent these messages (in order, newest last).
   * - Reminder wakes (`dm:@reminders` or reminder `third_party_event`) mark the
   *   next turn as reminder-driven without resetting or counting toward a streak.
   * - A new DM or direct `@mention` resets the streak and replaces `input`.
   * - Ordinary channel traffic (and non-reminder app events) do NOT reset an
   *   active streak; a brand-new ordinary message absorbs its own single
   *   initial turn so a quiet agent ignoring channel chatter never accumulates,
   *   while a loop with incidental channel traffic keeps counting and keeps
   *   naming its driver.
   * - Re-offering the same ids again is never new input.
   * `drivesLoop`: the newest message is the input (a delivery, a start's
   * wake), not a catch-up backlog.
   */
  noteOffered(agentId: string, messages: readonly OfferedMessage[], options: { drivesLoop: boolean }): void {
    const state = this.state(agentId);
    const withIds = messages.filter(
      (m): m is OfferedMessage & { message_id: string } => typeof m.message_id === "string" && m.message_id.length > 0,
    );
    if (withIds.length === 0) {
      if (messages.some(isReminderOfferedMessage)) {
        state.pendingReminderWake = true;
        return;
      }
      this.unnamedInputs += 1;
      state.input = { key: `unnamed:${this.unnamedInputs}`, excludeId: null, messageId: null, channelId: null };
      RepeatedWakeGuard.clearStreak(state);
      state.pendingFreshChannelTurn = false;
      return;
    }

    let hasNewReminder = false;
    const nonReminders: Array<OfferedMessage & { message_id: string }> = [];
    const direct: Array<OfferedMessage & { message_id: string }> = [];
    const ordinary: Array<OfferedMessage & { message_id: string }> = [];
    for (const message of withIds) {
      if (isReminderOfferedMessage(message)) {
        if (addBounded(state.seenReminderIds, message.message_id)) hasNewReminder = true;
      } else {
        nonReminders.push(message);
        if (isDirectWakeOfferedMessage(message)) direct.push(message);
        else ordinary.push(message);
      }
    }

    if (hasNewReminder) state.pendingReminderWake = true;
    if (nonReminders.length === 0) return;

    let hasNewDirect = false;
    for (const m of direct) {
      if (addBounded(state.seenDirectIds, m.message_id)) hasNewDirect = true;
    }
    if (hasNewDirect) {
      RepeatedWakeGuard.clearStreak(state);
      state.pendingFreshChannelTurn = false;
      if (!hasNewReminder) state.pendingReminderWake = false;
      for (const m of ordinary) addBounded(state.seenChannelIds, m.message_id);
      state.input = RepeatedWakeGuard.buildInput(nonReminders, options.drivesLoop);
      return;
    }

    let hasNewOrdinary = false;
    for (const m of ordinary) {
      if (addBounded(state.seenChannelIds, m.message_id)) hasNewOrdinary = true;
    }
    if (!hasNewOrdinary) {
      if (state.input === null) state.input = RepeatedWakeGuard.buildInput(nonReminders, options.drivesLoop);
      return;
    }

    // Ordinary channel traffic never resets an active streak; its single initial
    // turn does not count as a repeat, and `input` only updates when idle.
    state.pendingFreshChannelTurn = true;
    const isIdle = state.emptyTotalTurns === 0
      && state.noProgressTotalTurns === 0
      && state.turnStartedAtMs === null
      && !this.verdicts.has(agentId);
    if (state.input === null || isIdle) {
      state.input = RepeatedWakeGuard.buildInput(nonReminders, options.drivesLoop);
    }
  }

  /**
   * An accepted, non-heartbeat activity frame (`atMs`: when the daemon saw
   * it). Returns the turn when this frame ended one cleanly; the caller then
   * calls `completeTurn`.
   */
  noteActivity(agentId: string, activity: AgentActivityKind, detailKind: AgentActivityDetailKind | undefined, atMs: number): RepeatedWakeTurn | null {
    if (activity === "working" || activity === "thinking") {
      if (detailKind !== undefined && NOT_A_TURN.has(detailKind)) return null;
      const state = this.state(agentId);
      if (state.turnStartedAtMs === null) {
        state.turnStartedAtMs = atMs;
        state.turnToolStarts = 0;
        state.turnSkip = state.pendingReminderWake || state.pendingFreshChannelTurn;
        state.pendingReminderWake = false;
        state.pendingFreshChannelTurn = false;
      }
      if (detailKind !== undefined && TOOL_ACTIVITY_KINDS.has(detailKind)) state.turnToolStarts += 1;
      return null;
    }
    const state = this.states.get(agentId);
    if (!state || state.turnStartedAtMs === null) return null;
    const skip = state.turnSkip;
    const turn: RepeatedWakeTurn = {
      startedAtMs: state.turnStartedAtMs,
      endedAtMs: atMs,
      toolStarts: state.turnToolStarts,
      ...(skip ? { skipped: true } : {}),
    };
    state.turnStartedAtMs = null;
    state.turnToolStarts = 0;
    state.turnSkip = false;
    // Only an idle frame (a legacy daemon's: `other`) is a clean end; any other
    // end is neutral: neither counted nor clearing.
    const clean = activity === "online" && (detailKind === undefined || detailKind === "idle" || detailKind === "other");
    return clean ? turn : null;
  }

  /**
   * Decide a clean turn end, after the verdicts of the agent's earlier turns.
   * Resolves to a trip the first time the streak reaches the threshold.
   */
  completeTurn(agentId: string, turn: RepeatedWakeTurn): Promise<RepeatedWakeTrip | null> {
    const previous = this.verdicts.get(agentId) ?? Promise.resolve();
    const verdict = previous.catch(() => undefined).then(() => this.decide(agentId, turn));
    this.verdicts.set(agentId, verdict);
    void verdict.finally(() => {
      if (this.verdicts.get(agentId) === verdict) this.verdicts.delete(agentId);
    }).catch(() => undefined);
    return verdict;
  }

  private async decide(agentId: string, turn: RepeatedWakeTurn): Promise<RepeatedWakeTrip | null> {
    const before = this.states.get(agentId);
    if (!before) return null;
    if (turn.skipped) {
      // A reminder or fresh-ordinary-channel turn neither counts toward nor
      // resets an active streak. Advance lastTurnEndedAtMs only when this turn
      // itself started within the max gap, so its own execution duration cannot
      // falsely trigger gap > 2 min on the next loop turn while a genuine
      // > 2 min idle pause before it still breaks the streak.
      if (before.lastTurnEndedAtMs !== null && turn.startedAtMs - before.lastTurnEndedAtMs <= REPEATED_WAKE_MAX_GAP_MS) {
        before.lastTurnEndedAtMs = turn.endedAtMs;
      }
      return null;
    }
    before.input ??= UNOFFERED_INPUT;
    const input = before.input;
    const namedInput = input.messageId !== null;
    const turnDurationMs = turn.endedAtMs - turn.startedAtMs;
    // Tool-active turns that cannot advance the named-input fast no-progress
    // fallback (unnamed/unoffered inputs, or long/stuck >= 5 min turns) clear
    // both streaks and `tripped` without querying progressAtMs.
    if (turn.toolStarts > 0 && (!namedInput || turnDurationMs >= REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS)) {
      before.lastTurnEndedAtMs = turn.endedAtMs;
      RepeatedWakeGuard.clearStreak(before);
      return null;
    }
    const since = before.lastTurnEndedAtMs ?? turn.startedAtMs;
    const progressAt = await this.deps.progressAtMs(agentId);
    const state = this.states.get(agentId);
    // Forgotten, or offered a new direct wake, while the mark was read: this turn's verdict no longer applies.
    if (!state || state !== before || state.input?.key !== input.key) return null;
    const gap = state.lastTurnEndedAtMs === null ? 0 : turn.startedAtMs - state.lastTurnEndedAtMs;
    state.lastTurnEndedAtMs = turn.endedAtMs;
    if (progressAt !== null && progressAt >= since) {
      RepeatedWakeGuard.clearStreak(state);
      return null;
    }
    // A turn long after the previous one was woken by something else (a wake
    // the server does not see): it starts a streak, it does not continue one.
    if (gap > REPEATED_WAKE_MAX_GAP_MS) RepeatedWakeGuard.clearStreak(state);

    if (turn.toolStarts > 0) {
      RepeatedWakeGuard.clearEmptyStreak(state);
    } else {
      state.emptyStreakStartedAtMs ??= turn.startedAtMs;
      state.emptyTotalTurns += 1;
      pushBounded(state.emptyTurnStarts, turn.startedAtMs, Math.max(this.threshold * 4, STREAK_HISTORY_CAP));
    }

    if (namedInput && turnDurationMs < REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS) {
      state.noProgressStreakStartedAtMs ??= turn.startedAtMs;
      state.noProgressTotalTurns += 1;
      state.noProgressTotalToolStarts += turn.toolStarts;
      pushBounded(
        state.noProgressTurns,
        { startedAtMs: turn.startedAtMs, toolStarts: turn.toolStarts },
        Math.max(this.noProgressThreshold * 4, STREAK_HISTORY_CAP),
      );
    } else {
      RepeatedWakeGuard.clearNoProgressStreak(state);
    }

    if (state.tripped) return null;
    // Check O(1) full zero-tool streak first (so ultra-fast sub-second loops
    // cannot evict past the 2 min window), then fall back to suffix scanning
    // (so slow prefix turns cannot dilute a fast trailing loop).
    if (
      state.emptyTotalTurns >= this.threshold
      && state.emptyStreakStartedAtMs !== null
    ) {
      const fullEmptyStreakMs = Math.max(0, turn.endedAtMs - state.emptyStreakStartedAtMs);
      if (
        fullEmptyStreakMs >= this.minStreakMs
        && (this.minRatePerHour <= 0 || state.emptyTotalTurns * MS_PER_HOUR >= this.minRatePerHour * fullEmptyStreakMs)
      ) {
        state.tripped = true;
        return {
          input,
          emptyTurns: state.emptyTotalTurns,
          toolStarts: 0,
          streakStartedAtMs: state.emptyStreakStartedAtMs,
          streakEndedAtMs: turn.endedAtMs,
        };
      }
    }

    const emptyWindow = findQualifyingWindow(
      state.emptyTurnStarts,
      this.threshold,
      this.minStreakMs,
      this.minRatePerHour,
      turn.endedAtMs,
    );
    if (emptyWindow) {
      state.tripped = true;
      return {
        input,
        emptyTurns: emptyWindow.turns,
        toolStarts: 0,
        streakStartedAtMs: emptyWindow.startedAtMs,
        streakEndedAtMs: turn.endedAtMs,
      };
    }

    // Check O(1) full-streak aggregates first (so ultra-fast < 1.2 s/turn loops
    // cannot evict past the 10 min window), then fall back to suffix scanning
    // (so slow prefix turns cannot dilute a fast trailing loop).
    if (
      state.noProgressTotalTurns >= this.noProgressThreshold
      && state.noProgressStreakStartedAtMs !== null
    ) {
      const fullStreakMs = Math.max(0, turn.endedAtMs - state.noProgressStreakStartedAtMs);
      if (
        fullStreakMs >= this.noProgressMinStreakMs
        && (this.minRatePerHour <= 0 || state.noProgressTotalTurns * MS_PER_HOUR >= this.minRatePerHour * fullStreakMs)
      ) {
        state.tripped = true;
        return {
          input,
          emptyTurns: state.noProgressTotalTurns,
          toolStarts: state.noProgressTotalToolStarts,
          streakStartedAtMs: state.noProgressStreakStartedAtMs,
          streakEndedAtMs: turn.endedAtMs,
        };
      }
    }

    const noProgressWindow = findQualifyingWindow(
      state.noProgressTurns.map((entry) => entry.startedAtMs),
      this.noProgressThreshold,
      this.noProgressMinStreakMs,
      this.minRatePerHour,
      turn.endedAtMs,
    );
    if (noProgressWindow) {
      let toolStarts = 0;
      for (let i = noProgressWindow.startIndex; i < state.noProgressTurns.length; i += 1) {
        toolStarts += state.noProgressTurns[i]!.toolStarts;
      }
      state.tripped = true;
      return {
        input,
        emptyTurns: noProgressWindow.turns,
        toolStarts,
        streakStartedAtMs: noProgressWindow.startedAtMs,
        streakEndedAtMs: turn.endedAtMs,
      };
    }
    return null;
  }

  /** The trip's stop could not be delivered: the next empty turn on the same input trips again. */
  rearm(agentId: string): void {
    const state = this.states.get(agentId);
    if (state) state.tripped = false;
  }

  /** A person stopped or started the agent (or the agent was stopped): start over. */
  forget(agentId: string): void {
    this.states.delete(agentId);
  }
}
