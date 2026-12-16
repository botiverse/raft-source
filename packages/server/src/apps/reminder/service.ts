import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  ReminderEventSummary,
  ReminderEventType,
  ReminderJob,
  ReminderSummary,
  ReminderStatus,
  ReminderUnseenFire,
  RaftTargetString,
  ServerId,
} from "@botiverse/raft-shared";
import { formatRaftChannelTaskRef, formatRaftLoungeTaskRef, REMINDER_UNSEEN_FIRE_WINDOW_MS } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../../db/index";
import { agents, machines, reminders, reminderEvents, servers, messages, channels, tasks } from "../../db/schema";
import { reminderSourceAcknowledgements } from "./sourceAckSchema";
import * as channelService from "../../services/channelService";
import { localConversationIds, loungeAgentNames } from "../../platform/conversations";
import { getConfiguredAppUrl } from "../../config/appUrl";
import {
  computeNextFire,
  formatRecurrence,
  isSupportedRecurrence,
  type Recurrence,
} from "../../services/recurrence";
import { UUID_RE } from "../../lib/messageId";

const ONBOARDING_OWNER_CHANNEL_NAME = "onboarding-owner";

// TimeProvider seam — lifecycle convergence, arm watchdog, and tests all
// inject. Never read Date.now() directly inside service logic.
export interface TimeProvider {
  now(): Date;
}

export const systemTimeProvider: TimeProvider = {
  now: () => new Date(),
};

export interface CreateReminderInput {
  /**
   * Optional caller-owned stable id. When supplied, reminder creation is
   * idempotent: concurrent/retried inserts return the existing row instead of
   * creating a second reminder.
   */
  id?: string;
  serverId: string;
  ownerAgentId: string;
  targetChannelId?: string | null;
  msgId: string | null;
  title: string;
  fireAt: Date;
  payload: unknown | null;
  recurrence?: Recurrence | null;
  createdBy: { type: "agent" | "human"; id: string };
}

export type ReminderReplaceInput = Omit<CreateReminderInput, "id">;

export interface ReminderRow {
  id: string;
  serverId: string;
  ownerAgentId: string;
  targetChannelId: string | null;
  msgId: string | null;
  title: string;
  fireAt: Date;
  payload: unknown;
  recurrence: unknown; // stored JSON; use isSupportedRecurrence to narrow
  status: ReminderStatus;
  version: number;
  armState: "pending" | "armed" | "not_armed";
  armedVersion: number | null;
  armUpdatedAt: Date | null;
  firedAt: Date | null;
  canceledAt: Date | null;
  createdByType: "agent" | "human";
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReminderEventRow {
  id: string;
  reminderId: string;
  serverId: string;
  ownerAgentId: string;
  actorType: "agent" | "human" | "system";
  actorId: string | null;
  eventType: ReminderEventType;
  occurredAt: Date;
  nextFireAt: Date | null;
  metadata: unknown;
}

export interface ReminderServiceOptions {
  executor?: DatabaseExecutor;
  clock?: TimeProvider;
  /** Failure injection after row CAS but before source-log event insert. */
  afterFireTransitionForTesting?: () => void;
  /**
   * Runs between the guarded SELECT and the guarded UPDATE, so a test can move
   * the row inside that window. Without this seam the UPDATE's own due guard is
   * unreachable from any test -- it only matters when the row stops being due
   * after we read it -- and an unreddenable guard is exactly what task #674 was.
   *
   * Receives the ACTIVE executor: the fire runs in a transaction, so a write
   * issued on a separate connection would block on this transaction's locks and
   * hang rather than simulate anything.
   */
  beforeFireUpdateForTesting?: (db: DatabaseExecutor) => void | Promise<void>;
  /** Failure injection after ACK owns the reminder row but before it reads fired source events. */
  beforeAckFiredEventsReadForTesting?: (db: DatabaseExecutor) => void | Promise<void>;
}

export type ReminderMutationOptions = ReminderServiceOptions & {
  actor?: { type: "agent" | "human" | "system"; id: string | null };
  /** Row version observed by the caller; every mutation is compare-and-swap. */
  expectedVersion: number;
};

function isOnboardingDay2Reminder(row: Pick<ReminderRow, "payload">): boolean {
  if (!row.payload || typeof row.payload !== "object") return false;
  return (row.payload as { kind?: unknown }).kind === "onboarding_d2_recap";
}

async function resolveOnboardingOwnerChannelId(
  row: Pick<ReminderRow, "serverId">,
  opts: ReminderServiceOptions,
): Promise<string | null> {
  const candidates = await getExecutor(opts)
    .select({ id: channels.id, type: channels.type })
    .from(channels)
    .where(and(
      eq(channels.serverId, row.serverId),
      eq(channels.name, ONBOARDING_OWNER_CHANNEL_NAME),
      isNull(channels.deletedAt),
    ));
  return candidates.find((channel) => channel.type === "channel" || channel.type === "private")?.id ?? null;
}

type ReminderTargetChannel = { id: string; name: string | null; type: string };

/**
 * Each reminder's target channel for a whole list: the distinct target channels
 * of each server through channelService.resolveChannelAccessMany (the single
 * entry point of the local/joint access rule), so at most two queries per
 * server instead of one resolveChannelAccess per reminder. Listing an agent's
 * reminders used to resolve each one under Promise.all, so ~170 reminders
 * borrowed ~170 pool connections at once (prod 2026-10-06 02:36Z).
 */
async function resolveReminderTargetChannels(
  rows: Array<Pick<ReminderRow, "id" | "serverId" | "targetChannelId" | "payload">>,
  opts: ReminderServiceOptions,
): Promise<Map<string, ReminderTargetChannel | null>> {
  const result = new Map<string, ReminderTargetChannel | null>();
  const channelIdByRow = new Map<string, string>();
  // The onboarding day-2 fallback (no explicit target) is rare; resolve it once
  // per server.
  const onboardingChannelByServer = new Map<string, Promise<string | null>>();
  for (const row of rows) {
    if (row.targetChannelId) {
      channelIdByRow.set(row.id, row.targetChannelId);
    } else if (isOnboardingDay2Reminder(row)) {
      if (!onboardingChannelByServer.has(row.serverId)) {
        onboardingChannelByServer.set(row.serverId, resolveOnboardingOwnerChannelId(row, opts));
      }
      const channelId = await onboardingChannelByServer.get(row.serverId)!;
      if (channelId) channelIdByRow.set(row.id, channelId);
      else result.set(row.id, null);
    }
  }

  const channelIdsByServer = new Map<string, string[]>();
  for (const row of rows) {
    const channelId = channelIdByRow.get(row.id);
    if (!channelId) continue;
    const ids = channelIdsByServer.get(row.serverId) ?? [];
    ids.push(channelId);
    channelIdsByServer.set(row.serverId, ids);
  }
  const accessByServer = new Map<string, Map<string, channelService.ChannelAccessResolution>>();
  for (const [serverId, channelIds] of channelIdsByServer) {
    accessByServer.set(serverId, await channelService.resolveChannelAccessMany({ serverId, channelIds }));
  }

  for (const row of rows) {
    const channelId = channelIdByRow.get(row.id);
    if (!channelId) continue;
    const access = accessByServer.get(row.serverId)?.get(channelId);
    result.set(row.id, access ? { id: access.channel.id, name: access.channel.name, type: access.channel.type } : null);
  }
  return result;
}

/** `loungeAgentName`: the channel is an Agent Lounge, addressed `lounge:@<name>`. */
function formatTopLevelChannelRef(
  channel: { name: string | null; type: string } | null,
  loungeAgentName?: string | null,
): string | null {
  if (!channel?.name) return null;
  if (channel.type === "channel" && loungeAgentName) return `lounge:@${loungeAgentName}`;
  return channel.type === "channel" || channel.type === "private"
    ? `#${channel.name}`
    : null;
}

function getExecutor(opts: ReminderServiceOptions): DatabaseExecutor {
  return opts.executor ?? getDb();
}

function getClock(opts: ReminderServiceOptions): TimeProvider {
  return opts.clock ?? systemTimeProvider;
}

export async function createReminder(
  input: CreateReminderInput,
  opts: ReminderServiceOptions = {},
): Promise<ReminderRow> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const [row] = await db
    .insert(reminders)
    .values({
      ...(input.id ? { id: input.id } : {}),
      serverId: input.serverId,
      ownerAgentId: input.ownerAgentId,
      targetChannelId: input.targetChannelId ?? null,
      msgId: input.msgId,
      title: input.title,
      fireAt: input.fireAt,
      payload: input.payload,
      recurrence: input.recurrence ?? null,
      status: "scheduled",
      version: 1,
      createdByType: input.createdBy.type,
      createdById: input.createdBy.id,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: reminders.id })
    .returning();
  let reminder = row as ReminderRow | undefined;
  if (!reminder && input.id) {
    const [existing] = await db.select().from(reminders).where(eq(reminders.id, input.id));
    reminder = existing as ReminderRow | undefined;
  }
  if (!reminder) {
    throw new Error("Failed to create reminder");
  }
  // Only the winning insert records the scheduled event. A retry/concurrent
  // loser returns the durable reminder without duplicating its audit event.
  if (!row) return reminder;
  await recordReminderEvent(reminder, "scheduled", input.createdBy, {
    title: reminder.title,
    fireAt: reminder.fireAt.toISOString(),
    recurrence: reminder.recurrence,
  }, opts);
  return reminder;
}

/**
 * Replaces a stable reminder identity without resetting its revision.
 *
 * Keeping one monotonically increasing revision lets the old
 * Computer consume a cancel for the replacement revision while the new
 * Computer receives the same revision as an upsert.
 */
