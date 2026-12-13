import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { AGENT_MIGRATION_CAPABILITY } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  agentMigrationBatchItems,
  agentMigrationBatches,
  agentMigrations,
  agentOperatorEvents,
  agents,
  machines,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { ServerMembershipRevokedError } from "../lib/actorMembershipFence";
import {
  AgentMigrationBatchItemNotClaimableError,
  startComputerMigrationForActor,
  type MigrationTransferProvisioner,
} from "./agentMigrationStart";

// #wg-agent-migration:#31 PR 1: the start to another Computer without a
// request, as the batch executor will call it: the actor is arguments
// (serverId, initiatedByUserId, actorFence, the batch item and its preparer),
// not an Express request. It runs the owner start's checks and provisioning
// (POST /api/agents/:id/migrate keeps its own tests), records the batch on the
// migration row and the migration on the batch item in one transaction.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("startComputerMigrationForActor starts a batch item's migration for the confirmer, without a request", async ({ app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: "batch-core-owner@slock.test", name: "batch-core-owner", displayName: "Batch Core Owner",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const [outsider] = await db.insert(users).values({
    email: "batch-core-outsider@slock.test", name: "batch-core-outsider", displayName: "Outsider",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Batch core", "batch-core-srv", owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner!.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("bc-source");
  const target = await machine("bc-target");
  const leases: string[] = [];
  const orchestrator = {
    ...(app.app.get("agentOrchestrator") as Record<string, unknown>),
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async () => ({ capabilities: [AGENT_MIGRATION_CAPABILITY] }),
    getMachineRuntimeDetection: async () => null,
    sendAgentMigrationTransportLease: async (machineId: string) => { leases.push(machineId); },
  } as unknown as AgentOrchestrator;
  const provisioner: MigrationTransferProvisioner = async () => ({
    provider: "object_store" as const, sessionId: `bc-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  });
  const preparer = await createAgent(server.id, "bc-ops", { runtime: "claude", machineId: source.id });
  const moved = await createAgent(server.id, "bc-moved", { runtime: "claude", machineId: source.id });
  const second = await createAgent(server.id, "bc-second", { runtime: "claude", machineId: source.id });

  const batchId = randomUUID();
  await db.insert(agentMigrationBatches).values({
    id: batchId,
    serverId: server.id,
    cardMessageId: randomUUID(),
    reportChannelId: randomUUID(),
    preparedByAgentId: preparer.id,
    confirmedByUserId: owner!.id,
    confirmedAt: now,
    manifest: {
      v: 1,
      serverId: server.id,
      batchId,
      items: [moved, second].map((agent) => ({ agentId: agent.id, sourceMachineId: source.id, targetMachineId: target.id })),
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    },
    manifestSha256: "a".repeat(64),
    state: "running",
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
  });
  await db.insert(agentMigrationBatchItems).values([moved, second].map((agent, idx) => ({
    batchId, idx, agentId: agent.id, sourceMachineId: source.id, targetMachineId: target.id, state: idx === 0 ? "running" as const : "pending" as const,
  })));

  const actor = {
    serverId: server.id,
    initiatedByUserId: owner!.id,
    actorFence: { serverId: server.id, userId: owner!.id, capability: "migrateAgents" as const },
  };
  const start = (agentId: string, extra: Partial<Parameters<typeof startComputerMigrationForActor>[0]> = {}) => startComputerMigrationForActor({
    ...actor,
    agentId,
    targetComputer: target.id,
    orchestrator,
    io: undefined,
    provisioner,
    now: new Date(),
    ...extra,
  });
  const rowsFor = (agentId: string) => db.select().from(agentMigrations).where(eq(agentMigrations.agentId, agentId));
  const item = async (idx: number) => (await db.select().from(agentMigrationBatchItems)
    .where(and(eq(agentMigrationBatchItems.batchId, batchId), eq(agentMigrationBatchItems.idx, idx))))[0]!;

  // An item that is not the running one: nothing is written (the start's transaction rolls back).
  await assert.rejects(
    start(second.id, { batchItem: { batchId, idx: 1, triggeredByAgentId: preparer.id } }),
    AgentMigrationBatchItemNotClaimableError,
  );
  assert.equal((await rowsFor(second.id)).length, 0);
  assert.equal((await item(1)).migrationId, null);
  assert.deepEqual(leases, []);

  // A person outside the server: the actor fence refuses under its locks; nothing is written.
  await assert.rejects(
    start(moved.id, {
      initiatedByUserId: outsider!.id,
      actorFence: { serverId: server.id, userId: outsider!.id, capability: "migrateAgents" },
      batchItem: { batchId, idx: 0, triggeredByAgentId: preparer.id },
    }),
    ServerMembershipRevokedError,
  );
  assert.equal((await rowsFor(moved.id)).length, 0);

  // Tenny 8061ad99: the confirmation binds the manifest at the write. A start for the running item
  // by anyone but its confirmer, to any other Computer, or naming another preparer writes nothing,
  // even when that person may move the agent and the move itself would be valid.
  const [admin] = await db.insert(users).values({
    email: "batch-core-admin@slock.test", name: "batch-core-admin", displayName: "Admin",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: admin!.id, role: "admin" });
  const otherTarget = await machine("bc-other-target");
  await assert.rejects(
    start(moved.id, {
      initiatedByUserId: admin!.id,
      actorFence: { serverId: server.id, userId: admin!.id, capability: "migrateAgents" },
      batchItem: { batchId, idx: 0, triggeredByAgentId: preparer.id },
    }),
    AgentMigrationBatchItemNotClaimableError,
    "not the batch's confirmer",
  );
  await assert.rejects(
    start(moved.id, { targetComputer: otherTarget.id, batchItem: { batchId, idx: 0, triggeredByAgentId: preparer.id } }),
    AgentMigrationBatchItemNotClaimableError,
    "not the item's target",
  );
  await assert.rejects(
    start(moved.id, { batchItem: { batchId, idx: 0, triggeredByAgentId: second.id } }),
    AgentMigrationBatchItemNotClaimableError,
    "not the batch's preparer",
  );
  assert.equal((await rowsFor(moved.id)).length, 0);
  assert.equal((await item(0)).migrationId, null);
  assert.deepEqual(leases, []);

  // The running item: started for the confirmer, the preparer and the batch on the row, the row on the item.
  const started = await start(moved.id, { batchItem: { batchId, idx: 0, triggeredByAgentId: preparer.id } });
  assert.ok("migration" in started, JSON.stringify(started));
  const [row] = await rowsFor(moved.id);
  assert.equal(row?.id, started.migration.id);
  assert.equal(row?.initiatedByUserId, owner!.id);
  assert.equal(row?.triggeredByAgentId, preparer.id);
  assert.equal(row?.batchId, batchId);
  assert.equal(row?.retryOfMigrationId, null);
  assert.equal(row?.sourceMachineId, source.id);
  assert.equal(row?.targetMachineId, target.id);
  assert.equal((await item(0)).migrationId, row!.id);
  assert.deepEqual(leases.sort(), [source.id, target.id].sort());
  const [event] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.agentId, moved.id));
  assert.equal(event?.kind, "migration_started");
  assert.equal(event?.actorUserId, owner!.id);
  assert.deepEqual(event?.details, {
    fromMachineId: source.id, toMachineId: target.id, migrationRef: row!.supportRef, batchId, preparedByAgentId: preparer.id,
  });

  // The same item again: it has its migration (and the agent an active one), so nothing more is written.
  const again = await start(moved.id, { batchItem: { batchId, idx: 0, triggeredByAgentId: preparer.id } });
  assert.ok("failure" in again);
  assert.equal(again.failure.code, "MIGRATION_ALREADY_IN_PROGRESS");
  assert.equal((await rowsFor(moved.id)).length, 1);

  // Without a batch item: a person's start, nothing names a batch or an agent.
  const plain = await createAgent(server.id, "bc-plain", { runtime: "claude", machineId: source.id });
  const plainStarted = await start(plain.id);
  assert.ok("migration" in plainStarted);
  const [plainRow] = await rowsFor(plain.id);
  assert.equal(plainRow?.batchId, null);
  assert.equal(plainRow?.triggeredByAgentId, null);
  assert.equal(plainRow?.initiatedByUserId, owner!.id);

  // An agent with no source Computer is refused, never placed on the target.
  const unplaced = await createAgent(server.id, "bc-unplaced", { runtime: "claude", machineId: source.id });
  await db.update(agents).set({ machineId: null }).where(eq(agents.id, unplaced.id));
  const refused = await start(unplaced.id);
  assert.ok("failure" in refused);
  assert.equal(refused.failure.code, "AGENT_HAS_NO_SOURCE_MACHINE");
  assert.equal((await rowsFor(unplaced.id)).length, 0);

  // A caller's own check before anything is written (the executor's source check) answers first.
  const third = await createAgent(server.id, "bc-third", { runtime: "claude", machineId: source.id });
  const vetoed = await start(third.id, {
    beforeStart: async () => ({ status: 409, code: "MIGRATION_START_FAILED", error: "source changed" }),
  });
  assert.ok("failure" in vetoed);
  assert.equal(vetoed.failure.error, "source changed");
  assert.equal((await rowsFor(third.id)).length, 0);
});
