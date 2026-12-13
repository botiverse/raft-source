import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import {
  AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
  AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS,
  AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS,
  AGENT_MIGRATION_PRECOPY_BUDGET_MS,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  BasicTracer,
  MAX_AGENT_MIGRATION_TRANSPORT_BYTES,
  MemoryTraceSink,
  type AgentMigrationControlManifest,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import { eq, sql } from "drizzle-orm";
import { createAgentMigrationBundleSealer, generateAgentMigrationTargetKeyPair } from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { getDb } from "../db/index";
import {
  agentMigrationChunkReceipts,
  agentMigrationHostedTargets,
  agentMigrationPrecopyChunkReceipts,
  agentMigrationReceiptChannels,
  agentMigrationReceiptOutbox,
  agentMigrations,
  agentRuntimeProfiles,
  agents,
  channelAgents,
  channels,
  machines,
  servers,
  users,
} from "../db/schema";
import {
  AGENT_MIGRATION_AUTO_START_LEASE_MS,
  AGENT_MIGRATION_MAX_DURATION_MS,
  AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS,
  AGENT_MIGRATION_AUTO_START_REMEDIATION_WINDOW_MS,
  AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS,
  DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES,
  agentMigrationGeneration,
  agentMigrationTransportLostCode,
  beginAgentMigrationProvisioning,
  buildAgentMigrationCancellationDeliveries,
  claimAgentMigrationAutoStartRemediation,
  claimAgentMigrationCancellationCleanup,
  completeAgentMigrationResumableUpload,
  completeAgentMigrationAutoStart,
  agentMigrationCompletedTraceAttrs,
  agentMigrationMoveTimes,
  agentMigrationQueueStartedAt,
  agentMigrationPrecopyDelivers,
  getAgentMigrationDeliveryGated,
  getAgentMigrationDeliveryGates,
  getAgentMigrationGateActive,
  recordAgentMigrationPrecopyBegin,
  recordAgentMigrationPrecopyEnd,
  closeAgentMigrationPrecopyForSinglePassSource,
  closeAgentMigrationPrecopyBeginTimeout,
  agentMigrationPrecopyBeginTimedOutAt,
  AgentMigrationPrecopyClosedError,
  sourceDrainUntil,
  prepareAgentMigrationPrecopyStreamedChunk,
  recordAgentMigrationPrecopyChunkReceipt,
  registerAgentMigrationPrecopyControlManifest,
  getAgentMigrationPrecopyControl,
  planAgentMigrationPrecopyChunkDownloads,
  completeAgentMigrationPrecopyUpload,
  recordAgentMigrationPrecopyTargetStaged,
  recordAgentMigrationPrecopyTargetFailed,
  requestAgentMigrationPrecopyRetransmit,
  getAgentMigrationPrecopyRetransmitRequest,
  prepareAgentMigrationPrecopyRetransmitChunk,
  completeAgentMigrationPrecopyRetransmit,
  getAgentMigrationPrecopyRetransmit,
  recordAgentMigrationCompletedTrace,
  ACTIVE_AGENT_MIGRATION_STATES,
  isAutoStartFailedAfterArrival,
  createAgentMigrationLifecycleEvent,
  evaluateAgentMigrationTransferLeaseReady,
  getActiveAgentMigration,
  getAgentMigrationGateStatus,
  getLatestAgentMigration,
  markAgentMigrationTargetImportArrived,
  markAgentMigrationTransportLostForComputer,
  planZenMigratingDelivery,
  getAgentMigrationResumableControl,
  planAgentMigrationChunkTransfers,
  projectAgentMigrationUpdatedPayload,
  provisionAgentMigrationObjectStoreTransfer,
  getAgentMigrationTransferProgress,
  recordAgentMigrationChunkReceipt,
  recordAgentMigrationSourceWorkspaceArchived,
  recordAgentMigrationSourceBuildProgress,
  recordAgentMigrationSourceQuiesced,
  sourceBuildProgressOf,
  sourceDrainOf,
  recordAgentMigrationAutoStartFailure,
  requestAgentMigrationCancellation,
  acknowledgeAgentMigrationCancellation,
  prepareAgentMigrationStreamedChunk,
  registerAgentMigrationControlManifest,
  sweepElapsedAgentMigrationDeadline,
  AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_ATTEMPTS,
  claimAgentMigrationSourceArchiveRetry,
  recordAgentMigrationSourceArchiveAttemptFailed,
  recordAgentMigrationSourceWorkspaceArchivedById,
  AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS,
  reprovisionAgentMigrationTransport,
  reissueAgentMigrationTargetLease,
  registerAgentMigrationTargetKey,
  getAgentMigrationTargetKey,
  decideAgentMigrationBundleEncryption,
  agentMigrationBundleEncrypted,
  agentMigrationLostRunRecovery,
  isComputerTargetMigration,
  requireComputerTarget,
} from "./agentMigrationService";
import {
  beginTestAgentMigration,
  flipTestAgentMigration,
  markTestAgentMigrationReady,
  startTestAgentMigrationTransfer,
} from "../test/agentMigrationFixture";
import {
  drainAgentMigrationRemediation,
  startAgentMigrationRemediationWorker,
} from "./agentMigrationRemediationWorker";
import { AgentOrchestrator } from "./agentOrchestrator";
import { createMessage, deliverMessageToAgent } from "./messageService";
import type { ReplicaStateStore } from "./replicaStateStore";


afterEach(async () => {
  vi.useRealTimers();
  await closeTestDatabase();
});

const TEST_TRANSFER_SUMMARY = {
  includedFileCount: 2,
  includedBytes: 128,
  excludedRegenerableCount: 4,
  excludedRegenerableByCategory: {
    thirdPartyDependencies: 1,
    caches: 1,
    buildArtifacts: 1,
    otherRegenerable: 1,
  },
  keyWorkspaceEntries: {
    memoryMdPresent: true,
    notesPresent: true,
  },
} as const;

type MigrationSnapshot = Pick<typeof agentMigrations.$inferSelect,
  | "state"
  | "revision"
  | "failureReason"
  | "autoStartFailureStage"
  | "autoStartFailureCode"
  | "autoStartRetryAttempts"
  | "autoStartRetryDeadlineAt"
  | "autoStartLastRetryAt"
  | "autoStartRemediationLeaseId"
  | "autoStartRemediationLeaseExpiresAt"
  | "cancelDispatchAttempts"
  | "cancelLastDispatchAt"
  | "cancelAttentionDeadlineAt"
  | "cancelCleanupLeaseId"
  | "cancelCleanupLeaseExpiresAt"
  | "updatedAt"
  | "completedAt"
  | "transportTeardownAt"
>;

function migrationSnapshot(row: typeof agentMigrations.$inferSelect): MigrationSnapshot {
  return {
    state: row.state,
    revision: row.revision,
    failureReason: row.failureReason,
    autoStartFailureStage: row.autoStartFailureStage,
    autoStartFailureCode: row.autoStartFailureCode,
    autoStartRetryAttempts: row.autoStartRetryAttempts,
    autoStartRetryDeadlineAt: row.autoStartRetryDeadlineAt,
    autoStartLastRetryAt: row.autoStartLastRetryAt,
    autoStartRemediationLeaseId: row.autoStartRemediationLeaseId,
    autoStartRemediationLeaseExpiresAt: row.autoStartRemediationLeaseExpiresAt,
    cancelDispatchAttempts: row.cancelDispatchAttempts,
    cancelLastDispatchAt: row.cancelLastDispatchAt,
    cancelAttentionDeadlineAt: row.cancelAttentionDeadlineAt,
    cancelCleanupLeaseId: row.cancelCleanupLeaseId,
    cancelCleanupLeaseExpiresAt: row.cancelCleanupLeaseExpiresAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
    transportTeardownAt: row.transportTeardownAt,
  };
}

function fakeIo() {
  return { to: () => ({ emit: () => {} }) };
}

function makeFakeMachineWs() {
  return {
    readyState: 1,
    send: () => {},
    close() {
      this.readyState = 3;
    },
    terminate() {
      this.readyState = 3;
    },
  };
}

function makeAvailableReplicaStateStore(): ReplicaStateStore {
  let statusVersion = 0;

  return {
    isAvailable: () => true,
    registerMachineReplica: async () => "test-generation",
    restoreMachineReplicaGeneration: async () => {},
    unregisterMachineReplica: async () => {},
    refreshMachineReplica: async () => {},
    hasMachineReplica: async () => true,
    getMachineReplicaOwner: async () => "test-replica",
    bumpMachineStatusVersion: async () => {
      statusVersion += 1;
      return statusVersion;
    },
    getMachineStatusVersion: async () => statusVersion,
    acquireWakeLock: async () => true,
    releaseWakeLock: async () => {},
    setAgentActivity: async () => {},
    getAgentActivity: async () => null,
    getWakeCrashLoopState: async () => null,
    compareAndSetWakeCrashLoopState: async () => true,
    setAgentRuntimeError: async () => {},
    getAgentRuntimeError: async () => null,
    setAgentContextViewAvailability: async () => {},
    getAgentContextViewAvailability: async () => null,
    clearAgentContextViewAvailability: async () => {},
    setMachineMeta: async () => {},
    getMachineMeta: async () => null,
    clearMachineMeta: async () => {},
  };
}

class TestAgentOrchestrator extends AgentOrchestrator {
  readonly deliverMessageCalls: string[] = [];

  constructor() {
    super(makeAvailableReplicaStateStore());
  }

  override deliverMessage(
    agentId: Parameters<AgentOrchestrator["deliverMessage"]>[0],
    message: Parameters<AgentOrchestrator["deliverMessage"]>[1],
    options: Parameters<AgentOrchestrator["deliverMessage"]>[2] = {},
  ): ReturnType<AgentOrchestrator["deliverMessage"]> {
    assert.ok(message.message_id);
    this.deliverMessageCalls.push(message.message_id);
    return super.deliverMessage(agentId, message, options);
  }

  protected override async sendAgentDeliveryWithAckRetry(
    _machineId: string,
    _msg: Extract<ServerToMachineMessage, { type: "agent:deliver" }>,
    _errorContext: string,
  ): Promise<boolean> {
    return true;
  }
}

/** Whether ordinary deliveries to the agent are queued behind its active migration. */
async function zenMigrating(agentId: string, now?: Date): Promise<boolean> {
  const migration = await getActiveAgentMigration(agentId, getDb(), now);
  return planZenMigratingDelivery({ migration, now }).action === "queue";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function seedMigrationFixture() {
  const db = getDb();
  const [user] = await db.insert(users).values({
    id: "11111111-1111-1111-1111-111111111111",
    email: "migration-owner@example.com",
    name: "migration-owner",
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({
    id: "22222222-2222-2222-2222-222222222222",
    name: "Migration Server",
    slug: "migration-server",
    ownerId: user.id,
  }).returning();
  const [sourceMachine] = await db.insert(machines).values({
    id: "33333333-3333-3333-3333-333333333333",
    serverId: server.id,
    userId: user.id,
    name: "source-mac",
    apiKeyHash: "hash-source",
  }).returning();
  const [targetMachine] = await db.insert(machines).values({
    id: "44444444-4444-4444-4444-444444444444",
    serverId: server.id,
    userId: user.id,
    name: "target-mac",
    apiKeyHash: "hash-target",
  }).returning();
  const [agent] = await db.insert(agents).values({
    id: "55555555-5555-5555-5555-555555555555",
    serverId: server.id,
    name: "migration-agent",
    status: "active",
    sessionId: "source-native-session",
    runtime: "codex",
    model: "gpt-5.3-codex",
    executionMode: "byoc",
    machineId: sourceMachine.id,
  }).returning();
  return { user, server, sourceMachine, targetMachine, agent };
}

test("progress slides the transfer and arrival deadlines, never past six hours from creation", async ({ db }) => {
  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T17:00:00.000Z");
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const minutes = (count: number) => count * 60 * 1000;
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-deadline-slide",
  });
  // The lease outlives the longest migration; the deadlines stop a stalled one.
  assert.equal(provisioned.migration.transportExpiresAt?.getTime(), at(AGENT_MIGRATION_MAX_DURATION_MS).getTime());
  assert.equal(provisioned.migration.transferDeadlineAt.getTime(), at(minutes(60)).getTime());
  const arrivalWindow = provisioned.migration.arrivalDeadlineAt.getTime() - provisioned.migration.transferDeadlineAt.getTime();
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const generation = provisioned.source.message.transportGeneration!;
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1",
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      sourceRuntimeState: "stopped",
      stoppedAt: at(1_000).toISOString(),
      actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1",
      expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(1_000),
  });
  let files = 0;
  const progressAt = async (ms: number) => {
    files += 1;
    const result = await recordAgentMigrationSourceBuildProgress({
      ...sourceActor,
      report: { migrationGeneration: generation, phase: "packing", files, bytes: files },
      now: at(ms),
    });
    assert.equal(result.advanced, true);
    return result.migration;
  };

  const early = await progressAt(minutes(20));
  assert.equal(early.transferDeadlineAt.getTime(), at(minutes(60)).getTime(), "progress never shortens the transfer deadline");
  const late = await progressAt(minutes(55));
  assert.equal(late.transferDeadlineAt.getTime(), at(minutes(85)).getTime(), "one transfer idle window after progress");
  assert.equal(late.arrivalDeadlineAt.getTime() - late.transferDeadlineAt.getTime(), arrivalWindow);
  assert.equal(late.prepDeadlineAt.getTime(), at(minutes(65)).getTime());
  assert.equal(late.revision, early.revision, "sliding deadlines does not bump revision");

  const nearCap = await progressAt(minutes(5 * 60 + 45));
  assert.equal(nearCap.transferDeadlineAt.getTime(), at(AGENT_MIGRATION_MAX_DURATION_MS).getTime(), "capped six hours after creation");
  assert.equal(nearCap.arrivalDeadlineAt.getTime() - nearCap.transferDeadlineAt.getTime(), arrivalWindow);
  const atCap = await progressAt(minutes(5 * 60 + 55));
  assert.equal(atCap.transferDeadlineAt.getTime(), at(AGENT_MIGRATION_MAX_DURATION_MS).getTime());
  assert.equal(atCap.prepDeadlineAt.getTime(), at(AGENT_MIGRATION_MAX_DURATION_MS).getTime(), "prep never outlasts the transfer deadline");
});

test("contract-v1 begin is rejected before migration or receipt-surface mutation", async ({ db: database }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const db = getDb();
  const before = {
    migrations: Number((await db.select({ count: sql`count(*)` }).from(agentMigrations))[0]?.count),
    channels: Number((await db.select({ count: sql`count(*)` }).from(channels))[0]?.count),
    receipts: Number((await db.select({ count: sql`count(*)` }).from(agentMigrationReceiptChannels))[0]?.count),
  };

  await assert.rejects(
    db.insert(agentMigrations).values({
      serverId: server.id,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      targetMachineId: targetMachine.id,
      sourceMachineNameSnapshot: sourceMachine.name,
      targetMachineNameSnapshot: targetMachine.name,
      state: "prep",
      supportRef: "mig_contract_v1_rejected",
      contractVersion: 1,
      grantKey: "contract-v1-rejected",
      prepDeadlineAt: new Date("2026-07-21T01:00:00.000Z"),
      transferDeadlineAt: new Date("2026-07-21T02:00:00.000Z"),
      arrivalDeadlineAt: new Date("2026-07-21T03:00:00.000Z"),
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      error.cause.message.includes(
        "agent_migrations_receipt_contract_version_check",
      ),
  );

  assert.deepEqual({
    migrations: Number((await db.select({ count: sql`count(*)` }).from(agentMigrations))[0]?.count),
    channels: Number((await db.select({ count: sql`count(*)` }).from(channels))[0]?.count),
    receipts: Number((await db.select({ count: sql`count(*)` }).from(agentMigrationReceiptChannels))[0]?.count),
  }, before);
});

async function completeArrivingMigration(input: {
  migrationId: string;
  agentId: string;
  targetMachineId: string;
  initiatedByUserId: string;
  reportPath?: string;
  reportSha256?: string;
  now: Date;
}) {
  const db = getDb();
  const [migration] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId));
  assert.ok(migration);
  await db.update(agentMigrations).set({
    initiatedByUserId: input.initiatedByUserId,
    transferSummary: TEST_TRANSFER_SUMMARY,
  }).where(eq(agentMigrations.id, migration.id));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: input.migrationId,
    migrationGeneration: agentMigrationGeneration(migration),
    serverId: migration.serverId,
    targetMachineId: input.targetMachineId,
    now: input.now,
  });
  const arrival = await markAgentMigrationTargetImportArrived({
    migrationId: input.migrationId,
    migrationGeneration: archived.migrationGeneration,
    serverId: migration.serverId,
    targetMachineId: input.targetMachineId,
    reportPath: input.reportPath,
    reportSha256: input.reportSha256,
    now: input.now,
  });
  assert.equal(arrival.migration.state, "starting");
  return await completeAgentMigrationAutoStart({
    migrationId: input.migrationId,
    agentId: input.agentId,
    targetMachineId: input.targetMachineId,
    now: input.now,
  });
}

async function seedAutoStartFailedMigration(input: {
  now?: Date;
  stage?: "orchestrator" | "start_agent";
  code?: "orchestrator_unavailable" | "start_not_dispatched" | "start_threw";
} = {}) {
  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const startedAt = input.now ?? new Date("2026-07-05T14:00:00.000Z");
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: startedAt,
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date(startedAt.getTime() + 60_000) });
  await startTestAgentMigrationTransfer(migration.id, new Date(startedAt.getTime() + 120_000));
  const arriving = await flipTestAgentMigration(migration.id, new Date(startedAt.getTime() + 180_000));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: migration.id,
    migrationGeneration: agentMigrationGeneration(arriving),
    serverId: server.id,
    targetMachineId: targetMachine.id,
    now: new Date(startedAt.getTime() + 210_000),
  });
  await markAgentMigrationTargetImportArrived({
    migrationId: migration.id,
    migrationGeneration: archived.migrationGeneration,
    serverId: server.id,
    targetMachineId: targetMachine.id,
    now: new Date(startedAt.getTime() + 240_000),
  });
  const failed = await recordAgentMigrationAutoStartFailure({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    stage: input.stage ?? "start_agent",
    code: input.code ?? "start_not_dispatched",
    now: new Date(startedAt.getTime() + 241_000),
  });
  return { user, server, sourceMachine, targetMachine, agent, migration: failed };
}

test("a daemon's own summary failing validation is reported as such, not as a lost connection", async () => {
  // Kirby's prod message (Computer 1.0.59), as the route stores it.
  const zod = '[\n  {\n    "origin": "number",\n    "code": "too_big",\n    "maximum": 1000000,\n    "inclusive": true,\n    "path": [\n      "excludedIgnored",\n      "fileCount"\n    ]';
  assert.deepEqual(
    agentMigrationTransportLostCode({ code: "MIGRATION_TRANSPORT_LOST", detailCode: "JS_ZodError", message: zod }),
    { failureReason: "MIGRATION_TRANSFER_SUMMARY_INVALID", transportErrorCode: "MIGRATION_TRANSFER_SUMMARY_INVALID" },
  );
  // Any other ZodError, or a summary field named by a different error, keeps today's codes.
  assert.deepEqual(
    agentMigrationTransportLostCode({ code: "MIGRATION_TRANSPORT_LOST", detailCode: "JS_ZodError", message: '"path": ["chunks", 0, "sha256"]' }),
    { failureReason: "MIGRATION_TRANSPORT_LOST", transportErrorCode: "JS_ZodError" },
  );
  assert.deepEqual(
    agentMigrationTransportLostCode({ code: "MIGRATION_TRANSPORT_LOST", detailCode: "FETCH_ECONNRESET", message: zod }),
    { failureReason: "MIGRATION_TRANSPORT_LOST", transportErrorCode: "FETCH_ECONNRESET" },
  );
  assert.deepEqual(
    agentMigrationTransportLostCode({ code: "MIGRATION_OBJECT_STORE_UNREACHABLE" }),
    { failureReason: "MIGRATION_OBJECT_STORE_UNREACHABLE", transportErrorCode: "MIGRATION_OBJECT_STORE_UNREACHABLE" },
  );
});

test("a source that could not write the user's ignore additions keeps its code and reason", () => {
  assert.deepEqual(
    agentMigrationTransportLostCode({ code: "MIGRATION_USER_IGNORE_WRITE_FAILED", detailCode: "MIGRATION_USER_IGNORE_WRITE_FAILED:symlink" }),
    { failureReason: "MIGRATION_USER_IGNORE_WRITE_FAILED", transportErrorCode: "MIGRATION_USER_IGNORE_WRITE_FAILED:symlink" },
  );
});

test("object-store transfer provisioner presigns no whole-bundle URL", async () => {
  const calls: Array<{ kind: string; key: string; expiresIn?: number }> = [];
  const storage = {
    put: async () => undefined,
    get: async () => {
      throw new Error("not used");
    },
    delete: async () => undefined,
    getPresignedPutUrl: async (key: string, options?: { expiresIn?: number }) => {
      calls.push({ kind: "put", key, expiresIn: options?.expiresIn });
      return `https://r2.example.test/${key}?put=1`;
    },
    getPresignedUrl: async (key: string, options?: { expiresIn?: number }) => {
      calls.push({ kind: "get", key, expiresIn: options?.expiresIn });
      return `https://r2.example.test/${key}?get=1`;
    },
  };

  const provision = await provisionAgentMigrationObjectStoreTransfer({
    sessionId: "session-test",
    leaseMs: 120_000,
    maxBytes: 4096,
    storage,
  });
  assert.equal(provision.provider, "object_store");
  assert.equal(provision.sessionId, "session-test");
  assert.equal(provision.maxBytes, 4096);
  assert.deepEqual(calls, [], "chunks are presigned per transfer");
});

test("object-store transfer provisioner defaults to the 10 GiB compressed-bundle cap", async () => {
  const storage = {
    put: async () => undefined,
    get: async () => {
      throw new Error("not used");
    },
    delete: async () => undefined,
    getPresignedPutUrl: async () => "https://r2.example.test/default-cap?put=1",
    getPresignedUrl: async () => "https://r2.example.test/default-cap?get=1",
  };

  const provision = await provisionAgentMigrationObjectStoreTransfer({
    sessionId: "session-default-cap",
    storage,
  });
  assert.equal(DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES, MAX_AGENT_MIGRATION_TRANSPORT_BYTES);
  assert.equal(provision.maxBytes, DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES);
});

