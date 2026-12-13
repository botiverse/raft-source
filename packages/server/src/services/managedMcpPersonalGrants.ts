/**
 * Writing a member's personal grants (RFC 087 §4.3, §6): which Agents use their own Connection of an
 * App. Shared by the agents API (PUT /api/mcp/connections/:connectionId/agents) and a personal
 * sign-in's callback (intent.agentIds), so both apply the same checks at the moment of the write.
 *
 * - The Connection is the owner's personal one and the owner may still hold one (a member who is not
 *   a guest, account not retired). The App's members_can_connect is NOT asked: turning it off stops
 *   new Connections only (Q26), so the owner keeps choosing agents for theirs.
 * - ADDING an Agent needs more, since a grant takes the Agent off any shared account (RFC 087 §5:
 *   an unusable personal account is refused, never replaced):
 *   - the Server flag `mcp_personal_accounts` on. Off, taking Agents back still works, so the kill
 *     switch never strands an Agent on an account its owner can no longer manage;
 *   - the Connection usable now (`ready`, authorized for the App's current endpoint): giving an
 *     expired or signed-out account would only get the Agent refused
 *     (`managed_mcp_connection_not_usable`). Taking Agents back is always allowed.
 * - An Agent may be any Agent on the Server the owner can find (agentFindableBy), never a leftover
 *   personal assistant, their own included (#proj-assistant:#41). Deleted Agents are not on the Server.
 * - Whom it is given to (#wg-apps-ux:#61, cindyz: the account's owner decides; nobody else is
 *   asked; classifyPersonalGrantTarget, decided from the state under the App's lock): the owner's
 *   own Agents, and someone else's Agent on the shared account, a legacy pin or none (its creator
 *   told). Refused, listed in `notGiven` with why and nothing written for it: an Agent on another
 *   member's own account (never moved), and someone else's Agent the App is turned off for (one's
 *   own only while the App lets members connect their own account).
 * - One personal grant per Agent and App (the table's key): giving an Agent on another of the
 *   owner's own accounts MOVES it, in this transaction.
 * - Writes serialize per App on its row (FOR UPDATE, the order setServerDefaultConnection locks in),
 *   so two members giving one Agent at once each see the other's grant as the one they replace.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { McpPersonalGrantNotGiven, ServerRole } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { agents, managedMcpCredentials, managedMcpPersonalGrants, managedMcpServers } from "../db/schema";
import { agentFindableBy } from "./agentMemberListPolicy";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import { recordMcpConnectionAudit } from "./managedMcpConnectionAudit";
import type { PersonalGrantNotice } from "./managedMcpAccountNotices";
import { connectionAudienceMatches } from "./managedMcpConnectionAudience";
import {
  isNonGuestMemberRole,
  liveServerMemberRole,
  mcpPersonalAccountsEnabled,
  PERSONAL_ACCOUNT_REFUSAL_MESSAGES,
} from "./managedMcpPersonalAccounts";
import { ManagedMcpServiceError, mcpAccountInUse, resolveAdmittedConnectionCardsForApp } from "./managedMcpService";
import { classifyPersonalGrantTarget, mayTakeBackPersonalGrant } from "./managedMcpPersonalGrantRules";

/** Refusing to give agents a personal Connection that can't be used now (`managed_mcp_connection_not_usable`). */
export const PERSONAL_UNUSABLE_GRANT_MESSAGE =
  "This account needs signing in again before agents can use it. Sign in again, then choose its agents.";

/** At most this many Agents in one write. */
export const MAX_AGENTS_PER_WRITE = 100;

export type VisibleAgent = {
  id: string;
  creatorType: "user" | "agent" | null;
  creatorId: string | null;
};

/**
 * The Agents of `agentIds` on this Server that `viewerUserId` may find (not deleted; never a leftover
 * personal assistant, the viewer's own included: #proj-assistant:#41). Those missing from the result
 * are, to the viewer, no Agent.
 */
