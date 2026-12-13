// IM members named with `@` in a Raft body (design #botiverse-raft-IM-bridge:#82, Tenny + Warden): read
// once at send from the stored body, recorded with the member's IM id and place, and sent to Feishu as a
// real @ there; through the real send, the shared outbox and worker, and the Feishu runtime, against the
// fake Feishu server. Feishu stands for both IMs: the matching, the Raft-first rule and the facts are the
// shared path (imMemberMentionService); Slack's place-based render is unit-tested in slackProviderAdapter.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  agents,
  channelAgents,
  channelHumans,
  externalActorProjections,
  externalAddressabilityProjections,
  externalChannelBindings,
  externalMentionFacts,
  featureFlags,
  messageMentions,
  messages,
  users,
} from "../db/schema";
import { seedJointChannel } from "../test/integration/jointFixture";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { withChannelDelivery } from "../test/orchestratorStub";
import { __resetOrdinaryMessageOutboundAuthorizationResolverForTests } from "./externalDeliveryOutboxService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuBridgeOutboundRuntime, type FeishuBridgeOutboundRuntime } from "./feishuBridgeOutboundRuntime";
import {
  collidesWithRaftName,
  imMemberInboundLabeler,
  raftNameCollisionKeys,
  serversSeeingChannel,
  type ImMemberMentionOutcome,
} from "./imMemberMentionService";
import {
  broadcastAndDeliver,
  getSenderImMemberMentionOutcomes,
  getSenderUnresolvedMentionHandles,
  listMessagesByIds,
  recordEditedMessageMentions,
} from "./messageService";

const CHAT = "oc_immention01";
const ZHANG = { openId: "ou_zhangsan0001", name: "张三" };
const LI = { openId: "ou_lisi00000001", name: "Li Si" };

let fake: FakeFeishuServer;
let runtimes: FeishuBridgeOutboundRuntime[] = [];
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "IM mention group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  for (const runtime of runtimes) await runtime.stop();
  runtimes = [];
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  await fake.close();
});

type Db = Parameters<typeof createFeishuInboundHarness>[1];

/** The retired `im_member_at_mentions_v0` row (#84) as an environment may still hold it, turned off: nothing reads it. */
async function leaveRetiredFlagRowOff(db: Db) {
  await db.insert(featureFlags).values({
    key: "im_member_at_mentions_v0", randomizationUnit: "server", defaultEnabled: false, enabled: true, salt: "im-member-mentions-test",
  }).onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: false, enabled: true, killSwitch: false } });
}

interface Harness {
  h: FeishuInboundHarness;
  /** Projection id by open_id, after the group's members are synced. */
  ids: Map<string, string>;
  send(content: string, options?: { agentId?: string; picks?: Array<{ id: string; name: string }> }): Promise<{
    message: Awaited<ReturnType<typeof broadcastAndDeliver>>;
    outcomes: ImMemberMentionOutcome[];
  }>;
  facts(messageId: string): Promise<Array<typeof externalMentionFacts.$inferSelect>>;
  /** What Feishu was sent, as text without the author line, in order. */
  sent(): Promise<string[]>;
}

async function harness(seed: Parameters<typeof createFeishuInboundHarness>[0], db: Db, list: Array<{ openId: string; name: string }>): Promise<Harness> {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  fake.chats.get(CHAT)!.members = list.map((member) => ({ ...member, tenantKey: fake.app.tenantKey }));
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  const actors = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, h.registrationId));
  const ids = new Map(actors.map((actor) => [actor.externalActorId, actor.id]));
  const runtime = createFeishuBridgeOutboundRuntime({
    db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), tokens: h.runtime.tokens,
    reconciliationKey: "im-member-mentions-test", now: h.now, manualTicks: true, log: () => {}, onNotices: () => {},
  });
  runtime.start();
  runtimes.push(runtime);
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const orchestrator = withChannelDelivery({ deliverMessage: async () => undefined }) as never;
  const [owner] = await db.select().from(users).where(eq(users.id, h.ownerId));
  return {
    h, ids,
    async send(content, options = {}) {
      const message = await broadcastAndDeliver(io, orchestrator, {
        channelId: h.channelId,
        senderType: options.agentId ? "agent" : "user",
        senderId: options.agentId ?? h.ownerId,
        senderName: options.agentId ? "helper" : owner!.name,
        content,
        mentionContract: "v2",
        ...(options.picks ? { imMemberMentionPicks: options.picks } : {}),
      });
      return { message, outcomes: getSenderImMemberMentionOutcomes(message) };
    },
    facts: (messageId) => db.select().from(externalMentionFacts).where(eq(externalMentionFacts.messageId, messageId)),
    async sent() {
      for (let round = 0; round < 6; round += 1) await runtime.runOnce();
      return fake.messages.map((message) => {
        const parsed = JSON.parse(message.content) as { text?: string; zh_cn?: { content: Array<Array<{ text: string }>> } };
        // A post's author is its title; a text message's is its `name：` first line.
        return parsed.text?.replace(/^[^\n]*：\n/u, "") ?? parsed.zh_cn!.content[0]?.[0]?.text ?? "";
      });
    },
  };
}

