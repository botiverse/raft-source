// `raft channel members` lists the Slack/Feishu members of a bridged channel to an agent in it
// (#botiverse-raft-IM-bridge:#85, yezizp; scope Warden 32680a27): the same members an agent's `@` is
// resolved against at send, each with the text that calls them. Only to an agent that is a member of the
// bridged channel on its own server: never to a non-member, never through a joint channel another
// server bridged. Feishu stands for both IMs (the read and labels are the shared send path).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { agents, channelAgents, channels, externalActorProjections, jointChannels, jointChannelServers } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { agentImMembersView } from "../services/agentImMemberDirectory";
import { createChannel } from "../services/channelService";
import { __resetOrdinaryMessageOutboundAuthorizationResolverForTests } from "../services/externalDeliveryOutboxService";
import { resetFeishuCredentialRateLimitForTests } from "../services/feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { broadcastAndDeliver, getSenderImMemberMentionOutcomes } from "../services/messageService";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { createApiTest } from "../test/integration/apiTest";
import { ensureJointStorageNamespace } from "../test/integration/jointFixture";
import { withChannelDelivery } from "../test/orchestratorStub";

const test = createApiTest();

const CHAT = "oc_imdirectory01";
const ZHANG = { openId: "ou_dirzhang0001", name: "张三" };
const ZHANG2 = { openId: "ou_dirzhang0002", name: "张三" };
const LI = { openId: "ou_dirlisi00001", name: "Li Si" };
const HELPER = { openId: "ou_dirhelper001", name: "Helper" };
const BOB = { openId: "ou_dirbob000001", name: "Bob" };
const ALL = { openId: "ou_direveryone1", name: "所有人" };

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: CHAT, name: "IM directory group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  __resetOrdinaryMessageOutboundAuthorizationResolverForTests();
  await fake.close();
});

type Db = Parameters<typeof createFeishuInboundHarness>[1];
type ImMembers = {
  provider?: string;
  state: string;
  total?: number;
  offset?: number;
  limit?: number;
  query?: string;
  members?: Array<{ id: string; displayName: string; mention: string; sharedName?: true }>;
};

async function bridged(seed: Parameters<typeof createFeishuInboundHarness>[0], db: Db) {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  fake.chats.get(CHAT)!.members = [ZHANG, ZHANG2, LI, HELPER, BOB, ALL].map((member) => ({ ...member, tenantKey: fake.app.tenantKey }));
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  const actors = await db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, h.registrationId));
  const ids = new Map(actors.map((actor) => [actor.externalActorId, actor.id]));
  const [channel] = await db.select({ name: channels.name }).from(channels).where(eq(channels.id, h.channelId));
  // An agent in the channel named like the Feishu member Helper (case): Helper is written with its source.
  const member = await h.addAgent("helper");
  const [outsider] = await db.insert(agents).values({ serverId: h.serverId, name: `outsider-${randomUUID().slice(0, 6)}`, runtime: "codex" }).returning();
  return { h, ids, target: `#${channel!.name}`, member, outsider: outsider!.id };
}

async function agentKey(agentId: string): Promise<string> {
  return (await mintAgentCredential({ agentId, scopes: ["channels"], name: "im-directory-test", issuedVia: "computer", createdByUserId: null })).apiKey;
}

async function roster(baseUrl: string, agentId: string, target: string, query: Record<string, string> = {}) {
  const params = new URLSearchParams({ channel: target, ...query });
  const res = await fetch(`${baseUrl}/internal/agent-api/channel-members?${params}`, { headers: { Authorization: `Bearer ${await agentKey(agentId)}` } });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as { agents: unknown[]; humans: unknown[]; imMembers?: ImMembers } };
}

