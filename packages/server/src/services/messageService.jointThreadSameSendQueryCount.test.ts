import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agents, channelAgents, channelHumans, channels, inboxNotificationFacts, jointChannels, jointChannelServers, jointMembershipDepartures, jointMembershipRemovals, messages, serverMembers, servers, users } from "../db/schema";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { createJointThreadMemberProjectionResolver, getActiveJointThreadProjectionsByCanonicalThread, getJointThreadProjectionForMember } from "./channelService";
import { recordInboxFactsForPersistedMessages } from "./messageService";

/**
 * #triage:#861 (prod 12-15 07:16, trace 6e171ecc): an agent's reply in a Joint
 * thread with 7 projections spent 13.6 s in thread_follows.same_send_candidates
 * under the per-Joint lock. For every projection, each same-send receiver was
 * resolved to its first member projection by re-reading the projection list
 * and checking membership projection by projection: projections² × receivers
 * statements. The facts step must grow at most linearly in the projections.
 */

type PgliteLike = {
  query: (...args: unknown[]) => Promise<unknown>;
  transaction: <T>(fn: (tx: PgliteLike) => Promise<T>, ...rest: unknown[]) => Promise<T>;
};

function queryCounter() {
  const client = (getDb() as unknown as { $client: PgliteLike }).$client;
  const originalQuery = client.query.bind(client);
  const originalTransaction = client.transaction.bind(client);
  const counter = { count: 0 };
  client.query = ((...args: unknown[]) => {
    counter.count += 1;
    return originalQuery(...args);
  }) as PgliteLike["query"];
  client.transaction = (async <T,>(fn: (tx: PgliteLike) => Promise<T>, ...rest: unknown[]) => {
    return originalTransaction(async (tx: PgliteLike) => {
      const originalTxQuery = tx.query.bind(tx);
      tx.query = ((...args: unknown[]) => {
        counter.count += 1;
        return originalTxQuery(...args);
      }) as PgliteLike["query"];
      return fn(tx);
    }, ...rest);
  }) as PgliteLike["transaction"];
  return {
    counter,
    restore: () => {
      client.query = originalQuery;
      client.transaction = originalTransaction;
    },
  };
}

/**
 * A Joint channel on `projectionCount` servers with a thread under it. The
 * sending Agent, two mentioned people and a mentioned Agent are members of the
 * last server's face only, so finding their member projection walks every
 * projection before it. The parent's author has since left the Joint but is
 * still a member of every server: each projection counts them as a candidate
 * and finds no member projection at all.
 */
