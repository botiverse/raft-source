import { primaryJobReady } from "../db/primaryAvailability";
// The channel → joint conversion's scheduling (RFC 073 durable tasks; design
// #wg-rbac:#114). channel_conversion_jobs keeps the business state (phase,
// progress, epoch); a durable task `channel_conversion.drive` per job, payload
// { jobId, epoch }, decides when it runs. The handler reads the job's phase
// and dispatches to the same steps the conversion worker pass ran: a fenced
// job's next phase (runChannelConversionJob, maxPhases 1), an online move's
// batches, switch or cleanup (runOnlineMoveJob), a finished job's completion
// broadcast. The task ends (succeeded) once the job needs nothing more:
// done / canceled / failed and broadcast. A failed job is not retried by its
// task (as before): Retry, Cancel and Start re-arm it, and their transaction
// writes a task (ensureChannelConversionTask) if none is open for the epoch.
//
// A run is a slice: steps until ONLINE_MOVE_WORKER_PASS_MS or
// CHANNEL_CONVERSION_SLICE_MAX_STEPS, each followed by the old worker loop's
// 500 ms pause (so a job's cadence, and its busy count, run as before) and a
// lease extension (false: the task was deleted or claimed elsewhere, stop).
// Then DurableTaskDeferral(0): due again at once, behind every task due
// earlier (the claim orders by lease_until), so jobs take turns.
//
// Its own lane on every replica (startChannelConversionTaskLane, server.ts):
// a recovery loop every ~5 s, woken right after a command or a connect's
// reservation committed (wakeChannelConversionTasks), plus a backfill every
// 60 s (and at startup) giving every job that needs driving one open task:
// jobs an older release (or a deploy mid-conversion) left without one.
// Concurrency: the claim gives a task to one replica at a time; a job's steps
// keep their per-source try-locks and epoch/revision guards (a task can run
// twice, and requests still run a first batch or a retry inline).
import { hostname } from "node:os";
import { and, eq, sql } from "drizzle-orm";
import { clearClockInterval, setClockInterval, type TraceAttributes, type Tracer } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { channelConversionJobs, durableTasks } from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { traceIdentityHash } from "../tracing/traceIdentity";
import {
  claimExpiredDurableTasks,
  DurableTaskDeferral,
  DurableTaskPermanentError,
  DurableTaskRegistry,
  durableTaskKind,
  enqueueDurableTask,
  runDurableTask,
  startDurableTaskRecovery,
  type DurableTaskContext,
  type DurableTaskDefinition,
  type DurableTaskSpec,
} from "./durableTasks";
import {
  failChannelConversionJobDriverExhausted,
  getChannelConversionJob,
  runChannelConversionJob,
  runOnlineMoveJob,
  type ChannelConversionPhaseAttempt,
} from "./channelConversionService";
import { isOnlineMovePhase, ONLINE_MOVE_ROUTED_PHASES } from "./channelConversionReadScope";

type ConversionReceipt = Awaited<ReturnType<typeof runChannelConversionJob>>;

export const CHANNEL_CONVERSION_TASK_KIND = durableTaskKind("channel_conversion.drive");
export interface ChannelConversionTaskPayload { jobId: string; epoch: string }

/** How long a slice drives a job: what one worker pass gave the online moves. */
export const ONLINE_MOVE_WORKER_PASS_MS = 2_000;
/** The most steps (fenced phases, online runs) in one slice. */
export const CHANNEL_CONVERSION_SLICE_MAX_STEPS = 8;
/** The pause after every step: the old worker loop's gap between passes. */
export const CHANNEL_CONVERSION_SLICE_PACING_MS = 500;
/** Covers a step (a phase or the switch: seconds) plus the pause. */
export const CHANNEL_CONVERSION_TASK_LEASE_MS = 30_000;
/** Real failures (a step throwing), all the task's life; deferrals never count. */
export const CHANNEL_CONVERSION_TASK_MAX_ATTEMPTS = 20;
export const CHANNEL_CONVERSION_LANE_INTERVAL_MS = 5_000;
export const CHANNEL_CONVERSION_LANE_MAINTENANCE_MS = 60_000;
export const CHANNEL_CONVERSION_BACKFILL_INTERVAL_MS = 60_000;

