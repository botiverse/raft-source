// A message being sent, or one whose send failed (#customer-support:#276), is
// an optimistic row only this page has: every store path that replaces a
// channel's window from the server keeps it, and a server copy with its
// randomId (a send that landed after all) takes its place. The thread panel
// drops one the store no longer has (Delete) and keeps a failed one in place.
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { createMessageWindowHarness, flushAsyncWork } from "./messageWindowHarness";
import { keepOptimisticRows, mergeServerRows } from "../src/store/failedSendRows";
import { sortBySeq, useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { dropOptimisticRowsGoneFromBucket, mergeThreadMessages } from "../src/features/thread/threadMessages";
import { __failedSendCountForTest, __resetFailedSendsForTest, markSendFailed } from "../src/features/composer/failedSendRetry";

const SERIAL = {};
let restoreHarness: (() => void) | null = null;

afterEach(() => {
  restoreHarness?.();
  restoreHarness = null;
  __resetFailedSendsForTest();
});

function row(id: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId: "ch-1",
    senderType: "user",
    senderId: "user-1",
    content: id,
    createdAt: "2026-12-10T09:00:00.000Z",
    ...extra,
  } as Message;
}

const failedRow = () => row("optimistic-1", { randomId: "rnd-1", optimisticDisplaySeq: 11, sendFailure: { reason: null } });
const sendingRow = () => row("optimistic-2", { randomId: "rnd-2", optimisticDisplaySeq: 12 });

function harness() {
  const h = createMessageWindowHarness();
  restoreHarness = () => h.restore();
  return h;
}

function bucketIds(channelId = "ch-1"): string[] {
  return (useMessageStore.getState().channelMessages[channelId] ?? []).map((message) => message.id);
}

test("a reloaded page keeps the rows being sent and the failed ones, after its rows", () => {
  const page = [row("server-10", { seq: 10 })];
  const next = keepOptimisticRows(page, [row("server-9", { seq: 9 }), failedRow(), sendingRow()], sortBySeq);
  assert.deepEqual(next.map((message) => message.id), ["server-10", "optimistic-1", "optimistic-2"]);
});

test("an optimistic row whose randomId is on the fresh page did land: it is not kept", () => {
  const page = [row("server-11", { seq: 11, randomId: "rnd-1" })];
  assert.equal(keepOptimisticRows(page, [failedRow()], sortBySeq), page);
});

test("server rows read in bulk take the place of the optimistic row with their randomId", () => {
  const existing = [row("server-9", { seq: 9 }), failedRow(), sendingRow()];
  const { rows, added } = mergeServerRows(existing, [row("server-11", { seq: 11, randomId: "rnd-1" }), row("server-11", { seq: 11, randomId: "rnd-1" })], sortBySeq);
  assert.deepEqual(added.map((message) => message.id), ["server-11"], "one copy counts once");
  assert.deepEqual(rows.map((message) => message.id), ["server-9", "server-11", "optimistic-2"]);
  assert.equal(mergeServerRows(existing, [row("server-9", { seq: 9 })], sortBySeq).rows, existing, "nothing new: the bucket stays");
});

test("the latest window reload keeps a row still being sent, so its failure has a row to mark", SERIAL, async () => {
  const h = harness();
  h.primeWindow("ch-1", [row("server-9", { seq: 9 }), sendingRow()]);
  h.enqueueChannelPages([row("server-9", { seq: 9 }), row("server-10", { seq: 10 })]);
  await useMessageStore.getState().loadMessages("ch-1");
  assert.deepEqual(bucketIds(), ["server-9", "server-10", "optimistic-2"]);
  assert.deepEqual(useMessageStore.getState().messages.map((message) => message.id), ["server-9", "server-10", "optimistic-2"]);
});

test("a jump's context window and a remembered window keep the failed and sending rows too", SERIAL, async () => {
  const h = harness();
  h.primeWindow("ch-1", [row("server-9", { seq: 9 }), failedRow(), sendingRow()]);
  h.enqueueContextPages({ messages: [row("server-3", { seq: 3 }), row("server-4", { seq: 4 })], hasOlder: true, hasNewer: false, targetMessageId: "server-3" });
  await useMessageStore.getState().loadMessageContext("ch-1", "server-3");
  assert.deepEqual(bucketIds(), ["server-3", "server-4", "optimistic-1", "optimistic-2"]);

  h.enqueueContextPages({ messages: [row("server-5", { seq: 5 }), row("server-6", { seq: 6, randomId: "rnd-2" })], hasOlder: true, hasNewer: false });
  await useMessageStore.getState().loadMessageWindowSilent("ch-1", "server-5");
  await flushAsyncWork();
  assert.deepEqual(bucketIds(), ["server-5", "server-6", "optimistic-1"], "the sending one landed (its randomId is on the page)");
});

