// Step 0-C part 2 of the Feishu bridge plan (#botiverse-raft-IM-bridge:#67): a message's external
// @ is resolved for the provider the outbound selector picks, on that provider's active bindings
// only, whether or not a send runtime is installed in this process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { getDb, type DatabaseExecutor } from "../db/index";
import {
  externalActorProjections,
  externalAddressabilityProjections,
  externalChannelBindings,
  externalMentionFacts,
  externalOutboundDeliveries,
  messages,
  servers,
} from "../db/schema";
import { dbTest } from "../test/integration/dbTest";
import { seedExternalOutboundRoutingBinding } from "../test/externalOutboundRoutingBinding";
import { recordAudience, seedJointSlackCardEditPair, seedSlackCardEditPair } from "../test/slackCardEditFixture";
import { selectOrdinaryMessageOutboundProvider } from "./externalDeliveryOutboxService";
import { broadcastAndDeliver, recordOrdinaryMessageExternalMentionFacts } from "./messageService";
import { withChannelDelivery } from "../test/orchestratorStub";

const test = dbTest.extend<{ caseDatabase: void }>({
  caseDatabase: [async ({ db }, use) => { void db; await use(); }, { auto: true }],
});

type Pair = Awaited<ReturnType<typeof seedSlackCardEditPair>>;

type Authority = Pick<Pair, "registration" | "install" | "binding">;

/** A Slack member with `handle`, addressable on `authority`'s binding (memberRevision 1: its first audience). */
async function memberOn(authority: Authority, handle = "ada.lovelace") {
  const now = Date.now();
  const [actor] = await getDb().insert(externalActorProjections).values({
    provider: "slack", appRegistrationId: authority.registration.id, installId: authority.install.id,
    workspaceId: authority.install.providerAuthorityId, externalActorId: `U_${randomUUID().slice(0, 8)}`, displayName: handle,
    handles: [handle], actorKind: "human", state: "active", deactivated: false, projectionRevision: 1,
    observedAt: new Date(now - 60_000),
  }).returning();
  await getDb().insert(externalAddressabilityProjections).values({
    projectionId: actor!.id, provider: "slack", appRegistrationId: authority.registration.id, installId: authority.install.id,
    workspaceId: authority.install.providerAuthorityId, connectionEpoch: authority.install.connectionEpoch,
    bindingId: authority.binding.id, bindingEpoch: authority.binding.bindingEpoch,
    conversationId: authority.binding.providerConversationId, memberRevision: 1, contextRevision: 1, state: "active",
    observedAt: new Date(now - 60_000), expiresAt: new Date(now + 60 * 60_000),
  });
  return actor!;
}

