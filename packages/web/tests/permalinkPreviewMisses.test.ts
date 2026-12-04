import { afterEach, describe, expect, it } from "vitest";
import {
  __resetPermalinkPreviewMissesForTests,
  isPermalinkPreviewMiss,
  PERMALINK_PREVIEW_MISS_KEPT_MS,
  permalinkPreviewMissed,
  rememberPermalinkPreviewMiss,
} from "../src/components/message/permalinkPreviewMisses";

// #triage:#555: a dead message link's preview was asked again every time its
// message rendered (one silent 404 per dead link per visit). A 404 is now
// remembered for the person and link for a while; nothing else is.
const viewer = { userId: "user-a", serverId: "server-a" };
const link = { channelId: "channel-a", messageId: "message-a" };

afterEach(() => __resetPermalinkPreviewMissesForTests());

describe("permalink preview misses", () => {
  it("remembers a miss for the same person and link until it expires", () => {
    expect(permalinkPreviewMissed(viewer, link, 1_000)).toBe(false);
    rememberPermalinkPreviewMiss(viewer, link, 1_000);
    expect(permalinkPreviewMissed(viewer, link, 1_000 + PERMALINK_PREVIEW_MISS_KEPT_MS - 1)).toBe(true);
    expect(permalinkPreviewMissed(viewer, link, 1_000 + PERMALINK_PREVIEW_MISS_KEPT_MS)).toBe(false);
  });

  it("is per person, server, conversation and message", () => {
    rememberPermalinkPreviewMiss(viewer, link, 0);
    expect(permalinkPreviewMissed({ ...viewer, userId: "user-b" }, link, 1)).toBe(false);
    expect(permalinkPreviewMissed({ ...viewer, serverId: "server-b" }, link, 1)).toBe(false);
    expect(permalinkPreviewMissed(viewer, { ...link, channelId: "channel-b" }, 1)).toBe(false);
    expect(permalinkPreviewMissed(viewer, { ...link, messageId: "message-b" }, 1)).toBe(false);
  });

  it("remembers nothing without a signed-in person on a server", () => {
    rememberPermalinkPreviewMiss({ userId: null, serverId: "server-a" }, link, 0);
    expect(permalinkPreviewMissed({ userId: null, serverId: "server-a" }, link, 1)).toBe(false);
  });

  it("counts only the route's 404 message_not_found, not the history window, a bare 404 or a failed request", () => {
    expect(isPermalinkPreviewMiss({ response: { status: 404, data: { code: "message_not_found" } } })).toBe(true);
    // The plan's history window: the preview shows who sent it and when, and reads it again next time.
    expect(isPermalinkPreviewMiss({ response: { status: 404, data: { code: "history_limited" } } })).toBe(false);
    // A 404 that isn't the route's answer (a proxy, a deploy).
    expect(isPermalinkPreviewMiss({ response: { status: 404 } })).toBe(false);
    expect(isPermalinkPreviewMiss({ response: { status: 500 } })).toBe(false);
    expect(isPermalinkPreviewMiss(new Error("Network Error"))).toBe(false);
  });
});
