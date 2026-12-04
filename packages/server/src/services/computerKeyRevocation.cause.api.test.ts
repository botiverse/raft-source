// #603: every revoke records why on the Computer row, in the same write as
// revoked_at (revoked_via, revoked_by_user_id, revoked_subject_user_id,
// revoked_operation_id), through its real caller, and GET
// /api/servers/:id/machines says it as `revocation`: only the names the copy
// uses, only those this viewer may see. Rows revoked before #603 stay without
// a cause until the backfill script (its own test) maps them.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import type { ComputerRevocation } from "@botiverse/raft-shared";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { computers, integrationAuditEvents, serverMembers, sessionFamilies } from "../db/schema";
import { revokeComputersOfDeletedAccount } from "./accountDeletion/requests";
import { revokeKeysOfRevokedDeviceSessions } from "./deviceSessionKeys";
import { resetServerSetup } from "./serverSetupStateService";
import { revokeWhatRevokedWebSessionsIssued } from "./webSessionIssuedKeys";
import { generateComputerApiKeyMaterial } from "./computerCredentialService";
import { revokeComputerKeyInTransaction, type ComputerKeyRevoker } from "./computerKeyRevocation";
import { registerMachine } from "./machineService";
import { removeMember } from "./serverService";
import { signInForTest } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";

const test = createApiTest();

async function call(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const serverId = /^\/api\/servers\/([^/]+)\//.exec(path)?.[1];
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function attachComputer(serverId: string, userId: string, name: string) {
  const { machine } = await registerMachine(serverId, userId, name);
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, apiKeyHash: material.apiKeyHash, apiKeyPrefix: material.apiKeyPrefix, apiKeyHmac: material.apiKeyHmac,
    attachedByUserId: userId, machineId: machine.id,
  }).returning();
  return { computerId: computer!.id, machineId: machine.id };
}

async function cause(computerId: string) {
  const [row] = await getDb().select({
    revokedAt: computers.revokedAt,
    via: computers.revokedVia,
    by: computers.revokedByUserId,
    subject: computers.revokedSubjectUserId,
    operationId: computers.revokedOperationId,
  }).from(computers).where(eq(computers.id, computerId));
  return row!;
}

async function auditOperationId(serverId: string, eventType: string, targetId?: string): Promise<unknown> {
  const rows = await getDb().select({ targetId: integrationAuditEvents.targetId, metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, serverId), eq(integrationAuditEvents.eventType, eventType)));
  return rows.find((row) => !targetId || row.targetId === targetId)?.metadata.operationId;
}

async function setup(seed: ReturnType<typeof createSeed>) {
  const owner = await seed.human({ name: "Olivia Owner" });
  const person = await seed.human({ name: "Jonathan Attacher" });
  const colleague = await seed.human({ name: "Casey Member" });
  const admin = await seed.human({ name: "Ada Admin" });
  const server = await seed.server({ owner, members: [person, colleague] });
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: admin.id, role: "admin" });
  return { owner, person, colleague, admin, server };
}

