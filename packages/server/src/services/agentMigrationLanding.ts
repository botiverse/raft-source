import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { AGENT_MIGRATION_CANNOT_RESPOND_REASONS, agentMigrationCannotRespondShown, type AgentMigrationCannotRespondReason, type DeliveryHoldActivityDiagnostic, type SpawnFailureReason } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../db/index";
import { agentMigrations, agents, machines } from "../db/schema";
import { getRedis, isRedisAvailable } from "../redis";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import type { AgentMigrationRow } from "./agentMigrationService";

/**
 * #proj-raft-computer:#135 item 4 (Tenny 13b228ca): after a Computer move,
 * whether the agent could answer on the target.
 *
 * `completed` keeps its meaning (the start command was sent on the target):
 * source cleanup, the completion receipt and every reader of the state stay
 * as they are. A completed move is then watched until the agent's first
 * completed turn on the target; while watched, only positive evidence marks
 * it "moved, can't respond":
 * - a start on the target failed because the runtime needs a sign-in or the
 *   key was rejected (`runtime_login_required`, `provider_api_key_invalid`);
 * - a turn on the target failed (no turn had completed there yet);
 * - the target stated a sign-in or usage-limit delivery hold (not a short
 *   rate limit).
 * Nothing happening is no evidence: the move stays "moved", with no notice
 * and no timer.
 *
 * The mark is the row's `auto_start_failure_stage = 'after_arrival'` and
 * `auto_start_failure_code = 'cannot_respond:<reason>'` (no new state value,
 * no DB migration; those columns are otherwise read only for `starting` and
 * `failed` rows). It is written once per move (conditional update on a stage
 * that is not `after_arrival` yet), and only that write sends the notices:
 * one each to the person who started the move and to the target Computer's
 * owner, one if they are the same person. The first completed turn writes
 * code `responding` on the same stage (conditional too): it replaces a mark
 * without a notice, and a failure handled after it finds the stage taken, so
 * late evidence never marks a move that already responded.
 *
 * Neither write moves `revision`: the target daemon's migration generation
 * (`agent_migration:<id>:<revision>`) stays what it was at arrival, so a late
 * `/arrived` replay is answered as before.
 *
 * The watch is a per-agent marker naming the migration and the target, in
 * Redis across replicas (else this process's memory), kept
 * MIGRATION_LANDING_WATCH_MS. Losing it only means no "can't respond" mark
 * for that move.
 */
export const MIGRATION_LANDING_WATCH_MS = 24 * 60 * 60_000;
/** Evidence that found no watch is looked at once more after this (a start that failed before the move's completion was written). */
export const MIGRATION_LANDING_EVIDENCE_RETRY_MS = 10_000;
export const MIGRATION_CANNOT_RESPOND_STAGE = "after_arrival";
/** The code a move's first completed turn on the target writes: it responds there, and no later evidence marks it. */
export const MIGRATION_RESPONDING_CODE = "responding";
export const MIGRATION_CANNOT_RESPOND_REASONS = AGENT_MIGRATION_CANNOT_RESPOND_REASONS;
export type MigrationCannotRespondReason = AgentMigrationCannotRespondReason;

export type MigrationLandingEvidence =
  | { kind: "turn_completed" }
  | { kind: "cannot_respond"; reason: MigrationCannotRespondReason };

interface LandingWatch {
  migrationId: string;
  targetMachineId: string;
}

const key = (agentId: string) => `slock:migration-landing:${agentId}`;
const memory = new Map<string, LandingWatch & { atMs: number }>();

/**
 * Whether an activity frame is evidence that the agent cannot answer where it
 * runs: a start that failed for a sign-in or a rejected key, or a stated
 * sign-in or usage-limit delivery hold (a rate limit is a wait, not evidence).
 */
export function migrationCannotRespondEvidence(
  spawnFailureReason: SpawnFailureReason | null,
  deliveryHold: DeliveryHoldActivityDiagnostic | null,
): MigrationCannotRespondReason | null {
  if (spawnFailureReason === "runtime_login_required") return "needs_login";
  if (spawnFailureReason === "provider_api_key_invalid") return "credential_invalid";
  if (deliveryHold?.reason === "credential_invalid") return "credential_invalid";
  if (deliveryHold?.reason === "provider_limit" && deliveryHold.detail === "quota_exhausted") return "usage_limit";
  return null;
}

/** How long the same activity evidence of an agent is not looked at again once looked at (a held agent restates its hold on every frame). */
export const MIGRATION_LANDING_EVIDENCE_RECHECK_MS = 60_000;

export interface MigrationLandingActivityEvidence {
  machineId: string;
  reason: MigrationCannotRespondReason;
}

