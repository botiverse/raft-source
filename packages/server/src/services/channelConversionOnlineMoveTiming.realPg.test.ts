import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { writeFile } from "node:fs/promises";
import { actionCards, channelConversionJobs, channelExternalInvites, channels, featureFlagRules, featureFlags, messages, serverMembers, servers, tasks, users } from "../db/schema";
import { createAgent } from "./agentService";
import { dbTest as test } from "../test/integration/dbTest";
import { openTestApp as startTestApp } from "../test/integration/app";
import {
  CHANNEL_CONVERSION_MAX_MESSAGES, CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS, CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS,
  CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS, finishOnlineMoveSwitch, setOnlineMoveSwitchLateRowsMaxForTest, setOnlineMoveSwitchStepObserverForTest,
  cancelChannelConversionJob, finishOnlineMoveCancel, getChannelConversionJob, measureConversionScope, runOnlineMoveJob, setConversionScopeLimitsForTest, startChannelToJointConversion,
  setOnlineDrainGateHooksForTest, setOnlineGatedSwitchForTest,
} from "./channelConversionService";
import { CHANNEL_WRITER_GATE_RETRY_MS } from "./channelConversionFenceService";
import { buildMoveFamilySql, loadOnlineMoveMapping, onlineMoveMappingSql, runOnlineMoveBatch, setOnlineMoveBatchObserverForTest } from "./channelConversionOnlineMover";
import { CONVERSION_RESOURCE_DESCRIPTORS } from "./channelConversionContracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { setOnlineMoveBudgetsLiftedForTest, setOnlineMoveStepObserverForTest } from "./channelConversionPreparation";
import { addHuman, createChannel } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createServer as createServerService } from "./serverService";
import { createTaskConversationsInTransaction } from "./taskConversationService";

// A measurement, not a check CI runs: how long the online start
// (channel_conversion_online_move_v1; since online_prepare_threads it pairs
// no thread or task conversation itself) holds its transaction for a source at
// the size limits (CHANNEL_CONVERSION_MAX_MESSAGES messages,
// CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS threads and task conversations).
// Runs only with ONLINE_MOVE_TIMING_REAL_PG_URL set (an admin URL of a
// throwaway Postgres; a database is created and dropped), and is in no CI
// list. Prints the median of RUNS starts (each on a freshly seeded channel)
// and each step's time.

const URL_ENV = "ONLINE_MOVE_TIMING_REAL_PG_URL";
const ADMIN_URL = process.env[URL_ENV];
const RUNS = 5;
const THREADS = 80;
const TASK_CONVERSATIONS = CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS - THREADS;
const ROOT_MESSAGES = 100;
const THREAD_REPLIES = 30;
const TASK_REPLIES = CHANNEL_CONVERSION_MAX_MESSAGES - ROOT_MESSAGES - THREAD_REPLIES;
const LEGACY_MESSAGE_TASKS = 2;
const MEMBERS = 5;
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function seedAtLimit(serverId: string, ownerId: string, memberIds: string[], name: string) {
  const db = getDb();
  const channel = await createChannel(serverId, name, "timing", "channel");
  for (const id of [ownerId, ...memberIds]) await addHuman(channel.id, id);
  const roots = await db.insert(messages).values(Array.from({ length: ROOT_MESSAGES }, (_, index) => ({
    channelId: channel.id, senderType: "user" as const, senderId: ownerId, content: `root ${index}`,
    ...(index < LEGACY_MESSAGE_TASKS ? { taskStatus: "todo" as const, taskNumber: index + 1 } : {}),
  }))).returning({ id: messages.id });
  const threads = await db.insert(channels).values(roots.slice(0, THREADS).map((root) => ({
    serverId, name: `thread-${root.id.slice(0, 8)}`, type: "thread" as const, parentMessageId: root.id,
  }))).returning({ id: channels.id, parentMessageId: channels.parentMessageId });
  for (const thread of threads) await db.update(messages).set({ threadId: thread.id }).where(eq(messages.id, thread.parentMessageId!));
  await db.insert(messages).values(threads.slice(0, THREAD_REPLIES).map((thread, index) => ({
    channelId: thread.id, senderType: "user" as const, senderId: ownerId, content: `thread reply ${index}`,
  })));
  const taskRows = await db.insert(tasks).values(Array.from({ length: TASK_CONVERSATIONS }, (_, index) => ({
    channelId: channel.id, taskNumber: LEGACY_MESSAGE_TASKS + index + 1, title: `task ${index}`,
    createdByType: "user" as const, createdById: ownerId, ownConversation: true,
  }))).returning({ id: tasks.id });
  await db.update(channels).set({ taskNumberHighWater: LEGACY_MESSAGE_TASKS + TASK_CONVERSATIONS }).where(eq(channels.id, channel.id));
  const conversations = await createTaskConversationsInTransaction(db, {
    tasks: taskRows.map((task) => ({ id: task.id, channelId: channel.id })),
    storageChannel: { id: channel.id, serverId, type: "channel" },
    initiatingServerId: serverId,
    createdByUserId: ownerId,
  });
  await db.insert(messages).values([...conversations.values()].slice(0, TASK_REPLIES).map((conversation, index) => ({
    channelId: conversation.canonicalChannelId, senderType: "user" as const, senderId: ownerId, content: `task reply ${index}`,
  })));
  return channel;
}

