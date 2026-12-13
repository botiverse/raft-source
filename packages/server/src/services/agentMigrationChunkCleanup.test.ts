import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agentMigrationChunkReceipts, agentMigrationPrecopyChunkReceipts, agentMigrations, agents, durableTasks, machines, servers, users } from "../db/schema";
import {
  AGENT_MIGRATION_CHUNK_URL_GRACE_MS,
  agentMigrationChunkCleanupDecision,
  agentMigrationChunkCleanupRegistry,
  runAgentMigrationChunkCleanup,
} from "./agentMigrationChunkCleanup";
import { AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS, agentMigrationChunkCleanupSpec } from "./agentMigrationChunkCleanupTask";
import {
  AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS,
  beginAgentMigrationProvisioning,
  precopyChunkStorageKey,
  reprovisionAgentMigrationTransport,
  resumableChunkStorageKey,
  type AgentMigrationRow,
} from "./agentMigrationService";
import { claimExpiredDurableTasks, DurableTaskDeferral, runDurableTask } from "./durableTasks";
import type { StorageBackend } from "./storageService";
import {
  enqueueAgentMigrationAbortedReceipt,
  enqueueAgentMigrationCompletedReceipt,
  enqueueAgentMigrationFailedReceipt,
} from "./agentMigrationReceiptService";

const t0 = new Date("2099-07-05T14:00:00.000Z");
const LEASE_MS = 60 * 60 * 1000;
const at = (ms: number) => new Date(t0.getTime() + ms);
const keepLease = { extendLease: async () => true };

async function seed() {
  const db = getDb();
  const [user] = await db.insert(users).values({
    email: "chunk-cleanup-owner@example.com", name: "chunk-cleanup-owner", passwordHash: "hash", emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({ name: "Chunk Cleanup", slug: "chunk-cleanup", ownerId: user!.id }).returning();
  const [source] = await db.insert(machines).values({ serverId: server!.id, userId: user!.id, name: "source", apiKeyHash: "hash-s" }).returning();
  const [target] = await db.insert(machines).values({ serverId: server!.id, userId: user!.id, name: "target", apiKeyHash: "hash-t" }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id, name: "cleanup-agent", status: "active", sessionId: "native", runtime: "codex",
    model: "gpt-5.3-codex", executionMode: "byoc", machineId: source!.id,
  }).returning();
  return { agent: agent!, target: target! };
}

async function begin() {
  const { agent, target } = await seed();
  return await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: target.id,
    now: t0,
    transportSessionId: "session-original",
    transportLeaseMs: LEASE_MS,
    transportMaxBytes: 10_000,
  });
}

async function addReceipts(migrationId: string, generation: string, leaseId: string, count: number) {
  await getDb().insert(agentMigrationChunkReceipts).values(Array.from({ length: count }, (_, chunkIndex) => ({
    migrationId, transportGeneration: generation, leaseId, chunkIndex, sizeBytes: 1, sha256: "a".repeat(64),
  })));
}

/** Ends the migration with the receipt a terminal row must carry (require_agent_migration_completed_receipt). */
async function setState(migrationId: string, state: "completed" | "failed" | "aborted") {
  await getDb().transaction(async (tx) => {
    const [ended] = await tx.update(agentMigrations)
      .set({ state, ...(state === "failed" ? { failureReason: "MIGRATION_TRANSPORT_LOST" } : {}), ...(state === "aborted" ? { abortReason: "test" } : {}) })
      .where(eq(agentMigrations.id, migrationId))
      .returning();
    const now = new Date();
    if (state === "completed") await enqueueAgentMigrationCompletedReceipt(tx, ended!, now);
    else if (state === "failed") await enqueueAgentMigrationFailedReceipt(tx, ended!, now);
    else await enqueueAgentMigrationAbortedReceipt(tx, ended!, now);
  });
}

function recordingStorage(options: { failOn?: string } = {}) {
  const deleted: string[] = [];
  const storage = {
    async delete(key: string) {
      if (key === options.failOn) throw new Error("R2 503");
      deleted.push(key);
    },
  } as unknown as StorageBackend;
  return { storage, deleted };
}

function row(state: AgentMigrationRow["state"], transportExpiresAt: Date | null) {
  return { id: "m", state, transportSessionId: "s", transportGeneration: "g", transportExpiresAt };
}

