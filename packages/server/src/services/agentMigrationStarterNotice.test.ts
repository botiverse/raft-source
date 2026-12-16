import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import {
  agentMigrations,
  durableTasks,
  inboxNotificationFacts,
  messages,
  notificationOutbox,
  serverMembers,
  users,
} from "../db/schema";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { createAgent } from "./agentService";
import { findHumanAgentDmChannelId } from "./channelService";
import { registerMachine } from "./machineService";
import { createServer } from "./serverService";
import {
  agentMigrationGeneration,
  completeAgentMigrationAutoStart,
  markAgentMigrationTargetImportArrived,
  markAgentMigrationTransportLostForComputer,
  recordAgentMigrationSourceWorkspaceArchived,
  requestAgentMigrationCancellation,
} from "./agentMigrationService";
import {
  beginTestAgentMigration,
  flipTestAgentMigration,
  markTestAgentMigrationReady,
  startTestAgentMigrationTransfer,
} from "../test/agentMigrationFixture";
import {
  AGENT_MIGRATION_STARTER_NOTICE_SUBTYPES,
  agentMigrationStarterFailureReasonLine,
  agentMigrationStarterNotice,
  postAgentMigrationStarterNotice,
  type AgentMigrationStarterNoticePayload,
} from "./agentMigrationStarterNotice";
import { enqueueAgentMigrationCompletedReceipt } from "./agentMigrationReceiptService";
import { withChannelDelivery } from "../test/orchestratorStub";
import { readSystemNotice, systemNoticeLineText, SYSTEM_NOTICE_KIND } from "@botiverse/raft-shared";

// #triage:#830: the person who started a migration is told how it ended, in
// their DM with the agent: born-read for the agent, unread and notified for them.

const TASK_KIND = "agent_migration.starter_notice";

function fakeIo(): SocketServer {
  const operator = { in: () => operator, to: () => operator, socketsJoin: () => undefined, emit: () => true };
  return { in: () => operator, to: () => operator } as unknown as SocketServer;
}

function fakeOrchestrator(delivered: string[]): AgentOrchestrator {
  return withChannelDelivery({
    deliverMessage: async (agentId: string) => {
      delivered.push(agentId);
      return { status: "delivered" };
    },
    getMachineStatus: async () => "online",
  }) as unknown as AgentOrchestrator;
}

