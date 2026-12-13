/**
 * `raft task reply`'s receipt names the people who wrote in the task's
 * conversation since the agent's previous message there and will not see the
 * reply (`notFollowingWriters`, services/taskReplyNotFollowingWriters.ts):
 * under task_reply_human_no_follow_v0 a person's reply no longer follows them
 * to the task, so the agent is told to @mention them. Followers, the
 * @mentioned and people who lost access are not named; flag off: no field.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { BasicTracer, MemoryTraceSink, TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { channelHumans, featureFlagRules, featureFlags, serverMembers, servers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

let baseUrl = "";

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

async function flagOn(serverId: string) {
  const db = getDb();
  await db.insert(featureFlags).values({ key: TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

/** A private room with its owner, `people` more members and an agent; a task the owner created (the owner follows it, `authored`). */
async function fixture(slug: string, opts: { flag: boolean; people: string[] }) {
  const db = getDb();
  const owner = await seedUser(`${slug}-owner`);
  const server = await createServer(`Writers ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const channel = await createChannel(server.id, `${slug}-room-${randomUUID().slice(0, 4)}`, undefined, "private");
  await addHuman(channel.id, owner.id);
  const people: Record<string, Awaited<ReturnType<typeof seedUser>> & { token: string }> = {};
  for (const label of opts.people) {
    const user = await seedUser(`${slug}-${label}`);
    await db.insert(serverMembers).values({ serverId: server.id, userId: user.id, role: "member" });
    await addHuman(channel.id, user.id);
    people[label] = { ...user, token: await tokenForHuman(user.email) };
  }
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  const { apiKey: agentKey } = await mintAgentCredential({
    agentId: agent.id, scopes: ["send", "read", "tasks", "channels"], name: `writers-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null,
  });
  if (opts.flag) await flagOn(server.id);
  const { tasks: [task] } = await createTasks(channel.id, "user", owner.id, [{ title: "answer the question" }], { initiatingServerId: server.id });
  const conversationId = (await ensureTaskConversation(task!.id, { initiatingServerId: server.id, createdByUserId: owner.id }))!.conversation.canonicalChannelId;
  return { owner: { ...owner, token: await tokenForHuman(owner.email) }, people, server, channel, agentKey, task: task!, conversationId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function write(f: Fixture, person: { token: string }, content: string) {
  const res = await fetch(`${baseUrl}/api/messages`, { method: "POST", headers: headers(person.token, f.server.id), body: JSON.stringify({ channelId: f.conversationId, content }) });
  assert.equal(res.status, 200, await res.clone().text());
}

async function agentReply(f: Fixture, content: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/tasks/reply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.agentKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: `#${f.channel.name}`, task_number: f.task.taskNumber, content }),
  });
  const json = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.state, "sent");
  return json as { notFollowingWriters?: { name: string; lastWroteAt: string }[] };
}

function traceTaskReplies(app: { app: { set(key: string, value: unknown): unknown } }) {
  const tracing = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink: tracing }));
  /** `task.reply.not_following_writers` of each task reply's request span, sorted (undefined last). */
  return async (count: number) => {
    const spans = await waitForRequestSpans(() => tracing.getAllSpans().filter((span) => span.name === "server.http.request" && String(span.attrs?.route_pattern ?? "").includes("tasks/reply")), count);
    return spans.map((span) => span.attrs?.["task.reply.not_following_writers"]).sort();
  };
}

function names(receipt: { notFollowingWriters?: { name: string }[] }) {
  return receipt.notFollowingWriters?.map((writer) => writer.name);
}

test("flag on: names who wrote since the agent's last message and won't see the reply; not followers, the @mentioned or who lost access", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("on", { flag: true, people: ["early", "a", "b", "follower", "mentioned", "removed"] });
  const counts = traceTaskReplies(app);
  const p = f.people;

  await write(f, p.early!, "is this still broken?");
  const first = await agentReply(f, "looking");
  assert.deepEqual(names(first), [p.early!.name], "no earlier agent message: the whole conversation counts");
  assert.ok(!Number.isNaN(Date.parse(first.notFollowingWriters![0]!.lastWroteAt)), "lastWroteAt is an ISO time");

  await write(f, p.a!, "me too");
  await write(f, p.follower!, "following this");
  const followed = await fetch(`${baseUrl}/api/channels/threads/follow`, {
    method: "POST", headers: headers(p.follower!.token, f.server.id), body: JSON.stringify({ threadChannelId: f.conversationId }),
  });
  assert.equal(followed.status, 200, await followed.clone().text());
  await write(f, f.owner, "any news?");
  await write(f, p.mentioned!, "same here");
  await write(f, p.removed!, "and here");
  await getDb().delete(channelHumans).where(and(eq(channelHumans.channelId, f.channel.id), eq(channelHumans.userId, p.removed!.id)));
  await write(f, p.b!, "and me");

  const second = await agentReply(f, `@${p.mentioned!.name} fixed, re-login`);
  assert.deepEqual(names(second), [p.b!.name, p.a!.name],
    "most recent first; not the early writer (before the agent's last message), the follower, the creator, the @mentioned or the removed person");

  const third = await agentReply(f, "anything else?");
  assert.equal(third.notFollowingWriters, undefined, "nobody wrote since: no field");
  assert.deepEqual(await counts(3), [0, 1, 2], "the request span counts them, 0 when counted and none");
});

test("flag on: at most 5, most recent writer first", async ({ app }) => {
  baseUrl = app.baseUrl;
  const labels = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
  const f = await fixture("cap", { flag: true, people: labels });
  const counts = traceTaskReplies(app);
  for (const label of labels) await write(f, f.people[label]!, `${label} here`);
  await write(f, f.people.p1!, "p1 again");
  const receipt = await agentReply(f, "hi all");
  assert.deepEqual(names(receipt), ["p1", "p7", "p6", "p5", "p4"].map((label) => f.people[label]!.name));
  assert.deepEqual(await counts(1), [5]);
});

test("flag off: no field, as before", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("off", { flag: false, people: ["a"] });
  const counts = traceTaskReplies(app);
  await write(f, f.people.a!, "question");
  // Off, the writer follows by replying; unfollowing leaves them not following.
  const unfollow = await fetch(`${baseUrl}/api/channels/threads/unfollow`, {
    method: "POST", headers: headers(f.people.a!.token, f.server.id), body: JSON.stringify({ threadChannelId: f.conversationId }),
  });
  assert.equal(unfollow.status, 200, await unfollow.clone().text());
  const receipt = await agentReply(f, "answer");
  assert.equal(receipt.notFollowingWriters, undefined);
  assert.deepEqual(await counts(1), [undefined], "not counted: no span attribute");
});
