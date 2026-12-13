import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import {
  agentCredentials,
  agents,
  computerAttacherHandovers,
  computers,
  deviceAuthorizations,
  deviceLoginGrants,
  integrationAuditEvents,
  machines,
  notificationOutbox,
  accountDeletionRequests,
  serverMembers,
  users,
} from "../db/schema";
import { findAttachedComputers } from "../services/accountDeletion/requests";
import { findAccessRevokedMachineIds } from "../services/computerAgents";
import { createAgent } from "../services/agentService";
import { computerApiKeyFingerprint, generateComputerApiKeyMaterial } from "../services/computerCredentialService";
import { setMachineConnectionDropHandler, type MachineConnectionDropOptions, type MachineConnectionDropReason } from "../replicaRouter";
import { designateComputerHandover } from "../services/computerHandoverService";
import { registerMachine } from "../services/machineService";
import { removeMember } from "../services/serverService";
import { revokeComputersOfDeletedAccount } from "../services/accountDeletion/requests";
import { REGISTRANT_TRANSFER_CONSEQUENCES } from "../services/computerRegistrantTransfer";
import { signInForTest } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";

// Hand over a Computer, the accept step (#599 PR B; Tenny, Warden): POST /internal/computer/handover/accept with
// the Computer's current key (the machine's proof) and the designee's migrate token from a grant bound to the
// handover (their consent). One transaction rotates the key in place (the old one dead at commit), makes the
// designee the Attached by, consumes the handover and the grant, gives the machine's runner credentials 5 minutes
// and audits computer.attacher_changed under one operation id. Every refusal is one body. A bound grant is
// redeemed nowhere else, and a plain one never here; adopt-legacy's refusal is unchanged. A lost response is
// recovered by the designee's setup --machine (adoption resume: the same Computer, machine and agents).

process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER ??= "device-code-test-pepper-0123456789abcdef";
const test = createApiTest();

type Json = Record<string, any>;
type Seed = ReturnType<typeof createSeed>;
type App = { baseUrl: string };

async function call(app: App, method: string, path: string, token?: string, body?: unknown) {
  const serverId = /^\/api\/servers\/([^/]+)\//.exec(path)?.[1];
  const res = await fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text) as Json; } catch { /* not JSON */ }
  return { status: res.status, text, body: parsed };
}

const accept = (app: App, key: string, migrateToken: unknown) => call(app, "POST", "/internal/computer/handover/accept", key, { migrateToken });

async function setRole(serverId: string, userId: string, role: "admin") {
  await getDb().update(serverMembers).set({ role }).where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

/** A Computer attached by `attacherId` with a real key, reporting the handover version, one agent on it holding a runner credential. */
async function seedComputer(app: App, serverId: string, attacherId: string, name: string, registrantId = attacherId) {
  const { machine, apiKey: legacyKey } = await registerMachine(serverId, registrantId, name);
  await getDb().update(machines).set({ computerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION }).where(eq(machines.id, machine.id));
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, apiKeyHash: material.apiKeyHash, apiKeyHmac: material.apiKeyHmac, apiKeyPrefix: material.apiKeyPrefix,
    attachedByUserId: attacherId, machineId: machine.id,
  }).returning();
  const agent = await createAgent(serverId, `${name}-bot`, { runtime: "claude", model: "sonnet", machineId: machine.id, creatorType: "user", creatorId: attacherId });
  const minted = await call(app, "POST", `/internal/computer/runners/${agent.id}/credentials`, material.apiKey, { name: `runner:claude:${agent.id.slice(0, 8)}` });
  assert.equal(minted.status, 201, minted.text);
  return { machine, computer: computer!, key: material.apiKey, legacyKey, agentId: agent.id, credentialId: minted.body.credentialId as string };
}

async function seedServer(app: App, seed: Seed) {
  const owner = await seed.human({ name: "Server Owner" });
  const designee = await seed.human({ name: "Dana Designee" });
  const other = await seed.human({ name: "Otto Admin" });
  const attacher = await seed.human({ name: "Attacher" });
  const server = await seed.server({ owner, members: [designee, other, attacher] });
  await setRole(server.id, designee.id, "admin");
  await setRole(server.id, other.id, "admin");
  const box = await seedComputer(app, server.id, attacher.id, "studio-mac");
  const bearer = async (userId: string) => (await signInForTest(userId)).token;
  return { owner, designee, other, attacher, server, box, bearer };
}

async function designate(serverId: string, machineId: string, actorUserId: string, toUserId: string) {
  const result = await designateComputerHandover({ serverId, machineId, actorUserId, toUserId });
  assert.ok(result.ok, JSON.stringify(result));
  return result.handover;
}

