// The batch migration executor (#wg-agent-migration:#31 contract §5): runs a
// confirmed batch's moves strictly one after another, in the background.
//
// - One replica runs a batch at a time: a lease on the batch row
//   (lease_id / lease_expires_at, as the auto-start remediation's), renewed
//   on every pass, taken over when it lapses.
// - Woken by a batch migration's end (agentMigrationBatchKick, from its
//   terminal receipt), a confirmation, a stop and the target's readiness
//   signal; a poll every AGENT_MIGRATION_BATCH_POLL_MS behind them.
// - Only the database's states drive it, so a restart or a lease taken over
//   resumes where the rows are: ended items are never run again; the running
//   item goes back to its own migration (item.migration_id, else the
//   migration whose batch_id names this batch for that agent), never a new one.
// - A move succeeds when the target says the agent is up (its daemon's
//   `agent:runtime:ready` for that agent, onAgentRuntimeReady) after the
//   migration completed; not within AGENT_MIGRATION_BATCH_ACTIVE_TIMEOUT_MS it
//   fails as BATCH_ITEM_ACTIVE_TIMEOUT, unless the move's landing mark shows a
//   first turn on the target by then (the signal lost with its replica:
//   landedOnTarget; the agent's `active` status alone never counts).
//   A failed move stops the batch: the rest are skipped, nothing already moved
//   goes back.
// - A start the target refuses as retryable (`details.retryable`, e.g.
//   TARGET_RUNTIME_DETECTION_PENDING while it re-detects its runtimes after
//   the previous move) is tried again, every check re-run, until
//   AGENT_MIGRATION_BATCH_RETRYABLE_START_MS after the item started (its row's
//   started_at, so a restart or a lease taken over keeps the clock); then it
//   fails with the refusal's own code. A stop during those retries skips the
//   move at the next pass (nothing of it started); a confirmed batch has no
//   withdraw (only a pending card does).
// - A move whose target's Built-in catalog is checked on another replica
//   (`notLocal`) is left to that replica: the lease is let go and this one
//   stays away from the batch for a while.
// - Off while agent_migration_batch_v0 is off for the batch's server: a
//   running batch waits, it is not failed.
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { agentMigrationPreflightShown, runtimePreflightRefuses, clearClockTimeout, currentTimeMs, setClockInterval, setClockTimeout } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import { agentMigrationBatchItems, agentMigrationBatches, agentMigrations, agents } from "../db/schema";
import { FencedAuthorizationDeniedError, ServerMembershipRevokedError } from "../lib/actorMembershipFence";
import {
  AgentMigrationBatchItemNotClaimableError,
  MigrationRoutePreflightError,
  startComputerMigrationForActor,
  type ComputerMigrationStartFailure,
  type MigrationTransferProvisioner,
} from "../routes/agentMigrationStart";
import {
  expireDueAgentMigrationBatches,
  finishAgentMigrationBatchIfDone,
  getAgentMigrationBatchItems,
  isAgentMigrationBatchEnabled,
  linkAgentMigrationBatchItemMigration,
  markAgentMigrationBatchItemFailed,
  markAgentMigrationBatchItemRunning,
  markAgentMigrationBatchItemSkippedUnstarted,
  markAgentMigrationBatchItemSucceeded,
  type AgentMigrationBatchItemRow,
  type AgentMigrationBatchRow,
} from "./agentMigrationBatch";
import { onAgentMigrationBatchKick } from "./agentMigrationBatchKick";
import { MIGRATION_CANNOT_RESPOND_STAGE, MIGRATION_RESPONDING_CODE } from "./agentMigrationLanding";
import { BATCH_SOURCE_MISMATCH, batchRuntimePreflight, runtimeCheckOf } from "./agentMigrationBatchPrecheck";
import type { AgentMigrationBatchReporter } from "./agentMigrationBatchReports";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { ACTIVE_AGENT_MIGRATION_STATES } from "./agentMigrationService";

