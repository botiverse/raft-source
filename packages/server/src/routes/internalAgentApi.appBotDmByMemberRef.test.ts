import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { RAFT_HINTS } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { seedBoundGuest } from "../test/guestFixture";
import { refusalBody } from "../lib/refusal";
import type { Database } from "../db/index";
import { channelHumans, messages, oauthClientInstalls, oauthClients, serverMembers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { __setAppBotHandleDmOpenLimitForTests, createManagedAppBot, issueManagedAppBotCredential } from "../services/appBotIdentityService";
import { mintAppInstallationCredential } from "../services/appInstallationCredentialService";
import { createAppOutboundPermissionRevision } from "../services/appOutboundPermissionService";
import { __setAppMemberRefKeyForTests, deriveAppMemberRef } from "../services/appOutboundProjectionService";
import { createOAuthClient } from "../services/oauthService";
import type { createSeed } from "../test/integration/seed";

// #proj-apps:#139 (Tenny): an App Bot DMs an owner or admin of its Server who
// never signed in to its App, by the `member_ref` its installation reads from
// GET /api/app-installation/members (behind `server_admins`, #17620):
// `dm:member:<member_ref>`. Only while the installation holds
// `server_admins` (else 403 server_admins_not_granted, the same for every
// ref) and only to someone who holds owner or admin now; every other ref is
// the 404 any unresolvable target gets, byte for byte. The answer names
// nobody, and a new DM spends the installation's hourly new-DM budget.
const test = createApiTest({ skipAuthRateLimit: true });
test.beforeEach(() => { __setAppMemberRefKeyForTests(Buffer.alloc(32, 9)); });
test.afterEach(() => {
  __setAppMemberRefKeyForTests(null);
  __setAppBotHandleDmOpenLimitForTests(null);
});

const SEND_PATHS = ["send", "v2/send"] as const;
type SendPath = typeof SEND_PATHS[number];

/** What the send routes answer for any target they cannot resolve (none of these is a thread target). */
const notFoundBody = (target: string) => JSON.stringify(refusalBody({
  code: "target_not_found",
  error: `Nothing you can post in matches ${target}: check the target, or find the conversation in the server's directory.`,
  next: RAFT_HINTS.serverInfo(),
}));

type Seed = ReturnType<typeof createSeed>;

async function setRole(db: Database, serverId: string, userId: string, role: "owner" | "admin" | "member") {
  await db.update(serverMembers).set({ role }).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

/**
 * An App made on its developer's Server that declares `server_admins`, with a
 * Bot, installed on a Server with an owner, an admin who never signed in to
 * it, a second admin and an ordinary member; the installation approved
 * `server_admins`. Also an installation of the same App on another Server
 * where the admin is an admin too.
 */
async function seedWorld(db: Database, seed: Seed) {
  const developer = await seed.human();
  const home = await seed.server({ owner: developer });
  const owner = await seed.human(), admin = await seed.human(), admin2 = await seed.human(), member = await seed.human();
  const server = await seed.server({ owner, members: [admin, admin2, member] });
  await setRole(db, server.id, admin.id, "admin");
  await setRole(db, server.id, admin2.id, "admin");
  const otherOwner = await seed.human();
  const other = await seed.server({ owner: otherOwner, members: [admin] });
  await setRole(db, other.id, admin.id, "admin");

  const suffix = randomUUID().slice(0, 8);
  const { client } = await createOAuthClient({ serverId: home.id, createdByUserId: developer.id, appType: "third_party_global", name: "Member ref DM", clientId: `member-ref-dm-${suffix}`, allowedScopes: ["openid"], enableBot: true });
  const declared = await createAppOutboundPermissionRevision({ clientId: client.id, actor: { type: "human", id: developer.id }, groups: ["server_admins"], events: [] });
  assert.equal(declared?.requiresReview, false, "fixture: an unpublished App's declaration applies at once");
  const installOn = async (serverId: string, installedBy: string) => {
    const [row] = await db.insert(oauthClientInstalls).values({
      serverId, clientId: client.id, installedByUserId: installedBy, status: "active", botGrant: "granted",
      approvedRequestRevisionId: declared!.revision.id, approvedGroups: ["server_admins"], approvedScopes: ["openid"], grantRevision: 1,
    }).returning();
    const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: row!.id, serverId }));
    // The App's own key, as POST /api/oauth/installations/:id/bot-token issues it.
    const issued = await issueManagedAppBotCredential({ clientId: client.id, installationId: row!.id, rotate: false });
    assert.ok(issued.ok);
    return { install: row!, botId: bot.agentId, botKey: issued.apiKey };
  };
  const here = await installOn(server.id, owner.id);
  const there = await installOn(other.id, otherOwner.id);
  const ref = (userId: string, installationId = here.install.id) => deriveAppMemberRef({ clientId: client.id, installationId, principalId: userId }).member_ref;
  return { developer, owner, admin, admin2, member, server, other, client, here, there, ref };
}

