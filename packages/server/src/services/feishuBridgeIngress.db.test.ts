// The Feishu event callback (feishuBridgeIngress.ts; design "飞书 bridge MVP"
// v5, 2.2-2.4, 4.1; F3 must-tests in 8.3, Tenny's and peng's conditions in
// #botiverse-raft-IM-bridge:#71): each check of 2.2 in order, the unsigned
// path's single answer, the budgets, the inbox transaction, discard receipts,
// url_verified_at, disconnect, and that no log line or answer carries a
// credential or a Feishu identifier.
import assert from "node:assert/strict";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import type { Database } from "../db/index";
import {
  externalAppIngressEndpoints,
  externalIngressDiscardReceipts,
  feishuIngressEvents,
  feishuIngressPartitions,
} from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials, type FeishuTestRuntime } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { decryptFeishuCiphertext, feishuAesKey } from "./feishuBridgeCrypto";
import {
  createFeishuEventSender,
  createFakeFeishuServer,
  encryptFeishuPayload,
  type FakeFeishuServer,
  type FeishuCallbackRequest,
  type FeishuEventSender,
} from "./feishuBridgeFakeServer.testkit";
import {
  createFeishuIngressHandler,
  feishuIngressStoredPlaintext,
  FEISHU_INGRESS_ACCEPTED,
  FEISHU_INGRESS_NOT_FOUND,
  FEISHU_INGRESS_REJECTED,
  FEISHU_INGRESS_UNAVAILABLE,
  type FeishuIngressDependencies,
  type FeishuIngressResult,
} from "./feishuBridgeIngress";
import {
  createFeishuIngressLimiter,
  FEISHU_INGRESS_FAILURE_IP_LIMIT,
  FEISHU_INGRESS_UNSIGNED_ENDPOINT_LIMIT,
  FEISHU_INGRESS_UNSIGNED_IP_LIMIT,
} from "./feishuBridgeIngressRateLimit";