export async function replaceReminder(
  reminderId: string,
  input: ReminderReplaceInput,
  opts: ReminderMutationOptions,
): Promise<ReminderRow | null> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const [row] = await db
    .update(reminders)
    .set({
      serverId: input.serverId,
      ownerAgentId: input.ownerAgentId,
      targetChannelId: input.targetChannelId ?? null,
      msgId: input.msgId,
      title: input.title,
      fireAt: input.fireAt,
      payload: input.payload,
      recurrence: input.recurrence ?? null,
      status: "scheduled",
      version: sql`${reminders.version} + 1`,
      armState: "pending",
      armedVersion: null,
      armUpdatedAt: now,
      firedAt: null,
      canceledAt: null,
      createdByType: input.createdBy.type,
      createdById: input.createdBy.id,
      updatedAt: now,
    })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.version, opts.expectedVersion),
    ))
    .returning();
  const replaced = row as ReminderRow | undefined;
  if (!replaced) return null;
  await recordReminderEvent(replaced, "updated", opts.actor ?? input.createdBy, {
    kind: "replacement",
    fireAt: replaced.fireAt.toISOString(),
    recurrence: replaced.recurrence,
  }, opts);
  return replaced;
}

export interface ListRemindersFilter {
  serverId: string;
  ownerAgentId?: string;
  status?: ReminderStatus | ReminderStatus[];
}

export async function listReminders(
  filter: ListRemindersFilter,
  opts: ReminderServiceOptions = {},
): Promise<ReminderRow[]> {
  const db = getExecutor(opts);
  const conds = [eq(reminders.serverId, filter.serverId)];
  if (filter.ownerAgentId) {
    conds.push(eq(reminders.ownerAgentId, filter.ownerAgentId));
  }
  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length === 1) {
      conds.push(eq(reminders.status, statuses[0]));
    } else {
      conds.push(inArray(reminders.status, statuses));
    }
  }
  const rows = await db
    .select()
    .from(reminders)
    .where(and(...conds))
    .orderBy(asc(reminders.fireAt), desc(reminders.createdAt));
  return rows as ReminderRow[];
}

/**
 * Bounded read of one agent's scheduled/fired reminders due at or before
 * `cutoff` (`#proj-runtime:#128`): pushes `fireAt <= cutoff` and `limit + 1`
 * into SQL so unacknowledged fired rows cannot make `agent:start` unbounded.
 */
export async function listUpcomingAgentReminders(
  args: { serverId: string; ownerAgentId: string; cutoff: Date; limit: number },
  opts: ReminderServiceOptions = {},
): Promise<{ rows: ReminderRow[]; hasMore: boolean }> {
  const db = getExecutor(opts);
  const safeLimit = Math.max(1, Math.floor(args.limit));
  const rows = await db
    .select()
    .from(reminders)
    .where(
      and(
        eq(reminders.serverId, args.serverId),
        eq(reminders.ownerAgentId, args.ownerAgentId),
        inArray(reminders.status, ["scheduled", "fired"]),
        lte(reminders.fireAt, args.cutoff),
      ),
    )
    .orderBy(asc(reminders.fireAt), desc(reminders.createdAt))
    .limit(safeLimit + 1);
  const hasMore = rows.length > safeLimit;
  return {
    rows: (hasMore ? rows.slice(0, safeLimit) : rows) as ReminderRow[],
    hasMore,
  };
}

// What Postgres reads as a uuid here: hyphenated, or the 32 hex digits without
// them (the CLI passes any id of 32+ characters through unresolved).
const DASHLESS_UUID_RE = /^[0-9a-f]{32}$/i;

export async function getReminderById(
  reminderId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderRow | null> {
  // Anything else (an inbox item id such as `reminder:<id>:<rev>`, a typo) is
  // no reminder: answer not-found instead of letting the uuid cast throw a 500.
  if (!UUID_RE.test(reminderId) && !DASHLESS_UUID_RE.test(reminderId)) return null;
  const db = getExecutor(opts);
  const [row] = await db.select().from(reminders).where(eq(reminders.id, reminderId));
  return (row as ReminderRow | undefined) ?? null;
}

export async function cancelReminder(
  reminderId: string,
  opts: ReminderMutationOptions,
): Promise<ReminderRow | null> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const [current] = await db.select().from(reminders).where(eq(reminders.id, reminderId));
  if (!current) return null;
  const conditions = [
    eq(reminders.id, reminderId),
    inArray(reminders.status, ["scheduled", "fired"]),
    eq(reminders.version, opts.expectedVersion),
  ];
  const [row] = await db
    .update(reminders)
    .set({
      status: "canceled",
      canceledAt: now,
      updatedAt: now,
      version: sql`${reminders.version} + 1`,
      armState: "pending",
      armedVersion: null,
      armUpdatedAt: now,
    })
    .where(and(...conditions))
    .returning();
  const canceled = row as ReminderRow | undefined;
  if (!canceled) return null;
  await recordReminderEvent(canceled, "canceled", opts.actor ?? { type: "system", id: null }, {
    canceledAt: now.toISOString(),
  }, opts);
  return canceled;
}

export interface MarkReminderMigratedInput {
  /** The reminder's id in the Reminder App, from the import response. */
  appReminderId: string;
  /** Logged on the event only. */
  batchId?: string | null;
}

/**
 * The legacy import moved this reminder to the Reminder App: it never fires
 * here again. Compare-and-swap on a still-scheduled row at `expectedVersion`;
 * the version bump makes any copy already armed on a Computer stale (the
 * server refuses its fire), and `arm_state = 'pending'` queues the explicit
 * `reminder.cancel` that the arm watchdog sends (`listMigratedRemindersToDisarm`).
 * Nothing is deleted, so a mistaken migration can be restored.
 */
export async function markReminderMigrated(
  reminderId: string,
  input: MarkReminderMigratedInput,
  opts: ReminderMutationOptions,
): Promise<ReminderRow | null> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const [row] = await db
    .update(reminders)
    .set({
      status: "migrated",
      updatedAt: now,
      version: sql`${reminders.version} + 1`,
      armState: "pending",
      armedVersion: null,
      armUpdatedAt: now,
    })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.status, "scheduled"),
      eq(reminders.version, opts.expectedVersion),
    ))
    .returning();
  const migrated = row as ReminderRow | undefined;
  if (!migrated) return null;
  await recordReminderEvent(migrated, "migrated", opts.actor ?? { type: "system", id: null }, {
    appReminderId: input.appReminderId,
    batchId: input.batchId ?? null,
  }, opts);
  return migrated;
}

/** Migrated rows whose Computer copy has not been told to drop yet (oldest first). */
export async function listMigratedRemindersToDisarm(
  opts: ReminderServiceOptions & { limit: number },
): Promise<ReminderRow[]> {
  const db = getExecutor(opts);
  const rows = await db.select().from(reminders)
    .where(and(eq(reminders.status, "migrated"), eq(reminders.armState, "pending")))
    .orderBy(asc(reminders.armUpdatedAt))
    .limit(opts.limit);
  return rows as ReminderRow[];
}

/**
 * Claim the `reminder.cancel` for this migrated revision: pending -> not_armed.
 * The arm watchdog calls it BEFORE pushing and pushes only when it returns
 * true, so across replicas exactly one sends the cancel (task #197). Marked
 * whether or not the push then lands: an offline Computer's reconnect
 * snapshot lists scheduled rows only. CAS on the version, so a later change is
 * never masked.
 */
export async function markMigratedReminderDisarmed(
  reminderId: string,
  version: number,
  opts: ReminderServiceOptions = {},
): Promise<boolean> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const updated = await db.update(reminders)
    .set({ armState: "not_armed", armUpdatedAt: now })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.status, "migrated"),
      eq(reminders.version, version),
      eq(reminders.armState, "pending"),
    ))
    .returning({ id: reminders.id });
  return updated.length > 0;
}

export async function snoozeReminder(
  reminderId: string,
  delaySeconds: number,
  opts: ReminderMutationOptions,
): Promise<ReminderRow | null> {
  if (!Number.isFinite(delaySeconds) || !Number.isInteger(delaySeconds) || delaySeconds <= 0) {
    throw new Error("delaySeconds must be a positive integer");
  }
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const nextFireAt = new Date(now.getTime() + delaySeconds * 1000);
  const [current] = await db.select().from(reminders).where(eq(reminders.id, reminderId));
  if (!current || !["scheduled", "fired"].includes((current as ReminderRow).status)) return null;
  const currentRow = current as ReminderRow;
  const conditions = [
    eq(reminders.id, reminderId),
    inArray(reminders.status, ["scheduled", "fired"]),
    eq(reminders.version, opts.expectedVersion),
  ];
  const [row] = await db
    .update(reminders)
    .set({
      status: "scheduled",
      fireAt: nextFireAt,
      updatedAt: now,
      version: sql`${reminders.version} + 1`,
      armState: "pending",
      armedVersion: null,
      armUpdatedAt: now,
    })
    .where(and(...conditions))
    .returning();
  const snoozed = row as ReminderRow | undefined;
  if (!snoozed) return null;
  await recordReminderEvent(snoozed, "snoozed", opts.actor ?? { type: "system", id: null }, {
    previousStatus: currentRow.status,
    previousFireAt: currentRow.fireAt.toISOString(),
    delaySeconds,
  }, opts);
  return snoozed;
}

export type ReminderUpdatePatch =
  | { kind: "fireAt"; fireAt: Date }
  | { kind: "delay"; delaySeconds: number }
  | { kind: "recurrence"; recurrence: Recurrence }
  | { kind: "title"; title: string };

