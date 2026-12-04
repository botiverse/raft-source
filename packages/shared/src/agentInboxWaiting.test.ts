import assert from "node:assert/strict";

import {
  AGENT_INBOX_OTHERS_LABEL,
  AGENT_INBOX_WAITING_LABEL,
  formatAgentInboxMoreWaiting,
  formatAgentInboxPeopleWaiting,
  formatAgentInboxPeopleWaitingShort,
  formatAgentInboxWaitDuration,
  groupAgentInboxRows,
  layoutAgentInboxRowGroups,
  orderAgentInboxRows,
} from "./agentInboxWaiting";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test("a wait prints compactly: <1m, minutes, hours with minutes, days with hours", () => {
  assert.equal(formatAgentInboxWaitDuration(0), "<1m");
  assert.equal(formatAgentInboxWaitDuration(59_999), "<1m");
  assert.equal(formatAgentInboxWaitDuration(-5 * MINUTE), "<1m", "a clock behind the message");
  assert.equal(formatAgentInboxWaitDuration(Number.NaN), "<1m");
  assert.equal(formatAgentInboxWaitDuration(MINUTE), "1m");
  assert.equal(formatAgentInboxWaitDuration(16 * MINUTE + 59_000), "16m", "rounded down");
  assert.equal(formatAgentInboxWaitDuration(HOUR), "1h", "no 0m");
  assert.equal(formatAgentInboxWaitDuration(HOUR + 12 * MINUTE), "1h 12m");
  assert.equal(formatAgentInboxWaitDuration(23 * HOUR + 59 * MINUTE), "23h 59m");
  assert.equal(formatAgentInboxWaitDuration(24 * HOUR), "1d");
  assert.equal(formatAgentInboxWaitDuration(51 * HOUR + 30 * MINUTE), "2d 3h");
});

test("the waiting counts say conversations, in the singular and the plural", () => {
  assert.equal(formatAgentInboxPeopleWaiting(1), "a person is waiting on you in 1 conversation");
  assert.equal(formatAgentInboxPeopleWaiting(3), "people are waiting on you in 3 conversations");
  assert.equal(formatAgentInboxPeopleWaitingShort(3), "people waiting on you in 3 conversations");
  assert.equal(formatAgentInboxMoreWaiting(1), "1 more conversation where a person is waiting");
  assert.equal(formatAgentInboxMoreWaiting(3), "3 more conversations where people are waiting");
});

type Row = { target: string; kind?: string; waitingSince?: string | null };

test("waiting rows first, the oldest wait first (ties by target); then the rest in their order (a list puts reminders first itself)", () => {
  const rows: Row[] = [
    { target: "reminder:76d9397d", kind: "reminder" },
    { target: "#a", kind: "conversation" },
    { target: "dm:@late", kind: "conversation", waitingSince: "2026-11-23T11:50:00.000Z" },
    { target: "#b", kind: "conversation", waitingSince: null },
    { target: "dm:@zed", kind: "conversation", waitingSince: "2026-11-23T10:00:00.000Z" },
    { target: "dm:@amy", kind: "conversation", waitingSince: "2026-11-23T10:00:00.000Z" },
    { target: "app:stamp/pr-1", kind: "app", waitingSince: "2026-11-23T09:00:00.000Z" },
    { target: "#c", kind: "conversation", waitingSince: "not a time" },
  ];
  const groups = groupAgentInboxRows(rows);
  assert.deepEqual(groups.waiting.map((row) => row.target), ["dm:@amy", "dm:@zed", "dm:@late"]);
  assert.deepEqual(groups.others.map((row) => row.target), ["reminder:76d9397d", "#a", "#b", "app:stamp/pr-1", "#c"], "only a conversation row waits");
  assert.deepEqual(orderAgentInboxRows(rows).map((row) => row.target), [...groups.waiting, ...groups.others].map((row) => row.target));
});

test("the labels print only when both groups have rows", () => {
  const render = (row: Row) => [row.target];
  const waiting: Row = { target: "dm:@amy", waitingSince: "2026-11-23T10:00:00.000Z" };
  const other: Row = { target: "#a" };
  assert.deepEqual(layoutAgentInboxRowGroups(groupAgentInboxRows([other, waiting]), render), [AGENT_INBOX_WAITING_LABEL, "dm:@amy", AGENT_INBOX_OTHERS_LABEL, "#a"]);
  assert.deepEqual(layoutAgentInboxRowGroups(groupAgentInboxRows([waiting]), render), ["dm:@amy"]);
  assert.deepEqual(layoutAgentInboxRowGroups(groupAgentInboxRows([other]), render), ["#a"]);
});
