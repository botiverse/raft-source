/**
 * Hand over a Computer (#599 PR B; 更换授权人; Tenny, Warden): who a
 * Computer is attached by (`computers.attached_by_user_id`, its Attached by)
 * changes to another person of the server, who takes it over by signing in on
 * that machine. This file is the designation half: designate, cancel and the
 * Computer page's read. Accepting (the machine's current key plus the
 * designee's approval, the key rotation and `computer.attacher_changed`)
 * comes later and reuses handoverLiveRefusal.
 *
 * Rules:
 * - Designate (POST /api/servers/:id/machines/:machineId/handover): the
 *   Computer's Attached by, or anyone computerActorAllowed lets `remove` it
 *   (the revoke-key rule), with their role read under their member row's
 *   lock. A person's web session only (/api/servers takes no device session
 *   and no agent). The Computer reports at least
 *   COMPUTER_HANDOVER_MIN_COMPUTER_VERSION. The designee is a person whose
 *   role is owner or admin (members do not hold registerMachines): it passes
 *   the fresh-attach rule here (roleMayAttachComputer) and is not the
 *   Attached by; an admin may designate
 *   themselves. Expires after 24 hours. A Computer has at most one open
 *   handover: a new designation cancels the open one (`superseded`, or
 *   `expired` once past its expiry), and its designee is told.
 * - Cancel (DELETE …/handover): the Attached by, the designator, the designee
 *   (declining) or anyone with the designate right. Whoever of those three did
 *   not cancel it is told.
 * - Read (GET …/handover): whoever may see the Computer page (`viewMachines`)
 *   sees the pending one and its designee. Nobody else is told.
 * - Notices (system notices, plain English, after commit): the designee; and
 *   the Attached by when someone else designated, with the runtime sign-in
 *   warning naming the Computer (Warden: their Claude / Codex sign-ins on that
 *   machine stay in use).
 * - Audit: computer.handover_requested / _canceled (`by`, declining
 *   included) / _expired.
 *
 * Lock order (removeMember, lockActorMembershipRow): the parties' `users`
 * rows FOR KEY SHARE in id order (the handover row's foreign keys need them;
 * account deletion takes them FOR UPDATE first), the `servers` row FOR SHARE,
 * their member rows FOR SHARE in user id order, then the Computer row FOR
 * UPDATE (serializes designations and cancels of one Computer, and a revoke),
 * then its handover rows.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  COMPUTER_HANDOVER_MIN_COMPUTER_VERSION,
  COMPUTER_HANDOVER_MIN_COMPUTER_VERSION_COMPARED,
  currentDate,
  type ComputerHandoverState,
  type ComputerHandoverView,
  type MemberHandedOverComputer,
  type ServerRole,
} from "@botiverse/raft-shared";

import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import { agentCredentials, computerAttacherHandovers, computers, deviceLoginGrants, machines, servers, users, type ComputerHandoverCancelReason } from "../db/schema";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { computerActorAllowed } from "./computerControlAuthorization";
import { computerApiKeyFingerprint, generateComputerApiKeyMaterial, roleMayAttachComputer } from "./computerCredentialService";
import { RUNNER_CREDENTIAL_RENEW_OVERLAP_MS } from "./agentCredentialService";
import { findPendingAccountDeletion } from "./accountDeletion/requests";
import { clearAuthCache } from "./machineService";
import { REGISTRANT_TRANSFER_CONSEQUENCES, transferMachineRegistrantForHandover, type RegistrantTransferRefusal } from "./computerRegistrantTransfer";
import { findHandoverTokenGrant } from "./deviceLoginGrantService";
import { dropMachineConnectionEverywhere } from "../replicaRouter";
import { addTraceEvent } from "../tracing/semanticTrace";
import { computerVersionAtLeast } from "./computerVersionService";
import { newAuditOperationId, recordIntegrationAuditEvent, serverAuditContextMetadata } from "./integrationAuditService";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

export const COMPUTER_HANDOVER_TTL_MS = 24 * 60 * 60 * 1000;

type HandoverRow = typeof computerAttacherHandovers.$inferSelect;

/** The live Computer row of a machine, as a handover reads it. */
interface HandoverComputer {
  id: string;
  name: string;
  attachedByUserId: string | null;
  revokedAt: Date | null;
}

/** Why a handover is no longer live (handoverLiveRefusal). */
export type HandoverLiveRefusal =
  | "handover_closed"
  | "handover_expired"
  | "computer_gone"
  | "attacher_changed"
  | "designee_ineligible"
  | "designator_lost_right";

/** Who may be designated: a person in the server who is not a Guest and passes the fresh-attach rule. */
function designeeEligible(role: ServerRole | null): boolean {
  return role !== null && role !== "guest" && roleMayAttachComputer(role);
}

/**
 * THE "is this handover still live" check, for designating and (later)
 * accepting. `computer` is the handover's Computer read under its row lock
 * (null: deleted); `roles` the designee's and designator's roles read under
 * their member rows' locks (absent: not a member). Live when it is open and
 * unexpired; the Computer exists, is not revoked and is still attached by
 * `fromUserId` (compare-and-set: otherwise stale); the designee is still a
 * member, not a Guest, passes the fresh-attach rule and is not the Attached
 * by; and the designator, unless they are the Attached by, still holds the
 * designate right.
 */
export function handoverLiveRefusal(input: {
  handover: Pick<HandoverRow, "fromUserId" | "toUserId" | "createdBy" | "expiresAt" | "consumedAt" | "canceledAt">;
  computer: HandoverComputer | null;
  roles: ReadonlyMap<string, ServerRole>;
  now: Date;
}): HandoverLiveRefusal | null {
  const { handover, computer, roles, now } = input;
  if (handover.consumedAt || handover.canceledAt) return "handover_closed";
  if (handover.expiresAt.getTime() <= now.getTime()) return "handover_expired";
  if (!computer || computer.revokedAt) return "computer_gone";
  if (computer.attachedByUserId !== handover.fromUserId) return "attacher_changed";
  if (handover.toUserId === handover.fromUserId || !designeeEligible(roles.get(handover.toUserId) ?? null)) return "designee_ineligible";
  const designatorRole = roles.get(handover.createdBy) ?? null;
  if (!computerActorAllowed({ userId: handover.createdBy, role: designatorRole }, computer.attachedByUserId, "remove")) {
    return "designator_lost_right";
  }
  return null;
}

