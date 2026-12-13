/**
 * #proj-runtime:#62: the repeated-wake guard's rule, without a server.
 * Turns are driven the way the activity ingest drives them: working (or
 * thinking) frames open a turn, an idle (`online`) frame ends it cleanly.
 */
import assert from "node:assert/strict";

import type { AgentActivityDetailKind } from "@botiverse/raft-shared";
import {
  REPEATED_WAKE_MAX_GAP_MS,
  REPEATED_WAKE_MIN_RATE_PER_HOUR,
  REPEATED_WAKE_MIN_STREAK_MS,
  REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS,
  REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS,
  REPEATED_WAKE_NO_PROGRESS_THRESHOLD,
  REPEATED_WAKE_THRESHOLD,
  RepeatedWakeGuard,
  isDirectWakeOfferedMessage,
  isReminderOfferedMessage,
  type OfferedMessage,
} from "./agentRepeatedWakeGuard";
import { agentPageOf } from "../test/agentPageToken";
import { agentRepeatedWakeStoppedNoticeText } from "./agentActionRequiredNoticeService";

const AGENT = "agent-1";

function harness(
  threshold = REPEATED_WAKE_THRESHOLD,
  noProgressThreshold = REPEATED_WAKE_NO_PROGRESS_THRESHOLD,
  noProgressMinStreakMs = REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS,
  minRatePerHour = REPEATED_WAKE_MIN_RATE_PER_HOUR,
  minStreakMs = 0,
) {
  let now = 1_000;
  let progressAt: number | null = null;
  const guard = new RepeatedWakeGuard({
    threshold,
    minStreakMs,
    noProgressThreshold,
    noProgressMinStreakMs,
    minRatePerHour,
    progressAtMs: async () => progressAt,
  });
  return {
    guard,
    /** Offer direct DM message(s) — the canonical direct-wake shape. */
    offer(...ids: string[]) {
      guard.noteOffered(
        AGENT,
        ids.map((id) => ({ message_id: id, channel_id: "chan-1", channel_type: "dm" as const, channel_name: "alice", sender_type: "human" as const })),
        { drivesLoop: true },
      );
    },
    offerMention(...ids: string[]) {
      guard.noteOffered(
        AGENT,
        ids.map((id) => ({
          message_id: id,
          channel_id: "chan-1",
          channel_type: "channel" as const,
          channel_name: "general",
          sender_type: "human" as const,
          mentioned: true,
          personal_mention: true,
        })),
        { drivesLoop: true },
      );
    },
    offerChannel(...ids: string[]) {
      guard.noteOffered(
        AGENT,
        ids.map((id) => ({
          message_id: id,
          channel_id: "chan-1",
          channel_type: "channel" as const,
          channel_name: "general",
          sender_type: "human" as const,
        })),
        { drivesLoop: true },
      );
    },
    offerRaw(messages: readonly OfferedMessage[], drivesLoop = true) {
      guard.noteOffered(AGENT, messages, { drivesLoop });
    },
    progress() {
      now += 1;
      progressAt = now;
    },
    tick(ms = 1_000) {
      now += ms;
    },
    /** One turn: working (with `tools` tool starts or a specific `workKind`), then the given end. */
    async turn(opts: { tools?: number; workKind?: AgentActivityDetailKind; durationMs?: number; progress?: boolean; end?: "online" | "error" | "offline" } = {}) {
      now += 1_000;
      guard.noteActivity(AGENT, "working", "model_request_started", now);
      if (opts.workKind) guard.noteActivity(AGENT, "working", opts.workKind, now);
      for (let i = 0; i < (opts.tools ?? 0); i += 1) guard.noteActivity(AGENT, "working", "tool_started", now);
      if (opts.progress) { now += 1; progressAt = now; }
      now += opts.durationMs ?? 1_000;
      const ended = guard.noteActivity(AGENT, opts.end ?? "online", "idle", now);
      return ended ? guard.completeTurn(AGENT, ended) : null;
    },
  };
}

test("trips once, at the threshold, on clean empty turns with the same input (the Grok retry shape)", async () => {
  const h = harness();
  h.offer("m1");
  for (let i = 1; i < REPEATED_WAKE_THRESHOLD; i += 1) assert.equal(await h.turn(), null, `turn ${i}`);
  const trip = await h.turn();
  assert.ok(trip);
  assert.equal(trip.emptyTurns, REPEATED_WAKE_THRESHOLD);
  assert.equal(trip.input.messageId, "m1");
  assert.equal(trip.input.excludeId, "m1", "a delivered message drives the loop");
  assert.equal(trip.input.channelId, "chan-1");
  assert.equal(trip.toolStarts, 0);
  assert.equal(await h.turn(), null, "not again in the same streak");
});

test("#62: a turn with tool or subagent activity clears the streak instead of tripping on local work", async () => {
  const workKinds: AgentActivityDetailKind[] = ["tool_started", "running_command", "tool_end", "subagent_activity"];
  for (const workKind of workKinds) {
    const h = harness(3);
    h.offer("m1");
    assert.equal(await h.turn(), null, `${workKind}: empty turn 1`);
    assert.equal(await h.turn(), null, `${workKind}: empty turn 2`);
    assert.equal(await h.turn({ workKind }), null, `${workKind}: tool-active turn must not trip`);
    // Same harness must need a full fresh streak of 3 empty turns afterwards (proves clearStreak ran).
    assert.equal(await h.turn(), null, `${workKind}: post-reset empty turn 1`);
    assert.equal(await h.turn(), null, `${workKind}: post-reset empty turn 2`);
    assert.ok(await h.turn(), `${workKind}: post-reset empty turn 3 trips`);
  }

  // An empty inbox check alone is still not progress.
  const checking = harness(3);
  checking.offer("m1");
  assert.equal(await checking.turn(), null);
  assert.equal(await checking.turn(), null);
  assert.ok(await checking.turn({ workKind: "checking_messages" }), "checking_messages does not clear the streak");
});

