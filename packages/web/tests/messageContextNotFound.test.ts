import assert from "node:assert/strict";
import "./helpers/domSetup";
import { createMessageWindowHarness, flushAsyncWork } from "./messageWindowHarness";
import { CONTEXT_LOAD_FAILED_ERROR, CONTEXT_NOT_FOUND_ERROR, useMessageStore } from "../src/store/messageStore";
import { __resetMessageNotFoundTraceForTest, __setMessageNotFoundEmitterForTest, captureMessageNotFoundBoot, noteMessageOpenIntent } from "../src/utils/messageNotFoundTrace";
import type { Message } from "../src/store/messageStore";

/**
 * Deep links v1 review (P2-1): only the server's final answer about a jump
 * target (400 bad id, 403, 404) is "not found"; a failed read (5xx, timeout,
 * offline) is not, so a landed link never shows "Message not found" for a
 * network blip. Both still load the newest messages and raise the old toast.
 */

const CHANNEL_ID = "channel-context";

function message(seq: number): Message {
  return {
    id: `m-${seq}`, seq, channelId: CHANNEL_ID, senderType: "user", senderId: "u-1", senderName: "local",
    messageType: "chat", content: `message ${seq}`, createdAt: "2026-10-20T00:00:00.000Z",
  };
}

async function jumpFailingWith(failure: unknown) {
  const h = createMessageWindowHarness();
  try {
    h.enqueueContextPages(Promise.reject(failure));
    h.enqueueChannelPages([message(1), message(2)]);
    await h.loadMessageContext(CHANNEL_ID, "m-target");
    await flushAsyncWork();
    const snapshot = h.snapshot(CHANNEL_ID);
    return { error: snapshot.contextLoadError, ids: snapshot.messageIds };
  } finally {
    h.restore();
  }
}

test("404, 403 and a bad id are a final not-found", async () => {
  for (const status of [404, 403, 400]) {
    const { error, ids } = await jumpFailingWith({ response: { status, data: { error: "Message not found" } } });
    assert.equal(error, CONTEXT_NOT_FOUND_ERROR, `status ${status}`);
    assert.deepEqual(ids, ["m-1", "m-2"]);
  }
});

test("a 500, a timeout or no network is a failed read, not a not-found", async () => {
  for (const failure of [
    { response: { status: 500, data: { error: "boom" } } },
    { response: { status: 503 } },
    { code: "ECONNABORTED", message: "timeout of 30000ms exceeded" },
    new Error("Network Error"),
  ]) {
    const { error, ids } = await jumpFailingWith(failure);
    assert.equal(error, CONTEXT_LOAD_FAILED_ERROR);
    assert.deepEqual(ids, ["m-1", "m-2"], "the newest messages still load");
  }
});

// slock.message_not_found (bug #555): the store's own reads report, the shown jump and the silent
// remembered-position open alike, on the failed request's trace id.
test("a jump's 404 and a remembered position's 404 are reported, with the request's trace id", async () => {
  const seen: Array<{ attrs: Record<string, unknown>; traceId?: string }> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs, options) => seen.push({ attrs, traceId: options.traceId }));
  const traceId = "c".repeat(32);
  const notFound = { response: { status: 404, data: { code: "message_not_found" }, headers: { "x-trace-id": traceId } } };
  const h = createMessageWindowHarness();
  try {
    h.enqueueContextPages(Promise.reject(notFound));
    h.enqueueChannelPages([message(1)]);
    await h.loadMessageContext(CHANNEL_ID, "m-target");
    await flushAsyncWork();
    assert.equal(useMessageStore.getState().contextNotFoundTraceId, traceId, "the toast and the landed link's page show it");

    h.enqueueContextPages(Promise.reject(notFound));
    h.enqueueChannelPages([message(1)]);
    await h.loadMessageWindowSilent(CHANNEL_ID, "m-remembered");
    await flushAsyncWork();
  } finally {
    h.restore();
    __setMessageNotFoundEmitterForTest(null);
    __resetMessageNotFoundTraceForTest();
  }
  assert.deepEqual(seen.map(({ attrs, traceId: id }) => [attrs.surface, attrs.trigger, attrs.shown, attrs.cause, id]), [
    ["chat_window", "url_restore", true, "http_404", traceId],
    ["remembered_window", "remembered_scroll", false, "http_404", traceId],
  ]);
});

