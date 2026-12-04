import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { afterEach, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import type { RuntimeConfig } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  agentMigrationHostedTargets,
  agentMigrations,
  agentRuntimeProvisions,
  agents,
  machines,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { createAgent, getAgent, updateAgent } from "./agentService";
import { convertFailedHostedCindyToComputer } from "./hostedCindyService";
import {
  claimHostedAgentMigrationImport,
  confirmHostedAgentMigration,
  hostedRuntimeSnapshotScope,
  recordHostedAgentMigrationFileSet,
} from "./hostedAgentMigrationService";
import { beginHostedAgentMigrationProvisioning } from "./agentMigrationService";
import { revertHostedAgentMigration } from "./hostedAgentMigrationCompletion";
import { markTestAgentMigrationReady } from "../test/agentMigrationFixture";
import {
  ANTIPROTON_PROVISIONING_TOKEN_ENV,
  __setAgentRuntimeProviderTransportForTests,
  decryptProviderSecret,
  encryptProviderSecret,
} from "./agentRuntimeProviderService";
import { openAgentRowSecrets, sealAgentRuntimeConfig } from "./agentSecretCrypto";
import {
  isSameRuntimeDuringPiSdkCutover,
  normalizeLegacyPiRuntimeConfig,
  normalizeLegacyPiRuntimeId,
} from "./piRuntimeWriteNormalizer";

let savedKey: string | undefined;
let savedProvToken: string | undefined;

beforeEach(() => {
  savedKey = process.env.SLOCK_PROVIDER_CREDENTIAL_KEY;
  savedProvToken = process.env[ANTIPROTON_PROVISIONING_TOKEN_ENV];
  process.env.SLOCK_PROVIDER_CREDENTIAL_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env[ANTIPROTON_PROVISIONING_TOKEN_ENV] = "test-provisioning-token";
});

afterEach(() => {
  __setAgentRuntimeProviderTransportForTests(null);
  if (savedKey === undefined) delete process.env.SLOCK_PROVIDER_CREDENTIAL_KEY;
  else process.env.SLOCK_PROVIDER_CREDENTIAL_KEY = savedKey;
  if (savedProvToken === undefined) delete process.env[ANTIPROTON_PROVISIONING_TOKEN_ENV];
  else process.env[ANTIPROTON_PROVISIONING_TOKEN_ENV] = savedProvToken;
});

async function seedOwnerAndServer(slug: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `${slug}@example.com`,
    name: slug,
    passwordHash: "hash",
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const [server] = await db.insert(servers).values({
    name: `Server ${slug}`,
    slug,
    ownerId: owner!.id,
  }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({
    serverId: server!.id,
    userId: owner!.id,
    name: `${slug}-machine`,
    apiKeyHash: `hash-${slug}`,
    runtimes: ["pi", "claude"],
  }).returning();
  return { owner: owner!, server: server!, machine: machine! };
}

function makePiRuntimeConfig(apiKey = "sk-pi-secret-123"): RuntimeConfig {
  return {
    version: 1,
    runtime: "pi",
    provider: { kind: "pi-builtin", providerId: "deepseek", apiKey },
    model: { kind: "preset", id: "deepseek/deepseek-v4-pro" },
    mode: { kind: "default" },
    reasoningEffort: "low",
    envVars: { KEEP: "1" },
  } as unknown as RuntimeConfig;
}

test("pure helpers normalize only legacy pi -> pi-sdk and leave other runtimes untouched", () => {
  assert.equal(normalizeLegacyPiRuntimeId("pi"), "pi-sdk");
  assert.equal(normalizeLegacyPiRuntimeId("pi-sdk"), "pi-sdk");
  assert.equal(normalizeLegacyPiRuntimeId("builtin"), "builtin");
  assert.equal(normalizeLegacyPiRuntimeId("claude"), "claude");

  const piCfg = makePiRuntimeConfig();
  assert.equal(normalizeLegacyPiRuntimeConfig(piCfg)?.runtime, "pi-sdk");
  assert.equal(piCfg.runtime, "pi", "does not mutate caller object");
  const claudeCfg = { version: 1, runtime: "claude" } as unknown as RuntimeConfig;
  assert.equal(normalizeLegacyPiRuntimeConfig(claudeCfg), claudeCfg);
  assert.equal(normalizeLegacyPiRuntimeConfig(null), null);

  assert.equal(isSameRuntimeDuringPiSdkCutover("pi", "pi-sdk"), true);
  assert.equal(isSameRuntimeDuringPiSdkCutover("pi-sdk", "pi"), true);
  assert.equal(isSameRuntimeDuringPiSdkCutover("pi", "builtin"), false);
});

test("createAgent and updateAgent normalize legacy pi -> pi-sdk on DB write while read path keeps pre-backfill pi rows working", async ({ db }) => {
  const { server, machine } = await seedOwnerAndServer("pi-write-norm-crud");

  // 1. createAgent with runtime="pi" + runtimeConfig.runtime="pi" writes "pi-sdk" to both columns.
  const created = await createAgent(server.id, "pi-new-agent", {
    runtime: "pi",
    model: "deepseek/deepseek-v4-pro",
    runtimeConfig: makePiRuntimeConfig("sk-create-secret"),
    machineId: machine.id,
  });
  assert.equal(created.runtime, "pi-sdk");
  assert.equal(created.runtimeConfig?.runtime, "pi-sdk");
  const [rawCreated] = await db.select().from(agents).where(eq(agents.id, created.id));
  assert.equal(rawCreated!.runtime, "pi-sdk");
  assert.equal((rawCreated!.runtimeConfig as { runtime?: string } | null)?.runtime, "pi-sdk");
  const openedCreated = openAgentRowSecrets(rawCreated!);
  assert.equal((openedCreated.runtimeConfig as { provider?: { apiKey?: string } } | null)?.provider?.apiKey, "sk-create-secret");

  // 2. updateAgent switching a claude agent to runtime="pi" writes "pi-sdk" to both columns.
  const claudeAgent = await createAgent(server.id, "claude-to-pi", {
    runtime: "claude",
    model: "sonnet",
    machineId: machine.id,
  });
  assert.equal(claudeAgent.runtime, "claude");
  const switched = await updateAgent(claudeAgent.id, {
    runtime: "pi",
    runtimeConfig: makePiRuntimeConfig("sk-update-secret"),
  });
  assert.equal(switched?.runtime, "pi-sdk");
  assert.equal(switched?.runtimeConfig?.runtime, "pi-sdk");
  const [rawSwitched] = await db.select().from(agents).where(eq(agents.id, claudeAgent.id));
  assert.equal(rawSwitched!.runtime, "pi-sdk");
  assert.equal((rawSwitched!.runtimeConfig as { runtime?: string } | null)?.runtime, "pi-sdk");

  // 3. Read path untouched: a pre-backfill row already stored as runtime="pi" still reads as "pi".
  const [preBackfill] = await db.insert(agents).values({
    serverId: server.id,
    name: "pre-backfill-pi",
    runtime: "pi",
    model: "default",
    runtimeConfig: makePiRuntimeConfig("sk-pre-backfill"),
    machineId: machine.id,
  }).returning();
  const readBack = await getAgent(preBackfill!.id);
  assert.equal(readBack?.runtime, "pi");
  assert.equal(readBack?.runtimeConfig?.runtime, "pi");
});

test("convertFailedHostedCindyToComputer normalizes legacy pi -> pi-sdk on DB write", async ({ db }) => {
  const { owner, server, machine } = await seedOwnerAndServer("pi-write-norm-cindy");
  const [cindy] = await db.insert(agents).values({
    serverId: server.id,
    name: "cindy-hosted",
    runtime: "external",
    model: "external",
    machineId: null,
    creatorType: "user",
    creatorId: owner.id,
  }).returning();
  await db.insert(agentRuntimeProvisions).values({
    agentId: cindy!.id,
    serverId: server.id,
    provider: "antiproton",
    state: "failed",
    provisionedName: "Cindy",
    provisionedInstructions: "Be helpful",
    lastErrorCode: "provider_error",
  });
  __setAgentRuntimeProviderTransportForTests({
    baseUrl: "https://antiproton.example.test",
    fetch: async () => new Response(null, { status: 204 }),
  });

  await convertFailedHostedCindyToComputer({
    serverId: server.id,
    agentId: cindy!.id,
    actorUserId: owner.id,
    runtime: "pi",
    model: "deepseek/deepseek-v4-pro",
    runtimeConfig: makePiRuntimeConfig("sk-cindy-secret"),
    reasoningEffort: "low",
    envVars: { KEEP: "1" },
    machineId: machine.id,
  });

  const [raw] = await db.select().from(agents).where(eq(agents.id, cindy!.id));
  assert.equal(raw!.runtime, "pi-sdk");
  assert.equal((raw!.runtimeConfig as { runtime?: string } | null)?.runtime, "pi-sdk");
});

test("hosted migration snapshot capture and revert both normalize legacy pi -> pi-sdk", async ({ db }) => {
  const { owner, server, machine } = await seedOwnerAndServer("pi-write-norm-migration");
  const now = new Date("2026-11-28T09:00:00.000Z");
  const limits = { maxTotalBytes: 10485760, maxFiles: 2000, maxFileBytes: 2097152 };

  // Seed a pre-backfill raw "pi" agent directly in DB.
  const [agent] = await db.insert(agents).values({
    serverId: server.id,
    name: "legacy-pi-mover",
    status: "active",
    runtime: "pi",
    model: "deepseek/deepseek-v4-pro",
    runtimeConfig: makePiRuntimeConfig("sk-mover-secret"),
    executionMode: "byoc",
    machineId: machine.id,
    creatorType: "user",
    creatorId: owner.id,
  }).returning();

  const provisioning = await beginHostedAgentMigrationProvisioning({
    agentId: agent!.id,
    hostedTarget: { provider: "antiproton", hostedModel: null, importLimits: limits },
    initiatedByUserId: owner.id,
    transportSessionId: `hosted-${agent!.id}`,
    now,
  });
  await markTestAgentMigrationReady(provisioning, { now: new Date(now.getTime() + 1_000) });
  const claimAt = new Date(now.getTime() + 2_000);
  const claim = await claimHostedAgentMigrationImport({ workerId: "w-pi-norm", now: claimAt });
  assert.ok(claim);
  await recordHostedAgentMigrationFileSet({
    claim,
    fileSetObjectKey: "migrations/test/bundle.tar.gz",
    fileSetSha256: "a".repeat(64),
    importSummary: { importedFileCount: 1, importedBytes: 10, skipped: [] },
    now: claimAt,
  });
  const [reviewed] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, provisioning.migration.id));
  await confirmHostedAgentMigration({
    serverId: server.id,
    agentId: agent!.id,
    migrationRef: reviewed!.supportRef,
    expectedRevision: reviewed!.revision,
    userId: owner.id,
    now: new Date(now.getTime() + 3_000),
  });

  // Snapshot captured by confirmHostedAgentMigration is already normalized to "pi-sdk".
  const [hosted] = await db.select().from(agentMigrationHostedTargets)
    .where(eq(agentMigrationHostedTargets.migrationId, provisioning.migration.id));
  assert.equal(hosted!.runtimeSnapshot?.runtime, "pi-sdk");
  const decryptedSnapshot = JSON.parse(
    decryptProviderSecret(hosted!.runtimeSnapshot!.encryptedRuntime, hostedRuntimeSnapshotScope(provisioning.migration.id)),
  ) as { runtimeConfig: { runtime?: string } | null };
  assert.equal(decryptedSnapshot.runtimeConfig?.runtime, "pi-sdk");

  // Even if an older pre-1b snapshot still holds runtime="pi" and runtimeConfig.runtime="pi",
  // revertHostedAgentMigration normalizes it to "pi-sdk" on write.
  const pre1bSealedConfig = sealAgentRuntimeConfig(agent!.id, makePiRuntimeConfig("sk-revert-secret"));
  await db.update(agentMigrationHostedTargets)
    .set({
      runtimeSnapshot: {
        ...hosted!.runtimeSnapshot!,
        runtime: "pi",
        encryptedRuntime: encryptProviderSecret(
          JSON.stringify({ runtimeConfig: pre1bSealedConfig, envVars: null }),
          hostedRuntimeSnapshotScope(provisioning.migration.id),
        ),
      },
    })
    .where(eq(agentMigrationHostedTargets.migrationId, provisioning.migration.id));
  await db.update(agentRuntimeProvisions)
    .set({ state: "failed", providerAgentId: null })
    .where(eq(agentRuntimeProvisions.agentId, agent!.id));

  const reverted = await revertHostedAgentMigration({
    agentId: agent!.id,
    now: new Date(now.getTime() + 4_000),
  });
  assert.ok(reverted);

  const [rawRestored] = await db.select().from(agents).where(eq(agents.id, agent!.id));
  assert.equal(rawRestored!.runtime, "pi-sdk");
  assert.equal((rawRestored!.runtimeConfig as { runtime?: string } | null)?.runtime, "pi-sdk");
  const openedRestored = openAgentRowSecrets(rawRestored!);
  assert.equal((openedRestored.runtimeConfig as { provider?: { apiKey?: string } } | null)?.provider?.apiKey, "sk-revert-secret");
});