interface AgentEvidenceGate {
  /** The Computer and reason of the look in flight, if any (the same evidence offered meanwhile is that look's). */
  inFlight: string | null;
  /** The look in flight's evidence was offered again meanwhile (still held): looked at again after the interval. */
  restated: MigrationLandingActivityEvidence | null;
  /** Frames without evidence so far: a look that ends after one does not start an interval. */
  clears: number;
  timerAtMs: number | null;
  /** Evidence offered and not looked at yet, by Computer and reason (the newest of each). */
  wanted: Map<string, MigrationLandingActivityEvidence>;
  /** When each Computer and reason was last looked at. */
  looked: Map<string, number>;
}

/**
 * Gate for evidence that activity frames carry (Tenny 6952ffea): a live agent
 * restates its delivery hold on every frame, and each look costs a watch read
 * (and a 10 s retry when unwatched). Per agent: one look in flight, its retry
 * included; the same Computer and reason looked at again at most every
 * MIGRATION_LANDING_EVIDENCE_RECHECK_MS. Nothing offered is dropped: evidence
 * offered while a look is in flight, or inside the interval, is looked at
 * once that look ends or the interval is over, even if no frame follows. A
 * frame without evidence ends the interval, so evidence that comes back is
 * looked at as soon as nothing is in flight; what was offered before that
 * frame and not looked at yet is dropped (the agent recovered).
 */
export class MigrationLandingEvidenceGate {
  private readonly agents = new Map<string, AgentEvidenceGate>();

  constructor(
    private readonly look: (agentId: string, evidence: MigrationLandingActivityEvidence) => Promise<void>,
    private readonly now: () => number = Date.now,
    private readonly schedule: (run: () => void, delayMs: number) => void = (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
    },
  ) {}

  /** A frame's evidence about the agent, or null for a frame with none. */
  offer(agentId: string, evidence: MigrationLandingActivityEvidence | null): void {
    let gate = this.agents.get(agentId);
    if (!evidence) {
      if (!gate) return;
      // The hold is gone: what was offered before it is stale, not looked at.
      gate.looked.clear();
      gate.wanted.clear();
      gate.clears += 1;
      gate.restated = null;
      this.pump(agentId, gate);
      return;
    }
    if (!gate) {
      gate = { inFlight: null, restated: null, clears: 0, timerAtMs: null, wanted: new Map(), looked: new Map() };
      this.agents.set(agentId, gate);
      if (this.agents.size > 10_000) this.sweep();
    }
    const key = `${evidence.machineId}\n${evidence.reason}`;
    if (gate.inFlight === key) gate.restated = evidence;
    else gate.wanted.set(key, evidence);
    this.pump(agentId, gate);
  }

  private pump(agentId: string, gate: AgentEvidenceGate): void {
    if (gate.inFlight !== null) return;
    const nowMs = this.now();
    for (const [key, lookedAtMs] of gate.looked) if (lookedAtMs + MIGRATION_LANDING_EVIDENCE_RECHECK_MS <= nowMs) gate.looked.delete(key);
    let nextAtMs: number | null = null;
    for (const [key, evidence] of gate.wanted) {
      const lookedAtMs = gate.looked.get(key);
      if (lookedAtMs === undefined) {
        gate.wanted.delete(key);
        gate.inFlight = key;
        const clears = gate.clears;
        const settle = () => {
          gate.inFlight = null;
          if (gate.clears === clears) gate.looked.set(key, this.now());
          if (gate.restated && !gate.wanted.has(key)) gate.wanted.set(key, gate.restated);
          gate.restated = null;
          this.pump(agentId, gate);
        };
        this.look(agentId, evidence).then(settle, settle);
        return;
      }
      const dueAtMs = lookedAtMs + MIGRATION_LANDING_EVIDENCE_RECHECK_MS;
      nextAtMs = nextAtMs === null ? dueAtMs : Math.min(nextAtMs, dueAtMs);
    }
    if (nextAtMs !== null) {
      if (gate.timerAtMs === null || nextAtMs < gate.timerAtMs) {
        gate.timerAtMs = nextAtMs;
        this.schedule(() => {
          if (gate.timerAtMs === nextAtMs) gate.timerAtMs = null;
          this.pump(agentId, gate);
        }, nextAtMs - nowMs);
      }
      return;
    }
    if (gate.looked.size === 0 && gate.timerAtMs === null && this.agents.get(agentId) === gate) this.agents.delete(agentId);
  }