type Seed = ReturnType<typeof createSeed>;
const CHAT = "oc_ingress01";
const OTHER_CHAT = "oc_unpaired01";
const SENDER = "ou_sender0001";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Ingress group", external: false, chatType: "private", chatMode: "group", members: [] });
  fake.addChat({ chatId: OTHER_CHAT, name: "Unpaired group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

interface Paired {
  db: Database;
  runtime: FeishuTestRuntime;
  credentials: ReturnType<typeof fakeAppCredentials>;
  registrationId: string;
  connectionEpoch: number;
  endpointId: string;
  serverId: string;
  ownerId: string;
  channelId: string;
  sender: FeishuEventSender;
  logs: string[];
  handler: (request: FeishuCallbackRequest, options?: { ip?: string; endpointId?: string }) => Promise<FeishuIngressResult>;
  build: (overrides: Partial<FeishuIngressDependencies>) => (request: FeishuCallbackRequest, options?: { ip?: string; endpointId?: string }) => Promise<FeishuIngressResult>;
}

async function paired(seed: Seed, db: Database): Promise<Paired> {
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
  const sender = createFeishuEventSender({
    encryptKey: credentials.encryptKey,
    verificationToken: credentials.verificationToken,
    appId: credentials.appId,
    tenantKey: fake.app.tenantKey,
  });
  const logs: string[] = [];
  const build = (overrides: Partial<FeishuIngressDependencies>) => {
    const ingress = createFeishuIngressHandler({
      db,
      cipher: runtime.cipher,
      limiter: createFeishuIngressLimiter(),
      isLaunchEnabled: async () => true,
      log: (line) => logs.push(line),
      ...overrides,
    });
    return (request: FeishuCallbackRequest, options: { ip?: string; endpointId?: string } = {}) => ingress({
      endpointId: options.endpointId ?? endpoint!.id,
      rawBody: request.rawBody,
      headers: request.headers,
      clientIp: options.ip ?? "203.0.113.7",
    });
  };
  return {
    db, runtime, credentials, registrationId, connectionEpoch: response.connection!.connectionEpoch, endpointId: endpoint!.id,
    serverId: server.id, ownerId: owner.id, channelId: channel.id, sender, logs, handler: build({}), build,
  };
}

const message = (sender: FeishuEventSender, input: { messageId?: string; chatId?: string; eventId?: string; rootId?: string } = {}) =>
  sender.messageReceived({
    messageId: input.messageId ?? `om_${randomUUID().replace(/-/gu, "")}`,
    chatId: input.chatId ?? CHAT,
    senderOpenId: SENDER,
    content: { text: "hello from feishu" },
    ...(input.rootId ? { rootId: input.rootId } : {}),
  }, input.eventId ? { eventId: input.eventId } : {});

/** A ciphertext whose padding is wrong by construction: last plaintext byte 0x00. */
function badPaddingCiphertext(encryptKey: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", feishuAesKey(encryptKey), iv);
  cipher.setAutoPadding(false);
  const block = Buffer.concat([Buffer.from("{\"challenge\":\"x\""), Buffer.alloc(16, 0)]);
  return Buffer.concat([iv, cipher.update(block), cipher.final()]).toString("base64");
}

function unsignedBody(encrypt: string): FeishuCallbackRequest {
  return { headers: { "content-type": "application/json" }, rawBody: Buffer.from(JSON.stringify({ encrypt }), "utf8") };
}

test("B path (unsigned url_verification): every failure is the same 401 and the same bytes; success answers the challenge and records url_verified_at once", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const { sender, credentials } = s;
  const cases: Array<[string, FeishuCallbackRequest]> = [
    ["bad padding", unsignedBody(badPaddingCiphertext(credentials.encryptKey))],
    ["not base64", unsignedBody("@@not-base64@@")],
    ["bad length", unsignedBody(Buffer.alloc(20).toString("base64"))],
    ["plaintext not JSON", unsignedBody(encryptFeishuPayload("not json at all", credentials.encryptKey))],
    ["wrong key", unsignedBody(encryptFeishuPayload(JSON.stringify(sender.urlVerification("c1")), "another-encrypt-key"))],
    ["wrong type", sender.request({ ...sender.urlVerification("c2"), type: "event_callback" }, { unsigned: true })],
    ["wrong token", sender.request(sender.urlVerification("c3", { token: "not-the-token" }), { unsigned: true })],
    ["challenge too long", sender.request(sender.urlVerification("x".repeat(4097)), { unsigned: true })],
    ["not an encrypted envelope", { headers: { "content-type": "application/json" }, rawBody: Buffer.from("{\"challenge\":\"c\",\"type\":\"url_verification\"}") }],
    ["not JSON", { headers: { "content-type": "application/json" }, rawBody: Buffer.from("nope") }],
  ];
  // The padding case really is a padding failure (and the others are not all one kind).
  assert.equal(decryptFeishuCiphertext(badPaddingCiphertext(credentials.encryptKey), credentials.encryptKey).ok, false);
  assert.deepEqual(decryptFeishuCiphertext(badPaddingCiphertext(credentials.encryptKey), credentials.encryptKey), { ok: false, reason: "padding_invalid" });
  const handler = s.build({ limiter: createFeishuIngressLimiter() });
  for (const [label, request] of cases.slice(0, FEISHU_INGRESS_UNSIGNED_ENDPOINT_LIMIT)) {
    const result = await handler(request, { ip: `198.51.100.${cases.findIndex(([name]) => name === label)}` });
    assert.equal(result.status, 401, label);
    assert.equal(result.body, FEISHU_INGRESS_REJECTED, label);
    assert.equal(result.retryAfterSeconds, undefined, label);
  }
  // Every one of them counted: the endpoint's unsigned budget (10 a minute) is now spent, even for a valid challenge.
  const valid = sender.request(sender.urlVerification("challenge-ok"), { unsigned: true });
  const limited = await handler(valid, { ip: "198.51.100.200" });
  assert.equal(limited.status, 429);
  const [unverified] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  assert.equal(unverified!.urlVerifiedAt, null, "no failure and no refused request records anything");

  // The remaining cases on a fresh budget, then success.
  resetFeishuCredentialRateLimitForTests();
  for (const [label, request] of cases.slice(FEISHU_INGRESS_UNSIGNED_ENDPOINT_LIMIT)) {
    const result = await handler(request);
    assert.deepEqual([result.status, result.body], [401, FEISHU_INGRESS_REJECTED], label);
  }
  // Partial signature headers are the unsigned path too.
  const partial = sender.request(sender.urlVerification("c4", { token: "wrong" }), { unsigned: true });
  const partialResult = await handler({ ...partial, headers: { ...partial.headers, "x-lark-signature": "0".repeat(64) } });
  assert.deepEqual([partialResult.status, partialResult.body], [401, FEISHU_INGRESS_REJECTED]);

  const ok = await handler(valid);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { challenge: "challenge-ok" });
  const [verified] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  assert.ok(verified!.urlVerifiedAt);
  await sleep(5);
  const replay = await handler(valid);
  assert.equal(replay.status, 200);
  const [after] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  assert.equal(after!.urlVerifiedAt!.getTime(), verified!.urlVerifiedAt!.getTime(), "a replayed challenge does not move it");
  assert.equal((await db.select().from(feishuIngressEvents)).length, 0, "the unsigned path stores nothing");
});