export type DesignateRefusal =
  | { status: 404; code: "computer_not_found" }
  | { status: 403; code: "handover_forbidden" }
  | { status: 409; code: "computer_upgrade_required" }
  | { status: 409; code: "computer_has_no_attacher" | "computer_changed" }
  | { status: 400; code: "handover_designee_is_attacher" | "handover_designee_ineligible" };

export type DesignateResult =
  | { ok: true; handover: HandoverRow; computerName: string; actorRole: ServerRole; superseded: HandoverRow | null }
  | ({ ok: false } & DesignateRefusal);

export type CancelResult =
  | { ok: true; handover: HandoverRow; computerName: string; by: CancelBy }
  | { ok: false; status: 404; code: "computer_not_found" | "handover_not_found" }
  | { ok: false; status: 403; code: "handover_forbidden" };

/** Who canceled: its Attached by, its designator, its designee (declining), or someone else with the designate right. */
type CancelBy = "attacher" | "designator" | "designee" | "manager";

/**
 * The parties' `users` rows FOR KEY SHARE, `servers` FOR SHARE, then their
 * member rows FOR SHARE, each in id order: their roles (absent: not a member).
 */
async function lockParties(tx: DatabaseTransaction, serverId: string, userIds: readonly string[]): Promise<Map<string, ServerRole>> {
  const ids = [...new Set(userIds)].sort();
  const idList = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  await tx.execute(sql`SELECT id FROM users WHERE id IN (${idList}) ORDER BY id FOR KEY SHARE`);
  await tx.execute(sql`SELECT id FROM servers WHERE id = ${serverId} FOR SHARE`);
  const rows = await tx.execute(sql`
    SELECT user_id, role
    FROM server_members
    WHERE server_id = ${serverId}
      AND user_id IN (${idList})
    ORDER BY user_id
    FOR SHARE
  `);
  return new Map((rows.rows as Array<{ user_id: string; role: ServerRole }>).map((row) => [row.user_id, row.role]));
}

/** The machine's live Computer on this server, with the version its machine reports. */
function selectLiveComputer(executor: DatabaseExecutor, serverId: string, machineId: string) {
  return executor
    .select({
      id: computers.id,
      name: computers.name,
      attachedByUserId: computers.attachedByUserId,
      revokedAt: computers.revokedAt,
      computerVersion: machines.computerVersion,
    })
    .from(computers)
    .innerJoin(machines, eq(machines.id, computers.machineId))
    .where(and(eq(computers.serverId, serverId), eq(computers.machineId, machineId), isNull(computers.revokedAt)))
    .limit(1);
}

async function readLiveComputer(executor: DatabaseExecutor, serverId: string, machineId: string) {
  const [row] = await selectLiveComputer(executor, serverId, machineId);
  return row ?? null;
}

/** selectLiveComputer FOR UPDATE (the Computer row only). */
async function lockLiveComputer(tx: DatabaseTransaction, serverId: string, machineId: string) {
  const [row] = await selectLiveComputer(tx, serverId, machineId).for("update", { of: computers });
  return row ?? null;
}

/** The Computer's open handover (neither consumed nor canceled), FOR UPDATE. */
async function lockOpenHandover(tx: DatabaseTransaction, computerId: string): Promise<HandoverRow | null> {
  const [row] = await tx
    .select()
    .from(computerAttacherHandovers)
    .where(and(
      eq(computerAttacherHandovers.computerId, computerId),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
    ))
    .for("update");
  return row ?? null;
}

/** Whether the Computer may be handed over at all: it reports at least the minimum version. */
function upgradeRequired(computerVersion: string | null): boolean {
  return !computerVersionAtLeast(computerVersion, COMPUTER_HANDOVER_MIN_COMPUTER_VERSION_COMPARED);
}

export async function designateComputerHandover(input: {
  serverId: string;
  machineId: string;
  actorUserId: string;
  toUserId: string;
}): Promise<DesignateResult> {
  const { serverId, machineId, actorUserId, toUserId } = input;
  // Who it is attached by, read before any lock so their users row is locked with the others; compared again under the Computer's lock.
  const attachedByBefore = (await readLiveComputer(getDb(), serverId, machineId))?.attachedByUserId ?? null;
  return getDb().transaction(async (tx): Promise<DesignateResult> => {
    const roles = await lockParties(tx, serverId, [actorUserId, toUserId, ...(attachedByBefore ? [attachedByBefore] : [])]);
    const actorRole = roles.get(actorUserId) ?? null;
    // Not a member, or a Guest (who never sees Computers): the same answer as a missing Computer.
    if (!actorRole || !actorRoleHasServerCapability(actorRole, "viewMachines")) return { ok: false, status: 404, code: "computer_not_found" };
    const computer = await lockLiveComputer(tx, serverId, machineId);
    if (!computer) return { ok: false, status: 404, code: "computer_not_found" };
    if (computer.attachedByUserId !== attachedByBefore) return { ok: false, status: 409, code: "computer_changed" };
    if (!computerActorAllowed({ userId: actorUserId, role: actorRole }, computer.attachedByUserId, "remove")) {
      return { ok: false, status: 403, code: "handover_forbidden" };
    }
    // A live record naming no one (#14849) has no Attached by to hand over from.
    if (!computer.attachedByUserId) return { ok: false, status: 409, code: "computer_has_no_attacher" };
    if (upgradeRequired(computer.computerVersion)) {
      return { ok: false, status: 409, code: "computer_upgrade_required" };
    }
    if (toUserId === computer.attachedByUserId) return { ok: false, status: 400, code: "handover_designee_is_attacher" };

    const now = currentDate();
    const candidate = {
      fromUserId: computer.attachedByUserId,
      toUserId,
      createdBy: actorUserId,
      expiresAt: new Date(now.getTime() + COMPUTER_HANDOVER_TTL_MS),
      consumedAt: null,
      canceledAt: null,
    };
    // The same check accepting will make, on the new row: here it decides the designee (the rest held above).
    const refusal = handoverLiveRefusal({ handover: candidate, computer, roles, now });
    if (refusal) return { ok: false, status: 400, code: "handover_designee_ineligible" };

    const audit = { actorRole };
    const previous = await lockOpenHandover(tx, computer.id);
    let superseded: HandoverRow | null = null;
    if (previous) {
      const expired = previous.expiresAt.getTime() <= now.getTime();
      const reason: ComputerHandoverCancelReason = expired ? "expired" : "superseded";
      const [closed] = await tx
        .update(computerAttacherHandovers)
        .set({ canceledAt: now, canceledByUserId: actorUserId, cancelReason: reason })
        .where(eq(computerAttacherHandovers.id, previous.id))
        .returning();
      if (expired) {
        await recordHandoverExpired(tx, { serverId, machineId, computerName: computer.name, handover: closed! });
      } else {
        superseded = closed!;
        await recordHandoverCanceled(tx, { serverId, machineId, computerName: computer.name, handover: closed!, actorUserId, by: "superseded", audit });
      }
    }
    const [handover] = await tx.insert(computerAttacherHandovers).values({ computerId: computer.id, ...candidate }).returning();
    await recordIntegrationAuditEvent({
      serverId,
      eventType: "computer.handover_requested",
      outcome: "success",
      source: "web",
      actor: { type: "human", id: actorUserId },
      subject: { type: "human", id: toUserId },
      target: { type: "computer", id: computer.id },
      metadata: {
        handoverId: handover!.id,
        machineId,
        computerId: computer.id,
        computerName: computer.name,
        fromUserId: handover!.fromUserId,
        toUserId,
        expiresAt: handover!.expiresAt.toISOString(),
        ...serverAuditContextMetadata(audit),
      },
    }, tx);
    return { ok: true, handover: handover!, computerName: computer.name, actorRole, superseded };
  });
}

