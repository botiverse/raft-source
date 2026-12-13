// "Waiting on you" outside the To answer filter (#raft-architecture:#65, store/toAnswerWaiting.ts):
// the counts the marks read, from the To answer list already loaded. A card counts in its own
// conversation, in the thread or task under its parent message, and in its channel with that
// channel's threads and tasks; a row that ended counts nowhere. The tag's words: one card, several.
import assert from "node:assert/strict";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import { createIntl } from "react-intl";

import { toAnswerWaitingIndex } from "../src/store/toAnswerWaiting";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";
import { ru } from "../src/i18n/messages/ru";

const item = (messageId: string, conversation: ToAnswerItem["conversation"]): ToAnswerItem => ({
  messageId,
  kind: "question",
  addressee: "you",
  conversation,
  requester: { type: "agent", id: "agent-1", name: "Lagoon" },
  text: "Ship it?",
  moreQuestions: 0,
  createdAt: "2026-12-08T09:00:00.000Z",
  expiresAt: null,
});

const CHANNEL = { id: "chan-design", type: "channel", name: "design" };
const inChannel = (id: string) => item(id, CHANNEL);
const inThread = (id: string) => item(id, { id: "thread-1", type: "thread", name: "", parent: CHANNEL, parentMessageId: "msg-root" });
// As the server sends them (toAnswerList conversationsOf): a task's conversation carries no parent message;
// a local thread that names neither (an older server's Joint thread) is found by its own id.
const inTask = (id: string) => item(id, { id: "task-conv-7", type: "task", name: "task-7", parent: { id: "chan-release", type: "channel", name: "release-plan" } });
const inJointThread = (id: string) => item(id, { id: "joint-thread-local", type: "thread", name: "thread-abc" });

test("each card counts in its conversation, under its parent message, and in its channel with the channel's threads and tasks", () => {
  const index = toAnswerWaitingIndex([inChannel("c1"), inThread("t1"), inThread("t2"), inTask("k1"), inJointThread("j1")], {});
  assert.equal(index.byConversation.get("chan-design"), 1, "the channel's own card");
  assert.equal(index.byConversation.get("thread-1"), 2);
  assert.equal(index.byConversation.get("task-conv-7"), 1);
  assert.equal(index.byParentMessage.get("msg-root"), 2, "the thread under its parent message");
  assert.equal(index.byParentMessage.size, 1, "only the thread that names its parent message");
  assert.equal(index.byConversation.get("joint-thread-local"), 1, "a Joint channel's local thread, by its own id");
  assert.equal(index.byChannel.get("chan-design"), 3, "the sidebar's channel: its own card and its thread's");
  assert.equal(index.byChannel.get("chan-release"), 1, "a task's card marks its channel");
  assert.equal(index.byParentMessage.has("chan-design"), false, "a card in the channel itself hangs off no message");
});

test("a Joint conversation counts under its local id and its canonical id; its thread under the local parent channel (#triage:#800)", () => {
  const index = toAnswerWaitingIndex([
    item("jt", { id: "task-local", type: "task", name: "task-7", parent: CHANNEL, canonicalId: "task-canonical" }),
    item("jh", { id: "thread-local", type: "thread", name: "thread-abc", parent: CHANNEL, parentMessageId: "msg-joint-root", canonicalId: "thread-canonical" }),
  ], {});
  assert.equal(index.byConversation.get("task-local"), 1, "Activity's row, by the local face");
  assert.equal(index.byConversation.get("task-canonical"), 1, "the task card, by the canonical conversation it carries");
  assert.equal(index.byParentMessage.get("msg-joint-root"), 1);
  assert.equal(index.byChannel.get("chan-design"), 2, "counted once each, in the local parent channel");
});

test("a row that ended (answered, withdrawn, closed, expired) counts nowhere, while it still lingers in the list", () => {
  const index = toAnswerWaitingIndex([inThread("t1"), inThread("t2")], { t1: { state: "executed", byName: "Ann" } });
  assert.equal(index.byConversation.get("thread-1"), 1);
  assert.equal(index.byChannel.get("chan-design"), 1);
  const none = toAnswerWaitingIndex([inThread("t1")], { t1: { state: "withdrawn" } });
  assert.equal(none.byConversation.has("thread-1"), false, "no entry at all: the mark goes");
  assert.equal(none.byChannel.has("chan-design"), false);
});

test("an empty list counts nothing", () => {
  const index = toAnswerWaitingIndex([], {});
  assert.equal(index.byConversation.size + index.byParentMessage.size + index.byChannel.size, 0);
});

test("the tag says one card without a number, several with theirs (en, zh-cn, ru)", () => {
  const say = (message: string, locale: string, count: number) => createIntl({ locale, messages: { tag: message } }).formatMessage({ id: "tag" }, { count });
  assert.equal(say(en["thread.toAnswer.waitingTag"], "en", 1), "Needs your answer");
  assert.equal(say(en["thread.toAnswer.waitingTag"], "en", 2), "2 need your answer");
  assert.equal(say(zhCn["thread.toAnswer.waitingTag"], "zh-CN", 1), "待你回答");
  assert.equal(say(zhCn["thread.toAnswer.waitingTag"], "zh-CN", 2), "2 条待你回答");
  assert.equal(say(ru["thread.toAnswer.waitingTag"] ?? "", "ru", 1), "Ждёт вашего ответа");
  assert.equal(say(ru["thread.toAnswer.waitingTag"] ?? "", "ru", 3), "Ждут вашего ответа: 3");
  assert.equal(say(ru["thread.toAnswer.waitingTag"] ?? "", "ru", 21), "Ждёт вашего ответа: 21");
});