/** The device login `raft-computer handover accept` runs: a computer_migrate grant, bound or not, approved by `bearer`. */
async function migrateToken(app: App, bearer: string, serverId: string, binding?: { handoverId: string; computerId: string }) {
  const started = await call(app, "POST", "/api/auth/device/authorize", undefined, {
    clientName: "raft-computer",
    grant: { kind: "computer_migrate", machineName: "studio-mac", ...(binding ?? {}) },
  });
  assert.equal(started.status, 201, started.text);
  const described = await call(app, "POST", "/api/auth/device/describe", bearer, { userCode: started.body.userCode });
  assert.equal(described.status, 200, described.text);
  const approved = await call(app, "POST", "/api/auth/device/approve", bearer, { userCode: started.body.userCode, approvalTicket: described.body.approvalTicket, serverId });
  assert.equal(approved.status, 200, approved.text);
  const polled = await call(app, "POST", "/api/auth/device/token", undefined, { deviceCode: started.body.deviceCode });
  assert.equal(polled.status, 200, polled.text);
  return { token: polled.body.migrateToken as string, userCode: started.body.userCode as string, described: described.body };
}

async function grantIdOf(userCode: string) {
  const [row] = await getDb().select({ id: deviceLoginGrants.id }).from(deviceLoginGrants)
    .innerJoin(deviceAuthorizations, eq(deviceAuthorizations.id, deviceLoginGrants.deviceAuthorizationId))
    .where(eq(deviceAuthorizations.userCode, userCode));
  return row!.id;
}

async function auditsOf(serverId: string, eventType: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, serverId), eq(integrationAuditEvents.eventType, eventType)));
}

test("accept: the key rotates in place, the designee is the Attached by, the old key is refused at once, runner credentials get 5 minutes, one operation audits it", async ({ app, seed }) => {
  const { designee, attacher, server, box, bearer } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const self = await call(app, "GET", "/internal/computer/self", box.key);
  assert.equal(self.body.pendingHandover.handoverId, handover.id, "the key reads its pending handover");
  assert.equal(self.body.pendingHandover.computerId, box.computer.id);

  const { token, userCode, described } = await migrateToken(app, await bearer(designee.id), server.id, { handoverId: handover.id, computerId: box.computer.id });
  assert.deepEqual(described.grant.handover, { serverId: server.id, serverName: server.name, computerName: "studio-mac", registrantMoves: true }, "the approval page names it, and that the machine moves too");
  const before = Date.now();
  const res = await accept(app, box.key, token);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.computerId, box.computer.id);
  assert.equal(res.body.machineId, box.machine.id);
  assert.equal(res.body.runnerCredentialGraceSeconds, 300);
  assert.match(res.body.apiKey, /^sk_computer_/);

  // The old key is dead right after commit; the new one works.
  assert.equal((await call(app, "GET", "/internal/computer/self", box.key)).status, 401);
  const fresh = await call(app, "GET", "/internal/computer/self", res.body.apiKey);
  assert.equal(fresh.status, 200, fresh.text);
  assert.equal(fresh.body.computer.machineId, box.machine.id);
  assert.equal(fresh.body.pendingHandover, null);

  const grantId = await grantIdOf(userCode);
  const [row] = await getDb().select().from(computers).where(eq(computers.id, box.computer.id));
  assert.equal(row!.attachedByUserId, designee.id);
  assert.equal(row!.keyIssuedByGrantId, grantId);
  assert.equal(row!.keyIssuedBySessionFamilyId, null);
  assert.equal(row!.revokedAt, null);
  const [consumed] = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.id, handover.id));
  assert.ok(consumed!.consumedAt);
  const [grant] = await getDb().select({ status: deviceLoginGrants.status, consumedComputerId: deviceLoginGrants.consumedComputerId }).from(deviceLoginGrants).where(eq(deviceLoginGrants.id, grantId));
  assert.deepEqual(grant, { status: "consumed", consumedComputerId: box.computer.id });
  assert.equal(res.body.registrant.moved, true, "the attacher registered the machine: it moved with the handover");
  const [agent] = await getDb().select({ machineId: agents.machineId }).from(agents).where(eq(agents.id, box.agentId));
  assert.equal(agent!.machineId, box.machine.id, "the agents stay");

  const [credential] = await getDb().select({ expiresAt: agentCredentials.expiresAt, revokedAt: agentCredentials.revokedAt }).from(agentCredentials).where(eq(agentCredentials.id, box.credentialId));
  assert.equal(credential!.revokedAt, null, "not revoked: it lives 5 minutes");
  const left = credential!.expiresAt!.getTime() - before;
  assert.ok(left > 4 * 60_000 && left <= 5 * 60_000 + 5_000, `expires in 5 minutes, got ${left} ms`);

  const [changed] = await auditsOf(server.id, "computer.attacher_changed");
  const meta = changed!.metadata as Json;
  assert.equal(changed!.actorId, designee.id);
  assert.deepEqual(
    { handoverId: meta.handoverId, fromUserId: meta.fromUserId, toUserId: meta.toUserId, createdBy: meta.createdBy, grantId: meta.grantId, expiredCredentialCount: meta.expiredCredentialCount },
    { handoverId: handover.id, fromUserId: attacher.id, toUserId: designee.id, createdBy: attacher.id, grantId, expiredCredentialCount: 1 },
  );
  assert.equal(meta.oldKeyId, box.computer.apiKeyPrefix);
  assert.equal(meta.newKeyId, row!.apiKeyPrefix);
  assert.notEqual(meta.oldKeyId, meta.newKeyId);
  const [shortened] = await auditsOf(server.id, "agent_credential.expiry_shortened");
  assert.equal((shortened!.metadata as Json).credentialId, box.credentialId);
  assert.ok(meta.operationId);
  assert.equal((shortened!.metadata as Json).operationId, meta.operationId, "one operation id");
  for (const event of [changed!, shortened!]) {
    assert.ok(!JSON.stringify(event).includes(token), "the token is never recorded");
    assert.ok(!JSON.stringify(event).includes(res.body.apiKey), "nor the key");
  }

  // The previous Attached by is told, with the runtime sign-in warning naming the Computer.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const told = await getDb().select({ payload: notificationOutbox.payload }).from(notificationOutbox)
    .where(and(eq(notificationOutbox.receiverId, attacher.id), like(notificationOutbox.eventKey, `computer_handover:${handover.id}:accepted:%`)));
  assert.equal(told.length, 1);
  assert.match(String((told[0]!.payload as Json).body), /studio-mac is now attached by Dana Designee\. Your Claude and Codex sign-ins on studio-mac stay in use/);
});

