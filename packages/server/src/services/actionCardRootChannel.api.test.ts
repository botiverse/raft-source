// action_cards.root_channel_id and the conversion freeze's indexed lookup
// (#wg-rbac:#100). The freeze (actionCardScopeRows) must find exactly the cards
// it found before, when it read every open card: so each case compares its
// answer with the former statement's (oldScope, below), before and after the
// backfill. A root is written only under the conversion lock of that root, by
// its own server's key (or for a DM), never while a conversion of it is
// active, and is cleared when one starts; NULL is read by the full conditions.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { asServerId } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { getDb, type DatabaseExecutor } from "../db/index";
import { actionCards, channels, messages, serverMembers, tasks, users } from "../db/schema";
import { createServer } from "./serverService";
import { createAgent } from "./agentService";
import { addAgent, addHuman, createChannel, findOrCreateDM } from "./channelService";
import { createMessage } from "./messageService";
import { postServerBuiltActionCard, prepareActionCard } from "./actionCardsService";
import {
  actionCardRootForInsertSql,
  actionCardScopeRows,
  lockActionCardConversionScopes,
} from "./actionCardConversionService";
import { backfillActionCardRoots } from "./actionCardRootBackfill";
import { startChannelToJointConversion } from "./channelConversionService";
import { CHANNEL_CONVERSION_LOCK_NAMESPACE } from "./channelConversionFenceService";
import { setServerResourceLockProbeForTest } from "./planService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/**
 * The freeze's statement before the indexed lookup (#wg-rbac:#100): every open
 * card, then the conditions, including the task-conversation arm the
 * conversion-binding follow-up added (a task conversation moves with its
 * parent channel, so its cards freeze with it).
 */
async function oldScope(tx: DatabaseExecutor, sourceChannelId: string): Promise<string[]> {
  const rows = await tx.execute(sql`
    SELECT card.id::text AS "cardId"
    FROM action_cards card
    JOIN messages message ON message.id = card.message_id
    LEFT JOIN channels carrier ON carrier.id = message.channel_id
    LEFT JOIN messages parent_message ON parent_message.id = carrier.parent_message_id
    WHERE card.state = 'prepared'
      AND (
        message.channel_id = ${sourceChannelId}
        OR (carrier.type = 'thread' AND parent_message.channel_id = ${sourceChannelId})
        OR (carrier.type = 'task' AND carrier.parent_channel_id = ${sourceChannelId})
        OR (card.action_type = 'channel:add_member' AND message.action_metadata->'action'->>'channel' = ${sourceChannelId})
      )
    ORDER BY card.created_at, card.id
  `);
  return (rows.rows as Array<{ cardId: string }>).map((row) => row.cardId);
}

async function newScope(sourceChannelId: string): Promise<string[]> {
  return (await actionCardScopeRows(getDb(), sourceChannelId)).map((row) => row.cardId);
}

async function assertSameScope(channelIds: readonly string[], label: string) {
  for (const channelId of channelIds) {
    const before = await oldScope(getDb(), channelId);
    const after = await newScope(channelId);
    assert.deepEqual(after, before, `${label}: the freeze of ${channelId} finds what it found before`);
    assert.equal(new Set(after).size, after.length, `${label}: no card twice`);
  }
}

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID().slice(0, 8)}@test.invalid`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function seedWorld(label: string) {
  const db = getDb();
  const owner = await seedUser(`${label}-owner`);
  const server = await createServer(`${label} host`, `${label}-${randomUUID().slice(0, 8)}`, owner.id);
  const otherOwner = await seedUser(`${label}-other`);
  const otherServer = await createServer(`${label} other`, `${label}-o-${randomUUID().slice(0, 8)}`, otherOwner.id);
  const agent = await createAgent(server.id, `${label}-agent-${randomUUID().slice(0, 4)}`, { runtime: "claude" });
  const foreignAgent = await createAgent(otherServer.id, `${label}-far-${randomUUID().slice(0, 4)}`, { runtime: "claude" });
  const source = await createChannel(server.id, `${label}-src-${randomUUID().slice(0, 4)}`, undefined, "channel");
  const elsewhere = await createChannel(server.id, `${label}-x-${randomUUID().slice(0, 4)}`, undefined, "channel");
  const otherServerRoom = await createChannel(otherServer.id, `${label}-o-${randomUUID().slice(0, 4)}`, undefined, "channel");
  for (const channel of [source, elsewhere]) {
    await addHuman(channel.id, owner.id);
    await addAgent(channel.id, agent.id);
  }
  await addHuman(otherServerRoom.id, otherOwner.id);
  await db.insert(serverMembers).values({ serverId: server.id, userId: otherOwner.id, role: "member" }).onConflictDoNothing();
  const parent = await createMessage(source.id, "user", owner.id, "thread parent");
  const [thread] = await db.insert(channels).values({ serverId: server.id, name: `thread-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: parent.id }).returning();
  const [task] = await db.insert(tasks).values({ channelId: source.id, taskNumber: 1, title: "a task", createdByType: "user", createdById: owner.id }).returning();
  const [taskConversation] = await db.insert(channels).values({ serverId: server.id, name: `task-${randomUUID().slice(0, 8)}`, type: "task", taskId: task!.id, parentChannelId: source.id }).returning();
  const dm = (await findOrCreateDM(server.id, owner.id, agent.id))!;
  return { owner, server, otherServer, agent, foreignAgent, source, elsewhere, otherServerRoom, thread: thread!, taskConversation: taskConversation!, dm };
}

