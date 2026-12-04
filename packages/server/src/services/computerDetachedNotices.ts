import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getDb, registerDatabaseCloseHookForTests } from "../db/index";
import type { ServerRole } from "@botiverse/raft-shared";
import { agents, machines, serverMembers, servers, users } from "../db/schema";
import { sanitizeClientName } from "./deviceAuthService";
import { sendComputerStoppedEmail } from "./emailService";
import { postAgentActionRequiredNotice } from "./agentActionRequiredNoticeService";
import type { AgentOrchestrator } from "./agentOrchestrator";
import type { DetachedComputer, MemberDepartureReason } from "./computerKeyRevocation";
import { computerRoleAllows } from "./computerControlAuthorization";

const ALL_SERVER_ROLES: readonly ServerRole[] = ["guest", "member", "admin", "owner"];

/**
 * After a Computer is detached (its key revoked, computerKeyRevocation.ts),
 * tells the owner of each live agent bound to its machine that the agent is
 * offline and needs another computer. In a shared server other members can
 * host agents on someone's computer; without this those agents went offline
 * silently (Tenny, #triage, 2026-11-02). Whoever detached it is not told about
 * their own agents. Best effort, after commit: a failed notice never fails the
 * detach.
 */
export async function noticeOwnersOfDetachedComputer(
  io: SocketServer | null | undefined,
  agentOrchestrator: AgentOrchestrator | null | undefined,
  detached: DetachedComputer | null | undefined,
  options: { actorUserId?: string; agentIds?: readonly string[]; removed?: boolean } = {},
): Promise<number> {
  if (!detached || !io || !agentOrchestrator) return 0;
  try {
    // Explicit ids: agents already unbound from a deleted computer (accountDeletion/cleanup.ts).
    const bound = await getDb().select({ id: agents.id, creatorType: agents.creatorType, creatorId: agents.creatorId })
      .from(agents)
      .where(and(
        options.agentIds ? inArray(agents.id, [...options.agentIds]) : eq(agents.machineId, detached.machineId),
        eq(agents.serverId, detached.serverId),
        isNull(agents.deletedAt),
      ));
    let sent = 0;
    for (const agent of bound) {
      if (agent.creatorType !== "user" || agent.creatorId === options.actorUserId) continue;
      const posted = await postAgentActionRequiredNotice(io, agentOrchestrator, {
        agentId: agent.id,
        notice: { kind: "computer_detached", computerName: detached.computerName, removed: options.removed },
      }).catch((err) => {
        console.warn("[computerDetachedNotices] notice failed", { agentId: agent.id, err });
        return false;
      });
      if (posted) sent += 1;
    }
    return sent;
  } catch (err) {
    console.warn("[computerDetachedNotices] lookup failed", { machineId: detached.machineId, err });
    return 0;
  }
}

/**
 * After a member removal's commit (serverService.ts removeMember: someone left,
 * was removed, or deleted their account): the Computers revoked with the
 * membership. Each one's agents are told about with the `member_left` reason,
 * and the server's Computers list refreshes. Best effort.
 *
 * Whom (Tenny, Warden, 2026-11-09): an agent's creator while they are still in
 * the server and are not the person who left; otherwise every owner of the
 * server, one notice per owner per Computer listing its agents. Read after the
 * removal committed, so an owner made just before the leave is found and the
 * person who left is never told. `departedUserId` is the person whose
 * membership ended, not whoever removed them.
 *
 * `managers` (Tenny, Warden, 2026-11-23): an account deletion
 * (`account_deleted`, with the person's `departedName`), or an owner or admin
 * removing someone and disconnecting the Computers they named
 * (`removedByUserId`): every owner and admin (but the remover) is told about
 * each Computer, naming it, the person (and who removed them) and its agents,
 * in a notice and by email (sendComputerStoppedEmail); an agent's creator who
 * stays and is neither is still told about their own agent.
 */
export async function announceComputersRevokedWithMembership(
  io: SocketServer | null | undefined,
  agentOrchestrator: AgentOrchestrator | null | undefined,
  detached: readonly DetachedComputer[],
  departedUserId: string,
  /** The revoke's own (computerKeyRevocation.ts `member_removed`): an account deletion reads its own text. */
  departureReason: MemberDepartureReason,
  /** Tell every owner and admin too: the person's display name (else read), and for a removal who removed them. */
  managers?: { departedName?: string; removedByUserId?: string },
): Promise<void> {
  if (detached.length === 0) return;
  // The Computers list refreshes first: it does not wait on the notices and emails.
  for (const computer of detached) {
    io?.to(`server:${computer.serverId}`).emit("machine:updated", { serverId: computer.serverId, machineId: computer.machineId });
  }
  try {
    await noticeMemberLeftComputers(io && agentOrchestrator ? { io, agentOrchestrator } : null, detached, departedUserId, departureReason, managers);
  } catch (err) {
    console.warn("[computerDetachedNotices] lookup failed", { machineIds: detached.map((computer) => computer.machineId), err });
  }
}

