import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agentCredentials, agents, appPrivateNetworkGrants, channels, integrationAuditEvents, machines, oauthClientInstalls, oauthClients, serverMembers, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { addMember, createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createOAuthClient } from "../services/oauthService";
import express from "express";
import type { AddressInfo } from "node:net";
import { runInOwnerDispatch } from "../services/ownerDispatchContext";
import { integrationRouter } from "./integrations";

// #proj-apps:#169: a human owner or admin lets one of the Server's own Apps reach private addresses
// at its exact manifest origin, inside required private-use ranges; agents get it in their App
// listing only on a self-hosted Computer (a Computer's runner key) whose Owner is an owner or admin
// of the Server (#proj-apps:#173), only while it is in force.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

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

async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser("pna-owner");
  const admin = await seedUser("pna-admin");
  const member = await seedUser("pna-member");
  const server = await createServer("Private network", `pna-${suffix}`, owner.id);
  await addMember(server.id, admin.id, "admin");
  await addMember(server.id, member.id, "member");
  const agent = await createAgent(server.id, `Pna${suffix.slice(0, 4)}`, { runtime: "claude", model: "sonnet", creatorType: "user", creatorId: owner.id });
  const origin = `https://taskboard-${suffix}.example.ts.net`;
  const { client: app } = await createOAuthClient({
    serverId: server.id, createdByUserId: owner.id, clientId: `taskboard-${suffix}`, name: "Taskboard",
    allowedScopes: ["openid", "profile"], returnUrl: `${origin}/login/raft/callback`,
    agentManifestUrl: `${origin}/.well-known/raft-agent-manifest.json`,
  });
  // The agent's Computer, connected and owned by the server owner.
  const [machine] = await getDb().insert(machines).values({
    serverId: server.id, userId: owner.id, ownerUserId: owner.id, name: `pna-box-${suffix}`, apiKeyHash: `hash-${randomUUID()}`, runtimes: ["claude"],
  }).returning();
  await getDb().update(agents).set({ machineId: machine!.id }).where(eq(agents.id, agent.id));
  return { suffix, owner, admin, member, server, agent, app, origin, machine: machine! };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function humanHeaders(f: Seeded, email: string) {
  return { Authorization: `Bearer ${await tokenForHuman(email)}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" };
}

function accessUrl(baseUrl: string, appId: string) {
  return `${baseUrl}/api/integrations/clients/${appId}/private-network-access`;
}

async function put(baseUrl: string, f: Seeded, email: string, body: unknown, appId = f.app.id) {
  return fetch(accessUrl(baseUrl, appId), { method: "PUT", headers: await humanHeaders(f, email), body: JSON.stringify(body) });
}

async function grantRows(appId: string) {
  return getDb().select().from(appPrivateNetworkGrants).where(eq(appPrivateNetworkGrants.clientId, appId));
}

async function auditRows(appId: string) {
  return (await getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.clientId, appId)))
    .orderBy(asc(integrationAuditEvents.createdAt)))
    .filter((row) => row.eventType.startsWith("app.private_network_access_"));
}

type ListedService = { id: string; privateNetworkAccess?: { origin: string; addressRanges: string[] }; localDemoAllowed?: true };

async function listedService(baseUrl: string, apiKey: string, appId: string): Promise<ListedService | undefined> {
  const res = await fetch(`${baseUrl}/internal/agent-api/integrations`, { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { services: ListedService[] };
  return body.services.find((service) => service.id === appId);
}

async function runnerKey(f: Seeded, issuedVia: "computer" | "provision") {
  return (await mintAgentCredential({
    agentId: f.agent.id, scopes: ["read", "send"], name: `pna-${issuedVia}`, createdByUserId: null,
    ...(issuedVia === "computer" ? { issuedVia, issuedByMachineId: f.machine.id } : { issuedVia }),
  })).apiKey;
}

async function setComputerOwner(f: Seeded, ownerUserId: string | null) {
  await getDb().update(machines).set({ ownerUserId }).where(eq(machines.id, f.machine.id));
}

async function setRole(f: Seeded, userId: string, role: "admin" | "member" | "guest", guestChannelId: string | null = null) {
  await getDb().update(serverMembers).set({ role, guestChannelId })
    .where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, userId)));
}

const RANGES = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];

test("only a server owner or admin in their own session sets it; members, agents and bad input write nothing", async ({ app }) => {
  const f = await seed();

  // A member reads and writes nothing: the same 404 as an App that is not here.
  const memberRead = await fetch(accessUrl(app.baseUrl, f.app.id), { headers: await humanHeaders(f, f.member.email) });
  assert.equal(memberRead.status, 404);
  const memberPut = await put(app.baseUrl, f, f.member.email, { origin: f.origin, addressRanges: RANGES });
  assert.equal(memberPut.status, 404);

  // An agent's own credential never reaches this router.
  const agentPut = await fetch(accessUrl(app.baseUrl, f.app.id), {
    method: "PUT", headers: { Authorization: `Bearer ${await runnerKey(f, "computer")}`, "X-Server-Id": f.server.id, "Content-Type": "application/json" },
    body: JSON.stringify({ origin: f.origin, addressRanges: RANGES }),
  });
  assert.ok(agentPut.status === 401 || agentPut.status === 403, `agent credential refused (${agentPut.status})`);

  // Ranges outside private-use space, none at all, and a stale origin are refused by the server.
  for (const [body, status, code] of [
    [{ origin: f.origin, addressRanges: ["0.0.0.0/0"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: ["::/0"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: ["169.254.169.254/32"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: ["127.0.0.0/8"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: ["8.8.8.0/24"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: ["::ffff:100.64.0.0/106"] }, 400, "PRIVATE_NETWORK_INVALID_RANGE"],
    [{ origin: f.origin, addressRanges: [] }, 400, "PRIVATE_NETWORK_INVALID_RANGES"],
    [{ origin: f.origin }, 400, "PRIVATE_NETWORK_INVALID_RANGES"],
    [{ origin: `http://taskboard-${f.suffix}.example.ts.net`, addressRanges: RANGES }, 400, "PRIVATE_NETWORK_INVALID_ORIGIN"],
    [{ origin: "https://elsewhere.example.ts.net", addressRanges: RANGES }, 409, "PRIVATE_NETWORK_ORIGIN_CHANGED"],
    [{ origin: f.origin, addressRanges: RANGES, appId: "x" }, 400, "PRIVATE_NETWORK_INVALID"],
  ] as const) {
    const res = await put(app.baseUrl, f, f.admin.email, body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal((await res.json() as { code: string }).code, code, JSON.stringify(body));
  }
  assert.deepEqual(await grantRows(f.app.id), [], "nothing written by a refusal");
  assert.deepEqual(await auditRows(f.app.id), []);

  // The admin sets it: canonical ranges, in force, audited with the actor and role.
  const set = await put(app.baseUrl, f, f.admin.email, { origin: `${f.origin}/`, addressRanges: [" 100.64.0.0/10", "FD7A:115C:A1E0::/48"] });
  assert.equal(set.status, 200, await set.clone().text());
  const view = await set.json() as { ineligibleReason: string | null; manifestOrigin: string; grant: { origin: string; addressRanges: string[]; inForce: boolean; updatedBy: { id: string } | null } };
  assert.equal(view.ineligibleReason, null);
  assert.equal(view.manifestOrigin, f.origin);
  assert.deepEqual({ ...view.grant, updatedBy: view.grant.updatedBy?.id }, { origin: f.origin, addressRanges: RANGES, inForce: true, updatedBy: f.admin.id, updatedAt: (view.grant as unknown as { updatedAt: string }).updatedAt });
  const [event] = await auditRows(f.app.id);
  assert.equal(event?.eventType, "app.private_network_access_set");
  assert.equal(event?.actorType, "human");
  assert.equal(event?.actorId, f.admin.id);
  assert.deepEqual(event?.metadata, { clientKey: `taskboard-${f.suffix}`, origin: f.origin, addressRanges: RANGES, actorRole: "admin" });

  // The same again changes nothing and audits nothing.
  assert.equal((await put(app.baseUrl, f, f.owner.email, { origin: f.origin, addressRanges: RANGES })).status, 200);
  assert.equal((await auditRows(f.app.id)).length, 1);

  // The owner narrows it; the audit names what it replaced. Then removes it.
  assert.equal((await put(app.baseUrl, f, f.owner.email, { origin: f.origin, addressRanges: ["100.100.0.0/16"] })).status, 200);
  const removed = await fetch(accessUrl(app.baseUrl, f.app.id), { method: "DELETE", headers: await humanHeaders(f, f.owner.email) });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json() as { grant: unknown }).grant, null);
  const events = await auditRows(f.app.id);
  assert.deepEqual(events.map((row) => [row.eventType, row.actorId, row.metadata]), [
    ["app.private_network_access_set", f.admin.id, { clientKey: `taskboard-${f.suffix}`, origin: f.origin, addressRanges: RANGES, actorRole: "admin" }],
    ["app.private_network_access_set", f.owner.id, { clientKey: `taskboard-${f.suffix}`, origin: f.origin, addressRanges: ["100.100.0.0/16"], previousOrigin: f.origin, previousAddressRanges: RANGES, actorRole: "owner" }],
    ["app.private_network_access_removed", f.owner.id, { clientKey: `taskboard-${f.suffix}`, origin: f.origin, addressRanges: ["100.100.0.0/16"], actorRole: "owner" }],
  ]);
  assert.deepEqual(await grantRows(f.app.id), []);

  // A member cannot remove one either.
  assert.equal((await put(app.baseUrl, f, f.admin.email, { origin: f.origin, addressRanges: RANGES })).status, 200);
  const memberDelete = await fetch(accessUrl(app.baseUrl, f.app.id), { method: "DELETE", headers: await humanHeaders(f, f.member.email) });
  assert.equal(memberDelete.status, 404);
  assert.equal((await grantRows(f.app.id)).length, 1);
});