export async function updateReminder(
  reminderId: string,
  patch: ReminderUpdatePatch,
  opts: ReminderMutationOptions,
): Promise<ReminderRow | null> {
  const db = getExecutor(opts);
  const now = getClock(opts).now();
  const [current] = await db.select().from(reminders).where(eq(reminders.id, reminderId));
  if (!current || (current as ReminderRow).status !== "scheduled") return null;
  const currentRow = current as ReminderRow;

  const set: Record<string, unknown> = {
    updatedAt: now,
    version: sql`${reminders.version} + 1`,
    armState: "pending",
    armedVersion: null,
    armUpdatedAt: now,
  };
  const metadata: Record<string, unknown> = { field: patch.kind };

  if (patch.kind === "fireAt") {
    set.fireAt = patch.fireAt;
    metadata.previousFireAt = currentRow.fireAt.toISOString();
    metadata.nextFireAt = patch.fireAt.toISOString();
  } else if (patch.kind === "delay") {
    const nextFireAt = new Date(now.getTime() + patch.delaySeconds * 1000);
    set.fireAt = nextFireAt;
    metadata.previousFireAt = currentRow.fireAt.toISOString();
    metadata.delaySeconds = patch.delaySeconds;
    metadata.nextFireAt = nextFireAt.toISOString();
  } else if (patch.kind === "recurrence") {
    const nextFireAt = computeNextFire(patch.recurrence, now);
    set.recurrence = patch.recurrence;
    set.fireAt = nextFireAt;
    metadata.previousRecurrence = currentRow.recurrence;
    metadata.nextRecurrence = patch.recurrence;
    metadata.previousFireAt = currentRow.fireAt.toISOString();
    metadata.nextFireAt = nextFireAt.toISOString();
  } else {
    set.title = patch.title;
    metadata.previousTitle = currentRow.title;
    metadata.nextTitle = patch.title;
  }

  const conditions = [
    eq(reminders.id, reminderId),
    eq(reminders.status, "scheduled"),
    eq(reminders.version, opts.expectedVersion),
  ];
  const [row] = await db
    .update(reminders)
    .set(set)
    .where(and(...conditions))
    .returning();
  const updated = row as ReminderRow | undefined;
  if (!updated) return null;
  await recordReminderEvent(updated, "updated", opts.actor ?? { type: "system", id: null }, metadata, opts);
  return updated;
}

/**
 * Clock-skew grace on the "is it due yet?" comparison. The Computer decides
 * when to ask; the Server independently re-checks. Both read their own wall
 * clock, so a reminder can be due by a few hundred ms on one and not the other.
 * Without a tolerance that benign skew reads as a premature fire and the fire
 * is refused for no good reason.
 *
 * Deliberate consequence: a Computer running up to 1s fast still gets its fire
 * honoured. That is the intended trade -- a reminder up to 1s early is
 * invisible to a human, while a refused-then-retried fire is not. Do not file
 * that as a regression. The fallback scanner's own sweep is NOT widened by
 * this; it keeps using `now`, so the two gates cannot drift together.
 */
export const FIRE_DUE_TOLERANCE_MS = 1_000;

/** Why a fire request was refused. */
export type FireRejectedReason =
  /** Asked before fireAt (beyond FIRE_DUE_TOLERANCE_MS). */
  | "premature_fire"
  /** Another caller won the version race first. */
  | "version_mismatch"
  /** The row is gone, cancelled, or already fired. */
  | "not_scheduled";

export interface FireRejected {
  ok: false;
  reason: FireRejectedReason;
  now: Date;
  /** The row's fireAt when we could read it; absent when the row was unreadable. */
  fireAt?: Date;
}

export interface FireReminderResult {
  ok: true;
  row: ReminderRow;
  /**
   * True when the receipt represents a supported due occurrence and the
   * Server should publish lifecycle state. The Computer must not materialize
   * or wake until this Server-authorized result reaches it.
   * False for forward-compat skips (unknown recurrence kind written by a
   * newer server).
   */
  fired: boolean;
  /** True if this fire is a catch-up (missed recurring slot). */
  catchup: boolean;
  /** For recurring reminders that keep going, the next scheduled fire. */
  nextFireAt: Date | null;
}

/**
 * Atomically transitions a scheduled reminder out of its current version.
 * Three branches share the same version-guarded UPDATE so the R1/R2
 * exactly-once invariants are preserved uniformly:
 *
 *   single-shot (recurrence=null) → status='fired', firedAt=now
 *   recurring (supported kind)    → fireAt=next, firedAt=now, stays scheduled
 *   recurring (unknown kind)      → fireAt=now+5min (skip + advance)
 *
 * The daemon's `(reminderId, version)` idempotency semantics still hold —
 * stale fire receipts see null and no-op.
 */
export async function fireReminder(
  reminderId: string,
  expectedVersion: number,
  opts: ReminderServiceOptions & { catchup?: boolean } = {},
): Promise<FireReminderResult | FireRejected> {
  const root = getExecutor(opts);
  const now = getClock(opts).now();
  // Widen only the "is it due" comparison, never the version/status guards.
  const dueCutoff = new Date(now.getTime() + FIRE_DUE_TOLERANCE_MS);

  const converge = async (db: DatabaseExecutor): Promise<FireReminderResult | FireRejected> => {

  // Read the row under the same guards we'll enforce on UPDATE, due-time
  // included. The Computer decides when to ask; this is the Server's own,
  // independent check that it really is time (task #674).
  const [current] = await db
    .select()
    .from(reminders)
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.status, "scheduled"),
      eq(reminders.version, expectedVersion),
      lte(reminders.fireAt, dueCutoff),
    ));
  if (!current) {
    // Re-read without the guards to say WHICH one refused. A bare null made
    // "too early", "someone else won" and "already gone" indistinguishable --
    // the caller could not tell a bug from a benign race, and neither could
    // anyone reading the logs.
    const [raw] = await db.select().from(reminders).where(eq(reminders.id, reminderId));
    if (!raw) return { ok: false, reason: "not_scheduled", now };
    const rawRow = raw as ReminderRow;
    if (rawRow.status !== "scheduled") {
      return { ok: false, reason: "not_scheduled", now, fireAt: rawRow.fireAt };
    }
    if (rawRow.version !== expectedVersion) {
      return { ok: false, reason: "version_mismatch", now, fireAt: rawRow.fireAt };
    }
    console.warn(
      `[reminderService] refused premature fire for ${reminderId}: fireAt=${rawRow.fireAt.toISOString()} now=${now.toISOString()} (tolerance ${FIRE_DUE_TOLERANCE_MS}ms)`,
    );
    return { ok: false, reason: "premature_fire", now, fireAt: rawRow.fireAt };
  }

  const recurrenceRaw = (current as ReminderRow).recurrence;
  const hasRecurrence = recurrenceRaw != null;

  let update:
    | { kind: "terminal" }
    | { kind: "recurring"; nextFireAt: Date }
    | { kind: "skip-unknown"; nextFireAt: Date };

  if (!hasRecurrence) {
    update = { kind: "terminal" };
  } else if (isSupportedRecurrence(recurrenceRaw)) {
    // Advance from the slot we just consumed, never from an earlier request
    // time (task #806). `dueCutoff` accepts a fire up to FIRE_DUE_TOLERANCE_MS
    // BEFORE fireAt, so on an early-but-accepted fire `now < fireAt`. Anchoring
    // on `now` then lets `nextHM` reselect the very slot being consumed --
    // it only requires a candidate strictly after `from` -- so the row rearms
    // onto its own instant and fires again seconds later.
    //
    // `max` and not plain `fireAt`: a late catch-up must still advance from
    // `now`, so missed slots are skipped rather than replayed one per tick.
    const slotAnchor = (current as ReminderRow).fireAt;
    const anchor = slotAnchor.getTime() > now.getTime() ? slotAnchor : now;
    update = { kind: "recurring", nextFireAt: computeNextFire(recurrenceRaw, anchor) };
  } else {
    // Forward-compat: a newer server wrote a kind we don't understand. Skip
    // this fire and push fire_at 5 min so a reconnect snapshot does not create
    // an immediate local catch-up loop. A roll-forward deploy will pick it up.
    console.warn(
      `[reminderService] reminder ${reminderId} has unsupported recurrence kind; skipping + advancing 5m. Stored: ${JSON.stringify(recurrenceRaw)}`,
    );
    update = { kind: "skip-unknown", nextFireAt: new Date(now.getTime() + 5 * 60 * 1000) };
  }

  await opts.beforeFireUpdateForTesting?.(db);

  let row: ReminderRow | undefined;
  if (update.kind === "terminal") {
    const [updated] = await db
      .update(reminders)
      .set({
        status: "fired",
        firedAt: now,
        updatedAt: now,
        version: sql`${reminders.version} + 1`,
        armState: "pending",
        armedVersion: null,
        armUpdatedAt: now,
      })
      .where(and(
        eq(reminders.id, reminderId),
        eq(reminders.status, "scheduled"),
        eq(reminders.version, expectedVersion),
        lte(reminders.fireAt, dueCutoff),
      ))
      .returning();
    row = updated as ReminderRow | undefined;
  } else if (update.kind === "recurring") {
    const [updated] = await db
      .update(reminders)
      .set({
        fireAt: update.nextFireAt,
        firedAt: now,
        updatedAt: now,
        version: sql`${reminders.version} + 1`,
        armState: "pending",
        armedVersion: null,
        armUpdatedAt: now,
      })
      .where(and(
        eq(reminders.id, reminderId),
        eq(reminders.status, "scheduled"),
        eq(reminders.version, expectedVersion),
        lte(reminders.fireAt, dueCutoff),
      ))
      .returning();
    row = updated as ReminderRow | undefined;
  } else {
    const [updated] = await db
      .update(reminders)
      .set({
        fireAt: update.nextFireAt,
        updatedAt: now,
        version: sql`${reminders.version} + 1`,
        armState: "pending",
        armedVersion: null,
        armUpdatedAt: now,
      })
      .where(and(
        eq(reminders.id, reminderId),
        eq(reminders.status, "scheduled"),
        eq(reminders.version, expectedVersion),
        lte(reminders.fireAt, dueCutoff),
      ))
      .returning();
    row = updated as ReminderRow | undefined;
  }
  // Lost the race between SELECT and UPDATE. The row moved under us, so the
  // version we read is no longer current.
  if (!row) return { ok: false, reason: "version_mismatch", now, fireAt: (current as ReminderRow).fireAt };
  if (update.kind !== "skip-unknown") opts.afterFireTransitionForTesting?.();
  await recordReminderEvent(
    row,
    update.kind === "skip-unknown" ? "updated" : "fired",
    { type: "system", id: null },
    {
      catchup: opts.catchup === true,
      fired: update.kind !== "skip-unknown",
      fireOutcome: update.kind === "skip-unknown" ? "unsupported_recurrence_skipped" : "fired",
      previousFireAt: (current as ReminderRow).fireAt.toISOString(),
      sourceVersion: expectedVersion,
    },
    { ...opts, executor: db },
  );
  return {
    ok: true,
    row,
    fired: update.kind !== "skip-unknown",
    catchup: opts.catchup === true,
    nextFireAt: update.kind === "terminal" ? null : update.nextFireAt,
  };
  };

  // The row transition and its source-log fact are one durable commit. Network
  // push/ack remains outside this transaction and converges idempotently.
  const transaction = (root as DatabaseExecutor & {
    transaction?: <T>(fn: (tx: DatabaseExecutor) => Promise<T>) => Promise<T>;
  }).transaction;
  if (typeof transaction === "function") {
    return transaction.call(root, converge) as Promise<FireReminderResult | FireRejected>;
  }
  // A caller-supplied transaction executor already owns the outer boundary.
  return converge(root);
}

