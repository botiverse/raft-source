// #proj-runtime:#128: pure unit tests for the server-side live Raft workbench
// builder carried on `agent:start` (no DB required).
import assert from "node:assert/strict";

import {
  AGENT_ACTIVE_WORKBENCH_REMINDER_HORIZON_MS,
  buildAgentStartActiveWorkbench,
  readAgentActiveWorkbenchWithTimeout,
  toAgentStartActiveWorkbenchActionCards,
  toAgentStartActiveWorkbenchReminders,
} from "./agentActiveWorkbench";

test("toAgentStartActiveWorkbenchActionCards keeps open cards up to limit and flags hasMore", () => {
  assert.equal(toAgentStartActiveWorkbenchActionCards({ cards: [] }), undefined);

  const cards = Array.from({ length: 6 }, (_, i) => ({
    messageId: `0000000${i}-0000-4000-8000-000000000000`,
    shortId: `0000000${i}`,
    type: "question:ask",
    conversation: i === 1 ? null : `#proj-${i}`,
    state: "waiting" as const,
    ...(i === 0 ? { waitsOn: "@alice" } : {}),
    createdAt: `2026-12-02T0${i}:00:00.000Z`,
    withdrawable: true,
  }));

  const capped = toAgentStartActiveWorkbenchActionCards({ cards }, 5);
  assert.equal(capped?.items.length, 5);
  assert.equal(capped?.hasMore, true);
  assert.deepEqual(capped?.items[0], {
    shortId: "00000000",
    type: "question:ask",
    conversation: "#proj-0",
    waitsOn: "@alice",
    createdAt: "2026-12-02T00:00:00.000Z",
  });
  assert.deepEqual(capped?.items[1], {
    shortId: "00000001",
    type: "question:ask",
    conversation: null,
    createdAt: "2026-12-02T01:00:00.000Z",
  });

  const paged = toAgentStartActiveWorkbenchActionCards({ cards: cards.slice(0, 2), nextBefore: "cursor-1" }, 5);
  assert.equal(paged?.items.length, 2);
  assert.equal(paged?.hasMore, true);

  const exact = toAgentStartActiveWorkbenchActionCards({ cards: cards.slice(0, 2) }, 5);
  assert.equal(exact?.hasMore, false);
});

test("toAgentStartActiveWorkbenchReminders filters to 24h horizon, marks overdue, sorts soonest first, and counts overflow", () => {
  const nowMs = Date.parse("2026-12-02T09:00:00.000Z");
  const rows = [
    // Far future (> 24h): excluded.
    { id: "far00001-0000-4000-8000-000000000000", title: "Next week", fireAt: new Date(nowMs + AGENT_ACTIVE_WORKBENCH_REMINDER_HORIZON_MS + 60_000), status: "scheduled" as const },
    // Canceled: excluded.
    { id: "can00001-0000-4000-8000-000000000000", title: "Canceled", fireAt: new Date(nowMs + 60_000), status: "canceled" as const },
    // Upcoming in 2h.
    { id: "due00002-0000-4000-8000-000000000000", title: "Check rollout", fireAt: new Date(nowMs + 2 * 3600_000), status: "scheduled" as const },
    // Fired (overdue).
    { id: "ovd00001-0000-4000-8000-000000000000", title: "Unacked fire", fireAt: new Date(nowMs - 300_000), status: "fired" as const },
    // Scheduled past fireAt (overdue).
    { id: "ovd00002-0000-4000-8000-000000000000", title: "Overdue scheduled", fireAt: new Date(nowMs - 60_000), status: "scheduled" as const },
    // Upcoming in 30m.
    { id: "due00001-0000-4000-8000-000000000000", title: "Check staging", fireAt: new Date(nowMs + 1800_000), status: "scheduled" as const },
  ];

  const projected = toAgentStartActiveWorkbenchReminders(rows, nowMs, { limit: 3 });
  assert.deepEqual(projected, {
    items: [
      { shortId: "ovd00001", summary: "Unacked fire", fireAt: "2026-12-02T08:55:00.000Z", overdue: true },
      { shortId: "ovd00002", summary: "Overdue scheduled", fireAt: "2026-12-02T08:59:00.000Z", overdue: true },
      { shortId: "due00001", summary: "Check staging", fireAt: "2026-12-02T09:30:00.000Z" },
    ],
    hasMore: true,
  });

  const sqlHasMore = toAgentStartActiveWorkbenchReminders(rows.slice(5), nowMs, { limit: 5, queryHasMore: true });
  assert.equal(sqlHasMore?.items.length, 1);
  assert.equal(sqlHasMore?.hasMore, true);
});

test("readAgentActiveWorkbenchWithTimeout reports read, empty, timed_out, and error cleanly", async () => {
  const sample = { tasks: { tasks: [{ ref: "#proj:#128", title: "Recycle", status: "in_progress" as const }], more: 0 } };
  const readRes = await readAgentActiveWorkbenchWithTimeout({ id: "a", serverId: "s" }, {
    timeoutMs: 100,
    read: async () => sample,
  });
  assert.equal(readRes.outcome, "read");
  assert.deepEqual(readRes.workbench, sample);

  const emptyRes = await readAgentActiveWorkbenchWithTimeout({ id: "a", serverId: "s" }, {
    timeoutMs: 100,
    read: async () => null,
  });
  assert.equal(emptyRes.outcome, "empty");
  assert.equal(emptyRes.workbench, null);

  const errRes = await readAgentActiveWorkbenchWithTimeout({ id: "a", serverId: "s" }, {
    timeoutMs: 100,
    read: async () => { throw new Error("db unavailable"); },
  });
  assert.equal(errRes.outcome, "error");
  assert.equal(errRes.workbench, null);

  let releaseSlow!: () => void;
  const slowRes = await readAgentActiveWorkbenchWithTimeout({ id: "a", serverId: "s" }, {
    timeoutMs: 15,
    read: () => new Promise((resolve) => { releaseSlow = () => resolve(sample); }),
  });
  assert.equal(slowRes.outcome, "timed_out");
  assert.equal(slowRes.workbench, null);
  releaseSlow();
});

test("buildAgentStartActiveWorkbench returns null when empty and keeps only non-empty sections", () => {
  assert.equal(buildAgentStartActiveWorkbench({}), null);
  assert.equal(buildAgentStartActiveWorkbench({ tasks: null, actionCards: undefined, reminders: undefined }), null);
  const onlyTasks = buildAgentStartActiveWorkbench({
    tasks: { tasks: [{ ref: "#proj:#128", title: "Recycle", status: "in_progress" }], more: 0 },
  });
  assert.deepEqual(onlyTasks, {
    tasks: { tasks: [{ ref: "#proj:#128", title: "Recycle", status: "in_progress" }], more: 0 },
  });
});