test("an agent's bare @name of the one current member becomes a real @ at its place, with the member's id, place and label recorded; the receipt says who", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const agentId = await o.h.addAgent("helper");
  const { message, outcomes } = await o.send("请 @张三 看一下", { agentId });
  const facts = await o.facts(message.id);
  assert.deepEqual(facts.map((fact) => [fact.externalActorId, fact.handleAtSendTime, fact.spanStart, fact.spanEnd, fact.resolutionReason]),
    [[ZHANG.openId, "@张三", 2, 5, "unique_dangling_handle"]]);
  assert.deepEqual(outcomes, [{ label: "@张三", status: "notified", provider: "feishu", member: { projectionId: o.ids.get(ZHANG.openId)!, displayName: "张三" } }]);
  // Not an unknown Raft handle, and nothing in the receipt names the member's Feishu id.
  assert.deepEqual(getSenderUnresolvedMentionHandles(message), []);
  assert.ok(!JSON.stringify(outcomes).includes("ou_"));
  // The chip's place travels with the live message and every re-read.
  assert.deepEqual((message as { externalMentionSpans?: unknown }).externalMentionSpans,
    [{ id: o.ids.get(ZHANG.openId)!, label: "@张三", start: 2, end: 5 }]);
  const [listed] = await listMessagesByIds([message.id]);
  assert.deepEqual((listed as { externalMentionSpans?: unknown }).externalMentionSpans,
    [{ id: o.ids.get(ZHANG.openId)!, label: "@张三", start: 2, end: 5 }]);
  assert.deepEqual(await o.sent(), [`请 <at user_id="${ZHANG.openId}"></at> 看一下`]);
});

test("a name with a space is written with its source and read back to the nearest @ (Tenny #82 point 3); the bare @ before it stays a Raft mention", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const { message, outcomes } = await o.send(`@${owner!.name} 请看 @Li Si（飞书） and @Li(飞书)`);
  assert.deepEqual(outcomes.map((outcome) => [outcome.label, outcome.status]), [["@Li Si（飞书）", "notified"], ["@Li(飞书)", "not_notified"]]);
  assert.deepEqual((await o.facts(message.id)).map((fact) => fact.externalActorId), [LI.openId]);
  // The owner's own mention is still a Raft mention row; the Feishu member's is not.
  const rows = await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id));
  assert.deepEqual(rows.map((row) => row.targetId), [o.h.ownerId]);
  const [text] = await o.sent();
  assert.ok(text!.includes(`请看 <at user_id="${LI.openId}"></at> and @Li(飞书)`), text);
});