test("progress (a write or a read that moved) clears the count", async () => {
  const h = harness(3);
  h.offer("m1");
  await h.turn();
  await h.turn();
  assert.equal(await h.turn({ progress: true }), null);
  await h.turn();
  await h.turn();
  assert.ok(await h.turn(), "counts again from zero after progress");
});

test("progress between two turns counts for the next turn", async () => {
  const h = harness(2);
  h.offer("m1");
  await h.turn();
  h.progress();
  assert.equal(await h.turn(), null, "progress since the previous turn ended clears");
  assert.equal(await h.turn(), null);
  assert.ok(await h.turn());
});

test("a new DM or @mention resets the streak; the same id again does not; ordinary channel traffic does not reset an active loop", async () => {
  const h = harness(3);
  h.offer("m1");
  await h.turn();
  await h.turn();
  h.offer("m1");
  assert.ok(await h.turn(), "re-offering the same DM id is not new input");

  // New DM resets an active streak (busy agent getting real human DMs).
  const dmReset = harness(3);
  dmReset.offer("dm1");
  assert.equal(await dmReset.turn(), null);
  assert.equal(await dmReset.turn(), null);
  dmReset.offer("dm2");
  assert.equal(await dmReset.turn(), null, "new DM reset the streak");
  assert.equal(await dmReset.turn(), null);
  assert.equal((await dmReset.turn())?.input.messageId, "dm2");

  // New DM thread also resets the streak.
  const dmThreadReset = harness(3);
  dmThreadReset.offer("dm1");
  assert.equal(await dmThreadReset.turn(), null);
  assert.equal(await dmThreadReset.turn(), null);
  dmThreadReset.offerRaw([{ message_id: "dmt1", channel_id: "thread-1", channel_type: "thread", parent_channel_type: "dm", sender_type: "human" }]);
  assert.equal(await dmThreadReset.turn(), null, "new DM thread message reset the streak");

  // New @mention resets an active streak (busy agent getting @mentions in channels).
  const mentionReset = harness(3);
  mentionReset.offer("dm1");
  assert.equal(await mentionReset.turn(), null);
  assert.equal(await mentionReset.turn(), null);
  mentionReset.offerMention("at1");
  assert.equal(await mentionReset.turn(), null, "new @mention reset the streak");
  assert.equal(await mentionReset.turn(), null);
  assert.equal((await mentionReset.turn())?.input.messageId, "at1");

  // Ordinary channel traffic does NOT reset an active loop (9d0bb52f / 3cce0c18 shape),
  // and keeps naming the loop driver rather than the bystander channel message.
  const loopWithChatter = harness(3);
  loopWithChatter.offer("dm-loop");
  assert.equal(await loopWithChatter.turn(), null, "loop turn 1");
  assert.equal(await loopWithChatter.turn(), null, "loop turn 2");
  loopWithChatter.offerChannel("chatter-1");
  assert.equal(await loopWithChatter.turn(), null, "1 initial turn for bystander channel message is not counted as a repeat");
  const trip = await loopWithChatter.turn();
  assert.ok(trip, "loop resumes and trips without having been reset by ordinary channel traffic");
  assert.equal(trip.input.messageId, "dm-loop", "still blames the loop driver, not the bystander channel message");

  // Re-offering the same DM after bystander channel chatter still cannot fool a reset.
  const interleaved = harness(3);
  interleaved.offer("dm-loop");
  assert.equal(await interleaved.turn(), null);
  assert.equal(await interleaved.turn(), null);
  interleaved.offerChannel("chatter-1");
  assert.equal(await interleaved.turn(), null);
  interleaved.offer("dm-loop");
  assert.ok(await interleaved.turn(), "same DM re-offered after channel chatter does not reset");

  // Quiet agent ignoring a stream of distinct ordinary channel messages never accumulates.
  const quiet = harness(3);
  for (let i = 0; i < 12; i += 1) {
    quiet.offerChannel(`c${i}`);
    assert.equal(await quiet.turn(), null, "quiet agent ignoring different ordinary channel messages never accumulates");
  }

  // An ordinary channel message that itself causes repeated wakes still trips and names that message.
  const channelLoop = harness(3);
  channelLoop.offerChannel("c-loop");
  assert.equal(await channelLoop.turn(), null, "initial turn on c-loop");
  assert.equal(await channelLoop.turn(), null, "repeat 1");
  assert.equal(await channelLoop.turn(), null, "repeat 2");
  const channelTrip = await channelLoop.turn();
  assert.ok(channelTrip, "repeated wakes on an ordinary channel message trip");
  assert.equal(channelTrip.input.messageId, "c-loop");
});

