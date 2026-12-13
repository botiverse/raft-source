// filterActionCardsWritableByUser (services/actionCardsService.ts): the page-wide
// read of assertActionCardWritableByUser for "To answer" (#triage:#654). It must
// answer exactly what the single check answers, card by card, for every kind of
// conversation and reader, and in a number of queries that does not grow with
// the page (the single check ran ~10-15 per card).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { actionCards, channelHumans, channels, jointChannels, jointChannelServers, messages, tasks } from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { seedBoundGuest, seedStrayGuestChannelRow } from "../test/guestFixture";
import { jointHumanReadFixture } from "../test/jointHumanReadFixture";
import { ActionCardError, assertActionCardWritableByUser, filterActionCardsWritableByUser, type ActionCardWritableCandidate } from "./actionCardsService";
import { createAgent } from "./agentService";
import { openOrCreateAgentLounge } from "./agentLoungeService";
import * as channelService from "./channelService";
import { createChannel, getOrCreateThread } from "./channelService";
import { resolveChannelActorContext } from "../lib/channelActorPermissions";
import { asServerId } from "@botiverse/raft-shared";
import { personLocalConversationId, personLocalConversationIds } from "./messageResourceAccess";
import { addMember } from "./serverService";
import { prepareJointHumanMembershipMirror } from "./jointHumanMembershipMirror";

type PgliteLike = { query: (...args: unknown[]) => Promise<unknown> };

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

/** The single check, as "To answer" called it per card before the batch: a refusal is "no", anything else throws. */
async function single(card: ActionCardWritableCandidate, serverId: string, userId: string): Promise<boolean> {
  try {
    await assertActionCardWritableByUser({ messageId: card.messageId, channelId: card.carrier.id, serverId, userId, executor: getDb() });
    return true;
  } catch (err) {
    if (err instanceof ActionCardError) return false;
    throw err;
  }
}

const QUESTIONS = [{ id: "q", kind: "single", text: "Which?", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }];

