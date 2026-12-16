// reduceInboxRowsPull beyond the contract cases (contract-cases/activity-row/,
// rule sync_inbox_pull, run by activityRowContractCases.test.ts): what the
// cases leave to the reducer's inputs.
import assert from "node:assert/strict";

import { activityRowDisplayPosition, activityRowFromAnswer } from "./activityRowPosition";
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

// Stream-only (rule sync_inbox_stream_only): what the cases leave to the reducer's inputs.
const streamOk = (answer: Partial<InboxPullAnswer>): InboxPullAnswer => ok({ inboxRows: { version: 2, state: "ok", streamOnly: true }, ...answer });
const streaming = () => initialInboxPullState(cursor("c1"), [
  { id: "a", activityAt: "2026-12-01T10:00:00.000Z", group: "today", row: activityRowFromAnswer({ unreadCount: 2, hasMention: false, position: "100", mentionOnly: false }) },
], { totalCount: 1, totalUnreadCount: 2, activeUnreadCount: 2, groups: [{ key: "today", count: 1, unreadCount: 2 }], objectCount: 0, objectUnreadCount: 0 }, { streamOnly: true });

test("stream-only: a held answer saying streamOnly false goes back to list mode at once (the kill switch does not wait for an ok answer)", () => {
  const { state, next } = reduceInboxRowsPull(streaming(), { type: "pull", answer: { cursor: cursor("c1"), inboxRows: { version: 2, state: "held", streamOnly: false }, changes: [], retryAfterMs: 2_000 } });
  assert.equal(state.streamOnly, false);
  assert.deepEqual(next, { request: "snapshot", afterMs: 0, since: "c1" });
});

test("stream-only: an own action failing after the server's totals came keeps those totals; a row the stream brought since keeps the stream's version", () => {
  let { state } = reduceInboxRowsPull(streaming(), { type: "ownAction", action: "markRead", id: "a" });
  assert.equal(state.totals?.totalUnreadCount, 0);
  const served = { totalCount: 1, totalUnreadCount: 3, activeUnreadCount: 3, groups: [{ key: "today", count: 1, unreadCount: 3 }], objectCount: 0, objectUnreadCount: 0 };
  ({ state } = reduceInboxRowsPull(state, { type: "pull", answer: streamOk({ changes: [{ op: "upsert", id: "a", activityAt: "2026-12-01T10:01:00.000Z", row: { ...servedRow("101"), unreadCount: 3 } }], inboxTotals: served }) }));
  ({ state } = reduceInboxRowsPull(state, { type: "ownActionFailed", action: "markRead", id: "a" }));
  assert.deepEqual(state.totals, served);
  assert.equal(activityRowDisplayPosition(state.rows.a!.row), "101");
});

test("stream-only: an own action failing restores a row the stream did not touch even after totals came", () => {
  let { state } = reduceInboxRowsPull(streaming(), { type: "ownAction", action: "done", id: "a" });
  assert.equal(state.rows.a, undefined);
  const served = { totalCount: 1, totalUnreadCount: 2, activeUnreadCount: 2, groups: [{ key: "today", count: 1, unreadCount: 2 }], objectCount: 0, objectUnreadCount: 0 };
  ({ state } = reduceInboxRowsPull(state, { type: "pull", answer: streamOk({ changes: [{ op: "upsert", id: "b", activityAt: "2026-12-01T10:02:00.000Z", row: servedRow("102") }], inboxTotals: served }) }));
  ({ state } = reduceInboxRowsPull(state, { type: "ownActionFailed", action: "done", id: "a" }));
  assert.equal(state.rows.a?.row.unreadCount, 2);
  assert.deepEqual(state.totals, served);
});

test("stream-only: while a first window owes a syncCursor, an answer that does not reflect a socket message spends no repull and keeps the nudge; a bootstrap starts over", () => {
  let { state } = reduceInboxRowsPull(streaming(), { type: "liveUnread", id: "a", seq: "101" });
  ({ state } = reduceInboxRowsPull(state, { type: "snapshot", syncCursor: null, rows: [{ id: "a", activityAt: "2026-12-01T10:00:00.000Z", group: "today", row: servedRow("100") }] }));
  assert.deepEqual(state.expected, {}, "a bootstrap starts the expectations over");
  ({ state } = reduceInboxRowsPull(state, { type: "liveUnread", id: "a", seq: "101" }));
  const served = { totalCount: 1, totalUnreadCount: 1, activeUnreadCount: 1, groups: [{ key: "today", count: 1, unreadCount: 1 }], objectCount: 0, objectUnreadCount: 0 };
  let next;
  ({ state, next } = reduceInboxRowsPull(state, { type: "pull", answer: streamOk({ changes: [], inboxTotals: served }) }));
  assert.deepEqual(next, { request: "pull", afterMs: 60_000 });
  assert.deepEqual(state.expected.a, { seq: "101", tries: 0, nudges: 1 });
  assert.equal(state.totals?.totalUnreadCount, 2);
});

test("stream-only: a higher seq for the same conversation starts the repulls over; a lower one keeps the expected seq", () => {
  let { state } = reduceInboxRowsPull(streaming(), { type: "liveUnread", id: "a", seq: "103" });
  ({ state } = reduceInboxRowsPull(state, { type: "pull", answer: streamOk({ changes: [] }) }));
  assert.equal(state.expected.a?.tries, 1);
  ({ state } = reduceInboxRowsPull(state, { type: "liveUnread", id: "a", seq: "101" }));
  assert.deepEqual(state.expected.a, { seq: "103", tries: 1, nudges: 2 });
  ({ state } = reduceInboxRowsPull(state, { type: "liveUnread", id: "a", seq: "105" }));
  assert.deepEqual(state.expected.a, { seq: "105", tries: 0, nudges: 3 });
});

test("outside stream-only a failed pull is retried as a pull, whatever the time since the last answer", () => {
  let { state } = reduceInboxRowsPull(initialInboxPullState(cursor("c1")), { type: "wait", ms: 60_000 });
  let next;
  ({ state, next } = reduceInboxRowsPull(state, { type: "pullFailed" }));
  assert.deepEqual(next, { request: "pull", afterMs: 5_000 });
});

function servedRow(position: string) {
  return { unreadCount: 1, hasMention: false, position, mentionOnly: false };
}
