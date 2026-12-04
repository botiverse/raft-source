/**
 * #proj-raft-ui:#319 (Kirby 71732dab, after raft-design #1440 / step 2c): one
 * quiet-line rule for every person's Activity row. A line quiet for people
 * (`messages.quiet_for_people`, written where task_lines_quiet_for_people_v0
 * is on: "task created" / "converted to a task" in the source message's
 * thread) leaves a person's THREAD and CHANNEL rows where they are, as it
 * already left task rows (taskRowQuietForPeople.api.test.ts): it does not move
 * the row (time, position), does not become its preview and does not bring
 * back a Done row, unless it personally mentions them. An ordinary line still
 * does all of it; agents' rows still move; flag off, nothing changes.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { featureFlagRules, messageMentions, messages, serverMembers, servers, threadFollows, userChannelInboxStates, users } from "../db/schema";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import { clearFlagReadCache } from "../services/featureFlagReadCache";
import { broadcastSystemMessage, createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

let baseUrl = "";

function installNoopOrchestrator(app: { set: (key: string, value: unknown) => void }) {
  const deliverMessage = async () => ({ status: "queued" as const });
  app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<unknown>) => batch.map(() => deliverMessage()),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
}

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 6)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  return user!;
}

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

async function fixture(slug: string, opts: { flag: boolean }) {
  const db = getDb();
  const owner = await seedUser(`${slug}-owner`);
  const member = await seedUser(`${slug}-member`);
  const server = await createServer(`Quiet rows ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const channel = await createChannel(server.id, `${slug}-room`);
  for (const user of [owner, member]) await addHuman(channel.id, user.id);
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  if (opts.flag) {
    await db.insert(featureFlagRules).values({ flagKey: TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id] });
  }
  clearFlagReadCache();
  return {
    owner, member, agent, server, channel,
    tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email) },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function post(f: Fixture, token: string, channelId: string, content: string) {
  const res = await fetch(`${baseUrl}/api/messages`, { method: "POST", headers: headers(token, f.server.id), body: JSON.stringify({ channelId, content }) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { id?: string; message?: { id: string } };
  return (body.id ?? body.message!.id);
}

/** A thread under the owner's message with a reply from the member: the owner follows it as its author. */
async function discussedThread(f: Fixture) {
  const parent = await createMessage(f.channel.id, "user", f.owner.id, "can someone pick this up?");
  const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
  const replyId = await post(f, f.tokens.member, thread.id, "I can look at it");
  return { threadId: thread.id, replyId };
}

/**
 * A "task created" line, as the task routes post it in the source message's
 * thread (or a channel), through the broadcast path: written quiet for people
 * where the flag is on. `mention`: it personally mentions that person.
 */
async function createdSummary(app: any, f: Fixture, channelId: string, mention?: { id: string; name: string }) {
  return broadcastSystemMessage(app.app.get("io"), app.app.get("agentOrchestrator"), channelId, mention ? `task created for @${mention.name}` : "task created from this message", {
    inboxFactPolicy: { mode: "record", producer: "task.created_summary", reason: "#319 regression", causalActor: { type: "agent", id: f.agent.id } },
    ...(mention ? { personalAttentionTargets: [{ type: "user" as const, id: mention.id, name: mention.name }] } : {}),
  } as any);
}

async function inboxItems(f: Fixture, token: string, filter: "all" | "unread" = "all") {
  const res = await fetch(`${baseUrl}/api/channels/inbox?filter=${filter}&limit=50`, { headers: headers(token, f.server.id) });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json() as { items: any[] }).items;
}

async function threadRow(f: Fixture, token: string, threadId: string, filter: "all" | "unread" = "all") {
  return (await inboxItems(f, token, filter)).find((item) => item.kind === "thread" && item.threadChannelId === threadId) ?? null;
}

async function channelRow(f: Fixture, token: string, filter: "all" | "unread" = "all") {
  return (await inboxItems(f, token, filter)).find((item) => item.kind !== "thread" && item.kind !== "task" && item.channelId === f.channel.id) ?? null;
}

/** The row fields a quiet line must leave alone, and their order in the list. */
async function placed(f: Fixture, token: string, row: any) {
  const items = await inboxItems(f, token);
  return {
    latestActivityMessageId: row.latestActivityMessageId,
    latestActivitySeq: row.latestActivitySeq,
    latestActivityPreview: row.latestActivityPreview,
    lastActivityAt: row.lastActivityAt,
    lastMessageId: row.lastMessageId ?? null,
    unreadCount: row.unreadCount,
    hasMention: row.hasMention,
    index: items.findIndex((item) => item.kind === row.kind && (item.threadChannelId ?? item.channelId) === (row.threadChannelId ?? row.channelId)),
  };
}