test("resumable migration persists the source fence and plans only chunks missing for each side", async ({ db }) => {

  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-resumable",
    transportLeaseMs: 60 * 60 * 1000,
    transportMaxBytes: 10_000,
  });
  const generation = provisioned.source.message.transportGeneration!;
  const leaseId = provisioned.source.message.leaseId!;
  const expectedRevision = provisioned.source.message.expectedMigrationRevision!;
  assert.equal(expectedRevision, provisioned.migration.transportExpectedMigrationRevision);
  const control: AgentMigrationControlManifest = {
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity: {
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      leaseId,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      targetMachineId: targetMachine.id,
    },
    capability: { required: [AGENT_MIGRATION_CAPABILITY] },
    bundle: {
      contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
      totalBytes: 7,
      sha256: "c".repeat(64),
      chunkSizeBytes: 1024 * 1024,
      chunks: [
        { index: 0, offsetBytes: 0, sizeBytes: 4, sha256: "a".repeat(64) },
        { index: 1, offsetBytes: 4, sizeBytes: 3, sha256: "b".repeat(64) },
      ],
    },
    archive: {
      format: "tar+gzip",
      entryCount: 1,
      expandedBytes: 1,
      maxEntryBytes: 1,
      allowedEntryTypes: ["file", "symlink"],
    },
    transferSummary: {
      includedFileCount: 1,
      includedBytes: 1,
      excludedRegenerableCount: 0,
      excludedRegenerableByCategory: {
        thirdPartyDependencies: 0,
        caches: 0,
        buildArtifacts: 0,
        otherRegenerable: 0,
      },
      keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
      // Stored and returned without loss (newer Computers send the per-source split).
      excludedIgnored: { count: 2, fileCount: 3, bytes: 30, largest: [{ path: "datasets", bytes: 20 }] },
      excludedIgnoredBySource: {
        userFile: { count: 1, fileCount: 1, bytes: 10 },
        agentFile: { count: 1, fileCount: 2, bytes: 20 },
        legacyFile: { count: 0, fileCount: 0, bytes: 0 },
        wildcard: { count: 1, fileCount: 2, bytes: 20 },
      },
      // #wg-agent-migration:#32: the largest moved paths, stored for the completed receipt.
      includedLargest: [{ path: "MEMORY.md", bytes: 1, fileCount: 1 }],
      // #wg-agent-migration:#32 Phase 0: the measures, stored as sent.
      changeMeasure: {
        windowMs: 11_000,
        changedFileCount: 1,
        changedBytes: 1,
        newFileCount: 0,
        newBytes: 0,
        deletedFileCount: 2,
        renamedLikelyFileCount: 0,
        renamedLikelyBytes: 0,
        changedLargest: [{ path: "MEMORY.md", bytes: 1, fileCount: 1 }],
        lookback: [5, 10, 20, 30, 60].map((minutes) => ({ minutes: minutes as 5 | 10 | 20 | 30 | 60, fileCount: 1, bytes: 1 })),
      },
      classBytes: {
        regenerable: { fileCount: 40, bytes: 4_000, partial: true },
        ignored: { fileCount: 3, bytes: 30 },
        gitMetadata: { fileCount: 0, bytes: 0 },
        unique: { fileCount: 1, bytes: 1 },
      },
      hashMeasure: { bytes: 1, fileCount: 1, ms: 0 },
    },
    commit: {
      mode: "atomic-rename",
      markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH,
      requireWholeBundleDigest: true,
      requireAllChunkDigests: true,
      existingWorkspace: "idle-or-same-commit",
    },
  };
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  await assert.rejects(
    () => registerAgentMigrationControlManifest({ ...sourceActor, control, now: new Date(t0.getTime() + 1_000) }),
    /MIGRATION_SOURCE_NOT_QUIESCED/,
  );
  const receipt = {
    schemaVersion: "agent-migration-quiesce/v1" as const,
    migrationId: provisioned.migration.id,
    migrationGeneration: generation,
    agentId: agent.id,
    sourceMachineId: sourceMachine.id,
    sourceRuntimeState: "stopped" as const,
    stoppedAt: new Date(t0.getTime() + 2_000).toISOString(),
    actor: "migration" as const,
    launchSessionIdentity: "launch:launch-1:session:session-1",
    expectedRuntimeRevision: String(expectedRevision),
  };
  await assert.rejects(
    () => recordAgentMigrationSourceQuiesced({
      ...sourceActor,
      receipt: { ...receipt, expectedRuntimeRevision: String(expectedRevision + 1) },
      now: new Date(t0.getTime() + 2_000),
    }),
    /MIGRATION_SOURCE_QUIESCE_RECEIPT_INVALID/,
  );
  const quiesced = await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt,
    now: new Date(t0.getTime() + 2_000),
  });
  // The source builds the whole bundle after quiescing and reports nothing until
  // control registration, so the quiesce slides the prep window by the longer
  // bundle-build window, capped by the transfer deadline.
  const bundleWindowDeadline = Math.min(
    t0.getTime() + 2_000 + 30 * 60 * 1000,
    quiesced.transferDeadlineAt.getTime(),
  );
  assert.ok(bundleWindowDeadline > t0.getTime() + 10 * 60 * 1000, "bundle window outlasts the default prep window");
  assert.equal(quiesced.prepDeadlineAt.getTime(), bundleWindowDeadline);

  // Bundle-build progress between quiesce and registration: only a report that
  // moved forward is stored and slides the deadline by one idle window.
  const progressAt = (ms: number) => new Date(t0.getTime() + ms);
  const report = (phase: "scanning" | "packing" | "hashing", files: number, bytes: number, migrationGeneration = generation) =>
    ({ migrationGeneration, phase, files, bytes });
  await assert.rejects(
    () => recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: { ...report("scanning", 1, 1), extra: true }, now: progressAt(2_050) }),
    /MIGRATION_SOURCE_PROGRESS_INVALID/,
  );
  await assert.rejects(
    () => recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: report("scanning", 1, 1, "stale-generation"), now: progressAt(2_050) }),
    /MIGRATION_GENERATION_STALE/,
  );
  // Pretend the build window is almost over so a slide is observable.
  await getDb().update(agentMigrations)
    .set({ prepDeadlineAt: progressAt(2_100) })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  const first = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: report("packing", 10, 1_000), now: progressAt(2_200) });
  assert.equal(first.advanced, true);
  assert.equal(first.migration.prepDeadlineAt.getTime(), progressAt(2_200).getTime() + 10 * 60 * 1000);
  assert.deepEqual(first.migration.sourceBuildProgress, {
    phase: "packing",
    files: 10,
    bytes: 1_000,
    reportedAt: progressAt(2_200).toISOString(),
  });
  assert.equal(first.migration.revision, quiesced.revision, "progress does not bump revision");
  assert.equal(first.migration.userIgnoreReceipt, null, "a report without a receipt stores none");
  for (const stale of [report("packing", 10, 1_000), report("packing", 9, 900), report("scanning", 50, 5_000)]) {
    const repeated = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: stale, now: progressAt(2_400) });
    assert.equal(repeated.advanced, false, `${stale.phase} ${stale.files}/${stale.bytes} is not progress`);
    assert.equal(repeated.migration.prepDeadlineAt.getTime(), first.migration.prepDeadlineAt.getTime());
  }

  // The user-ignore receipt rides the source's immediate `scanning` 0/0 report:
  // stored even though that report is not progress, and the first one stands.
  const userIgnoreReceipt = {
    written: 2,
    alreadyPresent: 1,
    rejected: [{ path: "MEMORY.md", reason: "forced_keep" as const }],
  };
  await assert.rejects(
    () => recordAgentMigrationSourceBuildProgress({
      ...sourceActor,
      report: { ...report("scanning", 0, 0), userIgnoreAdditions: { ...userIgnoreReceipt, extra: true } },
      now: progressAt(2_410),
    }),
    /MIGRATION_SOURCE_PROGRESS_INVALID/,
    "a malformed receipt is a malformed report",
  );
  await assert.rejects(
    () => recordAgentMigrationSourceBuildProgress({
      ...sourceActor,
      report: { ...report("scanning", 0, 0, "stale-generation"), userIgnoreAdditions: userIgnoreReceipt },
      now: progressAt(2_410),
    }),
    /MIGRATION_GENERATION_STALE/,
  );
  const [beforeReceipt] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(beforeReceipt.userIgnoreReceipt, null, "a rejected report stores no receipt");
  const withReceipt = await recordAgentMigrationSourceBuildProgress({
    ...sourceActor,
    report: { ...report("scanning", 0, 0), userIgnoreAdditions: userIgnoreReceipt },
    now: progressAt(2_420),
  });
  assert.equal(withReceipt.advanced, false);
  assert.deepEqual(withReceipt.migration.userIgnoreReceipt, userIgnoreReceipt);
  assert.deepEqual(withReceipt.migration.sourceBuildProgress, first.migration.sourceBuildProgress);
  assert.equal(withReceipt.migration.prepDeadlineAt.getTime(), first.migration.prepDeadlineAt.getTime());
  assert.equal(withReceipt.migration.revision, quiesced.revision, "the receipt does not bump revision");
  const resent = await recordAgentMigrationSourceBuildProgress({
    ...sourceActor,
    report: { ...report("scanning", 0, 0), userIgnoreAdditions: { written: 0, alreadyPresent: 3, rejected: [] } },
    now: progressAt(2_430),
  });
  assert.deepEqual(resent.migration.userIgnoreReceipt, userIgnoreReceipt, "a re-sent lease's receipt does not overwrite the first");
  const later = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: report("hashing", 0, 1), now: progressAt(2_500) });
  assert.equal(later.advanced, true, "a later phase is progress even with smaller counts");
  assert.equal(later.migration.prepDeadlineAt.getTime(), progressAt(2_500).getTime() + 10 * 60 * 1000);
  const legacyV1Control = {
    ...control,
    schemaVersion: "agent-migration-control/v1",
  } as unknown as AgentMigrationControlManifest;
  await assert.rejects(
    () => registerAgentMigrationControlManifest({
      ...sourceActor,
      control: legacyV1Control,
      now: new Date(t0.getTime() + 2_250),
    }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
  );
  const [afterLegacyRegistration] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(afterLegacyRegistration.state, "provisioning");
  assert.equal(afterLegacyRegistration.transportControlManifest, null);
  assert.equal(afterLegacyRegistration.transferSummary, null);
  const malformedControl: AgentMigrationControlManifest = {
    ...control,
    transferSummary: { ...control.transferSummary, includedBytes: 2 },
  };
  await assert.rejects(
    () => registerAgentMigrationControlManifest({
      ...sourceActor,
      control: malformedControl,
      now: new Date(t0.getTime() + 2_500),
    }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
  );
  const [afterMalformedRegistration] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(afterMalformedRegistration.state, "provisioning");
  assert.equal(afterMalformedRegistration.transportControlManifest, null);
  assert.equal(afterMalformedRegistration.transferSummary, null);
  const registered = await registerAgentMigrationControlManifest({
    ...sourceActor,
    control,
    now: new Date(t0.getTime() + 3_000),
  });
  assert.deepEqual(registered.missingChunkIndexes, [0, 1]);
  // Registering the control manifest is source progress: the prep window slides
  // to one idle window after it, capped by the transfer deadline, but never
  // shrinks an earlier window.
  const [afterRegistration] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(
    afterRegistration.prepDeadlineAt.getTime(),
    Math.max(
      later.migration.prepDeadlineAt.getTime(),
      Math.min(t0.getTime() + 3_000 + 10 * 60 * 1000, afterRegistration.transferDeadlineAt.getTime()),
    ),
  );
  const afterRegistrationReport = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: report("hashing", 1, 99), now: progressAt(3_100) });
  assert.equal(afterRegistrationReport.advanced, false, "progress after registration is ignored");
  assert.equal(afterRegistration.revision, registered.migration.revision, "deadline slide does not bump revision");

  const storage = {
    put: async () => undefined,
    get: async () => { throw new Error("not used"); },
    delete: async () => undefined,
    getPresignedPutUrl: async (key: string) => `https://r2.example.test/${key}?put=1`,
    getPresignedUrl: async (key: string) => `https://r2.example.test/${key}?get=1`,
  };
  const sourcePlan = await planAgentMigrationChunkTransfers({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    transportToken: provisioned.source.message.bearerToken,
    storage,
  });
  assert.deepEqual(sourcePlan.chunks.map((chunk) => chunk.index), [0, 1]);

  const chunk0 = control.bundle.chunks[0];
  const sourceChunk0 = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source" as const,
    transportToken: provisioned.source.message.bearerToken,
    migrationGeneration: generation,
    leaseId,
    chunkIndex: chunk0.index,
    sizeBytes: chunk0.sizeBytes,
    sha256: chunk0.sha256,
  };
  assert.equal((await recordAgentMigrationChunkReceipt(sourceChunk0)).outcome, "recorded");
  assert.equal((await recordAgentMigrationChunkReceipt(sourceChunk0)).outcome, "reused");
  assert.deepEqual((await planAgentMigrationChunkTransfers({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    transportToken: provisioned.source.message.bearerToken,
    storage,
  })).chunks.map((chunk) => chunk.index), [1]);
  await assert.rejects(
    () => planAgentMigrationChunkTransfers({
      migrationId: provisioned.migration.id,
      serverId: server.id,
      machineId: targetMachine.id,
      role: "target",
      transportToken: provisioned.target.message.bearerToken,
      storage,
    }),
    /MIGRATION_NOT_READY/,
  );
  await assert.rejects(
    () => recordAgentMigrationChunkReceipt({ ...sourceChunk0, migrationGeneration: "stale-generation" }),
    /MIGRATION_GENERATION_STALE/,
  );
  await assert.rejects(
    () => completeAgentMigrationResumableUpload({
      ...sourceActor,
      migrationGeneration: generation,
      leaseId,
      controlSha256: registered.controlSha256,
      now: new Date(t0.getTime() + 4_000),
    }),
    /MIGRATION_CHUNKS_MISSING/,
  );
  const chunk1 = control.bundle.chunks[1];
  await recordAgentMigrationChunkReceipt({
    ...sourceChunk0,
    chunkIndex: chunk1.index,
    sizeBytes: chunk1.sizeBytes,
    sha256: chunk1.sha256,
  });
  await getDb().update(agentMigrations)
    .set({ transportControlManifest: malformedControl })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  await assert.rejects(
    () => completeAgentMigrationResumableUpload({
      ...sourceActor,
      migrationGeneration: generation,
      leaseId,
      controlSha256: registered.controlSha256,
      now: new Date(t0.getTime() + 4_500),
    }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
  );
  const [afterMalformedCompletion] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(afterMalformedCompletion.state, "provisioning");
  // No download progress while the source is still uploading.
  assert.equal(await getAgentMigrationTransferProgress(afterMalformedCompletion), null);
  assert.equal(afterMalformedCompletion.transportUploadCompletedAt, null);
  assert.equal(afterMalformedCompletion.transferSummary, null);
  await getDb().update(agentMigrations)
    .set({ transportControlManifest: control })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  const complete = await completeAgentMigrationResumableUpload({
    ...sourceActor,
    migrationGeneration: generation,
    leaseId,
    controlSha256: registered.controlSha256,
    now: new Date(t0.getTime() + 5_000),
  });
  assert.equal(complete.state, "ready");
  assert.ok(complete.transportUploadCompletedAt);
  assert.deepEqual(complete.transferSummary, control.transferSummary);
  const totalBytes = control.bundle.totalBytes;
  assert.deepEqual(await getAgentMigrationTransferProgress(complete), {
    receivedBytes: 0,
    totalBytes,
    receivedChunks: 0,
    totalChunks: 2,
  });
  const replayedComplete = await completeAgentMigrationResumableUpload({
    ...sourceActor,
    migrationGeneration: generation,
    leaseId,
    controlSha256: registered.controlSha256,
    now: new Date(t0.getTime() + 5_500),
  });
  assert.equal(replayedComplete.revision, complete.revision);
  assert.deepEqual(replayedComplete.transferSummary, control.transferSummary);
  assert.deepEqual((await planAgentMigrationChunkTransfers({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    transportToken: provisioned.target.message.bearerToken,
    storage,
  })).chunks.map((chunk) => chunk.index), [0, 1]);
  const targetChunk0 = {
    ...sourceChunk0,
    machineId: targetMachine.id,
    role: "target" as const,
    transportToken: provisioned.target.message.bearerToken,
  };
  assert.equal((await recordAgentMigrationChunkReceipt({
    ...targetChunk0,
    now: new Date(t0.getTime() + 55 * 60 * 1000),
  })).outcome, "recorded");
  // Target download progress slides the transfer deadline too.
  const [afterTargetReceipt] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(afterTargetReceipt.transferDeadlineAt.getTime(), t0.getTime() + 85 * 60 * 1000);
  // Only the target's receipts count as downloaded; the source already has both.
  assert.deepEqual(await getAgentMigrationTransferProgress(afterTargetReceipt), {
    receivedBytes: chunk0.sizeBytes,
    totalBytes,
    receivedChunks: 1,
    totalChunks: 2,
  });
  assert.equal((await recordAgentMigrationChunkReceipt(targetChunk0)).outcome, "reused");
  assert.deepEqual((await planAgentMigrationChunkTransfers({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    transportToken: provisioned.target.message.bearerToken,
    storage,
  })).chunks.map((chunk) => chunk.index), [1]);
  await getDb().update(agentMigrations)
    .set({ transportExpiresAt: new Date("2000-01-01T00:00:00.000Z") })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  await assert.rejects(
    () => planAgentMigrationChunkTransfers({
      migrationId: provisioned.migration.id,
      serverId: server.id,
      machineId: targetMachine.id,
      role: "target",
      transportToken: provisioned.target.message.bearerToken,
      storage,
    }),
    /MIGRATION_LEASE_EXPIRED/,
  );
  await getDb().update(agentMigrations)
    .set({ transportExpiresAt: new Date("2100-01-01T00:00:00.000Z") })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  const targetChunk1 = {
    ...targetChunk0,
    chunkIndex: chunk1.index,
    sizeBytes: chunk1.sizeBytes,
    sha256: chunk1.sha256,
  };
  assert.equal((await recordAgentMigrationChunkReceipt(targetChunk1)).outcome, "recorded");
  const [afterAllTargetReceipts] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, provisioned.migration.id));
  assert.deepEqual(await getAgentMigrationTransferProgress(afterAllTargetReceipts), {
    receivedBytes: totalBytes,
    totalBytes,
    receivedChunks: 2,
    totalChunks: 2,
  });
  await startTestAgentMigrationTransfer(provisioned.migration.id, new Date(t0.getTime() + 6_000));
  const arriving = await flipTestAgentMigration(provisioned.migration.id, new Date(t0.getTime() + 7_000));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: provisioned.migration.id,
    migrationGeneration: agentMigrationGeneration(arriving),
    serverId: server.id,
    targetMachineId: targetMachine.id,
    now: new Date(t0.getTime() + 7_500),
  });
  const arrival = await markAgentMigrationTargetImportArrived({
    migrationId: provisioned.migration.id,
    migrationGeneration: archived.migrationGeneration,
    serverId: server.id,
    targetMachineId: targetMachine.id,
    now: new Date(t0.getTime() + 8_000),
  });
  assert.equal(arrival.migration.state, "starting");
  const traceSink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink: traceSink }));
  const completedEvents = () => traceSink.getAllLogEvents().filter((event) => event.name === "server.agent_migration.completed");
  let completed: Awaited<ReturnType<typeof completeAgentMigrationAutoStart>>;
  try {
    completed = await completeAgentMigrationAutoStart({
      migrationId: provisioned.migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      now: new Date(t0.getTime() + 9_000),
    });
    assert.equal(completed.state, "completed");
    const completedReplay = await completeAgentMigrationAutoStart({
      migrationId: provisioned.migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      now: new Date(t0.getTime() + 10_000),
    });
    assert.equal(completedReplay.revision, completed.revision);
    // #wg-agent-migration:#32 Phase 0: the downtime, from creation (messages queue) to the start on the target; once.
    assert.equal(completedEvents().length, 1);
    assert.deepEqual(completedEvents()[0]!.attrs, {
      migration_id: completed.id,
      outcome: "completed",
      target_kind: "computer",
      queue_started_at: completed.createdAt.toISOString(),
      downtime_ms: completed.completedAt!.getTime() - completed.createdAt.getTime(),
      quiesced_to_arrived_ms: completed.arrivedAt!.getTime() - completed.sourceQuiescedAt!.getTime(),
    });
  } finally {
    setDefaultTraceTracer(null);
  }
  const outboxRows = await getDb().select().from(agentMigrationReceiptOutbox)
    .where(eq(agentMigrationReceiptOutbox.migrationId, provisioned.migration.id));
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0]?.receiptKind, "completed");
});

test("streamed source uploads each chunk before the control and is held to the migration's entry limit", async ({ db }) => {
  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T15:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-streamed",
    transportLeaseMs: 60 * 60 * 1000,
    transportMaxBytes: 10_000,
  });
  assert.equal(provisioned.migration.transportMaxArchiveEntries, AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES);
  const generation = provisioned.source.message.transportGeneration!;
  const leaseId = provisioned.source.message.leaseId!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const storage = {
    put: async () => undefined,
    get: async () => { throw new Error("not used"); },
    delete: async () => undefined,
    getPresignedPutUrl: async (key: string) => `https://r2.example.test/${key}?put=1`,
    getPresignedUrl: async (key: string) => `https://r2.example.test/${key}?get=1`,
  };
  const chunks = [
    { index: 0, offsetBytes: 0, sizeBytes: 4, sha256: "a".repeat(64) },
    { index: 1, offsetBytes: 4, sizeBytes: 3, sha256: "b".repeat(64) },
  ];
  const stream = (chunk: (typeof chunks)[number], overrides: Partial<{ sha256: string; sizeBytes: number; chunkIndex: number; migrationGeneration: string }> = {}) =>
    prepareAgentMigrationStreamedChunk({
      ...sourceActor,
      migrationGeneration: generation,
      leaseId,
      chunkIndex: chunk.index,
      sizeBytes: chunk.sizeBytes,
      sha256: chunk.sha256,
      storage,
      ...overrides,
    });

  await assert.rejects(() => stream(chunks[0]), /MIGRATION_SOURCE_NOT_QUIESCED/);
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1",
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      sourceRuntimeState: "stopped",
      stoppedAt: new Date(t0.getTime() + 1_000).toISOString(),
      actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1",
      expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: new Date(t0.getTime() + 1_000),
  });
  await assert.rejects(() => stream(chunks[0], { migrationGeneration: "stale-generation" }), /MIGRATION_GENERATION_STALE/);
  await assert.rejects(() => stream(chunks[0], { sha256: "not-a-digest" }), /MIGRATION_STREAMED_CHUNK_INVALID/);
  await assert.rejects(
    () => stream(chunks[0], { sizeBytes: AGENT_MIGRATION_DEFAULT_CHUNK_BYTES + 1 }),
    /MIGRATION_STREAMED_CHUNK_INVALID/,
  );

  const first = await stream(chunks[0]);
  assert.equal(first.uploaded, false);
  assert.match(first.url ?? "", /\/resumable\/[0-9a-f]{24}\/chunks\/0\?put=1$/);
  // Same chunk again (an upload retry) gets a fresh URL; a different digest for the index is refused.
  assert.equal((await stream(chunks[0])).uploaded, false);
  await assert.rejects(() => stream(chunks[0], { sha256: "d".repeat(64) }), /MIGRATION_CHUNK_RECEIPT_MISMATCH/);
  const sourceReceipt = (chunk: (typeof chunks)[number]) => recordAgentMigrationChunkReceipt({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    transportToken: provisioned.source.message.bearerToken,
    migrationGeneration: generation,
    leaseId,
    chunkIndex: chunk.index,
    sizeBytes: chunk.sizeBytes,
    sha256: chunk.sha256,
  });
  await sourceReceipt(chunks[0]);
  assert.deepEqual(await stream(chunks[0]), { uploaded: true, url: null });
  await stream(chunks[1]);
  await sourceReceipt(chunks[1]);

  const control = (entryCount: number): AgentMigrationControlManifest => ({
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity: {
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      leaseId,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      targetMachineId: targetMachine.id,
    },
    capability: { required: [AGENT_MIGRATION_CAPABILITY] },
    bundle: {
      contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
      totalBytes: 7,
      sha256: "c".repeat(64),
      chunkSizeBytes: 1024 * 1024,
      chunks,
    },
    archive: {
      format: "tar+gzip",
      entryCount,
      expandedBytes: entryCount,
      maxEntryBytes: 1,
      allowedEntryTypes: ["file", "symlink"],
    },
    transferSummary: {
      includedFileCount: entryCount,
      includedBytes: entryCount,
      excludedRegenerableCount: 0,
      excludedRegenerableByCategory: {
        thirdPartyDependencies: 0,
        caches: 0,
        buildArtifacts: 0,
        otherRegenerable: 0,
      },
      keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
    },
    commit: {
      mode: "atomic-rename",
      markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH,
      requireWholeBundleDigest: true,
      requireAllChunkDigests: true,
      existingWorkspace: "idle-or-same-commit",
    },
  });
  await assert.rejects(
    () => registerAgentMigrationControlManifest({ ...sourceActor, control: control(AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES + 1), now: new Date(t0.getTime() + 2_000) }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
  );
  // A control whose chunk set differs from what was streamed is refused.
  await assert.rejects(
    () => registerAgentMigrationControlManifest({
      ...sourceActor,
      control: { ...control(250_001), bundle: { ...control(1).bundle, totalBytes: 4, chunks: [chunks[0]] } },
      now: new Date(t0.getTime() + 2_000),
    }),
    /MIGRATION_CHUNK_RECEIPT_SET_MISMATCH/,
  );
  const largeControl = control(250_001);
  const registered = await registerAgentMigrationControlManifest({ ...sourceActor, control: largeControl, now: new Date(t0.getTime() + 2_000) });
  assert.deepEqual(registered.missingChunkIndexes, [], "streamed chunks are already uploaded");
  // The chunk set is fixed once the control is registered.
  await assert.rejects(
    () => stream({ index: 2, offsetBytes: 7, sizeBytes: 1, sha256: "e".repeat(64) }),
    /MIGRATION_CHUNK_RECEIPT_MISMATCH/,
  );
  const complete = await completeAgentMigrationResumableUpload({
    ...sourceActor,
    migrationGeneration: generation,
    leaseId,
    controlSha256: registered.controlSha256,
    now: new Date(t0.getTime() + 3_000),
  });
  assert.equal(complete.state, "ready");
});