async function listRevocation(baseUrl: string, viewerId: string, serverId: string, machineId: string): Promise<ComputerRevocation | null | undefined> {
  const { token } = await signInForTest(viewerId);
  const res = await call(baseUrl, token, "GET", `/api/servers/${serverId}/machines`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const machines = (Array.isArray(res.body) ? res.body : res.body.machines) as Array<{ id: string; revocation?: ComputerRevocation | null }>;
  return machines.find((machine) => machine.id === machineId)?.revocation;
}

test("the attacher leaving: member_left, by and about them, under the membership's operation id", async ({ seed }) => {
  const { person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  await removeMember(server.id, person.id, { reason: "left", actorUserId: person.id, actorRole: "member" });
  const row = await cause(laptop.computerId);
  assert.ok(row.revokedAt, "revoked");
  assert.deepEqual(
    { via: row.via, by: row.by, subject: row.subject, operationId: row.operationId },
    { via: "member_left", by: person.id, subject: person.id, operationId: await auditOperationId(server.id, "membership.removed") },
  );
  assert.equal(row.operationId, await auditOperationId(server.id, "computer.key_revoked", laptop.computerId), "the key_revoked audit row's operation");
});

test("an admin removing the attacher and naming their Computers: member_removed, by the admin, about the attacher", async ({ app, seed }) => {
  const { person, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(admin.id);
  const removed = await call(app.baseUrl, token, "DELETE", `/api/servers/${server.id}/members/${person.id}`, { revokeComputers: true, computerIds: [laptop.computerId] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const row = await cause(laptop.computerId);
  assert.deepEqual({ via: row.via, by: row.by, subject: row.subject }, { via: "member_removed", by: admin.id, subject: person.id });
  assert.equal(row.operationId, await auditOperationId(server.id, "membership.removed"));
});

test("the system ending the membership (no actor): member_removed, by no one, about the attacher", async ({ seed }) => {
  const { person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  await removeMember(server.id, person.id, { reason: "removed", actorUserId: null });
  const row = await cause(laptop.computerId);
  assert.deepEqual({ via: row.via, by: row.by, subject: row.subject }, { via: "member_removed", by: null, subject: person.id });
});

test("Revoke Computer key on the web: key_revoked_manually, by whoever did it, about no one", async ({ app, seed }) => {
  const { owner, person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(owner.id);
  const revoked = await call(app.baseUrl, token, "POST", `/api/servers/${server.id}/machines/${laptop.machineId}/revoke-computer-key`, {});
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const row = await cause(laptop.computerId);
  assert.deepEqual({ via: row.via, by: row.by, subject: row.subject }, { via: "key_revoked_manually", by: owner.id, subject: null });
  assert.equal(row.operationId, await auditOperationId(server.id, "computer.key_revoked", laptop.computerId));
});

test("every other way in records its own via; a departure names the attacher, a sign-in's revoke whose sign-in it was", async ({ seed }) => {
  const { owner, person, server } = await setup(seed);
  const cases: Array<{ by: ComputerKeyRevoker; via: string; actor: string | null; subject: string | null }> = [
    { by: { via: "revoke_link" }, via: "revoke_link", actor: null, subject: null },
    { by: { via: "detach" }, via: "computer_detached", actor: null, subject: null },
    { by: { via: "web_session_revoked", trigger: "password_change", sessionUserId: owner.id }, via: "session_revoked", actor: null, subject: owner.id },
    { by: { via: "approver_session_revoked", grantId: "00000000-0000-4000-8000-000000000001", trigger: "password_reset", sessionUserId: owner.id }, via: "approver_session_revoked", actor: null, subject: owner.id },
    { by: { via: "approver_session_revoked", grantId: "00000000-0000-4000-8000-000000000002", trigger: "account_deletion_requested", sessionUserId: owner.id }, via: "account_deleted", actor: null, subject: owner.id },
    { by: { via: "member_removed", actorUserId: person.id, actorRole: null, departureReason: "account_deleted" }, via: "account_deleted", actor: person.id, subject: person.id },
    { by: { via: "member_removed_by_admin", actorUserId: owner.id, actorRole: "owner" }, via: "member_removed", actor: owner.id, subject: person.id },
  ];
  for (const [index, expected] of cases.entries()) {
    const computer = await attachComputer(server.id, person.id, `box-${index}`);
    await getDb().transaction((tx) => revokeComputerKeyInTransaction(tx, { computerId: computer.computerId, by: expected.by, operationId: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}` }));
    const row = await cause(computer.computerId);
    assert.deepEqual(
      { via: row.via, by: row.by, subject: row.subject, operationId: row.operationId },
      { via: expected.via, by: expected.actor, subject: expected.subject, operationId: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}` },
      expected.by.via,
    );
  }
});

test("a repair of an already revoked Computer keeps the first revoke's cause", async ({ seed }) => {
  const { owner, person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  await removeMember(server.id, person.id, { reason: "left", actorUserId: person.id, actorRole: "member" });
  await getDb().transaction((tx) => revokeComputerKeyInTransaction(tx, { computerId: laptop.computerId, by: { via: "web", userId: owner.id, actorRole: "owner" } }));
  const row = await cause(laptop.computerId);
  assert.deepEqual({ via: row.via, by: row.by }, { via: "member_left", by: person.id });
});

test("GET machines: the revoked machine says when and why; an owner or admin sees who left, a member only people still here", async ({ app, seed }) => {
  const { owner, person, colleague, admin, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const live = await attachComputer(server.id, colleague.id, "desk");
  await removeMember(server.id, person.id, { reason: "left", actorUserId: person.id, actorRole: "member" });
  const at = (await cause(laptop.computerId)).revokedAt!.toISOString();

  for (const viewer of [owner, admin]) {
    assert.deepEqual(await listRevocation(app.baseUrl, viewer.id, server.id, laptop.machineId), {
      at, via: "member_left", byUserName: null, subjectUserName: "Jonathan Attacher", departureReason: "left",
    }, "the leaver is named once, as whose departure it was");
  }
  // A plain member (viewMachines, not viewServerSettings): the person left, so no name.
  assert.deepEqual(await listRevocation(app.baseUrl, colleague.id, server.id, laptop.machineId), {
    at, via: "member_left", byUserName: null, subjectUserName: null, departureReason: "left",
  });
  assert.equal(await listRevocation(app.baseUrl, owner.id, server.id, live.machineId), null, "a live Computer has none");
});

test("GET machines: who removed whom is named only with whom; a member, who may not see the removed person, sees neither", async ({ app, seed }) => {
  const { admin, person, colleague, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const { token } = await signInForTest(admin.id);
  assert.equal((await call(app.baseUrl, token, "DELETE", `/api/servers/${server.id}/members/${person.id}`, { revokeComputers: true, computerIds: [laptop.computerId] })).status, 200);
  const seen = await listRevocation(app.baseUrl, colleague.id, server.id, laptop.machineId);
  // "The person who attached it was removed from the server": the remover's name has no place in it.
  assert.deepEqual({ via: seen?.via, by: seen?.byUserName, subject: seen?.subjectUserName }, { via: "member_removed", by: null, subject: null });
  const adminSees = await listRevocation(app.baseUrl, admin.id, server.id, laptop.machineId);
  assert.deepEqual({ by: adminSees?.byUserName, subject: adminSees?.subjectUserName }, { by: "Ada Admin", subject: "Jonathan Attacher" });
});

test("a device-login session revoke: session_revoked, about the person whose sign-in it was", async ({ seed }) => {
  const { owner, person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  // The device login that holds the key is the owner's (it adopted the machine), not the attacher of record's.
  const [family] = await getDb().insert(sessionFamilies).values({ userId: owner.id, scope: "device", revokedAt: new Date(), revokedReason: "device_login_revoked" }).returning();
  await getDb().update(computers).set({ keyIssuedBySessionFamilyId: family!.id }).where(eq(computers.id, laptop.computerId));
  assert.equal(await revokeKeysOfRevokedDeviceSessions({ familyId: family!.id }), 1);
  const row = await cause(laptop.computerId);
  assert.ok(row.revokedAt, "revoked");
  assert.deepEqual({ via: row.via, by: row.by, subject: row.subject }, { via: "session_revoked", by: null, subject: owner.id });
  assert.equal(row.operationId, await auditOperationId(server.id, "computer.key_revoked", laptop.computerId));
});

test("a web-session revoke after an adoption: session_revoked, about the adopter whose session held the key", async ({ seed }) => {
  const { colleague, person, server } = await setup(seed);
  const laptop = await attachComputer(server.id, person.id, "laptop");
  const [family] = await getDb().insert(sessionFamilies).values({ userId: colleague.id, revokedAt: new Date(), revokedReason: "password_changed" }).returning();
  await getDb().update(computers).set({ keyIssuedByWebSessionFamilyId: family!.id }).where(eq(computers.id, laptop.computerId));
  await revokeWhatRevokedWebSessionsIssued({ familyId: family!.id }, "password_change");
  const row = await cause(laptop.computerId);
  assert.ok(row.revokedAt, "revoked");
  assert.deepEqual({ via: row.via, subject: row.subject }, { via: "session_revoked", subject: colleague.id }, "the adopter, not the attacher of record");
});

test("a setup reset: setup_reset, by the owner, about no one", async ({ seed }) => {
  const owner = await seed.human({ name: "Olivia Owner" });
  const server = await seed.server({ owner });
  const laptop = await attachComputer(server.id, owner.id, "laptop");
  await getDb().update(serverMembers).set({ setupStatus: "in_progress" }).where(eq(serverMembers.serverId, server.id));
  assert.equal((await resetServerSetup({ serverId: server.id, actor: { type: "user", id: owner.id } })).revokedComputers, 1);
  const row = await cause(laptop.computerId);
  assert.deepEqual({ via: row.via, by: row.by, subject: row.subject }, { via: "setup_reset", by: owner.id, subject: null });
  assert.equal(row.operationId, await auditOperationId(server.id, "computer.key_revoked", laptop.computerId));
});

test("the registrant of a machine deleting their account: account_deleted, about them, not whoever attached it", async ({ app, seed }) => {
  const { owner, person, colleague, server } = await setup(seed);
  // On the colleague's machine, attached by the person.
  const { machine } = await registerMachine(server.id, colleague.id, "colleague-box");
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId: server.id, name: "colleague-box", apiKeyHash: material.apiKeyHash, apiKeyPrefix: material.apiKeyPrefix, apiKeyHmac: material.apiKeyHmac,
    attachedByUserId: person.id, machineId: machine.id,
  }).returning();
  await getDb().transaction((tx) => revokeComputersOfDeletedAccount(tx, { userId: colleague.id, actorUserId: colleague.id, now: new Date() }));
  const row = await cause(computer!.id);
  assert.ok(row.revokedAt, "revoked");
  assert.deepEqual({ via: row.via, subject: row.subject }, { via: "account_deleted", subject: colleague.id });
  // The page names them ("Casey Member deleted their account, ..."), to an owner.
  assert.equal((await listRevocation(app.baseUrl, owner.id, server.id, machine.id))?.subjectUserName, "Casey Member");
});

test("GET machines: only the names the copy uses; an owner or admin never sees someone who was never a member", async ({ app, seed }) => {
  const { owner, person, colleague, server } = await setup(seed);
  const outsider = await seed.human({ name: "Oscar Operator" });
  const manual = await attachComputer(server.id, person.id, "manual");
  const signedOut = await attachComputer(server.id, person.id, "signed-out");
  const byMember = await attachComputer(server.id, person.id, "by-member");
  const now = new Date();
  // Revoked by someone from elsewhere (an operator), and a sign-in revoke naming a person the copy does not name.
  await getDb().update(computers).set({ revokedAt: now, revokedVia: "key_revoked_manually", revokedByUserId: outsider.id }).where(eq(computers.id, manual.computerId));
  await getDb().update(computers).set({ revokedAt: now, revokedVia: "session_revoked", revokedSubjectUserId: person.id }).where(eq(computers.id, signedOut.computerId));
  await getDb().update(computers).set({ revokedAt: now, revokedVia: "key_revoked_manually", revokedByUserId: colleague.id }).where(eq(computers.id, byMember.computerId));

  const outsiderSeen = await listRevocation(app.baseUrl, owner.id, server.id, manual.machineId);
  assert.deepEqual({ via: outsiderSeen?.via, by: outsiderSeen?.byUserName }, { via: "key_revoked_manually", by: null }, "never a non-member's name");
  const signedOutSeen = await listRevocation(app.baseUrl, owner.id, server.id, signedOut.machineId);
  assert.deepEqual({ by: signedOutSeen?.byUserName, subject: signedOutSeen?.subjectUserName }, { by: null, subject: null }, "the copy names no one");
  const memberSeen = await listRevocation(app.baseUrl, colleague.id, server.id, byMember.machineId);
  assert.equal(memberSeen?.byUserName, "Casey Member", "who revoked it, still a member, to a member");
});