/** A card row as a writer that holds `locked` would leave it (or NULL, as an older server). */
async function insertCard(input: {
  serverId: string; channelId: string; agentId: string; actionType?: string;
  payload?: Record<string, unknown>; metadataAction?: Record<string, unknown>;
  root: "writer" | "null"; locked?: ReadonlyArray<{ serverId: string; channelId: string }>;
}): Promise<string> {
  const db = getDb();
  const actionType = input.actionType ?? "channel:create";
  const action = input.metadataAction ?? { type: actionType, name: "x" };
  const [message] = await db.insert(messages).values({
    channelId: input.channelId, senderType: "agent", senderId: input.agentId, content: "card", messageType: "chat",
    actionMetadata: { kind: "action-card", action, state: "prepared" },
  }).returning();
  const [card] = await db.insert(actionCards).values({
    serverId: input.serverId, messageId: message!.id, requesterAgentId: input.agentId, actionType,
    payload: input.payload ?? action, state: "prepared",
    rootChannelId: input.root === "writer" ? actionCardRootForInsertSql(sql`${message!.channelId}::uuid`, input.locked ?? []) : null,
  }).returning();
  return card!.id;
}

async function rootOf(cardId: string): Promise<string | null> {
  const [row] = await getDb().select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.id, cardId));
  return row!.root;
}

test("each writer stores the carrier's root: the channel, a thread's and a task's parent, a DM; a server-built card in a channel stores none", async ({ app: _app }) => {
  const w = await seedWorld("root-writers");
  const post = async (targetChannelId: string) => (await prepareActionCard({
    serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId, agentAuthored: true,
    action: { type: "channel:create", name: `room-${randomUUID().slice(0, 6)}`, visibility: "public" },
  })).messageId;
  const rootByMessage = async (messageId: string) =>
    (await getDb().select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.messageId, messageId)))[0]!.root;
  assert.equal(await rootByMessage(await post(w.source.id)), w.source.id, "a channel");
  assert.equal(await rootByMessage(await post(w.thread.id)), w.source.id, "a thread: its parent message's channel");
  assert.equal(await rootByMessage(await post(w.taskConversation.id)), w.source.id, "a task conversation: its parent channel");
  assert.equal(await rootByMessage(await post(w.dm.id)), w.dm.id, "a DM");
  const serverBuilt = async (channelId: string) => (await postServerBuiltActionCard({
    serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, channelId,
    action: { type: "channel:create", name: `sb-${randomUUID().slice(0, 6)}`, visibility: "public" },
  })).messageId;
  assert.equal(await rootByMessage(await serverBuilt(w.dm.id)), w.dm.id, "server-built (no conversion lock) in a DM");
  assert.equal(await rootByMessage(await serverBuilt(w.source.id)), null, "server-built in a channel: no lock held, so unknown");
  // The seat-request writers pass no lock either (their carrier is a DM): the same rule.
  const [unlocked] = (await getDb().execute(sql`SELECT ${actionCardRootForInsertSql(sql`${w.source.id}::uuid`, [])} AS "root"`)).rows as Array<{ root: string | null }>;
  assert.equal(unlocked!.root, null);
});