test("every refusal is one body: no token, a plain grant, another Computer's key, expired, canceled, used, not the designee's approval, another handover's grant, below the floor", async ({ app, seed }) => {
  const { designee, other, attacher, server, box, bearer } = await seedServer(app, seed);
  const designeeBearer = await bearer(designee.id);
  const otherBox = await seedComputer(app, server.id, attacher.id, "build-box");
  const bound = async () => {
    const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
    const minted = await migrateToken(app, designeeBearer, server.id, { handoverId: handover.id, computerId: box.computer.id });
    return { handover, ...minted };
  };
  const refusals: Array<[string, { status: number; text: string }]> = [];

  refusals.push(["no token", await accept(app, box.key, undefined)]);
  refusals.push(["garbage", await accept(app, box.key, "dvmt_nope")]);
  const plain = await migrateToken(app, designeeBearer, server.id);
  await designate(server.id, box.machine.id, attacher.id, designee.id);
  refusals.push(["plain grant", await accept(app, box.key, plain.token)]);

  let current = await bound();
  const wrongKey = await accept(app, otherBox.key, current.token);
  assert.equal(wrongKey.status, 409, `another Computer's key must not take this one over: ${wrongKey.text}`);
  refusals.push(["another Computer's key", wrongKey]);

  await getDb().update(computerAttacherHandovers).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(computerAttacherHandovers.id, current.handover.id));
  refusals.push(["expired handover", await accept(app, box.key, current.token)]);

  current = await bound();
  assert.equal((await call(app, "DELETE", `/api/servers/${server.id}/machines/${box.machine.id}/handover`, await bearer(attacher.id))).status, 200);
  refusals.push(["canceled handover", await accept(app, box.key, current.token)]);

  current = await bound();
  const stale = current;
  current = await bound(); // a new designation replaces the one `stale` was bound to
  refusals.push(["another handover's grant", await accept(app, box.key, stale.token)]);

  await getDb().update(deviceLoginGrants).set({ approverUserId: other.id }).where(eq(deviceLoginGrants.id, await grantIdOf(current.userCode)));
  refusals.push(["not the designee's approval", await accept(app, box.key, current.token)]);

  current = await bound();
  await getDb().update(deviceLoginGrants).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(deviceLoginGrants.id, await grantIdOf(current.userCode)));
  refusals.push(["expired grant", await accept(app, box.key, current.token)]);

  current = await bound();
  await getDb().update(machines).set({ computerVersion: "1.25.13" }).where(eq(machines.id, box.machine.id));
  refusals.push(["below the floor", await accept(app, box.key, current.token)]);
  await getDb().update(machines).set({ computerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION }).where(eq(machines.id, box.machine.id));

  const ok = await accept(app, box.key, current.token);
  assert.equal(ok.status, 201, ok.text);
  refusals.push(["used grant", await accept(app, ok.body.apiKey, current.token)]);

  const [first] = refusals;
  assert.equal(first![1].status, 409);
  assert.match(first![1].text, /handover_not_accepted/);
  for (const [label, refusal] of refusals) {
    assert.equal(refusal.status, 409, label);
    assert.equal(refusal.text, first![1].text, `${label}: byte-identical`);
  }
  // Nothing changed hands but the one accept.
  const [row] = await getDb().select({ attachedByUserId: computers.attachedByUserId }).from(computers).where(eq(computers.id, otherBox.computer.id));
  assert.equal(row!.attachedByUserId, attacher.id);
});

