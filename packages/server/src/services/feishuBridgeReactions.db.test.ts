// #botiverse-raft-IM-bridge:#81 ③: Raft reactions to Feishu, end to end against the fake Feishu server. A Raft
// message is sent to the paired group by the real outbound runtime; Raft reactions on it go through the real
// reaction service, the Feishu command handler and the Feishu reaction worker. The bot's reaction appears with the
// first Raft reaction and goes with the last; only the app's own reaction is ever taken back; a lost answer is
// checked by listing before anything is sent again; emoji with no Feishu sticker, a missing scope, a refused message
// and the flag off each end or wait as described; Slack's worker never takes a Feishu command.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { externalMessageLinks, externalReactionCommandAttempts, externalReactionCommands, featureFlags, messages, serverMembers, users } from "../db/schema";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { withChannelDelivery } from "../test/orchestratorStub";
import { __resetOrdinaryMessageOutboundAuthorizationResolverForTests } from "./externalDeliveryOutboxService";
import {
  __resetExternalReactionCommandHandlerForTests,
  installExternalReactionCommandHandler,
} from "./externalReactionCommandRuntime";
import { enqueueFeishuReactionAggregateTransition } from "./externalReactionSyncService";
import { processExternalReactionCommandOnce } from "./externalReactionWorkerService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi, type FeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuBridgeOutboundRuntime, type FeishuBridgeOutboundRuntime } from "./feishuBridgeOutboundRuntime";
import { processFeishuReactionCommandOnce } from "./feishuBridgeReactionWorker";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { mutateMessageReaction } from "./messageReactionService";
import { broadcastAndDeliver } from "./messageService";
import type { SlackBridgeProviderRuntime } from "./slackBridgeProviderRuntime";

const CHAT = "oc_reactions01";

let fake: FakeFeishuServer;
let runtimes: FeishuBridgeOutboundRuntime[] = [];
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "Reactions group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
  installExternalReactionCommandHandler("feishu", enqueueFeishuReactionAggregateTransition);
});
afterEach(async () => {
  __resetExternalReactionCommandHandlerForTests();
  for (const runtime of runtimes) await runtime.stop();
  runtimes = [];
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  await fake.close();
});

interface Reactions {
  h: FeishuInboundHarness;
  /** The Raft message, sent to the group. */
  message: typeof messages.$inferSelect;
  /** Its Feishu message id. */
  feishuMessageId: string;
  react(emoji: string, operation: "add" | "remove", userId?: string): Promise<void>;
  /** Runs the Feishu reaction worker until it has nothing due (bounded). */
  work(): Promise<string[]>;
  /** One pass of a worker with its own lease owner (another replica). */
  once(leaseOwner: string): ReturnType<typeof processFeishuReactionCommandOnce>;
  commands(): Promise<Array<typeof externalReactionCommands.$inferSelect>>;
  /** The reaction requests Feishu got, as `METHOD path` without the query. */
  calls(): string[];
  member(): Promise<string>;
}