test("an add_member card posted in A naming B takes A's and B's conversion locks, each under its own server, in one order", async ({ app: _app }) => {
  const w = await seedWorld("root-locks");
  const events: Array<{ serverId: string; resourceKey: string; mode: string }> = [];
  setServerResourceLockProbeForTest((event) => {
    if (event.phase === "acquired" && event.namespace === CHANNEL_CONVERSION_LOCK_NAMESPACE) events.push(event);
  });
  try {
    const card = await prepareActionCard({
      serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.thread.id, agentAuthored: true,
      action: { type: "channel:add_member", channel: w.elsewhere.id, agents: [w.agent.id] },
    });
    const keys = events.filter((event) => event.mode === "shared").map((event) => `${event.serverId}:${event.resourceKey}`);
    const root = `${w.server.id}:${w.source.id}`;
    const named = `${w.server.id}:${w.elsewhere.id}`;
    assert.ok(keys.includes(root), "the carrier's root (the thread's parent channel)");
    assert.ok(keys.includes(named), "the named channel");
    assert.ok(keys.indexOf(root) < keys.indexOf(named) === root < named, "one global order");
    const [row] = await getDb().select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.messageId, card.messageId));
    assert.equal(row!.root, w.source.id);
  } finally {
    setServerResourceLockProbeForTest(null);
  }
  // A root is written only for a (server, channel) pair the writer locked: a
  // lock taken under another server's key (a cross-server agent's) does not count.
  const wrongKey = await insertCard({ serverId: w.otherServer.id, channelId: w.source.id, agentId: w.foreignAgent.id, root: "writer", locked: [{ serverId: w.otherServer.id, channelId: w.source.id }] });
  assert.equal(await rootOf(wrongKey), null);
  const rightKey = await insertCard({ serverId: w.otherServer.id, channelId: w.source.id, agentId: w.foreignAgent.id, root: "writer", locked: [{ serverId: w.server.id, channelId: w.source.id }] });
  assert.equal(await rootOf(rightKey), w.source.id, "a cross-server card, locked under the channel's server");
  const ordered = await getDb().transaction((tx) => lockActionCardConversionScopes(tx, [
    { serverId: w.server.id, channelId: w.source.id }, null, { serverId: w.server.id, channelId: w.source.id }, { serverId: w.otherServer.id, channelId: w.otherServerRoom.id },
  ]));
  assert.equal(ordered.length, 2, "deduplicated");
});

test("the indexed freeze finds exactly the cards the old one did, before and after the backfill, and each once", async ({ app: _app }) => {
  const w = await seedWorld("root-parity");
  const S = w.source.id;
  const lockS = [{ serverId: w.server.id, channelId: S }];
  const lockX = [{ serverId: w.server.id, channelId: w.elsewhere.id }];
  const ids = {
    inSource: await insertCard({ serverId: w.server.id, channelId: S, agentId: w.agent.id, root: "writer", locked: lockS }),
    inThread: await insertCard({ serverId: w.server.id, channelId: w.thread.id, agentId: w.agent.id, root: "writer", locked: lockS }),
    taskOnly: await insertCard({ serverId: w.server.id, channelId: w.taskConversation.id, agentId: w.agent.id, root: "writer", locked: lockS }),
    legacyNull: await insertCard({ serverId: w.server.id, channelId: S, agentId: w.agent.id, root: "null" }),
    crossServer: await insertCard({ serverId: w.otherServer.id, channelId: S, agentId: w.foreignAgent.id, root: "writer", locked: lockS }),
    crossServerNull: await insertCard({ serverId: w.otherServer.id, channelId: w.thread.id, agentId: w.foreignAgent.id, root: "null" }),
    // Posted in X naming S, its payload naming no channel: found by the metadata.
    namesSourceNoPayload: await insertCard({
      serverId: w.server.id, channelId: w.elsewhere.id, agentId: w.agent.id, actionType: "channel:add_member", root: "writer", locked: lockX,
      metadataAction: { type: "channel:add_member", channel: S, agents: [w.agent.id] }, payload: { type: "channel:add_member", agents: [w.agent.id] },
    }),
    // Posted in S naming S: matches two branches, found once.
    namesItself: await insertCard({
      serverId: w.server.id, channelId: S, agentId: w.agent.id, actionType: "channel:add_member", root: "writer", locked: lockS,
      metadataAction: { type: "channel:add_member", channel: S, agents: [w.agent.id] },
    }),
    // A task card naming S matches by its metadata (the add_member branch), not by its carrier.
    taskNamesSource: await insertCard({
      serverId: w.server.id, channelId: w.taskConversation.id, agentId: w.agent.id, actionType: "channel:add_member", root: "writer", locked: lockS,
      metadataAction: { type: "channel:add_member", channel: S, agents: [w.agent.id] },
    }),
    inElsewhere: await insertCard({ serverId: w.server.id, channelId: w.elsewhere.id, agentId: w.agent.id, root: "writer", locked: lockX }),
    inDm: await insertCard({ serverId: w.server.id, channelId: w.dm.id, agentId: w.agent.id, root: "writer" }),
  };
  assert.equal(await rootOf(ids.taskOnly), S, "a task card keeps its parent's root");
  assert.equal(await rootOf(ids.inDm), w.dm.id);
  const scopes = [S, w.elsewhere.id, w.thread.id, w.taskConversation.id, w.dm.id, w.otherServerRoom.id];
  await assertSameScope(scopes, "before the backfill");
  const found = new Set(await newScope(S));
  for (const key of ["inSource", "inThread", "taskOnly", "legacyNull", "crossServer", "crossServerNull", "namesSourceNoPayload", "namesItself", "taskNamesSource"] as const) {
    assert.ok(found.has(ids[key]), `${key} is frozen with S`);
  }
  for (const key of ["inElsewhere", "inDm"] as const) assert.ok(!found.has(ids[key]), `${key} is not`);

  const result = await backfillActionCardRoots(getDb(), { batchSize: 3 });
  assert.equal(result.skipped, 0);
  assert.equal(await rootOf(ids.legacyNull), S, "the backfill fills a settled card in, under the lock");
  assert.equal(await rootOf(ids.crossServerNull), S, "and a cross-server one, by the channel's server");
  await assertSameScope(scopes, "after the backfill");
});

