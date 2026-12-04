import assert from "node:assert/strict";
import { and, eq, inArray, isNull, like } from "drizzle-orm";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agentCredentials, agents, computers, dmChannelIdentities, integrationAuditEvents, machines, messages, serverMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { generateComputerApiKeyMaterial } from "../services/computerCredentialService";
import { __settleComputerRevokedAnnouncementsForTests } from "../services/computerDetachedNotices";
import { __setEmailDeliveryObserverForTests, type EmailDelivery } from "../services/emailService";
import { registerMachine } from "../services/machineService";
import { MemberRemovalComputerRevokeDeniedError, removeMember } from "../services/serverService";
import { signInForTest } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";

// While someone is the Attached by (授权人) of a live Computer on a server,
// leaving it and an owner or admin removing them are refused, 409
// `member_has_computer` listing those Computers (serverService.ts
// prepareMemberRemoval, under the member row's lock). Each Computer is handed
// over or deleted first; an owner or admin may instead name them all
// (`revokeComputers`) to disconnect them with the removal: their keys are
// revoked as revoke-computer-key does (`via: "member_removed_by_admin"`, the
// removal's operation id), the agents on them stay bound and offline, and the
// removed member cannot bring them back.
// Legacy machine keys do not block: they are revoked with the membership, and
// whoever is left is told about the agents on them.

const test = createApiTest();

async function call(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const serverId = /^\/api\/servers\/([^/]+)\//.exec(path)?.[1];
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** A Computer `userId` attached to `serverId`, with a real key; with `agentOf`, an agent that person created bound to it and a runner credential its machine minted. */
async function attachComputer(serverId: string, userId: string, name: string, agentOf?: string) {
  const { machine } = await registerMachine(serverId, userId, name);
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, apiKeyHash: material.apiKeyHash, apiKeyPrefix: material.apiKeyPrefix, apiKeyHmac: material.apiKeyHmac,
    attachedByUserId: userId, machineId: machine.id,
  }).returning();
  let agentId: string | null = null;
  if (agentOf) {
    const agent = await createAgent(serverId, `${name}-agent`, { runtime: "external", creatorType: "user", creatorId: agentOf });
    await getDb().update(agents).set({ machineId: machine.id, status: "active" }).where(eq(agents.id, agent.id));
    const runner = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: `${name}-runner`, issuedVia: "computer", createdByUserId: null });
    await getDb().update(agentCredentials).set({ issuedByMachineId: machine.id }).where(eq(agentCredentials.id, runner.credentialId));
    agentId = agent.id;
  }
  return { computerId: computer!.id, machineId: machine.id, apiKey: material.apiKey, agentId };
}

async function preflight(baseUrl: string, apiKey: string): Promise<number> {
  const res = await fetch(`${baseUrl}/internal/computer/preflight`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
  });
  await res.body?.cancel();
  return res.status;
}

async function isMember(serverId: string, userId: string): Promise<boolean> {
  return (await getDb().select({ userId: serverMembers.userId }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)))).length > 0;
}

async function machineExists(machineId: string): Promise<boolean> {
  return (await getDb().select({ id: machines.id }).from(machines).where(eq(machines.id, machineId))).length > 0;
}

async function setup(seed: ReturnType<typeof createSeed>) {
  const owner = await seed.human();
  const person = await seed.human();
  const colleague = await seed.human();
  const admin = await seed.human();
  const server = await seed.server({ owner, members: [person, colleague] });
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: admin.id, role: "admin" });
  return { owner, person, colleague, admin, server };
}

const leavePath = (serverId: string) => `/api/servers/${serverId}/leave`;
const removePath = (serverId: string, memberId: string) => `/api/servers/${serverId}/members/${memberId}`;

