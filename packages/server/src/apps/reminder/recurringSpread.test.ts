import assert from "node:assert/strict";

import {
  REMINDER_RECURRING_SPREAD_MAX_MS,
  REMINDER_ROUND_TIME_SPREAD_MAX_MS,
  reminderDeliveryFireAt,
  reminderRecurringSpreadWindowMs,
  toReminderJob,
  type ReminderRow,
} from "./service";

// #proj-deploy:#46 (Tenny #proj-deploy:#44): an agent's own recurring reminder
// fires up to min(5 min, a tenth of its period) after its time, a fixed offset
// per reminder; a person's reminder and a one-time one keep the 0-55 s
// round-time spread. Always later, never earlier; the row keeps its time.

const ROUND = new Date("2026-12-04T09:00:00.000Z");
const ZERO_ID = "00000000-0000-4000-8000-000000000000";
const daily = { version: 1, rule: { kind: "daily", hour: 9, minute: 0, tz: "Asia/Shanghai" } };
const weekly = { version: 1, rule: { kind: "weekly", days: ["mon"], hour: 9, minute: 0, tz: "UTC" } };
const every = (seconds: number) => ({ version: 1, rule: { kind: "interval", seconds } });

function offsetMs(row: { id?: string; fireAt?: Date; recurrence: unknown; createdByType: "agent" | "human" }): number {
  const fireAt = row.fireAt ?? ROUND;
  return reminderDeliveryFireAt({ id: row.id ?? crypto.randomUUID(), fireAt, recurrence: row.recurrence, createdByType: row.createdByType }).getTime() - fireAt.getTime();
}

test("the window: 5 minutes for a daily or weekly rule, a tenth of an interval, none for a person's or a one-time reminder", () => {
  assert.equal(REMINDER_RECURRING_SPREAD_MAX_MS, 300_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: daily, createdByType: "agent" }), 300_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: weekly, createdByType: "agent" }), 300_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: every(3600), createdByType: "agent" }), 300_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: every(900), createdByType: "agent" }), 90_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: every(30), createdByType: "agent" }), 3_000);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: daily, createdByType: "human" }), null);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: null, createdByType: "agent" }), null);
  assert.equal(reminderRecurringSpreadWindowMs({ recurrence: { version: 1, rule: { kind: "cron" } }, createdByType: "agent" }), null);
});

test("an agent's daily reminders on the hour are spread over the whole 5 minutes, later only", () => {
  const values = Array.from({ length: 3000 }, () => offsetMs({ recurrence: daily, createdByType: "agent" }));
  for (const v of values) assert.ok(Number.isInteger(v) && v >= 0 && v <= 300_000, `offset ${v}`);
  // Each 30 s bucket gets roughly a tenth; none empty or crowded.
  const buckets = new Array(10).fill(0);
  for (const v of values) buckets[Math.min(9, Math.floor(v / 30_000))]++;
  for (const n of buckets) assert.ok(n > 200 && n < 420, `bucket count ${n}`);
  // The first minute now holds about a fifth of them, not all.
  assert.ok(values.filter((v) => v < 60_000).length < 800);
});

test("the offset is fixed per reminder: every firing of it lands the same time after its slot", () => {
  const id = crypto.randomUUID();
  const first = offsetMs({ id, recurrence: daily, createdByType: "agent" });
  const nextDay = new Date(ROUND.getTime() + 24 * 3600_000);
  assert.equal(offsetMs({ id, fireAt: nextDay, recurrence: daily, createdByType: "agent" }), first);
  // Pinned: changing the hash moves every reminder's armed time.
  assert.equal(offsetMs({ id: ZERO_ID, recurrence: daily, createdByType: "agent" }), PINNED_DAILY_OFFSET);
});

test("a short interval stays well before its next firing, and never narrower than the round-time spread", () => {
  for (let i = 0; i < 500; i++) {
    // every:15m on the whole minute: up to 90 s.
    assert.ok(offsetMs({ recurrence: every(900), createdByType: "agent" }) <= 90_000);
    // every:5m on it: the 55 s it had before (a tenth would be 30 s).
    assert.ok(offsetMs({ recurrence: every(300), createdByType: "agent" }) <= REMINDER_ROUND_TIME_SPREAD_MAX_MS);
  }
  // An every: slot off the whole minute is not spread: those don't bunch.
  assert.equal(offsetMs({ fireAt: new Date("2026-12-04T09:07:13.250Z"), recurrence: every(900), createdByType: "agent" }), 0);
});

test("a snoozed firing of an agent's daily reminder fires at the snoozed time (Tenny, #proj-deploy:#46)", () => {
  // snoozeReminder writes fireAt = now + delay; recurrence and createdByType stay.
  const now = new Date("2026-12-04T09:00:41.318Z");
  const snoozedTo = new Date(now.getTime() + 60_000);
  for (let i = 0; i < 200; i++) {
    const id = crypto.randomUUID();
    const delivered = reminderDeliveryFireAt({ id, fireAt: snoozedTo, recurrence: daily, createdByType: "agent" });
    assert.equal(delivered.toISOString(), snoozedTo.toISOString());
  }
});

test("a person's recurring reminder and an agent's one-time one keep the 0-55 s round-time spread", () => {
  for (let i = 0; i < 500; i++) {
    assert.ok(offsetMs({ recurrence: daily, createdByType: "human" }) <= REMINDER_ROUND_TIME_SPREAD_MAX_MS);
    assert.ok(offsetMs({ recurrence: null, createdByType: "agent" }) <= REMINDER_ROUND_TIME_SPREAD_MAX_MS);
  }
  const offRound = new Date("2026-12-04T09:00:17.000Z");
  assert.equal(offsetMs({ fireAt: offRound, recurrence: daily, createdByType: "human" }), 0, "a person's, off the minute: kept");
});

test("the job sent to the Computer carries the spread time; the row keeps the nominal one", () => {
  const row = {
    id: ZERO_ID,
    ownerAgentId: "33333333-3333-4333-8333-333333333333",
    msgId: null,
    title: "daily report",
    fireAt: ROUND,
    version: 2,
    recurrence: daily,
    createdByType: "agent",
  } as unknown as ReminderRow;
  const job = toReminderJob(row);
  assert.equal(job.fireAt, new Date(ROUND.getTime() + PINNED_DAILY_OFFSET).toISOString());
  assert.equal(row.fireAt.toISOString(), "2026-12-04T09:00:00.000Z");
});

// FNV-1a of ZERO_ID mod 300_001: a daily 9:00 fires at 9:03:25.485.
const PINNED_DAILY_OFFSET = 205_485;