test("only the Server's own server_local Apps can hold one", async ({ app }) => {
  const f = await seed();
  const { client: shared } = await createOAuthClient({
    serverId: f.server.id, createdByUserId: f.owner.id, clientId: `shared-${f.suffix}`, name: "Shared", appType: "third_party_global",
    allowedScopes: ["openid"], agentManifestUrl: `https://shared-${f.suffix}.example.ts.net/m.json`,
  });
  const res = await put(app.baseUrl, f, f.owner.email, { origin: `https://shared-${f.suffix}.example.ts.net`, addressRanges: RANGES }, shared.id);
  assert.equal(res.status, 409);
  assert.equal((await res.json() as { code: string }).code, "PRIVATE_NETWORK_NOT_SERVER_PRIVATE");
  assert.deepEqual(await grantRows(shared.id), []);

  // Another Server's App is unknown here.
  const elsewhere = await createServer("Elsewhere", `pna-else-${f.suffix}`, f.owner.id);
  const { client: foreign } = await createOAuthClient({
    serverId: elsewhere.id, createdByUserId: f.owner.id, clientId: `foreign-${f.suffix}`, name: "Foreign",
    allowedScopes: ["openid"], agentManifestUrl: `https://foreign-${f.suffix}.example.ts.net/m.json`,
  });
  assert.equal((await put(app.baseUrl, f, f.owner.email, { origin: `https://foreign-${f.suffix}.example.ts.net`, addressRanges: RANGES }, foreign.id)).status, 404);

  // An App with no https manifest has no origin to allow.
  const { client: noManifest } = await createOAuthClient({
    serverId: f.server.id, createdByUserId: f.owner.id, clientId: `bare-${f.suffix}`, name: "Bare", allowedScopes: ["openid"],
  });
  const bare = await put(app.baseUrl, f, f.owner.email, { origin: f.origin, addressRanges: RANGES }, noManifest.id);
  assert.equal(bare.status, 409);
  assert.equal((await bare.json() as { code: string }).code, "PRIVATE_NETWORK_NO_MANIFEST");
});