test.skipIf(!ADMIN_URL)("timing: the online start at the size limit (measurement only)", { timeout: 600_000 }, async () => {
  assert.ok(ADMIN_URL);
  const databaseName = `slock_online_timing_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const testUrl = databaseUrlFor(ADMIN_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
    await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
    await setupPool.end();
    app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
    const db = getDb();
    const prefix = `timing-${randomUUID().slice(0, 8)}`;
    const people = await db.insert(users).values(Array.from({ length: MEMBERS }, (_, index) => ({
      email: `${prefix}-${index}@slock.test`, name: `${prefix}-${index}`, displayName: `${prefix}-${index}`,
      passwordHash: "not-used", emailVerified: true, profileSetupCompletedAt: new Date(),
    }))).returning({ id: users.id });
    const [owner, ...members] = people;
    const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    await db.insert(serverMembers).values(members.map((member) => ({ serverId: server.id, userId: member.id, role: "member" as const })));
    await db.insert(featureFlags).values({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "timing" }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });

    const totals: number[] = [];
    const steps = new Map<string, number[]>();
    const note = (step: string, ms: number) => steps.set(step, [...steps.get(step) ?? [], ms]);
    setOnlineMoveStepObserverForTest((step, ms) => note(step, ms));
    try {
      for (let run = 0; run < RUNS; run += 1) {
        const channel = await seedAtLimit(server.id, owner!.id, members.map((member) => member.id), `${prefix}-run-${run}`);
        const size = await measureConversionScope(db, channel.id);
        assert.deepEqual(size, { subconversations: CHANNEL_CONVERSION_MAX_SUBCONVERSATIONS, messages: CHANNEL_CONVERSION_MAX_MESSAGES }, "seeded at the limits");
        const started = new Map<string, number>();
        const runStartedAt = performance.now();
        const job = await startChannelToJointConversion({
          serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner!.id,
          tracePreJobPhase: (event) => {
            if (event.eligibilitySubcheck) return;
            if (event.outcome === "started") started.set(event.phase, performance.now());
            else note(`pre_job:${event.phase}`, performance.now() - (started.get(event.phase) ?? performance.now()));
          },
        });
        totals.push(performance.now() - runStartedAt);
        assert.equal(job.phase, "online_prepare_threads", "the start pairs only the channel; online_prepare_threads pairs the rest");
        assert.equal(job.progress.threadsPrepared, 0);
        assert.equal(job.progress.taskRowsAffected, LEGACY_MESSAGE_TASKS, "the legacy message tasks were promoted");
        const promoted = await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, (job.progress.promotedTaskIds as string[] | undefined) ?? []));
        assert.equal(promoted.length, LEGACY_MESSAGE_TASKS);
      }
    } finally {
      setOnlineMoveStepObserverForTest(null);
    }
    const lines = [
      `online start at the limit (${CHANNEL_CONVERSION_MAX_MESSAGES} messages; ${THREADS} threads + ${TASK_CONVERSATIONS} task conversations; ${LEGACY_MESSAGE_TASKS} legacy message tasks; ${MEMBERS} members), ${RUNS} runs:`,
      `  total: median ${median(totals).toFixed(1)} ms, runs ${totals.map((ms) => ms.toFixed(0)).join(", ")} ms`,
      ...[...steps].map(([step, values]) => `  ${step}: median ${median(values).toFixed(1)} ms`),
    ];
    console.log(lines.join("\n"));
    assert.ok(median(totals) < CHANNEL_CONVERSION_ONLINE_START_BUDGET_MS / 5, "the whole start stays far under its budget");
  } finally {
    if (app) await app.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});

const NL = String.fromCharCode(10);

/**
 * Each family's batch statement for one direction, rendered as plain SQL
 * with its $n placeholders named, and EXPLAINed locally: as planned, and
 * with sequential scans priced out (what a large table gets: the indexes
 * the statement can use). EXPLAIN ANALYZE runs inside a rolled-back
 * transaction (the statement updates).
 */
async function renderAndExplain(
  out: string[],
  job: Parameters<typeof loadOnlineMoveMapping>[1],
  direction: "forward" | "reverse",
  ids: { serverId: string; sourceChannelId: string; canonicalChannelId: string },
) {
  const dialect = new PgDialect();
  const names = new Map<unknown, string>([
    [ids.serverId, "host server id"], [ids.sourceChannelId, "source channel id"], [ids.canonicalChannelId, "canonical channel id"], [256, "batch size (rows per family)"],
  ]);
  const mapping = await loadOnlineMoveMapping(getDb(), job, ids.canonicalChannelId);
  const mappingQuery = dialect.sqlToQuery(sql`SELECT local_id, canonical_id FROM (${onlineMoveMappingSql(job, ids.canonicalChannelId)}) pairs`);
  out.push(`---- mapping (once per batch), ${direction}`);
  out.push(mappingQuery.sql.split(NL).filter((line) => line.trim() !== "").join(NL));
  out.push(`-- params: ${mappingQuery.params.map((param, index) => `$${index + 1} = ${names.get(param) ?? JSON.stringify(param)}`).join("; ")}`);
  for (const seqscan of ["on", "off"]) {
    const explained = await getDb().transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL enable_seqscan = ${seqscan}`));
      return tx.execute(sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT local_id, canonical_id FROM (${onlineMoveMappingSql(job, ids.canonicalChannelId)}) pairs`);
    });
    out.push(`-- local EXPLAIN ANALYZE, enable_seqscan=${seqscan}:${NL}${explained.rows.map((row) => String((row as Record<string, unknown>)["QUERY PLAN"])).join(NL)}`);
  }
  names.set(`{${mapping.local.join(",")}}`, `local ids (${mapping.local.length}, from the mapping)`);
  names.set(`{${mapping.canonical.join(",")}}`, `canonical ids (${mapping.canonical.length}, from the mapping)`);
  for (const descriptor of CONVERSION_RESOURCE_DESCRIPTORS) {
    const statement = buildMoveFamilySql(mapping, descriptor, direction, 256);
    const query = dialect.sqlToQuery(statement);
    out.push(`---- ${descriptor.family}, ${direction}`);
    out.push(query.sql.split(NL).filter((line) => line.trim() !== "").join(NL));
    out.push(`-- params: ${query.params.map((param, index) => `$${index + 1} = ${names.get(param) ?? JSON.stringify(param)}`).join("; ")}`);
    for (const seqscan of ["on", "off"]) {
      let plan = "";
      await getDb().transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL enable_seqscan = ${seqscan}`));
        const explained = await tx.execute(sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${statement}`);
        plan = explained.rows.map((row) => String((row as Record<string, unknown>)["QUERY PLAN"])).join(NL);
        tx.rollback();
      }).catch((error: unknown) => {
        if (!(error instanceof Error && /rollback/i.test(error.message))) throw error;
      });
      out.push(`-- local EXPLAIN ANALYZE, enable_seqscan=${seqscan}:${NL}${plan}`);
    }
  }
}

// The incident's size (2026-11-19: 331 threads, about 4k messages), with the
// scope limits lifted for the measurement: the online start, then every
// forward batch (no throttle, to time the batches themselves), then a cancel's
// reverse batches and final transaction. Prints per-batch timings.
const INCIDENT_THREADS = 331;
const INCIDENT_REPLIES_PER_THREAD = 10;
const INCIDENT_ROOT_MESSAGES = 400;

test.skipIf(!ADMIN_URL)("timing: the online mover at the incident's size (measurement only)", { timeout: 900_000 }, async () => {
  assert.ok(ADMIN_URL);
  const databaseName = `slock_online_mover_timing_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const testUrl = databaseUrlFor(ADMIN_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
    await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
    await setupPool.end();
    app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
    const db = getDb();
    const prefix = `incident-${randomUUID().slice(0, 8)}`;
    const [owner] = await db.insert(users).values({
      email: `${prefix}@slock.test`, name: prefix, displayName: prefix, passwordHash: "not-used", emailVerified: true, profileSetupCompletedAt: new Date(),
    }).returning({ id: users.id });
    const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    await db.insert(featureFlags).values({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "incident" }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
    const channel = await createChannel(server.id, `${prefix}-room`, "incident size", "channel");
    await addHuman(channel.id, owner!.id);
    const author = { senderType: "user" as const, senderId: owner!.id };
    await db.insert(messages).values(Array.from({ length: INCIDENT_ROOT_MESSAGES }, (_, index) => ({ channelId: channel.id, ...author, content: `root ${index}` })));
    const parents = await db.insert(messages).values(Array.from({ length: INCIDENT_THREADS }, (_, index) => ({ channelId: channel.id, ...author, content: `parent ${index}` }))).returning({ id: messages.id });
    const threads = await db.insert(channels).values(parents.map((parent) => ({ serverId: server.id, name: `thread-${parent.id.slice(0, 8)}`, type: "thread" as const, parentMessageId: parent.id }))).returning({ id: channels.id, parentMessageId: channels.parentMessageId });
    for (const thread of threads) await db.update(messages).set({ threadId: thread.id }).where(eq(messages.id, thread.parentMessageId!));
    for (let start = 0; start < threads.length; start += 50) {
      await db.insert(messages).values(threads.slice(start, start + 50).flatMap((thread) => Array.from({ length: INCIDENT_REPLIES_PER_THREAD }, (_, index) => ({ channelId: thread.id, ...author, content: `reply ${index}` }))));
    }
    const total = INCIDENT_ROOT_MESSAGES + INCIDENT_THREADS * (1 + INCIDENT_REPLIES_PER_THREAD);

    setConversionScopeLimitsForTest({ subconversations: 10_000, messages: 100_000 });
    const batches: Array<{ direction: string; rows: number; ms: number; batchSize: number; mappingMs: number; messagesMs: number; otherFamiliesMs: number }> = [];
    setOnlineMoveBatchObserverForTest((event) => batches.push(event));
    try {
      const startedAt = performance.now();
      const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner!.id });
      const startMs = performance.now() - startedAt;
      assert.equal(job.phase, "online_prepare_threads", "the start fits its budget at this size");
      const rendered: string[] = [];
      await renderAndExplain(rendered, job, "forward", { serverId: server.id, sourceChannelId: channel.id, canonicalChannelId: job.canonicalChannelId! });
      const forwardAt = performance.now();
      let current = job;
      for (let pass = 0; pass < 1000 && (current.phase === "online_prepare_threads" || current.phase === "online_move"); pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" }))!;
      const forwardMs = performance.now() - forwardAt;
      assert.equal(current.phase, "online_moved");
      await renderAndExplain(rendered, job, "reverse", { serverId: server.id, sourceChannelId: channel.id, canonicalChannelId: job.canonicalChannelId! });
      const reverseAt = performance.now();
      await cancelChannelConversionJob(job.id);
      for (let batch = 0; batch < 1000; batch += 1) {
        const result = await runOnlineMoveBatch(job.id);
        if (result.kind === "drained") break;
        assert.equal(result.kind, "moved");
      }
      const reverseBatchesMs = performance.now() - reverseAt;
      // The final transaction alone, with its steps.
      const finalSteps: string[] = [];
      setOnlineMoveStepObserverForTest((step, ms) => finalSteps.push(`${step} ${ms.toFixed(0)} ms`));
      const finalAt = performance.now();
      const finished = await finishOnlineMoveCancel(job.id);
      const finalMs = performance.now() - finalAt;
      setOnlineMoveStepObserverForTest(null);
      assert.equal(finished, "canceled", `the final transaction fits its budget (${finalMs.toFixed(0)} ms)`);
      const reverseMs = performance.now() - reverseAt;
      current = (await getChannelConversionJob(job.id))!;
      assert.equal(current.status, "canceled");
      if (process.env.ONLINE_MOVE_TIMING_RENDER_SQL === "1") console.log(rendered.join(NL));
      console.log(`[online cancel final transaction at the incident's size] ${finalMs.toFixed(0)} ms: ${finalSteps.join(", ")}; reverse batches before it ${reverseBatchesMs.toFixed(0)} ms`);
      const summary = (direction: string) => {
        const rows = batches.filter((batch) => batch.direction === direction);
        const ms = rows.map((batch) => batch.ms).sort((a, b) => a - b);
        const pick = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!;
        const splits = rows.map((batch) => `${batch.batchSize}:${batch.ms.toFixed(0)}ms(map ${batch.mappingMs.toFixed(0)}/msg ${batch.messagesMs.toFixed(0)}/other ${batch.otherFamiliesMs.toFixed(0)})`).join(" ");
        return `${direction}: ${rows.length} batches, ${rows.reduce((sum, batch) => sum + batch.rows, 0)} rows, batch ms median ${pick(0.5).toFixed(0)} p90 ${pick(0.9).toFixed(0)} max ${ms.at(-1)!.toFixed(0)}; per batch size:time(split) ${splits}`;
      };
      console.log([
        `online mover at the incident's size (${INCIDENT_THREADS} threads, ${total} messages):`,
        `  start: ${startMs.toFixed(0)} ms`,
        `  ${summary("forward")}; total ${forwardMs.toFixed(0)} ms`,
        `  ${summary("reverse")}; total with the final transaction ${reverseMs.toFixed(0)} ms (final alone ${finalMs.toFixed(0)} ms)`,
      ].join("\n"));
    } finally {
      setOnlineMoveBatchObserverForTest(null);
      setConversionScopeLimitsForTest(null);
    }
  } finally {
    if (app) await app.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});

