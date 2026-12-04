// #proj-o11y:#53: Done on an unread Activity row hid it, then it flashed back.
// The row's Done waits out its Undo toast (activitySwipeActions). An unread
// row is often patched in place (latestActivitySeq moves, doneFrontierSeq is
// left behind) and re-read a moment later; the re-read brings the frontier up
// to what the row already showed. That used to call the Done off as if it were
// newer activity: the row came back and nothing was written. Only a later
// latestActivitySeq calls it off now, and a frontier that caught up is what the
// Done is written through.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { toast } from "@botiverse/raft-ui";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { TestIntlProvider } from "./helpers/intl";
import { useActivitySwipeActions } from "../src/components/thread/activitySwipeActions";
import { getInboxItemKey, useInboxStore } from "../src/store/inboxStore";
import type { InboxItem, MarkDoneOptions } from "../src/store/inboxStore";
import { useServerStore } from "../src/store/serverStore";
import { __setActivityDoneEmitterForTest } from "../src/utils/activityDoneTrace";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function unreadRow(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel",
    channelId: "channel-53",
    channelName: "general",
    channelType: "channel",
    // Patched in place by a live message at 101; the frontiers still say 100.
    lastMessageId: "message-101",
    latestActivitySeq: "101",
    doneFrontierSeq: "100",
    readStateLatestActivitySeq: "100",
    firstUnreadMessageId: "message-101",
    firstMentionMessageId: null,
    lastMessageAt: "2026-11-26T00:00:00.000Z",
    lastMessagePreview: "new",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "peer",
    unreadCount: 1,
    hasMention: false,
    ...overrides,
  };
}

type Emitted = { name: string; attrs: Record<string, unknown> };
let emitted: Emitted[] = [];
let written: Array<{ item: InboxItem; options: MarkDoneOptions }> = [];

function wrapper({ children }: { children: ReactNode }) {
  return (
    <TestIntlProvider>
      <LocalizedToastProvider>{children}</LocalizedToastProvider>
    </TestIntlProvider>
  );
}

function mount() {
  return renderHook(() => useActivitySwipeActions((item, options) => {
    written.push({ item, options });
  }), { wrapper });
}

function listRow(row: InboxItem) {
  act(() => useInboxStore.setState({ items: [row] }));
}