test("signed path: a paired chat's message is stored sealed with its pairing coordinates; positions follow arrival per chat", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const first = message(s.sender, { messageId: "om_first0001" });
  const reply = message(s.sender, { messageId: "om_reply0001", rootId: "om_first0001" });
  const a = await s.handler(s.sender.request(first));
  const b = await s.handler(s.sender.request(reply));
  assert.deepEqual([a.status, a.body, b.status, b.body], [200, FEISHU_INGRESS_ACCEPTED, 200, FEISHU_INGRESS_ACCEPTED]);
  const rows = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.registrationId, s.registrationId)).orderBy(feishuIngressEvents.position);
  assert.equal(rows.length, 2);
  const [row1, row2] = rows;
  assert.equal(row1!.state, "queued");
  assert.equal(row1!.eventType, "im.message.receive_v1");
  assert.equal(row1!.providerMessageId, "om_first0001");
  assert.equal(row1!.providerRootId, null);
  assert.equal(row2!.providerRootId, "om_first0001");
  assert.deepEqual([row1!.position, row2!.position], [1, 2]);
  assert.equal(row1!.partitionId, row2!.partitionId);
  assert.equal(row1!.raftChannelId, s.channelId);
  assert.equal(row1!.connectionEpoch, s.connectionEpoch);
  assert.equal(row1!.bindingEpoch, 1);
  assert.equal(row1!.envelopeKeyId, s.runtime.cipher.activeEnvelopeKeyId);
  assert.ok(!row1!.encryptedPayload!.includes("hello from feishu"));
  const opened = s.runtime.cipher.openIngressPayload({ registrationId: s.registrationId, eventId: row1!.eventId }, {
    encryptedPayload: row1!.encryptedPayload!, envelopeKeyId: row1!.envelopeKeyId!,
  });
  const expected = JSON.parse(JSON.stringify(first)) as { header: Record<string, unknown> };
  delete expected.header.token;
  // F4: plus the bridge's own intake facts (the paired channel's audience when the callback was accepted).
  assert.deepEqual(JSON.parse(opened!), { ...expected, raft_intake: { raft_audience: "channel" } },
    "the decrypted event, without the Verification Token, with the intake audience");
  assert.ok(!opened!.includes(s.credentials.verificationToken), "the token is never stored, even sealed");
  assert.equal(s.runtime.cipher.openIngressPayload({ registrationId: s.registrationId, eventId: row2!.eventId }, {
    encryptedPayload: row1!.encryptedPayload!, envelopeKeyId: row1!.envelopeKeyId!,
  }), null, "bound to its event id");
  const [partition] = await db.select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, row1!.partitionId));
  assert.equal(partition!.lastPosition, 2);
  // A signed event proves the callback too.
  const [endpoint] = await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  assert.ok(endpoint!.urlVerifiedAt);
});

test("duplicates answer 200 and leave exactly one row: the same event_id again, and the same message_id under a new event_id", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const event = message(s.sender, { messageId: "om_dup0001", eventId: "ev_dup0001" });
  const request = s.sender.request(event);
  assert.equal((await s.handler(request)).outcome, "accepted");
  const again = await s.handler(s.sender.request(event));
  assert.deepEqual([again.status, again.body, again.outcome], [200, FEISHU_INGRESS_ACCEPTED, "duplicate"]);
  const renamed = await s.handler(s.sender.request(message(s.sender, { messageId: "om_dup0001", eventId: "ev_dup0002" })));
  assert.deepEqual([renamed.status, renamed.outcome], [200, "duplicate"]);
  const rows = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.registrationId, s.registrationId));
  assert.equal(rows.length, 1);
  const [partition] = await db.select().from(feishuIngressPartitions).where(eq(feishuIngressPartitions.id, rows[0]!.partitionId));
  assert.equal(partition!.lastPosition, 1, "a duplicate takes no position");
});

test("an unpaired chat stores no body: only a discard receipt with the event id, reason and digest, never the chat or the sender; an unsupported event the same", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const unpaired = await s.handler(s.sender.request(message(s.sender, { chatId: OTHER_CHAT, eventId: "ev_unpaired01", messageId: "om_unpaired01" })));
  assert.deepEqual([unpaired.status, unpaired.body, unpaired.outcome], [200, FEISHU_INGRESS_ACCEPTED, "discarded_unpaired"]);
  const unsupported = await s.handler(s.sender.request(s.sender.envelope("im.message.recalled_v1", { message_id: "om_x", chat_id: CHAT }, { eventId: "ev_unsupported01" })));
  assert.deepEqual([unsupported.status, unsupported.outcome], [200, "discarded_unsupported"]);
  // A lifecycle event for an unpaired chat: also only a receipt.
  const lifecycle = await s.handler(s.sender.request(s.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: OTHER_CHAT }, { eventId: "ev_lifecycle01" })));
  assert.equal(lifecycle.outcome, "discarded_unpaired");

  assert.equal((await db.select().from(feishuIngressEvents)).length, 0);
  assert.equal((await db.select().from(feishuIngressPartitions)).length, 0);
  const receipts = await db.select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.appRegistrationId, s.registrationId));
  assert.deepEqual(receipts.map((row) => [row.providerEventId, row.outcomeReason]).sort(), [
    ["ev_lifecycle01", "conversation_unpaired"], ["ev_unpaired01", "conversation_unpaired"], ["ev_unsupported01", "unsupported_event"],
  ]);
  for (const receipt of receipts) {
    assert.equal(receipt.provider, "feishu");
    assert.equal(receipt.providerConversationId, null);
    assert.equal(receipt.endpointId, s.endpointId);
    assert.equal(receipt.providerAuthorityId, fake.app.tenantKey);
    assert.match(receipt.payloadDigest, /^[0-9a-f]{64}$/u);
    const text = JSON.stringify(receipt);
    for (const leaked of [OTHER_CHAT, CHAT, SENDER, "om_unpaired01", "hello from feishu"]) assert.ok(!text.includes(leaked), leaked);
  }
});

