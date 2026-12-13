// #botiverse-raft-IM-bridge:#81 ③, Feishu → Raft: a person's reaction in the paired Feishu group shows on the Raft
// message the reacted-to Feishu message is linked to, by that person (an external member), and goes when they take it
// back; as Slack's do (external reaction state, never a Raft reaction, so nothing is sent back to Feishu). Every case
// starts from a callback signed and encrypted the way Feishu sends it, through the real callback handler, and runs
// the real inbound runtime against the fake Feishu server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  externalAddressabilityProjections,
  externalChannelBindings,
  externalIngressDiscardReceipts,
  externalInboundEvents,
  externalMessageLinks,
  externalReactionCommands,
  externalReactionFacts,
  featureFlags,
  feishuIngressEvents,
  messages,
  users,
} from "../db/schema";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { withChannelDelivery } from "../test/orchestratorStub";
import { __resetOrdinaryMessageOutboundAuthorizationResolverForTests } from "./externalDeliveryOutboxService";
import { __resetExternalReactionCommandHandlerForTests, installExternalReactionCommandHandler } from "./externalReactionCommandRuntime";
import { enqueueFeishuReactionAggregateTransition } from "./externalReactionSyncService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuChat, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuInboundWorker } from "./feishuBridgeInboundWorker";
import { feishuSharedInboundDependencies } from "./feishuBridgeInboundRuntime";
import { __setExternalInboundEventRowLockHookForTests, processExternalInboundEventOnce } from "./externalInboundWorkerService";
import { createFeishuBridgeOutboundRuntime, type FeishuBridgeOutboundRuntime } from "./feishuBridgeOutboundRuntime";
import { FEISHU_MEMBER_SYNC_WINDOW_SECONDS } from "./feishuBridgeMemberSync";
import { FEISHU_THREAD_ROOT_WAIT_MS } from "./feishuBridgeThreadRootWaits";
import { broadcastAndDeliver, getMessageContext } from "./messageService";

const CHAT = "oc_reactin01";
const ALICE = "ou_alice0001";
const BOB = "ou_bob00001";
const CAROL = "ou_carol0001";

let fake: FakeFeishuServer;
let chat: FakeFeishuChat;
let runtimes: FeishuBridgeOutboundRuntime[] = [];
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  chat = {
    chatId: CHAT, name: "Reactions group", external: false, chatType: "private", chatMode: "group",
    members: [
      { openId: ALICE, name: "Alice", tenantKey: "" },
      { openId: BOB, name: "Bob", tenantKey: "" },
    ],
  };
  for (const member of chat.members) member.tenantKey = fake.app.tenantKey;
  fake.addChat(chat);
  resetFeishuCredentialRateLimitForTests();
  // Raft reactions go to Feishu through this handler: an inbound reaction must never reach it.
  installExternalReactionCommandHandler("feishu", enqueueFeishuReactionAggregateTransition);
});
afterEach(async () => {
  __setExternalInboundEventRowLockHookForTests(null);
  __resetExternalReactionCommandHandlerForTests();
  for (const runtime of runtimes) await runtime.stop();
  runtimes = [];
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  await fake.close();
});

const om = () => `om_${randomUUID().replace(/-/gu, "")}`;
let clockMs = 1_800_000_000_000;
/** An action_time later than any before it. */
const later = () => (clockMs += 1_000);

interface Setup {
  h: FeishuInboundHarness;
  /** A Raft message sent to the group by the real sender, and its Feishu message id. */
  raftMessage: typeof messages.$inferSelect;
  feishuMessageId: string;
  react(input: { messageId?: string; emojiType?: string; operation?: "add" | "remove"; openId?: string; actionTimeMs?: number; eventId?: string;
    operatorType?: "user" | "app" }): ReturnType<FeishuInboundHarness["deliver"]>;
  /** The reactions Raft shows on a message: emoji, count and who. */
  reactionsOn(messageId: string): Promise<Array<{ emoji: string; count: number; reactorNames: string[] }>>;
  text(input: { messageId?: string; text: string; rootId?: string; openId?: string }): Promise<string>;
}