async function world(input: Parameters<typeof jointHumanReadFixture>[0]) {
  const x = await jointHumanReadFixture(input);
  const { db, seed } = input;
  // Anchor the Joint thread and task conversation as posting does (the parent message names its thread, the task its
  // conversation), so their projections resolve (listActiveJointThreadProjectionRows' identity anchor).
  const [jointThread, jointTask] = x.children;
  await db.update(messages).set({ threadId: jointThread!.storage.id }).where(eq(messages.id, jointThread!.storage.parentMessageId!));
  await db.update(tasks).set({ conversationChannelId: jointTask!.storage.id }).where(eq(tasks.id, jointTask!.storage.taskId!));
  const member = await seed.human();
  const outsider = await seed.human();
  const boundGuest = await seed.human();
  const elsewhereGuest = await seed.human();
  for (const human of [member, outsider, boundGuest, elsewhereGuest]) await addMember(x.a.id, human.id);
  const agent = await createAgent(x.a.id, `batch-asker-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const label = () => randomUUID().slice(0, 8);

  const pub = await createChannel(x.a.id, `pub-${label()}`, undefined, "channel");
  const priv = await createChannel(x.a.id, `priv-${label()}`, undefined, "private");
  const archived = await createChannel(x.a.id, `old-${label()}`, undefined, "channel");
  for (const channel of [pub, priv, archived]) await db.insert(channelHumans).values({ channelId: channel.id, userId: member.id, role: "member" });
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, archived.id));
  const [dm] = await db.insert(channels).values({ serverId: x.a.id, name: `dm-${label()}`, type: "dm" }).returning();
  await db.insert(channelHumans).values({ channelId: dm!.id, userId: member.id, role: "member" });
  const pubParent = await db.insert(messages).values({ channelId: pub.id, senderType: "user", senderId: member.id, content: "parent" }).returning();
  const pubThread = { type: "thread" as const, ...await getOrCreateThread(pubParent[0]!.id, member.id, "user") };
  const privParent = await db.insert(messages).values({ channelId: priv.id, senderType: "user", senderId: member.id, content: "parent" }).returning();
  const privThread = { type: "thread" as const, ...await getOrCreateThread(privParent[0]!.id, member.id, "user") };
  const [task] = await db.insert(tasks).values({ channelId: pub.id, taskNumber: 7, title: "a task", createdByType: "user", createdById: member.id }).returning();
  const [taskConversation] = await db.insert(channels).values({ serverId: x.a.id, name: `task-${label()}`, type: "task", parentChannelId: pub.id, taskId: task!.id }).returning();
  const lounge = (await openOrCreateAgentLounge(x.a.id, agent.id)).channel;
  const bPub = await createChannel(x.b.id, `bpub-${label()}`, undefined, "channel");
  await db.insert(channelHumans).values({ channelId: bPub.id, userId: x.peer.id, role: "member" });
  await seedBoundGuest({ serverId: x.a.id, userId: boundGuest.id, channelId: pub.id });
  await seedBoundGuest({ serverId: x.a.id, userId: elsewhereGuest.id });
  // A stray row outside its bound channel (older data) grants a Guest nothing.
  await seedStrayGuestChannelRow({ channelId: priv.id, userId: elsewhereGuest.id });
  await seedStrayGuestChannelRow({ channelId: pub.id, userId: elsewhereGuest.id });

  const [jointCanonical] = await db.select().from(channels).where(eq(channels.id, x.joint.jointChannel.canonicalChannelId));
  const carriers = {
    pub, priv, archived, dm: dm!, pubThread, privThread, taskConversation: taskConversation!, lounge, bPub,
    joint: jointCanonical!, jointThread: x.children[0]!.storage, jointTask: x.children[1]!.storage,
  };
  const cards: ActionCardWritableCandidate[] = [];
  const card = async (carrier: { id: string; serverId: string; type: string }, serverId: string, actionType: string, payload: unknown, requester: { agentId: string } | { userId: string }) => {
    const [message] = await db.insert(messages).values({ channelId: carrier.id, senderType: "agent", senderId: agent.id, content: "card" }).returning();
    await db.insert(actionCards).values({
      serverId, messageId: message!.id, actionType, payload, state: "prepared",
      ...("agentId" in requester ? { requesterAgentId: requester.agentId } : { requesterUserId: requester.userId }),
    });
    cards.push({ messageId: message!.id, serverId, actionType, payload, requesterUserId: "userId" in requester ? requester.userId : null, carrier: { id: carrier.id, serverId: carrier.serverId, type: carrier.type } });
  };
  const ask = (addressee: unknown) => ({ type: "question:ask", ref: "batch", questions: QUESTIONS, addressee });
  const toUser = (human: { id: string; name: string }) => ({ kind: "user", userId: human.id, handle: human.name });
  const seedCards = async (carrier: { id: string; serverId: string; type: string }) => {
    const home = carrier.serverId === x.b.id ? x.b.id : x.a.id;
    const other = home === x.a.id ? x.b.id : x.a.id;
    await card(carrier, home, "question:ask", ask({ kind: "anyone" }), { agentId: agent.id });
    await card(carrier, home, "question:ask", ask(toUser(member)), { agentId: agent.id });
    await card(carrier, home, "question:ask", ask(toUser(x.peer)), { agentId: agent.id });
    await card(carrier, home, "request:prepare", { type: "request:prepare", addressee: toUser(member), note: "please" }, { agentId: agent.id });
    await card(carrier, home, "request:prepare", { type: "request:prepare", addressee: toUser(x.peer), note: "please" }, { agentId: agent.id });
    // Own cards: a person's request, answered by the other person only.
    await card(carrier, home, "question:ask", ask({ kind: "anyone" }), { userId: member.id });
    await card(carrier, home, "request:prepare", { type: "request:prepare", addressee: { kind: "anyone" }, note: "mine" }, { userId: x.peer.id });
    // Cross-server target: the card acts on the other server.
    await card(carrier, other, "question:ask", ask({ kind: "anyone" }), { agentId: agent.id });
    await card(carrier, other, "request:prepare", { type: "request:prepare", addressee: toUser(x.peer), note: "there" }, { agentId: agent.id });
  };
  for (const carrier of Object.values(carriers)) await seedCards(carrier);

  const readers: Array<[string, string, string]> = [
    ["A owner", x.a.id, x.owner.id],
    ["A member + joint member", x.a.id, x.peer.id],
    ["A member", x.a.id, member.id],
    ["A non-member", x.a.id, outsider.id],
    ["A guest in its bound channel", x.a.id, boundGuest.id],
    ["A guest bound elsewhere", x.a.id, elsewhereGuest.id],
    ["B owner", x.b.id, x.owner.id],
    ["B member + joint member", x.b.id, x.peer.id],
    ["B stranger to B", x.b.id, member.id],
  ];
  return { ...x, carriers, cards, readers, member, card, ask, agent };
}

async function assertParity(cards: ActionCardWritableCandidate[], readers: Array<[string, string, string]>): Promise<number> {
  let allowed = 0;
  for (const [name, serverId, userId] of readers) {
    const expected: string[] = [];
    for (const card of cards) if (await single(card, serverId, userId)) expected.push(card.messageId);
    const batch = await filterActionCardsWritableByUser(cards, { serverId, userId });
    assert.deepEqual(cards.filter((card) => batch.has(card.messageId)).map((card) => card.messageId), expected, `${name}: the batch answers as the single check`);
    allowed += expected.length;
  }
  return allowed;
}

test("the batch answers exactly what assertActionCardWritableByUser answers, card by card, for every conversation kind and reader", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const allowed = await assertParity(w.cards, w.readers);
  // Not a vacuous match: some cards are writable, most are not.
  assert.ok(allowed > 10 && allowed < w.cards.length * w.readers.length / 2, `writable pairs: ${allowed}`);

  // The Joint thread's root projection on B disconnected (its own projection stays active): the checks still agree.
  await db.update(jointChannelServers).set({ status: "disconnected" })
    .where(and(eq(jointChannelServers.jointChannelId, w.joint.jointChannel.id), eq(jointChannelServers.serverId, w.b.id)));
  const jointCarriers = new Set([w.carriers.joint.id, w.carriers.jointThread.id, w.carriers.jointTask.id]);
  await assertParity(w.cards.filter((card) => jointCarriers.has(card.carrier.id)), w.readers);
});

// One person on both servers of a Joint channel, a Guest on at least one: a Guest operates only in its bound
// channel on the server where it is a Guest (#wg-rbac), whichever server it reads from and whichever server the
// card acts on. Cards carried on one server act on the other (Joint channel, thread and task conversation), beside
// ordinary cards on each server; stray channel rows outside the bound channel (older data) grant nothing.
type CrossGuestVariant = { name: string; onA: "guest-joint" | "guest-pub" | "member"; onB: "guest" | "member" };
const CROSS_GUEST_VARIANTS: CrossGuestVariant[] = [
  { name: "Guest on A (bound to the Joint host projection) and Guest on B (bound to its own channel)", onA: "guest-joint", onB: "guest" },
  { name: "Guest on A (bound to an ordinary channel) and Guest on B", onA: "guest-pub", onB: "guest" },
  { name: "Guest on A (bound to the Joint host projection), member of B", onA: "guest-joint", onB: "member" },
  { name: "Guest on A (bound to an ordinary channel), member of B", onA: "guest-pub", onB: "member" },
  { name: "member of A, Guest on B", onA: "member", onB: "guest" },
];

for (const variant of CROSS_GUEST_VARIANTS) {
  test(`cross-server Guest: ${variant.name}: the batch answers as the single check, card by card`, async ({ db, seed }) => {
    const w = await world({ db, seed });
    const guest = await seed.human();
    // A's own face of the Joint channel (its host projection; the carrier is the canonical storage channel).
    const hostFace = w.joint.channel.id;
    const bHome = await createChannel(w.b.id, `bhome-${randomUUID().slice(0, 8)}`, undefined, "private");
    if (variant.onA === "member") await addMember(w.a.id, guest.id);
    else await seedBoundGuest({ serverId: w.a.id, userId: guest.id, channelId: variant.onA === "guest-joint" ? hostFace : w.carriers.pub.id });
    if (variant.onB === "member") await addMember(w.b.id, guest.id);
    else await seedBoundGuest({ serverId: w.b.id, userId: guest.id, channelId: bHome.id });
    // Stray rows outside the bound channel, on each server: in the ordinary channels and in the Joint faces.
    for (const channelId of [w.carriers.pub.id, w.carriers.priv.id, hostFace, w.carriers.joint.id, w.carriers.bPub.id, w.target.id, bHome.id]) {
      await seedStrayGuestChannelRow({ channelId, userId: guest.id });
    }
    // A Joint member through each face it may join by: A's host projection (a member of A, or a Guest bound to it)
    // and B's (a member of B). A Guest bound elsewhere on both servers is no Joint member.
    const entries = [
      ...(variant.onA !== "guest-pub" ? [hostFace] : []),
      ...(variant.onB === "member" ? [w.target.id] : []),
    ];
    if (entries.length > 0) {
      await db.transaction(async (tx) => {
        const mirror = await prepareJointHumanMembershipMirror(tx, { channelIds: entries }, "join");
        await mirror.apply([guest.id], { actorUserId: w.owner.id });
      });
    }

    // Cards for this person on every carrier kind, acting on each server: a request (no type authority, a Guest may
    // answer it in its bound channel) and a question to them (a Guest never answers questions).
    const toGuest = { kind: "user", userId: guest.id, handle: guest.name };
    const carriers = [
      w.carriers.joint, w.carriers.jointThread, w.carriers.jointTask, w.carriers.pub, w.carriers.priv, w.carriers.pubThread,
      w.carriers.bPub, { id: bHome.id, serverId: bHome.serverId, type: bHome.type },
    ];
    const before = w.cards.length;
    for (const carrier of carriers) {
      for (const target of [w.a.id, w.b.id]) {
        await w.card(carrier, target, "request:prepare", { type: "request:prepare", addressee: toGuest, note: "for the guest" }, { agentId: w.agent.id });
        await w.card(carrier, target, "request:prepare", { type: "request:prepare", addressee: { kind: "anyone" }, note: "anyone" }, { userId: w.member.id });
        await w.card(carrier, target, "question:ask", w.ask(toGuest), { agentId: w.agent.id });
      }
    }
    const guestCards = w.cards.slice(before);
    const readers: Array<[string, string, string]> = [
      [`${variant.name}, reading on A`, w.a.id, guest.id],
      [`${variant.name}, reading on B`, w.b.id, guest.id],
    ];
    // Every card of the world (all conversation kinds) and the ones for this person, from both servers.
    await assertParity(w.cards, readers);

    // Where it is a Guest, only cards whose authority channel there is the bound one are its, from either server;
    // and not a vacuous match: as a Guest it answers some cards and is refused others.
    const boundCarriers = {
      [w.a.id]: variant.onA === "guest-joint" ? [w.carriers.joint.id] : variant.onA === "guest-pub" ? [w.carriers.pub.id, w.carriers.pubThread.id] : null,
      [w.b.id]: variant.onB === "guest" ? [bHome.id] : null,
    };
    let asGuestAllowed = 0;
    let asGuestRefused = 0;
    for (const [, serverId, userId] of readers) {
      const batch = await filterActionCardsWritableByUser(guestCards, { serverId, userId });
      for (const card of guestCards) {
        const bound = boundCarriers[card.serverId];
        if (!bound) continue;
        if (batch.has(card.messageId)) {
          asGuestAllowed += 1;
          assert.ok(bound.includes(card.carrier.id), "a Guest answers only in its bound channel");
        } else asGuestRefused += 1;
      }
    }
    assert.ok(asGuestAllowed > 0 && asGuestRefused > 0, `as a Guest: ${asGuestAllowed} answered, ${asGuestRefused} refused`);
  });
}

/** The Joint conversation (joint_channels row) whose canonical storage is `canonicalChannelId`. */
async function jointOf(db: ReturnType<typeof getDb>, canonicalChannelId: string): Promise<string> {
  const [joint] = await db.select({ id: jointChannels.id }).from(jointChannels).where(eq(jointChannels.canonicalChannelId, canonicalChannelId));
  return joint!.id;
}

// The rule "a Guest operates only in its bound channel" is decided nowhere else only when the conversation a Guest
// sees through (visibility) and the one that holds the card's authority disagree, which consistent data never has
// (above, every Guest path is refused before it: visibility, guestJointRefused, a storage channel's null context).
// Here A's face of the Joint thread is projected under the Guest's bound channel (A's Joint host projection), while
// its parent_message_id names a message in A's private channel, where the Guest holds a stray row: the Guest sees
// the thread (canUserAccessChannel follows the projection) but its authority channel is the private one
// (resolveThreadParent follows parent_message_id), where the Guest is a channel member and not bound.
test("guest bound-channel rule (only reachable with inconsistent projection data): a Guest member of a non-bound authority channel is refused, by the batch as by the single check", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const guest = await seed.human();
  const hostFace = w.joint.channel.id;
  await seedBoundGuest({ serverId: w.a.id, userId: guest.id, channelId: hostFace });
  await db.transaction(async (tx) => {
    const mirror = await prepareJointHumanMembershipMirror(tx, { channelIds: [hostFace] }, "join");
    await mirror.apply([guest.id], { actorUserId: w.owner.id });
  });
  await seedStrayGuestChannelRow({ channelId: w.carriers.priv.id, userId: guest.id });
  const [privMessage] = await db.insert(messages).values({ channelId: w.carriers.priv.id, senderType: "user", senderId: w.member.id, content: "elsewhere" }).returning();
  const [inconsistent] = await db.insert(channels).values({ serverId: w.a.id, name: `jthread-a-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: privMessage!.id }).returning();
  await db.insert(jointChannelServers).values({
    jointChannelId: await jointOf(db, w.carriers.jointThread.id), serverId: w.a.id, localChannelId: inconsistent!.id, role: "host", status: "active",
  });
  const before = w.cards.length;
  const request = { type: "request:prepare", addressee: { kind: "anyone" }, note: "please" };
  // Control: the same request in the bound channel's own conversation (the Joint channel, acting on A) is the Guest's.
  await w.card(w.carriers.joint, w.a.id, "request:prepare", request, { agentId: w.agent.id });
  await w.card({ id: inconsistent!.id, serverId: w.a.id, type: "thread" }, w.a.id, "request:prepare", request, { agentId: w.agent.id });
  const [control, decisive] = w.cards.slice(before);

  // Each step but the rule passes: the Guest sees the thread, and its authority channel is the private one, where
  // the Guest is a channel member.
  assert.ok(await channelService.canUserAccessChannel(inconsistent!.id, guest.id, asServerId(w.a.id)), "the Guest sees the thread through the projection");
  assert.equal(await channelService.getChannelMembershipAuthorityChannelId(inconsistent!.id), w.carriers.priv.id);
  const context = await resolveChannelActorContext(w.a.id, w.carriers.priv.id, "user", guest.id, db);
  assert.equal(context?.serverRole, "guest");
  assert.equal(context?.isChannelMember, true, "the stray row makes the Guest a member of the authority channel");

  assert.equal(await single(control!, w.a.id, guest.id), true, "the Guest answers in its bound channel");
  assert.equal(await single(decisive!, w.a.id, guest.id), false, "the single check refuses outside the bound channel");
  const batch = await filterActionCardsWritableByUser([control!, decisive!], { serverId: w.a.id, userId: guest.id });
  assert.deepEqual([batch.has(control!.messageId), batch.has(decisive!.messageId)], [true, false], "the batch refuses outside the bound channel");
  await assertParity(w.cards, [["Guest of A bound to the Joint host projection", w.a.id, guest.id]]);
});