test("signed path refusals in 2.2 order: bad timestamp or signature 401, then decrypt 400, then token / app_id / tenant_key 401; nothing stored", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const event = () => message(s.sender);
  const now = Math.floor(Date.now() / 1000);
  // The handler's clock stays at `now`: on the real one, a second passing before the check makes now + 301 valid.
  const handler = s.build({ nowMs: () => now * 1000 });
  const expect = async (label: string, request: FeishuCallbackRequest, status: number, outcome: string) => {
    const result = await handler(request);
    assert.deepEqual([result.status, result.outcome], [status, outcome], label);
  };
  await expect("old timestamp", s.sender.request(event(), { timestamp: now - 301 }), 401, "timestamp_invalid");
  await expect("future timestamp", s.sender.request(event(), { timestamp: now + 301 }), 401, "timestamp_invalid");
  await expect("wrong signature", s.sender.request(event(), { signature: "a".repeat(64) }), 401, "signature_invalid");
  await expect("malformed signature", s.sender.request(event(), { signature: "zz" }), 401, "signature_invalid");
  await expect("body changed after signing", s.sender.request(event(), { tamperBody: true }), 401, "signature_invalid");
  const notEnvelope = s.sender.request(event());
  await expect("not an envelope", { ...notEnvelope, rawBody: Buffer.from("{\"x\":1}") }, 400, "body_invalid");
  await expect("wrong token", s.sender.request(s.sender.messageReceived({ messageId: "om_t", chatId: CHAT, senderOpenId: SENDER, content: { text: "x" } }, { token: "wrong-token" })), 401, "header_mismatch");
  await expect("wrong app_id", s.sender.request(s.sender.messageReceived({ messageId: "om_a", chatId: CHAT, senderOpenId: SENDER, content: { text: "x" } }, { appId: "cli_other" })), 401, "header_mismatch");
  await expect("wrong tenant_key", s.sender.request(s.sender.messageReceived({ messageId: "om_k", chatId: CHAT, senderOpenId: SENDER, content: { text: "x" } }, { tenantKey: "other-tenant" })), 401, "header_mismatch");
  await expect("not schema 2.0", s.sender.request({ ...event(), schema: "1.0" }), 401, "header_mismatch");
  // Signed with the right key over a ciphertext that does not decrypt: 400 (authenticated, so no oracle).
  const garbage = Buffer.from(JSON.stringify({ encrypt: badPaddingCiphertext(s.credentials.encryptKey) }));
  const signedGarbage = s.sender.request(event());
  const { computeFeishuSignature } = await import("./feishuBridgeCrypto");
  const signature = computeFeishuSignature({
    timestamp: signedGarbage.headers["x-lark-request-timestamp"]!, nonce: signedGarbage.headers["x-lark-request-nonce"]!,
    encryptKey: s.credentials.encryptKey, rawBody: garbage,
  });
  await expect("decrypt", { headers: { ...signedGarbage.headers, "x-lark-signature": signature }, rawBody: garbage }, 400, "decrypt_failed");
  assert.equal((await db.select().from(feishuIngressEvents)).length, 0);
  assert.equal((await db.select().from(externalIngressDiscardReceipts)).length, 0, "an unauthenticated event writes no receipt");
});