beforeEach(() => {
  emitted = [];
  written = [];
  __setActivityDoneEmitterForTest((name, attrs) => emitted.push({ name, attrs }));
  useServerStore.setState({ current: { id: "server-1" } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({ items: [] });
});

afterEach(() => {
  act(() => toast.dismiss());
  cleanup();
  __setActivityDoneEmitterForTest(null);
  useInboxStore.setState({ items: [] });
});

test("a Done frontier that catches up during the Undo wait does not call the Done off; it is written through that frontier", () => {
  const clicked = unreadRow();
  listRow(clicked);
  const hook = mount();
  act(() => hook.result.current.done(clicked));
  assert.ok(hook.result.current.hiddenKeys.has(getInboxItemKey(clicked)), "the row leaves the list at once");

  // The background re-read: same activity, frontiers caught up with it.
  listRow(unreadRow({ doneFrontierSeq: "101", readStateLatestActivitySeq: "101" }));
  assert.ok(hook.result.current.hiddenKeys.has(getInboxItemKey(clicked)), "the row stays out: no newer activity");
  assert.equal(written.length, 0, "still waiting out its Undo");
  assert.equal(emitted.filter((event) => event.name === "slock.activity.item_reappeared").length, 0);

  // The list goes (another page): the waiting Done is written now.
  hook.unmount();
  assert.equal(written.length, 1, "the Done is written, not called off");
  const done = written[0]!.item as ChannelItem;
  assert.equal(done.doneFrontierSeq, "101", "through the frontier that caught up, which covers what the row showed");
  assert.equal((written[0]!.options.accepted as ChannelItem).doneFrontierSeq, "100", "the row as it was pressed goes along");

  const committed = emitted.filter((event) => event.name === "slock.activity.done_committed");
  assert.equal(committed.length, 1);
  assert.equal(committed[0]!.attrs.trigger, "page_hidden");
  assert.equal(committed[0]!.attrs.row_kind, "channel");
  assert.equal(committed[0]!.attrs.was_unread_at_click, true);
  assert.equal(committed[0]!.attrs.frontier_caught_up, true);
  assert.equal(typeof committed[0]!.attrs.wait_ms, "number");
});

test("newer activity during the Undo wait calls the Done off: the row comes back and nothing is written", () => {
  const clicked = unreadRow();
  listRow(clicked);
  const hook = mount();
  act(() => hook.result.current.done(clicked));

  listRow(unreadRow({
    lastMessageId: "message-102",
    latestActivitySeq: "102",
    doneFrontierSeq: "102",
    readStateLatestActivitySeq: "102",
    unreadCount: 2,
  }));
  assert.equal(hook.result.current.hiddenKeys.has(getInboxItemKey(clicked)), false, "the row comes back with its news");

  hook.unmount();
  assert.equal(written.length, 0, "a called-off Done is never written");
  const reappeared = emitted.filter((event) => event.name === "slock.activity.item_reappeared");
  assert.equal(reappeared.length, 1);
  assert.equal(reappeared[0]!.attrs.cause, "calloff_newer_activity");
  assert.equal(reappeared[0]!.attrs.seq_changed, "both");
  assert.equal(reappeared[0]!.attrs.was_unread_at_click, true);
  assert.equal(emitted.filter((event) => event.name === "slock.activity.done_committed").length, 0);
});

test("a frontier past what the row showed calls the Done off: it would cover activity not shown yet", () => {
  const clicked = unreadRow();
  listRow(clicked);
  const hook = mount();
  act(() => hook.result.current.done(clicked));

  // The list reads the frontier apart from the display seq: 102 committed between them.
  listRow(unreadRow({ doneFrontierSeq: "102", readStateLatestActivitySeq: "102" }));
  assert.equal(hook.result.current.hiddenKeys.has(getInboxItemKey(clicked)), false);
  hook.unmount();
  assert.equal(written.length, 0);
  const reappeared = emitted.filter((event) => event.name === "slock.activity.item_reappeared");
  assert.deepEqual(reappeared.map((event) => [event.attrs.cause, event.attrs.seq_changed]), [["calloff_frontier_moved", "frontier"]]);
});

test("on a joint row any frontier move calls the Done off: its display seq is in another domain", () => {
  const clicked = unreadRow({ channelType: "joint" });
  listRow(clicked);
  const hook = mount();
  act(() => hook.result.current.done(clicked));

  listRow(unreadRow({ channelType: "joint", doneFrontierSeq: "101", readStateLatestActivitySeq: "101" }));
  assert.equal(hook.result.current.hiddenKeys.has(getInboxItemKey(clicked)), false);
  hook.unmount();
  assert.equal(written.length, 0);
  assert.equal(emitted.find((event) => event.name === "slock.activity.item_reappeared")?.attrs.cause, "calloff_frontier_moved");
});

test("another row's Done pushes the waiting one out: it is written, traced as next_row", () => {
  const first = unreadRow();
  const second = unreadRow({ channelId: "channel-54", unreadCount: 0 });
  act(() => useInboxStore.setState({ items: [first, second] }));
  const hook = mount();
  act(() => hook.result.current.done(first));
  act(() => hook.result.current.done(second));
  assert.equal(written.length, 1);
  assert.equal(getInboxItemKey(written[0]!.item), getInboxItemKey(first));
  const committed = emitted.filter((event) => event.name === "slock.activity.done_committed");
  assert.equal(committed[0]!.attrs.trigger, "next_row");
  assert.equal(committed[0]!.attrs.frontier_caught_up, false);
});
