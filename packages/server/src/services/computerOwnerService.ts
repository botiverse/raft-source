/**
 * Computer owner v1 (#wg-rbac:#32; tygg, Tenny, Warden): who Raft records as
 * a Computer's owner (`daemons.owner_user_id`). No owner = a Public Computer,
 * the default for every Computer, existing and new: connecting one never sets
 * it. The owner carries one right (Worker v1 step 2, Warden, Tenny): with
 * the server's owners and admins, it decides which runtimes Workers may use
 * on the Computer (`computer_settings.workerRuntimes`,
 * computerSettingsService.ts; on a Public Computer any member who is not a
 * Guest does), and an owner change clears that list. Otherwise none
 * (placing agents, disconnecting, deleting, runtime sign-in and the
 * key-exposure notice stay with the connector or the server's roles):
 * display and transfer.
 *
 * Who may set it (PUT /api/servers/:id/machines/:machineId/owner,
 * routes/computerOwnerRoutes.ts):
 * - a server owner or admin (computerRoleAllows `edit`, `editMachines`):
 *   assign, transfer, make Public;
 * - the current owner: transfer to another member, or make it Public;
 * - the connector, the machine's controller (computerControllerUserId: who
 *   its live Computer is attached by; nobody for a raw daemon, a revoked
 *   Computer or a live record naming no one): only "Make it mine", on a
 *   Public Computer.
 * The new owner is a person in this server who is not a Guest (an agent or a
 * personal assistant is never a server member, so it is refused the same way).
 *
 * The owner is a column of the machine row, so a re-adoption (a new
 * `computers` row for the same machine, computerAdoptionService.ts) keeps it.
 * Leaving the server (removeMemberInTransaction) and deleting one's account
 * (accountDeletion/cleanup.ts `clear_computer_ownership`) make the owner's
 * Computers Public. Every change is audited (`computer.owner_changed`). A
 * change made through the route above also sends a `system_notice`: to a new
 * owner other than the actor, and to the previous owner and the connector
 * (notifyComputerOwnerChanged), because the owner decides whether an App's
 * private network access reaches the Computer (appPrivateNetworkGrants.ts).
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { currentDate, type ServerRole } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { machines, serverMembers, users } from "../db/schema";
import { actorRoleHasServerCapability } from "../lib/actorPermissions";
import { computerControllerUserId, computerRoleAllows } from "./computerControlAuthorization";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { recordIntegrationAuditEvent, serverAuditContextMetadata, type ServerAuditContext } from "./integrationAuditService";
import { enqueueNotificationRows, type NotificationEnqueueRow } from "./notifications/enqueue";
import { afterAmbientCommit } from "../db/ambientTransaction";
import { notifyServerFeatureFlagsChanged } from "./featureFlagChangeNotifier";
import { forgetCachedFlags, onCachedFlagForgotten } from "./featureFlagReadCache";
import { clearWorkerRuntimesOnHolderChange } from "./computerSettingsService";
import type { NotificationNoticePayload } from "./notifications/envelope";

/** A Computer owner's public, server-scoped identity (the shape of a Computer's `creator`). */
export interface ComputerOwnerSummary {
  type: "human";
  id: string;
  name: string;
  displayName: string | null;
  avatarUrl: string | null;
  gravatarHash: string;
}

/** Why an owner changed: a person set it, or the owner went. */
export type ComputerOwnerChangeReason = "transfer" | "claim" | "made_public" | "owner_left_server" | "owner_account_deleted" | "handover";

export type SetComputerOwnerResult =
  | {
    ok: true; changed: boolean; machineId: string; machineName: string; previousOwnerUserId: string | null; ownerUserId: string | null;
    /** The connector (computerControllerUserId) when the owner changed. */
    connectorUserId: string | null;
  }
  | { ok: false; status: 403 | 404 | 400; code: "machine_not_found" | "computer_owner_forbidden" | "computer_owner_ineligible" };