async function setup(seed: Parameters<typeof createFeishuInboundHarness>[0], db: Parameters<typeof createFeishuInboundHarness>[1]): Promise<Setup> {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const runtime = createFeishuBridgeOutboundRuntime({
    db, api, tokens: h.runtime.tokens, reconciliationKey: "feishu-reaction-inbound-test", now: h.now, manualTicks: true,
  });
  runtime.start();
  runtimes.push(runtime);
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const [owner] = await db.select().from(users).where(eq(users.id, h.ownerId));
  const raftMessage = await broadcastAndDeliver(io, orchestrator, {
    channelId: h.channelId, content: "react to me", senderType: "user", senderId: h.ownerId, senderName: owner!.name,
  });
  for (let round = 0; round < 4; round += 1) await runtime.runOnce();
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, raftMessage.id));
  assert.equal(link?.outcomeState, "accepted", "the Raft message reached Feishu");
  const feishuMessageId = link.providerMessageId!;
  return {
    h,
    raftMessage,
    feishuMessageId,
    react: (input) => h.deliver(h.sender.reaction({
      messageId: input.messageId ?? feishuMessageId,
      emojiType: input.emojiType ?? "THUMBSUP",
      operation: input.operation ?? "add",
      operatorType: input.operatorType ?? "user",
      ...(input.operatorType === "app" ? {} : { operatorOpenId: input.openId ?? ALICE }),
      actionTimeMs: input.actionTimeMs ?? later(),
    }, input.eventId ? { eventId: input.eventId } : {})),
    async reactionsOn(messageId) {
      const context = await getMessageContext(messageId, 0, 0);
      const target = context?.messages.find((message) => message.id === messageId);
      assert.ok(target, "the message is readable");
      return (target.reactions ?? []).map((reaction) => ({ emoji: reaction.emoji, count: reaction.count, reactorNames: reaction.reactorNames }));
    },
    async text(input) {
      const messageId = input.messageId ?? om();
      const result = await h.deliver(h.sender.messageReceived({
        messageId, chatId: CHAT, senderOpenId: input.openId ?? BOB, content: { text: input.text },
        ...(input.rootId ? { rootId: input.rootId } : {}),
      }));
      assert.equal(result.outcome, "accepted");
      return messageId;
    },
  };
}

async function raftMessageOf(db: FeishuInboundHarness["db"], providerMessageId: string): Promise<string> {
  const [link] = await db.select().from(externalMessageLinks).where(and(
    eq(externalMessageLinks.provider, "feishu"), eq(externalMessageLinks.providerMessageId, providerMessageId),
  ));
  assert.ok(link, "the Feishu message is linked to a Raft message");
  return link.raftMessageId;
}

test("a person's THUMBSUP on a Raft message shows as 👍 by them, taking it back removes it, and nothing is sent back to Feishu", async ({ seed, db }) => {
  const s = await setup(seed, db);
  // Alice has never written in the group: the reaction's hand-off lists the members first.
  assert.equal((await db.select().from(externalAddressabilityProjections)).length, 0);
  const eventId = `ev_${randomUUID()}`;
  assert.equal((await s.react({ eventId })).outcome, "accepted");
  // Stored under the chat of the message it is on; the message id stays in the sealed event.
  const [stored] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, eventId));
  assert.deepEqual([stored!.eventType, stored!.chatId, stored!.providerMessageId], ["im.message.reaction.created_v1", CHAT, null]);
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👍", count: 1, reactorNames: ["Alice"] }]);
  assert.deepEqual(s.h.reactionsCommitted, [s.raftMessage.id], "open clients are told");
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([shared!.provider, shared!.payloadSchemaVersion, shared!.status, shared!.encryptedPayload], ["feishu", 5, "committed", null]);

  await s.react({ operation: "remove" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), []);
  assert.deepEqual(s.h.reactionsCommitted, [s.raftMessage.id, s.raftMessage.id]);
  // Shown in Raft only: no Raft reaction, so no reaction command to Feishu and no request to it.
  assert.deepEqual(await db.select().from(externalReactionCommands), []);
  assert.deepEqual(fake.requests.filter((request) => request.route.startsWith("reaction_")), []);
});

test("added and taken back, delivered out of order: Feishu's action_time decides, so the reaction ends absent", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const addedAt = later();
  const removedAt = later();
  await s.react({ operation: "remove", actionTimeMs: removedAt });
  await s.react({ operation: "add", actionTimeMs: addedAt });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), []);
  const facts = await db.select().from(externalReactionFacts).orderBy(asc(externalReactionFacts.createdAt));
  assert.deepEqual(facts.map((fact) => [fact.operation, fact.outcome]), [["remove", "noop"], ["add", "stale"]]);
});

