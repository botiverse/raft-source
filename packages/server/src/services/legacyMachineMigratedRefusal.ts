// Why `POST /api/computer/adopt-legacy` answers 409 `legacy_machine_key_migrated`
// (computerAdoptionService), and what the caller may be told about it.
//
// The code stays as it was (older Computer CLIs act on it); `reason` says which
// of the two real situations it is, read from the machine's Computers:
//   - `computer_revoked`: the machine was moved over to a Computer and every
//     Computer of it was revoked since (say its attacher left the server). Its
//     agents are still on the machine; an owner or admin re-attaches it through
//     setup (reattachAfterRevoke), `attach` would make a new machine instead.
//   - `attached_by_other`: a live Computer someone else attached runs it (what
//     a migrate token meets: it never takes a Computer over).
// Neither (a stale migrated row with no Computer, a replay of the caller's own
// live one): no `reason`.
//
// `detail` (names, dates, agent count) only for a caller established as a
// member of the machine's server: a session or an approved migrate grant that
// selected the machine (roster / daemon id; both checked membership under the
// adoption's fence). A raw legacy key replay proves possession of an old key,
// not membership: it gets `code` + `reason` and the generic sentence.
//
// Read after the adoption's fenced transaction has decided and committed the
// refusal, outside it: a revoke or attach landing in between can make the
// wording describe a newer state than the one refused. It is wording only and
// decides nothing; the refusal itself was made under the fence.

import { and, count, desc, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, computers, integrationAuditEvents, servers, users } from "../db/schema";
import type { ComputerKeyRevoker, MemberDepartureReason } from "./computerKeyRevocation";
import { oneLineValue } from "../lib/refusal";
import { sanitizeClientName } from "./deviceAuthService";

export type LegacyMachineMigratedReason = "computer_revoked" | "attached_by_other";

type RevokedVia = ComputerKeyRevoker["via"];

/** A revoked Computer of the machine: the one revoked last. */
export interface ComputerRevokedDetail {
  serverName: string;
  computerName: string;
  revokedAt: string;
  /** Who attached the revoked Computer. */
  attachedByName: string | null;
  /** How it was revoked (`computer.key_revoked` audit `via`), when recorded. */
  revokedVia: RevokedVia | null;
  /** Why their membership ended, for a `member_removed` revoke. */
  departureReason: MemberDepartureReason | null;
  agentCount: number;
  /** The caller holds `registerMachines`: approving setup themselves re-attaches it (reattachAfterRevoke). */
  canReattach: boolean;
}

/** The live Computer someone else attached. */
export interface AttachedByOtherDetail {
  serverName: string;
  computerName: string;
  attachedByName: string | null;
  agentCount: number;
  canReattach: false;
}

export type LegacyMachineMigratedRefusal =
  | { reason: null; detail: null }
  | { reason: "computer_revoked"; detail: ComputerRevokedDetail | null }
  | { reason: "attached_by_other"; detail: AttachedByOtherDetail | null };

const REVOKED_VIAS: ReadonlySet<string> = new Set<RevokedVia>([
  "revoke_link", "detach", "approver_session_revoked", "web_session_revoked", "web", "member_removed",
]);
const DEPARTURE_REASONS: ReadonlySet<string> = new Set<MemberDepartureReason>(["removed", "left", "account_deleted"]);