async function seedUser(label: string) {
  const suffix = randomUUID();
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}-${suffix}`,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return user!;
}

/** A migration in `starting` (the agent arrived on the target), started by `starter` (the owner by default). */
async function seedMigration(options: { starter?: "owner" | "outsider" | "none"; toStarting?: boolean } = {}) {
  const owner = await seedUser("starter-notice");
  const server = await createServer("Starter Notice", `starter-notice-${randomUUID()}`, owner.id);
  const { machine: source } = await registerMachine(server.id, owner.id, "Old Box");
  const { machine: target } = await registerMachine(server.id, owner.id, "New Box");
  const agent = await createAgent(server.id, "notice-agent", { runtime: "codex", machineId: source.id });
  const outsider = options.starter === "outsider" ? await seedUser("starter-notice-outsider") : null;
  const initiatedByUserId = options.starter === "none" ? null : (outsider?.id ?? owner.id);
  const provisioning = await beginTestAgentMigration({
    agentId: agent.id,
    targetMachineId: target.id,
    initiatedByUserId,
    now: new Date("2026-07-20T12:00:00.000Z"),
  });
  const { migration } = provisioning;
  if (options.toStarting === false) return { owner, server, source, target, agent, migration, outsider };
  await markTestAgentMigrationReady(provisioning, { now: new Date("2026-07-20T12:01:00.000Z") });
  await startTestAgentMigrationTransfer(migration.id, new Date("2026-07-20T12:02:00.000Z"));
  const arriving = await flipTestAgentMigration(migration.id, new Date("2026-07-20T12:03:00.000Z"));
  const archived = await recordAgentMigrationSourceWorkspaceArchived({
    migrationId: arriving.id,
    migrationGeneration: agentMigrationGeneration(arriving),
    serverId: server.id,
    targetMachineId: target.id,
    now: new Date("2026-07-20T12:03:30.000Z"),
  });
  const arrival = await markAgentMigrationTargetImportArrived({
    migrationId: arriving.id,
    migrationGeneration: archived.migrationGeneration,
    serverId: server.id,
    targetMachineId: target.id,
    now: new Date("2026-07-20T12:04:00.000Z"),
  });
  assert.equal(arrival.migration.state, "starting");
  return { owner, server, source, target, agent, migration, outsider };
}

async function starterTasks(migrationId: string) {
  const rows = await getDb().select().from(durableTasks).where(eq(durableTasks.kind, TASK_KIND));
  return rows
    .map((row) => row.payload as unknown as AgentMigrationStarterNoticePayload)
    .filter((payload) => payload.migrationId === migrationId);
}

async function noticesIn(channelId: string) {
  return (await getDb().select().from(messages).where(eq(messages.channelId, channelId)))
    .filter((message) => message.systemSubtype?.endsWith("_starter_notice"));
}

test("a completed migration tells its starter once, in their DM with the agent: born-read for the agent, unread and notified for them", async ({ db: _db }) => {
  const fx = await seedMigration();
  await completeAgentMigrationAutoStart({
    migrationId: fx.migration.id,
    agentId: fx.agent.id,
    targetMachineId: fx.target.id,
    now: new Date("2026-07-20T12:16:00.000Z"),
  });
  // One task, written with the agent's receipt.
  assert.deepEqual(await starterTasks(fx.migration.id), [{ migrationId: fx.migration.id, kind: "completed" }]);

  // The starter has no DM with the agent yet: the notice opens one.
  assert.equal(await findHumanAgentDmChannelId(fx.server.id, fx.owner.id, fx.agent.id), null);
  const delivered: string[] = [];
  const deps = { io: fakeIo(), orchestrator: fakeOrchestrator(delivered) };
  assert.equal(await postAgentMigrationStarterNotice({ migrationId: fx.migration.id, kind: "completed" }, deps), true);
  const dmId = await findHumanAgentDmChannelId(fx.server.id, fx.owner.id, fx.agent.id);
  assert.ok(dmId);
  const [notice, ...more] = await noticesIn(dmId);
  assert.equal(more.length, 0);
  assert.equal(notice!.systemSubtype, AGENT_MIGRATION_STARTER_NOTICE_SUBTYPES.completed);
  assert.equal(notice!.messageType, "system");
  assert.equal(notice!.causalActorType, "agent");
  assert.equal(notice!.causalActorId, fx.agent.id);
  // English only in the record; the reader's language comes from the system-notice metadata.
  assert.equal(notice!.content, [
    "Migration completed: notice-agent moved from Old Box to New Box in 16 minutes.",
    `Migration support ref: ${fx.migration.supportRef}`,
  ].join("\n"));
  const metadata = readSystemNotice(notice!.actionMetadata);
  assert.ok(metadata, JSON.stringify(notice!.actionMetadata));
  assert.equal(metadata.kind, SYSTEM_NOTICE_KIND);
  assert.deepEqual(metadata.lines.map((line) => line.key), ["systemNotice.migration.completed.toComputerIn", "systemNotice.migration.supportRef"]);
  assert.deepEqual(metadata.lines[0]!.params, {
    agent: { kind: "agent", id: fx.agent.id, fallback: "notice-agent" },
    source: "Old Box",
    target: "New Box",
    duration: { type: "duration", ms: 16 * 60_000 },
  });
  assert.equal(systemNoticeLineText(metadata.lines[0]!, "zh-cn"), "迁移完成：notice-agent 已从 Old Box 迁移到 New Box，用时 16分钟。");

  // Facts: unread for the starter, born-read for the agent; the agent is not delivered it.
  const facts = await getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.messageId, notice!.id));
  const byReceiver = new Map(facts.map((fact) => [`${fact.receiverType}:${fact.receiverId}`, fact.unreadEligible]));
  assert.equal(byReceiver.get(`user:${fx.owner.id}`), true);
  assert.equal(byReceiver.get(`agent:${fx.agent.id}`) ?? false, false);
  assert.deepEqual(delivered, []);
  // The starter is notified (agent_attention), the agent never.
  const pushes = await getDb().select().from(notificationOutbox).where(eq(notificationOutbox.messageId, notice!.id));
  assert.deepEqual(pushes.map((row) => [row.receiverId, row.category]), [[fx.owner.id, "agent_attention"]]);

  // A replayed completion and a replayed receipt enqueue write no second task;
  // the task run again posts no second notice.
  await completeAgentMigrationAutoStart({ migrationId: fx.migration.id, agentId: fx.agent.id, targetMachineId: fx.target.id });
  const [completed] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, fx.migration.id));
  await enqueueAgentMigrationCompletedReceipt(getDb(), completed!, new Date("2026-07-20T12:17:00.000Z"));
  assert.equal((await starterTasks(fx.migration.id)).length, 1);
  assert.equal(await postAgentMigrationStarterNotice({ migrationId: fx.migration.id, kind: "completed" }, deps), false);
  assert.equal((await noticesIn(dmId)).length, 1);
});

test("a failed migration tells its starter why, and where the agent is", async ({ db: _db }) => {
  const fx = await seedMigration();
  const failed = await markAgentMigrationTransportLostForComputer({
    migrationId: fx.migration.id,
    serverId: fx.server.id,
    machineId: fx.target.id,
    detailCode: "MIGRATION_TARGET_COMPUTER_DETACHED",
    message: "target detached",
    now: new Date("2026-07-20T12:06:00.000Z"),
  });
  assert.equal(failed.state, "failed");
  assert.deepEqual(await starterTasks(fx.migration.id), [{ migrationId: fx.migration.id, kind: "failed" }]);
  assert.equal(await postAgentMigrationStarterNotice({ migrationId: fx.migration.id, kind: "failed" }, { io: fakeIo(), orchestrator: fakeOrchestrator([]) }), true);
  const dmId = await findHumanAgentDmChannelId(fx.server.id, fx.owner.id, fx.agent.id);
  const [notice] = await noticesIn(dmId!);
  assert.equal(notice!.systemSubtype, AGENT_MIGRATION_STARTER_NOTICE_SUBTYPES.failed);
  assert.equal(notice!.content, [
    "Migration failed: notice-agent's move from Old Box to New Box did not complete. Its workspace is now on New Box.",
    "Reason: the transfer was interrupted (MIGRATION_TRANSPORT_LOST).",
    `Migration support ref: ${fx.migration.supportRef}`,
  ].join("\n"));
  const metadata = readSystemNotice(notice!.actionMetadata);
  assert.deepEqual(metadata?.lines.map((line) => systemNoticeLineText(line, "zh-cn")), [
    "迁移失败：notice-agent 从 Old Box 到 New Box 的迁移没有完成。它的工作区现在在 New Box 上。",
    "原因：传输中断（MIGRATION_TRANSPORT_LOST）。",
    `迁移支持编号：${fx.migration.supportRef}`,
  ]);
});

test("no notice without a starter, for a starter who is not a member, or for the starter's own cancel", async ({ db: _db }) => {
  const deps = { io: fakeIo(), orchestrator: fakeOrchestrator([]) };

  // No starter: no task.
  const orphan = await seedMigration({ starter: "none" });
  await completeAgentMigrationAutoStart({ migrationId: orphan.migration.id, agentId: orphan.agent.id, targetMachineId: orphan.target.id });
  assert.deepEqual(await starterTasks(orphan.migration.id), []);

  // A starter who is not (or no longer) a member: the task posts nothing and opens no DM.
  const gone = await seedMigration({ starter: "outsider" });
  await completeAgentMigrationAutoStart({ migrationId: gone.migration.id, agentId: gone.agent.id, targetMachineId: gone.target.id });
  assert.equal((await starterTasks(gone.migration.id)).length, 1);
  assert.equal((await getDb().select().from(serverMembers).where(and(
    eq(serverMembers.serverId, gone.server.id),
    eq(serverMembers.userId, gone.outsider!.id),
  ))).length, 0);
  assert.equal(await postAgentMigrationStarterNotice({ migrationId: gone.migration.id, kind: "completed" }, deps), false);
  assert.equal(await findHumanAgentDmChannelId(gone.server.id, gone.outsider!.id, gone.agent.id), null);

  // The starter canceled it themself: they know, no task.
  const own = await seedMigration({ toStarting: false });
  const canceled = await requestAgentMigrationCancellation({
    agentId: own.agent.id,
    migrationRef: own.migration.supportRef,
    expectedRevision: own.migration.revision,
    initiatedByUserId: own.owner.id,
    reason: "owner_cancel",
    now: new Date("2026-07-20T12:05:00.000Z"),
  });
  assert.equal(canceled.migration.state, "canceled_pre_flip");
  assert.deepEqual(await starterTasks(own.migration.id), []);
  // A kind that does not match the row's terminal state posts nothing.
  assert.equal(await postAgentMigrationStarterNotice({ migrationId: own.migration.id, kind: "completed" }, deps), false);
});

test("starter notice text: a cancel by someone else, an agent's own failed retry, a hosted target, an unknown reason code", () => {
  const base = {
    sourceMachineNameSnapshot: "Old Box",
    targetMachineNameSnapshot: "New Box",
    supportRef: "mig_ref",
    createdAt: new Date("2026-07-20T12:00:00.000Z"),
    completedAt: null,
    canceledAt: null,
    failureReason: null,
    transportErrorCode: null,
    flippedAt: null,
    retryOfMigrationId: null,
  };
  const agent = { id: randomUUID(), name: "Ada" };
  // The row's cancel_reason (an internal value or free text) is not shown.
  const canceledRow = { ...base, canceledAt: new Date("2026-07-20T12:00:30.000Z"), cancelReason: "admin_cancel" };
  const canceled = agentMigrationStarterNotice({ kind: "canceled", agent, migration: canceledRow });
  assert.equal(canceled.content, [
    "Migration canceled: Ada's move from Old Box to New Box was canceled after 30 seconds.",
    "Migration support ref: mig_ref",
  ].join("\n"));
  // Line i of the metadata is line i of the content; it reads back as written.
  assert.deepEqual(readSystemNotice(JSON.parse(JSON.stringify(canceled.actionMetadata))), canceled.actionMetadata);
  assert.deepEqual(canceled.actionMetadata.lines.map((line) => systemNoticeLineText(line, "en", { timeZone: "UTC" })), canceled.content.split("\n"));
  assert.equal(systemNoticeLineText(canceled.actionMetadata.lines[0]!, "zh-cn"), "迁移已取消：Ada 从 Old Box 到 New Box 的迁移在 30秒钟 后被取消。");

  const retry = agentMigrationStarterNotice({
    kind: "failed",
    agent,
    migration: { ...base, failureReason: "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE", retryOfMigrationId: randomUUID() },
  });
  assert.equal(retry.content, [
    "Migration failed: Ada's move from Old Box to New Box did not complete. It is still on Old Box.",
    "Reason: the workspace is over the migration limit (MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE).",
    "This was the agent's own retry; it can't retry again, so start the next migration yourself.",
    "Migration support ref: mig_ref",
  ].join("\n"));
  assert.equal(systemNoticeLineText(retry.actionMetadata.lines[2]!, "zh-cn"), "这是 agent 自己的重试，它不能再重试了，请你重新发起迁移。");

  const hosted = agentMigrationStarterNotice({
    kind: "completed",
    agent,
    migration: { ...base, targetMachineNameSnapshot: null, completedAt: new Date("2026-07-20T14:30:00.000Z") },
  });
  assert.equal(hosted.content.split("\n")[0], "Migration completed: Ada moved from Old Box to the cloud in 2.5 hours.");
  assert.equal(hosted.actionMetadata.lines[0]!.key, "systemNotice.migration.completed.toCloudIn");
  assert.equal(systemNoticeLineText(hosted.actionMetadata.lines[0]!, "ja"), "移行完了：Ada を Old Box からクラウドに移行しました（所要時間：2.5 時間）。");

  const flipped = agentMigrationStarterNotice({
    kind: "failed",
    agent,
    migration: { ...base, transportErrorCode: "SOMETHING_NEW", flippedAt: new Date() },
  });
  assert.deepEqual(flipped.content.split("\n").slice(0, 2), [
    "Migration failed: Ada's move from Old Box to New Box did not complete. Its workspace is now on New Box.",
    "Reason: SOMETHING_NEW.",
  ]);
  assert.equal(agentMigrationStarterFailureReasonLine(null), null);
});

test("starter notice failure reason: a code with params is matched on the code, and the params are never shown", () => {
  // The value routes/agentMigrationRetry.api.test.ts stores.
  const stored = "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED:entryCount=2500000:maxEntries=2000000"
    + ":topPathCounts=node_modules%2F,1900000;.cache%2F,400000";
  const line = agentMigrationStarterFailureReasonLine(stored)!;
  assert.equal(line.key, "systemNotice.migration.failureReason.overLimit");
  assert.deepEqual(line.params, { code: "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED" });
  // An unknown code with params: the code alone.
  const unknown = agentMigrationStarterFailureReasonLine("SOMETHING_NEW:path=%2Fhome%2Fada:size=12")!;
  assert.equal(unknown.key, "systemNotice.migration.failureReason.unknown");
  assert.deepEqual(unknown.params, { code: "SOMETHING_NEW" });

  const { content, actionMetadata } = agentMigrationStarterNotice({
    kind: "failed",
    agent: { id: randomUUID(), name: "Ada" },
    migration: {
      sourceMachineNameSnapshot: "Old Box",
      targetMachineNameSnapshot: "New Box",
      supportRef: "mig_ref",
      createdAt: new Date("2026-07-20T12:00:00.000Z"),
      completedAt: null,
      canceledAt: null,
      failureReason: stored,
      transportErrorCode: null,
      flippedAt: null,
      retryOfMigrationId: null,
    },
  });
  assert.match(content, /\nReason: the workspace is over the migration limit \(MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED\)\.\n/);
  const everything = JSON.stringify(actionMetadata) + content;
  assert.ok(!everything.includes("entryCount") && !everything.includes("node_modules"), everything);
});