// The switch (step 5, finishOnlineMoveSwitch) at the size limits: a channel
// moved at CHANNEL_CONVERSION_MAX_MESSAGES / MAX_SUBCONVERSATIONS, with
// SWITCH_CHANNEL_MEMBERS people in it (the membership mirror), a server of
// SWITCH_SERVER_MEMBERS (a public channel: everyone else is cut off and
// recorded), SWITCH_CARDS action cards to reconfirm, and 64 or 256 late rows
// in the source; the `_handoff` runs also carry an external connect's
// reservation riding the job (its last step, external_connect:
// handOffExternalConnect, an emailed member's awaiting_joint_creation
// resolved). Prints each step's time. With ONLINE_MOVE_TIMING_RENDER_SQL_FILE
// set, writes every statement of one switch transaction (64 late rows, with
// the hand-off), rendered with its parameters named, and its local EXPLAIN,
// to that file.
const SWITCH_RUNS = 3;
const SWITCH_CHANNEL_MEMBERS = 200;
const SWITCH_SERVER_MEMBERS = 1_000;
const SWITCH_CARDS = 20;

/** Records every statement issued on a pg client while `recording` is true (the switch's transaction). */
function recordStatements() {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  const previous = pg.Client.prototype.query;
  let recording = false;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const config = args[0] as string | { text?: string; values?: unknown[] } | undefined;
    const text = typeof config === "string" ? config : config?.text;
    if (recording && text) statements.push({ text, values: Array.isArray(args[1]) ? args[1] as unknown[] : (typeof config === "object" && config?.values) || [] });
    return (previous as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof previous;
  return {
    statements,
    start: () => { statements.length = 0; recording = true; },
    stop: () => { recording = false; },
    uninstall: () => { pg.Client.prototype.query = previous; },
  };
}

test.skipIf(!ADMIN_URL)("timing: the online switch at the size limit, 64 and 256 late rows (measurement only)", { timeout: 900_000 }, async () => {
  assert.ok(ADMIN_URL);
  const databaseName = `slock_online_switch_timing_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  const recorder = recordStatements();
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const testUrl = databaseUrlFor(ADMIN_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
    await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
    await setupPool.end();
    app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
    const db = getDb();
    const prefix = `switch-${randomUUID().slice(0, 8)}`;
    const people = await db.insert(users).values(Array.from({ length: SWITCH_SERVER_MEMBERS }, (_, index) => ({
      email: `${prefix}-${index}@slock.test`, name: `${prefix}-${index}`, displayName: `${prefix}-${index}`,
      passwordHash: "not-used", emailVerified: true, profileSetupCompletedAt: new Date(),
    }))).returning({ id: users.id });
    const [owner, ...others] = people;
    const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    await db.insert(serverMembers).values(others.map((member) => ({ serverId: server.id, userId: member.id, role: "member" as const })));
    await db.insert(featureFlags).values({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "switch-timing" }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
    const channelMembers = others.slice(0, SWITCH_CHANNEL_MEMBERS - 1).map((member) => member.id);
    const agent = await createAgent(server.id, `Cards${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });

    /** A channel at the limits, moved, parked before its switch, its cards frozen for the job, `late` rows written to the source after. */
    const parked = async (run: string, late: number, handOff = false) => {
      const channel = await seedAtLimit(server.id, owner!.id, channelMembers, `${prefix}-${run}`);
      const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner!.id });
      let current = job;
      for (let pass = 0; pass < 1000 && (current.phase === "online_prepare_threads" || current.phase === "online_move"); pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" }))!;
      assert.equal(current.phase, "online_moved");
      const carriers = await db.insert(messages).values(Array.from({ length: SWITCH_CARDS }, (_, index) => ({
        channelId: current.canonicalChannelId!, senderType: "agent" as const, senderId: agent.id, content: `card ${index}`,
      }))).returning({ id: messages.id });
      await db.insert(actionCards).values(carriers.map((carrier) => ({
        serverId: server.id, messageId: carrier.id, requesterAgentId: agent.id, actionType: "test:switch", payload: {},
        state: "prepared", freezeState: "frozen" as const, conversionJobId: job.id, conversionSourceChannelId: channel.id, conversionEpoch: job.conversionEpoch,
      })));
      if (late > 0) {
        await db.insert(messages).values(Array.from({ length: late }, (_, index) => ({
          channelId: channel.id, senderType: "user" as const, senderId: owner!.id, content: `late ${index}`,
        })));
      }
      if (handOff) {
        // As reserveConnection writes it: an emailed member of the channel connecting a server of theirs.
        const generation = randomUUID();
        const joiner = channelMembers[0]!;
        const target = await createServerService(`${run} joiner`, `joiner-${generation.slice(0, 8)}`, joiner);
        await db.insert(channelExternalInvites).values({
          channelId: channel.id, hostServerId: server.id, email: `joiner-${generation.slice(0, 8)}@slock.test`, tokenHash: generation,
          invitedByUserId: owner!.id, expiresAt: new Date(Date.now() + 86_400_000), origin: "external_invite",
          status: "connecting", connectPhase: "conversion", connectServerId: target.id, connectJoinerUserId: joiner, connectAuthorizerUserId: joiner,
          connectConversionJobId: job.id, connectGeneration: generation, connectOutcome: "server", sourceState: "awaiting_joint_creation",
        });
        await db.update(channelConversionJobs).set({ externalConnectGeneration: generation }).where(eq(channelConversionJobs.id, job.id));
      }
      return { channel, jobId: job.id };
    };

    const report: string[] = [`online switch at the limit (${CHANNEL_CONVERSION_MAX_MESSAGES} messages; ${THREADS} threads + ${TASK_CONVERSATIONS} task conversations; ${SWITCH_CHANNEL_MEMBERS} channel members mirrored; ${SWITCH_SERVER_MEMBERS} server members, the rest cut off; ${SWITCH_CARDS} action cards), ${SWITCH_RUNS} runs each:`];
    const measure = async (label: string, late: number, expected: string, limit: number | null, handOff = false) => {
      const totals: number[] = [];
      const steps = new Map<string, number[]>();
      setOnlineMoveSwitchStepObserverForTest((step, ms) => steps.set(step, [...steps.get(step) ?? [], ms]));
      setOnlineMoveSwitchLateRowsMaxForTest(limit);
      try {
        for (let run = 0; run < SWITCH_RUNS; run += 1) {
          const p = await parked(`${label}-${run}`, late, handOff);
          const recordThis = label === "late64_handoff" && run === 0;
          if (recordThis) recorder.start();
          const startedAt = performance.now();
          const outcome = await finishOnlineMoveSwitch(p.jobId);
          totals.push(performance.now() - startedAt);
          if (recordThis) recorder.stop();
          assert.equal(outcome, expected, `${label}: ${outcome}`);
        }
      } finally {
        setOnlineMoveSwitchStepObserverForTest(null);
        setOnlineMoveSwitchLateRowsMaxForTest(null);
      }
      report.push(`  ${label} (${expected}): total median ${median(totals).toFixed(1)} ms, runs ${totals.map((ms) => ms.toFixed(0)).join(", ")} ms`);
      report.push(`    steps (median ms): ${[...steps].map(([step, values]) => `${step} ${median(values).toFixed(1)}`).join(", ")}`);
      return median(totals);
    };
    const late64 = await measure("late64", 64, "switched", null);
    await measure("late256_default_limit", 256, "not_drained", null);
    const late256 = await measure("late256_moved_in_switch", 256, "switched", 256);
    await measure("late0", 0, "switched", null);
    const late64HandOff = await measure("late64_handoff", 64, "switched", null, true);
    await measure("late0_handoff", 0, "switched", null, true);
    console.log(report.join(NL));

    const renderFile = process.env.ONLINE_MOVE_TIMING_RENDER_SQL_FILE;
    if (renderFile) {
      const out: string[] = [
        "-- The online switch's transaction (finishOnlineMoveSwitch), one run at the size limits with 64 late rows and an external connect's hand-off,",
        `-- ${SWITCH_CHANNEL_MEMBERS} channel members, ${SWITCH_SERVER_MEMBERS} server members, ${SWITCH_CARDS} action cards.`,
        "-- Every statement in order, with its parameters; then a local EXPLAIN (COSTS OFF) of it on the state after the run.",
        "-- Look for: the recheck (count(*) ... FROM (SELECT DISTINCT arm.id ...)), the member reads (channel_humans, server_members",
        "-- KEY SHARE, joint_channel_members), and the card update (action_cards / messages action_metadata).",
        ...report.map((line) => `-- ${line}`),
      ];
      const client = new pg.Client({ connectionString: testUrl });
      await client.connect();
      try {
        for (const [index, statement] of recorder.statements.entries()) {
          out.push(`---- statement ${index + 1}`);
          out.push(statement.text.split(NL).filter((line) => line.trim() !== "").join(NL) + ";");
          if (statement.values.length) out.push(`-- params: ${statement.values.map((value, at) => `$${at + 1} = ${JSON.stringify(value)}`).join("; ")}`);
          if (!/^\s*(select|insert|update|delete|with)\b/i.test(statement.text) || /pg_advisory|set_config|current_setting/i.test(statement.text)) continue;
          try {
            await client.query("BEGIN");
            const plan = await client.query(`EXPLAIN (COSTS OFF) ${statement.text}`, statement.values);
            out.push(`-- local EXPLAIN:${NL}${plan.rows.map((row) => `--   ${String((row as Record<string, unknown>)["QUERY PLAN"])}`).join(NL)}`);
          } catch (error) {
            out.push(`-- (no EXPLAIN: ${error instanceof Error ? error.message : String(error)})`);
          } finally {
            await client.query("ROLLBACK");
          }
        }
      } finally {
        await client.end();
      }
      await writeFile(renderFile, out.join(NL) + NL);
      console.log(`[online switch] ${recorder.statements.length} statements rendered to ${renderFile}`);
    }
    assert.ok(late64 < CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS, "the switch with 64 late rows fits its budget");
    assert.ok(late64HandOff < CHANNEL_CONVERSION_ONLINE_SWITCH_BUDGET_MS, "and with the hand-off");
    void late256;
  } finally {
    recorder.uninstall();
    if (app) await app.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});