test("completion no longer waits for the source archive, and never backfills it", async ({ db: database }) => {

  const { user, targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  const db = getDb();
  await db.update(agentMigrations).set({
    sourceWorkspaceArchivedAt: null,
    initiatedByUserId: user.id,
    transferSummary: TEST_TRANSFER_SUMMARY,
  }).where(eq(agentMigrations.id, migration.id));

  const completed = await completeAgentMigrationAutoStart({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.sourceWorkspaceArchivedAt, null, "historical/pending archive is not silently backfilled");

  // Rows never attempted under the retry policy are not picked up by the background retry.
  assert.equal(await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-06T00:00:00.000Z") }), null);
});

test("source archive retry backs off, guards against the agent moving, and gives up visibly", async ({ db: database }) => {

  const { sourceMachine, targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  const db = getDb();
  await db.update(agentMigrations).set({ sourceWorkspaceArchivedAt: null })
    .where(eq(agentMigrations.id, migration.id));
  const t0 = new Date("2026-07-06T00:00:00.000Z");

  const failed = await recordAgentMigrationSourceArchiveAttemptFailed({
    migrationId: migration.id,
    errorCode: "MIGRATION_SOURCE_WORKSPACE_ARCHIVE_TIMEOUT",
    now: t0,
  });
  assert.equal(failed?.sourceWorkspaceArchiveAttempts, 1);
  assert.equal(failed?.sourceWorkspaceArchiveLastError, "MIGRATION_SOURCE_WORKSPACE_ARCHIVE_TIMEOUT");
  assert.equal(failed?.sourceWorkspaceArchiveRetryAt?.toISOString(), "2026-07-06T00:01:00.000Z");
  assert.equal(failed?.revision, migration.revision, "bookkeeping does not bump the state-machine revision");

  assert.equal(await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-06T00:00:30.000Z") }), null);
  const claim = await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-06T00:01:01.000Z") });
  assert.equal(claim?.action, "archive");
  // The claim pushes retry_at out as a lease so another replica does not double-dispatch.
  assert.equal(await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-06T00:01:02.000Z") }), null);

  const archived = await recordAgentMigrationSourceWorkspaceArchivedById({
    migrationId: migration.id,
    now: new Date("2026-07-06T00:01:03.000Z"),
  });
  assert.ok(archived?.sourceWorkspaceArchivedAt);
  assert.equal(archived?.sourceWorkspaceArchiveRetryAt, null);

  // Guard: the agent moved back to the source → abandon instead of archiving a live workspace.
  await db.update(agentMigrations).set({
    sourceWorkspaceArchivedAt: null,
    sourceWorkspaceArchiveRetryAt: t0,
  }).where(eq(agentMigrations.id, migration.id));
  await db.update(agents).set({ machineId: sourceMachine.id }).where(eq(agents.id, agent.id));
  const moved = await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-06T00:02:00.000Z") });
  assert.equal(moved?.action, "abandoned");
  assert.equal(moved?.migration.sourceWorkspaceArchiveLastError, "agent_moved");
  assert.ok(moved?.migration.sourceWorkspaceArchiveAbandonedAt);
  assert.equal(await claimAgentMigrationSourceArchiveRetry({ now: new Date("2026-07-07T00:00:00.000Z") }), null);

  // The source daemon refusing because the workspace is live again abandons at once.
  await db.update(agents).set({ machineId: targetMachine.id }).where(eq(agents.id, agent.id));
  await db.update(agentMigrations).set({
    sourceWorkspaceArchiveAbandonedAt: null,
    sourceWorkspaceArchiveAttempts: 1,
  }).where(eq(agentMigrations.id, migration.id));
  const refused = await recordAgentMigrationSourceArchiveAttemptFailed({
    migrationId: migration.id,
    errorCode: "MIGRATION_WORKSPACE_ARCHIVE_NEWER_OWNER",
    now: t0,
  });
  assert.ok(refused?.sourceWorkspaceArchiveAbandonedAt);
  assert.equal(refused?.sourceWorkspaceArchiveRetryAt, null);
  assert.equal(refused?.sourceWorkspaceArchiveLastError, "agent_moved");

  // Cap: exhausting the attempts leaves a visible abandoned state instead of retrying forever.
  await db.update(agents).set({ machineId: targetMachine.id }).where(eq(agents.id, agent.id));
  await db.update(agentMigrations).set({
    sourceWorkspaceArchiveAbandonedAt: null,
    sourceWorkspaceArchiveAttempts: AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_ATTEMPTS - 1,
  }).where(eq(agentMigrations.id, migration.id));
  const exhausted = await recordAgentMigrationSourceArchiveAttemptFailed({ migrationId: migration.id, now: t0 });
  assert.equal(exhausted?.sourceWorkspaceArchiveAttempts, AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_ATTEMPTS);
  assert.equal(exhausted?.sourceWorkspaceArchiveRetryAt, null);
  assert.ok(exhausted?.sourceWorkspaceArchiveAbandonedAt);
  assert.equal(exhausted?.sourceWorkspaceArchiveLastError, "MIGRATION_SOURCE_WORKSPACE_ARCHIVE_FAILED");
});

test("provisioning migration persists object-store lease metadata and sends role-specific leases without plaintext tokens", async ({ db }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");

  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    now: t0,
    transportSessionId: "session-123",
    transportLeaseMs: 30 * 60 * 1000,
    transportMaxBytes: 12_345,
  });

  assert.equal(result.migration.state, "provisioning");
  assert.equal(result.migration.transportProvider, "object_store");
  assert.equal(result.migration.transportSessionId, "session-123");
  assert.equal(result.migration.sourceTransportUrl, null);
  assert.equal(result.migration.targetTransportUrl, null);
  assert.equal(result.migration.transportLeaseSource, "server");
  assert.equal(result.migration.transportMaxBytes, 12_345);
  assert.ok(result.migration.sourceTransportTokenHash);
  assert.ok(result.migration.targetTransportTokenHash);
  assert.notEqual(result.migration.sourceTransportTokenHash, result.migration.targetTransportTokenHash);

  assert.equal(result.source.machineId, sourceMachine.id);
  assert.equal(result.source.message.role, "source");
  assert.equal(result.source.message.sessionId, "session-123");
  assert.equal(result.source.message.provider, "object_store");
  assert.equal(result.source.message.transferKind, "upload");
  assert.equal("url" in result.source.message, false, "the lease carries no whole-bundle URL");
  assert.equal(result.source.message.expiresAt, "2026-07-05T14:30:00.000Z");
  assert.equal(result.source.message.maxBytes, 12_345);
  assert.equal(result.target.machineId, targetMachine.id);
  assert.equal(result.target.message.role, "target");
  assert.equal(result.target.message.transferKind, "download");
  assert.match(result.source.message.bearerToken, /^slock_migration_/);
  assert.match(result.target.message.bearerToken, /^slock_migration_/);
  assert.notEqual(result.source.message.bearerToken, result.target.message.bearerToken);

  const storedText = JSON.stringify(result.migration);
  assert.doesNotMatch(storedText, new RegExp(result.source.message.bearerToken));
  assert.doesNotMatch(storedText, new RegExp(result.target.message.bearerToken));
});

// Reconciler step 14 (Q-H): a source that drains before its stop gets the
// drain's 10 min more prep window, and its lease offers exactly that extra
// as `sourceDrainUntil`; any other migration's lease has none (the source
// stops at once, as before). RED proof: drop the extra in insertAgentMigration
// and the prep deadline is 14:10 with no `sourceDrainUntil`.
test("a draining source gets the 10 min more prep window and the source lease offers it as sourceDrainUntil", async ({ db }) => {
  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");
  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    transportSessionId: "session-drain",
  });
  assert.equal(AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS, 10 * 60 * 1000);
  assert.equal(result.migration.prepDeadlineAt.toISOString(), "2026-07-05T14:20:00.000Z");
  assert.equal(result.source.message.sourceDrainUntil, "2026-07-05T14:10:00.000Z", "the ordinary 10 min prep window is left after the wait");
  assert.equal("sourceDrainUntil" in result.target.message, false, "source lease only");
});

// task #62: while the source drains (before quiesce) it reports what it waits
// for and until when. The Server keeps it in `sourceBuildProgress` as a
// `draining` record, clamps `drainUntil` to [now, the lease's sourceDrainUntil],
// folds `waitingFor` into the fixed set, and drops it at the quiesce, after
// which build progress advances as before. RED proof: without the draining
// branch the report is rejected as MIGRATION_SOURCE_PROGRESS_INVALID.
test("a draining source's report is stored clamped and normalized, and gives way to build progress", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number, seconds = 0) => new Date(t0.getTime() + minutes * 60_000 + seconds * 1000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    transportSessionId: "session-drain-progress",
    transportLeaseMs: 60 * 60 * 1000,
  });
  assert.equal(provisioned.source.message.sourceDrainUntil, at(10).toISOString());
  const generation = provisioned.source.message.transportGeneration!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const drain = (fields: Record<string, unknown>) => ({ migrationGeneration: generation, phase: "draining", ...fields });

  const first = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: drain({ drainUntil: at(5).toISOString(), waitingFor: "turn" }), now: at(1) });
  assert.equal(first.advanced, false, "a drain report is not build progress");
  assert.deepEqual(first.migration.sourceBuildProgress, { phase: "draining", drainUntil: at(5).toISOString(), waitingFor: "turn", reportedAt: at(1).toISOString() });
  assert.equal(first.migration.revision, provisioned.migration.revision, "no revision bump");
  assert.equal(first.migration.prepDeadlineAt.getTime(), provisioned.migration.prepDeadlineAt.getTime(), "no deadline slide");
  assert.deepEqual(sourceDrainOf(first.migration), { until: at(5).toISOString(), waitingFor: "turn", reportedAt: at(1).toISOString() });
  assert.equal(sourceBuildProgressOf(first.migration), null, "the owner never sees a drain record as build progress");

  const beyondCap = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: drain({ drainUntil: at(30).toISOString(), waitingFor: "<b>raw text</b>" }), now: at(2) });
  assert.deepEqual(sourceDrainOf(beyondCap.migration), { until: at(10).toISOString(), waitingFor: "other", reportedAt: at(2).toISOString() }, "clamped to sourceDrainUntil; unknown waitingFor is other");

  const inThePast = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: drain({ drainUntil: at(-60).toISOString() }), now: at(3) });
  assert.deepEqual(sourceDrainOf(inThePast.migration), { until: at(3).toISOString(), waitingFor: null, reportedAt: at(3).toISOString() }, "clamped up to now; missing waitingFor stays null");

  const unparseable = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: drain({ drainUntil: "soon", waitingFor: "background_tasks" }), now: at(4) });
  assert.equal(sourceDrainOf(unparseable.migration)?.until, at(10).toISOString(), "an unparseable drainUntil reads as the cap");
  assert.equal(sourceDrainOf(unparseable.migration)?.waitingFor, "background_tasks");

  for (const malformed of [drain({ drainUntil: at(5).toISOString(), extra: true }), drain({ drainUntil: at(5).toISOString(), waitingFor: 7 }), drain({})]) {
    await assert.rejects(
      () => recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: malformed, now: at(4, 30) }),
      /MIGRATION_SOURCE_PROGRESS_INVALID/,
    );
  }
  await assert.rejects(
    () => recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: { ...drain({ drainUntil: at(5).toISOString() }), migrationGeneration: "stale" }, now: at(4, 30) }),
    /MIGRATION_GENERATION_STALE/,
  );
  const beforeQuiesceBuild = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: { migrationGeneration: generation, phase: "scanning", files: 1, bytes: 1 }, now: at(4, 40) });
  assert.equal(beforeQuiesceBuild.advanced, false, "build progress before quiesce is still ignored");
  assert.equal(sourceDrainOf(beforeQuiesceBuild.migration)?.waitingFor, "background_tasks");

  const quiesced = await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1",
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      sourceRuntimeState: "stopped",
      stoppedAt: at(5).toISOString(),
      actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1",
      expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(5),
  });
  assert.equal(quiesced.sourceBuildProgress, null, "the quiesce clears the drain report");
  assert.equal(sourceDrainOf(quiesced), null);
  const lateDrain = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: drain({ drainUntil: at(9).toISOString() }), now: at(5, 10) });
  assert.equal(lateDrain.migration.sourceBuildProgress, null, "a drain report after quiesce is ignored");

  // A drain record still in the column (no quiesce clear) never blocks the first build report.
  await db.update(agentMigrations)
    .set({ sourceBuildProgress: { phase: "draining", drainUntil: at(9).toISOString(), waitingFor: "turn", reportedAt: at(4).toISOString() } })
    .where(eq(agentMigrations.id, provisioned.migration.id));
  const scanning = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: { migrationGeneration: generation, phase: "scanning", files: 0, bytes: 0 }, now: at(6) });
  assert.equal(scanning.advanced, true, "the first build report after a drain report is progress");
  assert.deepEqual(scanning.migration.sourceBuildProgress, { phase: "scanning", files: 0, bytes: 0, reportedAt: at(6).toISOString() });
  assert.equal(sourceDrainOf(scanning.migration), null);
  const packing = await recordAgentMigrationSourceBuildProgress({ ...sourceActor, report: { migrationGeneration: generation, phase: "packing", files: 3, bytes: 30 }, now: at(7) });
  assert.equal(packing.advanced, true, "build progress keeps advancing");
  assert.deepEqual(sourceBuildProgressOf(packing.migration), { phase: "packing", files: 3, bytes: 30, reportedAt: at(7).toISOString() });
});

test("a draining report for a migration whose lease offers no drain is ignored", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-no-drain-progress",
    transportLeaseMs: 60 * 60 * 1000,
  });
  const result = await recordAgentMigrationSourceBuildProgress({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
    report: { migrationGeneration: provisioned.source.message.transportGeneration, phase: "draining", drainUntil: new Date(t0.getTime() + 60_000).toISOString(), waitingFor: "turn" },
    now: new Date(t0.getTime() + 1_000),
  });
  assert.equal(result.advanced, false);
  assert.equal(result.migration.sourceBuildProgress, null);
});

test("a migration whose source does not drain keeps its prep window and sends no sourceDrainUntil", async ({ db }) => {
  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");
  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-no-drain",
  });
  assert.equal(result.migration.prepDeadlineAt.toISOString(), "2026-07-05T14:10:00.000Z");
  assert.equal("sourceDrainUntil" in result.source.message, false);
});

test("transfer lease ready helper validates object-store role/session/expiry/max-byte contract", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();
  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
    transportSessionId: "session-ready",
    transportLeaseMs: 60_000,
    transportMaxBytes: 999,
  });

  assert.deepEqual(evaluateAgentMigrationTransferLeaseReady({
    migration: result.migration,
    role: "source",
    now: new Date("2026-07-05T14:00:30.000Z"),
    lease: {
      provider: "object_store",
      role: "source",
      transferKind: "upload",
      leaseSource: "server",
      migrationId: result.migration.id,
      migrationGeneration: result.source.message.migrationGeneration,
      sessionId: "session-ready",
      expiresAt: result.source.message.expiresAt,
      maxBytes: 999,
    },
  }), { ready: true });

  assert.deepEqual(evaluateAgentMigrationTransferLeaseReady({
    migration: result.migration,
    role: "target",
    now: new Date("2026-07-05T14:00:30.000Z"),
    lease: {
      provider: "object_store",
      role: "target",
      transferKind: "upload",
      leaseSource: "server",
      migrationId: result.migration.id,
      migrationGeneration: result.target.message.migrationGeneration,
      sessionId: "session-ready",
      expiresAt: result.target.message.expiresAt,
      maxBytes: 999,
    },
  }), { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "transfer_kind_mismatch" });

  assert.deepEqual(evaluateAgentMigrationTransferLeaseReady({
    migration: result.migration,
    role: "source",
    now: new Date("2026-07-05T14:01:00.000Z"),
    lease: {
      provider: "object_store",
      role: "source",
      transferKind: "upload",
      leaseSource: "server",
      migrationId: result.migration.id,
      migrationGeneration: result.source.message.migrationGeneration,
      sessionId: "session-ready",
      expiresAt: result.source.message.expiresAt,
      maxBytes: 999,
    },
  }), { ready: false, code: "MIGRATION_TRANSPORT_LOST", reason: "expired" });
});

test("migration service enforces T0-T7 server state and flips machineId only at the transfer boundary", async ({ db }) => {

  const { user, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    now: t0,
  });
  const { migration } = provisioning;
  assert.equal(migration.state, "provisioning");
  assert.equal(migration.sourceMachineId, sourceMachine.id);
  assert.equal(migration.targetMachineId, targetMachine.id);
  assert.equal(await zenMigrating(agent.id, new Date("2026-07-05T14:00:30.000Z")), true);

  let [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.machineId, sourceMachine.id, "source machine remains authoritative during prep");

  const ready = await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  assert.equal(ready.state, "ready");
  assert.equal(ready.readyAt?.toISOString(), "2026-07-05T14:01:00.000Z");

  const inTransit = await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  assert.equal(inTransit.state, "in_transit");

  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z"));
  assert.equal(arriving.state, "arriving");
  assert.equal(arriving.flippedAt?.toISOString(), "2026-07-05T14:03:00.000Z");

  [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.machineId, targetMachine.id, "machineId flips atomically after transfer is ready");
  assert.equal(agentRow.sessionId, "source-native-session", "resume state remains until arrival commits");

  const completed = await completeArrivingMigration({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    reportPath: "MIGRATION-ARRIVED.json",
    reportSha256: "sha256:arrived",
    now: new Date("2026-07-05T14:04:00.000Z"),
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.arrivalReportPath, "MIGRATION-ARRIVED.json");
  [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.sessionId, null, "arrival atomically forces a cold native session on the target");
  assert.equal(await getActiveAgentMigration(agent.id), null);
  assert.equal(await zenMigrating(agent.id), false);
});

test("arrival finalizes runtime profile projection and marks transfer teardown", async ({ db }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");

  await getDb().insert(agentRuntimeProfiles).values({
    agentId: agent.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    runtimeProfileFingerprint: "before-fp",
    runtime: "codex",
    model: "gpt-5.3-codex",
    reasoningEffort: "medium",
    executionMode: "byoc",
    daemonVersion: "0.72.4",
    sessionRefLabel: "source-native-session",
    sessionRefPath: "/source/.codex/sessions/source-native-session.jsonl",
    sessionRefMachineId: sourceMachine.id,
    sessionRefRuntime: "codex",
    sessionRefReachable: true,
    sessionRefReason: "native session is reachable on source only",
    baselineRuntimeProfileFingerprint: "before-fp",
    baselineMachineId: sourceMachine.id,
    baselineRuntime: "codex",
    baselineModel: "gpt-5.3-codex",
    baselineReasoningEffort: "medium",
    baselineExecutionMode: "byoc",
    baselineDaemonVersion: "0.72.4",
    migrationStatus: "migrating",
    pendingKind: "migration",
    pendingKey: "agent_migration:test",
    pendingBeforeRuntimeProfileFingerprint: "before-fp",
    pendingAfterRuntimeProfileFingerprint: "after-fp",
    pendingBeforeMachineId: sourceMachine.id,
    pendingAfterMachineId: targetMachine.id,
    pendingBeforeRuntime: "codex",
    pendingAfterRuntime: "codex",
    pendingBeforeModel: "gpt-5.3-codex",
    pendingAfterModel: "gpt-5.3-codex",
    pendingBeforeReasoningEffort: "medium",
    pendingAfterReasoningEffort: "high",
    pendingBeforeExecutionMode: "byoc",
    pendingAfterExecutionMode: "byoc",
    pendingBeforeDaemonVersion: "0.72.4",
    pendingAfterDaemonVersion: "0.72.5",
    migratingSince: t0,
    migrationDeliveredAt: t0,
    migrationDeliveredLaunchId: "source-launch",
    migrationNudgeCount: 2,
  });

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z"));

  const completed = await completeArrivingMigration({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    now: new Date("2026-07-05T14:04:00.000Z"),
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.transportTeardownAt?.toISOString(), "2026-07-05T14:04:00.000Z");

  const [profile] = await getDb().select().from(agentRuntimeProfiles).where(eq(agentRuntimeProfiles.agentId, agent.id));
  assert.equal(profile.machineId, targetMachine.id);
  assert.equal(profile.baselineMachineId, targetMachine.id);
  assert.equal(profile.baselineRuntimeProfileFingerprint, "after-fp");
  assert.equal(profile.baselineReasoningEffort, "high");
  assert.equal(profile.baselineDaemonVersion, "0.72.5");
  assert.equal(profile.sessionRefLabel, null);
  assert.equal(profile.sessionRefPath, null);
  assert.equal(profile.sessionRefMachineId, null);
  assert.equal(profile.sessionRefRuntime, null);
  assert.equal(profile.sessionRefReachable, null);
  assert.equal(profile.sessionRefReason, null);
  assert.equal(profile.migrationStatus, "stable");
  assert.equal(profile.pendingKind, null);
  assert.equal(profile.pendingKey, null);
  assert.equal(profile.pendingAfterRuntimeProfileFingerprint, null);
  assert.equal(profile.migrationDeliveredAt, null);
  assert.equal(profile.migrationDeliveredLaunchId, null);
  assert.equal(profile.migratingSince, null);
  assert.equal(profile.migrationNudgeCount, 0);
  assert.equal(profile.migrationHandledAt?.toISOString(), "2026-07-05T14:04:00.000Z");
});

test("arrival deadline starts at machine flip, not migration begin", async ({ db }) => {

  const { user, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transferDeadlineMs: 60 * 60 * 1000,
    arrivalDeadlineMs: 10 * 60 * 1000,
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));

  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:20:00.000Z"));
  assert.equal(arriving.state, "arriving");
  assert.equal(arriving.arrivalDeadlineAt.toISOString(), "2026-07-05T14:30:00.000Z");

  const completed = await completeArrivingMigration({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    now: new Date("2026-07-05T14:25:00.000Z"),
  });
  assert.equal(completed.state, "completed");
});

test("machine flip requires an explicit in-transit transfer state", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });

  await assert.rejects(
    () => flipTestAgentMigration(migration.id, new Date("2026-07-05T14:02:00.000Z")),
    /MIGRATION_NOT_FLIPPABLE/,
  );
});

test("the flip refuses a target whose Computer key was revoked meanwhile: the move fails with its reason, the agent stays on its source", async ({ db }) => {

  const { sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  // The target is detached between the transfer and the flip (a legacy machine: its own key).
  await getDb().update(machines).set({ apiKeyHash: "revoked:account_deletion_requested" }).where(eq(machines.id, targetMachine.id));

  await assert.rejects(
    () => flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z")),
    /MIGRATION_TARGET_COMPUTER_DETACHED/,
  );
  const [row] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(row.state, "failed");
  assert.equal(row.failureReason, "MIGRATION_TARGET_COMPUTER_DETACHED");
  const [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.machineId, sourceMachine.id);
});

test("zen(migrating) delivery planner queues ordinary traffic until deadline", async () => {
  const migration = {
    state: "provisioning" as const,
    prepDeadlineAt: new Date("2026-07-05T14:10:00.000Z"),
    transferDeadlineAt: new Date("2026-07-05T15:00:00.000Z"),
    arrivalDeadlineAt: new Date("2026-07-05T15:10:00.000Z"),
  };

  assert.deepEqual(planZenMigratingDelivery({
    migration,
    now: new Date("2026-07-05T14:01:00.000Z"),
  }), { action: "queue", reason: "zen-migrating" });
  assert.deepEqual(planZenMigratingDelivery({
    migration,
    now: new Date("2026-07-05T14:11:00.000Z"),
  }), { action: "deadline-expired", reason: "prep-deadline" });

  assert.deepEqual(planZenMigratingDelivery({
    migration: { ...migration, state: "starting" },
    now: new Date("2026-07-06T14:11:00.000Z"),
  }), { action: "deliver", reason: "target-starting" });
});

test("post-arrival start failure remains active and retryable after the former arrival deadline", async ({ db }) => {

  const { server, targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z"));
  await markAgentMigrationTargetImportArrived({
    migrationId: migration.id,
    migrationGeneration: agentMigrationGeneration(arriving),
    serverId: server.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:04:00.000Z"),
  });
  await recordAgentMigrationAutoStartFailure({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    stage: "start_agent",
    code: "start_not_dispatched",
    now: new Date("2026-07-05T14:04:01.000Z"),
  });

  const afterFormerDeadline = new Date("2026-07-05T15:00:00.000Z");
  const gate = await getAgentMigrationGateStatus(agent.id, getDb(), afterFormerDeadline);
  assert.equal(gate.migration?.state, "starting");
  assert.equal(gate.migration?.failureReason, "auto_start_failed");
  assert.equal(await zenMigrating(agent.id, afterFormerDeadline), false);

  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(persisted.state, "starting");
  assert.equal(persisted.abortedAt, null);
});

test("auto-start failure persists typed privacy-narrowed cause before retry is eligible", async ({ db }) => {

  const { migration } = await seedAutoStartFailedMigration({
    stage: "orchestrator",
    code: "orchestrator_unavailable",
  });

  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(persisted.failureReason, "auto_start_failed");
  assert.equal(persisted.autoStartFailureStage, "orchestrator");
  assert.equal(persisted.autoStartFailureCode, "orchestrator_unavailable");
  assert.equal(persisted.autoStartRetryAttempts, 0);
  assert.equal(persisted.autoStartRetryDeadlineAt, null);
});

test("auto-start reconciler adopts an arrival that never recorded an outcome, only after the grace", async ({ db }) => {

  const { migration } = await seedAutoStartFailedMigration();
  // Shape left by an `/arrived` request that died after writing `starting`.
  await getDb().update(agentMigrations)
    .set({ failureReason: null, autoStartFailureStage: null, autoStartFailureCode: null })
    .where(eq(agentMigrations.id, migration.id));
  const arrivedAt = new Date("2026-07-05T14:04:00.000Z");

  const early = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-reconciler",
    now: new Date(arrivedAt.getTime() + AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS - 1_000),
  });
  assert.equal(early, null);

  const claimNow = new Date(arrivedAt.getTime() + AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS + 1_000);
  const claim = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-reconciler",
    now: claimNow,
    leaseMs: 30_000,
  });
  assert.ok(claim);
  assert.equal(claim.action, "dispatch");
  assert.equal(claim.candidateVariant, "orphaned_arrival");
  assert.equal(claim.migration.autoStartRetryAttempts, 1);

  // A claim that crashes before recording an outcome is re-adopted once its lease expires.
  const reclaimed = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-reconciler-b",
    now: new Date(claimNow.getTime() + 31_000),
    leaseMs: 30_000,
  });
  assert.ok(reclaimed);
  assert.equal(reclaimed.candidateVariant, "orphaned_arrival");
  assert.equal(reclaimed.migration.autoStartRetryAttempts, 2);
});