test("agents get it only on a self-hosted Computer and only while it is in force", async ({ app }) => {
  const f = await seed();
  const computerKey = await runnerKey(f, "computer");
  const hostedKey = await runnerKey(f, "provision");

  assert.equal((await listedService(app.baseUrl, computerKey, f.app.id))?.privateNetworkAccess, undefined, "no grant yet");
  assert.equal((await put(app.baseUrl, f, f.admin.email, { origin: f.origin, addressRanges: RANGES })).status, 200);

  assert.deepEqual((await listedService(app.baseUrl, computerKey, f.app.id))?.privateNetworkAccess, { origin: f.origin, addressRanges: RANGES });
  // A Raft-hosted runtime's key lists the App without it.
  const hosted = await listedService(app.baseUrl, hostedKey, f.app.id);
  assert.ok(hosted, "the hosted agent still lists the App");
  assert.equal(hosted.privateNetworkAccess, undefined);

  // The Computer owners' list shows it to members (they can see the Computers).
  const listRes = await fetch(`${app.baseUrl}/api/integrations/private-network-grants`, { headers: await humanHeaders(f, f.member.email) });
  assert.equal(listRes.status, 200);
  const list = await listRes.json() as { grants: Array<{ app: { id: string; name: string }; origin: string; addressRanges: string[]; updatedBy: { id: string } | null }> };
  assert.deepEqual(list.grants.map((grant) => [grant.app.id, grant.origin, grant.addressRanges, grant.updatedBy?.id]), [[f.app.id, f.origin, RANGES, f.admin.id]]);

  // The manifest moves to another origin: the grant is no longer in force anywhere; the row stays.
  await getDb().update(oauthClients).set({ agentManifestUrl: `https://moved-${f.suffix}.example.ts.net/m.json` }).where(eq(oauthClients.id, f.app.id));
  assert.equal((await listedService(app.baseUrl, computerKey, f.app.id))?.privateNetworkAccess, undefined);
  const stale = await fetch(accessUrl(app.baseUrl, f.app.id), { headers: await humanHeaders(f, f.admin.email) });
  const staleView = await stale.json() as { manifestOrigin: string; grant: { inForce: boolean; origin: string } };
  assert.equal(staleView.manifestOrigin, `https://moved-${f.suffix}.example.ts.net`);
  assert.deepEqual([staleView.grant.origin, staleView.grant.inForce], [f.origin, false]);
  const afterMove = await (await fetch(`${app.baseUrl}/api/integrations/private-network-grants`, { headers: await humanHeaders(f, f.member.email) })).json() as { grants: unknown[] };
  assert.deepEqual(afterMove.grants, []);

  // Back to the granted origin: in force again. The App shared beyond this Server: not in force.
  await getDb().update(oauthClients).set({ agentManifestUrl: `${f.origin}/.well-known/raft-agent-manifest.json` }).where(eq(oauthClients.id, f.app.id));
  assert.ok((await listedService(app.baseUrl, computerKey, f.app.id))?.privateNetworkAccess);
  await getDb().update(oauthClients).set({ enabled: false }).where(eq(oauthClients.id, f.app.id));
  const afterDisable = await (await fetch(`${app.baseUrl}/api/integrations/private-network-grants`, { headers: await humanHeaders(f, f.member.email) })).json() as { grants: unknown[] };
  assert.deepEqual(afterDisable.grants, [], "a disabled App's grant is not in force");

  // Deleting the App removes its grant.
  await getDb().delete(oauthClients).where(eq(oauthClients.id, f.app.id));
  assert.deepEqual(await grantRows(f.app.id), []);
});