test("a bound grant: only the designee approves it, only for a pending handover; adopt-legacy refuses it; adopt-legacy's own refusal is unchanged with or without a handover", async ({ app, seed }) => {
  const { designee, other, attacher, server, box, bearer } = await seedServer(app, seed);
  // authorize refuses a binding that names no pending handover of that Computer.
  const bogus = await call(app, "POST", "/api/auth/device/authorize", undefined, {
    clientName: "raft-computer", grant: { kind: "computer_migrate", handoverId: randomUUID(), computerId: box.computer.id },
  });
  assert.equal(bogus.status, 400);
  assert.equal(bogus.body.code, "grant_invalid");

  // adopt-legacy by the designee with a plain migrate token: refused as today, before any handover.
  const adopt = (token: string) => call(app, "POST", "/api/computer/adopt-legacy", token, { serverSlug: server.slug, daemonId: box.machine.id });
  const withoutRow = await adopt((await migrateToken(app, await bearer(designee.id), server.id)).token);
  assert.equal(withoutRow.status, 409, withoutRow.text);
  assert.equal(withoutRow.body.code, "legacy_machine_key_migrated");

  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const withRow = await adopt((await migrateToken(app, await bearer(designee.id), server.id)).token);
  assert.equal(withRow.status, withoutRow.status);
  assert.equal(withRow.text, withoutRow.text, "byte for byte: a pending handover opens nothing here");

  // Another person can't approve it.
  const started = await call(app, "POST", "/api/auth/device/authorize", undefined, {
    clientName: "raft-computer", grant: { kind: "computer_migrate", handoverId: handover.id, computerId: box.computer.id },
  });
  assert.equal(started.status, 201, started.text);
  const otherBearer = await bearer(other.id);
  const described = await call(app, "POST", "/api/auth/device/describe", otherBearer, { userCode: started.body.userCode });
  assert.equal(described.body.grant.handover, null, "not shown as theirs");
  const refused = await call(app, "POST", "/api/auth/device/approve", otherBearer, { userCode: started.body.userCode, approvalTicket: described.body.approvalTicket, serverId: server.id });
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.body.code, "grant_selection_not_allowed");

  // The designee's bound token is refused by adopt-legacy and the legacy roster.
  const bound = await migrateToken(app, await bearer(designee.id), server.id, { handoverId: handover.id, computerId: box.computer.id });
  const viaAdopt = await adopt(bound.token);
  assert.equal(viaAdopt.body.code, "migrate_token_invalid", viaAdopt.text);
  const viaRoster = await call(app, "GET", `/api/computer/legacy-machines?serverSlug=${server.slug}`, bound.token);
  assert.equal(viaRoster.body.code, "migrate_token_invalid", viaRoster.text);
  // ...and still works where it belongs.
  assert.equal((await accept(app, box.key, bound.token)).status, 201);
});

test("a grant is bound while EITHER id is set: with its handover id gone it stays refused by adopt-legacy and the roster, and accept refuses it too", async ({ app, seed }) => {
  const { designee, attacher, server, box, bearer } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const bound = await migrateToken(app, await bearer(designee.id), server.id, { handoverId: handover.id, computerId: box.computer.id });
  // As if its handover row went (no foreign key: the Computer id stays as the marker).
  await getDb().update(deviceLoginGrants).set({ handoverId: null }).where(eq(deviceLoginGrants.id, await grantIdOf(bound.userCode)));
  const viaAdopt = await call(app, "POST", "/api/computer/adopt-legacy", bound.token, { serverSlug: server.slug, daemonId: box.machine.id });
  assert.equal(viaAdopt.body.code, "migrate_token_invalid", viaAdopt.text);
  const viaRoster = await call(app, "GET", `/api/computer/legacy-machines?serverSlug=${server.slug}`, bound.token);
  assert.equal(viaRoster.body.code, "migrate_token_invalid", viaRoster.text);
  const viaAccept = await accept(app, box.key, bound.token);
  assert.equal(viaAccept.status, 409);
  assert.equal(viaAccept.body.code, "handover_not_accepted");
  const [row] = await getDb().select({ attachedByUserId: computers.attachedByUserId }).from(computers).where(eq(computers.id, box.computer.id));
  assert.equal(row!.attachedByUserId, attacher.id, "nothing changed hands");
});