async function agentSend(h: FeishuInboundHarness, agentId: string, content: string, picks?: Array<{ id: string; name: string }>) {
  const io = { to() { return { emit() {} }; }, in() { return { in() { return { socketsJoin() {} }; }, socketsJoin() {} }; } } as never;
  const message = await broadcastAndDeliver(io, withChannelDelivery({ deliverMessage: async () => undefined }) as never, {
    channelId: h.channelId, senderType: "agent", senderId: agentId, senderName: "helper", content, mentionContract: "v2",
    ...(picks ? { imMemberMentionPicks: picks } : {}),
  });
  return getSenderImMemberMentionOutcomes(message);
}

test("an agent in the bridged channel sees its Feishu people (no group-ping name), each with the @ text the send resolves to them", async ({ app, seed, db }) => {
  const o = await bridged(seed, db);
  const { status, body } = await roster(app.baseUrl, o.member, o.target);
  assert.equal(status, 200);
  const im = body.imMembers!;
  assert.deepEqual({ ...im, members: undefined }, { provider: "feishu", state: "listed", total: 5, offset: 0, limit: 50, members: undefined });
  const byId = new Map(im.members!.map((member) => [member.id, member]));
  // Bare when it is one Raft-mention word that looks like no Raft account; marked for a space or a look-alike.
  assert.deepEqual(byId.get(o.ids.get(BOB.openId)!), { id: o.ids.get(BOB.openId)!, displayName: "Bob", mention: "@Bob" });
  assert.equal(byId.get(o.ids.get(LI.openId)!)!.mention, "@Li Si（飞书）");
  assert.equal(byId.get(o.ids.get(HELPER.openId)!)!.mention, "@Helper（飞书）");
  // Two members named 张三: the text alone calls neither, so each is marked shared (the CLI prints --mention).
  for (const zhang of [ZHANG, ZHANG2]) assert.deepEqual(byId.get(o.ids.get(zhang.openId)!), { id: o.ids.get(zhang.openId)!, displayName: "张三", mention: "@张三", sharedName: true });
  assert.equal(byId.has(o.ids.get(ALL.openId)!), false);
  // Provider ids never leave the server.
  assert.ok(!JSON.stringify(im).includes("ou_"));

  // What is listed is what the send resolves: each unshared text reaches its member, a shared one with its id.
  const outcomes = await agentSend(o.h, o.member, "@Bob @Li Si（飞书） @Helper（飞书） 看一下");
  assert.deepEqual(outcomes.map((outcome) => [outcome.label, outcome.status, outcome.status === "notified" ? outcome.member.projectionId : null]), [
    ["@Bob", "notified", o.ids.get(BOB.openId)!],
    ["@Li Si（飞书）", "notified", o.ids.get(LI.openId)!],
    ["@Helper（飞书）", "notified", o.ids.get(HELPER.openId)!],
  ]);
  const picked = await agentSend(o.h, o.member, "@张三 hi", [{ id: o.ids.get(ZHANG2.openId)!, name: "@张三" }]);
  assert.deepEqual(picked.map((outcome) => [outcome.status, outcome.status === "notified" ? outcome.member.projectionId : null]), [["notified", o.ids.get(ZHANG2.openId)!]]);
});

test("pages and a name search: im_offset / im_limit / im_query; a bad page is refused", async ({ app, seed, db }) => {
  const o = await bridged(seed, db);
  const first = (await roster(app.baseUrl, o.member, o.target, { im_limit: "2" })).body.imMembers!;
  assert.deepEqual([first.total, first.offset, first.limit, first.members!.length], [5, 0, 2, 2]);
  const last = (await roster(app.baseUrl, o.member, o.target, { im_offset: "4", im_limit: "2" })).body.imMembers!;
  assert.deepEqual([last.total, last.offset, last.members!.length], [5, 4, 1]);
  const all = (await roster(app.baseUrl, o.member, o.target)).body.imMembers!.members!.map((member) => member.id);
  assert.deepEqual([...first.members!, ...(await roster(app.baseUrl, o.member, o.target, { im_offset: "2", im_limit: "2" })).body.imMembers!.members!, ...last.members!]
    .map((member) => member.id), all, "pages follow one stable order");
  const found = (await roster(app.baseUrl, o.member, o.target, { im_query: "li s" })).body.imMembers!;
  assert.deepEqual([found.total, found.query, found.members!.map((member) => member.mention)], [1, "li s", ["@Li Si（飞书）"]]);
  assert.equal((await roster(app.baseUrl, o.member, o.target, { im_limit: "0" })).status, 400);
  // More than the most per page is read as the most.
  assert.equal((await roster(app.baseUrl, o.member, o.target, { im_limit: "5000" })).body.imMembers!.limit, 200);
});

