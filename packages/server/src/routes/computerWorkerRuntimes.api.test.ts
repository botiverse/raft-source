import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { computers, integrationAuditEvents, machines, serverMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { adoptLegacyMachine } from "../services/computerAdoptionService";
import { clearComputerOwnershipOf, setComputerOwner } from "../services/computerOwnerService";
import { transferMachineRegistrantForHandover } from "../services/computerRegistrantTransfer";
import { getWorkerRuntimesTurnedOn, setWorkerRuntimesTurnedOn, WORKER_RUNTIMES_CACHE_KEY } from "../services/computerSettingsService";
import { onCachedFlagForgotten } from "../services/featureFlagReadCache";
import { registerMachine } from "../services/machineService";
import { addMember, removeMember } from "../services/serverService";
import { signInForTest } from "../test/integration/credentials";
import type { createSeed } from "../test/integration/seed";

// Worker v1 step 2 (1b): PUT /api/servers/:id/machines/:machineId/worker-runtimes. On an owned Computer
// its Owner and the server's owners/admins; on a Public one any non-Guest member; never an agent
// credential. Can't see it: 404 like a missing Computer; sees it but may not: 403 naming who can. The
// list goes on every owner or connector change, audited; each change is announced after its commit.

const test = createApiTest();

type Json = Record<string, any>;
type Seed = ReturnType<typeof createSeed>;

async function call(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const serverId = /^\/api\/servers\/([^/]+)\//.exec(path)?.[1];
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Json };
}

const path = (serverId: string, machineId: string) => `/api/servers/${serverId}/machines/${machineId}/worker-runtimes`;

