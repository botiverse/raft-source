import { and, eq, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import {
  isGuestRole,
  systemNoticeEnglishContent,
  systemNoticeLine,
  systemNoticeMetadata,
  type SystemNoticeLine,
  type SystemNoticeMessageKey,
  type SystemNoticeMetadata,
} from "@botiverse/raft-shared";
import { afterAmbientCommit } from "../db/ambientTransaction";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentMigrations, agents, messages } from "../db/schema";
import { getActorServerRoleInServer } from "../lib/actorPermissions";
import type { AgentOrchestrator } from "./agentOrchestrator";
import * as channelService from "./channelService";
import {
  DurableTaskPermanentError,
  DurableTaskRegistry,
  createDurableTask,
  durableTaskKind,
  runDurableTask,
  type DurableTaskDefinition,
} from "./durableTasks";
import * as messageService from "./messageService";

// #triage:#830: the person who started a migration hears how it ended, in
// their DM with the agent (before, only the agent got a receipt, in its own
// system DM; its starter heard nothing unless the agent's own retry failed).
//
// One RFC 073 durable task per migration and outcome, written in the
// transaction that writes the agent's receipt (enqueueAgentMigrationReceipt),
// only when that receipt is new: a replayed receipt enqueue writes no second
// task. The task runs right after that transaction commits (and is recovered
// by any replica if that run is lost). It runs after the commit, not inside
// the migration's transaction, because it may have to open the DM
// (findOrCreateDM takes its own lock and transaction, which would wait on the
// agent row the migration's transaction holds) and the message must reach the
// person's sockets, which only committed rows can.
//
// The message is born-read for the agent (causal actor: it has its own
// receipt and is not delivered this one) and unread for the starter, who is
// notified as for any notice in their DM with an agent (agent_action_required).

export type AgentMigrationStarterNoticeKind = "completed" | "failed" | "canceled";

export const AGENT_MIGRATION_STARTER_NOTICE_SUBTYPES = {
  completed: "agent.migration_completed_starter_notice",
  failed: "agent.migration_failed_starter_notice",
  canceled: "agent.migration_canceled_starter_notice",
} as const satisfies Record<AgentMigrationStarterNoticeKind, string>;

type MigrationRow = typeof agentMigrations.$inferSelect;