test("budgets: signed 404s and signature failures count in the IP's failure window and stop at 60 a minute, but never stop a verified event or the same IP's url_verification; a forged flood does not spend the endpoint's bucket", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const ip = "192.0.2.10";
  for (let index = 0; index < FEISHU_INGRESS_FAILURE_IP_LIMIT - 10; index += 1) {
    const result = await s.handler(s.sender.request(message(s.sender), { signature: "b".repeat(64) }), { ip });
    assert.equal(result.status, 401);
  }
  // Feishu still sending signed events to endpoints that no longer exist.
  for (let index = 0; index < 10; index += 1) {
    const result = await s.handler(s.sender.request(message(s.sender)), { ip, endpointId: randomUUID() });
    assert.deepEqual([result.status, result.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  }
  const over = await s.handler(s.sender.request(message(s.sender), { signature: "b".repeat(64) }), { ip });
  assert.equal(over.status, 429);
  assert.ok(over.retryAfterSeconds && over.retryAfterSeconds >= 1);
  const unknown = await s.handler(s.sender.request(message(s.sender)), { ip, endpointId: "not-a-uuid" });
  assert.equal(unknown.status, 429);
  const signed404 = await s.handler(s.sender.request(message(s.sender)), { ip, endpointId: randomUUID() });
  assert.deepEqual([signed404.status, signed404.outcome], [429, "rate_limited"], "a signed 404 still counts and is refused");
  // The same IP's url_verification has its own window: a new customer can still save its callback URL.
  const challenge = await s.handler(s.sender.request(s.sender.urlVerification("after-404-flood"), { unsigned: true }), { ip });
  assert.deepEqual([challenge.status, JSON.parse(challenge.body)], [200, { challenge: "after-404-flood" }]);
  // The same IP's verified event is still stored: it spends only the endpoint's in-process bucket.
  const real = await s.handler(s.sender.request(message(s.sender)), { ip });
  assert.deepEqual([real.status, real.outcome], [200, "accepted"]);
  // Another IP is unaffected.
  const other = await s.handler(s.sender.request(message(s.sender), { signature: "b".repeat(64) }), { ip: "192.0.2.11" });
  assert.equal(other.status, 401);
});

test("budgets: unsigned requests count in the IP's own unsigned window and stop at 60 a minute without touching the failure window", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const ip = "192.0.2.20";
  // Unsigned requests to many endpoints (so no single endpoint's 10-a-minute window is what stops them).
  for (let index = 0; index < FEISHU_INGRESS_UNSIGNED_IP_LIMIT; index += 1) {
    const result = await s.handler(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }), { ip, endpointId: randomUUID() });
    assert.deepEqual([result.status, result.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  }
  const over = await s.handler(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }), { ip });
  assert.deepEqual([over.status, over.outcome], [429, "rate_limited"]);
  assert.ok(over.retryAfterSeconds && over.retryAfterSeconds >= 1);
  const unsigned404 = await s.handler(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }), { ip, endpointId: randomUUID() });
  assert.equal(unsigned404.status, 429);
  // The same IP's signed failures and signed 404s are still answered, not 429: their window is untouched.
  const forged = await s.handler(s.sender.request(message(s.sender), { signature: "b".repeat(64) }), { ip });
  assert.deepEqual([forged.status, forged.outcome], [401, "signature_invalid"]);
  const signed404 = await s.handler(s.sender.request(message(s.sender)), { ip, endpointId: randomUUID() });
  assert.deepEqual([signed404.status, signed404.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  const real = await s.handler(s.sender.request(message(s.sender)), { ip });
  assert.deepEqual([real.status, real.outcome], [200, "accepted"]);
  // Another IP's url_verification is unaffected.
  const other = await s.handler(s.sender.request(s.sender.urlVerification("other-ip"), { unsigned: true }), { ip: "192.0.2.21" });
  assert.deepEqual([other.status, JSON.parse(other.body)], [200, { challenge: "other-ip" }]);
});

test("budgets: the unsigned and failure windows are distinct Redis keys, keyed by a hash of the IP", async () => {
  const seen: string[][] = [];
  const limiter = createFeishuIngressLimiter({
    count: async (windows) => {
      seen.push(windows.map((window) => window.key));
      return windows.map(() => [1, 60] as [number, number]);
    },
  });
  const endpointId = randomUUID();
  assert.deepEqual(await limiter.countUnsigned({ ip: "198.51.100.9", endpointId }), { admitted: true });
  assert.deepEqual(await limiter.countUnsigned({ ip: "198.51.100.9", endpointId: null }), { admitted: true });
  assert.deepEqual(await limiter.countSignedFailure({ ip: "198.51.100.9" }), { admitted: true });
  const [unsignedWithEndpoint, unsignedOnly, failure] = seen;
  assert.equal(unsignedWithEndpoint!.length, 2);
  assert.match(unsignedWithEndpoint![0]!, /^slock:feishu-ingress:unsigned-ip:[0-9a-f]{32}$/u);
  assert.equal(unsignedWithEndpoint![1], `slock:feishu-ingress:unsigned:${endpointId}`);
  assert.deepEqual(unsignedOnly, [unsignedWithEndpoint![0]]);
  assert.equal(failure!.length, 1);
  assert.match(failure![0]!, /^slock:feishu-ingress:failure-ip:[0-9a-f]{32}$/u);
  for (const key of seen.flat()) assert.ok(!key.includes("198.51.100.9"), "the IP is never a key in clear");
});

test("the endpoint bucket: 200 verified events at once, then 429 until it refills (50 a second)", async ({ seed, db }) => {
  const s = await paired(seed, db);
  let nowMs = Date.now();
  const limiter = createFeishuIngressLimiter({ nowMs: () => nowMs });
  for (let index = 0; index < 200; index += 1) assert.ok(limiter.takeVerified(s.endpointId).admitted);
  assert.deepEqual(limiter.takeVerified(s.endpointId), { admitted: false, reason: "rate_limited", retryAfterSeconds: 1 });
  nowMs += 100;
  for (let index = 0; index < 5; index += 1) assert.ok(limiter.takeVerified(s.endpointId).admitted);
  assert.equal(limiter.takeVerified(s.endpointId).admitted, false);
  const handler = s.build({ limiter });
  const refused = await handler(s.sender.request(message(s.sender)));
  assert.equal(refused.status, 429);
  assert.equal((await db.select().from(feishuIngressEvents)).length, 0);
});

