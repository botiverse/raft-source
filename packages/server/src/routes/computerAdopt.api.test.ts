import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";

import argon2 from "argon2";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { unknownRouteBody } from "../lib/unknownRoute";
import { agents, computers, integrationAuditEvents, users, machines } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { accessTokenForTest } from "../test/integration/credentials";
import { createServer, addMember, removeMember, transitionMemberRole } from "../services/serverService";
import { extractApiKeyFingerprint, extractApiKeyPrefix, registerMachine } from "../services/machineService";
import { __setMachinePrincipalFenceHandlerForTests } from "../replicaRouter";
import { describeLegacyMachineMigratedRefusal, legacyMachineMigratedMessage } from "../services/legacyMachineMigratedRefusal";

// #triage:#602 B6: capture `computer.adoption_attempted`, forwarding every event to the real implementation.
const traceEvents = vi.hoisted(() => [] as Array<{ name: string; attrs: Record<string, unknown> }>);
vi.mock("../tracing/semanticTrace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tracing/semanticTrace")>();
  return {
    ...actual,
    addTraceEvent: (name: string, attrs?: Record<string, unknown>) => {
      traceEvents.push({ name, attrs: { ...(attrs ?? {}) } });
      actual.addTraceEvent(name, attrs as never);
    },
  };
});
const adoptionAttempts = () => traceEvents.filter((event) => event.name === "computer.adoption_attempted").map((event) => event.attrs);

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

// task #39 PR-J1 regression guard — legacy daemon adoption surface
// (RFC v0.8 v8.2 §5.11 / §10.13).
//
// Acceptance matrix from Jianwei (#wg-raft-computer:6f7ff4d2):
//   A. valid key + first call → 201 with sk_computer_* + legacyKeyMigratedAt set
//   A2. valid roster identity + first call → same adoption without raw legacy key
//   A3. valid daemonId identity + manageMachines → same adoption without
//       raw key, fingerprint bytes, or legacy-row ownership
//   B. same key reused → 409 legacy_machine_key_migrated
//   C. invalid/unknown key → 401 legacy_key_invalid
//   D. non-member of server → 403 not_authorized
//   E. feature flag off → 404 computer_adopt_disabled
//   F. cache invalidation: legacy sk_machine_* fails immediately post-adoption
//   G. concurrent: two parallel POSTs → exactly one 201, the other 409

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "Content-Type": "application/json", ...extra };
}

async function withEnv<T>(
  enabled: boolean,
  fn: (app: Awaited<ReturnType<typeof openTestApp>>) => Promise<T>,
): Promise<T> {
  const oldGate = process.env.SLOCK_DEVICE_LOGIN_ENABLED;
  if (enabled) delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
  else process.env.SLOCK_DEVICE_LOGIN_ENABLED = "false";
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    return await fn(app);
  } finally {
    await app.close();
    if (oldGate === undefined) delete process.env.SLOCK_DEVICE_LOGIN_ENABLED;
    else process.env.SLOCK_DEVICE_LOGIN_ENABLED = oldGate;
  }
}

async function seedUser(label = "adopt"): Promise<{ id: string; bearer: string }> {
  const db = getDb();
  const suffix = randomUUID();
  const [u] = await db
    .insert(users)
    .values({
      email: `${label}-${suffix}@slock.test`,
      name: `${label}-${suffix}`,
      displayName: "Adopt Tester",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
    })
    .returning();
  return { id: u.id, bearer: await accessTokenForTest(u.id) };
}

test("adopt-legacy: surface 404 when gate explicitly disabled", async () => {
  await withEnv(false, async (app) => {
    const { bearer } = await seedUser();
    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: `sk_machine_${"a".repeat(64)}` }),
    });
    // When the gate is off the entire /api/computer router isn't mounted, so
    // the catch-all answers: the Computer reads its code as "adoption is off".
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), unknownRouteBody("/api/computer/adopt-legacy"));
  });
});

test("adopt-legacy: requires user auth — unauthenticated rejected", async () => {
  await withEnv(true, async (app) => {
    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ legacyApiKey: `sk_machine_${"a".repeat(64)}` }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { code?: string }).code, "auth_required");
  });
});

test("adopt-legacy: missing legacyApiKey → 400 legacy_api_key_required", async () => {
  await withEnv(true, async (app) => {
    const { bearer } = await seedUser();
    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ name: "raft-computer" }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { code?: string }).code, "legacy_api_key_required");
  });
});

