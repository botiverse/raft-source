// Thread-root wait records (feishuBridgeThreadRootWaits.ts; design 4.3; peng
// #botiverse-raft-IM-bridge:#71): the schema and the transactional functions
// F4's shared worker uses. PGlite (one connection): registering again keeps
// the first deadline, waiters are found only in the same pair and generation,
// one result per wait with the deadline enforced by the database, delivery
// once, the hand-off key, and disconnect's cancel. Multi-connection races:
// feishuBridgeConcurrency.realPg.test.ts.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import type { Database } from "../db/index";
import { externalAppIngressEndpoints, externalChannelBindings, externalInboundEvents, externalMessageLinks, feishuIngressEvents, feishuThreadRootWaits } from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, createFeishuEventSender, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuIngressHandler } from "./feishuBridgeIngress";
import { createFeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import {
  FEISHU_THREAD_ROOT_WAIT_MS,
  findFeishuThreadRootWaiters,
  listDueFeishuThreadRootWaits,
  listUndeliveredFeishuThreadRootWaits,
  markFeishuThreadRootWaitDelivered,
  registerFeishuThreadRootWait,
  markFeishuThreadRootWaitBindingChanged,
  settleFeishuThreadRootWait,
} from "./feishuBridgeThreadRootWaits";

type Seed = ReturnType<typeof createSeed>;
const CHAT = "oc_waits01";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Waits group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

/** A paired registration with `count` replies stored and handed off to shared inbound events (what F4 does). */
async function handedOffReplies(seed: Seed, db: Database, count: number, roots: string[] = []) {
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
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    const request = sender.request(sender.messageReceived({ messageId: `om_reply${index}`, chatId: CHAT, senderOpenId: "ou_s1", content: { text: "r" }, rootId: roots[index] ?? "om_root01" }));
    assert.equal((await ingress({ endpointId: endpoint!.id, rawBody: request.rawBody, headers: request.headers, clientIp: "203.0.113.1" })).outcome, "accepted");
    const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, `om_reply${index}`));
    const inbound = await insertInboundEvent(db, row!);
    const at = new Date();
    await db.update(feishuIngressEvents).set({ state: "handed_off", encryptedPayload: null, envelopeKeyId: null, materializedInboundEventId: inbound, updatedAt: at })
      .where(eq(feishuIngressEvents.id, row!.id));
    rows.push({ ingress: row!, inboundEventId: inbound });
  }
  /** An accepted root link (what F4's inbound commit writes for the root message), accepted at `acceptedAt`. */
  const rootLink = async (input: { scope: ReturnType<typeof scopeOf>; providerMessageId: string; acceptedAt: Date; bindingEpoch?: number }) => {
    const message = await seed.message({ channel, author: owner, content: "root" });
    const [link] = await db.insert(externalMessageLinks).values({
      provider: "feishu", installId: input.scope.installId, providerAuthorityId: fake.app.tenantKey, providerConversationId: CHAT,
      providerMessageId: input.providerMessageId, bindingId: input.scope.bindingId, bindingEpoch: input.bindingEpoch ?? input.scope.bindingEpoch,
      connectionEpoch: input.scope.connectionEpoch, raftMessageId: message.id, firstDirection: "provider_inbound",
      payloadFingerprint: "c".repeat(64), outcomeState: "accepted", authorityState: "active", createdAt: input.acceptedAt, updatedAt: input.acceptedAt,
    }).returning();
    return link!;
  };
  const [binding] = await db.select({ installId: externalChannelBindings.installId }).from(externalChannelBindings)
    .where(eq(externalChannelBindings.id, rows[0]!.ingress.bindingId));
  return { runtime, registrationId, serverId: server.id, ownerId: owner.id, connectionEpoch: response.connection!.connectionEpoch, rows, rootLink, installId: binding!.installId };
}