test("Raft first: a bare @name that is a Raft account (handle or display name) or looks like one stays text and the receipt says to add the source; the marked form reaches the member", async ({ seed, db }) => {
  const TENNY = { openId: "ou_tenny0000001", name: "Tеnny" }; // Cyrillic е
  const o = await harness(seed, db, [ZHANG, TENNY]);
  // A Raft person whose display name is 张三 (handle zhangsan), and an agent called Tenny.
  const zhangsan = await seed.human({ name: `zhangsan-${randomUUID().slice(0, 6)}`, displayName: "张三" });
  const { addMember } = await import("./serverService");
  await addMember(o.h.serverId, zhangsan.id);
  const [tenny] = await db.insert(agents).values({ serverId: o.h.serverId, name: "Tenny", runtime: "codex" }).returning();
  const bare = await o.send("@张三 and @Tеnny");
  assert.deepEqual(bare.outcomes.map((outcome) => [outcome.label, outcome.status, outcome.status === "not_notified" ? outcome.reason : null]),
    [["@张三", "not_notified", "write_marked_form"], ["@Tеnny", "not_notified", "write_marked_form"]]);
  // The hint never says which account it looks like.
  assert.ok(!JSON.stringify(bare.outcomes).includes(zhangsan.id) && !JSON.stringify(bare.outcomes).includes(tenny!.id));
  assert.deepEqual(await o.facts(bare.message.id), []);
  const marked = await o.send("@张三（飞书） and @Tеnny（飞书）");
  assert.deepEqual((await o.facts(marked.message.id)).map((fact) => fact.externalActorId).sort(), [TENNY.openId, ZHANG.openId].sort());
  const sent = await o.sent();
  assert.equal(sent[0], "@张三 and @Tеnny");
  assert.equal(sent[1], `<at user_id="${ZHANG.openId}"></at> and <at user_id="${TENNY.openId}"></at>`);
});

test("two members with one name: nobody is @, and the receipt lists them by display name and projection id; binding one by id reaches that one", async ({ seed, db }) => {
  const ZHANG2 = { openId: "ou_zhangsan0002", name: "张三" };
  const o = await harness(seed, db, [ZHANG, ZHANG2]);
  const ambiguous = await o.send("@张三 hi");
  const [outcome] = ambiguous.outcomes;
  assert.equal(outcome!.status === "not_notified" && outcome.reason, "ambiguous");
  assert.deepEqual(outcome!.status === "not_notified" ? outcome.candidates?.map((candidate) => candidate.projectionId).sort() : null,
    [o.ids.get(ZHANG.openId)!, o.ids.get(ZHANG2.openId)!].sort());
  assert.ok(!JSON.stringify(ambiguous.outcomes).includes("ou_"));
  assert.deepEqual(await o.facts(ambiguous.message.id), []);
  const picked = await o.send("@张三 hi", { picks: [{ id: o.ids.get(ZHANG2.openId)!, name: "@张三" }] });
  assert.deepEqual((await o.facts(picked.message.id)).map((fact) => [fact.externalActorId, fact.spanStart]), [[ZHANG2.openId, 0]]);
});

test("Warden #82 point 2: an id that is not a current member here gets one answer, whether unknown, another pair's member or one who left", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const local = await createFakeFeishuServer({ app: { appId: "cli_immention02" } });
  local.addChat({ chatId: "oc_immention02", name: "Other", external: false, chatType: "private", chatMode: "group", members: [{ ...ZHANG, tenantKey: local.app.tenantKey }] });
  try {
    const other = await createFeishuInboundHarness(seed, db, local, { chatId: "oc_immention02" });
    assert.equal(await other.inbound().memberSync!.syncPair(other.bindingId), "synced");
    const [foreign] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, other.registrationId));
    // Li left: a newer removed row.
    fake.chats.get(CHAT)!.members = [{ ...ZHANG, tenantKey: fake.app.tenantKey }];
    o.h.advance(31 * 60_000);
    assert.equal(await o.h.inbound().memberSync!.syncPair(o.h.bindingId), "synced");
    const answers = [];
    for (const id of [randomUUID(), foreign!.id, o.ids.get(LI.openId)!]) {
      const { message, outcomes } = await o.send("@Li Si（飞书）", { picks: [{ id, name: "@Li Si（飞书）" }] });
      assert.deepEqual(await o.facts(message.id), []);
      answers.push(outcomes);
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.deepEqual(answers[1], answers[2]);
    assert.deepEqual(answers[0], [{ label: "@Li Si（飞书）", status: "not_notified", reason: "no_current_member", provider: "feishu" }]);
  } finally {
    await local.close();
  }
});

