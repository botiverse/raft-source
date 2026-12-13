// The conversion's durable tasks (channelConversionTasks.ts): one task per
// job drives it to done through the recovery lane alone; slices defer by 0
// and jobs take turns; a deleted task stops its slice; a stale epoch is a
// no-op; the backfill gives a job left without one exactly one; the backoff
// after many slices is still the first failure's.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { channelConversionJobs, durableTasks, servers, users } from "../db/schema";
import { addHuman, createChannel } from "./channelService";
import { createServer as createServerService } from "./serverService";
import {
  CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE,
  failChannelConversionJobDriverExhausted,
  getChannelConversionJob,
  startChannelToJointConversion,
} from "./channelConversionService";
import { conversionJobRefusesWriters } from "./channelConversionFenceService";
import { conversionCommandId, runConversionCommand } from "./channelConversionCommandService";
import {
  backfillChannelConversionTasks,
  CHANNEL_CONVERSION_TASK_KIND,
  channelConversionDriverExhausted,
  channelConversionTaskSpec,
  createChannelConversionTaskRegistry,
  ensureChannelConversionTask,
  failExhaustedChannelConversionJobs,
  runChannelConversionTaskPass,
  startChannelConversionTaskLane,
  type ChannelConversionTaskDeps,
} from "./channelConversionTasks";
import { claimExpiredDurableTasks, durableTaskBackoffMs, enqueueDurableTask, runDurableTask } from "./durableTasks";

async function seedChannel(prefix: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `${prefix}-owner@slock.test`, name: `${prefix}-owner`, displayName: `${prefix}-owner`,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const channel = await createChannel(server.id, `${prefix}-room`, "convert me", "channel");
  await addHuman(channel.id, owner!.id);
  return { owner: owner!, server, channel };
}

/**
 * A fenced conversion (the phases a restored failed conversion's retry runs)
 * and its task, written in the start's transaction as its command writes them.
 */
async function startFenced(prefix: string) {
  const seeded = await seedChannel(prefix);
  const job = await getDb().transaction(async (tx) => {
    const started = await startChannelToJointConversion({
      serverId: seeded.server.id, sourceChannelId: seeded.channel.id, createdByUserId: seeded.owner.id, transaction: tx, mode: "fenced",
    });
    await ensureChannelConversionTask(tx, started.id);
    return started;
  });
  return { ...seeded, job };
}

function tasksOf(jobId: string) {
  return getDb().select().from(durableTasks).where(and(
    eq(durableTasks.kind, CHANNEL_CONVERSION_TASK_KIND),
    sql`${durableTasks.payload}->>'jobId' = ${jobId}`,
  ));
}

const quick = (overrides: Partial<ChannelConversionTaskDeps> = {}): ChannelConversionTaskDeps => ({
  rule: { maxSteps: 1, pacingMs: 0, deadline: () => performance.now() + 2_000 },
  onProgress: async () => {},
  ...overrides,
});

test("a job is driven to done by its durable task's lane alone (no worker pass), and its completion told once", async ({ db }) => {
  void db;
  // Started directly (no command): no task yet; the lane's startup backfill gives it one.
  const { owner, server, channel } = await seedChannel(`lane-${randomUUID().slice(0, 8)}`);
  const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id, mode: "fenced" });
  assert.equal((await tasksOf(job.id)).length, 0);
  const told: string[] = [];
  const lane = startChannelConversionTaskLane({ onProgress: async (receipt) => { if (receipt.id === job.id) told.push(receipt.status); } });
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const [task] = await tasksOf(job.id);
      if (task?.state === "succeeded") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    lane.stop();
  }
  const done = (await getChannelConversionJob(job.id))!;
  assert.equal(done.status, "done");
  assert.ok((done.progress as Record<string, unknown>).completionBroadcastAt, "the completion mark landed");
  assert.deepEqual(told.filter((status) => status === "done"), ["done"], "told done once");
  const tasks = await tasksOf(job.id);
  assert.deepEqual(tasks.map((task) => [task.state, task.lastError]), [["succeeded", null]]);
  assert.ok(tasks[0]!.attempts > 1, "several slices, each a claim");
  assert.equal(tasks[0]!.maxAttempts - tasks[0]!.attempts, channelConversionTaskSpec.maxAttempts - 1, "slices spent none of the budget");
});

