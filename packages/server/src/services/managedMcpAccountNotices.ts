/**
 * Notices about members' own MCP accounts (RFC 087 §6, §7.3; Tenny's guard on O6 option B).
 *
 * - A member gives their personal Connection to an Agent that is not their own (not created by
 *   them): the Agent's owner (its human creator) and the Server's owners and admins are told, naming
 *   the member, the App and the Agent. A leftover personal assistant (#proj-assistant:#41) is
 *   nobody's own and is named in no notice.
 *   It takes effect at once; nobody confirms it (R7).
 * - An Agent on another member's own account is never given someone else's (#wg-apps-ux:#61): a
 *   grant only replaces one of the giver's own, or a departed member's, so nobody is told of a move.
 * - An admin or the Agent's creator takes a member's own account off an Agent: the owner is told
 *   (notifyPersonalGrantTakenBack); its creator too, unless they did it (notifyAgentAccessRevoked).
 * - An admin deletes someone else's personal Connection (revoke, D5): its owner is told.
 *
 * Same delivery as managedMcpSignInNotice.ts / managedMcpSignedInBy.ts: `system_notice` outbox rows,
 * plain English with no copy key, after the write committed, best effort (never throws). The person
 * who acted is never told about their own act, and guests / departed / retired accounts never get
 * server notices. A grant notice's event key is stable per Connection and Agent, so giving, taking
 * back and giving again the same Agent does not re-notify admins.
 */
import { randomUUID } from "node:crypto";
import { formatNotificationCopy, type NotificationCopyKey } from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, managedMcpAssignments, managedMcpServers, serverMembers, servers, users } from "../db/schema";
import { serverRolesWithCapability } from "../lib/actorPermissions";
import { addTraceEvent } from "../tracing/semanticTrace";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { mcpAgentOwnerUserId, type McpAgentOwnerFacts } from "./managedMcpConnectionOwnership";
import { oneLine } from "./managedMcpSignInNotice";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

/** One Agent a personal grant was written on. */
export interface PersonalGrantNoticeItem {
  agentId: string;
}

export interface PersonalGrantNotice {
  serverId: string;
  appId: string;
  /** The member who gave their account (the Connection's owner). */
  granterUserId: string;
  /** The personal Connection given. */
  connectionId: string;
  items: PersonalGrantNoticeItem[];
}

type Notice = {
  receiverId: string;
  eventKey: string;
  title: string;
  body: string;
  /** A fixed phrase's copy keys (notificationCopy.ts), when the text was rendered from one. */
  copy?: { titleKey: NotificationCopyKey; titleArgs: string[]; bodyKey: NotificationCopyKey; bodyArgs: string[] };
};

async function enqueueNotices(serverId: string, notices: Notice[]): Promise<number> {
  if (notices.length === 0) return 0;
  const now = new Date();
  const inserted = await enqueueNotificationRows(notices.map((notice) => {
    const payload: NotificationNoticePayload = {
      title: notice.title,
      body: notice.body,
      ...(notice.copy ?? {}),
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
      // (receiver_id, event_key) is unique: a repeat of the same operation inserts nothing.
      eventKey: notice.eventKey,
      category: "system_notice" as const,
      payload: payload as unknown as Record<string, unknown>,
    };
  }));
  return inserted.length;
}

/** The Server's live owners and admins: who manages its shared accounts (`manageExternalAuth`). */
async function serverAdmins(serverId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ userId: serverMembers.userId })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, serverId),
      inArray(serverMembers.role, serverRolesWithCapability("manageExternalAuth")),
      isNull(users.retiredAt),
    ));
  return rows.map((row) => row.userId);
}