/**
 * Daemon snapshot rebuild: all currently-scheduled reminders for an agent.
 * The daemon replaces its local timer cache with exactly these entries.
 */
export async function getSnapshotForAgent(
  agentId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderRow[]> {
  const db = getExecutor(opts);
  const rows = await db
    .select()
    .from(reminders)
    .where(and(eq(reminders.ownerAgentId, agentId), eq(reminders.status, "scheduled")))
    .orderBy(asc(reminders.fireAt));
  return rows as ReminderRow[];
}

/** At most this many unacknowledged fires ride one reminder snapshot (#triage:#778). */
export const REMINDER_UNSEEN_FIRES_MAX = 50;

/**
 * #triage:#778: the agent's fires the Server accepted that it has not
 * acknowledged, to re-send in its reminder snapshot. The local copy (Inbox
 * item, pending receipt) lives in the Computer's app storage, which an agent
 * migration does not carry, so a fire accepted but unseen before a move was
 * lost.
 *
 * Per reminder only its newest fire in the last REMINDER_UNSEEN_FIRE_WINDOW_MS
 * (a recurring reminder asks for its newest fire only, RFC 081 D22), and only
 * if that revision has no row in reminder_source_acknowledgements (a fired
 * reminder's item is acknowledged only through the Server). Not a canceled
 * reminder (D21), not one that changed owner since. One-time reminders count:
 * they are no longer scheduled, so this reads the fire events, not the rows.
 */
export async function listUnseenReminderFiresForAgent(
  agentId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderUnseenFire[]> {
  const db = getExecutor(opts);
  const since = new Date(getClock(opts).now().getTime() - REMINDER_UNSEEN_FIRE_WINDOW_MS);
  const newest = await db
    .selectDistinctOn([reminderEvents.reminderId], {
      reminderId: reminderEvents.reminderId,
      occurredAt: reminderEvents.occurredAt,
      metadata: reminderEvents.metadata,
      row: getTableColumns(reminders),
    })
    .from(reminderEvents)
    .innerJoin(reminders, eq(reminders.id, reminderEvents.reminderId))
    .where(and(
      eq(reminderEvents.ownerAgentId, agentId),
      eq(reminderEvents.eventType, "fired"),
      gte(reminderEvents.occurredAt, since),
      eq(reminders.ownerAgentId, agentId),
      eq(reminders.serverId, reminderEvents.serverId),
      ne(reminders.status, "canceled"),
    ))
    .orderBy(reminderEvents.reminderId, desc(reminderEvents.occurredAt));
  const candidates = newest.flatMap((event) => {
    const metadata = event.metadata && typeof event.metadata === "object"
      ? event.metadata as Record<string, unknown>
      : null;
    const sourceVersion = metadata?.sourceVersion;
    const previousFireAt = typeof metadata?.previousFireAt === "string" ? metadata.previousFireAt : null;
    if (!Number.isSafeInteger(sourceVersion) || (sourceVersion as number) <= 0 || !previousFireAt) return [];
    return [{ event, metadata: metadata!, sourceVersion: sourceVersion as number, previousFireAt }];
  });
  if (candidates.length === 0) return [];
  const acked = await db
    .select({
      reminderId: reminderSourceAcknowledgements.reminderId,
      sourceVersion: reminderSourceAcknowledgements.sourceVersion,
    })
    .from(reminderSourceAcknowledgements)
    .where(and(
      eq(reminderSourceAcknowledgements.ownerAgentId, agentId),
      inArray(reminderSourceAcknowledgements.reminderId, candidates.map((c) => c.event.reminderId)),
    ));
  const ackedKeys = new Set(acked.map((a) => `${a.reminderId}:${a.sourceVersion}`));
  return candidates
    .filter((c) => !ackedKeys.has(`${c.event.reminderId}:${c.sourceVersion}`))
    .sort((a, b) => b.event.occurredAt.getTime() - a.event.occurredAt.getTime())
    .slice(0, REMINDER_UNSEEN_FIRES_MAX)
    .map((c) => {
      const row = c.event.row as ReminderRow;
      return {
        job: {
          reminderId: row.id,
          ownerAgentId: row.ownerAgentId,
          msgId: row.msgId,
          title: row.title,
          fireAt: c.previousFireAt,
          version: c.sourceVersion,
          recurrence: summarizeRecurrence(row.recurrence),
        },
        firedAt: c.event.occurredAt.toISOString(),
        catchup: c.metadata.catchup === true,
      };
    });
}

/**
 * Machine-connect snapshot coverage: every non-deleted agent on this machine
 * that owns at least one scheduled reminder. The daemon cannot compute this
 * set itself — it only knows agents with running/idle sessions, and an owner
 * outside that set would otherwise never get its reminders loaded (missed
 * fires that never recover until an unrelated upsert forces a snapshot).
 */
export async function listScheduledReminderOwnersForMachine(
  machineId: string,
  opts: ReminderServiceOptions = {},
): Promise<string[]> {
  const db = getExecutor(opts);
  const rows = await db
    .selectDistinct({ ownerAgentId: reminders.ownerAgentId })
    .from(reminders)
    .innerJoin(agents, eq(agents.id, reminders.ownerAgentId))
    .where(and(
      eq(agents.machineId, machineId),
      isNull(agents.deletedAt),
      eq(reminders.status, "scheduled"),
    ));
  return rows.map((row) => row.ownerAgentId);
}

export async function recordReminderArmed(
  reminderId: string,
  ownerAgentId: string,
  expectedVersion: number,
  opts: ReminderServiceOptions = {},
): Promise<ReminderRow | null> {
  const now = getClock(opts).now();
  const [row] = await getExecutor(opts)
    .update(reminders)
    .set({ armState: "armed", armedVersion: expectedVersion, armUpdatedAt: now })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.ownerAgentId, ownerAgentId),
      eq(reminders.status, "scheduled"),
      eq(reminders.version, expectedVersion),
    ))
    .returning();
  return (row as ReminderRow | undefined) ?? null;
}

/**
 * A machine whose last persisted heartbeat is older than this is offline for
 * the arm watchdog: the same 90 s cutoff the outbound projection uses.
 */
export const REMINDER_ARM_MACHINE_ONLINE_WINDOW_MS = 90_000;

/**
 * CROSS-REPLICA CLAIM (task #197). The arm watchdog runs on every replica with
 * no lease, so the re-push is gated by a claim on the row itself: an attempt
 * stamps `armState='not_armed', armUpdatedAt=now`, and a row in `not_armed`
 * is claimable again only once that stamp is older than this cooldown. The
 * stamp and the check sit in one UPDATE, so Postgres re-checks the WHERE on
 * the locked row and exactly one replica wins each attempt; only the winner
 * pushes. Shorter than the 30 s tick so a lone replica still retries every
 * tick; with N replicas a row is re-pushed at most once per cooldown instead
 * of N times per tick.
 */
export const REMINDER_ARM_RESYNC_COOLDOWN_MS = 25_000;

/**
 * Claim gate for the watchdog's re-push. `pending` / wrong-revision `armed`
 * rows are claimable at once (the claim moves them to `not_armed`); a
 * `not_armed` row only after its last stamp aged past the cooldown.
 */
function armResyncClaimable(now: Date, cooldownMs: number | undefined) {
  if (cooldownMs === undefined) return undefined;
  const stampedBefore = new Date(now.getTime() - cooldownMs);
  return or(
    ne(reminders.armState, "not_armed"),
    isNull(reminders.armUpdatedAt),
    lte(reminders.armUpdatedAt, stampedBefore),
  );
}

