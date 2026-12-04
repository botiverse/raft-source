/**
 * Which Computer each agent of GET /api/oauth/agents runs on, and the people
 * Raft records for that Computer (#proj-vault-app:#20). Every agent on one
 * Computer runs as the same OS user, so whoever holds one of them can act as
 * the others; an App that shares something with an agent (Vault) says so.
 *
 * Per agent: `computer` is null when the agent is on no Computer of this
 * Server (not placed yet, its Computer deleted, or it runs elsewhere: hosted,
 * external). Otherwise:
 * - `id`: the machine (`daemons.id`), the id agents bind to, so "these two
 *   agents share a Computer" is an equality. Name, hostname and description
 *   stay out.
 * - `owner`: who Raft records as its owner (Computer owner v1,
 *   computerOwnerService.ts); null for a Public Computer, the default.
 * - `attached_by`: the person whose sign-in attached its live Computer
 *   (computerControllerUserId's rule); null for a raw daemon, a revoked
 *   Computer or a record naming no one.
 * A person is null as well once they left the Server or their account is
 * retired, as the web reads them (getComputerOwners).
 *
 * People follow the Server's hidden member directory for the token's
 * principal, with the helpers every directory read uses
 * (shouldHideHumanDirectoryFromRequester for a person,
 * shouldHideHumanDirectoryFromAgentRequester for an agent,
 * shouldExposeHumanInHiddenDirectory for who stays shown): hidden, a person is
 * only the App's installation-scoped `member_ref` (RFC 051 §5: an HMAC under a
 * server-held, versioned key over App, installation and user, the reference the
 * App already gets on membership events), enough to tell whether two are the
 * same person, never a name or the raw id. A token whose principal's role may
 * not view Computers (`viewMachines`, as the server info and Computers routes
 * read it: a guest today) gets no `computer` field at all.
 *
 * The route adds the field only to a token that also has the
 * `agent_computer:read` scope; `agent:read` alone reads the directory as it
 * was before.
 */
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { actorRoleHasServerCapability } from "../lib/actorPermissions";
import { agents, machines, oauthClientInstalls, serverMembers, servers, users } from "../db/schema";
import { AppOutboundProjectionError, deriveAppMemberRef } from "./appOutboundProjectionService";
import { getComputerLinkedMachineAttachers } from "./computerCredentialService";
import { controllerUserIdFromAttachers } from "./computerControlAuthorization";
import { shouldExposeHumanInHiddenDirectory, shouldHideHumanDirectoryFromAgentRequester, shouldHideHumanDirectoryFromRequester } from "./serverService";

/** The scope that adds `computer` to GET /api/oauth/agents, on top of `agent:read`. */
export const AGENT_COMPUTER_READ_SCOPE = "agent_computer:read";

/** A person shown by name: `id` is their Raft user id, the `sub` an App gets when they sign in. */
export interface OAuthDirectoryShownPerson {
  id: string;
  name: string;
  display_name: string;
}

/** A person the hidden member directory keeps from the requester. */
export interface OAuthDirectoryHiddenPerson {
  member_ref: string;
  key_version: number;
}

export type OAuthDirectoryPerson = OAuthDirectoryShownPerson | OAuthDirectoryHiddenPerson;

export interface OAuthDirectoryComputer {
  id: string;
  owner: OAuthDirectoryPerson | null;
  attached_by: OAuthDirectoryPerson | null;
}

/** Whose token reads the directory, with their live role on the Server (checkAppServerAccess). */
export type OAuthDirectoryViewer =
  | { principalType: "human"; userId: string; role: "owner" | "admin" | "member" | "guest" }
  | { principalType: "agent"; agentId: string; role: "owner" | "admin" | "member" | "guest" };

/** The missing-key warning is logged once a process, not on every read. */
let warnedNoMemberRefKey = false;

/**
 * The Computer of each agent of `serverId` placed on one, by agent id (an
 * agent not in the map is on none); null, so the field is left out, when the
 * principal's role lacks `viewMachines`, or when a hidden person needs a member_ref and this
 * deployment has no member_ref key (RAFT_APP_MEMBER_REF_KEY): the directory
 * keeps its other fields rather than failing. Only `serverId`'s agents,
 * machines, Computers and members are read, so nothing of another Server can
 * appear.
 */