async function setup(seed: Parameters<typeof createFeishuInboundHarness>[0], db: Parameters<typeof createFeishuInboundHarness>[1], options: {
  /** Wraps the reaction worker's Open API (the sender keeps the real one). */
  reactionApi?: (real: FeishuOpenApi) => FeishuOpenApi;
  /** Wraps the reaction worker's token cache. */
  reactionTokens?: (real: FeishuTenantTokenCache) => FeishuTenantTokenCache;
} = {}): Promise<Reactions> {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const reactionApi = options.reactionApi ? options.reactionApi(api) : api;
  const reactionTokens = options.reactionTokens ? options.reactionTokens(h.runtime.tokens) : h.runtime.tokens;
  const runtime = createFeishuBridgeOutboundRuntime({
    db, api, tokens: h.runtime.tokens, reconciliationKey: "feishu-reaction-test", now: h.now, manualTicks: true,
  });
  runtime.start();
  runtimes.push(runtime);
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const [owner] = await db.select().from(users).where(eq(users.id, h.ownerId));
  const message = await broadcastAndDeliver(io, orchestrator, {
    channelId: h.channelId, content: "react to me", senderType: "user", senderId: h.ownerId, senderName: owner!.name,
  });
  for (let round = 0; round < 4; round += 1) await runtime.runOnce();
  const [link] = await db.select().from(externalMessageLinks).where(eq(externalMessageLinks.raftMessageId, message.id));
  assert.equal(link?.outcomeState, "accepted", "the message reached Feishu");
  const leaseOwner = `feishu-reaction-test:${randomUUID()}`;
  return {
    h,
    message,
    feishuMessageId: link.providerMessageId!,
    async react(emoji, operation, userId = h.ownerId) {
      await mutateMessageReaction({ channelId: h.channelId, messageId: message.id, emoji, actor: { kind: "user", id: userId }, operation });
    },
    async work() {
      const results: string[] = [];
      for (let round = 0; round < 8; round += 1) {
        const result = await processFeishuReactionCommandOnce({ db, api: reactionApi, tokens: reactionTokens, leaseOwner, now: h.now });
        if (result.kind === "empty") break;
        results.push(result.kind === "attempted" ? `${result.state}:${result.outcome}` : `blocked:${result.reason}`);
      }
      return results;
    },
    once: (owner) => processFeishuReactionCommandOnce({ db, api: reactionApi, tokens: reactionTokens, leaseOwner: owner, now: h.now }),
    commands: () => db.select().from(externalReactionCommands).orderBy(externalReactionCommands.createdAt, externalReactionCommands.desiredRevision),
    calls: () => fake.requests.filter((request) => request.route.startsWith("reaction_"))
      .map((request) => `${request.method} ${request.path.replace(/\?.*$/u, "")}`),
    async member() {
      const [user] = await db.insert(users).values({
        email: `reaction-member-${randomUUID()}@raft.test`, name: `member-${randomUUID().slice(0, 8)}`, passwordHash: "test",
      }).returning();
      await db.insert(serverMembers).values({ serverId: h.serverId, userId: user!.id, role: "member" });
      return user!.id;
    },
  };
}

test("the first Raft 👍 adds the bot's THUMBSUP, a second person's adds nothing, and the last one removed takes back only the bot's own", async ({ seed, db }) => {
  const r = await setup(seed, db);
  const other = await r.member();
  // Someone in Feishu reacted with the same sticker: never touched.
  const person = fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "user", operatorId: "ou_person01" });

  await r.react("👍", "add");
  await r.react("👍", "add", other);
  const [added] = await r.commands();
  assert.deepEqual(
    [added!.provider, added!.providerMessageId, added!.providerConversationId, added!.providerReactionKey, added!.desiredPresent, added!.state],
    ["feishu", r.feishuMessageId, CHAT, "THUMBSUP", true, "queued"],
  );
  assert.equal((await r.commands()).length, 1, "the second person's reaction changes nothing in Feishu");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  assert.deepEqual(r.calls(), [`POST /open-apis/im/v1/messages/${r.feishuMessageId}/reactions`]);
  const ours = fake.reactions.find((reaction) => reaction.operatorType === "app");
  assert.deepEqual([ours?.messageId, ours?.emojiType, ours?.operatorId], [r.feishuMessageId, "THUMBSUP", fake.app.appId]);

  await r.react("👍", "remove");
  assert.deepEqual(await r.work(), [], "one Raft reaction is still there");
  await r.react("👍", "remove", other);
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  assert.deepEqual(r.calls().slice(1), [
    `GET /open-apis/im/v1/messages/${r.feishuMessageId}/reactions`,
    `DELETE /open-apis/im/v1/messages/${r.feishuMessageId}/reactions/${encodeURIComponent(ours!.reactionId)}`,
  ]);
  const listed = fake.requests.find((request) => request.route === "reaction_list")!;
  assert.match(listed.path, /[?&]reaction_type=THUMBSUP(&|$)/u, "only that sticker's reactions are listed");
  assert.deepEqual(fake.reactions, [person], "the person's reaction stays");
  assert.deepEqual((await r.commands()).map((command) => [command.desiredRevision, command.desiredPresent, command.state, command.lastErrorClass]), [
    [1, true, "accepted", null],
    [2, false, "accepted", null],
  ]);
});

