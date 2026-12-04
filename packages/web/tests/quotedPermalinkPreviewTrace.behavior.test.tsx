import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, test } from "vitest";
import api from "../src/api/client";
import QuotedMessagePermalinkPreview from "../src/components/message/QuotedMessagePermalinkPreview";
import { __setMessageNotFoundEmitterForTest } from "../src/utils/messageNotFoundTrace";
import { TestIntlProvider } from "./helpers/intl";

// slock.message_not_found (bug #555): every rendered Raft link reads its message's context, and a miss is
// hidden from the reader; the read is reported as the render's, on its request's trace id.

const originalGet = api.get;
afterEach(() => {
  cleanup();
  api.get = originalGet;
  __setMessageNotFoundEmitterForTest(null);
});

test("a permalink preview whose context 404s reports a silent render miss with its trace id", async () => {
  const seen: Array<{ attrs: Record<string, unknown>; traceId?: string }> = [];
  __setMessageNotFoundEmitterForTest((_name, attrs, options) => seen.push({ attrs, traceId: options.traceId }));
  const traceId = "d".repeat(32);
  api.get = (async () => {
    throw Object.assign(new Error("Not found"), {
      response: { status: 404, data: { code: "message_not_found" }, headers: { "x-trace-id": traceId } },
    });
  }) as typeof api.get;
  let unavailable = 0;

  render(
    <TestIntlProvider>
      <QuotedMessagePermalinkPreview
        permalink={{ routeKind: "channel", serverSlug: "raft", channelId: "c-1", messageId: "m-gone", threadParentMessageId: null }}
        onOpen={() => {}}
        onUnavailable={() => { unavailable += 1; }}
      />
    </TestIntlProvider>,
  );

  await waitFor(() => assert.equal(unavailable, 1));
  assert.deepEqual(seen.map(({ attrs, traceId: id }) => [attrs.surface, attrs.trigger, attrs.trigger_kind, attrs.shown, attrs.cause, id]), [
    ["permalink_preview", "render", "render", false, "http_404", traceId],
  ]);
});
