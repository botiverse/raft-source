import assert from "node:assert/strict";

import { orderRecentAssigneesFirst, recentTaskAssigneeOptionIds } from "../src/components/task/taskAssigneeCandidates";

const changed = (payload: Record<string, unknown>) => ({ eventType: "assignee_changed", payload });
const members = new Set(["user:ann", "user:bob", "user:cat", "agent:zed", "agent:yan"]);

test("recent owners come newest first, each event's assignee before the one it moved from", () => {
  const history = [
    { eventType: "created", payload: { taskNumber: 1, status: "todo" } },
    changed({ assigneeType: "user", assigneeId: "ann" }),
    changed({ assigneeType: "agent", assigneeId: "zed", previousAssigneeType: "user", previousAssigneeId: "ann" }),
    { eventType: "status_changed", payload: { from: "todo", to: "in_progress" } },
    changed({ assigneeType: "user", assigneeId: "bob", previousAssigneeType: "agent", previousAssigneeId: "zed" }),
  ];
  assert.deepEqual(
    recentTaskAssigneeOptionIds(history, { type: "user", id: "bob" }, members),
    ["user:bob", "agent:zed", "user:ann"],
  );
});

test("an unassign event still lists the person it was taken from, and the current assignee leads", () => {
  const history = [
    changed({ assigneeType: "user", assigneeId: "ann" }),
    changed({ assigneeType: null, assigneeId: null, previousAssigneeType: "user", previousAssigneeId: "ann" }),
    changed({ assigneeType: "agent", assigneeId: "yan" }),
  ];
  assert.deepEqual(recentTaskAssigneeOptionIds(history, { type: "agent", id: "yan" }, members), ["agent:yan", "user:ann"]);
  assert.deepEqual(recentTaskAssigneeOptionIds(history.slice(0, 2), { type: null, id: null }, members), ["user:ann"]);
});

test("non-members and malformed payloads are dropped; no assignee history means no reordering", () => {
  const history = [
    changed({ assigneeType: "user", assigneeId: "gone" }),
    changed({ assigneeType: "robot", assigneeId: "cat" }),
    changed({ assigneeType: "user", assigneeId: 42 }),
    changed({}),
    changed({ assigneeType: "user", assigneeId: "cat", previousAssigneeType: "user", previousAssigneeId: "gone" }),
  ];
  assert.deepEqual(recentTaskAssigneeOptionIds(history, { type: "user", id: "cat" }, members), ["user:cat"]);
  assert.deepEqual(recentTaskAssigneeOptionIds([], { type: "user", id: "cat" }, members), []);
  assert.deepEqual(
    recentTaskAssigneeOptionIds([{ eventType: "created", payload: {} }], { type: "user", id: "cat" }, members),
    [],
  );
});

test("orderRecentAssigneesFirst moves recent options to the front and keeps everyone else's order", () => {
  const options = ["user:ann", "user:bob", "user:cat", "agent:yan", "agent:zed"].map((id) => ({ id }));
  assert.deepEqual(
    orderRecentAssigneesFirst(options, ["agent:zed", "user:bob"]).map((o) => o.id),
    ["agent:zed", "user:bob", "user:ann", "user:cat", "agent:yan"],
  );
  // A search that filtered a recent owner out keeps the rest of the order.
  assert.deepEqual(
    orderRecentAssigneesFirst(options.filter((o) => o.id !== "agent:zed"), ["agent:zed", "user:bob"]).map((o) => o.id),
    ["user:bob", "user:ann", "user:cat", "agent:yan"],
  );
  assert.deepEqual(orderRecentAssigneesFirst(options, []).map((o) => o.id), options.map((o) => o.id));
});
