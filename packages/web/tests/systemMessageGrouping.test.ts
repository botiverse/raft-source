import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import {
  buildSystemMessageRenderStates,
} from "../src/components/message/systemMessageGrouping";
import { mergedMessages } from "../src/i18n/messages";
import type { Message } from "../src/store/messageStore";

let nextId = 0;

const enIntl = createIntl({
  locale: "en",
  defaultLocale: "en",
  messages: mergedMessages("en"),
});

function system(content: string): Message {
  return {
    id: `system-${nextId += 1}`,
    channelId: "channel-1",
    senderType: "user",
    senderId: "system",
    messageType: "system",
    content,
    createdAt: "2026-05-01T00:00:00.000Z",
  };
}

function chat(content: string): Message {
  return {
    id: `chat-${nextId += 1}`,
    channelId: "channel-1",
    senderType: "user",
    senderId: "user-1",
    messageType: "chat",
    content,
    createdAt: "2026-05-01T00:00:00.000Z",
  };
}

test("collapses adjacent system messages into a summary row", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('✅ Peng moved #61 "有 slock cli 之后，hermes 是不是可以支持了" to Done'),
      system('📌 Akko claimed #86 "Other task"'),
      system('🔔 @Dozy scheduled a reminder: "Check PR #1244" — fires <span data-reminder-fire-at="2026-05-01T08:51:09.444Z">2026-05-01 08:51 UTC</span>'),
    ],
    enIntl.formatMessage,
  );

  assert.equal(states[0]?.kind, "summary");
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "There are 2 task updates, 1 reminder update");
  assert.deepEqual(states[0]?.kind === "summary" ? states[0].messageIndexes : [], [0, 1, 2]);
  assert.equal(states[1]?.kind, "hide");
  assert.equal(states[2]?.kind, "hide");
});

test("does not collapse across chat messages", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('📌 Akko claimed #61 "Task title"'),
      chat("human context"),
      system('👀 Akko moved #61 "Task title" to In Review'),
    ],
    enIntl.formatMessage,
  );

  assert.deepEqual(states, [null, null, null]);
});

test("collapses non-ASCII task actors and recurring reminder notices", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('📌 哭哭 claimed #334 "agent dm 的view还是有问题"'),
      system('👀 哭哭 moved #334 "agent dm 的view还是有问题" to In Review'),
      system("Reminder (recurring): #users:a545a4d3 — Check ops-contact@example.com reply re: outbound DM test result, relay to Kai"),
    ],
    enIntl.formatMessage,
  );

  assert.equal(states[0]?.kind, "summary");
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "There are 2 task updates, 1 reminder update");
  assert.equal(states[1]?.kind, "hide");
  assert.equal(states[2]?.kind, "hide");
});

test("classifies reminder fire notices as reminder updates", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('📌 Akko claimed #61 "Task title"'),
      system('🔔 Reminder #7ddfdf1d (one-time) — #proj-uiux:141a05fd — "Check PR #1306 CI for task #103"'),
    ],
    enIntl.formatMessage,
  );

  assert.equal(states[0]?.kind, "summary");
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "There are 1 task update, 1 reminder update");
  assert.equal(states[1]?.kind, "hide");
});

test("collapses generic adjacent system messages without specialized counts", () => {
  const states = buildSystemMessageRenderStates(
    [
      system("Channel archived"),
      system("Channel unarchived"),
    ],
    enIntl.formatMessage,
  );

  assert.equal(states[0]?.kind, "summary");
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "There are 2 system messages");
  assert.equal(states[1]?.kind, "hide");
});

test("RFC 077: a delegated-send receipt never folds into a system-message group", () => {
  const receipt = (id: string) => ({
    id,
    messageType: "system" as const,
    content: 'Sent for you in #qa-x: "hi"',
    actionMetadata: { kind: "delegated-receipt", delegatedReceipt: { messageId: `sent-${id}`, channelId: "c", deletedAt: null } },
  });
  const states = buildSystemMessageRenderStates([receipt("r1"), receipt("r2")], (descriptor) => String(descriptor.id));
  assert.deepEqual(states, [null, null]);
});