  /** Agents with nothing in flight, wanted or recent: forgotten. */
  private sweep(): void {
    const nowMs = this.now();
    for (const [agentId, gate] of this.agents) {
      if (gate.inFlight !== null || gate.wanted.size > 0 || gate.timerAtMs !== null) continue;
      if ([...gate.looked.values()].every((atMs) => atMs + MIGRATION_LANDING_EVIDENCE_RECHECK_MS <= nowMs)) this.agents.delete(agentId);
    }
  }
}

/** The "can't respond" reason a completed move's row carries, or null. */
export function migrationCannotRespondReason(row: Pick<AgentMigrationRow, "state" | "autoStartFailureStage" | "autoStartFailureCode">): MigrationCannotRespondReason | null {
  if (row.state !== "completed" || row.autoStartFailureStage !== MIGRATION_CANNOT_RESPOND_STAGE) return null;
  const reason = row.autoStartFailureCode?.startsWith("cannot_respond:") ? row.autoStartFailureCode.slice("cannot_respond:".length) : null;
  return (MIGRATION_CANNOT_RESPOND_REASONS as readonly string[]).includes(reason ?? "") ? reason as MigrationCannotRespondReason : null;
}

/** Start watching a Computer move whose start command was just sent (it is `completed`). */
export async function watchMigrationLanding(row: Pick<AgentMigrationRow, "id" | "agentId" | "targetKind" | "targetMachineId">, nowMs = Date.now()): Promise<void> {
  if (row.targetKind !== "computer" || !row.targetMachineId) return;
  const watch: LandingWatch = { migrationId: row.id, targetMachineId: row.targetMachineId };
  if (isRedisAvailable()) {
    try {
      await getRedis().set(key(row.agentId), JSON.stringify(watch), "PX", MIGRATION_LANDING_WATCH_MS);
      return;
    } catch (err) {
      console.warn("[agentMigrationLanding] Redis write failed, using memory:", serializeErrorForLog(err));
    }
  }
  memory.set(row.agentId, { ...watch, atMs: nowMs });
  if (memory.size > 10_000) {
    for (const [agentId, entry] of memory) if (entry.atMs + MIGRATION_LANDING_WATCH_MS <= nowMs) memory.delete(agentId);
  }
}