// The online path end to end (start, mover to drained, switch, cleanup) at
// the 2026-11-19 incident's size (9 members, 331 threads, 28 task
// conversations, 4,048 messages: most in the channel, replies spread unevenly
// across the threads, a few in each task conversation), then at 100, 200, 500
// and 1000 threads and task conversations with few messages (the scaling
// curve). The scope limits and, for the curve, every budget are lifted (test
// seams), so each size is timed to its end. Prints each step of the start and
// the switch (median and max), the stage totals, and switch / start. Local
// Postgres only: not staging. ONLINE_MOVE_SCALING_RUNS (default 5) runs each.
const SCALING_RUNS = Number(process.env.ONLINE_MOVE_SCALING_RUNS ?? 5);
const SCALING_MEMBERS = 9;
const SCALING_SIZES = (process.env.ONLINE_MOVE_SCALING_SIZES ?? "100,200,500,1000").split(",").map(Number).filter((n) => n > 0);

interface ScopeShape { threads: number; taskConversations: number; rootMessages: number; threadReplies: number; taskReplies: number }
const INCIDENT_SHAPE: ScopeShape = { threads: 331, taskConversations: 28, rootMessages: 4_048 - 331 - 1_000 - 140, threadReplies: 1_000, taskReplies: 140 };
const shapeTotalMessages = (shape: ScopeShape) => shape.rootMessages + shape.threads + shape.threadReplies + shape.taskReplies;