test("a member who is the Attached by of Computers cannot leave: 409 listing each with its agents, and nothing changes", async ({ app, seed }) => {
  const { person, colleague, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "zeta-laptop", person.id);
  const box = await attachComputer(server.id, person.id, "alpha-box", colleague.id);
  const { token } = await signInForTest(person.id);

  const left = await call(app.baseUrl, token, "POST", leavePath(server.id));
  assert.equal(left.status, 409, JSON.stringify(left.body));
  assert.equal(left.body.code, "member_has_computer");
  assert.equal(left.body.error, "You attached 2 Computers on this server. Delete them before you leave.");
  assert.deepEqual(left.body.computers, [
    { id: box.computerId, machineId: box.machineId, name: "alpha-box", agentCount: 1, othersAgentCount: 1 },
    { id: laptop.computerId, machineId: laptop.machineId, name: "zeta-laptop", agentCount: 1, othersAgentCount: 0 },
  ]);
  assert.ok(await isMember(server.id, person.id), "still a member");
  assert.equal(await preflight(app.baseUrl, laptop.apiKey), 200, "the Computer still works");
});

test("an owner or admin removing them is refused the same way, without the opt-in or with a stale list", async ({ app, seed }) => {
  const { person, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(admin.id);

  const refused = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "member_has_computer");
  assert.equal(refused.body.error, "This member attached 1 Computer on this server. Delete it, or disconnect it with the removal, before removing them.");
  assert.deepEqual(refused.body.computers, [{ id: laptop.computerId, machineId: laptop.machineId, name: "laptop", agentCount: 0, othersAgentCount: 0 }]);

  // A second Computer attached after the dialog read the list: the named set no longer matches.
  await attachComputer(server.id, person.id, "desk");
  const stale = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [laptop.computerId] });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, "member_has_computer");
  assert.equal(stale.body.computers.length, 2);

  const malformed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true });
  assert.equal(malformed.status, 400, JSON.stringify(malformed.body));
  assert.ok(await isMember(server.id, person.id));
  assert.equal(await preflight(app.baseUrl, laptop.apiKey), 200, "nothing was revoked");
});

test("an admin removes a member with revokeComputers: the named Computers are disconnected with the removal, agents stay bound, one operation", async ({ app, seed }) => {
  const { person, colleague, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop", colleague.id);
  const desk = await attachComputer(server.id, person.id, "desk", person.id);
  const { token } = await signInForTest(admin.id);

  const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [desk.computerId, laptop.computerId] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.ok(!await isMember(server.id, person.id), "removed");
  for (const computer of [laptop, desk]) {
    assert.equal(await preflight(app.baseUrl, computer.apiKey), 401, "its key is refused");
    assert.ok(await machineExists(computer.machineId), "the machine stays");
    const [bound] = await getDb().select({ machineId: agents.machineId }).from(agents).where(eq(agents.id, computer.agentId!));
    assert.equal(bound!.machineId, computer.machineId, "its agent stays bound");
  }
  const [row] = await getDb().select({ revokedByUserId: computers.revokedByUserId }).from(computers).where(eq(computers.id, laptop.computerId));
  assert.equal(row!.revokedByUserId, admin.id);

  const audits = await getDb().select({ eventType: integrationAuditEvents.eventType, actorId: integrationAuditEvents.actorId, targetId: integrationAuditEvents.targetId, metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, server.id), inArray(integrationAuditEvents.eventType, ["computer.key_revoked", "membership.removed"])));
  const membership = audits.find((audit) => audit.eventType === "membership.removed")!;
  const revoked = audits.filter((audit) => audit.eventType === "computer.key_revoked");
  assert.deepEqual(revoked.map((audit) => audit.targetId).sort(), [laptop.computerId, desk.computerId].sort());
  for (const audit of revoked) {
    assert.deepEqual(
      { actorId: audit.actorId, via: audit.metadata.via, departureReason: audit.metadata.departureReason, actorRole: audit.metadata.actorRole, operationId: audit.metadata.operationId },
      { actorId: admin.id, via: "member_removed_by_admin", departureReason: "removed", actorRole: "admin", operationId: membership.metadata.operationId },
    );
  }
});

