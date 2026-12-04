// GET /api/oauth/agents: each agent's `computer` (#proj-vault-app:#20,
// services/oauthAgentDirectoryComputers.ts), only for a token that also has
// `agent_computer:read`. Its machine id, Raft's recorded owner and the live
// Computer's Attached by, people shown by name or, when the Server hides its
// member directory from the token's principal, only as the App's
// installation-scoped member_ref; none for a role without viewMachines (a
// guest); nothing of another Server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, signInForTest } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { agents, channels, computers, machines, oauthClientInstalls, serverAgentMembers, serverMembers, servers, users } from "../db/schema";
import { addMember, createServer, removeMember } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createOAuthClient, issueHumanAuthorizationCode, requestAgentAccess } from "../services/oauthService";
import { __setAppMemberRefKeyForTests, deriveAppMemberRef } from "../services/appOutboundProjectionService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/** What the directory's App is allowed and its tokens request: `agent:read` and `agent_computer:read`. */
const SCOPES = ["openid", "profile", "agent:read", "agent_computer:read"];
const DIRECTORY_ONLY = ["openid", "profile", "agent:read"];

type Person = Record<string, unknown>;
type Computer = { id: string; owner: Person | null; attached_by: Person | null };
type DirectoryAgent = { id: string; handle: string; computer?: Computer | null };

async function human(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [row] = await getDb().insert(users).values({
    email: `${label}-${suffix}@raft.test`, name: `${label}-${suffix}`, displayName: `${label} display`,
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true,
  }).returning();
  return row!;
}