test("Redis down: both unauthenticated windows fail closed with 503; a verified event never touches Redis and is stored", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const handler = s.build({ limiter: createFeishuIngressLimiter({ count: async () => { throw new Error("redis down"); } }) });
  // The unsigned window (url_verification, and an unsigned 404).
  const unsigned = await handler(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }));
  assert.deepEqual([unsigned.status, unsigned.body, unsigned.outcome], [503, FEISHU_INGRESS_UNAVAILABLE, "limiter_unavailable"]);
  const unsignedMissing = await handler(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }), { endpointId: randomUUID() });
  assert.deepEqual([unsignedMissing.status, unsignedMissing.outcome], [503, "limiter_unavailable"]);
  // The failure window (a signed 404, a bad signature, a bad body).
  const missing = await handler(s.sender.request(message(s.sender)), { endpointId: randomUUID() });
  assert.deepEqual([missing.status, missing.body, missing.outcome], [503, FEISHU_INGRESS_UNAVAILABLE, "limiter_unavailable"]);
  const forged = await handler(s.sender.request(message(s.sender), { signature: "c".repeat(64) }));
  assert.deepEqual([forged.status, forged.outcome], [503, "limiter_unavailable"]);
  const badBody = s.sender.request(message(s.sender));
  const notEnvelope = await handler({ ...badBody, rawBody: Buffer.from("{\"x\":1}") });
  assert.deepEqual([notEnvelope.status, notEnvelope.outcome], [503, "limiter_unavailable"]);
  const real = await handler(s.sender.request(message(s.sender)));
  assert.deepEqual([real.status, real.outcome], [200, "accepted"]);
  assert.equal((await db.select().from(feishuIngressEvents)).length, 1);
});