test("flag on: a quiet line in a thread leaves the person's thread row (time, preview, order); one that mentions them moves it", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("thread", { flag: true });
  const { threadId, replyId } = await discussedThread(f);
  // A later conversation, so the thread row is not already on top.
  await post(f, f.tokens.member, f.channel.id, "unrelated news");
  const before = await threadRow(f, f.tokens.owner, threadId);
  assert.ok(before, "the owner has the thread's row");
  assert.equal(before.latestActivityMessageId, replyId);
  const placedBefore = await placed(f, f.tokens.owner, before);
  const unreadBefore = await threadRow(f, f.tokens.owner, threadId, "unread");

  const line = await createdSummary(app, f, threadId);
  assert.equal(line.quietForPeople, true, "written quiet for people");

  const after = await threadRow(f, f.tokens.owner, threadId);
  assert.ok(after, "the row stays");
  assert.deepEqual(await placed(f, f.tokens.owner, after), placedBefore, "the quiet line does not move the thread row or become its preview");
  const unreadAfter = await threadRow(f, f.tokens.owner, threadId, "unread");
  const unreadShape = (row: any) => row && { id: row.latestActivityMessageId, unread: row.unreadCount };
  assert.deepEqual(unreadShape(unreadAfter), unreadShape(unreadBefore), "nor in the Unread read");

  const mentioning = await createdSummary(app, f, threadId, f.owner);
  assert.equal(mentioning.quietForPeople, true);
  const moved = await threadRow(f, f.tokens.owner, threadId);
  assert.equal(moved.latestActivityMessageId, mentioning.id, "a quiet line that mentions the reader moves the row");
  assert.equal(moved.latestActivityPreview, mentioning.content, "and is its preview");
  assert.equal((await placed(f, f.tokens.owner, moved)).index, 0, "to the top");

  const reply = await post(f, f.tokens.member, threadId, "done, see above");
  assert.equal((await threadRow(f, f.tokens.owner, threadId)).latestActivityMessageId, reply, "an ordinary reply still moves it");
});

test("flag on: a thread whose only reply is a quiet line reads as one with no reply (the parent message), not at the line", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("thread-only", { flag: true });
  const parent = await createMessage(f.channel.id, "user", f.owner.id, "make this a task");
  const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
  await post(f, f.tokens.owner, thread.id, "following along");
  await post(f, f.tokens.member, f.channel.id, "later news");
  const before = await threadRow(f, f.tokens.owner, thread.id);
  assert.ok(before);
  const placedBefore = await placed(f, f.tokens.owner, before);
  await createdSummary(app, f, thread.id);
  assert.deepEqual(await placed(f, f.tokens.owner, await threadRow(f, f.tokens.owner, thread.id)), placedBefore);
});