export const AGENT_MIGRATION_BATCH_POLL_MS = 5_000;
export const AGENT_MIGRATION_BATCH_LEASE_MS = 60_000;
/** How long a completed move may take to report the agent up on the target (contract §5 step 3, Q4). */
export const AGENT_MIGRATION_BATCH_ACTIVE_TIMEOUT_MS = 10 * 60_000;
/** How long a replica stays away from a batch whose running move must start on another replica. */
const NOT_LOCAL_BACKOFF_MS = 30_000;
/**
 * How long a move keeps retrying a start the target refuses as retryable,
 * counted from the item's started_at (B1, #wg-agent-migration:#31: the target
 * re-detects its runtimes for about 2–3 s after every move's transfer lease is
 * applied or cleared, so back-to-back moves to one target hit
 * TARGET_RUNTIME_DETECTION_PENDING). A minute is twenty times that round; a
 * target still refusing after it has a real problem, and the move fails with
 * the refusal's code and message, not a timeout of its own.
 */
export const AGENT_MIGRATION_BATCH_RETRYABLE_START_MS = 60_000;
/** The first retry's delay; each next one doubles, up to the poll's (which retries too). */
const RETRYABLE_START_BACKOFF_MS = 1_000;

/** A start refusal the Server marks as passing on its own (`details.retryable: true`). */
function isRetryableStartRefusal(failure: ComputerMigrationStartFailure): boolean {
  const details = failure.details;
  return details !== undefined && "retryable" in details && details.retryable === true;
}
export const BATCH_ITEM_ACTIVE_TIMEOUT = "BATCH_ITEM_ACTIVE_TIMEOUT";

export interface AgentMigrationBatchExecutorDeps {
  io: SocketServer | undefined;
  orchestrator: AgentOrchestrator | undefined;
  /** The transfer provisioner (the app's; tests replace it). */
  provisioner: () => MigrationTransferProvisioner;
  reporter: AgentMigrationBatchReporter;
  workerId?: string;
  now?: () => Date;
  activeTimeoutMs?: number;
  leaseMs?: number;
  retryableStartMs?: number;
}

type Advance = "progressed" | "waiting" | "not_local";

/**
 * Whether a completed move's agent is up on its target without its readiness
 * signal (lost with the replica that held the target's connection): only the
 * move's own landing mark counts, a first completed turn there
 * (`responding`, agentMigrationLanding.ts; the agent may have gone to sleep
 * since), with the agent's row on the target. The agent's `active` status
 * does not: the flip does not reset it, so an `active` left from the source
 * (its stop report lost with the signal) would pass a move whose agent never
 * came up, and agents has no time the status was written to tell the two
 * apart (Tenny 7663e9c2). Anything else times out as a failure.
 */
async function landedOnTarget(agentId: string, migration: typeof agentMigrations.$inferSelect): Promise<boolean> {
  if (migration.autoStartFailureStage !== MIGRATION_CANNOT_RESPOND_STAGE || migration.autoStartFailureCode !== MIGRATION_RESPONDING_CODE) return false;
  if (!migration.targetMachineId) return false;
  const [agent] = await getDb().select({ machineId: agents.machineId }).from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
  return agent?.machineId === migration.targetMachineId;
}

