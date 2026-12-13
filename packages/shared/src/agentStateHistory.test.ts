import assert from "node:assert/strict";
import { test } from "vitest";
import { AGENT_STATE_HISTORY_MAX_WINDOW_MS, resolveAgentStateHistoryWindow } from "./agentStateHistory";

const NOW = new Date("2026-12-04T09:00:00.000Z");

test("the window defaults to the 24 hours before now, or before `to`", () => {
  assert.deepEqual(resolveAgentStateHistoryWindow({}, NOW), { ok: true, from: new Date(NOW.getTime() - AGENT_STATE_HISTORY_MAX_WINDOW_MS), to: NOW });
  assert.deepEqual(
    resolveAgentStateHistoryWindow({ to: "2026-12-03T12:00:00Z" }, NOW),
    { ok: true, from: new Date("2026-12-02T12:00:00Z"), to: new Date("2026-12-03T12:00:00Z") },
  );
  assert.deepEqual(
    resolveAgentStateHistoryWindow({ from: "2026-12-04T08:00:00+01:00" }, NOW),
    { ok: true, from: new Date("2026-12-04T07:00:00Z"), to: NOW },
  );
});

test("exactly 24 hours is allowed; longer, reversed, empty and non-ISO windows are refused", () => {
  assert.equal(resolveAgentStateHistoryWindow({ from: "2026-12-03T09:00:00Z", to: "2026-12-04T09:00:00Z" }, NOW).ok, true);
  for (const input of [
    { from: "2026-12-03T08:59:59Z", to: "2026-12-04T09:00:00Z" },
    { from: "2026-12-04T09:00:00Z", to: "2026-12-04T08:00:00Z" },
    { from: "2026-12-04T09:00:00Z", to: "2026-12-04T09:00:00Z" },
    { from: "yesterday" },
    { to: "1" },
    { from: "2026-12-04" },
  ]) {
    assert.equal(resolveAgentStateHistoryWindow(input, NOW).ok, false, JSON.stringify(input));
  }
});