test("the removed member cannot bring a disconnected Computer back: not with its key, their session, or a grant they approved", async ({ app, seed }) => {
  const saved = { gate: process.env.SLOCK_DEVICE_LOGIN_ENABLED, pepper: process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER };
  delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
  process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = "member-removal-guard-test-pepper-0123456789";
  try {
    const { owner, admin: person, server } = await setup(seed);
    const session = await signInForTest(person.id);
    const attached = await call(app.baseUrl, session.token, "POST", "/api/computer/attach", { serverSlug: server.slug, name: "admins-box" });
    assert.equal(attached.status, 201, JSON.stringify(attached.body));
    // A grant they approved before they were removed, its attach token not used yet.
    const login = await call(app.baseUrl, "", "POST", "/api/auth/device/authorize", { clientName: "raft-computer", grant: { kind: "computer_attach", machineName: "spare", hostname: "spare", os: "macOS" } });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const described = await call(app.baseUrl, session.token, "POST", "/api/auth/device/describe", { userCode: login.body.userCode });
    assert.equal(described.status, 200, JSON.stringify(described.body));
    const approved = await call(app.baseUrl, session.token, "POST", "/api/auth/device/approve", { userCode: login.body.userCode, approvalTicket: described.body.approvalTicket, serverId: server.id });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const attachToken = (await call(app.baseUrl, "", "POST", "/api/auth/device/token", { deviceCode: login.body.deviceCode })).body.attachToken as string;
    assert.match(attachToken, /^dvat_/);

    const { token } = await signInForTest(owner.id);
    const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [attached.body.serverMachineId] });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    assert.equal(await preflight(app.baseUrl, attached.body.apiKey as string), 401, "the old key");
    const again = await call(app.baseUrl, session.token, "POST", "/api/computer/attach", { serverSlug: server.slug, name: "admins-box" });
    assert.equal(again.status, 403, JSON.stringify(again.body));
    const byGrant = await call(app.baseUrl, attachToken, "POST", "/api/computer/attach", {});
    assert.equal(byGrant.status, 403, JSON.stringify(byGrant.body));
    const live = await getDb().select({ id: computers.id }).from(computers)
      .where(and(eq(computers.serverId, server.id), eq(computers.attachedByUserId, person.id), isNull(computers.revokedAt)));
    assert.deepEqual(live, [], "no live Computer of theirs");
  } finally {
    if (saved.gate === undefined) delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
    else process.env.SLOCK_DEVICE_LOGIN_ENABLED = saved.gate;
    if (saved.pepper === undefined) delete process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER;
    else process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = saved.pepper;
  }
});

test("a removal that disconnects Computers tells every owner and admin but the remover, naming who removed whom, and each agent's creator who stays", async ({ app, seed }) => {
  const owner = await seed.human({ name: "Olive" });
  const person = await seed.human({ name: "Dana" });
  const colleague = await seed.human();
  const admin = await seed.human({ name: "Ada" });
  const otherAdmin = await seed.human();
  const server = await seed.server({ owner, members: [person, colleague], name: "Studio" });
  await getDb().insert(serverMembers).values([{ serverId: server.id, userId: admin.id, role: "admin" }, { serverId: server.id, userId: otherAdmin.id, role: "admin" }]);
  const box = await attachComputer(server.id, person.id, "studio-mac", person.id);
  const colleagues = await createAgent(server.id, "colleagues-agent", { runtime: "external", creatorType: "user", creatorId: colleague.id });
  await getDb().update(agents).set({ machineId: box.machineId, status: "active" }).where(eq(agents.id, colleagues.id));
  const mails: EmailDelivery[] = [];
  __setEmailDeliveryObserverForTests((delivery) => mails.push(delivery));
  try {
    const { token } = await signInForTest(admin.id);
    const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [box.computerId] });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    await __settleComputerRevokedAnnouncementsForTests();
  } finally {
    __setEmailDeliveryObserverForTests(null);
  }

  const told = await noticesNaming("studio-mac");
  const toPerson = (userId: string) => told.filter((notice) => notice.peerKey.includes(userId));
  for (const manager of [owner, otherAdmin]) {
    const notices = toPerson(manager.id);
    assert.equal(notices.length, 1, JSON.stringify(told));
    assert.equal(
      notices[0]!.content,
      "2 agents are offline (@colleagues-agent and @studio-mac-agent): Ada removed Dana from this server, and the computer \"studio-mac\" they attached was disconnected with them. "
        + "It can't be reconnected: setting it up again adds a new computer. Move the agents to another computer to get them running again; they keep their settings.",
    );
  }
  assert.deepEqual(toPerson(admin.id), [], "the remover is not told");
  assert.deepEqual(toPerson(person.id), [], "the removed member is not told");
  assert.match(toPerson(colleague.id)[0]?.content ?? "", /^@colleagues-agent is offline: the computer "studio-mac" it runs on was disconnected because the person who set it up is no longer in this server\./);

  const stopped = mails.filter((mail) => mail.subject === "Dana's Computer studio-mac stopped");
  assert.deepEqual(stopped.map((mail) => mail.to).sort(), [owner.email, otherAdmin.email].sort());
  assert.match(stopped[0]!.text!, /Ada removed Dana from Studio, and with them the Computer studio-mac they attached there was disconnected\. It can't be reconnected/);
  assert.match(stopped[0]!.text!, /2 agents on it are offline until someone moves them to another computer\./);
});