test("Warden 32680a27: an agent not in the bridged channel sees the Raft roster and no IM members", async ({ app, seed, db }) => {
  const o = await bridged(seed, db);
  const { status, body } = await roster(app.baseUrl, o.outsider, o.target);
  assert.equal(status, 200);
  assert.equal("imMembers" in body, false);
  assert.ok(Array.isArray(body.agents) && Array.isArray(body.humans));
});

test("Warden 32680a27: a joint channel bridged by its host lists the members to the host's agent only, never to another server's agent", async ({ seed, db }) => {
  const o = await bridged(seed, db);
  const otherOwner = await seed.human();
  const other = await seed.server({ owner: otherOwner });
  const canonical = await createChannel(await ensureJointStorageNamespace(o.h.ownerId), `joint-storage-${randomUUID()}`, undefined, "channel");
  await db.update(channels).set({ type: "joint" }).where(eq(channels.id, o.h.channelId));
  const projection = await createChannel(other.id, `joined-${randomUUID().slice(0, 6)}`, undefined, "joint");
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: o.h.serverId, createdByUserId: o.h.ownerId }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: o.h.serverId, localChannelId: o.h.channelId, role: "host" as const, joinedByUserId: o.h.ownerId },
    { jointChannelId: joint!.id, serverId: other.id, localChannelId: projection.id, role: "participant" as const, joinedByUserId: o.h.ownerId },
  ]);
  const [guest] = await db.insert(agents).values({ serverId: other.id, name: `guest-${randomUUID().slice(0, 6)}`, runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: projection.id, agentId: guest!.id });
  assert.equal(await agentImMembersView({ serverId: other.id, agentId: guest!.id, channelId: projection.id }), null);
  // Nor by naming the host's channel from the other server.
  assert.equal(await agentImMembersView({ serverId: other.id, agentId: guest!.id, channelId: o.h.channelId }), null);
  const host = await agentImMembersView({ serverId: o.h.serverId, agentId: o.member, channelId: o.h.channelId });
  assert.equal(host?.state, "listed");
});

test("a failed member read is said, never an empty list; before membership is known it names no provider", async ({ seed, db }) => {
  const o = await bridged(seed, db);
  const failing = async () => { throw new Error("read failed"); };
  assert.deepEqual(
    await agentImMembersView({ serverId: o.h.serverId, agentId: o.member, channelId: o.h.channelId, readDirectory: failing }),
    { provider: "feishu", state: "read_failed" },
  );
  const broken = { select: () => { throw new Error("db down"); } } as unknown as Db;
  assert.deepEqual(await agentImMembersView({ serverId: o.h.serverId, agentId: o.outsider, channelId: o.h.channelId, executor: broken }), { state: "read_failed" });
  // A bridge that can't call anyone now (the pair paused) says so.
  const paused = async () => ({ state: "bridge_inactive" as const });
  assert.deepEqual(
    await agentImMembersView({ serverId: o.h.serverId, agentId: o.member, channelId: o.h.channelId, readDirectory: paused }),
    { provider: "feishu", state: "bridge_inactive" },
  );
});

test("a channel with no bridge has no IM section", async ({ app, seed, db }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const [agent] = await db.insert(agents).values({ serverId: server.id, name: `plain-${randomUUID().slice(0, 6)}`, runtime: "codex" }).returning();
  await db.insert(channelAgents).values({ channelId: channel.id, agentId: agent!.id });
  const { status, body } = await roster(app.baseUrl, agent!.id, `#${channel.name}`);
  assert.equal(status, 200);
  assert.equal("imMembers" in body, false);
});