test("an emoji Feishu has no sticker for is not sent; removing a reaction the bot never added asks nothing more", async ({ seed, db }) => {
  const r = await setup(seed, db);
  await r.react("🚀", "add");
  const [rocket] = await r.commands();
  assert.deepEqual([rocket!.state, rocket!.lastErrorClass], ["deterministic_failure", "unsupported_reaction_mapping"]);
  assert.deepEqual(await r.work(), []);
  assert.deepEqual(r.calls(), []);

  // Added and removed before the worker ran: the removal supersedes the add when it is queued, and Feishu has none.
  await r.react("❤️", "add");
  await r.react("❤️", "remove");
  assert.deepEqual((await r.commands()).slice(1).map((command) => [command.desiredPresent, command.state]), [[true, "superseded"], [false, "queued"]]);
  assert.deepEqual(await r.work(), ["accepted:already_satisfied"]);
  assert.deepEqual(r.calls(), [`GET /open-apis/im/v1/messages/${r.feishuMessageId}/reactions`]);
});

test("an add whose answer was lost is checked by listing first: found, it is done and not added twice", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "disconnect_after" });
  await r.react("✅", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  assert.equal(fake.reactions.length, 1, "Feishu did add it");
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["accepted:reconciled_present"]);
  assert.deepEqual(r.calls().map((call) => call.split(" ")[0]), ["POST", "GET"]);
  assert.equal(fake.reactions.length, 1, "not added a second time");
});

test("a lost add that Feishu did not make is added again after the list shows it absent", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "disconnect_before" });
  await r.react("🎉", "add");
  // The connection closed after the request went out: Feishu may have acted, so the answer is unknown.
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  r.h.advance(31_000);
  // The list shows it absent: the next attempt adds it.
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  assert.deepEqual(r.calls().map((call) => call.split(" ")[0]), ["POST", "GET", "POST"]);
  assert.deepEqual(fake.reactions.map((reaction) => reaction.emojiType), ["PARTY"]);
});

test("a connection without the reaction scope ends that reaction as reaction_scope_missing; a refused message ends it as rejected", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 99991672 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["deterministic_failure:deterministic_failure"]);
  assert.equal((await r.commands())[0]!.lastErrorClass, "reaction_scope_missing");

  fake.injectFault("reaction_add", { kind: "error_code", code: 231003 });
  await r.react("👎", "add");
  assert.deepEqual(await r.work(), ["deterministic_failure:deterministic_failure"]);
  assert.equal((await r.commands())[1]!.lastErrorClass, "reaction_provider_rejected");
  assert.deepEqual(fake.reactions, []);
});

test("a rate limit waits for Feishu's reset and then adds", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "rate_limited", resetSeconds: 3 });
  await r.react("🔥", "add");
  assert.deepEqual(await r.work(), ["retry_wait:rate_limited"]);
  const [waiting] = await r.commands();
  assert.equal(waiting!.nextAttemptAt.getTime() - waiting!.updatedAt.getTime(), 3_000);
  r.h.advance(3_500);
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
});

test("with feishu_bridge_v0 off the command waits unsent; Slack's worker never takes a Feishu command", async ({ seed, db }) => {
  const r = await setup(seed, db);
  await r.react("👍", "add");
  const slack = await processExternalReactionCommandOnce({
    db, provider: {} as SlackBridgeProviderRuntime, leaseOwner: "slack-reaction-test", now: r.h.now,
  });
  assert.deepEqual(slack, { kind: "empty" }, "the Slack worker claims Slack rows only");

  await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  assert.deepEqual(await r.work(), ["blocked:bridge_disabled"]);
  const [paused] = await r.commands();
  assert.deepEqual([paused!.state, paused!.attempts, paused!.lastErrorClass], ["queued", 0, "bridge_disabled"]);
  assert.deepEqual(r.calls(), []);

  await db.update(featureFlags).set({ defaultEnabled: true }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
});

test("a removal whose list never reaches the bot's reaction (200+ of that sticker) stops after 5 attempts instead of retrying forever", async ({ seed, db }) => {
  const r = await setup(seed, db);
  for (let index = 0; index < 200; index += 1) {
    fake.addReaction({ messageId: r.feishuMessageId, emojiType: "OK", operatorType: "user", operatorId: `ou_person${index}` });
  }
  await r.react("👌", "add");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  await r.react("👌", "remove");
  const results: string[] = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    results.push(...await r.work());
    r.h.advance(31_000);
  }
  assert.deepEqual(results, [
    ...Array.from({ length: 4 }, () => "retry_wait:transient_failure"),
    "deterministic_failure:deterministic_failure",
  ]);
  const removal = (await r.commands()).at(-1)!;
  assert.deepEqual([removal.desiredPresent, removal.lastErrorClass], [false, "reaction_reconcile_incomplete"]);
  // Four pages of 50 per attempt, never a DELETE of anyone's reaction.
  assert.equal(r.calls().filter((call) => call.startsWith("GET")).length, 5 * 4);
  assert.ok(!r.calls().some((call) => call.startsWith("DELETE")));
  assert.equal(fake.reactions.length, 201);
});