// #proj-apps:#173 (audit L6): an admin's grant never opens the network of someone else's Computer.
test("only on a Computer whose Owner is an owner or admin of the Server, read on every request", async ({ app }) => {
  const f = await seed();
  const key = await runnerKey(f, "computer");
  assert.equal((await put(app.baseUrl, f, f.admin.email, { origin: f.origin, addressRanges: RANGES })).status, 200);
  const granted = { origin: f.origin, addressRanges: RANGES };
  const memberHeaders = await humanHeaders(f, f.member.email);
  const grantsUrl = `${app.baseUrl}/api/integrations/private-network-grants`;

  /** What the agent's listing carries and what the Computer page is told: always the same answer. */
  async function expectReach(expected: boolean, label: string) {
    const listed = await listedService(app.baseUrl, key, f.app.id);
    assert.ok(listed, `${label}: the App is still listed`);
    assert.deepEqual(listed.privateNetworkAccess, expected ? granted : undefined, label);
    const page = await fetch(`${grantsUrl}?machineId=${f.machine.id}`, { headers: memberHeaders });
    assert.equal(page.status, 200);
    const body = await page.json() as { appliesToComputer: boolean; grants: unknown[] };
    assert.deepEqual([body.appliesToComputer, body.grants.length], [expected, 1], label);
  }

  await expectReach(true, "owned by the server owner");
  await setComputerOwner(f, f.admin.id);
  await expectReach(true, "owned by an admin");

  // The same key, the next read: the role went, then came back.
  await setRole(f, f.admin.id, "member");
  await expectReach(false, "its owner is no longer an admin");
  await setRole(f, f.admin.id, "admin");
  await expectReach(true, "an admin again");

  await setComputerOwner(f, f.member.id);
  await expectReach(false, "owned by a member");
  const [channel] = await getDb().insert(channels).values({ serverId: f.server.id, name: `guest-${f.suffix}` }).returning();
  await setRole(f, f.member.id, "guest", channel!.id);
  await setComputerOwner(f, f.member.id);
  assert.deepEqual((await listedService(app.baseUrl, key, f.app.id))?.privateNetworkAccess, undefined, "owned by a guest");
  await setRole(f, f.member.id, "member");

  // Public (no owner), though the server owner connected it: connecting one does not count.
  await setComputerOwner(f, null);
  await expectReach(false, "no owner");

  // An owner with no place on this Server: never a member (an agent's id can't be stored here: the
  // column references users), an admin who left, an admin whose account was deleted.
  await setComputerOwner(f, (await seedUser("pna-outsider")).id);
  await expectReach(false, "owned by someone not on this Server");
  await setComputerOwner(f, f.admin.id);
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, f.admin.id));
  await expectReach(false, "its owner's account was deleted");
  await getDb().update(users).set({ retiredAt: null }).where(eq(users.id, f.admin.id));
  await getDb().delete(serverMembers).where(and(eq(serverMembers.serverId, f.server.id), eq(serverMembers.userId, f.admin.id)));
  await expectReach(false, "its owner left the Server");
  await assert.rejects(setComputerOwner(f, f.agent.id), "an agent can't own a Computer");

  await setComputerOwner(f, f.owner.id);
  await expectReach(true, "the server owner's again");
  // A runner key with no recorded machine: whose Computer holds it is unknown.
  await getDb().update(agentCredentials).set({ issuedByMachineId: null }).where(eq(agentCredentials.agentId, f.agent.id));
  assert.equal((await listedService(app.baseUrl, key, f.app.id))?.privateNetworkAccess, undefined, "no recorded machine");

  // The page's question is about this Server's machines only.
  const elsewhere = await createServer("Elsewhere", `pna-l6-${f.suffix}`, f.owner.id);
  const [foreign] = await getDb().insert(machines).values({
    serverId: elsewhere.id, userId: f.owner.id, ownerUserId: f.owner.id, name: "foreign", apiKeyHash: `hash-${randomUUID()}`, runtimes: [],
  }).returning();
  const foreignAnswer = await (await fetch(`${grantsUrl}?machineId=${foreign!.id}`, { headers: memberHeaders })).json() as { appliesToComputer: boolean };
  assert.equal(foreignAnswer.appliesToComputer, false);
  assert.equal((await fetch(`${grantsUrl}?machineId=nope`, { headers: memberHeaders })).status, 400);
});