async function seedComputer(serverId: string, connectorId: string, name = `box-${randomUUID().slice(0, 6)}`) {
  const [machine] = await getDb().insert(machines).values({ serverId, userId: connectorId, name, apiKeyHash: `hash-${randomUUID()}`, runtimes: ["claude", "codex"] }).returning();
  await getDb().insert(computers).values({
    serverId, name, machineId: machine!.id, apiKeyHash: "h", apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`, attachedByUserId: connectorId,
  });
  return machine!;
}

async function setRole(serverId: string, userId: string, role: "admin" | "guest", guestChannelId?: string) {
  await getDb().update(serverMembers).set({ role, ...(guestChannelId ? { guestChannelId } : {}) })
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
}

async function stored(machineId: string) {
  return (await getDb().select({ settings: machines.computerSettings }).from(machines).where(eq(machines.id, machineId)))[0]!.settings;
}

async function audits(serverId: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, serverId), eq(integrationAuditEvents.eventType, "computer.worker_runtimes_changed")))
    .orderBy(integrationAuditEvents.createdAt);
}

/** A server: its owner, an admin, the connector, two members, and the connector's Computer. */
async function seedServer(seed: Seed) {
  const owner = await seed.human({ name: "Server Owner" });
  const admin = await seed.human({ name: "Admin" });
  const connector = await seed.human({ name: "Connector" });
  const member = await seed.human({ name: "Member" });
  const other = await seed.human({ name: "Other" });
  const server = await seed.server({ owner, members: [admin, connector, member, other] });
  await setRole(server.id, admin.id, "admin");
  const box = await seedComputer(server.id, connector.id, "connector-box");
  const token = async (userId: string) => (await signInForTest(userId)).token;
  return { owner, admin, connector, member, other, server, box, token };
}

test("a Public Computer: any member turns runtimes on (merge by key, audited, announced after commit, listed with canChange); a Guest, an outsider and an agent credential are refused", async ({ app, seed }) => {
  const { owner, member, server, box, token } = await seedServer(seed);
  await getDb().update(machines).set({ computerSettings: { futureKey: 1 } }).where(eq(machines.id, box.id));
  let announced = 0;
  const stop = onCachedFlagForgotten(WORKER_RUNTIMES_CACHE_KEY, () => { announced++; });
  try {
    const memberToken = await token(member.id);
    const listed = (await call(app.baseUrl, memberToken, "GET", `/api/servers/${server.id}/machines`)).body.machines.find((m: Json) => m.id === box.id);
    assert.deepEqual([listed.workerRuntimesTurnedOn, listed.canChangeWorkerRuntimes, listed.workerRuntimesChangeBy], [[], true, "any_member"]);

    const set = await call(app.baseUrl, memberToken, "PUT", path(server.id, box.id), { runtimes: ["pi", "codex", "codex"] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.machine.workerRuntimesTurnedOn, ["codex", "pi"]);
    assert.deepEqual(await stored(box.id), { futureKey: 1, workerRuntimes: ["codex", "pi"] }, "only its own key is written");
    assert.equal(announced, 1);
    assert.deepEqual(await getWorkerRuntimesTurnedOn(server.id, box.id), ["codex", "pi"]);
    const [audit] = await audits(server.id);
    assert.equal(audit!.actorId, member.id);
    assert.equal(audit!.targetId, box.id);
    assert.deepEqual(audit!.metadata, { machineId: box.id, machineName: "connector-box", previous: [], runtimes: ["codex", "pi"], turnedOn: ["codex", "pi"], turnedOff: [], reason: "set", actorRole: "member" });
    // The same list again: nothing written, audited or announced.
    assert.equal((await call(app.baseUrl, memberToken, "PUT", path(server.id, box.id), { runtimes: ["codex", "pi"] })).status, 200);
    assert.equal((await audits(server.id)).length, 1);
    assert.equal(announced, 1);
    // Not runtime ids: 400, nothing changes.
    for (const runtimes of [undefined, "codex", ["nope"], [1], Array.from({ length: 65 }, () => "codex")]) {
      const bad = await call(app.baseUrl, memberToken, "PUT", path(server.id, box.id), { runtimes });
      assert.equal(bad.status, 400, JSON.stringify(runtimes));
      assert.equal(bad.body.code, "worker_runtimes_invalid");
    }

    // A Guest cannot see Computers: the answer for a missing one.
    const guest = await seed.human({ name: "Guest" });
    const channel = await seed.channel({ server, members: [member] });
    await addMember(server.id, guest.id);
    await setRole(server.id, guest.id, "guest", channel.id);
    const asGuest = await call(app.baseUrl, await token(guest.id), "PUT", path(server.id, box.id), { runtimes: [] });
    // A member of another server, and a Computer that does not exist: the same.
    const outsider = await seed.human({ name: "Outsider" });
    await seed.server({ owner: outsider });
    const asOutsider = await call(app.baseUrl, await token(outsider.id), "PUT", path(server.id, box.id), { runtimes: [] });
    const missing = await call(app.baseUrl, memberToken, "PUT", path(server.id, randomUUID()), { runtimes: [] });
    // An outsider is stopped by the server's own membership gate (about the server, not the Computer);
    // the service answers it as a missing Computer too.
    assert.deepEqual([asOutsider.status, asOutsider.body.code], [403, "not_server_member"]);
    assert.deepEqual(await setWorkerRuntimesTurnedOn({ serverId: server.id, machineId: box.id, actorType: "user", actorUserId: outsider.id, runtimes: [] }), { ok: false, status: 404, code: "machine_not_found" });
    assert.equal(asGuest.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(asGuest.body.code, "machine_not_found");
    assert.equal(missing.body.code, "machine_not_found");
    // An agent credential never reaches it.
    const agent = await createAgent(server.id, "helper", { runtime: "external", creatorType: "user", creatorId: owner.id });
    const credential = await mintAgentCredential({ agentId: agent.id, scopes: ["read", "send"], name: "k", issuedVia: "human", createdByUserId: owner.id });
    const asAgent = await call(app.baseUrl, credential.apiKey, "PUT", path(server.id, box.id), { runtimes: [] });
    assert.ok(asAgent.status === 401 || asAgent.status === 403, `agent: ${asAgent.status}`);
    assert.deepEqual(await getWorkerRuntimesTurnedOn(server.id, box.id), ["codex", "pi"], "nothing changed");
    // The service refuses an agent too, whatever reaches it.
    assert.deepEqual(await setWorkerRuntimesTurnedOn({ serverId: server.id, machineId: box.id, actorType: "agent", actorUserId: agent.id, runtimes: [] }), { ok: false, status: 403, code: "worker_runtimes_forbidden", ownerName: null });
  } finally {
    stop();
  }
});

test("an owned Computer: its Owner and the server's owners and admins change it; another member and the connector who is not the Owner get 403 naming who can", async ({ app, seed }) => {
  const { owner, admin, connector, member, other, server, box, token } = await seedServer(seed);
  await getDb().update(machines).set({ ownerUserId: member.id }).where(eq(machines.id, box.id));
  const forbidden = `Only @${member.name}, this Computer's owner, or an owner or admin of this server can change which runtimes Workers may use on it.`;
  for (const [label, userId] of [["other member", other.id], ["connector", connector.id]] as const) {
    const res = await call(app.baseUrl, await token(userId), "PUT", path(server.id, box.id), { runtimes: ["codex"] });
    assert.deepEqual([res.status, res.body.code, res.body.error], [403, "worker_runtimes_forbidden", forbidden], label);
    const listed = (await call(app.baseUrl, await token(userId), "GET", `/api/servers/${server.id}/machines`)).body.machines.find((m: Json) => m.id === box.id);
    assert.deepEqual([listed.canChangeWorkerRuntimes, listed.workerRuntimesChangeBy], [false, "owner_or_admin"], label);
  }
  for (const [label, userId, runtimes] of [["owner", member.id, ["codex"]], ["admin", admin.id, ["codex", "pi"]], ["server owner", owner.id, []]] as const) {
    const res = await call(app.baseUrl, await token(userId), "PUT", path(server.id, box.id), { runtimes });
    assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.machine.canChangeWorkerRuntimes, true, label);
  }
  assert.deepEqual((await audits(server.id)).map((row) => (row.metadata as Json).reason), ["set", "set", "set"]);
  // An Owner who left the server: Public on read, so any member may again.
  await removeMember(server.id, member.id, { reason: "removed", actorUserId: admin.id, actorRole: "admin" });
  assert.equal((await call(app.baseUrl, await token(other.id), "PUT", path(server.id, box.id), { runtimes: ["codex"] })).status, 200);
});

