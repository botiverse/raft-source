import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useRef } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, test } from "vitest";
import { dropRetiredThreadFocusFromUrl, subscribeRightPanelThreadFocusRetired } from "../src/components/layout/rightPanelUrlSync";
import type { MessageTimelineHandle } from "../src/components/message/MessageTimeline";
import { useThreadFocus } from "../src/features/thread/useThreadFocus";
import type { Message } from "../src/store/messageStore";
import { useThreadStore } from "../src/store/threadStore";

// #triage:#555: a thread opened on a reply (?msg=R&thread=…) retires its focus
// once the reply is located; the reply's msg goes with it, so closing the
// thread or refreshing later never asks for R in the channel.

afterEach(() => {
  cleanup();
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  window.history.replaceState(null, "", "/");
});

const reply = { id: "reply-a", channelId: "thread-a", content: "r", createdAt: "2026-11-01T00:00:00.000Z" } as Message;

/** The side thread's focus as ThreadPanel runs it: located, then retired through the store's clearFocusedMessage. */
function FocusedThread() {
  const focusedMessageId = useThreadStore((s) => s.focusedMessageId);
  const focusNonce = useThreadStore((s) => s.focusNonce);
  const clearFocusedMessage = useThreadStore((s) => s.clearFocusedMessage);
  const timelineRef = useRef<MessageTimelineHandle | null>({ scrollToMessage: () => {} } as unknown as MessageTimelineHandle);
  useThreadFocus({ focusedMessageId, resolvedFocus: null, messages: [reply], focusNonce, timelineRef, consumeFocusedMessage: clearFocusedMessage });
  return null;
}

test("the reply's msg leaves the URL when the thread's located focus retires", async () => {
  window.history.replaceState(null, "", "/s/acme/channel/channel-1?msg=reply-a&thread=channel-1:parent-a");
  useThreadStore.setState({ openParentChannelId: "channel-1", openParentMessageId: "parent-a", openThreadChannelId: "thread-a", openIntent: "thread", focusedMessageId: "reply-a" });
  const writes: Array<{ search: string; replace: boolean }> = [];
  const unsubscribe = subscribeRightPanelThreadFocusRetired((messageId) => {
    dropRetiredThreadFocusFromUrl({
      messageId,
      fallback: { pathname: "", search: "" },
      navigate: (to, options) => {
        writes.push({ search: to.search, replace: options.replace });
        window.history.replaceState(null, "", `${to.pathname}${to.search}`);
      },
    });
  });
  try {
    render(<FocusedThread />);
    await waitFor(() => assert.equal(useThreadStore.getState().focusedMessageId, null), { timeout: 6000 });
  } finally {
    unsubscribe();
  }

  assert.deepEqual(writes, [{ search: "?thread=channel-1%3Aparent-a", replace: true }]);
  assert.equal(useThreadStore.getState().openParentMessageId, "parent-a", "the thread stays open");
}, 10_000);