test("auto-start reconciler skips untyped legacy stuck rows instead of silently sweeping them", async ({ db }) => {

  const { migration } = await seedAutoStartFailedMigration();
  await getDb().update(agentMigrations)
    .set({ autoStartFailureStage: null, autoStartFailureCode: null })
    .where(eq(agentMigrations.id, migration.id));
  const [before] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  const beforeOutbox = await getDb().select().from(agentMigrationReceiptOutbox)
    .where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));

  const claim = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-reconciler",
    now: new Date("2026-07-05T14:05:00.000Z"),
  });
  assert.equal(claim, null);

  let startAgentCalls = 0;
  let cancelCalls = 0;
  const workerResult = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator: {
      startAgent: async () => {
        startAgentCalls += 1;
        return { outcome: "dispatched" as const };
      },
      sendAgentMigrationCancel: async () => {
        cancelCalls += 1;
      },
    } as never,
    workerId: "server-boot",
    now: new Date("2026-07-05T14:05:01.000Z"),
  });
  assert.deepEqual(workerResult, { autoStart: false, cancellation: false, deadline: false, precopyBeginTimeout: false, sourceArchive: false });
  assert.equal(startAgentCalls, 0);
  assert.equal(cancelCalls, 0);

  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  const afterOutbox = await getDb().select().from(agentMigrationReceiptOutbox)
    .where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));
  assert.deepEqual(migrationSnapshot(persisted), migrationSnapshot(before));
  assert.deepEqual(afterOutbox, beforeOutbox);
});

test("auto-start reconciler is independent, leased, bounded, and terminalizes with receipt", async ({ db }) => {

  const { sourceMachine, targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  const first = await claimAgentMigrationAutoStartRemediation({
    workerId: "steward-a",
    now: new Date("2026-07-05T14:05:00.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(first);
  assert.equal(first.action, "dispatch");
  assert.equal(first.candidateVariant, "typed_failed");
  assert.ok(first.leaseId?.startsWith("steward-a:"));
  assert.equal(first.migration.failureReason, null);
  assert.equal(first.migration.autoStartRetryAttempts, 1);
  assert.equal(first.migration.autoStartRetryDeadlineAt?.toISOString(), "2026-07-05T14:07:00.000Z");

  await recordAgentMigrationAutoStartFailure({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    stage: "start_agent",
    code: "start_threw",
    now: new Date("2026-07-05T14:05:10.000Z"),
  });
  const contended = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-b",
    now: new Date("2026-07-05T14:05:20.000Z"),
  });
  assert.equal(contended, null);

  for (let attempt = 2; attempt <= AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS; attempt += 1) {
    const retryAt = new Date(Date.parse("2026-07-05T14:05:00.000Z") + attempt * 31_000);
    const claim = await claimAgentMigrationAutoStartRemediation({
      workerId: `server-${attempt}`,
      now: retryAt,
      leaseMs: 30_000,
    });
    assert.ok(claim);
    assert.equal(claim.action, "dispatch");
    assert.equal(claim.candidateVariant, "typed_failed");
    assert.equal(claim.migration.autoStartRetryAttempts, attempt);
    await recordAgentMigrationAutoStartFailure({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      stage: "start_agent",
      code: "start_threw",
      now: new Date(retryAt.getTime() + 1_000),
    });
  }

  const terminal = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-terminal",
    now: new Date("2026-07-05T14:08:00.000Z"),
  });
  assert.ok(terminal);
  assert.equal(terminal.action, "terminal");
  assert.equal(terminal.candidateVariant, "typed_failed");
  assert.equal(terminal.migration.state, "failed");
  assert.equal(terminal.migration.failureReason, "auto_start_failed");
  assert.equal(terminal.migration.transportTeardownAt?.toISOString(), "2026-07-05T14:08:00.000Z");
  assert.equal(await zenMigrating(agent.id, new Date("2026-07-05T14:08:01.000Z")), false);

  const outbox = await getDb().select().from(agentMigrationReceiptOutbox).where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]!.receiptKind, "failed");

  const successorProvisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: sourceMachine.id,
    now: new Date("2026-07-05T14:09:00.000Z"),
  });
  const successor = successorProvisioning.migration;
  assert.equal(successor.state, "provisioning");
});

test("orphaned exhausted auto-start dispatch terminalizes on successor worker tick", async ({ db }) => {

  const { targetMachine, agent, migration } = await seedAutoStartFailedMigration();

  const first = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-lost-owner",
    now: new Date("2026-07-05T14:05:00.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(first);
  assert.equal(first.action, "dispatch");
  assert.equal(first.candidateVariant, "typed_failed");
  assert.ok(first.leaseId);

  await getDb().update(agentMigrations)
    .set({
      autoStartRetryAttempts: AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS,
      autoStartRetryDeadlineAt: new Date("2026-07-05T14:07:00.000Z"),
    })
    .where(eq(agentMigrations.id, migration.id));

  let startCalls = 0;
  const result = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator: {
      startAgent: async () => {
        startCalls += 1;
        return { outcome: "dispatched" as const };
      },
      sendAgentMigrationCancel: async () => {},
    } as never,
    workerId: "server-successor",
    now: new Date("2026-07-05T14:05:31.000Z"),
  });

  assert.deepEqual(result, { autoStart: true, cancellation: false, deadline: false, precopyBeginTimeout: false, sourceArchive: false });
  assert.equal(startCalls, 0);

  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(persisted.state, "failed");
  assert.equal(persisted.failureReason, "auto_start_failed");
  assert.equal(persisted.autoStartFailureStage, "start_agent");
  assert.equal(persisted.autoStartFailureCode, "start_not_dispatched");
  assert.equal(persisted.autoStartRemediationLeaseId, null);
  assert.equal(persisted.autoStartRemediationLeaseExpiresAt, null);
  assert.equal(await zenMigrating(agent.id, new Date("2026-07-05T14:05:32.000Z")), false);

  const outbox = await getDb().select().from(agentMigrationReceiptOutbox).where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]!.receiptKind, "failed");

  const surfaces = await getDb().select().from(agentMigrationReceiptChannels).where(eq(agentMigrationReceiptChannels.migrationId, migration.id));
  assert.equal(surfaces.length, 1);
  const [surfaceShape] = await getDb().select({
    agentMembers: sql<number>`(SELECT count(*)::int FROM channel_agents WHERE channel_id = ${surfaces[0]!.channelId})`,
    humanMembers: sql<number>`(SELECT count(*)::int FROM channel_humans WHERE channel_id = ${surfaces[0]!.channelId})`,
  }).from(channels).where(eq(channels.id, surfaces[0]!.channelId));
  assert.equal(surfaceShape?.agentMembers, 1);
  assert.equal(surfaceShape?.humanMembers, 0);

  await assert.rejects(
    () => recordAgentMigrationAutoStartFailure({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      stage: "start_agent",
      code: "start_threw",
      remediationLeaseId: first.leaseId,
      now: new Date("2026-07-05T14:05:33.000Z"),
    }),
    /MIGRATION_NOT_STARTING/,
  );
});

test("server remediation worker dispatches post-arrival auto-start and completes with receipt", async ({ db }) => {

  const { targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  await getDb().update(agentMigrations)
    .set({ transferSummary: TEST_TRANSFER_SUMMARY })
    .where(eq(agentMigrations.id, migration.id));
  let startedAgentId: string | null = null;

  const result = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator: {
      startAgent: async (agentId: string) => {
        startedAgentId = agentId;
        return { outcome: "dispatched" as const };
      },
      sendAgentMigrationCancel: async () => {},
    } as never,
    workerId: "server-remediation",
    now: new Date("2026-07-05T14:05:00.000Z"),
  });

  assert.deepEqual(result, { autoStart: true, cancellation: false, deadline: false, precopyBeginTimeout: false, sourceArchive: false });
  assert.equal(startedAgentId, agent.id);
  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(persisted.state, "completed");
  assert.equal(persisted.failureReason, null);
  assert.equal(persisted.autoStartRetryAttempts, 1);
  assert.equal(persisted.targetMachineId, targetMachine.id);
  const outbox = await getDb().select().from(agentMigrationReceiptOutbox).where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]!.receiptKind, "completed");
});

test("remediation worker stop prevents new claims while durable leases allow safe successor recovery", async ({ db }) => {

  const worker = startAgentMigrationRemediationWorker({
    io: fakeIo() as never,
    orchestrator: {
      startAgent: async () => ({ outcome: "dispatched" as const }),
      sendAgentMigrationCancel: async () => {},
    } as never,
    workerId: "server-stopping",
    intervalMs: 5,
  });
  worker.stop();

  const { targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  await getDb().update(agentMigrations)
    .set({ transferSummary: TEST_TRANSFER_SUMMARY })
    .where(eq(agentMigrations.id, migration.id));
  await sleep(20);
  const [afterStop] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(afterStop.autoStartRetryAttempts, 0);
  assert.equal(afterStop.autoStartRemediationLeaseId, null);

  const first = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-first",
    now: new Date("2026-07-05T14:05:00.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(first);
  assert.equal(first.action, "dispatch");
  assert.ok(first.leaseId);

  const [firstOwnerRow] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.ok(firstOwnerRow);
  const firstOwnerSnapshot = migrationSnapshot(firstOwnerRow);

  await assert.rejects(
    () => recordAgentMigrationAutoStartFailure({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      stage: "start_agent",
      code: "start_threw",
      remediationLeaseId: first.leaseId,
      now: new Date("2026-07-05T14:05:31.000Z"),
    }),
    /MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE/,
  );
  const [afterExpiredFailure] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.ok(afterExpiredFailure);
  assert.deepEqual(migrationSnapshot(afterExpiredFailure), firstOwnerSnapshot);

  await assert.rejects(
    () => completeAgentMigrationAutoStart({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      remediationLeaseId: first.leaseId,
      now: new Date("2026-07-05T14:05:31.000Z"),
    }),
    /MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE/,
  );
  const [afterExpiredComplete] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.ok(afterExpiredComplete);
  assert.deepEqual(migrationSnapshot(afterExpiredComplete), firstOwnerSnapshot);

  const successor = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-successor",
    now: new Date("2026-07-05T14:05:31.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(successor);
  assert.equal(successor.action, "dispatch");
  assert.notEqual(successor.leaseId, first.leaseId);
  assert.equal(successor.migration.autoStartRetryAttempts, 2);

  await assert.rejects(
    () => recordAgentMigrationAutoStartFailure({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      stage: "start_agent",
      code: "start_threw",
      remediationLeaseId: first.leaseId,
      now: new Date("2026-07-05T14:05:32.000Z"),
    }),
    /MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE/,
  );
  await assert.rejects(
    () => completeAgentMigrationAutoStart({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      remediationLeaseId: first.leaseId,
      now: new Date("2026-07-05T14:05:33.000Z"),
    }),
    /MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE/,
  );

  const completed = await completeAgentMigrationAutoStart({
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    remediationLeaseId: successor.leaseId,
    now: new Date("2026-07-05T14:05:34.000Z"),
  });
  assert.equal(completed.state, "completed");
});

test("auto-start reconciler terminalizes when deadline expires even before max attempts", async ({ db }) => {

  const { migration } = await seedAutoStartFailedMigration();

  const first = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-a",
    now: new Date("2026-07-05T14:05:00.000Z"),
  });
  assert.ok(first);
  assert.equal(first.action, "dispatch");

  await getDb().update(agentMigrations)
    .set({ failureReason: "auto_start_failed" })
    .where(eq(agentMigrations.id, migration.id));

  const terminal = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-deadline",
    now: new Date(Date.parse("2026-07-05T14:05:00.000Z") + AGENT_MIGRATION_AUTO_START_REMEDIATION_WINDOW_MS),
  });
  assert.ok(terminal);
  assert.equal(terminal.action, "terminal");
  assert.equal(terminal.migration.state, "failed");
});

test("an explicit start settles an arrived migration whose auto-start retries ran out", async ({ db }) => {

  const { targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  await getDb().update(agentMigrations)
    .set({ autoStartRetryAttempts: AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS })
    .where(eq(agentMigrations.id, migration.id));
  const terminal = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-exhausted",
    now: new Date("2026-07-05T14:05:00.000Z"),
  });
  assert.ok(terminal);
  assert.equal(terminal.migration.state, "failed");
  assert.equal(isAutoStartFailedAfterArrival(terminal.migration), true);

  const completeInput = {
    migrationId: migration.id,
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-06T09:00:00.000Z"),
  };
  // Without the flag a failed row stays failed (the remediation worker and the arrival route never pass it).
  await assert.rejects(() => completeAgentMigrationAutoStart(completeInput), /MIGRATION_NOT_STARTING/);

  const completed = await completeAgentMigrationAutoStart({ ...completeInput, settleFailedAutoStart: true });
  assert.equal(completed.state, "completed");
  assert.equal(completed.failureReason, null);
  assert.equal(completed.revision, terminal.migration.revision + 1);
  assert.equal(completed.autoStartFailureStage, terminal.migration.autoStartFailureStage);
  assert.equal(completed.autoStartFailureCode, terminal.migration.autoStartFailureCode);
  assert.equal(isAutoStartFailedAfterArrival(completed), false);
});

test("an explicit start leaves an auto-start-failed migration alone once a newer migration exists", async ({ db }) => {

  const { sourceMachine, targetMachine, agent, migration } = await seedAutoStartFailedMigration();
  await getDb().update(agentMigrations)
    .set({ autoStartRetryAttempts: AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS })
    .where(eq(agentMigrations.id, migration.id));
  const terminal = await claimAgentMigrationAutoStartRemediation({
    workerId: "server-exhausted",
    now: new Date("2026-07-05T14:05:00.000Z"),
  });
  assert.equal(terminal?.migration.state, "failed");
  await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: sourceMachine.id,
    now: new Date("2026-07-06T08:00:00.000Z"),
  });

  await assert.rejects(
    () => completeAgentMigrationAutoStart({
      migrationId: migration.id,
      agentId: agent.id,
      targetMachineId: targetMachine.id,
      settleFailedAutoStart: true,
      now: new Date("2026-07-06T09:00:00.000Z"),
    }),
    /MIGRATION_SUPERSEDED/,
  );
  const [after] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(after?.state, "failed");
});

test("stale post-arrival auto-start dispatch is reclaimable exactly once", async ({ db }) => {

  const { server, targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
  });
  const { migration } = provisioning;
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z"));
  const arrivalInput = {
    migrationId: migration.id,
    migrationGeneration: agentMigrationGeneration(arriving),
    serverId: server.id,
    targetMachineId: targetMachine.id,
  };
  const first = await markAgentMigrationTargetImportArrived({
    ...arrivalInput,
    now: new Date("2026-07-05T14:04:00.000Z"),
  });
  assert.equal(first.autoStart, "dispatch");

  const withinLease = await markAgentMigrationTargetImportArrived({
    ...arrivalInput,
    now: new Date("2026-07-05T14:04:29.999Z"),
  });
  assert.equal(withinLease.autoStart, "observe");

  const reclaimAt = new Date(new Date("2026-07-05T14:04:00.000Z").getTime() + AGENT_MIGRATION_AUTO_START_LEASE_MS);
  const replays = await Promise.all([
    markAgentMigrationTargetImportArrived({ ...arrivalInput, now: reclaimAt }),
    markAgentMigrationTargetImportArrived({ ...arrivalInput, now: reclaimAt }),
  ]);
  assert.deepEqual(replays.map((result) => result.autoStart).sort(), ["dispatch", "observe"]);

  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(persisted.state, "starting");
  assert.equal(persisted.failureReason, null);
});

test("active migration unique index prevents split-brain migration grants for one agent", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();

  await beginTestAgentMigration({ agentId: agent.id, targetMachineId: targetMachine.id });
  await assert.rejects(async () => {
    try {
      await beginTestAgentMigration({ agentId: agent.id, targetMachineId: targetMachine.id });
    } catch (err) {
      const message = `${err instanceof Error ? err.message : String(err)} ${(err as { cause?: unknown })?.cause ?? ""}`;
      assert.match(message, /idx_agent_migrations_active_agent|duplicate key|constraint/i);
      throw err;
    }
  });

  const rows = await getDb().select().from(agentMigrations).where(eq(agentMigrations.agentId, agent.id));
  assert.equal(rows.length, 1);
});

test("transport-lost keeps the daemon's detailed cause while failure_reason stays in the known set", async ({ db }) => {

  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({ agentId: agent.id, targetMachineId: targetMachine.id });
  const { migration } = provisioning;

  const failed = await markAgentMigrationTransportLostForComputer({
    migrationId: migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    detailCode: "MIGRATION_TARGET_IMPORT_ARRIVED_FAILED:503:migration_source_workspace_archive_failed",
    message: "MIGRATION_TARGET_IMPORT_ARRIVED_FAILED:503:migration_source_workspace_archive_failed",
  });
  assert.equal(failed.state, "failed");
  assert.equal(failed.failureReason, "MIGRATION_TRANSPORT_LOST");
  assert.equal(
    failed.transportErrorCode,
    "MIGRATION_TARGET_IMPORT_ARRIVED_FAILED:503:migration_source_workspace_archive_failed",
  );

  // A repeated report from the other side is idempotent on the known reason.
  const repeated = await markAgentMigrationTransportLostForComputer({
    migrationId: migration.id,
    serverId: server.id,
    machineId: targetMachine.id,
    detailCode: "FETCH_ECONNRESET",
  });
  assert.equal(repeated.revision, failed.revision);
  assert.equal(repeated.transportErrorCode, failed.transportErrorCode);
});

test("a pre-flip migration whose transfer run was lost is re-provisioned under a new transport generation", async ({ db }) => {

  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-original",
    transportLeaseMs: 60 * 60 * 1000,
    transportMaxBytes: 10_000,
  });
  const oldGeneration = provisioned.migration.transportGeneration!;
  const provision = {
    provider: "object_store" as const,
    sessionId: "session-rotated",
    leaseMs: 60 * 60 * 1000,
    maxBytes: 10_000,
    storageKey: "rotated",
  };

  // A lease younger than the minimum age may still be in flight: leave it alone.
  assert.equal(await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: oldGeneration,
    provision,
    now: new Date(t0.getTime() + 5_000),
  }), null);

  const later = new Date(t0.getTime() + AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS + 1_000);
  const rotated = await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: oldGeneration,
    provision,
    now: later,
  });
  assert.ok(rotated);
  assert.notEqual(rotated.migration.transportGeneration, oldGeneration);
  assert.equal(rotated.migration.transportLeaseId, "session-rotated");
  assert.equal(rotated.migration.transportControlSha256, null);
  assert.equal(rotated.migration.sourceQuiesceReceipt, null);
  assert.equal(rotated.migration.transportExpectedMigrationRevision, rotated.migration.revision);
  assert.equal(rotated.source.message.transportGeneration, rotated.migration.transportGeneration);
  assert.equal(rotated.target?.message.transportGeneration, rotated.migration.transportGeneration);
  assert.notEqual(rotated.source.message.bearerToken, provisioned.source.message.bearerToken);

  // Only the generation that was observed missing is replaced (no double rotation).
  assert.equal(await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: oldGeneration,
    provision,
    now: new Date(later.getTime() + 60_000),
  }), null);

  // The old generation's still-running peer reports transport-lost: ignored.
  const afterStale = await markAgentMigrationTransportLostForComputer({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: targetMachine.id,
    code: "MIGRATION_GENERATION_STALE",
    transportGeneration: oldGeneration,
  });
  assert.equal(afterStale.state, provisioned.migration.state);
  assert.equal(afterStale.revision, rotated.migration.revision);

  // A failure in the current generation still fails the migration.
  const failed = await markAgentMigrationTransportLostForComputer({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: sourceMachine.id,
    transportGeneration: rotated.migration.transportGeneration,
  });
  assert.equal(failed.state, "failed");

  // Post-flip / terminal rows are never re-provisioned.
  assert.equal(await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: rotated.migration.transportGeneration!,
    provision,
    now: new Date(later.getTime() + 120_000),
  }), null);
});

test("a target that lost its run gets its lease re-issued under the same generation, even after upload", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-target-reissue",
    transportLeaseMs: 60 * 60 * 1000,
    transportMaxBytes: 10_000,
  });
  const generation = provisioned.migration.transportGeneration!;
  const later = new Date(t0.getTime() + AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS + 1_000);
  // Upload already completed: the row is `ready`. The source no longer matters; the target does.
  await getDb().update(agentMigrations).set({ state: "ready" }).where(eq(agentMigrations.id, provisioned.migration.id));
  const [ready] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(agentMigrationLostRunRecovery(ready, "source", later), null);
  assert.equal(agentMigrationLostRunRecovery(ready, "target", later), "reissue_target_lease");
  assert.equal(agentMigrationLostRunRecovery(ready, "target", new Date(t0.getTime() + 1_000)), null, "in-flight first lease");

  const delivery = await reissueAgentMigrationTargetLease({
    migrationId: ready.id,
    expectedTransportGeneration: generation,
    now: later,
  });
  assert.ok(delivery);
  assert.equal(delivery.role, "target");
  assert.equal(delivery.message.transportGeneration, generation, "same generation: the download resumes");
  assert.notEqual(delivery.message.bearerToken, provisioned.target.message.bearerToken);
  const [after] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, ready.id));
  assert.equal(after.revision, ready.revision, "no revision bump");
  assert.equal(after.sourceTransportTokenHash, ready.sourceTransportTokenHash);
  assert.notEqual(after.targetTransportTokenHash, ready.targetTransportTokenHash);

  // A superseded generation or a post-flip row is not re-issued.
  assert.equal(await reissueAgentMigrationTargetLease({
    migrationId: ready.id,
    expectedTransportGeneration: "agent_migration_transport:other",
    now: later,
  }), null);
  await getDb().update(agentMigrations).set({ state: "arriving" }).where(eq(agentMigrations.id, ready.id));
  assert.equal(await reissueAgentMigrationTargetLease({
    migrationId: ready.id,
    expectedTransportGeneration: generation,
    now: later,
  }), null);
});

test("elapsed deadlines exit the zen migrating gate on read, and only the sweep aborts and frees the grant", async ({ db }) => {

  const { sourceMachine, targetMachine, agent } = await seedMigrationFixture();

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
    prepDeadlineMs: 1000,
  });
  const { migration } = provisioning;
  const [before] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));

  assert.equal(await zenMigrating(agent.id, new Date("2026-07-05T14:00:00.500Z")), true);
  const afterDeadline = new Date("2026-07-05T14:00:02.000Z");
  const expired = await getAgentMigrationGateStatus(agent.id, getDb(), afterDeadline);
  assert.equal(expired.migration, null, "an expired migration no longer gates delivery");
  assert.equal(await zenMigrating(agent.id, afterDeadline), false);
  const status = await getLatestAgentMigration(agent.id, getDb(), afterDeadline);
  assert.equal(status?.id, migration.id);
  assert.equal(status?.state, "aborted", "the status read reports the migration as the sweep will leave it");
  assert.equal(status?.abortReason, "prep-deadline");

  // Reads are pure: the row, its receipts, and the agent's machine are untouched.
  const [unchanged] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.deepEqual(unchanged, before);
  assert.deepEqual(await getDb().select().from(agentMigrationReceiptOutbox)
    .where(eq(agentMigrationReceiptOutbox.migrationId, migration.id)), []);
  const [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.machineId, sourceMachine.id, "pre-flip, delivery stays on the source");

  const swept = await sweepElapsedAgentMigrationDeadline({ now: afterDeadline });
  assert.equal(swept?.id, migration.id);
  const [aborted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(aborted.state, "aborted");
  assert.equal(aborted.abortReason, "prep-deadline");
  assert.equal(aborted.revision, status?.revision, "the projection matches what the sweep wrote");

  const retryProvisioning = await beginTestAgentMigration({ agentId: agent.id, targetMachineId: targetMachine.id });
  const retry = retryProvisioning.migration;
  assert.equal(retry.state, "provisioning");
});

test("a post-flip expired migration stops gating on read and stays on the target until the sweep aborts it", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
    arrivalDeadlineMs: 60_000,
  });
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:00:01.000Z") });
  await startTestAgentMigrationTransfer(provisioning.migration.id, new Date("2026-07-05T14:00:02.000Z"));
  const arriving = await flipTestAgentMigration(provisioning.migration.id, new Date("2026-07-05T14:00:03.000Z"));
  assert.equal(arriving.state, "arriving");
  const afterDeadline = new Date(arriving.arrivalDeadlineAt.getTime() + 1_000);

  assert.equal((await getAgentMigrationGateStatus(agent.id, getDb(), afterDeadline)).migration, null);
  assert.equal((await getLatestAgentMigration(agent.id, getDb(), afterDeadline))?.abortReason, "arrival-deadline");
  const [unchanged] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, arriving.id));
  assert.equal(unchanged.state, "arriving");
  assert.equal(unchanged.revision, arriving.revision);
  const [agentRow] = await getDb().select().from(agents).where(eq(agents.id, agent.id));
  assert.equal(agentRow.machineId, targetMachine.id, "post-flip, delivery goes to the target");

  const swept = await sweepElapsedAgentMigrationDeadline({ now: afterDeadline });
  assert.equal(swept?.state, "aborted");
  assert.equal(swept?.abortReason, "arrival-deadline");
});