async function insertInboundEvent(db: Database, row: typeof feishuIngressEvents.$inferSelect): Promise<string> {
  const id = randomUUID();
  const at = new Date();
  await db.insert(externalInboundEvents).values({
    id,
    provider: "feishu",
    environment: "test",
    appRegistrationId: row.registrationId,
    installId: randomUUID(),
    workspaceId: "tenant",
    providerAuthorityId: "tenant",
    providerConversationId: row.chatId,
    providerEventId: row.providerMessageId!,
    bindingId: row.bindingId,
    bindingEpoch: row.bindingEpoch,
    connectionEpoch: row.connectionEpoch,
    runtimeRevision: "r1",
    raftChannelId: row.raftChannelId,
    privacyClass: "private",
    status: "queued",
    normalizedPayloadDigest: createHash("sha256").update(id).digest("hex"),
    encryptedPayload: "sealed",
    envelopeKeyId: "k",
    payloadSchemaVersion: 5,
    payloadExpiresAt: new Date(at.getTime() + 60_000),
    receivedAt: at,
    updatedAt: at,
  });
  return id;
}

function scopeOf(row: typeof feishuIngressEvents.$inferSelect, installId: string) {
  return {
    registrationId: row.registrationId,
    installId,
    bindingId: row.bindingId,
    bindingEpoch: row.bindingEpoch,
    connectionEpoch: row.connectionEpoch,
    providerRootId: row.providerRootId!,
  };
}

test("register: a fixed 10-minute deadline, registering again keeps the first; waiters are found only in the same pair and generation", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 1);
  const { ingress, inboundEventId } = s.rows[0]!;
  const installId = s.installId;
  const t0 = new Date("2026-12-01T10:00:00Z");
  const first = (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: ingress.id, at: t0 })))!;
  // The scope is the persisted hand-off's, never the caller's.
  assert.deepEqual([first.inboundEventId, first.installId, first.bindingId, first.bindingEpoch, first.connectionEpoch, first.providerRootId],
    [inboundEventId, installId, ingress.bindingId, ingress.bindingEpoch, ingress.connectionEpoch, "om_root01"]);
  assert.equal(first.deadlineAt.getTime() - first.createdAt.getTime(), FEISHU_THREAD_ROOT_WAIT_MS);
  const again = (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: ingress.id, at: new Date(t0.getTime() + 5 * 60_000) })))!;
  assert.equal(again.id, first.id);
  assert.equal(again.deadlineAt.getTime(), first.deadlineAt.getTime(), "the deadline never moves");

  const same = await db.transaction((tx) => findFeishuThreadRootWaiters(tx, scopeOf(ingress, installId)));
  assert.deepEqual(same.map((row) => row.id), [first.id]);
  for (const other of [
    { bindingEpoch: ingress.bindingEpoch + 1 },
    { connectionEpoch: ingress.connectionEpoch + 1 },
    { bindingId: randomUUID() },
    { installId: randomUUID() },
    { providerRootId: "om_other" },
  ]) {
    const found = await db.transaction((tx) => findFeishuThreadRootWaiters(tx, { ...scopeOf(ingress, installId), ...other }));
    assert.deepEqual(found, [], JSON.stringify(other));
  }
  // The database refuses a deadline other than created_at + 10 minutes.
  await assert.rejects(db.update(feishuThreadRootWaits).set({ deadlineAt: new Date(t0.getTime() + 20 * 60_000) }).where(eq(feishuThreadRootWaits.id, first.id)));
});

