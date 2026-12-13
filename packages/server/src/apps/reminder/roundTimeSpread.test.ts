import assert from "node:assert/strict";

import {
  REMINDER_ROUND_TIME_SPREAD_MAX_MS,
  reminderDeliveryFireAt,
  reminderRoundTimeSpreadMs,
  toReminderJob,
  type ReminderRow,
} from "./service";

// #triage:#704: reminders set for a round time are armed on the Computer at a
// fixed per-reminder offset after it, so they don't all wake their agents in
// the same second; the row keeps the nominal time.

const ROUND = new Date("2026-11-30T03:00:00.000Z");
/** A one-time reminder an agent set: only the round-time spread applies to it. */
const ONE_TIME = { recurrence: null, createdByType: "agent" as const };

test("the offset is 0..55 s, an integer, and a pure function of the id", () => {
  for (let i = 0; i < 2000; i++) {
    const id = crypto.randomUUID();
    const ms = reminderRoundTimeSpreadMs(id);
    assert.ok(Number.isInteger(ms));
    assert.ok(ms >= 0 && ms <= REMINDER_ROUND_TIME_SPREAD_MAX_MS);
    assert.equal(reminderRoundTimeSpreadMs(id), ms);
  }
  assert.equal(REMINDER_ROUND_TIME_SPREAD_MAX_MS, 55_000);
  // Pinned: same FNV-1a as botiverse/reminder-app firingJitterMs; changing it
  // moves every reminder's armed time.
  assert.equal(reminderRoundTimeSpreadMs("00000000-0000-4000-8000-000000000000"), 53_561);
});

test("reminders on the same round time are spread over the whole window", () => {
  const values = Array.from({ length: 2000 }, () =>
    reminderDeliveryFireAt({ id: crypto.randomUUID(), fireAt: ROUND, ...ONE_TIME }).getTime() - ROUND.getTime());
  // Each 5.5 s bucket gets roughly a tenth; none is empty or crowded.
  const buckets = new Array(10).fill(0);
  for (const v of values) buckets[Math.min(9, Math.floor(v / 5_500))]++;
  for (const n of buckets) assert.ok(n > 100 && n < 320, `bucket count ${n}`);
  // The burst of 03:00Z: 80 reminders in 9 s. Spread, the first 9 s hold ~16%.
  const firstNine = values.filter((v) => v < 9_000).length;
  assert.ok(firstNine < 420, `first 9 s held ${firstNine} of 2000`);
});

test("a fireAt off the whole minute (a delay, a snooze) is kept as it is", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  for (const iso of ["2026-11-30T03:00:00.001Z", "2026-11-30T03:00:17.000Z", "2026-11-30T03:04:59.999Z"]) {
    const fireAt = new Date(iso);
    assert.equal(reminderDeliveryFireAt({ id, fireAt, ...ONE_TIME }).getTime(), fireAt.getTime());
  }
  assert.equal(
    reminderDeliveryFireAt({ id, fireAt: new Date("2026-11-30T09:17:00.000Z"), ...ONE_TIME }).toISOString(),
    "2026-11-30T09:17:53.561Z",
  );
});

test("the job sent to the Computer carries the spread time; the row keeps the nominal one", () => {
  const row = {
    id: "00000000-0000-4000-8000-000000000000",
    ownerAgentId: "33333333-3333-4333-8333-333333333333",
    msgId: null,
    title: "hourly check",
    fireAt: ROUND,
    version: 3,
    recurrence: null,
    createdByType: "agent",
  } as unknown as ReminderRow;
  const job = toReminderJob(row);
  assert.equal(job.fireAt, "2026-11-30T03:00:53.561Z");
  assert.equal(row.fireAt.toISOString(), "2026-11-30T03:00:00.000Z");
  assert.equal(job.version, 3);
});
