/**
 * #proj-raft-ui:#321 (Tenny 7ecafaa4; Kirby's rule, raft-chat README: "order
 * a row by the last message of a kind that counts as unread"): where
 * people_activity_rows_v0 is on for the reader's server, a person's THREAD,
 * CHANNEL and DM rows follow the whole people predicate, as task rows do. A
 * history-only notice (counts_unread=false), an agents-only line or a noise
 * subtype does not move the row (time, position), is not its preview and does
 * not bring back a Done row; the person's own message, a personal mention and
 * an ordinary message still do. Agents' rows move as before; flag off, the
 * rule of #17075 (only quiet lines stay).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { featureFlagRules, featureFlags, serverMembers, servers, threadFollows, userChannelInboxStates, users } from "../db/schema";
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
  const server = await createServer(`People rows ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const channel = await createChannel(server.id, `${slug}-room`);
  for (const user of [owner, member]) await addHuman(channel.id, user.id);
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  // History-only notices are written (counts_unread=false) on this server, as on the three where it is on.
  await db.insert(featureFlagRules).values({ flagKey: SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id] });
  if (opts.flag) {
    // Code-only flag (no migration row): the test registers it as Flag Admin would, then allows the server.
    await db.insert(featureFlags).values({ key: PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id] });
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

/** The lines that are not activity for a person: history-only, agents-only, noise. */
const NOT_PEOPLE_ACTIVITY = [
  { producer: "channel.rename", kind: "history-only", counts: false },
  { producer: "agent.server_role_hint", kind: "agents-only", counts: true },
  { producer: "task.deleted_summary", kind: "noise", counts: false },
] as const;

async function systemLine(app: any, f: Fixture, channelId: string, producer: string, mention?: { id: string; name: string }) {
  return broadcastSystemMessage(app.app.get("io"), app.app.get("agentOrchestrator"), channelId, mention ? `${producer} for @${mention.name}` : `${producer} line`, {
    inboxFactPolicy: { mode: "record", producer, reason: "#321 regression", causalActor: { type: "user", id: f.member.id } },
    ...(mention ? { personalAttentionTargets: [{ type: "user" as const, id: mention.id, name: mention.name }] } : {}),
  } as any);
}

async function markChannelDone(f: Fixture) {
  const done = await fetch(`${baseUrl}/api/channels/inbox/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ channelId: f.channel.id }),
  });
  assert.equal(done.status, 200, await done.clone().text());
}

async function ownerChannelDoneAt(f: Fixture) {
  const [state] = await getDb().select({ doneAt: userChannelInboxStates.doneAt }).from(userChannelInboxStates).where(and(
    eq(userChannelInboxStates.channelId, f.channel.id), eq(userChannelInboxStates.userId, f.owner.id),
  ));
  return state?.doneAt ?? null;
}

async function doneListLatest(f: Fixture) {
  const res = await fetch(`${baseUrl}/api/channels/inbox/done?limit=50`, { headers: headers(f.tokens.owner, f.server.id) });
  assert.equal(res.status, 200, await res.clone().text());
  const row = (await res.json() as { items: any[] }).items.find((item) => item.kind !== "thread" && item.kind !== "task" && item.channelId === f.channel.id);
  return row?.lastMessageId ?? null;
}

test("flag on: history-only, agents-only and noise lines leave the person's channel row (time, preview, order); agents' rows move", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("channel", { flag: true });
  const chat = await post(f, f.tokens.member, f.channel.id, "standup in five");
  const before = await channelRow(f, f.tokens.owner);
  assert.ok(before, "the owner has the channel's row");
  assert.equal(before.lastMessageId, chat);
  const placedBefore = await placed(f, f.tokens.owner, before);

  for (const { producer, kind, counts } of NOT_PEOPLE_ACTIVITY) {
    const line = await systemLine(app, f, f.channel.id, producer);
    assert.equal(line.countsUnread, counts, `${kind}: written as before`);
    assert.equal(line.quietForPeople, false, `${kind}: not a quiet line`);
    assert.deepEqual(await placed(f, f.tokens.owner, await channelRow(f, f.tokens.owner)), placedBefore, `${kind}: the row stays and keeps its preview`);
    if (kind !== "agents-only") continue;
    // Agents' rows never take the people rule.
    const agentRow = (await referenceAgentInboxChain(f.agent.id)).find((row) => row.targetId === f.channel.id);
    assert.equal(agentRow?.latestSeq, line.seq, "the agent's channel row moves to the agents-only line");
  }

  const mentioning = await systemLine(app, f, f.channel.id, "channel.rename", f.owner);
  const moved = await channelRow(f, f.tokens.owner);
  assert.equal(moved.lastMessageId, mentioning.id, "a history-only notice that mentions the reader moves the row");
  assert.equal((await placed(f, f.tokens.owner, moved)).index, 0, "to the top");

  const own = await post(f, f.tokens.owner, f.channel.id, "my own note");
  assert.equal((await channelRow(f, f.tokens.owner)).lastMessageId, own, "their own message moves it");
  const next = await post(f, f.tokens.member, f.channel.id, "back to work");
  assert.equal((await channelRow(f, f.tokens.owner)).lastMessageId, next, "an ordinary message moves it");
});

test("flag on: those lines do not bring back a Done channel row nor become its Done-list preview; a personal mention does", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("channel-done", { flag: true });
  const chat = await post(f, f.tokens.member, f.channel.id, "first");
  await markChannelDone(f);
  assert.equal(await channelRow(f, f.tokens.owner), null, "Done hides the row");

  for (const { producer, kind } of NOT_PEOPLE_ACTIVITY) {
    await systemLine(app, f, f.channel.id, producer);
    assert.equal(await channelRow(f, f.tokens.owner), null, `${kind}: the row stays Done`);
    assert.ok(await ownerChannelDoneAt(f), `${kind}: done_at stays`);
    assert.equal(await doneListLatest(f), chat, `${kind}: not the Done list's preview`);
  }

  const mentioning = await systemLine(app, f, f.channel.id, "channel.rename", f.owner);
  const back = await channelRow(f, f.tokens.owner);
  assert.ok(back, "a history-only notice that mentions the owner brings the row back");
  assert.equal(back.lastMessageId, mentioning.id);
});