test("the removal answers before the owners' and admins' emails are sent", async ({ app, seed }) => {
  const { owner, person, admin, server } = await setup(seed);
  const box = await attachComputer(server.id, person.id, "slow-mail-box");
  let release!: () => void;
  const mailGate = new Promise<void>((resolve) => { release = resolve; });
  const mails: EmailDelivery[] = [];
  __setEmailDeliveryObserverForTests(async (delivery) => { mails.push(delivery); await mailGate; });
  try {
    const { token } = await signInForTest(admin.id);
    const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [box.computerId] });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    // The email is held back by the gate; the route answered anyway (it used to wait on it).
    assert.ok(mails.length <= 1, "at most the held send started");
    release();
    await __settleComputerRevokedAnnouncementsForTests();
  } finally {
    release();
    __setEmailDeliveryObserverForTests(null);
  }
  assert.deepEqual(mails.filter((mail) => / Computer slow-mail-box stopped$/.test(mail.subject)).map((mail) => mail.to), [owner.email]);
});

test("named Computers the member no longer has: 409 with the empty list, nothing removed, nobody told", async ({ app, seed }) => {
  const { person, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "gone-laptop", person.id);
  // A legacy machine key of theirs does not count as one of the named Computers.
  await legacyMachine(server.id, person.id, "legacy-box");
  await getDb().update(computers).set({ revokedAt: new Date() }).where(eq(computers.id, laptop.computerId));
  const { token } = await signInForTest(admin.id);

  const refused = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [laptop.computerId] });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual({ code: refused.body.code, computers: refused.body.computers }, { code: "member_has_computer", computers: [] });
  assert.ok(await isMember(server.id, person.id), "not removed");
  assert.deepEqual(await noticesNaming("gone-laptop"), []);
});

test("only the Computers the remover named get the who-removed-whom notice; a legacy machine revoked with them keeps the usual one", async ({ app, seed }) => {
  const { owner, person, admin, server } = await setup(seed);
  const box = await attachComputer(server.id, person.id, "named-box", person.id);
  await legacyMachine(server.id, person.id, "legacy-rig");
  const { token } = await signInForTest(admin.id);

  const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [box.computerId] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const named = (await noticesNaming("named-box")).filter((notice) => notice.peerKey.includes(owner.id));
  assert.equal(named.length, 1);
  assert.match(named[0]!.content, /removed .* from this server, and the computer "named-box" they attached was disconnected with them/);
  const legacy = (await noticesNaming("legacy-rig")).filter((notice) => notice.peerKey.includes(owner.id));
  assert.equal(legacy.length, 1);
  assert.match(legacy[0]!.content, /^@legacy-rig-agent is offline: the computer "legacy-rig" it runs on was disconnected because the person who set it up is no longer in this server\./);
});

test("a disconnected Computer with no agents on it is still mailed to the owners and admins, without the offline-agents sentence", async ({ app, seed }) => {
  const { owner, person, admin, server } = await setup(seed);
  const empty = await attachComputer(server.id, person.id, "empty-box");
  const mails: EmailDelivery[] = [];
  __setEmailDeliveryObserverForTests((delivery) => mails.push(delivery));
  try {
    const { token } = await signInForTest(admin.id);
    const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id), { revokeComputers: true, computerIds: [empty.computerId] });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    await __settleComputerRevokedAnnouncementsForTests();
  } finally {
    __setEmailDeliveryObserverForTests(null);
  }
  const stopped = mails.filter((mail) => / Computer empty-box stopped$/.test(mail.subject));
  assert.deepEqual(stopped.map((mail) => mail.to), [owner.email], "the owner; not the remover");
  assert.match(stopped[0]!.text!, / removed .* the Computer empty-box they attached there was disconnected\./);
  assert.doesNotMatch(stopped[0]!.text!, /offline/, "no sentence about agents when there are none");
});