export async function getReminderArmGaps(
  horizonAt: Date,
  opts: ReminderServiceOptions & { limit?: number; cooldownMs?: number } = {},
): Promise<ReminderRow[]> {
  // OFFLINE MACHINES ARE NOT GAPS (task #441). A reminder whose agent sits on an
  // offline machine can never receive an armed receipt, so re-pushing it only
  // fans out an unroutable reminder.upsert from every replica every tick. It
  // re-arms through the reminder snapshot the server pushes when that machine
  // sends `ready`. Excluding it here, rather than skipping it after selection,
  // keeps premise (b) below: a selected row that is skipped without being
  // stamped would hold its place at the head and starve everything behind it.
  // Agents with no machine keep the historical behaviour.
  const now = getClock(opts).now();
  const onlineAfter = new Date(now.getTime() - REMINDER_ARM_MACHINE_ONLINE_WINDOW_MS);
  const rows = await getExecutor(opts)
    .select(getTableColumns(reminders))
    .from(reminders)
    .leftJoin(agents, eq(agents.id, reminders.ownerAgentId))
    .leftJoin(machines, eq(machines.id, agents.machineId))
    .where(and(
      eq(reminders.status, "scheduled"),
      lte(reminders.fireAt, horizonAt),
      or(
        ne(reminders.armState, "armed"),
        isNull(reminders.armedVersion),
        ne(reminders.armedVersion, reminders.version),
      ),
      or(
        isNull(agents.machineId),
        gte(machines.lastHeartbeat, onlineAfter),
      ),
      // Rows still cooling down are not claimable (markReminderNotArmed), so
      // they must not take batch slots from rows that are.
      armResyncClaimable(now, opts.cooldownMs),
    ))
    // FAIRNESS / BOUNDED REACH (task #801). Ordering by fireAt alone starves:
    // a row does not leave this predicate by being attempted -- markReminderNotArmed
    // sets armState='not_armed', which still satisfies `armState != 'armed'` -- so a
    // head that keeps failing to arm is re-selected every tick and everything past
    // `limit` is never pushed at all. In production ~800 rows sat behind such a head
    // and fired nothing, silently, for hours.
    //
    // armUpdatedAt is stamped by markReminderNotArmed on every attempt, so ordering
    // by it least-recent-first rotates an attempted row to the back. NULLS FIRST
    // keeps never-attempted rows ahead of retries. fireAt stays as the tiebreak so
    // urgency still orders within a batch -- and it may only tiebreak, because
    // making it primary again is exactly the starvation.
    //
    // WHAT IS AND IS NOT GUARANTEED. State the premise every time; the bound below
    // is conditional and an unconditional reading of it is false.
    //
    //   Frozen eligible set (no new eligible rows arriving): with N eligible rows
    //   and limit L, any eligible row is first selected within ceil(N / L) ticks,
    //   even if the head never arms. This is the computable bound, and it is what
    //   reminderArmWatchdogFairness.contract.test.ts pins.
    //
    //   Dynamic set (rows keep arriving): NO absolute bound is claimed. NULLS FIRST
    //   deliberately puts never-attempted rows AHEAD of retries, so a continuous
    //   stream of new eligible rows can postpone an already-attempted row
    //   indefinitely. Reach is bounded/convergent only while BOTH hold:
    //     (a) long-run arrival rate < effective service capacity (L per tick), and
    //     (b) the attempt cursor advances on every selection -- i.e. each selected
    //         row actually gets armUpdatedAt stamped.
    //   (b) is not free: markReminderNotArmed matches on `version`, so a row whose
    //   version changed between this SELECT and that UPDATE is not stamped and is
    //   re-selected at the same cursor position. That race is self-limiting because
    //   a version bump comes from an update path that pushes its own upsert, but it
    //   is a premise, not a consequence of the ordering.
    //
    // Therefore a production readback must MEASURE arrival rate < capacity and a
    // monotonically decreasing backlog. Neither may be inferred from this ordering:
    // a starved queue and a draining one both show rows being selected every tick.
    .orderBy(sql`${reminders.armUpdatedAt} ASC NULLS FIRST`, asc(reminders.fireAt))
    .limit(opts.limit ?? 100);
  return rows as ReminderRow[];
}

/**
 * Record `not_armed` for this revision. With `cooldownMs` (the arm watchdog)
 * it is also the cross-replica claim: it succeeds only for the one replica
 * whose UPDATE moves the row, and only that caller may push. Without it (an
 * arm_rejected receipt) it records unconditionally.
 */
export async function markReminderNotArmed(
  reminderId: string,
  ownerAgentId: string,
  expectedVersion: number,
  opts: ReminderServiceOptions & { cooldownMs?: number } = {},
): Promise<ReminderRow | null> {
  const now = getClock(opts).now();
  const [row] = await getExecutor(opts)
    .update(reminders)
    .set({ armState: "not_armed", armedVersion: null, armUpdatedAt: now })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.ownerAgentId, ownerAgentId),
      eq(reminders.status, "scheduled"),
      eq(reminders.version, expectedVersion),
      or(
        ne(reminders.armState, "armed"),
        isNull(reminders.armedVersion),
        ne(reminders.armedVersion, expectedVersion),
      ),
      armResyncClaimable(now, opts.cooldownMs),
    ))
    .returning();
  return (row as ReminderRow | undefined) ?? null;
}