test("#62: reminder-driven wakes do not count toward a streak and do not reset an active loop", async () => {
  // Scheduled agent woken by built-in system.reminder (reminder.fire_request.result / agent:wake:request)
  // never trips even when reminders fire every 30 s with zero tools and zero server progress.
  const scheduled = harness(3);
  for (let i = 0; i < 15; i += 1) {
    scheduled.guard.noteReminderWake(AGENT);
    assert.equal(await scheduled.turn(), null, `built-in reminder wake ${i + 1} must not count`);
    scheduled.tick(30_000);
  }

  // Scheduled agent woken by dm:@reminders never trips and is NOT misclassified as a human DM.
  const dmReminders = harness(3);
  for (let i = 0; i < 10; i += 1) {
    dmReminders.offerRaw([{
      message_id: `rem-${i}`,
      channel_id: "reminders-chan",
      channel_type: "dm",
      channel_name: "reminders",
      sender_type: "system",
    }]);
    assert.equal(await dmReminders.turn(), null, `dm:@reminders wake ${i + 1} must not count`);
  }

  // Scheduled agent woken by a reminder third_party_event never trips.
  const appReminders = harness(3);
  for (let i = 0; i < 10; i += 1) {
    appReminders.offerRaw([{
      message_id: `evt-${i}`,
      channel_id: "evt-chan",
      channel_type: "channel",
      sender_type: "third_party_app",
      third_party_event: { client_id: "reminder", system_app: undefined },
    }]);
    assert.equal(await appReminders.turn(), null, `reminder third_party_event wake ${i + 1} must not count`);
  }

  // A reminder firing in the middle of an active loop neither counts nor hides the loop.
  const loopWithReminder = harness(3);
  loopWithReminder.offer("dm-loop");
  assert.equal(await loopWithReminder.turn(), null, "loop turn 1");
  assert.equal(await loopWithReminder.turn(), null, "loop turn 2");
  loopWithReminder.guard.noteReminderWake(AGENT);
  assert.equal(await loopWithReminder.turn(), null, "reminder turn does not trip or count");
  const trip = await loopWithReminder.turn();
  assert.ok(trip, "next loop turn still trips (reminder did not reset the streak)");
  assert.equal(trip.input.messageId, "dm-loop");

  // Helper classification sanity checks.
  assert.equal(isReminderOfferedMessage({ channel_type: "dm", channel_name: "reminders", sender_type: "system" }), true);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "dm", channel_name: "reminders", sender_type: "system" }), false);
  assert.equal(isReminderOfferedMessage({ channel_type: "dm", sender_type: "third_party_app", third_party_event: { client_id: "reminder-e2a966" } }), true);
  assert.equal(isReminderOfferedMessage({ channel_type: "dm", sender_type: "third_party_app", third_party_event: { client_id: "other-app", system_app: "system.reminder" } }), true);
  assert.equal(isReminderOfferedMessage({ channel_type: "dm", sender_type: "third_party_app", third_party_event: { client_id: "github" } }), false);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "dm", sender_type: "third_party_app", third_party_event: { client_id: "system.reaction-notices", system_app: "system.reaction-notices" } }), false);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "dm", channel_name: "alice", sender_type: "human" }), true);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "channel", mentioned: true }), true);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "channel", personal_mention: true }), true);
  assert.equal(isDirectWakeOfferedMessage({ channel_type: "channel", channel_name: "general" }), false);

  // Non-reminder third_party_event (real buildThirdPartyAgentMessage shape: channel_type = "dm")
  // must NOT reset an active loop.
  const loopWithAppNotice = harness(3);
  loopWithAppNotice.offer("dm-loop");
  assert.equal(await loopWithAppNotice.turn(), null);
  assert.equal(await loopWithAppNotice.turn(), null);
  loopWithAppNotice.offerRaw([{
    message_id: "react-1",
    channel_id: "react-chan",
    channel_type: "dm",
    sender_type: "third_party_app",
    third_party_event: { client_id: "system.reaction-notices", system_app: "system.reaction-notices" },
  }]);
  assert.equal(await loopWithAppNotice.turn(), null, "initial turn for app notice does not count");
  const appTrip = await loopWithAppNotice.turn();
  assert.ok(appTrip, "non-reminder third_party_event with channel_type=dm must not reset an active loop");
  assert.equal(appTrip.input.messageId, "dm-loop");
});

test("#62: catch-up re-offering an older unread DM alongside the current DM does not reset the streak", async () => {
  const h = harness(3);
  h.offer("dm1");
  await h.turn();
  h.offer("dm2");
  assert.equal(await h.turn(), null, "dm2 turn 1");
  assert.equal(await h.turn(), null, "dm2 turn 2");
  // Catch-up batch contains both dm1 (already seen) and dm2 (already seen): neither is new.
  h.offerRaw([
    { message_id: "dm1", channel_id: "chan-1", channel_type: "dm", channel_name: "alice", sender_type: "human" },
    { message_id: "dm2", channel_id: "chan-1", channel_type: "dm", channel_name: "alice", sender_type: "human" },
  ], false);
  const trip = await h.turn();
  assert.ok(trip, "re-offering already-seen [dm1, dm2] must not reset the dm2 streak");
  assert.equal(trip.input.messageId, "dm2");
});