test("a start writes one task in its transaction; slices defer by 0 and two jobs take turns", async ({ db }) => {
  void db;
  // The admin route's start (its command): an online move, with its one task.
  const seeded = await seedChannel(`rr-cmd-${randomUUID().slice(0, 8)}`);
  const online = await runConversionCommand({
    id: conversionCommandId(undefined), serverId: seeded.server.id, sourceChannelId: seeded.channel.id,
    requestedByUserId: seeded.owner.id, kind: "start",
  });
  assert.ok(online.phase.startsWith("online_"), online.phase);
  assert.deepEqual((await tasksOf(online.id)).map((task) => [task.payload, task.state]), [[{ jobId: online.id, epoch: online.conversionEpoch }, "open"]]);
  await getDb().delete(durableTasks).where(sql`${durableTasks.payload}->>'jobId' = ${online.id}`);
  const a = await startFenced(`rr-a-${randomUUID().slice(0, 8)}`);
  const b = await startFenced(`rr-b-${randomUUID().slice(0, 8)}`);
  for (const job of [a.job, b.job]) {
    const tasks = await tasksOf(job.id);
    assert.equal(tasks.length, 1);
    assert.deepEqual(tasks[0]!.payload, { jobId: job.id, epoch: job.conversionEpoch });
    assert.equal(tasks[0]!.state, "open");
  }
  const registry = createChannelConversionTaskRegistry(quick());
  const order: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry, limit: 1 });
    assert.ok(claim, `claim ${i}`);
    order.push((claim.task.payload as { jobId: string }).jobId);
    assert.equal(await runDurableTask(claim, registry), "deferred");
    const [task] = await getDb().select().from(durableTasks).where(eq(durableTasks.id, claim.task.id));
    assert.deepEqual([task!.state, task!.claimedBy, task!.lastError], ["open", null, "CONVERSION_SLICE"]);
    assert.ok(task!.leaseUntil.getTime() <= Date.now(), "due again at once (a 0 ms deferral)");
  }
  assert.deepEqual(order, [a.job.id, b.job.id, a.job.id, b.job.id, a.job.id, b.job.id], "round-robin by lease_until");
  // Each slice ran one phase of its own job.
  assert.notEqual((await getChannelConversionJob(a.job.id))!.phase, a.job.phase);
  assert.notEqual((await getChannelConversionJob(b.job.id))!.phase, b.job.phase);
});

test("a task deleted mid-slice stops the slice before its next step; a cancel ends the task after telling it", async ({ db }) => {
  void db;
  const { job } = await startFenced(`del-${randomUUID().slice(0, 8)}`);
  const [task] = await tasksOf(job.id);
  let steps = 0;
  const registry = createChannelConversionTaskRegistry(quick({
    rule: { maxSteps: 8, pacingMs: 0, deadline: () => performance.now() + 60_000 },
    onProgress: async () => {
      steps += 1;
      // An operator (or a cancel that drops it) deletes the row after the first step.
      if (steps === 1) await getDb().delete(durableTasks).where(eq(durableTasks.id, task!.id));
    },
  }));
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry, limit: 1 });
  assert.equal(claim!.task.id, task!.id);
  assert.equal(await runDurableTask(claim!, registry), "fenced", "the finish writes nothing");
  assert.equal(steps, 1, "no step after the lease extension failed");

  const other = await startFenced(`cancel-${randomUUID().slice(0, 8)}`);
  const canceled = await runConversionCommand({
    id: conversionCommandId(undefined), serverId: other.server.id, sourceChannelId: other.channel.id,
    requestedByUserId: other.owner.id, kind: "cancel", jobId: other.job.id,
  });
  assert.equal(canceled.status, "canceled");
  assert.equal((await tasksOf(other.job.id)).length, 1, "the cancel reuses the job's open task");
  const told: string[] = [];
  const cancelRegistry = createChannelConversionTaskRegistry(quick({ onProgress: async (receipt) => { told.push(receipt.status); } }));
  const [cancelClaim] = await claimExpiredDurableTasks({ workerId: "test", registry: cancelRegistry, limit: 1 });
  assert.equal(await runDurableTask(cancelClaim!, cancelRegistry), "succeeded");
  assert.deepEqual(told, ["canceled"]);
  assert.equal((await tasksOf(other.job.id))[0]!.state, "succeeded");
});