test("the list goes, audited, on every owner change: set, transfer, made Public, handover, the Owner leaving or deleting their account", async ({ seed }) => {
  const { admin, member, other, server, box } = await seedServer(seed);
  const turnOn = async () => {
    await getDb().update(machines).set({ computerSettings: { workerRuntimes: ["codex"] } }).where(eq(machines.id, box.id));
  };
  const cleared = async (label: string) => {
    assert.deepEqual(await stored(box.id), {}, label);
    const last = (await audits(server.id)).at(-1)!;
    assert.deepEqual([(last.metadata as Json).reason, (last.metadata as Json).turnedOff], ["owner_changed", ["codex"]], label);
  };
  await turnOn();
  assert.ok((await setComputerOwner({ serverId: server.id, machineId: box.id, actorUserId: admin.id, ownerUserId: member.id })).ok);
  await cleared("assigned");
  await turnOn();
  assert.ok((await setComputerOwner({ serverId: server.id, machineId: box.id, actorUserId: member.id, ownerUserId: other.id })).ok);
  await cleared("transferred");
  await turnOn();
  assert.ok((await setComputerOwner({ serverId: server.id, machineId: box.id, actorUserId: other.id, ownerUserId: null })).ok);
  await cleared("made Public");
  await getDb().update(machines).set({ ownerUserId: other.id }).where(eq(machines.id, box.id));
  await turnOn();
  await getDb().transaction((tx) => clearComputerOwnershipOf(tx, { userId: other.id, serverId: server.id, reason: "owner_left_server", actorUserId: null }));
  await cleared("owner left");
  await getDb().update(machines).set({ ownerUserId: other.id }).where(eq(machines.id, box.id));
  await turnOn();
  await getDb().transaction((tx) => clearComputerOwnershipOf(tx, { userId: other.id, serverId: null, reason: "owner_account_deleted", actorUserId: null }));
  await cleared("owner deleted their account");
});

