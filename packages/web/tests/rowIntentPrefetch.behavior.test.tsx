import "./helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import api from "../src/api/client";
import { ROW_INTENT_DWELL_MS, useRowIntentPrefetch } from "../src/features/sidebar/rows/useRowIntentPrefetch";
import { latestPagePath } from "../src/store/channelPageQuery";
import { useChannelStore } from "../src/store/channelStore";
import { __resetMessagePagePrefetchForTest } from "../src/store/messagePagePrefetch";
import { useMessageStore } from "../src/store/messageStore";

// A sidebar row's fetch-on-intent: the mouse rests ROW_INTENT_DWELL_MS, then
// the conversation's first read goes out; leaving, touch, or unmounting first
// sends nothing.

const originalGet = api.get;
let gets: string[] = [];
const mouse = { pointerType: "mouse" } as React.PointerEvent;
const touch = { pointerType: "touch" } as React.PointerEvent;

beforeEach(() => {
  vi.useFakeTimers();
  gets = [];
  __resetMessagePagePrefetchForTest();
  api.get = ((url: string) => {
    gets.push(url);
    return new Promise(() => {});
  }) as typeof api.get;
  useChannelStore.setState({ channels: [{ id: "c1" }], dmChannels: [], loungeChannels: [] } as never);
  useMessageStore.setState({ currentUserId: "u1", historyFetchedChannels: {}, channelMessages: {}, transientFocusRequest: null, syncHorizon: "h1" } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.get = originalGet;
  __resetMessagePagePrefetchForTest();
});

test("a mouse resting on the row sends the read after the dwell, not before", () => {
  const { result } = renderHook(() => useRowIntentPrefetch("channel", "c1"));
  result.current.onPointerEnter(mouse);
  vi.advanceTimersByTime(ROW_INTENT_DWELL_MS - 1);
  assert.deepEqual(gets, []);
  vi.advanceTimersByTime(1);
  assert.deepEqual(gets, [latestPagePath("c1")]);
});

test("leaving the row, a touch, no conversation, or unmounting before the dwell sends nothing", () => {
  const { result, unmount } = renderHook(() => useRowIntentPrefetch("channel", "c1"));
  result.current.onPointerEnter(mouse);
  result.current.onPointerLeave();
  result.current.onPointerEnter(touch);
  vi.advanceTimersByTime(ROW_INTENT_DWELL_MS * 2);
  const none = renderHook(() => useRowIntentPrefetch("channel", null));
  none.result.current.onPointerEnter(mouse);
  result.current.onPointerEnter(mouse);
  unmount();
  vi.advanceTimersByTime(ROW_INTENT_DWELL_MS * 2);
  assert.deepEqual(gets, []);
});