test("the bot's own reaction is dropped at the callback; a sticker Raft has no emoji for is dropped by the worker", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = `ev_${randomUUID()}`;
  const own = await s.react({ operatorType: "app", eventId });
  assert.deepEqual([own.status, own.outcome], [200, "discarded_app_reaction"]);
  const [receipt] = await db.select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.providerEventId, eventId));
  assert.equal(receipt?.outcomeReason, "provider_loop_suppressed");
  assert.equal((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, eventId))).length, 0);

  await s.react({ emojiType: "JIAYI" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), []);
  const [fact] = await db.select().from(externalReactionFacts);
  assert.deepEqual([fact!.outcome, fact!.providerReactionKey, fact!.canonicalEmoji], ["unsupported", "JIAYI", null]);
  assert.deepEqual(s.h.reactionsCommitted, []);
});

test("a reaction on a message the bridge never saw is dropped at the callback; the chat goes on", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = `ev_${randomUUID()}`;
  const unknown = await s.react({ messageId: om(), eventId });
  assert.deepEqual([unknown.status, unknown.outcome], [200, "discarded_reaction_target_unknown"]);
  const [receipt] = await db.select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.providerEventId, eventId));
  assert.deepEqual([receipt?.outcomeReason, receipt?.providerConversationId], ["conversation_unpaired", null]);
  const next = await s.text({ text: "still here" });
  await s.h.drain();
  assert.ok(await raftMessageOf(db, next));
});

test("a reaction on a Feishu message received with it waits for the message, then applies; a reply still waiting for its root holds nobody back", async ({ seed, db }) => {
  const s = await setup(seed, db);
  // Received together: the reaction is stored under the received message's chat and applied once it commits.
  const first = await s.text({ text: "first" });
  await s.react({ messageId: first, emojiType: "OK" });
  await s.h.drain();
  const firstRaft = await raftMessageOf(db, first);
  assert.deepEqual(await s.reactionsOn(firstRaft), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);

  // A reply whose root never arrives waits up to 10 minutes; a reaction on it waits for it, and neither holds back
  // the message after them.
  const reply = await s.text({ text: "orphan reply", rootId: om() });
  await s.react({ messageId: reply, emojiType: "HEART" });
  const after = await s.text({ text: "after them" });
  await s.h.drain();
  assert.ok(await raftMessageOf(db, after), "the next message is not held back");
  const reasons = (await db.select({ reason: externalInboundEvents.outcomeReason }).from(externalInboundEvents)
    .where(eq(externalInboundEvents.status, "queued"))).map((row) => row.reason).sort();
  assert.deepEqual(reasons, ["feishu_thread_root_waiting", "reaction_target_waiting"]);

  s.h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
  await s.h.drain();
  const replyRaft = await raftMessageOf(db, reply);
  s.h.advance(31_000);
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(replyRaft), [{ emoji: "❤️", count: 1, reactorNames: ["Alice"] }]);
  assert.equal((await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.status, "queued"))).length, 0);
});

test("a redelivered event (same event_id) is applied once", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = `ev_${randomUUID()}`;
  assert.equal((await s.react({ eventId })).outcome, "accepted");
  assert.equal((await s.react({ eventId })).outcome, "duplicate");
  await s.h.drain();
  assert.equal((await s.react({ eventId })).outcome, "duplicate", "also after it was handed off");
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👍", count: 1, reactorNames: ["Alice"] }]);
  assert.equal((await db.select().from(externalReactionFacts)).length, 1);
  assert.equal((await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId))).length, 1);
});

test("with feishu_bridge_v0 off a reaction waits in the inbox as a message does, and applies once it is back on", async ({ seed, db }) => {
  const s = await setup(seed, db);
  await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  const eventId = `ev_${randomUUID()}`;
  await s.react({ eventId });
  await s.h.drain();
  const [waiting] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, eventId));
  assert.deepEqual([waiting!.state, waiting!.outcomeReason], ["queued", "launch_disabled"]);
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), []);

  await db.update(featureFlags).set({ defaultEnabled: true }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  s.h.advance(31_000);
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👍", count: 1, reactorNames: ["Alice"] }]);
});

