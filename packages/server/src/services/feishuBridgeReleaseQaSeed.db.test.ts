// Release-QA seed contract for the Feishu callback inbox (F3, peng
// #botiverse-raft-IM-bridge:#71): a populated inbox (a queued sealed payload,
// a handed-off reply waiting for its root) goes through the seed's own purge
// step (infra/.../release-qa-seed-postprocess.sql, with the purge list
// compiled by scripts/deploy/release-qa-neon-mask-policy.mjs) and comes out
// with an empty queue: no row a restored QA worker would try to decrypt or
// deliver. Duplicate evidence and partitions (ids only) stay.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  externalAppIngressEndpoints,
  externalInboundEvents,
  feishuIngressDedupe,
  feishuIngressEvents,
  feishuIngressPartitions,
  feishuThreadRootWaits,
  messages,
} from "../db/schema";
import { createFeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { createFeishuInboundRuntime } from "./feishuBridgeInboundRuntime";
import { createFeishuInboundWorker } from "./feishuBridgeInboundWorker";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, createFeishuEventSender, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuIngressHandler } from "./feishuBridgeIngress";
import { createFeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import { registerFeishuThreadRootWait } from "./feishuBridgeThreadRootWaits";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CHAT = "oc_seed01";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Seed group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

function purgeTables(): string[] {
  const source = readFileSync(`${REPO}scripts/deploy/release-qa-neon-mask-policy.mjs`, "utf8");
  const block = source.match(/const purgeTables = new Set\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(block, "the purge list is machine-readable");
  return [...block.matchAll(/"([a-z0-9_]+)"/g)].map((match) => match[1]!);
}

function seedPurgeStep(): string {
  const source = readFileSync(`${REPO}infra/aws-server/envs/release-qa/scripts/release-qa-seed-postprocess.sql`, "utf8");
  const step = source.match(/DO \$release_qa\$[\s\S]*?\n\$release_qa\$;/)?.[0];
  assert.ok(step, "the seed's purge step is found");
  return step;
}

test("Release-QA seed: a populated Feishu inbox comes out of the seed purge as an empty queue; dedupe and partitions stay", async ({ seed, db }) => {
  assert.ok(purgeTables().includes("feishu_ingress_events") && purgeTables().includes("feishu_thread_root_waits"));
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
  for (const messageId of ["om_seed_queued", "om_seed_reply"]) {
    const request = sender.request(sender.messageReceived({ messageId, chatId: CHAT, senderOpenId: "ou_seed", content: { text: "seed" }, rootId: "om_seed_root" }));
    assert.equal((await ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.2" })).outcome, "accepted");
  }
  // The reply is handed off and waits for its root.
  const [reply] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_seed_reply"));
  const inbound = randomUUID();
  await db.insert(externalInboundEvents).values({
    id: inbound, provider: "feishu", environment: "test", appRegistrationId: registrationId, installId: randomUUID(), workspaceId: "t",
    providerAuthorityId: "t", providerConversationId: CHAT, providerEventId: "om_seed_reply", bindingId: reply!.bindingId, bindingEpoch: reply!.bindingEpoch,
    connectionEpoch: reply!.connectionEpoch, runtimeRevision: "r", raftChannelId: channel.id, privacyClass: "private", status: "queued",
    normalizedPayloadDigest: createHash("sha256").update(inbound).digest("hex"), encryptedPayload: "s", envelopeKeyId: "k",
    payloadSchemaVersion: 5, payloadExpiresAt: new Date(Date.now() + 60_000),
  });
  await db.update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound })
    .where(eq(feishuIngressEvents.id, reply!.id));
  assert.equal((await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: reply!.id, at: new Date() })))?.state, "waiting");
  await db.insert(feishuIngressDedupe).values({ registrationId, eventId: "ev_seed_old", receivedAt: new Date() });

  // The seed's purge step, with the compiled purge list.
  await db.transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE release_qa_purge_targets(table_name text PRIMARY KEY) ON COMMIT DROP`);
    // As the compiler does: only the listed tables this schema has (its purge_tables is that intersection).
    for (const table of purgeTables()) {
      await tx.execute(sql`INSERT INTO release_qa_purge_targets SELECT ${table} WHERE to_regclass(format('public.%I', ${table}::text)) IS NOT NULL`);
    }
    await tx.execute(sql.raw(seedPurgeStep()));
  });

  assert.equal((await db.select().from(feishuIngressEvents)).length, 0, "no queued Feishu work survives the seed");
  assert.equal((await db.select().from(feishuThreadRootWaits)).length, 0);
  assert.ok((await db.select().from(feishuIngressPartitions)).length > 0, "partitions stay");
  assert.equal((await db.select().from(feishuIngressDedupe)).length, 1, "duplicate evidence stays");
});

function seedFeishuSharedInboundStep(): string {
  const source = readFileSync(`${REPO}infra/aws-server/envs/release-qa/scripts/release-qa-seed-postprocess.sql`, "utf8");
  const step = source.match(/-- release-qa:feishu-shared-inbound:begin\n([\s\S]*?)-- release-qa:feishu-shared-inbound:end/u)?.[1];
  assert.ok(step, "the seed's Feishu shared-inbound step is found");
  return step;
}

test("Release-QA seed (F4, peng #72): Feishu work in the shared inbound queue, queued or leased, is ended by the real seed step; the real Feishu worker then claims nothing; a Slack row is untouched", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  // A reply handed off and waiting for its root (queued), and a message handed off and leased (processing).
  await h.deliver(h.sender.messageReceived({ messageId: "om_seed_wait", chatId: CHAT, senderOpenId: "ou_seed", content: { text: "wait" }, rootId: "om_never" }));
  await h.drain();
  await h.deliver(h.sender.messageReceived({ messageId: "om_seed_leased", chatId: CHAT, senderOpenId: "ou_seed", content: { text: "leased" } }));
  const worker = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "seed-test" });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  await db.update(externalInboundEvents).set({ status: "processing", leaseOwner: "old-worker", leaseExpiresAt: new Date(Date.now() + 60_000), leaseGeneration: 1 })
    .where(eq(externalInboundEvents.providerEventId, "om_seed_leased"));
  const slackId = randomUUID();
  await db.insert(externalInboundEvents).values({
    id: slackId, provider: "slack", environment: "test", appRegistrationId: randomUUID(), installId: randomUUID(), workspaceId: "T1",
    providerAuthorityId: "T1", providerConversationId: "C1", providerEventId: "Ev1", bindingId: randomUUID(), bindingEpoch: 1,
    connectionEpoch: 1, runtimeRevision: "r", raftChannelId: h.channelId, privacyClass: "private", status: "queued",
    normalizedPayloadDigest: createHash("sha256").update(slackId).digest("hex"), encryptedPayload: "sealed-slack", envelopeKeyId: "k",
    payloadSchemaVersion: 1, payloadExpiresAt: new Date(Date.now() + 60_000),
  });
  const [slackBefore] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.id, slackId));
  const feishuBefore = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
  assert.deepEqual(feishuBefore.map((row) => row.status).sort(), ["processing", "queued"]);

  await db.execute(sql.raw(seedFeishuSharedInboundStep()));

  const feishuAfter = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
  for (const row of feishuAfter) {
    assert.equal(row.status, "dead");
    assert.equal(row.outcomeReason, "release_qa_seed");
    assert.deepEqual([row.encryptedPayload, row.envelopeKeyId, row.leaseOwner, row.leaseExpiresAt], [null, null, null, null]);
    assert.match(row.payloadTombstoneDigest ?? "", /^[0-9a-f]{64}$/u);
  }
  const [slackAfter] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.id, slackId));
  assert.deepEqual(slackAfter, slackBefore, "another provider's row is not touched");
  // The restored copy's Feishu worker, past every wait's deadline: nothing to claim.
  h.advance(60 * 60_000);
  const pass = await createFeishuInboundRuntime({ db, cipher: h.runtime.cipher, environment: "test", now: h.now, log: () => undefined }).runOnce();
  assert.equal(pass.shared, 0);
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, h.channelId))).filter((m) => m.senderType === "external_projection").length, 0);
});
