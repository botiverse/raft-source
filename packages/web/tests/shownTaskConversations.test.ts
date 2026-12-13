import assert from "node:assert/strict";
import { applyTaskDeleted } from "../src/store/taskRealtimeSync";
import { followedConversationParent } from "../src/store/loungeFollowListing";
import { dropShownTaskConversation, registerShownTaskConversation } from "../src/store/shownTaskConversations";
import type { ShownTaskConversationState } from "../src/store/shownTaskConversations";
import { isKnownSubConversationChannel } from "../src/store/subConversationGuard";
import { useThreadStore } from "../src/store/threadStore";
import type { FollowedThread, ThreadSummary } from "../src/store/threadStore";
import { isReopenedTaskUnread, keepShownThreadsRead } from "../src/store/threadUnreadLocal";
import { isConversationShownRead, liveReplyUnread, threadConversationsOnScreen } from "../src/store/visibleConversations";

// Task conversations shown by a task tab (store/shownTaskConversations.ts) count wherever the task dialog's slot
// does: on screen and read, a known sub-conversation, the task's channel for the Lounge, a deleted task.

const releases: Array<() => void> = [];

afterEach(() => {
  for (const release of releases.splice(0)) release();
  useThreadStore.setState(useThreadStore.getInitialState(), true);
});

function showTab(state: Partial<ShownTaskConversationState>, onDeleted: () => void = () => {}) {
  const current: ShownTaskConversationState = { taskId: "task-1", parentChannelId: "channel-1", threadChannelId: "conv-1", visible: true, ...state };
  const entry = { current: () => current, onDeleted };
  releases.push(registerShownTaskConversation(entry));
  return current;
}

function unreadFollowed(threadChannelId: string): FollowedThread {
  return { threadChannelId, parentMessageId: "", parentChannelId: "channel-1", conversationKind: "task", taskId: "task-1", unreadCount: 2 } as unknown as FollowedThread;
}

test("a tab on screen: its conversation is in front of the person and a live reply in it is read", () => {
  showTab({});
  assert.deepEqual(threadConversationsOnScreen(), ["conv-1"]);
  assert.equal(isConversationShownRead("conv-1"), true);
  assert.equal(liveReplyUnread("conv-1", { senderType: "agent", senderId: "a1" }), "read");
});

test("a hidden tab is known but not read", () => {
  showTab({ visible: false });
  assert.deepEqual(threadConversationsOnScreen(), []);
  assert.equal(isConversationShownRead("conv-1"), false);
  assert.equal(liveReplyUnread("conv-1", { senderType: "agent", senderId: "a1" }), "unread");
  assert.equal(isKnownSubConversationChannel("conv-1", {}), true, "still a sub-conversation it knows");
});

test("one tab on screen is enough: the conversation reads", () => {
  showTab({ visible: false });
  showTab({ visible: true });
  assert.equal(isConversationShownRead("conv-1"), true);
});

test("the dialog's slot still counts alongside the tabs", () => {
  showTab({ threadChannelId: "conv-tab" });
  useThreadStore.setState({ taskModal: { parentMessageId: null, taskId: "task-2", parentChannelId: "channel-1", threadChannelId: "conv-slot", serverSlug: null, focusedMessageId: null, focusNonce: 0, loading: false, error: null } });
  assert.deepEqual(threadConversationsOnScreen().sort(), ["conv-slot", "conv-tab"]);
});

test("a served summary of a tab's conversation stays read; a reopened tab's unread is the reopen's to clear", () => {
  showTab({});
  const summaries = { "msg-1": { threadChannelId: "conv-1", unreadCount: 3, firstUnreadMessageId: "r1" } as unknown as ThreadSummary };
  const kept = keepShownThreadsRead(summaries, useThreadStore.getState());
  assert.equal(kept["msg-1"]?.unreadCount, 0);

  useThreadStore.setState({ followedThreads: [unreadFollowed("conv-1")] });
  assert.equal(isReopenedTaskUnread(useThreadStore.getState(), "conv-1"), true);
  assert.equal(isReopenedTaskUnread(useThreadStore.getState(), "conv-other"), false);
});

test("the Lounge's listing finds the task's channel through a tab", () => {
  showTab({ parentChannelId: "channel-task" });
  assert.equal(followedConversationParent({ threadChannelId: "conv-1" }), "channel-task");
});

test("a deleted task reaches the tabs showing it, by task or by conversation", () => {
  const deleted: string[] = [];
  showTab({ taskId: "task-1", threadChannelId: "conv-1" }, () => deleted.push("by-task"));
  showTab({ taskId: "task-x", threadChannelId: "conv-2" }, () => deleted.push("by-conversation"));
  showTab({ taskId: "task-y", threadChannelId: "conv-3" }, () => deleted.push("other"));
  applyTaskDeleted({ channelId: "channel-1", taskId: "task-1" });
  assert.deepEqual(deleted, ["by-task"]);
  dropShownTaskConversation({ taskId: "task-none", conversationChannelId: "conv-2" });
  assert.deepEqual(deleted, ["by-task", "by-conversation"]);
});

test("unregistered, a tab counts nowhere", () => {
  showTab({});
  for (const release of releases.splice(0)) release();
  assert.deepEqual(threadConversationsOnScreen(), []);
  assert.equal(isKnownSubConversationChannel("conv-1", {}), false);
});