export async function cancelComputerHandover(input: {
  serverId: string;
  machineId: string;
  actorUserId: string;
}): Promise<CancelResult> {
  const { serverId, machineId, actorUserId } = input;
  return getDb().transaction(async (tx): Promise<CancelResult> => {
    const roles = await lockParties(tx, serverId, [actorUserId]);
    const actorRole = roles.get(actorUserId) ?? null;
    if (!actorRole || !actorRoleHasServerCapability(actorRole, "viewMachines")) return { ok: false, status: 404, code: "computer_not_found" };
    const computer = await lockLiveComputer(tx, serverId, machineId);
    if (!computer) return { ok: false, status: 404, code: "computer_not_found" };
    const open = await lockOpenHandover(tx, computer.id);
    const now = currentDate();
    // Past its expiry it is no longer pending: nothing to cancel (the next designation closes it as expired).
    if (!open || open.expiresAt.getTime() <= now.getTime()) return { ok: false, status: 404, code: "handover_not_found" };
    const by = cancelBy(open, computer.attachedByUserId, { userId: actorUserId, role: actorRole });
    if (!by) return { ok: false, status: 403, code: "handover_forbidden" };
    const [closed] = await tx
      .update(computerAttacherHandovers)
      .set({ canceledAt: now, canceledByUserId: actorUserId, cancelReason: by === "designee" ? "declined" : "canceled" })
      .where(eq(computerAttacherHandovers.id, open.id))
      .returning();
    await recordHandoverCanceled(tx, { serverId, machineId, computerName: computer.name, handover: closed!, actorUserId, by, audit: { actorRole } });
    return { ok: true, handover: closed!, computerName: computer.name, by };
  });
}

/** Who the actor cancels as, or null when they may not. */
function cancelBy(handover: HandoverRow, attachedByUserId: string | null, actor: { userId: string; role: ServerRole }): CancelBy | null {
  if (attachedByUserId !== null && actor.userId === attachedByUserId) return "attacher";
  if (actor.userId === handover.createdBy) return "designator";
  if (actor.userId === handover.toUserId) return "designee";
  if (computerActorAllowed(actor, attachedByUserId, "remove")) return "manager";
  return null;
}

async function recordHandoverCanceled(tx: DatabaseExecutor, input: {
  serverId: string;
  machineId: string;
  computerName: string;
  handover: HandoverRow;
  actorUserId: string;
  by: CancelBy | "superseded";
  audit: { actorRole: ServerRole };
}): Promise<void> {
  const { handover } = input;
  await recordIntegrationAuditEvent({
    serverId: input.serverId,
    eventType: "computer.handover_canceled",
    outcome: "success",
    source: "web",
    actor: { type: "human", id: input.actorUserId },
    subject: { type: "human", id: handover.toUserId },
    target: { type: "computer", id: handover.computerId },
    metadata: {
      handoverId: handover.id,
      machineId: input.machineId,
      computerId: handover.computerId,
      computerName: input.computerName,
      fromUserId: handover.fromUserId,
      toUserId: handover.toUserId,
      createdBy: handover.createdBy,
      by: input.by,
      ...serverAuditContextMetadata(input.audit),
    },
  }, tx);
}

async function recordHandoverExpired(tx: DatabaseExecutor, input: {
  serverId: string;
  machineId: string;
  computerName: string;
  handover: HandoverRow;
}): Promise<void> {
  const { handover } = input;
  await recordIntegrationAuditEvent({
    serverId: input.serverId,
    eventType: "computer.handover_expired",
    outcome: "success",
    source: "system",
    actor: { type: "system" },
    subject: { type: "human", id: handover.toUserId },
    target: { type: "computer", id: handover.computerId },
    metadata: {
      handoverId: handover.id,
      machineId: input.machineId,
      computerId: handover.computerId,
      computerName: input.computerName,
      fromUserId: handover.fromUserId,
      toUserId: handover.toUserId,
      createdBy: handover.createdBy,
      expiresAt: handover.expiresAt.toISOString(),
    },
  }, tx);
}

/**
 * The Computer page's read: the pending handover and what the viewer may do.
 * Null when the viewer may not see the Computer (not a member, a Guest) or it
 * is not a live Computer of this server.
 */
export async function getComputerHandoverState(serverId: string, machineId: string, viewerUserId: string): Promise<ComputerHandoverState | null> {
  const db = getDb();
  const role = await getActorServerRoleInServer(serverId, "user", viewerUserId);
  if (!role || !actorRoleHasServerCapability(role, "viewMachines")) return null;
  const computer = await readLiveComputer(db, serverId, machineId);
  if (!computer) return null;
  const [pending] = await db
    .select({
      id: computerAttacherHandovers.id,
      fromUserId: computerAttacherHandovers.fromUserId,
      toUserId: computerAttacherHandovers.toUserId,
      createdBy: computerAttacherHandovers.createdBy,
      createdAt: computerAttacherHandovers.createdAt,
      expiresAt: computerAttacherHandovers.expiresAt,
      toName: users.name,
      toDisplayName: users.displayName,
    })
    .from(computerAttacherHandovers)
    .innerJoin(users, eq(users.id, computerAttacherHandovers.toUserId))
    .where(and(
      eq(computerAttacherHandovers.computerId, computer.id),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
      gt(computerAttacherHandovers.expiresAt, currentDate()),
    ))
    .limit(1);
  const viewer = { userId: viewerUserId, role };
  const canDesignate = computer.attachedByUserId !== null && computerActorAllowed(viewer, computer.attachedByUserId, "remove");
  const handover: ComputerHandoverView | null = pending
    ? {
      id: pending.id,
      to: { id: pending.toUserId, name: pending.toName, displayName: pending.toDisplayName },
      fromUserId: pending.fromUserId,
      createdBy: pending.createdBy,
      createdAt: pending.createdAt.toISOString(),
      expiresAt: pending.expiresAt.toISOString(),
    }
    : null;
  return {
    handover,
    canDesignate,
    canCancel: pending !== undefined
      && (canDesignate || [computer.attachedByUserId, pending.createdBy, pending.toUserId].includes(viewerUserId)),
    upgradeRequired: upgradeRequired(computer.computerVersion),
    minimumComputerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION,
  };
}