test("settled from the real root link: a root accepted by the deadline links even when the timeout scan runs late; a late root and another generation never do; a root already there links at registration", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 5, ["om_root01", "om_root01", "om_root01", "om_root01", "om_other_root"]);
  const installId = s.installId;
  const t0 = new Date(Date.now() - 60 * 60_000);
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const [ra, rb, rc, rd, re] = s.rows;
  const register = async (reply: typeof ra, when: Date) => (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: reply!.ingress.id, at: when })))!;
  const settle = (waitId: string, when: Date) => db.transaction((tx) => settleFeishuThreadRootWait(tx, { waitId, at: when }));

  // b: no root by its deadline: before the deadline it keeps waiting, at it it times out.
  const b = await register(rb, at(0));
  assert.equal((await settle(b.id, at(9)))!.state, "waiting");
  assert.equal((await settle(b.id, at(10)))!.state, "timed_out");
  // c: registered 20 minutes earlier, so its deadline (at -10) is before the root.
  const c = await register(rc, at(-20));
  // a: registered at 0; nobody wakes it.
  const a = await register(ra, at(0));
  assert.equal(a.state, "waiting");
  // e: waits for another root, whose only link is in another binding generation.
  const e = await register(re, at(0));
  await s.rootLink({ scope: scopeOf(re!.ingress, installId), providerMessageId: "om_other_root", acceptedAt: at(1), bindingEpoch: re!.ingress.bindingEpoch + 1 });

  // The root is accepted at +1 minute.
  const link = await s.rootLink({ scope: scopeOf(ra!.ingress, installId), providerMessageId: "om_root01", acceptedAt: at(1) });
  // A timeout scan an hour late still puts a into the thread: its root was accepted in time.
  const lateA = await settle(a.id, at(60));
  assert.deepEqual([lateA!.state, lateA!.rootLinkId, lateA!.rootAcceptedAt!.getTime()], ["root_linked", link.id, at(1).getTime()]);
  assert.equal((await settle(a.id, at(61)))!.state, "root_linked", "decided once");
  // c's root came after c's deadline: top level, never the thread.
  assert.equal((await settle(c.id, at(60)))!.state, "timed_out");
  // b stays timed out although its root now exists.
  assert.equal((await settle(b.id, at(60)))!.state, "timed_out");
  // e: the other generation's root never links it.
  assert.equal((await settle(e.id, at(60)))!.state, "timed_out");
  // d: registered after its root was accepted: linked at registration.
  const d = await register(rd, at(2));
  assert.deepEqual([d.state, d.rootLinkId], ["root_linked", link.id]);

  // The database holds the boundaries too.
  await assert.rejects(db.update(feishuThreadRootWaits).set({ state: "root_linked", resolvedAt: at(60), rootLinkId: link.id, rootAcceptedAt: at(11) }).where(eq(feishuThreadRootWaits.id, e.id)));
  // Delivery: owed until marked in the reply's commit, then never again.
  assert.deepEqual((await listUndeliveredFeishuThreadRootWaits(db, { limit: 10 })).map((row) => row.id).sort(), [a.id, b.id, c.id, d.id, e.id].sort());
  assert.equal(await db.transaction((tx) => markFeishuThreadRootWaitDelivered(tx, { waitId: a.id, at: at(61) })), true);
  assert.equal(await db.transaction((tx) => markFeishuThreadRootWaitDelivered(tx, { waitId: a.id, at: at(61) })), false);
  assert.ok(!(await listUndeliveredFeishuThreadRootWaits(db, { limit: 10 })).some((row) => row.id === a.id));
  assert.deepEqual(await listDueFeishuThreadRootWaits(db, { at: at(120), limit: 10 }), [], "nothing left waiting");
});

test("timeouts never come early and a waiting row is never delivered; binding_changed only from waiting", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 1);
  const { ingress, inboundEventId } = s.rows[0]!;
  const t0 = new Date(Date.now() - 60 * 60_000);
  void inboundEventId;
  const wait = (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: ingress.id, at: t0 })))!;
  assert.deepEqual((await listDueFeishuThreadRootWaits(db, { at: new Date(t0.getTime() + 9 * 60_000), limit: 10 })), []);
  assert.deepEqual((await listDueFeishuThreadRootWaits(db, { at: new Date(t0.getTime() + 10 * 60_000), limit: 10 })).map((row) => row.id), [wait.id]);
  await assert.rejects(db.update(feishuThreadRootWaits).set({ state: "timed_out", resolvedAt: t0 }).where(eq(feishuThreadRootWaits.id, wait.id)), "the CHECK refuses an early timeout");
  assert.equal(await db.transaction((tx) => markFeishuThreadRootWaitDelivered(tx, { waitId: wait.id, at: new Date() })), false);
  assert.equal((await db.transaction((tx) => markFeishuThreadRootWaitBindingChanged(tx, { waitId: wait.id, at: new Date() })))?.state, "binding_changed");
  assert.equal(await db.transaction((tx) => markFeishuThreadRootWaitBindingChanged(tx, { waitId: wait.id, at: new Date() })), null);
});