export async function describeLegacyMachineMigratedRefusal(input: {
  machine: { id: string; serverId: string };
  callerUserId: string;
  /** The caller was established as a member of the machine's server (see the header). */
  callerIsMember: boolean;
  callerCanRegisterMachines: boolean;
}): Promise<LegacyMachineMigratedRefusal> {
  const db = getDb();
  const linked = await db
    .select({ id: computers.id, name: computers.name, revokedAt: computers.revokedAt, attachedByUserId: computers.attachedByUserId })
    .from(computers)
    .where(eq(computers.machineId, input.machine.id))
    .orderBy(desc(computers.createdAt));
  const live = linked.filter((computer) => computer.revokedAt === null);
  const liveOfOther = live.find((computer) => computer.attachedByUserId !== input.callerUserId);
  const lastRevoked = live.length === 0 ? [...linked].sort((a, b) => b.revokedAt!.getTime() - a.revokedAt!.getTime())[0] : undefined;
  if (!liveOfOther && !lastRevoked) return { reason: null, detail: null };
  if (!input.callerIsMember) return { reason: liveOfOther ? "attached_by_other" : "computer_revoked", detail: null };

  const [server] = await db.select({ name: servers.name, slug: servers.slug }).from(servers).where(eq(servers.id, input.machine.serverId));
  const [{ value: agentCount }] = await db
    .select({ value: count() })
    .from(agents)
    .where(and(eq(agents.machineId, input.machine.id), isNull(agents.deletedAt)));
  const serverName = sanitizeClientName(server?.name) ?? (server ? `/${server.slug}` : "this server");
  const computer = (liveOfOther ?? lastRevoked)!;
  const attachedByName = await personName(computer.attachedByUserId);
  const computerName = sanitizeClientName(computer.name) ?? "(unnamed)";

  if (liveOfOther) {
    return { reason: "attached_by_other", detail: { serverName, computerName, attachedByName, agentCount, canReattach: false } };
  }
  const [audit] = await db
    .select({ metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.eventType, "computer.key_revoked"), eq(integrationAuditEvents.targetId, computer.id)))
    .orderBy(desc(integrationAuditEvents.createdAt))
    .limit(1);
  const via = audit?.metadata.via;
  const departure = audit?.metadata.departureReason;
  return {
    reason: "computer_revoked",
    detail: {
      serverName,
      computerName,
      revokedAt: computer.revokedAt!.toISOString(),
      attachedByName,
      revokedVia: typeof via === "string" && REVOKED_VIAS.has(via) ? via as RevokedVia : null,
      departureReason: typeof departure === "string" && DEPARTURE_REASONS.has(departure) ? departure as MemberDepartureReason : null,
      agentCount,
      canReattach: input.callerCanRegisterMachines,
    },
  };
}

async function personName(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [person] = await getDb().select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, userId));
  return person ? sanitizeClientName(person.displayName || person.name) : null;
}

const ATTACH_WARNING = "Don't run attach: it creates a new machine, and the agents on this one don't follow.";

/** The 409's `error` sentence: never "use attach" (it would leave the machine's agents behind). */
export function legacyMachineMigratedMessage(stored: LegacyMachineMigratedRefusal): string {
  // The names are cleaned where they are loaded (sanitizeClientName); folded here too, so no caller's name can break the sentence.
  const refusal = stored.detail
    ? { ...stored, detail: { ...stored.detail, serverName: oneLineValue(stored.detail.serverName), computerName: oneLineValue(stored.detail.computerName), attachedByName: stored.detail.attachedByName === null ? null : oneLineValue(stored.detail.attachedByName) } } as LegacyMachineMigratedRefusal
    : stored;
  if (refusal.reason === null) {
    return `This machine has already been moved to a Computer, so its old key is no longer accepted. ${ATTACH_WARNING}`;
  }
  if (refusal.reason === "attached_by_other") {
    const detail = refusal.detail;
    if (!detail) {
      return `This machine is attached as a Computer by someone else. ${ATTACH_WARNING} Ask the person who attached it, or an owner or admin of the server.`;
    }
    const who = detail.attachedByName ?? "someone else";
    return `This machine runs as Computer "${detail.computerName}" on ${detail.serverName}, attached by ${who}. ${ATTACH_WARNING} Ask ${detail.attachedByName ?? "the person who attached it"} or an owner or admin of ${detail.serverName}.`;
  }
  const detail = refusal.detail;
  if (!detail) {
    return `This machine's Computer was disconnected. ${ATTACH_WARNING} An owner or admin of the server can approve setup to reconnect it.`;
  }
  const because = revokeCause(detail);
  const agents = detail.agentCount === 1 ? "1 agent is still on it." : `${detail.agentCount} agents are still on it.`;
  const next = detail.canReattach
    ? "You are an owner or admin: approve setup yourself to reconnect it."
    : `An owner or admin of ${detail.serverName} can approve setup to reconnect it.`;
  return `This machine's Computer "${detail.computerName}" on ${detail.serverName} was disconnected on ${detail.revokedAt.slice(0, 10)}${because}. ${agents} ${ATTACH_WARNING} ${next}`;
}

function revokeCause(detail: ComputerRevokedDetail): string {
  const who = detail.attachedByName ?? "the person who attached it";
  switch (detail.revokedVia) {
    case "member_removed":
      if (detail.departureReason === "removed") return ` because ${who} was removed from the server`;
      if (detail.departureReason === "account_deleted") return ` because ${who} deleted their account`;
      return ` because ${who} left the server`;
    case "member_removed_by_admin":
      return ` because an owner or admin removed ${who} from the server`;
    case "web":
      return " when its key was revoked from the web";
    case "revoke_link":
      return " when its key was revoked from the emailed revoke link";
    case "detach":
      return " when it was detached";
    case "approver_session_revoked":
    case "web_session_revoked":
      return " when the sign-in that attached it was revoked";
    case null:
      return "";
  }
}