test("flag on: those lines leave the person's thread row; a personal mention and an ordinary reply move it", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("thread", { flag: true });
  const { threadId, replyId } = await discussedThread(f);
  await post(f, f.tokens.member, f.channel.id, "unrelated news");
  const before = await threadRow(f, f.tokens.owner, threadId);
  assert.ok(before, "the owner has the thread's row");
  assert.equal(before.latestActivityMessageId, replyId);
  const placedBefore = await placed(f, f.tokens.owner, before);

  for (const { producer, kind } of NOT_PEOPLE_ACTIVITY) {
    await systemLine(app, f, threadId, producer);
    assert.deepEqual(await placed(f, f.tokens.owner, await threadRow(f, f.tokens.owner, threadId)), placedBefore, `${kind}: the thread row stays`);
  }

  const mentioning = await systemLine(app, f, threadId, "channel.rename", f.owner);
  const moved = await threadRow(f, f.tokens.owner, threadId);
  assert.equal(moved.latestActivityMessageId, mentioning.id, "a personal mention moves the thread row");
  assert.equal(moved.latestActivityPreview, mentioning.content, "and is its preview");
  const reply = await post(f, f.tokens.member, threadId, "done, see above");
  assert.equal((await threadRow(f, f.tokens.owner, threadId)).latestActivityMessageId, reply, "an ordinary reply moves it");
});

// A system line in an ordinary thread revives no person's Done thread row in
// either state (only a mention follow does); a joint thread's projections
// (emitPersistedMessageToFrontend) bring back agents' rows only with the flag on.
test("flag on: those lines leave a Done thread row Done", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("thread-done", { flag: true });
  const { threadId } = await discussedThread(f);
  const done = await fetch(`${baseUrl}/api/channels/threads/done`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ threadChannelId: threadId }),
  });
  assert.equal(done.status, 200, await done.clone().text());
  for (const { producer, kind } of NOT_PEOPLE_ACTIVITY) {
    await systemLine(app, f, threadId, producer);
    assert.equal(await threadRow(f, f.tokens.owner, threadId), null, `${kind}: the row stays Done`);
  }
  const [follow] = await getDb().select({ doneAt: threadFollows.doneAt }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, threadId), eq(threadFollows.followerType, "user"), eq(threadFollows.followerId, f.owner.id),
  ));
  assert.ok(follow?.doneAt, "the owner's follow stays Done");
});

test("flag off: the same lines move thread and channel rows and bring back a Done channel row, as in #17075", async ({ app }) => {
  baseUrl = app.baseUrl;
  installNoopOrchestrator(app.app);
  const f = await fixture("off", { flag: false });
  const { threadId } = await discussedThread(f);
  for (const { producer, kind } of NOT_PEOPLE_ACTIVITY) {
    const inThread = await systemLine(app, f, threadId, producer);
    assert.equal((await threadRow(f, f.tokens.owner, threadId)).latestActivityMessageId, inThread.id, `${kind}: moves the thread row`);

    await markChannelDone(f);
    const inChannel = await systemLine(app, f, f.channel.id, producer);
    const row = await channelRow(f, f.tokens.owner);
    assert.ok(row, `${kind}: brings back the Done channel row`);
    assert.equal(row.lastMessageId, inChannel.id, `${kind}: and is its latest message`);
  }
});