/** Each owned machine's owner on this server, resolved only while they are still a member (else it is Public on read). */
export async function getComputerOwners(serverId: string): Promise<Map<string, ComputerOwnerSummary>> {
  const rows = await getDb()
    .select({
      machineId: machines.id,
      id: users.id,
      name: users.name,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
      email: users.email,
    })
    .from(machines)
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, machines.serverId), eq(serverMembers.userId, machines.ownerUserId)))
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(machines.serverId, serverId), isNotNull(machines.ownerUserId)));
  const owners = new Map<string, ComputerOwnerSummary>();
  for (const row of rows) {
    owners.set(row.machineId, {
      type: "human",
      id: row.id,
      name: row.name,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      gravatarHash: createHash("sha256").update(row.email.trim().toLowerCase()).digest("hex"),
    });
  }
  return owners;
}

/**
 * One machine's owner on this server, by handle, while they are still a
 * member (else it is Public: null), as `getComputerOwners` resolves it.
 * Worker v1 step 2: what an agent is told about who can turn a runtime on
 * for its Workers (`workerRuntimes.owner`).
 */
export async function getComputerOwnerName(serverId: string, machineId: string): Promise<string | null> {
  if (ownerNameTtlMs > 0) {
    const cached = ownerNames.get(`${serverId}:${machineId}`);
    if (cached && cached.expiresAt > Date.now()) return cached.name;
  }
  const startedAt = ownerNamesGeneration;
  const name = await readComputerOwnerName(serverId, machineId);
  if (ownerNameTtlMs > 0 && startedAt === ownerNamesGeneration) {
    if (ownerNames.size >= 50_000) ownerNames.clear();
    ownerNames.set(`${serverId}:${machineId}`, { name, expiresAt: Date.now() + ownerNameTtlMs });
  }
  return name;
}

/**
 * The cache behind getComputerOwnerName, per (Server, machine), as long as a
 * flag answer (FLAG_READ_CACHE_TTL_MS), so a reconnect with many agents reads
 * it once. It is forgotten as a flag answer is: on `forgetCachedFlags` of
 * COMPUTER_OWNER_CACHE_KEY, which this replica runs for its own owner
 * changes (computerOwnerChanged) and every peer replica runs when the
 * change notifier relays the change, so all take the same path. (A 1b cache
 * of `ownerTurnedOn` must be forgotten the same way.) An owner
 * renaming themselves is not a change here: the old handle is shown until
 * the entry expires and the Computer's next features answer (a refusal
 * naming who can turn a runtime on; nothing is decided by it).
 */
const ownerNames = new Map<string, { name: string | null; expiresAt: number }>();
let ownerNamesGeneration = 0;

/** The change key a Computer owner change is announced and forgotten under (`server:features-changed`, the flag read cache). */
export const COMPUTER_OWNER_CACHE_KEY = "computer_owner";

onCachedFlagForgotten(COMPUTER_OWNER_CACHE_KEY, () => {
  ownerNamesGeneration++;
  ownerNames.clear();
});
let ownerNameTtlMs = process.env.NODE_ENV === "test" ? 0 : 30_000;

export function __setComputerOwnerNameCacheTtlForTests(ms: number): void {
  ownerNameTtlMs = ms;
  ownerNames.clear();
}

/**
 * A Computer's owner changed (set, transferred, made Public, handed over,
 * cleared when they left): after the commit, its cached name goes and its
 * Server's Computers are told to ask for their features again (the
 * `workerRuntimes.owner` a Worker refusal names). Over-notifying the Server's
 * other Computers is allowed (featuresChanged.ts).
 */
function computerOwnerChanged(serverId: string, machineId: string): void {
  // Every caller's transaction is ambient (getDb().transaction): this runs after its commit, never before.
  afterAmbientCommit(`computer_owner:${serverId}:${machineId}`, () => {
    // This replica now; the notifier relays the key to its peers, which forget it the same way.
    forgetCachedFlags([COMPUTER_OWNER_CACHE_KEY]);
    notifyServerFeatureFlagsChanged(serverId, [COMPUTER_OWNER_CACHE_KEY]);
  });
}

async function readComputerOwnerName(serverId: string, machineId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ name: users.name })
    .from(machines)
    .innerJoin(serverMembers, and(eq(serverMembers.serverId, machines.serverId), eq(serverMembers.userId, machines.ownerUserId)))
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(machines.serverId, serverId), eq(machines.id, machineId), isNotNull(machines.ownerUserId)))
    .limit(1);
  return row?.name ?? null;
}

