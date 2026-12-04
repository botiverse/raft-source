import assert from "node:assert/strict";
import "./helpers/domSetup";
import { createMessageWindowHarness, flushAsyncWork } from "./messageWindowHarness";
import type { Message } from "../src/store/messageStore";

import { __resetBootTimingForTest, bootWindowRead, markBootMilestone, startBootTiming } from "../src/boot/bootTiming";
import { selectChannelFirstPageSettled } from "../src/hooks/useChannelFirstPageSettled";
import { __resetChannelWindowOpenForTest, openChannelWindow } from "../src/store/channelWindowOpen";
import { useMessageStore } from "../src/store/messageStore";

/**
 * Boot timing's `messages_ms` on a real page load: the loader's store write is
 * what settles content, and content reports the load, so the window's read
 * has to mark `messages` when it answers, before that write. Marked after the
 * loader finished, the field was null on nearly every production row
 * (#proj-analytics:#40).
 */

const CHANNEL_ID = "channel-boot";

function message(seq: number): Message {
  return {
    id: `m-${seq}`, seq, channelId: CHANNEL_ID, senderType: "user", senderId: "u-1", senderName: "local",
    messageType: "chat", content: `message ${seq}`, createdAt: "2026-11-20T00:00:00.000Z",
  };
}

/** main.tsx's content milestone: the first conversation's first page settled in the store. */
function markContentWhenFirstPageSettles(): () => void {
  return useMessageStore.subscribe((state) => {
    if (selectChannelFirstPageSettled(state, state.currentChannelId)) markBootMilestone("content");
  });
}

let events: Array<Record<string, unknown>> = [];

afterEach(() => {
  __resetBootTimingForTest();
  __resetChannelWindowOpenForTest();
});

test("the first window's read marks messages before the store write that reports the load", async () => {
  events = [];
  const h = createMessageWindowHarness();
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  __resetChannelWindowOpenForTest();
  const stop = markContentWhenFirstPageSettles();
  try {
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    h.enqueueChannelPages([message(1), message(2)]);
    await openChannelWindow(CHANNEL_ID, null);
    await flushAsyncWork();

    assert.equal(events.length, 1, "content reported the load once");
    const [event] = events;
    assert.equal(event.outcome, "rendered");
    assert.equal(typeof event.messages_sent_ms, "number");
    assert.equal(typeof event.messages_ms, "number", "messages_ms is on the reported row");
    assert.ok((event.messages_ms as number) >= (event.messages_sent_ms as number));
    assert.ok((event.content_ms as number) >= (event.messages_ms as number));
  } finally {
    stop();
    h.restore();
  }
});

test("a read marks messages only for the timed first window, and returns the same promise", async () => {
  events = [];
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });

  // No window asked for yet: a read is not the timed window's.
  const early = Promise.resolve("early");
  assert.equal(bootWindowRead(early), early);
  await early;
  await Promise.resolve();
  markBootMilestone("messages_sent");

  // A failed read marks it too, and the caller still gets the rejection.
  const failed = Promise.reject(new Error("503"));
  assert.equal(bootWindowRead(failed), failed);
  await failed.catch(() => undefined);
  await Promise.resolve();
  markBootMilestone("content");

  assert.equal(events.length, 1);
  assert.equal(typeof events[0].messages_ms, "number");
});

test("a read before any window was asked for leaves messages unmarked", async () => {
  events = [];
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  await bootWindowRead(Promise.resolve("early"));
  await Promise.resolve();
  markBootMilestone("content");
  assert.equal(events[0].messages_ms, null);
});