async function names(serverId: string, appId: string, userIds: string[]) {
  const [app] = await getDb()
    .select({ name: managedMcpServers.name, serverName: servers.name })
    .from(managedMcpServers)
    .innerJoin(servers, eq(servers.id, managedMcpServers.serverId))
    .where(and(eq(managedMcpServers.id, appId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  const people = userIds.length === 0 ? [] : await getDb()
    .select({ id: users.id, name: users.name, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, userIds));
  const personName = new Map(people.map((person) => [person.id, oneLine(person.displayName || person.name, 60)]));
  return {
    appName: app ? oneLine(app.name, 80) : null,
    serverName: app ? oneLine(app.serverName, 80) : null,
    person: (userId: string) => personName.get(userId) ?? "Someone",
  };
}

/** Whether the Agent is the member's own: its human creator. */
export function isMembersOwnAgent(
  agent: McpAgentOwnerFacts,
  userId: string,
): boolean {
  return mcpAgentOwnerUserId(agent) === userId;
}

/** Active (non-guest, non-retired) members of `serverId` from `userIds`. */
async function activeServerMembers(serverId: string, userIds: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Set();
  const rows = await getDb()
    .select({ userId: serverMembers.userId })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, serverId),
      inArray(serverMembers.userId, unique),
      ne(serverMembers.role, "guest"),
      isNull(users.retiredAt),
    ));
  return new Set(rows.map((row) => row.userId));
}

/** The notices for one personal-grant write. After commit; never throws. */
export async function notifyPersonalGrants(input: PersonalGrantNotice): Promise<void> {
  const trace = (outcome: "none" | "sent" | "failed", recipients: number) =>
    addTraceEvent("server.managed_mcp.personal_grant_notice", { outcome, recipient_count: recipients, agent_count: input.items.length });
  try {
    if (input.items.length === 0) {
      trace("none", 0);
      return;
    }
    const agentRows = await getDb()
      .select({
        id: agents.id,
        name: agents.name,
        displayName: agents.displayName,
        creatorType: agents.creatorType,
        creatorId: agents.creatorId,
      })
      .from(agents)
      // A leftover personal assistant is named in no notice (#proj-assistant:#41).
      .where(and(eq(agents.serverId, input.serverId), inArray(agents.id, input.items.map((item) => item.agentId)), isNull(agents.assistantOwnerUserId)));
    const agentById = new Map(agentRows.map((agent) => [agent.id, agent]));
    const admins = await serverAdmins(input.serverId);
    const candidateMembers: string[] = [];
    for (const item of input.items) {
      const agent = agentById.get(item.agentId);
      const agentOwner = agent ? mcpAgentOwnerUserId(agent) : null;
      if (agentOwner) candidateMembers.push(agentOwner);
    }
    const [activeMembers, named] = await Promise.all([
      activeServerMembers(input.serverId, candidateMembers),
      names(input.serverId, input.appId, [input.granterUserId]),
    ]);
    if (!named.appName) {
      trace("none", 0);
      return;
    }
    const member = named.person(input.granterUserId);
    const notices: Notice[] = [];
    for (const item of input.items) {
      const agent = agentById.get(item.agentId);
      if (!agent) continue;
      const agentName = oneLine(agent.displayName || agent.name, 60);
      const key = `mcp_personal_grant:${input.connectionId}:${item.agentId}`;
      const othersAgent = !isMembersOwnAgent(agent, input.granterUserId);
      const told = new Set<string>([input.granterUserId]);
      if (othersAgent) {
        const agentOwner = mcpAgentOwnerUserId(agent);
        const receivers = [...(agentOwner && activeMembers.has(agentOwner) ? [agentOwner] : []), ...admins];
        for (const receiverId of receivers) {
          if (told.has(receiverId)) continue;
          told.add(receiverId);
          notices.push({
            receiverId,
            eventKey: key,
            title: `${member} gave ${agentName} their own ${named.appName} account`,
            body: `On ${named.serverName}, ${agentName} now uses ${member}'s own ${named.appName} account: it acts as ${member} in ${named.appName} for everyone who talks to it. Settings › Apps › ${named.appName}.`,
          });
        }
      }
    }
    trace(notices.length > 0 ? "sent" : "none", await enqueueNotices(input.serverId, notices));
  } catch (error) {
    trace("failed", 0);
    console.error("[managed-mcp] personal grant notice failed:", serializeErrorForLog(error));
  }
}

/**
 * An admin deleted (`removed`) or signed out (`signed_out`) a member's personal Connection: the owner
 * is told. After commit; never throws.
 */
