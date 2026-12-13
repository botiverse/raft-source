// The `agent:start` `openTasks` as the daemon takes it in (core.ts): checked
// once, so the resume surfaces can trust the typed value.
import assert from "node:assert/strict";

import {
  MAX_AGENT_START_OPEN_TASKS,
  MAX_AGENT_START_WORKBENCH_ITEMS,
  normalizeAgentStartActiveWorkbench,
  normalizeAgentStartOpenTasks,
} from "./startOpenTasks";

const task = { ref: "#proj:#7", title: "Ship it", status: "in_progress" };

test("a well-formed value passes through unchanged", () => {
  assert.deepEqual(normalizeAgentStartOpenTasks({ tasks: [task], more: 2 }), { tasks: [task], more: 2 });
});

test("absent or not an object with a task array: no open tasks (as from an older server)", () => {
  for (const value of [undefined, null, 7, "tasks", [], { tasks: null }, { tasks: "x" }, { more: 3 }]) {
    assert.equal(normalizeAgentStartOpenTasks(value), undefined, JSON.stringify(value));
  }
});

test("malformed entries are dropped; with none left there are no open tasks", () => {
  assert.deepEqual(normalizeAgentStartOpenTasks({
    tasks: [
      null,
      "#proj:#1",
      { ref: "", title: "empty ref", status: "todo" },
      { ref: "#proj:#2", title: 5, status: "todo" },
      { ref: "#proj:#3", title: "in review", status: "in_review" },
      { ref: "#proj:#4", title: "no status" },
      task,
    ],
    more: 0,
  }), { tasks: [task], more: 0 });
  assert.equal(normalizeAgentStartOpenTasks({ tasks: [null, { ref: 1 }], more: 4 }), undefined);
});

test("more becomes a non-negative integer", () => {
  for (const [more, expected] of [[3.7, 3], [-2, 0], [Number.NaN, 0], [Infinity, 0], ["4", 0], [undefined, 0]] as const) {
    assert.equal(normalizeAgentStartOpenTasks({ tasks: [task], more })?.more, expected, String(more));
  }
});

test("a list longer than the cap is cut, and the cut tasks are counted", () => {
  const tasks = Array.from({ length: MAX_AGENT_START_OPEN_TASKS + 3 }, (_, i) => ({ ...task, ref: `#proj:#${i + 1}` }));
  const normalized = normalizeAgentStartOpenTasks({ tasks, more: 1 });
  assert.equal(normalized?.tasks.length, MAX_AGENT_START_OPEN_TASKS);
  assert.equal(normalized?.more, 4);
});

test("#proj-runtime:#128 normalizeAgentStartActiveWorkbench validates, caps, and drops malformed sections", () => {
  assert.equal(normalizeAgentStartActiveWorkbench(undefined), undefined);
  assert.equal(normalizeAgentStartActiveWorkbench({}), undefined);
  assert.equal(normalizeAgentStartActiveWorkbench({ actionCards: { items: [null, { shortId: "" }] } }), undefined);

  const normalized = normalizeAgentStartActiveWorkbench({
    tasks: { tasks: [task], more: 1 },
    actionCards: {
      items: [
        { shortId: "a1b2c3d4", type: "question:ask", conversation: "#proj", waitsOn: "@alice", createdAt: "2026-12-02T08:00:00.000Z" },
        { shortId: "bad", type: 123 },
      ],
      hasMore: true,
    },
    reminders: {
      items: [
        { shortId: "58ec2d1d", summary: "Check backfill", fireAt: "2026-12-03T08:06:00.000Z", overdue: true },
        { shortId: "", summary: "Missing id", fireAt: "2026-12-03T08:06:00.000Z" },
      ],
      hasMore: true,
    },
  });
  assert.deepEqual(normalized, {
    tasks: { tasks: [task], more: 1 },
    actionCards: {
      items: [{ shortId: "a1b2c3d4", type: "question:ask", conversation: "#proj", waitsOn: "@alice", createdAt: "2026-12-02T08:00:00.000Z" }],
      hasMore: true,
    },
    reminders: {
      items: [{ shortId: "58ec2d1d", summary: "Check backfill", fireAt: "2026-12-03T08:06:00.000Z", overdue: true }],
      hasMore: true,
    },
  });

  const manyCards = Array.from({ length: MAX_AGENT_START_WORKBENCH_ITEMS + 2 }, (_, i) => ({
    shortId: `card${i}`,
    type: "question:ask",
    conversation: null,
    createdAt: "2026-12-02T08:00:00.000Z",
  }));
  const capped = normalizeAgentStartActiveWorkbench({ actionCards: { items: manyCards, hasMore: false } });
  assert.equal(capped?.actionCards?.items.length, MAX_AGENT_START_WORKBENCH_ITEMS);
  assert.equal(capped?.actionCards?.hasMore, true);
});