/** The announcements started without waiting (announceComputersRevokedWithMembershipAfterResponse). */
const pendingAnnouncements = new Set<Promise<void>>();

/**
 * announceComputersRevokedWithMembership, not awaited: the leave and remove
 * routes answer first, so the remover does not wait on one notice and one
 * email per Computer and per owner or admin (Tenny, 2026-11-23). Account
 * deletion's effects use it too. Never throws (failures are logged).
 */
export function announceComputersRevokedWithMembershipAfterResponse(...args: Parameters<typeof announceComputersRevokedWithMembership>): void {
  if (args[2].length === 0) return;
  const run: Promise<void> = announceComputersRevokedWithMembership(...args)
    .catch((err) => { console.warn("[computerDetachedNotices] announcement failed", { err }); })
    .finally(() => { pendingAnnouncements.delete(run); });
  pendingAnnouncements.add(run);
}

async function settlePendingAnnouncements(): Promise<void> {
  while (pendingAnnouncements.size) await Promise.allSettled([...pendingAnnouncements]);
}

/** Tests: wait for every announcement a route started after its response. */
export async function __settleComputerRevokedAnnouncementsForTests(): Promise<void> {
  if (process.env.NODE_ENV !== "test") throw new Error("Announcement hooks are test-only");
  await settlePendingAnnouncements();
}

// A test's database is not closed under an announcement still writing to it.
registerDatabaseCloseHookForTests(settlePendingAnnouncements);

/**
 * The agents on every revoked Computer, then, in one read, the people who may
 * be told: each server's owners (and admins, for an account deletion) and
 * those agents' creators still in it. Per Computer: its agents' creators who
 * stay, else the owners; for an account deletion, every owner and admin, and
 * the creators who are neither.
 */
async function noticeMemberLeftComputers(
  socket: { io: SocketServer; agentOrchestrator: AgentOrchestrator } | null,
  detached: readonly DetachedComputer[],
  departedUserId: string,
  departureReason: MemberDepartureReason,
  managers: { departedName?: string; removedByUserId?: string } | undefined,
): Promise<void> {
  const db = getDb();
  const serverIds = [...new Set(detached.map((computer) => computer.serverId))];
  const bound = await db.select({ id: agents.id, name: agents.name, serverId: agents.serverId, machineId: agents.machineId, creatorType: agents.creatorType, creatorId: agents.creatorId })
    .from(agents)
    .where(and(
      inArray(agents.machineId, detached.map((computer) => computer.machineId)),
      inArray(agents.serverId, serverIds),
      isNull(agents.deletedAt),
    ))
    .orderBy(asc(agents.name), asc(agents.id));
  // Without `managers` only the agents are told about: nothing to say for a Computer with none.
  if (bound.length === 0 && !managers) return;
  // An account deletion, or a removal that named its Computers, tells every owner and admin, by name, and the
  // machine's owner when that is someone else (a Computer attached on their machine); else only the owners.
  const named = managers ? await namesOf(departedUserId, managers) : null;
  // "Owners and admins" = the roles that may disconnect any Computer here, asked of the one authority.
  const managerRoles: ServerRole[] = named ? ALL_SERVER_ROLES.filter((role) => computerRoleAllows(role, "remove")) : ["owner"];
  const machineOwners = named
    ? new Map((await db.select({ id: machines.id, userId: machines.userId }).from(machines)
      .where(inArray(machines.id, detached.map((computer) => computer.machineId)))).map((row) => [row.id, row.userId]))
    : new Map<string, string>();
  const creatorIds = [...new Set([
    ...bound.flatMap((agent) => (agent.creatorType === "user" && agent.creatorId ? [agent.creatorId] : [])),
    ...machineOwners.values(),
  ])];
  const members = await db.select({ serverId: serverMembers.serverId, userId: serverMembers.userId, role: serverMembers.role })
    .from(serverMembers)
    .where(and(
      inArray(serverMembers.serverId, serverIds),
      creatorIds.length > 0 ? or(inArray(serverMembers.role, managerRoles), inArray(serverMembers.userId, creatorIds)) : inArray(serverMembers.role, managerRoles),
    ));
  // Never the person who left; with `named`, not the remover either (they did it).
  const others = members.filter((member) => member.userId !== departedUserId && member.userId !== named?.removedBy?.userId);

  for (const computer of detached) {
    const onIt = bound.filter((agent) => agent.machineId === computer.machineId && agent.serverId === computer.serverId);
    if (onIt.length === 0 && !named) continue;
    const here = others.filter((member) => member.serverId === computer.serverId);
    // With `named`: the owners and admins, and the machine's owner if they stay here (once, if they are one).
    const machineOwner = machineOwners.get(computer.machineId);
    const managersHere = here.filter((member, index) => (managerRoles.includes(member.role) || (named !== null && member.userId === machineOwner))
      && here.findIndex((other) => other.userId === member.userId) === index);
    const managerIds = new Set(managersHere.map((member) => member.userId));
    const stillMember = new Set(here.map((member) => member.userId));
    // Told about their own agent: a creator who stays (and, for an account deletion, gets no listing as an owner or admin).
    const toCreator = onIt.filter((agent) => agent.creatorType === "user" && agent.creatorId && stillMember.has(agent.creatorId) && !(named && managerIds.has(agent.creatorId)));
    // Listed to the owners (and admins): every agent for an account deletion, else those with no creator to tell.
    const listed = named ? onIt : onIt.filter((agent) => !toCreator.includes(agent));
    if (socket) {
      const post = (agentId: string, ownerUserId: string, agentNames?: string[]) => postAgentActionRequiredNotice(socket.io, socket.agentOrchestrator, {
        agentId,
        ownerUserId,
        notice: {
          kind: "computer_detached", computerName: computer.computerName, reason: "member_left", departureReason,
          ...(agentNames ? { agentNames } : {}),
          // Names the people only to an owner or admin (the listing); a creator reads the usual copy.
          ...(named && agentNames ? { departedName: named.departedName, ...(named.removedBy ? { removedByName: named.removedBy.name } : {}) } : {}),
        },
      }).catch((err) => {
        console.warn("[computerDetachedNotices] notice failed", { agentId, err });
        return false;
      });
      for (const agent of toCreator) await post(agent.id, agent.creatorId!);
      if (listed.length > 0) {
        const agentNames = listed.map((agent) => agent.name);
        for (const manager of managersHere) {
          // One notice, in the DM with the first of the agents that has one with
          // this person (a personal assistant's only DM is with its own person).
          for (const agent of listed) {
            if (await post(agent.id, manager.userId, agentNames)) break;
          }
        }
      }
    }
    // The email also for a Computer with no agents on it, where no agent's DM can carry the notice.
    if (named) {
      await emailManagersOfStoppedComputer(computer, managersHere.map((member) => member.userId), {
        departedName: named.departedName, ...(named.removedBy ? { removedByName: named.removedBy.name } : {}), agentCount: onIt.length,
      });
    }
  }
}