async function send(baseUrl: string, apiKey: string, path: SendPath, target: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target, content: `hello via ${path}`, idempotencyKey: randomUUID() }),
  });
  return { status: res.status, text: await res.text() };
}

/** The DM a successful send landed in, and who is in it. */
async function delivered(db: Database, sent: { status: number; text: string }, senderId: string, label: string) {
  assert.equal(sent.status, 200, `${label}: ${sent.text}`);
  const { messageId } = JSON.parse(sent.text) as { messageId: string };
  const [row] = await db.select({ channelId: messages.channelId, senderId: messages.senderId }).from(messages).where(eq(messages.id, messageId));
  assert.ok(row, label);
  assert.equal(row.senderId, senderId, label);
  const peers = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, row.channelId));
  return { messageId, channelId: row.channelId, peers: peers.map((peer) => peer.userId) };
}

/** Nothing in the answer names the person: no id, handle, display name or email. */
function namesNobody(text: string, person: typeof users.$inferSelect, label: string) {
  for (const value of [person.id, person.name, person.email, person.displayName].filter((v): v is string => !!v && v.length > 3)) {
    assert.ok(!text.includes(value), `${label}: the answer names the person (${value})`);
  }
}

test("an admin who never signed in, and the owner, are reached by the member_ref the installation's members list gives, in the DM dm:@<handle>~human names; the answer names nobody (send and v2/send)", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed);
  // The refs as the App reads them: GET /api/app-installation/members with its installation token.
  const credential = await mintAppInstallationCredential({ clientId: world.client.id, installationId: world.here.install.id });
  assert.deepEqual(credential?.groups, ["server_admins"]);
  const listed = await fetch(`${app.baseUrl}/api/app-installation/members?role=owner,admin`, { headers: { Authorization: `Bearer ${credential!.token}` } });
  assert.equal(listed.status, 200);
  const { members } = await listed.json() as { members: Array<{ member_ref?: string; sub?: string; role: string }> };
  assert.ok(members.every((entry) => entry.member_ref && !entry.sub), "nobody signed in: every entry is a member_ref");
  assert.ok(members.some((entry) => entry.member_ref === world.ref(world.admin.id)));
  assert.ok(members.some((entry) => entry.member_ref === world.ref(world.owner.id)));

  for (const path of SEND_PATHS) {
    const admin = path === "send" ? world.admin : world.admin2;
    const target = `dm:member:${world.ref(admin.id)}`;
    const sent = await send(app.baseUrl, world.here.botKey, path, target);
    const dm = await delivered(db, sent, world.here.botId, `${path}: admin`);
    assert.deepEqual(dm.peers, [admin.id], `${path}: the DM between the Bot and the admin`);
    namesNobody(sent.text, admin, path);
    const byHandle = await delivered(db, await send(app.baseUrl, world.here.botKey, path, `dm:@${admin.name}~human`), world.here.botId, `${path}: by handle`);
    assert.equal(byHandle.channelId, dm.channelId, `${path}: the same conversation as the handle target`);
    // Again, the DM now open: the same conversation.
    assert.equal((await delivered(db, await send(app.baseUrl, world.here.botKey, path, target), world.here.botId, `${path}: again`)).channelId, dm.channelId);
  }
  const toOwner = await send(app.baseUrl, world.here.botKey, "v2/send", `dm:member:${world.ref(world.owner.id)}`);
  assert.deepEqual((await delivered(db, toOwner, world.here.botId, "owner")).peers, [world.owner.id]);
  namesNobody(toOwner.text, world.owner, "owner");
});