test("Warden #82 point 1: a mention gives the member nothing: no channel member, no Raft mention row, the binding unchanged", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG]);
  const before = {
    humans: await db.select().from(channelHumans).where(eq(channelHumans.channelId, o.h.channelId)),
    agents: await db.select().from(channelAgents).where(eq(channelAgents.channelId, o.h.channelId)),
    binding: await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId)),
    rows: await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.bindingId, o.h.bindingId)),
  };
  const { message } = await o.send("@张三 hello");
  assert.equal((await o.facts(message.id)).length, 1);
  assert.deepEqual(await db.select().from(channelHumans).where(eq(channelHumans.channelId, o.h.channelId)), before.humans);
  assert.deepEqual(await db.select().from(channelAgents).where(eq(channelAgents.channelId, o.h.channelId)), before.agents);
  assert.deepEqual(await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, o.h.bindingId)), before.binding);
  assert.deepEqual(await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.bindingId, o.h.bindingId)), before.rows);
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id)), []);
});

test("quotes, code and links are not read; a group-ping name never is", async ({ seed, db }) => {
  const ALL = { openId: "ou_everyone0001", name: "所有人" };
  const o = await harness(seed, db, [ZHANG, ALL]);
  const quoted = await o.send("> @张三 said so\n\n`@张三` and [@张三](https://example.com) and @所有人");
  assert.deepEqual(await o.facts(quoted.message.id), []);
  assert.deepEqual(quoted.outcomes, []);
  const sent = await o.sent();
  assert.ok(sent.every((text) => !text.includes("<at")), sent.join("\n"));
});

test("#84: a leftover im_member_at_mentions_v0 row turned off changes nothing: the member is still called", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG]);
  await leaveRetiredFlagRowOff(db);
  const { message, outcomes } = await o.send("@张三 hi");
  assert.deepEqual((await o.facts(message.id)).map((fact) => fact.externalActorId), [ZHANG.openId]);
  assert.deepEqual(outcomes.map((outcome) => [outcome.label, outcome.status]), [["@张三", "notified"]]);
});

test("#86 (Sage): an old +feishu:\"name\" / +slack:name label calls no one; the receipt says so once, with the @名字（飞书） to write or that no one has the name", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const agentId = await o.h.addAgent("helper");
  // No `@` at all: the old label alone is still read.
  const alone = await o.send('请 +feishu:"张三" 看一下', { agentId });
  assert.deepEqual(alone.outcomes, [{ label: '+feishu:"张三"', status: "not_notified", reason: "old_label", provider: "feishu", write: "@张三（飞书）" }]);
  assert.deepEqual(await o.facts(alone.message.id), []);
  const mixed = await o.send('+feishu:"Ghost" and +slack:bob, @Li Si（飞书）, +feishu:"Ghost" again\n\n> +feishu:"张三" said so', { agentId });
  assert.deepEqual(mixed.outcomes, [
    { label: '+feishu:"Ghost"', status: "not_notified", reason: "old_label", provider: "feishu" },
    { label: "+slack:bob", status: "not_notified", reason: "not_bridged_to_provider", provider: "feishu" },
    { label: "@Li Si（飞书）", status: "notified", provider: "feishu", member: { projectionId: o.ids.get(LI.openId)!, displayName: "Li Si" } },
  ]);
  assert.deepEqual((await o.facts(mixed.message.id)).map((fact) => fact.externalActorId), [LI.openId]);
  // The replacement it names reaches the member.
  const follow = await o.send("请 @张三（飞书） 看一下", { agentId });
  assert.deepEqual((await o.facts(follow.message.id)).map((fact) => fact.externalActorId), [ZHANG.openId]);
  const sent = await o.sent();
  assert.ok(!sent[0]!.includes("<at"), sent[0]);
});

test("at most 10 members per message: the 11th stays text and the receipt says why", async ({ seed, db }) => {
  const list = Array.from({ length: 11 }, (_, index) => ({ openId: `ou_member${String(index).padStart(6, "0")}`, name: `m${index}` }));
  const o = await harness(seed, db, list);
  const { message, outcomes } = await o.send(list.map((member) => `@${member.name}`).join(" "));
  assert.equal((await o.facts(message.id)).length, 10);
  assert.deepEqual(outcomes.filter((outcome) => outcome.status === "not_notified").map((outcome) => outcome.label), ["@m10"]);
});