test("a wait names exactly its ingress row's hand-off; disconnect cancels what is still owed (waiting, or chosen but undelivered) and ends those shared events; delivered results stay", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 4);
  const [one, two, three, four] = s.rows;
  // A wait can only name its own row's hand-off: the key refuses another row's shared event.
  await assert.rejects(db.insert(feishuThreadRootWaits).values({
    registrationId: s.registrationId, ingressEventId: one!.ingress.id, inboundEventId: two!.inboundEventId, installId: s.installId,
    bindingId: one!.ingress.bindingId, bindingEpoch: 1, connectionEpoch: one!.ingress.connectionEpoch, providerRootId: "om_root01",
    createdAt: new Date(), deadlineAt: new Date(Date.now() + 10 * 60_000),
  }));
  const t0 = new Date(Date.now() - 20 * 60_000);
  const register = async (reply: typeof one) => (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: reply!.ingress.id, at: t0 })))!;
  const waiting = await register(one);
  const moved = await register(two);
  await db.transaction((tx) => markFeishuThreadRootWaitBindingChanged(tx, { waitId: moved.id, at: new Date() }));
  const undelivered = await register(three);
  await db.transaction((tx) => settleFeishuThreadRootWait(tx, { waitId: undelivered.id, at: new Date() }));
  const delivered = await register(four);
  await db.transaction((tx) => settleFeishuThreadRootWait(tx, { waitId: delivered.id, at: new Date() }));
  await db.transaction((tx) => markFeishuThreadRootWaitDelivered(tx, { waitId: delivered.id, at: new Date() }));
  await db.update(externalInboundEvents).set({
    status: "dead", encryptedPayload: null, envelopeKeyId: null, payloadExpiresAt: null, payloadErasedAt: new Date(),
    payloadTombstoneDigest: "0".repeat(64), outcomeReason: "test_committed_elsewhere",
  }).where(eq(externalInboundEvents.id, four!.inboundEventId));

  await s.runtime.controlPlane.disconnect({ serverId: s.serverId, requestingUserId: s.ownerId, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch });
  const rows = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.registrationId, s.registrationId));
  const state = (id: string) => rows.find((row) => row.id === id)!.state;
  assert.equal(state(waiting.id), "cancelled");
  assert.equal(state(undelivered.id), "cancelled", "a chosen but undelivered result is cancelled too");
  assert.equal(state(moved.id), "binding_changed", "a result that owes nothing stays");
  assert.equal(state(delivered.id), "timed_out", "a delivered result stays");
  assert.deepEqual(await listUndeliveredFeishuThreadRootWaits(db, { limit: 10 }), [], "a restart scan finds nothing to send");
  const inbound = await db.select().from(externalInboundEvents);
  const status = (id: string) => inbound.find((row) => row.id === id)!.status;
  assert.equal(status(one!.inboundEventId), "revoked");
  assert.equal(status(three!.inboundEventId), "revoked");
  assert.equal(status(two!.inboundEventId), "revoked", "ended when its pair changed (binding_changed)");
  assert.equal(status(four!.inboundEventId), "dead");
  const [ended] = inbound.filter((row) => row.id === one!.inboundEventId);
  assert.deepEqual([ended!.encryptedPayload, ended!.outcomeReason], [null, "registration_disconnected"]);
});