test("a task of another epoch is a no-op success", async ({ db }) => {
  void db;
  const { job } = await startFenced(`epoch-${randomUUID().slice(0, 8)}`);
  await getDb().delete(durableTasks).where(eq(durableTasks.kind, CHANNEL_CONVERSION_TASK_KIND));
  const stale = await enqueueDurableTask(getDb(), { definition: channelConversionTaskSpec, payload: { jobId: job.id, epoch: randomUUID() } });
  let told = 0;
  const registry = createChannelConversionTaskRegistry(quick({ onProgress: async () => { told += 1; } }));
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry, limit: 1 });
  assert.equal(claim!.task.id, stale.id);
  assert.equal(await runDurableTask(claim!, registry), "succeeded");
  assert.equal(told, 0);
  const after = (await getChannelConversionJob(job.id))!;
  assert.deepEqual([after.status, after.phase, after.updatedAt.getTime()], [job.status, job.phase, job.updatedAt.getTime()], "the job untouched");
});

test("the backfill gives a running job left without a task exactly one, and is idempotent", async ({ db }) => {
  void db;
  const { owner, server, channel } = await seedChannel(`backfill-${randomUUID().slice(0, 8)}`);
  // As an older release (or a deploy mid-conversion) leaves it: a running job, no task.
  const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id, mode: "fenced" });
  await getDb().update(channelConversionJobs).set({ status: "running" }).where(eq(channelConversionJobs.id, job.id));
  assert.equal((await tasksOf(job.id)).length, 0);
  assert.ok(await backfillChannelConversionTasks() >= 1);
  assert.equal(await backfillChannelConversionTasks(), 0, "a second backfill writes nothing");
  assert.equal(await getDb().transaction((tx) => ensureChannelConversionTask(tx, job.id)), false, "nor does a start's ensure");
  const tasks = await tasksOf(job.id);
  assert.equal(tasks.length, 1);
  assert.deepEqual([tasks[0]!.state, tasks[0]!.payload], ["open", { jobId: job.id, epoch: job.conversionEpoch }]);
  // Left for an operator: not re-armed by the backfill (deleting the row is).
  await getDb().update(durableTasks).set({ state: "needs_attention" }).where(eq(durableTasks.id, tasks[0]!.id));
  assert.equal(await backfillChannelConversionTasks(), 0);
  await getDb().delete(durableTasks).where(eq(durableTasks.id, tasks[0]!.id));
  assert.equal(await backfillChannelConversionTasks(), 1);
  // A job with nothing left (done and told) gets none.
  await getDb().delete(durableTasks).where(eq(durableTasks.kind, CHANNEL_CONVERSION_TASK_KIND));
  await getDb().update(channelConversionJobs).set({
    status: "done", progress: sql`${channelConversionJobs.progress} || jsonb_build_object('completionBroadcastAt', now())`,
  }).where(eq(channelConversionJobs.id, job.id));
  assert.equal(await backfillChannelConversionTasks(), 0);
});