test("#62: a long (> 2 min) skipped reminder turn inside an active loop does not break the streak, while a > 2 min idle gap before it still does", async () => {
  const h = harness(3, 25, 10 * 60_000, 0);
  h.offer("dm-loop");
  assert.equal(await h.turn(), null, "loop turn 1");
  assert.equal(await h.turn(), null, "loop turn 2");
  // Reminder starts 1 s after turn 2 (<= 2 min gap) and runs for 3 minutes (> 2 min).
  h.guard.noteReminderWake(AGENT);
  assert.equal(await h.turn({ durationMs: 3 * 60_000 }), null, "long reminder turn is skipped");
  // Next loop turn starts 1 s after reminder ends: streak continues and trips.
  assert.ok(await h.turn(), "reminder turn execution time must not trigger gap > 2 min reset");

  // Genuine > 2 min idle gap BEFORE the reminder turn still breaks the old streak.
  const gapped = harness(3, 25, 10 * 60_000, 0);
  gapped.offer("dm-loop");
  assert.equal(await gapped.turn(), null, "turn 1");
  assert.equal(await gapped.turn(), null, "turn 2");
  gapped.tick(REPEATED_WAKE_MAX_GAP_MS + 1);
  gapped.guard.noteReminderWake(AGENT);
  assert.equal(await gapped.turn({ durationMs: 5_000 }), null, "reminder after > 2 min idle gap");
  assert.equal(await gapped.turn(), null, "old streak was broken by the > 2 min idle gap before the reminder");
});

