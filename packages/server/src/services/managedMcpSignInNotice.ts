// Tell a person when an MCP App's OAuth Connection needs signing in again (#proj-apps:#70).
//
// An expired Connection refuses every Agent call with `login_required`, and a Connect card is
// posted only when the call carries the conversation it came from. Background calls raise none, so
// a Connection could sit expired for days with nobody told (production, 11-11 to 11-13). This
// sends one notice per expiry to the people who can sign it in again.
//
// One notice per expiry: the outbox `event_key` names the Connection and its `credential_version`
// (signing in again bumps it), and `(receiver_id, event_key)` is unique. A refused call reaches
// this on every retry, so before any lookup it checks a per-process memo of the expiries already
// handled: an Agent retrying in a loop costs no query after the first (Tenny ac632235).
//
// The notice about a shared Connection (to the people who manage the Server's Apps) carries copy
// keys (key set 8, `push.title.mcp_sign_in_again` / `push.body.mcp_shared_sign_in_again`), so web
// and apps that ship the set show it translated; older apps get the English text. The notice to a
// personal account's owner is still plain English with no copy key.

import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { formatNotificationCopy, type ServerRole } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import {
  agents,
  managedMcpAssignments,
  managedMcpPersonalGrants,
  managedMcpServers,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { serverRolesWithCapability } from "../lib/actorPermissions";
import { addTraceEvent } from "../tracing/semanticTrace";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { agentFindableBy } from "./agentMemberListPolicy";
import { mcpAutoGrantCoversAgent } from "./managedMcpAgentGrant";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

export type McpSignInNoticeTrigger = "oauth_write" | "admission";

/** What this needs of the Connection; every caller already has the row. */
export interface McpSignInNoticeConnection {
  id: string;
  authStatus: string;
  credentialVersion: number;
  isServerDefault: boolean;
  createdByUserId: string | null;
  /** Set once the Connection has been signed in; null for one that never was. */
  authorizedEndpointUrl: string | null;
  /** RFC 087: `shared` (default when omitted) or `personal` (routed to `ownerUserId` only). */
  ownerKind?: "shared" | "personal";
  /** Owner of a personal Connection; null for a shared one. */
  ownerUserId?: string | null;
}

/**
 * Whether the Connection is one a person has to sign in again: expired, or sent back to
 * `needs_auth` after it had been signed in (the App's address changed). A Connection that was never
 * signed in, or one whose sign-in is under way, is not.
 */
export function connectionNeedsSignInAgain(connection: Pick<McpSignInNoticeConnection, "authStatus" | "authorizedEndpointUrl">): boolean {
  return connection.authStatus === "expired"
    || (connection.authStatus === "needs_auth" && connection.authorizedEndpointUrl !== null);
}

export function mcpSignInNoticeEventKey(connectionId: string, credentialVersion: number): string {
  return `mcp_connection_signin:${connectionId}:${credentialVersion}`;
}

const MEMO_LIMIT = 5_000;
/** Expiries already handled, and whether someone was told of each (a notice is in the outbox). */
const handled = new Map<string, boolean>();

function remember(key: string, told: boolean): void {
  if (!handled.has(key) && handled.size >= MEMO_LIMIT) {
    // Oldest first (a Map keeps insertion order). Forgetting one costs one more insert-or-ignore.
    const oldest = handled.keys().next().value;
    if (oldest !== undefined) handled.delete(oldest);
  }
  handled.set(key, told);
}

export function __resetMcpSignInNoticeMemoForTests(): void {
  handled.clear();
}

/** Signing a Connection in again takes both (`POST /apps/:appId/connections/oauth/start`). */
export function rolesThatCanSignIn(): ServerRole[] {
  const external = new Set(serverRolesWithCapability("manageExternalAuth"));
  return serverRolesWithCapability("manageIntegrations").filter((role) => external.has(role));
}

/** One line, at most `max` characters: names come from whoever set the App up. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Who is told: whoever signed the Connection in, while they can still sign it in again; for the
 * App's default Connection, also everyone else who can. When nobody qualifies, the Server's owners,
 * who can always give themselves what it takes or remove the Connection.
 */
async function recipients(serverId: string, connection: McpSignInNoticeConnection): Promise<string[]> {
  const members = await getDb()
    .select({ userId: serverMembers.userId, role: serverMembers.role })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, serverId),
      inArray(serverMembers.role, rolesThatCanSignIn()),
      isNull(users.retiredAt),
    ));
  const chosen = new Set<string>();
  if (connection.createdByUserId && members.some((member) => member.userId === connection.createdByUserId)) {
    chosen.add(connection.createdByUserId);
  }
  if (connection.isServerDefault) for (const member of members) chosen.add(member.userId);
  if (chosen.size === 0) for (const member of members) if (member.role === "owner") chosen.add(member.userId);
  return [...chosen];
}