// The fixture's Joint thread and task conversation are projected on B only; here A holds its own faces of them too
// (as the host's projections), so personLocalConversationId resolves A's face for an A reader (projection.localServerId
// === serverId) and the authority channel is A's Joint host projection. A's Joint members then answer them from A.
test("with A-side projections of the Joint thread and task conversation, A's Joint members answer their cards from A, and the batch answers as the single check", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const hostFace = w.joint.channel.id;
  const label = () => randomUUID().slice(0, 8);
  const [aThread, aTask] = await db.insert(channels).values([
    { serverId: w.a.id, name: `jthread-a-${label()}`, type: "thread", parentChannelId: hostFace },
    { serverId: w.a.id, name: `jtask-a-${label()}`, type: "task", parentChannelId: hostFace, taskId: w.carriers.jointTask.taskId },
  ]).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: await jointOf(db, w.carriers.jointThread.id), serverId: w.a.id, localChannelId: aThread!.id, role: "host", status: "active" },
    { jointChannelId: await jointOf(db, w.carriers.jointTask.id), serverId: w.a.id, localChannelId: aTask!.id, role: "host", status: "active" },
  ]);
  const jointChildren = [w.carriers.jointThread, w.carriers.jointTask];
  // personLocalConversationId keeps a carrier of the reader's own server as it is (the canonical storage on A); the
  // card check's resolveActionCardLocalChannelId reads the Joint projection first, so it resolves A's faces.
  assert.deepEqual(await personLocalConversationIds(jointChildren, w.a.id), jointChildren.map((carrier) => carrier.id));
  assert.deepEqual(await personLocalConversationIds(jointChildren, w.b.id), [w.children[0]!.local.id, w.children[1]!.local.id]);
  assert.equal(await channelService.getChannelMembershipAuthorityChannelId(aThread!.id), hostFace);
  assert.equal(await channelService.getChannelMembershipAuthorityChannelId(aTask!.id), hostFace);

  await assertParity(w.cards, w.readers);
  // A's Joint member (x.peer) answers, from A, cards in the Joint thread and task conversation acting on A.
  const childCards = w.cards.filter((card) => card.serverId === w.a.id && (card.carrier.id === w.carriers.jointThread.id || card.carrier.id === w.carriers.jointTask.id));
  const answered = await filterActionCardsWritableByUser(childCards, { serverId: w.a.id, userId: w.peer.id });
  for (const carrier of jointChildren) {
    const mine = childCards.filter((card) => card.carrier.id === carrier.id && answered.has(card.messageId));
    assert.ok(mine.length > 0, `A's Joint member answers ${carrier.type} cards from A`);
    for (const card of mine) assert.equal(await single(card, w.a.id, w.peer.id), true);
  }
});