test("deleting a shared inbound event (the purge's channel step) takes its wait with it and clears the inbox row's link", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 1);
  const { ingress, inboundEventId } = s.rows[0]!;
  await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: ingress.id, at: new Date() }));
  await db.delete(externalInboundEvents).where(eq(externalInboundEvents.id, inboundEventId));
  assert.deepEqual(await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.ingressEventId, ingress.id)), []);
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.id, ingress.id));
  assert.equal(row!.materializedInboundEventId, null);
});

test("registering is refused for a hand-off that is no longer live: after disconnect, after unpair, or once its shared event finished; nothing is written", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 3);
  const [one, two, three] = s.rows;
  const as = { serverId: s.serverId, requestingUserId: s.ownerId };
  // Shared event already finished.
  await db.update(externalInboundEvents).set({
    status: "dead", encryptedPayload: null, envelopeKeyId: null, payloadExpiresAt: null, payloadErasedAt: new Date(),
    payloadTombstoneDigest: "0".repeat(64), outcomeReason: "test_finished",
  }).where(eq(externalInboundEvents.id, three!.inboundEventId));
  assert.equal(await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: three!.ingress.id, at: new Date() })), null);
  // Unpaired (the binding revoked, a new epoch).
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, two!.ingress.bindingId));
  await s.runtime.controlPlane.unpair({ ...as, bindingId: binding!.id, expectedBindingEpoch: binding!.bindingEpoch });
  assert.equal(await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: two!.ingress.id, at: new Date() })), null);
  // Disconnected.
  await s.runtime.controlPlane.disconnect({ ...as, expectedRegistrationId: s.registrationId, expectedConnectionEpoch: s.connectionEpoch });
  assert.equal(await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: one!.ingress.id, at: new Date() })), null);
  assert.deepEqual(await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.registrationId, s.registrationId)), []);
  assert.deepEqual(await listUndeliveredFeishuThreadRootWaits(db, { limit: 10 }), []);
});

test("a pair change ends what is still owed: a chosen but undelivered result becomes binding_changed and its shared event ends; a delivered one stays", async ({ seed, db }) => {
  const s = await handedOffReplies(seed, db, 2);
  const [one, two] = s.rows;
  const t0 = new Date(Date.now() - 30 * 60_000);
  const register = async (reply: typeof one) => (await db.transaction((tx) => registerFeishuThreadRootWait(tx, { ingressEventId: reply!.ingress.id, at: t0 })))!;
  const owed = await register(one);
  const delivered = await register(two);
  for (const wait of [owed, delivered]) assert.equal((await db.transaction((tx) => settleFeishuThreadRootWait(tx, { waitId: wait.id, at: new Date() })))!.state, "timed_out");
  await db.transaction((tx) => markFeishuThreadRootWaitDelivered(tx, { waitId: delivered.id, at: new Date() }));

  const ended = await db.transaction((tx) => markFeishuThreadRootWaitBindingChanged(tx, { waitId: owed.id, at: new Date() }));
  assert.equal(ended?.state, "binding_changed");
  assert.equal(ended!.resolvedAt!.getTime() <= Date.now(), true);
  assert.equal(await db.transaction((tx) => markFeishuThreadRootWaitBindingChanged(tx, { waitId: delivered.id, at: new Date() })), null, "a delivered result keeps its state");
  assert.deepEqual(await listUndeliveredFeishuThreadRootWaits(db, { limit: 10 }), [], "the restart scan finds nothing to send");
  const inbound = await db.select().from(externalInboundEvents);
  assert.equal(inbound.find((row) => row.id === one!.inboundEventId)!.status, "revoked");
  assert.equal(inbound.find((row) => row.id === one!.inboundEventId)!.outcomeReason, "binding_changed");
  assert.equal(inbound.find((row) => row.id === two!.inboundEventId)!.status, "queued", "the delivered reply's event is not touched here");
  const [final] = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, delivered.id));
  assert.equal(final!.state, "timed_out");
});