const zhIntl = createIntl({
  locale: "zh-cn",
  defaultLocale: "en",
  messages: mergedMessages("zh-cn"),
});

function amend(title: string, opts: { actorId?: string; displayName?: string; taskNumber?: number; description?: boolean; titleChanged?: boolean } = {}): Message {
  const actorId = opts.actorId ?? "agent-well";
  const displayName = opts.displayName ?? "Well";
  const taskNumber = opts.taskNumber ?? 132;
  const titleChanged = opts.titleChanged ?? true;
  const description = opts.description ?? false;
  return {
    ...system(titleChanged ? `✏️ ${displayName} renamed #${taskNumber} to "${title}"` : `✏️ ${displayName} edited the description of #${taskNumber} "${title}"`),
    actionMetadata: {
      kind: "task-amend",
      taskNumber,
      actor: { type: "agent", id: actorId, name: displayName.toLowerCase(), displayName },
      changed: { title: titleChanged, description },
      title,
      foldKey: `task-amend:${taskNumber}:agent:${actorId}`,
    },
  } as Message;
}

test("a run of one actor's renames of one task folds into what happened, in the reader's language", () => {
  const run = [amend("Steps (18 Nov)"), amend("Steps: 1) go"), amend("Steps (19 Nov)")];
  const en = buildSystemMessageRenderStates(run, enIntl.formatMessage);
  assert.equal(en[0]?.kind === "summary" ? en[0].content : "", "✏️ Well renamed #132 3 times, now \"Steps (19 Nov)\"");
  const zh = buildSystemMessageRenderStates(run, zhIntl.formatMessage);
  assert.equal(zh[0]?.kind === "summary" ? zh[0].content : "", "✏️ Well 改了 3 次 #132 的标题，现在是「Steps (19 Nov)」");
});

test("a run with a description edit says edited; another actor or task in the run keeps the generic summary", () => {
  const edited = buildSystemMessageRenderStates([amend("A"), amend("A", { titleChanged: false, description: true })], enIntl.formatMessage);
  assert.equal(edited[0]?.kind === "summary" ? edited[0].content : "", "✏️ Well edited #132 2 times, now \"A\"");

  const mixed = buildSystemMessageRenderStates([amend("A"), amend("B", { actorId: "agent-cody", displayName: "Cody" })], enIntl.formatMessage);
  assert.equal(mixed[0]?.kind === "summary" ? mixed[0].content : "", "There are 2 task updates");
});

test("lines written before the structure fold by their English text", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('✏️ Well changed the title of #132 "Steps (18 Nov)"'),
      system('✏️ Well changed the title of #132 "Steps: 1) go"'),
    ],
    enIntl.formatMessage,
  );
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "✏️ Well renamed #132 2 times, now \"Steps: 1) go\"");
});

test("lines with today's wording but no structure (a task whose channel is gone) fold by their text", () => {
  const states = buildSystemMessageRenderStates(
    [
      system('✏️ Well renamed #132 to "Steps (18 Nov)"'),
      system('✏️ Well renamed #132 to "Steps: 1) go" and edited its description'),
    ],
    enIntl.formatMessage,
  );
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "✏️ Well edited #132 2 times, now \"Steps: 1) go\"");
});

test("a status line with its structure is a task update whatever its text says", () => {
  const structured = {
    ...system("anything"),
    actionMetadata: { kind: "task-status", version: 1, taskNumber: 7, actor: { kind: "user", id: "9b1d2c3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e", fallback: "Bob" }, status: "done", title: "Ship it" },
  };
  const states = buildSystemMessageRenderStates([structured, system("Bob moved #8 to Backlog")], enIntl.formatMessage);
  assert.equal(states[0]?.kind === "summary" ? states[0].content : "", "There are 2 task updates");
});