test("a removal waits while the add it superseded is still in flight, then takes back what that add left in Feishu (peng #18193)", async ({ seed, db }) => {
  let release!: () => void;
  let entered!: () => void;
  const inAdd = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const r = await setup(seed, db, {
    reactionApi: (real) => ({
      ...real,
      async addMessageReaction(token, input) {
        entered();
        await gate;
        return real.addMessageReaction(token, input);
      },
    }),
  });
  await r.react("👍", "add");
  // Replica A claims the add and is held before its request reaches Feishu.
  const replicaA = r.once("replica-a");
  await inAdd;
  // The person takes the reaction back: the removal supersedes the add in flight.
  await r.react("👍", "remove");
  assert.deepEqual(await r.once("replica-b"), { kind: "blocked", commandId: (await r.commands()).at(-1)!.id, reason: "prior_attempt_in_flight" });
  assert.deepEqual(r.calls(), [], "nothing listed or deleted while the add may still land");
  // The add lands late; its own finish is fenced (it was superseded) but records that the attempt ended.
  release();
  await replicaA;
  assert.equal(fake.reactions.length, 1);
  r.h.advance(3_000);
  assert.deepEqual((await r.once("replica-b")).kind, "attempted");
  assert.deepEqual(fake.reactions, [], "the late add is taken back");
  assert.deepEqual((await r.commands()).map((command) => [command.desiredPresent, command.state]), [[true, "superseded"], [false, "accepted"]]);
});

test("a token failure after a lost add keeps the question open: the next attempt lists before it adds (peng #18193)", async ({ seed, db }) => {
  let failNext = false;
  const r = await setup(seed, db, {
    reactionTokens: (real) => ({
      ...real,
      async acquire(id) {
        if (failNext) {
          failNext = false;
          return { kind: "unavailable", reasonCode: "feishu_unavailable" };
        }
        return real.acquire(id);
      },
    }),
  });
  fake.injectFault("reaction_add", { kind: "disconnect_after" });
  await r.react("✅", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  failNext = true;
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["blocked:reaction_credential_unavailable"]);
  assert.equal((await r.commands())[0]!.state, "outcome_unknown");
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["accepted:reconciled_present"]);
  assert.deepEqual(r.calls().map((call) => call.split(" ")[0]), ["POST", "GET"]);
  assert.equal(fake.reactions.length, 1);
});

test("a list's later page that is rate limited waits Feishu's reset; one refused for a missing scope ends as reaction_scope_missing (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  for (let index = 0; index < 60; index += 1) {
    fake.addReaction({ messageId: r.feishuMessageId, emojiType: "HEART", operatorType: "user", operatorId: `ou_heart${index}` });
  }
  await r.react("❤️", "add");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  await r.react("❤️", "remove");
  fake.injectFault("reaction_list", { kind: "none" });
  fake.injectFault("reaction_list", { kind: "rate_limited", resetSeconds: 120 });
  assert.deepEqual(await r.work(), ["retry_wait:rate_limited"]);
  const waiting = (await r.commands()).at(-1)!;
  assert.equal(waiting.nextAttemptAt.getTime() - waiting.updatedAt.getTime(), 120_000);

  r.h.advance(121_000);
  fake.injectFault("reaction_list", { kind: "none" });
  fake.injectFault("reaction_list", { kind: "error_code", code: 99991672 });
  assert.deepEqual(await r.work(), ["deterministic_failure:deterministic_failure"]);
  assert.equal((await r.commands()).at(-1)!.lastErrorClass, "reaction_scope_missing");
});