export async function notifyPersonalConnectionRevoked(input: {
  serverId: string;
  appId: string;
  connectionId: string;
  ownerUserId: string;
  revokerUserId: string;
  agentCount: number;
  action?: "removed" | "signed_out";
}): Promise<void> {
  try {
    if (input.ownerUserId === input.revokerUserId) return;
    const active = await activeServerMembers(input.serverId, [input.ownerUserId]);
    if (!active.has(input.ownerUserId)) {
      addTraceEvent("server.managed_mcp.personal_revoked_notice", { outcome: "no_recipient" });
      return;
    }
    const named = await names(input.serverId, input.appId, [input.revokerUserId]);
    if (!named.appName) return;
    const admin = named.person(input.revokerUserId);
    // Both a removal and an admin's sign-out take the account back from its Agents (RFC 087 §7.3).
    const signedOut = input.action === "signed_out";
    const one = input.agentCount === 1;
    const agentsLine = input.agentCount > 0
      ? ` The ${one ? "agent" : `${input.agentCount} agents`} you gave it to no longer use${one ? "s" : ""} it and now use${one ? "s" : ""} the shared account, if ${one ? "it has" : "they have"} one.`
        + (signedOut ? ` After you sign in again, you can give it back to ${one ? "that agent" : "them"}.` : "")
      : "";
    const inserted = await enqueueNotices(input.serverId, [signedOut
      ? {
        receiverId: input.ownerUserId,
        // A Connection can be signed out again after its owner signs it back in: one key per sign-out.
        eventKey: `mcp_personal_signed_out:${input.connectionId}:${randomUUID()}`,
        title: `${admin} signed out your ${named.appName} account`,
        body: `${admin} signed out the ${named.appName} account you connected on ${named.serverName}. Sign in again to use it.${agentsLine}`,
      }
      : {
        receiverId: input.ownerUserId,
        eventKey: `mcp_personal_revoked:${input.connectionId}`,
        title: `${admin} removed your ${named.appName} account`,
        body: `${admin} removed the ${named.appName} account you connected on ${named.serverName}.${agentsLine}`,
      }]);
    addTraceEvent("server.managed_mcp.personal_revoked_notice", { outcome: inserted > 0 ? "sent" : "duplicate" });
  } catch (error) {
    addTraceEvent("server.managed_mcp.personal_revoked_notice", { outcome: "failed" });
    console.error("[managed-mcp] personal revoke notice failed:", serializeErrorForLog(error));
  }
}

/**
 * Someone other than an Agent's owner took something from it (#wg-apps-ux:#49 item 3):
 * - `app`: turned the MCP App off for it (`enabled = false` on its assignment: Agent profile › Apps
 *   revoke, the App detail's switch, a bulk save) while it had the App;
 * - `account`: a member's own account it used was taken off it (the owner took it back, removed it,
 *   or an admin removed or signed it out).
 * Its owner (its human creator) gets a fixed-template notice naming the
 * App, the Agent and who did it; nothing the actor typed. Not sent when the owner did it, when the
 * owner is the account's owner (notifyPersonalConnectionRevoked tells them), or to a guest, departed
 * or retired owner. Unlike the account owner's notice, the text is localized (key set 6). One key
 * per revoke: revoking, granting and revoking again tells the owner twice. After commit; never throws.
 */