async function readWatch(agentId: string, nowMs: number): Promise<LandingWatch | null> {
  if (isRedisAvailable()) {
    try {
      const raw = await getRedis().get(key(agentId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<LandingWatch>;
      return typeof parsed.migrationId === "string" && typeof parsed.targetMachineId === "string"
        ? { migrationId: parsed.migrationId, targetMachineId: parsed.targetMachineId }
        : null;
    } catch (err) {
      console.warn("[agentMigrationLanding] Redis read failed, using memory:", serializeErrorForLog(err));
    }
  }
  const entry = memory.get(agentId);
  return entry && entry.atMs + MIGRATION_LANDING_WATCH_MS > nowMs ? entry : null;
}

async function endWatch(agentId: string, watch: LandingWatch): Promise<void> {
  memory.delete(agentId);
  if (!isRedisAvailable()) return;
  try {
    const redis = getRedis();
    if ((await redis.get(key(agentId))) === JSON.stringify(watch)) await redis.del(key(agentId));
  } catch (err) {
    console.warn("[agentMigrationLanding] Redis delete failed:", serializeErrorForLog(err));
  }
}

export interface MigrationLandingEffects {
  emitUpdated(io: SocketServer | undefined, row: AgentMigrationRow): Promise<void>;
  postNotice(input: { agentId: string; ownerUserId: string; computerName: string; runtime: string; reason: MigrationCannotRespondReason }): Promise<boolean>;
  /** seesComputerRuntimeAccounts (agentMigrationPreflight.ts). */
  seesTargetAccounts(serverId: string, machineId: string, userId: string): Promise<boolean>;
}

/**
 * Evidence from the agent's Computer `machineId` (a turn's end, a failed
 * start, a delivery hold). One read of the watch for an agent not watched;
 * acts only for the watched move's target, while that move is still the
 * agent's newest and `completed`.
 */
export async function noteMigrationLandingEvidence(
  io: SocketServer | undefined,
  input: { agentId: string; machineId: string; evidence: MigrationLandingEvidence },
  effects: MigrationLandingEffects,
  nowMs = Date.now(),
): Promise<"not_watched" | "other_machine" | "ended" | "confirmed" | "cleared" | "marked" | "unchanged"> {
  const watch = await readWatch(input.agentId, nowMs);
  if (!watch) return "not_watched";
  if (watch.targetMachineId !== input.machineId) return "other_machine";
  const db = getDb();
  const [newest] = await db.select().from(agentMigrations)
    .where(eq(agentMigrations.agentId, input.agentId))
    .orderBy(desc(agentMigrations.createdAt), desc(agentMigrations.id))
    .limit(1);
  if (!newest || newest.id !== watch.migrationId || newest.state !== "completed") {
    await endWatch(input.agentId, watch);
    return "ended";
  }
  const now = new Date(nowMs);
  if (input.evidence.kind === "turn_completed") {
    // Durable, on the same row: once responding, a failure that arrives late
    // (handled after this) finds the stage taken and marks nothing.
    const wasMarked = migrationCannotRespondReason(newest) !== null;
    const [confirmed] = await db.update(agentMigrations)
      .set({ autoStartFailureStage: MIGRATION_CANNOT_RESPOND_STAGE, autoStartFailureCode: MIGRATION_RESPONDING_CODE, updatedAt: now })
      .where(and(
        eq(agentMigrations.id, newest.id),
        eq(agentMigrations.state, "completed"),
        or(
          isNull(agentMigrations.autoStartFailureStage),
          ne(agentMigrations.autoStartFailureStage, MIGRATION_CANNOT_RESPOND_STAGE),
          isNull(agentMigrations.autoStartFailureCode),
          ne(agentMigrations.autoStartFailureCode, MIGRATION_RESPONDING_CODE),
        ),
      ))
      .returning();
    await endWatch(input.agentId, watch);
    if (!confirmed) return "unchanged";
    recordTraceEvent("server.agent_migration.landing", { migration_id: newest.id, outcome: "responding" });
    if (!wasMarked) return "confirmed";
    await effects.emitUpdated(io, confirmed);
    return "cleared";
  }
  const reason = input.evidence.reason;
  // Not once a newer move of the agent exists (it may have started since the read above).
  const noNewerMove = sql`not exists (select 1 from ${agentMigrations} as newer where newer.agent_id = ${newest.agentId} and newer.created_at > ${newest.createdAt})`;
  const [marked] = await db.update(agentMigrations)
    .set({
      autoStartFailureStage: MIGRATION_CANNOT_RESPOND_STAGE,
      autoStartFailureCode: `cannot_respond:${reason}`,
      updatedAt: now,
    })
    .where(and(
      eq(agentMigrations.id, newest.id),
      eq(agentMigrations.state, "completed"),
      or(isNull(agentMigrations.autoStartFailureStage), ne(agentMigrations.autoStartFailureStage, MIGRATION_CANNOT_RESPOND_STAGE)),
      noNewerMove,
    ))
    .returning();
  if (!marked) return "unchanged";
  recordTraceEvent("server.agent_migration.landing", { migration_id: newest.id, outcome: "cannot_respond", reason });
  await effects.emitUpdated(io, marked);
  await noticeCannotRespond(marked, reason, effects);
  return "marked";
}

/**
 * One notice to the person who started the move and one to the target
 * Computer's owner; one if they are the same. Why is the target's account
 * state: who may see the target's runtime accounts (runtime-auth.md §3: its
 * live attacher, or `editMachines`) reads it as is; anyone else, a former
 * attacher included, reads `not_ready` (Warden ec05ad82).
 */
async function noticeCannotRespond(row: AgentMigrationRow, reason: MigrationCannotRespondReason, effects: MigrationLandingEffects): Promise<void> {
  try {
    const [[agent], [target]] = await Promise.all([
      getDb().select({ runtime: agents.runtime }).from(agents).where(eq(agents.id, row.agentId)).limit(1),
      row.targetMachineId
        ? getDb().select({ userId: machines.userId, name: machines.name, serverId: machines.serverId }).from(machines).where(eq(machines.id, row.targetMachineId)).limit(1)
        : Promise.resolve([]),
    ]);
    if (!agent) return;
    const computerName = target?.name ?? row.targetMachineNameSnapshot ?? "";
    const people = [...new Set([row.initiatedByUserId, target?.userId].filter((id): id is string => typeof id === "string"))];
    for (const ownerUserId of people) {
      // Asked for the Computer's registrant too: the live attacher sees it, a former one does not.
      const sees = target && row.targetMachineId ? await effects.seesTargetAccounts(target.serverId, row.targetMachineId, ownerUserId) : false;
      await effects.postNotice({ agentId: row.agentId, ownerUserId, computerName, runtime: agent.runtime, reason: agentMigrationCannotRespondShown(reason, sees) }).catch((err) => {
        console.warn("[agentMigrationLanding] notice failed:", serializeErrorForLog(err));
        return false;
      });
    }
  } catch (err) {
    console.warn("[agentMigrationLanding] notice lookup failed:", serializeErrorForLog(err));
  }
}

export function __clearMigrationLandingForTests(): void {
  memory.clear();
}