/**
 * Live Computers on this server the person handed over (a consumed handover
 * from them, and the Computer is no longer attached by them), for their leave
 * dialog's runtime sign-in line (MemberRemovalImpact.handedOverComputers).
 */
export async function findComputersHandedOverBy(executor: DatabaseExecutor, serverId: string, userId: string): Promise<MemberHandedOverComputer[]> {
  const rows = await executor
    .selectDistinct({ id: computers.id, machineId: computers.machineId, name: computers.name })
    .from(computerAttacherHandovers)
    .innerJoin(computers, eq(computers.id, computerAttacherHandovers.computerId))
    .where(and(
      eq(computerAttacherHandovers.fromUserId, userId),
      isNotNull(computerAttacherHandovers.consumedAt),
      eq(computers.serverId, serverId),
      isNull(computers.revokedAt),
      // A Computer attached by no one now still had the person's sign-ins; only "attached by them again" is excluded.
      sql`${computers.attachedByUserId} IS DISTINCT FROM ${userId}::uuid`,
    ))
    .orderBy(asc(computers.name), asc(computers.id));
  return rows;
}

// ---------------------------------------------------------------------------
// Notices: one `system_notice` each, plain English with no copy key (as the
// Computer owner notice: a new key would reach mobile apps whose string
// tables lack it). Best effort, after commit: never throws.

/** B3: what accepting also moves, said to the designee before they accept. */
export const REGISTRANT_MOVES_NOTICE =
  "The machine becomes registered to you too: you can then delete this Computer, you hold adoption rights on it, its old machine key, if it had one, is retired and stays refused, it appears in your legacy machines list, and you are the person named to ask when someone can't view an agent's context on it.";

/** Warden's runtime sign-in warning, naming the Computer. */
export function runtimeSignInWarning(computerName: string): string {
  return `Your Claude and Codex sign-ins on ${computerName} stay in use there after the handover: sign out of them on that machine.`;
}

async function namesOf(userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await getDb().select({ id: users.id, name: users.name, displayName: users.displayName }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((row) => [row.id, row.displayName || row.name]));
}

async function sendHandoverNotices(serverId: string, handoverId: string, step: string, notices: ReadonlyArray<{ receiverId: string; title: string; body: string }>): Promise<void> {
  if (notices.length === 0) return;
  const now = currentDate();
  await enqueueNotificationRows(notices.map((notice) => {
    const payload: NotificationNoticePayload = {
      title: notice.title,
      body: notice.body,
      kind: "mention",
      event: "system_notice",
      route: { type: "channel", serverId, channelId: "", messageId: null },
      opensActivity: true,
    };
    return {
      receiverId: notice.receiverId,
      serverId,
      kind: null,
      sourceChannelId: null,
      messageId: null,
      messageSeq: null,
      activityAt: now,
      personalMention: true,
      eventKey: `computer_handover:${handoverId}:${step}:${notice.receiverId}`,
      category: "system_notice",
      payload: payload as unknown as Record<string, unknown>,
    };
  }));
}

/**
 * After a designation commits: the designee (unless they designated
 * themselves); the Attached by when someone else designated, with the
 * runtime sign-in warning; and a replaced handover's designee, when it was
 * someone else.
 */
export async function notifyComputerHandoverDesignated(input: {
  serverId: string;
  computerName: string;
  handover: HandoverRow;
  superseded: HandoverRow | null;
}): Promise<void> {
  const { serverId, computerName, handover, superseded } = input;
  try {
    const names = await namesOf([handover.createdBy, handover.toUserId, handover.fromUserId]);
    const by = names.get(handover.createdBy) ?? "Someone";
    const to = names.get(handover.toUserId) ?? "someone";
    const [server] = await getDb().select({ slug: servers.slug }).from(servers).where(eq(servers.id, serverId));
    // B3: say before it happens that the machine row moves too, when it will (its registrant is the Attached by).
    const [computerRow] = await getDb().select({ registrantUserId: machines.userId }).from(computers)
      .leftJoin(machines, eq(machines.id, computers.machineId)).where(eq(computers.id, handover.computerId));
    const registrantMoves = computerRow?.registrantUserId === handover.fromUserId;
    const notices: Array<{ receiverId: string; title: string; body: string }> = [];
    if (handover.toUserId !== handover.createdBy) {
      notices.push({
        receiverId: handover.toUserId,
        title: "You’re asked to take over a Computer",
        body: `${by} wants to hand over ${computerName} to you. Within 24 hours, run raft-computer handover accept /${server?.slug ?? "<server>"} on that machine and approve the sign-in with your own account. Then switch its Claude and Codex sign-ins to your own.${registrantMoves ? ` ${REGISTRANT_MOVES_NOTICE}` : ""}`,
      });
    }
    if (handover.fromUserId !== handover.createdBy) {
      notices.push({
        receiverId: handover.fromUserId,
        title: "Your Computer is being handed over",
        body: `${by} asked to hand over ${computerName} to ${to}. It stays attached by you until ${to} signs in on that machine (within 24 hours). ${runtimeSignInWarning(computerName)}`,
      });
    }
    await sendHandoverNotices(serverId, handover.id, "requested", notices);
    if (superseded && superseded.toUserId !== handover.toUserId && superseded.toUserId !== handover.createdBy) {
      await sendHandoverNotices(serverId, superseded.id, "superseded", [{
        receiverId: superseded.toUserId,
        title: "A Computer handover to you was canceled",
        body: `${by} asked someone else to take over ${computerName} instead, so you no longer need to sign in on it.`,
      }]);
    }
  } catch (err) {
    console.error(`[computer-handover] designation notices for ${handover.id} failed:`, serializeErrorForLog(err));
  }
}