/** A machine on `serverId` registered by `connectorId`; a live Computer they attached unless `raw`. */
async function machine(serverId: string, connectorId: string, opts: { owner?: string | null; raw?: boolean } = {}) {
  const name = `box-${randomUUID().slice(0, 6)}`;
  const [row] = await getDb().insert(machines).values({
    serverId, userId: connectorId, name, apiKeyHash: `hash-${randomUUID()}`, runtimes: ["claude"],
    hostname: `${name}.internal`, description: "secret description", ownerUserId: opts.owner ?? null,
  }).returning();
  if (!opts.raw) {
    await getDb().insert(computers).values({
      serverId, name, machineId: row!.id, apiKeyHash: "h", apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`, attachedByUserId: connectorId,
    });
  }
  return row!;
}

async function agentOn(serverId: string, name: string, machineId: string | null) {
  const agent = await createAgent(serverId, name, { runtime: "external", model: "external" });
  if (machineId) await getDb().update(agents).set({ machineId }).where(eq(agents.id, agent.id));
  return agent;
}

/**
 * A Server owned by `owner`, with `member` and `bob` as members, `carol` as an
 * admin. bob's Computer (he attached it, carol is its recorded owner) runs
 * two agents; bob's raw daemon (owned by bob) one; member's own Computer one;
 * one agent is on no Computer, one is on a Public Computer bob attached.
 */
async function setup(opts: { installed?: boolean } = {}) {
  const owner = await human("owner");
  const member = await human("member");
  const bob = await human("bob");
  const carol = await human("carol");
  const server = await createServer("Computers", `computers-${randomUUID().slice(0, 8)}`, owner.id);
  const other = await createServer("Other", `other-${randomUUID().slice(0, 8)}`, owner.id);
  await addMember(server.id, member.id);
  await addMember(server.id, bob.id);
  await addMember(server.id, carol.id, "admin");
  const bobsBox = await machine(server.id, bob.id, { owner: carol.id });
  const bobsDaemon = await machine(server.id, bob.id, { owner: bob.id, raw: true });
  const publicBox = await machine(server.id, bob.id);
  const membersBox = await machine(server.id, member.id, { owner: member.id });
  const foreignBox = await machine(other.id, owner.id, { owner: owner.id });
  const atlas = await agentOn(server.id, "Atlas", bobsBox.id);
  const beacon = await agentOn(server.id, "Beacon", bobsBox.id);
  const daemonAgent = await agentOn(server.id, "Daemon", bobsDaemon.id);
  const publicAgent = await agentOn(server.id, "Public", publicBox.id);
  const mine = await agentOn(server.id, "Mine", membersBox.id);
  const unplaced = await agentOn(server.id, "Unplaced", null);
  const { client, clientSecret } = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, clientId: `computers-${randomUUID().slice(0, 8)}`, vouchAsCreator: true,
    name: "Computers", returnUrl: "https://computers.example.test/callback",
    allowedScopes: SCOPES,
  });
  // The source installation a server-local App gets once its permissions are saved (createOAuthClient makes none).
  const [installation] = opts.installed === false ? [] : await getDb().insert(oauthClientInstalls)
    .values({ serverId: server.id, clientId: client.id, installedByUserId: owner.id }).returning({ id: oauthClientInstalls.id });
  return {
    owner, member, bob, carol, server, other, client, clientSecret, installationId: installation?.id ?? null,
    bobsBox, bobsDaemon, publicBox, membersBox, foreignBox, atlas, beacon, daemonAgent, publicAgent, mine, unplaced,
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

async function exchange(baseUrl: string, f: Fixture, code: string) {
  const response = await fetch(`${baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${f.client.clientId}:${f.clientSecret}`).toString("base64")}` },
    body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: f.client.returnUrl }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { access_token: string }).access_token;
}

async function personToken(baseUrl: string, f: Fixture, userId: string, scopes = SCOPES) {
  const { code } = await issueHumanAuthorizationCode({
    clientKey: f.client.clientId, userId, serverId: f.server.id, returnUrl: f.client.returnUrl!,
    scopes, approverSessionFamilyId: (await signInForTest(userId)).familyId,
  });
  return exchange(baseUrl, f, code);
}

async function agentToken(baseUrl: string, f: Fixture, agentName: string, scopes = SCOPES) {
  const { request } = await requestAgentAccess({ clientId: f.client.id, serverSlug: f.server.slug, agentName, scopes });
  return exchange(baseUrl, f, request.id);
}

async function directory(baseUrl: string, bearer: string): Promise<Map<string, DirectoryAgent>> {
  const response = await fetch(`${baseUrl}/api/oauth/agents`, { headers: { Authorization: `Bearer ${bearer}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as { agents: DirectoryAgent[] };
  return new Map(body.agents.map((agent) => [agent.handle, agent]));
}

const shown = (user: { id: string; name: string }) => ({ id: user.id, name: user.name, display_name: `${user.name.split("-")[0]} display` });
const ref = (f: Fixture, userId: string) => deriveAppMemberRef({ clientId: f.client.id, installationId: f.installationId!, principalId: userId });

test.beforeEach(() => __setAppMemberRefKeyForTests(Buffer.alloc(32, 5)));
test.afterEach(() => __setAppMemberRefKeyForTests(null));

test("agent:read alone reads the directory as before: no computer field, for a person's or an agent's token", async ({ app }) => {
  const f = await setup();
  for (const bearer of [await personToken(app.baseUrl, f, f.owner.id, DIRECTORY_ONLY), await agentToken(app.baseUrl, f, "Unplaced", DIRECTORY_ONLY)]) {
    const response = await fetch(`${app.baseUrl}/api/oauth/agents`, { headers: { Authorization: `Bearer ${bearer}` } });
    assert.equal(response.status, 200);
    const body = await response.json() as { agents: Array<Record<string, unknown>> };
    assert.ok(body.agents.length > 0);
    for (const agent of body.agents) assert.deepEqual(Object.keys(agent).sort(), ["avatar_url", "display_name", "handle", "id", "picture"]);
    const text = JSON.stringify(body);
    for (const machineId of [f.bobsBox.id, f.membersBox.id, f.bobsDaemon.id, f.publicBox.id]) assert.equal(text.includes(machineId), false);
  }
});

test("the directory names each agent's Computer, its recorded owner and its Attached by, and nothing else of it", async ({ app }) => {
  const f = await setup();
  const agentsByHandle = await directory(app.baseUrl, await personToken(app.baseUrl, f, f.member.id));
  assert.deepEqual(agentsByHandle.get("Atlas")!.computer, { id: f.bobsBox.id, owner: shown(f.carol), attached_by: shown(f.bob) });
  assert.equal(agentsByHandle.get("Beacon")!.computer!.id, f.bobsBox.id, "two agents on one Computer share its id");
  assert.deepEqual(agentsByHandle.get("Daemon")!.computer, { id: f.bobsDaemon.id, owner: shown(f.bob), attached_by: null }, "a raw daemon has no Attached by");
  assert.deepEqual(agentsByHandle.get("Public")!.computer, { id: f.publicBox.id, owner: null, attached_by: shown(f.bob) }, "a Public Computer has no owner");
  assert.deepEqual(agentsByHandle.get("Mine")!.computer, { id: f.membersBox.id, owner: shown(f.member), attached_by: shown(f.member) });
  assert.equal(agentsByHandle.get("Unplaced")!.computer, null, "an agent on no Computer");
  assert.deepEqual(Object.keys(agentsByHandle.get("Atlas")!).sort(), ["avatar_url", "computer", "display_name", "handle", "id", "picture"]);
  assert.equal(JSON.stringify([...agentsByHandle.values()]).includes("secret description"), false);
  assert.equal(JSON.stringify([...agentsByHandle.values()]).includes(".internal"), false, "no hostname");

  // The Computer is deleted: the agent is on none.
  await getDb().delete(computers).where(eq(computers.machineId, f.publicBox.id));
  await getDb().delete(machines).where(eq(machines.id, f.publicBox.id));
  assert.equal((await directory(app.baseUrl, await personToken(app.baseUrl, f, f.member.id))).get("Public")!.computer, null);
});

test("a person who left the Server, or whose Computer was revoked, is no longer named", async ({ app }) => {
  const f = await setup();
  await removeMember(f.server.id, f.carol.id);
  await getDb().update(computers).set({ revokedAt: new Date() }).where(eq(computers.machineId, f.membersBox.id));
  const agentsByHandle = await directory(app.baseUrl, await personToken(app.baseUrl, f, f.owner.id));
  assert.deepEqual(agentsByHandle.get("Atlas")!.computer, { id: f.bobsBox.id, owner: null, attached_by: shown(f.bob) });
  assert.deepEqual(agentsByHandle.get("Mine")!.computer, { id: f.membersBox.id, owner: shown(f.member), attached_by: null });
  // A recorded owner whose membership is gone without the departure clearing it reads the same.
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  assert.equal((await directory(app.baseUrl, await personToken(app.baseUrl, f, f.owner.id))).get("Mine")!.computer!.owner, null);
});

test("a hidden member directory gives a member's App only member_refs, except the member themself", async ({ app }) => {
  const f = await setup();
  await getDb().update(servers).set({ hideHumansFromMembers: true }).where(eq(servers.id, f.server.id));
  const agentsByHandle = await directory(app.baseUrl, await personToken(app.baseUrl, f, f.member.id));
  const atlas = agentsByHandle.get("Atlas")!.computer!;
  assert.deepEqual(atlas, { id: f.bobsBox.id, owner: ref(f, f.carol.id), attached_by: ref(f, f.bob.id) });
  assert.deepEqual(Object.keys(atlas.owner!).sort(), ["key_version", "member_ref"], "no id, name or profile");
  assert.notEqual(atlas.owner!.member_ref, f.carol.id);
  assert.notEqual(atlas.owner!.member_ref, atlas.attached_by!.member_ref, "different people, different refs");
  assert.deepEqual(agentsByHandle.get("Daemon")!.computer!.owner, atlas.attached_by, "the same person, the same ref");
  assert.deepEqual(agentsByHandle.get("Mine")!.computer, { id: f.membersBox.id, owner: shown(f.member), attached_by: shown(f.member) }, "the requester sees themself");
  const body = JSON.stringify([...agentsByHandle.values()]);
  for (const hiddenPerson of [f.bob, f.carol]) {
    assert.equal(body.includes(hiddenPerson.id), false);
    assert.equal(body.includes(hiddenPerson.name), false);
  }

  // Not the reference another App installed here gets for the same person.
  assert.notDeepEqual(atlas.owner, deriveAppMemberRef({ clientId: randomUUID(), installationId: f.installationId!, principalId: f.carol.id }));

  // Owners and admins see the directory, so their App sees names.
  for (const viewer of [f.owner, f.carol]) {
    const asAdmin = await directory(app.baseUrl, await personToken(app.baseUrl, f, viewer.id));
    assert.deepEqual(asAdmin.get("Atlas")!.computer, { id: f.bobsBox.id, owner: shown(f.carol), attached_by: shown(f.bob) });
  }
});

test("a hidden member directory applies to an agent's token unless the agent is an admin", async ({ app }) => {
  const f = await setup();
  await getDb().update(servers).set({ hideHumansFromMembers: true }).where(eq(servers.id, f.server.id));
  const bearer = await agentToken(app.baseUrl, f, "Unplaced");
  assert.deepEqual((await directory(app.baseUrl, bearer)).get("Mine")!.computer, { id: f.membersBox.id, owner: ref(f, f.member.id), attached_by: ref(f, f.member.id) });
  await getDb().update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, f.server.id), eq(serverAgentMembers.agentId, f.unplaced.id)));
  assert.deepEqual((await directory(app.baseUrl, bearer)).get("Mine")!.computer, { id: f.membersBox.id, owner: shown(f.member), attached_by: shown(f.member) });
});

test("a guest's token gets no computer field, even with agent_computer:read (no viewMachines)", async ({ app }) => {
  const f = await setup();
  const bearer = await personToken(app.baseUrl, f, f.member.id);
  const [channel] = await getDb().select({ id: channels.id }).from(channels).where(eq(channels.serverId, f.server.id)).limit(1);
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: channel!.id })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.member.id)));
  const response = await fetch(`${app.baseUrl}/api/oauth/agents`, { headers: { Authorization: `Bearer ${bearer}` } });
  assert.equal(response.status, 200, "guests may read the directory in server mode (SERVER_MODE_ALLOWS_GUESTS)");
  const body = await response.json() as { agents: DirectoryAgent[] };
  assert.ok(body.agents.length > 0);
  for (const agent of body.agents) assert.equal("computer" in agent, false);
});

test("a server-local App with no source installation yet gets references scoped to the App and Server", async ({ app }) => {
  const f = await setup({ installed: false });
  await getDb().update(servers).set({ hideHumansFromMembers: true }).where(eq(servers.id, f.server.id));
  const atlas = (await directory(app.baseUrl, await personToken(app.baseUrl, f, f.member.id))).get("Atlas")!.computer!;
  assert.deepEqual(atlas.owner, deriveAppMemberRef({ clientId: f.client.id, installationId: `server:${f.server.id}`, principalId: f.carol.id }));
});

test("nothing of another Server: a machine there, or that Server's App, names nothing here", async ({ app }) => {
  const f = await setup();
  // An agent bound to another Server's machine (integrity drift) is on no Computer here.
  await getDb().update(agents).set({ machineId: f.foreignBox.id }).where(eq(agents.id, f.beacon.id));
  const agentsByHandle = await directory(app.baseUrl, await personToken(app.baseUrl, f, f.owner.id));
  assert.equal(agentsByHandle.get("Beacon")!.computer, null);
  assert.equal(JSON.stringify([...agentsByHandle.values()]).includes(f.foreignBox.id), false);

  // The other Server's App, signed in by the same person, sees its own agent's Computer and nothing of this Server.
  const foreignAgent = await agentOn(f.other.id, "Foreign", f.foreignBox.id);
  const { client, clientSecret } = await createOAuthClient({
    serverId: f.other.id, createdByUserId: f.owner.id, clientId: `elsewhere-${randomUUID().slice(0, 8)}`, vouchAsCreator: true,
    name: "Elsewhere", returnUrl: "https://elsewhere.example.test/callback", allowedScopes: SCOPES,
  });
  const { code } = await issueHumanAuthorizationCode({
    clientKey: client.clientId, userId: f.owner.id, serverId: f.other.id, returnUrl: client.returnUrl!,
    scopes: SCOPES, approverSessionFamilyId: (await signInForTest(f.owner.id)).familyId,
  });
  const exchanged = await fetch(`${app.baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${client.clientId}:${clientSecret}`).toString("base64")}` },
    body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: client.returnUrl }),
  });
  assert.equal(exchanged.status, 200);
  const { access_token: elsewhere } = await exchanged.json() as { access_token: string };
  const here = await fetch(`${app.baseUrl}/api/oauth/agents?server_id=${f.server.id}`, { headers: { Authorization: `Bearer ${elsewhere}` } });
  assert.equal(here.status, 403);
  assert.equal("agents" in await here.json(), false);
  const own = await fetch(`${app.baseUrl}/api/oauth/agents`, { headers: { Authorization: `Bearer ${elsewhere}` } });
  assert.equal(own.status, 200);
  const ownBody = await own.json() as { agents: DirectoryAgent[] };
  assert.deepEqual(ownBody.agents.map((agent) => [agent.id, agent.computer?.id]), [[foreignAgent.id, f.foreignBox.id]]);
  const ownText = JSON.stringify(ownBody);
  for (const machineId of [f.bobsBox.id, f.membersBox.id, f.bobsDaemon.id]) assert.equal(ownText.includes(machineId), false);
});