test("after many slices a failure backs off as a first failure, not graphile's hours", async ({ db }) => {
  void db;
  const { job } = await startFenced(`backoff-${randomUUID().slice(0, 8)}`);
  // A failed job not told yet, and no broadcaster: every slice has nothing to do and defers.
  await getDb().update(channelConversionJobs).set({ status: "failed" }).where(eq(channelConversionJobs.id, job.id));
  const idle = createChannelConversionTaskRegistry(quick({ onProgress: undefined }));
  for (let slice = 0; slice < 30; slice += 1) {
    const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry: idle, limit: 1 });
    assert.equal(await runDurableTask(claim!, idle), "deferred");
  }
  // Then its broadcast throws: a real failure, the first.
  const failing = createChannelConversionTaskRegistry(quick({ onProgress: async () => { throw new Error("broadcast failed"); } }));
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry: failing, limit: 1 });
  assert.equal(claim!.attempt, 32, "the enqueue's attempt, 30 slices, this one");
  const before = Date.now();
  assert.equal(await runDurableTask(claim!, failing), "retry");
  const [task] = await tasksOf(job.id);
  const backoff = task!.leaseUntil.getTime() - before;
  assert.ok(backoff >= durableTaskBackoffMs(1) - 1_000 && backoff <= durableTaskBackoffMs(1) + 1_000,
    `backoff ${backoff} ms is the first failure's (${durableTaskBackoffMs(1)} ms), not exp(min(32, 10)) s`);
  assert.equal(task!.maxAttempts - task!.attempts, channelConversionTaskSpec.maxAttempts - 1, "one real failure spent");
});

test("a step that outlasts the lease extends it while it runs: no second claim, and no attempt spent", async ({ db }) => {
  void db;
  const { job } = await startFenced(`lease-${randomUUID().slice(0, 8)}`);
  const [task] = await tasksOf(job.id);
  let claimedMeanwhile: unknown[] | null = null;
  let originalLease = 0;
  const registry = createChannelConversionTaskRegistry(quick({
    heartbeatMs: 20,
    onProgress: async () => {
      // The step runs on; a few heartbeats pass.
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Another replica looks once the claim's own lease has run out (as a 30 s+ phase would see it).
      claimedMeanwhile = await claimExpiredDurableTasks({
        workerId: "other", registry, limit: 1, now: new Date(originalLease + 1),
      });
    },
  }));
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry, limit: 1 });
  assert.equal(claim!.task.id, task!.id);
  originalLease = claim!.task.leaseUntil.getTime();
  assert.equal(await runDurableTask(claim!, registry), "deferred");
  assert.deepEqual(claimedMeanwhile, [], "the heartbeat moved the lease past the claim's own");
  const [after] = await tasksOf(job.id);
  assert.equal(after!.maxAttempts - after!.attempts, task!.maxAttempts - task!.attempts, "no attempt spent: the budget left is the enqueue's");
});

// ── A driver that ran out (#wg-rbac:#114, Tenny e14ebb5c / cbc0d27f) ──

/** Its task's last attempt, then a real failure: needs_attention, as the framework leaves it. */
async function exhaustByFailure(jobId: string) {
  const [task] = await tasksOf(jobId);
  await getDb().update(durableTasks).set({ attempts: task!.maxAttempts - 1 }).where(eq(durableTasks.id, task!.id));
  const failing = createChannelConversionTaskRegistry(quick({ onProgress: async () => { throw new Error("kept failing"); } }));
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry: failing, limit: 1 });
  assert.equal(claim!.task.id, task!.id);
  assert.equal(await runDurableTask(claim!, failing), "needs_attention");
}

/** Its task's last attempt claimed, and its lease ran out (a crashed replica): needs_attention at the next claim. */
async function exhaustByLeaseExpiry(jobId: string) {
  const [task] = await tasksOf(jobId);
  await getDb().update(durableTasks).set({ attempts: task!.maxAttempts, claimedBy: "crashed", leaseUntil: new Date(Date.now() - 1_000) })
    .where(eq(durableTasks.id, task!.id));
  assert.deepEqual(await claimExpiredDurableTasks({ workerId: "test", registry: createChannelConversionTaskRegistry(quick()), limit: 1 }), []);
  assert.equal((await tasksOf(jobId))[0]!.state, "needs_attention");
}

