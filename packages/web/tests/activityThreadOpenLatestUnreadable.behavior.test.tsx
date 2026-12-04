import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import { useActivityVisitSurface } from "../src/components/thread/activityVisit";
import { writeLastOpenedActivityKey } from "../src/components/thread/activityArrivalOpen";
import { useThreadsInboxOpen } from "../src/features/thread/useThreadsInboxOpen";
import { useInboxStore } from "../src/store/inboxStore";
import type { InboxItem } from "../src/store/inboxStore";
import { useServerStore } from "../src/store/serverStore";

// #triage:#555: an Activity thread row whose newest row is one people can't
// read (an agent's "stopped following this thread" line) opened the thread
// focused on it (`latestActivityMessageId`, the server's max seq of any row).
// The context read hides it, every lookup misses (`wrong_channel`,
// row in the asked thread), and "Message not found" showed on every open
// and on desktop's reopen on arrival. A read row opens at the latest replies.

const SERVER_ID = "server-555";

function threadRow(unread: { unreadCount: number; firstUnreadMessageId: string | null }): InboxItem {
  return {
    kind: "thread",
    threadChannelId: "thread-1",
    parentChannelId: "channel-1",
    parentMessageId: "parent-1",
    parentChannelType: "channel",
    // The thread's newest row: an agent's unfollow line, hidden from people.
    latestActivityMessageId: "agent-unfollow-line",
    firstMentionMessageId: null,
    ...unread,
  } as unknown as InboxItem;
}

function render(item: InboxItem, { arrive = false } = {}) {
  if (arrive) writeLastOpenedActivityKey(SERVER_ID, "thread:thread-1");
  const openContentSlot = vi.fn();
  const openThread = vi.fn();
  const toThreadMessage = vi.fn();
  const { result } = renderHook(() => {
    useActivityVisitSurface();
    return useThreadsInboxOpen({
      contentSlot: null,
      formatMessage: ((descriptor: { id: string }) => descriptor.id) as never,
      loaded: arrive,
      markRead: vi.fn() as never,
      nav: { toThreadMessage } as never,
      openContentSlot: openContentSlot as never,
      openTaskConversation: vi.fn() as never,
      openThread: openThread as never,
      visibleItems: [item],
    });
  });
  return { result, openContentSlot, openThread, toThreadMessage };
}

const focusOf = (openThread: ReturnType<typeof vi.fn>) => (openThread.mock.calls[0]![0] as { focusedMessageId: string | null }).focusedMessageId;

beforeEach(() => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "s555" } as never });
});

afterEach(async () => {
  cleanup();
  useInboxStore.setState({ items: [] });
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  localStorage.clear();
});

test("desktop's reopen on arrival opens a read thread at its latest replies, not on its newest row", async () => {
  const { openThread, openContentSlot } = render(threadRow({ unreadCount: 0, firstUnreadMessageId: null }), { arrive: true });
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  assert.equal(openThread.mock.calls.length, 1, "the row is reopened");
  assert.equal(focusOf(openThread), null);
  assert.deepEqual(openContentSlot.mock.calls, [[{ kind: "thread", id: "thread-1" }]]);
});

test("picking a read thread row opens it at its latest replies", () => {
  const { result, openThread } = render(threadRow({ unreadCount: 0, firstUnreadMessageId: null }));
  result.current.handleOpen(threadRow({ unreadCount: 0, firstUnreadMessageId: null }));
  assert.equal(focusOf(openThread), null);
});

test("an unread row with no first unread reply known opens at the latest replies too", () => {
  const item = threadRow({ unreadCount: 2, firstUnreadMessageId: null });
  const { result, openThread } = render(item);
  result.current.handleOpen(item);
  assert.equal(focusOf(openThread), null);
});

test("an unread row still opens on its first unread reply", () => {
  const item = threadRow({ unreadCount: 2, firstUnreadMessageId: "reply-7" });
  const { result, openThread } = render(item);
  result.current.handleOpen(item);
  assert.equal(focusOf(openThread), "reply-7");
});

test("a double click on a read row goes to the channel at the thread's root, the thread unfocused", () => {
  const item = threadRow({ unreadCount: 0, firstUnreadMessageId: null });
  const { result, toThreadMessage } = render(item);
  result.current.navigateToChat(item);
  assert.deepEqual(toThreadMessage.mock.calls[0]!.slice(0, 3), ["channel-1", "parent-1", "parent-1"]);
});