/** After a cancel commits: whichever of the Attached by, the designator and the designee did not cancel it. */
export async function notifyComputerHandoverCanceled(input: {
  serverId: string;
  computerName: string;
  handover: HandoverRow;
  actorUserId: string;
  declined: boolean;
}): Promise<void> {
  const { serverId, computerName, handover, actorUserId, declined } = input;
  try {
    const names = await namesOf([actorUserId, handover.toUserId]);
    const by = names.get(actorUserId) ?? "Someone";
    const to = names.get(handover.toUserId) ?? "someone";
    const receivers = [...new Set([handover.fromUserId, handover.createdBy, handover.toUserId])].filter((id) => id !== actorUserId);
    await sendHandoverNotices(serverId, handover.id, "canceled", receivers.map((receiverId) => ({
      receiverId,
      title: declined ? "A Computer handover was declined" : "A Computer handover was canceled",
      body: declined
        ? `${by} declined to take over ${computerName}. It is still attached by the same person.`
        : receiverId === handover.toUserId
          ? `${by} canceled handing over ${computerName} to you, so you no longer need to sign in on it.`
          : `${by} canceled handing over ${computerName} to ${to}. It is still attached by the same person.`,
    })));
  } catch (err) {
    console.error(`[computer-handover] cancel notices for ${handover.id} failed:`, serializeErrorForLog(err));
  }
}

// ---------------------------------------------------------------------------
// Accept (#599 PR B; Tenny, Warden): `raft-computer handover accept` on the
// machine. POST /internal/computer/handover/accept, authenticated by the
// Computer's current `sk_computer_*` key (the machine's proof), with the
// designee's migrate token from a computer_migrate grant bound to this
// handover (their consent). One transaction, after the parties' rows, the
// Computer row, the handover row and the grant row are locked (the lock
// order above): the key is still this Computer's live key; the grant is
// approved, unexpired, unused, approved by the designee and bound to this
// handover and Computer; handoverLiveRefusal passes (which also covers the
// designator's intent); the version floor holds. Then, in the same
// transaction, the key is rotated in place (the old one is dead at commit),
// the Computer is attached by the designee with the grant as its key's
// issuer, the handover and the grant are consumed, the runner credentials the
// machine minted under the old key expire in 5 minutes (the renew overlap),
// and computer.attacher_changed is written; one operation id covers it and
// the credential expiries. Every refusal is one answer to the machine; why
// goes to the trace as a closed code. Nothing un-revokes.

export type HandoverAcceptRefusal =
  | "key_not_computer"
  | "token_invalid"
  | "handover_missing"
  | "wrong_computer"
  | "key_stale"
  | "grant_unusable"
  | "approver_not_designee"
  | "grant_binding_mismatch"
  | "upgrade_required"
  | "machine_changed"
  | "designee_account_unavailable"
  | RegistrantTransferRefusal
  | HandoverLiveRefusal;

export type HandoverAcceptResult =
  | {
      ok: true;
      apiKey: string;
      computerId: string;
      machineId: string;
      serverId: string;
      computerName: string;
      handover: HandoverRow;
      operationId: string;
      expiredCredentialAgentIds: string[];
      /**
       * The machine row: moved to the designee with what that means
       * (REGISTRANT_TRANSFER_CONSEQUENCES), or left with whoever registered it
       * (their name when that is a third person, for the answer to say the
       * Computer still depends on their account).
       */
      registrant: { moved: true; ownerMoved: boolean; consequences: readonly string[] } | { moved: false; registeredByName: string | null };
      /** The machine's legacy key was retired with the registrant move: its auth cache is cleared after commit. */
      legacyKeyRetired: boolean;
    }
  | { ok: false; reason: HandoverAcceptRefusal };

/** Thrown inside accept's transaction after a write, so the transaction rolls back before the refusal. */
class HandoverAcceptRolledBack extends Error {
  constructor(readonly reason: HandoverAcceptRefusal) {
    super(reason);
  }
}

/** The key requireComputerAuth verified (req.computerKey): its Computer row and the stored hash it matched. */
export interface VerifiedComputerKey {
  computerId: string;
  serverId: string;
  keyHash: string;
}

export async function acceptComputerHandover(input: { computerKey: VerifiedComputerKey | undefined; migrateToken: string }): Promise<HandoverAcceptResult> {
  const refuse = (reason: HandoverAcceptRefusal): HandoverAcceptResult => ({ ok: false, reason });
  // Unset for the `sk_machine_*` alias requireComputerAuth also takes: it names no Computer row, never a handover's proof.
  const key = input.computerKey;
  if (!key) return refuse("key_not_computer");
  const grant = await findHandoverTokenGrant(input.migrateToken);
  if (!grant) return refuse("token_invalid");
  if (grant.computerId !== key.computerId) return refuse("wrong_computer");
  const [parties] = await getDb()
    .select({ fromUserId: computerAttacherHandovers.fromUserId, toUserId: computerAttacherHandovers.toUserId, createdBy: computerAttacherHandovers.createdBy, computerId: computerAttacherHandovers.computerId })
    .from(computerAttacherHandovers)
    .where(eq(computerAttacherHandovers.id, grant.handoverId));
  if (!parties) return refuse("handover_missing");
  if (parties.computerId !== key.computerId) return refuse("wrong_computer");
  // The machine row is locked before the Computer row (DELETE machine's order): read which one first.
  const [machineBefore] = await getDb().select({ machineId: computers.machineId }).from(computers).where(eq(computers.id, parties.computerId));
  if (!machineBefore?.machineId) return refuse("upgrade_required");
  // argon2 before any lock.
  const material = await generateComputerApiKeyMaterial();
  const serverId = key.serverId;

  try {
    return await acceptInTransaction({ key, grant, parties, material, serverId, machineId: machineBefore.machineId });
  } catch (err) {
    if (err instanceof HandoverAcceptRolledBack) return refuse(err.reason);
    throw err;
  }
}

