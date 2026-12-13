import assert from "node:assert/strict";
import { gatherSelectedMessagesWithMeta } from "../src/components/message/useSelectionShareHandlers";
import { isThreadSelectScopedHere } from "../src/features/thread/useThreadSelectionActions";
import type { Message } from "../src/store/messageStore";
import { useSelectionStore } from "../src/store/selectionStore";

// A task v2 conversation (ThreadPanel with no root message) owns the
// channel-mode select on its own channel; its share actions find the rows in
// the panel's own messages (#triage:#766). The hook-level cases live in
// threadPanelMenuEscape.behavior.test.tsx.

const TASK_CHANNEL = "task-conv-1";

function row(id: string, seq: number): Message {
  return {
    id, seq, channelId: TASK_CHANNEL, senderType: "user", senderId: "u-1", senderName: "Juno",
    messageType: "chat", content: `message ${seq}`, createdAt: "2026-11-01T00:00:00.000Z",
  } as Message;
}

afterEach(() => {
  useSelectionStore.getState().exit();
});

test("a thread keeps its scope; a task conversation owns a channel-mode select on its channel", () => {
  const base = { active: true, threadRootId: null, channelId: "th-1" };
  assert.equal(isThreadSelectScopedHere(base, "root-1", "th-1"), false);
  assert.equal(isThreadSelectScopedHere({ ...base, threadRootId: "root-1" }, "root-1", "th-1"), true);
  assert.equal(isThreadSelectScopedHere({ ...base, threadRootId: "root-2" }, "root-1", "th-1"), false);
  assert.equal(isThreadSelectScopedHere({ ...base, active: false }, null, "th-1"), false);
  assert.equal(isThreadSelectScopedHere(base, null, "th-1"), true);
  assert.equal(isThreadSelectScopedHere(base, null, "other"), false);
  assert.equal(isThreadSelectScopedHere({ ...base, threadRootId: "root-1" }, null, "th-1"), false);
  // A task conversation whose channel is not created yet owns no select.
  assert.equal(isThreadSelectScopedHere({ ...base, channelId: null }, null, null), false);
});

test("the share actions resolve the selected task conversation messages from the panel's rows", () => {
  const messages = [row("m1", 1), row("m2", 2), row("m3", 3)];
  useSelectionStore.getState().enter(TASK_CHANNEL, ["m1"]);
  useSelectionStore.getState().toggle("m3");
  const { messages: selected, unresolvedCount } = gatherSelectedMessagesWithMeta({ threadReplyMessages: messages });
  assert.equal(unresolvedCount, 0);
  assert.deepEqual(selected.map((m) => m.id), ["m1", "m3"]);
});
