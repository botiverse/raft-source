import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, renderHook } from "@testing-library/react";

import { useMentionStartedLatch } from "../src/features/composer/useMentionStartedLatch";

// Hands f157b679: typing an "@" starts the channel members fetch early. Only an
// edit within a channel latches it; the previous channel's draft, still in the
// text right after a switch, must not.

afterEach(cleanup);

test("an edit that adds @ latches the channel, and clearing the text keeps it", () => {
  const { result, rerender } = renderHook(({ channelId, text }) => useMentionStartedLatch(channelId, text), {
    initialProps: { channelId: "a", text: "" },
  });
  assert.equal(result.current, false);
  rerender({ channelId: "a", text: "hi @bo" });
  assert.equal(result.current, true);
  rerender({ channelId: "a", text: "" });
  assert.equal(result.current, true, "a send clears the text; the fetch stays on");
});

test("the previous channel's draft does not latch the channel switched to", () => {
  const { result, rerender } = renderHook(({ channelId, text }) => useMentionStartedLatch(channelId, text), {
    initialProps: { channelId: "a", text: "ping @bob" },
  });
  assert.equal(result.current, false, "a draft seeded at mount waits for an edit");
  rerender({ channelId: "b", text: "ping @bob" });
  assert.equal(result.current, false, "b's first renders still carry a's draft");
  rerender({ channelId: "b", text: "" });
  assert.equal(result.current, false, "b's own (empty) draft restored");
  rerender({ channelId: "b", text: "@" });
  assert.equal(result.current, true);
  rerender({ channelId: "a", text: "" });
  assert.equal(result.current, false, "the latch is per channel");
});
