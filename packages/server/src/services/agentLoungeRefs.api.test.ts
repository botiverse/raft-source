// Channel references say when a channel is an Agent Lounge (#triage:#789):
// resolveLoungeRefs and the `loungeAgent` field on the agent profile's channel
// list (`GET /api/agents/:id/channels`) and on Activity inbox rows and groups
// (GET /channels/inbox, its ?ids= answer, its Done and Unfollowed history, the
// sync inbox_row upsert). The
// agent_lounges row makes a lounge, not its name, so a legacy
// `<agent>-lounge` name is one too.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agentLoungeSlug, SYNC_CAPABILITY_INBOX_ROW, type SyncChangesResponse, type SyncInboxRowChange } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentLounges, agents, channels, featureFlags, messageMentions } from "../db/schema";
import { withInboxLoungeAgents } from "../routes/channels";
import { channelDoneBody } from "../routes/channels.api.fixtures";
import { accessTokenForTest } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import { resolveLoungeRefs } from "./agentLoungeService";
import { createAgent } from "./agentService";
import { addMember } from "./serverService";
import { addAgent, addHuman, createChannel, findOrCreateUserDM, getOrCreateThread, inboxItemRowId, recordThreadFollow, type InboxGroupCount, type InboxItem } from "./channelService";
import { SYNC_INBOX_ROWS_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createTasks } from "./taskService";
import { ensureTaskConversation } from "./taskConversationService";

const test = createApiTest();

async function seedLounge(seed: ReturnType<typeof createSeed>) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const agent = await createAgent(server.id, `refs-${randomUUID().slice(0, 6)}`, { runtime: "codex" });
  const [lounge] = await getDb().insert(channels).values({ serverId: server.id, name: agentLoungeSlug(agent.name, agent.id), type: "channel" }).returning();
  await getDb().insert(agentLounges).values({ channelId: lounge!.id, serverId: server.id, agentId: agent.id });
  await addAgent(lounge!.id, agent.id);
  const plain = await createChannel(server.id, `plain-${randomUUID().slice(0, 6)}`);
  await addAgent(plain.id, agent.id);
  return { owner, server, agent, lounge: lounge!, plain };
}

test("resolveLoungeRefs: a live agent's names; a legacy name is a lounge too; a soft-deleted agent keeps its names; a gone agent is all null; any other channel is absent", async ({ seed }) => {
  const { agent, lounge, plain } = await seedLounge(seed);

  // Live agent, no display name, then one (trimmed).
  await getDb().update(agents).set({ displayName: null }).where(eq(agents.id, agent.id));
  assert.deepEqual(Object.fromEntries(await resolveLoungeRefs([lounge.id, plain.id, "not-a-uuid"])), {
    [lounge.id]: { id: agent.id, name: agent.name, displayName: null },
  });
  await getDb().update(agents).set({ displayName: " Ref Agent " }).where(eq(agents.id, agent.id));
  assert.deepEqual((await resolveLoungeRefs([lounge.id])).get(lounge.id), { id: agent.id, name: agent.name, displayName: "Ref Agent" });

  // A lounge under its legacy `<agent>-lounge` name: still a lounge (the row, not the name).
  await getDb().update(channels).set({ name: `${agent.name}-lounge` }).where(eq(channels.id, lounge.id));
  assert.equal((await resolveLoungeRefs([lounge.id])).get(lounge.id)?.name, agent.name);

  // A soft-deleted agent keeps its last names.
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, agent.id));
  assert.deepEqual((await resolveLoungeRefs([lounge.id])).get(lounge.id), { id: agent.id, name: agent.name, displayName: "Ref Agent" });

  // The agent row gone (agent_id set null): still a lounge, with no agent.
  await getDb().update(agentLounges).set({ agentId: null }).where(eq(agentLounges.channelId, lounge.id));
  assert.deepEqual((await resolveLoungeRefs([lounge.id])).get(lounge.id), { id: null, name: null, displayName: null });

  // A non-lounge channel, and no ids: absent (and no query for none).
  assert.equal((await resolveLoungeRefs([plain.id])).has(plain.id), false);
  assert.equal((await resolveLoungeRefs([])).size, 0);
});