// filterUserAccessibleChannelIds resolves task conversations through their parent channels in one batch, for every
// caller: it answers what canUserAccessChannel answers per channel, for a task conversation under a public, a private
// and a Joint parent (A's host projection, B's participant face, and the Joint's own task conversation), for
// members and non-members of the parent, Joint members and not, and Guests.
test("filterUserAccessibleChannelIds answers task conversations as canUserAccessChannel: public, private and Joint parents", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const hostFace = w.joint.channel.id;
  const taskUnder = async (serverId: string, parentChannelId: string, taskNumber: number) => {
    const [task] = await db.insert(tasks).values({ channelId: parentChannelId, taskNumber, title: `task ${taskNumber}`, createdByType: "user", createdById: w.owner.id }).returning();
    const [conversation] = await db.insert(channels).values({ serverId, name: `task-${randomUUID().slice(0, 8)}`, type: "task", parentChannelId, taskId: task!.id }).returning();
    return conversation!.id;
  };
  const conversations = {
    publicParent: w.carriers.taskConversation.id,
    privateParent: await taskUnder(w.a.id, w.carriers.priv.id, 21),
    jointHostParent: await taskUnder(w.a.id, hostFace, 22),
    jointParticipantParent: await taskUnder(w.b.id, w.target.id, 23),
    jointTaskOnA: w.carriers.jointTask.id,
    jointTaskOnB: w.children[1]!.local.id,
  };
  // A Guest of A bound to the Joint host projection and a Joint member; a Guest of B (a participant face is never a
  // Guest's way in); a member of B who is no Joint member.
  const jointGuest = await seed.human();
  await seedBoundGuest({ serverId: w.a.id, userId: jointGuest.id, channelId: hostFace });
  await db.transaction(async (tx) => {
    const mirror = await prepareJointHumanMembershipMirror(tx, { channelIds: [hostFace] }, "join");
    await mirror.apply([jointGuest.id], { actorUserId: w.owner.id });
  });
  const bGuest = await seed.human();
  await seedBoundGuest({ serverId: w.b.id, userId: bGuest.id, channelId: w.target.id });
  const bOutsider = await seed.human();
  await addMember(w.b.id, bOutsider.id);
  const readers: Array<[string, string, string]> = [
    ...w.readers,
    ["A Guest bound to the Joint host projection, Joint member", w.a.id, jointGuest.id],
    ["B Guest bound to the Joint participant face", w.b.id, bGuest.id],
    ["B member, no Joint member", w.b.id, bOutsider.id],
  ];
  const ids = Object.values(conversations);
  const answers = new Map(ids.map((id) => [id, new Set<boolean>()]));
  for (const [name, serverId, userId] of readers) {
    const batch = await channelService.filterUserAccessibleChannelIds(ids, userId, asServerId(serverId), { executor: db });
    const single = new Set<string>();
    for (const id of ids) if (await channelService.canUserAccessChannel(id, userId, asServerId(serverId), { executor: db })) single.add(id);
    assert.deepEqual([...batch].sort(), [...single].sort(), `${name}: the batch answers as canUserAccessChannel`);
    for (const id of ids) answers.get(id)!.add(single.has(id));
  }
  // Not vacuous: each parent kind is visible to some reader and hidden from another. The Joint's own task
  // conversation (canonical storage on A, its parent the Joint's storage channel) is read through a projection,
  // never directly: hidden from every reader, by both reads.
  for (const [kind, id] of Object.entries(conversations)) {
    assert.deepEqual([...answers.get(id)!].sort(), kind === "jointTaskOnA" ? [false] : [false, true], `${kind}: answers reached`);
  }
  // The cases named: a private parent's member sees its task conversation and a non-member does not; on the Joint
  // host projection a Joint member and its bound Guest see it and an A member outside the Joint does not.
  const sees = async (id: string, serverId: string, userId: string) =>
    (await channelService.filterUserAccessibleChannelIds([id], userId, asServerId(serverId), { executor: db })).has(id);
  const reader = (name: string) => readers.find(([n]) => n === name)!;
  const [, , member] = reader("A member");
  const [, , outsider] = reader("A non-member");
  assert.deepEqual([await sees(conversations.privateParent, w.a.id, member), await sees(conversations.privateParent, w.a.id, outsider)], [true, false]);
  assert.deepEqual([
    await sees(conversations.jointHostParent, w.a.id, w.peer.id), await sees(conversations.jointHostParent, w.a.id, jointGuest.id),
    await sees(conversations.jointHostParent, w.a.id, outsider),
  ], [true, true, false]);
  assert.deepEqual([
    await sees(conversations.jointParticipantParent, w.b.id, w.peer.id), await sees(conversations.jointParticipantParent, w.b.id, bGuest.id),
    await sees(conversations.jointParticipantParent, w.b.id, bOutsider.id),
  ], [true, false, false]);
});

