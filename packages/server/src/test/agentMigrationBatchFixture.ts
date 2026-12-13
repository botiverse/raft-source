// Batch migration (#wg-agent-migration:#31) test world: a Pro server with an
// owner (a person who confirms), an admin, a plain member, a person outside
// the card's conversation, an ops agent that prepares, Computers A and B
// (sources) and X and Y (targets) under a stub orchestrator whose disks,
// workspace scans and runtime answers the test sets, and a card message in a
// channel the owner, admin and member are in.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY, AGENT_MIGRATION_CAPABILITY } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { featureFlagRules, featureFlags, machines, messages, serverMembers, servers, users } from "../db/schema";
import { createAgent } from "../services/agentService";
import * as channelService from "../services/channelService";
import { createServer } from "../services/serverService";
import {
  planAgentMigrationBatch,
  recordAgentMigrationBatch,
  type AgentMigrationBatchItemRow,
  type AgentMigrationBatchRow,
} from "../services/agentMigrationBatch";
import type { AgentMigrationBatchReporter } from "../services/agentMigrationBatchReports";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import type { MigrationTransferProvisioner } from "../routes/agentMigrationStart";
import { fixturePasswordHash, tokenForHuman } from "./integration/credentials";

const GIB = 1024 ** 3;

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

export async function enableBatchFlag(serverId: string): Promise<void> {
  await getDb().insert(featureFlags)
    .values({ key: AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ id: randomUUID(), flagKey: AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

export async function disableBatchFlag(): Promise<void> {
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.flagKey, AGENT_MIGRATION_BATCH_FEATURE_FLAG_KEY));
}

/** A reporter double: what the executor and routes reported, in order. */
export function recordingReporter() {
  const events: Array<
    | { kind: "item"; batchId: string; idx: number; state: string; code: string | null }
    | { kind: "finished"; batchId: string; state: string; items: AgentMigrationBatchItemRow[] }
    | { kind: "expired"; batchId: string }
  > = [];
  const reporter: AgentMigrationBatchReporter = {
    itemFinished: async (batch, item) => { events.push({ kind: "item", batchId: batch.id, idx: item.idx, state: item.state, code: item.failureCode }); },
    batchFinished: async (batch, items) => { events.push({ kind: "finished", batchId: batch.id, state: batch.state, items: [...items] }); },
    batchExpired: async (batch) => { events.push({ kind: "expired", batchId: batch.id }); },
    cardChanged: async () => undefined,
  };
  return { reporter, events };
}

type App = { app: { get(key: string): unknown; set(key: string, value: unknown): void }; baseUrl: string };

export async function seedBatchWorld(app: App, options: { flag?: boolean } = {}) {
  const db = getDb();
  const owner = await seedUser("batch-owner");
  const admin = await seedUser("batch-admin");
  const member = await seedUser("batch-member");
  const outsider = await seedUser("batch-outsider");
  const server = await createServer("Batch", `batch-${randomUUID().slice(0, 8)}`, owner.id);
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: admin.id, role: "admin" },
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: outsider.id, role: "member" },
  ]);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  if (options.flag !== false) await enableBatchFlag(server.id);
  const machine = async (name: string) => (await db.insert(machines).values({
    id: randomUUID(), serverId: server.id, userId: owner.id, name: `${name}-${randomUUID().slice(0, 4)}`, apiKeyHash: `${name}-hash-${randomUUID()}`,
    runtimes: ["claude"], daemonVersion: "1.25.14", lastHeartbeat: new Date(),
  }).returning())[0]!;
  const A = await machine("hz-a");
  const B = await machine("hz-b");
  const X = await machine("hz-x");
  const Y = await machine("hz-y");

  const state = {
    offline: new Set<string>(),
    /** Free disk per machine (default: 100 GiB free of 200). */
    disk: new Map<string, { availableBytes: number; totalBytes: number } | null>(),
    /** Workspace scan results per source machine: agentId → bytes; a machine missing here fails its scan. */
    scans: new Map<string, Map<string, number>>(),
    /** Every workspace scan asked: the machine and the agents it named (none: every workspace). */
    scanRequests: [] as Array<{ machineId: string; agentIds?: string[] }>,
    preflight: { kind: "usable" } as unknown,
    leases: [] as string[],
    /** Runtime detection per machine (default: none known, so no refusal); `pending` refuses a start as retryable. */
    detection: new Map<string, { status: "pending" | "incomplete" | "complete"; unfinishedRuntimes?: string[] } | null>(),
    /** How often a start asked a machine's runtime detection (each start attempt asks the target once). */
    detectionReads: 0,
    /** Running Workers per agent, as its Computer's Workers snapshot names them (default: none). */
    runningWorkers: new Map<string, Array<{ id: string; conversation: string | null }>>(),
  };
  const original = app.app.get("agentOrchestrator") as Record<string, unknown>;
  const orchestrator = {
    ...original,
    hasMachineLocally: () => true,
    getMachineStatus: async (id: string) => state.offline.has(id) ? "offline" : "online",
    getMachineMigrationTransport: async () => ({ capabilities: [AGENT_MIGRATION_CAPABILITY] }),
    getMachineRuntimeDetection: async (id: string) => { state.detectionReads += 1; return state.detection.get(id) ?? null; },
    getMachineDiskStatus: async (id: string) => state.disk.has(id) ? state.disk.get(id)! : { availableBytes: 100 * GIB, totalBytes: 200 * GIB },
    scanMachineWorkspaces: async (id: string, options?: { agentIds?: string[] }) => {
      state.scanRequests.push({ machineId: id, ...(options?.agentIds ? { agentIds: options.agentIds } : {}) });
      const scan = state.scans.get(id);
      if (!scan) throw new Error("Machine is not connected");
      return [...scan].map(([directoryName, totalSizeBytes]) => ({ directoryName, totalSizeBytes, lastModified: new Date().toISOString(), fileCount: 1 }));
    },
    runtimePreflight: async () => state.preflight,
    getAgentMigrationRunningWorkers: async (agentId: string) => state.runningWorkers.get(agentId) ?? [],
    sendAgentMigrationTransportLease: async (id: string) => { state.leases.push(id); },
  } as unknown as AgentOrchestrator;
  app.app.set("agentOrchestrator", orchestrator);
  const provisioner: MigrationTransferProvisioner = async () => ({
    provider: "object_store" as const, sessionId: `batch-session-${randomUUID()}`, leaseMs: 60 * 60 * 1000, maxBytes: 123_456,
  });
  app.app.set("agentMigrationObjectStoreTransferProvisioner", provisioner);
  const recorded = recordingReporter();
  app.app.set("agentMigrationBatchReporter", recorded.reporter);

  const ops = await createAgent(server.id, `ops-${randomUUID().slice(0, 6)}`, { runtime: "claude", machineId: A.id });
  const agent = async (label: string, machineId: string) => createAgent(server.id, `${label}-${randomUUID().slice(0, 6)}`, { runtime: "claude", machineId });
  // Private: a member outside it cannot read the card (nor the batch).
  const channel = await channelService.createChannel(server.id, `ops-${randomUUID().slice(0, 6)}`, undefined, "private", {
    type: "user", id: owner.id, initialUserIds: [admin.id, member.id], initialAgentIds: [ops.id],
  });
  /** A card message of the ops agent in the channel (the batch card type itself is PR 3). */
  const cardMessage = async () => (await db.insert(messages).values({
    id: randomUUID(), channelId: channel.id, senderType: "agent", senderId: ops.id, content: "batch migration card",
  }).returning())[0]!;

  /** Prepares and records a batch from this world's names, as prepare will (PR 3 posts the card). */
  const prepare = async (items: Array<{ agent: string; from: string; to: string }>, extra: { expiresInMinutes?: number; now?: Date } = {}): Promise<AgentMigrationBatchRow> => {
    const now = extra.now ?? new Date();
    const plan = await planAgentMigrationBatch({ serverId: server.id, preparedByAgentId: ops.id, items, expiresInMinutes: extra.expiresInMinutes, now });
    const card = await cardMessage();
    return recordAgentMigrationBatch(plan, { messageId: card.id, channelId: channel.id }, now);
  };

  return {
    owner, admin, member, outsider, server, A, B, X, Y, ops, channel, state, orchestrator, provisioner, recorded,
    agent, prepare, cardMessage,
    ownerToken: await tokenForHuman(owner.email),
    adminToken: await tokenForHuman(admin.email),
    memberToken: await tokenForHuman(member.email),
    outsiderToken: await tokenForHuman(outsider.email),
  };
}
export type BatchWorld = Awaited<ReturnType<typeof seedBatchWorld>>;