/**
 * Set (or clear, `ownerUserId: null`) a Computer's owner. One transaction:
 * the actor's and the new owner's membership rows FOR SHARE in user-id order
 * (a removal or role change of either waits for this write, or committed
 * first and is seen here), then the machine row FOR UPDATE; authorization and
 * the target's eligibility are decided under those locks. Match the machine
 * and server together before locking, so a foreign machine is never locked.
 */
export async function setComputerOwner(input: {
  serverId: string;
  machineId: string;
  actorUserId: string;
  ownerUserId: string | null;
}): Promise<SetComputerOwnerResult> {
  const { serverId, machineId, actorUserId, ownerUserId } = input;
  return getDb().transaction(async (tx): Promise<SetComputerOwnerResult> => {
    const ids = [...new Set([actorUserId, ...(ownerUserId ? [ownerUserId] : [])])].sort();
    const memberRows = await tx.execute(sql`
      SELECT user_id, role
      FROM server_members
      WHERE server_id = ${serverId}
        AND user_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
      ORDER BY user_id
      FOR SHARE
    `);
    const roles = new Map((memberRows.rows as Array<{ user_id: string; role: ServerRole }>).map((row) => [row.user_id, row.role]));
    const actorRole = roles.get(actorUserId) ?? null;
    // Not a member: the same answer as a missing Computer (no existence signal).
    if (!actorRole || !actorRoleHasServerCapability(actorRole, "viewMachines")) {
      return actorRole ? { ok: false, status: 403, code: "computer_owner_forbidden" } : { ok: false, status: 404, code: "machine_not_found" };
    }
    const [machine] = await tx
      .select({ id: machines.id, serverId: machines.serverId, userId: machines.userId, name: machines.name, ownerUserId: machines.ownerUserId })
      .from(machines)
      .where(and(eq(machines.id, machineId), eq(machines.serverId, serverId)))
      .for("update");
    if (!machine) return { ok: false, status: 404, code: "machine_not_found" };

    const previousOwnerUserId = machine.ownerUserId;
    // The role half of the one Computer check only: the connector may claim it, not assign it to someone else.
    const isManager = computerRoleAllows(actorRole, "edit");
    const isOwner = previousOwnerUserId === actorUserId;
    const connectorUserId = await computerControllerUserId(tx, serverId, machine);
    const claimsPublic = previousOwnerUserId === null && ownerUserId === actorUserId && connectorUserId === actorUserId;
    if (!isManager && !isOwner && !claimsPublic) return { ok: false, status: 403, code: "computer_owner_forbidden" };

    if (ownerUserId !== null) {
      const role = roles.get(ownerUserId);
      if (!role || role === "guest") return { ok: false, status: 400, code: "computer_owner_ineligible" };
      const [person] = await tx.select({ retiredAt: users.retiredAt }).from(users).where(eq(users.id, ownerUserId));
      if (!person || person.retiredAt) return { ok: false, status: 400, code: "computer_owner_ineligible" };
    }

    if (previousOwnerUserId === ownerUserId) {
      return { ok: true, changed: false, machineId, machineName: machine.name, previousOwnerUserId, ownerUserId, connectorUserId };
    }
    await tx.update(machines).set({ ownerUserId }).where(eq(machines.id, machineId));
    const reason: ComputerOwnerChangeReason = ownerUserId === null
      ? "made_public"
      : previousOwnerUserId === null && ownerUserId === actorUserId && !isManager ? "claim" : "transfer";
    await recordOwnerChange(tx, {
      serverId,
      machine: { id: machineId, name: machine.name },
      previousOwnerUserId,
      ownerUserId,
      reason,
      actorUserId,
      audit: { actorRole },
    });
    return { ok: true, changed: true, machineId, machineName: machine.name, previousOwnerUserId, ownerUserId, connectorUserId };
  });
}