test("a reactor the member list does not show yet waits without holding back the chat, and applies once a later sync lists them", async ({ seed, db }) => {
  const s = await setup(seed, db);
  // Bob's first message syncs the members (Carol not among them yet): the pair's sync window is used.
  const hello = await s.text({ text: "hello" });
  await s.h.drain();
  assert.ok(await raftMessageOf(db, hello));
  chat.members.push({ openId: CAROL, name: "Carol", tenantKey: fake.app.tenantKey });
  await s.react({ openId: CAROL, emojiType: "PARTY" });
  const next = await s.text({ text: "next" });
  await s.h.drain();
  assert.ok(await raftMessageOf(db, next), "the next message is not held back");
  const [blocked] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.status, "queued"));
  assert.equal(blocked?.outcomeReason, "reaction_commit_blocked");
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), []);

  s.h.advance(FEISHU_MEMBER_SYNC_WINDOW_SECONDS * 1000 + 1_000);
  await s.h.inbound().maintainOnce();
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "🎉", count: 1, reactorNames: ["Carol"] }]);
});

test("a reaction on a message the worker dropped (another app's) is dropped at the callback, not kept waiting for a link that never comes", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const fromApp = om();
  const stored = await s.h.deliver(s.h.sender.messageReceived({ messageId: fromApp, chatId: CHAT, senderOpenId: "ou_otherapp1", senderType: "app", content: { text: "from another app" } }));
  assert.equal(stored.outcome, "accepted");
  await s.h.drain();
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, fromApp));
  assert.equal(row?.state, "discarded");
  const reaction = await s.react({ messageId: fromApp });
  assert.deepEqual([reaction.status, reaction.outcome], [200, "discarded_reaction_target_unknown"]);
  await s.h.drain();
  assert.equal((await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.status, "queued"))).length, 0);
});

test("a person who left the group can still take back their reaction; adding one needs them in the group", async ({ seed, db }) => {
  const s = await setup(seed, db);
  await s.react({ emojiType: "THUMBSUP" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👍", count: 1, reactorNames: ["Alice"] }]);
  // Alice leaves; the next member sync no longer lists her in the group.
  chat.members.splice(chat.members.findIndex((member) => member.openId === ALICE), 1);
  s.h.advance(FEISHU_MEMBER_SYNC_WINDOW_SECONDS * 1000 + 1_000);
  await s.h.inbound().maintainOnce();
  await s.h.drain();
  await s.react({ emojiType: "THUMBSUP", operation: "remove" });
  await s.react({ emojiType: "OK" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [], "her 👍 is gone, her 👌 is not shown");
});

/** A reaction handed to the shared queue by the inbox worker alone (not committed yet); Alice is listed first. */
async function handedOffReaction(s: Setup, db: FeishuInboundHarness["db"], emojiType: string): Promise<string> {
  await s.react({ emojiType: "OK" });
  await s.h.drain();
  const eventId = `ev_${randomUUID()}`;
  assert.equal((await s.react({ emojiType, eventId })).outcome, "accepted");
  const worker = createFeishuInboundWorker({ db, cipher: s.h.runtime.cipher, environment: "test", leaseOwner: "only-inbox", now: s.h.now });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  return eventId;
}

/**
 * The shared worker's pass on that reaction, with `between` run after it resolved the pair's current runtime and
 * before its commit transaction (a pause or unpair committing in that gap).
 */
async function commitWithChangeBetween(s: Setup, db: FeishuInboundHarness["db"], between: () => Promise<void>) {
  const real = feishuSharedInboundDependencies({
    db, cipher: s.h.runtime.cipher, environment: "test", api: s.h.runtime.api, tokens: s.h.runtime.tokens, now: s.h.now, claims: s.h.claims,
  });
  return processExternalInboundEventOnce({
    db, leaseOwner: "race", providerScope: "feishu",
    dependencies: {
      ...real,
      async resolveCurrentRuntime(request) {
        const runtime = await real.resolveCurrentRuntime(request);
        await between();
        return runtime;
      },
    },
  });
}

test("a reaction whose pair is paused between its authority check and its commit waits, and applies once resumed (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  const as = { serverId: s.h.serverId, requestingUserId: s.h.ownerId };
  const epoch = async () => (await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, s.h.bindingId)))[0]!.bindingEpoch;
  const result = await commitWithChangeBetween(s, db, async () => {
    await s.h.runtime.controlPlane.pause({ ...as, bindingId: s.h.bindingId, expectedBindingEpoch: await epoch() });
  });
  assert.deepEqual(result.kind === "blocked" ? result.reason : result.kind, "feishu_pair_paused");
  const [waiting] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([waiting?.status, waiting?.outcomeReason], ["queued", "feishu_pair_paused"]);
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);

  await s.h.runtime.controlPlane.resume({ ...as, bindingId: s.h.bindingId, expectedBindingEpoch: await epoch() });
  // The resumed pair's member listing (written for its new epoch) comes with the next member maintenance pass: the
  // sync window is per pair epoch, so no 30-minute wait.
  s.h.advance(61_000);
  await s.h.inbound().maintainOnce();
  await s.h.drain();
  assert.deepEqual((await s.reactionsOn(s.raftMessage.id)).map((reaction) => reaction.emoji).sort(), ["👌", "👍"].sort());
});