const JOB_EVENT = "server.channel_conversion_worker.job";
const TERMINAL = ["done", "canceled", "failed"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const channelConversionTaskSpec: DurableTaskSpec<ChannelConversionTaskPayload> = {
  kind: CHANNEL_CONVERSION_TASK_KIND,
  payloadVersion: 1,
  leaseMs: CHANNEL_CONVERSION_TASK_LEASE_MS,
  maxAttempts: CHANNEL_CONVERSION_TASK_MAX_ATTEMPTS,
  decode(payload, version) {
    if (version !== 1 || typeof payload !== "object" || payload === null) throw new DurableTaskPermanentError("CHANNEL_CONVERSION_TASK_PAYLOAD_INVALID");
    const { jobId, epoch } = payload as Record<string, unknown>;
    if (typeof jobId !== "string" || !UUID_RE.test(jobId) || typeof epoch !== "string" || !UUID_RE.test(epoch)) {
      throw new DurableTaskPermanentError("CHANNEL_CONVERSION_TASK_PAYLOAD_INVALID");
    }
    return { jobId, epoch };
  },
};

type JobDrivingState = { status: string; phase: string; progress: unknown };

function completionBroadcast(progress: unknown): boolean {
  return typeof progress === "object" && progress !== null && (progress as Record<string, unknown>).completionBroadcastAt != null;
}

/**
 * Whether a job still has work for its driver, the old worker pass's two
 * queries as one predicate: a fenced job pending or running; an online move
 * (or the cleanup after its switch) running; a finished job (done, canceled,
 * failed) whose completion was not broadcast yet.
 */
export function conversionJobNeedsDriving(job: JobDrivingState): boolean {
  if ((TERMINAL as readonly string[]).includes(job.status)) return !completionBroadcast(job.progress);
  if (isOnlineMovePhase(job.phase) || job.phase === "online_switched") return job.status === "running";
  return job.status === "pending" || job.status === "running";
}

const NEEDS_DRIVING_SQL = sql`(
  (${channelConversionJobs.status} IN ('pending', 'running') AND ${channelConversionJobs.phase} NOT IN (${sql.join([...ONLINE_MOVE_ROUTED_PHASES, "online_switched"].map((phase) => sql`${phase}`), sql`, `)}))
  OR (${channelConversionJobs.status} = 'running' AND ${channelConversionJobs.phase} IN (${sql.join([...ONLINE_MOVE_ROUTED_PHASES, "online_switched"].map((phase) => sql`${phase}`), sql`, `)}))
  OR (${channelConversionJobs.status} IN ('done', 'canceled', 'failed') AND ${channelConversionJobs.progress}->>'completionBroadcastAt' IS NULL)
)`;

/**
 * In the caller's transaction (a start, retry or cancel, which hold the
 * conversion lock; or the backfill): the job, if it needs driving, gets a
 * task for its current epoch unless one is open already (or, with
 * `countNeedsAttention`, waiting for an operator). One per job: serialized on
 * a per-job advisory lock. True when it wrote one: wake the lane after the commit.
 */
export async function ensureChannelConversionTask(
  executor: DatabaseExecutor,
  jobId: string,
  options: { countNeedsAttention?: boolean } = {},
): Promise<boolean> {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`channel-conversion-task:${jobId}`}, 0))`);
  const [job] = await executor.select({
    status: channelConversionJobs.status, phase: channelConversionJobs.phase,
    progress: channelConversionJobs.progress, conversionEpoch: channelConversionJobs.conversionEpoch,
  }).from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId)).limit(1);
  if (!job || !conversionJobNeedsDriving(job)) return false;
  const states = options.countNeedsAttention ? sql`('open', 'needs_attention')` : sql`('open')`;
  const [existing] = await executor.select({ id: durableTasks.id }).from(durableTasks).where(and(
    eq(durableTasks.kind, CHANNEL_CONVERSION_TASK_KIND),
    sql`${durableTasks.state} IN ${states}`,
    sql`${durableTasks.payload}->>'jobId' = ${jobId}`,
    sql`${durableTasks.payload}->>'epoch' = ${job.conversionEpoch}`,
  )).limit(1);
  if (existing) return false;
  await enqueueDurableTask(executor, { definition: channelConversionTaskSpec, payload: { jobId, epoch: job.conversionEpoch } });
  return true;
}

/**
 * Every job that needs driving and has no task for its epoch (open, or left
 * for an operator: needs_attention is not re-armed here; deleting that row
 * is) gets one. Idempotent. Returns how many it wrote.
 */
export async function backfillChannelConversionTasks(limit = 100): Promise<number> {
  const db = getDb();
  const candidates = await db.select({ id: channelConversionJobs.id }).from(channelConversionJobs)
    .where(and(NEEDS_DRIVING_SQL, sql`NOT EXISTS (
      SELECT 1 FROM ${durableTasks} task
       WHERE task.kind = ${CHANNEL_CONVERSION_TASK_KIND}
         AND task.state IN ('open', 'needs_attention')
         AND task.payload->>'jobId' = ${channelConversionJobs.id}::text
         AND task.payload->>'epoch' = ${channelConversionJobs.conversionEpoch}::text
    )`))
    .orderBy(channelConversionJobs.updatedAt).limit(limit);
  let created = 0;
  for (const { id } of candidates) {
    if (await db.transaction((tx) => ensureChannelConversionTask(tx, id, { countNeedsAttention: true }))) created += 1;
  }
  return created;
}

/**
 * Whether the job's driver ran out (#wg-rbac:#114), and its last error: it still needs driving,
 * a task for its epoch waits for an operator (needs_attention: its attempts
 * spent, by real failures or a lease expiring on the last one), and none is
 * open. Read in the caller's transaction (under the conversion lock: a Retry
 * that re-armed the job meanwhile has an open task).
 */
export async function channelConversionDriverExhausted(
  executor: DatabaseExecutor,
  job: JobDrivingState & { id: string; conversionEpoch: string },
): Promise<{ lastError: string | null } | null> {
  if (!conversionJobNeedsDriving(job)) return null;
  const tasks = await executor.select({ state: durableTasks.state, lastError: durableTasks.lastError }).from(durableTasks).where(and(
    eq(durableTasks.kind, CHANNEL_CONVERSION_TASK_KIND),
    sql`${durableTasks.state} IN ('open', 'needs_attention')`,
    sql`${durableTasks.payload}->>'jobId' = ${job.id}`,
    sql`${durableTasks.payload}->>'epoch' = ${job.conversionEpoch}`,
  ));
  const spent = tasks.find((task) => task.state === "needs_attention");
  return spent && !tasks.some((task) => task.state === "open") ? { lastError: spent.lastError } : null;
}

/**
 * Every job whose driver ran out is failed (failChannelConversionJobDriverExhausted),
 * so it does not stay `running` with nothing driving it. Each one re-checked
 * under its conversion lock; a held lock leaves it for the next sweep. A
 * failed job gets a new task for telling its failure (the receipt, Retry);
 * if that telling runs out too, the next sweep gives it up. Returns how many
 * it ended (wake the lane).
 */
export async function failExhaustedChannelConversionJobs(limit = 100): Promise<number> {
  const candidates = await getDb().select({ id: channelConversionJobs.id }).from(channelConversionJobs)
    .where(and(NEEDS_DRIVING_SQL, sql`EXISTS (
      SELECT 1 FROM ${durableTasks} task
       WHERE task.kind = ${CHANNEL_CONVERSION_TASK_KIND}
         AND task.state = 'needs_attention'
         AND task.payload->>'jobId' = ${channelConversionJobs.id}::text
         AND task.payload->>'epoch' = ${channelConversionJobs.conversionEpoch}::text
    )`, sql`NOT EXISTS (
      SELECT 1 FROM ${durableTasks} task
       WHERE task.kind = ${CHANNEL_CONVERSION_TASK_KIND}
         AND task.state = 'open'
         AND task.payload->>'jobId' = ${channelConversionJobs.id}::text
         AND task.payload->>'epoch' = ${channelConversionJobs.conversionEpoch}::text
    )`))
    .orderBy(channelConversionJobs.updatedAt).limit(limit);
  let ended = 0;
  for (const { id } of candidates) {
    const outcome = await failChannelConversionJobDriverExhausted(id, (tx, job) => channelConversionDriverExhausted(tx, job));
    // A failed job is told as any other (its receipt's state, the Retry): a new task drives that alone.
    if (outcome === "failed") await getDb().transaction((tx) => ensureChannelConversionTask(tx, id));
    if (outcome === "failed" || outcome === "telling_given_up") ended += 1;
  }
  return ended;
}

// ── The slice ──

export interface ChannelConversionSliceRule {
  maxSteps: number;
  pacingMs: number;
  /** When the slice's online runs must stop (performance.now() scale), read at its start. */
  deadline(): number;
}

export interface ChannelConversionTaskDeps {
  /** After each step, with the job (server.ts: its realtime cutover, state or completion broadcast). */
  onProgress?: (job: ConversionReceipt) => Promise<void>;
  rule: ChannelConversionSliceRule;
  /** Where a fenced step's server.channel_conversion_worker.job event goes; default the current span (the task run's). */
  traceJob?: (attrs: TraceAttributes) => void;
  /** After every slice; `changed`: the job's status or phase moved (server.ts wakes the connect loop). */
  onSliceEnd?: (changed: boolean) => void;
  /** How often a running step extends the lease; default a third of it (tests shorten it). */
  heartbeatMs?: number;
}

export const CHANNEL_CONVERSION_LANE_RULE: ChannelConversionSliceRule = {
  maxSteps: CHANNEL_CONVERSION_SLICE_MAX_STEPS,
  pacingMs: CHANNEL_CONVERSION_SLICE_PACING_MS,
  deadline: () => performance.now() + ONLINE_MOVE_WORKER_PASS_MS,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A finished job told once: mark only the job we broadcast. A retry keeps
 * the epoch (unless it rolled back) and can fail again, so status + epoch
 * alone could mark a newer failure nobody was told about; updated_at tells
 * them apart. Compare at the JS Date's millisecond precision: the column
 * keeps microseconds (a row default or SQL now()), and an exact match
 * against the truncated Date never lands, so every pass re-broadcast the job
 * forever (2026-11-19 incident).
 */
async function markCompletionBroadcast(job: ConversionReceipt): Promise<void> {
  await getDb().update(channelConversionJobs).set({
    progress: sql`${channelConversionJobs.progress} || jsonb_build_object('completionBroadcastAt', now())`,
  }).where(and(
    eq(channelConversionJobs.id, job.id),
    eq(channelConversionJobs.conversionEpoch, job.conversionEpoch),
    eq(channelConversionJobs.status, job.status),
    sql`date_trunc('milliseconds', ${channelConversionJobs.updatedAt}) = ${job.updatedAt.toISOString()}::timestamptz`,
  ));
}

const isTerminal = (status: string) => (TERMINAL as readonly string[]).includes(status);

/** One step on the job, as the old worker pass ran it. */
async function runStep(job: ConversionReceipt, deadline: number, leaseHeld: () => boolean, deps: ChannelConversionTaskDeps): Promise<void> {
  const { onProgress } = deps;
  if (isTerminal(job.status)) {
    // Told without a broadcaster never: the old pass marked only when it broadcast.
    if (!onProgress) return;
    await onProgress(job);
    await markCompletionBroadcast(job);
    return;
  }
  if (isOnlineMovePhase(job.phase) || job.phase === "online_switched") {
    // The online moves' share of the slice (a worker pass: shared by its jobs).
    const left = deadline - performance.now();
    if (left <= 0) return;
    // The slice's heartbeat keeps the lease; a lost one stops the run before its next batch.
    const moved = await runOnlineMoveJob(job.id, { maxMs: left, beforeBatch: async () => leaseHeld() });
    if (moved && onProgress) await onProgress(moved);
    return;
  }
  let attempt: ChannelConversionPhaseAttempt | null = null;
  const ran = await runChannelConversionJob(job.id, { maxPhases: 1, onPhaseAttempt: (value) => { attempt = value; } });
  const attempted = attempt as ChannelConversionPhaseAttempt | null;
  if (attempted) {
    const jobIdHash = traceIdentityHash("job_id_hash", ran.id);
    const attrs = {
      phase: attempted.phase,
      ...(jobIdHash ? { job_id_hash: jobIdHash } : {}),
      lock_acquired: attempted.lockAcquired ? true : "busy",
    };
    if (deps.traceJob) deps.traceJob(attrs);
    else addTraceEvent(JOB_EVENT, attrs);
    // Another replica (or a request) is running it: nothing changed here.
    if (!attempted.lockAcquired) return;
  }
  await onProgress?.(ran);
  if (isTerminal(ran.status) && onProgress) await markCompletionBroadcast(ran);
}

/** The task's run: steps until the job needs nothing (succeeded) or the slice is over (deferred). */
export async function driveChannelConversionSlice(
  payload: ChannelConversionTaskPayload,
  context: DurableTaskContext,
  deps: ChannelConversionTaskDeps,
): Promise<void> {
  const deadline = deps.rule.deadline();
  let job = await getChannelConversionJob(payload.jobId);
  const first = job ? `${job.status}:${job.phase}` : null;
  let last = first;
  try {
    for (let steps = 0; ;) {
      // Gone, re-armed under another epoch (its own task drives it), or nothing left to do: this task is over.
      if (!job || job.conversionEpoch !== payload.epoch || !conversionJobNeedsDriving(job)) return;
      // A step (a fenced phase: one long transaction; the switch) can outrun the lease. A timer
      // extends it on its own connection while the step runs, so no other replica claims the task
      // meanwhile (a claim spends an attempt; its busy slice defers). A failed extension can't stop
      // the step's transaction: the online mover stops before its next batch, the check below the slice.
      let leaseLost = false;
      const heartbeat = setClockInterval(() => {
        void context.extendLease().then((held) => { if (!held) leaseLost = true; }, () => {});
      }, deps.heartbeatMs ?? Math.floor(channelConversionTaskSpec.leaseMs / 3));
      try {
        await runStep(job, deadline, () => !leaseLost, deps);
      } finally {
        clearClockInterval(heartbeat);
      }
      steps += 1;
      job = await getChannelConversionJob(payload.jobId);
      last = job ? `${job.status}:${job.phase}` : null;
      if (!job || job.conversionEpoch !== payload.epoch || !conversionJobNeedsDriving(job)) return;
      if (deps.rule.pacingMs > 0) await sleep(deps.rule.pacingMs);
      // Deleted or claimed elsewhere meanwhile: stop before the next step (the finish writes nothing).
      if (!(await context.extendLease()) || leaseLost) return;
      if (steps >= deps.rule.maxSteps || performance.now() >= deadline) throw new DurableTaskDeferral(0, "CONVERSION_SLICE");
    }
  } finally {
    deps.onSliceEnd?.(last !== first);
  }
}

export function channelConversionTaskDefinition(deps: ChannelConversionTaskDeps): DurableTaskDefinition<ChannelConversionTaskPayload> {
  return { ...channelConversionTaskSpec, handle: (payload, context) => driveChannelConversionSlice(payload, context, deps) };
}

export function createChannelConversionTaskRegistry(deps: ChannelConversionTaskDeps): DurableTaskRegistry {
  return new DurableTaskRegistry().register(channelConversionTaskDefinition(deps));
}

// ── The lane ──

let activeLane: { wake(): void } | null = null;

/** After a commit that may have written a conversion task: this replica's lane claims now, not at its next tick. */
export function wakeChannelConversionTasks(): void {
  activeLane?.wake();
}

export function startChannelConversionTaskLane(input: {
  onProgress: (job: ConversionReceipt) => Promise<void>;
  tracer?: Tracer;
  onSliceEnd?: (changed: boolean) => void;
}): { stop(): void; wake(): void } {
  const registry = createChannelConversionTaskRegistry({ onProgress: input.onProgress, onSliceEnd: input.onSliceEnd, rule: CHANNEL_CONVERSION_LANE_RULE });
  // Always on, as the other registered lanes.
  const recovery = startDurableTaskRecovery({
    registry, tracer: input.tracer, enabled: true,
    intervalMs: CHANNEL_CONVERSION_LANE_INTERVAL_MS, maintenanceIntervalMs: CHANNEL_CONVERSION_LANE_MAINTENANCE_MS,
  });
  let backfilling = false;
  const ready = primaryJobReady();
  const backfill = async () => {
    if (!ready()) return;
    if (backfilling) return;
    backfilling = true;
    try {
      const armed = await backfillChannelConversionTasks();
      const ended = await failExhaustedChannelConversionJobs();
      if (armed + ended > 0) recovery.wake();
    } catch (error) {
      console.error("[ChannelConversionTasks] backfill failed", error);
    } finally {
      backfilling = false;
    }
  };
  const timer = setClockInterval(() => void backfill(), CHANNEL_CONVERSION_BACKFILL_INTERVAL_MS);
  if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
  void backfill();
  const lane = { wake: () => recovery.wake() };
  activeLane = lane;
  return {
    stop() {
      clearInterval(timer as ReturnType<typeof setInterval>);
      recovery.stop();
      if (activeLane === lane) activeLane = null;
    },
    wake: lane.wake,
  };
}

/**
 * One pass over the conversion tasks due now, each run once (tests and the
 * whole-pass helper runChannelConversionWorkerPass): the backfill first, then
 * the due tasks claimed together and run one after another, each slice a
 * worker pass's share (one fenced phase; the online moves sharing `deadline`).
 */
export async function runChannelConversionTaskPass(input: {
  onProgress?: (job: ConversionReceipt) => Promise<void>;
  traceJob?: (attrs: TraceAttributes) => void;
  deadline: number;
  limit?: number;
}): Promise<number> {
  await backfillChannelConversionTasks();
  await failExhaustedChannelConversionJobs();
  const registry = createChannelConversionTaskRegistry({
    onProgress: input.onProgress,
    traceJob: input.traceJob,
    rule: { maxSteps: 1, pacingMs: 0, deadline: () => input.deadline },
  });
  const claims = await claimExpiredDurableTasks({ workerId: `pass:${hostname()}`, registry, limit: input.limit ?? 16 });
  for (const claim of claims) await runDurableTask(claim, registry);
  return claims.length;
}

export { JOB_EVENT as CHANNEL_CONVERSION_JOB_EVENT };