test("every miss is the same 404 as any unresolvable target: an ordinary member, an ex-admin, another installation's ref, an unknown or malformed ref, a thread, a retired admin, an admin who left, a caller that is not the Bot", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed);
  // Every miss below spends a unit of the new-DM budget (its own test is below).
  __setAppBotHandleDmOpenLimitForTests(1000);
  const adminTarget = `dm:member:${world.ref(world.admin.id)}`;
  const expectMiss = async (label: string, target: string, key = world.here.botKey) => {
    for (const path of SEND_PATHS) {
      assert.deepEqual(await send(app.baseUrl, key, path, target), { status: 404, text: notFoundBody(target) }, `${path}: ${label}`);
    }
  };
  const botMessages = async () => (await db.select({ id: messages.id }).from(messages).where(eq(messages.senderId, world.here.botId))).length;

  const control = await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", adminTarget), world.here.botId, "control");
  const sentBefore = await botMessages();

  await expectMiss("an ordinary member's ref", `dm:member:${world.ref(world.member.id)}`);
  await expectMiss("a ref nobody has", `dm:member:${world.ref(randomUUID())}`);
  await expectMiss("the admin's ref from the other installation", `dm:member:${world.ref(world.admin.id, world.there.install.id)}`);
  await expectMiss("the admin's sub where a ref belongs", `dm:member:${world.admin.id}`);
  for (const malformed of ["dm:member:", "dm:member:not-a-ref", `${adminTarget} `, `dm:member:${world.ref(world.admin.id).slice(1)}`]) {
    await expectMiss(`malformed ${JSON.stringify(malformed)}`, malformed);
  }
  // A thread target's not-found has its own sentence: compare it with an unknown thread's.
  const threadMiss = await send(app.baseUrl, world.here.botKey, "v2/send", `${adminTarget}:${control.messageId.slice(0, 8)}`);
  assert.equal(threadMiss.status, 404, threadMiss.text);
  assert.equal((JSON.parse(threadMiss.text) as { code: string }).code, "target_not_found");

  // The same target through each state of the person: only the person changes.
  await setRole(db, world.server.id, world.admin.id, "member");
  await expectMiss("an ex-admin, the DM still open", adminTarget);
  await setRole(db, world.server.id, world.admin.id, "admin");
  await db.update(users).set({ retiredAt: new Date() }).where(eq(users.id, world.admin.id));
  await expectMiss("a retired admin", adminTarget);
  await db.update(users).set({ retiredAt: null }).where(eq(users.id, world.admin.id));
  await db.delete(serverMembers).where(and(eq(serverMembers.serverId, world.server.id), eq(serverMembers.userId, world.admin.id)));
  await expectMiss("an admin who left the Server", adminTarget);
  await db.insert(serverMembers).values({ serverId: world.server.id, userId: world.admin.id, role: "admin" });

  // A guest is never an owner or admin; the ordinary member made a guest stays a miss.
  await seedBoundGuest({ serverId: world.server.id, userId: world.member.id }, db);
  await expectMiss("a guest", `dm:member:${world.ref(world.member.id)}`);

  // Other callers: an ordinary agent, a key a person minted for the Bot's agent, the other installation's Bot.
  const grace = await createAgent(world.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const graceKey = await mintAgentCredential({ agentId: grace.id, scopes: ["send", "read"], name: "ordinary", issuedVia: "computer", createdByUserId: null });
  await expectMiss("an ordinary agent", adminTarget, graceKey.apiKey);
  const personKey = await mintAgentCredential({ agentId: world.here.botId, scopes: ["send", "read"], name: "person-minted", issuedVia: "human", createdByUserId: world.owner.id });
  await expectMiss("a key that is not the App's", adminTarget, personKey.apiKey);
  await expectMiss("the same App's Bot on the other Server, with this installation's ref", adminTarget, world.there.botKey);

  assert.equal(await botMessages(), sentBefore, "nothing was posted by any miss");
  assert.equal((await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", adminTarget), world.here.botId, "control again")).channelId, control.channelId);
  // Control for the other installation: its own ref reaches the admin there.
  const there = await delivered(db, await send(app.baseUrl, world.there.botKey, "v2/send", `dm:member:${world.ref(world.admin.id, world.there.install.id)}`), world.there.botId, "the other installation's own ref");
  assert.deepEqual(there.peers, [world.admin.id]);
});

test("without server_admins held now: 403 server_admins_not_granted, the same for every ref; an ordinary agent still gets the 404", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed);
  const targets = [`dm:member:${world.ref(world.admin.id)}`, `dm:member:${world.ref(world.member.id)}`, `dm:member:${world.ref(randomUUID())}`, "dm:member:not-a-ref"];
  const refusals = async (label: string) => {
    const answers = [];
    for (const path of SEND_PATHS) {
      for (const target of targets) {
        const res = await send(app.baseUrl, world.here.botKey, path, target);
        assert.equal(res.status, 403, `${label} ${path} ${target}: ${res.text}`);
        assert.equal((JSON.parse(res.text) as { code: string }).code, "server_admins_not_granted");
        answers.push(res.text);
      }
    }
    assert.equal(new Set(answers).size, 1, `${label}: one answer for every ref`);
    namesNobody(answers[0]!, world.admin, label);
  };

  // The installation never approved it.
  await db.update(oauthClientInstalls).set({ approvedGroups: [] }).where(eq(oauthClientInstalls.id, world.here.install.id));
  await refusals("not approved");
  // Approved, but the App no longer declares it.
  await db.update(oauthClientInstalls).set({ approvedGroups: ["server_admins"] }).where(eq(oauthClientInstalls.id, world.here.install.id));
  await db.update(oauthClients).set({ outboundCurrentGroups: [] }).where(eq(oauthClients.id, world.client.id));
  await refusals("no longer declared");

  const grace = await createAgent(world.server.id, `grace-${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const graceKey = await mintAgentCredential({ agentId: grace.id, scopes: ["send", "read"], name: "ordinary", issuedVia: "computer", createdByUserId: null });
  assert.deepEqual(await send(app.baseUrl, graceKey.apiKey, "v2/send", targets[0]!), { status: 404, text: notFoundBody(targets[0]!) }, "the form does not exist for an ordinary agent");

  await db.update(oauthClients).set({ outboundCurrentGroups: ["server_admins"] }).where(eq(oauthClients.id, world.client.id));
  await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", targets[0]!), world.here.botId, "held again: delivered");
});

test("new DMs by member_ref spend the installation's hourly new-DM budget, a miss too; past it 429 for a person and a miss alike; a DM already open is never limited", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed);
  __setAppBotHandleDmOpenLimitForTests(2);
  const adminTarget = `dm:member:${world.ref(world.admin.id)}`;
  await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", adminTarget), world.here.botId, "a new DM: one unit");
  assert.equal((await send(app.baseUrl, world.here.botKey, "send", `dm:member:${world.ref(world.member.id)}`)).status, 404, "a miss: one unit too");

  const limited = async (path: SendPath, target: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/${path}`, {
      method: "POST", headers: { Authorization: `Bearer ${world.here.botKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey: randomUUID(), target, content: "hello" }),
    });
    const body = await res.json() as { code: string; details?: { limit: number; operation: string } };
    return { status: res.status, code: body.code, limit: body.details?.limit, retryAfter: res.headers.get("retry-after") !== null };
  };
  const expected = { status: 429, code: "RATE_LIMITED", limit: 2, retryAfter: true };
  assert.deepEqual(await limited("v2/send", `dm:member:${world.ref(world.owner.id)}`), expected, "a person, new DM: limited");
  assert.deepEqual(await limited("send", `dm:member:${world.ref(world.member.id)}`), expected, "a miss: the same 429, so it tells nothing about the person");
  await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", adminTarget), world.here.botId, "the DM already open: not limited");
  await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", `dm:@${world.owner.name}~human`), world.here.botId, "by handle without for: not this limit");
});

test("forward to dm:member:<ref>: the same checks, and the result keeps the caller's target", async ({ app, db, seed }) => {
  const world = await seedWorld(db, seed);
  const source = await delivered(db, await send(app.baseUrl, world.here.botKey, "v2/send", `dm:member:${world.ref(world.owner.id)}`), world.here.botId, "a message to forward");
  const forward = async (target: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/messages/forward`, {
      method: "POST", headers: { Authorization: `Bearer ${world.here.botKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [source.messageId], targets: [target], requestId: randomUUID(), continueAnyway: true }),
    });
    return { status: res.status, text: await res.text() };
  };

  const target = `dm:member:${world.ref(world.admin.id)}`;
  const sent = await forward(target);
  assert.equal(sent.status, 200, sent.text);
  const body = JSON.parse(sent.text) as { results: Array<{ status: string; target: string; canonicalTarget: string; channelId: string }> };
  assert.equal(body.results[0]?.status, "sent", sent.text);
  assert.equal(body.results[0]?.canonicalTarget, target, "the caller's own target, never dm:@<handle>");
  namesNobody(sent.text, world.admin, "forward");
  const peers = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, body.results[0]!.channelId));
  assert.deepEqual(peers.map((peer) => peer.userId), [world.admin.id]);

  const miss = await forward(`dm:member:${world.ref(world.member.id)}`);
  assert.equal(miss.status, 404, miss.text);
  assert.equal((JSON.parse(miss.text) as { code: string }).code, "target_not_found");
  await db.update(oauthClientInstalls).set({ approvedGroups: [] }).where(eq(oauthClientInstalls.id, world.here.install.id));
  const notGranted = await forward(target);
  assert.equal(notGranted.status, 403, notGranted.text);
  assert.equal((JSON.parse(notGranted.text) as { code: string }).code, "server_admins_not_granted");
});