test("Warden #82: the Raft names compared are every server's that sees the channel (a joint channel's other side too)", async ({ seed, db }) => {
  const owner = await seed.human();
  const host = await seed.server({ owner });
  const other = await seed.server({ owner: await seed.human() });
  const joint = await seedJointChannel({ name: `joint-${randomUUID().slice(0, 6)}`, serverIds: [host.id, other.id], createdByUserId: owner.id });
  await db.insert(agents).values({ serverId: other.id, name: "Bohan", runtime: "codex" });
  const servers = await serversSeeingChannel(db, host.id, joint.projections[0]!.id);
  assert.deepEqual([...servers].sort(), [host.id, other.id].sort());
  const keys = await raftNameCollisionKeys(db, servers);
  assert.equal(collidesWithRaftName("bohan", keys), true);
  assert.equal(collidesWithRaftName("Bоhan", keys), true); // Cyrillic о
  assert.equal(collidesWithRaftName("Bohan2", keys), false);
  const alone = await raftNameCollisionKeys(db, await serversSeeingChannel(db, host.id, (await seed.channel({ server: host, members: [owner] })).id));
  assert.equal(collidesWithRaftName("bohan", alone), false);
});

test("review: prose that ends in a marker keeps its Raft @; a spaced marked name a member has is never read as a Raft @", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const [owner] = await db.select().from(users).where(eq(users.id, o.h.ownerId));
  const [li] = await db.insert(agents).values({ serverId: o.h.serverId, name: "Li", runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: o.h.channelId, agentId: li!.id });
  const mentionedIds = async (messageId: string) => (await db.select().from(messageMentions)
    .where(eq(messageMentions.messageId, messageId))).map((row) => row.targetId);

  const prose = await o.send(`@${owner!.name} 这个是同步到（飞书）的消息吗`);
  assert.deepEqual(await mentionedIds(prose.message.id), [o.h.ownerId]);
  assert.deepEqual(prose.outcomes, [], "the Raft @ is the mention; the prose is not an IM label");
  assert.deepEqual(await o.facts(prose.message.id), []);

  // Warden's cases: a marker later in the sentence leaves the Raft @ alone, in either marker form.
  for (const text of [`@${owner!.name} 帮我问一下 Bob（飞书）`, `@${owner!.name} 这个飞书(feishu)的事你跟一下`]) {
    const sent = await o.send(text);
    assert.deepEqual(await mentionedIds(sent.message.id), [o.h.ownerId], text);
  }

  const member = await o.send("@Li Si（飞书） hi");
  assert.deepEqual(await mentionedIds(member.message.id), [], "the agent Li is not mentioned by the member's name");
  assert.deepEqual((await o.facts(member.message.id)).map((fact) => fact.externalActorId), [LI.openId]);

  // A marked label that names no member is Raft's to read, but a first word Raft would cut short is not:
  // `@bob.smith（飞书）` never reads as `@bob`.
  const [bob] = await db.insert(agents).values({ serverId: o.h.serverId, name: "bob", runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: o.h.channelId, agentId: bob!.id });
  const dotted = await o.send("@bob.smith（飞书） hi");
  assert.deepEqual(await mentionedIds(dotted.message.id), []);
  assert.deepEqual(dotted.outcomes, [{ label: "@bob.smith（飞书）", status: "not_notified", reason: "no_current_member", provider: "feishu" }]);
});

test("review: an edit reads a held IM label or a marked name as text, never a Raft @; a new bare @ is still Raft's", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const [li] = await db.insert(agents).values({ serverId: o.h.serverId, name: "Li", runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: o.h.channelId, agentId: li!.id });
  const { message } = await o.send("@Li Si（飞书） hi");
  const [row] = await db.select().from(messages).where(eq(messages.id, message.id));
  const actor = { type: "user" as const, id: o.h.ownerId };
  await recordEditedMessageMentions(db, row!, o.h.channelId, o.h.serverId, actor, "@Li Si（飞书） hi, and @Li Si（飞书） again");
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id)), []);
  await recordEditedMessageMentions(db, row!, o.h.channelId, o.h.serverId, actor, "@Li Si（飞书） hi, and @Li");
  assert.deepEqual((await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id))).map((m) => m.targetId), [li!.id]);
});

test("review: an id bound with --mention external counts only for a member who has the name written", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG, LI]);
  const { message, outcomes } = await o.send("@张三 hi", { picks: [{ id: o.ids.get(LI.openId)!, name: "@张三" }] });
  assert.deepEqual(await o.facts(message.id), []);
  assert.deepEqual(outcomes, [{ label: "@张三", status: "not_notified", reason: "no_current_member", provider: "feishu" }]);
});