export function createAgentMigrationBatchExecutor(deps: AgentMigrationBatchExecutorDeps) {
  const workerId = deps.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const now = deps.now ?? (() => new Date());
  const activeTimeoutMs = deps.activeTimeoutMs ?? AGENT_MIGRATION_BATCH_ACTIVE_TIMEOUT_MS;
  const leaseMs = deps.leaseMs ?? AGENT_MIGRATION_BATCH_LEASE_MS;
  const retryableStartMs = deps.retryableStartMs ?? AGENT_MIGRATION_BATCH_RETRYABLE_START_MS;
  const notLocalUntil = new Map<string, number>();
  // Backoff per running item (`batchId:idx`): retries so far and when the next may go.
  // Lost with the replica, which then retries at the poll's pace; the bound is the row's.
  const retries = new Map<string, { count: number; nextAt: number }>();
  /** Set while start() runs: the backoff wakes the executor (a bare tick() caller, a test, drives it itself). */
  let wake: (() => void) | null = null;
  /** The one pending backoff wake-up (the earliest asked for), cleared by stop(). */
  let wakeTimer: { at: number; handle: unknown } | null = null;
  const scheduleWake = (delayMs: number) => {
    if (!wake) return;
    const at = currentTimeMs() + delayMs;
    if (wakeTimer && wakeTimer.at <= at) return;
    if (wakeTimer) clearClockTimeout(wakeTimer.handle);
    const run = wake;
    const handle = setClockTimeout(() => {
      wakeTimer = null;
      run();
    }, delayMs);
    if (typeof handle === "object" && handle && "unref" in handle && typeof handle.unref === "function") handle.unref();
    wakeTimer = { at, handle };
  };
  let ticking: Promise<void> | null = null;
  let again = false;

  const claimLease = async (batchId: string): Promise<AgentMigrationBatchRow | null> => {
    const at = now();
    const [batch] = await getDb().update(agentMigrationBatches)
      .set({ leaseId: workerId, leaseExpiresAt: new Date(at.getTime() + leaseMs) })
      .where(and(
        eq(agentMigrationBatches.id, batchId),
        eq(agentMigrationBatches.state, "running"),
        or(isNull(agentMigrationBatches.leaseId), lte(agentMigrationBatches.leaseExpiresAt, at), eq(agentMigrationBatches.leaseId, workerId)),
      ))
      .returning();
    return batch ?? null;
  };

  const releaseLease = async (batchId: string) => {
    await getDb().update(agentMigrationBatches).set({ leaseId: null, leaseExpiresAt: null })
      .where(and(eq(agentMigrationBatches.id, batchId), eq(agentMigrationBatches.leaseId, workerId)));
  };

  /** The migration a start of this batch wrote for this agent (the newest), if any. */
  const batchMigrationOf = async (batchId: string, agentId: string) => (await getDb().select({ id: agentMigrations.id }).from(agentMigrations)
    .where(and(eq(agentMigrations.batchId, batchId), eq(agentMigrations.agentId, agentId)))
    .orderBy(desc(agentMigrations.createdAt)).limit(1))[0] ?? null;

  const fail = async (batch: AgentMigrationBatchRow, item: AgentMigrationBatchItemRow, code: string, message: string, migrationId?: string | null): Promise<Advance> => {
    const failed = await markAgentMigrationBatchItemFailed({ batchId: batch.id, idx: item.idx, code, message, migrationId, now: now() });
    if (failed) await deps.reporter.itemFinished(batch, failed);
    return "progressed";
  };

  /** The item's own checks just before its start (contract §5 step 1): its source is still the manifest's, its runtime answers on the target. */
  const beforeStart = (batch: AgentMigrationBatchRow, item: AgentMigrationBatchItemRow) =>
    async (validated: Parameters<NonNullable<Parameters<typeof startComputerMigrationForActor>[0]["beforeStart"]>>[0]): Promise<ComputerMigrationStartFailure | null> => {
      if (validated.sourceMachineId !== item.sourceMachineId) {
        return { status: 409, code: BATCH_SOURCE_MISMATCH as ComputerMigrationStartFailure["code"], error: "This agent is no longer on the Computer the card names." };
      }
      const preflight = await batchRuntimePreflight(deps.orchestrator, batch.confirmedByUserId, validated);
      const check = runtimeCheckOf(preflight, runtimePreflightRefuses(preflight.result) ? agentMigrationPreflightShown(preflight.result, false) : null, validated.agentRuntime.runtime);
      if (check.status !== "fail") return null;
      return { status: 409, code: check.code as ComputerMigrationStartFailure["code"], error: check.message ?? "The target Computer cannot run this agent now." };
    };

  const startItem = async (batch: AgentMigrationBatchRow, item: AgentMigrationBatchItemRow): Promise<Advance> => {
    if (!batch.confirmedByUserId) return fail(batch, item, "BATCH_CONFIRMER_GONE", "The person who confirmed this batch no longer has an account here.");
    // Waiting out a retryable refusal: a poll or a kick before the backoff's time does not try again.
    const backoff = retries.get(`${batch.id}:${item.idx}`);
    if (backoff && now().getTime() < backoff.nextAt) return "waiting";
    // The start can take a while (provisioning): hold the batch for it.
    if (!await claimLease(batch.id)) return "waiting";
    try {
      const started = await startComputerMigrationForActor({
        serverId: batch.serverId,
        initiatedByUserId: batch.confirmedByUserId,
        actorFence: { serverId: batch.serverId, userId: batch.confirmedByUserId, capability: "migrateAgents" },
        batchItem: { batchId: batch.id, idx: item.idx, triggeredByAgentId: batch.preparedByAgentId },
        agentId: item.agentId,
        targetComputer: item.targetMachineId,
        orchestrator: deps.orchestrator,
        io: deps.io,
        provisioner: deps.provisioner(),
        now: now(),
        beforeStart: beforeStart(batch, item),
      });
      if ("notLocal" in started) return "not_local";
      const key = `${batch.id}:${item.idx}`;
      if ("failure" in started) {
        // A start of this item still in flight elsewhere (its holder's lease lapsed mid-start) won: go back to it.
        if (started.failure.code === "MIGRATION_ALREADY_IN_PROGRESS" && await batchMigrationOf(batch.id, item.agentId)) return "progressed";
        // Retryable (the target still detecting its runtimes): the item stays running with no
        // migration, and the next pass runs every check again. Past the bound, the refusal itself fails it.
        // No started_at (never: marking it running sets one) counts as past the bound.
        const startedAt = item.startedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
        if (isRetryableStartRefusal(started.failure) && now().getTime() - startedAt < retryableStartMs) {
          const attempt = retries.get(key)?.count ?? 0;
          const delay = Math.min(RETRYABLE_START_BACKOFF_MS * 2 ** attempt, AGENT_MIGRATION_BATCH_POLL_MS);
          retries.set(key, { count: attempt + 1, nextAt: now().getTime() + delay });
          scheduleWake(delay);
          console.info(`[migration-batch] ${batch.id} move ${item.idx + 1}: ${started.failure.code}; retrying in ${delay} ms`);
          return "waiting";
        }
        retries.delete(key);
        return fail(batch, item, started.failure.code, started.failure.error, started.migrationId ?? null);
      }
      retries.delete(key);
      // The card shows this move as moving now.
      await deps.reporter.cardChanged(batch);
      return "progressed";
    } catch (err) {
      // Stopped or recovered elsewhere meanwhile: the rows say what is next.
      if (err instanceof AgentMigrationBatchItemNotClaimableError) return "progressed";
      if (err instanceof FencedAuthorizationDeniedError || err instanceof ServerMembershipRevokedError) {
        return fail(batch, item, "BATCH_CONFIRMER_NOT_PERMITTED", "The person who confirmed this batch may no longer move this agent.");
      }
      if (err instanceof MigrationRoutePreflightError) return fail(batch, item, err.code, err.message);
      if (err instanceof Error && (err.name === "BuiltInModelCatalogError" || err.name === "MachineCatalogStaleError")) {
        return fail(batch, item, "MIGRATION_START_FAILED", err.message);
      }
      console.error("[migration-batch] start failed; retrying on the next pass:", err instanceof Error ? err.message : err);
      return "waiting";
    }
  };

  /** The running item: back to its migration, or started, or ended by its migration's end. */
  const advanceRunning = async (batch: AgentMigrationBatchRow, item: AgentMigrationBatchItemRow): Promise<Advance> => {
    const at = now();
    if (!item.migrationId) {
      // Crashed between the start's commit and the item's? The start records both in one
      // transaction, so a migration of this batch for this agent is the item's.
      const existing = await batchMigrationOf(batch.id, item.agentId);
      if (existing) {
        await linkAgentMigrationBatchItemMigration(batch.id, item.idx, existing.id);
        return "progressed";
      }
      // Stopped before this move started (it was waiting out a retryable refusal, or the stop
      // came between marking it running and its start): nothing of it ran, so it is skipped.
      // The start's claim refuses a stopped batch, so a start in flight elsewhere writes nothing.
      if (batch.stoppedByUserId) {
        retries.delete(`${batch.id}:${item.idx}`);
        await markAgentMigrationBatchItemSkippedUnstarted(batch.id, item.idx, at);
        return "progressed";
      }
      if (item.startedAt && at.getTime() - item.startedAt.getTime() > activeTimeoutMs) {
        return fail(batch, item, "MIGRATION_START_FAILED", "This move could not be started within 10 minutes.");
      }
      return startItem(batch, item);
    }
    const [migration] = await getDb().select().from(agentMigrations).where(eq(agentMigrations.id, item.migrationId)).limit(1);
    if (!migration) return fail(batch, item, "MIGRATION_NOT_FOUND", "This move's migration record is gone.");
    if ((ACTIVE_AGENT_MIGRATION_STATES as readonly string[]).includes(migration.state)) return "waiting";
    if (migration.state === "completed") {
      const since = (migration.completedAt ?? migration.updatedAt).getTime();
      if (at.getTime() - since <= activeTimeoutMs) return "waiting";
      // The readiness signal is one frame on one replica: a restart there loses it. Before
      // timing out, the move's landing mark says whether the agent responded on the target.
      if (await landedOnTarget(item.agentId, migration)) {
        const succeeded = await markAgentMigrationBatchItemSucceeded(batch.id, item.idx, at);
        if (succeeded) await deps.reporter.itemFinished(batch, succeeded);
        return "progressed";
      }
      return fail(batch, item, BATCH_ITEM_ACTIVE_TIMEOUT,
        `The move completed but the target Computer did not report the agent up within ${Math.round(activeTimeoutMs / 60_000)} minutes.`, migration.id);
    }
    if (migration.state === "aborted") return fail(batch, item, "MIGRATION_ABORTED", migration.abortReason ?? "The migration was aborted.", migration.id);
    if (migration.state === "canceled_pre_flip" || migration.state === "canceled_post_flip") {
      return fail(batch, item, "MIGRATION_CANCELED", migration.cancelReason ?? "The migration was cancelled.", migration.id);
    }
    return fail(batch, item, migration.transportErrorCode ?? migration.failureReason ?? "MIGRATION_FAILED",
      migration.transportErrorMessage ?? migration.failureReason ?? "The migration failed.", migration.id);
  };

  /** Runs a batch this replica holds as far as it can go now. */
  const step = async (batchId: string): Promise<void> => {
    for (let pass = 0; pass < 32; pass += 1) {
      const [batch] = await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, batchId)).limit(1);
      if (!batch || batch.state !== "running" || batch.leaseId !== workerId) return;
      const items = await getAgentMigrationBatchItems(batchId);
      const running = items.find((item) => item.state === "running");
      if (running) {
        const advanced = await advanceRunning(batch, running);
        if (advanced === "not_local") {
          notLocalUntil.set(batchId, now().getTime() + NOT_LOCAL_BACKOFF_MS);
          await releaseLease(batchId);
          return;
        }
        if (advanced === "waiting") return;
        continue;
      }
      const next = items.find((item) => item.state === "pending");
      if (!next || batch.stoppedByUserId || items.some((item) => item.state === "failed")) {
        const finished = await finishAgentMigrationBatchIfDone(batchId, now());
        if (finished) {
          await deps.reporter.batchFinished(finished, await getAgentMigrationBatchItems(batchId));
          await deps.reporter.cardChanged(finished);
        }
        return;
      }
      await markAgentMigrationBatchItemRunning(batchId, next.idx, now());
    }
  };

  const runTick = async (): Promise<void> => {
    for (const expired of await expireDueAgentMigrationBatches(now())) {
      await deps.reporter.batchExpired(expired);
      await deps.reporter.cardChanged(expired);
    }
    const at = now();
    const candidates = await getDb().select({ id: agentMigrationBatches.id, serverId: agentMigrationBatches.serverId })
      .from(agentMigrationBatches)
      .where(and(
        eq(agentMigrationBatches.state, "running"),
        or(isNull(agentMigrationBatches.leaseExpiresAt), lte(agentMigrationBatches.leaseExpiresAt, at), eq(agentMigrationBatches.leaseId, workerId)),
      ))
      .orderBy(agentMigrationBatches.confirmedAt)
      .limit(20);
    for (const candidate of candidates) {
      if ((notLocalUntil.get(candidate.id) ?? 0) > at.getTime()) continue;
      if (!await isAgentMigrationBatchEnabled(candidate.serverId)) continue;
      if (!await claimLease(candidate.id)) continue;
      try {
        await step(candidate.id);
      } catch (err) {
        console.error("[migration-batch] pass failed:", err instanceof Error ? err.message : err);
      }
    }
  };

  /** One pass: expire due cards, then run every batch this replica can hold. Overlapping calls run once more after. */
  const tick = async (): Promise<void> => {
    if (ticking) {
      again = true;
      return ticking;
    }
    ticking = (async () => {
      do {
        again = false;
        await runTick();
      } while (again);
    })().finally(() => {
      ticking = null;
    });
    return ticking;
  };

  /**
   * The target's daemon says the agent's runtime is up (`agent:runtime:ready`
   * from `machineId`, the Computer the agent is on): a running item whose
   * migration to that Computer is starting or completed succeeded. Runs on the
   * replica holding the target's connection; the executor (any replica) moves on.
   */
  const onAgentRuntimeReady = async (agentId: string, machineId: string): Promise<void> => {
    const rows = await getDb().select({ batchId: agentMigrationBatchItems.batchId, idx: agentMigrationBatchItems.idx })
      .from(agentMigrationBatchItems)
      .innerJoin(agentMigrationBatches, eq(agentMigrationBatches.id, agentMigrationBatchItems.batchId))
      .innerJoin(agentMigrations, eq(agentMigrations.id, agentMigrationBatchItems.migrationId))
      .where(and(
        eq(agentMigrationBatchItems.agentId, agentId),
        eq(agentMigrationBatchItems.state, "running"),
        eq(agentMigrationBatches.state, "running"),
        eq(agentMigrations.targetMachineId, machineId),
        inArray(agentMigrations.state, ["starting", "completed"]),
      ));
    for (const row of rows) {
      const succeeded = await markAgentMigrationBatchItemSucceeded(row.batchId, row.idx, now());
      if (!succeeded) continue;
      const [batch] = await getDb().select().from(agentMigrationBatches).where(eq(agentMigrationBatches.id, row.batchId)).limit(1);
      if (batch) await deps.reporter.itemFinished(batch, succeeded);
      void tick();
    }
  };

  return {
    workerId,
    tick,
    onAgentRuntimeReady,
    /** Polls every `intervalMs` and on every kick; `stop` ends both. */
    start(intervalMs = AGENT_MIGRATION_BATCH_POLL_MS): { stop(): void } {
      const run = () => void tick().catch((err) => console.error("[migration-batch] tick failed:", err instanceof Error ? err.message : err));
      wake = run;
      const unkick = onAgentMigrationBatchKick(run);
      const timer = setClockInterval(run, intervalMs);
      if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
      run();
      return {
        stop() {
          if (wake === run) wake = null;
          if (wakeTimer) clearClockTimeout(wakeTimer.handle);
          wakeTimer = null;
          unkick();
          clearInterval(timer as ReturnType<typeof setInterval>);
        },
      };
    },
  };
}

export type AgentMigrationBatchExecutor = ReturnType<typeof createAgentMigrationBatchExecutor>;