test("the remover's role is re-read under the locks: one that may no longer disconnect Computers is refused and nothing changes", async ({ app, seed }) => {
  const { person, colleague, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  // The route checked an admin; by the time the removal holds the locks the remover is a plain member.
  await assert.rejects(
    removeMember(server.id, person.id, { reason: "removed", actorUserId: colleague.id, actorRole: "admin", computerGuard: { by: "admin", revokeComputerIds: [laptop.computerId] } }),
    (err: unknown) => err instanceof MemberRemovalComputerRevokeDeniedError,
  );
  assert.ok(await isMember(server.id, person.id));
  assert.equal(await preflight(app.baseUrl, laptop.apiKey), 200, "its key still works");
});

test("a demotion revokes nothing: the Computer's key still works", async ({ app, seed }) => {
  const { owner, person, server } = await setup(seed);
  await getDb().update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  const laptop = await attachComputer(server.id, person.id, "laptop", person.id);
  const { token } = await signInForTest(owner.id);

  const demoted = await call(app.baseUrl, token, "PATCH", `/api/servers/${server.id}/members/${person.id}`, { role: "member" });
  assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
  assert.equal(await preflight(app.baseUrl, laptop.apiKey), 200);
  const revoked = await getDb().select({ id: integrationAuditEvents.id }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, server.id), eq(integrationAuditEvents.eventType, "computer.key_revoked")));
  assert.deepEqual(revoked, []);
});

test("the remover deletes the Computer first (DELETE machine), then the removal goes through", async ({ app, seed }) => {
  const { person, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(admin.id);

  assert.equal((await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id))).status, 409);
  const deleted = await call(app.baseUrl, token, "DELETE", `/api/servers/${server.id}/machines/${laptop.machineId}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  const removed = await call(app.baseUrl, token, "DELETE", removePath(server.id, person.id));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.ok(!await isMember(server.id, person.id));
});

test("the member deletes their own Computer, then leaves; one without Computers leaves as before", async ({ app, seed }) => {
  const { person, colleague, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(person.id);
  const deleted = await call(app.baseUrl, token, "DELETE", `/api/servers/${server.id}/machines/${laptop.machineId}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal((await call(app.baseUrl, token, "POST", leavePath(server.id))).status, 200);
  assert.ok(!await isMember(server.id, person.id));

  const plain = await call(app.baseUrl, (await signInForTest(colleague.id)).token, "POST", leavePath(server.id));
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.ok(!await isMember(server.id, colleague.id));
});

test("a revoked Computer, or one on another server, does not block", async ({ app, seed }) => {
  const { owner, person, server } = await setup(seed);
  const other = await seed.server({ owner, members: [person] });
  const revoked = await attachComputer(server.id, person.id, "old-laptop");
  await getDb().update(computers).set({ revokedAt: new Date() }).where(eq(computers.id, revoked.computerId));
  const elsewhere = await attachComputer(other.id, person.id, "elsewhere");
  const { token } = await signInForTest(person.id);

  assert.equal((await call(app.baseUrl, token, "POST", leavePath(server.id))).status, 200);
  assert.equal(await preflight(app.baseUrl, elsewhere.apiKey), 200, "their Computer on a server they are still in is untouched");
});

// Legacy machine keys (`sk_machine_*`) do not block; they are revoked with the
// membership (servers.memberRemovalRevokesLegacyMachineKeys.api.test.ts), and
// whoever is left hears that the agents on them are offline (reason
// member_left): an agent's creator who is still here and is not the person
// who left, else every owner, once per machine naming its agents. Read after
// the leave, so an owner made just before is found (Tenny, Warden, 2026-11-09).

/** A legacy machine `userId` registered on `serverId` (no Computer row), with an agent that person created bound to it. */
async function legacyMachine(serverId: string, userId: string, name: string) {
  const { machine } = await registerMachine(serverId, userId, name);
  const agent = await createAgent(serverId, `${name}-agent`, { runtime: "external", creatorType: "user", creatorId: userId });
  await getDb().update(agents).set({ machineId: machine.id, status: "active" }).where(eq(agents.id, agent.id));
  return { machineId: machine.id, agentId: agent.id };
}