// #proj-apps:#170: the CLI allows a local demo (localhost or a loopback IP on the manifest's or return
// URL's origin) only when the listing says so: an agent on a self-hosted Computer, an App never published.
test("a local demo is listed only to an agent on a self-hosted Computer, for an App made here and never published", async ({ app }) => {
  const f = await seed();
  const computerKey = await runnerKey(f, "computer");
  const hostedKey = await runnerKey(f, "provision");

  assert.equal((await listedService(app.baseUrl, computerKey, f.app.id))?.localDemoAllowed, true);
  const hosted = await listedService(app.baseUrl, hostedKey, f.app.id);
  assert.ok(hosted, "the hosted agent still lists the App");
  assert.equal(hosted.localDemoAllowed, undefined, "never on a Raft-hosted runtime");

  for (const [publishStatus, allowed] of [
    ["publish_requested", true], ["in_review", true], ["rejected", true],
    ["published", undefined], ["unpublish_requested", undefined], ["private", true],
  ] as const) {
    await getDb().update(oauthClients).set({ publishStatus }).where(eq(oauthClients.id, f.app.id));
    const listed = await listedService(app.baseUrl, computerKey, f.app.id);
    assert.ok(listed, publishStatus);
    assert.equal(listed.localDemoAllowed, allowed, publishStatus);
  }

  // An App never published but made on another server and installed here (an invite link) is not
  // this server's developer's demo: its owner has no role here, so no local demo.
  const otherOwner = await seedUser("pna-other-owner");
  const otherServer = await createServer("Elsewhere", `pna-other-${f.suffix}`, otherOwner.id);
  const { client: foreign } = await createOAuthClient({
    serverId: otherServer.id, createdByUserId: otherOwner.id, clientId: `foreign-${f.suffix}`, name: "Foreign demo",
    appType: "third_party_global", allowedScopes: ["openid", "profile"], returnUrl: `https://foreign-${f.suffix}.example/callback`,
  });
  await getDb().insert(oauthClientInstalls).values({ serverId: f.server.id, clientId: foreign.id, installedByUserId: f.owner.id, status: "active", botGrant: "pending" });
  const foreignListed = await listedService(app.baseUrl, computerKey, foreign.id);
  assert.ok(foreignListed, "the installed App is listed");
  assert.equal(foreignListed.localDemoAllowed, undefined, "never for an App from another server");
});

test("never from a card dispatched for an agent or a device session: a person's own session only", async ({ app: _app }) => {
  const f = await seed();
  for (const [label, scope, dispatched] of [["card dispatch", "full", true], ["device session", "device", false]] as const) {
    const stub = express();
    stub.use(express.json());
    stub.use((req, _res, next) => {
      req.userId = f.owner.id;
      req.serverId = f.server.id as typeof req.serverId;
      req.sessionScope = scope;
      if (dispatched) runInOwnerDispatch(randomUUID(), () => next());
      else next();
    });
    stub.use("/api/integrations", integrationRouter);
    const listener = stub.listen(0);
    try {
      const port = (listener.address() as AddressInfo).port;
      for (const method of ["PUT", "DELETE"]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/integrations/clients/${f.app.id}/private-network-access`, {
          method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ origin: f.origin, addressRanges: RANGES }),
        });
        assert.equal(res.status, 403, `${label} ${method}`);
        assert.equal((await res.json() as { code: string }).code, "PRIVATE_NETWORK_PERSON_ONLY", `${label} ${method}`);
      }
    } finally {
      listener.close();
    }
  }
  assert.deepEqual(await grantRows(f.app.id), []);
});