test("GET /api/agents/:id/channels: the agent's lounge carries `loungeAgent` beside `loungeAgentId`; a plain channel carries neither (reverse: no loungeAgent)", async ({ app, seed }) => {
  const { owner, server, agent, lounge, plain } = await seedLounge(seed);
  await getDb().update(agents).set({ displayName: "Profile Agent" }).where(eq(agents.id, agent.id));
  const res = await fetch(`${app.baseUrl}/api/agents/${agent.id}/channels`, {
    headers: { Authorization: `Bearer ${await accessTokenForTest(owner.id)}`, "X-Server-Id": server.id },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as Array<{ id: string; loungeAgentId: string | null; loungeAgent?: unknown }>;
  const byId = new Map(body.map((row) => [row.id, row]));
  assert.equal(byId.get(lounge.id)?.loungeAgentId, agent.id);
  assert.deepEqual(byId.get(lounge.id)?.loungeAgent, { id: agent.id, name: agent.name, displayName: "Profile Agent" });
  assert.equal(byId.get(plain.id)?.loungeAgentId, null);
  assert.equal("loungeAgent" in byId.get(plain.id)!, false);
});

/** A message in `channelId` that mentions `target` (as the send path records it). */
async function mention(channelId: string, authorId: string, target: { id: string; name: string }, text: string) {
  const message = await createMessage(channelId, "user", authorId, `@${target.name} ${text}`);
  const [channel] = await getDb().select({ serverId: channels.serverId }).from(channels).where(eq(channels.id, channelId));
  await getDb().insert(messageMentions).values({
    messageId: message.id, messageSeq: Number(message.seq), serverId: channel!.serverId, channelId, targetType: "user", targetId: target.id, handleAtSendTime: target.name, notifiedAt: new Date(),
  }).onConflictDoNothing();
  return message;
}

type PgliteLike = { query: (...args: unknown[]) => Promise<unknown> };

/** Queries `fn` sends (the in-process test database's client). */
async function countQueries<T>(fn: () => Promise<T>): Promise<{ queries: number; value: T }> {
  const pg = (getDb() as unknown as { $client: PgliteLike }).$client;
  const originalQuery = pg.query.bind(pg);
  let queries = 0;
  pg.query = ((...args: unknown[]) => {
    queries += 1;
    return originalQuery(...args);
  }) as PgliteLike["query"];
  try {
    const value = await fn();
    return { queries, value };
  } finally {
    pg.query = originalQuery;
  }
}

/**
 * The reader's Activity: a lounge's own row (a mention: people post in a
 * lounge without joining it), a thread and a task conversation in the lounge,
 * a plain channel and a DM, each with a peer's unread message.
 */
async function seedLoungeActivity(seed: ReturnType<typeof createSeed>) {
  const world = await seedLounge(seed);
  const { owner, server, lounge, plain } = world;
  const peer = await seed.human();
  await addMember(server.id, peer.id);
  await addHuman(plain.id, owner.id);
  await addHuman(plain.id, peer.id);
  const parent = await createMessage(lounge.id, "user", peer.id, "a thread in the lounge");
  const thread = await getOrCreateThread(parent.id, peer.id, "user");
  await createMessage(thread.id, "user", peer.id, "a reply in the lounge");
  await recordThreadFollow("user", owner.id, thread.id, parent.id, "manual");
  const { tasks: [task] } = await createTasks(lounge.id, "user", owner.id, [{ title: "a task in the lounge" }], { initiatingServerId: server.id });
  const taskConversation = (await ensureTaskConversation(task!.id, { initiatingServerId: server.id }))!.conversation!.canonicalChannelId;
  await createMessage(taskConversation, "user", peer.id, "a task reply in the lounge");
  // Nobody joins a lounge: the reader's own row of it is a mention there.
  await mention(lounge.id, peer.id, owner, "lounge activity");
  await createMessage(plain.id, "user", peer.id, "plain activity");
  const dm = (await findOrCreateUserDM(server.id, owner.id, peer.id))!;
  await createMessage(dm.id, "user", peer.id, "dm activity");
  return { ...world, peer, thread, taskConversation, dm };
}

type InboxPage = { items: InboxItem[]; groups: InboxGroupCount[] };

test("GET /channels/inbox: a lounge's row, a thread and a task row in it (their parent channel) and its group carry `loungeAgent`; a plain channel and a DM do not; ?ids= too; names stay fresh past the first-page cache; legacy name; agent gone", async ({ seed, http }) => {
  const { owner, server, agent, lounge, plain, thread, taskConversation, dm } = await seedLoungeActivity(seed);
  await getDb().update(agents).set({ displayName: "Inbox Agent" }).where(eq(agents.id, agent.id));
  const client = http.as(owner, server);
  const page = async (query = "filter=all&limit=50") => {
    const res = await client.get(`/api/channels/inbox?${query}`);
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as InboxPage;
  };
  const rowOf = (body: InboxPage, id: string) => {
    const row = body.items.find((item) => inboxItemRowId(item) === id);
    assert.ok(row, `row ${id} in ${JSON.stringify(body.items.map(inboxItemRowId))}`);
    return row;
  };
  const named = { id: agent.id, name: agent.name, displayName: "Inbox Agent" };

  const first = await page();
  assert.equal(rowOf(first, lounge.id).kind, "channel");
  assert.deepEqual(rowOf(first, lounge.id).loungeAgent, named, "the lounge's own row");
  const threadRow = rowOf(first, thread.id);
  assert.equal(threadRow.kind, "thread");
  assert.deepEqual(threadRow.loungeAgent, named, "a thread row: its parent channel's agent");
  const taskRow = rowOf(first, taskConversation);
  assert.equal(taskRow.kind, "task");
  assert.deepEqual(taskRow.loungeAgent, named, "a task row: its parent channel's agent");
  assert.equal("loungeAgent" in rowOf(first, plain.id), false, "a plain channel: absent");
  assert.equal(rowOf(first, dm.id).kind, "dm");
  assert.equal("loungeAgent" in rowOf(first, dm.id), false, "a DM: absent");
  const groupOf = (body: InboxPage, channelId: string) => body.groups.find((group) => group.channelId === channelId);
  assert.deepEqual(groupOf(first, lounge.id)?.loungeAgent, named, "the lounge's group");
  assert.ok(groupOf(first, plain.id), "control: the plain channel has a group");
  assert.equal("loungeAgent" in groupOf(first, plain.id)!, false, "a plain channel's group: absent");

  // ?ids=: the same rows, the same field.
  const ids = await page(`ids=${[lounge.id, thread.id, taskConversation, plain.id, dm.id].join(",")}`);
  assert.deepEqual(rowOf(ids, lounge.id).loungeAgent, named);
  assert.deepEqual(rowOf(ids, thread.id).loungeAgent, named);
  assert.deepEqual(rowOf(ids, taskConversation).loungeAgent, named);
  assert.equal("loungeAgent" in rowOf(ids, plain.id), false);
  assert.equal("loungeAgent" in rowOf(ids, dm.id), false);

  // A rename shows on the next first page (resolved after the first-page cache), under a legacy-named lounge too.
  await getDb().update(agents).set({ displayName: "Renamed Agent" }).where(eq(agents.id, agent.id));
  await getDb().update(channels).set({ name: `${agent.name}-lounge` }).where(eq(channels.id, lounge.id));
  const renamed = await page();
  assert.deepEqual(rowOf(renamed, lounge.id).loungeAgent, { ...named, displayName: "Renamed Agent" });
  assert.deepEqual(rowOf(renamed, thread.id).loungeAgent, { ...named, displayName: "Renamed Agent" });
  assert.deepEqual(groupOf(renamed, lounge.id)?.loungeAgent, { ...named, displayName: "Renamed Agent" });

  // The agent row gone: still a lounge, with no agent.
  await getDb().update(agentLounges).set({ agentId: null }).where(eq(agentLounges.channelId, lounge.id));
  const gone = await page();
  const none = { id: null, name: null, displayName: null };
  assert.deepEqual(rowOf(gone, lounge.id).loungeAgent, none);
  assert.deepEqual(rowOf(gone, taskConversation).loungeAgent, none);
  assert.deepEqual(groupOf(gone, lounge.id)?.loungeAgent, none);
});

test("GET /channels/inbox/done and /inbox/unfollowed: a lounge's rows carry `loungeAgent`; a plain channel's do not", async ({ seed, http }) => {
  const { owner, server, peer, agent, lounge, plain, thread, taskConversation } = await seedLoungeActivity(seed);
  await getDb().update(agents).set({ displayName: "History Agent" }).where(eq(agents.id, agent.id));
  const named = { id: agent.id, name: agent.name, displayName: "History Agent" };
  const client = http.as(owner, server);
  const post = async (path: string, body: unknown) => {
    const res = await client.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
  };
  const history = async (path: string) => {
    const res = await client.get(`${path}?limit=50`);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json() as { items: InboxItem[] }).items;
  };
  const rowOf = (items: InboxItem[], id: string) => {
    const row = items.find((item) => inboxItemRowId(item) === id);
    assert.ok(row, `row ${id} in ${JSON.stringify(items.map(inboxItemRowId))}`);
    return row;
  };

  // Done: the lounge's own row and its thread; a plain channel.
  await post("/api/channels/inbox/done", await channelDoneBody(lounge.id));
  await post("/api/channels/threads/done", { threadChannelId: thread.id });
  await post("/api/channels/inbox/done", await channelDoneBody(plain.id));
  const done = await history("/api/channels/inbox/done");
  assert.deepEqual(rowOf(done, lounge.id).loungeAgent, named, "the lounge's Done row");
  assert.deepEqual(rowOf(done, thread.id).loungeAgent, named, "a Done thread in the lounge");
  assert.equal("loungeAgent" in rowOf(done, plain.id), false, "a plain channel's Done row: absent");

  // Unfollowed: the task conversation in the lounge; a thread in a plain channel.
  const plainParent = await createMessage(plain.id, "user", peer.id, "a thread in the plain channel");
  const plainThread = await getOrCreateThread(plainParent.id, peer.id, "user");
  await createMessage(plainThread.id, "user", peer.id, "a reply in the plain channel");
  await recordThreadFollow("user", owner.id, plainThread.id, plainParent.id, "manual");
  await post("/api/channels/threads/unfollow", { threadChannelId: taskConversation });
  await post("/api/channels/threads/unfollow", { threadChannelId: plainThread.id });
  const unfollowed = await history("/api/channels/inbox/unfollowed");
  assert.equal(rowOf(unfollowed, taskConversation).kind, "task");
  assert.deepEqual(rowOf(unfollowed, taskConversation).loungeAgent, named, "an unfollowed task in the lounge");
  assert.equal("loungeAgent" in rowOf(unfollowed, plainThread.id), false, "an unfollowed thread in a plain channel: absent");
});

test("withInboxLoungeAgents: one query for a page's rows and groups; none without a channel", async ({ seed, http }) => {
  const { owner, server, lounge, dm } = await seedLoungeActivity(seed);
  const res = await http.as(owner, server).get("/api/channels/inbox?filter=all&limit=50");
  assert.equal(res.status, 200);
  const { items, groups } = await res.json() as InboxPage;
  const bare = items.map(({ loungeAgent: _, ...item }) => item as InboxItem);
  const bareGroups = groups.map(({ loungeAgent: _, ...group }) => group);
  assert.ok(bare.length >= 5 && bareGroups.length >= 2, "rows and groups of several channels");
  const whole = await countQueries(() => withInboxLoungeAgents(bare, bareGroups));
  assert.equal(whole.queries, 1, "one batched query for every row and group");
  assert.ok(whole.value.items.find((item) => inboxItemRowId(item) === lounge.id)?.loungeAgent);
  const dmOnly = await countQueries(() => withInboxLoungeAgents(bare.filter((item) => inboxItemRowId(item) === dm.id), []));
  assert.equal(dmOnly.value.items.length, 1);
  assert.equal(dmOnly.queries, 0, "a DM has no group channel: no query");
});

test("GET /sync/changes inbox_row upsert: a lounge's rows carry `loungeAgent` as ?ids= answers them, so a live upsert never drops the name", async ({ seed, http }) => {
  const { owner, server, peer, agent, lounge, thread, plain } = await seedLoungeActivity(seed);
  await getDb().insert(featureFlags).values({ key: SYNC_INBOX_ROWS_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: true, randomizationUnit: "server", salt: "sync-inbox-rows" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled: true } });
  const client = http.as(owner, server);
  const sync = async (since?: string) => {
    const query = new URLSearchParams({ capabilities: SYNC_CAPABILITY_INBOX_ROW });
    if (since) query.set("since", since);
    const res = await client.get(`/api/sync/changes?${query}`);
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as SyncChangesResponse;
  };
  const upsertOf = (body: SyncChangesResponse, id: string) => {
    const change = body.changes.find((entry): entry is SyncInboxRowChange<InboxItem> & { op: "upsert" } => entry.entity === "inbox_row" && entry.id === id && entry.op === "upsert");
    assert.ok(change, `an upsert of ${id}: ${JSON.stringify(body.changes)}`);
    return change.row;
  };
  const start = await sync();
  await mention(lounge.id, peer.id, owner, "news in the lounge");
  await createMessage(thread.id, "user", peer.id, "news in the lounge's thread");
  await createMessage(plain.id, "user", peer.id, "news in the plain channel");
  const round = await sync(start.cursor);
  const named = { id: agent.id, name: agent.name, displayName: agent.displayName?.trim() || null };
  assert.deepEqual(upsertOf(round, lounge.id).loungeAgent, named);
  assert.deepEqual(upsertOf(round, thread.id).loungeAgent, named);
  assert.equal("loungeAgent" in upsertOf(round, plain.id), false);
  const ids = await client.get(`/api/channels/inbox?ids=${lounge.id},${thread.id}`);
  const answered = (await ids.json() as { items: InboxItem[] }).items;
  assert.deepEqual(upsertOf(round, lounge.id), answered.find((item) => inboxItemRowId(item) === lounge.id), "the upsert is the ?ids= row");
  assert.deepEqual(upsertOf(round, thread.id), answered.find((item) => inboxItemRowId(item) === thread.id), "the upsert is the ?ids= row");
});