test("404 is one answer: unknown endpoint, disabled endpoint, the flag off; no keyring is 503", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const request = s.sender.request(message(s.sender));
  const unknown = await s.handler(request, { endpointId: randomUUID() });
  const flagOff = await s.build({ isLaunchEnabled: async () => false })(request);
  assert.deepEqual([unknown.status, unknown.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  assert.deepEqual([flagOff.status, flagOff.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  const unsignedFlagOff = await s.build({ isLaunchEnabled: async () => false })(s.sender.request(s.sender.urlVerification("c"), { unsigned: true }));
  assert.deepEqual([unsignedFlagOff.status, unsignedFlagOff.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  const noKeyring = await s.build({ cipher: null })(request);
  assert.deepEqual([noKeyring.status, noKeyring.body], [503, FEISHU_INGRESS_UNAVAILABLE]);
  await db.update(externalAppIngressEndpoints).set({ state: "disabled" }).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  const disabled = await s.handler(request);
  assert.deepEqual([disabled.status, disabled.body], [404, FEISHU_INGRESS_NOT_FOUND]);
  assert.equal((await db.select().from(feishuIngressEvents)).length, 0);
});

test("answers within 3 seconds when the database is slow: 503 at the deadline, and Feishu's retry after the late commit is a duplicate with one row", async ({ seed, db }) => {
  const s = await paired(seed, db);
  let delayMs = 4_000;
  const slowDb = new Proxy(db, {
    get(target, key, receiver) {
      if (key === "transaction") {
        return async (run: Parameters<Database["transaction"]>[0]) => {
          await sleep(delayMs);
          return target.transaction(run);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as Database;
  const handler = s.build({ db: slowDb });
  const request = s.sender.request(message(s.sender, { eventId: "ev_slow0001", messageId: "om_slow0001" }));
  const started = Date.now();
  const slow = await handler(request);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_000, `answered in ${elapsed} ms`);
  assert.deepEqual([slow.status, slow.body, slow.outcome], [503, FEISHU_INGRESS_UNAVAILABLE, "deadline_exceeded"]);
  assert.equal(s.logs.at(-1), `[feishu-ingress] status=503 reason=deadline_exceeded registration=${s.registrationId}`);
  // The transaction still commits after the answer; the retry finds it.
  await sleep(delayMs - elapsed + 1_500);
  delayMs = 0;
  const retry = await handler(s.sender.request(message(s.sender, { eventId: "ev_slow0001", messageId: "om_slow0001" })));
  assert.deepEqual([retry.status, retry.outcome], [200, "duplicate"]);
  assert.equal((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, "ev_slow0001"))).length, 1);
}, 15_000);

test("no credential or Feishu identifier in a log line or an answer; each non-200 logs one fixed line", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const results: FeishuIngressResult[] = [];
  results.push(await s.handler(s.sender.request(message(s.sender, { messageId: "om_secret01" }))));
  results.push(await s.handler(s.sender.request(message(s.sender), { signature: "d".repeat(64) })));
  results.push(await s.handler(s.sender.request(s.sender.urlVerification("challenge-log", { token: "x" }), { unsigned: true })));
  results.push(await s.handler(s.sender.request(s.sender.messageReceived({ messageId: "om_secret02", chatId: CHAT, senderOpenId: SENDER, content: { text: "x" } }, { tenantKey: "tenant-leak" }))));
  results.push(await s.handler(s.sender.request(message(s.sender)), { endpointId: randomUUID() }));
  results.push(await s.handler(s.sender.request(message(s.sender, { chatId: OTHER_CHAT }))));
  const secrets = [s.credentials.appSecret, s.credentials.encryptKey, s.credentials.verificationToken, CHAT, OTHER_CHAT, SENDER, "om_secret01", "om_secret02", "tenant-leak", fake.app.tenantKey];
  const text = [...s.logs, ...results.map((result) => result.body)].join("\n");
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.equal(s.logs.length, results.filter((result) => result.status !== 200).length);
  for (const line of s.logs) assert.match(line, /^\[feishu-ingress\] status=\d{3} reason=[a-z_]+( registration=[0-9a-f-]{36})?( error=[A-Za-z0-9_]+( sqlstate=[0-9A-Z]{5})?)?$/u);
});

test("url_verified_at belongs to the current credentials: replacing the token clears it; a callback with the old token cannot set it, one with the new token does", async ({ seed, db }) => {
  const s = await paired(seed, db);
  assert.equal((await s.handler(s.sender.request(s.sender.urlVerification("first"), { unsigned: true }))).status, 200);
  const read = async () => (await db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.id, s.endpointId)))[0]!.urlVerifiedAt;
  assert.ok(await read());
  const newToken = `token-${randomUUID()}`;
  await s.runtime.controlPlane.replaceCredentials({
    serverId: s.serverId, requestingUserId: s.ownerId,
    request: { verificationToken: newToken, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch },
  });
  assert.equal(await read(), null, "the replacement cleared the proof");
  const loaded = await s.runtime.controlPlane.load({ serverId: s.serverId, requestingUserId: s.ownerId });
  assert.equal(loaded.connection!.credentials.find((entry) => entry.purpose === "feishu_verification_token")!.awaitingVerification, true);
  const late = await s.handler(s.sender.request(s.sender.urlVerification("late"), { unsigned: true }));
  assert.equal(late.status, 401, "the old token no longer answers");
  const lateSigned = await s.handler(s.sender.request(message(s.sender)));
  assert.equal(lateSigned.status, 401);
  assert.equal(await read(), null);
  const current = createFeishuEventSender({ encryptKey: s.credentials.encryptKey, verificationToken: newToken, appId: s.credentials.appId, tenantKey: fake.app.tenantKey });
  assert.equal((await s.handler(current.request(current.urlVerification("new"), { unsigned: true }))).status, 200);
  assert.ok(await read());
  const after = await s.runtime.controlPlane.load({ serverId: s.serverId, requestingUserId: s.ownerId });
  assert.equal(after.connection!.credentials.find((entry) => entry.purpose === "feishu_verification_token")!.awaitingVerification, false);
});

test("disconnect discards the registration's queued payloads in its transaction; the endpoint then answers 404", async ({ seed, db }) => {
  const s = await paired(seed, db);
  await s.handler(s.sender.request(message(s.sender, { messageId: "om_queued01" })));
  await s.runtime.controlPlane.disconnect({ serverId: s.serverId, requestingUserId: s.ownerId, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch });
  const [row] = await db.select().from(feishuIngressEvents).where(and(eq(feishuIngressEvents.registrationId, s.registrationId), eq(feishuIngressEvents.providerMessageId, "om_queued01")));
  assert.equal(row!.state, "discarded");
  assert.equal(row!.encryptedPayload, null);
  assert.equal(row!.outcomeReason, "registration_disconnected");
  const after = await s.handler(s.sender.request(message(s.sender)));
  assert.deepEqual([after.status, after.body], [404, FEISHU_INGRESS_NOT_FOUND]);
});

test("authority changed in flight: a disconnect, a token replacement or a reconnect that commits after the request was verified and before its write leaves nothing written (peng #71)", async ({ seed, db }) => {
  const s = await paired(seed, db);
  /** A database whose next write transaction first runs `between` (committed on its own). */
  const interleaved = (between: () => Promise<void>) => {
    let pending: (() => Promise<void>) | null = between;
    return new Proxy(db, {
      get(target, key, receiver) {
        if (key === "transaction") {
          return async (run: Parameters<Database["transaction"]>[0]) => {
            const before = pending;
            pending = null;
            if (before) await before();
            return target.transaction(run);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    }) as Database;
  };
  const as = { serverId: s.serverId, requestingUserId: s.ownerId };

  // Token replaced in between: the old-token request writes nothing.
  const newToken = `token-${randomUUID()}`;
  const replaced = s.build({ db: interleaved(async () => {
    await s.runtime.controlPlane.replaceCredentials({ ...as, request: { verificationToken: newToken, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch } });
  }) });
  const afterReplace = await replaced(s.sender.request(message(s.sender, { messageId: "om_inflight1" })));
  assert.deepEqual([afterReplace.status, afterReplace.outcome], [401, "authority_changed"]);
  // Unsupported events too (with the current token, the endpoint changing in between): no receipt.
  const current = createFeishuEventSender({ encryptKey: s.credentials.encryptKey, verificationToken: newToken, appId: s.credentials.appId, tenantKey: fake.app.tenantKey });
  const unsupported = await s.build({ db: interleaved(async () => {
    await db.update(externalAppIngressEndpoints).set({ endpointRevision: 99 }).where(eq(externalAppIngressEndpoints.id, s.endpointId));
  }) })(current.request(current.envelope("im.message.recalled_v1", {}, { eventId: "ev_inflight_unsupported" })));
  assert.equal(unsupported.outcome, "authority_changed");
  assert.equal((await db.select().from(externalIngressDiscardReceipts).where(eq(externalIngressDiscardReceipts.providerEventId, "ev_inflight_unsupported"))).length, 0);
  assert.equal((await db.select().from(feishuIngressEvents)).length, 0);
});

test("authority changed in flight: a disconnect and reconnect with a new pair in between never routes the old request to the new channel", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const as = { serverId: s.serverId, requestingUserId: s.ownerId };
  let reconnected = false;
  const interleaved = new Proxy(db, {
    get(target, key, receiver) {
      if (key === "transaction") {
        return async (run: Parameters<Database["transaction"]>[0]) => {
          if (!reconnected) {
            reconnected = true;
            await s.runtime.controlPlane.disconnect({ ...as, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch });
            await s.runtime.controlPlane.connect({ ...as, request: { ...s.credentials } });
            const other = await seed.channel({ server: { id: s.serverId } as never, members: [{ id: s.ownerId } as never] });
            await s.runtime.controlPlane.pair({ ...as, raftChannelId: other.id, feishuChatId: CHAT });
          }
          return target.transaction(run);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as Database;
  const result = await s.build({ db: interleaved })(s.sender.request(message(s.sender, { messageId: "om_inflight2" })));
  assert.deepEqual([result.status, result.outcome], [401, "authority_changed"]);
  assert.equal((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, "om_inflight2"))).length, 0);
});

test("a redelivery keeps the first disposition: discarded while unpaired stays discarded after the chat is paired; only the inbox's identity keys count as a duplicate", async ({ seed, db }) => {
  const s = await paired(seed, db);
  const as = { serverId: s.serverId, requestingUserId: s.ownerId };
  const event = message(s.sender, { chatId: OTHER_CHAT, eventId: "ev_lost_answer", messageId: "om_lost_answer" });
  assert.equal((await s.handler(s.sender.request(event))).outcome, "discarded_unpaired");
  // The answer was lost; an admin pairs the chat; Feishu redelivers the same event.
  const other = await seed.channel({ server: { id: s.serverId } as never, members: [{ id: s.ownerId } as never] });
  await s.runtime.controlPlane.pair({ ...as, raftChannelId: other.id, feishuChatId: OTHER_CHAT });
  const again = await s.handler(s.sender.request(event));
  assert.deepEqual([again.status, again.outcome], [200, "duplicate"]);
  assert.equal((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, "ev_lost_answer"))).length, 0, "nothing queued into the new pair");
  // A new event in the now-paired chat is stored.
  assert.equal((await s.handler(s.sender.request(message(s.sender, { chatId: OTHER_CHAT })))).outcome, "accepted");

  // Any other unique violation is a failure (503), never a 200: here a position clash.
  assert.equal((await s.handler(s.sender.request(message(s.sender, { messageId: "om_pos1" })))).outcome, "accepted");
  await db.update(feishuIngressPartitions).set({ lastPosition: 0 }).where(eq(feishuIngressPartitions.chatId, CHAT));
  const clash = await s.handler(s.sender.request(message(s.sender, { messageId: "om_pos2" })));
  assert.deepEqual([clash.status, clash.outcome], [503, "store_failed"]);
  assert.match(s.logs.at(-1)!, new RegExp(`^\\[feishu-ingress\\] status=503 reason=store_failed registration=${s.registrationId} error=[A-Za-z]+ sqlstate=23505$`, "u"));
});

test("F4 intake facts: a callback's own raft_intake key is never stored as the bridge's; with no room for the bridge's, none is stored (read as unknown)", () => {
  const event = JSON.stringify({ schema: "2.0", header: { event_id: "e" }, event: { text: "x".repeat(200) }, raft_intake: { raft_audience: "channel" } });
  const stored = JSON.parse(feishuIngressStoredPlaintext(event, "private")) as Record<string, unknown>;
  assert.deepEqual(stored.raft_intake, { raft_audience: "private" }, "the bridge's own audience, not the callback's");
  const tight = Buffer.byteLength(JSON.stringify({ ...JSON.parse(event), raft_intake: undefined }), "utf8") + 5;
  const fallback = JSON.parse(feishuIngressStoredPlaintext(event, "private", tight)) as Record<string, unknown>;
  assert.equal("raft_intake" in fallback, false, "over the cap: stored without intake facts, the callback's key dropped too");
  assert.deepEqual(fallback.event, { text: "x".repeat(200) });
});