async function recordOwnerChange(tx: DatabaseExecutor, input: {
  serverId: string;
  machine: { id: string; name: string };
  previousOwnerUserId: string | null;
  ownerUserId: string | null;
  reason: ComputerOwnerChangeReason;
  actorUserId: string | null;
  audit: ServerAuditContext;
  /** Where the change came from; by default the web for a person, else the system. */
  source?: "web" | "cli" | "system";
}): Promise<void> {
  const subjectId = input.ownerUserId ?? input.previousOwnerUserId;
  computerOwnerChanged(input.serverId, input.machine.id);
  // Who decides which runtimes Workers may use there changed: the list goes, in this transaction (computerSettingsService).
  await clearWorkerRuntimesOnHolderChange(tx, {
    serverId: input.serverId,
    machineId: input.machine.id,
    reason: "owner_changed",
    actorUserId: input.actorUserId,
    audit: input.audit,
  });
  await recordIntegrationAuditEvent({
    serverId: input.serverId,
    eventType: "computer.owner_changed",
    outcome: "success",
    source: input.source ?? (input.actorUserId ? "web" : "system"),
    actor: input.actorUserId ? { type: "human", id: input.actorUserId } : { type: "system" },
    subject: subjectId ? { type: "human", id: subjectId } : null,
    target: { type: "machine", id: input.machine.id },
    metadata: {
      machineId: input.machine.id,
      machineName: input.machine.name,
      previousOwnerUserId: input.previousOwnerUserId,
      ownerUserId: input.ownerUserId,
      reason: input.reason,
      ...serverAuditContextMetadata(input.audit),
    },
  }, tx);
}

/**
 * A handover's accept moves the owner with the machine's registrant
 * (computerRegistrantTransfer.ts, #599 PR B): the owner was the previous
 * Attached by, so it becomes the designee, audited as computer.owner_changed
 * (reason `handover`) in the accept's transaction, under its operation id.
 * The caller holds the machine row and has checked the designee under their
 * member row's lock. No notice: the new owner is the person accepting (as
 * notifyNewComputerOwner skips an owner who acted).
 */
export async function moveComputerOwnerForHandover(tx: DatabaseExecutor, input: {
  serverId: string;
  machine: { id: string; name: string };
  previousOwnerUserId: string;
  ownerUserId: string;
  audit: ServerAuditContext;
}): Promise<boolean> {
  const moved = await tx
    .update(machines)
    .set({ ownerUserId: input.ownerUserId })
    .where(and(eq(machines.id, input.machine.id), eq(machines.ownerUserId, input.previousOwnerUserId)))
    .returning({ id: machines.id });
  if (moved.length === 0) return false;
  await recordOwnerChange(tx, {
    serverId: input.serverId,
    machine: input.machine,
    previousOwnerUserId: input.previousOwnerUserId,
    ownerUserId: input.ownerUserId,
    reason: "handover",
    actorUserId: input.ownerUserId,
    audit: input.audit,
    // The designee accepts with `raft-computer handover accept`, as computer.attacher_changed records it.
    source: "cli",
  });
  return true;
}

/**
 * The owner went: every Computer they own (on `serverId`, or on every server
 * when it is null, for an account deletion) becomes Public, each audited.
 * Runs in the caller's transaction, after it locked the member row (removal)
 * so the lock order stays servers -> member rows -> resource rows.
 */
export async function clearComputerOwnershipOf(tx: DatabaseExecutor, input: {
  userId: string;
  serverId: string | null;
  reason: "owner_left_server" | "owner_account_deleted";
  actorUserId: string | null;
  audit?: ServerAuditContext;
}): Promise<string[]> {
  const cleared = await tx
    .update(machines)
    .set({ ownerUserId: null })
    .where(and(
      eq(machines.ownerUserId, input.userId),
      ...(input.serverId ? [eq(machines.serverId, input.serverId)] : []),
    ))
    .returning({ id: machines.id, name: machines.name, serverId: machines.serverId });
  for (const machine of cleared) {
    await recordOwnerChange(tx, {
      serverId: machine.serverId,
      machine,
      previousOwnerUserId: input.userId,
      ownerUserId: null,
      reason: input.reason,
      actorUserId: input.actorUserId,
      audit: input.audit ?? {},
    });
  }
  return cleared.map((machine) => machine.id);
}

/**
 * Tell the new owner, when someone else made them the owner. Best effort,
 * after commit: never throws.
 */
