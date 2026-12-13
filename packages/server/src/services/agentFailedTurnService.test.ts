/**
 * Failed Turn Notice & Retry service & orchestrator ingest tests (#proj-runtime:#139).
 * Real Postgres rows (`dbTest`); fake Socket.IO local rooms verify exact per-socket
 * outsider collapse and zero `rawDetail` leakage.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT,
  AGENT_TURN_FAILED_SOCKET_EVENT,
  BasicTracer,
  DAEMON_CAPABILITY_FAILED_TURN_NOTICE,
  FAILED_TURN_NOTICE_TTL_MS,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
  FAILED_TURN_RETRYING_STALE_MS,
  MemoryTraceSink,
  QUOTA_AUTO_RESUME_SKEW_BUFFER_MS,
  QUOTA_AUTO_RESUME_STAGGER_MS,
  type MachineToServerMessage,
} from "@botiverse/raft-shared";
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import { getDb } from "../db/index";
import { agentFailedTurns, agentMigrations, agents, channels, featureFlagRules, featureFlags, machines, messageMentions, messages, serverMembers, servers, users } from "../db/schema";
import { AgentOrchestrator } from "./agentOrchestrator";
import {
  agentMigrationGeneration,
  completeAgentMigrationAutoStart,
  markAgentMigrationTargetImportArrived,
  recordAgentMigrationSourceWorkspaceArchived,
} from "./agentMigrationService";
import { beginArrivingTestAgentMigration } from "../test/agentMigrationFixture";
import {
  __createInMemoryQuotaAutoResumeBudgetStoreForTests,
  __resetFailedTurnRetryRateLimiterForTests,
  __setQuotaAutoResumeBudgetStoreForTests,
  ackAgentFailedTurnRetryStarted,
  AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT,
  AGENT_TURN_FAILED_BLOCKER_CLEARED_TRACE_EVENT,
  AGENT_TURN_FAILED_CLEARED_TRACE_EVENT,
  clearAllFailedTurnsForAgent,
  clearFailedTurnsByClassesForAgent,
  clearFailedTurnsForConversation,
  clearFailedTurnsForDeliveredAgentMessage,
  countAgentFailedTurnsForAgent,
  getManagerFailedTurnDetail,
  handleAgentSessionResetFailedTurns,
  listActiveFailedTurnsForConversation,
  markFailedTurnBlockerCleared,
  recordAgentFailedTurn,
  retryAgentFailedTurn,
  setAgentFailedTurnIO,
  sweepExpiredAgentFailedTurns,
  triggerQuotaAutoResumeForMachine,
} from "./agentFailedTurnService";
import { FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY } from "./featureFlagService";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { addAgent, addHuman, createChannel, getOrCreateThreadForChannel } from "./channelService";
import { seedRunningConnection } from "../test/machineConnectionFixture";

afterEach(async () => {
  setAgentFailedTurnIO(null);
  __resetFailedTurnRetryRateLimiterForTests();
  __setQuotaAutoResumeBudgetStoreForTests(null);
  await closeTestDatabase();
});

async function enableFailedTurnFlag(): Promise<void> {
  const db = getDb();
  await db
    .insert(featureFlags)
    .values({
      key: FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
      randomizationUnit: "server",
      enabled: true,
      defaultEnabled: true,
      salt: "test-failed-turn-notice",
    })
    .onConflictDoUpdate({
      target: featureFlags.key,
      set: { enabled: true, defaultEnabled: true, killSwitch: false },
    });
}

async function seedFixture(slug: string) {
  const db = getDb();
  const [owner, member, guest, outsider] = await db.insert(users).values([
    { email: `${slug}-owner@example.com`, name: `${slug}-owner`, displayName: "Tao", passwordHash: "hash", emailVerified: true },
    { email: `${slug}-member@example.com`, name: `${slug}-member`, displayName: "Maya", passwordHash: "hash", emailVerified: true },
    { email: `${slug}-guest@example.com`, name: `${slug}-guest`, displayName: "Guest", passwordHash: "hash", emailVerified: true },
    { email: `${slug}-ext@example.com`, name: `${slug}-ext`, displayName: "External", passwordHash: "hash", emailVerified: true },
  ]).returning();
  const [server, otherServer] = await db.insert(servers).values([
    { name: "Home", slug: `${slug}-home`, ownerId: owner!.id },
    { name: "Other", slug: `${slug}-other`, ownerId: outsider!.id },
  ]).returning();
  const general = await createChannel(server!.id, "general");
  const secret = await createChannel(server!.id, "secret", undefined, "private");
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: owner!.id, role: "owner" },
    { serverId: server!.id, userId: member!.id, role: "member" },
    { serverId: server!.id, userId: guest!.id, role: "guest", guestChannelId: general.id },
    { serverId: otherServer!.id, userId: outsider!.id, role: "owner" },
  ]);
  const [capableMachine, oldMachine] = await db.insert(machines).values([
    { serverId: server!.id, userId: owner!.id, name: "capable-mac", apiKeyHash: `hash-${slug}-cap` },
    { serverId: server!.id, userId: owner!.id, name: "old-mac", apiKeyHash: `hash-${slug}-old` },
  ]).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "Niko",
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: capableMachine!.id,
    creatorType: "user",
    creatorId: owner!.id,
  }).returning();
  await addHuman(general.id, owner!.id);
  await addHuman(general.id, member!.id);
  await addHuman(general.id, guest!.id);
  await addAgent(general.id, agent!.id);
  await addHuman(secret.id, owner!.id);
  await addAgent(secret.id, agent!.id);
  const [rootMsg] = await db.insert(messages).values({
    channelId: general.id,
    senderType: "user",
    senderId: member!.id,
    content: "parent message",
  }).returning();
  const thread = await getOrCreateThreadForChannel(general.id, rootMsg!.id, member!.id, "user");
  return {
    owner: owner!,
    member: member!,
    guest: guest!,
    outsider: outsider!,
    server: server!,
    otherServer: otherServer!,
    capableMachine: capableMachine!,
    oldMachine: oldMachine!,
    agent: agent!,
    general,
    secret,
    rootMsg: rootMsg!,
    thread,
  };
}

function makeFakeIo(sockets: Array<{
  id: string;
  rooms: string[];
  data: { userId: string; serverId: string; serverRole?: "owner" | "admin" | "member" | "guest" };
}>) {
  const emitted: Array<{ socketId: string | "room"; room?: string; event: string; payload: any }> = [];
  const io = {
    on() {},
    off() {},
    serverSideEmit() {},
    local: {
      in(room: string) {
        return {
          async fetchSockets() {
            return sockets
              .filter((s) => s.rooms.includes(room))
              .map((s) => ({
                id: s.id,
                data: s.data,
                emit(event: string, payload: unknown) {
                  emitted.push({ socketId: s.id, room, event, payload });
                },
              }));
          },
          emit(event: string, payload: unknown) {
            emitted.push({ socketId: "room", room, event, payload });
          },
        };
      },
    },
  };
  return { io: io as any, emitted };
}

test("#proj-runtime:#139 capability gate & default-off flag drop agent:turn_failed; capable + flag on persists, scrubs rawDetail, normalizes thread, and collapses outsiders per socket", async ({ db: _db }) => {
  const f = await seedFixture("ftn-ingest");
  const orchestrator = new AgentOrchestrator();
  try {
    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      runtimes: ["claude"],
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
    });
    seedRunningConnection(orchestrator, f.oldMachine.id, f.server.id, {
      runtimes: ["claude"],
      capabilities: [],
    });

    const turnId1 = randomUUID();
    const frame = (turnId: string, overrides: Record<string, unknown> = {}): MachineToServerMessage => ({
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId,
      failureClass: "quota_exhausted",
      resetsAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
      partialOutput: false,
      rawDetail: "Authorization: Bearer sk-secret-token-1234567890 upstream quota hit",
      targets: [{ channelId: f.thread.id, parentMessageId: null, triggerMessageIds: [f.rootMsg.id] }],
      ...overrides,
    }) as MachineToServerMessage;

    // 1. Flag default OFF -> drops frame cleanly.
    await orchestrator.handleMachineMessage(f.capableMachine.id, frame(turnId1));
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 0);

    // 2. Enable flag, send from OLD Computer lacking capability -> still dropped!
    await enableFailedTurnFlag();
    await getDb().update(agents).set({ machineId: f.oldMachine.id }).where(eq(agents.id, f.agent.id));
    await orchestrator.handleMachineMessage(f.oldMachine.id, frame(turnId1));
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 0);

    // 3. Capable Computer + flag ON -> persists normalized (general.id, rootMsg.id) & fans out per socket with outsider collapse and ZERO rawDetail!
    await getDb().update(agents).set({ machineId: f.capableMachine.id }).where(eq(agents.id, f.agent.id));
    const fake = makeFakeIo([
      { id: "sock-manager", rooms: [`channel:${f.general.id}`], data: { userId: f.owner.id, serverId: f.server.id, serverRole: "owner" } },
      { id: "sock-member", rooms: [`channel:${f.general.id}`], data: { userId: f.member.id, serverId: f.server.id, serverRole: "member" } },
      { id: "sock-guest", rooms: [`channel:${f.general.id}`], data: { userId: f.guest.id, serverId: f.server.id, serverRole: "guest" } },
      { id: "sock-ext", rooms: [`channel:${f.general.id}`], data: { userId: f.outsider.id, serverId: f.otherServer.id, serverRole: "owner" } },
    ]);
    setAgentFailedTurnIO(fake.io);

    await orchestrator.handleMachineMessage(f.capableMachine.id, frame(turnId1));
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 1);

    const socketEvents = fake.emitted.filter((e) => e.event === AGENT_TURN_FAILED_SOCKET_EVENT);
    assert.equal(socketEvents.length, 4);

    const bySocket = new Map(socketEvents.map((e) => [e.socketId, e.payload]));
    // Manager: full class, canManage true, managerDisplayName null, NO rawDetail.
    assert.equal(bySocket.get("sock-manager").failureClass, "quota_exhausted");
    assert.equal(bySocket.get("sock-manager").canManage, true);
    assert.equal(bySocket.get("sock-manager").managerDisplayName, null);
    assert.equal(bySocket.get("sock-manager").parentMessageId, f.rootMsg.id);
    assert.equal("rawDetail" in bySocket.get("sock-manager"), false);

    // Member: full class, resetsAt present, managerDisplayName "Tao", canManage false, NO rawDetail.
    assert.equal(bySocket.get("sock-member").failureClass, "quota_exhausted");
    assert.ok(bySocket.get("sock-member").resetsAt);
    assert.equal(bySocket.get("sock-member").managerDisplayName, "Tao");
    assert.equal(bySocket.get("sock-member").canManage, false);
    assert.equal("rawDetail" in bySocket.get("sock-member"), false);

    // Guest & cross-server outsider: collapsed on the wire to manager_action_required, no resetsAt, no managerDisplayName, no providerName.
    for (const sockId of ["sock-guest", "sock-ext"]) {
      const payload = bySocket.get(sockId);
      assert.equal(payload.failureClass, FAILED_TURN_OUTSIDER_COLLAPSED_CLASS, sockId);
      assert.equal(payload.resetsAt, null, sockId);
      assert.equal(payload.managerDisplayName, null, sockId);
      assert.equal(payload.providerName, null, sockId);
      assert.equal(payload.canManage, false, sockId);
      assert.equal("rawDetail" in payload, false, sockId);
    }

    // Manager detail read returns scrubbed rawDetail (Bearer token redacted!).
    const detail = await getManagerFailedTurnDetail(f.agent.id, turnId1);
    assert.ok(detail?.rawDetail);
    assert.equal(detail!.rawDetail!.includes("sk-secret-token-1234567890"), false);
    assert.match(detail!.rawDetail!, /REDACTED/);
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#139 atomic idempotent Retry, RBAC, offline/upgrade guards, blocker flip, reset-session InputTooLargeError exception, 24h TTL & sweeper, and 3/5m rate limit", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-retry");
  const db = getDb();

  const insertTurn = async (overrides: Partial<typeof agentFailedTurns.$inferInsert> = {}) => {
    const turnId = overrides.turnId ?? randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId,
      serverId: f.server.id,
      failureClass: "TimeoutError",
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [f.rootMsg.id] }],
      state: "failed",
      ...overrides,
    });
    return turnId;
  };

  // 1. Non-member of private channel cannot retry.
  const secretTurn = await insertTurn({
    targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
  });
  const forbidden = await retryAgentFailedTurn({
    agentId: f.agent.id,
    turnId: secretTurn,
    channelId: f.secret.id,
    parentMessageId: null,
    userId: f.member.id,
    callerServerId: f.server.id,
    callerRole: "member",
    checkComputer: async () => "ready",
    dispatchRetry: async () => "dispatched",
  });
  assert.equal(forbidden.kind, "forbidden");

  // 2. Non-retryable AuthError -> 409; once blockerClearedAt is set -> succeeds!
  const authTurn = await insertTurn({ failureClass: "AuthError" });
  const blocked = await retryAgentFailedTurn({
    agentId: f.agent.id,
    turnId: authTurn,
    channelId: f.general.id,
    parentMessageId: null,
    userId: f.member.id,
    callerServerId: f.server.id,
    callerRole: "member",
    checkComputer: async () => "ready",
    dispatchRetry: async () => "dispatched",
  });
  assert.equal(blocked.kind, "conflict");
  assert.equal(blocked.code, "retry_not_permitted");

  await markFailedTurnBlockerCleared(f.agent.id, ["AuthError"]);

  // 3. Offline Computer & older Computer refuse BEFORE transitioning state (row stays 'failed').
  const offline = await retryAgentFailedTurn({
    agentId: f.agent.id,
    turnId: authTurn,
    channelId: f.general.id,
    parentMessageId: null,
    userId: f.member.id,
    callerServerId: f.server.id,
    callerRole: "member",
    checkComputer: async () => "computer_offline",
    dispatchRetry: async () => "dispatched",
  });
  assert.equal(offline.kind, "computer_offline");

  const upgrade = await retryAgentFailedTurn({
    agentId: f.agent.id,
    turnId: authTurn,
    channelId: f.general.id,
    parentMessageId: null,
    userId: f.member.id,
    callerServerId: f.server.id,
    callerRole: "member",
    checkComputer: async () => "computer_upgrade_required",
    dispatchRetry: async () => "dispatched",
  });
  assert.equal(upgrade.kind, "conflict");
  assert.equal(upgrade.code, "computer_upgrade_required");

  // 4. Concurrent double-click hits atomic CAS: exactly ONE dispatches, second returns already_retrying.
  let dispatches = 0;
  const fake = makeFakeIo([]);
  setAgentFailedTurnIO(fake.io);
  let dispatchedTargetRefs: string[] | undefined;
  const [r1, r2] = await Promise.all([
    retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: authTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.member.id,
      callerServerId: f.server.id,
      callerRole: "member",
      checkComputer: async () => "ready",
      dispatchRetry: async (payload) => { dispatches += 1; dispatchedTargetRefs = payload.targetRefs; return "dispatched"; },
    }),
    retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: authTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async (payload) => { dispatches += 1; dispatchedTargetRefs = payload.targetRefs; return "dispatched"; },
    }),
  ]);
  assert.equal(dispatches, 1);
  assert.deepEqual(dispatchedTargetRefs, ["#general"]);
  assert.deepEqual([r1.kind, r2.kind].sort(), ["already_retrying", "retrying"]);
  assert.equal(
    fake.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT && e.payload.reason === "retrying").length,
    1,
  );

  // 5. Rate limit: 3 presses per agent per 5 minutes (1 already used above; 2 more succeed, 4th returns rate_limited & preserves row).
  const t2 = await insertTurn();
  const t3 = await insertTurn();
  const t4 = await insertTurn();
  for (const tid of [t2, t3]) {
    const res = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: tid,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.member.id,
      callerServerId: f.server.id,
      callerRole: "member",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
    });
    assert.equal(res.kind, "retrying");
  }
  const limited = await retryAgentFailedTurn({
    agentId: f.agent.id,
    turnId: t4,
    channelId: f.general.id,
    parentMessageId: null,
    userId: f.member.id,
    callerServerId: f.server.id,
    callerRole: "member",
    checkComputer: async () => "ready",
    dispatchRetry: async () => "dispatched",
  });
  assert.equal(limited.kind, "rate_limited");
  const [t4Row] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, t4));
  assert.equal(t4Row?.state, "failed", "rate-limited retry must keep notice visible");

  // 6. Reset session clears all failed turns EXCEPT InputTooLargeError, which flips to Retry!
  await clearAllFailedTurnsForAgent(f.agent.id, "stopped");
  const tooLargeTurn = await insertTurn({ failureClass: "InputTooLargeError" });
  const timeoutTurn = await insertTurn({ failureClass: "TimeoutError" });
  await handleAgentSessionResetFailedTurns(f.agent.id);
  const afterReset = await listActiveFailedTurnsForConversation({
    viewerChannelId: f.general.id,
    parentMessageId: null,
    viewerServerId: f.server.id,
    viewerUserId: f.member.id,
    viewerRole: "member",
  });
  assert.equal(afterReset.length, 1);
  assert.equal(afterReset[0]!.turnId, tooLargeTurn);
  assert.equal(afterReset[0]!.canRetry, true);
  assert.notEqual(afterReset[0]!.turnId, timeoutTurn);

  // 7. Concurrent FOR UPDATE clears on multi-target row do not lose either edit.
  await clearAllFailedTurnsForAgent(f.agent.id, "stopped");
  const multiTurn = await insertTurn({
    targets: [
      { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
      { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
    ],
  });
  await Promise.all([
    clearFailedTurnsForConversation({ agentId: f.agent.id, serverId: f.server.id, channelId: f.general.id, parentMessageId: null, reason: "agent_replied" }),
    clearFailedTurnsForConversation({ agentId: f.agent.id, serverId: f.server.id, channelId: f.secret.id, parentMessageId: null, reason: "agent_replied" }),
  ]);
  const [afterConcurrentClear] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, multiTurn));
  assert.equal(afterConcurrentClear, undefined, "concurrent FOR UPDATE clears must delete row once both targets clear");

  // 8. 24-hour TTL filter on read + periodic sweeper deletes expired rows.
  const expiredTurn = await insertTurn({
    createdAt: new Date(Date.now() - FAILED_TURN_NOTICE_TTL_MS - 60_000),
  });
  const activeBeforeSweep = await listActiveFailedTurnsForConversation({
    viewerChannelId: f.general.id,
    parentMessageId: null,
    viewerServerId: f.server.id,
    viewerUserId: f.member.id,
    viewerRole: "member",
  });
  assert.equal(activeBeforeSweep.some((n) => n.turnId === expiredTurn), false);
  const swept = await sweepExpiredAgentFailedTurns();
  assert.ok(swept >= 1);
  const [afterSweep] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, expiredTurn));
  assert.equal(afterSweep, undefined);
});

test("#proj-runtime:#139 Warden & Tenny review guards: hidden human directory, multi-target retry_needs_manager (guest & cross-server joint), spoofed parentMessageId, SQL target filter past 100 rows, stale retrying recovery, and flag-off no-op", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-review");
  const db = getDb();

  // Create a joint channel mirrored between Home (f.server) and Other (f.otherServer).
  const { jointChannels, jointChannelServers } = await import("../db/schema");
  const jointHost = await createChannel(f.server.id, "joint-shared", undefined, "joint");
  const jointPeer = await createChannel(f.otherServer.id, "joint-shared", undefined, "joint");
  const [jointRow] = await db.insert(jointChannels).values({
    canonicalChannelId: jointHost.id,
    createdByServerId: f.server.id,
    createdByUserId: f.owner.id,
    status: "active",
  }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: jointRow!.id, serverId: f.server.id, localChannelId: jointHost.id, role: "host", status: "active" },
    { jointChannelId: jointRow!.id, serverId: f.otherServer.id, localChannelId: jointPeer.id, role: "participant", status: "active" },
  ]);
  await addHuman(jointHost.id, f.owner.id);
  await addHuman(jointHost.id, f.member.id);
  await addAgent(jointHost.id, f.agent.id);
  await addHuman(jointPeer.id, f.outsider.id);

  // 1. Hidden human directory: member gets managerDisplayName=null on BOTH HTTP and socket; manager still gets canManage=true.
  await db.update(servers).set({ hideHumansFromMembers: true }).where(eq(servers.id, f.server.id));
  const fake = makeFakeIo([
    { id: "sock-manager", rooms: [`channel:${f.general.id}`], data: { userId: f.owner.id, serverId: f.server.id, serverRole: "owner" } },
    { id: "sock-member", rooms: [`channel:${f.general.id}`], data: { userId: f.member.id, serverId: f.server.id, serverRole: "member" } },
    { id: "sock-guest", rooms: [`channel:${f.general.id}`], data: { userId: f.guest.id, serverId: f.server.id, serverRole: "guest" } },
    { id: "sock-ext", rooms: [`channel:${jointPeer.id}`], data: { userId: f.outsider.id, serverId: f.otherServer.id, serverRole: "owner" } },
  ]);
  setAgentFailedTurnIO(fake.io);

  const orchestrator = new AgentOrchestrator();
  try {
    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      runtimes: ["claude"],
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
    });

    // 2. Spoofed non-thread parentMessageId from another channel is dropped on ingest.
    const [secretMsg] = await db.insert(messages).values({
      channelId: f.secret.id,
      senderType: "user",
      senderId: f.owner.id,
      content: "secret msg",
    }).returning();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "TimeoutError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: secretMsg!.id, triggerMessageIds: [] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 0, "spoofed parentMessageId from another channel must be dropped");

    // 3. Multi-target turn spanning general + jointHost + secret:
    //    guest and cross-server joint user get canRetry=false (HTTP & socket) and 403 retry_needs_manager;
    //    member gets managerDisplayName=null (hideHumansFromMembers) on HTTP & socket;
    //    manager gets canManage=true & canRetry=true and 200 on Retry!
    const multiTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: multiTurnId,
      failureClass: "TimeoutError",
      partialOutput: false,
      targets: [
        { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
        { channelId: jointHost.id, parentMessageId: null, triggerMessageIds: [] },
        { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
      ],
    } as MachineToServerMessage);

    const bySock = new Map(
      fake.emitted
        .filter((e) => e.event === AGENT_TURN_FAILED_SOCKET_EVENT)
        .map((e) => [e.socketId, e.payload]),
    );
    assert.equal(bySock.get("sock-member").managerDisplayName, null, "hidden human directory hides manager name on socket");
    assert.equal(bySock.get("sock-member").canRetry, false, "member cannot retry turn spanning private channel they cannot post in");
    assert.equal(bySock.get("sock-guest").canRetry, false, "guest gets canRetry=false on socket for multi-target with private host channel");
    assert.equal(bySock.get("sock-ext").canRetry, false, "cross-server joint user gets canRetry=false on socket for multi-target with private host channel");
    assert.equal(bySock.get("sock-ext").providerName, "Claude", "outsider keeps providerName on non-collapsed temporary errors per design table");
    assert.equal(bySock.get("sock-ext").runtimeName, null, "outsider always gets runtimeName=null even on TimeoutError");
    assert.equal(bySock.get("sock-manager").canManage, true);
    assert.equal(bySock.get("sock-manager").canRetry, true);

    const memberHttp = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.member.id,
      viewerRole: "member",
    });
    assert.equal(memberHttp[0]!.managerDisplayName, null, "hidden human directory hides manager name on HTTP");
    assert.equal(memberHttp[0]!.canRetry, false);

    const extHttp = await listActiveFailedTurnsForConversation({
      viewerChannelId: jointPeer.id,
      parentMessageId: null,
      viewerServerId: f.otherServer.id,
      viewerUserId: f.outsider.id,
      viewerRole: "owner",
    });
    assert.equal(extHttp.length, 1);
    assert.equal(extHttp[0]!.canRetry, false);
    assert.equal(extHttp[0]!.providerName, "Claude");
    assert.equal(extHttp[0]!.runtimeName, null);

    // Guest & cross-server joint user pressing Retry on multi-target -> 403 retry_needs_manager (notice stays failed).
    for (const [label, userId, channelId, callerServerId, callerRole] of [
      ["guest", f.guest.id, f.general.id, f.server.id, "guest"],
      ["ext", f.outsider.id, jointPeer.id, f.otherServer.id, "owner"],
    ] as const) {
      const denied = await retryAgentFailedTurn({
        agentId: f.agent.id,
        turnId: multiTurnId,
        channelId,
        parentMessageId: null,
        userId,
        callerServerId,
        callerRole,
        checkComputer: async () => "ready",
        dispatchRetry: async () => "dispatched",
      });
      assert.equal(denied.kind, "forbidden", label);
      assert.equal(denied.code, "retry_needs_manager", label);
    }

    // Manager succeeds on Retry for the same multi-target turn!
    const managerOk = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: multiTurnId,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
    });
    assert.equal(managerOk.kind, "retrying");

    // 4. Single-target joint channel: cross-server joint user gets canRetry=true and succeeds!
    const sharedOnlyTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: sharedOnlyTurnId,
      failureClass: "TimeoutError",
      partialOutput: false,
      targets: [{ channelId: jointHost.id, parentMessageId: null, triggerMessageIds: [] }],
    } as MachineToServerMessage);
    const extSharedHttp = await listActiveFailedTurnsForConversation({
      viewerChannelId: jointPeer.id,
      parentMessageId: null,
      viewerServerId: f.otherServer.id,
      viewerUserId: f.outsider.id,
      viewerRole: "owner",
    });
    assert.equal(extSharedHttp[0]!.canRetry, true);
    const extSharedRetry = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: sharedOnlyTurnId,
      channelId: jointPeer.id,
      parentMessageId: null,
      userId: f.outsider.id,
      callerServerId: f.otherServer.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
    });
    assert.equal(extSharedRetry.kind, "retrying");

    // 5. Stale `retrying` recovery (> 3 minutes) reappears on read and can be retried again!
    const staleNow = Date.now() + 4 * 60_000;
    const staleList = await listActiveFailedTurnsForConversation({
      viewerChannelId: jointPeer.id,
      parentMessageId: null,
      viewerServerId: f.otherServer.id,
      viewerUserId: f.outsider.id,
      viewerRole: "owner",
      nowMs: staleNow,
    });
    assert.equal(staleList.some((n) => n.turnId === sharedOnlyTurnId), true, "stale retrying row must reappear on read");
    const staleRetry = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: sharedOnlyTurnId,
      channelId: jointPeer.id,
      parentMessageId: null,
      userId: f.outsider.id,
      callerServerId: f.otherServer.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
      nowMs: staleNow,
    });
    assert.equal(staleRetry.kind, "retrying");

    // 6. SQL target filter with NO 100-row server cap: 105 newer rows in `secret` must not hide `general`'s older notice!
    await clearAllFailedTurnsForAgent(f.agent.id, "stopped");
    const olderGeneralTurn = randomUUID();
    const baseTime = Date.now() - 200_000;
    await db.insert(agentFailedTurns).values([
      {
        agentId: f.agent.id,
        turnId: olderGeneralTurn,
        serverId: f.server.id,
        failureClass: "TimeoutError",
        hasPartialOutput: false,
        targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
        createdAt: new Date(baseTime),
      },
      ...Array.from({ length: 105 }, (_, i) => ({
        agentId: f.agent.id,
        turnId: randomUUID(),
        serverId: f.server.id,
        failureClass: "TimeoutError" as const,
        hasPartialOutput: false,
        targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed" as const,
        createdAt: new Date(baseTime + (i + 1) * 1_000),
      })),
    ]);
    const foundPast100 = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.member.id,
      viewerRole: "member",
    });
    assert.equal(foundPast100.length, 1);
    assert.equal(foundPast100[0]!.turnId, olderGeneralTurn);

    // 7. Flag OFF short-circuit: hot-path clear & retry-started ack return 0/false immediately without touching rows.
    await db.update(featureFlags).set({ enabled: false, defaultEnabled: false }).where(eq(featureFlags.key, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY));
    const { forgetCachedFlags } = await import("./featureFlagReadCache");
    forgetCachedFlags([FAILED_TURN_NOTICE_FEATURE_FLAG_KEY]);
    const skipped = await clearFailedTurnsForConversation({
      agentId: f.agent.id,
      serverId: f.server.id,
      channelId: f.general.id,
      parentMessageId: null,
      reason: "agent_replied",
    });
    assert.equal(skipped, 0);
    const ackSkipped = await ackAgentFailedTurnRetryStarted({
      agentId: f.agent.id,
      turnId: olderGeneralTurn,
      serverId: f.server.id,
    });
    assert.equal(ackSkipped, false);

    // 8. agent:retry_turn_started ack deletes the `retrying` row so >3m long-running retries never revive the notice.
    await db.update(featureFlags).set({ enabled: true, defaultEnabled: true }).where(eq(featureFlags.key, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY));
    forgetCachedFlags([FAILED_TURN_NOTICE_FEATURE_FLAG_KEY]);
    const longRetryTurn = randomUUID();
    const retryStartedAt = Date.now();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: longRetryTurn,
      serverId: f.server.id,
      failureClass: "ProviderStreamError",
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "retrying",
      retryDispatchedAt: new Date(retryStartedAt),
      createdAt: new Date(retryStartedAt - 10_000),
    });
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:retry_turn_started",
      agentId: f.agent.id,
      turnId: longRetryTurn,
    } as MachineToServerMessage);
    const afterFourMinutes = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.member.id,
      viewerRole: "member",
      nowMs: retryStartedAt + 4 * 60_000,
    });
    assert.equal(afterFourMinutes.some((n) => n.turnId === longRetryTurn), false, "acked retrying row must be deleted and never revive after 3m");
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#139 round-2 QA (Tenny & Warden): server-side mention filtering strictly narrows channel notices and projects authKind for custom API key vs machine login", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-r2-mentions");
  const db = getDb();
  const [otherAgent] = await db.insert(agents).values({
    serverId: f.server.id,
    machineId: f.capableMachine.id,
    name: "other-agent",
    displayName: "Other Agent",
    runtime: "claude",
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: {
        kind: "custom",
        apiUrl: "http://127.0.0.1:9999",
        apiKey: "sk-custom-key",
      },
    } as never,
    creatorType: "user",
    creatorId: f.owner.id,
    status: "active",
  }).returning();
  await addAgent(f.general.id, otherAgent!.id);

  // Create a DM between owner and f.agent.
  const [dmChannelRow] = await db.insert(channels).values({
    serverId: f.server.id,
    name: "dm-owner-agent",
    type: "dm",
  }).returning();
  const dmChannel = dmChannelRow!;
  await addHuman(dmChannel.id, f.owner.id);
  await addAgent(dmChannel.id, f.agent.id);

  const insertMsg = async (channelId: string, senderType: "user" | "agent", senderId: string, content: string) => {
    const [row] = await db.insert(messages).values({
      channelId,
      senderType,
      senderId,
      content,
    }).returning();
    return row!;
  };
  const addMention = async (messageId: string, channelId: string, messageSeq: number, targetType: "user" | "agent", targetId: string, handle: string) => {
    await db.insert(messageMentions).values({
      messageId,
      messageSeq,
      serverId: f.server.id,
      channelId,
      targetType,
      targetId,
      handleAtSendTime: handle,
    });
  };

  // 1. Channel message mentioning ONLY @otherAgent -> f.agent MUST NOT create a notice.
  const msgMentionOther = await insertMsg(f.general.id, "user", f.owner.id, "@other-agent hi");
  await addMention(msgMentionOther.id, f.general.id, msgMentionOther.seq, "agent", otherAgent!.id, "other-agent");

  const orchestrator = new AgentOrchestrator();
  try {
    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      runtimes: ["claude"],
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
    });
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgMentionOther.id] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 0, "message mentioning another agent only must not create notice");

    // 2. Channel message mentioning ONLY a human -> f.agent MUST NOT create a notice.
    const msgMentionHuman = await insertMsg(f.general.id, "user", f.owner.id, "@member hi");
    await addMention(msgMentionHuman.id, f.general.id, msgMentionHuman.seq, "user", f.member.id, "member");
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgMentionHuman.id] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 0, "message mentioning another human only must not create notice");

    // 3. Channel message mentioning NOBODY -> f.agent DOES create a notice.
    const msgMentionNobody = await insertMsg(f.general.id, "user", f.owner.id, "anyone here?");
    const nobodyTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: nobodyTurnId,
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgMentionNobody.id] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 1, "message mentioning nobody must create notice");

    // Verify machine-login AuthError carries authKind="machine_sign_in" for manager/member and omits it for guest.
    const mgrNotices = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(mgrNotices[0]!.authKind, "machine_sign_in");
    const guestNotices = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.guest.id,
      viewerRole: "guest",
    });
    assert.equal(guestNotices[0]!.failureClass, FAILED_TURN_OUTSIDER_COLLAPSED_CLASS);
    assert.equal(guestNotices[0]!.authKind, undefined);

    // 4. Channel message mentioning BOTH @otherAgent and @f.agent -> otherAgent creates notice with authKind="api_key".
    const msgMentionBoth = await insertMsg(f.general.id, "user", f.owner.id, "@other-agent @niko check");
    await addMention(msgMentionBoth.id, f.general.id, msgMentionBoth.seq, "agent", otherAgent!.id, "other-agent");
    await addMention(msgMentionBoth.id, f.general.id, msgMentionBoth.seq, "agent", f.agent.id, "niko");
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: otherAgent!.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgMentionBoth.id] }],
    } as MachineToServerMessage);
    const afterCustom = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    const customNotice = afterCustom.find((n) => n.agentId === otherAgent!.id);
    assert.ok(customNotice);
    assert.equal(customNotice.authKind, "api_key", "custom provider agent AuthError must carry authKind=api_key");

    // 5. DM message (even mentioning someone else) -> ALWAYS creates notice.
    const dmMsg = await insertMsg(dmChannel.id, "user", f.owner.id, "@other-agent look");
    await addMention(dmMsg.id, dmChannel.id, dmMsg.seq, "agent", otherAgent!.id, "other-agent");
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: dmChannel.id, parentMessageId: null, triggerMessageIds: [dmMsg.id] }],
    } as MachineToServerMessage);
    const dmNotices = await listActiveFailedTurnsForConversation({
      viewerChannelId: dmChannel.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(dmNotices.length, 1, "DM failed-turn notice must always show");

    // 6. Unjoined thread mentioning @otherAgent -> suppressed; thread where f.agent previously replied -> shown!
    const rootMsgUnjoined = await insertMsg(f.general.id, "user", f.owner.id, "thread 1");
    const unjoinedThread = await getOrCreateThreadForChannel(f.general.id, rootMsgUnjoined.id, f.owner.id, "user");
    const unjoinedReply = await insertMsg(unjoinedThread.id, "user", f.owner.id, "@other-agent reply");
    await addMention(unjoinedReply.id, unjoinedThread.id, unjoinedReply.seq, "agent", otherAgent!.id, "other-agent");
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: unjoinedThread.id, parentMessageId: null, triggerMessageIds: [unjoinedReply.id] }],
    } as MachineToServerMessage);
    const unjoinedList = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: rootMsgUnjoined.id,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(unjoinedList.length, 0, "unjoined thread mentioning another agent must be suppressed");

    const rootMsgJoined = await insertMsg(f.general.id, "user", f.owner.id, "thread 2");
    const joinedThread = await getOrCreateThreadForChannel(f.general.id, rootMsgJoined.id, f.owner.id, "user");
    await insertMsg(joinedThread.id, "agent", f.agent.id, "I participated here");
    const joinedReply = await insertMsg(joinedThread.id, "user", f.owner.id, "@other-agent followup");
    await addMention(joinedReply.id, joinedThread.id, joinedReply.seq, "agent", otherAgent!.id, "other-agent");
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: joinedThread.id, parentMessageId: null, triggerMessageIds: [joinedReply.id] }],
    } as MachineToServerMessage);
    const joinedList = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: rootMsgJoined.id,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(joinedList.length, 1, "thread this agent participated in must still show its failure notice");

    // 7. Nonexistent and cross-channel triggerMessageIds are validated against `messages`:
    // nonexistent UUID -> fails closed (dropped).
    const beforeValidationCount = await countAgentFailedTurnsForAgent(f.agent.id);
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [randomUUID()] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), beforeValidationCount, "nonexistent triggerMessageId must fail closed");

    // Cross-channel message ID (even one that mentions this agent in another channel) -> fails closed when alone.
    const crossChannelMsg = await insertMsg(f.secret.id, "user", f.owner.id, `@${f.agent.name} secret`);
    await addMention(crossChannelMsg.id, f.secret.id, crossChannelMsg.seq, "agent", f.agent.id, f.agent.name);
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: randomUUID(),
      failureClass: "AuthError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [crossChannelMsg.id] }],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), beforeValidationCount, "cross-channel triggerMessageId must fail closed");

    // Mixed valid + cross-channel triggerMessageIds -> keeps target and strips the cross-channel ID before persisting.
    const mixedTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: mixedTurnId,
      failureClass: "ProviderServerError",
      partialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [crossChannelMsg.id, msgMentionNobody.id] }],
    } as MachineToServerMessage);
    const [mixedRow] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, mixedTurnId));
    assert.ok(mixedRow, "target with at least one valid matching triggerMessageId should be stored");
    assert.deepEqual(mixedRow.targets[0]?.triggerMessageIds, [msgMentionNobody.id], "cross-channel ID must be stripped from persisted targets");

    // 8. Server-side `emitFailedTurnForHeldCredentialDelivery`: maps billing/user_model_access,
    // falls back to replicaStateStore on non-owning replicas, and skips system messages.
    const emitHeld = (orchestrator as unknown as {
      emitFailedTurnForHeldCredentialDelivery: (
        agentId: string,
        machineId: string,
        message: Record<string, unknown>,
      ) => Promise<void>;
      agentActivity: Map<string, Record<string, unknown>>;
      replicaStateStore: { isAvailable: () => boolean; getAgentActivity: (id: string) => Promise<unknown> };
      readAgentDeliveryHoldTimed: (agentId: string, machineId: string) => Promise<unknown>;
    });
    const origReadHold = emitHeld.readAgentDeliveryHoldTimed.bind(orchestrator);
    // The hold record names the sub-reason (the activity carrier's, kept with the record).
    let heldDetail: string | null = null;
    emitHeld.readAgentDeliveryHoldTimed = async () => ({ reason: "credential_invalid", detail: heldDetail, launchId: "launch-held-1" });
    try {
      // 8a. System message is ignored.
      const beforeHeld = await countAgentFailedTurnsForAgent(f.agent.id);
      await emitHeld.emitFailedTurnForHeldCredentialDelivery(f.agent.id, f.capableMachine.id, {
        channel_id: f.general.id,
        message_id: msgMentionNobody.id,
        sender_type: "system",
      });
      assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), beforeHeld, "system messages must not trigger held-delivery failed turns");

      // 8b. A billing hold record (owning replica, local activity for rawDetail) -> BillingError + rawDetail.
      heldDetail = "billing";
      emitHeld.agentActivity.set(f.agent.id, {
        activity: "online",
        detail: "Credit balance is too low",
        detailKind: "idle",
        updatedAt: Date.now(),
      });
      await emitHeld.emitFailedTurnForHeldCredentialDelivery(f.agent.id, f.capableMachine.id, {
        channel_id: f.general.id,
        message_id: msgMentionNobody.id,
        sender_type: "human",
      });
      const afterBilling = await listActiveFailedTurnsForConversation({
        viewerChannelId: f.general.id,
        parentMessageId: null,
        viewerServerId: f.server.id,
        viewerUserId: f.owner.id,
        viewerRole: "owner",
      });
      assert.equal(afterBilling[0]?.failureClass, "BillingError", "billing delivery hold must emit BillingError");

      // 8c. A user_model_access hold record on a non-owning replica (no local agentActivity) -> ModelConfigError.
      heldDetail = "user_model_access";
      emitHeld.agentActivity.delete(f.agent.id);
      const origStore = emitHeld.replicaStateStore;
      emitHeld.replicaStateStore = {
        ...origStore,
        isAvailable: () => true,
        getAgentActivity: async () => ({
          activity: "online",
          detail: "Selected model not available on this plan",
          detailKind: "idle",
          updatedAt: Date.now(),
        }),
      };
      try {
        await emitHeld.emitFailedTurnForHeldCredentialDelivery(f.agent.id, f.capableMachine.id, {
          channel_id: f.general.id,
          message_id: msgMentionNobody.id,
          sender_type: "human",
        });
      } finally {
        emitHeld.replicaStateStore = origStore;
      }
      const afterModelAccess = await listActiveFailedTurnsForConversation({
        viewerChannelId: f.general.id,
        parentMessageId: null,
        viewerServerId: f.server.id,
        viewerUserId: f.owner.id,
        viewerRole: "owner",
      });
      assert.equal(afterModelAccess[0]?.failureClass, "ModelConfigError", "non-owning replica must classify user_model_access from the hold record");
    } finally {
      emitHeld.readAgentDeliveryHoldTimed = origReadHold;
    }

    // 9. Round-2 QA (Minor 4a): recording a newer failed turn for the same (agent, conversation)
    // supersedes the older row's overlapping target (and clears it via fanout), without dropping
    // unrelated conversations on a multi-target older row.
    const msgSecond = await insertMsg(f.general.id, "user", f.member.id, "second held message");
    const msgSecret = await insertMsg(f.secret.id, "user", f.owner.id, "other channel message");
    await clearAllFailedTurnsForAgent(f.agent.id, "stopped");
    const fakeDedupe = makeFakeIo([
      { id: "sock-owner", rooms: [`channel:${f.general.id}`, `channel:${f.secret.id}`], data: { userId: f.owner.id, serverId: f.server.id, serverRole: "owner" } },
    ]);
    setAgentFailedTurnIO(fakeDedupe.io);

    const oldMultiTurnId = randomUUID();
    const newSingleTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: oldMultiTurnId,
      failureClass: "AuthError",
      resetsAt: null,
      partialOutput: false,
      rawDetail: "HTTP 401 first failure",
      targets: [
        { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgMentionNobody.id] },
        { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [msgSecret.id] },
      ],
    } as MachineToServerMessage);

    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: newSingleTurnId,
      failureClass: "AuthError",
      resetsAt: null,
      partialOutput: false,
      rawDetail: "HTTP 401 second failure",
      targets: [
        { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [msgSecond.id] },
      ],
    } as MachineToServerMessage);

    const generalAfter = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.deepEqual(
      generalAfter.filter((n) => n.agentId === f.agent.id).map((n) => n.turnId),
      [newSingleTurnId],
      "only the latest notice for this agent must remain active in #general",
    );
    assert.equal(
      generalAfter.some((n) => n.agentId === otherAgent!.id),
      true,
      "another agent's notice in #general must not be superseded",
    );

    const secretAfter = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.secret.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.deepEqual(secretAfter.map((n) => n.turnId), [oldMultiTurnId], "uncovered conversation target on older row must remain active");

    const clearedForOld = fakeDedupe.emitted.filter(
      (e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT && e.payload.turnId === oldMultiTurnId,
    );
    assert.equal(clearedForOld.length, 1, "superseded target must emit cleared event for the older turnId");
    assert.equal(clearedForOld[0]?.payload.channelId, f.general.id);
    assert.equal(clearedForOld[0]?.payload.reason, "new_turn");

    // Recording a third failure in #secret deletes the remaining target of oldMultiTurnId completely.
    const thirdTurnId = randomUUID();
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: thirdTurnId,
      failureClass: "AuthError",
      resetsAt: null,
      partialOutput: false,
      rawDetail: "HTTP 401 third failure",
      targets: [
        { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [msgSecret.id] },
      ],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 2, "fully superseded row must be deleted");

    // Duplicate replay of an existing turnId must be a no-op (no supersede, no extra cleared event).
    const clearedBeforeReplay = fakeDedupe.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT).length;
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn_failed",
      agentId: f.agent.id,
      turnId: thirdTurnId,
      failureClass: "AuthError",
      resetsAt: null,
      partialOutput: false,
      rawDetail: "HTTP 401 duplicate replay",
      targets: [
        { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [msgSecret.id] },
      ],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 2, "duplicate turnId replay must not change row count");
    assert.equal(
      fakeDedupe.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT).length,
      clearedBeforeReplay,
      "duplicate turnId replay must not emit cleared events",
    );
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#139 stale failed turns clear across conversations on agent recovery and on migration completion", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-recovery-migrate");
  const db = getDb();
  const fakeIo = makeFakeIo([
    { id: "sock-owner", rooms: [`channel:${f.general.id}`, `channel:${f.secret.id}`], data: { userId: f.owner.id, serverId: f.server.id, serverRole: "owner" } },
  ]);
  setAgentFailedTurnIO(fakeIo.io);

  const launchId = randomUUID();
  const orchestrator = new AgentOrchestrator();
  try {
    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      runtimes: ["claude"],
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
    });
    const internalOrch = orchestrator as unknown as {
      getCachedAgent: (agentId: string) => Promise<unknown>;
      setLaunchGuard: (agentId: string, launchId: string) => void;
      runtimeOutcomeAckEnabled: boolean;
    };
    internalOrch.runtimeOutcomeAckEnabled = true;
    await internalOrch.getCachedAgent(f.agent.id);
    internalOrch.setLaunchGuard(f.agent.id, launchId);

    const insertRow = async (
      failureClass: typeof agentFailedTurns.$inferInsert.failureClass,
      targets: typeof agentFailedTurns.$inferInsert.targets,
      resetsAt: Date | null = null,
    ) => {
      const turnId = randomUUID();
      await db.insert(agentFailedTurns).values({
        agentId: f.agent.id,
        turnId,
        serverId: f.server.id,
        failureClass,
        resetsAt,
        hasPartialOutput: false,
        targets,
        state: "failed",
      });
      return turnId;
    };

    const futureReset = new Date(Date.now() + 18 * 60 * 60_000);

    // 1. Blocker cleared on quota_exhausted strips stale future resetsAt while flipping to Retry.
    const quotaBlockerTurn = await insertRow(
      "quota_exhausted",
      [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      futureReset,
    );
    await markFailedTurnBlockerCleared(f.agent.id, ["quota_exhausted"], f.server.id);
    const afterBlockerClear = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(afterBlockerClear.length, 1);
    assert.equal(afterBlockerClear[0]!.turnId, quotaBlockerTurn);
    assert.equal(afterBlockerClear[0]!.canRetry, true);
    assert.equal(afterBlockerClear[0]!.resetsAt, null, "blocker-cleared quota_exhausted must not project stale future resetsAt");
    await clearAllFailedTurnsForAgent(f.agent.id, "stopped", f.server.id);

    // 2. Posting a message in #secret (which can originate from a Worker or background `raft proc` script)
    //    clears ONLY #secret (`agent_replied`) and MUST NOT clear blockers in #general.
    const quotaInGeneral = await insertRow(
      "quota_exhausted",
      [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      futureReset,
    );
    const authSpanningBoth = await insertRow("AuthError", [
      { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
      { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
    ]);
    const inputTooLargeInGeneral = await insertRow("InputTooLargeError", [
      { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
    ]);
    const timeoutInGeneral = await insertRow("TimeoutError", [
      { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
    ]);
    const inputTooLargeInSecret = await insertRow("InputTooLargeError", [
      { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
    ]);

    fakeIo.emitted.length = 0;
    await orchestrator.endAgentTypingForPostedMessage({
      agentId: f.agent.id,
      serverId: f.server.id,
      channelId: f.secret.id,
      channelType: "channel",
    });

    const remainingAfterReply = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.agentId, f.agent.id));
    assert.deepEqual(
      remainingAfterReply.map((r) => r.turnId).sort(),
      [quotaInGeneral, authSpanningBoth, inputTooLargeInGeneral, timeoutInGeneral].sort(),
      "a message post in #secret (e.g. Worker / background proc) must NOT clear blockers in #general",
    );
    const authAfterReply = remainingAfterReply.find((r) => r.turnId === authSpanningBoth);
    assert.deepEqual(
      authAfterReply?.targets.map((t) => t.channelId),
      [f.general.id],
      "multi-target AuthError keeps its #general target after #secret post",
    );
    const secretAfterReply = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.secret.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
    });
    assert.equal(secretAfterReply.length, 0, "reply in #secret must clear all notices in #secret");

    const clearedAfterReply = fakeIo.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT);
    assert.equal(
      clearedAfterReply.some((e) => e.payload.channelId === f.general.id),
      false,
      "message post in #secret must not emit any cleared event for #general",
    );
    assert.ok(
      clearedAfterReply.some((e) => e.payload.turnId === authSpanningBoth && e.payload.channelId === f.secret.id && e.payload.reason === "agent_replied"),
      "replied target on multi-target row must emit agent_replied",
    );
    assert.ok(
      clearedAfterReply.some((e) => e.payload.turnId === inputTooLargeInSecret && e.payload.channelId === f.secret.id && e.payload.reason === "agent_replied"),
      "same-conversation InputTooLargeError must emit agent_replied",
    );

    // 3. agent:turn:ended (outcome=completed on current launch) clears all 4 account/model blockers
    //    (`quota_exhausted`, `AuthError`, `BillingError`, `ModelConfigError`); stale launchId and
    //    outcome=failed must not clear them; InputTooLargeError & TimeoutError survive.
    const billingTurn = await insertRow("BillingError", [
      { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
    ]);
    const modelConfigTurn = await insertRow("ModelConfigError", [
      { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
    ]);

    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn:ended",
      agentId: f.agent.id,
      launchId: randomUUID(), // stale launch
      outcome: "completed",
      shownUnreadTargets: [],
    } as MachineToServerMessage);
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn:ended",
      agentId: f.agent.id,
      launchId,
      outcome: "failed",
      shownUnreadTargets: [],
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 6, "stale launch and failed turn_ended must not clear notices");

    fakeIo.emitted.length = 0;
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:turn:ended",
      agentId: f.agent.id,
      launchId,
      outcome: "completed",
      shownUnreadTargets: [],
    } as MachineToServerMessage);
    const remainingAfterTurnEnded = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.agentId, f.agent.id));
    assert.deepEqual(
      remainingAfterTurnEnded.map((r) => r.turnId).sort(),
      [inputTooLargeInGeneral, timeoutInGeneral].sort(),
      "completed turn_ended must clear all 4 account/model blockers and keep InputTooLargeError & TimeoutError",
    );
    const clearedOnTurnEnded = fakeIo.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT);
    assert.ok(clearedOnTurnEnded.some((e) => e.payload.turnId === quotaInGeneral && e.payload.reason === "agent_recovered"));
    assert.ok(clearedOnTurnEnded.some((e) => e.payload.turnId === authSpanningBoth && e.payload.reason === "agent_recovered"));
    assert.ok(clearedOnTurnEnded.some((e) => e.payload.turnId === billingTurn && e.payload.reason === "agent_recovered"));
    assert.ok(clearedOnTurnEnded.some((e) => e.payload.turnId === modelConfigTurn && e.payload.reason === "agent_recovered"));

    // 4. agent:runtime:outcome (turn_completed on current launch) clears quota_exhausted while ignoring stale launch.
    const quotaAfterOutcome = await insertRow(
      "quota_exhausted",
      [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      futureReset,
    );
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:runtime:outcome",
      v: 1,
      agentId: f.agent.id,
      launchId: randomUUID(), // stale launch
      sessionId: null,
      daemonInstanceId: "daemon-1",
      clientSeq: 1,
      observedAtMs: Date.now(),
      outcome: { kind: "turn_completed" },
    } as MachineToServerMessage);
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 3, "stale-launch runtime_outcome must not clear notices");

    fakeIo.emitted.length = 0;
    await orchestrator.handleMachineMessage(f.capableMachine.id, {
      type: "agent:runtime:outcome",
      v: 1,
      agentId: f.agent.id,
      launchId,
      sessionId: null,
      daemonInstanceId: "daemon-1",
      clientSeq: 2,
      observedAtMs: Date.now(),
      outcome: { kind: "turn_completed" },
    } as MachineToServerMessage);
    const remainingAfterRuntimeOutcome = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.agentId, f.agent.id));
    assert.deepEqual(
      remainingAfterRuntimeOutcome.map((r) => r.turnId).sort(),
      [inputTooLargeInGeneral, timeoutInGeneral].sort(),
      "current-launch turn_completed runtime_outcome must clear quota_exhausted and keep InputTooLargeError & TimeoutError",
    );
    assert.ok(
      fakeIo.emitted.some((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT && e.payload.turnId === quotaAfterOutcome && e.payload.reason === "agent_recovered"),
    );

    // 5. Completed Computer migration clears old-machine account/model blockers (`migrated`),
    //    while preserving InputTooLargeError (session moved with the agent) and retryable TimeoutError.
    const quotaBeforeMigration = await insertRow(
      "quota_exhausted",
      [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
      futureReset,
    );
    assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 3);

    const now = new Date();
    const arriving = await beginArrivingTestAgentMigration({
      agentId: f.agent.id,
      targetMachineId: f.oldMachine.id,
      initiatedByUserId: f.owner.id,
      now,
    });
    await db.update(agentMigrations).set({
      transferSummary: {
        includedFileCount: 1,
        includedBytes: 10,
        excludedRegenerableCount: 0,
        excludedRegenerableByCategory: { thirdPartyDependencies: 0, caches: 0, buildArtifacts: 0, otherRegenerable: 0 },
        keyWorkspaceEntries: { memoryMdPresent: true, notesPresent: false },
      },
    }).where(eq(agentMigrations.id, arriving.id));
    const archived = await recordAgentMigrationSourceWorkspaceArchived({
      migrationId: arriving.id,
      migrationGeneration: agentMigrationGeneration(arriving),
      serverId: arriving.serverId,
      targetMachineId: f.oldMachine.id,
      now,
    });
    const arrival = await markAgentMigrationTargetImportArrived({
      migrationId: arriving.id,
      migrationGeneration: archived.migrationGeneration,
      serverId: arriving.serverId,
      targetMachineId: f.oldMachine.id,
      now,
    });
    assert.equal(arrival.migration.state, "starting");

    fakeIo.emitted.length = 0;
    await completeAgentMigrationAutoStart({
      migrationId: arriving.id,
      agentId: f.agent.id,
      targetMachineId: f.oldMachine.id,
      now,
    });
    const remainingAfterMigrate = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.agentId, f.agent.id));
    assert.deepEqual(
      remainingAfterMigrate.map((r) => r.turnId).sort(),
      [inputTooLargeInGeneral, timeoutInGeneral].sort(),
      "Computer migration must clear old-machine quota_exhausted while preserving carried-over InputTooLargeError & TimeoutError",
    );
    const clearedOnMigrate = fakeIo.emitted.filter((e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT);
    assert.equal(clearedOnMigrate.length, 1);
    assert.ok(clearedOnMigrate.some((e) => e.payload.turnId === quotaBeforeMigration && e.payload.reason === "migrated"));

    // 6. Direct helper clearFailedTurnsByClassesForAgent returns 0 when flag is off or class list is empty.
    assert.equal(await clearFailedTurnsByClassesForAgent(f.agent.id, [], "agent_recovered", f.server.id), 0);
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#139 every failed-turn clear path and blocker-cleared transition records a trace event with reason", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-clear-trace");
  const db = getDb();
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));

  const clearedEvents = () =>
    sink.getAllLogEvents().filter((e) => e.name === AGENT_TURN_FAILED_CLEARED_TRACE_EVENT);
  const blockerClearedEvents = () =>
    sink.getAllLogEvents().filter((e) => e.name === AGENT_TURN_FAILED_BLOCKER_CLEARED_TRACE_EVENT);

  const insertRow = async (overrides: Partial<typeof agentFailedTurns.$inferInsert> = {}): Promise<string> => {
    const turnId = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId,
      serverId: f.server.id,
      failureClass: "RateLimitError",
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
      ...overrides,
    });
    return turnId;
  };

  try {
    // 1. Conversation clear: partial target removal (`row_deleted: false`) followed by final target removal (`row_deleted: true`).
    const multiTargetTurn = await insertRow({
      failureClass: "TimeoutError",
      hasPartialOutput: true,
      targets: [
        { channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] },
        { channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] },
      ],
    });
    await clearFailedTurnsForConversation({
      agentId: f.agent.id,
      serverId: f.server.id,
      channelId: f.general.id,
      parentMessageId: null,
      reason: "agent_replied",
    });
    await clearFailedTurnsForConversation({
      agentId: f.agent.id,
      serverId: f.server.id,
      channelId: f.secret.id,
      parentMessageId: null,
      reason: "removed_from_channel",
    });

    const convTraces = clearedEvents().filter((e) => e.attrs?.turn_id === multiTargetTurn);
    assert.equal(convTraces.length, 2);
    assert.equal(convTraces[0]?.attrs?.reason, "agent_replied");
    assert.equal(convTraces[0]?.attrs?.clear_scope, "conversation");
    assert.equal(convTraces[0]?.attrs?.failure_class, "TimeoutError");
    assert.equal(convTraces[0]?.attrs?.partial_output, true);
    assert.equal(convTraces[0]?.attrs?.removed_targets_count, 1);
    assert.equal(convTraces[0]?.attrs?.remaining_targets_count, 1);
    assert.equal(convTraces[0]?.attrs?.row_deleted, false);
    assert.equal(convTraces[0]?.attrs?.agent_id, f.agent.id);
    assert.equal(convTraces[0]?.attrs?.server_id, f.server.id);
    assert.equal(typeof convTraces[0]?.attrs?.age_ms, "number");

    assert.equal(convTraces[1]?.attrs?.reason, "removed_from_channel");
    assert.equal(convTraces[1]?.attrs?.removed_targets_count, 1);
    assert.equal(convTraces[1]?.attrs?.remaining_targets_count, 0);
    assert.equal(convTraces[1]?.attrs?.row_deleted, true);

    // 2. Superseded by a newer failure on the same conversation (`reason: "new_turn"`, `clear_scope: "superseded"`).
    const olderTurn = await insertRow({ failureClass: "ProviderServerError" });
    const newerTurn = randomUUID();
    const recorded = await recordAgentFailedTurn(
      {
        id: f.agent.id,
        serverId: f.server.id,
        runtime: "claude",
        runtimeConfig: null,
        creatorType: "user",
        creatorId: f.owner.id,
        assistantOwnerUserId: null,
      },
      {
        agentId: f.agent.id,
        turnId: newerTurn,
        failureClass: "RateLimitError",
        resetsAt: null,
        partialOutput: false,
        rawDetail: null,
        targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      },
    );
    assert.ok(recorded);
    const supersededTrace = clearedEvents().find((e) => e.attrs?.turn_id === olderTurn);
    assert.ok(supersededTrace);
    assert.equal(supersededTrace.attrs?.reason, "new_turn");
    assert.equal(supersededTrace.attrs?.clear_scope, "superseded");
    assert.equal(supersededTrace.attrs?.failure_class, "ProviderServerError");
    assert.equal(supersededTrace.attrs?.row_deleted, true);

    // 3. Clear by agent-wide classes (`agent_recovered`) and clear all (`stopped`).
    const quotaTurn = await insertRow({ failureClass: "quota_exhausted" });
    await clearFailedTurnsByClassesForAgent(f.agent.id, ["quota_exhausted"], "agent_recovered", f.server.id);
    const recoveredTrace = clearedEvents().find((e) => e.attrs?.turn_id === quotaTurn);
    assert.ok(recoveredTrace);
    assert.equal(recoveredTrace.attrs?.reason, "agent_recovered");
    assert.equal(recoveredTrace.attrs?.clear_scope, "agent_classes");
    assert.equal(recoveredTrace.attrs?.failure_class, "quota_exhausted");
    assert.equal(recoveredTrace.attrs?.row_deleted, true);

    await clearAllFailedTurnsForAgent(f.agent.id, "stopped", f.server.id);
    const stoppedTrace = clearedEvents().find((e) => e.attrs?.turn_id === newerTurn);
    assert.ok(stoppedTrace);
    assert.equal(stoppedTrace.attrs?.reason, "stopped");
    assert.equal(stoppedTrace.attrs?.clear_scope, "agent");
    assert.equal(stoppedTrace.attrs?.row_deleted, true);

    // 4. Session reset clears non-InputTooLargeError (`reset_session`) and flips InputTooLargeError (`blocker_cleared`).
    const resetClearedTurn = await insertRow({ failureClass: "RuntimeError" });
    const inputTooLargeTurn = await insertRow({ failureClass: "InputTooLargeError" });
    await handleAgentSessionResetFailedTurns(f.agent.id, f.server.id);

    const resetTrace = clearedEvents().find((e) => e.attrs?.turn_id === resetClearedTurn);
    assert.ok(resetTrace);
    assert.equal(resetTrace.attrs?.reason, "reset_session");
    assert.equal(resetTrace.attrs?.clear_scope, "reset_session");
    assert.equal(resetTrace.attrs?.row_deleted, true);

    const blockerTrace = blockerClearedEvents().find((e) => e.attrs?.turn_id === inputTooLargeTurn);
    assert.ok(blockerTrace);
    assert.equal(blockerTrace.attrs?.failure_class, "InputTooLargeError");
    assert.equal(blockerTrace.attrs?.agent_id, f.agent.id);
    assert.equal(blockerTrace.attrs?.server_id, f.server.id);

    // 5. Retry rollback on offline Computer records NO cleared trace; successful dispatch records one (`retrying`, `row_deleted: false`),
    //    and subsequent `agent:retry_turn_started` ack does NOT double-emit a second cleared trace.
    const offlineRetry = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: inputTooLargeTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "computer_offline",
    });
    assert.equal(offlineRetry.kind, "computer_offline");
    assert.equal(clearedEvents().filter((e) => e.attrs?.turn_id === inputTooLargeTurn).length, 0);

    const okRetry = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: inputTooLargeTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
    });
    assert.equal(okRetry.kind, "retrying");
    const acked = await ackAgentFailedTurnRetryStarted({
      agentId: f.agent.id,
      turnId: inputTooLargeTurn,
      serverId: f.server.id,
    });
    assert.equal(acked, true);

    const retryTraces = clearedEvents().filter((e) => e.attrs?.turn_id === inputTooLargeTurn);
    assert.equal(retryTraces.length, 1);
    assert.equal(retryTraces[0]?.attrs?.reason, "retrying");
    assert.equal(retryTraces[0]?.attrs?.clear_scope, "retry");
    assert.equal(retryTraces[0]?.attrs?.previous_state, "failed");
    assert.equal(retryTraces[0]?.attrs?.blocker_cleared, true);
    assert.equal(retryTraces[0]?.attrs?.row_deleted, false);

    // 6. TTL sweeper records `reason: "expired"`, `clear_scope: "ttl_sweep"`.
    const expiredTurn = await insertRow({
      failureClass: "AuthError",
      createdAt: new Date(Date.now() - FAILED_TURN_NOTICE_TTL_MS - 60_000),
    });
    const swept = await sweepExpiredAgentFailedTurns();
    assert.equal(swept, 1);
    const expiredTrace = clearedEvents().find((e) => e.attrs?.turn_id === expiredTurn);
    assert.ok(expiredTrace);
    assert.equal(expiredTrace.attrs?.reason, "expired");
    assert.equal(expiredTrace.attrs?.clear_scope, "ttl_sweep");
    assert.equal(expiredTrace.attrs?.failure_class, "AuthError");
    assert.equal(expiredTrace.attrs?.row_deleted, true);

    // 7. No-op clears emit no additional trace events.
    const countBeforeNoop = clearedEvents().length;
    assert.equal(await clearAllFailedTurnsForAgent(f.agent.id, "stopped", f.server.id), 0);
    assert.equal(await clearFailedTurnsByClassesForAgent(f.agent.id, ["AuthError"], "agent_recovered", f.server.id), 0);
    assert.equal(await sweepExpiredAgentFailedTurns(), 0);
    assert.equal(clearedEvents().length, countBeforeNoop);
  } finally {
    setDefaultTraceTracer(null);
  }
});

test("#proj-runtime:#139 quota_exhausted auto-clears once resetsAt passes (read filter, retry, detail, sweeper fanout + trace)", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("ftn-quota-auto-clear");
  const db = getDb();
  const fake = makeFakeIo([
    { id: "sock-manager", rooms: [`channel:${f.general.id}`], data: { userId: f.owner.id, serverId: f.server.id, serverRole: "owner" } },
    { id: "sock-outsider", rooms: [`channel:${f.general.id}`], data: { userId: f.guest.id, serverId: f.server.id, serverRole: "guest" } },
  ]);
  setAgentFailedTurnIO(fake.io);
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));

  const nowMs = Date.now();
  const elapsedQuotaTurn = randomUUID();
  const futureQuotaTurn = randomUUID();
  const noResetQuotaTurn = randomUUID();
  const blockerClearedQuotaTurn = randomUUID();

  try {
    await db.insert(agentFailedTurns).values([
      {
        agentId: f.agent.id,
        turnId: elapsedQuotaTurn,
        serverId: f.server.id,
        failureClass: "quota_exhausted",
        resetsAt: new Date(nowMs - 1_000),
        hasPartialOutput: false,
        rawDetail: "quota hit",
        targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
      },
      {
        agentId: f.agent.id,
        turnId: futureQuotaTurn,
        serverId: f.server.id,
        failureClass: "quota_exhausted",
        resetsAt: new Date(nowMs + 3_600_000),
        hasPartialOutput: false,
        targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
      },
      {
        agentId: f.agent.id,
        turnId: noResetQuotaTurn,
        serverId: f.server.id,
        failureClass: "quota_exhausted",
        resetsAt: null,
        hasPartialOutput: false,
        targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
      },
      {
        agentId: f.agent.id,
        turnId: blockerClearedQuotaTurn,
        serverId: f.server.id,
        failureClass: "quota_exhausted",
        resetsAt: new Date(nowMs - 1_000),
        blockerClearedAt: new Date(nowMs - 10_000),
        hasPartialOutput: false,
        targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
      },
    ]);

    // 1. Read list and detail immediately hide the elapsed quota_exhausted row even before sweep runs.
    const listedGeneral = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
      nowMs,
    });
    assert.deepEqual(listedGeneral, []);
    assert.equal(await getManagerFailedTurnDetail(f.agent.id, elapsedQuotaTurn), null);

    // 2. Retry treats an elapsed quota_exhausted row as already_cleared; blocker-clear does not revive it.
    const retryRes = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: elapsedQuotaTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
      nowMs,
    });
    assert.equal(retryRes.kind, "already_cleared");
    assert.equal(await markFailedTurnBlockerCleared(f.agent.id, ["quota_exhausted"], f.server.id), 3);

    // 3. Sweeper deletes ONLY the elapsed quota_exhausted row (leaving future, null-reset, and blocker-cleared rows intact),
    //    broadcasts `agent:turn_failed_cleared` (`reason: "expired"`) to all viewers including outsiders,
    //    and records `clear_scope: "quota_reset_elapsed"`.
    fake.emitted.length = 0;
    const swept = await sweepExpiredAgentFailedTurns(nowMs);
    assert.equal(swept, 1);

    const remaining = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.agentId, f.agent.id));
    assert.deepEqual(
      remaining.map((r) => r.turnId).sort(),
      [futureQuotaTurn, noResetQuotaTurn, blockerClearedQuotaTurn].sort(),
    );

    const clearedSockets = fake.emitted.filter(
      (e) => e.event === AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT && e.payload.turnId === elapsedQuotaTurn,
    );
    assert.equal(clearedSockets.length, 1);
    assert.equal(clearedSockets[0]?.payload.channelId, f.general.id);
    assert.equal(clearedSockets[0]?.payload.reason, "expired");

    const trace = sink
      .getAllLogEvents()
      .find((e) => e.name === AGENT_TURN_FAILED_CLEARED_TRACE_EVENT && e.attrs?.turn_id === elapsedQuotaTurn);
    assert.ok(trace);
    assert.equal(trace.attrs?.reason, "expired");
    assert.equal(trace.attrs?.clear_scope, "quota_reset_elapsed");
    assert.equal(trace.attrs?.failure_class, "quota_exhausted");
    assert.equal(trace.attrs?.row_deleted, true);
  } finally {
    setDefaultTraceTracer(null);
  }
});

test("#proj-runtime:#151 quota auto-resume: per-server flag isolation, weekly (>24h) exclusion, 15s skew buffer, offline wait + reconnect trigger, and 5s stagger", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("quota-auto-resume-main");
  const db = getDb();
  const { forgetCachedFlags } = await import("./featureFlagReadCache");

  // Enable quota_reset_auto_resume_v0 ONLY for f.server (NOT f.otherServer) to verify per-server evaluation.
  await db.insert(featureFlags).values({
    key: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    enabled: true,
    defaultEnabled: false,
    salt: "test-quota-auto-resume",
  }).onConflictDoUpdate({
    target: featureFlags.key,
    set: { enabled: true, defaultEnabled: false, killSwitch: false },
  });
  await db.delete(featureFlagRules).where(eq(featureFlagRules.flagKey, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY));
  await db.insert(featureFlagRules).values({
    flagKey: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 1,
    decision: "allow",
    values: [f.server.id],
  });
  forgetCachedFlags([FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY]);

  const budgetStore = __createInMemoryQuotaAutoResumeBudgetStoreForTests();
  __setQuotaAutoResumeBudgetStoreForTests(budgetStore);

  // Create second active agent on same machine/runtime (for stagger) and an agent on f.otherServer (flag OFF).
  const [secondAgent] = await db.insert(agents).values({
    serverId: f.server.id,
    name: "Bram",
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: f.capableMachine.id,
    creatorType: "user",
    creatorId: f.owner.id,
  }).returning();
  await addAgent(f.general.id, secondAgent!.id);

  const otherChan = await createChannel(f.otherServer.id, "other-general");
  const [otherMachine] = await db.insert(machines).values({
    serverId: f.otherServer.id,
    userId: f.outsider.id,
    name: "other-mac",
    apiKeyHash: "hash-quota-other-mac",
  }).returning();
  const [otherAgent] = await db.insert(agents).values({
    serverId: f.otherServer.id,
    name: "OtherBot",
    status: "active",
    runtime: "claude",
    model: "sonnet",
    executionMode: "byoc",
    machineId: otherMachine!.id,
    creatorType: "user",
    creatorId: f.outsider.id,
  }).returning();
  await addAgent(otherChan.id, otherAgent!.id);

  const baseMs = Date.now();
  const createdAt = new Date(baseMs - 5 * 60 * 60_000);
  const resetAt = new Date(baseMs - 5_000); // 5s past reset (still inside 15s skew buffer!)

  const eligibleTurn1 = randomUUID();
  const eligibleTurn2 = randomUUID();
  const weeklyTurn = randomUUID();
  const otherServerTurn = randomUUID();

  await db.insert(agentFailedTurns).values([
    {
      agentId: f.agent.id,
      turnId: eligibleTurn1,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: resetAt,
      createdAt,
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    },
    {
      agentId: secondAgent!.id,
      turnId: eligibleTurn2,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: resetAt,
      createdAt,
      hasPartialOutput: true,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    },
    // Weekly limit (resetsAt = createdAt + 3 days > 24h TTL): NOT auto-resume eligible!
    {
      agentId: f.agent.id,
      turnId: weeklyTurn,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(createdAt.getTime() + 3 * 24 * 60 * 60_000),
      createdAt,
      hasPartialOutput: false,
      targets: [{ channelId: f.secret.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    },
    // Other server has flag OFF: elapsed quota_exhausted MUST be hidden on read & deleted by sweeper!
    {
      agentId: otherAgent!.id,
      turnId: otherServerTurn,
      serverId: f.otherServer.id,
      failureClass: "quota_exhausted",
      resetsAt: resetAt,
      createdAt,
      hasPartialOutput: false,
      targets: [{ channelId: otherChan.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    },
  ]);

  // 1. Read path: f.server keeps eligible elapsed rows visible (skew buffer), while f.otherServer hides its elapsed row!
  const visibleHome = await listActiveFailedTurnsForConversation({
    viewerChannelId: f.general.id,
    parentMessageId: null,
    viewerServerId: f.server.id,
    viewerUserId: f.owner.id,
    viewerRole: "owner",
    nowMs: baseMs,
  });
  assert.deepEqual(visibleHome.map((r) => r.turnId).sort(), [eligibleTurn1, eligibleTurn2].sort());

  const visibleOther = await listActiveFailedTurnsForConversation({
    viewerChannelId: otherChan.id,
    parentMessageId: null,
    viewerServerId: f.otherServer.id,
    viewerUserId: f.outsider.id,
    viewerRole: "owner",
    nowMs: baseMs,
  });
  assert.deepEqual(visibleOther, [], "server with quota_reset_auto_resume_v0 OFF hides elapsed quota row");

  // 2. Sweeper inside 15s skew buffer: deletes ONLY f.otherServer's row, dispatches 0 auto-resumes on f.server!
  const dispatched: Array<{ agentId: string; turnId: string; reason?: string }> = [];
  let computerState: "ready" | "computer_offline" = "computer_offline";
  const scheduledDelays: Array<{ delayMs: number; fn: () => void }> = [];
  const deps = {
    checkComputer: async () => computerState,
    dispatchRetry: async (input: { agentId: string; turnId: string; reason?: string }) => {
      dispatched.push({ agentId: input.agentId, turnId: input.turnId, reason: input.reason });
      return "dispatched" as const;
    },
    budgetStore,
    scheduleDelay: (delayMs: number, fn: () => void) => {
      scheduledDelays.push({ delayMs, fn });
    },
  };

  const deletedDuringSkew = await sweepExpiredAgentFailedTurns(baseMs, deps);
  assert.equal(deletedDuringSkew, 1, "only otherServer elapsed row is deleted");
  assert.equal(dispatched.length, 0, "inside 15s skew buffer: must not dispatch yet");

  // 3. Past 15s skew buffer while Computer is OFFLINE: rows stay intact (NOT deleted, NOT dispatched).
  const afterSkewMs = resetAt.getTime() + QUOTA_AUTO_RESUME_SKEW_BUFFER_MS + 1_000;
  const deletedWhileOffline = await sweepExpiredAgentFailedTurns(afterSkewMs, deps);
  assert.equal(deletedWhileOffline, 0);
  assert.equal(dispatched.length, 0, "offline Computer must not dispatch");
  assert.equal(await countAgentFailedTurnsForAgent(f.agent.id), 2, "eligible + weekly rows both preserved while offline");

  // 4. Computer reconnects (`triggerQuotaAutoResumeForMachine`): first agent dispatches immediately with reason='quota_reset',
  //    second agent on the same (machineId, runtime) is staggered by 5s! Weekly row is NOT dispatched!
  computerState = "ready";
  const immediateCount = await triggerQuotaAutoResumeForMachine(f.capableMachine.id, deps, afterSkewMs + 1_000);
  assert.equal(immediateCount, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.reason, "quota_reset");
  assert.equal(scheduledDelays.length, 1);
  assert.equal(scheduledDelays[0]?.delayMs, QUOTA_AUTO_RESUME_STAGGER_MS);

  // Fire staggered callback -> second agent dispatches too!
  scheduledDelays[0]!.fn();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dispatched.length, 2);
  assert.deepEqual(
    dispatched.map((d) => d.turnId).sort(),
    [eligibleTurn1, eligibleTurn2].sort(),
  );
  assert.ok(dispatched.every((d) => d.reason === "quota_reset"));
  assert.equal(dispatched.some((d) => d.turnId === weeklyTurn), false, "weekly (>24h) limit must never auto-resume");
});

test("#proj-runtime:#151 quota auto-resume: dispatch failure rolls back retrying->failed, stale retrying (>3m) recovers, unattended 3-round streak caps to manual Retry + resets on human message, and Redis unavailable fails closed", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("quota-auto-resume-safety");
  const db = getDb();
  const { forgetCachedFlags } = await import("./featureFlagReadCache");

  await db.insert(featureFlags).values({
    key: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    enabled: true,
    defaultEnabled: true,
    salt: "test-quota-auto-resume-safety",
  }).onConflictDoUpdate({
    target: featureFlags.key,
    set: { enabled: true, defaultEnabled: true, killSwitch: false },
  });
  await db.delete(featureFlagRules).where(eq(featureFlagRules.flagKey, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY));
  forgetCachedFlags([FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY]);

  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    const nowMs = Date.now();
    const turnA = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: turnA,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(nowMs - 30_000),
      createdAt: new Date(nowMs - 2 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });

    // 1. Default Redis store when Redis is unavailable (test env): MUST fail closed, dispatch nothing, leave row untouched!
    //    Meanwhile, managers & eligible users STILL get `canRetry: true` and can trigger manual Retry while waiting!
    const dispatched: string[] = [];
    await sweepExpiredAgentFailedTurns(nowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(input.turnId);
        return "dispatched";
      },
    });
    assert.equal(dispatched.length, 0, "fail closed when Redis is unavailable");
    const [afterNoRedis] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnA));
    assert.equal(afterNoRedis?.state, "failed");
    assert.equal(afterNoRedis?.blockerClearedAt, null);
    const listedWhileWaiting = await listActiveFailedTurnsForConversation({
      viewerChannelId: f.general.id,
      parentMessageId: null,
      viewerServerId: f.server.id,
      viewerUserId: f.owner.id,
      viewerRole: "owner",
      nowMs,
    });
    assert.equal(listedWhileWaiting.length, 1);
    assert.equal(listedWhileWaiting[0]?.canRetry, true, "elapsed auto-resume notice allows manual Retry while waiting");

    // 2. Dispatch failure after checkComputer=ready reverts retrying -> failed AND counts against per-turn attempt cap
    //    (does NOT roll back attempts); after 60s cooldown, attempt 2 succeeds and moves row to retrying.
    const budgetStore = __createInMemoryQuotaAutoResumeBudgetStoreForTests();
    __setQuotaAutoResumeBudgetStoreForTests(budgetStore);
    await sweepExpiredAgentFailedTurns(nowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async () => {
        throw new Error("ws disconnected mid-send");
      },
      budgetStore,
    });
    const [afterRollback] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnA));
    assert.equal(afterRollback?.state, "failed", "dispatch throw must revert retrying -> failed");
    assert.equal(afterRollback?.retryDispatchedAt, null);

    // 3. Successful attempt 1 on a fresh turn moves row to `retrying`; if daemon never acks, stale recovery (>3m) re-dispatches attempt 2!
    const turnB = randomUUID();
    await db.delete(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnA));
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: turnB,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(nowMs - 30_000),
      createdAt: new Date(nowMs - 2 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });
    // Use a fresh budget store for the stale-recovery + streak-cap sequence so turnA's failed dispatch doesn't mix with turnB.
    const streakStore = __createInMemoryQuotaAutoResumeBudgetStoreForTests();
    __setQuotaAutoResumeBudgetStoreForTests(streakStore);
    await sweepExpiredAgentFailedTurns(nowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(`${input.turnId}:1`);
        return "dispatched";
      },
      budgetStore: streakStore,
    });
    const [afterAttempt1] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnB));
    assert.equal(afterAttempt1?.state, "retrying");
    assert.equal(dispatched.length, 1);

    // 1 minute later (still fresh retrying < 3m): sweeper skips it.
    await sweepExpiredAgentFailedTurns(nowMs + 60_000, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(`${input.turnId}:fresh`);
        return "dispatched";
      },
      budgetStore: streakStore,
    });
    assert.equal(dispatched.length, 1, "fresh retrying row must not be re-dispatched before 3m stale cutoff");

    // 3m + 10s later (past FAILED_TURN_RETRYING_STALE_MS): sweeper recovers the wedged retrying row and dispatches attempt 2!
    const staleNowMs = nowMs + FAILED_TURN_RETRYING_STALE_MS + 10_000;
    await sweepExpiredAgentFailedTurns(staleNowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(`${input.turnId}:2`);
        return "dispatched";
      },
      budgetStore: streakStore,
    });
    assert.equal(dispatched.length, 2, "stale retrying row past 3m must be recovered by auto-resume");
    const recoveryTrace = sink
      .getAllLogEvents()
      .find((e) => e.name === AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT && e.attrs?.stale_retrying_recovered === true);
    assert.ok(recoveryTrace, "stale retrying recovery trace recorded");

    // Clean up turnB so we can test cross-window unattended 3-round streak cap cleanly (turnB already used streak = 1!).
    await db.delete(agentFailedTurns).where(eq(agentFailedTurns.turnId, turnB));

    // Rounds 2 & 3 (each 5h apart, no human message in between): auto-resume succeeds.
    for (let round = 2; round <= 3; round++) {
      const roundNowMs = staleNowMs + round * 5 * 60 * 60_000;
      const roundTurn = randomUUID();
      await db.insert(agentFailedTurns).values({
        agentId: f.agent.id,
        turnId: roundTurn,
        serverId: f.server.id,
        failureClass: "quota_exhausted",
        resetsAt: new Date(roundNowMs - 30_000),
        createdAt: new Date(roundNowMs - 4 * 60 * 60_000),
        hasPartialOutput: false,
        targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
        state: "failed",
      });
      await sweepExpiredAgentFailedTurns(roundNowMs, {
        checkComputer: async () => "ready",
        dispatchRetry: async (input) => {
          dispatched.push(`round-${round}:${input.turnId}`);
          return "dispatched";
        },
        budgetStore: streakStore,
      });
      await db.delete(agentFailedTurns).where(eq(agentFailedTurns.turnId, roundTurn));
    }
    assert.equal(dispatched.length, 4, "rounds 1..3 auto-resumed (incl. round 1 stale recovery)");

    // Round 4 (still unattended): MUST stop at unattended_streak_cap and transition row to manual Retry (`blockerClearedAt != null`)!
    const round4NowMs = staleNowMs + 4 * 5 * 60 * 60_000;
    const round4Turn = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: round4Turn,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(round4NowMs - 30_000),
      createdAt: new Date(round4NowMs - 4 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });
    await sweepExpiredAgentFailedTurns(round4NowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(`round-4:${input.turnId}`);
        return "dispatched";
      },
      budgetStore: streakStore,
    });
    assert.equal(dispatched.length, 4, "4th unattended round must NOT auto-resume");
    const [cappedRow] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, round4Turn));
    assert.equal(cappedRow?.state, "failed");
    assert.ok(cappedRow?.blockerClearedAt, "capped row flips to manual Retry via blockerClearedAt");

    // Human delivers a message -> resets unattended streak -> round 5 auto-resumes again!
    await clearFailedTurnsForDeliveredAgentMessage(
      f.agent.id,
      { channel_id: f.general.id, sender_type: "user" },
      f.server.id,
    );
    const round5NowMs = round4NowMs + 5 * 60 * 60_000;
    const round5Turn = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: round5Turn,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(round5NowMs - 30_000),
      createdAt: new Date(round5NowMs - 4 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });
    await sweepExpiredAgentFailedTurns(round5NowMs, {
      checkComputer: async () => "ready",
      dispatchRetry: async (input) => {
        dispatched.push(`round-5:${input.turnId}`);
        return "dispatched";
      },
      budgetStore: streakStore,
    });
    assert.equal(dispatched.length, 5, "human message resets unattended streak so next reset auto-resumes again");
  } finally {
    setDefaultTraceTracer(null);
  }
});

test("#proj-runtime:#151 AgentOrchestrator.dispatchFailedTurnRetry wakes dormant active agents on quota_reset and never wakes stopped agents", async ({ db: _db }) => {
  const f = await seedFixture("quota-auto-resume-orch");
  const orchestrator = new AgentOrchestrator();
  try {
    const sentFrames: unknown[] = [];
    const startCalls: Array<{ agentId: string; options: unknown }> = [];

    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      replicaGeneration: "gen-1",
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
      ws: {
        readyState: 1,
        send: (raw: string) => {
          sentFrames.push(JSON.parse(raw));
        },
      },
    });

    // Override startAgent to observe wake calls without spawning a daemon.
    (orchestrator as unknown as {
      startAgent: (agentId: string, options?: unknown) => Promise<{ outcome: "dispatched" }>;
    }).startAgent = async (agentId, options) => {
      startCalls.push({ agentId, options });
      return { outcome: "dispatched" };
    };

    // Seed agent as active + not_running (post-Computer-restart / cold-idle dormant state).
    (orchestrator as unknown as {
      agentStateCache: Map<string, Record<string, unknown>>;
    }).agentStateCache.set(f.agent.id, {
      id: f.agent.id,
      serverId: f.server.id,
      machineId: f.capableMachine.id,
      status: "active",
      runtimeState: "not_running",
      name: f.agent.name,
    });

    const turnId = randomUUID();
    const outcome = await orchestrator.dispatchFailedTurnRetry({
      agentId: f.agent.id,
      machineId: f.capableMachine.id,
      turnId,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      partialOutput: false,
      reason: "quota_reset",
    });
    assert.equal(outcome, "dispatched");
    assert.equal(startCalls.length, 1, "dormant active agent must be started before sending agent:retry_turn");
    assert.deepEqual(startCalls[0], { agentId: f.agent.id, options: { startCause: "app_inbox_wake" } });
    const retryFrame = sentFrames.find((frame) => (frame as { type?: string }).type === "agent:retry_turn") as {
      turnId?: string;
      reason?: string;
    } | undefined;
    assert.equal(retryFrame?.turnId, turnId);
    assert.equal(retryFrame?.reason, "quota_reset");

    // Manually stopped agent must NEVER be woken by quota_reset.
    startCalls.length = 0;
    sentFrames.length = 0;
    (orchestrator as unknown as {
      agentStateCache: Map<string, Record<string, unknown>>;
    }).agentStateCache.set(f.agent.id, {
      id: f.agent.id,
      serverId: f.server.id,
      machineId: f.capableMachine.id,
      status: "stopped",
      runtimeState: "not_running",
      name: f.agent.name,
    });
    const stoppedOutcome = await orchestrator.dispatchFailedTurnRetry({
      agentId: f.agent.id,
      machineId: f.capableMachine.id,
      turnId,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      partialOutput: false,
      reason: "quota_reset",
    });
    assert.equal(stoppedOutcome, "computer_offline");
    assert.equal(startCalls.length, 0, "stopped agent must never be started by quota_reset");
    assert.equal(sentFrames.length, 0);
  } finally {
    orchestrator.shutdown();
  }
});

test("#proj-runtime:#151 Tenny review: startAgent skipped counts toward per-turn cap and flips to manual Retry after 2 failed attempts (stopping further startAgent calls); waiting_computer_offline logs once; manual Retry works while elapsed", async ({ db: _db }) => {
  await enableFailedTurnFlag();
  const f = await seedFixture("quota-auto-resume-skipped");
  const db = getDb();
  const { forgetCachedFlags } = await import("./featureFlagReadCache");

  await db.insert(featureFlags).values({
    key: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    enabled: true,
    defaultEnabled: true,
    salt: "test-quota-auto-resume-skipped",
  }).onConflictDoUpdate({
    target: featureFlags.key,
    set: { enabled: true, defaultEnabled: true, killSwitch: false },
  });
  await db.delete(featureFlagRules).where(eq(featureFlagRules.flagKey, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY));
  forgetCachedFlags([FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY]);

  const budgetStore = __createInMemoryQuotaAutoResumeBudgetStoreForTests();
  __setQuotaAutoResumeBudgetStoreForTests(budgetStore);

  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  const orchestrator = new AgentOrchestrator();
  try {
    let startAgentCalls = 0;
    seedRunningConnection(orchestrator, f.capableMachine.id, f.server.id, {
      replicaGeneration: "gen-1",
      capabilities: [DAEMON_CAPABILITY_FAILED_TURN_NOTICE],
      ws: { readyState: 1, send: () => {} },
    });
    (orchestrator as unknown as {
      startAgent: (agentId: string, options?: unknown) => Promise<{ outcome: "skipped"; reason: "wake_crash_loop_blocked" }>;
    }).startAgent = async () => {
      startAgentCalls += 1;
      return { outcome: "skipped", reason: "wake_crash_loop_blocked" };
    };
    (orchestrator as unknown as {
      agentStateCache: Map<string, Record<string, unknown>>;
    }).agentStateCache.set(f.agent.id, {
      id: f.agent.id,
      serverId: f.server.id,
      machineId: f.capableMachine.id,
      status: "active",
      runtimeState: "not_running",
      name: f.agent.name,
    });

    const nowMs = Date.now();
    const skippedTurn = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: skippedTurn,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(nowMs - 30_000),
      createdAt: new Date(nowMs - 2 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });

    // Offline sweeps emit `waiting_computer_offline` only ONCE per (agentId, turnId), never once/min.
    await sweepExpiredAgentFailedTurns(nowMs, {
      checkComputer: async () => "computer_offline",
      dispatchRetry: async () => "computer_offline",
      budgetStore,
    });
    await sweepExpiredAgentFailedTurns(nowMs + 60_000, {
      checkComputer: async () => "computer_offline",
      dispatchRetry: async () => "computer_offline",
      budgetStore,
    });
    const offlineTraces = sink
      .getAllLogEvents()
      .filter((e) => e.name === AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT && e.attrs?.outcome === "waiting_computer_offline");
    assert.equal(offlineTraces.length, 1, "waiting_computer_offline emitted once across repeated offline sweeps");

    const liveDeps = {
      checkComputer: (machineId: string | null) => orchestrator.checkFailedTurnRetryComputer(machineId),
      dispatchRetry: (input: Parameters<typeof orchestrator.dispatchFailedTurnRetry>[0]) => orchestrator.dispatchFailedTurnRetry(input),
      budgetStore,
    };

    // Attempt 1: Computer is ready, startAgent returns skipped -> reverts retrying -> failed, attempt 1 stays counted.
    await sweepExpiredAgentFailedTurns(nowMs + 120_000, liveDeps);
    assert.equal(startAgentCalls, 1);
    const [after1] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, skippedTurn));
    assert.equal(after1?.state, "failed");
    assert.equal(after1?.blockerClearedAt, null);

    // Inside 60s cooldown: skipped without calling startAgent again.
    await sweepExpiredAgentFailedTurns(nowMs + 140_000, liveDeps);
    assert.equal(startAgentCalls, 1);

    // Attempt 2 (past 60s cooldown): startAgent returns skipped again -> flips immediately to manual Retry!
    await sweepExpiredAgentFailedTurns(nowMs + 190_000, liveDeps);
    assert.equal(startAgentCalls, 2);
    const [after2] = await db.select().from(agentFailedTurns).where(eq(agentFailedTurns.turnId, skippedTurn));
    assert.equal(after2?.state, "failed");
    assert.ok(after2?.blockerClearedAt, "row flipped to manual Retry after 2 failed startAgent attempts");

    // Subsequent sweeps NEVER call startAgent again.
    await sweepExpiredAgentFailedTurns(nowMs + 300_000, liveDeps);
    await sweepExpiredAgentFailedTurns(nowMs + 600_000, liveDeps);
    assert.equal(startAgentCalls, 2, "no further startAgent calls after flipping to manual Retry");

    // Manual Retry on a fresh elapsed auto-resume row (while still waiting / blockerClearedAt=null) succeeds!
    const manualTurn = randomUUID();
    await db.insert(agentFailedTurns).values({
      agentId: f.agent.id,
      turnId: manualTurn,
      serverId: f.server.id,
      failureClass: "quota_exhausted",
      resetsAt: new Date(nowMs - 30_000),
      createdAt: new Date(nowMs - 2 * 60 * 60_000),
      hasPartialOutput: false,
      targets: [{ channelId: f.general.id, parentMessageId: null, triggerMessageIds: [] }],
      state: "failed",
    });
    const manualRes = await retryAgentFailedTurn({
      agentId: f.agent.id,
      turnId: manualTurn,
      channelId: f.general.id,
      parentMessageId: null,
      userId: f.owner.id,
      callerServerId: f.server.id,
      callerRole: "owner",
      checkComputer: async () => "ready",
      dispatchRetry: async () => "dispatched",
      nowMs,
    });
    assert.equal(manualRes.kind, "retrying", "manual Retry permitted while elapsed auto-resume notice is waiting");
  } finally {
    orchestrator.shutdown();
    setDefaultTraceTracer(null);
  }
});
