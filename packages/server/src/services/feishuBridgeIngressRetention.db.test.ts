// Retention of the Feishu callback inbox (feishuBridgeIngressRetention.ts;
// design 2.4; Tenny and peng, #botiverse-raft-IM-bridge:#71): finished rows
// compact into dedupe after 30 days and a redelivery afterwards is still a
// duplicate (by event_id and by message_id) taking no position; a row whose
// wait still owes a reply stays; quarantined payloads are erased into an
// allowed terminal state; dedupe rows, discard receipts and resolved waits age out.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  externalAppIngressEndpoints,
  externalIngressDiscardReceipts,
  externalInboundEvents,
  feishuIngressDedupe,
  feishuIngressEvents,
  feishuIngressPartitions,
  feishuThreadRootWaits,
} from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, createFeishuEventSender, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuIngressHandler } from "./feishuBridgeIngress";
import { createFeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import { pruneFeishuIngress } from "./feishuBridgeIngressRetention";
import { registerFeishuThreadRootWait, settleFeishuThreadRootWait } from "./feishuBridgeThreadRootWaits";

const CHAT = "oc_retention01";
const DAY = 24 * 60 * 60_000;

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Retention group", external: false, chatType: "private", chatMode: "group", members: [] });
  fake.addChat({ chatId: "oc_nobody", name: "Unpaired", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

test("retention: compaction keeps duplicates out by event_id and message_id; owed waits keep their row; quarantine erased; dedupe, receipts and waits age out", async ({ seed, db }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const runtime = createFeishuTestRuntime(db, fake);
  const credentials = fakeAppCredentials(fake);
  const as = { serverId: server.id, requestingUserId: owner.id };
  const { response } = await runtime.controlPlane.connect({ ...as, request: { ...credentials } });
  await runtime.controlPlane.pair({ ...as, raftChannelId: channel.id, feishuChatId: CHAT });
  const registrationId = response.connection!.registrationId;
  const [endpoint] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, registrationId));
  const sender = createFeishuEventSender({ encryptKey: credentials.encryptKey, verificationToken: credentials.verificationToken, appId: credentials.appId, tenantKey: fake.app.tenantKey });
  const ingress = createFeishuIngressHandler({ db, cipher: runtime.cipher, limiter: createFeishuIngressLimiter(), isLaunchEnabled: async () => true, log: () => undefined });
  const deliver = async (messageId: string, eventId: string, chatId = CHAT) => {
    const request = sender.request(sender.messageReceived({ messageId, chatId, senderOpenId: "ou_s1", content: { text: "t" }, rootId: "om_root" }, { eventId }));
    return ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.1" });
  };
  for (const index of [1, 2, 3, 4, 5]) assert.equal((await deliver(`om_r${index}`, `ev_r${index}`)).outcome, "accepted");
  const row = async (messageId: string) => (await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId)))[0]!;
  const old = new Date(Date.now() - 31 * DAY);

  // r1: finished long ago, nothing owed: compacted.
  await db.update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, updatedAt: old }).where(eq(feishuIngressEvents.providerMessageId, "om_r1"));
  // r2: finished long ago, but its thread-root wait chose a result that is not delivered yet: kept.
  const r2 = await row("om_r2");
  const sharedEvent = async (providerEventId: string, bindingId: string, connectionEpoch: number) => {
    const id = randomUUID();
    await db.insert(externalInboundEvents).values({
      id, provider: "feishu", environment: "test", appRegistrationId: registrationId, installId: randomUUID(), workspaceId: "t",
      providerAuthorityId: "t", providerConversationId: CHAT, providerEventId, bindingId, bindingEpoch: 1,
      connectionEpoch, runtimeRevision: "r", raftChannelId: channel.id, privacyClass: "private", status: "queued",
      normalizedPayloadDigest: createHash("sha256").update(id).digest("hex"), encryptedPayload: "s", envelopeKeyId: "k",
      payloadSchemaVersion: 5, payloadExpiresAt: new Date(Date.now() + 60_000),
    });
    return id;
  };
  const inbound = await sharedEvent("om_r2", r2.bindingId, r2.connectionEpoch);
  await db.update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound, updatedAt: old })
    .where(eq(feishuIngressEvents.id, r2.id));
  const wait = (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: r2.id, at: new Date(old.getTime() - 20 * 60_000) })))!;
  assert.equal((await db.transaction((tx) => settleFeishuThreadRootWait(tx, { waitId: wait.id, at: old })))?.state, "timed_out");
  // r3: quarantined 31 days ago: payload erased, row discarded.
  await db.update(feishuIngressEvents).set({ state: "quarantined", outcomeReason: "payload_unreadable", quarantinedAt: old }).where(eq(feishuIngressEvents.providerMessageId, "om_r3"));
  // r4: queued: untouched.
  // r5: handed off long ago, no wait, but its shared event is still queued (it may yet register one): kept.
  const r5 = await row("om_r5");
  const inbound5 = await sharedEvent("om_r5", r5.bindingId, r5.connectionEpoch);
  await db.update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound5, updatedAt: old })
    .where(eq(feishuIngressEvents.id, r5.id));
  // An old dedupe row and receipts of both ages.
  await db.insert(feishuIngressDedupe).values({ registrationId, eventId: "ev_ancient", providerMessageId: "om_ancient", receivedAt: new Date(Date.now() - 70 * DAY), compactedAt: new Date(Date.now() - 31 * DAY) });
  assert.equal((await deliver("om_x1", "ev_unpaired_old", "oc_nobody")).outcome, "discarded_unpaired");
  assert.equal((await deliver("om_x2", "ev_unpaired_new", "oc_nobody")).outcome, "discarded_unpaired");
  await db.update(externalIngressDiscardReceipts).set({ receivedAt: new Date(Date.now() - 8 * DAY) }).where(eq(externalIngressDiscardReceipts.providerEventId, "ev_unpaired_old"));

  const result = await pruneFeishuIngress({ db });
  assert.deepEqual(result, { quarantineErased: 1, pendingExpired: 0, compacted: 1, dedupeDeleted: 1, receiptsDeleted: 1, waitsDeleted: 0, skipped: false });

  const remaining = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.registrationId, registrationId));
  assert.deepEqual(remaining.map((entry) => entry.providerMessageId).sort(), ["om_r2", "om_r3", "om_r4", "om_r5"]);
  const r3 = remaining.find((entry) => entry.providerMessageId === "om_r3")!;
  assert.deepEqual([r3.state, r3.encryptedPayload, r3.quarantinedAt, r3.outcomeReason], ["discarded", null, null, "quarantine_retention_expired"]);
  const dedupe = await db.select().from(feishuIngressDedupe).where(eq(feishuIngressDedupe.registrationId, registrationId));
  assert.deepEqual(dedupe.map((entry) => [entry.eventId, entry.providerMessageId]), [["ev_r1", "om_r1"]]);
  const receipts = await db.select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.appRegistrationId, registrationId));
  assert.deepEqual(receipts.map((entry) => entry.providerEventId), ["ev_unpaired_new"]);

  // A redelivery after compaction: by event id, and the same message under a new event id. No new position.
  const [partition] = await db.select().from(feishuIngressPartitions).where(and(eq(feishuIngressPartitions.registrationId, registrationId), eq(feishuIngressPartitions.chatId, CHAT)));
  assert.equal((await deliver("om_r1", "ev_r1")).outcome, "duplicate");
  assert.equal((await deliver("om_r1", "ev_r1_again")).outcome, "duplicate");
  const [after] = await db.select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, partition!.id));
  assert.equal(after!.lastPosition, partition!.lastPosition);

  // Once delivered and its shared event finished (and 30 days on), the wait and then its row go too.
  await db.update(feishuThreadRootWaits).set({ deliveredAt: old }).where(eq(feishuThreadRootWaits.id, wait.id));
  await db.update(externalInboundEvents).set({
    status: "dead", encryptedPayload: null, envelopeKeyId: null, payloadExpiresAt: null, payloadErasedAt: new Date(),
    payloadTombstoneDigest: "0".repeat(64), outcomeReason: "test_finished",
  }).where(eq(externalInboundEvents.id, inbound));
  const second = await pruneFeishuIngress({ db });
  assert.equal(second.compacted, 1);
  assert.equal((await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, wait.id))).length, 0, "with its row");
});