test("when each state deletes: running waits, completed deletes at once and sweeps after the URLs died, the others wait for them", () => {
  const expiry = at(LEASE_MS);
  const urlsDead = expiry.getTime() + AGENT_MIGRATION_CHUNK_URL_GRACE_MS;
  for (const state of ["provisioning", "prep", "ready", "in_transit", "arriving", "starting", "cancel_requested_pre_flip", "cancel_requested_post_flip"] as const) {
    assert.deepEqual(agentMigrationChunkCleanupDecision(row(state, expiry), at(LEASE_MS * 10)),
      { action: "wait", delayMs: AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS, reason: "migration_active" }, state);
  }
  const early = at(10 * 60_000);
  assert.deepEqual(agentMigrationChunkCleanupDecision(row("completed", expiry), early),
    { action: "delete", sweepAgainInMs: urlsDead - early.getTime() });
  assert.deepEqual(agentMigrationChunkCleanupDecision(row("completed", expiry), new Date(urlsDead)),
    { action: "delete", sweepAgainInMs: null });
  for (const state of ["canceled_pre_flip", "canceled_post_flip", "aborted", "failed"] as const) {
    assert.deepEqual(agentMigrationChunkCleanupDecision(row(state, expiry), early),
      { action: "wait", delayMs: urlsDead - early.getTime(), reason: "transport_urls_live" }, state);
    assert.deepEqual(agentMigrationChunkCleanupDecision(row(state, expiry), new Date(urlsDead)),
      { action: "delete", sweepAgainInMs: null }, state);
  }
  // No lease expiry recorded: nothing can hold a URL, so delete at once and never sweep again.
  for (const state of ["canceled_pre_flip", "canceled_post_flip", "aborted", "failed", "completed"] as const) {
    assert.deepEqual(agentMigrationChunkCleanupDecision(row(state, null), early), { action: "delete", sweepAgainInMs: null }, state);
  }
});

test("creating a migration writes its one cleanup task, unclaimed and first due after one poll interval", async ({ db }) => {
  const { migration } = await begin();
  const tasks = await getDb().select().from(durableTasks).where(eq(durableTasks.kind, agentMigrationChunkCleanupSpec.kind));
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0]!.payload, { migrationId: migration.id });
  assert.equal(tasks[0]!.state, "open");
  assert.equal(tasks[0]!.claimedBy, null);
  assert.equal(tasks[0]!.leaseUntil.getTime(), t0.getTime() + AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS);
});

test("a running migration only defers its task, spending no attempt", async ({ db }) => {
  await begin();
  const due = at(AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS);
  const [claim] = await claimExpiredDurableTasks({ workerId: "r", registry: agentMigrationChunkCleanupRegistry, now: due });
  assert.ok(claim);
  assert.equal(await runDurableTask(claim, agentMigrationChunkCleanupRegistry, { clock: () => due }), "deferred");
  const [task] = await getDb().select().from(durableTasks).where(eq(durableTasks.id, claim.task.id));
  assert.equal(task!.state, "open");
  assert.equal(task!.maxAttempts - task!.attempts, claim.task.maxAttempts - claim.attempt + 1);
  assert.equal(task!.leaseUntil.getTime(), due.getTime() + AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS);
  assert.equal(task!.lastError, "AGENT_MIGRATION_CHUNK_CLEANUP_WAIT_MIGRATION_ACTIVE");
});

test("a failed migration's chunks of every generation are deleted by their exact keys once its URLs expired", async ({ db }) => {
  const provisioned = await begin();
  const migrationId = provisioned.migration.id;
  const oldGeneration = provisioned.migration.transportGeneration!;
  await addReceipts(migrationId, oldGeneration, provisioned.migration.transportLeaseId!, 3);
  const rotated = await reprovisionAgentMigrationTransport({
    migrationId,
    expectedTransportGeneration: oldGeneration,
    provision: { provider: "object_store", sessionId: "session-rotated", leaseMs: LEASE_MS, maxBytes: 10_000 },
    now: at(AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS + 1_000),
  });
  assert.ok(rotated);
  const newGeneration = rotated.migration.transportGeneration!;
  await addReceipts(migrationId, newGeneration, rotated.migration.transportLeaseId!, 2);
  await setState(migrationId, "failed");

  const { storage, deleted } = recordingStorage();
  const beforeExpiry = rotated.migration.transportExpiresAt!.getTime();
  await assert.rejects(
    runAgentMigrationChunkCleanup({ migrationId }, keepLease, { storage, now: () => new Date(beforeExpiry) }),
    (error: unknown) => error instanceof DurableTaskDeferral && error.delayMs === AGENT_MIGRATION_CHUNK_URL_GRACE_MS,
  );
  assert.deepEqual(deleted, [], "nothing deleted while a URL may still be live");

  await runAgentMigrationChunkCleanup({ migrationId }, keepLease, {
    storage, now: () => new Date(beforeExpiry + AGENT_MIGRATION_CHUNK_URL_GRACE_MS),
  });
  const expected = [
    ...[0, 1, 2].map((index) => resumableChunkStorageKey("session-original", oldGeneration, index)),
    ...[0, 1].map((index) => resumableChunkStorageKey("session-rotated", newGeneration, index)),
  ];
  assert.deepEqual([...deleted].sort(), [...expected].sort());
});