test("a delete that meets a gone reaction id lists again: the bot's same sticker re-added under a new id is taken back too (peng #18193)", async ({ seed, db }) => {
  let swapped = false;
  const r = await setup(seed, db, {
    reactionApi: (real) => ({
      ...real,
      async deleteMessageReaction(token, input) {
        if (!swapped) {
          // Another client takes the bot's reaction back and adds the same sticker again, between list and delete.
          swapped = true;
          const index = fake.reactions.findIndex((reaction) => reaction.reactionId === input.reactionId);
          const [old] = fake.reactions.splice(index, 1);
          fake.addReaction({ messageId: old!.messageId, emojiType: old!.emojiType, operatorType: "app", operatorId: fake.app.appId });
        }
        return real.deleteMessageReaction(token, input);
      },
    }),
  });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  await r.react("👍", "remove");
  assert.deepEqual(await r.work(), ["retry_wait:transient_failure"]);
  const relisting = (await r.commands()).at(-1)!;
  assert.deepEqual([relisting.lastErrorClass, relisting.nextAttemptAt.getTime() - relisting.updatedAt.getTime()], ["reaction_id_changed", 1_000]);
  assert.equal(fake.reactions.length, 1, "the bot still has THUMBSUP under its new id");
  r.h.advance(1_500);
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  assert.deepEqual(fake.reactions, []);
  assert.deepEqual(r.calls().slice(1).map((call) => call.split(" ")[0]), ["GET", "DELETE", "GET", "DELETE"]);
});

for (const tokenAnswer of ["token", "unavailable"] as const) {
  test(`an add that stalls getting its token past its lease never writes once a removal superseded it (token answer: ${tokenAnswer}; peng #18193)`, async ({ seed, db }) => {
    let release!: () => void;
    let entered!: () => void;
    const inAcquire = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stalled = false;
    const r = await setup(seed, db, {
      reactionTokens: (real) => ({
        ...real,
        async acquire(id) {
          if (!stalled) {
            stalled = true;
            entered();
            await gate;
            if (tokenAnswer === "unavailable") return { kind: "unavailable", reasonCode: "feishu_unavailable" };
          }
          return real.acquire(id);
        },
      }),
    });
    await r.react("👍", "add");
    const replicaA = r.once("replica-a");
    await inAcquire;
    await r.react("👍", "remove");
    // A's lease passes: B no longer waits for it, finds no bot reaction, and is done.
    r.h.advance(61_000);
    const b = await r.once("replica-b");
    assert.deepEqual(b.kind === "attempted" ? [b.state, b.outcome] : b, ["accepted", "already_satisfied"]);
    release();
    const a = await replicaA;
    assert.deepEqual(a.kind === "attempted" ? a.outcome : a.kind === "blocked" ? a.reason : a.kind,
      tokenAnswer === "token" ? "transient_failure" : "reaction_credential_unavailable");
    assert.ok(!r.calls().some((call) => call.startsWith("POST")), "the stalled add never reached Feishu");
    assert.deepEqual(fake.reactions, []);
    assert.deepEqual((await r.commands()).map((command) => [command.desiredPresent, command.state]), [[true, "superseded"], [false, "accepted"]]);
  });
}

test("a removal after an add Feishu answered 231015 (still processing) keeps listing and takes back the add that landed late, even after the old add's own empty check (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  // At 31 s the old add checks: nothing there yet.
  r.h.advance(31_000);
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  await r.react("👍", "remove");
  // The removal finds nothing either, but the earlier add was never confirmed: not done.
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  const waiting = (await r.commands()).at(-1)!;
  assert.deepEqual([waiting.desiredPresent, waiting.lastErrorClass], [false, "reaction_earlier_add_unconfirmed"]);
  // Feishu finishes the earlier add after a minute.
  r.h.advance(61_000);
  fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "app", operatorId: fake.app.appId });
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"], "taken back; the checks go on");
  assert.deepEqual(fake.reactions, []);
  assert.deepEqual(r.calls().slice(-2).map((call) => call.split(" ")[0]), ["GET", "DELETE"]);
});