async function seedJointThread(projectionCount: number) {
  const db = getDb();
  const tag = randomUUID().slice(0, 8);
  const newUser = async (name: string) => (await db.insert(users).values({
    email: `${name}-${tag}@test.com`,
    name: `${name}${tag}`,
    passwordHash: "x",
    emailVerified: true,
  }).returning())[0]!;
  const owners: Array<typeof users.$inferSelect> = [];
  for (let i = 0; i < projectionCount; i++) owners.push(await newUser(`owner${i}`));
  const parentAuthor = await newUser("parentauthor");
  const mentionedA = await newUser("mentioneda");
  const mentionedB = await newUser("mentionedb");
  const serverRows: Array<typeof servers.$inferSelect> = [];
  for (let i = 0; i < projectionCount; i++) {
    serverRows.push((await db.insert(servers).values({ name: `S${i} ${tag}`, slug: `s${i}-${tag}`, ownerId: owners[i]!.id }).returning())[0]!);
  }
  const last = projectionCount - 1;
  await db.insert(serverMembers).values([
    ...serverRows.map((server, i) => ({ serverId: server.id, userId: owners[i]!.id, role: "owner" as const })),
    ...serverRows.map((server) => ({ serverId: server.id, userId: parentAuthor.id, role: "member" as const })),
    { serverId: serverRows[last]!.id, userId: mentionedA.id, role: "member" as const },
    { serverId: serverRows[last]!.id, userId: mentionedB.id, role: "member" as const },
  ]);
  const [sender] = await db.insert(agents).values({ serverId: serverRows[last]!.id, name: `Sender${tag}`, status: "active" }).returning();
  const [mentionedAgent] = await db.insert(agents).values({ serverId: serverRows[last]!.id, name: `Mentioned${tag}`, status: "active" }).returning();

  const [canonicalParent] = await db.insert(channels).values({ serverId: serverRows[0]!.id, name: `cp-${tag}`, type: "joint" }).returning();
  const localParents: Array<typeof channels.$inferSelect> = [];
  for (let i = 0; i < projectionCount; i++) {
    localParents.push((await db.insert(channels).values({ serverId: serverRows[i]!.id, name: `lp${i}-${tag}`, type: "joint" }).returning())[0]!);
  }
  const [parentJoint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonicalParent!.id,
    createdByServerId: serverRows[0]!.id,
    createdByUserId: owners[0]!.id,
  }).returning();
  const joinedAt = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i));
  await db.insert(jointChannelServers).values(localParents.map((channel, i) => ({
    jointChannelId: parentJoint!.id,
    serverId: serverRows[i]!.id,
    localChannelId: channel.id,
    role: i === 0 ? "host" as const : "participant" as const,
    status: "active" as const,
    joinedByUserId: owners[i]!.id,
    joinedAt: joinedAt(i),
  })));
  await db.insert(channelHumans).values([
    ...localParents.map((channel, i) => ({ channelId: channel.id, userId: owners[i]!.id })),
    { channelId: localParents[last]!.id, userId: mentionedA.id },
    { channelId: localParents[last]!.id, userId: mentionedB.id },
  ]);
  await db.insert(channelAgents).values([
    { channelId: localParents[last]!.id, agentId: sender!.id },
    { channelId: localParents[last]!.id, agentId: mentionedAgent!.id },
  ]);

  const [parentMessage] = await db.insert(messages).values({
    channelId: canonicalParent!.id,
    senderType: "user",
    senderId: parentAuthor.id,
    content: "joint parent",
  }).returning();
  const [canonicalThread] = await db.insert(channels).values({
    serverId: serverRows[0]!.id,
    name: `ct-${tag}`,
    type: "thread",
    parentMessageId: parentMessage!.id,
  }).returning();
  await db.update(messages).set({ threadId: canonicalThread!.id }).where(eq(messages.id, parentMessage!.id));
  const localThreads: Array<typeof channels.$inferSelect> = [];
  for (let i = 0; i < projectionCount; i++) {
    localThreads.push((await db.insert(channels).values({ serverId: serverRows[i]!.id, name: `lt${i}-${tag}`, type: "thread" }).returning())[0]!);
  }
  const [threadJoint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonicalThread!.id,
    createdByServerId: serverRows[0]!.id,
    createdByUserId: owners[0]!.id,
  }).returning();
  await db.insert(jointChannelServers).values(localThreads.map((channel, i) => ({
    jointChannelId: threadJoint!.id,
    serverId: serverRows[i]!.id,
    localChannelId: channel.id,
    role: i === 0 ? "host" as const : "participant" as const,
    status: "active" as const,
    joinedByUserId: owners[i]!.id,
    joinedAt: joinedAt(i),
  })));
  await fillJointMembersFromChannelHumans();

  const projections = await getActiveJointThreadProjectionsByCanonicalThread(canonicalThread!.id);
  assert.equal(projections.length, projectionCount);
  const senderProjection = projections.find((projection) => projection.localThreadChannelId === localThreads[last]!.id)!;
  const [reply] = await db.insert(messages).values({
    channelId: canonicalThread!.id,
    senderType: "agent",
    senderId: sender!.id,
    content: "joint thread reply",
  }).returning();
  return {
    reply: reply!,
    senderProjection,
    mentions: [
      { type: "user" as const, id: mentionedA.id, name: mentionedA.name },
      { type: "user" as const, id: mentionedB.id, name: mentionedB.name },
      { type: "agent" as const, id: mentionedAgent!.id, name: mentionedAgent!.name },
    ],
    parentAuthorId: parentAuthor.id,
    canonicalThreadId: canonicalThread!.id,
    lastFace: { jointChannelId: parentJoint!.id, serverId: serverRows[last]!.id, localChannelId: localParents[last]!.id },
    owners: owners.map((owner) => ({ type: "user" as const, id: owner.id })),
    receivers: [
      { type: "agent" as const, id: sender!.id },
      { type: "user" as const, id: mentionedA.id },
      { type: "user" as const, id: mentionedB.id },
      { type: "agent" as const, id: mentionedAgent!.id },
    ],
    lastLocalThreadId: localThreads[last]!.id,
  };
}