test("flag on: a quiet line does not bring back a Done thread row; a quiet line that mentions the person does", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("thread-done", { flag: true });
  const { threadId } = await discussedThread(f);
  const done = await fetch(`${baseUrl}/api/channels/threads/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ threadChannelId: threadId }),
  });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(await threadRow(f, f.tokens.owner, threadId), null, "Done hides the row");

  await createdSummary(app, f, threadId);
  assert.equal(await threadRow(f, f.tokens.owner, threadId), null, "the quiet line does not bring it back");
  const [follow] = await getDb().select({ doneAt: threadFollows.doneAt }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, threadId), eq(threadFollows.followerType, "user"), eq(threadFollows.followerId, f.owner.id),
  ));
  assert.ok(follow?.doneAt, "the owner's follow stays Done");

  const mentioning = await createdSummary(app, f, threadId, f.owner);
  const back = await threadRow(f, f.tokens.owner, threadId);
  assert.ok(back, "a quiet line that mentions the owner brings the row back");
  assert.equal(back.latestActivityMessageId, mentioning.id);
});

test("flag on: a quiet line in a channel leaves the person's channel row and its Done; agents' rows move to it", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("channel", { flag: true });
  const chat = await post(f, f.tokens.member, f.channel.id, "standup in five");
  const before = await channelRow(f, f.tokens.owner);
  assert.ok(before, "the owner has the channel's row");
  assert.equal(before.lastMessageId, chat);
  const placedBefore = await placed(f, f.tokens.owner, before);

  const line = await createdSummary(app, f, f.channel.id);
  assert.equal(line.quietForPeople, true);
  assert.deepEqual(await placed(f, f.tokens.owner, await channelRow(f, f.tokens.owner)), placedBefore, "the quiet line does not move the channel row or become its preview");

  // Agents never read quiet_for_people: the channel agent's row moves to the line.
  const agentRow = (await referenceAgentInboxChain(f.agent.id)).find((row) => row.targetId === f.channel.id);
  assert.ok(agentRow, "the agent has the channel row");
  assert.equal(agentRow.latestSeq, line.seq, "the agent's row moves to the quiet line");

  // Done: a quiet line does not bring it back (done_at stays), an ordinary message does.
  const done = await fetch(`${baseUrl}/api/channels/inbox/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ channelId: f.channel.id }),
  });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(await channelRow(f, f.tokens.owner), null, "Done hides the row");
  await createdSummary(app, f, f.channel.id);
  assert.equal(await channelRow(f, f.tokens.owner), null, "the quiet line does not bring it back");
  const [state] = await getDb().select({ doneAt: userChannelInboxStates.doneAt }).from(userChannelInboxStates).where(and(
    eq(userChannelInboxStates.channelId, f.channel.id), eq(userChannelInboxStates.userId, f.owner.id),
  ));
  assert.ok(state?.doneAt, "the owner's channel row stays Done");

  const mentioning = await createdSummary(app, f, f.channel.id, f.owner);
  const back = await channelRow(f, f.tokens.owner);
  assert.ok(back, "a quiet line that mentions the owner brings the row back");
  assert.equal(back.lastMessageId, mentioning.id, "and is its latest message");

  const next = await post(f, f.tokens.member, f.channel.id, "back to work");
  assert.equal((await channelRow(f, f.tokens.owner)).lastMessageId, next, "an ordinary message still moves it");
});

test("flag on: a quiet line its caller persisted itself, mentioning a person, brings back their Done channel row", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("persisted", { flag: true });
  await post(f, f.tokens.member, f.channel.id, "first");
  const done = await fetch(`${baseUrl}/api/channels/inbox/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ channelId: f.channel.id }),
  });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(await channelRow(f, f.tokens.owner), null, "Done hides the row");

  // The caller's own transaction: the row and its mention, committed before the broadcast.
  const content = `task created for @${f.owner.name}`;
  const [persisted] = await getDb().insert(messages).values({
    channelId: f.channel.id, senderType: "user", senderId: "system", messageType: "system", content,
    systemSubtype: "task.created_summary", causalActorType: "agent", causalActorId: f.agent.id, quietForPeople: true,
  }).returning();
  await getDb().insert(messageMentions).values({
    messageId: persisted!.id, messageSeq: persisted!.seq, serverId: f.server.id, channelId: f.channel.id,
    targetType: "user", targetId: f.owner.id, handleAtSendTime: f.owner.name, notifiableAtSend: true,
  });
  await broadcastSystemMessage(app.app.get("io"), app.app.get("agentOrchestrator"), f.channel.id, content, {
    inboxFactPolicy: { mode: "record", producer: "task.created_summary", reason: "#319 persisted regression", causalActor: { type: "agent", id: f.agent.id } },
    persistedMessage: persisted!,
  } as any);
  const back = await channelRow(f, f.tokens.owner);
  assert.ok(back, "the mention brings the row back, though the broadcast was given no targets");
  assert.equal(back.lastMessageId, persisted!.id);
});

test("flag off: the same lines are written as before and move thread and channel rows", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("off", { flag: false });
  const { threadId } = await discussedThread(f);
  const inThread = await createdSummary(app, f, threadId);
  assert.equal(inThread.quietForPeople, false);
  assert.equal((await threadRow(f, f.tokens.owner, threadId)).latestActivityMessageId, inThread.id, "the line moves the thread row, as before");

  await fetch(`${baseUrl}/api/channels/inbox/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ channelId: f.channel.id }),
  });
  const inChannel = await createdSummary(app, f, f.channel.id);
  assert.equal(inChannel.quietForPeople, false);
  const row = await channelRow(f, f.tokens.owner);
  assert.ok(row, "it brings back a Done channel row, as before");
  assert.equal(row.lastMessageId, inChannel.id, "and is its latest message");
});