/** Retry as the route does (its command writes the job a new task). */
async function retryByCommand(owner: { id: string }, serverId: string, sourceChannelId: string, jobId: string) {
  return runConversionCommand({ id: conversionCommandId(undefined), serverId, sourceChannelId, requestedByUserId: owner.id, kind: "retry", jobId });
}

async function driveUntil(jobId: string, done: (job: NonNullable<Awaited<ReturnType<typeof getChannelConversionJob>>>) => boolean) {
  for (let pass = 0; pass < 60; pass += 1) {
    const job = (await getChannelConversionJob(jobId))!;
    if (done(job)) return job;
    await runChannelConversionTaskPass({ deadline: performance.now() + 2_000, onProgress: async () => {} });
  }
  throw new Error("the job never got there");
}

for (const exhaust of [
  { label: "a real failure on its last attempt", run: exhaustByFailure },
  { label: "its lease expiring on its last attempt", run: exhaustByLeaseExpiry },
] as const) {
  test(`a fenced job whose task ran out by ${exhaust.label} ends failed (driver_exhausted, fence kept), is told, and Retry drives it to done`, async ({ db }) => {
    void db;
    const { job, owner, server, channel } = await startFenced(`exh-${randomUUID().slice(0, 8)}`);
    await exhaust.run(job.id);
    assert.ok(await channelConversionDriverExhausted(getDb(), (await getChannelConversionJob(job.id))!));
    assert.equal(await failExhaustedChannelConversionJobs(), 1);
    const failed = (await getChannelConversionJob(job.id))!;
    const progress = failed.progress as Record<string, unknown>;
    assert.deepEqual([failed.status, progress.errorCode, progress.sourceLock], ["failed", CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE, "retained"]);
    assert.match(failed.error ?? "", /Retry to finish the conversion, or cancel it to restore the original channel/);
    assert.equal(conversionJobRefusesWriters(failed), true, "the fence stays: nothing ran back on its own");
    // Its failure is told by a new task (open); a second sweep finds nothing.
    assert.deepEqual((await tasksOf(job.id)).map((task) => task.state).sort(), ["needs_attention", "open"]);
    assert.equal(await failExhaustedChannelConversionJobs(), 0);
    await driveUntil(job.id, (current) => Boolean((current.progress as Record<string, unknown>).completionBroadcastAt));
    // Retry re-arms it (an open task beside the old one) and it runs to done.
    await retryByCommand(owner, server.id, channel.id, job.id);
    const done = await driveUntil(job.id, (current) => current.status === "done");
    assert.equal(done.status, "done");
  });
}

test("an online move whose task ran out ends failed and not restored (writers refused, nothing run back), and Retry runs it back", async ({ db }) => {
  void db;
  const { owner, server, channel } = await seedChannel(`exh-online-${randomUUID().slice(0, 8)}`);
  const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id, mode: "online" });
  assert.equal(job.phase, "online_prepare_threads");
  await getDb().transaction((tx) => ensureChannelConversionTask(tx, job.id));
  // Exhausted before any slice ran (a slice would finish so small a move at once).
  await exhaustByLeaseExpiry(job.id);
  assert.equal(await failExhaustedChannelConversionJobs(), 1);
  const failed = (await getChannelConversionJob(job.id))!;
  const progress = failed.progress as Record<string, unknown>;
  assert.deepEqual([failed.status, failed.phase, progress.errorCode, progress.errorPhase], ["failed", "online_cancel", CHANNEL_CONVERSION_DRIVER_EXHAUSTED_CODE, "online_prepare_threads"]);
  assert.notEqual(progress.rollbackState, "restored");
  assert.equal(conversionJobRefusesWriters(failed), true);
  await driveUntil(job.id, (current) => Boolean((current.progress as Record<string, unknown>).completionBroadcastAt));
  assert.equal((await getChannelConversionJob(job.id))!.phase, "online_cancel", "telling it ran nothing back");
  await retryByCommand(owner, server.id, channel.id, job.id);
  const restored = await driveUntil(job.id, (current) => current.status !== "running");
  assert.deepEqual([restored.status, (restored.progress as Record<string, unknown>).rollbackState], ["failed", "restored"]);
});