test("adopt-legacy A: valid key + first call → 201 sk_computer_* and machine row marked migrated", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const server = await createServer("Adopt Co", `adopt-${randomUUID()}`, userId);
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");
    const fences: Array<{ machineId: string; principalKind: string }> = [];
    __setMachinePrincipalFenceHandlerForTests((machineId, principalKind) => {
      fences.push({ machineId, principalKind });
    });

    let res!: Response;
    try {
      res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
        method: "POST",
        headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
        body: JSON.stringify({ legacyApiKey: legacyKey, name: "adopted-computer" }),
      });
    } finally {
      __setMachinePrincipalFenceHandlerForTests(null);
    }
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      serverId: string;
      resumed: boolean;
    };
    assert.ok(body.apiKey.startsWith("sk_computer_"));
    assert.equal(body.machineId, machine.id);
    assert.equal(body.serverId, server.id);
    assert.equal(body.resumed, false);
    assert.deepEqual(fences, [{ machineId: machine.id, principalKind: "legacy_machine" }]);

    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);

    // End-to-end: fresh sk_computer_* authenticates the §9 preflight surface.
    const pre = await fetch(`${app.baseUrl}/internal/computer/preflight`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${body.apiKey}` }),
      body: "{}",
    });
    assert.equal(pre.status, 200);
    const pj = (await pre.json()) as { ok?: boolean; principal?: { kind?: string } };
    assert.equal(pj.ok, true);
    assert.equal(pj.principal?.kind, "computer");
  });
});

test("adopt-legacy A2: roster identity + first call → 201 without raw legacy key", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const slug = `adopt-fp-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, userId);
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");
    const fp = extractApiKeyFingerprint(legacyKey);

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({
        serverSlug: slug,
        legacyMachineId: machine.id,
        apiKeyFingerprint: fp,
        name: "adopted-computer",
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      serverId: string;
      resumed: boolean;
    };
    assert.ok(body.apiKey.startsWith("sk_computer_"));
    assert.equal(body.machineId, machine.id);
    assert.equal(body.serverId, server.id);
    assert.equal(body.resumed, false);

    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
  });
});

// `raft-computer setup /<slug> --machine <id>` (the web's daemon-only machine
// block) adopts by daemonId: the machine keeps its id, so its agents stay on it.
test("adopt-legacy A3: daemonId identity + NULL fingerprint → 201 without raw legacy key; its agents stay on the machine", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, userId);
    const { machine } = await registerMachine(server.id, userId, "legacy-daemon");
    const db = getDb();
    const agentRows = await db.insert(agents).values([0, 1].map((index) => ({
      serverId: server.id,
      name: `adopt-a3-agent-${index}-${randomUUID().slice(0, 8)}`,
      status: "active",
      runtime: "claude",
      model: "sonnet",
      executionMode: "byoc",
      machineId: machine.id,
      creatorType: "user",
      creatorId: userId,
    } as typeof agents.$inferInsert))).returning({ id: agents.id });
    await db
      .update(machines)
      .set({ apiKeyFingerprint: null })
      .where(eq(machines.id, machine.id));

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({
        serverSlug: slug,
        daemonId: machine.id,
        name: "adopted-computer",
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      serverId: string;
      resumed: boolean;
    };
    assert.ok(body.apiKey.startsWith("sk_computer_"));
    assert.equal(body.machineId, machine.id);
    assert.equal(body.serverId, server.id);
    assert.equal(body.resumed, false);

    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
    const agentMachines = await db.select({ machineId: agents.machineId }).from(agents).where(eq(agents.serverId, server.id));
    assert.equal(agentMachines.length, agentRows.length);
    assert.ok(agentMachines.every((agentRow) => agentRow.machineId === machine.id), "no agent moved");
  });
});

test("adopt-legacy A2: roster identity is user-scoped, not raw possession", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const outsider = await seedUser("outsider");
    const slug = `adopt-fp-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, outsider.id);
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, owner.id, "owner-daemon");
    const fp = extractApiKeyFingerprint(legacyKey);

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${outsider.bearer}` }),
      body: JSON.stringify({
        serverSlug: slug,
        legacyMachineId: machine.id,
        apiKeyFingerprint: fp,
        name: "outsider-computer",
      }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { code?: string }).code, "legacy_key_invalid");

    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.equal(row.legacyKeyMigratedAt, null);
  });
});

test("adopt-legacy A3: server admin can adopt another user's row and retry resumes the same Computer", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const admin = await seedUser("admin");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, admin.id, "admin");
    const { machine } = await registerMachine(server.id, owner.id, "owner-daemon");
    const body = JSON.stringify({
      serverSlug: slug,
      daemonId: machine.id,
      name: "admin-adopted-computer",
    });

    const first = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${admin.bearer}` }),
      body,
    });
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      resumed: boolean;
    };
    assert.equal(firstBody.machineId, machine.id);
    assert.equal(firstBody.resumed, false);

    const second = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${admin.bearer}` }),
      body,
    });
    assert.equal(second.status, 201);
    const secondBody = (await second.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      resumed: boolean;
    };
    assert.equal(secondBody.computerId, firstBody.computerId);
    assert.equal(secondBody.machineId, machine.id);
    assert.equal(secondBody.resumed, true);
    assert.notEqual(secondBody.apiKey, firstBody.apiKey);

    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);

    // The first adoption moved another member's machine: audited once (the
    // retry is a resume, not a second move), naming who moved it and whose it was.
    const moved = await db.select().from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.legacy_adopted_by_other"),
    ));
    assert.equal(moved.length, 1);
    assert.equal(moved[0]!.actorId, admin.id);
    assert.equal(moved[0]!.subjectId, owner.id);
    assert.equal(moved[0]!.targetId, firstBody.computerId);
    assert.equal(moved[0]!.metadata.via, "session");
    assert.equal(moved[0]!.metadata.machineAddedByUserId, owner.id);
    assert.equal(moved[0]!.metadata.grantId, undefined);

    // Only the resume rotated a key: one computer.key_rotated, without the key.
    const rotated = await db.select().from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.key_rotated"),
    ));
    assert.equal(rotated.length, 1);
    assert.equal(rotated[0]!.actorType, "human");
    assert.equal(rotated[0]!.actorId, admin.id);
    assert.equal(rotated[0]!.requesterId, admin.id, "the admin attached the Computer on the first adoption");
    assert.equal(rotated[0]!.targetType, "computer");
    assert.equal(rotated[0]!.targetId, firstBody.computerId);
    assert.deepEqual(rotated[0]!.metadata, {
      computerId: firstBody.computerId,
      computerName: "admin-adopted-computer",
      machineId: machine.id,
      reason: "adoption_resume",
      actorRole: "admin",
    });
    assert.ok(!JSON.stringify(rotated).includes(secondBody.apiKey));
  });
});

