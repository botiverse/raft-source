import { tokenForHuman, fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrations, machines, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { sourceLeaseUserIgnoreAdditions } from "../services/agentMigrationService";

// #wg-agent-migration:#26: after a migration over the size limit, the person
// picks paths to leave out on the retry (`leaveOut` on POST /migrate). The
// server checks them (never MEMORY.md or notes/), refuses a source too old to
// apply them, stores them on the row and sends them on the source lease as
// `userIgnoreAdditions`, which the source writes to `.raftbackupignore.user`.
// The row keeps the paths and the time; who chose them is the starter, whose
// name is read when a source lease is sent.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type LeaseMessage = { role: string; userIgnoreAdditions?: { paths: string[]; addedBy: string; addedAt: string } };

test("POST /api/agents/:id/migrate stores the paths to leave out for the source lease", async ({ app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: "leave-out-owner@slock.test", name: "leave-out-owner", displayName: "Leave Out Owner",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Leave out", "leave-out-srv", owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner!.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("lo-source");
  const oldSource = await machine("lo-old-source");
  const target = await machine("lo-target");
  const leases: Array<{ machineId: string; message: LeaseMessage }> = [];
  const originalOrchestrator = app.app.get("agentOrchestrator") as Record<string, unknown>;
  app.app.set("agentOrchestrator", {
    ...originalOrchestrator,
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async (machineId: string) => ({
      capabilities: machineId === source.id
        ? [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY]
        : [AGENT_MIGRATION_CAPABILITY],
    }),
    getMachineRuntimeDetection: async () => null,
    runtimePreflight: async () => null,
    sendAgentMigrationTransportLease: async (machineId: string, message: LeaseMessage) => {
      leases.push({ machineId, message });
    },
  });
  app.app.set("agentMigrationObjectStoreTransferProvisioner", async () => ({
    provider: "object_store" as const, sessionId: `lo-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  }));
  const token = await tokenForHuman(owner!.email);
  const migrate = async (agentId: string, body: Record<string, unknown>) => fetch(`${app.baseUrl}/api/agents/${agentId}/migrate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": server.id, "Content-Type": "application/json" },
    body: JSON.stringify({ targetComputer: target.id, preflight: "v1", ...body }),
  });
  const rowsFor = async (agentId: string) => db.select().from(agentMigrations).where(eq(agentMigrations.agentId, agentId));

  // MEMORY.md and notes/ always move: refused before anything is written.
  const agent = await createAgent(server.id, "lo-kirby", { runtime: "claude", machineId: source.id });
  // notes/ in every spelling: the Computer does not yet always keep notes/ (only MEMORY.md, the
  // ignore files and .raft/activity), so until it does this refusal is what protects it, not a hint.
  const refusals = [
    [["work/", "notes/"], "always_moved"],
    [["notes"], "always_moved"],
    [["notes/old"], "always_moved"],
    [["./notes"], "always_moved"],
    [["Notes/"], "always_moved"],
    [["**/notes"], "always_moved"],
    [["MEMORY.md"], "always_moved"],
    [["**/MEMORY.md"], "always_moved"],
    [["wt-*/"], "invalid"],
    [["../up"], "invalid"],
    [["/home/kirby/work"], "invalid"],
  ] as const;
  for (const [leaveOut, problem] of refusals) {
    const refused = await migrate(agent.id, { leaveOut });
    assert.equal(refused.status, 400, JSON.stringify(leaveOut));
    const body = await refused.json() as { code: string; details: { path: string; problem: string } };
    assert.equal(body.code, "MIGRATION_LEAVE_OUT_INVALID");
    assert.equal(body.details.problem, problem);
  }
  assert.equal((await rowsFor(agent.id)).length, 0);
  assert.equal(leases.length, 0);

  // Accepted: normalized, deduplicated and stored with the time, no name.
  const started = await migrate(agent.id, { leaveOut: ["work/", "./wt-appshell/", "work/", "**/drizzle"] });
  assert.equal(started.status, 200, await started.clone().text());
  const [row] = await rowsFor(agent.id);
  assert.deepEqual(Object.keys(row!.userIgnoreAdditions!).sort(), ["addedAt", "paths"]);
  assert.deepEqual(row?.userIgnoreAdditions?.paths, ["work/", "wt-appshell/", "**/drizzle"]);
  assert.equal(row?.initiatedByUserId, owner!.id);
  // Every source lease send adds them with the starter's name as it reads now.
  assert.deepEqual(await sourceLeaseUserIgnoreAdditions(row!.id), {
    paths: ["work/", "wt-appshell/", "**/drizzle"],
    addedBy: "Leave Out Owner",
    addedAt: row!.userIgnoreAdditions!.addedAt,
  });
  await db.update(users).set({ displayName: "Renamed Owner" }).where(eq(users.id, owner!.id));
  assert.equal((await sourceLeaseUserIgnoreAdditions(row!.id))?.addedBy, "Renamed Owner");
  assert.equal(leases.find((lease) => lease.machineId === source.id)?.message.role, "source");

  // A start without leaveOut sends none.
  const plain = await createAgent(server.id, "lo-plain", { runtime: "claude", machineId: source.id });
  leases.length = 0;
  assert.equal((await migrate(plain.id, {})).status, 200);
  assert.equal(leases.some((lease) => "userIgnoreAdditions" in lease.message), false);
  assert.equal((await rowsFor(plain.id))[0]?.userIgnoreAdditions, null);
  assert.equal(await sourceLeaseUserIgnoreAdditions((await rowsFor(plain.id))[0]!.id), null);

  // A source too old to apply them is refused, not silently packed whole.
  const onOld = await createAgent(server.id, "lo-old", { runtime: "claude", machineId: oldSource.id });
  const old = await migrate(onOld.id, { leaveOut: ["work/"] });
  assert.equal(old.status, 409);
  assert.equal((await old.json() as { code: string }).code, "MIGRATION_LEAVE_OUT_UNSUPPORTED");
  assert.equal((await rowsFor(onOld.id)).length, 0);
  // …while the same source still moves without them.
  assert.equal((await migrate(onOld.id, { leaveOut: [] })).status, 200);
});
