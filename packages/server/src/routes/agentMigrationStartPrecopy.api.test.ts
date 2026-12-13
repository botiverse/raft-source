import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY,
  AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
  AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrations, featureFlagRules, featureFlags, machines, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { startComputerMigrationForActor, type MigrationTransferProvisioner } from "./agentMigrationStart";

// Two-pass move (#wg-agent-migration:#32 §C8): a start offers precopy
// (precopy_deadline_at set) only when agent_migration_precopy_v0 is on for the
// server AND the source advertises source-precopy + source-drain AND the
// target advertises target-precopy. Anything else is today's single pass.
// RED proof: drop the flag read in provisionComputerMigrationStart and the
// flag-off start gets a deadline.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("a start offers the two-pass move only with the flag on and both Computers capable", async ({ app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: "precopy-owner@slock.test", name: "precopy-owner", displayName: "Precopy Owner",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Precopy", "precopy-srv", owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner!.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("pc-source");
  const capableTarget = await machine("pc-target");
  const oldTarget = await machine("pc-target-old");
  const capabilities: Record<string, string[]> = {
    [source.id]: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY, AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY],
    [capableTarget.id]: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY],
    [oldTarget.id]: [AGENT_MIGRATION_CAPABILITY],
  };
  const orchestrator = {
    ...(app.app.get("agentOrchestrator") as Record<string, unknown>),
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async (machineId: string) => ({ capabilities: capabilities[machineId] ?? [] }),
    getMachineRuntimeDetection: async () => null,
    sendAgentMigrationTransportLease: async () => {},
  } as unknown as AgentOrchestrator;
  const provisioner: MigrationTransferProvisioner = async () => ({
    provider: "object_store" as const, sessionId: `pc-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  });
  const start = async (name: string, targetMachineId: string) => {
    const agent = await createAgent(server.id, name, { runtime: "claude", machineId: source.id });
    const started = await startComputerMigrationForActor({
      serverId: server.id,
      initiatedByUserId: owner!.id,
      actorFence: { serverId: server.id, userId: owner!.id, capability: "migrateAgents" },
      agentId: agent.id,
      targetComputer: targetMachineId,
      orchestrator,
      io: undefined,
      provisioner,
      now: new Date(),
    });
    assert.ok(!("failure" in started), JSON.stringify(started));
    const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.agentId, agent.id));
    return row!;
  };

  const flagOff = await start("pc-flag-off", capableTarget.id);
  assert.equal(flagOff.precopyDeadlineAt, null, "flag off (no row): single pass");

  await db.insert(featureFlags)
    .values({ key: AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await db.insert(featureFlagRules).values({
    id: randomUUID(), flagKey: AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id],
  });

  const offered = await start("pc-offered", capableTarget.id);
  assert.ok(offered.precopyDeadlineAt, "flag on, both capable: offered");
  assert.ok(offered.prepDeadlineAt.getTime() > offered.precopyDeadlineAt!.getTime(), "prep runs past the pass-1 budget");

  const oldTargetRow = await start("pc-old-target", oldTarget.id);
  assert.equal(oldTargetRow.precopyDeadlineAt, null, "a target without target-precopy: single pass");
});
