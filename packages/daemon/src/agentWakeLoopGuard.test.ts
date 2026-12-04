// #proj-runtime:#108: the wake-loop guard's park has an end. The pure state
// machine; the manager's timers are in agentProcessManager.wakeLoopGuard.test.ts.
import type { AgentMessage } from "@botiverse/raft-shared";
import { WAKE_LOOP_PARK_AT, WAKE_LOOP_PARK_FIRST_MS, WakeLoopGuard } from "./agentWakeLoopGuard";
import type { RuntimeTraceCounters } from "./runtimeCommunicationTrace";

const A = "agent-1";
const counters = (): RuntimeTraceCounters => ({ toolCalls: 0, raftMessagesSent: 0, raftMessageSendsHeld: 0 } as RuntimeTraceCounters);
const msg = (id: string): AgentMessage => ({ message_id: id, seq: 1, channel_id: "c", content: id } as AgentMessage);

function emptyTurn(guard: WakeLoopGuard, messages: AgentMessage[], nowMs: number) {
  return guard.settleTurn(A, guard.beginTurn("stdin-idle-delivery", messages, counters()), true, nowMs);
}
function workTurn(guard: WakeLoopGuard, messages: AgentMessage[], nowMs: number) {
  const c = counters();
  const turn = guard.beginTurn("stdin-idle-delivery", messages, c);
  c.toolCalls += 1;
  return guard.settleTurn(A, turn, true, nowMs);
}
function park(guard: WakeLoopGuard, m: AgentMessage, nowMs = 0) {
  let verdict = emptyTurn(guard, [m], nowMs);
  for (let i = 1; i < WAKE_LOOP_PARK_AT; i += 1) verdict = emptyTurn(guard, [m], nowMs);
  return verdict;
}

test("a park records its count and trial time; the trial ignores the clock (a timer may fire early)", () => {
  const guard = new WakeLoopGuard();
  const m = msg("m1");
  expect(park(guard, m).park).toMatchObject([{ key: "m1", parks: 1, untilMs: WAKE_LOOP_PARK_FIRST_MS }]);
  expect(guard.isParked(A, "m1")).toBe(true);
  expect(guard.startTrial(A, "m1"), "offered even if the clock is a little behind untilMs").toBe(m);
  expect(guard.isParked(A, "m1")).toBe(false);
  expect(guard.onTrial(A, "m1")).toBe(true);
  expect(guard.startTrial(A, "m1"), "one trial at a time").toBeNull();
});

test("a failed trial parks again at once, for twice as long, and is then news for the owner; not while on trial", () => {
  const guard = new WakeLoopGuard();
  const m = msg("m1");
  park(guard, m);
  expect(guard.longPark(A), "a first park is not news yet").toBeUndefined();
  guard.startTrial(A, "m1");
  expect(emptyTurn(guard, [m], 100).park).toMatchObject([{ key: "m1", parks: 2, untilMs: 100 + 2 * WAKE_LOOP_PARK_FIRST_MS }]);
  expect(guard.longPark(A)).toEqual({ key: "m1", parks: 2, untilMs: 100 + 2 * WAKE_LOOP_PARK_FIRST_MS });
  guard.startTrial(A, "m1");
  expect(guard.longPark(A), "on trial: not stated").toBeUndefined();
});

test("a trial turn with progress ends the park (also batched with another message); progress elsewhere does not", () => {
  const guard = new WakeLoopGuard();
  const m = msg("m1");
  park(guard, m);
  expect(workTurn(guard, [msg("other")], 1).released, "a turn the parked message did not start").toEqual([]);
  expect(guard.isParked(A, "m1")).toBe(true);
  guard.startTrial(A, "m1");
  expect(workTurn(guard, [m, msg("other")], 2).released).toEqual(["m1"]);
  expect(guard.parkedMessages(A)).toEqual([]);
  expect(park(guard, m, 3).park[0]?.parks, "evidence forgets the count").toBe(1);
});

test("a park ended without evidence keeps its count: the next park continues the doubling", () => {
  const guard = new WakeLoopGuard();
  const m = msg("m1");
  park(guard, m);
  guard.startTrial(A, "m1");
  emptyTurn(guard, [m], 0);
  expect(guard.endPark(A, "m1", "no_evidence")).toBe(true);
  expect(guard.isParked(A, "m1")).toBe(false);
  expect(park(guard, m, 10).park).toMatchObject([{ key: "m1", parks: 3, untilMs: 10 + 4 * WAKE_LOOP_PARK_FIRST_MS }]);
  guard.forget(A);
  expect(park(guard, m, 20).park[0]?.parks, "a stop forgets everything").toBe(1);
});