export interface AgentMigrationStarterNoticePayload {
  migrationId: string;
  kind: AgentMigrationStarterNoticeKind;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** agentMigrationReceiptService's HOSTED_MIGRATION_NOT_CREATED_REASON (not imported: that module imports this one). */
const HOSTED_NOT_CREATED_REASON = "HOSTED_AGENT_NOT_CREATED";

/**
 * Whether the starter hears this outcome: there is a starter, and a cancel
 * was not their own (they know already). A cancel by someone else, or by Raft
 * (no canceling person), is told.
 */
export function agentMigrationStarterNoticeApplies(
  migration: Pick<MigrationRow, "initiatedByUserId" | "cancelRequestedByUserId">,
  kind: AgentMigrationStarterNoticeKind,
): boolean {
  if (!migration.initiatedByUserId) return false;
  if (kind === "canceled" && migration.cancelRequestedByUserId === migration.initiatedByUserId) return false;
  return true;
}

function msBetween(from: Date | null | undefined, to: Date | null | undefined): number | null {
  if (!from || !to) return null;
  const ms = to.getTime() - from.getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** The copy-table key of each failure code a person has words for (systemNoticeMessages.ts). */
type FailureReasonKey = Extract<SystemNoticeMessageKey, `systemNotice.migration.failureReason.${string}`>;
const FAILURE_REASON_KEYS: Readonly<Record<string, FailureReasonKey>> = {
  MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE: "systemNotice.migration.failureReason.overLimit",
  MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED: "systemNotice.migration.failureReason.overLimit",
  MIGRATION_OBJECT_STORE_MANIFEST_TOO_LARGE: "systemNotice.migration.failureReason.overLimit",
  MIGRATION_CONTROL_MANIFEST_TOO_LARGE: "systemNotice.migration.failureReason.overLimit",
  MIGRATION_TARGET_DISK_FULL: "systemNotice.migration.failureReason.targetDiskFull",
  MIGRATION_OBJECT_STORE_INSUFFICIENT_DISK: "systemNotice.migration.failureReason.diskFullDuringMove",
  MIGRATION_TRANSPORT_LOST: "systemNotice.migration.failureReason.transferInterrupted",
  MIGRATION_OBJECT_STORE_UNREACHABLE: "systemNotice.migration.failureReason.storageUnreachable",
  MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE: "systemNotice.migration.failureReason.keyPathUnreadable",
  MIGRATION_CHUNK_DIGEST_MISMATCH: "systemNotice.migration.failureReason.digestMismatch",
  MIGRATION_WHOLE_BUNDLE_DIGEST_MISMATCH: "systemNotice.migration.failureReason.digestMismatch",
  MIGRATION_LEASE_EXPIRED: "systemNotice.migration.failureReason.leaseExpired",
  MIGRATION_COMPUTER_OWNER_DELETED: "systemNotice.migration.failureReason.computerOwnerDeleted",
  MIGRATION_TARGET_COMPUTER_DETACHED: "systemNotice.migration.failureReason.targetDetached",
  auto_start_failed: "systemNotice.migration.failureReason.autoStartFailed",
  [HOSTED_NOT_CREATED_REASON]: "systemNotice.migration.failureReason.hostedNotCreated",
};

/**
 * The failure reason's line, from the same source as the agent's failed
 * receipt (failure_reason, else transport_error_code). The stored value may
 * carry params after the code (`CODE:entryCount=…:topPathCounts=…`): only the
 * code before the first ':' is matched and shown (for support), never the
 * params. An unknown code is shown alone.
 */
export function agentMigrationStarterFailureReasonLine(value: string | null | undefined): SystemNoticeLine | null {
  const code = value?.split(":", 1)[0]?.trim();
  if (!code) return null;
  const key: FailureReasonKey = Object.hasOwn(FAILURE_REASON_KEYS, code) ? FAILURE_REASON_KEYS[code]! : "systemNotice.migration.failureReason.unknown";
  return systemNoticeLine(key, { code });
}

type StarterNoticeMigration = Pick<MigrationRow,
  | "sourceMachineNameSnapshot" | "targetMachineNameSnapshot" | "supportRef" | "createdAt" | "completedAt" | "canceledAt"
  | "failureReason" | "transportErrorCode" | "flippedAt" | "retryOfMigrationId">;

/**
 * The notice's lines, from the shared copy table: what happened (with how
 * long, when the row records it), for a failure its reason and whether it
 * was the agent's own retry, then the support ref. The agent is a reference
 * (a client shows its current name), the computers their names at the time.
 * A null target is a move to the cloud.
 */
export function agentMigrationStarterNoticeLines(input: {
  kind: AgentMigrationStarterNoticeKind;
  agent: { id: string; name: string };
  migration: StarterNoticeMigration;
}): SystemNoticeLine[] {
  const { migration } = input;
  const agent = { kind: "agent" as const, id: input.agent.id.toLowerCase(), fallback: input.agent.name };
  const source = migration.sourceMachineNameSnapshot;
  const target = migration.targetMachineNameSnapshot;
  const supportLine = systemNoticeLine("systemNotice.migration.supportRef", { ref: migration.supportRef });
  if (input.kind === "completed") {
    const took = msBetween(migration.createdAt, migration.completedAt);
    const duration = took === null ? null : { type: "duration" as const, ms: took };
    const line = target === null
      ? duration ? systemNoticeLine("systemNotice.migration.completed.toCloudIn", { agent, source, duration }) : systemNoticeLine("systemNotice.migration.completed.toCloud", { agent, source })
      : duration ? systemNoticeLine("systemNotice.migration.completed.toComputerIn", { agent, source, target, duration }) : systemNoticeLine("systemNotice.migration.completed.toComputer", { agent, source, target });
    return [line, supportLine];
  }
  if (input.kind === "canceled") {
    const after = msBetween(migration.createdAt, migration.canceledAt);
    const duration = after === null ? null : { type: "duration" as const, ms: after };
    // No reason: cancel_reason is an internal value (admin_cancel) or free text, not for the starter.
    const line = target === null
      ? duration ? systemNoticeLine("systemNotice.migration.canceled.toCloudAfter", { agent, source, duration }) : systemNoticeLine("systemNotice.migration.canceled.toCloud", { agent, source })
      : duration ? systemNoticeLine("systemNotice.migration.canceled.toComputerAfter", { agent, source, target, duration }) : systemNoticeLine("systemNotice.migration.canceled.toComputer", { agent, source, target });
    return [line, supportLine];
  }
  const reason = agentMigrationStarterFailureReasonLine(migration.failureReason ?? migration.transportErrorCode);
  // A hosted switch undone because the provider never created the agent leaves it on its Computer.
  const flipped = migration.flippedAt !== null && migration.failureReason !== HOSTED_NOT_CREATED_REASON;
  const isRetry = migration.retryOfMigrationId !== null;
  // No duration: a failed row records no time it failed (updated_at moves on with later cleanup).
  const outcome = target === null
    ? flipped ? systemNoticeLine("systemNotice.migration.failed.toCloud.nowOnTarget", { agent, source }) : systemNoticeLine("systemNotice.migration.failed.toCloud.stillOnSource", { agent, source })
    : flipped ? systemNoticeLine("systemNotice.migration.failed.toComputer.nowOnTarget", { agent, source, target }) : systemNoticeLine("systemNotice.migration.failed.toComputer.stillOnSource", { agent, source, target });
  return [
    outcome,
    ...(reason ? [reason] : []),
    ...(isRetry ? [systemNoticeLine("systemNotice.migration.ownRetryFailed")] : []),
    supportLine,
  ];
}

/**
 * The DM message: `content` the English record, one line per notice line
 * (the support ref's line holds the ref, which postAgentMigrationStarterNotice
 * dedupes on), and the `system-notice` metadata a client shows in its
 * reader's language. Never a second language in `content`.
 */
export function agentMigrationStarterNotice(input: {
  kind: AgentMigrationStarterNoticeKind;
  agent: { id: string; name: string };
  migration: StarterNoticeMigration;
}): { content: string; actionMetadata: SystemNoticeMetadata } {
  const lines = agentMigrationStarterNoticeLines(input);
  return { content: systemNoticeEnglishContent(lines), actionMetadata: systemNoticeMetadata(lines) };
}

const TERMINAL_STATES: Record<AgentMigrationStarterNoticeKind, ReadonlyArray<MigrationRow["state"]>> = {
  completed: ["completed"],
  failed: ["failed"],
  canceled: ["canceled_pre_flip", "canceled_post_flip"],
};

export interface AgentMigrationStarterNoticeEffects {
  io: SocketServer;
  orchestrator: AgentOrchestrator;
}
let effects: AgentMigrationStarterNoticeEffects | null = null;
/** Composition root: posting the notice needs the socket server and the orchestrator. */
export function configureAgentMigrationStarterNoticeEffects(value: AgentMigrationStarterNoticeEffects | null): void {
  effects = value;
}

/**
 * Post the notice, once: nothing when the starter is gone (no longer a
 * member, or a Guest), the agent is deleted, or the DM already holds it
 * (a re-run after a lost finish; the support ref is unique per migration).
 * Returns whether it posted.
 */
export async function postAgentMigrationStarterNotice(
  payload: AgentMigrationStarterNoticePayload,
  deps: AgentMigrationStarterNoticeEffects,
): Promise<boolean> {
  const db = getDb();
  const [migration] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, payload.migrationId)).limit(1);
  if (!migration) return false;
  if (!TERMINAL_STATES[payload.kind].includes(migration.state)) {
    // Written with the terminal state's receipt: only a later state change (a
    // failed auto start recovered to completed) gets here. Nothing to tell.
    return false;
  }
  if (!agentMigrationStarterNoticeApplies(migration, payload.kind)) return false;
  const starterId = migration.initiatedByUserId!;
  // Never open a DM for someone who left the server or is a Guest (as agentActionRequiredNoticeService).
  const role = await getActorServerRoleInServer(migration.serverId, "user", starterId);
  if (!role || isGuestRole(role)) return false;
  const [agent] = await db.select({ name: agents.name, displayName: agents.displayName })
    .from(agents)
    .where(eq(agents.id, migration.agentId))
    .limit(1);
  if (!agent) return false;
  const dm = await channelService.findOrCreateDM(migration.serverId, starterId, migration.agentId);
  if (!dm) return false;
  const producer = AGENT_MIGRATION_STARTER_NOTICE_SUBTYPES[payload.kind];
  const [existing] = await db.select({ id: messages.id })
    .from(messages)
    .where(and(
      eq(messages.channelId, dm.id),
      eq(messages.systemSubtype, producer),
      sql`position(${migration.supportRef} in ${messages.content}) > 0`,
    ))
    .limit(1);
  if (existing) return false;
  const { content, actionMetadata } = agentMigrationStarterNotice({
    kind: payload.kind,
    agent: { id: migration.agentId, name: agent.displayName?.trim() || agent.name },
    migration,
  });
  await messageService.broadcastSystemMessage(deps.io, deps.orchestrator, dm.id, content, {
    actionMetadata,
    inboxFactPolicy: {
      mode: "record",
      producer,
      reason: `the migration its starter began ended (${payload.kind}); the agent has its own receipt`,
      // Born-read for the agent; its DM human is notified (agent_action_required).
      causalActor: { type: "agent", id: migration.agentId },
    },
    // The agent has its own receipt in its system DM: not delivered this one.
    targetAgentIds: [],
  });
  return true;
}