async function acceptInTransaction(
  ctx: {
    key: VerifiedComputerKey;
    grant: NonNullable<Awaited<ReturnType<typeof findHandoverTokenGrant>>>;
    parties: { fromUserId: string; toUserId: string; createdBy: string; computerId: string };
    material: Awaited<ReturnType<typeof generateComputerApiKeyMaterial>>;
    serverId: string;
    machineId: string;
  },
): Promise<HandoverAcceptResult> {
  const { key, grant, parties, material, serverId } = ctx;
  const refuse = (reason: HandoverAcceptRefusal): HandoverAcceptResult => ({ ok: false, reason });
  return getDb().transaction(async (tx): Promise<HandoverAcceptResult> => {
    const roles = await lockParties(tx, serverId, [parties.toUserId, parties.createdBy, parties.fromUserId]);
    // The machine row before the Computer row, as DELETE machine and revoke
    // take them. FOR NO KEY UPDATE, not FOR UPDATE: it still conflicts with
    // DELETE's FOR UPDATE, but not with the FOR KEY SHARE a runner credential
    // mint or renew takes on it through agent_credentials' foreign key while
    // holding the Computer row FOR SHARE (FOR UPDATE here deadlocked with
    // that). The writes below change no key column (only the primary key is
    // unique on daemons), so they need no stronger lock.
    await tx.select({ id: machines.id }).from(machines).where(eq(machines.id, ctx.machineId)).for("no key update");
    const [computer] = await tx
      .select({
        id: computers.id,
        serverId: computers.serverId,
        name: computers.name,
        attachedByUserId: computers.attachedByUserId,
        revokedAt: computers.revokedAt,
        apiKeyHash: computers.apiKeyHash,
        apiKeyPrefix: computers.apiKeyPrefix,
        machineId: computers.machineId,
        computerVersion: machines.computerVersion,
      })
      .from(computers)
      .leftJoin(machines, eq(machines.id, computers.machineId))
      .where(eq(computers.id, parties.computerId))
      .for("update", { of: computers });
    const [handover] = await tx.select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.id, grant.handoverId)).for("update");
    if (!handover) return refuse("handover_missing");
    const [grantRow] = await tx
      .select({
        kind: deviceLoginGrants.kind,
        status: deviceLoginGrants.status,
        approverUserId: deviceLoginGrants.approverUserId,
        serverId: deviceLoginGrants.serverId,
        expiresAt: deviceLoginGrants.expiresAt,
        handoverId: deviceLoginGrants.handoverId,
        handoverComputerId: deviceLoginGrants.handoverComputerId,
      })
      .from(deviceLoginGrants)
      .where(and(eq(deviceLoginGrants.id, grant.id), eq(deviceLoginGrants.attachTokenLookupHash, grant.tokenLookupHash)))
      .for("update");
    const now = currentDate();
    // The machine's proof, under the Computer's lock: the presented key is this
    // handover's Computer's live key now (a rotation or revoke since it was
    // verified changed or ended it).
    if (!computer || computer.id !== key.computerId) return refuse("wrong_computer");
    if (computer.revokedAt || computer.apiKeyHash !== key.keyHash) return refuse("key_stale");
    if (!grantRow || grantRow.kind !== "computer_migrate" || grantRow.status !== "approved" || !grantRow.expiresAt || grantRow.expiresAt.getTime() <= now.getTime()) {
      return refuse("grant_unusable");
    }
    if (grantRow.handoverId !== handover.id || grantRow.handoverComputerId !== computer.id || grantRow.serverId !== computer.serverId) {
      return refuse("grant_binding_mismatch");
    }
    if (grantRow.approverUserId !== handover.toUserId) return refuse("approver_not_designee");
    const live = handoverLiveRefusal({ handover, computer, roles, now });
    if (live) return refuse(live);
    if (upgradeRequired(computer.computerVersion ?? null) || !computer.machineId) return refuse("upgrade_required");
    if (computer.machineId !== ctx.machineId) return refuse("machine_changed");
    const machineId = computer.machineId;
    // The designee's account, whether or not the machine row moves: not
    // retired, no deletion pending. Read under their users row's KEY SHARE
    // (lockParties), which account deletion's FOR UPDATE waits for.
    const [designeeAccount] = await tx.select({ retiredAt: users.retiredAt }).from(users).where(eq(users.id, handover.toUserId));
    if (!designeeAccount || designeeAccount.retiredAt || await findPendingAccountDeletion(tx, handover.toUserId)) {
      return refuse("designee_account_unavailable");
    }
    const operationId = newAuditOperationId();
    const context = serverAuditContextMetadata({ actorRole: roles.get(handover.toUserId) ?? null, operationId });

    // The machine row follows when the previous Attached by registered it (B3,
    // Tenny): the first write, so a refusal here changes nothing.
    const transfer = await transferMachineRegistrantForHandover(tx, {
      machineId,
      serverId: computer.serverId,
      fromUserId: handover.fromUserId,
      toUserId: handover.toUserId,
      toRole: roles.get(handover.toUserId) ?? null,
      audit: { actorRole: roles.get(handover.toUserId) ?? null, operationId },
    });
    if (transfer === "registrant_transfer_refused") return refuse(transfer);

    const rotated = await tx
      .update(computers)
      .set({
        apiKeyHash: material.apiKeyHash,
        apiKeyHmac: material.apiKeyHmac,
        apiKeyPrefix: material.apiKeyPrefix,
        attachedByUserId: handover.toUserId,
        // The key follows the designee's approval and nothing of the previous holder's.
        keyIssuedByGrantId: grant.id,
        keyIssuedBySessionFamilyId: null,
        keyIssuedByWebSessionFamilyId: null,
      })
      .where(and(eq(computers.id, computer.id), eq(computers.apiKeyHash, key.keyHash), isNull(computers.revokedAt)))
      .returning({ id: computers.id });
    // After the registrant transfer: throw so it rolls back too.
    if (rotated.length === 0) throw new HandoverAcceptRolledBack("key_stale");
    const [consumed] = await tx
      .update(computerAttacherHandovers)
      .set({ consumedAt: now })
      .where(and(eq(computerAttacherHandovers.id, handover.id), isNull(computerAttacherHandovers.consumedAt), isNull(computerAttacherHandovers.canceledAt)))
      .returning();
    // After the key rotation: throw so it rolls back (never a half-accepted state).
    if (!consumed) throw new HandoverAcceptRolledBack("handover_closed");
    await tx
      .update(deviceLoginGrants)
      .set({ status: "consumed", consumedAt: now, consumedComputerId: computer.id })
      .where(and(eq(deviceLoginGrants.id, grant.id), eq(deviceLoginGrants.status, "approved")));

    const graceEnd = new Date(now.getTime() + RUNNER_CREDENTIAL_RENEW_OVERLAP_MS);
    // Only the machine's live runner credentials, all minted under the old key:
    // the Computer row is held FOR UPDATE, so no mint or renew (which share-lock
    // it on the old key) can interleave. No created_at filter: an app-clock
    // bound could only miss a credential under clock skew.
    const shortened = await tx
      .update(agentCredentials)
      .set({ expiresAt: sql`LEAST(COALESCE(${agentCredentials.expiresAt}, ${graceEnd}), ${graceEnd})` })
      .where(and(
        eq(agentCredentials.issuedVia, "computer"),
        eq(agentCredentials.issuedByMachineId, machineId),
        isNull(agentCredentials.revokedAt),
        or(isNull(agentCredentials.expiresAt), gt(agentCredentials.expiresAt, now)),
      ))
      .returning({ id: agentCredentials.id, agentId: agentCredentials.agentId, expiresAt: agentCredentials.expiresAt });
    await recordIntegrationAuditEvent({
      serverId: computer.serverId,
      eventType: "computer.attacher_changed",
      outcome: "success",
      source: "cli",
      actor: { type: "human", id: handover.toUserId },
      subject: { type: "human", id: handover.fromUserId },
      requester: { type: "human", id: handover.createdBy },
      target: { type: "computer", id: computer.id },
      metadata: {
        handoverId: handover.id,
        machineId,
        computerId: computer.id,
        computerName: computer.name,
        fromUserId: handover.fromUserId,
        toUserId: handover.toUserId,
        createdBy: handover.createdBy,
        grantId: grant.id,
        oldKeyId: computer.apiKeyPrefix,
        newKeyId: material.apiKeyPrefix,
        expiredCredentialCount: shortened.length,
        // The machine row (B3): who registered it before, whether it moved with
        // its owner, and what that means for the designee, in plain words.
        registrantUserId: transfer.moved ? handover.fromUserId : transfer.registrantUserId,
        registrantMoved: transfer.moved,
        ownerMoved: transfer.moved ? transfer.ownerMoved : false,
        legacyKeyRetired: transfer.moved ? transfer.legacyKeyRetired : false,
        ...(transfer.moved ? { registrantConsequences: [...REGISTRANT_TRANSFER_CONSEQUENCES] } : {}),
        ...context,
      },
    }, tx);
    for (const credential of shortened) {
      await recordIntegrationAuditEvent({
        serverId: computer.serverId,
        eventType: "agent_credential.expiry_shortened",
        outcome: "success",
        source: "system",
        actor: { type: "human", id: handover.toUserId },
        subject: { type: "agent", id: credential.agentId },
        target: { type: "agent_credential", id: credential.id },
        metadata: {
          agentId: credential.agentId,
          credentialId: credential.id,
          expiresAt: credential.expiresAt?.toISOString() ?? null,
          reason: "computer_attacher_changed",
          computerId: computer.id,
          handoverId: handover.id,
          ...context,
        },
      }, tx);
    }
    return {
      ok: true,
      apiKey: material.apiKey,
      computerId: computer.id,
      machineId,
      serverId: computer.serverId,
      computerName: computer.name,
      handover: consumed,
      operationId,
      expiredCredentialAgentIds: [...new Set(shortened.map((credential) => credential.agentId))],
      legacyKeyRetired: transfer.moved && transfer.legacyKeyRetired,
      registrant: transfer.moved
        ? { moved: true, ownerMoved: transfer.ownerMoved, consequences: REGISTRANT_TRANSFER_CONSEQUENCES }
        : { moved: false, registeredByName: await thirdPartyRegistrantName(tx, transfer.registrantUserId, handover.toUserId) },
    };
  });
}