test("adopt-legacy A3: row creator keeps adoption authority after demotion to member", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const rowOwner = await seedUser("row-owner");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, rowOwner.id, "member");
    const { machine } = await registerMachine(server.id, rowOwner.id, "member-daemon");

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${rowOwner.bearer}` }),
      body: JSON.stringify({ serverSlug: slug, daemonId: machine.id }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json() as { machineId?: string }).machineId, machine.id);

    const missing = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${rowOwner.bearer}` }),
      body: JSON.stringify({ serverSlug: slug, daemonId: randomUUID() }),
    });
    assert.equal(missing.status, 403, "creator override must not allow a member to enumerate other row identities");
    assert.equal((await missing.json() as { code?: string }).code, "requires_admin");

    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
  });
});

async function adoptByDaemonId(app: Awaited<ReturnType<typeof openTestApp>>, bearer: string, serverSlug: string, daemonId: string) {
  const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
    method: "POST",
    headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
    body: JSON.stringify({ serverSlug, daemonId }),
  });
  return { status: res.status, body: (await res.json()) as { code?: string; error?: string; suggestedNextAction?: string; apiKey?: string; computerId?: string; resumed?: boolean } };
}

async function computerPreflightStatus(app: Awaited<ReturnType<typeof openTestApp>>, apiKey: string): Promise<number> {
  const res = await fetch(`${app.baseUrl}/internal/computer/preflight`, {
    method: "POST",
    headers: jsonHeaders({ Authorization: `Bearer ${apiKey}` }),
    body: "{}",
  });
  return res.status;
}

test("adopt-legacy A3: registrant without registerMachines cannot re-adopt a machine whose attached Computer was revoked", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const registrant = await seedUser("registrant");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, registrant.id, "admin");

    // Attached through the regular attach flow while admin: legacyKeyMigratedAt stays NULL.
    const attach = await fetch(`${app.baseUrl}/api/computer/attach`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${registrant.bearer}` }),
      body: JSON.stringify({ serverSlug: slug, name: "attached-computer" }),
    });
    assert.equal(attach.status, 201);
    const { machineId } = (await attach.json()) as { machineId: string };

    await transitionMemberRole({ serverId: server.id, actorUserId: owner.id, targetUserId: registrant.id, nextRole: "member" });
    const revoke = await fetch(`${app.baseUrl}/api/servers/${server.id}/machines/${machineId}/revoke-computer-key`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${owner.bearer}`, "X-Server-Id": server.id }),
      body: "{}",
    });
    assert.equal(revoke.status, 200);

    const db = getDb();
    const before = await db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machineId));

    const refused = await adoptByDaemonId(app, registrant.bearer, slug, machineId);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "requires_admin");

    const after = await db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machineId));
    assert.equal(after.length, before.length, "no new Computer row");
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machineId));
    assert.equal(row.legacyKeyMigratedAt, null, "refusal leaves the machine row untouched");

    // An admin keeps the authority to adopt it.
    const adopted = await adoptByDaemonId(app, owner.bearer, slug, machineId);
    assert.equal(adopted.status, 201);
    assert.equal(adopted.body.resumed, false);
  });
});