test("a runner credential minted or renewed with the old key after the accept is refused", async ({ app, seed }) => {
  const { designee, attacher, server, box, bearer } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const { token } = await migrateToken(app, await bearer(designee.id), server.id, { handoverId: handover.id, computerId: box.computer.id });
  const accepted = await accept(app, box.key, token);
  assert.equal(accepted.status, 201, accepted.text);
  const mint = await call(app, "POST", `/internal/computer/runners/${box.agentId}/credentials`, box.key, { name: "runner:late" });
  assert.equal(mint.status, 401, mint.text);
  const withNewKey = await call(app, "POST", `/internal/computer/runners/${box.agentId}/credentials`, accepted.body.apiKey, { name: "runner:fresh" });
  assert.equal(withNewKey.status, 201, withNewKey.text);
});

test("two accepts at once: exactly one rotates the key", async ({ app, seed }) => {
  const { designee, attacher, server, box, bearer } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const designeeBearer = await bearer(designee.id);
  const binding = { handoverId: handover.id, computerId: box.computer.id };
  const [a, b] = [await migrateToken(app, designeeBearer, server.id, binding), await migrateToken(app, designeeBearer, server.id, binding)];
  const results = await Promise.all([accept(app, box.key, a.token), accept(app, box.key, b.token)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  assert.equal((await auditsOf(server.id, "computer.attacher_changed")).length, 1);
  const winner = results.find((result) => result.status === 201)!;
  assert.equal((await call(app, "GET", "/internal/computer/self", winner.body.apiKey)).status, 200);
});

test("a lost response: the old key is refused, and the designee's setup --machine resumes the same Computer with its agents", async ({ app, seed }) => {
  const { designee, attacher, server, box, bearer } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  const designeeBearer = await bearer(designee.id);
  const { token } = await migrateToken(app, designeeBearer, server.id, { handoverId: handover.id, computerId: box.computer.id });
  assert.equal((await accept(app, box.key, token)).status, 201); // committed; the response never reaches the machine
  assert.equal((await call(app, "GET", "/internal/computer/self", box.key)).status, 401, "the machine's old key is dead");
  assert.equal((await accept(app, box.key, token)).status, 401, "and a retry with it gets nowhere");

  // raft-computer setup /<server> --machine <id>, approved with the designee's own account (a plain migrate grant).
  const plain = await migrateToken(app, designeeBearer, server.id);
  const resumed = await call(app, "POST", "/api/computer/adopt-legacy", plain.token, { serverSlug: server.slug, daemonId: box.machine.id });
  assert.equal(resumed.status, 201, resumed.text);
  assert.equal(resumed.body.computerId, box.computer.id, "the same Computer");
  assert.equal(resumed.body.machineId, box.machine.id, "the same machine");
  assert.equal(resumed.body.resumed, true);
  const self = await call(app, "GET", "/internal/computer/self", resumed.body.apiKey);
  assert.equal(self.status, 200, self.text);
  assert.equal(self.body.computer.agentCount, 1, "with its agents");
  const [row] = await getDb().select({ attachedByUserId: computers.attachedByUserId }).from(computers).where(eq(computers.id, box.computer.id));
  assert.equal(row!.attachedByUserId, designee.id);
});

test("the designee leaving the server cancels their pending handover there (designee_left) and tells the Attached by", async ({ app, seed }) => {
  const { owner, designee, attacher, server, box } = await seedServer(app, seed);
  const handover = await designate(server.id, box.machine.id, attacher.id, designee.id);
  await removeMember(server.id, designee.id, { reason: "removed", actorUserId: owner.id });
  const [row] = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.id, handover.id));
  assert.equal(row!.cancelReason, "designee_left");
  assert.ok(row!.canceledAt);
  const [canceled] = (await auditsOf(server.id, "computer.handover_canceled")).filter((event) => (event.metadata as Json).by === "designee_left");
  assert.equal((canceled!.metadata as Json).handoverId, handover.id);
  const told = await getDb().select({ payload: notificationOutbox.payload }).from(notificationOutbox)
    .where(and(eq(notificationOutbox.receiverId, attacher.id), like(notificationOutbox.eventKey, `computer_handover:${handover.id}:designee_left:%`)));
  assert.equal(told.length, 1);
  assert.match(String((told[0]!.payload as Json).body), /left the server, so handing over studio-mac to them was canceled/);
});

// --- The machine row (B3, Tenny): the registrant moves with the handover when the previous Attached by registered it.

async function machineRow(machineId: string) {
  const [row] = await getDb().select({ userId: machines.userId, ownerUserId: machines.ownerUserId }).from(machines).where(eq(machines.id, machineId));
  return row!;
}

async function acceptFor(app: App, s: Awaited<ReturnType<typeof seedServer>>, box = s.box) {
  const handover = await designate(s.server.id, box.machine.id, s.attacher.id, s.designee.id);
  const { token } = await migrateToken(app, await s.bearer(s.designee.id), s.server.id, { handoverId: handover.id, computerId: box.computer.id });
  return { handover, token, res: await accept(app, box.key, token) };
}