test("personLocalConversationIds answers what personLocalConversationId answers, per carrier", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const carriers = Object.values(w.carriers).map((channel) => ({ id: channel.id, serverId: channel.serverId, type: channel.type }));
  for (const serverId of [w.a.id, w.b.id]) {
    const expected = [];
    for (const carrier of carriers) expected.push(await personLocalConversationId(carrier, serverId));
    assert.deepEqual(await personLocalConversationIds(carriers, serverId), expected);
    assert.ok(expected.filter(Boolean).length > 0);
  }
  // The fixture's Joint thread and task conversation resolve to B's faces (the rows above exercise them).
  const onB = await personLocalConversationIds([w.carriers.jointThread, w.carriers.jointTask], w.b.id);
  assert.deepEqual(onB, [w.children[0]!.local.id, w.children[1]!.local.id]);
});

/** Upper bounds on the batch's queries: the measured counts plus a small margin. */
const QUERY_BOUND = { twoCarriers: 20, everyCarrier: 50, locals: 6 };

test("the batch's queries do not grow with the page: 2 cards and 40 take the same number", async ({ db, seed }) => {
  const w = await world({ db, seed });
  const kinds = Object.values(w.carriers);
  // The same carriers and target servers in each page (a target server the reader belongs to is one actor-context
  // resolution); only the number of cards differs. 1: one card per (carrier, target server); 9: every card seeded.
  const page = (perCarrier: number) => kinds.flatMap((carrier) => {
    const pool = w.cards.filter((card) => card.carrier.id === carrier.id).slice(0, 9);
    return perCarrier === 1 ? [...new Map(pool.map((card) => [card.serverId, card])).values()] : pool;
  });
  // 20 more open cards in each of two carriers, so a page of 40 distinct cards exists.
  for (const carrier of [w.carriers.pub, w.carriers.jointThread]) {
    for (let i = 0; i < 20; i++) await w.card(carrier, w.a.id, "question:ask", w.ask({ kind: "anyone" }), { agentId: w.agent.id });
  }
  const twoKinds = (size: number) => {
    const pools = [w.carriers.pub.id, w.carriers.jointThread.id].map((id) => w.cards.filter((card) => card.carrier.id === id).slice(9));
    return Array.from({ length: size }, (_, i) => pools[i % 2]![Math.floor(i / 2)]!);
  };
  for (const [, serverId, userId] of w.readers) {
    const two = await countQueries(() => filterActionCardsWritableByUser(twoKinds(2), { serverId, userId }));
    // 40 distinct cards over the same two carriers.
    const forty = await countQueries(() => filterActionCardsWritableByUser(twoKinds(40), { serverId, userId }));
    assert.equal(forty.queries, two.queries, `${userId} on ${serverId}: 2 cards ${two.queries} queries, 40 cards ${forty.queries}`);
    // Bounded both ways, so a counter that stops seeing queries cannot pass at 0 == 0 (measured: 3-14).
    assert.ok(two.queries > 0 && two.queries <= QUERY_BOUND.twoCarriers, `2 carriers: ${two.queries} queries`);
    const small = await countQueries(() => filterActionCardsWritableByUser(page(1), { serverId, userId }));
    const large = await countQueries(() => filterActionCardsWritableByUser(page(9), { serverId, userId }));
    assert.equal(large.queries, small.queries, `${userId} on ${serverId}: ${page(1).length} cards ${small.queries} queries, ${page(9).length} cards ${large.queries}`);
    // Measured: 4-41 (every carrier kind, both target servers).
    assert.ok(small.queries > 0 && small.queries <= QUERY_BOUND.everyCarrier, `every carrier: ${small.queries} queries`);
    const locals = await countQueries(() => personLocalConversationIds(page(1).map((card) => card.carrier), serverId));
    const manyLocals = await countQueries(() => personLocalConversationIds(page(9).map((card) => card.carrier), serverId));
    assert.equal(manyLocals.queries, locals.queries);
    // Measured: 3-4 (own-server carriers need none; one projection read for threads, one for the rest).
    assert.ok(locals.queries > 0 && locals.queries <= QUERY_BOUND.locals, `personLocalConversationIds: ${locals.queries} queries`);
  }
});