test("adopt-legacy A2/A3: registrant without registerMachines cannot rotate a Computer an admin attached", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const registrant = await seedUser("registrant");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, registrant.id, "member");
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, registrant.id, "member-daemon");

    const adminAdopted = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(adminAdopted.status, 201);
    const adminKey = adminAdopted.body.apiKey!;

    const byDaemonId = await adoptByDaemonId(app, registrant.bearer, slug, machine.id);
    assert.equal(byDaemonId.status, 403);
    assert.equal(byDaemonId.body.code, "requires_admin");

    const byFingerprint = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${registrant.bearer}` }),
      body: JSON.stringify({ serverSlug: slug, legacyMachineId: machine.id, apiKeyFingerprint: extractApiKeyFingerprint(legacyKey) }),
    });
    assert.equal(byFingerprint.status, 403);
    assert.equal((await byFingerprint.json() as { code?: string }).code, "requires_admin");

    assert.equal(await computerPreflightStatus(app, adminKey), 200, "the admin's Computer key still authenticates");
    const db = getDb();
    const rotated = await db.select().from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.key_rotated"),
    ));
    assert.equal(rotated.length, 0);

    // The admin can still resume their own adoption.
    const resumed = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(resumed.status, 201);
    assert.equal(resumed.body.resumed, true);
    assert.equal(resumed.body.computerId, adminAdopted.body.computerId);
  });
});

test("adopt-legacy A3: member registrant adopts a never-migrated machine and resumes their own adoption", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const registrant = await seedUser("registrant");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, registrant.id, "member");
    const { machine } = await registerMachine(server.id, registrant.id, "member-daemon");

    const first = await adoptByDaemonId(app, registrant.bearer, slug, machine.id);
    assert.equal(first.status, 201);
    assert.equal(first.body.resumed, false);

    const second = await adoptByDaemonId(app, registrant.bearer, slug, machine.id);
    assert.equal(second.status, 201);
    assert.equal(second.body.resumed, true);
    assert.equal(second.body.computerId, first.body.computerId);
    assert.notEqual(second.body.apiKey, first.body.apiKey);
    assert.equal(await computerPreflightStatus(app, second.body.apiKey!), 200);
  });
});

test("adopt-legacy A3: after an admin adopted a member's machine and revoked it, the member registrant does not take it back by re-running setup", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const registrant = await seedUser("registrant");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, registrant.id, "member");
    const { machine } = await registerMachine(server.id, registrant.id, "member-daemon");

    const adminAdopted = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(adminAdopted.status, 201);
    const revoke = await fetch(`${app.baseUrl}/api/servers/${server.id}/machines/${machine.id}/revoke-computer-key`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${owner.bearer}`, "X-Server-Id": server.id }),
      body: "{}",
    });
    assert.equal(revoke.status, 200, await revoke.clone().text());

    // Migrated, no live Computer, the machine row still names the registrant: the state between the
    // adopter's revoke and their DELETE. The most recent attach record names the admin.
    const db = getDb();
    const before = await db.select({ id: computers.id, revokedAt: computers.revokedAt }).from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(before.length, 1);
    assert.notEqual(before[0].revokedAt, null);

    const refused = await adoptByDaemonId(app, registrant.bearer, slug, machine.id);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "requires_admin");
    const after = await db.select({ id: computers.id, attachedByUserId: computers.attachedByUserId }).from(computers).where(eq(computers.machineId, machine.id));
    assert.deepEqual(after.map((row) => row.attachedByUserId), [owner.id], "no Computer attached by the registrant");
  });
});

// The resume follows the one controller rule (computerControllerUserId): only the live attacher, no revoked-record fallback.
test("adopt-legacy A3: a member registrant resumes only while they are the live attacher (not after their record is revoked, not when it names no one)", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const registrant = await seedUser("registrant");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, registrant.id, "member");
    const db = getDb();

    // A live record naming no one.
    const { machine: unattributed } = await registerMachine(server.id, registrant.id, "unattributed-daemon");
    assert.equal((await adoptByDaemonId(app, registrant.bearer, slug, unattributed.id)).status, 201);
    await db.update(computers).set({ attachedByUserId: null }).where(eq(computers.machineId, unattributed.id));
    const noOne = await adoptByDaemonId(app, registrant.bearer, slug, unattributed.id);
    assert.equal(noOne.status, 403);
    assert.equal(noOne.body.code, "requires_admin");

    // Their own adoption, revoked.
    const { machine } = await registerMachine(server.id, registrant.id, "member-daemon");
    assert.equal((await adoptByDaemonId(app, registrant.bearer, slug, machine.id)).status, 201);
    await db.update(computers).set({ revokedAt: new Date() }).where(eq(computers.machineId, machine.id));
    const revoked = await adoptByDaemonId(app, registrant.bearer, slug, machine.id);
    assert.equal(revoked.status, 403);
    assert.equal(revoked.body.code, "requires_admin");
    const rows = await db.select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(rows.length, 1, "no new Computer row");
    assert.notEqual(rows[0]!.revokedAt, null);
  });
});

test("adopt-legacy A3: manager gets typed legacy_machine_not_found for missing or wrong-server row", async () => {
  await withEnv(true, async (app) => {
    const manager = await seedUser("manager");
    const otherOwner = await seedUser("other-owner");
    const slug = `adopt-daemon-${randomUUID()}`;
    const targetServer = await createServer("Target Co", slug, manager.id);
    const otherServer = await createServer("Other Co", `other-${randomUUID()}`, otherOwner.id);
    const { machine: otherMachine } = await registerMachine(otherServer.id, otherOwner.id, "other-daemon");

    for (const daemonId of [randomUUID(), otherMachine.id]) {
      const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
        method: "POST",
        headers: jsonHeaders({ Authorization: `Bearer ${manager.bearer}` }),
        body: JSON.stringify({ serverSlug: slug, daemonId }),
      });
      assert.equal(res.status, 404);
      assert.equal((await res.json() as { code?: string }).code, "legacy_machine_not_found");
    }

    const db = getDb();
    const [otherRow] = await db
      .select({ serverId: machines.serverId, legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, otherMachine.id));
    assert.equal(otherRow.serverId, otherServer.id);
    assert.equal(otherRow.legacyKeyMigratedAt, null);
    assert.notEqual(otherRow.serverId, targetServer.id);
  });
});

