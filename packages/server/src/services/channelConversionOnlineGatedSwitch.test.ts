import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelAgents, channelConversionJobs, channelHumans, channels, featureFlagRules, featureFlags, messages, serverMembers, servers as serversTable, users } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import {
  cancelChannelConversionJob, conversionJobView, finishOnlineMoveSwitch, getChannelConversionJob, runOnlineMoveJob,
  setBeforeOnlineMoveSwitchCommitForTest, setOnlineDrainGateHooksForTest, setOnlineDrainVerifyChunkForTest, setOnlineGatedSwitchForTest,
  ONLINE_MOVE_SWITCH_LATE_ROWS_MAX,
} from "./channelConversionService";
import { assertChannelConversionWritable, ChannelConversionDrainGateError, CHANNEL_WRITER_GATE_RETRY_MS, onlineDrainGateHolds } from "./channelConversionFenceService";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";
import { createAgent } from "./agentService";
import { conversionRevokedScopeIds } from "./conversionRevokedScope";
import { startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";

// channel_conversion_online_gated_switch_v1 (#wg-rbac:#114 PR c): the switch
// sets a writer gate, verifies the move in chunks, then switches with a fixed
// amount of work. The one-transaction switch's behaviour (with the flag off)
// is channelConversionOnlineSwitch.test.ts's; lock interleavings are in
// channelConversionOnlineGatedSwitch.realPg.test.ts.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`, name: `${label}${suffix}`, displayName: label,
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function seed(prefix: string, threadCount = 1) {
  const owner = await seedUser(`${prefix}-owner`);
  const member = await seedUser(`${prefix}-member`);
  const outsider = await seedUser(`${prefix}-outsider`);
  const server = await createServerService(`${prefix} host`, `${prefix}-host-${randomUUID().slice(0, 6)}`, owner.id);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  await getDb().insert(serverMembers).values([{ serverId: server.id, userId: member.id, role: "member" }, { serverId: server.id, userId: outsider.id, role: "member" }]);
  const agent = await createAgent(server.id, `Gate${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await getDb().insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "gate",
  }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  const channel = await createChannel(server.id, `${prefix}-room-${randomUUID().slice(0, 6)}`, "gate me", "channel");
  await addHuman(channel.id, owner.id);
  await addHuman(channel.id, member.id);
  await addAgent(channel.id, agent.id);
  await createMessage(channel.id, "user", member.id, "root");
  const threads = [];
  for (let index = 0; index < threadCount; index += 1) {
    const parent = await createMessage(channel.id, "user", owner.id, `parent ${index}`);
    const thread = await getOrCreateThread(parent.id, owner.id, "user");
    await createMessage(thread.id, "user", member.id, `thread ${index}`);
    threads.push(thread);
  }
  return { owner, member, outsider, server, agent, channel, threads };
}

async function startAndMove(f: Awaited<ReturnType<typeof seed>>) {
  const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: f.channel.id, createdByUserId: f.owner.id });
  for (let pass = 0; pass < 50; pass += 1) {
    const current = await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" });
    if (current?.phase === "online_moved") return { job: current, canonicalId: current.canonicalChannelId! };
  }
  throw new Error("the move did not finish");
}

async function jobRow(jobId: string) {
  const [row] = await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId));
  return row!;
}

function progressOf(row: { progress: unknown }) {
  return row.progress as Record<string, unknown> & { onlineDrainGate?: { epoch: string; lateRows?: number; verifyTransactions?: number }; audienceCutover?: { threadIds: string[]; threadIdsDeferred?: boolean; lostUserIds: string[] } };
}

type Report = { outcome: string; refusalMs: number; verifyTransactions: number; lateRows: number };

function gated(hooks: { afterGate?: () => Promise<void>; afterVerify?: () => Promise<void> } = {}) {
  const reports: Report[] = [];
  setOnlineGatedSwitchForTest(true);
  setOnlineDrainGateHooksForTest({ ...hooks, report: (report) => reports.push(report) });
  return reports;
}

function ungate() {
  setOnlineGatedSwitchForTest(null);
  setOnlineDrainGateHooksForTest(null);
  setOnlineDrainVerifyChunkForTest(null);
  setBeforeOnlineMoveSwitchCommitForTest(null);
}

test("gated: the gate refuses writers until the switch, the switch records the channel-level audience, the first cleanup batch the threads", async ({ app: _app }) => {
  const f = await seed("gate-end", 2);
  const s = await startAndMove(f);
  type UnderGate = { refused: unknown; blocksSending: boolean; holds: boolean };
  const seen: { underGate: UnderGate | null } = { underGate: null };
  const reports = gated({
    afterGate: async () => {
      const row = await jobRow(s.job.id);
      seen.underGate = {
        refused: await assertChannelConversionWritable(f.channel.id).then(() => null, (error: unknown) => error),
        blocksSending: conversionJobView((await getChannelConversionJob(s.job.id))!).blocksSending === true,
        holds: onlineDrainGateHolds(row),
      };
    },
  });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  const underGate = seen.underGate;
  assert.ok(underGate, "the gate hook ran");
  assert.ok(underGate.refused instanceof ChannelConversionDrainGateError, "a writer is refused while the gate holds");
  assert.equal((underGate.refused as { code?: string }).code, "channel_conversion_in_progress", "the 409 writers already know");
  assert.equal(underGate.holds, true);
  assert.equal(underGate.blocksSending, false, "clients are not told sending is blocked: the gate is waited out");
  assert.deepEqual(reports.map((r) => r.outcome), ["switched"]);
  assert.equal(reports[0]!.verifyTransactions, 1);

  const switched = await jobRow(s.job.id);
  const progress = progressOf(switched);
  assert.equal(switched.phase, "online_switched");
  assert.equal(progress.onlineDrainGate, undefined, "the switch takes the gate off");
  assert.equal(progress.onlineDrainVerified, undefined);
  assert.equal(progress.onlineSwitchGated, true);
  assert.deepEqual(progress.audienceCutover!.threadIds, [], "no threads read in the switch");
  assert.equal(progress.audienceCutover!.threadIdsDeferred, true);
  await assertChannelConversionWritable(f.channel.id);
  // Right after the switch, the cut off outsider's revoked scope still names the threads' local faces.
  const revoked = await conversionRevokedScopeIds(getDb(), [f.server.id], { kind: "user", id: f.outsider.id });
  for (const thread of f.threads) assert.ok(revoked.has(thread.id), "a thread's local face is revoked before the first cleanup batch");

  const done = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(done!.status, "done");
  const finished = progressOf(await jobRow(s.job.id));
  assert.equal(finished.audienceCutover!.threadIdsDeferred, false);
  for (const thread of f.threads) assert.ok(finished.audienceCutover!.threadIds.includes(thread.id), "the first cleanup batch records the threads");
  assert.equal(typeof finished.onlineLateRowsBackstopAt, "string", "the backstop ran and found nothing");
  assert.equal(finished.onlineLateRowsAfterSwitch, 0);
});

test("gated: a send during the gate waits it out and lands after the switch, in canonical storage", async ({ app: _app }) => {
  const f = await seed("gate-send");
  const s = await startAndMove(f);
  let pending: Promise<{ channelId: string }> | null = null;
  gated({ afterGate: async () => { pending = createMessage(f.channel.id, "user", f.member.id, "during the gate"); } });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  const sent = await pending!;
  assert.equal(sent.channelId, s.canonicalId, "stored where the joint stores");
  assert.deepEqual(await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.channel.id)), [], "nothing on the local face");
});

test(`gated: a send refused past ${CHANNEL_WRITER_GATE_RETRY_MS} ms of gate gets today's 409`, async ({ app: _app }) => {
  const f = await seed("gate-send-timeout");
  const s = await startAndMove(f);
  let refused: unknown = null;
  gated({
    afterGate: async () => {
      const startedAt = performance.now();
      refused = await createMessage(f.channel.id, "user", f.member.id, "too long").then(() => null, (error: unknown) => error);
      assert.ok(performance.now() - startedAt >= CHANNEL_WRITER_GATE_RETRY_MS - 150, "it waited the retry out first");
    },
  });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  assert.equal((refused as { code?: string } | null)?.code, "channel_conversion_in_progress");
});

test("gated: rows written before the gate are moved by the verify; more than the switch moves send the job back, the gate off", async ({ app: _app }) => {
  const f = await seed("gate-late", 2);
  const s = await startAndMove(f);
  const thread = f.threads[1]!;
  await getDb().insert(messages).values(Array.from({ length: 3 }, (_, index) => ({
    channelId: thread.id, senderType: "user" as const, senderId: f.member.id, content: `late ${index}`, messageType: "chat" as const,
  })));
  const reports = gated();
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  assert.equal((await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, thread.id))).length, 0, "the verify moved the thread's late rows");
  assert.equal(reports[0]!.lateRows, 3);
  assert.equal(progressOf(await jobRow(s.job.id)).onlineSwitchLateRows, 3);

  const g = await seed("gate-late-many");
  const t = await startAndMove(g);
  await getDb().insert(messages).values(Array.from({ length: ONLINE_MOVE_SWITCH_LATE_ROWS_MAX + 1 }, (_, index) => ({
    channelId: g.channel.id, senderType: "user" as const, senderId: g.member.id, content: `late ${index}`, messageType: "chat" as const,
  })));
  gated();
  try {
    assert.equal(await finishOnlineMoveSwitch(t.job.id), "not_drained");
  } finally {
    ungate();
  }
  const back = await jobRow(t.job.id);
  assert.equal(back.phase, "online_move", "back to the mover");
  assert.equal(progressOf(back).onlineDrainGate, undefined, "and the gate is off");
  await assertChannelConversionWritable(g.channel.id);
});