export async function notifyAgentAccessRevoked(input: {
  serverId: string;
  appId: string;
  revokerUserId: string;
  kind: "app" | "account";
  agentIds: readonly string[];
  /** `account`: the member whose own account it was. */
  accountOwnerUserId?: string | null;
}): Promise<void> {
  const trace = (outcome: "none" | "sent" | "failed", recipients: number) =>
    addTraceEvent("server.managed_mcp.agent_revoked_notice", { kind: input.kind, outcome, recipient_count: recipients, agent_count: input.agentIds.length });
  try {
    const agentIds = [...new Set(input.agentIds)];
    if (agentIds.length === 0) {
      trace("none", 0);
      return;
    }
    const agentRows = await getDb()
      .select({
        id: agents.id,
        name: agents.name,
        displayName: agents.displayName,
        creatorType: agents.creatorType,
        creatorId: agents.creatorId,
      })
      .from(agents)
      // A leftover personal assistant is named in no notice (#proj-assistant:#41).
      .where(and(eq(agents.serverId, input.serverId), inArray(agents.id, agentIds), isNull(agents.deletedAt), isNull(agents.assistantOwnerUserId)));
    // An account taken off an Agent that couldn't use the App anyway (the App off on the Server, or
    // turned off for that Agent) took nothing from it: no notice.
    const blocked = input.kind === "account" ? await agentsWithAppOff(input.serverId, input.appId, agentRows.map((agent) => agent.id)) : new Set<string>();
    const owned = agentRows.flatMap((agent) => {
      if (blocked.has(agent.id)) return [];
      const ownerUserId = mcpAgentOwnerUserId(agent);
      if (!ownerUserId || ownerUserId === input.revokerUserId) return [];
      if (input.kind === "account" && ownerUserId === input.accountOwnerUserId) return [];
      return [{ agent, ownerUserId }];
    });
    if (owned.length === 0) {
      trace("none", 0);
      return;
    }
    const active = await activeServerMembers(input.serverId, owned.map((entry) => entry.ownerUserId));
    const told = owned.filter((entry) => active.has(entry.ownerUserId));
    if (told.length === 0) {
      trace("none", 0);
      return;
    }
    const named = await names(input.serverId, input.appId, [input.revokerUserId, ...(input.accountOwnerUserId ? [input.accountOwnerUserId] : [])]);
    if (!named.appName || !named.serverName) {
      trace("none", 0);
      return;
    }
    const revoker = named.person(input.revokerUserId);
    const accountOwner = named.person(input.accountOwnerUserId ?? "");
    const notices: Notice[] = told.map(({ agent, ownerUserId }) => {
      const agentName = oneLine(agent.displayName || agent.name, 60);
      const copy = input.kind === "app"
        ? {
          titleKey: "push.title.mcp_agent_app_revoked" as const,
          titleArgs: [agentName, named.appName!],
          bodyKey: "push.body.mcp_agent_app_revoked" as const,
          bodyArgs: [revoker, named.appName!, agentName, named.serverName!],
        }
        : {
          titleKey: "push.title.mcp_agent_account_revoked" as const,
          titleArgs: [agentName, accountOwner, named.appName!],
          // The account's owner took it back; anyone else (an admin) removed or signed it out.
          ...(input.revokerUserId === input.accountOwnerUserId
            ? { bodyKey: "push.body.mcp_agent_account_revoked" as const, bodyArgs: [revoker, named.serverName!, agentName] }
            : { bodyKey: "push.body.mcp_agent_account_removed" as const, bodyArgs: [revoker, accountOwner, named.appName!, named.serverName!, agentName] }),
        };
      return {
        receiverId: ownerUserId,
        eventKey: `mcp_agent_revoked:${input.kind}:${input.appId}:${agent.id}:${randomUUID()}`,
        title: formatNotificationCopy(copy.titleKey, copy.titleArgs),
        body: formatNotificationCopy(copy.bodyKey, copy.bodyArgs),
        copy,
      };
    });
    trace("sent", await enqueueNotices(input.serverId, notices));
  } catch (error) {
    trace("failed", 0);
    console.error("[managed-mcp] agent revoke notice failed:", serializeErrorForLog(error));
  }
}

/** Of these Agents, the ones that can't use the App whatever their account: it is off on the Server, or turned off for them. */
async function agentsWithAppOff(serverId: string, appId: string, agentIds: readonly string[]): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const [app] = await getDb()
    .select({ enabled: managedMcpServers.enabled })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, appId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!app || !app.enabled) return new Set(agentIds);
  const off = await getDb()
    .select({ agentId: managedMcpAssignments.agentId })
    .from(managedMcpAssignments)
    .where(and(
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.mcpServerId, appId),
      eq(managedMcpAssignments.enabled, false),
      inArray(managedMcpAssignments.agentId, [...agentIds]),
    ));
  return new Set(off.map((row) => row.agentId));
}