test("a reaction whose pair is removed between its authority check and its commit ends with the pair and is never shown (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  const result = await commitWithChangeBetween(s, db, async () => {
    const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, s.h.bindingId));
    await s.h.runtime.controlPlane.unpair({ serverId: s.h.serverId, requestingUserId: s.h.ownerId, bindingId: s.h.bindingId, expectedBindingEpoch: binding!.bindingEpoch });
  });
  assert.deepEqual(result.kind === "blocked" ? result.reason : result.kind, "binding_changed");
  const [ended] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([ended?.status, ended?.outcomeReason, ended?.encryptedPayload], ["revoked", "binding_changed", null]);
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);
});

test("a reaction whose payload expires between its claim and its commit ends dead, not shown (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  const result = await commitWithChangeBetween(s, db, async () => {
    await db.update(externalInboundEvents).set({ payloadExpiresAt: new Date(s.h.now().getTime() - 1) }).where(eq(externalInboundEvents.providerEventId, eventId));
  });
  assert.deepEqual(result.kind === "blocked" ? result.reason : result.kind, "payload_expired_before_canonical_commit");
  const [dead] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([dead?.status, dead?.outcomeReason], ["dead", "payload_expired_before_canonical_commit"]);
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);
});

test("a reaction not tried yet keeps its place: a text stored after it does not commit first, even when its retry time is earlier (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  const after = await s.text({ text: "after the reaction" });
  const worker = createFeishuInboundWorker({ db, cipher: s.h.runtime.cipher, environment: "test", leaseOwner: "only-inbox", now: s.h.now });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  // Another replica's clock half a second ahead stamped the reaction later than the text.
  const [text] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, after));
  await db.update(externalInboundEvents).set({ receivedAt: new Date(text!.receivedAt.getTime() + 500) })
    .where(eq(externalInboundEvents.providerEventId, eventId));
  await commitWithChangeBetween(s, db, async () => {});
  assert.equal((await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.providerMessageId, after))).length, 0,
    "the text waits for the reaction stored before it");
  s.h.advance(1_000);
  await s.h.drain();
  assert.ok(await raftMessageOf(db, after));
  assert.deepEqual((await s.reactionsOn(s.raftMessage.id)).map((reaction) => reaction.emoji).sort(), ["👌", "👍"].sort());
});

test("an expired member listing does not let a person add a reaction while the refresh fails; taking theirs back still works (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  await s.react({ emojiType: "OK" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);
  // Her listing passed its 35-minute expiry, and every refresh fails.
  const at = s.h.now().getTime();
  await db.update(externalAddressabilityProjections).set({ observedAt: new Date(at - 40 * 60_000), expiresAt: new Date(at - 5 * 60_000) });
  for (let index = 0; index < 20; index += 1) fake.injectFault("members", { kind: "server_error", httpStatus: 500 });
  s.h.advance(FEISHU_MEMBER_SYNC_WINDOW_SECONDS * 1000 + 1_000);
  await s.react({ emojiType: "THUMBSUP" });
  await s.react({ emojiType: "OK", operation: "remove" });
  await s.h.drain();
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [], "her 👌 is gone, her 👍 is not shown");
  const blocked = await db.select({ reason: externalInboundEvents.outcomeReason }).from(externalInboundEvents)
    .where(eq(externalInboundEvents.status, "queued"));
  assert.deepEqual(blocked.map((row) => row.reason), ["reaction_commit_blocked"]);
});

test("a reaction stored with its message ends once that message is dropped (another app's); the chat goes on (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const fromApp = om();
  assert.equal((await s.h.deliver(s.h.sender.messageReceived({ messageId: fromApp, chatId: CHAT, senderOpenId: "ou_otherapp1", senderType: "app", content: { text: "from another app" } }))).outcome, "accepted");
  const eventId = `ev_${randomUUID()}`;
  assert.equal((await s.react({ messageId: fromApp, eventId })).outcome, "accepted", "stored while its message waits in the inbox");
  const next = await s.text({ text: "next" });
  await s.h.drain();
  assert.ok(await raftMessageOf(db, next));
  const [ended] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([ended?.status, ended?.outcomeReason], ["dead", "reaction_target_dropped"]);
  assert.equal((await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.status, "queued"))).length, 0);
});