test("gated: a small chunk and no time per transaction verify in several transactions, the cursor carried between them", async ({ app: _app }) => {
  const f = await seed("gate-chunks", 3);
  const s = await startAndMove(f);
  setOnlineDrainVerifyChunkForTest({ pairs: 1, transactionMs: 0 });
  const reports = gated();
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  assert.equal(reports[0]!.verifyTransactions, 4, "one a pair: the channel and its three threads");
});

test("gated: a busy switch takes its gate off; so does a driver pass finding one a crash left", async ({ app: _app }) => {
  const f = await seed("gate-busy");
  const s = await startAndMove(f);
  const reports = gated();
  setBeforeOnlineMoveSwitchCommitForTest(async () => { throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }); });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "busy");
  } finally {
    ungate();
  }
  assert.deepEqual(reports.map((r) => r.outcome), ["busy"]);
  const busy = await jobRow(s.job.id);
  assert.equal(busy.phase, "online_moved");
  assert.equal(progressOf(busy).onlineDrainGate, undefined, "the gate is off");
  await assertChannelConversionWritable(f.channel.id);

  // A crash between the gate and the switch: the gate is left on the job.
  const mover = (busy.progress as { onlineMover?: { finishedAt?: string } }).onlineMover;
  await getDb().update(channelConversionJobs).set({
    progress: { ...(busy.progress as object), onlineDrainGate: { epoch: randomUUID(), setAt: new Date().toISOString(), moverFinishedAt: mover?.finishedAt ?? null } },
  }).where(eq(channelConversionJobs.id, s.job.id));
  await assert.rejects(assertChannelConversionWritable(f.channel.id), ChannelConversionDrainGateError);
  await runOnlineMoveJob(s.job.id, { throttleMs: 0, stopBefore: "switch" });
  assert.equal(progressOf(await jobRow(s.job.id)).onlineDrainGate, undefined, "the next driver pass takes it off");
  await assertChannelConversionWritable(f.channel.id);
});

