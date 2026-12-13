import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import { useActivityVisitSurface } from "../src/components/thread/activityVisit";
import { writeLastOpenedActivityKey } from "../src/components/thread/activityArrivalOpen";
import { useThreadsInboxOpen } from "../src/features/thread/useThreadsInboxOpen";
import { useInboxStore } from "../src/store/inboxStore";
import type { InboxItem } from "../src/store/inboxStore";
import { useMarkedUnreadStore } from "../src/store/markedUnreadStore";
import { useServerStore } from "../src/store/serverStore";
import { openTaskConversationSlot } from "../src/store/threadStore";

// #628: a task opened in Activity's right pane came back empty after Apps and
// back to Activity. The arrival reopen skipped task conversation rows.

const SERVER_ID = "server-628";

function taskRow(unreadCount: number): InboxItem {
  return {
    kind: "thread",
    conversationKind: "task",
    taskId: "task-127",
    threadChannelId: "task-conv-127",
    parentChannelId: "channel-1",
    parentMessageId: "parent-1",
    parentChannelType: "channel",
    unreadCount,
    firstUnreadMessageId: null,
    latestActivityMessageId: "m-9",
    firstMentionMessageId: null,
  } as unknown as InboxItem;
}


// The task dialog slot's write (the task opener calls it), recorded only.
vi.mock("../src/store/threadStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/threadStore")>();
  return { ...actual, openTaskConversationSlot: vi.fn() };
});

async function arriveWith(item: InboxItem, beforeReopen: () => void = () => {}) {
  writeLastOpenedActivityKey(SERVER_ID, "thread:task-conv-127");
  const openTaskConversation = vi.mocked(openTaskConversationSlot);
  openTaskConversation.mockClear();
  const openContentSlot = vi.fn();
  const openThread = vi.fn();
  renderHook(() => {
    useActivityVisitSurface();
    return useThreadsInboxOpen({
      contentSlot: null,
      formatMessage: ((descriptor: { id: string }) => descriptor.id) as never,
      loaded: true,
      markRead: vi.fn() as never,
      nav: {} as never,
      openContentSlot: openContentSlot as never,
      openThread: openThread as never,
      visibleItems: [item],
    });
  });
  beforeReopen();
  // The reopen runs on the next task (after MainLayout's URL sync).
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  return { openTaskConversation, openContentSlot, openThread };
}

beforeEach(() => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "s628" } as never });
});

afterEach(async () => {
  cleanup();
  useMarkedUnreadStore.setState({ marked: {} });
  useInboxStore.setState({ items: [] });
  // Let the visit end (its unmount settles on the next task) so the next test arrives afresh.
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  localStorage.clear();
});

test("coming back to Activity reopens the task that was open in the right pane (#628)", async () => {
  const { openTaskConversation, openContentSlot, openThread } = await arriveWith(taskRow(0));
  assert.equal(openTaskConversation.mock.calls.length, 1);
  assert.equal((openTaskConversation.mock.calls[0]![0] as { taskId: string }).taskId, "task-127");
  assert.equal((openTaskConversation.mock.calls[0]![0] as { conversationChannelId: string }).conversationChannelId, "task-conv-127");
  assert.deepEqual(openContentSlot.mock.calls, [[{ kind: "task", id: "task-127" }]]);
  assert.equal(openThread.mock.calls.length, 0, "a task opens as a task, not a plain thread");
});

test("a task with something unread in it is not reopened on its own: opening it would read it", async () => {
  const { openTaskConversation, openContentSlot } = await arriveWith(taskRow(2));
  assert.equal(openTaskConversation.mock.calls.length, 0);
  assert.equal(openContentSlot.mock.calls.length, 0);
});

test("a task marked unread is not reopened on its own", async () => {
  useMarkedUnreadStore.setState({ marked: { "task-conv-127": true } });
  const { openTaskConversation } = await arriveWith(taskRow(0));
  assert.equal(openTaskConversation.mock.calls.length, 0);
});

test("a reply landing before the reopen runs keeps the task closed", async () => {
  const { openTaskConversation } = await arriveWith(taskRow(0), () => {
    useInboxStore.setState({ items: [taskRow(1)] });
  });
  assert.equal(openTaskConversation.mock.calls.length, 0);
});
