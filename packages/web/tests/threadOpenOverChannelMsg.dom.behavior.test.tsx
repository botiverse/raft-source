import assert from "node:assert/strict";
import "./helpers/domSetup";
import { afterEach, test } from "vitest";
import { syncRightPanelStoresFromSearch, syncRightPanelUrlFromStores } from "../src/components/layout/rightPanelUrlSync";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { useThreadStore } from "../src/store/threadStore";

// #triage:#555: the channel's own `msg` (a message the channel window is on)
// stays in the URL when a thread opens beside it, so closing the thread brings
// it back. The URL's sync must not read it as the thread's focused reply: the
// thread would ask for a message it doesn't hold (context `wrong_channel`) and
// say "Message not found" as the person opens a thread.

const initialThreadState = useThreadStore.getInitialState();
const initialMessageState = useMessageStore.getInitialState();

afterEach(() => {
  useThreadStore.setState(initialThreadState, true);
  useMessageStore.setState(initialMessageState, true);
  window.history.replaceState(null, "", "/");
});

const channelRow = (id: string) => ({ id, channelId: "channel-1", content: id, createdAt: "2026-11-01T00:00:00.000Z" }) as Message;

/** The channel window shows `rows`; thread parent-a was just opened (by the store) over it. */
function threadOpenedOver(rows: string[], search: string): void {
  useMessageStore.setState({ channelMessages: { "channel-1": rows.map(channelRow) } });
  useThreadStore.setState({ openParentChannelId: "channel-1", openParentMessageId: "parent-a", openThreadChannelId: "thread-a", openIntent: "thread", focusedMessageId: null });
  window.history.replaceState(null, "", `/s/acme/channel/channel-1${search}`);
}

test("a thread opened over the channel's msg doesn't take that message as its focus", () => {
  threadOpenedOver(["m", "parent-a"], "?msg=m&thread=channel-1%3Aparent-a");

  syncRightPanelStoresFromSearch(window.location.search);

  assert.equal(useThreadStore.getState().focusedMessageId, null);
  assert.equal(useThreadStore.getState().openParentMessageId, "parent-a", "the thread stays open");
});

test("a URL naming a thread not open yet opens it with no focus when msg is a message of the channel's window", () => {
  useMessageStore.setState({ channelMessages: { "channel-1": [channelRow("m")] } });
  const opened: Array<string | null> = [];
  useThreadStore.setState({ openThread: async (request) => { opened.push(request.focusedMessageId ?? null); } });
  window.history.replaceState(null, "", "/s/acme/channel/channel-1?msg=m&thread=channel-1%3Aparent-a");

  syncRightPanelStoresFromSearch(window.location.search);

  assert.deepEqual(opened, [null]);
});

test("the whole round trip: opening a thread over ?msg=m writes m back beside it, and the URL's sync leaves the thread unfocused", () => {
  useMessageStore.setState({ channelMessages: { "channel-1": [channelRow("m"), channelRow("parent-a")] } });
  window.history.replaceState(null, "", "/s/acme/channel/channel-1?msg=m");
  // The person opens parent-a's thread: the store opens it, then writes the URL.
  useThreadStore.setState({ openParentChannelId: "channel-1", openParentMessageId: "parent-a", openThreadChannelId: "thread-a", openIntent: "thread", focusedMessageId: null });
  syncRightPanelUrlFromStores({
    fallback: { pathname: "", search: "" },
    navigate: (to) => window.history.replaceState(null, "", `${to.pathname}${to.search}`),
  });
  // The channel keeps m for when the thread closes.
  assert.equal(new URLSearchParams(window.location.search).get("msg"), "m");
  assert.equal(new URLSearchParams(window.location.search).get("thread"), "channel-1:parent-a");

  // MainLayout's URL → store sync on that new address.
  syncRightPanelStoresFromSearch(window.location.search);

  assert.equal(useThreadStore.getState().focusedMessageId, null);
});

test("a reply's msg beside its thread still focuses it", () => {
  threadOpenedOver(["m", "parent-a"], "?msg=reply-a&thread=channel-1%3Aparent-a");

  syncRightPanelStoresFromSearch(window.location.search);

  assert.equal(useThreadStore.getState().focusedMessageId, "reply-a");
});

// #triage:#713: before the channel's window is loaded (a restore, a channel opened elsewhere) the URL can't tell
// the channel's msg from a reply, so the thread gets it as its focus; the thread tells them apart when its read
// misses (useThreadTimeline asks the parent channel) and stays quiet for the channel's own message.
test("a URL applied before the channel's window is loaded still hands msg to the thread as its focus", () => {
  const opened: Array<string | null> = [];
  useThreadStore.setState({ openThread: async (request) => { opened.push(request.focusedMessageId ?? null); } });
  window.history.replaceState(null, "", "/s/acme/channel/channel-1?msg=m&thread=channel-1%3Aparent-a");

  syncRightPanelStoresFromSearch(window.location.search);

  assert.deepEqual(opened, ["m"]);
});