const agentMigrationStarterNoticeDefinition: DurableTaskDefinition<AgentMigrationStarterNoticePayload> = {
  kind: durableTaskKind("agent_migration.starter_notice"),
  payloadVersion: 1,
  leaseMs: 60_000,
  maxAttempts: 8,
  decode(payload, version) {
    if (
      version !== 1
      || typeof payload !== "object"
      || payload === null
      || !("migrationId" in payload)
      || typeof payload.migrationId !== "string"
      || !UUID.test(payload.migrationId)
      || !("kind" in payload)
      || (payload.kind !== "completed" && payload.kind !== "failed" && payload.kind !== "canceled")
    ) {
      throw new DurableTaskPermanentError("AGENT_MIGRATION_STARTER_NOTICE_PAYLOAD_INVALID");
    }
    return { migrationId: payload.migrationId, kind: payload.kind };
  },
  async handle(payload, context) {
    if (!effects) throw new Error("AGENT_MIGRATION_STARTER_NOTICE_EFFECTS_UNAVAILABLE");
    if (!(await context.extendLease())) return;
    await postAgentMigrationStarterNotice(payload, effects);
  },
};

// Recovered on every replica, independent of the legacy durable-task switch
// (as agentMigrationChunkCleanupRegistry).
export const agentMigrationStarterNoticeRegistry = new DurableTaskRegistry().register(agentMigrationStarterNoticeDefinition);

/**
 * In the transaction that wrote the agent's new `kind` receipt: the task that
 * tells the starter, run once that transaction commits. Nothing when the
 * starter is not told (agentMigrationStarterNoticeApplies).
 */
export async function enqueueAgentMigrationStarterNotice(
  executor: DatabaseExecutor,
  migration: Pick<MigrationRow, "id" | "initiatedByUserId" | "cancelRequestedByUserId">,
  kind: AgentMigrationStarterNoticeKind,
  now: Date,
): Promise<void> {
  if (!agentMigrationStarterNoticeApplies(migration, kind)) return;
  const claim = await createDurableTask(executor, {
    definition: agentMigrationStarterNoticeDefinition,
    payload: { migrationId: migration.id, kind },
    now,
  });
  afterAmbientCommit(`agent-migration-starter-notice:${migration.id}:${kind}`, () => {
    if (!effects) return; // recovery runs it once its lease expires
    void runDurableTask(claim, agentMigrationStarterNoticeRegistry).catch((error) => {
      console.error("[AgentMigrationStarterNotice] post-commit run failed", error);
    });
  });
}