// Bug #555: only an address the app knows it replayed by itself (here: this page was reloaded on it) opens at
// the latest messages without the toast. An open it can't tell (`other`: no noted action, not the reloaded
// address) and a person's jump still say so.
test("a reloaded address whose message is gone opens at the latest quietly; an open it can't tell, or a person's, still says so", async () => {
  const seen: Array<Record<string, unknown>> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs) => seen.push(attrs));
  const notFound = { response: { status: 404, data: { code: "message_not_found" } } };
  const at = (messageId: string) => window.history.replaceState(null, "", `/s/acme/channel/${CHANNEL_ID}?msg=${messageId}`);
  at("m-gone");
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" }] as unknown as PerformanceEntryList);
  captureMessageNotFoundBoot();
  const h = createMessageWindowHarness();
  const jump = async (messageId: string) => {
    at(messageId);
    h.enqueueContextPages(Promise.reject(notFound));
    h.enqueueChannelPages([message(1), message(2)]);
    await h.loadMessageContext(CHANNEL_ID, messageId);
    await flushAsyncWork();
  };
  try {
    useMessageStore.setState({ pendingNotFoundToast: false });
    await jump("m-gone");
    assert.deepEqual(h.snapshot(CHANNEL_ID).messageIds, ["m-1", "m-2"], "the latest messages");
    assert.equal(useMessageStore.getState().pendingNotFoundToast, false, "reload: no toast");
    assert.equal(useMessageStore.getState().contextLoadError, CONTEXT_NOT_FOUND_ERROR, "the window still knows the target is gone");
    // A replay does not cancel a toast already pending.
    useMessageStore.setState({ pendingNotFoundToast: true });
    await jump("m-gone");
    assert.equal(useMessageStore.getState().pendingNotFoundToast, true, "an earlier pending toast stays");

    useMessageStore.setState({ pendingNotFoundToast: false });
    await jump("m-other");
    assert.equal(useMessageStore.getState().pendingNotFoundToast, true, "can't tell (other): the toast");

    useMessageStore.setState({ pendingNotFoundToast: false });
    noteMessageOpenIntent("m-gone", "search");
    await jump("m-gone");
    assert.equal(useMessageStore.getState().pendingNotFoundToast, true, "a person's action: the toast");
  } finally {
    h.restore();
    vi.restoreAllMocks();
    __setMessageNotFoundEmitterForTest(null);
    __resetMessageNotFoundTraceForTest();
    useMessageStore.setState({ pendingNotFoundToast: false });
    window.history.replaceState(null, "", "/");
  }
  assert.deepEqual(seen.map((attrs) => [attrs.trigger_kind, attrs.trigger, attrs.restore_kind, attrs.shown]), [
    ["replay", "url_restore", "reload", false],
    ["replay", "url_restore", "reload", false],
    ["replay", "url_restore", "other", true],
    ["user_action", "search", undefined, true],
  ]);
});

// #triage:#713: the context read can answer "not found" for a message the channel's latest page then holds (a
// read that raced the message, an answer for an earlier conversation): it is there, so the window shows it, with
// no "Message not found" and no not-found state on the window.
test("a 404 whose message is in the latest page the fallback loads highlights it, with no toast", async () => {
  const seen: Array<Record<string, unknown>> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs) => seen.push(attrs));
  const h = createMessageWindowHarness();
  try {
    useMessageStore.setState({ pendingNotFoundToast: false });
    h.enqueueContextPages(Promise.reject({ response: { status: 404, data: { code: "message_not_found" } } }));
    h.enqueueChannelPages([message(1), { ...message(2), id: "m-target" }]);
    await h.loadMessageContext(CHANNEL_ID, "m-target");
    await flushAsyncWork();
    const state = useMessageStore.getState();
    assert.deepEqual(h.snapshot(CHANNEL_ID).messageIds, ["m-1", "m-target"]);
    assert.equal(state.pendingNotFoundToast, false, "no toast for a message that is there");
    assert.equal(state.contextLoadError, null);
    assert.equal(state.highlightedMessageId, "m-target");
  } finally {
    h.restore();
    __setMessageNotFoundEmitterForTest(null);
    __resetMessageNotFoundTraceForTest();
    useMessageStore.setState({ pendingNotFoundToast: false });
  }
  assert.deepEqual(seen.map((attrs) => [attrs.surface, attrs.shown]), [["chat_window", false]]);
});

test("a 404 whose message is only in a cached bucket the failed fallback read left still says so", async () => {
  const h = createMessageWindowHarness();
  try {
    // M cached from an earlier window, not from a read this open trusts (no cache hit for the jump).
    h.primeWindow(CHANNEL_ID, [message(1), { ...message(2), id: "m-target" }]);
    useMessageStore.setState({ historyFetchedChannels: {}, pendingNotFoundToast: false });
    h.enqueueContextPages(Promise.reject({ response: { status: 404, data: { code: "message_not_found" } } }));
    h.enqueueChannelPages(Promise.reject(new Error("Network Error")));
    await h.loadMessageContext(CHANNEL_ID, "m-target");
    await flushAsyncWork();
    const state = useMessageStore.getState();
    assert.equal(state.pendingNotFoundToast, true, "a stale cached copy is no proof the message is there");
    assert.equal(state.contextLoadError, CONTEXT_NOT_FOUND_ERROR);
    assert.notEqual(state.highlightedMessageId, "m-target");
  } finally {
    h.restore();
    useMessageStore.setState({ pendingNotFoundToast: false });
  }
});