test("adopt-legacy A3: migrated daemon-id row without a linked Computer stays typed stale-row conflict", async () => {
  await withEnv(true, async (app) => {
    const manager = await seedUser("manager");
    const slug = `adopt-daemon-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, manager.id);
    const { machine } = await registerMachine(server.id, manager.id, "stale-daemon");
    const db = getDb();
    await db
      .update(machines)
      .set({ legacyKeyMigratedAt: new Date() })
      .where(eq(machines.id, machine.id));

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${manager.bearer}` }),
      body: JSON.stringify({ serverSlug: slug, daemonId: machine.id }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { code?: string }).code, "legacy_machine_key_migrated");

    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
  });
});

// The incident shape: a machine moved over to a Computer, whose only Computer was revoked when the admin who
// attached it left the server (computer.key_revoked via member_removed). Its agents still belong to the machine.
async function seedMigratedMachineWithRevokedComputer(app: Awaited<ReturnType<typeof openTestApp>>) {
  const owner = await seedUser("owner");
  const leaver = await seedUser("leaver");
  const slug = `adopt-reattach-${randomUUID()}`;
  const server = await createServer("Adopt Co", slug, owner.id);
  await addMember(server.id, leaver.id, "admin");
  const { machine } = await registerMachine(server.id, owner.id, "shared-daemon");
  const db = getDb();
  const agentRows = await db.insert(agents).values([0, 1, 2].map((index) => ({
    serverId: server.id,
    name: `reattach-agent-${index}-${randomUUID().slice(0, 8)}`,
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: machine.id,
    creatorType: "user",
    creatorId: owner.id,
  } as typeof agents.$inferInsert))).returning({ id: agents.id });
  const adopted = await adoptByDaemonId(app, leaver.bearer, slug, machine.id);
  assert.equal(adopted.status, 201, JSON.stringify(adopted.body));
  await removeMember(server.id, leaver.id, { actorUserId: leaver.id, reason: "left" });
  const [old] = await db.select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, adopted.body.computerId!));
  assert.notEqual(old!.revokedAt, null, "leaving revoked the Computer they attached");
  const [migrated] = await db.select({ at: machines.legacyKeyMigratedAt }).from(machines).where(eq(machines.id, machine.id));
  assert.notEqual(migrated!.at, null);
  return { owner, server, slug, machine, oldComputerId: adopted.body.computerId!, agentIds: agentRows.map((row) => row.id), migratedAt: migrated!.at! };
}

test("adopt-legacy re-attach: an owner re-attaches a migrated machine whose only Computer was revoked; a new Computer on the same machine, agents stay", async () => {
  await withEnv(true, async (app) => {
    const { owner, server, slug, machine, oldComputerId, agentIds, migratedAt } = await seedMigratedMachineWithRevokedComputer(app);
    const db = getDb();

    const reattached = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(reattached.status, 201, JSON.stringify(reattached.body));
    assert.match(reattached.body.apiKey!, /^sk_computer_/);
    assert.equal(reattached.body.resumed, false);
    assert.notEqual(reattached.body.computerId, oldComputerId);
    // B6: the re-attach is on record by machine and approver, with no key material.
    const attempt = adoptionAttempts().at(-1)!;
    assert.deepEqual(attempt, {
      selection: "daemon_id", via: "web_session", approver_user_id: owner.id, outcome: "adopted", resumed: false,
      machine_id: machine.id, computer_id: reattached.body.computerId, server_id: server.id,
    });
    assert.ok(!JSON.stringify(adoptionAttempts()).includes(reattached.body.apiKey!));
    assert.equal((reattached.body as { machineId?: string }).machineId, machine.id);
    assert.equal(await computerPreflightStatus(app, reattached.body.apiKey!), 200);

    const rows = await db.select({ id: computers.id, revokedAt: computers.revokedAt, machineId: computers.machineId, attachedByUserId: computers.attachedByUserId })
      .from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(rows.length, 2);
    const fresh = rows.find((row) => row.id === reattached.body.computerId)!;
    assert.deepEqual({ revokedAt: fresh.revokedAt, machineId: fresh.machineId, attachedByUserId: fresh.attachedByUserId }, { revokedAt: null, machineId: machine.id, attachedByUserId: owner.id });
    assert.notEqual(rows.find((row) => row.id === oldComputerId)!.revokedAt, null, "the revoked Computer stays revoked");

    const agentMachines = await db.select({ machineId: agents.machineId }).from(agents).where(eq(agents.serverId, server.id));
    assert.equal(agentMachines.length, agentIds.length);
    assert.ok(agentMachines.every((row) => row.machineId === machine.id), "no agent moved");
    const [machineRow] = await db.select({ at: machines.legacyKeyMigratedAt }).from(machines).where(eq(machines.id, machine.id));
    assert.equal(machineRow!.at!.getTime(), migratedAt.getTime(), "the machine stays migrated (no second CAS)");

    const audits = await db.select().from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.reattached_after_revoke"),
    ));
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.actorId, owner.id);
    assert.equal(audits[0]!.targetId, reattached.body.computerId);
    assert.deepEqual(audits[0]!.metadata, {
      machineId: machine.id,
      machineName: "shared-daemon",
      computerId: reattached.body.computerId,
      computerName: "shared-daemon",
      via: "session",
      actorRole: "owner",
    });
    assert.ok(!JSON.stringify(audits).includes(reattached.body.apiKey!));
    const moved = await db.select({ id: integrationAuditEvents.id }).from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.legacy_adopted_by_other"),
    ));
    assert.equal(moved.length, 1, "only the original move, nothing moved again");

    // Now the machine has a live Computer: a retry is today's resume (rotate in place), not another new row.
    const retry = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.equal(retry.body.resumed, true);
    assert.equal(retry.body.computerId, reattached.body.computerId);
    assert.equal(await computerPreflightStatus(app, reattached.body.apiKey!), 401, "the rotated key stops working");
    const after = await db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(after.length, 2);
  });
});

