/**
 * Step 2c (#proj-notification:#5, raft-design #1440): where the write gate
 * task_lines_quiet_for_people_v0 is on, the task lifecycle lines
 * (task.lifecycle_thread, task.created_summary, task.converted_summary) are
 * written `quiet_for_people=true` (counts_unread unchanged). On a person's task
 * row such a line is not unread, does not move the row (time, position), does
 * not become its preview and does not bring back a Done row, unless it
 * personally mentions them. Agents keep it: an agent follower is still woken
 * and its row still moves. Gate off: nothing changes, also where
 * system_messages_history_only is on.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { and, asc, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { featureFlagRules, inboxNotificationFacts, messages, serverMembers, servers, threadFollows, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

let baseUrl = "";

type Delivery = { agentId: string; payload: Record<string, unknown> };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  const deliverMessage = async (agentId: string, payload: Record<string, unknown>) => {
    deliveries.push({ agentId, payload });
    return { status: "queued" as const };
  };
  app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<{ agentId: string; message: Record<string, unknown> }>) =>
      batch.map(({ agentId, message }) => deliverMessage(agentId, message)),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
  return deliveries;
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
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

/** The flag on for one server, the way Feature Flag Admin does (the migration seeds it default off). */
async function flagOn(flagKey: string, serverId: string) {
  await getDb().insert(featureFlagRules).values({ flagKey, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

/**
 * `flag`: the write gate task_lines_quiet_for_people_v0 on for the server.
 * `historyOnly`: system_messages_history_only on too.
 */
async function fixture(slug: string, opts: { flag: boolean; historyOnly?: boolean }) {
  const db = getDb();
  const owner = await seedUser(`${slug}-owner`);
  const member = await seedUser(`${slug}-member`);
  const server = await createServer(`Quiet ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const channel = await createChannel(server.id, `${slug}-room`);
  for (const user of [owner, member]) await addHuman(channel.id, user.id);
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const follower = await createAgent(server.id, `${slug}-watcher-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  await addAgent(channel.id, follower.id);
  const key = async (agentId: string) => (await mintAgentCredential({
    agentId, scopes: ["send", "read", "tasks", "channels"], name: `quiet-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null,
  })).apiKey;
  if (opts.historyOnly) await flagOn(SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, server.id);
  if (opts.flag) await flagOn(TASK_LINES_QUIET_FOR_PEOPLE_FEATURE_FLAG_KEY, server.id);
  return {
    owner, member, agent, follower, server, channel,
    keys: { agent: await key(agent.id), follower: await key(follower.id) },
    tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email) },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A task the owner created, its conversation, a reply from the member and a follow by the watcher agent. */
async function discussedTask(f: Fixture, title: string) {
  const { tasks: [task] } = await createTasks(f.channel.id, "user", f.owner.id, [{ title }], { initiatingServerId: f.server.id });
  const conversationId = (await ensureTaskConversation(task!.id, { initiatingServerId: f.server.id, createdByUserId: f.owner.id }))!.conversation.canonicalChannelId;
  const reply = await fetch(`${baseUrl}/api/messages`, {
    method: "POST", headers: headers(f.tokens.member, f.server.id), body: JSON.stringify({ channelId: conversationId, content: "I can look at this" }),
  });
  assert.equal(reply.status, 200, await reply.clone().text());
  const replyId = ((await reply.json()) as { id?: string; message?: { id: string } }).id
    ?? ((await reply.clone().json()) as { message: { id: string } }).message.id;
  await agentPost(f.keys.follower, "tasks/follow", { channel: `#${f.channel.name}`, task_number: task!.taskNumber });
  return { task: task!, conversationId, replyId };
}

async function agentPost(apiKey: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

async function taskRow(token: string, serverId: string, conversationId: string, filter: "all" | "unread" = "all") {
  const res = await fetch(`${baseUrl}/api/channels/inbox?filter=${filter}&limit=50`, { headers: headers(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { items: any[] };
  return body.items.find((item) => item.threadChannelId === conversationId) ?? null;
}

/** The task conversation's lifecycle lines, oldest first. */
async function lifecycleLines(conversationId: string) {
  return getDb().select().from(messages).where(and(
    eq(messages.channelId, conversationId),
    eq(messages.systemSubtype, "task.lifecycle_thread"),
  )).orderBy(asc(messages.seq));
}

/**
 * The lines a task write posted after the first `before` (a claim posts "📌 took"
 * and "🔄 moved … to In Progress"), once they have settled; the last one is the
 * newest.
 */
async function newLines(conversationId: string, before: number) {
  await waitFor("the task write's lines", async () => (await lifecycleLines(conversationId)).length > before);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const lines = (await lifecycleLines(conversationId)).slice(before);
  return { lines, last: lines[lines.length - 1]! };
}

async function factReceivers(messageId: string) {
  const rows = await getDb().select({ type: inboxNotificationFacts.receiverType, id: inboxNotificationFacts.receiverId })
    .from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, messageId));
  return rows.map((row) => `${row.type}:${row.id}`);
}

/** The row fields a quiet line must leave alone. */
function position(row: any) {
  return {
    latestActivityMessageId: row.latestActivityMessageId,
    latestActivitySeq: row.latestActivitySeq,
    latestActivityPreview: row.latestActivityPreview,
    lastActivityAt: row.lastActivityAt,
    unreadCount: row.unreadCount,
    hasMention: row.hasMention,
  };
}

test("flag on: a claim line is quiet for people (no move, preview or unread) and still wakes the agent follower and moves its row", async ({ app }) => {
  baseUrl = app.baseUrl;
  const deliveries = installRecordingOrchestrator(app.app);
  const f = await fixture("on", { flag: true });
  const { task, conversationId, replyId } = await discussedTask(f, "draft the launch note");
  const before = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.ok(before, "the creator has the task's row");
  assert.equal(before.latestActivityMessageId, replyId, "its latest activity is the member's reply");
  const unreadBefore = await taskRow(f.tokens.owner, f.server.id, conversationId, "unread");
  assert.ok(unreadBefore, "the row is in Unread (the member's reply)");
  const linesBefore = (await lifecycleLines(conversationId)).length;

  await agentPost(f.keys.agent, "tasks/claim", { channel: `#${f.channel.name}`, task_numbers: [task.taskNumber] });
  const { lines, last: line } = await newLines(conversationId, linesBefore);
  for (const written of lines) {
    assert.equal(written.quietForPeople, true, `"${written.content}" is written quiet for people`);
    assert.equal(written.countsUnread, true, "and still counts (for agents)");
  }

  const after = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.ok(after, "the row stays");
  assert.deepEqual(position(after), position(before), "the claim line does not move the row, replace its preview or add unread");
  const unreadAfter = await taskRow(f.tokens.owner, f.server.id, conversationId, "unread");
  assert.deepEqual(position(unreadAfter), position(unreadBefore), "nor in the Unread read");
  assert.ok(lines.some((written) => written.content.includes("In Progress")), "the claim posted its status-change line");
  assert.equal(before.taskStatus, "todo");
  assert.equal(after.taskStatus, "in_progress", "the row's status marker updates in place to the new status");
  assert.ok(after.taskClaimedByName, "and names who holds it");
  assert.equal((await factReceivers(line.id)).includes(`user:${f.owner.id}`), false, "no inbox fact for the creator");

  // Agents: the watcher is woken by the line and its task row moves to it.
  await waitFor("the watcher's delivery", async () => deliveries.some((d) => d.agentId === f.follower.id && JSON.stringify(d.payload).includes(line.id)));
  assert.equal((await factReceivers(line.id)).includes(`agent:${f.follower.id}`), true, "the watcher has the line's inbox fact");
  const agentRow = (await referenceAgentInboxChain(f.follower.id)).find((row) => row.targetId === conversationId);
  assert.ok(agentRow, "the watcher has the task row");
  assert.equal(agentRow.latestSeq, line.seq, "the agent's row moves to the claim line");
  assert.ok(agentRow.unreadCount >= 1, "and counts it");
});

test("flag on: a Done task row is not brought back by a claim line", async ({ app }) => {
  baseUrl = app.baseUrl;
  installRecordingOrchestrator(app.app);
  const f = await fixture("done", { flag: true });
  const { task, conversationId } = await discussedTask(f, "close the loop");
  const done = await fetch(`${baseUrl}/api/channels/threads/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ threadChannelId: conversationId }),
  });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(await taskRow(f.tokens.owner, f.server.id, conversationId), null, "Done hides the row");
  const linesBefore = (await lifecycleLines(conversationId)).length;

  await agentPost(f.keys.agent, "tasks/claim", { channel: `#${f.channel.name}`, task_numbers: [task.taskNumber] });
  await newLines(conversationId, linesBefore);
  assert.equal(await taskRow(f.tokens.owner, f.server.id, conversationId), null, "the claim line does not bring it back");
  const [follow] = await getDb().select({ doneAt: threadFollows.doneAt }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, conversationId), eq(threadFollows.followerType, "user"), eq(threadFollows.followerId, f.owner.id),
  ));
  assert.ok(follow?.doneAt, "the creator's follow stays Done");
});

test("flag on: the previous assignee @mentioned by \"took … from\" gets it: the row moves to it, previews it and lights the @", async ({ app }) => {
  baseUrl = app.baseUrl;
  installRecordingOrchestrator(app.app);
  const f = await fixture("took", { flag: true });
  const { task, conversationId } = await discussedTask(f, "fix the pricing table");
  const assigned = await fetch(`${baseUrl}/api/tasks/${task.id}/assignee`, {
    method: "PATCH", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ assignee: { type: "user", id: f.member.id } }),
  });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  await waitFor("the member follows as assignee", async () => (await taskRow(f.tokens.member, f.server.id, conversationId)) != null);
  const linesBefore = (await lifecycleLines(conversationId)).length;

  await agentPost(f.keys.agent, "tasks/assign", { channel: `#${f.channel.name}`, task_number: task.taskNumber, assignee: `@${f.agent.name}` });
  const { lines } = await newLines(conversationId, linesBefore);
  const took = lines.find((written) => written.content.includes("took"));
  assert.ok(took, JSON.stringify(lines.map((written) => written.content)));
  assert.equal(took.quietForPeople, true);

  const memberRow = await waitFor("the member's row moves to the line", async () => {
    const row = await taskRow(f.tokens.member, f.server.id, conversationId);
    return row?.latestActivityMessageId === took.id ? row : null;
  });
  assert.equal(memberRow.latestActivitySeq, String(took.seq));
  assert.equal(memberRow.latestActivityPreview, took.content, "the mention line is the previous assignee's preview");
  assert.equal(memberRow.hasMention, true, "and lights the @");
  assert.equal((await factReceivers(took.id)).includes(`user:${f.member.id}`), true, "the previous assignee has its inbox fact");

  const ownerRow = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.notEqual(ownerRow?.latestActivityMessageId, took.id, "for the creator it stays quiet");
});

test("flag off: the claim line is written as before and moves the row", async ({ app }) => {
  baseUrl = app.baseUrl;
  installRecordingOrchestrator(app.app);
  const f = await fixture("off", { flag: false });
  const { task, conversationId } = await discussedTask(f, "same as ever");
  const linesBefore = (await lifecycleLines(conversationId)).length;

  await agentPost(f.keys.agent, "tasks/claim", { channel: `#${f.channel.name}`, task_numbers: [task.taskNumber] });
  const { lines, last: line } = await newLines(conversationId, linesBefore);
  for (const written of lines) assert.equal(written.quietForPeople, false);
  const row = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.equal(row?.latestActivityMessageId, line.id, "the claim line is the row's latest activity, as before");
  assert.equal((await factReceivers(line.id)).includes(`user:${f.owner.id}`), true, "and the creator has its inbox fact");
});

test("write gate off, system_messages_history_only on (as on three production servers): the claim line is still written false and moves the row", async ({ app }) => {
  baseUrl = app.baseUrl;
  installRecordingOrchestrator(app.app);
  const f = await fixture("gate-off", { flag: false, historyOnly: true });
  const { task, conversationId } = await discussedTask(f, "not before the rebuild");
  const linesBefore = (await lifecycleLines(conversationId)).length;

  await agentPost(f.keys.agent, "tasks/claim", { channel: `#${f.channel.name}`, task_numbers: [task.taskNumber] });
  const { lines, last: line } = await newLines(conversationId, linesBefore);
  for (const written of lines) assert.equal(written.quietForPeople, false, `"${written.content}" stays false until the gate is on`);
  const row = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.equal(row?.latestActivityMessageId, line.id, "the claim line moves the row, as before");
});