test("accept closes the socket the old key opened on every replica, and keeps one the new key opened", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const drops: Array<[string, MachineConnectionDropReason, MachineConnectionDropOptions | undefined]> = [];
  setMachineConnectionDropHandler((machineId, reason, options) => { drops.push([machineId, reason, options]); });
  try {
    const { res } = await acceptFor(app, s);
    assert.equal(res.status, 201, res.text);
    assert.deepEqual(drops, [
      [s.box.machine.id, "credential_rotated", undefined],
      [s.box.machine.id, "computer_key_rotated", { keepComputerKeyFingerprint: computerApiKeyFingerprint(res.body.apiKey) }],
    ]);
  } finally {
    setMachineConnectionDropHandler(null);
  }
});

test("the registrant moves with the handover: machines.user_id (and the owner it also was) is the designee's, and the answer and the audit say what that means", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  await getDb().update(machines).set({ ownerUserId: s.attacher.id }).where(eq(machines.id, s.box.machine.id));
  const { handover, res } = await acceptFor(app, s);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.body.registrant, { moved: true, consequences: [...REGISTRANT_TRANSFER_CONSEQUENCES] });
  assert.deepEqual(res.body.registrant.consequences, [
    "You can now delete this Computer.",
    "You hold adoption rights on it: you can set it up again by its id.",
    "Its old machine key, if it had one, is retired and stays refused.",
    "This machine now appears in your legacy machines list.",
    "When someone can't view the context of an agent on it, you are now the person they are told to ask (display only).",
  ]);
  assert.deepEqual(await machineRow(s.box.machine.id), { userId: s.designee.id, ownerUserId: s.designee.id });
  const [changed] = await auditsOf(s.server.id, "computer.attacher_changed");
  const meta = changed!.metadata as Json;
  assert.deepEqual(
    { handoverId: meta.handoverId, fromUserId: meta.fromUserId, toUserId: meta.toUserId, registrantUserId: meta.registrantUserId, registrantMoved: meta.registrantMoved, ownerMoved: meta.ownerMoved, registrantConsequences: meta.registrantConsequences },
    { handoverId: handover.id, fromUserId: s.attacher.id, toUserId: s.designee.id, registrantUserId: s.attacher.id, registrantMoved: true, ownerMoved: true, registrantConsequences: [...REGISTRANT_TRANSFER_CONSEQUENCES] },
    "the audit row names both people and both changes",
  );
  // The owner moved through the owner service: audited as computer.owner_changed, under the accept's operation id.
  const [ownerChanged] = await auditsOf(s.server.id, "computer.owner_changed");
  assert.deepEqual(
    { previousOwnerUserId: (ownerChanged!.metadata as Json).previousOwnerUserId, ownerUserId: (ownerChanged!.metadata as Json).ownerUserId, reason: (ownerChanged!.metadata as Json).reason, operationId: (ownerChanged!.metadata as Json).operationId },
    { previousOwnerUserId: s.attacher.id, ownerUserId: s.designee.id, reason: "handover", operationId: meta.operationId },
  );
  assert.equal(ownerChanged!.source, "cli");
  // Its machine key was not retired yet: retired with the move (legacy_key_migrated_at), the hash left alone.
  assert.equal(meta.legacyKeyRetired, true);
  const [machine] = await getDb().select({ apiKeyHash: machines.apiKeyHash, legacyKeyMigratedAt: machines.legacyKeyMigratedAt }).from(machines).where(eq(machines.id, s.box.machine.id));
  assert.ok(machine!.legacyKeyMigratedAt, "retired");
  assert.ok(!machine!.apiKeyHash.startsWith("revoked:"), "not a revoked hash: that would mark the Computer itself revoked");
  assert.equal((await call(app, "GET", "/internal/computer/self", s.box.legacyKey)).status, 401);
});

test("a refused registrant transfer fails the whole accept: nothing moves, the key is not rotated, the handover is not consumed", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const handover = await designate(s.server.id, s.box.machine.id, s.attacher.id, s.designee.id);
  const { token, userCode } = await migrateToken(app, await s.bearer(s.designee.id), s.server.id, { handoverId: handover.id, computerId: s.box.computer.id });
  // The designee's account retired since approving: the transfer refuses (the attach-side checks alone would pass).
  await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, s.designee.id));
  const res = await accept(app, s.box.key, token);
  assert.equal(res.status, 409, res.text);
  assert.equal(res.body.code, "handover_not_accepted");
  assert.deepEqual(await machineRow(s.box.machine.id), { userId: s.attacher.id, ownerUserId: null });
  const [computer] = await getDb().select().from(computers).where(eq(computers.id, s.box.computer.id));
  assert.equal(computer!.attachedByUserId, s.attacher.id);
  assert.equal(computer!.apiKeyHash, s.box.computer.apiKeyHash, "the key was not rotated");
  assert.equal((await call(app, "GET", "/internal/computer/self", s.box.key)).status, 200, "the old key still works");
  const [row] = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.id, handover.id));
  assert.equal(row!.consumedAt, null);
  const [grant] = await getDb().select({ status: deviceLoginGrants.status }).from(deviceLoginGrants).where(eq(deviceLoginGrants.id, await grantIdOf(userCode)));
  assert.equal(grant!.status, "approved", "the grant is not consumed");
  assert.deepEqual(await auditsOf(s.server.id, "computer.attacher_changed"), []);
});

