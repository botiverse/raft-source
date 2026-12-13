// Closed-server purge of the Feishu bridge's external members (design "飞书
// bridge MVP" 6.4; migration feishu_member_purge_indexes; peng and Tenny,
// #botiverse-raft-IM-bridge:#72): two servers, each with its own Feishu
// registration, each receive a real message (F3's signed callback, then the
// inbound workers). Closing one deletes its members, what its pairs observed
// of them, its messages' author facts and its messages; the other server's
// message and author still read.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import type { ServerId } from "@botiverse/raft-shared";
import { afterEach, beforeEach } from "vitest";

import {
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalMentionFacts,
  externalMessageAuthorFacts,
  messages,
} from "../db/schema";
import { close, daysAgo, deleteFor, run } from "../test/closedServerPurgeFixture";
import { feishuTestCipher } from "../test/feishuBridgeFixture";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { loadExternalMessageAuthors } from "./externalProjectionService";

let fakes: FakeFeishuServer[] = [];
beforeEach(() => {
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await Promise.all(fakes.map((fake) => fake.close()));
  fakes = [];
});

async function fakeWithChat(appId: string, chatId: string) {
  const fake = await createFakeFeishuServer({ app: { appId } });
  fake.addChat({ chatId, name: "Purge group", external: false, chatType: "private", chatMode: "group", members: [] });
  fakes.push(fake);
  return fake;
}

async function receive(h: FeishuInboundHarness, text: string) {
  const messageId = `om_${randomUUID().replace(/-/gu, "")}`;
  const outcome = await h.deliver(h.sender.messageReceived({
    messageId, chatId: h.chatId, senderOpenId: "ou_alice0001", content: { text: `${text} @_user_1` },
    mentions: [{ key: "@_user_1", openId: "ou_bob00001", name: "Bob" }],
  }));
  assert.equal(outcome.outcome, "accepted");
  await h.drain();
  const [message] = await h.db.select().from(messages)
    .where(and(eq(messages.channelId, h.channelId), eq(messages.senderType, "external_projection")));
  assert.ok(message, "committed");
  return message!;
}

async function observe(h: FeishuInboundHarness, projectionId: string) {
  // F4a does not sync members yet (F4b): what a pair observed of a member is seeded as F4b will write it.
  const [install] = await h.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  await h.db.insert(externalAddressabilityProjections).values({
    projectionId, provider: "feishu", appRegistrationId: h.registrationId, installId: install!.id,
    workspaceId: install!.providerAuthorityId, connectionEpoch: install!.connectionEpoch, bindingId: h.bindingId, bindingEpoch: 2,
    conversationId: h.chatId, memberRevision: 1, contextRevision: 1, state: "active", observedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
}

const actorsOf = (h: FeishuInboundHarness) => h.db.select().from(externalActorProjections)
  .where(eq(externalActorProjections.appRegistrationId, h.registrationId));

test("closing one of two servers with Feishu registrations (the same open_id in both) deletes its members and their observations, keeps a member another server's message names only as a tombstone, and leaves the other server's message, author and members", async ({ seed, db }) => {
  const cipher = feishuTestCipher();
  const closing = await createFeishuInboundHarness(seed, db, await fakeWithChat("cli_purgeclose01", "oc_purge_close"), { chatId: "oc_purge_close", cipher });
  const kept = await createFeishuInboundHarness(seed, db, await fakeWithChat("cli_purgekeep01", "oc_purge_keep"), { chatId: "oc_purge_keep", cipher });
  const closingMessage = await receive(closing, "from the server that closes");
  const keptMessage = await receive(kept, "from the server that stays");
  const closingActors = await actorsOf(closing);
  const keptActors = await actorsOf(kept);
  const alice = closingActors.find((actor) => actor.externalActorId === "ou_alice0001")!;
  const bob = closingActors.find((actor) => actor.externalActorId === "ou_bob00001")!;
  assert.ok(alice && bob, "the sender and the member named in the message");
  assert.equal(keptActors.filter((actor) => actor.externalActorId === "ou_alice0001").length, 1, "the same open_id in the other registration");
  for (const actor of closingActors) await observe(closing, actor.id);
  for (const actor of keptActors) await observe(kept, actor.id);
  assert.equal((await db.select().from(externalAddressabilityProjections)
    .where(inArray(externalAddressabilityProjections.appRegistrationId, [closing.registrationId, kept.registrationId]))).length, 4,
  "both registrations hold observations before the close");
  // A fact on the other server's kept message names the closing registration's Bob (schema-valid history).
  const [keptInstall] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, kept.registrationId));
  await db.insert(externalMentionFacts).values({
    messageId: keptMessage.id, projectionId: bob.id, provider: "feishu", appRegistrationId: closing.registrationId, installId: bob.installId,
    workspaceId: bob.workspaceId, externalActorId: bob.externalActorId, connectionEpoch: 1, bindingId: closing.bindingId, bindingEpoch: 2,
    conversationId: closing.chatId, memberRevision: 1, contextRevision: 1, freshnessObservedAt: new Date(),
    freshnessExpiresAt: new Date(Date.now() + 60_000), handleAtSendTime: "+feishu:\"Bob\"", resolutionReason: "explicit_projection",
  });
  void keptInstall;

  await close(closing.serverId, daysAgo(40));
  await deleteFor(closing.serverId);
  const entry = (await run()).purged.find((purged) => purged.serverId === (closing.serverId as ServerId))!;
  assert.equal(entry.outcome, "done");
  assert.deepEqual([entry.counts.feishu_members_deleted, entry.counts.feishu_members_tombstoned, entry.counts.feishu_member_observations_deleted], [1, 1, 2]);

  // The closing registration: Alice deleted (looked up by her original id, not by registration); Bob only a tombstone.
  assert.deepEqual(await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, alice.id)), []);
  const [tombstone] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, bob.id));
  assert.deepEqual(
    [tombstone!.externalActorId, tombstone!.displayName, tombstone!.workspaceId, tombstone!.appRegistrationId, tombstone!.installId,
      tombstone!.handles, tombstone!.avatarArtifactId, tombstone!.actorKind, tombstone!.state, tombstone!.deactivated],
    [`purged:${bob.id}`, "purged", "purged", "purged", "purged", [], null, "unknown", "tombstoned", true],
  );
  assert.ok(!JSON.stringify(tombstone).includes("ou_bob00001") && !JSON.stringify(tombstone).includes(closing.registrationId));
  assert.deepEqual(await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.appRegistrationId, closing.registrationId)), []);
  assert.deepEqual(await db.select().from(externalMessageAuthorFacts).where(eq(externalMessageAuthorFacts.messageId, closingMessage.id)), []);
  assert.deepEqual(await db.select().from(messages).where(eq(messages.id, closingMessage.id)), []);

  // The other server: its message (still naming the tombstone), author, members and observations as they were.
  assert.equal((await db.select().from(messages).where(eq(messages.id, keptMessage.id))).length, 1);
  assert.equal((await loadExternalMessageAuthors([keptMessage.id], db)).get(keptMessage.id)?.displayName, "飞书用户");
  assert.equal((await db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, keptMessage.id))).length, 1);
  assert.deepEqual((await actorsOf(kept)).map((actor) => [actor.id, actor.projectionRevision]).sort(),
    keptActors.map((actor) => [actor.id, actor.projectionRevision]).sort());
  assert.equal((await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.appRegistrationId, kept.registrationId))).length, 2);

  // Another run: the tombstone is not touched again.
  await run();
  const [again] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, bob.id));
  assert.equal(again!.projectionRevision, tombstone!.projectionRevision);
});
