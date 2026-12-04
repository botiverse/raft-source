import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { AppAgentAccess } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, oauthAgentAutoGrantBlocks, oauthClients, oauthGrants, serverMembers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { currentAppPermissions } from "../test/integration/appPermissions";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createOAuthClient, installMarketplaceOAuthClient, requestAgentAccess, revokeGrant } from "../services/oauthService";

// Which of a Server's agents can use each Raft App: GET /integrations/clients (this Server's own
// Apps) and GET /integrations/marketplace (an App installed here), the rule requestAgentAccess
// applies to a request no agent made itself. `turnedOff` (#proj-apps:#102): the agents a person
// turned off, as the reader may see them.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const SCOPES = ["agent:notification:write"];

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`,
    name: `${label}-${suffix.slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user;
}

/** An owner and a plain member, each with an agent (owner's first), plus a deleted agent and a personal assistant. */
async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("access-owner");
  const member = await seedUser("access-member");
  const server = await createServer("Agent Access", `agent-access-${suffix}`, owner.id);
  await addMember(server.id, member.id, "member");
  const agent = async (label: string, creatorId: string, createdAt: string) => {
    const created = await createAgent(server.id, `${label}${suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId });
    await getDb().update(agents).set({ createdAt: new Date(createdAt) }).where(eq(agents.id, created.id));
    return created;
  };
  const ownersAgent = await agent("OwnersBot", owner.id, "2026-01-01T00:00:00Z");
  const membersAgent = await agent("MembersBot", member.id, "2026-01-02T00:00:00Z");
  const gone = await agent("GoneBot", owner.id, "2026-01-03T00:00:00Z");
  await getDb().update(agents).set({ deletedAt: new Date() }).where(eq(agents.id, gone.id));
  const assistant = await agent("AssistantBot", member.id, "2026-01-04T00:00:00Z");
  await getDb().update(agents).set({ assistantOwnerUserId: member.id }).where(eq(agents.id, assistant.id));
  return { suffix, owner, member, server, ownersAgent, membersAgent };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function accessFrom(baseUrl: string, f: Seeded, path: "/integrations/clients" | "/integrations/marketplace", clientId: string, email = f.member.email) {
  const res = await fetch(`${baseUrl}/api${path}`, { headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id } });
  assert.equal(res.status, 200, "any member of the Server reads it");
  const rows = await res.json() as Array<{ id: string; agentAccess: AppAgentAccess | null }>;
  const row = rows.find((candidate) => candidate.id === clientId);
  assert.ok(row, `${path} lists ${clientId}`);
  return withoutTurnedOffTimes(row.agentAccess);
}

/** `turnedOff` with each `at` checked to be the block's time and left out, so the rest compares exactly. */
async function withoutTurnedOffTimes(access: AppAgentAccess | null) {
  if (!access?.turnedOff) return access;
  const turnedOff = [];
  for (const { at, ...entry } of access.turnedOff) {
    const [block] = await getDb().select({ createdAt: oauthAgentAutoGrantBlocks.createdAt }).from(oauthAgentAutoGrantBlocks)
      .where(eq(oauthAgentAutoGrantBlocks.agentId, entry.agentId));
    assert.equal(at, block?.createdAt.toISOString(), "at: when it was turned off");
    turnedOff.push(entry);
  }
  return { ...access, turnedOff };
}

function localApp(f: Seeded, createdByUserId: string, key: string, vouchAsCreator = false) {
  return createOAuthClient({ serverId: f.server.id, createdByUserId, clientId: `${key}-${f.suffix}`, name: `App ${key}`, allowedScopes: SCOPES, vouchAsCreator });
}

test("a server-local App: its server vouch decides, an active grant adds an agent, a person's revoke excepts one", async ({ app }) => {
  const f = await seed();
  const all = { allAgents: true, agentIds: [f.ownersAgent.id, f.membersAgent.id], exceptAgentIds: [], turnedOff: [], switchableAgentIds: [f.membersAgent.id] };

  const byOwner = await localApp(f, f.owner.id, "local-owner", true);
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/clients", byOwner.client.id), all,
    "a vouched App covers every listed agent; deleted agents and personal assistants are never named");
  // The owner's own App nobody vouched for covers only the owner's agents: the owner's role is not read.
  const unvouched = await localApp(f, f.owner.id, "local-owner-plain");
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/clients", unvouched.client.id),
    { allAgents: false, agentIds: [f.ownersAgent.id], exceptAgentIds: [f.membersAgent.id], turnedOff: [], switchableAgentIds: [f.membersAgent.id] });

  // A plain member's App covers only that member's agents...
  const byMember = await localApp(f, f.member.id, "local-member");
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/clients", byMember.client.id),
    { allAgents: false, agentIds: [f.membersAgent.id], exceptAgentIds: [f.ownersAgent.id], turnedOff: [], switchableAgentIds: [f.membersAgent.id] });
  // ...until a person grants another agent.
  const res = await fetch(`${app.baseUrl}/api/integrations/agents/${f.ownersAgent.id}/grants`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await tokenForHuman(f.owner.email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: byMember.client.id, scopes: SCOPES }),
  });
  assert.equal(res.status, 201);
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/clients", byMember.client.id), all);

  // A person revokes the owner's App for one agent: that agent is excepted, though the rule would grant it.
  const requested = await requestAgentAccess({ clientId: byOwner.client.id, serverSlug: f.server.slug, agentId: f.membersAgent.id, scopes: SCOPES });
  assert.equal(requested.status, "approved");
  assert.ok(await revokeGrant({ serverId: f.server.id, grantId: (await grantIdOf(f.membersAgent.id, byOwner.client.id))!, revokedByUserId: f.owner.id, actingAs: "admin" }));
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/clients", byOwner.client.id),
    { allAgents: false, agentIds: [f.ownersAgent.id], exceptAgentIds: [f.membersAgent.id], turnedOff: [{ agentId: f.membersAgent.id, byAdmin: true }], switchableAgentIds: [f.membersAgent.id] },
    "the member's own agent, turned off by the owner: no name for a member");
});

async function grantIdOf(agentId: string, clientId: string): Promise<string | undefined> {
  const [grant] = await getDb().select({ id: oauthGrants.id }).from(oauthGrants)
    .where(and(eq(oauthGrants.agentId, agentId), eq(oauthGrants.clientId, clientId), isNull(oauthGrants.revokedAt)));
  return grant?.id;
}

/** A third-party App published from another Server; `install` puts it on f's Server too. */
async function publishedApp(f: Seeded, key: string, install = false) {
  const publisherOwner = await seedUser("access-publisher");
  const publisher = await createServer("Publisher", `access-pub-${key}-${f.suffix}`, publisherOwner.id);
  const { client } = await createOAuthClient({
    serverId: publisher.id, createdByUserId: publisherOwner.id, appType: "third_party_global",
    clientId: `${key}-${f.suffix}`, name: `Published ${key}`, allowedScopes: SCOPES,
  });
  await getDb().update(oauthClients).set({ enabled: true, publishStatus: "published", humanMarketplaceVisible: true }).where(eq(oauthClients.id, client.id));
  if (install) {
    assert.ok(await installMarketplaceOAuthClient({
      serverId: f.server.id, clientId: client.id, installedByUserId: f.owner.id, expected: await currentAppPermissions(client.id),
    }));
  }
  return client;
}

/** One agent's switch for an App, as `email` (PUT /integrations/agents/:agentId/apps/:clientId). */
async function setSwitch(baseUrl: string, f: Seeded, agentId: string, clientId: string, enabled: boolean, email: string) {
  return fetch(`${baseUrl}/api/integrations/agents/${agentId}/apps/${clientId}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
}

test("an installed third-party App covers every agent but a blocked one; an App not installed here has none", async ({ app }) => {
  const f = await seed();
  const installed = await publishedApp(f, "installed", true);
  const notInstalled = await publishedApp(f, "listed");

  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id),
    { allAgents: true, agentIds: [f.ownersAgent.id, f.membersAgent.id], exceptAgentIds: [], mode: "all", turnedOff: [], switchableAgentIds: [f.membersAgent.id] });
  assert.equal(await accessFrom(app.baseUrl, f, "/integrations/marketplace", notInstalled.id), null);

  const requested = await requestAgentAccess({ clientId: installed.id, serverSlug: f.server.slug, agentId: f.ownersAgent.id, scopes: SCOPES });
  assert.equal(requested.status, "approved");
  assert.ok(await revokeGrant({ serverId: f.server.id, grantId: (await grantIdOf(f.ownersAgent.id, installed.id))!, revokedByUserId: f.owner.id, actingAs: "admin" }));
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, f.owner.email),
    { allAgents: false, agentIds: [f.membersAgent.id], exceptAgentIds: [f.ownersAgent.id], mode: "all", turnedOff: [{ agentId: f.ownersAgent.id, byAdmin: true, byUserId: f.owner.id }],
      switchableAgentIds: [f.ownersAgent.id, f.membersAgent.id] }, "an owner may switch every agent");
});