export async function loadAgentsVisibleTo(
  executor: DatabaseExecutor,
  serverId: string,
  viewerUserId: string,
  agentIds: readonly string[],
): Promise<Map<string, VisibleAgent>> {
  if (agentIds.length === 0) return new Map();
  const rows = await executor
    .select({
      id: agents.id,
      creatorType: agents.creatorType,
      creatorId: agents.creatorId,
    })
    .from(agents)
    .where(and(
      eq(agents.serverId, serverId),
      inArray(agents.id, [...agentIds]),
      isNull(agents.deletedAt),
      isNull(agents.assistantOwnerUserId),
      agentFindableBy({ userId: viewerUserId }),
    ));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Every listed Agent visible to the viewer, or `managed_mcp_agent_not_found` (unknown and hidden alike). */
export async function requireAgentsVisibleTo(
  executor: DatabaseExecutor,
  serverId: string,
  viewerUserId: string,
  agentIds: readonly string[],
): Promise<Map<string, VisibleAgent>> {
  const found = await loadAgentsVisibleTo(executor, serverId, viewerUserId, agentIds);
  if (agentIds.some((agentId) => !found.has(agentId))) {
    throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
  }
  return found;
}

export interface PersonalGrantsWrite {
  serverId: string;
  connectionId: string;
  /** The person writing: the Connection's owner. */
  actorUserId: string;
  actorRole?: ServerRole | null;
  agentIds: readonly string[];
  /**
   * `replace`: the Connection is given to exactly these Agents (the agents API).
   * `add`: these are added, the others kept; Agents the owner can no longer give it to are skipped,
   * never failing the write (a sign-in's callback: the sign-in itself stands).
   * `remove`: only these Agents are taken off this Connection, leaving every other grant intact
   * (DELETE /api/mcp/connections/:connectionId/agents/:agentId).
   */
  mode: "replace" | "add" | "remove";
  /**
   * An Agent the owner can't give it to (unknown, deleted, a leftover personal assistant):
   * `refuse` fails the write with `managed_mcp_agent_not_found`, `skip` leaves it out. Defaults:
   * `refuse` for `replace` and `remove`, `skip` for `add` (the sign-in's callback). The Connect
   * card's choice (PUT /api/mcp/connections/:connectionId/agents/:agentId) is an `add` that refuses.
   */
  onUnavailable?: "refuse" | "skip";
  /** `request_card`: "Use my account" on a card asking this person (managedMcpAccountRequests.ts). */
  via: "agents_api" | "sign_in" | "request_card";
}

export interface PersonalGrantsResult {
  appId: string;
  agentIds: string[];
  added: string[];
  removed: string[];
  moved: Array<{ agentId: string; fromConnectionId: string; fromOwnerUserId: string | null }>;
  /** For notifyPersonalGrants after commit; null when nothing was granted. */
  notice: PersonalGrantNotice | null;
  /** Agents asked for and refused (classifyPersonalGrantTarget): nothing written for them. */
  notGiven: McpPersonalGrantNotGiven[];
  /** The account's owner, when someone else took it off an Agent (takeBackPersonalGrant). */
  accountOwnerUserId?: string | null;
}

/** Writes the grants in the caller's transaction (after the caller's own authorization). */
export async function writePersonalGrants(
  tx: DatabaseExecutor,
  input: PersonalGrantsWrite,
  closedCards?: string[],
): Promise<PersonalGrantsResult> {
  const [connection] = await tx
    .select({
      id: managedMcpCredentials.id,
      mcpServerId: managedMcpCredentials.mcpServerId,
      ownerKind: managedMcpCredentials.ownerKind,
      ownerUserId: managedMcpCredentials.ownerUserId,
    })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.id, input.connectionId), eq(managedMcpCredentials.serverId, input.serverId)))
    .limit(1);
  if (!connection) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  if (connection.ownerKind !== "personal" || connection.ownerUserId !== input.actorUserId) {
    throw new ManagedMcpServiceError("Only the person whose own account this is can choose its agents.", "managed_mcp_connection_forbidden");
  }
  if (!isNonGuestMemberRole(await liveServerMemberRole(tx, input.serverId, input.actorUserId))) {
    throw new ManagedMcpServiceError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES.managed_mcp_personal_not_member, "managed_mcp_personal_not_member");
  }

  const [app] = await tx
    .select({ id: managedMcpServers.id, name: managedMcpServers.name, endpointUrl: managedMcpServers.endpointUrl, authMode: managedMcpServers.authMode, membersCanConnect: managedMcpServers.membersCanConnect })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, connection.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  // Read again under the App's lock, and held: a delete that committed since the first read answers
  // as an unknown Connection here (not a failed insert), and one that starts now waits for this write
  // (deleteMcpConnection locks the App row first too).
  const [held] = await tx
    .select({
      id: managedMcpCredentials.id,
      authStatus: managedMcpCredentials.authStatus,
      authorizedEndpointUrl: managedMcpCredentials.authorizedEndpointUrl,
    })
    .from(managedMcpCredentials)
    .where(eq(managedMcpCredentials.id, connection.id))
    .for("share");
  if (!held) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");

  const asked = [...new Set(input.agentIds)];
  const removing = input.mode === "remove";
  const visible = (input.onUnavailable ?? (input.mode === "add" ? "skip" : "refuse")) === "refuse"
    ? await requireAgentsVisibleTo(tx, input.serverId, input.actorUserId, asked)
    : await loadAgentsVisibleTo(tx, input.serverId, input.actorUserId, asked);
  const wanted = asked.filter((agentId) => visible.has(agentId));

  const current = (await tx
    .select({ agentId: managedMcpPersonalGrants.agentId })
    .from(managedMcpPersonalGrants)
    .where(eq(managedMcpPersonalGrants.connectionId, connection.id)))
    .map((row) => row.agentId);
  const currentSet = new Set(current);
  const wantedSet = new Set(wanted);
  const asking = removing ? [] : wanted.filter((agentId) => !currentSet.has(agentId));
  // Each Agent the account would newly go to, decided from the state now, under the App's lock
  // (classifyPersonalGrantTarget). The server role is never read: an admin has no shortcut.
  const added: string[] = [];
  const notGiven: PersonalGrantsResult["notGiven"] = [];
  for (const agentId of asking) {
    const inUse = await mcpAccountInUse(tx, input.serverId, agentId, app.id);
    const target = classifyPersonalGrantTarget({ giverUserId: input.actorUserId, agent: visible.get(agentId)!, inUse, membersCanConnect: app.membersCanConnect });
    if (target.kind === "refused") notGiven.push({ agentId, reason: target.reason });
    else added.push(agentId);
  }
  const removed = removing
    ? current.filter((agentId) => wantedSet.has(agentId))
    : input.mode === "replace"
      ? current.filter((agentId) => !wantedSet.has(agentId))
      : [];
  // Only giving it to more Agents is gated; taking Agents back never is (see the header).
  if (added.length > 0) {
    if (!await mcpPersonalAccountsEnabled(input.serverId, tx)) {
      throw new ManagedMcpServiceError(PERSONAL_ACCOUNT_REFUSAL_MESSAGES.managed_mcp_personal_accounts_off, "managed_mcp_personal_accounts_off");
    }
    // Read under the App's lock with the Connection held, as admission would judge it now.
    if (held.authStatus !== "ready" || !connectionAudienceMatches(held, app)) {
      throw new ManagedMcpServiceError(PERSONAL_UNUSABLE_GRANT_MESSAGE, "managed_mcp_connection_not_usable");
    }
  }

  // The grants the added Agents hold on this App now, on another Connection: what a move replaces.
  const replaced = added.length === 0 ? [] : await tx
    .select({
      agentId: managedMcpPersonalGrants.agentId,
      connectionId: managedMcpPersonalGrants.connectionId,
      ownerUserId: managedMcpCredentials.ownerUserId,
    })
    .from(managedMcpPersonalGrants)
    .innerJoin(managedMcpCredentials, eq(managedMcpCredentials.id, managedMcpPersonalGrants.connectionId))
    .where(and(eq(managedMcpPersonalGrants.mcpServerId, app.id), inArray(managedMcpPersonalGrants.agentId, added)))
    .for("update", { of: managedMcpPersonalGrants });
  const moved = replaced.map((row) => ({ agentId: row.agentId, fromConnectionId: row.connectionId, fromOwnerUserId: row.ownerUserId }));

  if (removed.length > 0) {
    await tx.delete(managedMcpPersonalGrants).where(and(
      eq(managedMcpPersonalGrants.connectionId, connection.id),
      inArray(managedMcpPersonalGrants.agentId, removed),
    ));
  }
  if (added.length > 0) {
    await tx.insert(managedMcpPersonalGrants).values(added.map((agentId) => ({
      serverId: input.serverId,
      agentId,
      mcpServerId: app.id,
      connectionId: connection.id,
      grantedByUserId: input.actorUserId,
    }))).onConflictDoUpdate({
      target: [managedMcpPersonalGrants.agentId, managedMcpPersonalGrants.mcpServerId],
      set: {
        connectionId: sql`excluded.connection_id`,
        grantedByUserId: sql`excluded.granted_by_user_id`,
        createdAt: sql`now()`,
      },
    });
  }
  const changed = [...added, ...removed];
  if (changed.length > 0) {
    await recordMcpConnectionAudit(tx, {
      eventType: "mcp_connection.agents_changed",
      serverId: input.serverId,
      app,
      connection: { id: connection.id, ownerKind: "personal", ownerUserId: connection.ownerUserId },
      actorUserId: input.actorUserId,
      actorRole: input.actorRole ?? null,
      metadata: {
        granted_by: input.actorUserId,
        added,
        removed,
        moved_from: moved.map((move) => ({ agentId: move.agentId, connectionId: move.fromConnectionId, ownerKind: "personal", ownerUserId: move.fromOwnerUserId })),
        via: input.via,
      },
    });
    // The Agents' runtime config names the App's account kind (RFC 087 §8, a later change); every call
    // is re-admitted live either way.
    await bumpAgentConfigRevision(tx, changed);
    // A grant can admit an Agent whose Connect card is open: close it, as every other grant does.
    if (added.length > 0) await resolveAdmittedConnectionCardsForApp(tx, { serverId: input.serverId, mcpServerId: app.id, userId: input.actorUserId }, closedCards);
  }
  const removedSet = new Set(removed);
  const notWritten = new Set(notGiven.map((item) => item.agentId));
  const after = input.mode === "replace"
    ? wanted.filter((agentId) => !notWritten.has(agentId))
    : removing
      ? current.filter((agentId) => !removedSet.has(agentId))
      : [...new Set([...current, ...added])];
  return {
    appId: app.id,
    agentIds: after,
    added,
    removed,
    moved,
    notGiven,
    notice: added.length === 0 ? null : {
      serverId: input.serverId,
      appId: app.id,
      granterUserId: input.actorUserId,
      connectionId: connection.id,
      items: added.map((agentId) => ({ agentId })),
    },
  };
}