test("remediation sweeps an elapsed deadline without any delivery touching the agent", async ({ db }) => {

  const { targetMachine, agent } = await seedMigrationFixture();
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
    prepDeadlineMs: 1000,
  });
  const { migration } = provisioning;

  assert.equal(await sweepElapsedAgentMigrationDeadline({ now: new Date("2026-07-05T14:00:00.500Z") }), null);

  const sink = new MemoryTraceSink();
  const orchestrator = new AgentOrchestrator(makeAvailableReplicaStateStore(), undefined, new BasicTracer({ sink }));
  const migrationAbortedEvents = () => sink.getAllSpans()
    .filter((span) => span.name === "server.agent.migration.deadline_expired")
    .flatMap((span) => span.events)
    .filter((event) => event.name === "agent.lifecycle.event" && event.attrs?.event_type === "migration_aborted");
  const result = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator,
    workerId: "server-sweeper",
    now: new Date("2026-07-05T14:00:02.000Z"),
  });
  assert.equal(result.deadline, true);

  const [aborted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(aborted.state, "aborted");
  assert.equal(aborted.abortReason, "prep-deadline");
  // The agent is told (the receipt is queued with the abort, not a precondition of it).
  const abortedReceipts = await getDb().select().from(agentMigrationReceiptOutbox)
    .where(eq(agentMigrationReceiptOutbox.migrationId, migration.id));
  assert.deepEqual(abortedReceipts.map((row) => row.receiptKind), ["aborted"]);
  // The sweep's abort emits migration_aborted, once.
  const emitted = migrationAbortedEvents();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.attrs?.reason, "migration_abort");
  assert.equal(
    emitted[0]!.attrs?.idempotency_key,
    `agent_migration:${migration.supportRef}:migration_aborted:${aborted.revision}`,
  );

  const again = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator,
    workerId: "server-sweeper",
    now: new Date("2026-07-05T14:00:03.000Z"),
  });
  assert.equal(again.deadline, false);
  assert.equal(migrationAbortedEvents().length, 1, "a later tick does not re-emit");
  assert.equal(await sweepElapsedAgentMigrationDeadline({ now: new Date("2026-07-05T14:00:03.000Z") }), null);
});

test("migration aborted lifecycle event uses control-class names without leaking grant keys", async ({ db }) => {

  const { targetMachine, sourceMachine, agent } = await seedMigrationFixture();

  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: new Date("2026-07-05T14:00:00.000Z"),
  });
  const { migration } = provisioning;
  const preFlipAbortEvent = createAgentMigrationLifecycleEvent({
    migration,
    occurredAt: "2026-07-05T14:00:00.000Z",
  });
  assert.equal(preFlipAbortEvent.eventType, "migration_aborted");
  assert.equal(preFlipAbortEvent.reason, "migration_abort");
  assert.equal(preFlipAbortEvent.machineId, sourceMachine.id);
  assert.equal(preFlipAbortEvent.correlationId, `agent_migration:${migration.supportRef}`);
  assert.equal(preFlipAbortEvent.idempotencyKey, `agent_migration:${migration.supportRef}:migration_aborted:${migration.revision}`);

  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-05T14:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-05T14:02:00.000Z"));
  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-05T14:03:00.000Z"));

  const arrivingAbortEvent = createAgentMigrationLifecycleEvent({ migration: arriving });
  assert.equal(arrivingAbortEvent.reason, "migration_abort");
  assert.equal(arrivingAbortEvent.machineId, targetMachine.id);
});

test("safe cancel terminalizes, keeps cleanup fenced, and lets server/steward retry independently", async ({ db }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "cancel-session",
    now: new Date("2026-08-03T08:00:00.000Z"),
  });
  assert.match(provisioned.migration.supportRef, /^mig_[A-Za-z0-9_-]{22}$/);

  const requested = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: provisioned.migration.supportRef,
    expectedRevision: provisioned.migration.revision,
    initiatedByUserId: user.id,
    reason: "owner_cancel",
    now: new Date("2026-08-03T08:00:01.000Z"),
  });
  assert.equal(requested.migration.state, "canceled_pre_flip");
  assert.equal(requested.migration.cancelTransportGeneration, provisioned.migration.transportGeneration);
  assert.equal(requested.dispatch, "required");
  const generation = requested.migration.cancelGeneration!;
  const transportGeneration = requested.migration.cancelTransportGeneration!;
  const deliveries = buildAgentMigrationCancellationDeliveries(requested.migration);
  assert.deepEqual(deliveries.map((delivery) => [delivery.message.role, delivery.message.stopAgent]), [
    ["source", false],
    ["target", false],
  ]);

  const afterLegacyDeadlines = new Date("2030-08-03T08:00:00.000Z");
  assert.equal(
    planZenMigratingDelivery({ migration: requested.migration, now: afterLegacyDeadlines }).action,
    "deliver",
  );
  const gateDuringCancellation = await getAgentMigrationGateStatus(agent.id, undefined, afterLegacyDeadlines);
  assert.equal(gateDuringCancellation.migration, null);
  await assert.rejects(
    () => markAgentMigrationTransportLostForComputer({
      migrationId: requested.migration.id,
      serverId: server.id,
      machineId: sourceMachine.id,
      now: afterLegacyDeadlines,
    }),
    /MIGRATION_NOT_ACTIVE/,
  );
  assert.equal(await sweepElapsedAgentMigrationDeadline({ now: afterLegacyDeadlines }), null);

  const duplicateRequest = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: provisioned.migration.supportRef,
    expectedRevision: provisioned.migration.revision,
    initiatedByUserId: user.id,
    reason: "duplicate",
    now: new Date("2026-08-03T08:00:02.000Z"),
  });
  assert.equal(duplicateRequest.dispatch, "none");
  assert.equal(duplicateRequest.migration.cancelGeneration, generation);
  assert.equal(duplicateRequest.migration.revision, requested.migration.revision);

  const retried = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-cleanup-worker-a",
    now: new Date("2026-08-03T08:00:02.000Z"),
  });
  assert.equal(retried?.dispatch, "required");
  assert.equal(retried?.migration.cancelGeneration, generation);
  assert.equal(retried?.migration.cancelDispatchAttempts, 2);
  assert.ok(retried?.leaseId);
  const contended = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-cleanup-worker-b",
    now: new Date("2026-08-03T08:00:02.100Z"),
  });
  assert.equal(contended, null);
  const lastDispatch = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-cleanup-worker-b",
    now: new Date("2026-08-03T08:00:40.000Z"),
  });
  assert.equal(lastDispatch?.dispatch, "required");
  assert.equal(lastDispatch?.migration.cancelDispatchAttempts, 3);
  const exhausted = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-cleanup-worker-a",
    now: new Date("2026-08-03T08:01:11.000Z"),
  });
  assert.ok(exhausted);
  assert.equal(exhausted.dispatch, "none");
  assert.equal(exhausted.migration.cancelErrorCode, "cancel_dispatch_retry_exhausted");
  assert.ok(exhausted.migration.cancelNeedsAttentionAt);
  await assert.rejects(
    () => acknowledgeAgentMigrationCancellation({
      migrationId: requested.migration.id,
      migrationRef: requested.migration.supportRef,
      transportGeneration: "stale-transport-generation",
      cancelGeneration: generation,
      serverId: server.id,
      machineId: sourceMachine.id,
      role: "source",
      outcome: "cleaned",
    }),
    /MIGRATION_GENERATION_STALE/,
  );

  const sourceAck = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration,
    cancelGeneration: generation,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    outcome: "cleaned",
    now: new Date("2026-08-03T08:00:03.000Z"),
  });
  assert.equal(sourceAck.state, "canceled_pre_flip");
  assert.equal(sourceAck.cancelSourceOutcome, "cleaned");
  assert.ok(sourceAck.canceledAt);
  assert.ok(sourceAck.cancelNeedsAttentionAt);

  const terminal = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration,
    cancelGeneration: generation,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    outcome: "cleaned",
    now: new Date("2026-08-03T08:00:04.000Z"),
  });
  assert.equal(terminal.state, "canceled_pre_flip");
  assert.equal(terminal.cancelNeedsAttentionAt, null);
  assert.equal(projectAgentMigrationUpdatedPayload(terminal).authority, "source");
  assert.equal(projectAgentMigrationUpdatedPayload(terminal).migrationRef, provisioned.migration.supportRef);

  const duplicateAck = await acknowledgeAgentMigrationCancellation({
    migrationId: retried.migration.id,
    migrationRef: retried.migration.supportRef,
    transportGeneration,
    cancelGeneration: generation,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    outcome: "cleaned",
  });
  assert.equal(duplicateAck.revision, terminal.revision);
});

test("server remediation worker dispatches pending migration cancellation deliveries", async ({ db }) => {

  const { user, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "worker-cancel-session",
    now: new Date("2026-08-03T08:00:00.000Z"),
  });
  const requested = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: provisioned.migration.supportRef,
    expectedRevision: provisioned.migration.revision,
    initiatedByUserId: user.id,
    reason: "owner_cancel",
    now: new Date("2026-08-03T08:00:01.000Z"),
  });
  const sent: Array<{ machineId: string; role: string; migrationRef: string }> = [];

  const result = await drainAgentMigrationRemediation({
    io: fakeIo() as never,
    orchestrator: {
      startAgent: async () => ({ outcome: "dispatched" as const }),
      sendAgentMigrationCancel: async (machineId: string, message: { role: string; migrationRef: string }) => {
        sent.push({ machineId, role: message.role, migrationRef: message.migrationRef });
      },
    } as never,
    workerId: "server-cancel-worker",
    now: new Date("2026-08-03T08:00:02.000Z"),
  });

  assert.deepEqual(result, { autoStart: false, cancellation: true, deadline: false, precopyBeginTimeout: false, sourceArchive: false });
  assert.deepEqual(sent, [
    { machineId: sourceMachine.id, role: "source", migrationRef: requested.migration.supportRef },
    { machineId: targetMachine.id, role: "target", migrationRef: requested.migration.supportRef },
  ]);
  const [persisted] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, requested.migration.id));
  assert.equal(persisted.cancelDispatchAttempts, 2);
  assert.ok(persisted.cancelCleanupLeaseId?.startsWith("server-cancel-worker:"));
  assert.equal(persisted.cancelNeedsAttentionAt, null);
});

test("cancellation cleanup stale owners cannot write after durable lease successor claim", async ({ db }) => {

  const { user, sourceMachine, targetMachine, agent, server } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "worker-cancel-stale-session",
    now: new Date("2026-08-03T08:00:00.000Z"),
  });
  const requested = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: provisioned.migration.supportRef,
    expectedRevision: provisioned.migration.revision,
    initiatedByUserId: user.id,
    reason: "owner_cancel",
    now: new Date("2026-08-03T08:00:01.000Z"),
  });
  const first = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-first",
    now: new Date("2026-08-03T08:00:02.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(first);
  assert.equal(first.dispatch, "required");
  assert.ok(first.leaseId);

  const [firstOwnerRow] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, requested.migration.id));
  assert.ok(firstOwnerRow);
  const firstOwnerSnapshot = migrationSnapshot(firstOwnerRow);

  await assert.rejects(
    () => acknowledgeAgentMigrationCancellation({
      migrationId: requested.migration.id,
      migrationRef: requested.migration.supportRef,
      transportGeneration: requested.migration.cancelTransportGeneration!,
      cancelGeneration: requested.migration.cancelGeneration!,
      serverId: server.id,
      machineId: sourceMachine.id,
      role: "source",
      outcome: "needs_attention",
      cleanupLeaseId: first.leaseId,
      errorCode: "late_owner_before_successor",
      now: new Date("2026-08-03T08:00:33.000Z"),
    }),
    /MIGRATION_CANCEL_CLEANUP_LEASE_STALE/,
  );
  const [afterExpiredAttention] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, requested.migration.id));
  assert.ok(afterExpiredAttention);
  assert.deepEqual(migrationSnapshot(afterExpiredAttention), firstOwnerSnapshot);

  const successor = await claimAgentMigrationCancellationCleanup({
    workerId: "cancel-successor",
    now: new Date("2026-08-03T08:00:33.000Z"),
    leaseMs: 30_000,
  });
  assert.ok(successor);
  assert.equal(successor.dispatch, "required");
  assert.notEqual(successor.leaseId, first.leaseId);

  await assert.rejects(
    () => acknowledgeAgentMigrationCancellation({
      migrationId: requested.migration.id,
      migrationRef: requested.migration.supportRef,
      transportGeneration: requested.migration.cancelTransportGeneration!,
      cancelGeneration: requested.migration.cancelGeneration!,
      serverId: server.id,
      machineId: sourceMachine.id,
      role: "source",
      outcome: "needs_attention",
      cleanupLeaseId: first.leaseId,
      errorCode: "late_owner",
      now: new Date("2026-08-03T08:00:34.000Z"),
    }),
    /MIGRATION_CANCEL_CLEANUP_LEASE_STALE/,
  );

  const attention = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration: requested.migration.cancelTransportGeneration!,
    cancelGeneration: requested.migration.cancelGeneration!,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    outcome: "needs_attention",
    cleanupLeaseId: successor.leaseId,
    errorCode: "successor_owner",
    now: new Date("2026-08-03T08:00:35.000Z"),
  });
  assert.equal(attention.cancelErrorCode, "successor_owner");
});

test("cancel recovery teeth prove unavailable control, released gate, and next migration admission", async ({ db }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const migrationStartedAt = new Date("2026-08-03T08:30:00.000Z");
  const transferDeadlineAt = new Date(migrationStartedAt.getTime() + 60_000);
  const arrivalDeadlineAt = new Date(migrationStartedAt.getTime() + 120_000);
  const activeGateNow = new Date(migrationStartedAt.getTime() + 2_000);
  const postTerminalNow = new Date(migrationStartedAt.getTime() + 4_000);
  // deliverMessageToAgent reaches the migration gate through currentDate(), so
  // this fixture must own the clock instead of relying on a future wall date.
  vi.useFakeTimers({ toFake: ["Date"], now: activeGateNow });
  const [nextTargetMachine] = await getDb().insert(machines).values({
    id: "66666666-6666-6666-6666-666666666666",
    serverId: server.id,
    userId: user.id,
    name: "next-target-mac",
    apiKeyHash: "next-target-key",
    runtimes: ["codex"],
    lastHeartbeat: migrationStartedAt,
  }).returning();
  assert.ok(nextTargetMachine);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "cancel-recovery-teeth",
    now: migrationStartedAt,
  });
  const [active] = await getDb().update(agentMigrations)
    .set({
      state: "in_transit",
      transportGeneration: "cancel-recovery-generation",
      transferDeadlineAt,
      arrivalDeadlineAt,
      updatedAt: new Date("2026-08-03T08:30:01.000Z"),
    })
    .where(eq(agentMigrations.id, provisioned.migration.id))
    .returning();
  assert.ok(active);
  const [messageChannel] = await getDb().insert(channels).values({
    serverId: server.id,
    name: "migration-control-proof",
    type: "channel",
  }).returning();
  assert.ok(messageChannel);
  await getDb().insert(channelAgents).values({
    channelId: messageChannel.id,
    agentId: agent.id,
  });
  const orchestrator = new TestAgentOrchestrator();
  await orchestrator.registerMachine(sourceMachine.id, server.id, makeFakeMachineWs() as never);
  let canceled: Awaited<ReturnType<typeof requestAgentMigrationCancellation>> | null = null;
  try {
    const controlDecision = planZenMigratingDelivery({
      migration: {
        state: active.state,
        prepDeadlineAt: active.prepDeadlineAt,
        transferDeadlineAt: active.transferDeadlineAt,
        arrivalDeadlineAt: active.arrivalDeadlineAt,
      },
      now: activeGateNow,
    });
    if (controlDecision.action !== "queue") {
      throw new Error("CANNOT_RUN_CANCEL_RECOVERY_UNAVAILABLE_CONTROL_MISSING");
    }
    const activeGateMessage = await createMessage(
      messageChannel.id,
      "user",
      user.id,
      "ordinary message while migration gate is active",
    );
    const activeGateDelivery = await deliverMessageToAgent(
      orchestrator,
      activeGateMessage.id,
      agent.id,
      { requireQueueReceipt: true },
    );
    assert.deepEqual(activeGateDelivery, { status: "queued", reason: "control_gate_inbox" });
    assert.deepEqual(
      orchestrator.peekPendingMessages(agent.id).map((message) => message.message_id),
      [activeGateMessage.id],
    );

    canceled = await requestAgentMigrationCancellation({
      agentId: agent.id,
      migrationRef: active.supportRef,
      expectedRevision: active.revision,
      initiatedByUserId: user.id,
      reason: "owner_cancel",
      now: new Date("2026-08-03T08:30:03.000Z"),
    });
    assert.equal(canceled.migration.state, "canceled_pre_flip");
    assert.equal(await zenMigrating(agent.id, postTerminalNow), false);
    assert.equal((await getAgentMigrationGateStatus(agent.id, undefined, postTerminalNow)).migration, null);
    assert.equal(
      planZenMigratingDelivery({
        migration: canceled.migration,
        now: postTerminalNow,
      }).action,
      "deliver",
    );
    vi.setSystemTime(postTerminalNow);
    const postTerminalMessage = await createMessage(
      messageChannel.id,
      "user",
      user.id,
      "ordinary message after migration terminalization",
    );
    const postTerminalDelivery = await deliverMessageToAgent(
      orchestrator,
      postTerminalMessage.id,
      agent.id,
      { requireQueueReceipt: true },
    );
    assert.deepEqual(postTerminalDelivery, { status: "queued", reason: "replayable_inbox" });
    assert.deepEqual(
      orchestrator.peekPendingMessages(agent.id).map((message) => message.message_id),
      [activeGateMessage.id, postTerminalMessage.id],
    );
    assert.deepEqual(orchestrator.deliverMessageCalls, [activeGateMessage.id, postTerminalMessage.id]);
  } finally {
    orchestrator.shutdown();
  }
  assert.ok(canceled);

  const successor = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: nextTargetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "cancel-recovery-successor",
    now: new Date("2026-08-03T08:30:05.000Z"),
  });
  assert.equal(successor.migration.state, "provisioning");
  assert.notEqual(successor.migration.id, canceled.migration.id);
});

test("post-flip cancel truthfully retains target authority", async ({ db }) => {

  const { user, server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "post-flip-cancel-session",
    now: new Date("2026-08-03T09:00:00.000Z"),
  });
  const flippedAt = new Date("2026-08-03T09:00:01.000Z");
  const [flipped] = await getDb().update(agentMigrations)
    .set({ state: "arriving", flippedAt, revision: provisioned.migration.revision + 1, updatedAt: flippedAt })
    .where(eq(agentMigrations.id, provisioned.migration.id))
    .returning();
  await getDb().update(agents).set({ machineId: targetMachine.id, updatedAt: flippedAt }).where(eq(agents.id, agent.id));

  const requested = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: flipped.supportRef,
    expectedRevision: flipped.revision,
    initiatedByUserId: user.id,
    reason: "owner_cancel_after_flip",
    now: new Date("2026-08-03T09:00:02.000Z"),
  });
  assert.equal(requested.migration.state, "canceled_post_flip");
  assert.equal(requested.disposition, "post_flip_target_authoritative");
  assert.equal(projectAgentMigrationUpdatedPayload(requested.migration).authority, "target");
  assert.deepEqual(
    buildAgentMigrationCancellationDeliveries(requested.migration).map((delivery) => [delivery.message.role, delivery.message.stopAgent]),
    [["source", false], ["target", true]],
  );

  await assert.rejects(
    () => acknowledgeAgentMigrationCancellation({
      migrationId: requested.migration.id,
      migrationRef: requested.migration.supportRef,
      transportGeneration: requested.migration.cancelTransportGeneration!,
      cancelGeneration: requested.migration.cancelGeneration!,
      serverId: server.id,
      machineId: targetMachine.id,
      role: "target",
      outcome: "cleaned",
      now: new Date("2026-08-03T09:00:02.500Z"),
    }),
    /MIGRATION_CANCEL_OUTCOME_MISMATCH/,
  );
  const [afterRejectedTargetAck] = await getDb().select()
    .from(agentMigrations)
    .where(eq(agentMigrations.id, requested.migration.id));
  assert.equal(afterRejectedTargetAck.state, "canceled_post_flip");
  assert.equal(afterRejectedTargetAck.cancelTargetAckAt, null);
  assert.equal(afterRejectedTargetAck.cancelTargetOutcome, null);
  assert.ok(afterRejectedTargetAck.canceledAt);
  assert.ok(afterRejectedTargetAck.transportTeardownAt);
  assert.equal(afterRejectedTargetAck.revision, requested.migration.revision);

  const sourceAcknowledged = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration: requested.migration.cancelTransportGeneration!,
    cancelGeneration: requested.migration.cancelGeneration!,
    serverId: server.id,
    machineId: sourceMachine.id,
    role: "source",
    outcome: "cleaned",
    now: new Date("2026-08-03T09:00:03.000Z"),
  });
  assert.equal(sourceAcknowledged.state, "canceled_post_flip");
  assert.equal(projectAgentMigrationUpdatedPayload(sourceAcknowledged).authority, "target");

  const terminal = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration: requested.migration.cancelTransportGeneration!,
    cancelGeneration: requested.migration.cancelGeneration!,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    outcome: "stopped",
    now: new Date("2026-08-03T09:00:04.000Z"),
  });
  assert.equal(terminal.state, "canceled_post_flip");
  assert.equal(projectAgentMigrationUpdatedPayload(terminal).authority, "target");

  const duplicateAck = await acknowledgeAgentMigrationCancellation({
    migrationId: requested.migration.id,
    migrationRef: requested.migration.supportRef,
    transportGeneration: requested.migration.cancelTransportGeneration!,
    cancelGeneration: requested.migration.cancelGeneration!,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target",
    outcome: "stopped",
  });
  assert.equal(duplicateAck.revision, terminal.revision);
});

test("migration target kind: the database keeps the Computer and hosted shapes apart", async ({ db }) => {
  const { user, targetMachine, agent } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "target-kind-session",
    now: new Date("2026-10-18T05:00:00.000Z"),
  });
  const migration = provisioned.migration;
  assert.equal(migration.targetKind, "computer");
  assert.equal(isComputerTargetMigration(migration), true);
  assert.equal(requireComputerTarget(migration).targetMachineId, targetMachine.id);

  const rejects = async (patch: string) => {
    await assert.rejects(
      db.execute(sql.raw(`UPDATE agent_migrations SET ${patch} WHERE id = '${migration.id}'`)),
      (error: unknown) => String((error as { cause?: unknown })?.cause ?? error).includes("agent_migrations_target_kind_shape"),
    );
  };
  // A Computer target must name its machine; a hosted target must name none.
  await rejects("target_machine_id = NULL");
  await rejects("target_machine_name_snapshot = NULL");
  await rejects("target_kind = 'hosted'");
  await rejects(`target_kind = 'hosted', target_machine_id = NULL`);

  await db.update(agentMigrations)
    .set({ targetKind: "hosted", targetMachineId: null, targetMachineNameSnapshot: null })
    .where(eq(agentMigrations.id, migration.id));
  await db.insert(agentMigrationHostedTargets).values({ migrationId: migration.id, provider: "antiproton" });
  const [hosted] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id));
  assert.equal(hosted.targetKind, "hosted");
  assert.equal(isComputerTargetMigration(hosted), false);
  assert.throws(() => requireComputerTarget(hosted), /MIGRATION_TARGET_NOT_COMPUTER/);

  const [detail] = await db.select().from(agentMigrationHostedTargets).where(eq(agentMigrationHostedTargets.migrationId, migration.id));
  assert.equal(detail.provider, "antiproton");
  assert.equal(detail.reviewConfirmedAt, null);
});

test("hosted target: cancel goes to the source daemon only, and lifecycle events name no target machine", async ({ db }) => {
  const { user, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    initiatedByUserId: user.id,
    transportSessionId: "hosted-cancel-session",
    now: new Date("2026-10-18T05:00:00.000Z"),
  });
  const requested = await requestAgentMigrationCancellation({
    agentId: agent.id,
    migrationRef: provisioned.migration.supportRef,
    expectedRevision: provisioned.migration.revision,
    initiatedByUserId: user.id,
    reason: "owner_cancel",
    now: new Date("2026-10-18T05:00:01.000Z"),
  });
  const hosted = { ...requested.migration, targetKind: "hosted" as const, targetMachineId: null, targetMachineNameSnapshot: null };
  const deliveries = buildAgentMigrationCancellationDeliveries(hosted);
  assert.deepEqual(deliveries.map((delivery) => [delivery.machineId, delivery.message.role]), [[sourceMachine.id, "source"]]);

  const flippedEvent = createAgentMigrationLifecycleEvent({ migration: { ...hosted, flippedAt: new Date("2026-10-18T05:00:02.000Z") } });
  assert.equal(flippedEvent.machineId, undefined);

  // The real row stays a Computer migration and still tells both daemons.
  const [stored] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, requested.migration.id));
  assert.deepEqual(buildAgentMigrationCancellationDeliveries(stored).map((delivery) => delivery.message.role), ["source", "target"]);
});