const WAITING_MAX_LISTED = 4;

/**
 * RFC 087 §7.3: for a personal Connection, only its owner is told, and only while they are still a
 * non-guest, non-retired member of the Server (never the Server's managers, who cannot sign in a
 * member's own account).
 */
async function personalRecipient(
  serverId: string,
  ownerUserId: string | null | undefined,
): Promise<{ userId: string; role: ServerRole } | null> {
  if (!ownerUserId) return null;
  const [member] = await getDb()
    .select({ userId: serverMembers.userId, role: serverMembers.role })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, serverId),
      eq(serverMembers.userId, ownerUserId),
      ne(serverMembers.role, "guest"),
      isNull(users.retiredAt),
    ))
    .limit(1);
  return member ?? null;
}

/**
 * The Agents given this personal Connection that are now waiting on its owner's sign-in (RFC 087
 * §5, §7.3): every one that still has the App (`admitFromRows`, so it matches admission: an App
 * switched off for the Agent, or off on the Server, is not waiting). None of them uses another
 * account meanwhile, so no shared account is named. Only Agents the owner can find are listed.
 */
async function personalWaitingAgents(
  serverId: string,
  app: {
    id: string;
    enabled: boolean;
    authMode: "none" | "headers" | "oauth";
    oauthStatus: "disconnected" | "pending" | "connected" | "error";
    endpointUrl: string;
    createdByUserId: string | null;
    serverVouchedAt: Date | null;
  },
  connection: McpSignInNoticeConnection,
  owner: { userId: string },
): Promise<string[]> {
  const db = getDb();
  const grantedAgents = await db
    .select({
      id: agents.id,
      name: agents.name,
      displayName: agents.displayName,
      creatorType: agents.creatorType,
      creatorId: agents.creatorId,
      assignmentEnabled: managedMcpAssignments.enabled,
      connectionMode: managedMcpAssignments.connectionMode,
      boundConnectionId: managedMcpAssignments.boundConnectionId,
    })
    .from(managedMcpPersonalGrants)
    .innerJoin(agents, eq(agents.id, managedMcpPersonalGrants.agentId))
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.mcpServerId, app.id),
      eq(managedMcpAssignments.agentId, agents.id),
    ))
    .where(and(
      eq(managedMcpPersonalGrants.serverId, serverId),
      eq(managedMcpPersonalGrants.mcpServerId, app.id),
      eq(managedMcpPersonalGrants.connectionId, connection.id),
      eq(agents.serverId, serverId),
      isNull(agents.deletedAt),
      agentFindableBy({ userId: owner.userId }),
    ))
    .orderBy(asc(agents.name), asc(agents.id));
  if (grantedAgents.length === 0) return [];
  const personalConnection = {
    id: connection.id,
    mcpServerId: app.id,
    isServerDefault: false,
    ownerKind: "personal" as const,
    authStatus: connection.authStatus === "expired" ? ("expired" as const) : ("needs_auth" as const),
    name: null as string | null,
    authorizedEndpointUrl: connection.authorizedEndpointUrl,
    headerNames: [] as string[],
  };
  const { admitFromRows } = await import("./managedMcpService");
  return grantedAgents.flatMap((agent) => {
    const assignment = agent.assignmentEnabled === null || agent.connectionMode === null
      ? null
      : { enabled: agent.assignmentEnabled, connectionMode: agent.connectionMode, boundConnectionId: agent.boundConnectionId };
    const decision = admitFromRows({
      server: app,
      assignment,
      autoGranted: mcpAutoGrantCoversAgent(app, agent),
      personalGrant: { connection: personalConnection, ownerIsMember: true },
      boundCredential: null,
      defaultCredential: null,
    });
    return decision.block === null && !decision.connection.allowed ? [oneLine(agent.displayName || agent.name, 60)] : [];
  });
}

/**
 * Whether someone who can sign the Connection in again has been told of this expiry: `told` once
 * its notice is in the outbox (sent now or earlier, by this or another instance), `not_told` when
 * nobody could be told or sending failed, `not_needed` when the Connection needs no new sign-in.
 */
export type McpSignInNoticeResult = "told" | "not_told" | "not_needed";

/**
 * Sends the notice for this expiry if it has not gone yet. After commit and best effort: it never
 * throws, so a refused call still answers its refusal.
 */