/**
 * Taking a member's own account off one Agent by someone other than its owner (#wg-apps-ux:#61,
 * Warden): a Server admin, or the Agent's own creator (mayTakeBackPersonalGrant); the Agent goes back to its shared account, if it has
 * one. An Agent not on this Connection, or an actor who may not, answers not found; the answer
 * never lists the account's other Agents. In the caller's fenced transaction.
 */
export async function takeBackPersonalGrant(
  tx: DatabaseExecutor,
  input: { serverId: string; connectionId: string; agentId: string; actorUserId: string; actorRole: ServerRole | null },
): Promise<PersonalGrantsResult> {
  const [connection] = await tx
    .select({ id: managedMcpCredentials.id, mcpServerId: managedMcpCredentials.mcpServerId, ownerKind: managedMcpCredentials.ownerKind, ownerUserId: managedMcpCredentials.ownerUserId })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.id, input.connectionId), eq(managedMcpCredentials.serverId, input.serverId)))
    .limit(1);
  if (!connection || connection.ownerKind !== "personal") throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  const [app] = await tx
    .select({ id: managedMcpServers.id, name: managedMcpServers.name, endpointUrl: managedMcpServers.endpointUrl, authMode: managedMcpServers.authMode })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, connection.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  const agent = (await requireAgentsVisibleTo(tx, input.serverId, input.actorUserId, [input.agentId])).get(input.agentId)!;
  // Someone else's own account is not theirs to read: one who may not take it off this Agent, or
  // asks about an Agent that isn't on it, learns nothing (404, as for a Connection that doesn't exist).
  const [granted] = await tx
    .select({ agentId: managedMcpPersonalGrants.agentId })
    .from(managedMcpPersonalGrants)
    .where(and(eq(managedMcpPersonalGrants.connectionId, connection.id), eq(managedMcpPersonalGrants.agentId, input.agentId)))
    .for("update");
  if (!granted || !mayTakeBackPersonalGrant({ actorUserId: input.actorUserId, actorRole: input.actorRole, accountOwnerUserId: connection.ownerUserId, agent })) {
    throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  }
  const removed = (await tx.delete(managedMcpPersonalGrants).where(and(
    eq(managedMcpPersonalGrants.connectionId, connection.id),
    eq(managedMcpPersonalGrants.agentId, input.agentId),
  )).returning({ agentId: managedMcpPersonalGrants.agentId })).map((row) => row.agentId);
  if (removed.length > 0) {
    await recordMcpConnectionAudit(tx, {
      eventType: "mcp_connection.agents_changed",
      serverId: input.serverId,
      app,
      connection: { id: connection.id, ownerKind: "personal", ownerUserId: connection.ownerUserId },
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      metadata: { granted_by: connection.ownerUserId, added: [], removed, moved_from: [], via: "take_back" },
    });
    await bumpAgentConfigRevision(tx, removed);
  }
  return {
    appId: app.id,
    // The account's other Agents are its owner's to read: someone else learns only the one they took off.
    agentIds: [],
    added: [],
    removed,
    moved: [],
    notice: null,
    notGiven: [],
    accountOwnerUserId: connection.ownerUserId,
  };
}