test("a reactor whose listing expired is listed again first: renamed in Feishu, the next reaction shows the new name (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  await s.react({ emojiType: "OK" });
  await s.h.drain();
  chat.members.find((member) => member.openId === ALICE)!.name = "Alice Renamed";
  s.h.advance(36 * 60_000);
  await s.react({ emojiType: "THUMBSUP" });
  await s.h.drain();
  const thumbs = (await s.reactionsOn(s.raftMessage.id)).find((reaction) => reaction.emoji === "👍");
  assert.deepEqual(thumbs?.reactorNames, ["Alice Renamed"]);
});

test("a reaction's commit reads its clock inside its transaction: what it stores is not a time read before the transaction (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  // A clock 2 s later inside any transaction than outside one: a time read before the commit transaction (a slow
  // scheduler before it starts) is told apart from one read inside it.
  const base = s.h.now().getTime();
  let inTransaction = 0;
  const clock = () => new Date(base + (inTransaction > 0 ? 2_000 : 0));
  const tracked = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return (run: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => (target.transaction as (...args: unknown[]) => Promise<unknown>)
          .call(target, async (tx: unknown) => {
            inTransaction += 1;
            try { return await run(tx); } finally { inTransaction -= 1; }
          }, ...rest);
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const result = await processExternalInboundEventOnce({
    db: tracked, leaseOwner: "slow", providerScope: "feishu",
    dependencies: feishuSharedInboundDependencies({
      db: tracked, cipher: s.h.runtime.cipher, environment: "test", api: s.h.runtime.api, tokens: s.h.runtime.tokens, now: clock, claims: s.h.claims,
    }),
  });
  assert.equal(result.kind, "committed");
  const [fact] = await db.select().from(externalReactionFacts).where(eq(externalReactionFacts.providerEventId, eventId));
  assert.equal(fact?.createdAt.getTime(), base + 2_000, "stamped with a clock read inside the commit transaction");
});

test("a reaction queued before an admin pauses and later resumes the pair applies after the resume: the member listing is read at the pair's current epoch (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  const as = { serverId: s.h.serverId, requestingUserId: s.h.ownerId };
  const epoch = async () => (await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, s.h.bindingId)))[0]!.bindingEpoch;
  const before = await epoch();
  await s.h.runtime.controlPlane.pause({ ...as, bindingId: s.h.bindingId, expectedBindingEpoch: before });
  await s.h.drain();
  s.h.advance(36 * 60_000);
  await s.h.runtime.controlPlane.resume({ ...as, bindingId: s.h.bindingId, expectedBindingEpoch: await epoch() });
  assert.ok(await epoch() > before, "pause and resume advanced the pair's epoch");
  // The listing is refreshed for the resumed pair; Alice is still in the group.
  s.h.advance(FEISHU_MEMBER_SYNC_WINDOW_SECONDS * 1000 + 1_000);
  await s.h.inbound().maintainOnce();
  s.h.advance(31_000);
  await s.h.drain();
  const [event] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, eventId));
  assert.deepEqual([event?.status, event?.bindingEpoch], ["committed", before], "committed, keeping the epoch it was handed off at");
  assert.deepEqual((await s.reactionsOn(s.raftMessage.id)).map((reaction) => reaction.emoji).sort(), ["👌", "👍"].sort());
});

test("a reaction whose lease passes while its commit waits for the event row's lock writes nothing (peng #18216)", async ({ seed, db }) => {
  const s = await setup(seed, db);
  const eventId = await handedOffReaction(s, db, "THUMBSUP");
  // The clock moves past the worker's lease only once the event row is locked.
  __setExternalInboundEventRowLockHookForTests(() => { s.h.advance(5 * 60_000); });
  const result = await commitWithChangeBetween(s, db, async () => {});
  __setExternalInboundEventRowLockHookForTests(null);
  assert.equal(result.kind === "blocked" ? result.reason : result.kind, "reaction_commit_authority_lost");
  assert.equal((await db.select().from(externalReactionFacts).where(eq(externalReactionFacts.providerEventId, eventId))).length, 0);
  assert.deepEqual(await s.reactionsOn(s.raftMessage.id), [{ emoji: "👌", count: 1, reactorNames: ["Alice"] }]);
});
