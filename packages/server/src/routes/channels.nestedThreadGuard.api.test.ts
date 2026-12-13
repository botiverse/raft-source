/**
 * Threads never nest (#wg-rbac:#105): getOrCreateThread and
 * getOrCreateThreadForChannel refuse a NEW thread under a message in a thread
 * or task conversation (NestedThreadUnsupportedError); a legacy nested thread
 * that already exists is returned as it is. Callers with a sensible target
 * redirect to the containing conversation (the Follow route), and the
 * best-effort lifecycle notices skip quietly.
 */
import { plainSystemText } from "@botiverse/raft-shared";
import assert from "node:assert/strict";

import { and, count, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { channels, tasks, threadFollows } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import {
  addHuman,
  createChannel,
  getOrCreateThread,
  getOrCreateThreadForChannel,
  NestedThreadUnsupportedError,
} from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createTasks } from "../services/taskService";
import { ensureTaskConversation, getTaskConversation } from "../services/taskConversationService";
import { announceTasksCreatedFromSourceMessages, postTaskConversationNotice } from "../services/taskConversationNotice";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { createServer, headers, installFakeIo, seedUser } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function channelCount(): Promise<number> {
  const [row] = await getDb().select({ n: count() }).from(channels);
  return Number(row?.n ?? 0);
}

async function threadsUnder(parentMessageId: string) {
  return getDb().select({ id: channels.id }).from(channels).where(and(eq(channels.parentMessageId, parentMessageId), eq(channels.type, "thread")));
}

async function seed(slug: string, opts: { taskV2?: boolean } = {}) {
  const owner = await seedUser(`${slug}-owner@slock.test`, `${slug}-owner`);
  const server = await createServer(`Nested ${slug}`, `nested-${slug}`, owner.id);
  const room = await createChannel(server.id, `${slug}-room`);
  await addHuman(room.id, owner.id);
  const root = await createMessage(room.id, "user", owner.id, "root message");
  const thread = await getOrCreateThread(root.id, owner.id, "user");
  const reply = await createMessage(thread.id, "user", owner.id, "a reply in the thread");
  let conversation: { id: string; taskId: string } | null = null;
  let inConversation: { id: string } | null = null;
  if (opts.taskV2) {
    const created = await createTasks(room.id, "user", owner.id, [{ title: "nested guard task" }], { initiatingServerId: server.id });
    const task = created.tasks[0]!;
    await ensureTaskConversation(task.id, { initiatingServerId: server.id, createdByUserId: owner.id });
    const canonical = (await getTaskConversation(task.id))!.canonicalChannelId;
    conversation = { id: canonical, taskId: task.id };
    inConversation = await createMessage(canonical, "user", owner.id, "a message in the task conversation");
  }
  return { owner, server, room, root, thread, reply, conversation, inConversation };
}

test("no new thread under a thread reply or a task-conversation message, through either core function", async ({ app }) => {
  void app;
  const f = await seed("core", { taskV2: true });
  const before = await channelCount();

  await assert.rejects(getOrCreateThread(f.reply.id, f.owner.id, "user"), NestedThreadUnsupportedError);
  await assert.rejects(getOrCreateThreadForChannel(f.thread.id, f.reply.id, f.owner.id, "user"), NestedThreadUnsupportedError);
  await assert.rejects(getOrCreateThread(f.inConversation!.id, f.owner.id, "agent"), NestedThreadUnsupportedError);
  await assert.rejects(getOrCreateThreadForChannel(f.conversation!.id, f.inConversation!.id, f.owner.id, "user"), NestedThreadUnsupportedError);

  const refusal = await getOrCreateThread(f.reply.id, f.owner.id, "user").catch((err: unknown) => err);
  assert.ok(refusal instanceof NestedThreadUnsupportedError);
  assert.equal(refusal.status, 400);
  assert.equal(refusal.refusal.code, "nested_thread_unsupported");

  assert.equal(await channelCount(), before, "no channel row written");
  assert.deepEqual(await threadsUnder(f.reply.id), []);
  assert.deepEqual(await threadsUnder(f.inConversation!.id), []);
  // A top-level message still gets its thread.
  const top = await createMessage(f.room.id, "user", f.owner.id, "another root");
  assert.equal((await getOrCreateThreadForChannel(f.room.id, top.id, f.owner.id, "user")).created, true);
});

