import assert from "node:assert/strict";
import api from "../src/api/client";
import { checkedAnchorSelection } from "../src/features/thread/taskSurface";
import type { TaskEscapeHandler } from "../src/features/thread/taskSurface";
import { createTaskTabSurface } from "../src/features/thread/taskTabSurface";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";

// A task tab's own task surface (features/thread/taskTabSurface.ts): its anchor is its task's, cached until it
// changes; a late bind for another task never lands on it; an open again names its jump by the tab's openSeq; its
// Escape handlers wait for the shell's registrar and go to it in order.

const originalPost = api.post.bind(api);

afterEach(() => {
  api.post = originalPost;
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function tabSurface(taskId: string, openSeq = 1, conversationChannelId: string | null = null) {
  return createTaskTabSurface({ taskId, parentChannelId: "channel-1", conversationChannelId, focusedMessageId: "reply-1" }, openSeq, "acme");
}

test("the anchor is the tab's task, the same object until it changes", () => {
  const surface = tabSurface("task-a");
  const first = surface.getAnchor();
  assert.equal(first.taskId, "task-a");
  assert.equal(first.parentMessageId, null);
  assert.equal(first.focusedMessageId, "reply-1");
  assert.equal(first.focusNonce, 1, "the first open is openSeq 1");
  assert.equal(surface.getAnchor(), first, "cached snapshot (useSyncExternalStore)");

  let changes = 0;
  const unsubscribe = surface.subscribe(() => { changes += 1; });
  surface.bindConversationChannel("task-a", "conv-a");
  assert.equal(changes, 1);
  assert.notEqual(surface.getAnchor(), first);
  assert.equal(surface.getAnchor().threadChannelId, "conv-a");
  surface.bindConversationChannel("task-a", "conv-a");
  assert.equal(changes, 1, "binding the same channel again is no change");
  unsubscribe();
  assert.equal(useThreadStore.getState().taskModal, null, "the dialog's slot is untouched");
});

test("a late bind for another task never lands on this one (sent in A, then B shown)", () => {
  const a = tabSurface("task-a");
  const b = tabSurface("task-b");
  // A's first send resolves after the person moved to B: its callback names A.
  b.bindConversationChannel("task-a", "conv-a");
  assert.equal(b.getAnchor().threadChannelId, null);
  a.bindConversationChannel("task-a", "conv-a");
  assert.equal(a.getAnchor().threadChannelId, "conv-a");
  assert.equal(b.getAnchor().threadChannelId, null);
});

test("a pre-v2 accept has no anchor to land on in a tab", () => {
  const surface = tabSurface("task-a");
  surface.bindThreadChannel({ parentMessageId: "msg-1", serverSlug: "acme" }, "thread-1");
  assert.equal(surface.getAnchor().threadChannelId, null);
});

test("opened again: the latest message to land on, named by openSeq; its bound conversation stays", () => {
  const surface = tabSurface("task-a", 1, "conv-a");
  surface.clearFocusedMessage();
  assert.equal(surface.getAnchor().focusedMessageId, null);
  surface.reopen({ taskId: "task-a", parentChannelId: "channel-1", conversationChannelId: "conv-other", focusedMessageId: "reply-1" }, 2);
  assert.equal(surface.getAnchor().focusedMessageId, "reply-1");
  assert.equal(surface.getAnchor().focusNonce, 2, "the same message jumps again");
  assert.equal(surface.getAnchor().threadChannelId, "conv-a");
  surface.reopen({ taskId: "task-a", parentChannelId: "channel-1", focusedMessageId: "reply-1" }, 3);
  assert.equal(surface.getAnchor().focusNonce, 3);
  surface.reopen({ taskId: "task-b", parentChannelId: "channel-1", focusedMessageId: "reply-9" }, 4);
  assert.equal(surface.getAnchor().focusNonce, 3, "another task is never this tab's");

  const unbound = tabSurface("task-c");
  unbound.reopen({ taskId: "task-c", parentChannelId: "channel-1", conversationChannelId: "conv-c" }, 2);
  assert.equal(unbound.getAnchor().threadChannelId, "conv-c", "an open that knows the conversation binds a tab without one");
});

test("the first send creates the tab's own task's conversation", async () => {
  useServerStore.setState({ current: { id: "server-1", slug: "acme" }, serverEpoch: 1 } as never);
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    return { data: { conversationChannelId: "conv-a" } };
  }) as typeof api.post;
  const surface = tabSurface("task-a");
  assert.equal(await surface.ensureConversationChannel(), "conv-a");
  assert.deepEqual(posts, ["/tasks/task-a/conversation"]);
});

test("deleted, then closed: closed wins and stays", () => {
  const surface = tabSurface("task-a");
  let changes = 0;
  surface.subscribe(() => { changes += 1; });
  assert.equal(surface.getGone(), null);
  surface.markDeleted();
  assert.equal(surface.getGone(), "deleted");
  surface.markClosed();
  assert.equal(surface.getGone(), "closed");
  surface.markDeleted();
  surface.markClosed();
  assert.equal(surface.getGone(), "closed");
  assert.equal(changes, 2);
});

test("Escape handlers wait for the shell's registrar, go to it in order, and leave with it", () => {
  const surface = tabSurface("task-a");
  const stack: TaskEscapeHandler[] = [];
  const register = (handler: TaskEscapeHandler) => {
    stack.push(handler);
    return () => {
      const at = stack.indexOf(handler);
      if (at >= 0) stack.splice(at, 1);
    };
  };
  const first = () => true;
  const second = () => false;
  const releaseFirst = surface.registerEscape(first);
  surface.registerEscape(second);
  assert.equal(stack.length, 0, "no registrar yet");
  const detach = surface.attachEscape(register);
  assert.deepEqual(stack, [first, second]);
  const third = () => true;
  const releaseThird = surface.registerEscape(third);
  assert.deepEqual(stack, [first, second, third]);
  releaseFirst();
  assert.deepEqual(stack, [second, third]);
  detach();
  assert.deepEqual(stack, []);
  releaseThird();
  surface.attachEscape(register);
  assert.deepEqual(stack, [second], "the ones still registered go to the next registrar");
  const seen: KeyboardEvent[] = [];
  surface.registerEscape((event) => {
    seen.push(event);
    return true;
  });
  const key = { key: "Escape" } as KeyboardEvent;
  // Read through a function: the deepEquals above narrow `stack` itself.
  const top = (): TaskEscapeHandler | undefined => stack[stack.length - 1];
  assert.equal(top()?.(key), true);
  assert.deepEqual(seen, [key], "a handler gets the shell's key event");
});

test("useTaskSurfaceAnchor's development check: a selector's new object for the same anchor is reported", () => {
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const anchor = tabSurface("task-a").getAnchor();
    const stable = (a: typeof anchor | null) => a?.taskId ?? null;
    assert.equal(checkedAnchorSelection(stable, anchor, stable(anchor)), "task-a");
    assert.equal(errors.length, 0);
    const fresh = (a: typeof anchor | null) => ({ taskId: a?.taskId });
    const picked = fresh(anchor);
    assert.equal(checkedAnchorSelection(fresh, anchor, picked), picked, "returns what it was given");
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
  }
});
