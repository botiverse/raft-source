import { createApiTest } from "../test/integration/apiTest";
// #triage:#636: an agent prepares a card into a task conversation by naming the
// task (`raft action prepare --target "#channel:#N"`), so the card sits next to
// the explanation instead of in a channel thread. The card goes where
// `raft task reply` posts: the task's conversation (created on the first post
// for a task that has none yet), and only where the agent may post.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { messages, tasks } from "../db/schema";
import * as channelService from "../services/channelService";
import { createTasks } from "../services/taskService";
import { post, seed, type Fixture } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const REQUEST_TIMEOUT_MS = 120_000;

async function prepare(baseUrl: string, f: Fixture, target: string, action: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({ target, action }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as { messageId: string; code?: string } };
}

const question = (to: string) => ({
  type: "question:ask",
  to,
  reason: "The fix is ready; only the window is open.",
  questions: [{ id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] }],
});

async function taskIn(channelId: string, f: Fixture) {
  const created = await createTasks(channelId, "user", f.owner.id, [{ title: "ship the fix" }], { initiatingServerId: f.server.id });
  return created.tasks[0]!;
}

async function conversationOf(taskId: string): Promise<string | null> {
  const [row] = await getDb().select({ conversationChannelId: tasks.conversationChannelId }).from(tasks).where(eq(tasks.id, taskId));
  return row?.conversationChannelId ?? null;
}

async function cardChannel(messageId: string): Promise<string> {
  const [row] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, messageId));
  return row!.channelId;
}

test("a question card prepared with a task ref is posted in the task's conversation, created on that first post", async ({ app }) => {
  const f = await seed(app);
  const task = await taskIn(f.channel.id, f);
  assert.equal(await conversationOf(task.id), null, "the task has no conversation yet");

  const res = await prepare(app.baseUrl, f, `#${f.channel.name}:#${task.taskNumber}`, question(`@${f.alice.name}`));
  assert.equal(res.status, 201, res.text);

  const conversationId = await conversationOf(task.id);
  assert.ok(conversationId, "the first post created the task's conversation");
  assert.equal(await cardChannel(res.body.messageId), conversationId, "the card is in the task conversation, not the channel");

  // A second card goes into the same conversation.
  const again = await prepare(app.baseUrl, f, `#${f.channel.name}:#${task.taskNumber}`, { type: "channel:create", name: `from-task-${randomUUID().slice(0, 6)}`, visibility: "public" });
  assert.equal(again.status, 201, again.text);
  assert.equal(await cardChannel(again.body.messageId), conversationId);
});

test("a task ref in a channel the agent can't post in, or a task that doesn't exist, posts no card", async ({ app }) => {
  const f = await seed(app);
  const hiddenTask = await taskIn(f.hidden.id, f);
  const hidden = await prepare(app.baseUrl, f, `#${f.hidden.name}:#${hiddenTask.taskNumber}`, question("anyone"));
  assert.ok(hidden.status === 403 || hidden.status === 404, hidden.text);
  assert.equal(await conversationOf(hiddenTask.id), null, "no conversation is created for a task the agent can't reach");

  const missing = await prepare(app.baseUrl, f, `#${f.channel.name}:#999`, question("anyone"));
  assert.equal(missing.status, 404, missing.text);

  // Sanity: the channel itself still takes cards.
  assert.ok(await channelService.canAgentPostToChannel(f.channel.id, f.agent.id));
});

test("the answers' reply, in the task conversation, ends with the task read command for the card", async ({ app }) => {
  const f = await seed(app);
  const task = await taskIn(f.channel.id, f);
  const ref = `#${f.channel.name}:#${task.taskNumber}`;
  const res = await prepare(app.baseUrl, f, ref, question(`@${f.alice.name}`));
  assert.equal(res.status, 201, res.text);
  const answered = await post(app.baseUrl, f, "alice", `${res.body.messageId}/execute`, { expectedState: "prepared", form: { id: "answers", values: { window: { selected: ["tue"] } } } });
  assert.equal(answered.status, 200, answered.text);

  const conversationId = (await conversationOf(task.id))!;
  const [reply] = await getDb().select({ content: messages.content }).from(messages)
    .where(and(eq(messages.channelId, conversationId), eq(messages.systemSubtype, "action_card.result_reply")));
  assert.ok(reply, "the reply is in the task conversation");
  assert.equal(reply.content.split("\n").at(-1), `Read the card for the structured answers: raft task read "${ref}" --around ${res.body.messageId.slice(0, 8)}`);
});