test("a machine registered by a third person keeps its registrant, and the answer names them", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const box = await seedComputer(app, s.server.id, s.attacher.id, "shared-box", s.other.id);
  const { res } = await acceptFor(app, s, box);
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.body.registrant, { moved: false, registeredBy: "Otto Admin" });
  assert.deepEqual(await machineRow(box.machine.id), { userId: s.other.id, ownerUserId: null });
  const [changed] = await auditsOf(s.server.id, "computer.attacher_changed");
  assert.equal((changed!.metadata as Json).registrantMoved, false);
  assert.equal((changed!.metadata as Json).registrantUserId, s.other.id);
});

test("another Computer on the same host, attached by someone else on another server, keeps its attacher, its key and its machine row", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const elsewhere = await seed.server({ owner: s.owner, members: [s.attacher, s.other] });
  const otherBox = await seedComputer(app, elsewhere.id, s.other.id, "studio-mac", s.attacher.id);
  const { res } = await acceptFor(app, s);
  assert.equal(res.status, 201, res.text);
  assert.equal((await call(app, "GET", "/internal/computer/self", otherBox.key)).status, 200, "its key still authenticates");
  const [row] = await getDb().select({ attachedByUserId: computers.attachedByUserId, revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, otherBox.computer.id));
  assert.deepEqual(row, { attachedByUserId: s.other.id, revokedAt: null });
  assert.equal((await machineRow(otherBox.machine.id)).userId, s.attacher.id, "its machine row is another server's: untouched");
});

test("after the accept, the previous Attached by's account deletion no longer revokes or deletes the handed-over Computer", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const { res } = await acceptFor(app, s);
  assert.equal(res.status, 201, res.text);
  const revoked = await getDb().transaction((tx) => revokeComputersOfDeletedAccount(tx, { userId: s.attacher.id, actorUserId: s.attacher.id, now: new Date() }));
  assert.deepEqual(revoked.reach.machineIds, [], "nothing of theirs on it any more");
  const [computer] = await getDb().select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, s.box.computer.id));
  assert.equal(computer!.revokedAt, null);
  assert.equal((await call(app, "GET", "/internal/computer/self", res.body.apiKey)).status, 200);
  // The cleanup deletes the machines registered by the deleted account: this one is no longer among them.
  const theirs = await getDb().select({ id: machines.id }).from(machines).where(eq(machines.userId, s.attacher.id));
  assert.ok(!theirs.some((row) => row.id === s.box.machine.id));
});

test("moving the registrant revives nothing: a revoked Computer row, a retired machine key and adoption stay as they were", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  // An older Computer of the same machine, revoked, with its own key; and the machine's legacy key, retired.
  const old = await generateComputerApiKeyMaterial();
  const [revokedRow] = await getDb().insert(computers).values({
    serverId: s.server.id, name: "studio-mac (old)", apiKeyHash: old.apiKeyHash, apiKeyHmac: old.apiKeyHmac, apiKeyPrefix: old.apiKeyPrefix,
    attachedByUserId: s.attacher.id, machineId: s.box.machine.id, revokedAt: new Date(Date.now() - 60_000), revokedReason: "test",
  }).returning();
  await getDb().update(machines).set({ legacyKeyMigratedAt: new Date(Date.now() - 60_000) }).where(eq(machines.id, s.box.machine.id));
  const { res } = await acceptFor(app, s);
  assert.equal(res.status, 201, res.text);
  assert.equal((await machineRow(s.box.machine.id)).userId, s.designee.id);

  // Auth: neither the revoked Computer's key nor the retired machine key works.
  assert.equal((await call(app, "GET", "/internal/computer/self", old.apiKey)).status, 401);
  const legacy = await call(app, "GET", "/internal/computer/self", s.box.legacyKey);
  assert.equal(legacy.status, 401, legacy.text);
  // Adoption by id (what setup --machine runs), now by the registrant: it resumes the live Computer, never the revoked one.
  const plain = await migrateToken(app, await s.bearer(s.designee.id), s.server.id);
  const adopted = await call(app, "POST", "/api/computer/adopt-legacy", plain.token, { serverSlug: s.server.slug, daemonId: s.box.machine.id });
  assert.equal(adopted.status, 201, adopted.text);
  assert.equal(adopted.body.computerId, s.box.computer.id);
  const [still] = await getDb().select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, revokedRow!.id));
  assert.ok(still!.revokedAt, "the revoked Computer stays revoked");
  assert.equal((await call(app, "GET", "/internal/computer/self", old.apiKey)).status, 401);
  assert.equal((await call(app, "GET", "/internal/computer/self", s.box.legacyKey)).status, 401);
});