test("a finished migration tells the Computer to stop transferring instead of waiting", async ({ db }) => {
  const { server, sourceMachine, targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-06T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    transportSessionId: "session-finished",
    transportLeaseMs: 6 * 60 * 60 * 1000,
  });
  const targetActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    machineId: targetMachine.id,
    role: "target" as const,
    transportToken: provisioned.target.message.bearerToken,
  };
  // While the source is still uploading the target hears "not ready yet" and keeps waiting.
  await assert.rejects(
    () => getAgentMigrationResumableControl({ ...targetActor, now: new Date(t0.getTime() + 1_000) }),
    /MIGRATION_CONTROL_MANIFEST_MISSING/,
  );

  const afterPrepDeadline = new Date(t0.getTime() + 60 * 60 * 1000);
  const swept = await sweepElapsedAgentMigrationDeadline({ now: afterPrepDeadline });
  assert.equal(swept?.state, "aborted");
  // The lease runs for hours more, but the migration is over: answer 410, not 409.
  await assert.rejects(
    () => getAgentMigrationResumableControl({ ...targetActor, now: afterPrepDeadline }),
    /MIGRATION_TRANSFER_ENDED/,
  );
  await assert.rejects(
    () => planAgentMigrationChunkTransfers({
      ...targetActor,
      machineId: sourceMachine.id,
      role: "source",
      transportToken: provisioned.source.message.bearerToken,
      now: afterPrepDeadline,
    }),
    /MIGRATION_TRANSFER_ENDED/,
  );
});

test("Phase 0 downtime: from creation to the start on the target, from existing columns only", () => {
  const createdAt = new Date("2099-07-05T15:00:00.000Z");
  const at = (ms: number) => new Date(createdAt.getTime() + ms);
  assert.deepEqual(agentMigrationCompletedTraceAttrs({
    id: "m-1",
    targetKind: "computer",
    createdAt,
    sourceQuiescedAt: at(60_000),
    arrivedAt: at(180_000),
    completedAt: at(185_000),
  }), { migration_id: "m-1", outcome: "completed", target_kind: "computer", queue_started_at: createdAt.toISOString(), downtime_ms: 185_000, quiesced_to_arrived_ms: 120_000 });
  assert.deepEqual(agentMigrationCompletedTraceAttrs({
    id: "m-2",
    targetKind: "hosted",
    createdAt,
    sourceQuiescedAt: null,
    arrivedAt: null,
    completedAt: at(5_000),
  }), { migration_id: "m-2", outcome: "completed", target_kind: "hosted", queue_started_at: createdAt.toISOString(), downtime_ms: 5_000 }, "a column not set is left out, not zero");
});

test("the queue starts at creation: every active state before starting queues the agent's messages (else fix agentMigrationQueueStartedAt)", () => {
  const createdAt = new Date("2099-07-05T15:00:00.000Z");
  const later = new Date("2099-07-05T16:00:00.000Z");
  const queuedStates = ACTIVE_AGENT_MIGRATION_STATES.filter((state) => state !== "starting");
  assert.deepEqual(queuedStates, ["provisioning", "prep", "ready", "in_transit", "arriving"], "a new active state: decide whether it queues");
  for (const state of queuedStates) {
    const decision = planZenMigratingDelivery({
      migration: { state, targetKind: "computer", prepDeadlineAt: later, transferDeadlineAt: later, arrivalDeadlineAt: later },
      now: createdAt,
    });
    // If the gate ever delivers in one of these states (two-pass: pass 1 runs in prep),
    // the queue no longer starts at creation: agentMigrationQueueStartedAt must change with it.
    assert.deepEqual(decision, { action: "queue", reason: "zen-migrating" }, `${state} queues from creation; see agentMigrationQueueStartedAt`);
  }
  assert.equal(agentMigrationQueueStartedAt({ createdAt }).getTime(), createdAt.getTime());
});

test("the completed trace never fails a completion: a tracer that throws is logged and swallowed", () => {
  const createdAt = new Date("2099-07-05T15:00:00.000Z");
  setDefaultTraceTracer({ emitEvent() { throw new Error("sink down"); } } as unknown as Parameters<typeof setDefaultTraceTracer>[0]);
  try {
    assert.doesNotThrow(() => recordAgentMigrationCompletedTrace({
      id: "m-3",
      targetKind: "computer",
      createdAt,
      sourceQuiescedAt: null,
      arrivedAt: null,
      completedAt: new Date(createdAt.getTime() + 1_000),
    }));
  } finally {
    setDefaultTraceTracer(null);
  }
});

// Two-pass move (#wg-agent-migration:#32 §C2, §00.7): while pass 1 runs the
// agent keeps getting messages; the queue (and so the downtime) starts at the
// earliest of the precopy end, the source quiesce and the precopy deadline.
// A row without precopyDeadlineAt is a single-pass move and queues as before.
test("a two-pass move queues from the end of pass 1, and agentMigrationQueueStartedAt follows the gate", () => {
  const createdAt = new Date("2099-07-05T15:00:00.000Z");
  const at = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000);
  const far = at(600);
  const base = {
    createdAt,
    targetKind: "computer" as const,
    prepDeadlineAt: far,
    transferDeadlineAt: far,
    arrivalDeadlineAt: far,
    precopyDeadlineAt: at(60),
    precopyStartedAt: at(1),
    precopyEndedAt: null,
    sourceQuiescedAt: null,
  };
  const decide = (row: Parameters<typeof planZenMigratingDelivery>[0]["migration"], now: Date) => planZenMigratingDelivery({ migration: row, now });
  for (const state of ["provisioning", "prep"] as const) {
    assert.deepEqual(decide({ ...base, state }, at(5)), { action: "deliver", reason: "precopy" }, `${state}: pass 1 delivers`);
  }
  for (const state of ["ready", "in_transit", "arriving"] as const) {
    assert.deepEqual(decide({ ...base, state }, at(5)), { action: "queue", reason: "zen-migrating" }, `${state} queues`);
  }
  assert.deepEqual(decide({ ...base, state: "prep", precopyEndedAt: at(20) }, at(21)).action, "queue", "after the end");
  assert.deepEqual(decide({ ...base, state: "prep", sourceQuiescedAt: at(20) }, at(21)).action, "queue", "after a quiesce without an end");
  assert.deepEqual(decide({ ...base, state: "prep" }, at(60)).action, "queue", "at the precopy deadline");
  assert.deepEqual(decide({ ...base, state: "prep", precopyDeadlineAt: null }, at(5)).action, "queue", "single pass");
  assert.deepEqual(decide({ ...base, state: "prep", prepDeadlineAt: at(4) }, at(5)).action, "deadline-expired", "an elapsed deadline still wins");

  assert.equal(agentMigrationQueueStartedAt({ createdAt }).getTime(), createdAt.getTime(), "single pass: creation");
  assert.equal(agentMigrationQueueStartedAt({ ...base, precopyEndedAt: at(20), sourceQuiescedAt: at(25) }).getTime(), at(20).getTime());
  assert.equal(agentMigrationQueueStartedAt({ ...base, sourceQuiescedAt: at(25) }).getTime(), at(25).getTime());
  assert.equal(agentMigrationQueueStartedAt(base).getTime(), at(60).getTime(), "no end, no quiesce: the deadline");
  // Begin timeout (PR 3): a source that never began stops the delivery at start + the ordinary prep window.
  const neverBegun = { ...base, precopyStartedAt: null };
  assert.equal(agentMigrationPrecopyBeginTimedOutAt(neverBegun)?.getTime(), at(10).getTime());
  assert.equal(agentMigrationPrecopyBeginTimedOutAt(base), null, "begun: no timeout");
  assert.equal(agentMigrationPrecopyBeginTimedOutAt({ ...neverBegun, precopyDeadlineAt: null }), null, "single pass: none");
  assert.deepEqual(decide({ ...neverBegun, state: "prep" }, at(9)), { action: "deliver", reason: "precopy" }, "not begun yet, within the window");
  assert.deepEqual(decide({ ...neverBegun, state: "prep" }, at(10)).action, "queue", "at the begin timeout");
  assert.equal(agentMigrationQueueStartedAt(neverBegun).getTime(), at(10).getTime(), "never begun: the begin timeout");
  assert.equal(agentMigrationQueueStartedAt({ ...neverBegun, precopyEndedAt: at(4) }).getTime(), at(4).getTime(), "an earlier end still wins");
  // The coupling: at every instant, delivering and "the queue has started" are exclusive
  // (the row as it reads then: an end or quiesce column is written at its own time).
  for (const final of [base, { ...base, precopyEndedAt: at(20) }, { ...base, sourceQuiescedAt: at(30) }, neverBegun]) {
    const finalQueueStart = agentMigrationQueueStartedAt(final).getTime();
    for (const minute of [1, 19, 20, 21, 29, 30, 31, 59, 60, 61]) {
      const now = at(minute);
      const asOf = (value: Date | null) => (value && value.getTime() <= now.getTime() ? value : null);
      const row = { ...final, state: "prep" as const, precopyEndedAt: asOf(final.precopyEndedAt), sourceQuiescedAt: asOf(final.sourceQuiescedAt) };
      const queued = now.getTime() >= finalQueueStart;
      assert.equal(agentMigrationPrecopyDelivers(row, now), !queued, `minute ${minute}`);
    }
  }
});

test("a two-pass start shifts the deadlines by the pass-1 budget and offers precopy on both leases", async ({ db }) => {
  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000).toISOString();
  assert.equal(AGENT_MIGRATION_PRECOPY_BUDGET_MS, 60 * 60_000);
  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy",
  });
  assert.equal(result.migration.precopyDeadlineAt?.toISOString(), at(60));
  assert.equal(result.migration.prepDeadlineAt.toISOString(), at(60 + 10 + 10), "budget + drain + the ordinary window");
  assert.equal(result.migration.transferDeadlineAt.toISOString(), at(60 + 60));
  assert.equal(result.source.message.sourceDrainUntil, at(70), "before the end: the drain may run to the budget's end + drain cap");
  assert.deepEqual(result.source.message.precopy, { deadlineAt: at(60) });
  assert.deepEqual(result.target.message.precopy, { deadlineAt: at(60) });
});

test("precopy is not offered without the source drain (and a single-pass lease carries none)", async ({ db }) => {
  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2026-07-05T14:00:00.000Z");
  const result = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    precopy: true,
    transportSessionId: "session-precopy-nodrain",
  });
  assert.equal(result.migration.precopyDeadlineAt, null);
  assert.equal(result.migration.prepDeadlineAt.toISOString(), "2026-07-05T14:10:00.000Z", "today's window");
  assert.equal("precopy" in result.source.message, false);
  assert.equal("precopy" in result.target.message, false);
});

// RED proof: without agentMigrationPrecopyDelivers in readAgentMigrationGates
// the agent is gated during pass 1; without the end's prep pull-in the prep
// deadline stays at 15:20.
test("pass 1 delivers until /precopy/end; the end starts the queue, the drain and the ordinary prep window", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-flow",
  });
  const generation = provisioned.source.message.transportGeneration!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };

  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(1)), false, "messages reach the agent in pass 1");
  assert.deepEqual([...(await getAgentMigrationDeliveryGates([agent.id], db, at(1)))], [[agent.id, false]]);
  assert.deepEqual([...(await getAgentMigrationGateActive([agent.id], db, at(1)))], [[agent.id, true]], "it still has an active migration");

  const begun = await recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(1) });
  assert.equal(begun.precopyStartedAt?.toISOString(), at(1).toISOString());
  assert.equal(begun.revision, provisioned.migration.revision, "begin changes no gate: no revision bump");
  const again = await recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(2) });
  assert.equal(again.precopyStartedAt?.toISOString(), at(1).toISOString(), "the first begin stands");
  await assert.rejects(
    () => recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: "stale" }, now: at(2) }),
    /MIGRATION_GENERATION_STALE/,
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "abandoned" }, now: at(2) }),
    /MIGRATION_PRECOPY_REPORT_INVALID/,
    "an abandoned end names its reason",
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged", abandonedReason: "error" }, now: at(2) }),
    /MIGRATION_PRECOPY_REPORT_INVALID/,
  );

  const ended = await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: at(20) });
  assert.equal(ended.changed, true);
  assert.equal(ended.migration.precopyEndedAt?.toISOString(), at(20).toISOString());
  assert.equal(ended.migration.revision, provisioned.migration.revision + 1);
  assert.equal(ended.migration.prepDeadlineAt.toISOString(), at(40).toISOString(), "end + drain + the ordinary window");
  assert.equal(sourceDrainUntil(ended.migration)?.toISOString(), at(30).toISOString(), "the drain runs from the end");
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(21)), true, "messages queue from the end");
  assert.equal(agentMigrationQueueStartedAt(ended.migration).toISOString(), at(20).toISOString());

  const repeat = await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "abandoned", abandonedReason: "error" }, now: at(25) });
  assert.equal(repeat.changed, false, "the first end stands");
  assert.equal(repeat.migration.precopyEndedAt?.toISOString(), at(20).toISOString());
  await assert.rejects(
    () => recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(26) }),
    /MIGRATION_PRECOPY_CLOSED/,
  );
});

// Tenny on #17739: a source that no longer advertises precopy gets a
// single-pass lease (AgentOrchestrator.withPrecopyAcceptance), which first
// ends pass 1 here. RED proof: without the close the agent still gets
// messages at minute 6 and the drain runs to minute 70.
test("a source lease without precopy ends pass 1: gate closes, single-pass drain and prep from then, once", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-downgrade",
  });
  const generation = provisioned.source.message.transportGeneration!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  await recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(1) });

  const notSource = await closeAgentMigrationPrecopyForSinglePassSource({ migrationId: provisioned.migration.id, sourceMachineId: targetMachine.id, now: at(5) });
  assert.equal(notSource?.changed, false, "only the migration's source closes it");
  assert.equal(await closeAgentMigrationPrecopyForSinglePassSource({ migrationId: "00000000-0000-4000-8000-000000000000", sourceMachineId: sourceMachine.id, now: at(5) }), null);

  const closed = await closeAgentMigrationPrecopyForSinglePassSource({ migrationId: provisioned.migration.id, sourceMachineId: sourceMachine.id, now: at(5) });
  assert.equal(closed?.changed, true);
  const row = closed!.migration;
  assert.equal(row.precopyEndedAt?.toISOString(), at(5).toISOString());
  assert.equal(row.revision, provisioned.migration.revision + 1);
  // A single-pass draining source started at minute 5: drain to 15, prep to 25.
  assert.equal(sourceDrainUntil(row)?.toISOString(), at(15).toISOString(), "single-pass drain, not budget end + drain (70)");
  assert.equal(row.prepDeadlineAt.toISOString(), at(25).toISOString(), "close + drain + the ordinary window, not 80");
  assert.equal(row.transferDeadlineAt.toISOString(), provisioned.migration.transferDeadlineAt.toISOString(), "transfer deadline untouched");
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(6)), true, "messages queue from the close");
  assert.equal(agentMigrationQueueStartedAt(row).toISOString(), at(5).toISOString());

  // Every lease send passes here: a repeat changes nothing.
  const again = await closeAgentMigrationPrecopyForSinglePassSource({ migrationId: provisioned.migration.id, sourceMachineId: sourceMachine.id, now: at(9) });
  assert.equal(again?.changed, false);
  assert.equal(again?.migration.precopyEndedAt?.toISOString(), at(5).toISOString());
  assert.equal(again?.migration.revision, row.revision);
  // A late /precopy/end from the old run does not move it either.
  const lateEnd = await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: at(10) });
  assert.equal(lateEnd.changed, false);
  await assert.rejects(
    () => recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(10) }),
    /MIGRATION_PRECOPY_CLOSED/,
  );
});

// Begin timeout (PLAN-twopass PR 3, Tenny on #17739): a source that never
// calls /precopy/begin would otherwise hold the move invisible for the whole
// 60-minute budget, with prep at +80. RED proof: without the gate's begin
// timeout the agent still gets messages at minute 10; without the worker the
// drain runs to minute 70 and prep to 80; without the begin's own close a
// late begin answers a drain to minute 70.
test("a source that never begins: the gate closes at start + prep window, the worker ends pass 1 once, a late begin is CLOSED with the single-pass drain", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-begin-timeout",
  });
  const generation = provisioned.source.message.transportGeneration!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(9)), false, "within the window: still delivering");
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(10)), true, "the gate closes at the timeout, before the worker runs");
  assert.equal(await closeAgentMigrationPrecopyBeginTimeout({ now: at(9) }), null, "not due yet");

  const closed = await closeAgentMigrationPrecopyBeginTimeout({ now: at(11) });
  assert.equal(closed?.id, provisioned.migration.id);
  assert.equal(closed!.precopyEndedAt?.toISOString(), at(11).toISOString());
  assert.equal(closed!.revision, provisioned.migration.revision + 1);
  assert.equal(sourceDrainUntil(closed!)?.toISOString(), at(21).toISOString(), "single-pass drain from the close, not 70");
  assert.equal(closed!.prepDeadlineAt.toISOString(), at(31).toISOString(), "close + drain + the ordinary window, not 80");
  assert.equal(closed!.transferDeadlineAt.toISOString(), provisioned.migration.transferDeadlineAt.toISOString());
  assert.equal(agentMigrationQueueStartedAt(closed!).toISOString(), at(10).toISOString(), "the queue started at the timeout");
  assert.equal(await closeAgentMigrationPrecopyBeginTimeout({ now: at(12) }), null, "once");

  const late = await recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: at(12) })
    .then(() => null, (error: unknown) => error);
  assert.ok(late instanceof AgentMigrationPrecopyClosedError, "a late begin is CLOSED");
  assert.match(late.message, /MIGRATION_PRECOPY_CLOSED/);
  assert.equal(late.changed, false, "the worker already ended it");
  assert.equal(late.sourceDrainUntil?.toISOString(), at(21).toISOString(), "with the drain the source has now");
});

test("a late begin before the worker ends pass 1 itself and answers the drain from then", async ({ db }) => {
  const { sourceMachine, targetMachine, server, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-late-begin",
  });
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const late = await recordAgentMigrationPrecopyBegin({
    ...sourceActor,
    body: { migrationGeneration: provisioned.source.message.transportGeneration! },
    now: at(13),
  }).then(() => null, (error: unknown) => error);
  assert.ok(late instanceof AgentMigrationPrecopyClosedError);
  assert.equal(late.changed, true, "the begin ended the window");
  assert.equal(late.migration.precopyEndedAt?.toISOString(), at(13).toISOString());
  assert.equal(late.migration.precopyStartedAt, null, "a refused begin records no start");
  assert.equal(late.sourceDrainUntil?.toISOString(), at(23).toISOString());
  assert.equal(late.migration.prepDeadlineAt.toISOString(), at(33).toISOString());
  assert.equal(await closeAgentMigrationPrecopyBeginTimeout({ now: at(14) }), null, "nothing left for the worker");
});

test("a source that began in time is not timed out, and the remediation drain reports the close", async ({ db }) => {
  const { sourceMachine, targetMachine, server, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-begun-in-time",
  });
  await recordAgentMigrationPrecopyBegin({
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
    body: { migrationGeneration: provisioned.source.message.transportGeneration! },
    now: at(9),
  });
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, at(30)), false, "pass 1 runs on to its budget");
  const drained = await drainAgentMigrationRemediation({ io: fakeIo() as never, orchestrator: {} as never, workerId: "w", now: at(30) });
  assert.equal(drained.precopyBeginTimeout, false);
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(row.precopyEndedAt, null);

});

test("the remediation drain ends a never-begun pass 1 at the begin timeout", async ({ db }) => {
  const { targetMachine, agent } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    transportSessionId: "session-precopy-never-begun-worker",
  });
  const early = await drainAgentMigrationRemediation({ io: fakeIo() as never, orchestrator: {} as never, workerId: "w", now: at(9) });
  assert.equal(early.precopyBeginTimeout, false);
  const swept = await drainAgentMigrationRemediation({ io: fakeIo() as never, orchestrator: {} as never, workerId: "w", now: at(11) });
  assert.equal(swept.precopyBeginTimeout, true);
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(row.precopyEndedAt?.toISOString(), at(11).toISOString());
  assert.equal(row.state, provisioned.migration.state, "the move goes on, single pass");
});

test("the single-pass close leaves a single-pass migration alone", async ({ db }) => {
  const { agent, sourceMachine, targetMachine } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    transportSessionId: "session-single-pass-close",
  });
  const result = await closeAgentMigrationPrecopyForSinglePassSource({ migrationId: provisioned.migration.id, sourceMachineId: sourceMachine.id, now: t0 });
  assert.equal(result?.changed, false);
  assert.equal(result?.migration.precopyEndedAt, null);
  assert.equal(result?.migration.revision, provisioned.migration.revision);
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, t0), true);
});

test("a single-pass migration refuses the precopy routes and gates delivery from the start", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    transportSessionId: "session-single-pass",
  });
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: server.id,
    sourceMachineId: sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const generation = provisioned.source.message.transportGeneration!;
  await assert.rejects(
    () => recordAgentMigrationPrecopyBegin({ ...sourceActor, body: { migrationGeneration: generation }, now: t0 }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: t0 }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyBegin({ ...sourceActor, transportToken: "slock_migration_wrong", body: { migrationGeneration: generation }, now: t0 }),
    /MIGRATION_TRANSPORT_TOKEN_INVALID/,
  );
  assert.equal(await getAgentMigrationDeliveryGated(agent.id, db, t0), true);
});

test("the completed trace of a two-pass move reports pass 1 apart from the downtime", () => {
  const createdAt = new Date("2099-07-05T15:00:00.000Z");
  const at = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000);
  const attrs = agentMigrationCompletedTraceAttrs({
    id: "m-2p",
    targetKind: "computer",
    createdAt,
    precopyDeadlineAt: at(60),
    precopyStartedAt: at(1),
    precopyEndedAt: at(17),
    sourceQuiescedAt: at(18),
    arrivedAt: at(19),
    completedAt: at(19.5),
  });
  assert.equal(attrs.queue_started_at, at(17).toISOString());
  assert.equal(attrs.downtime_ms, 2.5 * 60_000);
  assert.equal(attrs.pass1_ms, 16 * 60_000);
  assert.equal(attrs.precopy, true);
  // The receipt reads the same two numbers (PLAN-twopass PR 6).
  assert.deepEqual(agentMigrationMoveTimes({
    createdAt,
    precopyDeadlineAt: at(60),
    precopyStartedAt: at(1),
    precopyEndedAt: at(17),
    sourceQuiescedAt: at(18),
    completedAt: at(19.5),
  }), { downtimeMs: 2.5 * 60_000, pass1Ms: 16 * 60_000 });
  assert.deepEqual(agentMigrationMoveTimes({ createdAt, completedAt: at(3) }), { downtimeMs: 3 * 60_000, pass1Ms: null }, "single pass");
});

// ── Two-pass move, pass 1's own transfer (#wg-agent-migration:#32 §C2, §C8) ──

/**
 * `encrypted`: the start found both Computers encryption-capable with the
 * flag on; `control()` then builds what an encrypting source sends (sealed to
 * `targetKey`, which `registerTargetKey` posts as the target would).
 */