/** The system notices naming `computerName`, each with its DM's participant key (the human's and the agent's ids). */
async function noticesNaming(computerName: string) {
  // The routes answer before they announce (announceComputersRevokedWithMembershipAfterResponse).
  await __settleComputerRevokedAnnouncementsForTests();
  const rows = await getDb().select({ channelId: messages.channelId, content: messages.content }).from(messages)
    .where(and(eq(messages.messageType, "system"), like(messages.content, `%"${computerName}"%`)));
  return Promise.all(rows.map(async (row) => {
    const [dm] = await getDb().select({ peerKey: dmChannelIdentities.peerKey }).from(dmChannelIdentities).where(eq(dmChannelIdentities.channelId, row.channelId));
    return { content: row.content, peerKey: dm?.peerKey ?? "" };
  }));
}

test("the owner makes someone else owner and leaves with a legacy machine: only the new owner is told, once, naming it and its agents", async ({ app, seed }) => {
  const founder = await seed.human();
  const successor = await seed.human();
  const server = await seed.server({ owner: founder, members: [successor] });
  const box = await legacyMachine(server.id, founder.id, "founders-box");
  const second = await createAgent(server.id, "founders-box-helper", { runtime: "external", creatorType: "user", creatorId: founder.id });
  await getDb().update(agents).set({ machineId: box.machineId, status: "active" }).where(eq(agents.id, second.id));
  const { token } = await signInForTest(founder.id);

  const transferred = await call(app.baseUrl, token, "PATCH", `/api/servers/${server.id}/members/${successor.id}`, { role: "owner" });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  const left = await call(app.baseUrl, token, "POST", leavePath(server.id));
  assert.equal(left.status, 200, JSON.stringify(left.body));

  const told = await noticesNaming("founders-box");
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.ok(told[0]!.peerKey.includes(successor.id), "the new owner is told");
  assert.equal(
    told[0]!.content,
    "@founders-box-agent and @founders-box-helper are offline: the computer \"founders-box\" they run on was disconnected because the person who set it up is no longer in this server. "
      + "Move the agents to another computer to get them running again; they keep their settings.",
  );
});

test("a member leaves with a legacy machine: an agent whose creator stays tells its creator; the leaver's own agent tells the owners", async ({ app, seed }) => {
  const owner = await seed.human();
  const person = await seed.human();
  const colleague = await seed.human();
  const server = await seed.server({ owner, members: [person, colleague] });
  await getDb().update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, person.id)));
  const laptop = await legacyMachine(server.id, person.id, "shared-laptop");
  const colleagues = await createAgent(server.id, "colleagues-agent", { runtime: "external", creatorType: "user", creatorId: colleague.id });
  await getDb().update(agents).set({ machineId: laptop.machineId, status: "active" }).where(eq(agents.id, colleagues.id));
  const { token } = await signInForTest(person.id);

  const left = await call(app.baseUrl, token, "POST", leavePath(server.id));
  assert.equal(left.status, 200, JSON.stringify(left.body));

  const told = await noticesNaming("shared-laptop");
  assert.equal(told.length, 2, JSON.stringify(told));
  const toColleague = told.find((notice) => notice.peerKey.includes(colleague.id))!;
  assert.match(
    toColleague.content,
    /^@colleagues-agent is offline: the computer "shared-laptop" it runs on was disconnected because the person who set it up is no longer in this server\. Move the agent to another computer to get it running again; it keeps its settings\.\nAgent page: /,
  );
  const toOwner = told.find((notice) => notice.peerKey.includes(owner.id))!;
  assert.match(toOwner.content, /^@shared-laptop-agent is offline: the computer "shared-laptop" it runs on was disconnected because/);
  assert.ok(!toOwner.content.includes("colleagues-agent"), "the colleague's agent is the colleague's to hear about");
  assert.ok(!told.some((notice) => notice.peerKey.includes(person.id)), "the person who left is not told");
  // Nothing else of theirs went: no Computer row was involved.
  assert.deepEqual(await getDb().select({ id: computers.id }).from(computers).where(inArray(computers.machineId, [laptop.machineId])), []);
});