export async function listOAuthAgentDirectoryComputers(input: {
  serverId: string;
  clientRecordId: string;
  viewer: OAuthDirectoryViewer;
}): Promise<Map<string, OAuthDirectoryComputer> | null> {
  const { serverId, viewer } = input;
  if (!actorRoleHasServerCapability(viewer.role, "viewMachines")) return null;
  const db = getDb();

  const [placed, attachers] = await Promise.all([
    db.select({ agentId: agents.id, machineId: machines.id, ownerUserId: machines.ownerUserId })
      .from(agents)
      .innerJoin(machines, and(eq(machines.id, agents.machineId), eq(machines.serverId, serverId)))
      .where(and(eq(agents.serverId, serverId), isNotNull(agents.machineId), isNull(agents.deletedAt))),
    // The routes' rule for who controls a machine (computerControllerUserId), as the web's Computers list reads it.
    getComputerLinkedMachineAttachers(serverId),
  ]);
  const result = new Map<string, OAuthDirectoryComputer>();
  if (placed.length === 0) return result;
  const attachedBy = (machineId: string) => controllerUserIdFromAttachers(attachers, { id: machineId });

  const personIds = [...new Set(placed.flatMap((row) => [row.ownerUserId, attachedBy(row.machineId)]).filter((id): id is string => id !== null))];
  const [people, hidden] = await Promise.all([
    personIds.length === 0 ? [] : db.select({
      id: users.id,
      name: users.name,
      displayName: users.displayName,
      role: serverMembers.role,
      serverSlug: servers.slug,
    }).from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .innerJoin(servers, eq(servers.id, serverMembers.serverId))
      .where(and(eq(serverMembers.serverId, serverId), inArray(serverMembers.userId, personIds), isNull(users.retiredAt))),
    viewer.principalType === "human"
      ? shouldHideHumanDirectoryFromRequester(serverId, viewer.userId)
      : shouldHideHumanDirectoryFromAgentRequester(serverId, viewer.agentId),
  ]);
  const selfUserId = viewer.principalType === "human" ? viewer.userId : null;
  const kept = (person: (typeof people)[number]) => hidden && !shouldExposeHumanInHiddenDirectory(person, selfUserId);
  const installationScope = people.some(kept) ? await memberRefInstallationScope(input.clientRecordId, serverId) : null;
  const shown = new Map<string, OAuthDirectoryPerson>();
  try {
    for (const person of people) {
      shown.set(person.id, kept(person)
        ? deriveAppMemberRef({ clientId: input.clientRecordId, installationId: installationScope!, principalId: person.id })
        : { id: person.id, name: person.name, display_name: person.displayName || person.name });
    }
  } catch (err) {
    if (!(err instanceof AppOutboundProjectionError)) throw err;
    if (!warnedNoMemberRefKey) console.warn("OAuth agent directory: no member_ref key, so `computer` is left out:", err.message);
    warnedNoMemberRefKey = true;
    return null;
  }

  for (const row of placed) {
    const attacher = attachedBy(row.machineId);
    result.set(row.agentId, {
      id: row.machineId,
      owner: (row.ownerUserId && shown.get(row.ownerUserId)) || null,
      attached_by: (attacher && shown.get(attacher)) || null,
    });
  }
  return result;
}

/**
 * The installation `member_ref` is scoped to: the App's installation on the
 * Server, as on its membership events. A server-local App can read the
 * directory before its source installation exists (server-local-installations.md);
 * its references are then scoped to the App and Server instead, and change
 * once that installation is created, as a reinstall changes them.
 */
async function memberRefInstallationScope(clientRecordId: string, serverId: string): Promise<string> {
  const [installation] = await getDb().select({ id: oauthClientInstalls.id })
    .from(oauthClientInstalls)
    .where(and(eq(oauthClientInstalls.clientId, clientRecordId), eq(oauthClientInstalls.serverId, serverId)))
    .limit(1);
  return installation?.id ?? `server:${serverId}`;
}