test("#82 PR2: a Feishu member picked in Feishu is written @名字 (marked when it looks like a Raft account or has a space), never a Raft mention; an agent copying the label reaches the same member", async ({ seed, db }) => {
  const HELPER = { openId: "ou_helper000001", name: "Helper" };
  const o = await harness(seed, db, [ZHANG, LI, HELPER]);
  const helperAgent = await o.h.addAgent("helper"); // the Feishu member Helper looks like it (case)
  await o.h.deliver(o.h.sender.messageReceived({
    messageId: `om_${randomUUID().replace(/-/gu, "")}`,
    chatId: CHAT,
    senderOpenId: ZHANG.openId,
    content: { text: "@_user_1 @_user_2 @_user_3 看一下" },
    mentions: [
      { key: "@_user_1", openId: ZHANG.openId, name: ZHANG.name },
      { key: "@_user_2", openId: LI.openId, name: LI.name },
      { key: "@_user_3", openId: HELPER.openId, name: HELPER.name },
    ],
  }));
  await o.h.drain();
  const [inbound] = await db.select().from(messages)
    .where(and(eq(messages.channelId, o.h.channelId), eq(messages.senderType, "external_projection"))).orderBy(asc(messages.seq));
  assert.equal(inbound!.content, "@张三 @Li Si（飞书） @Helper（飞书） 看一下");
  assert.deepEqual((await o.facts(inbound!.id)).map((fact) => [fact.externalActorId, inbound!.content.slice(fact.spanStart!, fact.spanEnd!)])
    .sort(), [[HELPER.openId, "@Helper（飞书）"], [LI.openId, "@Li Si（飞书）"], [ZHANG.openId, "@张三"]].sort());
  // The agent helper looks like the picked member and is not mentioned (Warden #82 point 1).
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, inbound!.id)), []);

  const reply = await o.send("收到 @Li Si（飞书）", { agentId: helperAgent });
  assert.deepEqual(reply.outcomes.map((outcome) => [outcome.label, outcome.status]), [["@Li Si（飞书）", "notified"]]);
  assert.deepEqual((await o.facts(reply.message.id)).map((fact) => fact.externalActorId), [LI.openId]);
});

test("#84: with a leftover im_member_at_mentions_v0 row turned off, a picked Feishu member is still written @名字", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG]);
  await leaveRetiredFlagRowOff(db);
  await o.h.deliver(o.h.sender.messageReceived({
    messageId: `om_${randomUUID().replace(/-/gu, "")}`, chatId: CHAT, senderOpenId: ZHANG.openId,
    content: { text: "@_user_1 hi" }, mentions: [{ key: "@_user_1", openId: ZHANG.openId, name: ZHANG.name }],
  }));
  await o.h.drain();
  const [inbound] = await db.select().from(messages)
    .where(and(eq(messages.channelId, o.h.channelId), eq(messages.senderType, "external_projection")));
  assert.equal(inbound!.content, "@张三 hi");
});

test("Warden #82 review: a one-word marked label that names no member is still the IM's person, never a Raft account", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG]);
  const [bob] = await db.insert(agents).values({ serverId: o.h.serverId, name: "bob", runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: o.h.channelId, agentId: bob!.id });
  const { message, outcomes } = await o.send("@bob（飞书） hi");
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id)), []);
  assert.deepEqual(outcomes, [{ label: "@bob（飞书）", status: "not_notified", reason: "no_current_member", provider: "feishu" }]);
});

test("Tenny #82 review: when the Raft names can't be read, an inbound pick is written with its source and the message still commits", async ({ seed, db }) => {
  const o = await harness(seed, db, [ZHANG]);
  const failing = { transaction: async () => { throw new Error("read failed"); } } as unknown as Db;
  const labels = await imMemberInboundLabeler(failing, o.h.serverId, async () => o.h.channelId)("feishu", ["张三", "all", "所有人"]);
  // Marked, and a group-ping name gets no label at all (the caller keeps `+feishu:"所有人"`).
  assert.deepEqual([...labels], [["张三", "@张三（飞书）"]]);
});