/** A channel of `shape`: roots, then one parent per thread, replies weighted toward the first threads (1/(i+1)^0.8), the task replies even. */
async function seedShape(serverId: string, ownerId: string, memberIds: string[], name: string, shape: ScopeShape) {
  const db = getDb();
  const channel = await createChannel(serverId, name, "scaling", "channel");
  for (const id of [ownerId, ...memberIds]) await addHuman(channel.id, id);
  const people = [ownerId, ...memberIds];
  const author = (index: number) => ({ senderType: "user" as const, senderId: people[index % people.length]! });
  for (let start = 0; start < shape.rootMessages; start += 500) {
    await db.insert(messages).values(Array.from({ length: Math.min(500, shape.rootMessages - start) }, (_, index) => ({ channelId: channel.id, ...author(start + index), content: `root ${start + index}` })));
  }
  const parents = shape.threads ? await db.insert(messages).values(Array.from({ length: shape.threads }, (_, index) => ({ channelId: channel.id, ...author(index), content: `parent ${index}` }))).returning({ id: messages.id }) : [];
  const threads = parents.length ? await db.insert(channels).values(parents.map((parent) => ({ serverId, name: `thread-${parent.id.slice(0, 8)}`, type: "thread" as const, parentMessageId: parent.id }))).returning({ id: channels.id, parentMessageId: channels.parentMessageId }) : [];
  if (threads.length) {
    await db.execute(sql`UPDATE ${messages} m SET thread_id = t.id FROM ${channels} t WHERE t.parent_message_id = m.id AND t.id IN (${sql.join(threads.map((thread) => sql`${thread.id}::uuid`), sql`, `)})`);
  }
  const weights = threads.map((_, index) => 1 / (index + 1) ** 0.8);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const counts = weights.map((weight) => Math.floor(shape.threadReplies * weight / weightSum));
  if (counts.length) counts[0]! += shape.threadReplies - counts.reduce((sum, count) => sum + count, 0);
  const replies = threads.flatMap((thread, at) => Array.from({ length: counts[at]! }, (_, index) => ({ channelId: thread.id, ...author(index), content: `reply ${index}` })));
  for (let start = 0; start < replies.length; start += 500) await db.insert(messages).values(replies.slice(start, start + 500));
  if (shape.taskConversations) {
    const taskRows = await db.insert(tasks).values(Array.from({ length: shape.taskConversations }, (_, index) => ({
      channelId: channel.id, taskNumber: index + 1, title: `task ${index}`, createdByType: "user" as const, createdById: ownerId, ownConversation: true,
    }))).returning({ id: tasks.id });
    await db.update(channels).set({ taskNumberHighWater: shape.taskConversations }).where(eq(channels.id, channel.id));
    const conversations = await createTaskConversationsInTransaction(db, {
      tasks: taskRows.map((task) => ({ id: task.id, channelId: channel.id })),
      storageChannel: { id: channel.id, serverId, type: "channel" },
      initiatingServerId: serverId,
      createdByUserId: ownerId,
    });
    const perTask = Math.floor(shape.taskReplies / shape.taskConversations);
    const taskReplies = [...conversations.values()].flatMap((conversation, at) => Array.from({ length: perTask + (at < shape.taskReplies - perTask * shape.taskConversations ? 1 : 0) }, (_, index) => ({
      channelId: conversation.canonicalChannelId, ...author(index), content: `task reply ${index}`,
    })));
    for (let start = 0; start < taskReplies.length; start += 500) await db.insert(messages).values(taskReplies.slice(start, start + 500));
  }
  return channel;
}