test("revoked stays revoked: an unmigrated machine key refused because its registrant became a Guest is still refused after the accept", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const channel = await seed.channel({ server: s.server, members: [s.attacher] });
  await getDb().update(serverMembers).set({ role: "guest", guestChannelId: channel.id })
    .where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, s.attacher.id)));
  const before = await call(app, "GET", "/internal/computer/self", s.box.legacyKey);
  assert.equal(before.status, 401, `a Guest registrant's machine key is refused: ${before.text}`);
  // The owner designates (the Guest can't); the admin designee accepts with the Computer's key.
  const handover = await designate(s.server.id, s.box.machine.id, s.owner.id, s.designee.id);
  const { token } = await migrateToken(app, await s.bearer(s.designee.id), s.server.id, { handoverId: handover.id, computerId: s.box.computer.id });
  const res = await accept(app, s.box.key, token);
  assert.equal(res.status, 201, res.text);
  assert.equal((await machineRow(s.box.machine.id)).userId, s.designee.id, "the registrant is an admin now");
  const after = await call(app, "GET", "/internal/computer/self", s.box.legacyKey);
  assert.equal(after.status, 401, `still refused, not revived by the new registrant: ${after.text}`);
  const [changed] = await auditsOf(s.server.id, "computer.attacher_changed");
  assert.equal((changed!.metadata as Json).legacyKeyRetired, true);
});

test("the designee's account is checked whether or not the machine moves: retired or with a deletion pending, the accept is refused and nothing changes", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const thirdParty = await seedComputer(app, s.server.id, s.attacher.id, "shared-box", s.other.id);
  const cases: Array<[string, typeof s.box, () => Promise<void>]> = [
    ["retired, registrant moves", s.box, async () => { await getDb().update(users).set({ retiredAt: new Date() }).where(eq(users.id, s.designee.id)); }],
    ["deletion pending, third-person registrant", thirdParty, async () => {
      await getDb().insert(accountDeletionRequests).values({ userId: s.designee.id, source: "self", actorUserId: s.designee.id, requestedAt: new Date(), scheduledFor: new Date(Date.now() + 86_400_000), state: "pending" });
    }],
  ];
  for (const [label, box, spoil] of cases) {
    // Reset the designee's account, then designate and approve while it is fine.
    await getDb().update(users).set({ retiredAt: null }).where(eq(users.id, s.designee.id));
    await getDb().delete(accountDeletionRequests).where(eq(accountDeletionRequests.userId, s.designee.id));
    const handover = await designate(s.server.id, box.machine.id, s.attacher.id, s.designee.id);
    const { token } = await migrateToken(app, await s.bearer(s.designee.id), s.server.id, { handoverId: handover.id, computerId: box.computer.id });
    const before = await machineRow(box.machine.id);
    await spoil();
    const res = await accept(app, box.key, token);
    assert.equal(res.status, 409, `${label}: ${res.text}`);
    assert.equal(res.body.code, "handover_not_accepted", label);
    assert.deepEqual(await machineRow(box.machine.id), before, `${label}: the machine row is unchanged`);
    const [computer] = await getDb().select({ attachedByUserId: computers.attachedByUserId }).from(computers).where(eq(computers.id, box.computer.id));
    assert.equal(computer!.attachedByUserId, s.attacher.id, label);
    const [row] = await getDb().select({ consumedAt: computerAttacherHandovers.consumedAt }).from(computerAttacherHandovers).where(eq(computerAttacherHandovers.id, handover.id));
    assert.equal(row!.consumedAt, null, label);
  }
  assert.deepEqual(await auditsOf(s.server.id, "computer.attacher_changed"), []);
});

test("after an accept that moved the registrant the Computer is not revoked: agents are created and started on it, and it is in the designee's attached Computers", async ({ app, seed }) => {
  const s = await seedServer(app, seed);
  const { res } = await acceptFor(app, s);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.registrant.moved, true);
  // Creating an agent on it goes through lockMachineTakingAgents, which refuses a revoked Computer.
  const agent = await createAgent(s.server.id, "after-handover", { runtime: "claude", model: "sonnet", machineId: s.box.machine.id, creatorType: "user", creatorId: s.designee.id });
  const started = await call(app, "POST", `/api/agents/${agent.id}/start`, await s.bearer(s.designee.id), {});
  assert.notEqual(started.body.code, "computer_access_revoked", started.text);
  assert.ok(!(await findAccessRevokedMachineIds(getDb(), [s.box.machine.id])).has(s.box.machine.id), "not access-revoked on any replica");
  const attached = await findAttachedComputers(getDb(), s.designee.id);
  assert.ok(attached.some((computer) => computer.id === s.box.machine.id), "in the designee's account-deletion preview");
});