/** The people the owners' and admins' notice names: who left (`departedName`, else their profile name) and who removed them. */
async function namesOf(departedUserId: string, managers: { departedName?: string; removedByUserId?: string }): Promise<{ departedName: string; removedBy: { userId: string; name: string } | null }> {
  const ids = [...new Set([departedUserId, managers.removedByUserId].filter((id): id is string => !!id))];
  const rows = await getDb().select({ id: users.id, name: users.name, displayName: users.displayName }).from(users).where(inArray(users.id, ids));
  const nameOf = (id: string) => {
    const row = rows.find((candidate) => candidate.id === id);
    return sanitizeClientName(row ? row.displayName || row.name : null) ?? "Someone";
  };
  return {
    departedName: (managers.departedName ? sanitizeClientName(managers.departedName) : null) ?? nameOf(departedUserId),
    removedBy: managers.removedByUserId ? { userId: managers.removedByUserId, name: nameOf(managers.removedByUserId) } : null,
  };
}

/** The email to each owner and admin (sendComputerStoppedEmail): live accounts with an address. */
async function emailManagersOfStoppedComputer(computer: DetachedComputer, userIds: readonly string[], input: { departedName: string; removedByName?: string; agentCount: number }): Promise<void> {
  if (userIds.length === 0) return;
  const db = getDb();
  const [server] = await db.select({ name: servers.name, slug: servers.slug }).from(servers).where(eq(servers.id, computer.serverId));
  if (!server) return;
  const recipients = await db.select({ id: users.id, email: users.email, name: users.name, displayName: users.displayName })
    .from(users)
    .where(and(inArray(users.id, [...userIds]), isNull(users.retiredAt)));
  for (const person of recipients) {
    if (!person.email) continue;
    await sendComputerStoppedEmail(person.email, person.displayName || person.name, {
      departedName: input.departedName,
      ...(input.removedByName ? { removedByName: input.removedByName } : {}),
      computerName: computer.computerName,
      agentCount: input.agentCount,
      server,
    // One per revoke operation, Computer and recipient (a retried notice is not mailed twice).
    }, `computer-stopped:${computer.operationId ?? "legacy"}:${computer.computerId ?? computer.machineId}:${person.id}`).catch((err) => {
      console.warn("[computerDetachedNotices] email failed", { machineId: computer.machineId, userId: person.id, err });
    });
  }
}