test("a conversion start clears its channel's roots before anything moves; a carrier moved afterwards is still found by its new root's freeze", async ({ app: _app }) => {
  const w = await seedWorld("root-clear");
  const S = w.source.id;
  const lockS = [{ serverId: w.server.id, channelId: S }];
  const inThread = await insertCard({ serverId: w.server.id, channelId: w.thread.id, agentId: w.agent.id, root: "writer", locked: lockS });
  const inElsewhere = await insertCard({ serverId: w.server.id, channelId: w.elsewhere.id, agentId: w.agent.id, root: "writer", locked: [{ serverId: w.server.id, channelId: w.elsewhere.id }] });
  await startChannelToJointConversion({ serverId: w.server.id, sourceChannelId: S, createdByUserId: w.owner.id, mode: "fenced" });
  assert.equal(await rootOf(inThread), null, "cleared by the start");
  assert.equal(await rootOf(inElsewhere), w.elsewhere.id, "another channel's root is untouched");
  // The conversion moves the thread under another channel's message.
  const newParent = await createMessage(w.elsewhere.id, "user", w.owner.id, "moved here");
  await getDb().update(channels).set({ parentMessageId: newParent.id }).where(eq(channels.id, w.thread.id));
  assert.ok((await newScope(w.elsewhere.id)).includes(inThread), "the new root's freeze finds it");
  await assertSameScope([S, w.elsewhere.id], "after the move");
});

test("no root is written while a conversion of it is active: not by a writer during an online move (a task card included), not by the backfill", async ({ app: _app }) => {
  const w = await seedWorld("root-active");
  const S = w.source.id;
  const legacy = await insertCard({ serverId: w.server.id, channelId: w.thread.id, agentId: w.agent.id, root: "null" });
  const job = await startChannelToJointConversion({ serverId: w.server.id, sourceChannelId: S, createdByUserId: w.owner.id, mode: "online" });
  const [stored] = await getDb().select({ status: sql<string>`status`, phase: sql<string>`phase` }).from(sql`channel_conversion_jobs`).where(sql`id = ${job.id}`);
  assert.ok(stored && ["pending", "running"].includes(stored.status), `an active online move (${stored?.status}/${stored?.phase})`);
  const card = await prepareActionCard({
    serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.taskConversation.id, agentAuthored: true,
    action: { type: "channel:create", name: `during-${randomUUID().slice(0, 6)}`, visibility: "public" },
  });
  const [row] = await getDb().select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.messageId, card.messageId));
  assert.equal(row!.root, null, "a task card posted during the online move: unknown");
  await backfillActionCardRoots(getDb());
  assert.equal(await rootOf(legacy), null, "the backfill leaves it while the conversion is active");
});

test("a backfill batch that cannot get a root's conversion lock is skipped, not written", async ({ app: _app }) => {
  const w = await seedWorld("root-skip");
  const legacy = await insertCard({ serverId: w.server.id, channelId: w.source.id, agentId: w.agent.id, root: "null" });
  setServerResourceLockProbeForTest((event) => {
    if (event.phase === "arrival" && event.namespace === CHANNEL_CONVERSION_LOCK_NAMESPACE && event.resourceKey === w.source.id) {
      throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    }
  });
  try {
    const result = await backfillActionCardRoots(getDb());
    assert.ok(result.skipped >= 1);
  } finally {
    setServerResourceLockProbeForTest(null);
  }
  assert.equal(await rootOf(legacy), null);
  await backfillActionCardRoots(getDb());
  assert.equal(await rootOf(legacy), w.source.id, "the next run fills it in");
});
