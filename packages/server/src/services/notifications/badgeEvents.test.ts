import assert from "node:assert/strict";
import { NOTIFICATION_BADGE_EVENT } from "@botiverse/raft-shared";
import {
  BADGE_SNAPSHOT_COALESCE_MS,
  BADGE_SNAPSHOT_CONCURRENCY,
  __resetBadgeEventsForTests,
  __setBadgeEventsRuntimeForTests,
  emitBadgeSnapshot,
  flushPendingBadgeSnapshotsForTests,
  requestBadgeSnapshot,
  requestBadgeSnapshots,
  setBadgeEventsIO,
} from "./badgeEvents";
import type { NotificationBadge } from "./badge";

type Emit = { room: string; event: string; payload: unknown };
let emits: Emit[] = [];
const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => { emits.push({ room, event, payload }); } }) } as never;

function badge(total: number, readSeq = 0): NotificationBadge {
  return { computedAt: 1_000 + total, total, byServer: new Map([["s1", total]]), readSeqByServer: new Map([["s1", readSeq]]) };
}

let timers: Array<{ fn: () => void; ms: number }> = [];
let loads: string[] = [];

beforeEach(() => {
  emits = [];
  timers = [];
  loads = [];
  __resetBadgeEventsForTests();
  setBadgeEventsIO(io);
  __setBadgeEventsRuntimeForTests({
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    load: async (userId) => { loads.push(userId); return badge(4, 9); },
  });
});

afterEach(() => {
  __resetBadgeEventsForTests();
});

test("a computed badge goes to the person's own room only, as the full snapshot body", () => {
  emitBadgeSnapshot("u1", badge(3, 41), "activity");
  assert.deepEqual(emits, [{
    room: "user:u1",
    event: NOTIFICATION_BADGE_EVENT,
    payload: { computedAt: 1_003, total: 3, byServer: [{ serverId: "s1", count: 3, readSeq: 41 }] },
  }]);
  assert.equal(NOTIFICATION_BADGE_EVENT, "notification:badge");
});

test("an unreadable badge sends nothing (the client keeps its own)", () => {
  emitBadgeSnapshot("u1", undefined, "activity");
  assert.equal(emits.length, 0);
});

test("changes of one person within the window are one snapshot, computed once after it", async () => {
  requestBadgeSnapshot("u1", "read");
  requestBadgeSnapshot("u1", "done");
  requestBadgeSnapshots(["u1", "u2", "u2"], "object_activity");
  assert.deepEqual(timers.map((timer) => timer.ms), [BADGE_SNAPSHOT_COALESCE_MS, BADGE_SNAPSHOT_COALESCE_MS], "one timer per person");
  assert.equal(emits.length, 0, "nothing before the window ends");
  await flushPendingBadgeSnapshotsForTests();
  assert.deepEqual(loads.sort(), ["u1", "u2"]);
  assert.deepEqual(emits.map((emit) => emit.room).sort(), ["user:u1", "user:u2"]);
  assert.deepEqual(emits[0]!.payload, { computedAt: 1_004, total: 4, byServer: [{ serverId: "s1", count: 4, readSeq: 9 }] });
});

test("no socket server, no user, or a failed read: nothing is sent and nothing throws", async () => {
  requestBadgeSnapshot(null, "read");
  requestBadgeSnapshot(undefined, "read");
  setBadgeEventsIO(null);
  requestBadgeSnapshot("u1", "read");
  assert.equal(timers.length, 0);
  setBadgeEventsIO(io);
  __setBadgeEventsRuntimeForTests({
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    load: async () => { throw new Error("risingwave down"); },
  });
  requestBadgeSnapshot("u1", "read");
  await flushPendingBadgeSnapshotsForTests();
  assert.equal(emits.length, 0);
});

test("a request's own socket server is used when none is set", async () => {
  setBadgeEventsIO(null);
  requestBadgeSnapshot("u1", "push_mode", io);
  await flushPendingBadgeSnapshotsForTests();
  assert.deepEqual(emits.map((emit) => emit.room), ["user:u1"]);
});

test("a fan-out to many members never has more than BADGE_SNAPSHOT_CONCURRENCY reads in flight, and every member is still sent one", async () => {
  const members = Array.from({ length: 50 }, (_, i) => `m${i}`);
  let active = 0;
  let peak = 0;
  __setBadgeEventsRuntimeForTests({
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    load: async (userId) => {
      active += 1;
      peak = Math.max(peak, active);
      loads.push(userId);
      // Two turns, so reads overlap if nothing holds them back.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return badge(1);
    },
  });
  requestBadgeSnapshots(members, "membership");
  for (const timer of timers) timer.fn();
  await flushPendingBadgeSnapshotsForTests();
  assert.equal(peak, BADGE_SNAPSHOT_CONCURRENCY, "the limit is reached and never exceeded");
  assert.equal(loads.length, members.length, "one read per member");
  assert.deepEqual(emits.map((emit) => emit.room).sort(), members.map((id) => `user:${id}`).sort());
});

test("a change while a person's snapshot waits for a read slot folds into it (one read, not two)", async () => {
  const release: Array<() => void> = [];
  __setBadgeEventsRuntimeForTests({
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    load: async (userId) => {
      loads.push(userId);
      await new Promise<void>((resolve) => release.push(resolve));
      return badge(1);
    },
  });
  const busy = Array.from({ length: BADGE_SNAPSHOT_CONCURRENCY }, (_, i) => `busy${i}`);
  requestBadgeSnapshots([...busy, "late"], "object_activity");
  for (const timer of timers) timer.fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loads.length, BADGE_SNAPSHOT_CONCURRENCY, "late waits for a slot");
  requestBadgeSnapshot("late", "read");
  assert.equal(timers.length, BADGE_SNAPSHOT_CONCURRENCY + 1, "no second window for a queued person");
  const done = flushPendingBadgeSnapshotsForTests();
  while (loads.length < BADGE_SNAPSHOT_CONCURRENCY + 1 || release.length) {
    release.splice(0).forEach((resolve) => resolve());
    await new Promise((resolve) => setImmediate(resolve));
  }
  await done;
  assert.equal(loads.filter((id) => id === "late").length, 1);
});
