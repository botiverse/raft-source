import assert from "node:assert/strict";
import api from "../src/api/client";
import { taskModalSurface } from "../src/features/thread/taskSurface";
import type { TaskSurfaceAnchor } from "../src/features/thread/taskSurface";
import { useServerStore } from "../src/store/serverStore";
import { ensureTaskAnchorThreadChannel } from "../src/store/taskAnchorThreadChannel";
import { openTaskConversationSlot, useThreadStore } from "../src/store/threadStore";

// The task surface (features/thread/taskSurface.ts): with no provider, a task
// conversation reads and writes the task dialog's slot exactly as before; the
// first send's ensure answers for whichever anchor it is given, so a surface
// holding its own task (a tab) creates and guards its own conversation.

const originalPost = api.post.bind(api);

afterEach(() => {
  api.post = originalPost;
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function seedServer() {
  useServerStore.setState({ current: { id: "server-1", slug: "acme" }, serverEpoch: 1 } as never);
}

function taskAnchor(taskId: string): TaskSurfaceAnchor {
  return {
    parentMessageId: null,
    taskId,
    parentChannelId: "channel-1",
    threadChannelId: null,
    serverSlug: "acme",
    focusedMessageId: null,
    focusNonce: 0,
    loading: false,
    error: null,
  };
}

test("the default surface is the task dialog's slot", () => {
  seedServer();
  let changes = 0;
  const unsubscribe = taskModalSurface.subscribe(() => { changes += 1; });
  openTaskConversationSlot({ taskId: "task-1", parentChannelId: "channel-1", focusedMessageId: "reply-1" });
  assert.equal(taskModalSurface.getAnchor(), useThreadStore.getState().taskModal);
  assert.ok(changes > 0);

  taskModalSurface.bindConversationChannel("task-1", "conv-1");
  assert.equal(useThreadStore.getState().taskModal?.threadChannelId, "conv-1");
  taskModalSurface.clearFocusedMessage();
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, null);
  taskModalSurface.close();
  assert.equal(useThreadStore.getState().taskModal, null);
  unsubscribe();
});

test("a pre-v2 task's thread binds only while the slot is still that message's, on that server", () => {
  useThreadStore.setState({ taskModal: { ...taskAnchor("task-1"), taskId: null, parentMessageId: "msg-1" } });
  taskModalSurface.bindThreadChannel({ parentMessageId: "msg-other", serverSlug: "acme" }, "thread-x");
  taskModalSurface.bindThreadChannel({ parentMessageId: "msg-1", serverSlug: "other" }, "thread-x");
  assert.equal(useThreadStore.getState().taskModal?.threadChannelId, null);
  taskModalSurface.bindThreadChannel({ parentMessageId: "msg-1", serverSlug: "acme" }, "thread-1");
  assert.equal(useThreadStore.getState().taskModal?.threadChannelId, "thread-1");
});

test("the first send creates the conversation of the surface's own task, not the slot's", async () => {
  seedServer();
  openTaskConversationSlot({ taskId: "task-slot", parentChannelId: "channel-1" });
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    return { data: { conversationChannelId: "conv-tab" } };
  }) as typeof api.post;
  const anchor = taskAnchor("task-tab");
  const channelId = await ensureTaskAnchorThreadChannel(() => anchor, () => useThreadStore.getState());
  assert.equal(channelId, "conv-tab");
  assert.deepEqual(posts, ["/tasks/task-tab/conversation"]);
  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-slot");
});

test("the first send is refused when the surface's own anchor moved on, whatever the slot holds", async () => {
  seedServer();
  let anchor = taskAnchor("task-tab");
  api.post = (async () => {
    anchor = taskAnchor("task-next");
    return { data: { conversationChannelId: "conv-tab" } };
  }) as typeof api.post;
  await assert.rejects(() => ensureTaskAnchorThreadChannel(() => anchor, () => useThreadStore.getState()));
});