export async function notifyNewComputerOwner(input: {
  serverId: string;
  machineId: string;
  machineName: string;
  ownerUserId: string;
  actorUserId: string;
}): Promise<void> {
  if (input.ownerUserId === input.actorUserId) return;
  try {
    const now = currentDate();
    await enqueueNotificationRows([ownerNoticeRow({
      serverId: input.serverId,
      receiverId: input.ownerUserId,
      eventKey: `computer_owner:${input.machineId}:${input.ownerUserId}:${now.getTime()}`,
      now,
      title: "You’re now a Computer’s owner",
      body: `Raft now records you as the owner of ${input.machineName}. Its sign-ins and credentials stay those of whoever is signed in on it.`,
    })]);
  } catch (err) {
    console.error(`[computer-owner] notice to ${input.ownerUserId} failed:`, serializeErrorForLog(err));
  }
}

/**
 * Tell the people whose Computer it was that its owner changed (#proj-apps:#173):
 * the previous owner and the connector, once each, while they are members of
 * the server and not Guests. Not the actor, and not the new owner, whom
 * notifyNewComputerOwner tells. It names the Computer, who changed it and the
 * new owner, nothing else. Best effort, after commit: never throws, the audit
 * row is the record.
 */
export async function notifyComputerOwnerChanged(input: {
  serverId: string;
  machineId: string;
  machineName: string;
  previousOwnerUserId: string | null;
  connectorUserId: string | null;
  ownerUserId: string | null;
  actorUserId: string;
}): Promise<void> {
  const candidates = [...new Set([input.previousOwnerUserId, input.connectorUserId])]
    .filter((id): id is string => id !== null && id !== input.actorUserId && id !== input.ownerUserId);
  if (candidates.length === 0) return;
  try {
    const receivers = await getDb()
      .select({ id: serverMembers.userId })
      .from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(
        eq(serverMembers.serverId, input.serverId),
        inArray(serverMembers.userId, candidates),
        ne(serverMembers.role, "guest"),
        isNull(users.retiredAt),
      ));
    if (receivers.length === 0) return;
    const people = await getDb()
      .select({ id: users.id, name: users.name, displayName: users.displayName })
      .from(users)
      .where(inArray(users.id, [input.actorUserId, ...(input.ownerUserId ? [input.ownerUserId] : [])]));
    const nameOf = (id: string) => {
      const person = people.find((row) => row.id === id);
      return person?.displayName || person?.name || "Someone";
    };
    const actor = nameOf(input.actorUserId);
    const body = input.ownerUserId === null
      ? `${actor} made ${input.machineName} Public. It has no owner now.`
      : input.ownerUserId === input.actorUserId
        ? `${actor} made themselves the owner of ${input.machineName}.`
        : `${actor} made ${nameOf(input.ownerUserId)} the owner of ${input.machineName}.`;
    const now = currentDate();
    await enqueueNotificationRows(receivers.map(({ id }) => ownerNoticeRow({
      serverId: input.serverId,
      receiverId: id,
      eventKey: `computer_owner_changed:${input.machineId}:${id}:${now.getTime()}`,
      now,
      title: "A Computer’s owner changed",
      body,
    })));
  } catch (err) {
    console.error(`[computer-owner] change notice for ${input.machineId} failed:`, serializeErrorForLog(err));
  }
}

/**
 * One `system_notice` outbox row: every device, their server level, quiet
 * hours and preview setting apply. Plain English title and body with no copy
 * key (as the two-step recovery notice): a new key would reach mobile apps
 * whose string tables do not have it. Tapping opens Activity.
 */
function ownerNoticeRow(input: {
  serverId: string;
  receiverId: string;
  eventKey: string;
  now: Date;
  title: string;
  body: string;
}): NotificationEnqueueRow {
  const payload: NotificationNoticePayload = {
    title: input.title,
    body: input.body,
    kind: "mention",
    event: "system_notice",
    route: { type: "channel", serverId: input.serverId, channelId: "", messageId: null },
    opensActivity: true,
  };
  return {
    receiverId: input.receiverId,
    serverId: input.serverId,
    kind: null,
    sourceChannelId: null,
    messageId: null,
    messageSeq: null,
    activityAt: input.now,
    personalMention: true,
    eventKey: input.eventKey,
    category: "system_notice",
    payload: payload as unknown as Record<string, unknown>,
  };
}
