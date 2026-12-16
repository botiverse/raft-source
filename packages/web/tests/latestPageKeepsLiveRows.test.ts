import assert from "node:assert/strict";
import { createMessageWindowHarness, flushAsyncWork } from "./messageWindowHarness";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";

// A channel's first page read by the view itself (no click prefetch): a
// message:new arriving while that read is in flight is newer than the page
// and stays after it. The page used to replace the bucket, so the row was
// gone, and the next sync:resume sent it as held, so nothing brought it back
// (e2e chat-realtime.smoke, #triage:#851).

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function row(channelId: string, seq: number): Message {
  return {
    id: `${channelId}-${seq}`, seq, channelId,
    senderType: "user", senderId: "u-1", senderName: "local", messageType: "chat",
    content: `row ${seq}`, createdAt: "2026-12-09T00:00:00.000Z",
  };
}

function rows(channelId: string, first: number, last: number): Message[] {
  return Array.from({ length: last - first + 1 }, (_, i) => row(channelId, first + i));
}

test("a message:new landing while the first page is in flight stays after the page", async () => {
  const h = createMessageWindowHarness();
  const id = "latest-live-in-flight";
  const response = deferred<Message[]>();
  try {
    useMessageStore.setState({ currentChannelId: null, channelMessages: {}, messages: [] });
    h.enqueueChannelPages(response.promise);
    const load = useMessageStore.getState().loadMessages(id);
    // Both arrive before the page answers: 202 is in the page, 203 is not.
    h.socketMessage(row(id, 202));
    h.socketMessage(row(id, 203));
    response.resolve(rows(id, 153, 202));
    await load;
    const seqs = h.messages(id).map((m) => m.seq);
    assert.equal(seqs.at(-1), 203, "the live row newer than the page is kept");
    assert.equal(seqs.length, 51);
    assert.deepEqual(h.snapshot(id).messageIds.at(-1), `${id}-203`);
  } finally {
    response.resolve([]);
    await flushAsyncWork();
    h.restore();
  }
});

test("a cached row newer than the latest page from before the read is not kept (deleted since)", async () => {
  const h = createMessageWindowHarness();
  const id = "latest-cached-stale";
  const response = deferred<Message[]>();
  try {
    // An earlier visit's tail; 120 was deleted while away.
    h.primeWindow(id, rows(id, 101, 120), { hasNewer: true });
    h.enqueueChannelPages(response.promise);
    const load = useMessageStore.getState().loadMessages(id);
    response.resolve(rows(id, 101, 119));
    await load;
    assert.equal(h.messages(id).at(-1)?.seq, 119);
  } finally {
    response.resolve([]);
    await flushAsyncWork();
    h.restore();
  }
});