/**
 * A card asking a person for their own account (#wg-apps-ux:#49 item 4) was answered "Not now" or
 * "stop asking": the Agent's owner is told it wasn't shared, in the same words for both, unless the
 * owner is that person (or not a live member). A grant tells them through notifyPersonalGrants.
 * After commit; never throws.
 */
export async function notifyMcpAccountRequestDeclined(input: {
  serverId: string;
  appId: string;
  agentId: string;
  personUserId: string;
}): Promise<void> {
  const trace = (outcome: "none" | "sent" | "failed") => addTraceEvent("server.managed_mcp.account_request_declined_notice", { outcome });
  try {
    const [agent] = await getDb()
      .select({ name: agents.name, displayName: agents.displayName, creatorType: agents.creatorType, creatorId: agents.creatorId })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.serverId, input.serverId), isNull(agents.deletedAt), isNull(agents.assistantOwnerUserId)))
      .limit(1);
    const ownerUserId = agent ? mcpAgentOwnerUserId(agent) : null;
    if (!agent || !ownerUserId || ownerUserId === input.personUserId || !(await activeServerMembers(input.serverId, [ownerUserId])).has(ownerUserId)) {
      trace("none");
      return;
    }
    const named = await names(input.serverId, input.appId, [input.personUserId]);
    if (!named.appName || !named.serverName) {
      trace("none");
      return;
    }
    const agentName = oneLine(agent.displayName || agent.name, 60);
    const person = named.person(input.personUserId);
    const copy = {
      titleKey: "push.title.mcp_account_request_declined" as const,
      titleArgs: [person, named.appName, agentName],
      bodyKey: "push.body.mcp_account_request_declined" as const,
      bodyArgs: [agentName, named.serverName],
    };
    const inserted = await enqueueNotices(input.serverId, [{
      receiverId: ownerUserId,
      eventKey: `mcp_account_request_declined:${input.appId}:${input.agentId}:${randomUUID()}`,
      title: formatNotificationCopy(copy.titleKey, copy.titleArgs),
      body: formatNotificationCopy(copy.bodyKey, copy.bodyArgs),
      copy,
    }]);
    trace(inserted > 0 ? "sent" : "none");
  } catch (error) {
    trace("failed");
    console.error("[managed-mcp] account request declined notice failed:", serializeErrorForLog(error));
  }
}

/**
 * Someone other than the account's owner (an admin, or the Agent's creator) took a member's own
 * account off an Agent (#wg-apps-ux:#61): the owner is told. After commit; never throws.
 */
export async function notifyPersonalGrantTakenBack(input: {
  serverId: string;
  appId: string;
  agentIds: readonly string[];
  accountOwnerUserId: string;
  takerUserId: string;
}): Promise<void> {
  try {
    if (input.agentIds.length === 0 || input.accountOwnerUserId === input.takerUserId) return;
    if (!(await activeServerMembers(input.serverId, [input.accountOwnerUserId])).has(input.accountOwnerUserId)) return;
    const agentRows = await getDb()
      .select({ id: agents.id, name: agents.name, displayName: agents.displayName })
      .from(agents)
      .where(and(eq(agents.serverId, input.serverId), inArray(agents.id, [...input.agentIds])));
    const named = await names(input.serverId, input.appId, [input.takerUserId]);
    if (!named.appName || !named.serverName) return;
    const taker = named.person(input.takerUserId);
    const inserted = await enqueueNotices(input.serverId, agentRows.map((agent) => {
      const agentName = oneLine(agent.displayName || agent.name, 60);
      return {
        receiverId: input.accountOwnerUserId,
        eventKey: `mcp_personal_taken_back:${input.appId}:${agent.id}:${randomUUID()}`,
        title: `${agentName} no longer uses your ${named.appName} account`,
        body: `On ${named.serverName}, ${taker} took your own ${named.appName} account off ${agentName}.`,
      };
    }));
    addTraceEvent("server.managed_mcp.personal_taken_back_notice", { outcome: inserted > 0 ? "sent" : "none" });
  } catch (error) {
    addTraceEvent("server.managed_mcp.personal_taken_back_notice", { outcome: "failed" });
    console.error("[managed-mcp] personal take-back notice failed:", serializeErrorForLog(error));
  }
}