test("gated: a gate left on a job that changed phase, or on an earlier mover finish, refuses nobody", async ({ app: _app }) => {
  const f = await seed("gate-void");
  const s = await startAndMove(f);
  const row = await jobRow(s.job.id);
  const stale = { ...(row.progress as object), onlineDrainGate: { epoch: randomUUID(), setAt: new Date().toISOString(), moverFinishedAt: "2026-01-01T00:00:00.000Z" } };
  await getDb().update(channelConversionJobs).set({ progress: stale }).where(eq(channelConversionJobs.id, s.job.id));
  await assertChannelConversionWritable(f.channel.id);
  assert.equal(onlineDrainGateHolds({ ...row, progress: stale }), false, "set on another mover finish");
  const mover = (row.progress as { onlineMover?: { finishedAt?: string } }).onlineMover;
  const current = { ...(row.progress as object), onlineDrainGate: { epoch: randomUUID(), setAt: new Date().toISOString(), moverFinishedAt: mover?.finishedAt ?? null } };
  assert.equal(onlineDrainGateHolds({ ...row, progress: current }), true);
  assert.equal(onlineDrainGateHolds({ ...row, phase: "online_move", progress: current }), false, "another phase");
  assert.equal(onlineDrainGateHolds({ ...row, phase: "online_cancel", progress: current }), false);
  assert.equal(onlineDrainGateHolds({ ...row, status: "failed", progress: current }), false, "not running (a failed online job refuses by conversionJobRefusesWriters instead)");
});