test("a legacy nested thread that already exists is returned as it is, and nothing new is made", async ({ app }) => {
  void app;
  const f = await seed("legacy");
  const [legacy] = await getDb().insert(channels).values({
    serverId: f.server.id,
    name: `thread-${f.reply.id.slice(0, 8)}`,
    type: "thread",
    parentMessageId: f.reply.id,
  }).returning();
  const before = await channelCount();

  const viaCore = await getOrCreateThread(f.reply.id, f.owner.id, "user");
  assert.deepEqual([viaCore.id, viaCore.created], [legacy!.id, false]);
  const viaChannel = await getOrCreateThreadForChannel(f.thread.id, f.reply.id, f.owner.id, "user");
  assert.deepEqual([viaChannel.id, viaChannel.created], [legacy!.id, false]);
  assert.equal(await channelCount(), before);
});

test("POST /threads/follow on a message in a thread follows that thread; in a task conversation, that conversation; nothing is created", async ({ app }) => {
  installFakeIo(app.app);
  const f = await seed("follow", { taskV2: true });
  const token = await tokenForHuman(f.owner.email);
  const follow = (parentMessageId: string) => fetch(`${app.baseUrl}/api/channels/threads/follow`, {
    method: "POST", headers: headers(token, f.server.id), body: JSON.stringify({ parentMessageId }),
  });
  const followRow = (channelId: string) => getDb().select().from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, channelId),
    eq(threadFollows.followerType, "user"),
    eq(threadFollows.followerId, f.owner.id),
  ));
  const before = await channelCount();

  const inThread = await follow(f.reply.id);
  assert.equal(inThread.status, 200, await inThread.clone().text());
  assert.deepEqual(await inThread.json(), { ok: true, threadChannelId: f.thread.id });
  assert.equal((await followRow(f.thread.id)).length, 1, "follows the containing thread");

  const inTask = await follow(f.inConversation!.id);
  assert.equal(inTask.status, 200, await inTask.clone().text());
  assert.deepEqual(await inTask.json(), { ok: true, threadChannelId: f.conversation!.id });
  const [taskFollow] = await followRow(f.conversation!.id);
  assert.equal(taskFollow?.parentTaskId, f.conversation!.taskId, "the same follow the conversation's own bell writes");

  assert.equal(await channelCount(), before, "no nested thread row");
  assert.deepEqual(await threadsUnder(f.reply.id), []);
  assert.deepEqual(await threadsUnder(f.inConversation!.id), []);

  // A top-level message still follows (and creates) its own thread.
  const top = await createMessage(f.room.id, "user", f.owner.id, "a fresh root");
  const ordinary = await follow(top.id);
  assert.equal(ordinary.status, 200);
  const [made] = await threadsUnder(top.id);
  assert.deepEqual(await ordinary.json(), { ok: true, threadChannelId: made!.id });
});

test("the lifecycle notices skip a host or source message inside a thread without throwing or nesting", async ({ app }) => {
  installFakeIo(app.app);
  const f = await seed("notice");
  const io = app.app.get("io") as never;
  const orchestrator = app.app.get("agentOrchestrator") as AgentOrchestrator;
  // A pre-v2 task whose host message sits in a thread (never written today).
  const [task] = await getDb().insert(tasks).values({
    channelId: f.room.id,
    taskNumber: 41,
    title: "legacy host in a thread",
    status: "todo",
    createdByType: "user",
    createdById: f.owner.id,
    messageId: f.reply.id,
  }).returning();
  const actor = { type: "user" as const, id: f.owner.id };
  // The deleted-channel branch, which names the message alone. The host
  // thread is written only when no conversation can be made, i.e. the task's
  // channel is gone (a live one gets the task its own conversation).
  await getDb().update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, f.room.id));
  const posted = await postTaskConversationNotice(io, orchestrator, {
    taskId: task!.id,
    localChannel: { id: f.room.id, serverId: f.server.id, deletedAt: new Date() },
    actor,
    content: plainSystemText("✅ moved to Done"),
  });
  assert.equal(posted, null, "no line");
  await announceTasksCreatedFromSourceMessages(io, orchestrator, {
    tasks: [{ taskNumber: 41, title: "from a reply", sourceMessageId: f.reply.id }],
    localChannel: { id: f.room.id, name: f.room.name, type: "channel", deletedAt: new Date() },
    actor,
  });
  assert.deepEqual(await threadsUnder(f.reply.id), []);
});