// Two-pass move (#wg-agent-migration:#32 §00.6 (2)): pass 1's chunks live in
// their own receipts table and `/precopy/` keys, and go with the migration's
// other chunks, every generation. RED proof: drop the precopy read in
// agentMigrationChunkObjectKeys and the five pass-1 keys stay in the bucket.
test("a migration's pass-1 chunks are deleted with its pass-2 chunks, by their /precopy/ keys, every generation", async ({ db }) => {
  const provisioned = await begin();
  const migrationId = provisioned.migration.id;
  const oldGeneration = provisioned.migration.transportGeneration!;
  const addPrecopy = async (generation: string, leaseId: string, count: number) => {
    await getDb().insert(agentMigrationPrecopyChunkReceipts).values(Array.from({ length: count }, (_, chunkIndex) => ({
      migrationId, transportGeneration: generation, leaseId, chunkIndex, sizeBytes: 1, sha256: "b".repeat(64),
    })));
  };
  await addPrecopy(oldGeneration, provisioned.migration.transportLeaseId!, 3);
  const rotated = await reprovisionAgentMigrationTransport({
    migrationId,
    expectedTransportGeneration: oldGeneration,
    provision: { provider: "object_store", sessionId: "session-rotated", leaseMs: LEASE_MS, maxBytes: 10_000 },
    now: at(AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS + 1_000),
  });
  assert.ok(rotated);
  const newGeneration = rotated.migration.transportGeneration!;
  await addPrecopy(newGeneration, rotated.migration.transportLeaseId!, 2);
  await addReceipts(migrationId, newGeneration, rotated.migration.transportLeaseId!, 1);
  await setState(migrationId, "aborted");

  const { storage, deleted } = recordingStorage();
  await runAgentMigrationChunkCleanup({ migrationId }, keepLease, {
    storage, now: () => new Date(rotated.migration.transportExpiresAt!.getTime() + AGENT_MIGRATION_CHUNK_URL_GRACE_MS),
  });
  const expected = [
    ...[0, 1, 2].map((index) => precopyChunkStorageKey("session-original", oldGeneration, index)),
    ...[0, 1].map((index) => precopyChunkStorageKey("session-rotated", newGeneration, index)),
    resumableChunkStorageKey("session-rotated", newGeneration, 0),
  ];
  assert.deepEqual([...deleted].sort(), [...expected].sort());
  assert.match(precopyChunkStorageKey("s", "g", 7), /^agent-migrations\/s\/resumable\/[0-9a-f]{24}\/precopy\/chunks\/7$/);
  assert.notEqual(precopyChunkStorageKey("s", "g", 0), resumableChunkStorageKey("s", "g", 0), "the two passes never share a key");
});

test("a completed migration is deleted at once, then swept once more after its URLs expired", async ({ db }) => {
  const provisioned = await begin();
  const migrationId = provisioned.migration.id;
  await addReceipts(migrationId, provisioned.migration.transportGeneration!, "session-original", 2);
  await setState(migrationId, "completed");
  const { storage, deleted } = recordingStorage();
  const urlsDead = provisioned.migration.transportExpiresAt!.getTime() + AGENT_MIGRATION_CHUNK_URL_GRACE_MS;
  await assert.rejects(
    runAgentMigrationChunkCleanup({ migrationId }, keepLease, { storage, now: () => at(60_000) }),
    (error: unknown) => error instanceof DurableTaskDeferral
      && error.reason === "AGENT_MIGRATION_CHUNK_CLEANUP_WAIT_FINAL_SWEEP"
      && error.delayMs === urlsDead - at(60_000).getTime(),
  );
  assert.equal(deleted.length, 2);
  await runAgentMigrationChunkCleanup({ migrationId }, keepLease, { storage, now: () => new Date(urlsDead) });
  assert.equal(deleted.length, 4, "the sweep deletes the same keys again (idempotent)");
});

test("a storage error fails the attempt (retried) and a fenced-out run stops between batches", async ({ db }) => {
  const provisioned = await begin();
  const migrationId = provisioned.migration.id;
  const generation = provisioned.migration.transportGeneration!;
  await addReceipts(migrationId, generation, "session-original", 130);
  await setState(migrationId, "aborted");
  const later = () => new Date(provisioned.migration.transportExpiresAt!.getTime() + AGENT_MIGRATION_CHUNK_URL_GRACE_MS);

  const failing = recordingStorage({ failOn: resumableChunkStorageKey("session-original", generation, 5) });
  await assert.rejects(runAgentMigrationChunkCleanup({ migrationId }, keepLease, { storage: failing.storage, now: later }), /R2 503/);

  const fenced = recordingStorage();
  await runAgentMigrationChunkCleanup({ migrationId }, { extendLease: async () => false }, { storage: fenced.storage, now: later });
  assert.equal(fenced.deleted.length, 64, "one batch, then it stops");
});

test("a migration row that is gone (agent deleted) ends the task without touching storage", async ({ db }) => {
  const { storage, deleted } = recordingStorage();
  await runAgentMigrationChunkCleanup({ migrationId: "00000000-0000-4000-8000-000000000000" }, keepLease, { storage, now: () => t0 });
  assert.deepEqual(deleted, []);
});