async function provisionPrecopyMove(t0: Date, sessionId: string, options: { encrypted?: boolean } = {}) {
  const fixture = await seedMigrationFixture();
  const encrypted = options.encrypted === true;
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: fixture.agent.id,
    targetMachineId: fixture.targetMachine.id,
    now: t0,
    sourceDrainsBeforeStop: true,
    precopy: true,
    ...(encrypted ? { bundleEncryption: { sourceCapable: true, targetCapable: true, flagOn: true } } : {}),
    transportSessionId: sessionId,
    transportLeaseMs: 6 * 60 * 60 * 1000,
    transportMaxBytes: 10_000,
  });
  const generation = provisioned.source.message.transportGeneration!;
  const leaseId = provisioned.source.message.leaseId!;
  const sourceActor = {
    migrationId: provisioned.migration.id,
    serverId: fixture.server.id,
    sourceMachineId: fixture.sourceMachine.id,
    transportToken: provisioned.source.message.bearerToken,
  };
  const targetActor = {
    migrationId: provisioned.migration.id,
    serverId: fixture.server.id,
    targetMachineId: fixture.targetMachine.id,
    transportToken: provisioned.target!.message.bearerToken,
  };
  const storage = {
    put: async () => undefined,
    get: async () => { throw new Error("not used"); },
    delete: async () => undefined,
    getPresignedPutUrl: async (key: string) => `https://r2.example.test/${key}?put=1`,
    getPresignedUrl: async (key: string) => `https://r2.example.test/${key}?get=1`,
  };
  const chunks = [
    { index: 0, offsetBytes: 0, sizeBytes: 4, sha256: "a".repeat(64) },
    { index: 1, offsetBytes: 4, sizeBytes: 3, sha256: "b".repeat(64) },
  ];
  const identity = {
    migrationId: provisioned.migration.id,
    migrationGeneration: generation,
    leaseId,
    agentId: fixture.agent.id,
    sourceMachineId: fixture.sourceMachine.id,
    targetMachineId: fixture.targetMachine.id,
  };
  const targetKey = generateAgentMigrationTargetKeyPair();
  /** A real sealer's block (fresh DK and runSalt per call, as per run), wrapped to `recipient`. */
  const encryptionBlock = (recipient = targetKey.publicKey) => {
    const sealer = createAgentMigrationBundleSealer({ identity, recipientPublicKey: recipient });
    sealer.dispose();
    return sealer.encryption;
  };
  const control = (overrides: Partial<AgentMigrationControlManifest> = {}, bundleSha = "c"): AgentMigrationControlManifest => ({
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity,
    // As the source builds it (agentMigrationControlRequiredCapabilities):
    // migration/v3, encryption when sealed, target-precopy for a delta (Tenny, #17756).
    capability: {
      required: [
        AGENT_MIGRATION_CAPABILITY,
        ...(encrypted ? [AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] : []),
        ...(overrides.precopy !== undefined ? [AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] : []),
      ] as unknown as AgentMigrationControlManifest["capability"]["required"],
    },
    bundle: {
      contentType: encrypted ? AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE : AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
      totalBytes: 7,
      sha256: bundleSha.repeat(64),
      chunkSizeBytes: encrypted ? AGENT_MIGRATION_DEFAULT_CHUNK_BYTES : 1024 * 1024,
      chunks,
    },
    ...(encrypted ? { encryption: encryptionBlock() } : {}),
    archive: { format: "tar+gzip", entryCount: 2, expandedBytes: 2, maxEntryBytes: 1, allowedEntryTypes: ["file", "symlink"] },
    transferSummary: {
      includedFileCount: 2,
      includedBytes: 2,
      excludedRegenerableCount: 0,
      excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
      keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
    },
    commit: {
      mode: "atomic-rename",
      markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH,
      requireWholeBundleDigest: true,
      requireAllChunkDigests: true,
      existingWorkspace: "idle-or-same-commit",
    },
    ...overrides,
  });
  const stream = (chunk: (typeof chunks)[number], now: Date) => prepareAgentMigrationPrecopyStreamedChunk({
    ...sourceActor, migrationGeneration: generation, leaseId, chunkIndex: chunk.index, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256, storage, now,
  });
  const receipt = (role: "source" | "target", chunk: (typeof chunks)[number], now: Date) => recordAgentMigrationPrecopyChunkReceipt({
    migrationId: provisioned.migration.id,
    serverId: fixture.server.id,
    machineId: role === "source" ? fixture.sourceMachine.id : fixture.targetMachine.id,
    role,
    transportToken: role === "source" ? sourceActor.transportToken : targetActor.transportToken,
    migrationGeneration: generation,
    leaseId,
    chunkIndex: chunk.index,
    sizeBytes: chunk.sizeBytes,
    sha256: chunk.sha256,
    now,
  });
  /** POST /target-key as the target does, with `targetKey`. */
  const registerTargetKey = (now: Date, publicKey = targetKey.publicKey) => registerAgentMigrationTargetKey({
    ...targetActor, body: { migrationGeneration: generation, leaseId, publicKey }, now,
  });
  /** Streams, receipts, registers and completes pass 1; returns its control sha256. */
  const uploadPass1 = async (now: Date) => {
    for (const chunk of chunks) {
      await stream(chunk, now);
      await receipt("source", chunk, now);
    }
    const registered = await registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control: control(), now });
    await completeAgentMigrationPrecopyUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256: registered.controlSha256, now });
    return registered.controlSha256;
  };
  return {
    ...fixture, provisioned, generation, leaseId, sourceActor, targetActor, storage, chunks, control, stream, receipt, uploadPass1,
    targetKey, encryptionBlock, registerTargetKey,
  };
}

// RED proof: key pass 1 with resumableChunkStorageKey (or write its receipts
// into agent_migration_chunk_receipts) and the /precopy/ URL and the "pass 2
// untouched" assertions fail.
test("pass 1 moves its own chunk set under /precopy/ keys: the source uploads while pass 1 is open, the target downloads it after the upload and reports it staged once", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-transfer");
  const { provisioned, generation, leaseId, sourceActor, targetActor, storage, chunks } = move;

  const first = await move.stream(chunks[0], at(1));
  assert.equal(first.uploaded, false);
  assert.match(first.url ?? "", /\/resumable\/[0-9a-f]{24}\/precopy\/chunks\/0\?put=1$/);
  await assert.rejects(() => move.stream({ ...chunks[0], sha256: "d".repeat(64) }, at(1)), /MIGRATION_CHUNK_RECEIPT_MISMATCH/);
  await assert.rejects(
    () => planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: at(1) }),
    /MIGRATION_CONTROL_MANIFEST_MISSING/,
    "nothing to download before the control",
  );
  await move.receipt("source", chunks[0], at(1));
  assert.deepEqual(await move.stream(chunks[0], at(1)), { uploaded: true, url: null });
  await move.stream(chunks[1], at(2));

  await assert.rejects(
    () => registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control: move.control({ precopy: { controlSha256: "e".repeat(64) } }), now: at(3) }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
    "a pass-1 control never names a pass-1 control",
  );
  const registered = await registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control: move.control(), now: at(3) });
  assert.deepEqual(registered.missingChunkIndexes, [1]);
  await assert.rejects(
    () => registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control: move.control({}, "f"), now: at(3) }),
    /MIGRATION_CONTROL_MANIFEST_CONFLICT/,
  );
  await assert.rejects(
    () => completeAgentMigrationPrecopyUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256: registered.controlSha256, now: at(3) }),
    /MIGRATION_CHUNKS_MISSING/,
  );
  await move.receipt("source", chunks[1], at(4));
  await assert.rejects(
    () => planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: at(4) }),
    /MIGRATION_NOT_READY/,
    "the target waits for the upload to complete",
  );
  const completed = await completeAgentMigrationPrecopyUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256: registered.controlSha256, now: at(5) });
  assert.equal(completed.changed, true);
  assert.equal(completed.migration.precopyUploadCompletedAt?.toISOString(), at(5).toISOString());
  assert.equal((await completeAgentMigrationPrecopyUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256: registered.controlSha256, now: at(6) })).changed, false);

  const read = await getAgentMigrationPrecopyControl({ ...targetActor, machineId: targetActor.targetMachineId, role: "target", now: at(6) });
  assert.equal(read.controlSha256, registered.controlSha256);
  assert.equal(read.uploadComplete, true);
  assert.equal(read.targetStagedAt, null);
  const plan = await planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: at(6) });
  assert.equal(plan.controlSha256, registered.controlSha256);
  assert.deepEqual(plan.chunks.map((chunk) => [chunk.index, chunk.method]), [[0, "GET"], [1, "GET"]]);
  assert.match(plan.chunks[1]!.url, /\/resumable\/[0-9a-f]{24}\/precopy\/chunks\/1\?get=1$/);
  await move.receipt("target", chunks[0], at(7));
  await move.receipt("target", chunks[1], at(7));
  assert.equal((await planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: at(7) })).complete, true);

  await assert.rejects(
    () => recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: "e".repeat(64) }, now: at(8) }),
    /MIGRATION_PRECOPY_CONTROL_MISMATCH/,
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: registered.controlSha256, extra: 1 }, now: at(8) }),
    /MIGRATION_PRECOPY_REPORT_INVALID/,
  );
  await assert.rejects(
    () => recordAgentMigrationPrecopyTargetStaged({ ...targetActor, targetMachineId: move.sourceMachine.id, body: { migrationGeneration: generation, controlSha256: registered.controlSha256 }, now: at(8) }),
    /MIGRATION_NOT_FOUND/,
    "only the target reports staging",
  );
  const staged = await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: registered.controlSha256 }, now: at(8) });
  assert.equal(staged.changed, true);
  const restaged = await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: registered.controlSha256 }, now: at(9) });
  assert.equal(restaged.changed, false);
  assert.equal(restaged.migration.precopyTargetStagedAt?.toISOString(), at(8).toISOString(), "the first report stands");
  const sourceView = await getAgentMigrationPrecopyControl({ ...sourceActor, machineId: sourceActor.sourceMachineId, role: "source", now: at(9) });
  assert.equal(sourceView.targetStagedAt, at(8).toISOString(), "the source sees the target staged");

  // Pass 2's namespace, the deadlines and the revision are untouched.
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(row!.transportControlSha256, null);
  assert.equal(row!.revision, provisioned.migration.revision);
  assert.equal(row!.prepDeadlineAt.toISOString(), provisioned.migration.prepDeadlineAt.toISOString());
  assert.equal(row!.transferDeadlineAt.toISOString(), provisioned.migration.transferDeadlineAt.toISOString());
  assert.deepEqual(await db.select().from(agentMigrationChunkReceipts).where(eq(agentMigrationChunkReceipts.migrationId, provisioned.migration.id)), []);
  assert.equal((await db.select().from(agentMigrationPrecopyChunkReceipts).where(eq(agentMigrationPrecopyChunkReceipts.migrationId, provisioned.migration.id))).length, 2);
});

// RED proof: drop the agentMigrationPrecopyDelivers check from the source
// writes and the minute-21 stream gets a URL; require it on the target side
// too and the target cannot finish pass 1 after the end.
test("pass-1 uploads stop when pass 1 ends or its budget runs out; the target still finishes what was uploaded", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-closed");
  const { generation, leaseId, sourceActor, targetActor, storage, chunks } = move;
  await assert.rejects(() => move.stream(chunks[0], at(61)), /MIGRATION_PRECOPY_CLOSED/, "past the pass-1 budget");
  const controlSha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "abandoned", abandonedReason: "deadline" }, now: at(20) });

  await assert.rejects(() => move.stream({ index: 2, offsetBytes: 7, sizeBytes: 1, sha256: "e".repeat(64) }, at(21)), /MIGRATION_PRECOPY_CLOSED/);
  await assert.rejects(() => move.receipt("source", chunks[0], at(21)), /MIGRATION_PRECOPY_CLOSED/);
  await assert.rejects(
    () => registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control: move.control(), now: at(21) }),
    /MIGRATION_PRECOPY_CLOSED/,
  );
  assert.equal(
    (await completeAgentMigrationPrecopyUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256, now: at(21) })).changed,
    false,
    "a repeated completion still answers",
  );
  const plan = await planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: at(21) });
  assert.equal(plan.chunks.length, 2);
  for (const chunk of chunks) assert.equal((await move.receipt("target", chunk, at(22))).outcome, "recorded");
  const staged = await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256 }, now: at(23) });
  assert.equal(staged.changed, true, "still in prep: recorded");
});

test("a single-pass migration refuses every pass-1 transfer route", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id, targetMachineId: targetMachine.id, now: t0, sourceDrainsBeforeStop: true, transportSessionId: "session-single-pass-transfer",
  });
  const sourceActor = { migrationId: provisioned.migration.id, serverId: server.id, sourceMachineId: sourceMachine.id, transportToken: provisioned.source.message.bearerToken };
  const targetActor = { migrationId: provisioned.migration.id, serverId: server.id, targetMachineId: targetMachine.id, transportToken: provisioned.target!.message.bearerToken };
  const generation = provisioned.source.message.transportGeneration!;
  const leaseId = provisioned.source.message.leaseId!;
  const storage = { getPresignedPutUrl: async () => "https://put", getPresignedUrl: async () => "https://get" } as unknown as import("./storageService").StorageBackend;
  await assert.rejects(
    () => prepareAgentMigrationPrecopyStreamedChunk({ ...sourceActor, migrationGeneration: generation, leaseId, chunkIndex: 0, sizeBytes: 1, sha256: "a".repeat(64), storage, now: t0 }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
  await assert.rejects(
    () => getAgentMigrationPrecopyControl({ ...targetActor, machineId: targetMachine.id, role: "target", now: t0 }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
  await assert.rejects(() => planAgentMigrationPrecopyChunkDownloads({ ...targetActor, storage, now: t0 }), /MIGRATION_PRECOPY_NOT_OFFERED/);
  await assert.rejects(
    () => recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: "a".repeat(64) }, now: t0 }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
});

// RED proof: accept any `precopy` in validateControlManifestForMigration and
// the "not staged yet" and wrong-sha registrations succeed.
test("a pass-2 control may name only the pass-1 control its target staged (precopy.controlSha256, strict)", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-pass2");
  const { provisioned, agent, sourceMachine, generation, sourceActor, targetActor } = move;
  const pass1Sha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: at(20) });
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1",
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      sourceRuntimeState: "stopped",
      stoppedAt: at(21).toISOString(),
      actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1",
      expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(21),
  });
  const pass2 = (precopy: unknown) => registerAgentMigrationControlManifest({
    ...sourceActor,
    control: move.control({ precopy } as Partial<AgentMigrationControlManifest>, "9"),
    now: at(22),
  });
  await assert.rejects(() => pass2({ controlSha256: pass1Sha256 }), /MIGRATION_PRECOPY_CONTROL_MISMATCH/, "the target has not staged pass 1");
  await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: pass1Sha256 }, now: at(22) });
  await assert.rejects(() => pass2({ controlSha256: "e".repeat(64) }), /MIGRATION_PRECOPY_CONTROL_MISMATCH/, "not the staged pass 1");
  await assert.rejects(() => pass2({ controlSha256: pass1Sha256, merge: true }), /MIGRATION_CONTROL_MANIFEST_INVALID/, "strict: no other key");
  await assert.rejects(() => pass2({ controlSha256: pass1Sha256.toUpperCase() }), /MIGRATION_CONTROL_MANIFEST_INVALID/);
  await assert.rejects(() => pass2(null), /MIGRATION_CONTROL_MANIFEST_INVALID/);
  // Tenny, #17756. RED proof: with the old `required.length !== 1` rule the
  // first is accepted, so a downgraded target would get a delta it extracts whole.
  await assert.rejects(() => registerAgentMigrationControlManifest({
    ...sourceActor,
    control: { ...move.control({ precopy: { controlSha256: pass1Sha256 } }, "9"), capability: { required: [AGENT_MIGRATION_CAPABILITY] } },
    now: at(22),
  }), /MIGRATION_CONTROL_MANIFEST_INVALID/, "a delta must require target-precopy");
  await assert.rejects(() => registerAgentMigrationControlManifest({
    ...sourceActor,
    control: { ...move.control({}, "9"), capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] } },
    now: at(22),
  }), /MIGRATION_CONTROL_MANIFEST_INVALID/, "a whole bundle must not");
  const registered = await pass2({ controlSha256: pass1Sha256 });
  const read = await getAgentMigrationResumableControl({ ...targetActor, machineId: targetActor.targetMachineId, role: "target", now: at(23) });
  assert.equal(read.controlSha256, registered.controlSha256);
  assert.deepEqual(read.control.precopy, { controlSha256: pass1Sha256 });
});

/** A two-pass move up to pass 2's completed upload (state `ready`), its control naming the staged pass 1. */
async function precopyMoveReadyForRetransmit(t0: Date, sessionId: string, options: { encrypted?: boolean } = {}) {
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, sessionId, options);
  const { provisioned, agent, sourceMachine, generation, leaseId, sourceActor, targetActor } = move;
  if (options.encrypted) await move.registerTargetKey(at(1));
  const pass1Sha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: pass1Sha256 }, now: at(6) });
  await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: at(7) });
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1", migrationId: provisioned.migration.id, migrationGeneration: generation, agentId: agent.id,
      sourceMachineId: sourceMachine.id, sourceRuntimeState: "stopped", stoppedAt: at(8).toISOString(), actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1", expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(8),
  });
  const pass2 = move.control({ precopy: { controlSha256: pass1Sha256 } }, "9");
  const registered = await registerAgentMigrationControlManifest({ ...sourceActor, control: pass2, now: at(9) });
  for (const chunk of move.chunks) {
    await recordAgentMigrationChunkReceipt({
      migrationId: provisioned.migration.id, serverId: sourceActor.serverId, machineId: sourceActor.sourceMachineId, role: "source",
      transportToken: sourceActor.transportToken, migrationGeneration: generation, leaseId, chunkIndex: chunk.index, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256, now: at(9),
    });
  }
  await completeAgentMigrationResumableUpload({ ...sourceActor, migrationGeneration: generation, leaseId, controlSha256: registered.controlSha256, now: at(10) });
  return { ...move, at, pass1Sha256 };
}

// RED proof: drop the round-order check in requestAgentMigrationPrecopyRetransmit
// and round 2 is accepted before round 1 is uploaded; key the chunks with
// precopyChunkStorageKey and the /retransmit/1/ URL assertions fail.
test("pass 2's retransmit rounds: the target asks by final-manifest index, the source uploads the round, the target downloads it; two rounds at most", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const move = await precopyMoveReadyForRetransmit(t0, "session-precopy-retransmit");
  const { provisioned, generation, leaseId, sourceActor, targetActor, storage, at } = move;
  const finalSha = "f".repeat(64);
  const ask = (round: number, entries: number[], now: Date, sha = finalSha) => requestAgentMigrationPrecopyRetransmit({
    ...targetActor, body: { migrationGeneration: generation, round, finalManifestSha256: sha, entries }, now,
  });
  const sourceView = (now: Date) => getAgentMigrationPrecopyRetransmitRequest({ ...sourceActor, now });

  assert.deepEqual(await sourceView(at(11)), { open: true, request: null });
  await assert.rejects(() => ask(2, [1], at(11)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "round 1 first");
  await assert.rejects(() => ask(1, [5, 2], at(11)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "indexes in order, once each");
  await assert.rejects(
    () => requestAgentMigrationPrecopyRetransmit({ ...targetActor, sourceMachineId: undefined, targetMachineId: sourceActor.sourceMachineId, body: { migrationGeneration: generation, round: 1, finalManifestSha256: finalSha, entries: [1] }, now: at(11) } as Parameters<typeof requestAgentMigrationPrecopyRetransmit>[0]),
    /MIGRATION_NOT_FOUND/,
    "only the target asks",
  );
  const first = await ask(1, [2, 5], at(11));
  assert.equal(first.changed, true);
  assert.equal((await ask(1, [2, 5], at(12))).changed, false, "a repeat answers the recorded round");
  await assert.rejects(() => ask(1, [2], at(12)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "a recorded round does not change");
  await assert.rejects(() => ask(2, [2], at(12)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "round 2 waits for round 1's upload");
  assert.deepEqual(await sourceView(at(12)), { open: true, request: { round: 1, finalManifestSha256: finalSha, entries: [2, 5] } });

  const chunk = { index: 0, offsetBytes: 0, sizeBytes: 5, sha256: "d".repeat(64) };
  const prepare = (round: number, now: Date, override: Partial<typeof chunk> = {}) => prepareAgentMigrationPrecopyRetransmitChunk({
    ...sourceActor, migrationGeneration: generation, leaseId, round, chunkIndex: chunk.index, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256, ...override, storage, now,
  } as Parameters<typeof prepareAgentMigrationPrecopyRetransmitChunk>[0]);
  const put = await prepare(1, at(13));
  assert.equal(put.uploaded, false);
  assert.match(put.url ?? "", /\/resumable\/[0-9a-f]{24}\/precopy\/retransmit\/1\/chunks\/0\?put=1$/);
  await assert.rejects(() => prepare(1, at(13), { sha256: "e".repeat(64) }), /MIGRATION_CHUNK_RECEIPT_MISMATCH/);
  await assert.rejects(() => prepare(2, at(13)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "no round 2 asked");
  const targetRead = (round: number, now: Date) => getAgentMigrationPrecopyRetransmit({ ...targetActor, round, storage, now });
  assert.equal((await targetRead(1, at(13))).complete, false);

  const roundControl = (overrides: Partial<AgentMigrationControlManifest> = {}) => move.control({
    bundle: { contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE, totalBytes: 5, sha256: "7".repeat(64), chunkSizeBytes: 1024 * 1024, chunks: [chunk] },
    ...overrides,
  }, "7");
  const complete = (round: number, control: AgentMigrationControlManifest, now: Date) => completeAgentMigrationPrecopyRetransmit({
    ...sourceActor, migrationGeneration: generation, leaseId, round, control, now,
  });
  await assert.rejects(
    () => complete(1, roundControl({ precopy: { controlSha256: move.pass1Sha256 } }), at(14)),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
    "a retransmit control names no pass 1",
  );
  await assert.rejects(
    () => complete(1, move.control({}, "8"), at(14)),
    /MIGRATION_CHUNK_RECEIPT_SET_MISMATCH/,
    "exactly the chunks that were given URLs",
  );
  const completed = await complete(1, roundControl(), at(14));
  assert.equal(completed.changed, true);
  assert.equal((await complete(1, roundControl(), at(15))).changed, false);
  assert.deepEqual(await sourceView(at(15)), { open: true, request: null }, "nothing left to upload");
  assert.deepEqual(await prepare(1, at(15)), { uploaded: true, url: null });
  const read = await targetRead(1, at(15));
  assert.equal(read.complete, true);
  assert.equal(read.controlSha256, completed.controlSha256);
  assert.deepEqual(read.chunks.map((entry) => [entry.index, entry.method]), [[0, "GET"]]);
  assert.match(read.chunks[0]!.url, /\/precopy\/retransmit\/1\/chunks\/0\?get=1$/);

  await assert.rejects(() => ask(2, [2], at(16), "e".repeat(64)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "the same final manifest");
  assert.equal((await ask(2, [2], at(16))).changed, true);
  await assert.rejects(() => ask(3, [2], at(17)), /MIGRATION_PRECOPY_RETRANSMIT_INVALID/, "two rounds at most");

  const { agentMigrationChunkObjectKeys } = await import("./agentMigrationChunkCleanup");
  await prepare(2, at(17));
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  const keys = await agentMigrationChunkObjectKeys(row!);
  assert.equal(keys.filter((key) => key.includes("/precopy/retransmit/")).length, 2, "both rounds' chunks are left for the cleanup");
});

test("no retransmit round before pass 2's control names a staged pass 1", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const move = await provisionPrecopyMove(t0, "session-precopy-retransmit-early");
  await assert.rejects(
    () => requestAgentMigrationPrecopyRetransmit({
      ...move.targetActor,
      body: { migrationGeneration: move.generation, round: 1, finalManifestSha256: "f".repeat(64), entries: [0] },
      now: new Date(t0.getTime() + 60_000),
    }),
    /MIGRATION_PRECOPY_NOT_OFFERED/,
  );
});

test("retransmit rounds end at the flip: the source stops asking, the target cannot ask", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const ready = await precopyMoveReadyForRetransmit(t0, "session-precopy-retransmit-flip");
  await startTestAgentMigrationTransfer(ready.provisioned.migration.id, ready.at(18));
  assert.equal((await getAgentMigrationPrecopyRetransmitRequest({ ...ready.sourceActor, now: ready.at(18) })).open, true, "in_transit: still open");
  await flipTestAgentMigration(ready.provisioned.migration.id, ready.at(19));
  assert.deepEqual(await getAgentMigrationPrecopyRetransmitRequest({ ...ready.sourceActor, now: ready.at(20) }), { open: false, request: null });
  await assert.rejects(
    () => requestAgentMigrationPrecopyRetransmit({
      ...ready.targetActor,
      body: { migrationGeneration: ready.generation, round: 1, finalManifestSha256: "f".repeat(64), entries: [0] },
      now: ready.at(20),
    }),
    /MIGRATION_PRECOPY_CLOSED/,
  );
});

// Tenny on #17750: a target whose staged report's response was lost calls
// target-failed; the answer says staged stands, so it keeps its staging.
test("target-failed after a recorded staged report leaves pass 1 staged and says so", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-staged-stands");
  const pass1Sha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyTargetStaged({ ...move.targetActor, body: { migrationGeneration: move.generation, controlSha256: pass1Sha256 }, now: at(6) });
  const failed = await recordAgentMigrationPrecopyTargetFailed({ ...move.targetActor, body: { migrationGeneration: move.generation, reason: "report_failed" }, now: at(7) });
  assert.equal(failed.changed, false);
  assert.equal(failed.migration.precopyTargetStagedAt?.toISOString(), at(6).toISOString());
  assert.equal(failed.migration.precopyEndedAt, null, "pass 1 is not ended by it");
});

test("a pass-2 control naming a pass 1 is refused on a single-pass migration", async ({ db }) => {
  const { agent, sourceMachine, targetMachine, server } = await seedMigrationFixture();
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const provisioned = await beginAgentMigrationProvisioning({
    agentId: agent.id, targetMachineId: targetMachine.id, now: t0, transportSessionId: "session-single-pass-precopy-ref", transportMaxBytes: 10_000,
  });
  const generation = provisioned.source.message.transportGeneration!;
  const sourceActor = { migrationId: provisioned.migration.id, serverId: server.id, sourceMachineId: sourceMachine.id, transportToken: provisioned.source.message.bearerToken };
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1", migrationId: provisioned.migration.id, migrationGeneration: generation, agentId: agent.id,
      sourceMachineId: sourceMachine.id, sourceRuntimeState: "stopped", stoppedAt: t0.toISOString(), actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1", expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: t0,
  });
  const control: AgentMigrationControlManifest = {
    schemaVersion: AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
    protocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
    identity: {
      migrationId: provisioned.migration.id, migrationGeneration: generation, leaseId: provisioned.source.message.leaseId!,
      agentId: agent.id, sourceMachineId: sourceMachine.id, targetMachineId: targetMachine.id,
    },
    capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] },
    bundle: { contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE, totalBytes: 4, sha256: "c".repeat(64), chunkSizeBytes: 1024 * 1024, chunks: [{ index: 0, offsetBytes: 0, sizeBytes: 4, sha256: "a".repeat(64) }] },
    archive: { format: "tar+gzip", entryCount: 1, expandedBytes: 1, maxEntryBytes: 1, allowedEntryTypes: ["file", "symlink"] },
    transferSummary: {
      includedFileCount: 1, includedBytes: 1, excludedRegenerableCount: 0,
      excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
      keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
    },
    commit: { mode: "atomic-rename", markerPath: AGENT_MIGRATION_COMMIT_MARKER_PATH, requireWholeBundleDigest: true, requireAllChunkDigests: true, existingWorkspace: "idle-or-same-commit" },
    precopy: { controlSha256: "a".repeat(64) },
  };
  await assert.rejects(() => registerAgentMigrationControlManifest({ ...sourceActor, control, now: t0 }), /MIGRATION_PRECOPY_CONTROL_MISMATCH/);
  const { precopy: _omitted, ...rest } = control;
  const single: AgentMigrationControlManifest = { ...rest, capability: { required: [AGENT_MIGRATION_CAPABILITY] } };
  assert.ok((await registerAgentMigrationControlManifest({ ...sourceActor, control: single, now: t0 })).controlSha256, "the same control without it registers");
});