test("adopt-legacy re-attach: a migrated machine with a live Computer keeps today's rules (owner rotates; a member who did not attach it is refused)", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const member = await seedUser("member");
    const slug = `adopt-reattach-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, owner.id);
    await addMember(server.id, member.id, "member");
    const { machine } = await registerMachine(server.id, member.id, "member-daemon");
    const adopted = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(adopted.status, 201);

    const refused = await adoptByDaemonId(app, member.bearer, slug, machine.id);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "requires_admin");

    const resumed = await adoptByDaemonId(app, owner.bearer, slug, machine.id);
    assert.equal(resumed.status, 201);
    assert.equal(resumed.body.resumed, true);
    assert.equal(resumed.body.computerId, adopted.body.computerId);
    const rows = await getDb().select({ id: computers.id }).from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(rows.length, 1, "no new Computer row while one is live");
    const reattachAudits = await getDb().select({ id: integrationAuditEvents.id }).from(integrationAuditEvents).where(and(
      eq(integrationAuditEvents.serverId, server.id),
      eq(integrationAuditEvents.eventType, "computer.reattached_after_revoke"),
    ));
    assert.equal(reattachAudits.length, 0);
  });
});

// legacy_machine_key_migrated says why (reason), and names names only to a caller established as a member of the
// machine's server (a session's or an approved grant's selection). A raw legacy key replay and a non-member are
// told nothing about who attached it, when, or how many agents it has.
test("adopt-legacy 409 reason: a raw key replay of a machine whose Computer was revoked gets computer_revoked and the generic sentence only", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const leaver = await seedUser("leaver");
    const server = await createServer("Adopt Co", `adopt-reason-${randomUUID()}`, owner.id);
    await addMember(server.id, leaver.id, "admin");
    const { apiKey: legacyKey } = await registerMachine(server.id, owner.id, "shared-daemon");
    const adopted = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${leaver.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey, name: "leaver-computer" }),
    });
    assert.equal(adopted.status, 201);
    await removeMember(server.id, leaver.id, { actorUserId: leaver.id, reason: "left" });

    const replay = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${owner.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(replay.status, 409);
    // B6: the refusal is on record with its code and reason (a raw key replay names no machine id, and no key).
    assert.deepEqual(adoptionAttempts().at(-1), {
      selection: "raw_key", via: "web_session", approver_user_id: owner.id, outcome: "refused",
      code: "legacy_machine_key_migrated", reason: "computer_revoked",
    });
    assert.ok(!JSON.stringify(adoptionAttempts()).includes(legacyKey));
    const body = await replay.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["code", "error", "reason"]);
    assert.equal(body.code, "legacy_machine_key_migrated");
    assert.equal(body.reason, "computer_revoked");
    assert.equal(body.error, legacyMachineMigratedMessage({ reason: "computer_revoked", detail: null }));
    assert.doesNotMatch(String(body.error), /leaver-computer|Adopt Tester|Adopt Co|agents are/);
  });
});

test("adopt-legacy 409 reason: a raw key replay of a machine someone else attached gets attached_by_other without names", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const admin = await seedUser("admin");
    const server = await createServer("Adopt Co", `adopt-reason-${randomUUID()}`, owner.id);
    await addMember(server.id, admin.id, "admin");
    const { apiKey: legacyKey } = await registerMachine(server.id, owner.id, "shared-daemon");
    const adopted = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${admin.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(adopted.status, 201);
    const replay = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${owner.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(replay.status, 409);
    const body = await replay.json() as Record<string, unknown>;
    assert.deepEqual(body, {
      code: "legacy_machine_key_migrated",
      reason: "attached_by_other",
      error: legacyMachineMigratedMessage({ reason: "attached_by_other", detail: null }),
    });
  });
});

test("adopt-legacy 409 reason: a non-member learns nothing about a migrated machine (no reason, no detail)", async () => {
  await withEnv(true, async (app) => {
    const { slug, machine } = await seedMigratedMachineWithRevokedComputer(app);
    const outsider = await seedUser("outsider");
    const refused = await adoptByDaemonId(app, outsider.bearer, slug, machine.id);
    assert.equal(refused.status, 403);
    assert.deepEqual(Object.keys(refused.body).sort(), ["code", "error", "errorCode", "suggestedNextAction"]);
    assert.equal(refused.body.code, "not_authorized");
    // The step is one fixed line: it says nothing about the machine.
    assert.equal(refused.body.suggestedNextAction, "Adopt it with an account that belongs to the machine's server.");
  });
});

// Through the route, a member's selection of a machine whose Computers are all revoked re-attaches (owner/admin) or
// is refused requires_admin (plain member); the 409 is left to races. So the member detail is checked here directly.
test("adopt-legacy 409 reason: a member is told which Computer was revoked, when, why, and how many agents are on it", async () => {
  await withEnv(true, async (app) => {
    const { owner, machine } = await seedMigratedMachineWithRevokedComputer(app);
    const member = await describeLegacyMachineMigratedRefusal({ machine, callerUserId: owner.id, callerIsMember: true, callerCanRegisterMachines: false });
    assert.equal(member.reason, "computer_revoked");
    const detail = member.detail as Extract<typeof member, { reason: "computer_revoked" }>["detail"];
    assert.ok(detail);
    const [revoked] = await getDb().select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.machineId, machine.id));
    assert.deepEqual(detail, {
      serverName: "Adopt Co",
      computerName: "shared-daemon",
      revokedAt: revoked!.revokedAt!.toISOString(),
      attachedByName: "Adopt Tester",
      revokedVia: "member_removed",
      departureReason: "left",
      agentCount: 3,
      canReattach: false,
    });
    const message = legacyMachineMigratedMessage(member);
    assert.match(message, new RegExp(`disconnected on ${detail.revokedAt.slice(0, 10)} because Adopt Tester left the server\\. 3 agents are still on it\\.`));
    assert.match(message, /Don't run attach/);
    assert.match(message, /An owner or admin of Adopt Co can approve setup to reconnect it\./);
    const admin = await describeLegacyMachineMigratedRefusal({ machine, callerUserId: owner.id, callerIsMember: true, callerCanRegisterMachines: true });
    assert.match(legacyMachineMigratedMessage(admin), /You are an owner or admin: approve setup yourself/);

    const notEstablished = await describeLegacyMachineMigratedRefusal({ machine, callerUserId: owner.id, callerIsMember: false, callerCanRegisterMachines: true });
    assert.deepEqual(notEstablished, { reason: "computer_revoked", detail: null });
  });
});

test("adopt-legacy re-attach: a member without registerMachines does not re-create a revoked migrated machine's Computer", async () => {
  await withEnv(true, async (app) => {
    const { owner, server, slug, machine } = await seedMigratedMachineWithRevokedComputer(app);
    const db = getDb();
    const member = await seedUser("member");
    await addMember(server.id, member.id, "member");
    // Even as the machine's registrant (machines.user_id), a plain member does not take it back.
    await db.update(machines).set({ userId: member.id }).where(eq(machines.id, machine.id));
    const before = await db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machine.id));

    const refused = await adoptByDaemonId(app, member.bearer, slug, machine.id);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "requires_admin");

    await db.update(machines).set({ userId: owner.id }).where(eq(machines.id, machine.id));
    const notTheirs = await adoptByDaemonId(app, member.bearer, slug, machine.id);
    assert.equal(notTheirs.status, 403, JSON.stringify(notTheirs.body));
    assert.equal(notTheirs.body.code, "requires_admin");

    const after = await db.select({ id: computers.id }).from(computers).where(eq(computers.machineId, machine.id));
    assert.equal(after.length, before.length, "no new Computer row");
  });
});

test("adopt-legacy A2: roster identity retry resumes existing Computer instead of requiring raw key", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const slug = `adopt-fp-${randomUUID()}`;
    const server = await createServer("Adopt Co", slug, userId);
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");
    const fp = extractApiKeyFingerprint(legacyKey);
    const body = JSON.stringify({
      serverSlug: slug,
      legacyMachineId: machine.id,
      apiKeyFingerprint: fp,
      name: "adopted-computer",
    });

    const first = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body,
    });
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      resumed: boolean;
    };
    assert.equal(firstBody.machineId, machine.id);
    assert.equal(firstBody.resumed, false);

    const second = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body,
    });
    assert.equal(second.status, 201);
    const secondBody = (await second.json()) as {
      apiKey: string;
      computerId: string;
      machineId: string;
      resumed: boolean;
    };
    assert.equal(secondBody.computerId, firstBody.computerId);
    assert.equal(secondBody.machineId, machine.id);
    assert.equal(secondBody.resumed, true);
    assert.notEqual(secondBody.apiKey, firstBody.apiKey, "retry rotates the Computer credential");
  });
});

test("adopt-legacy B: same key reused → 409 legacy_machine_key_migrated", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const server = await createServer("Adopt Co", `adopt-${randomUUID()}`, userId);
    const { apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");

    const first = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(first.status, 201);

    const second = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(second.status, 409);
    assert.equal((await second.json() as { code?: string }).code, "legacy_machine_key_migrated");
  });
});

test("adopt-legacy C: unknown sk_machine_* → 401 legacy_key_invalid", async () => {
  await withEnv(true, async (app) => {
    const { bearer } = await seedUser();
    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: `sk_machine_${"f".repeat(64)}` }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { code?: string }).code, "legacy_key_invalid");
  });
});

test("adopt-legacy: sk_daemon_* legacy key is accepted (auth middleware prefix parity)", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const server = await createServer("Adopt Daemon Co", `adopt-${randomUUID()}`, userId);

    // The legacy auth middleware (packages/server/src/middleware/auth.ts)
    // accepts both `sk_machine_*` and the older `sk_daemon_*` prefix. Seed a
    // machine row with a `sk_daemon_*` key to confirm adopt-legacy doesn't
    // silently exclude that slice of legacy daemons.
    const legacyKey = `sk_daemon_${randomBytes(32).toString("hex")}`;
    const apiKeyHash = await argon2.hash(legacyKey);
    const apiKeyPrefix = extractApiKeyPrefix(legacyKey);
    const db = getDb();
    const [machine] = await db
      .insert(machines)
      .values({
        serverId: server.id,
        userId,
        name: "legacy-sk-daemon",
        apiKeyHash,
        apiKeyPrefix,
      })
      .returning();

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      apiKey: string;
      machineId: string;
      serverId: string;
    };
    assert.ok(body.apiKey.startsWith("sk_computer_"));
    assert.equal(body.machineId, machine.id);
    assert.equal(body.serverId, server.id);

    // And the machine row is now marked migrated, just like the sk_machine_* path.
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
  });
});

test("adopt-legacy C: non-machine prefix → 401 legacy_key_invalid", async () => {
  await withEnv(true, async (app) => {
    const { bearer } = await seedUser();
    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: `sk_computer_${"a".repeat(64)}` }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { code?: string }).code, "legacy_key_invalid");
  });
});

test("adopt-legacy D: caller not member of machine's server → 403 not_authorized", async () => {
  await withEnv(true, async (app) => {
    const owner = await seedUser("owner");
    const stranger = await seedUser("stranger");
    const server = await createServer("Closed Co", `closed-${randomUUID()}`, owner.id);
    const { apiKey: legacyKey } = await registerMachine(server.id, owner.id, "legacy-daemon");

    const res = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${stranger.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json() as { code?: string }).code, "not_authorized");

    // Added as a plain member, the SAME raw-key request is still rejected —
    // key possession alone is NOT enough; adoption mints a Computer attachment
    // and so requires the manageMachines capability (owner/admin). The member
    // gets the distinct `requires_admin` code, not `not_authorized`.
    await addMember(server.id, stranger.id, "member");
    const plainMember = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${stranger.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(plainMember.status, 403);
    assert.equal((await plainMember.json() as { code?: string }).code, "requires_admin");

    // Elevated to admin (manageMachines = true), the SAME request succeeds —
    // proves the 403s were authorization (not malformed key + not enumeration).
    await transitionMemberRole({
      serverId: server.id,
      actorUserId: owner.id,
      targetUserId: stranger.id,
      nextRole: "admin",
    });
    const nowAdmin = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${stranger.bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(nowAdmin.status, 201);
  });
});

test("adopt-legacy F: post-adoption the legacy sk_machine_* fails immediately on /internal/machine/*", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const server = await createServer("Adopt Co", `adopt-${randomUUID()}`, userId);
    const { apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");

    // Warm the auth cache by exercising the legacy key on a machine-authed route.
    const warm = await fetch(`${app.baseUrl}/internal/machine/agents`, {
      method: "GET",
      headers: { Authorization: `Bearer ${legacyKey}` },
    });
    assert.notEqual(warm.status, 401, "legacy key must work before adoption");

    const adopt = await fetch(`${app.baseUrl}/api/computer/adopt-legacy`, {
      method: "POST",
      headers: jsonHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ legacyApiKey: legacyKey }),
    });
    assert.equal(adopt.status, 201);

    // Immediately after adoption — no TTL window — legacy key must be rejected.
    const post = await fetch(`${app.baseUrl}/internal/machine/agents`, {
      method: "GET",
      headers: { Authorization: `Bearer ${legacyKey}` },
    });
    assert.equal(post.status, 401);
    const pj = (await post.json().catch(() => ({}))) as { code?: string };
    assert.equal(pj.code, "legacy_machine_key_migrated");
  });
});

test("adopt-legacy G: concurrent requests with same key → exactly one 201, the other 409", async () => {
  await withEnv(true, async (app) => {
    const { id: userId, bearer } = await seedUser();
    const server = await createServer("Adopt Co", `adopt-${randomUUID()}`, userId);
    const { machine, apiKey: legacyKey } = await registerMachine(server.id, userId, "legacy-daemon");

    const headers = jsonHeaders({ Authorization: `Bearer ${bearer}` });
    const body = JSON.stringify({ legacyApiKey: legacyKey });
    const [a, b] = await Promise.all([
      fetch(`${app.baseUrl}/api/computer/adopt-legacy`, { method: "POST", headers, body }),
      fetch(`${app.baseUrl}/api/computer/adopt-legacy`, { method: "POST", headers, body }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], `expected exactly one winner; got ${statuses.join(",")}`);

    const loser = a.status === 409 ? a : b;
    assert.equal((await loser.json() as { code?: string }).code, "legacy_machine_key_migrated");

    // DB invariant: machine row marked migrated exactly once.
    const db = getDb();
    const [row] = await db
      .select({ legacyKeyMigratedAt: machines.legacyKeyMigratedAt })
      .from(machines)
      .where(eq(machines.id, machine.id));
    assert.notEqual(row.legacyKeyMigratedAt, null);
  });
});