async function countFactQueries(projectionCount: number): Promise<number> {
  const seeded = await seedJointThread(projectionCount);
  const { counter, restore } = queryCounter();
  try {
    await recordInboxFactsForPersistedMessages([seeded.reply], {
      inboxFactPolicy: { mode: "record", producer: "test.joint_thread_same_send_query_count", reason: "query count" },
      jointThreadProjection: seeded.senderProjection,
      targetVisibleMentionsByMessageId: new Map([[seeded.reply.id, seeded.mentions]]),
    });
  } finally {
    restore();
  }
  // Behavior: every same-send receiver gets its fact on the one face it is a member of.
  const facts = await getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, seeded.reply.id));
  for (const receiver of seeded.receivers) {
    const own = facts.filter((fact) => fact.receiverType === receiver.type && fact.receiverId === receiver.id);
    assert.deepEqual(own.map((fact) => fact.sourceChannelId), [seeded.lastLocalThreadId], `${receiver.type}:${receiver.id} gets one fact on the last face`);
  }
  assert.equal(facts.some((fact) => fact.receiverId === seeded.parentAuthorId), false, "a parent author who left the Joint gets no fact");
  return counter.count;
}

test("joint-thread same-send facts grow linearly, not quadratically, in the thread's projections", async ({ db: _db }) => {
  const q2 = await countFactQueries(2);
  const q4 = await countFactQueries(4);
  const q6 = await countFactQueries(6);
  const firstStep = q4 - q2;
  const secondStep = q6 - q4;
  // Linear growth: each two more projections cost the same (77/127/177 with
  // one resolver per send). The former per-projection, per-receiver walk over
  // every face cost 133/305/533: each step 56 statements more than the last.
  assert.ok(
    secondStep - firstStep <= 4,
    `statements for 2/4/6 projections: ${q2}/${q4}/${q6} (steps ${firstStep}, ${secondStep}); the step must not grow with the projection count`,
  );
});

test("the send's member resolver answers as getJointThreadProjectionForMember does", async ({ db: _db }) => {
  const seeded = await seedJointThread(3);
  // Members of any face and of none, before and after a pending Joint removal.
  const actors = [...seeded.receivers, ...seeded.owners, { type: "user" as const, id: seeded.parentAuthorId }];
  const assertResolverMatches = async (state: string) => {
    const resolve = createJointThreadMemberProjectionResolver(await getActiveJointThreadProjectionsByCanonicalThread(seeded.canonicalThreadId));
    for (const actor of actors) {
      assert.deepEqual(
        (await resolve(actor.type, actor.id))?.localThreadChannelId ?? null,
        (await getJointThreadProjectionForMember(seeded.canonicalThreadId, actor.type, actor.id))?.localThreadChannelId ?? null,
        `${state}: ${actor.type}:${actor.id}`,
      );
    }
  };
  await assertResolverMatches("active");
  const [departure] = await getDb().insert(jointMembershipDepartures).values(seeded.lastFace).returning();
  const [removedUser, removedAgent] = [seeded.receivers[1]!, seeded.receivers[3]!];
  await getDb().insert(jointMembershipRemovals).values([
    { departureId: departure!.id, userId: removedUser.id },
    { departureId: departure!.id, agentId: removedAgent.id },
  ]);
  assert.equal(await getJointThreadProjectionForMember(seeded.canonicalThreadId, removedUser.type, removedUser.id), null);
  assert.equal(await getJointThreadProjectionForMember(seeded.canonicalThreadId, removedAgent.type, removedAgent.id), null);
  await assertResolverMatches("pending removal");
});