/** A Slack pair with a matched audience and one addressable Slack member, `@ada-lovelace`. */
async function slackPairWithMember() {
  const pair = await seedSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}` });
  await recordAudience(pair, "matched");
  return { pair, actor: await memberOn(pair) };
}

type Seeded = Awaited<ReturnType<typeof slackPairWithMember>>;

async function sendWithMention({ pair, actor }: Seeded, options: {
  sender?: "owner" | "agent";
  more?: { id: string; name: string }[];
} = {}) {
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as any;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as any;
  const agent = options.sender === "agent";
  const more = options.more ?? [];
  return broadcastAndDeliver(io, orchestrator, {
    channelId: pair.channel.id,
    senderType: agent ? "agent" : "user",
    senderId: agent ? pair.agent.id : pair.owner.id,
    senderName: agent ? pair.agent.name : pair.owner.name,
    content: `hi @ada-lovelace ${more.map((mention) => `@${mention.name}`).join(" ")} can you check`,
    mentions: [{ type: "external", id: actor.id, name: "ada-lovelace" },
      ...more.map((mention) => ({ type: "external" as const, ...mention }))],
  });
}

async function factsFor(executor: DatabaseExecutor, messageId: string) {
  return executor.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, messageId));
}

class Rollback extends Error {}

test("a Slack-only pair with no send runtime installed still saves the external mention, and nothing is enqueued here", async () => {
  const seeded = await slackPairWithMember();
  const sent = await sendWithMention(seeded);
  const facts = await factsFor(getDb(), sent.id);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.projectionId, seeded.actor.id);
  assert.equal(facts[0]!.provider, "slack");
  assert.ok(((sent.mentions ?? []) as { type: string }[]).some((mention) => mention.type === "external"));
  assert.equal((await getDb().select().from(externalOutboundDeliveries)
    .where(eq(externalOutboundDeliveries.sourceMessageId, sent.id))).length, 0);
});

for (const stateReason of ["provider_bot_removed", "manager_paused"]) {
  test(`a paused pair (${stateReason}): the message is committed, with no external mention fact`, async () => {
    const seeded = await slackPairWithMember();
    await getDb().update(externalChannelBindings).set({ state: "paused", stateReason })
      .where(eq(externalChannelBindings.id, seeded.pair.binding.id));
    const sent = await sendWithMention(seeded);
    assert.equal((await getDb().select().from(messages).where(eq(messages.id, sent.id))).length, 1);
    assert.equal((await factsFor(getDb(), sent.id)).length, 0);
  });
}

test("bindings of two providers on the channel: the message is committed, with no external mention fact", async () => {
  const seeded = await slackPairWithMember();
  await assert.rejects(getDb().transaction(async (executor) => {
    // A real Feishu registration, tenant install and binding (migration 0851 admits them), in a
    // transaction that rolls back.
    await seedExternalOutboundRoutingBinding(executor, {
      serverId: seeded.pair.server.id, channelId: seeded.pair.channel.id, ownerId: seeded.pair.owner.id, provider: "feishu",
    });
    assert.equal((await selectOrdinaryMessageOutboundProvider({
      executor, requestedChannelId: seeded.pair.channel.id, messageChannelId: seeded.pair.channel.id,
    })).kind, "ambiguous");
    const sent = await sendWithMention(seeded);
    assert.equal((await executor.select().from(messages).where(eq(messages.id, sent.id))).length, 1);
    assert.equal((await factsFor(executor, sent.id)).length, 0);
    throw new Rollback();
  }), Rollback);
});

test("only a selected provider resolves, and only on that provider's bindings", async () => {
  const seeded = await slackPairWithMember();
  const [message] = await getDb().insert(messages).values({
    channelId: seeded.pair.channel.id, senderType: "user", senderId: seeded.pair.owner.id, content: "hi", messageType: "chat",
  }).returning();
  const mentions = [{ type: "external" as const, id: seeded.actor.id, name: "ada-lovelace" }];
  const record = (selection: Parameters<typeof recordOrdinaryMessageExternalMentionFacts>[0]["selection"]) =>
    recordOrdinaryMessageExternalMentionFacts({
      executor: getDb(), message: message!, requestedChannelId: seeded.pair.channel.id, mentions, selection,
    });
  assert.deepEqual(await record({ kind: "none" }), []);
  assert.deepEqual(await record({ kind: "ambiguous", providers: ["feishu", "slack"] }), []);
  const scope = { serverId: seeded.pair.server.id, bindingChannelId: seeded.pair.channel.id };
  // A provider the pair's binding is not for, or another server's coordinates, find no binding.
  assert.deepEqual(await record({ kind: "selected", provider: "feishu", ...scope }), []);
  assert.deepEqual(await record({ kind: "selected", provider: "slack", ...scope, serverId: randomUUID() }), []);
  assert.equal((await factsFor(getDb(), message!.id)).length, 0);
  assert.deepEqual(await record({ kind: "selected", provider: "slack", ...scope }), [
    { type: "external", id: seeded.actor.id, name: "ada-lovelace" },
  ]);
  assert.equal((await factsFor(getDb(), message!.id)).length, 1);
});

test("only the binding in the server the selection was made in records the mention", async () => {
  const seeded = await slackPairWithMember();
  const { pair } = seeded;
  // Another server's binding row naming this same channel (the table's server and channel
  // references are independent), active, audience matched, with a member of its own.
  const [other] = await getDb().insert(servers).values({
    name: "Elsewhere", slug: `elsewhere-${randomUUID().slice(0, 8)}`, ownerId: pair.owner.id,
  }).returning();
  const stray = await seedExternalOutboundRoutingBinding(getDb(), {
    serverId: other!.id, channelId: pair.channel.id, ownerId: pair.owner.id, provider: "slack",
  });
  await recordAudience({ db: pair.db, binding: stray.binding }, "matched");
  const strayMember = await memberOn(stray, "grace.hopper");

  const sent = await sendWithMention(seeded, { more: [{ id: strayMember.id, name: "grace-hopper" }] });
  const facts = await factsFor(getDb(), sent.id);
  // Before: both bindings on the channel resolved, one fact each.
  assert.deepEqual(facts.map((fact) => [fact.bindingId, fact.projectionId]), [[pair.binding.id, seeded.actor.id]]);
});

for (const pairRole of ["host", "participant"] as const) {
  test(`a Joint channel's ${pairRole} projection: ${pairRole === "host" ? "the mention is recorded on the host's local binding" : "the message is committed with no external mention fact"}`, async () => {
    const pair = await seedJointSlackCardEditPair(getDb(), { providerAppId: `A_${randomUUID().slice(0, 8)}`, pairRole });
    const actor = await memberOn(pair);
    // The pair's agent posts through its own server's projection (a joint post is an agent's or a member's of that server).
    const sent = await sendWithMention({ pair, actor }, { sender: "agent" });
    assert.equal((await getDb().select().from(messages).where(eq(messages.id, sent.id))).length, 1);
    const facts = await factsFor(getDb(), sent.id);
    if (pairRole === "host") {
      assert.deepEqual(facts.map((fact) => [fact.bindingId, fact.projectionId]), [[pair.binding.id, actor.id]]);
    } else {
      assert.equal(facts.length, 0);
    }
  });
}