test.skipIf(!ADMIN_URL)("timing: the online path end to end at the incident's size and the scaling curve (measurement only)", { timeout: 3_600_000 }, async () => {
  assert.ok(ADMIN_URL);
  const databaseName = `slock_online_scaling_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const testUrl = databaseUrlFor(ADMIN_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
    await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
    await setupPool.end();
    app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
    const db = getDb();
    const prefix = `scaling-${randomUUID().slice(0, 8)}`;
    const people = await db.insert(users).values(Array.from({ length: SCALING_MEMBERS }, (_, index) => ({
      email: `${prefix}-${index}@slock.test`, name: `${prefix}-${index}`, displayName: `${prefix}-${index}`,
      passwordHash: "not-used", emailVerified: true, profileSetupCompletedAt: new Date(),
    }))).returning({ id: users.id });
    const [owner, ...members] = people;
    const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    await db.insert(serverMembers).values(members.map((member) => ({ serverId: server.id, userId: member.id, role: "member" as const })));
    await db.insert(featureFlags).values({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "scaling" }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });

    const stat = (values: number[], digits = 1) => `median ${median(values).toFixed(digits)} max ${Math.max(...values).toFixed(digits)}`;
    const report: string[] = [`online path end to end, local Postgres (not staging), ${SCALING_MEMBERS} members, ${SCALING_RUNS} runs each`];
    const csv: string[] = ["label,run,subconversations,messages,start_ms,start_budget_ms,mover_ms,switch_ms,switch_budget_ms,cleanup_ms"];
    let runIndex = 0;
    const measure = async (label: string, shape: ScopeShape, lifted: boolean) => {
      const startSteps = new Map<string, number[]>();
      const switchSteps = new Map<string, number[]>();
      const totals = { start: [] as number[], startBudgeted: [] as number[], mover: [] as number[], switch: [] as number[], switchBudgeted: [] as number[], cleanup: [] as number[] };
      const note = (map: Map<string, number[]>, step: string, ms: number) => map.set(step, [...map.get(step) ?? [], ms]);
      setConversionScopeLimitsForTest({ subconversations: 100_000, messages: 1_000_000 });
      setOnlineMoveBudgetsLiftedForTest(lifted);
      try {
        for (let run = 0; run < SCALING_RUNS; run += 1) {
          const channel = await seedShape(server.id, owner!.id, members.map((member) => member.id), `${prefix}-${label}-${runIndex++}`, shape);
          // Start: the pre-job steps (tracePreJobPhase) and the budgeted steps (setOnlineMoveStepObserverForTest).
          const runStart = new Map<string, number>();
          const thisStart = new Map<string, number>();
          setOnlineMoveStepObserverForTest((step, ms) => thisStart.set(step, (thisStart.get(step) ?? 0) + ms));
          const startedAt = performance.now();
          const job = await startChannelToJointConversion({
            serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner!.id,
            tracePreJobPhase: (event) => {
              if (event.eligibilitySubcheck) return;
              if (event.outcome === "started") runStart.set(event.phase, performance.now());
              else thisStart.set(`pre_job:${event.phase}`, performance.now() - (runStart.get(event.phase) ?? performance.now()));
            },
          });
          const startMs = performance.now() - startedAt;
          setOnlineMoveStepObserverForTest(null);
          assert.equal(job.phase, "online_prepare_threads", `${label}: started online`);
          totals.start.push(startMs);
          const budgeted = [...thisStart].filter(([step]) => !step.startsWith("pre_job:")).reduce((sum, [, ms]) => sum + ms, 0);
          totals.startBudgeted.push(budgeted);
          for (const [step, ms] of thisStart) note(startSteps, step, ms);

          const moverAt = performance.now();
          let current = job;
          for (let pass = 0; pass < 10_000 && (current.phase === "online_prepare_threads" || current.phase === "online_move"); pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" }))!;
          const moverMs = performance.now() - moverAt;
          assert.equal(current.phase, "online_moved", `${label}: moved`);
          assert.equal(current.progress.threadsPrepared, shape.threads + shape.taskConversations, `${label}: every subconversation paired by online_prepare_threads`);
          totals.mover.push(moverMs);

          const thisSwitch = new Map<string, number>();
          setOnlineMoveSwitchStepObserverForTest((step, ms) => thisSwitch.set(step, (thisSwitch.get(step) ?? 0) + ms));
          const switchAt = performance.now();
          const outcome = await finishOnlineMoveSwitch(job.id);
          const switchMs = performance.now() - switchAt;
          setOnlineMoveSwitchStepObserverForTest(null);
          assert.equal(outcome, "switched", `${label}: switched (${switchMs.toFixed(0)} ms)`);
          totals.switch.push(switchMs);
          totals.switchBudgeted.push([...thisSwitch.values()].reduce((sum, ms) => sum + ms, 0));
          for (const [step, ms] of thisSwitch) note(switchSteps, step, ms);

          const cleanupAt = performance.now();
          for (let pass = 0; pass < 10_000 && current.status === "running"; pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0 }))!;
          const cleanupMs = performance.now() - cleanupAt;
          assert.equal(current.status, "done", `${label}: cleaned up`);
          totals.cleanup.push(cleanupMs);
          csv.push([label, run, shape.threads + shape.taskConversations, shapeTotalMessages(shape), startMs, budgeted, moverMs, switchMs, totals.switchBudgeted.at(-1)!, cleanupMs].map((value) => typeof value === "number" ? value.toFixed(1) : value).join(","));
        }
      } finally {
        setOnlineMoveStepObserverForTest(null);
        setOnlineMoveSwitchStepObserverForTest(null);
        setConversionScopeLimitsForTest(null);
        setOnlineMoveBudgetsLiftedForTest(false);
      }
      const ratios = totals.switch.map((ms, index) => ms / totals.start[index]!);
      const budgetedRatios = totals.switchBudgeted.map((ms, index) => ms / totals.startBudgeted[index]!);
      report.push(`${label}: ${shape.threads} threads + ${shape.taskConversations} task conversations, ${shapeTotalMessages(shape)} messages${lifted ? " (budgets lifted)" : ""}`);
      report.push(`  start total ${stat(totals.start)} ms; its budgeted steps ${stat(totals.startBudgeted)} ms`);
      report.push(`  mover to drained ${stat(totals.mover)} ms; switch ${stat(totals.switch)} ms (budgeted steps ${stat(totals.switchBudgeted)}); cleanup ${stat(totals.cleanup)} ms`);
      report.push(`  switch / start: ${stat(ratios, 3)}; budgeted switch / budgeted start: ${stat(budgetedRatios, 3)}`);
      report.push(`  start steps (ms): ${[...startSteps].map(([step, values]) => `${step} ${stat(values)}`).join("; ")}`);
      report.push(`  switch steps (ms): ${[...switchSteps].map(([step, values]) => `${step} ${stat(values)}`).join("; ")}`);
      console.log(report.slice(-6).join(NL));
    };
    await measure("incident", INCIDENT_SHAPE, false);
    for (const size of SCALING_SIZES) {
      const taskConversations = Math.round(size * 28 / 359);
      await measure(`n${size}`, { threads: size - taskConversations, taskConversations, rootMessages: 20, threadReplies: Math.min(size, 50), taskReplies: Math.min(taskConversations, 10) }, true);
    }
    console.log(report.join(NL));
    console.log(csv.join(NL));
    const out = process.env.ONLINE_MOVE_SCALING_OUT_FILE;
    if (out) await writeFile(out, report.join(NL) + NL + NL + csv.join(NL) + NL);
  } finally {
    if (app) await app.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});

// The gated switch (channel_conversion_online_gated_switch_v1, #wg-rbac:#114
// PR c) at the incident's size and at 100 and 500 subconversations: the
// refusal window (the gate's commit to the switch's), the verify's
// transactions, and the switch's own transaction (its steps), which must not
// grow with the thread count. Acceptance (Tenny, d7dab2be): the refusal
// window at the incident's size is under the writers' wait
// (CHANNEL_WRITER_GATE_RETRY_MS); if it is not, the gate is narrowed to the
// attachment writers before merge. Local Postgres only.
test.skipIf(!ADMIN_URL)("timing: the gated switch's refusal window at the incident's size, and its switch transaction at 100 vs 500 (measurement)", { timeout: 3_600_000 }, async () => {
  assert.ok(ADMIN_URL);
  const databaseName = `slock_online_gated_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    const testUrl = databaseUrlFor(ADMIN_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
    await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
    await setupPool.end();
    app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
    const db = getDb();
    const prefix = `gated-${randomUUID().slice(0, 8)}`;
    const people = await db.insert(users).values(Array.from({ length: SCALING_MEMBERS }, (_, index) => ({
      email: `${prefix}-${index}@slock.test`, name: `${prefix}-${index}`, displayName: `${prefix}-${index}`,
      passwordHash: "not-used", emailVerified: true, profileSetupCompletedAt: new Date(),
    }))).returning({ id: users.id });
    const [owner, ...members] = people;
    const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
    await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
    await db.insert(serverMembers).values(members.map((member) => ({ serverId: server.id, userId: member.id, role: "member" as const })));
    await db.insert(featureFlags).values({ key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "gated" }).onConflictDoNothing();
    await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });

    const stat = (values: number[], digits = 1) => `median ${median(values).toFixed(digits)} max ${Math.max(...values).toFixed(digits)}`;
    const report: string[] = [`gated online switch, local Postgres (not staging), ${SCALING_MEMBERS} members, ${SCALING_RUNS} runs each`];
    let runIndex = 0;
    const measure = async (label: string, shape: ScopeShape) => {
      const refusal: number[] = [];
      const switchTx: number[] = [];
      const verifyTransactions: number[] = [];
      const switchSteps = new Map<string, number[]>();
      setConversionScopeLimitsForTest({ subconversations: 100_000, messages: 1_000_000 });
      setOnlineGatedSwitchForTest(true);
      try {
        for (let run = 0; run < SCALING_RUNS; run += 1) {
          const channel = await seedShape(server.id, owner!.id, members.map((member) => member.id), `${prefix}-${label}-${runIndex++}`, shape);
          setOnlineMoveBudgetsLiftedForTest(true);
          const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner!.id });
          setOnlineMoveBudgetsLiftedForTest(false);
          let current = job;
          for (let pass = 0; pass < 10_000 && (current.phase === "online_prepare_threads" || current.phase === "online_move"); pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" }))!;
          assert.equal(current.phase, "online_moved", `${label}: moved`);
          let switchStartedAt = 0;
          const reports: Array<{ outcome: string; refusalMs: number; verifyTransactions: number }> = [];
          setOnlineDrainGateHooksForTest({ afterVerify: async () => { switchStartedAt = performance.now(); }, report: (r) => reports.push(r) });
          const thisSwitch = new Map<string, number>();
          setOnlineMoveSwitchStepObserverForTest((step, ms) => thisSwitch.set(step, (thisSwitch.get(step) ?? 0) + ms));
          const outcome = await finishOnlineMoveSwitch(job.id);
          const switchMs = performance.now() - switchStartedAt;
          setOnlineMoveSwitchStepObserverForTest(null);
          setOnlineDrainGateHooksForTest(null);
          assert.equal(outcome, "switched", `${label}: switched`);
          refusal.push(reports[0]!.refusalMs);
          verifyTransactions.push(reports[0]!.verifyTransactions);
          switchTx.push(switchMs);
          for (const [step, ms] of thisSwitch) switchSteps.set(step, [...switchSteps.get(step) ?? [], ms]);
          for (let pass = 0; pass < 10_000 && current.status === "running"; pass += 1) current = (await runOnlineMoveJob(job.id, { throttleMs: 0 }))!;
          assert.equal(current.status, "done", `${label}: cleaned up`);
        }
      } finally {
        setOnlineGatedSwitchForTest(null);
        setOnlineDrainGateHooksForTest(null);
        setOnlineMoveSwitchStepObserverForTest(null);
        setConversionScopeLimitsForTest(null);
        setOnlineMoveBudgetsLiftedForTest(false);
      }
      report.push(`${label}: ${shape.threads} threads + ${shape.taskConversations} task conversations, ${shapeTotalMessages(shape)} messages`);
      report.push(`  refusal window (gate commit to switch commit) ${stat(refusal)} ms; verify transactions ${stat(verifyTransactions, 0)}; switch transaction ${stat(switchTx)} ms`);
      report.push(`  switch steps (ms): ${[...switchSteps].map(([step, values]) => `${step} ${stat(values)}`).join("; ")}`);
      console.log(report.slice(-3).join(NL));
      return { refusal: median(refusal), switchTx: median(switchTx) };
    };
    const incident = await measure("incident", INCIDENT_SHAPE);
    const small = await measure("n100", { threads: 92, taskConversations: 8, rootMessages: 20, threadReplies: 50, taskReplies: 8 });
    const large = await measure("n500", { threads: 461, taskConversations: 39, rootMessages: 20, threadReplies: 50, taskReplies: 10 });
    report.push(`switch transaction n500 / n100: ${(large.switchTx / small.switchTx).toFixed(2)}`);
    console.log(report.join(NL));
    const out = process.env.ONLINE_MOVE_GATED_OUT_FILE;
    if (out) await writeFile(out, report.join(NL) + NL);
    assert.ok(incident.refusal < CHANNEL_WRITER_GATE_RETRY_MS, `the refusal window at the incident's size (${incident.refusal.toFixed(0)} ms) is under the writers' wait`);
    // Fixed cost: the switch's own transaction at 500 subconversations within noise of 100's (a few ms either way).
    assert.ok(large.switchTx < small.switchTx * 2 + 10, `the switch transaction does not grow with threads (${small.switchTx.toFixed(1)} vs ${large.switchTx.toFixed(1)} ms)`);
  } finally {
    if (app) await app.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});