test("an add whose 231015 answer was never recorded (the worker lost its database before its finish) still holds a removal at 61 s to its checks (peng #18193)", async ({ seed, db }) => {
  let lose = true;
  const r = await setup(seed, db, {
    reactionApi: (real) => ({
      ...real,
      async addMessageReaction(token, input) {
        const answer = await real.addMessageReaction(token, input);
        if (lose) throw new Error("connection to the database lost");
        return answer;
      },
    }),
  });
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  await assert.rejects(r.once("replica-a"), /connection to the database lost/u);
  lose = false;
  const add = (await r.commands()).at(-1)!;
  assert.deepEqual(await db.select({ outcome: externalReactionCommandAttempts.outcome, reason: externalReactionCommandAttempts.safeReasonCode })
    .from(externalReactionCommandAttempts).where(eq(externalReactionCommandAttempts.commandId, add.id)),
  [{ outcome: "outcome_unknown", reason: "reaction_write_started" }], "the write was recorded before it went out");
  await r.react("👍", "remove");
  r.h.advance(61_000);
  // Feishu found nothing yet: not done.
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  // The add lands; the next check takes it back.
  fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "app", operatorId: fake.app.appId });
  r.h.advance(10_100);
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  assert.deepEqual(fake.reactions, []);
});

test("a removal takes back a second, accepted add and still waits for the first, unconfirmed one (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  // Its own check finds nothing, so the add is sent again, and accepted.
  r.h.advance(31_000);
  const again: string[] = [];
  for (let round = 0; round < 4 && !again.includes("accepted:accepted"); round += 1) {
    again.push(...await r.work());
    r.h.advance(31_000);
  }
  assert.deepEqual(again.at(-1), "accepted:accepted");
  assert.equal(fake.reactions.length, 1);
  await r.react("👍", "remove");
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"], "the second is taken back, the first may still land");
  assert.deepEqual(fake.reactions, []);
  // The first add lands late and is taken back too.
  fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "app", operatorId: fake.app.appId });
  r.h.advance(10_100);
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  assert.deepEqual(fake.reactions, []);
});

test("rate-limited lists do not count as checks for an unconfirmed add: five 429s, then the first answer, is the first check (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  await r.react("👍", "remove");
  for (let i = 0; i < 5; i += 1) fake.injectFault("reaction_list", { kind: "rate_limited", resetSeconds: 1 });
  const results: string[] = [];
  for (let round = 0; round < 6; round += 1) {
    results.push(...await r.work());
    r.h.advance(1_100);
  }
  assert.deepEqual(results, [...Array.from({ length: 5 }, () => "retry_wait:rate_limited"), "retry_wait:reconciled_absent"]);
  const removal = (await r.commands()).at(-1)!;
  assert.deepEqual([removal.state, removal.lastErrorClass], ["retry_wait", "reaction_earlier_add_unconfirmed"]);
});

test("an add whose write-started record waited on the database past its lease sends nothing: the lease is checked again right before the POST (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  await r.react("👍", "add");
  // Replica A's record of its write waits on the database (a lock, a slow commit) until the test lets it through.
  let release!: () => void;
  let entered!: () => void;
  const inRecord = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  const slowDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "insert") {
        return (table: typeof externalReactionCommandAttempts) => {
          const builder = target.insert(table);
          if (table !== externalReactionCommandAttempts || gated) return builder;
          gated = true;
          return {
            values: (row: typeof externalReactionCommandAttempts.$inferInsert) => ({
              onConflictDoNothing: () => {
                const insert = builder.values(row).onConflictDoNothing();
                return { then: (ok: (value: unknown) => unknown, fail: (error: unknown) => unknown) => {
                  entered();
                  return gate.then(() => insert).then(ok, fail);
                } };
              },
            }),
          };
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const api = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const replicaA = processFeishuReactionCommandOnce({ db: slowDb, api, tokens: r.h.runtime.tokens, leaseOwner: "replica-a", now: r.h.now });
  await inRecord;
  // The person takes it back; past A's lease, B finds no bot reaction and is done.
  await r.react("👍", "remove");
  r.h.advance(61_000);
  const b = await r.once("replica-b");
  assert.deepEqual(b.kind === "attempted" ? [b.state, b.outcome] : b, ["accepted", "already_satisfied"]);
  release();
  const a = await replicaA;
  assert.deepEqual(a.kind === "attempted" ? a.outcome : a, "transient_failure");
  assert.ok(!r.calls().some((call) => call.startsWith("POST")), "the add whose lease passed never reached Feishu");
  assert.deepEqual(fake.reactions, []);
  const add = (await r.commands()).find((command) => command.desiredPresent)!;
  assert.deepEqual(await db.select({ reason: externalReactionCommandAttempts.safeReasonCode })
    .from(externalReactionCommandAttempts).where(eq(externalReactionCommandAttempts.commandId, add.id)),
  [{ reason: "reaction_lease_lost" }], "the attempt's end replaced its write-started record");
});