test("#62: an ordinary channel message arriving while the prior turn's progress lookup is in flight still skips its initial turn", async () => {
  let release: (value: number | null) => void = () => {};
  const guard = new RepeatedWakeGuard({
    threshold: 1,
    minStreakMs: 0,
    progressAtMs: () => new Promise((resolve) => { release = resolve; }),
  });
  guard.noteOffered(AGENT, [{ message_id: "dm1", channel_type: "dm" }], { drivesLoop: true });
  guard.noteActivity(AGENT, "working", "model_request_started", 1_000);
  const turn1 = guard.noteActivity(AGENT, "online", "idle", 2_000)!;
  const verdict1 = guard.completeTurn(AGENT, turn1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Brand-new ordinary channel message arrives while turn 1's progressAtMs is in flight.
  guard.noteOffered(AGENT, [{ message_id: "ch1", channel_type: "channel", channel_name: "general" }], { drivesLoop: true });
  // Turn 1 resolves with progress (which calls clearStreak); it must NOT wipe pendingFreshChannelTurn for ch1!
  release(1_500);
  assert.equal(await verdict1, null);
  guard.noteActivity(AGENT, "working", "model_request_started", 3_000);
  const turn2 = guard.noteActivity(AGENT, "online", "idle", 4_000)!;
  assert.equal(turn2.skipped, true, "ch1's initial turn must still be skipped");
  assert.equal(await guard.completeTurn(AGENT, turn2), null);
});

test("a batch is one input: the same ids in any order are the same, a grown backlog with a new DM resets", async () => {
  const h = harness(2);
  h.offer("a", "b");
  await h.turn();
  h.offer("b", "a");
  assert.ok(await h.turn());

  const grown = harness(2);
  grown.offer("a", "b");
  await grown.turn();
  grown.offer("a", "b", "c");
  assert.equal(await grown.turn(), null);
  const trip = await grown.turn();
  assert.equal(trip?.input.messageId, "c", "the newest offered message is the one named");
});

test("turns ending in an error or an exit neither count nor clear (rate limits, quota)", async () => {
  const h = harness(3);
  h.offer("m1");
  await h.turn();
  await h.turn();
  for (let i = 0; i < 5; i += 1) assert.equal(await h.turn({ end: "error" }), null);
  assert.equal(await h.turn({ end: "offline" }), null);
  assert.ok(await h.turn(), "the third clean empty turn trips");
});

test("turns before this replica offered anything still count, named by no message (a daemon looping on its own inbox)", async () => {
  const h = harness();
  for (let i = 1; i < REPEATED_WAKE_THRESHOLD; i += 1) assert.equal(await h.turn(), null, `turn ${i}`);
  const trip = await h.turn();
  assert.ok(trip, "trips at the threshold with no frame from this replica");
  assert.equal(trip.input.messageId, null);

  const offered = harness(2);
  await offered.turn();
  offered.offer("m1");
  assert.equal(await offered.turn(), null, "the first real DM offer starts the count over");
  assert.equal((await offered.turn())?.input.messageId, "m1");
});

test("forget starts over", async () => {
  const h = harness(2);
  h.offer("m1");
  await h.turn();
  h.guard.forget(AGENT);
  h.offer("m1");
  assert.equal(await h.turn(), null, "forgotten: the count restarted");
  assert.ok(await h.turn());
});

test("an idle frame with no open turn, and thinking frames, are handled as turns should be", async () => {
  const h = harness(1);
  h.offer("m1");
  assert.equal(h.guard.noteActivity(AGENT, "online", "idle", 5_000), null, "ready/idle without a turn ends nothing");
  h.guard.noteActivity(AGENT, "thinking", "thinking_started", 6_000);
  const ended = h.guard.noteActivity(AGENT, "online", "idle", 7_000);
  assert.deepEqual(ended, { startedAtMs: 6_000, endedAtMs: 7_000, toolStarts: 0 });
  assert.ok(await h.guard.completeTurn(AGENT, ended!));
});

test("a new direct wake offered while the progress mark is read voids that turn's verdict", async () => {
  let release: (value: number | null) => void = () => {};
  const guard = new RepeatedWakeGuard({ threshold: 1, minStreakMs: 0, progressAtMs: () => new Promise((resolve) => { release = resolve; }) });
  guard.noteOffered(AGENT, [{ message_id: "m1", channel_type: "dm" }], { drivesLoop: true });
  guard.noteActivity(AGENT, "working", "model_request_started", 1_000);
  const ended = guard.noteActivity(AGENT, "online", "idle", 2_000)!;
  const verdict = guard.completeTurn(AGENT, ended);
  // Verdicts run one at a time (chained), so the mark is read a tick later.
  await new Promise((resolve) => setTimeout(resolve, 0));
  guard.noteOffered(AGENT, [{ message_id: "m2", channel_type: "dm" }], { drivesLoop: true });
  release(null);
  assert.equal(await verdict, null);
});

test("a frame that names no message is always new input; a catch-up backlog is named but not excluded", async () => {
  const h = harness(2);
  h.guard.noteOffered(AGENT, [], { drivesLoop: false });
  await h.turn();
  h.guard.noteOffered(AGENT, [], { drivesLoop: false });
  assert.equal(await h.turn(), null, "a second unnamed wake started the count over");
  const unnamed = await h.turn();
  assert.equal(unnamed?.input.messageId, null);

  const backlog = harness(2);
  backlog.guard.noteOffered(
    AGENT,
    [{ message_id: "a", channel_type: "dm" }, { message_id: "b", channel_type: "dm" }],
    { drivesLoop: false },
  );
  await backlog.turn();
  const trip = await backlog.turn();
  assert.equal(trip?.input.messageId, "b");
  assert.equal(trip?.input.excludeId, null, "an unread backlog keeps flowing (Archer, #62)");
});

test("only an idle frame ends a turn cleanly; a start or a reconnect opens none", async () => {
  const h = harness(1);
  h.offer("m1");
  h.guard.noteActivity(AGENT, "working", "model_request_started", 1_000);
  assert.equal(h.guard.noteActivity(AGENT, "online", "ready", 2_000), null, "ready ends it as neutral");
  h.guard.noteActivity(AGENT, "working", "model_request_started", 3_000);
  assert.equal(h.guard.noteActivity(AGENT, "online", "computer_restarted", 4_000), null, "a Computer restart too");
  h.guard.noteActivity(AGENT, "working", "starting", 5_000);
  h.guard.noteActivity(AGENT, "working", "runtime_starting", 5_500);
  assert.equal(h.guard.noteActivity(AGENT, "online", "idle", 6_000), null, "a start with no work is no turn");
  h.guard.noteActivity(AGENT, "working", "other", 7_000);
  assert.ok(h.guard.noteActivity(AGENT, "online", "other", 8_000), "a legacy daemon's detail-less idle is a clean end");
});

test("#67: a compaction alone (the daemon's turn-end /compact) opens no turn; one inside a real turn leaves that turn counted", async () => {
  const h = harness(1);
  h.offer("m1");
  h.guard.noteActivity(AGENT, "working", "compacting_context", 1_000);
  h.guard.noteActivity(AGENT, "working", "compaction_finished", 2_000);
  assert.equal(h.guard.noteActivity(AGENT, "online", "idle", 3_000), null, "compacting, then idle: no turn, nothing counted");
  h.guard.noteActivity(AGENT, "working", "model_request_started", 4_000);
  h.guard.noteActivity(AGENT, "working", "compacting_context", 5_000);
  h.guard.noteActivity(AGENT, "working", "compaction_finished", 6_000);
  const turn = h.guard.noteActivity(AGENT, "online", "idle", 7_000);
  assert.ok(turn, "a real turn that compacted is still a turn");
  assert.equal(turn.startedAtMs, 4_000);
  assert.ok(await h.guard.completeTurn(AGENT, turn), "and counts as one (threshold 1)");
});

test("a turn long after the previous one starts a new streak and minimum rate (>= 60 turns/h) rejects slow 6–12 turns/h streaks", async () => {
  assert.equal(REPEATED_WAKE_MAX_GAP_MS, 2 * 60_000);
  assert.equal(REPEATED_WAKE_MIN_RATE_PER_HOUR, 60);

  const periodic = harness(3);
  periodic.offer("m1");
  for (let i = 0; i < 12; i += 1) {
    assert.equal(await periodic.turn(), null, `5-minute periodic wake ${i + 1} must not trip`);
    periodic.tick(5 * 60_000);
  }

  // Slow 12 turns/h empty-turn streak (e.g. 5 min/turn unclear group) stays below 60 turns/h and must not trip.
  const slowUnclear = harness(10);
  slowUnclear.offer("m1");
  for (let i = 0; i < 15; i += 1) {
    assert.equal(await slowUnclear.turn({ durationMs: 5 * 60_000 }), null, `slow 12 turns/h turn ${i + 1} must not trip`);
  }

  // Gap > 2 min resets streak; fast >= 60 turns/h loop (~45 s/turn = 80 turns/h) still trips.
  const fastLoop = harness(3);
  fastLoop.offer("m1");
  await fastLoop.turn();
  fastLoop.tick(45_000);
  await fastLoop.turn();
  fastLoop.tick(REPEATED_WAKE_MAX_GAP_MS + 1);
  assert.equal(await fastLoop.turn(), null, "gap > 2 min resets streak to 1");
  fastLoop.tick(45_000);
  assert.equal(await fastLoop.turn(), null);
  fastLoop.tick(45_000);
  assert.ok(await fastLoop.turn(), "fast ~80 turns/h loop still trips");

  // Slow turns followed by a fast burst still trip as soon as the trailing window crosses >= 60 turns/h.
  const slowThenFast = harness(3);
  slowThenFast.offer("m1");
  assert.equal(await slowThenFast.turn({ durationMs: 5 * 60_000 }), null);
  assert.equal(await slowThenFast.turn({ durationMs: 5 * 60_000 }), null);
  assert.equal(await slowThenFast.turn({ durationMs: 10_000 }), null);
  assert.equal(await slowThenFast.turn({ durationMs: 10_000 }), null);
  const burstTrip = await slowThenFast.turn({ durationMs: 10_000 });
  assert.ok(burstTrip, "fast trailing burst trips without being diluted by earlier slow turns");
  assert.equal(burstTrip.emptyTurns, 3);
});

test("#62: zero-tool rule requires a 2-minute minimum streak (clears de70c541 51 s think-only burst while catching real and ultra-fast loops)", async () => {
  assert.equal(REPEATED_WAKE_MIN_STREAK_MS, 2 * 60_000);

  // de70c541 shape: 10 think-only turns ~5 s apart (~51 s total), followed by @mention 21 s later -> must NOT trip.
  const busyBurst = harness(
    REPEATED_WAKE_THRESHOLD,
    REPEATED_WAKE_NO_PROGRESS_THRESHOLD,
    REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS,
    REPEATED_WAKE_MIN_RATE_PER_HOUR,
    REPEATED_WAKE_MIN_STREAK_MS,
  );
  busyBurst.offer("m1");
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(await busyBurst.turn({ durationMs: 4_000 }), null, `51 s burst turn ${i} must not trip`);
  }
  busyBurst.tick(21_000);
  busyBurst.offerMention("m-mention");
  assert.equal(await busyBurst.turn({ durationMs: 4_000 }), null, "@mention resets streak");

  // Real fast zero-tool loop (10 s/turn = 360 turns/h): waits until streak reaches >= 2 min, then trips once.
  const fastLoop = new RepeatedWakeGuard({ progressAtMs: async () => null });
  fastLoop.noteOffered(AGENT, [{ message_id: "m-loop", channel_type: "dm", channel_name: "alice", sender_type: "human" }], { drivesLoop: true });
  let fastTrip = null;
  let trippedAtTurn = 0;
  for (let i = 1; i <= 20; i += 1) {
    const start = i * 10_000;
    fastLoop.noteActivity(AGENT, "working", "model_request_started", start);
    const ended = fastLoop.noteActivity(AGENT, "online", "idle", start + 5_000)!;
    const res = await fastLoop.completeTurn(AGENT, ended);
    if (res) {
      fastTrip = res;
      trippedAtTurn = i;
      break;
    }
  }
  assert.ok(fastTrip, "real fast zero-tool loop trips once streak reaches 2 min");
  assert.ok(trippedAtTurn > REPEATED_WAKE_THRESHOLD, `10 s cadence waits past turn 10 until 2 min (tripped at turn ${trippedAtTurn})`);
  assert.equal(fastTrip.emptyTurns, trippedAtTurn);
  assert.equal(fastTrip.toolStarts, 0);
  assert.ok((fastTrip.streakEndedAtMs! - fastTrip.streakStartedAtMs) >= REPEATED_WAKE_MIN_STREAK_MS);

  // Ultra-fast sub-second zero-tool loop (> 500 turns before 2 min) still trips at 2 min via O(1) full-streak tracking.
  const ultraFast = new RepeatedWakeGuard({ progressAtMs: async () => null });
  ultraFast.noteOffered(AGENT, [{ message_id: "m-subsec", channel_type: "dm", channel_name: "alice", sender_type: "human" }], { drivesLoop: true });
  let ultraTrip = null;
  for (let i = 1; i <= 700; i += 1) {
    const start = i * 200;
    ultraFast.noteActivity(AGENT, "working", "model_request_started", start);
    const ended = ultraFast.noteActivity(AGENT, "online", "idle", start + 100)!;
    const res = await ultraFast.completeTurn(AGENT, ended);
    if (res) {
      ultraTrip = res;
      break;
    }
  }
  assert.ok(ultraTrip, "ultra-fast sub-second zero-tool loop must trip once streak reaches 2 min");
  assert.ok(ultraTrip.emptyTurns > 500, `tripped past buffer cap at ${ultraTrip.emptyTurns} turns`);
  assert.equal(ultraTrip.toolStarts, 0);

  // Slow prefix turns followed by a fast >= 2 min zero-tool burst still trip via suffix scanning.
  const slowPrefix = new RepeatedWakeGuard({ progressAtMs: async () => null });
  slowPrefix.noteOffered(AGENT, [{ message_id: "m-suffix", channel_type: "dm", channel_name: "alice", sender_type: "human" }], { drivesLoop: true });
  let now = 1_000;
  for (let i = 0; i < 4; i += 1) {
    now += 1_000;
    slowPrefix.noteActivity(AGENT, "working", "model_request_started", now);
    now += 5 * 60_000;
    const ended = slowPrefix.noteActivity(AGENT, "online", "idle", now)!;
    assert.equal(await slowPrefix.completeTurn(AGENT, ended), null);
  }
  let suffixTrip = null;
  for (let i = 0; i < 15; i += 1) {
    now += 1_000;
    slowPrefix.noteActivity(AGENT, "working", "model_request_started", now);
    now += 14_000;
    const ended = slowPrefix.noteActivity(AGENT, "online", "idle", now)!;
    const res = await slowPrefix.completeTurn(AGENT, ended);
    if (res) {
      suffixTrip = res;
      break;
    }
  }
  assert.ok(suffixTrip, "fast >= 2 min trailing burst trips without being diluted by earlier slow prefix turns");
  assert.equal(suffixTrip.emptyTurns, REPEATED_WAKE_THRESHOLD);
});