export async function notifyMcpConnectionNeedsSignIn(input: {
  trigger: McpSignInNoticeTrigger;
  serverId: string;
  mcpServerId: string;
  connection: McpSignInNoticeConnection;
}): Promise<McpSignInNoticeResult> {
  const trace = (outcome: "sent" | "duplicate" | "no_recipient" | "failed", recipientCount: number) =>
    addTraceEvent("server.managed_mcp.signin_notice", { outcome, trigger: input.trigger, recipient_count: recipientCount });
  if (!connectionNeedsSignInAgain(input.connection)) return "not_needed";
  const eventKey = mcpSignInNoticeEventKey(input.connection.id, input.connection.credentialVersion);
  const memo = handled.get(eventKey);
  if (memo !== undefined) {
    trace("duplicate", 0);
    return memo ? "told" : "not_told";
  }
  remember(eventKey, false);
  try {
    const personal = input.connection.ownerKind === "personal";
    const personalOwner = personal ? await personalRecipient(input.serverId, input.connection.ownerUserId) : null;
    const receiverIds = personal
      ? (personalOwner ? [personalOwner.userId] : [])
      : await recipients(input.serverId, input.connection);
    if (receiverIds.length === 0) {
      // A personal Connection whose owner is currently a guest may become eligible again if
      // promoted back to member; admission already skips non-members, so forgetting it does not
      // trigger retry queries.
      if (personal) handled.delete(eventKey);
      trace("no_recipient", 0);
      return "not_told";
    }
    const [app] = await getDb()
      .select({
        id: managedMcpServers.id,
        name: managedMcpServers.name,
        enabled: managedMcpServers.enabled,
        authMode: managedMcpServers.authMode,
        oauthStatus: managedMcpServers.oauthStatus,
        endpointUrl: managedMcpServers.endpointUrl,
        createdByUserId: managedMcpServers.createdByUserId,
        serverVouchedAt: managedMcpServers.serverVouchedAt,
        serverName: servers.name,
      })
      .from(managedMcpServers)
      .innerJoin(servers, eq(servers.id, managedMcpServers.serverId))
      .where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
      .limit(1);
    if (!app) {
      trace("no_recipient", 0);
      return "not_told";
    }
    const appName = oneLine(app.name, 80);
    const serverName = oneLine(app.serverName, 80);
    let body: string;
    let localization: Pick<NotificationNoticePayload, "titleKey" | "titleArgs" | "bodyKey" | "bodyArgs"> = {};
    if (personal && personalOwner) {
      const reason = input.connection.authStatus === "needs_auth" ? "the App's address changed" : "its sign-in was rejected";
      const waiting = await personalWaitingAgents(input.serverId, app, input.connection, personalOwner);
      if (waiting.length > 0) {
        // RFC 087 §5: Agents given a member's account never switch to another one; they wait for this sign-in.
        const shown = waiting.slice(0, WAITING_MAX_LISTED);
        const more = waiting.length - shown.length;
        const names = more > 0 ? [...shown, `${more} more`] : shown;
        const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
        body = `Your ${appName} account on ${serverName} needs signing in again (${reason}). ${list} can't use ${appName} until you do: `
          + `Raft won't switch ${waiting.length === 1 ? "it" : "them"} to another account. Settings › Apps › ${appName}.`;
      } else {
        body = `Your ${appName} account on ${serverName} needs signing in again (${reason}). Settings › Apps › ${appName}.`;
      }
    } else {
      const bodyArgs = [serverName, appName];
      body = formatNotificationCopy("push.body.mcp_shared_sign_in_again", bodyArgs);
      localization = {
        titleKey: "push.title.mcp_sign_in_again",
        titleArgs: [appName],
        bodyKey: "push.body.mcp_shared_sign_in_again",
        bodyArgs,
      };
    }
    const payload: NotificationNoticePayload = {
      title: formatNotificationCopy("push.title.mcp_sign_in_again", [appName]),
      ...localization,
      body,
      kind: "mention",
      event: "system_notice",
      route: { type: "channel", serverId: input.serverId, channelId: "", messageId: null },
      opensActivity: true,
    };
    const now = new Date();
    const inserted = await enqueueNotificationRows(receiverIds.map((receiverId) => ({
      receiverId,
      serverId: input.serverId,
      kind: null,
      sourceChannelId: null,
      messageId: null,
      messageSeq: null,
      activityAt: now,
      personalMention: true,
      eventKey,
      category: "system_notice" as const,
      payload: payload as unknown as Record<string, unknown>,
    })));
    trace(inserted.length > 0 ? "sent" : "duplicate", inserted.length);
    // Nothing inserted: the outbox already had this expiry's notice (another instance sent it).
    remember(eventKey, true);
    return "told";
  } catch (error) {
    // Forget it, so the next refused call tries again.
    handled.delete(eventKey);
    trace("failed", 0);
    console.error("[managed-mcp] sign-in notice failed:", serializeErrorForLog(error));
    return "not_told";
  }
}