test("the list goes, audited, on every connector change: a handover (with or without the Owner), a re-attach by someone else; a re-attach by the same person keeps it", async ({ seed }) => {
  const { owner, admin, connector, server, box } = await seedServer(seed);
  const turnOn = async (machineId: string) => {
    await getDb().update(machines).set({ computerSettings: { workerRuntimes: ["codex"] } }).where(eq(machines.id, machineId));
  };
  const reasons = async () => (await audits(server.id)).map((row) => (row.metadata as Json).reason);
  // A handover moving only the registrant (a Public Computer).
  await turnOn(box.id);
  const moved = await getDb().transaction((tx) => transferMachineRegistrantForHandover(tx, { machineId: box.id, serverId: server.id, fromUserId: connector.id, toUserId: admin.id, toRole: "admin", audit: {} }));
  assert.ok(moved !== "registrant_transfer_refused" && moved.moved && !moved.ownerMoved);
  assert.deepEqual(await stored(box.id), {});
  assert.deepEqual(await reasons(), ["connector_changed"]);
  // A handover moving the Owner with it: cleared once, as an owner change.
  await getDb().update(machines).set({ ownerUserId: admin.id }).where(eq(machines.id, box.id));
  await turnOn(box.id);
  const withOwner = await getDb().transaction((tx) => transferMachineRegistrantForHandover(tx, { machineId: box.id, serverId: server.id, fromUserId: admin.id, toUserId: owner.id, toRole: "owner", audit: {} }));
  assert.ok(withOwner !== "registrant_transfer_refused" && withOwner.moved && withOwner.ownerMoved);
  assert.deepEqual(await stored(box.id), {});
  assert.deepEqual(await reasons(), ["connector_changed", "owner_changed"]);

  // A legacy machine re-adopted: by someone other than its registrant (cleared), then by the same person (kept).
  const legacy = await registerMachine(server.id, connector.id, "legacy");
  await turnOn(legacy.machine.id);
  const byOther = await adoptLegacyMachine({ userId: admin.id, legacyApiKey: legacy.apiKey });
  assert.ok(byOther.ok, JSON.stringify(byOther));
  assert.deepEqual(await stored(legacy.machine.id), {}, "re-attached by someone else");
  const sameLegacy = await registerMachine(server.id, admin.id, "legacy-same");
  await turnOn(sameLegacy.machine.id);
  const bySame = await adoptLegacyMachine({ userId: admin.id, legacyApiKey: sameLegacy.apiKey });
  assert.ok(bySame.ok, JSON.stringify(bySame));
  assert.deepEqual(await stored(sameLegacy.machine.id), { workerRuntimes: ["codex"] }, "the same connector keeps it");
});

test("a write racing an owner transfer: either it lands first and the transfer clears it, or it is decided on the new Owner", async ({ seed }) => {
  const { admin, member, other, server, box } = await seedServer(seed);
  await getDb().update(machines).set({ ownerUserId: member.id }).where(eq(machines.id, box.id));
  const [write, transfer] = await Promise.all([
    setWorkerRuntimesTurnedOn({ serverId: server.id, machineId: box.id, actorType: "user", actorUserId: member.id, runtimes: ["codex"] }),
    setComputerOwner({ serverId: server.id, machineId: box.id, actorUserId: admin.id, ownerUserId: other.id }),
  ]);
  assert.ok(transfer.ok);
  const after = await stored(box.id);
  // The old Owner's runtimes never outlive the transfer.
  assert.deepEqual(after, {}, JSON.stringify({ write, after }));
  // The new Owner decides now; the old one may not.
  const old = await setWorkerRuntimesTurnedOn({ serverId: server.id, machineId: box.id, actorType: "user", actorUserId: member.id, runtimes: ["codex"] });
  assert.equal(old.ok, false);
  assert.ok((await setWorkerRuntimesTurnedOn({ serverId: server.id, machineId: box.id, actorType: "user", actorUserId: other.id, runtimes: ["codex"] })).ok);
});