test("re-checked under the lock: a job re-armed after the sweep read it (a Retry) is left alone", async ({ db }) => {
  void db;
  const { job } = await startFenced(`exh-race-${randomUUID().slice(0, 8)}`);
  await exhaustByFailure(job.id);
  const before = (await getChannelConversionJob(job.id))!;
  // Another replica's sweep read it as exhausted; meanwhile an open task was written for its epoch.
  await getDb().transaction((tx) => ensureChannelConversionTask(tx, job.id));
  assert.equal(await failChannelConversionJobDriverExhausted(job.id, (tx, current) => channelConversionDriverExhausted(tx, current)), "skipped");
  const after = (await getChannelConversionJob(job.id))!;
  assert.deepEqual([after.status, after.phase, after.updatedAt.getTime()], [before.status, before.phase, before.updatedAt.getTime()]);
});

test("a finished job whose telling ran out has it given up, once", async ({ db }) => {
  void db;
  const { job } = await startFenced(`exh-told-${randomUUID().slice(0, 8)}`);
  await getDb().update(channelConversionJobs).set({ status: "failed" }).where(eq(channelConversionJobs.id, job.id));
  await exhaustByFailure(job.id);
  // As the lane runs it: on a timer, outside any request span; the event must
  // still be recorded (the process default tracer), or the alert never fires.
  const sink = new MemoryTraceSink();
  setDefaultTraceTracer(new BasicTracer({ sink }));
  try {
    assert.equal(await failExhaustedChannelConversionJobs(), 1);
  } finally {
    setDefaultTraceTracer(null);
  }
  const events = sink.getAllLogEvents().map((event) => ({ name: event.name, attrs: event.attrs as Record<string, unknown> | undefined }));
  const after = (await getChannelConversionJob(job.id))!;
  assert.ok((after.progress as Record<string, unknown>).completionBroadcastAt, "given up: nothing left to drive");
  // The alert's event (AndyLok, #proj-o11y:2dbcf284): job, phase, outcome and the spent task's error category.
  const exhausted = events.find((event) => event.name === "server.channel_conversion.driver_exhausted");
  assert.deepEqual(exhausted?.attrs, { job_id: job.id, channel_id: job.sourceChannelId, phase: after.phase, status: "failed", outcome: "telling_given_up", last_error: "ERROR_Error" });
  assert.equal(await failExhaustedChannelConversionJobs(), 0);
  assert.equal(await backfillChannelConversionTasks(), 0);
});

test("events a slice emits are recorded with no request span: the lane's tracer gives each run its own span", async ({ db }) => {
  void db;
  // As the lane runs a slice (startDurableTaskRecovery with serverTracer.tracer):
  // no request around it, only server.durable_task.run. The fenced step's job
  // event (and the online mover's batch events, the same addTraceEvent) land on that span.
  const { job } = await startFenced(`span-${randomUUID().slice(0, 8)}`);
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const registry = createChannelConversionTaskRegistry(quick());
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry, limit: 1 });
  await runDurableTask(claim!, registry, { tracer });
  const run = sink.getAllSpans().find((span) => span.name === "server.durable_task.run");
  assert.ok(run, "the run's span was recorded");
  const event = run.events.find((candidate) => candidate.name === "server.channel_conversion_worker.job");
  assert.ok(event, `the step's event is on it: ${run.events.map((candidate) => candidate.name).join(",")}`);
  assert.equal(event.attrs?.phase, job.phase);
});
