import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
  AGENT_MIGRATION_CAPABILITY,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrations, featureFlagRules, featureFlags, machines, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { bundleEncryptionOffered, startComputerMigrationForActor, type MigrationTransferProvisioner } from "./agentMigrationStart";

// Bundle encryption (#wg-agent-migration:#35 §4.2 step 1, §6.3): a start
// encrypts only when agent_migration_bundle_encryption is on for the server
// AND both Computers advertise migration:bundle-encryption-v1; the row keeps
// the decision (or why not) and both leases carry `bundleEncryption`.
// RED proof: drop the flag read in provisionComputerMigrationStart and the
// flag-off start is encrypted.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("a start encrypts only with the flag on and both Computers capable; the row says why not otherwise", async ({ app }) => {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: "enc-owner@slock.test", name: "enc-owner", displayName: "Encryption Owner",
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Encryption", "enc-srv", owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const now = new Date();
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner!.id, name, apiKeyHash: `${name}-hash`, runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: now,
  }).returning())[0]!;
  const source = await machine("enc-source");
  const capableTarget = await machine("enc-target");
  const oldTarget = await machine("enc-target-old");
  const capabilities: Record<string, string[]> = {
    [source.id]: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY],
    [capableTarget.id]: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY],
    [oldTarget.id]: [AGENT_MIGRATION_CAPABILITY],
  };
  const leases: Array<{ machineId: string; bundleEncryption: unknown }> = [];
  const orchestrator = {
    ...(app.app.get("agentOrchestrator") as Record<string, unknown>),
    getMachineStatus: async () => "online",
    getMachineMigrationTransport: async (machineId: string) => ({ capabilities: capabilities[machineId] ?? [] }),
    getMachineRuntimeDetection: async () => null,
    sendAgentMigrationTransportLease: async (machineId: string, message: { bundleEncryption?: unknown }) => {
      leases.push({ machineId, bundleEncryption: message.bundleEncryption });
    },
  } as unknown as AgentOrchestrator;
  const provisioner: MigrationTransferProvisioner = async () => ({
    provider: "object_store" as const, sessionId: `enc-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  });
  const start = async (name: string, targetMachineId: string) => {
    leases.length = 0;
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

  // The migration seeds the flag row off; off, it stays plaintext.
  const [seeded] = await db.select().from(featureFlags).where(eq(featureFlags.key, AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY));
  assert.deepEqual([seeded?.enabled, seeded?.killSwitch, seeded?.defaultEnabled, seeded?.randomizationUnit], [true, false, false, "server"]);
  const flagOff = await start("enc-flag-off", capableTarget.id);
  assert.deepEqual(flagOff.transportBundleEncryption, { scheme: "none", reason: "flag_off" });
  assert.deepEqual(leases.map((lease) => lease.bundleEncryption), [undefined, undefined]);

  await db.insert(featureFlagRules).values({
    id: randomUUID(), flagKey: AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id],
  });

  const encrypted = await start("enc-on", capableTarget.id);
  assert.deepEqual(encrypted.transportBundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  assert.deepEqual(
    leases.map((lease) => [lease.machineId, lease.bundleEncryption]).sort(),
    [[source.id, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME }], [capableTarget.id, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME }]].sort(),
    "both leases say so",
  );

  const oldTargetRow = await start("enc-old-target", oldTarget.id);
  assert.deepEqual(oldTargetRow.transportBundleEncryption, { scheme: "none", reason: "target_capability_missing" }, "phase 1: an older target falls back to plaintext, counted");
  assert.deepEqual(leases.map((lease) => lease.bundleEncryption), [undefined, undefined]);
});

// RED proof: fold a failed read into `flag_off` (as before) and flagUnavailable
// is false; log err.message raw and the query params reach the warning.
test("a failed flag read is plaintext, counted as flag_unavailable, and logged without the query's params", async () => {
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const failed = await bundleEncryptionOffered(randomUUID(), async () => {
      throw new Error("Failed query: select * from feature_flags where key = $1\nparams: agent_migration_bundle_encryption,secret-param");
    });
    assert.deepEqual(failed, { flagOn: false, flagUnavailable: true });
    const on = await bundleEncryptionOffered(randomUUID(), async () => ({ enabled: true }) as never);
    assert.deepEqual(on, { flagOn: true, flagUnavailable: false });
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify(warnings[0]).includes("secret-param"), "no raw error message in the log");
  assert.deepEqual(warnings[0]![1], { name: "DatabaseError", message: "Database query failed" });
});