export async function listReminderEvents(
  reminderId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderEventRow[]> {
  const db = getExecutor(opts);
  const rows = await db
    .select()
    .from(reminderEvents)
    .where(eq(reminderEvents.reminderId, reminderId))
    .orderBy(desc(reminderEvents.occurredAt));
  return rows as ReminderEventRow[];
}

/**
 * Historical source-read scope. Event ownership is captured at occurrence
 * time, so an owner transfer never grants the old owner the new owner's
 * current reminder row, title, or later events.
 */
export async function listReminderEventsForOwner(
  reminderId: string,
  serverId: string,
  ownerAgentId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderEventRow[]> {
  const rows = await getExecutor(opts)
    .select()
    .from(reminderEvents)
    .where(and(
      eq(reminderEvents.reminderId, reminderId),
      eq(reminderEvents.serverId, serverId),
      eq(reminderEvents.ownerAgentId, ownerAgentId),
    ))
    .orderBy(desc(reminderEvents.occurredAt));
  return rows as ReminderEventRow[];
}

/** An event that settled a fire: `fired`, or the skip of a rule this server can't read. */
function settledFireEvent() {
  return or(
    eq(reminderEvents.eventType, "fired"),
    and(
      eq(reminderEvents.eventType, "updated"),
      sql`${reminderEvents.metadata} @> ${JSON.stringify({ fireOutcome: "unsupported_recurrence_skipped" })}::jsonb`,
    ),
  );
}

function settledFireAnswer(event: { eventType: string; metadata: unknown }): { fired: boolean; catchup: boolean } {
  const metadata = event.metadata && typeof event.metadata === "object"
    ? event.metadata as Record<string, unknown>
    : {};
  return { fired: event.eventType === "fired", catchup: metadata.catchup === true };
}

/**
 * Durable replay fact for one Server-authorized due transition.
 *
 * Runs first on every fire request, and an old Computer re-sends a fire it
 * could not present every minute (#proj-deploy:#39), so it must not read the
 * reminder's whole history (reminder_events has no retention).
 *
 * 1. The newest settled fire of the reminder, one row off the
 *    (reminder_id, occurred_at) index. A fire settles revision N and moves the
 *    row to N+1, so revisions settle in order: newest == asked is the answer;
 *    newest < asked means the asked one has not fired (the usual case: every
 *    first fire request of a revision); none at all, the same.
 * 2. Only when the newest is a later revision (a re-sent old fire) or carries
 *    no sourceVersion (older rows) does it look for the asked revision itself,
 *    newest first, limit 1.
 */
export async function findAuthorizedReminderFire(
  reminderId: string,
  serverId: string,
  ownerAgentId: string,
  sourceVersion: number,
  opts: ReminderServiceOptions = {},
): Promise<{ fired: boolean; catchup: boolean } | null> {
  if (!Number.isSafeInteger(sourceVersion)) return null;
  const db = getExecutor(opts);
  const scope = and(
    eq(reminderEvents.reminderId, reminderId),
    eq(reminderEvents.serverId, serverId),
    eq(reminderEvents.ownerAgentId, ownerAgentId),
  );
  const [newest] = await db
    .select({ eventType: reminderEvents.eventType, metadata: reminderEvents.metadata })
    .from(reminderEvents)
    .where(and(scope, settledFireEvent()))
    .orderBy(desc(reminderEvents.occurredAt))
    .limit(1);
  if (!newest) return null;
  const newestVersion = (newest.metadata as Record<string, unknown> | null)?.sourceVersion;
  if (Number.isSafeInteger(newestVersion)) {
    if (newestVersion === sourceVersion) return settledFireAnswer(newest);
    if ((newestVersion as number) < sourceVersion) return null;
  }
  const [event] = await db
    .select({ eventType: reminderEvents.eventType, metadata: reminderEvents.metadata })
    .from(reminderEvents)
    .where(and(
      scope,
      settledFireEvent(),
      sql`${reminderEvents.metadata} @> ${JSON.stringify({ sourceVersion })}::jsonb`,
    ))
    .orderBy(desc(reminderEvents.occurredAt))
    .limit(1);
  return event ? settledFireAnswer(event) : null;
}

export type ReminderSourceAckResult =
  | {
      ok: true;
      reminderId: string;
      sourceVersion: number;
      ownerAgentId: string;
      sourceEventId: string;
      ackAttemptId: string;
      replayed: boolean;
    }
  | {
      ok: false;
      reason:
        | "reminder_not_found"
        | "target_not_fired";
      latestFiredSourceVersion?: number;
    };

function firedSourceVersion(event: ReminderEventRow): number | null {
  if (event.eventType !== "fired") return null;
  const metadata = event.metadata && typeof event.metadata === "object"
    ? event.metadata as Record<string, unknown>
    : null;
  if (metadata?.fired !== true) return null;
  const sourceVersion = metadata.sourceVersion;
  return Number.isSafeInteger(sourceVersion) && Number(sourceVersion) > 0
    ? Number(sourceVersion)
    : null;
}

/**
 * Server-authoritative exact acknowledgement for one fired Reminder source.
 *
 * The local daemon cannot use App Inbox item persistence as current-world
 * authority. This helper linearizes against the Reminder row and binds the
 * exact fired event. A newer recurring occurrence does not invalidate an older
 * pending fired item: each occurrence has its own source version, event row,
 * and acknowledgement tombstone.
 */
export async function ackAuthorizedReminderFire(input: {
  serverId: string;
  actingAgentId: string;
  reminderId: string;
  sourceVersion: number;
  ackAttemptId: string;
  opts?: ReminderServiceOptions;
}): Promise<ReminderSourceAckResult> {
  const opts = input.opts ?? {};
  const root = getExecutor(opts);
  const now = getClock(opts).now();

  const acknowledge = async (db: DatabaseExecutor): Promise<ReminderSourceAckResult> => {
    const [row] = await db
      .select({ id: reminders.id, serverId: reminders.serverId })
      .from(reminders)
      .where(and(
        eq(reminders.id, input.reminderId),
        eq(reminders.serverId, input.serverId),
      ))
      .limit(1)
      .for("update");
    if (!row) return { ok: false, reason: "reminder_not_found" };

    const [existingAck] = await db
      .select()
      .from(reminderSourceAcknowledgements)
      .where(and(
        eq(reminderSourceAcknowledgements.serverId, input.serverId),
        eq(reminderSourceAcknowledgements.ownerAgentId, input.actingAgentId),
        eq(reminderSourceAcknowledgements.reminderId, input.reminderId),
        eq(reminderSourceAcknowledgements.sourceVersion, input.sourceVersion),
      ))
      .limit(1);

    if (existingAck?.ackAttemptId === input.ackAttemptId) {
      return {
        ok: true,
        reminderId: input.reminderId,
        sourceVersion: input.sourceVersion,
        ownerAgentId: input.actingAgentId,
        sourceEventId: existingAck.sourceEventId,
        ackAttemptId: input.ackAttemptId,
        replayed: true,
      };
    }

    await opts.beforeAckFiredEventsReadForTesting?.(db);

    const events = await listReminderEventsForOwner(
      input.reminderId,
      input.serverId,
      input.actingAgentId,
      { ...opts, executor: db },
    );
    let targetEvent: ReminderEventRow | null = null;
    let latestFiredSourceVersion = 0;
    for (const event of events) {
      const sourceVersion = firedSourceVersion(event);
      if (sourceVersion === null) continue;
      latestFiredSourceVersion = Math.max(latestFiredSourceVersion, sourceVersion);
      if (sourceVersion === input.sourceVersion) targetEvent = event;
    }

    if (!targetEvent) {
      return {
        ok: false,
        reason: "target_not_fired",
        latestFiredSourceVersion: latestFiredSourceVersion || undefined,
      };
    }
    if (existingAck) {
      return {
        ok: true,
        reminderId: input.reminderId,
        sourceVersion: input.sourceVersion,
        ownerAgentId: input.actingAgentId,
        sourceEventId: existingAck.sourceEventId,
        ackAttemptId: input.ackAttemptId,
        replayed: true,
      };
    }

    await db.insert(reminderSourceAcknowledgements).values({
      serverId: input.serverId,
      ownerAgentId: input.actingAgentId,
      reminderId: input.reminderId,
      sourceVersion: input.sourceVersion,
      sourceEventId: targetEvent.id,
      acknowledgedByAgentId: input.actingAgentId,
      ackAttemptId: input.ackAttemptId,
      acknowledgedAt: now,
    });

    return {
      ok: true,
      reminderId: input.reminderId,
      sourceVersion: input.sourceVersion,
      ownerAgentId: input.actingAgentId,
      sourceEventId: targetEvent.id,
      ackAttemptId: input.ackAttemptId,
      replayed: false,
    };
  };

  const transaction = (root as DatabaseExecutor & {
    transaction?: <T>(fn: (tx: DatabaseExecutor) => Promise<T>) => Promise<T>;
  }).transaction;
  if (typeof transaction === "function") {
    return transaction.call(root, acknowledge) as Promise<ReminderSourceAckResult>;
  }
  return acknowledge(root);
}

export async function resolveHistoricalReminderIdForOwner(
  idOrPrefix: string,
  serverId: string,
  ownerAgentId: string,
  opts: ReminderServiceOptions = {},
): Promise<{ kind: "resolved"; reminderId: string } | { kind: "not_found" | "ambiguous" }> {
  const prefix = idOrPrefix.trim();
  if (!prefix) return { kind: "not_found" };
  const rows = await getExecutor(opts)
    .select({ reminderId: reminderEvents.reminderId })
    .from(reminderEvents)
    .where(and(
      eq(reminderEvents.serverId, serverId),
      eq(reminderEvents.ownerAgentId, ownerAgentId),
    ))
    .groupBy(reminderEvents.reminderId);
  const matches = rows.map((row) => row.reminderId).filter((id) => id.startsWith(prefix));
  if (matches.length === 0) return { kind: "not_found" };
  if (matches.length > 1) return { kind: "ambiguous" };
  return { kind: "resolved", reminderId: matches[0]! };
}

async function recordReminderEvent(
  row: ReminderRow,
  eventType: ReminderEventType,
  actor: { type: "agent" | "human" | "system"; id: string | null },
  metadata: Record<string, unknown> | null,
  opts: ReminderServiceOptions,
): Promise<void> {
  const db = getExecutor(opts);
  await db.insert(reminderEvents).values({
    reminderId: row.id,
    serverId: row.serverId,
    ownerAgentId: row.ownerAgentId,
    actorType: actor.type,
    actorId: actor.id,
    eventType,
    occurredAt: getClock(opts).now(),
    nextFireAt: row.status === "scheduled" ? row.fireAt : null,
    metadata,
  });
}

// ── Shape helpers ──────────────────────────────────────────────────────────

/**
 * Largest delay between a round-time reminder's nominal time and the time its
 * Computer arms the timer for (#triage:#704). On 2026-11-30 80 legacy reminders
 * set for 03:00:00Z fired within 9 s and woke their agents together; their
 * turns (inbox reads, then the idle task ask) queued the production database.
 * 55 s keeps a 9:00 reminder inside 9:00 (by 9:00:55) while those 80 arrive at
 * ~1.5 a second instead of ~9. Same hash as the Reminder app's delivery jitter
 * (botiverse/reminder-app firingJitterMs, 0-30 s).
 */
export const REMINDER_ROUND_TIME_SPREAD_MAX_MS = 55_000;

/**
 * Largest delay of an agent's own recurring reminder (#proj-deploy:#46, Tenny
 * #proj-deploy:#44). After the 55 s spread these still woke their agents in the
 * first minute of the hour: recurring reminders were 18% of the turns at
 * :00-:02 and 40% of the increase over :20-:40, every one set by an agent,
 * mostly daily or weekly rules on minute 0. Spread over up to 5 minutes; what
 * such a reminder produces for people (a 9:00 daily report) may arrive by 9:05.
 */
export const REMINDER_RECURRING_SPREAD_MAX_MS = 5 * 60_000;

/** FNV-1a (32 bit) of the reminder id: from the id alone, so every firing of a reminder gets the same offset. */
function reminderIdHash(reminderId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < reminderId.length; i++) {
    h ^= reminderId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The offset of one reminder's round-time firings: the id's hash, 0 to
 * REMINDER_ROUND_TIME_SPREAD_MAX_MS. From the id alone, so every firing of a
 * reminder lands at the same offset and a re-sent job keeps its time.
 */
export function reminderRoundTimeSpreadMs(reminderId: string): number {
  return reminderIdHash(reminderId) % (REMINDER_ROUND_TIME_SPREAD_MAX_MS + 1);
}

/**
 * The widest offset an agent's own recurring reminder on a whole minute may take:
 * min(REMINDER_RECURRING_SPREAD_MAX_MS, a tenth of its period), so a firing
 * always lands well before the next one (every:15m by 90 s, every:30s by 3 s;
 * a daily or weekly rule the full 5 minutes). Null for any other reminder: a
 * person's, a one-time one, or a rule this server can't read.
 */
export function reminderRecurringSpreadWindowMs(row: Pick<ReminderRow, "recurrence" | "createdByType">): number | null {
  if (row.createdByType !== "agent" || !isSupportedRecurrence(row.recurrence)) return null;
  const rule = row.recurrence.rule;
  const periodMs = rule.kind === "interval" ? rule.seconds * 1000 : 24 * 60 * 60_000;
  return Math.min(REMINDER_RECURRING_SPREAD_MAX_MS, Math.floor(periodMs / 10));
}

/**
 * When the Computer should fire this reminder.
 *
 * Only a fireAt on a whole minute moves (09:00:00.000: what people and agents
 * pick, so they pile up on the hour). Off it (a delay from now, a snooze, an
 * `every:` slot off the minute) it is already scattered and is kept: a snooze
 * is a time someone chose (Tenny, #proj-deploy:#46).
 *
 * - An agent's own recurring reminder on a whole minute: a fixed offset within
 *   reminderRecurringSpreadWindowMs (never narrower than the round-time spread,
 *   so no reminder bunches more than before).
 * - Any other reminder on a whole minute: spread over the next
 *   REMINDER_ROUND_TIME_SPREAD_MAX_MS.
 *
 * Always later, never earlier. Only the Computer's timer moves. The row keeps
 * the nominal fireAt, so the due check, the recurrence (which advances from the
 * stored slot), lists and the arm watchdog are unchanged, and the fire
 * request's catch-up check measures from this time (fireRequest.ts), so a
 * spread firing is not late.
 */
export function reminderDeliveryFireAt(row: Pick<ReminderRow, "id" | "fireAt" | "recurrence" | "createdByType">): Date {
  const nominal = row.fireAt.getTime();
  // Off the whole minute (a delay from now, a snooze: a time someone chose,
  // already scattered) it is kept as it is, recurring or not.
  if (nominal % 60_000 !== 0) return row.fireAt;
  const recurringWindow = reminderRecurringSpreadWindowMs(row);
  const window = recurringWindow === null
    ? REMINDER_ROUND_TIME_SPREAD_MAX_MS
    : Math.max(recurringWindow, REMINDER_ROUND_TIME_SPREAD_MAX_MS);
  return new Date(nominal + reminderIdHash(row.id) % (window + 1));
}

export function toReminderJob(row: ReminderRow): ReminderJob {
  return {
    reminderId: row.id,
    ownerAgentId: row.ownerAgentId,
    msgId: row.msgId,
    title: row.title,
    fireAt: reminderDeliveryFireAt(row).toISOString(),
    version: row.version,
    recurrence: summarizeRecurrence(row.recurrence),
  };
}

interface PermalinkContext {
  serverSlug: string;
  appUrl: string | null; // absolute origin e.g. "https://app.slock.ai"
}

interface MessageAnchor {
  /**
   * The top-level channel the anchor is named by (the message's own, a
   * thread's parent) when it is a joint's storage channel (a channel of a
   * `joint_storage` server): never shown as it is, only by the recipient
   * server's projection of it (projectJointAnchors).
   */
  storageChannelId: string | null;
  messageId: string;
  channelId: string;
  channelType: "channel" | "private" | "joint" | "dm" | "thread";
  channelName: string | null;
  parentMessageId: string | null;
  parentChannelId: string | null;
  parentChannelType: "channel" | "private" | "joint" | "dm" | "thread" | null;
  parentChannelName: string | null;
}

/**
 * Resolves msgRef + msgPermalink for a batch of reminders. Reminders with
 * null msgId or whose anchor message is deleted get null for both fields.
 * Threads are resolved by joining channel.parentMessageId → parent message →
 * parent channel so the permalink lives on the parent surface.
 */
export async function resolveAnchors(
  rows: ReminderRow[],
  ctx: PermalinkContext,
  opts: ReminderServiceOptions = {},
): Promise<Map<string, { msgRef: string | null; msgPermalink: string | null }>> {
  const db = getExecutor(opts);
  const result = new Map<string, { msgRef: string | null; msgPermalink: string | null }>();
  for (const r of rows) result.set(r.id, { msgRef: null, msgPermalink: null });

  const msgIds = rows.map((r) => r.msgId).filter((x): x is string => x !== null);
  if (msgIds.length === 0) return result;

  const parentMessages = alias(messages, "parent_messages");
  const parentChannels = alias(channels, "parent_channels");
  const channelServers = alias(servers, "channel_servers");
  const parentChannelServers = alias(servers, "parent_channel_servers");

  const anchors = await db
    .select({
      messageId: messages.id,
      channelId: messages.channelId,
      channelType: channels.type,
      channelName: channels.name,
      channelDeletedAt: channels.deletedAt,
      parentMessageId: channels.parentMessageId,
      parentChannelId: parentMessages.channelId,
      parentChannelType: parentChannels.type,
      parentChannelName: parentChannels.name,
      parentChannelDeletedAt: parentChannels.deletedAt,
      channelTaskId: channels.taskId,
      channelServerKind: channelServers.kind,
      parentChannelServerKind: parentChannelServers.kind,
    })
    .from(messages)
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(channelServers, eq(channelServers.id, channels.serverId))
    .leftJoin(parentMessages, eq(parentMessages.id, channels.parentMessageId))
    .leftJoin(parentChannels, eq(parentChannels.id, parentMessages.channelId))
    .leftJoin(parentChannelServers, eq(parentChannelServers.id, parentChannels.serverId))
    .where(inArray(messages.id, msgIds));

  const byMsgId = new Map<string, MessageAnchor>();
  for (const a of anchors) {
    if (a.channelDeletedAt) continue;
    if (a.channelType === "thread" && a.parentChannelDeletedAt) continue;
    const storageChannelId = a.channelType === "thread"
      ? (a.parentChannelServerKind === "joint_storage" ? a.parentChannelId : null)
      : (a.channelServerKind === "joint_storage" ? a.channelId : null);
    byMsgId.set(a.messageId, {
      storageChannelId,
      messageId: a.messageId,
      channelId: a.channelId,
      channelType: a.channelType as "channel" | "private" | "joint" | "dm" | "thread",
      channelName: a.channelName,
      parentMessageId: a.parentMessageId,
      parentChannelId: a.parentChannelId,
      parentChannelType: a.parentChannelType as "channel" | "private" | "joint" | "dm" | "thread" | null,
      parentChannelName: a.parentChannelName,
    });
  }

  const taskAnchors = await resolveTaskConversationAnchors(rows, anchors, db);
  const jointAnchors = await projectJointAnchors(rows, byMsgId, db);
  // Agent Lounges are named by their agent (`lounge:@agent`): one query for every anchor.
  const loungeNames = await loungeAgentNames([
    ...[...taskAnchors.values()].flatMap((anchor) => anchor.parent.type === "channel" ? [anchor.parent.id] : []),
    ...[...byMsgId.values()].flatMap((anchor) => anchorLoungeCandidateId(anchor) ?? []),
  ], db);
  for (const r of rows) {
    if (!r.msgId) continue;
    const taskAnchor = taskAnchors.get(r.id);
    if (taskAnchor) {
      const taskLoungeName = taskAnchor.parent.type === "channel" ? loungeNames.get(taskAnchor.parent.id) : undefined;
      result.set(r.id, {
        msgRef: taskAnchor.parent.type === "dm"
          ? `task #${taskAnchor.taskNumber}`
          : taskLoungeName
            ? formatRaftLoungeTaskRef(taskLoungeName, taskAnchor.taskNumber)
            : formatRaftChannelTaskRef(taskAnchor.parent.name, taskAnchor.taskNumber),
        msgPermalink: ctx.appUrl
          ? `${ctx.appUrl.replace(/\/$/, "")}/s/${ctx.serverSlug}/${taskAnchor.parent.type === "dm" ? "dm" : "channel"}/${taskAnchor.parent.id}?${new URLSearchParams({
            task: `${taskAnchor.parent.id}:task:${taskAnchor.taskId}`,
            msg: r.msgId,
          }).toString()}`
          : null,
      });
      continue;
    }
    const stored = byMsgId.get(r.msgId);
    // A joint's message by the recipient server's projection; none when that
    // server has no active projection (never the storage channel's name or id).
    const anchor = stored?.storageChannelId ? jointAnchors.get(r.id) : stored;
    if (!anchor) continue;
    const anchorLoungeId = anchorLoungeCandidateId(anchor);
    result.set(r.id, {
      msgRef: formatMsgRef(anchor, r.msgId, anchorLoungeId ? loungeNames.get(anchorLoungeId) : undefined),
      msgPermalink: formatMsgPermalink(anchor, r.msgId, ctx),
    });
  }
  return result;
}

/**
 * Anchors in a joint (their message, or a thread's parent, stored in the
 * joint's storage channel) as the reminder's server has them: the storage
 * channel replaced by that server's active projection of it (platform
 * localConversationIds), its name and type; absent when the server has none.
 * By reminder, since the projection is the reminder's server's. No query when
 * no anchor is a joint's.
 */
async function projectJointAnchors(
  rows: ReminderRow[],
  byMsgId: ReadonlyMap<string, MessageAnchor>,
  db: DatabaseExecutor,
): Promise<Map<string, MessageAnchor>> {
  const out = new Map<string, MessageAnchor>();
  const storageIdsByServer = new Map<string, Set<string>>();
  for (const r of rows) {
    const storageChannelId = r.msgId ? byMsgId.get(r.msgId)?.storageChannelId : null;
    if (!storageChannelId) continue;
    const ids = storageIdsByServer.get(r.serverId) ?? new Set<string>();
    ids.add(storageChannelId);
    storageIdsByServer.set(r.serverId, ids);
  }
  if (storageIdsByServer.size === 0) return out;
  const localByServer = new Map<string, Map<string, string>>();
  for (const [serverId, ids] of storageIdsByServer) {
    localByServer.set(serverId, await localConversationIds(serverId as ServerId, [...ids]));
  }
  const localIds = [...new Set([...localByServer.values()].flatMap((local) => [...local.values()]))];
  const projections = localIds.length === 0 ? [] : await db
    .select({ id: channels.id, name: channels.name, type: channels.type })
    .from(channels)
    .where(and(inArray(channels.id, localIds), isNull(channels.deletedAt)));
  const projectionById = new Map(projections.map((projection) => [projection.id, projection]));
  for (const r of rows) {
    const anchor = r.msgId ? byMsgId.get(r.msgId) : undefined;
    if (!anchor?.storageChannelId) continue;
    const projection = projectionById.get(localByServer.get(r.serverId)?.get(anchor.storageChannelId) ?? "");
    if (!projection) continue;
    const type = projection.type as NonNullable<MessageAnchor["parentChannelType"]>;
    out.set(r.id, anchor.channelType === "thread"
      ? { ...anchor, parentChannelId: projection.id, parentChannelType: type, parentChannelName: projection.name }
      : { ...anchor, channelId: projection.id, channelType: type, channelName: projection.name });
  }
  return out;
}

/**
 * Task v2: reminders anchored on a message in a task conversation (a resource
 * receipt's expiry follow-up) render as the task (`#channel:#7`, a DM task as
 * `task #7`) and link to its dialog. The parent channel is the one the
 * reminder's own target conversation hangs off (the owner server's face of a
 * joint task), else the task's channel.
 */
async function resolveTaskConversationAnchors(
  rows: ReminderRow[],
  anchors: ReadonlyArray<{ messageId: string; channelType: string; channelTaskId: string | null; channelDeletedAt: Date | null }>,
  db: DatabaseExecutor,
): Promise<Map<string, { taskId: string; taskNumber: number; parent: { id: string; name: string; type: string } }>> {
  const out = new Map<string, { taskId: string; taskNumber: number; parent: { id: string; name: string; type: string } }>();
  const taskIdByMsg = new Map<string, string>();
  for (const anchor of anchors) {
    if (anchor.channelType === "task" && anchor.channelTaskId && !anchor.channelDeletedAt) taskIdByMsg.set(anchor.messageId, anchor.channelTaskId);
  }
  const taskRows = rows.filter((r) => r.msgId && taskIdByMsg.has(r.msgId));
  if (taskRows.length === 0) return out;
  const taskIds = [...new Set(taskRows.map((r) => taskIdByMsg.get(r.msgId!)!))];
  const taskInfo = await db
    .select({ id: tasks.id, taskNumber: tasks.taskNumber, channelId: tasks.channelId })
    .from(tasks)
    .where(inArray(tasks.id, taskIds));
  const taskById = new Map(taskInfo.map((task) => [task.id, task]));
  const targetIds = [...new Set(taskRows.map((r) => r.targetChannelId).filter((id): id is string => !!id))];
  const targets = targetIds.length === 0 ? [] : await db
    .select({ id: channels.id, type: channels.type, taskId: channels.taskId, parentChannelId: channels.parentChannelId })
    .from(channels)
    .where(inArray(channels.id, targetIds));
  const targetById = new Map(targets.map((target) => [target.id, target]));
  const parentIdByRow = new Map<string, string>();
  for (const r of taskRows) {
    const taskId = taskIdByMsg.get(r.msgId!)!;
    const task = taskById.get(taskId);
    if (!task) continue;
    const target = r.targetChannelId ? targetById.get(r.targetChannelId) : undefined;
    parentIdByRow.set(r.id, target?.type === "task" && target.taskId === taskId && target.parentChannelId
      ? target.parentChannelId
      : task.channelId);
  }
  const parentIds = [...new Set(parentIdByRow.values())];
  const parents = parentIds.length === 0 ? [] : await db
    .select({ id: channels.id, name: channels.name, type: channels.type, deletedAt: channels.deletedAt })
    .from(channels)
    .where(inArray(channels.id, parentIds));
  const parentById = new Map(parents.filter((parent) => !parent.deletedAt).map((parent) => [parent.id, parent]));
  for (const r of taskRows) {
    const taskId = taskIdByMsg.get(r.msgId!)!;
    const task = taskById.get(taskId);
    const parent = parentById.get(parentIdByRow.get(r.id) ?? "");
    if (!task || !parent) continue;
    out.set(r.id, { taskId, taskNumber: task.taskNumber, parent: { id: parent.id, name: parent.name, type: parent.type } });
  }
  return out;
}

/** The channel that would make an anchor an Agent Lounge's: its own (a channel message) or its thread's parent. */
function anchorLoungeCandidateId(anchor: MessageAnchor): string | null {
  if (anchor.channelType === "channel") return anchor.channelId;
  return anchor.channelType === "thread" && anchor.parentChannelType === "channel" ? anchor.parentChannelId : null;
}

/** `loungeAgentName`: the anchor is in an Agent Lounge (or a thread under one), addressed `lounge:@<name>`. */
function formatMsgRef(anchor: MessageAnchor, messageId: string, loungeAgentName?: string): RaftTargetString {
  const shortId = messageId.slice(0, 8);
  if (anchor.channelType === "channel" && loungeAgentName) return `lounge:@${loungeAgentName}:${shortId}`;
  if ((anchor.channelType === "channel" || anchor.channelType === "private" || anchor.channelType === "joint") && anchor.channelName) {
    return `#${anchor.channelName}:${shortId}`;
  }
  if (anchor.channelType === "thread") {
    if (anchor.parentMessageId && anchor.parentChannelName) {
      const parentShortId = anchor.parentMessageId.slice(0, 8);
      if (anchor.parentChannelType === "dm") return `dm:@${anchor.parentChannelName}:${parentShortId}`;
      return loungeAgentName ? `lounge:@${loungeAgentName}:${parentShortId}` : `#${anchor.parentChannelName}:${parentShortId}`;
    }
    return `#thread:${shortId}`;
  }
  return `#dm:${shortId}`;
}

function formatMsgPermalink(
  anchor: MessageAnchor,
  messageId: string,
  ctx: PermalinkContext,
): string | null {
  if (!ctx.appUrl) return null;
  const base = ctx.appUrl.replace(/\/$/, "");
  if (anchor.channelType === "thread") {
    if (!anchor.parentChannelId || !anchor.parentMessageId || !anchor.parentChannelType) return null;
    const parentBase =
      anchor.parentChannelType === "dm"
        ? `/s/${ctx.serverSlug}/dm/${anchor.parentChannelId}`
        : `/s/${ctx.serverSlug}/channel/${anchor.parentChannelId}`;
    const params = new URLSearchParams({
      thread: `${anchor.parentChannelId}:${anchor.parentMessageId}`,
      msg: messageId,
    });
    return `${base}${parentBase}?${params.toString()}`;
  }
  const basePath =
    anchor.channelType === "dm"
      ? `/s/${ctx.serverSlug}/dm/${anchor.channelId}`
      : `/s/${ctx.serverSlug}/channel/${anchor.channelId}`;
  const params = new URLSearchParams({ msg: messageId });
  return `${base}${basePath}?${params.toString()}`;
}

export async function toReminderSummaries(
  rows: ReminderRow[],
  serverId: string,
  opts: ReminderServiceOptions = {},
): Promise<ReminderSummary[]> {
  if (rows.length === 0) return [];
  const db = getExecutor(opts);
  const [serverRow] = await db
    .select({ slug: servers.slug })
    .from(servers)
    .where(eq(servers.id, serverId));
  const ctx: PermalinkContext = {
    serverSlug: serverRow?.slug ?? "",
    appUrl: getConfiguredAppUrl(),
  };
  const anchors = await resolveAnchors(rows, ctx, opts);
  const targetChannels = await resolveReminderTargetChannels(rows, opts);
  const targetLoungeNames = await loungeAgentNames(
    [...targetChannels.values()].flatMap((channel) => channel?.type === "channel" ? [channel.id] : []),
    db,
  );
  return rows.map((r) => {
    const a = anchors.get(r.id) ?? { msgRef: null, msgPermalink: null };
    const targetChannel = targetChannels.get(r.id);
    const targetRef = formatTopLevelChannelRef(targetChannel ?? null, targetChannel ? targetLoungeNames.get(targetChannel.id) : null);
    if (targetChannel && targetRef) {
      const base = ctx.appUrl?.replace(/\/$/, "");
      return {
        reminderId: r.id,
        ownerAgentId: r.ownerAgentId,
        title: r.title,
        fireAt: r.fireAt.toISOString(),
        firedAt: r.firedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        status: r.status,
        msgRef: targetRef,
        msgPermalink: base
          ? `${base}/s/${ctx.serverSlug}/channel/${targetChannel.id}`
          : null,
        recurrence: summarizeRecurrence(r.recurrence),
      };
    }
    return {
      reminderId: r.id,
      ownerAgentId: r.ownerAgentId,
      title: r.title,
      fireAt: r.fireAt.toISOString(),
      firedAt: r.firedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      status: r.status,
      msgRef: a.msgRef,
      msgPermalink: a.msgPermalink,
      recurrence: summarizeRecurrence(r.recurrence),
    };
  });
}

/**
 * Wire-shape recurrence descriptor for API clients. Returns null when the
 * reminder is single-shot, or the stored rule is an unsupported kind written
 * by a newer server (forward-compat behavior: callers treat unknown as "no
 * recurrence info available" rather than crashing).
 */
function summarizeRecurrence(raw: unknown): ReminderSummary["recurrence"] {
  if (raw == null) return null;
  if (!isSupportedRecurrence(raw)) {
    return { kind: "unsupported", description: "unknown recurrence" };
  }
  return {
    kind: raw.rule.kind,
    description: formatRecurrence(raw),
  };
}

export function toReminderEventSummaries(rows: ReminderEventRow[]): ReminderEventSummary[] {
  return rows.map((row) => ({
    eventId: row.id,
    reminderId: row.reminderId,
    eventType: row.eventType,
    actorType: row.actorType,
    actorId: row.actorId,
    occurredAt: row.occurredAt.toISOString(),
    nextFireAt: row.nextFireAt?.toISOString() ?? null,
    metadata: row.metadata && typeof row.metadata === "object"
      ? row.metadata as Record<string, unknown>
      : null,
  }));
}