test("a list that cannot reach the bot's reaction once, after four completed checks, does not end the removal: only such lists count toward their limit (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  await r.react("👍", "remove");
  const results: string[] = [];
  for (const wait of [0, 10_000, 30_000, 60_000]) {
    r.h.advance(wait + 100);
    results.push(...await r.work());
  }
  assert.deepEqual(results, Array.from({ length: 4 }, () => "retry_wait:reconciled_absent"));
  // 201 people add 👍 for a while: the list cannot reach the bot's reaction.
  for (let index = 0; index < 201; index += 1) {
    fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "user", operatorId: `ou_person${index}` });
  }
  r.h.advance(120_100);
  assert.deepEqual(await r.work(), ["retry_wait:transient_failure"]);
  // They take theirs back, and the unconfirmed add lands: the next check takes it back.
  fake.reactions.splice(0, fake.reactions.length);
  fake.addReaction({ messageId: r.feishuMessageId, emojiType: "THUMBSUP", operatorType: "app", operatorId: fake.app.appId });
  r.h.advance(120_100);
  assert.deepEqual(await r.work(), ["retry_wait:reconciled_absent"]);
  assert.deepEqual(fake.reactions, []);
});

test("a list answered 502 while checking a stalled add is not an add that may land: the removal after it ends normally (peng #18193)", async ({ seed, db }) => {
  let release!: () => void;
  let entered!: () => void;
  const inAcquire = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let stalled = false;
  const r = await setup(seed, db, {
    reactionTokens: (real) => ({
      ...real,
      async acquire(id) {
        if (!stalled) {
          stalled = true;
          entered();
          await gate;
        }
        return real.acquire(id);
      },
    }),
  });
  await r.react("👍", "add");
  const replicaA = r.once("replica-a");
  await inAcquire;
  // A's lease passes; B takes the add over, checks first, and Feishu answers the list 502.
  r.h.advance(61_000);
  fake.injectFault("reaction_list", { kind: "server_error", httpStatus: 502 });
  const b = await r.once("replica-b");
  assert.deepEqual(b.kind === "attempted" ? [b.state, b.outcome] : b, ["outcome_unknown", "transient_failure"]);
  release();
  await replicaA;
  assert.deepEqual(r.calls().map((call) => call.split(" ")[0]), ["GET"], "only a GET so far");
  await r.react("👍", "remove");
  assert.deepEqual(await r.work(), ["accepted:already_satisfied"]);
  assert.deepEqual(fake.reactions, []);
});

test("a removal after an unconfirmed add that never lands ends reaction_outcome_unconfirmed after about 9 minutes of checks, not accepted (peng #18193)", async ({ seed, db }) => {
  const r = await setup(seed, db);
  fake.injectFault("reaction_add", { kind: "error_code", code: 231015 });
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["outcome_unknown:outcome_unknown"]);
  await r.react("👍", "remove");
  const results: string[] = [];
  for (const wait of [0, 10_000, 30_000, 60_000, 120_000, 300_000]) {
    r.h.advance(wait + 100);
    results.push(...await r.work());
  }
  assert.deepEqual(results, [
    ...Array.from({ length: 5 }, () => "retry_wait:reconciled_absent"),
    "deterministic_failure:reconciled_absent",
  ]);
  assert.equal((await r.commands()).at(-1)!.lastErrorClass, "reaction_outcome_unconfirmed");
  assert.ok(!r.calls().some((call) => call.startsWith("DELETE")));

  // That removal answered for the add: a new add and removal later end normally.
  await r.react("👍", "add");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  await r.react("👍", "remove");
  assert.deepEqual(await r.work(), ["accepted:accepted"]);
  await r.react("❤️", "add");
  await r.react("❤️", "remove");
  assert.deepEqual(await r.work(), ["accepted:already_satisfied"], "another sticker is not held back");
});
