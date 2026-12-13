// reduceInboxRowsPull beyond the contract cases (contract-cases/activity-row/,
// rule sync_inbox_pull, run by activityRowContractCases.test.ts): what the
// cases leave to the reducer's inputs.
import assert from "node:assert/strict";

import { activityRowDisplayPosition } from "./activityRowPosition";
import { initialInboxPullState, reduceInboxRowsPull, type InboxPullAnswer } from "./inboxRowsPull";
import type { SyncChangesCursor } from "./syncChanges";

const cursor = (label: string) => label as SyncChangesCursor;
const served = (position: string) => ({ unreadCount: 1, hasMention: false, position, mentionOnly: false });
const ok = (answer: Partial<InboxPullAnswer>): InboxPullAnswer => ({ cursor: cursor("c2"), inboxRows: { version: 2, state: "ok" }, changes: [], ...answer });

test("an older upsert does not move the row's activity time back, so the history cutoff still keeps it", () => {
  let { state } = reduceInboxRowsPull(initialInboxPullState(cursor("c1")), {
    type: "pull",
    answer: ok({ changes: [{ op: "upsert", id: "a", activityAt: "2026-12-01T12:00:00.000Z", row: served("120") }] }),
  });
  ({ state } = reduceInboxRowsPull(state, {
    type: "pull",
    answer: ok({ changes: [{ op: "upsert", id: "a", activityAt: "2026-12-01T10:00:00.000Z", row: served("100") }], historyCutoff: "2026-12-01T11:00:00.000Z" }),
  }));
  assert.equal(state.rows.a?.activityAt, "2026-12-01T12:00:00.000Z");
  assert.equal(activityRowDisplayPosition(state.rows.a!.row), "120");
});

test("a historyCutoff that is not a time drops nothing", () => {
  const { state } = reduceInboxRowsPull(initialInboxPullState(cursor("c1")), {
    type: "pull",
    answer: ok({ changes: [{ op: "upsert", id: "a", activityAt: "2026-12-01T10:00:00.000Z", row: served("100") }], historyCutoff: "not a time" }),
  });
  assert.deepEqual(Object.keys(state.rows), ["a"]);
});

test("a reset for another reason bootstraps after retryAfterMs and starts no backoff", () => {
  const { state, next } = reduceInboxRowsPull(initialInboxPullState(cursor("c1")), {
    type: "pull",
    answer: ok({ inboxReset: { reason: "held_too_long" }, retryAfterMs: 3_000 }),
  });
  assert.deepEqual(next, { request: "snapshot", afterMs: 3_000, since: "c2" });
  assert.equal(state.backoffStep, null);
});

test("a cold start's bootstrap sends no since; a failed one retried keeps sending none", () => {
  const { next } = reduceInboxRowsPull(initialInboxPullState(), { type: "snapshotFailed" });
  assert.deepEqual(next, { request: "snapshot", afterMs: 5_000 });
});

test("in list mode an answer without inboxRows (a v1 answer) keeps list mode", () => {
  let { state } = reduceInboxRowsPull(initialInboxPullState(cursor("c1")), { type: "pull", answer: ok({ inboxRows: { version: 2, state: "off" } }) });
  let next;
  ({ state, next } = reduceInboxRowsPull(state, { type: "pull", answer: { cursor: cursor("c3"), changes: [] } }));
  assert.equal(state.mode, "list");
  assert.deepEqual(next, { request: "none", afterMs: 0 });
});