test("sync:resume bringing the server copy of a send that timed out replaces its failed row and forgets its retry", SERIAL, () => {
  const h = harness();
  h.primeWindow("ch-1", [row("server-9", { seq: 9 }), row("optimistic-1", { randomId: "rnd-1", optimisticDisplaySeq: 10 })]);
  assert.equal(markSendFailed("optimistic-1", { channelId: "ch-1", content: "hi", files: [], asTask: false, randomId: "rnd-1", mentions: undefined }, new Error("timeout")), true);
  assert.equal(__failedSendCountForTest(), 1);

  useMessageStore.getState().batchAddMessages([row("server-10", { seq: 10, randomId: "rnd-1" })]);

  assert.deepEqual(bucketIds(), ["server-9", "server-10"]);
  assert.equal(__failedSendCountForTest(), 0, "Retry's copy of the files goes with the row");
});

test("a gap read bringing the landed copy replaces the failed row as well", SERIAL, async () => {
  const h = harness();
  h.primeWindow("ch-1", [row("server-9", { seq: 9 }), failedRow()]);
  h.enqueueSyncPages([row("server-12", { seq: 12, randomId: "rnd-1" })]);
  await useMessageStore.getState().syncGap("ch-1");
  assert.deepEqual(bucketIds(), ["server-9", "server-12"]);
});

test("a failed send's retry data goes when its list is dropped (a server switch)", SERIAL, () => {
  const h = harness();
  h.primeWindow("ch-1", [row("optimistic-1", { randomId: "rnd-1", optimisticDisplaySeq: 10 })]);
  markSendFailed("optimistic-1", { channelId: "ch-1", content: "hi", files: [], asTask: false, randomId: "rnd-1", mentions: undefined }, new Error("down"));
  useMessageStore.setState({ channelMessages: {} });
  assert.equal(__failedSendCountForTest(), 0);
});

test("a failure with no row left to mark says so, so the caller can put the text back", SERIAL, () => {
  const h = harness();
  h.primeWindow("ch-1", [row("server-9", { seq: 9 })]);
  const marked = markSendFailed("optimistic-1", { channelId: "ch-1", content: "hi", files: [], asTask: false, randomId: "rnd-1", mentions: undefined }, new Error("down"));
  assert.equal(marked, false);
  assert.equal(__failedSendCountForTest(), 0);
});

test("the thread panel drops an optimistic row the store no longer has, and keeps server rows", () => {
  const shown = [row("server-1", { seq: 1 }), row("optimistic-1", { optimisticDisplaySeq: 2, sendFailure: { reason: null } })];
  assert.deepEqual(dropOptimisticRowsGoneFromBucket(shown, [row("server-1", { seq: 1 })]).map((message) => message.id), ["server-1"]);
  assert.equal(dropOptimisticRowsGoneFromBucket(shown, shown), shown);
});

test("the thread panel takes a row's Not sent state from the store", () => {
  const sending = row("optimistic-1", { optimisticDisplaySeq: 2 });
  const failed = { ...sending, sendFailure: { reason: null } };
  const merged = mergeThreadMessages([sending], [failed]);
  assert.deepEqual(merged[0]?.sendFailure, { reason: null });
});

test("in the thread panel a failed row keeps its place: later replies show below it", () => {
  // The panel read replies up to seq 50 itself; the store's display seq for the row is lower (its lastSeq was 20).
  const replies = [row("reply-49", { seq: 49 }), row("reply-50", { seq: 50 })];
  const sending = mergeThreadMessages(replies, [row("optimistic-1", { optimisticDisplaySeq: 21 })]);
  assert.deepEqual(sending.map((message) => message.id), ["reply-49", "reply-50", "optimistic-1"]);

  const failed = mergeThreadMessages(sending, [row("optimistic-1", { optimisticDisplaySeq: 21, sendFailure: { reason: null } })]);
  assert.deepEqual(failed.map((message) => message.id), ["reply-49", "reply-50", "optimistic-1"], "marked Not sent, it does not jump up");

  const later = mergeThreadMessages(failed, [row("reply-51", { seq: 51, createdAt: "2026-12-10T09:05:00.000Z" })]);
  assert.deepEqual(later.map((message) => message.id), ["reply-49", "reply-50", "optimistic-1", "reply-51"], "a later reply goes below it");
});