test("turnedOff: an owner or admin sees every agent they may switch turned off and by whom; a member only their own agents, without who", async ({ app }) => {
  const f = await seed();
  const admin = await seedUser("access-admin");
  await addMember(f.server.id, admin.id, "admin");
  const second = await createAgent(f.server.id, `SecondBot${f.suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  await getDb().update(agents).set({ createdAt: new Date("2026-01-05T00:00:00Z") }).where(eq(agents.id, second.id));
  const installed = await publishedApp(f, "turned-off", true);

  assert.equal((await setSwitch(app.baseUrl, f, f.ownersAgent.id, installed.id, false, f.owner.email)).status, 200);
  assert.equal((await setSwitch(app.baseUrl, f, f.membersAgent.id, installed.id, false, admin.email)).status, 200);
  assert.equal((await setSwitch(app.baseUrl, f, second.id, installed.id, false, f.member.email)).status, 200);

  const off = [f.ownersAgent.id, f.membersAgent.id, second.id];
  for (const email of [f.owner.email, admin.email]) {
    assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, email), {
      allAgents: false, agentIds: [], exceptAgentIds: off, mode: "all",
      turnedOff: [
        { agentId: f.ownersAgent.id, byAdmin: true, byUserId: f.owner.id },
        { agentId: f.membersAgent.id, byAdmin: true, byUserId: admin.id },
        { agentId: second.id, byAdmin: false, byUserId: f.member.id },
      ],
      switchableAgentIds: off,
    }, "agent order; who turned each off");
  }
  assert.deepEqual(await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id), {
    allAgents: false, agentIds: [], exceptAgentIds: off, mode: "all",
    turnedOff: [{ agentId: f.membersAgent.id, byAdmin: true }, { agentId: second.id, byAdmin: false }],
    switchableAgentIds: [f.membersAgent.id, second.id],
  }, "a member: only the agents they created, and never who");

  // Turned back on: the entry goes with the block.
  assert.equal((await setSwitch(app.baseUrl, f, second.id, installed.id, true, f.member.email)).status, 200);
  assert.deepEqual((await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id))?.turnedOff, [{ agentId: f.membersAgent.id, byAdmin: true }]);
});

test("turnedOff byAdmin is the creator's reopen rule: it flips when whoever turned it off loses the role; a deleted account reads as null", async ({ app }) => {
  const f = await seed();
  const admin = await seedUser("access-admin");
  await addMember(f.server.id, admin.id, "admin");
  const leaving = await seedUser("access-leaving");
  await addMember(f.server.id, leaving.id, "admin");
  const installed = await publishedApp(f, "by-admin", true);
  const memberView = async () => (await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id))?.turnedOff;

  assert.equal((await setSwitch(app.baseUrl, f, f.membersAgent.id, installed.id, false, admin.email)).status, 200);
  assert.deepEqual(await memberView(), [{ agentId: f.membersAgent.id, byAdmin: true }]);
  const refused = await setSwitch(app.baseUrl, f, f.membersAgent.id, installed.id, true, f.member.email);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { code: string }).code, "agent_access_blocked_by_admin", "byAdmin true: the creator can't turn it back on");

  await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, admin.id)));
  assert.deepEqual(await memberView(), [{ agentId: f.membersAgent.id, byAdmin: false }], "demoted: read live");
  assert.deepEqual((await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, f.owner.email))?.turnedOff,
    [{ agentId: f.membersAgent.id, byAdmin: false, byUserId: admin.id }]);
  assert.equal((await setSwitch(app.baseUrl, f, f.membersAgent.id, installed.id, true, f.member.email)).status, 200, "byAdmin false: the creator turns it back on");

  // An admin whose account is then deleted: no one to name, and no admin's block.
  assert.equal((await setSwitch(app.baseUrl, f, f.membersAgent.id, installed.id, false, leaving.email)).status, 200);
  assert.deepEqual(await memberView(), [{ agentId: f.membersAgent.id, byAdmin: true }]);
  await getDb().delete(users).where(eq(users.id, leaving.id));
  assert.deepEqual((await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, f.owner.email))?.turnedOff,
    [{ agentId: f.membersAgent.id, byAdmin: false, byUserId: null }]);
  assert.deepEqual(await memberView(), [{ agentId: f.membersAgent.id, byAdmin: false }]);
});

test("switchableAgentIds is what the switch's route authorizes: every agent for an owner or admin, a member's own agents, none for a member without any", async ({ app }) => {
  const f = await seed();
  const admin = await seedUser("access-admin");
  await addMember(f.server.id, admin.id, "admin");
  const bystander = await seedUser("access-bystander");
  await addMember(f.server.id, bystander.id, "member");
  const second = await createAgent(f.server.id, `SecondBot${f.suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: f.member.id });
  await getDb().update(agents).set({ createdAt: new Date("2026-01-05T00:00:00Z") }).where(eq(agents.id, second.id));
  const installed = await publishedApp(f, "switchable", true);
  const listed = [f.ownersAgent.id, f.membersAgent.id, second.id];

  const expected = new Map([
    [f.owner.email, listed],
    [admin.email, listed],
    [f.member.email, [f.membersAgent.id, second.id]],
    [bystander.email, []],
  ]);
  for (const [email, switchable] of expected) {
    const access = await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, email);
    assert.deepEqual(access?.switchableAgentIds, switchable, `${email}: agent order`);
    // The route answers each agent as the field says: turning it off (never refused for who acts) is
    // 200 for a switchable agent and 403 insufficient_role for any other.
    for (const agentId of [...access!.agentIds, ...access!.exceptAgentIds]) {
      const res = await setSwitch(app.baseUrl, f, agentId, installed.id, false, email);
      const allowed = switchable.includes(agentId);
      assert.equal(res.status, allowed ? 200 : 403, `${email} switching ${agentId}`);
      if (!allowed) assert.equal((await res.json() as { code: string }).code, "insufficient_role");
    }
  }

  // Read live: a member made admin may switch every agent at once; an admin made member, only their own (none).
  await getDb().update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, bystander.id)));
  await getDb().update(serverMembers).set({ role: "member" }).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, admin.id)));
  assert.deepEqual((await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, bystander.email))?.switchableAgentIds, listed);
  assert.deepEqual((await accessFrom(app.baseUrl, f, "/integrations/marketplace", installed.id, admin.email))?.switchableAgentIds, []);
});