test("gated: a cancel while the gate is set wins: writers are admitted again and the switch does nothing", async ({ app: _app }) => {
  const f = await seed("gate-cancel");
  const s = await startAndMove(f);
  let admittedAfterCancel = false;
  gated({
    afterGate: async () => {
      await cancelChannelConversionJob(s.job.id);
      await assertChannelConversionWritable(f.channel.id);
      admittedAfterCancel = true;
    },
  });
  try {
    const outcome = await finishOnlineMoveSwitch(s.job.id);
    assert.ok(outcome === "idle" || outcome === "busy", `the switch does nothing: ${outcome}`);
  } finally {
    ungate();
  }
  assert.equal(admittedAfterCancel, true, "the cancel voids the gate");
  const job = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(job!.status, "canceled");
  const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, f.channel.id));
  assert.equal(source!.type, "channel");
});

test("gated: the cut off people's sockets leave the threads' rooms right after the switch, before any cleanup batch", async ({ app: _app }) => {
  const f = await seed("gate-evict", 2);
  // Someone in the channel's membership rows who is not on the server: cut off by the switch.
  const gone = await seedUser("gate-evict-gone");
  await getDb().insert(channelHumans).values({ channelId: f.channel.id, userId: gone.id });
  const s = await startAndMove(f);
  const left: Array<{ room: string; channel: string }> = [];
  const io = { in: (room: string) => ({ socketsLeave: (channel: string) => { left.push({ room, channel }); } }) };
  gated();
  try {
    // One run that stops right after the switch: maxBatches 1 runs only the switch (and its eviction).
    await runOnlineMoveJob(s.job.id, { throttleMs: 0, maxBatches: 1, io: io as never });
  } finally {
    ungate();
  }
  assert.equal((await jobRow(s.job.id)).phase, "online_switched", "only the switch ran");
  const goneRooms = left.filter((entry) => entry.room === `user:${gone.id}`).map((entry) => entry.channel);
  assert.ok(goneRooms.includes(`channel:${f.channel.id}`));
  for (const thread of f.threads) assert.ok(goneRooms.includes(`channel:${thread.id}`), "a thread's local face room is left too");
  assert.deepEqual(await getDb().select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, f.channel.id)), [{ agentId: f.agent.id }]);
});

test("gated: a row a writer put in a thread's local face after the switch is moved by the cleanup's backstop before the job is done", async ({ app: _app }) => {
  const f = await seed("gate-backstop", 1);
  const s = await startAndMove(f);
  gated();
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  // A writer that never checks the gate, after the verify and the switch.
  const thread = f.threads[0]!;
  await getDb().insert(messages).values({ channelId: thread.id, senderType: "user", senderId: f.member.id, content: "straggler", messageType: "chat" });
  const done = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(done!.status, "done");
  assert.equal((await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, thread.id))).length, 0, "the straggler was moved");
  const progress = progressOf(await jobRow(s.job.id));
  assert.equal(progress.onlineLateRowsAfterSwitch, 1);
  assert.equal(typeof progress.onlineLateRowsBackstopAt, "string");
});

test("the flag off (the default): today's switch in one transaction, no gate, the threads recorded in the switch", async ({ app: _app }) => {
  const f = await seed("gate-off", 1);
  const s = await startAndMove(f);
  let gateSeen = false;
  setOnlineDrainGateHooksForTest({ afterGate: async () => { gateSeen = true; } });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    ungate();
  }
  assert.equal(gateSeen, false);
  const progress = progressOf(await jobRow(s.job.id));
  assert.equal(progress.onlineSwitchGated, undefined);
  assert.ok(progress.audienceCutover!.threadIds.includes(f.threads[0]!.id));
  assert.equal(progress.audienceCutover!.threadIdsDeferred, undefined);
});