test("a reprovision drops pass 1 with its generation; its chunks stay listed for the cleanup", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-reprovision");
  const { provisioned, generation, targetActor } = move;
  const pass1Sha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: pass1Sha256 }, now: at(6) });
  const rotated = await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: generation,
    provision: { provider: "object_store", sessionId: "session-precopy-rotated", leaseMs: 6 * 60 * 60 * 1000, maxBytes: 10_000 },
    now: at(7),
  });
  assert.ok(rotated);
  assert.equal(rotated.migration.precopyControlManifest, null);
  assert.equal(rotated.migration.precopyControlSha256, null);
  assert.equal(rotated.migration.precopyUploadCompletedAt, null);
  assert.equal(rotated.migration.precopyTargetStagedAt, null);
  assert.ok(rotated.migration.precopyDeadlineAt, "the pass-1 window stays; the new generation may run pass 1 again");
  const kept = await db.select().from(agentMigrationPrecopyChunkReceipts).where(eq(agentMigrationPrecopyChunkReceipts.migrationId, provisioned.migration.id));
  assert.deepEqual(kept.map((receipt) => receipt.transportGeneration), [generation, generation]);
});

// RED proof: drop the precopyEndedAt set in recordAgentMigrationSourceQuiesced
// and the reprovision clears sourceQuiescedAt, the gate delivers again and the
// queue start moves to the deadline.
test("a quiesce without /precopy/end closes pass 1 for good: a reprovision before the deadline keeps the gate closed and the queue start", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-precopy-quiesce-reprovision");
  const { provisioned, agent, sourceMachine, generation, sourceActor } = move;
  assert.equal(agentMigrationPrecopyDelivers(provisioned.migration, at(4)), true, "pass 1 is open before the quiesce");
  const quiesced = await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1",
      migrationId: provisioned.migration.id,
      migrationGeneration: generation,
      agentId: agent.id,
      sourceMachineId: sourceMachine.id,
      sourceRuntimeState: "stopped",
      stoppedAt: at(5).toISOString(),
      actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1",
      expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(5),
  });
  assert.equal(quiesced.precopyEndedAt?.toISOString(), at(5).toISOString(), "the quiesce records the end of pass 1");
  const queueStartedAt = agentMigrationQueueStartedAt(quiesced).toISOString();
  assert.equal(queueStartedAt, at(5).toISOString());
  const rotated = await reprovisionAgentMigrationTransport({
    migrationId: provisioned.migration.id,
    expectedTransportGeneration: generation,
    provision: { provider: "object_store", sessionId: "session-precopy-quiesce-rotated", leaseMs: 6 * 60 * 60 * 1000, maxBytes: 10_000 },
    now: at(10),
  });
  assert.ok(rotated);
  assert.equal(rotated.migration.sourceQuiescedAt, null, "the reprovision clears the quiesce");
  assert.ok(rotated.migration.precopyDeadlineAt && rotated.migration.precopyDeadlineAt.getTime() > at(11).getTime(), "still before the pass-1 deadline");
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioned.migration.id));
  assert.equal(agentMigrationPrecopyDelivers(row, at(11)), false, "the gate stays closed after the reprovision");
  assert.equal(agentMigrationQueueStartedAt(row).toISOString(), queueStartedAt, "the queue start does not move");
});

// ── Bundle encryption, server half (#wg-agent-migration:#35 part 2) ──

test("bundle encryption is decided once at start: only a Computer target with both Computers capable and the flag on; plaintext says why", async ({ db }) => {
  // The whole matrix (§8.3): flag × source × target × hosted.
  for (const hostedTarget of [false, true]) {
    for (const sourceCapable of [false, true]) {
      for (const targetCapable of [false, true]) {
        for (const flagOn of [false, true]) {
          const decision = decideAgentMigrationBundleEncryption({ hostedTarget, sourceCapable, targetCapable, flagOn });
          const expected = hostedTarget ? "hosted_target"
            : !sourceCapable ? "source_capability_missing"
              : !targetCapable ? "target_capability_missing"
                : !flagOn ? "flag_off"
                  : null;
          const label = JSON.stringify({ hostedTarget, sourceCapable, targetCapable, flagOn });
          assert.deepEqual(decision, expected ? { scheme: "none", reason: expected } : { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME }, label);
          if (expected) assert.ok(AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS.includes(expected), label);
          if (!flagOn) {
            // A failed flag read is plaintext too, but counted apart from "off".
            const unavailable = decideAgentMigrationBundleEncryption({ hostedTarget, sourceCapable, targetCapable, flagOn, flagUnavailable: true });
            const expectedUnavailable = expected === "flag_off" ? "flag_unavailable" : expected!;
            assert.deepEqual(unavailable, { scheme: "none", reason: expectedUnavailable }, `${label} flag unavailable`);
            assert.ok(AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS.includes(expectedUnavailable), label);
          }
        }
      }
    }
  }

  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const encrypted = await provisionPrecopyMove(t0, "session-enc-decision", { encrypted: true });
  assert.deepEqual(encrypted.provisioned.migration.transportBundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  assert.equal(agentMigrationBundleEncrypted(encrypted.provisioned.migration), true);
  assert.deepEqual(encrypted.provisioned.source.message.bundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  assert.deepEqual(encrypted.provisioned.target.message.bundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
});

test("a plaintext start records its reason and leases no bundleEncryption", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const { targetMachine, agent } = await seedMigrationFixture();
  const flagOff = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    bundleEncryption: { sourceCapable: true, targetCapable: true, flagOn: false },
    transportSessionId: "session-enc-flag-off",
  });
  assert.deepEqual(flagOff.migration.transportBundleEncryption, { scheme: "none", reason: "flag_off" });
  assert.equal(flagOff.source.message.bundleEncryption, undefined, "a plaintext move's leases say nothing");
  assert.equal(flagOff.target.message.bundleEncryption, undefined);
});

test("a start whose flag read failed records flag_unavailable, not flag_off, and leases no bundleEncryption", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const { targetMachine, agent } = await seedMigrationFixture();
  const flagUnavailable = await beginAgentMigrationProvisioning({
    agentId: agent.id,
    targetMachineId: targetMachine.id,
    now: t0,
    bundleEncryption: { sourceCapable: true, targetCapable: true, flagOn: false, flagUnavailable: true },
    transportSessionId: "session-enc-flag-unavailable",
  });
  assert.deepEqual(flagUnavailable.migration.transportBundleEncryption, { scheme: "none", reason: "flag_unavailable" });
  assert.equal(flagUnavailable.source.message.bundleEncryption, undefined);
  assert.equal(flagUnavailable.target.message.bundleEncryption, undefined);
});

test("/target-key: the target posts a 32-byte X25519 key once for its generation; the same again is a no-op, another is a conflict; only the source reads it", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-enc-target-key", { encrypted: true });
  const { generation, leaseId, sourceActor, targetActor, targetKey } = move;
  const read = (now: Date) => getAgentMigrationTargetKey({ ...sourceActor, now });
  const post = (body: unknown, now = at(1)) => registerAgentMigrationTargetKey({ ...targetActor, body, now });

  await assert.rejects(() => read(at(1)), /MIGRATION_TARGET_KEY_PENDING/, "409 until the target posted it");
  const short = Buffer.alloc(31, 7).toString("base64url");
  const long = Buffer.alloc(33, 7).toString("base64url");
  // All zero: a low-order point no source could wrap to (it would stand as the generation's key).
  const zero = Buffer.alloc(32).toString("base64url");
  for (const publicKey of [short, long, zero, "not base64url!", `${targetKey.publicKey}=`, 42]) {
    await assert.rejects(() => post({ migrationGeneration: generation, leaseId, publicKey }), /MIGRATION_TARGET_KEY_INVALID/, String(publicKey));
  }
  await assert.rejects(() => post({ migrationGeneration: generation, leaseId, publicKey: targetKey.publicKey, privateKey: "x" }), /MIGRATION_TARGET_KEY_INVALID/, "strict body");
  await assert.rejects(() => post({ migrationGeneration: "agent_migration_transport:other", leaseId, publicKey: targetKey.publicKey }), /MIGRATION_GENERATION_STALE/);
  await assert.rejects(
    () => registerAgentMigrationTargetKey({ ...targetActor, transportToken: sourceActor.transportToken, body: { migrationGeneration: generation, leaseId, publicKey: targetKey.publicKey }, now: at(1) }),
    /MIGRATION_TRANSPORT_TOKEN_INVALID/,
  );
  await assert.rejects(
    () => registerAgentMigrationTargetKey({ ...targetActor, targetMachineId: sourceActor.sourceMachineId, body: { migrationGeneration: generation, leaseId, publicKey: targetKey.publicKey }, now: at(1) }),
    /MIGRATION_NOT_FOUND/,
    "only the target posts",
  );

  const first = await move.registerTargetKey(at(2));
  assert.equal(first.changed, true);
  assert.equal((await move.registerTargetKey(at(3))).changed, false, "a restarted target re-posts the same key");
  await assert.rejects(() => move.registerTargetKey(at(3), generateAgentMigrationTargetKeyPair().publicKey), /MIGRATION_TARGET_KEY_CONFLICT/);
  assert.deepEqual(await read(at(4)), { migrationGeneration: generation, publicKey: targetKey.publicKey }, "the first key stands");
  await assert.rejects(
    () => getAgentMigrationTargetKey({ migrationId: targetActor.migrationId, serverId: targetActor.serverId, sourceMachineId: targetActor.targetMachineId, transportToken: targetActor.transportToken, now: at(4) }),
    /MIGRATION_NOT_FOUND/,
    "only the source reads",
  );
});

test("/target-key: a plaintext move takes no key and has none to give", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const plain = await provisionPrecopyMove(t0, "session-enc-target-key-plain");
  await assert.rejects(() => plain.registerTargetKey(at(1)), /MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED/);
  await assert.rejects(() => getAgentMigrationTargetKey({ ...plain.sourceActor, now: at(1) }), /MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED/);
});

test("a reprovision keeps the decision and drops the old generation's target key; a target-lease reissue keeps it; another generation's key is no key", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-enc-reprovision", { encrypted: true });
  await move.registerTargetKey(at(1));

  const reissued = await reissueAgentMigrationTargetLease({ migrationId: move.provisioned.migration.id, expectedTransportGeneration: move.generation, now: at(2) });
  assert.ok(reissued);
  assert.deepEqual(reissued.message.bundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  assert.equal((await getAgentMigrationTargetKey({ ...move.sourceActor, now: at(2) })).publicKey, move.targetKey.publicKey, "same generation: the key stays");

  const rotated = await reprovisionAgentMigrationTransport({
    migrationId: move.provisioned.migration.id,
    expectedTransportGeneration: move.generation,
    provision: { provider: "object_store", sessionId: "session-enc-reprovision-2", leaseMs: 6 * 60 * 60 * 1000, maxBytes: 10_000 },
    now: at(3),
  });
  assert.ok(rotated);
  assert.deepEqual(rotated.migration.transportBundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME }, "decided once (§6.1); the key went with its generation (§5.7)");
  assert.deepEqual(rotated.source.message.bundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  assert.deepEqual(rotated.target?.message.bundleEncryption, { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME });
  const newGeneration = rotated.source.message.transportGeneration!;
  const newSource = { ...move.sourceActor, transportToken: rotated.source.message.bearerToken };
  const newTarget = { ...move.targetActor, transportToken: rotated.target!.message.bearerToken };
  await assert.rejects(() => getAgentMigrationTargetKey({ ...newSource, now: at(4) }), /MIGRATION_TARGET_KEY_PENDING/);

  // A row whose old key was not cleared (an older replica's reprovision) still has none for this generation.
  await db.update(agentMigrations)
    .set({ transportBundleEncryption: { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME, targetPublicKey: move.targetKey.publicKey, targetKeyGeneration: move.generation } })
    .where(eq(agentMigrations.id, move.provisioned.migration.id));
  await assert.rejects(() => getAgentMigrationTargetKey({ ...newSource, now: at(4) }), /MIGRATION_TARGET_KEY_PENDING/);
  const fresh = generateAgentMigrationTargetKeyPair();
  const posted = await registerAgentMigrationTargetKey({
    ...newTarget, body: { migrationGeneration: newGeneration, leaseId: rotated.source.message.leaseId, publicKey: fresh.publicKey }, now: at(5),
  });
  assert.equal(posted.changed, true, "the new generation's key is not a conflict with the old one");
  assert.deepEqual(await getAgentMigrationTargetKey({ ...newSource, now: at(5) }), { migrationGeneration: newGeneration, publicKey: fresh.publicKey });
});

// Tenny 15962ae3 (flag-on condition): pass 1 puts workspace bytes in object
// storage while the agent still runs, so the encryption rule covers its control.
// RED proof: drop the encryption check from validateControlManifestForMigration
// and the plaintext pass-1 control below is registered.
test("an encrypted move refuses an unencrypted pass-1 control, and one sealed to any key but its target's", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-enc-pass1", { encrypted: true });
  const { sourceActor, chunks } = move;
  for (const chunk of chunks) {
    await move.stream(chunk, at(1));
    await move.receipt("source", chunk, at(1));
  }
  const register = (control: AgentMigrationControlManifest, now = at(2)) => registerAgentMigrationPrecopyControlManifest({ ...sourceActor, control, now });
  const plaintext: AgentMigrationControlManifest = {
    ...move.control(),
    capability: { required: [AGENT_MIGRATION_CAPABILITY] },
    bundle: { ...move.control().bundle, contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE, chunkSizeBytes: 1024 * 1024 },
  };
  delete plaintext.encryption;
  await assert.rejects(() => register(plaintext), /MIGRATION_BUNDLE_ENCRYPTION_REQUIRED/, "a downgraded pass 1 is refused");
  await assert.rejects(() => register(move.control()), /MIGRATION_BUNDLE_RECIPIENT_MISMATCH/, "no target key posted yet: nothing to be sealed to");
  await move.registerTargetKey(at(2));
  await assert.rejects(
    () => register(move.control({ encryption: move.encryptionBlock(generateAgentMigrationTargetKeyPair().publicKey) })),
    /MIGRATION_BUNDLE_RECIPIENT_MISMATCH/,
    "sealed to another key",
  );
  await assert.rejects(() => register({ ...move.control(), capability: { required: [AGENT_MIGRATION_CAPABILITY] } }), /MIGRATION_CONTROL_MANIFEST_INVALID/, "sealed but not requiring encryption: an older target would gunzip ciphertext");
  await assert.rejects(() => register({ ...move.control(), bundle: { ...move.control().bundle, contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE } }), /MIGRATION_CONTROL_MANIFEST_INVALID/);
  await assert.rejects(() => register({ ...move.control(), bundle: { ...move.control().bundle, chunkSizeBytes: 1024 * 1024 } }), /MIGRATION_CONTROL_MANIFEST_INVALID/);
  await assert.rejects(
    () => register(move.control({ encryption: { ...move.encryptionBlock(), runSalt: Buffer.alloc(31, 1).toString("base64url") } })),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
    "runSalt must be 32 bytes",
  );
  const registered = await register(move.control());
  assert.match(registered.controlSha256, /^[0-9a-f]{64}$/);
});

test("a plaintext move refuses a sealed pass-1 control: no mixing either way (§8.3)", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const plain = await provisionPrecopyMove(t0, "session-enc-pass1-plain");
  for (const chunk of plain.chunks) {
    await plain.stream(chunk, at(1));
    await plain.receipt("source", chunk, at(1));
  }
  await assert.rejects(
    () => registerAgentMigrationPrecopyControlManifest({ ...plain.sourceActor, control: { ...plain.control(), encryption: plain.encryptionBlock() }, now: at(2) }),
    /MIGRATION_CONTROL_MANIFEST_INVALID/,
  );
});

// Tenny d56ea81d (flag-on condition): an encrypted delta names migration/v3,
// encryption, then target-precopy. RED proof: with the pre-#35 list rule
// ([v3, target-precopy] for a delta) the three-entry list is refused.
test("an encrypted pass-2 delta registers with the three-entry capability list, in order; plaintext or a short list is refused", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const move = await provisionPrecopyMove(t0, "session-enc-pass2", { encrypted: true });
  const { provisioned, agent, sourceMachine, generation, sourceActor, targetActor } = move;
  await move.registerTargetKey(at(1));
  const pass1Sha256 = await move.uploadPass1(at(5));
  await recordAgentMigrationPrecopyTargetStaged({ ...targetActor, body: { migrationGeneration: generation, controlSha256: pass1Sha256 }, now: at(6) });
  await recordAgentMigrationPrecopyEnd({ ...sourceActor, body: { migrationGeneration: generation, outcome: "staged" }, now: at(7) });
  await recordAgentMigrationSourceQuiesced({
    ...sourceActor,
    receipt: {
      schemaVersion: "agent-migration-quiesce/v1", migrationId: provisioned.migration.id, migrationGeneration: generation, agentId: agent.id,
      sourceMachineId: sourceMachine.id, sourceRuntimeState: "stopped", stoppedAt: at(8).toISOString(), actor: "migration",
      launchSessionIdentity: "launch:launch-1:session:session-1", expectedRuntimeRevision: String(provisioned.source.message.expectedMigrationRevision),
    },
    now: at(8),
  });
  const delta = move.control({ precopy: { controlSha256: pass1Sha256 } }, "9");
  assert.deepEqual(delta.capability.required, [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY]);
  const register = (control: AgentMigrationControlManifest) => registerAgentMigrationControlManifest({ ...sourceActor, control, now: at(9) });
  const withRequired = (required: string[]) => ({ ...delta, capability: { required } } as unknown as AgentMigrationControlManifest);
  await assert.rejects(() => register(withRequired([AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY])), /MIGRATION_CONTROL_MANIFEST_INVALID/, "order matters");
  await assert.rejects(() => register(withRequired([AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY])), /MIGRATION_CONTROL_MANIFEST_INVALID/, "sealed: must require encryption");
  await assert.rejects(() => register(withRequired([AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY])), /MIGRATION_CONTROL_MANIFEST_INVALID/, "a delta: must require target-precopy");
  const { encryption: _sealed, ...plaintextDelta } = delta;
  await assert.rejects(
    () => register({ ...plaintextDelta, capability: { required: [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] }, bundle: { ...delta.bundle, contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE } } as AgentMigrationControlManifest),
    /MIGRATION_BUNDLE_ENCRYPTION_REQUIRED/,
    "a plaintext pass 2 for an encrypted move",
  );
  const registered = await register(delta);
  const read = await getAgentMigrationResumableControl({ ...targetActor, machineId: targetActor.targetMachineId, role: "target", now: at(10) });
  assert.equal(read.controlSha256, registered.controlSha256);
  assert.deepEqual(read.control.capability.required, delta.capability.required);
});

// Tenny c532f26d (flag-on condition): retransmit rounds are a third upload
// path; the same rule covers them. RED proof: validate the round control with
// a plaintext row and the plaintext round below is accepted.
test("an encrypted move's retransmit round must be sealed to the target's key too", async ({ db }) => {
  const t0 = new Date("2099-07-05T14:00:00.000Z");
  const move = await precopyMoveReadyForRetransmit(t0, "session-enc-retransmit", { encrypted: true });
  const { generation, leaseId, sourceActor, targetActor, storage, at } = move;
  await requestAgentMigrationPrecopyRetransmit({
    ...targetActor, body: { migrationGeneration: generation, round: 1, finalManifestSha256: "f".repeat(64), entries: [1] }, now: at(11),
  });
  const chunk = { index: 0, offsetBytes: 0, sizeBytes: 5, sha256: "d".repeat(64) };
  await prepareAgentMigrationPrecopyRetransmitChunk({
    ...sourceActor, migrationGeneration: generation, leaseId, round: 1, chunkIndex: chunk.index, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256, storage, now: at(12),
  });
  const sealedRound = move.control({ bundle: { contentType: AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE, totalBytes: 5, sha256: "7".repeat(64), chunkSizeBytes: AGENT_MIGRATION_DEFAULT_CHUNK_BYTES, chunks: [chunk] } }, "7");
  const { encryption: _sealed, ...plainRound } = sealedRound;
  const complete = (control: AgentMigrationControlManifest) => completeAgentMigrationPrecopyRetransmit({
    ...sourceActor, migrationGeneration: generation, leaseId, round: 1, control, now: at(13),
  });
  await assert.rejects(
    () => complete({ ...plainRound, capability: { required: [AGENT_MIGRATION_CAPABILITY] }, bundle: { ...sealedRound.bundle, contentType: AGENT_MIGRATION_BUNDLE_CONTENT_TYPE, chunkSizeBytes: 1024 * 1024 } } as AgentMigrationControlManifest),
    /MIGRATION_BUNDLE_ENCRYPTION_REQUIRED/,
  );
  await assert.rejects(
    () => complete({ ...sealedRound, encryption: move.encryptionBlock(generateAgentMigrationTargetKeyPair().publicKey) }),
    /MIGRATION_BUNDLE_RECIPIENT_MISMATCH/,
  );
  assert.equal((await complete(sealedRound)).changed, true);
  const read = await getAgentMigrationPrecopyRetransmit({ ...targetActor, round: 1, storage, now: at(14) });
  assert.equal(read.complete, true);
  assert.equal(read.control?.encryption?.recipientPublicKey, move.targetKey.publicKey);
});

test("every registered control traces its bundle encryption and a plaintext one its reason; no key is traced", async ({ db }) => {
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    const t0 = new Date("2099-07-05T14:00:00.000Z");
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
    const move = await provisionPrecopyMove(t0, "session-enc-trace", { encrypted: true });
    await move.registerTargetKey(at(1));
    await assert.rejects(() => move.registerTargetKey(at(1), generateAgentMigrationTargetKeyPair().publicKey), /MIGRATION_TARGET_KEY_CONFLICT/);
    const sealed = move.control();
    for (const chunk of move.chunks) {
      await move.stream(chunk, at(2));
      await move.receipt("source", chunk, at(2));
    }
    await registerAgentMigrationPrecopyControlManifest({ ...move.sourceActor, control: sealed, now: at(3) });
    await registerAgentMigrationPrecopyControlManifest({ ...move.sourceActor, control: sealed, now: at(3) });

    const events = sink.getAllLogEvents();
    const encryption = events.filter((event) => event.name === "server.agent_migration.bundle_encryption").map((event) => event.attrs);
    assert.deepEqual(
      encryption.map((attrs) => [attrs?.migration_id, attrs?.pass, attrs?.bundle_encryption, attrs?.reason]),
      [[move.provisioned.migration.id, "precopy", "aead-v1", undefined]],
      "once per registered control, not per repeat",
    );
    assert.deepEqual(
      events.filter((event) => event.name === "server.agent_migration.target_key").map((event) => event.attrs?.outcome),
      ["registered", "conflict"],
    );
    const traced = JSON.stringify(events);
    const block = sealed.encryption!;
    for (const value of [move.targetKey.publicKey, block.ephemeralPublicKey, block.wrappedKey, block.runSalt]) {
      for (const form of [value, Buffer.from(value, "base64url").toString("base64"), Buffer.from(value, "base64url").toString("hex")]) {
        assert.ok(!traced.includes(form), "no key material in traces");
      }
    }
  } finally {
    setDefaultTraceTracer(null);
  }
});

test("a plaintext move's control traces bundle_encryption none with its reason", async ({ db }) => {
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    const t0 = new Date("2099-07-05T14:00:00.000Z");
    const plain = await provisionPrecopyMove(t0, "session-enc-trace-plain");
    await plain.uploadPass1(new Date(t0.getTime() + 3 * 60_000));
    assert.deepEqual(
      sink.getAllLogEvents().filter((event) => event.name === "server.agent_migration.bundle_encryption").map((event) => event.attrs),
      [{ migration_id: plain.provisioned.migration.id, server_id: plain.server.id, pass: "precopy", bundle_encryption: "none", reason: "source_capability_missing" }],
    );
  } finally {
    setDefaultTraceTracer(null);
  }
});