test("rearm: a trip whose stop was not delivered trips again on the next empty turn", async () => {
  const h = harness(2);
  h.offer("m1");
  await h.turn();
  assert.ok(await h.turn());
  assert.equal(await h.turn(), null);
  h.guard.rearm(AGENT);
  assert.ok(await h.turn());
});

test("turn verdicts are decided one at a time, in order", async () => {
  const releases: Array<(value: number | null) => void> = [];
  const guard = new RepeatedWakeGuard({ threshold: 2, minStreakMs: 0, progressAtMs: () => new Promise((resolve) => { releases.push(resolve); }) });
  guard.noteOffered(AGENT, [{ message_id: "m1", channel_type: "dm" }], { drivesLoop: true });
  guard.noteActivity(AGENT, "working", "other", 1_000);
  const first = guard.completeTurn(AGENT, guard.noteActivity(AGENT, "online", "idle", 2_000)!);
  guard.noteActivity(AGENT, "working", "other", 3_000);
  const second = guard.completeTurn(AGENT, guard.noteActivity(AGENT, "online", "idle", 4_000)!);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(releases.length, 1, "the second waits for the first");
  releases[0]!(null);
  assert.equal(await first, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  releases[1]!(null);
  assert.ok(await second);
});

test("the owner notice names the message, says it stays unread and how to hand it back", () => {
  const text = agentRepeatedWakeStoppedNoticeText({
    agentName: "grok-bot",
    emptyTurns: 10,
    messageRef: "#general msg=abcd1234",
    excluded: true,
    agentPage: agentPageOf("https://app.example/s/x/agent/1"),
  }).content;
  assert.match(text, /^Raft stopped @grok-bot: it was woken 10 times in a row by the same message and did nothing with it\./);
  assert.match(text, /That message \(#general msg=abcd1234\) stays unread/);
  assert.match(text, /until you start the agent from its page\. New messages still wake it as usual\./);
  assert.match(text, /Agent page: https:\/\/app\.example\/s\/x\/agent\/1$/);
  assert.match(agentRepeatedWakeStoppedNoticeText({ agentName: "a", emptyTurns: 12, messageRef: null, excluded: true, agentPage: null }).content, /^Raft stopped @a: .*\nThat message stays unread, /);
  const backlog = agentRepeatedWakeStoppedNoticeText({ agentName: "a", emptyTurns: 12, messageRef: null, excluded: false, agentPage: null }).content;
  assert.match(backlog, /\nThat message stays unread\. New messages still wake it as usual; if it keeps getting stuck, start it again from its page\.$/);
  assert.doesNotMatch(backlog, /no longer offers/);
});

test("#62: tool-calling loop on a named message trips at the secondary no-progress threshold once streak reaches 10 min and >= 60 turns/h, while slow/short/unnamed/long/progress turns do not", async () => {
  assert.equal(REPEATED_WAKE_NO_PROGRESS_THRESHOLD, 25);
  assert.equal(REPEATED_WAKE_NO_PROGRESS_MIN_STREAK_MS, 10 * 60_000);
  assert.equal(REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS, 5 * 60_000);

  // Short local polling burst (5e142938 shape: 25+ fast 2–8 s turns over ~4–7 min, then progress) must not trip.
  const polling = harness();
  polling.offer("m1");
  for (let i = 1; i <= 35; i += 1) {
    // 1 s gap + 8 s turn = 9 s/turn -> 35 turns = 5m14s (< 10 min)
    assert.equal(await polling.turn({ tools: 2, durationMs: 8_000 }), null, `short polling turn ${i}`);
  }
  assert.equal(await polling.turn({ tools: 1, durationMs: 5_000, progress: true }), null, "progress clears before 10 min");

  // Named message, 2 tools per fast 12 s turn, zero server progress -> waits until streak reaches 10 min, then trips once (9d0bb52f shape).
  const loop = harness();
  loop.offer("m1");
  let fastLoopTrip = null;
  let fastLoopTurns = 0;
  for (let i = 1; i <= 60; i += 1) {
    const result = await loop.turn({ tools: 2, durationMs: 12_000 });
    fastLoopTurns = i;
    if (result) {
      fastLoopTrip = result;
      break;
    }
  }
  assert.ok(fastLoopTrip, "tool-calling no-progress loop on a named message must trip once streak reaches 10 min");
  assert.ok(fastLoopTurns > REPEATED_WAKE_NO_PROGRESS_THRESHOLD, `fast 12 s turns trip after reaching 10 min (tripped at turn ${fastLoopTurns})`);
  assert.equal(fastLoopTrip.emptyTurns, fastLoopTurns);
  assert.equal(fastLoopTrip.toolStarts, fastLoopTurns * 2);
  assert.equal(fastLoopTrip.input.messageId, "m1");
  assert.equal(await loop.turn({ tools: 2, durationMs: 12_000 }), null, "trips once per streak");

  // Slower loop right above 60 turns/h (48 s turn + 1 s gap = 49 s/turn ≈ 73.5 turns/h, 9d0bb52f floor):
  // crosses 10 min before turn 25, trips right at turn 25.
  const steadyLoop = harness();
  steadyLoop.offer("m1");
  for (let i = 1; i < REPEATED_WAKE_NO_PROGRESS_THRESHOLD; i += 1) {
    assert.equal(await steadyLoop.turn({ tools: 1, durationMs: 48_000 }), null, `73/h turn ${i}`);
  }
  const steadyTrip = await steadyLoop.turn({ tools: 1, durationMs: 48_000 });
  assert.ok(steadyTrip, "73 turns/h loop trips right at turn 25 once min streak duration is already satisfied");
  assert.equal(steadyTrip.emptyTurns, REPEATED_WAKE_NO_PROGRESS_THRESHOLD);
  assert.equal(steadyTrip.toolStarts, REPEATED_WAKE_NO_PROGRESS_THRESHOLD);

  // Slow tool-calling turns below 60 turns/h (e.g. 90 s/turn = 40 turns/h) never trip even after 30 turns.
  const tooSlow = harness();
  tooSlow.offer("m1");
  for (let i = 1; i <= 30; i += 1) {
    assert.equal(await tooSlow.turn({ tools: 1, durationMs: 89_000 }), null, `40 turns/h turn ${i} must not trip`);
  }

  // Progress clears the no-progress streak.
  const withProgress = harness(10, 4, 0);
  withProgress.offer("m1");
  for (let i = 0; i < 3; i += 1) assert.equal(await withProgress.turn({ tools: 1 }), null);
  assert.equal(await withProgress.turn({ tools: 1, progress: true }), null);
  for (let i = 0; i < 3; i += 1) assert.equal(await withProgress.turn({ tools: 1 }), null);
  assert.ok(await withProgress.turn({ tools: 1 }));

  // Turns >= 5 min (stuck 15-16 min turns like b3269ef3 / a01dccd5) reset the no-progress streak.
  const stuck = harness(10, 4, 0);
  stuck.offer("m1");
  for (let i = 0; i < 3; i += 1) assert.equal(await stuck.turn({ tools: 1, durationMs: 10_000 }), null);
  assert.equal(await stuck.turn({ tools: 1, durationMs: REPEATED_WAKE_NO_PROGRESS_MAX_TURN_MS }), null, "5-min tool turn resets streak");
  for (let i = 0; i < 3; i += 1) assert.equal(await stuck.turn({ tools: 1, durationMs: 10_000 }), null);
  assert.ok(await stuck.turn({ tools: 1, durationMs: 10_000 }), "needs full 4 fast turns after reset");

  // Gap > REPEATED_WAKE_MAX_GAP_MS resets the no-progress streak and tool count.
  const gapped = harness(10, 3, 0);
  gapped.offer("m1");
  assert.equal(await gapped.turn({ tools: 2 }), null);
  assert.equal(await gapped.turn({ tools: 2 }), null);
  gapped.tick(REPEATED_WAKE_MAX_GAP_MS + 1);
  assert.equal(await gapped.turn({ tools: 1 }), null, "gap resets streak to 1");
  assert.equal(await gapped.turn({ tools: 1 }), null);
  const gappedTrip = await gapped.turn({ tools: 1 });
  assert.ok(gappedTrip);
  assert.equal(gappedTrip.emptyTurns, 3);
  assert.equal(gappedTrip.toolStarts, 3);

  // Mixed zero-tool + tool-active turns trip at noProgressThreshold, and rearm() re-trips on the next fast turn.
  const mixed = harness(3, 4, 0);
  mixed.offer("m1");
  assert.equal(await mixed.turn(), null);
  assert.equal(await mixed.turn({ tools: 1 }), null);
  assert.equal(await mixed.turn(), null);
  const mixedTrip = await mixed.turn({ tools: 2 });
  assert.ok(mixedTrip);
  assert.equal(mixedTrip.emptyTurns, 4);
  assert.equal(mixedTrip.toolStarts, 3);
  assert.equal(await mixed.turn({ tools: 1 }), null, "does not re-trip without rearm");
  mixed.guard.rearm(AGENT);
  assert.ok(await mixed.turn({ tools: 1 }), "rearm re-trips on the next fast turn");

  // Ultra-fast tool-calling loop (< 1.2 s/turn, > 500 turns before 10 min) still trips at 10 min via O(1) full-streak aggregates.
  const ultraFast = harness();
  ultraFast.offer("m1");
  let ultraFastTrip = null;
  for (let i = 1; i <= 700; i += 1) {
    ultraFast.guard.noteActivity(AGENT, "working", "tool_started", i * 1_000);
    const ended = ultraFast.guard.noteActivity(AGENT, "online", "idle", i * 1_000 + 500)!;
    const result = await ultraFast.guard.completeTurn(AGENT, ended);
    if (result) {
      ultraFastTrip = result;
      break;
    }
  }
  assert.ok(ultraFastTrip, "ultra-fast < 1.2 s/turn tool-calling loop must still trip once streak reaches 10 min");
  assert.ok(ultraFastTrip.emptyTurns > 500, `tripped past buffer cap at ${ultraFastTrip.emptyTurns} turns`);
  assert.equal(ultraFastTrip.toolStarts, ultraFastTrip.emptyTurns);

  // Unnamed / unoffered turns calling tools never trip the secondary rule (7606827f shape).
  const unoffered = harness(10, 4, 0);
  for (let i = 0; i < 10; i += 1) assert.equal(await unoffered.turn({ tools: 2 }), null);
  const explicitUnnamed = harness(10, 4, 0);
  explicitUnnamed.guard.noteOffered(AGENT, [], { drivesLoop: false });
  for (let i = 0; i < 10; i += 1) assert.equal(await explicitUnnamed.turn({ tools: 2 }), null);
});