/** A machine registered by someone other than the designee: their name, for "the Computer still depends on their account". */
async function thirdPartyRegistrantName(tx: DatabaseExecutor, registrantUserId: string | null, toUserId: string): Promise<string | null> {
  if (!registrantUserId || registrantUserId === toUserId) return null;
  const [row] = await tx.select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, registrantUserId));
  return row ? row.displayName || row.name : null;
}

/** After an accept commits: the old key's live connection goes on every replica (the daemon reconnects with the new key). */
export async function finishComputerHandoverAccept(result: Extract<HandoverAcceptResult, { ok: true }>): Promise<void> {
  // Every replica refuses the retired key on its very next use without a
  // broadcast: the legacy auth cache only skips argon2, and each lookup still
  // re-reads the live machine row (findMachineByApiKey), whose
  // legacy_key_migrated_at both auth paths refuse first. Clearing this
  // replica's entry only drops the stale proof early.
  if (result.legacyKeyRetired) clearAuthCache(result.machineId);
  await dropMachineConnectionEverywhere(result.machineId, "credential_rotated").catch((err: unknown) => {
    console.error("[computer-handover] connection drop after accept failed:", serializeErrorForLog(err));
  });
  // The Computer's own key was replaced in place: the socket it opened goes
  // too (`credential_rotated` reaches a legacy connection only); one the new
  // key already opened stays.
  await dropMachineConnectionEverywhere(result.machineId, "computer_key_rotated", {
    keepComputerKeyFingerprint: computerApiKeyFingerprint(result.apiKey),
  }).catch((err: unknown) => {
    console.error("[computer-handover] Computer connection drop after accept failed:", serializeErrorForLog(err));
  });
  addTraceEvent("computer.handover_accepted", {
    handover_id: result.handover.id,
    computer_id: result.computerId,
    server_id: result.serverId,
    operation_id: result.operationId,
    expired_credential_agents: result.expiredCredentialAgentIds.length,
  });
}

/**
 * The Computer's pending handover as its own key reads it
 * (GET /internal/computer/self `pendingHandover`): what `raft-computer
 * handover accept` binds its grant to, and what `setup` points at.
 */
export async function pendingHandoverOfComputer(computerId: string): Promise<{ handoverId: string; computerId: string; toName: string; expiresAt: string } | null> {
  const [row] = await getDb()
    .select({ id: computerAttacherHandovers.id, expiresAt: computerAttacherHandovers.expiresAt, name: users.name, displayName: users.displayName })
    .from(computerAttacherHandovers)
    .innerJoin(computers, eq(computers.id, computerAttacherHandovers.computerId))
    .innerJoin(users, eq(users.id, computerAttacherHandovers.toUserId))
    .where(and(
      eq(computerAttacherHandovers.computerId, computerId),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
      gt(computerAttacherHandovers.expiresAt, currentDate()),
      isNull(computers.revokedAt),
    ))
    .limit(1);
  return row ? { handoverId: row.id, computerId, toName: row.displayName || row.name, expiresAt: row.expiresAt.toISOString() } : null;
}

/** authorize's check of a grant's binding: an open, unexpired handover of that live Computer. */
export async function handoverBindable(binding: { handoverId: string; computerId: string }): Promise<boolean> {
  const pending = await pendingHandoverOfComputer(binding.computerId);
  return pending?.handoverId === binding.handoverId;
}

/**
 * approve's check of a bound grant: the approver is the handover's designee
 * and it is pending; what the approval page shows. Null otherwise.
 */
export async function handoverApprovableBy(input: { handoverId: string; computerId: string; userId: string }): Promise<{ serverId: string; serverName: string; computerName: string; registrantMoves: boolean } | null> {
  const [row] = await getDb()
    .select({
      toUserId: computerAttacherHandovers.toUserId,
      fromUserId: computerAttacherHandovers.fromUserId,
      serverId: computers.serverId,
      computerName: computers.name,
      serverName: servers.name,
      registrantUserId: machines.userId,
    })
    .from(computerAttacherHandovers)
    .innerJoin(computers, eq(computers.id, computerAttacherHandovers.computerId))
    .innerJoin(servers, and(eq(servers.id, computers.serverId), isNull(servers.deletedAt)))
    .leftJoin(machines, eq(machines.id, computers.machineId))
    .where(and(
      eq(computerAttacherHandovers.id, input.handoverId),
      eq(computerAttacherHandovers.computerId, input.computerId),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
      gt(computerAttacherHandovers.expiresAt, currentDate()),
      isNull(computers.revokedAt),
    ))
    .limit(1);
  if (!row || row.toUserId !== input.userId) return null;
  // Whether accepting also moves the machine row to them (B3): said on the approval page before they approve.
  return { serverId: row.serverId, serverName: row.serverName, computerName: row.computerName, registrantMoves: row.registrantUserId === row.fromUserId };
}

/**
 * The approval page's view of a handover-bound grant: which Computer on
 * which server becomes the person's, when they are its designee and it is
 * pending. Null otherwise (the page then has nothing to approve).
 */
export async function describeHandoverGrant(handoverId: string, userId: string): Promise<{ computerName: string; serverId: string; serverName: string; registrantMoves: boolean } | null> {
  const [row] = await getDb()
    .select({ computerId: computerAttacherHandovers.computerId })
    .from(computerAttacherHandovers)
    .where(eq(computerAttacherHandovers.id, handoverId));
  return row ? handoverApprovableBy({ handoverId, computerId: row.computerId, userId }) : null;
}

/** After an accept commits: the previous Attached by is told, with the runtime sign-in warning naming the Computer. */
export async function notifyComputerHandoverAccepted(input: { serverId: string; computerName: string; handover: HandoverRow }): Promise<void> {
  const { serverId, computerName, handover } = input;
  try {
    const names = await namesOf([handover.toUserId]);
    const to = names.get(handover.toUserId) ?? "Someone";
    await sendHandoverNotices(serverId, handover.id, "accepted", [{
      receiverId: handover.fromUserId,
      title: "Your Computer was handed over",
      body: `${computerName} is now attached by ${to}. ${runtimeSignInWarning(computerName)}`,
    }]);
  } catch (err) {
    console.error(`[computer-handover] accept notice for ${handover.id} failed:`, serializeErrorForLog(err));
  }
}

// ---------------------------------------------------------------------------
// The designee leaves the server (Tenny): their open handovers on it are
// canceled in the removal's transaction (`designee_left`), and each Attached
// by is told after commit.

export interface DepartedDesigneeHandover {
  handover: HandoverRow;
  computerName: string;
  machineId: string | null;
}

/** Inside the removal's transaction, after its member rows and Computer rows (lock order). */
export async function cancelHandoversToDepartingDesignee(tx: DatabaseExecutor, input: {
  serverId: string;
  userId: string;
  actorUserId: string | null;
  operationId: string;
  now: Date;
}): Promise<DepartedDesigneeHandover[]> {
  const open = await tx
    .select({ id: computerAttacherHandovers.id, computerName: computers.name, machineId: computers.machineId })
    .from(computerAttacherHandovers)
    .innerJoin(computers, eq(computers.id, computerAttacherHandovers.computerId))
    .where(and(
      eq(computers.serverId, input.serverId),
      eq(computerAttacherHandovers.toUserId, input.userId),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
    ));
  if (open.length === 0) return [];
  const closed = await tx
    .update(computerAttacherHandovers)
    .set({ canceledAt: input.now, canceledByUserId: input.actorUserId, cancelReason: "designee_left" })
    .where(and(
      inArray(computerAttacherHandovers.id, open.map((row) => row.id)),
      isNull(computerAttacherHandovers.consumedAt),
      isNull(computerAttacherHandovers.canceledAt),
    ))
    .returning();
  const byId = new Map(open.map((row) => [row.id, row]));
  const result: DepartedDesigneeHandover[] = [];
  for (const handover of closed) {
    const meta = byId.get(handover.id)!;
    await recordIntegrationAuditEvent({
      serverId: input.serverId,
      eventType: "computer.handover_canceled",
      outcome: "success",
      source: input.actorUserId ? "web" : "system",
      actor: input.actorUserId ? { type: "human", id: input.actorUserId } : { type: "system" },
      subject: { type: "human", id: handover.toUserId },
      target: { type: "computer", id: handover.computerId },
      metadata: {
        handoverId: handover.id,
        machineId: meta.machineId,
        computerId: handover.computerId,
        computerName: meta.computerName,
        fromUserId: handover.fromUserId,
        toUserId: handover.toUserId,
        createdBy: handover.createdBy,
        by: "designee_left",
        ...serverAuditContextMetadata({ operationId: input.operationId }),
      },
    }, tx);
    result.push({ handover, computerName: meta.computerName, machineId: meta.machineId });
  }
  return result;
}

/** After the removal commits: each canceled handover's Attached by (and its designator, when someone else) is told. */
export async function notifyHandoversToDepartedDesignee(serverId: string, canceled: readonly DepartedDesigneeHandover[]): Promise<void> {
  for (const { handover, computerName } of canceled) {
    try {
      const names = await namesOf([handover.toUserId]);
      const to = names.get(handover.toUserId) ?? "The designee";
      const receivers = [...new Set([handover.fromUserId, handover.createdBy])].filter((id) => id !== handover.toUserId);
      await sendHandoverNotices(serverId, handover.id, "designee_left", receivers.map((receiverId) => ({
        receiverId,
        title: "A Computer handover was canceled",
        body: `${to} left the server, so handing over ${computerName} to them was canceled. It is still attached by the same person.`,
      })));
    } catch (err) {
      console.error(`[computer-handover] designee-left notice for ${handover.id} failed:`, serializeErrorForLog(err));
    }
  }
}
