/**
 * MCP App Connections signed in with a person's own account
 * (`managed_mcp_credentials.signed_in_by_user_id`: who last completed the OAuth sign-in or saved the
 * API key).
 *
 * - Personal Connections (RFC 087 §7.3, `owner_kind = 'personal'`): belong only to that member on
 *   that Server. Leaving (serverService.ts finishRemovedMember, after commit) revokes them at once
 *   (`revokePersonalConnectionsOfDepartedMember`): OAuth tokens deleted first (Disconnect's helper),
 *   then the rows and cascading grants deleted, affected Agents' config revisions bumped, audited
 *   `mcp_connection.deleted` (`reason: "member_left"`). Agents fall back to their shared account;
 *   nobody is told.
 * - Shared Connections (`owner_kind = 'shared'`): when whoever signed one in leaves the server,
 *   the Connection keeps acting as them; nothing is revoked then. Instead:
 *   - The manager-only Connection view says so: `signedInBy.departed` is computed on read (no
 *     member row in the Connection's server, or the account retired), so rejoining clears it.
 *   - Leaving (serverService.ts finishRemovedMember, after commit): one notice to the server's owners
 *     and admins listing the shared Connections, and for OAuth ones one email to the person (an API
 *     key need not be personal).
 *   - Asking to delete the account (accountDeletion/requests.ts, after commit): the same notice on
 *     every server with such shared Connections, saying when the OAuth ones stop; their list goes
 *     into the "scheduled for deletion" email.
 *   - The deletion itself (accountDeletion/cleanup.ts `revoke_managed_mcp_sign_ins`): every OAuth
 *     Connection the person signed in (shared and personal alike, before personal rows are deleted)
 *     is disconnected (tokens deleted, `needs_auth`); shared rows, default flag and pins stay.
 *     API-key Connections are left alone.
 *
 * Notices are `system_notice` outbox rows, as managedMcpSignInNotice.ts sends; plain English with
 * no copy key, for the same reason. Each is best effort and never throws.
 */
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  integrationAuditEvents,
  managedMcpCredentials,
  managedMcpPersonalGrants,
  managedMcpServers,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { addTraceEvent } from "../tracing/semanticTrace";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import { formatAccountDeletionDate, sendMcpConnectionsAfterLeavingEmail } from "./emailService";
import { recordMcpConnectionAudit } from "./managedMcpConnectionAudit";
import { disconnectManagedMcpOAuthConnection, ManagedMcpOAuthError } from "./managedMcpOAuthService";
import { oneLine, rolesThatCanSignIn } from "./managedMcpSignInNotice";
import { enqueueNotificationRows } from "./notifications/enqueue";
import type { NotificationNoticePayload } from "./notifications/envelope";

/**
 * On the Connection and Account views; null when nobody's sign-in or owner is recorded.
 * `signedInAt` (a `signedInBy` only, never an `owner`): when that person last signed the Connection
 * in or saved its key, from the `mcp_connection.signed_in` audit event (readSignedInAt); null when no
 * such event names them (a sign-in older than the event). Kept, like the signer, while a sign-in
 * is expired, so a viewer can say who to ask to sign in again.
 */
export type ManagedMcpSignedInBy = { userId: string; departed: boolean; displayName: string | null; signedInAt?: string | null } | null;

export type SignedInByLookup = { departed: boolean; displayName: string | null };

/** Trimmed display name (falling back to username) for a live user; `null` when retired or blank. */
export function liveUserDisplayName(user: {
  displayName: string | null;
  name: string | null;
  retiredAt: Date | null;
}): string | null {
  if (user.retiredAt !== null) return null;
  return user.displayName?.trim() || user.name?.trim() || null;
}

/**
 * Whether each signer/owner has left the server (no member row there, or a retired account) and
 * their current display name (`null` when retired or missing). One read for every Connection of a
 * response.
 */
export async function readSignedInByDeparted(
  db: DatabaseExecutor,
  serverId: string,
  userIds: ReadonlyArray<string | null>,
): Promise<Map<string, SignedInByLookup>> {
  const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      displayName: users.displayName,
      retiredAt: users.retiredAt,
      departed: sql<boolean>`(${users.retiredAt} is not null or not exists (
        select 1 from ${serverMembers} where ${serverMembers.serverId} = ${serverId} and ${serverMembers.userId} = ${users.id}
      ))`,
    })
    .from(users)
    .where(inArray(users.id, ids));
  return new Map(rows.map((row) => [
    row.id,
    {
      departed: row.departed === true,
      displayName: liveUserDisplayName(row),
    },
  ]));
}

/**
 * A signer or owner as a view shows them. Pass `signedInAt` (readSignedInAt) for a `signedInBy`:
 * that Connection's time, or null; an `owner` omits it.
 */
export function signedInByView(
  userId: string | null,
  info: ReadonlyMap<string, SignedInByLookup>,
  signedIn?: { connectionId: string; at: ReadonlyMap<string, Date> },
): ManagedMcpSignedInBy {
  if (userId === null) return null;
  const entry = info.get(userId);
  return {
    userId,
    departed: entry?.departed ?? true,
    displayName: entry?.displayName ?? null,
    ...(signedIn ? { signedInAt: signedIn.at.get(signedInAtKey(signedIn.connectionId, userId))?.toISOString() ?? null } : {}),
  };
}

function signedInAtKey(connectionId: string, userId: string): string {
  return `${connectionId}:${userId}`;
}

/**
 * When each Connection's current signer last signed it in: the newest `mcp_connection.signed_in`
 * audit event on it whose actor is that signer (OAuth callback, API key saved or replaced). Nothing
 * new is stored: the audit row is the record. One read for every Connection of a response, keyed
 * `connectionId:userId` for signedInByView.
 */
export async function readSignedInAt(
  db: DatabaseExecutor,
  serverId: string,
  connections: ReadonlyArray<{ id: string; signedInByUserId: string | null }>,
): Promise<Map<string, Date>> {
  const signed = connections.filter((connection): connection is { id: string; signedInByUserId: string } => connection.signedInByUserId !== null);
  if (signed.length === 0) return new Map();
  const rows = await db
    .select({
      connectionId: integrationAuditEvents.targetId,
      userId: integrationAuditEvents.actorId,
      at: sql<Date | string>`max(${integrationAuditEvents.createdAt})`,
    })
    .from(integrationAuditEvents)
    .where(and(
      eq(integrationAuditEvents.serverId, serverId),
      eq(integrationAuditEvents.eventType, "mcp_connection.signed_in"),
      eq(integrationAuditEvents.targetType, "managed_mcp_connection"),
      inArray(integrationAuditEvents.targetId, [...new Set(signed.map((connection) => connection.id))]),
      inArray(integrationAuditEvents.actorId, [...new Set(signed.map((connection) => connection.signedInByUserId))]),
    ))
    .groupBy(integrationAuditEvents.targetId, integrationAuditEvents.actorId);
  const at = new Map<string, Date>();
  for (const row of rows) {
    if (!row.connectionId || !row.userId || row.at === null) continue;
    at.set(signedInAtKey(row.connectionId, row.userId), row.at instanceof Date ? row.at : new Date(row.at));
  }
  return at;
}

export type SignedInConnection = {
  serverId: string;
  serverName: string;
  appId: string;
  appName: string;
  connectionId: string;
  connectionName: string | null;
  accountLabel: string | null;
  authKind: "oauth" | "headers";
  ownerKind: "shared" | "personal";
};

/** The Connections whose secret acts as this person, on live servers (or one server), oldest first. Defaults to shared Connections only. */
export async function findConnectionsSignedInBy(
  db: DatabaseExecutor,
  userId: string,
  serverId?: string,
  options: { includePersonal?: boolean } = {},
): Promise<SignedInConnection[]> {
  const rows = await db
    .select({
      serverId: managedMcpCredentials.serverId,
      serverName: servers.name,
      appId: managedMcpServers.id,
      appName: managedMcpServers.name,
      appAuthMode: managedMcpServers.authMode,
      connectionId: managedMcpCredentials.id,
      connectionName: managedMcpCredentials.name,
      accountLabel: managedMcpCredentials.accountLabel,
      authKind: managedMcpCredentials.authKind,
      ownerKind: managedMcpCredentials.ownerKind,
    })
    .from(managedMcpCredentials)
    .innerJoin(managedMcpServers, eq(managedMcpServers.id, managedMcpCredentials.mcpServerId))
    .innerJoin(servers, eq(servers.id, managedMcpCredentials.serverId))
    .where(and(
      eq(managedMcpCredentials.signedInByUserId, userId),
      // Personal Connections are revoked on leave and admins can never reconnect them; callers
      // opt in (`includePersonal`) only for the person's own account-deletion grace-period email.
      options.includePersonal ? undefined : eq(managedMcpCredentials.ownerKind, "shared"),
      serverId ? eq(managedMcpCredentials.serverId, serverId) : undefined,
      isNull(servers.deletedAt),
    ))
    .orderBy(asc(managedMcpCredentials.serverId), asc(managedMcpServers.name), asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id));
  return rows.map(({ appAuthMode, authKind, ...row }) => ({
    ...row,
    // NULL auth_kind: a row older than 0409, read from its App.
    authKind: authKind ?? (appAuthMode === "oauth" ? "oauth" : "headers"),
  }));
}

/** "Notion › Work (Acme workspace)": the App, the Connection's name when it differs, the account. */
export function signedInConnectionLabel(connection: Pick<SignedInConnection, "appName" | "connectionName" | "accountLabel">): string {
  const app = oneLine(connection.appName, 60);
  const name = connection.connectionName ? oneLine(connection.connectionName, 60) : null;
  const label = connection.accountLabel ? oneLine(connection.accountLabel, 60) : null;
  return `${app}${name && name !== app ? ` › ${name}` : ""}${label ? ` (${label})` : ""}`;
}

const NOTICE_MAX_LISTED = 4;

function listed(items: string[]): string {
  const shown = items.slice(0, NOTICE_MAX_LISTED);
  const more = items.length - shown.length;
  return `${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

/** The person's name as notices show it. */
async function personOf(userId: string): Promise<{ name: string; email: string; retired: boolean } | null> {
  const [row] = await getDb()
    .select({ name: users.name, displayName: users.displayName, email: users.email, retiredAt: users.retiredAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ? { name: row.displayName || row.name, email: row.email, retired: row.retiredAt !== null } : null;
}

/**
 * The notice text for one server. `stopsOn`: an account deletion's date (OAuth Connections are
 * disconnected then); absent, the person has left.
 */
export function departedSignInNoticeText(input: {
  personName: string;
  serverName: string;
  connections: ReadonlyArray<Pick<SignedInConnection, "appName" | "connectionName" | "accountLabel" | "authKind">>;
  stopsOn?: Date;
}): { title: string; body: string } {
  const person = oneLine(input.personName, 60);
  const server = oneLine(input.serverName, 80);
  const items = input.connections.map((connection) => {
    const label = signedInConnectionLabel(connection);
    if (input.stopsOn) {
      return connection.authKind === "oauth"
        ? `${label}, signed in by ${person}: this stops on ${formatAccountDeletionDate(input.stopsOn)}`
        : `${label}, added by ${person}`;
    }
    return connection.authKind === "oauth" ? `${label}, signed in by ${person}, who has left` : `${label}, added by ${person}, who has left`;
  });
  return input.stopsOn
    ? {
      title: `${person} is deleting their account`,
      body: `Agents on ${server} use these Connections as ${person}: ${listed(items)}. Reconnect them with your own account: Settings › Apps.`,
    }
    : {
      title: `Connections still signed in as ${person}`,
      body: `${person} has left ${server}. Agents there still use these Connections as them: ${listed(items)}. Reconnect them with your own account: Settings › Apps.`,
    };
}

/** One notice per live owner and admin of the server who can sign Connections in, never the person themselves. */
async function noticeServerManagers(input: {
  serverId: string;
  personUserId: string;
  eventKey: string;
  text: { title: string; body: string };
}): Promise<number> {
  const managers = await getDb()
    .select({ userId: serverMembers.userId })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(
      eq(serverMembers.serverId, input.serverId),
      inArray(serverMembers.role, rolesThatCanSignIn()),
      ne(serverMembers.userId, input.personUserId),
      isNull(users.retiredAt),
    ));
  if (managers.length === 0) return 0;
  const payload: NotificationNoticePayload = {
    ...input.text,
    kind: "mention",
    event: "system_notice",
    route: { type: "channel", serverId: input.serverId, channelId: "", messageId: null },
    opensActivity: true,
  };
  const now = new Date();
  // (receiver_id, event_key) is unique: a repeat for the same departure or request inserts nothing.
  const inserted = await enqueueNotificationRows(managers.map((manager) => ({
    receiverId: manager.userId,
    serverId: input.serverId,
    kind: null,
    sourceChannelId: null,
    messageId: null,
    messageSeq: null,
    activityAt: now,
    personalMention: true,
    eventKey: input.eventKey,
    category: "system_notice" as const,
    payload: payload as unknown as Record<string, unknown>,
  })));
  return inserted.length;
}

export type DepartedSignInDeps = {
  /** Overridable for tests; production sends through emailService. */
  sendLeftEmail?: typeof sendMcpConnectionsAfterLeavingEmail;
};

export type RevokeDepartedPersonalDeps = {
  /** Overridable for tests; production disconnects through managedMcpOAuthService. */
  disconnectOAuth?: typeof disconnectManagedMcpOAuthConnection;
};

/**
 * RFC 087 §7.3: after a membership ended (finishRemovedMember, after commit), every personal
 * Connection this person owns on that Server is revoked: OAuth tokens deleted first (Disconnect's
 * helper, under the credential lease, failing pending attempts), then the row and its cascading
 * personal grants deleted, affected Agents' config revisions bumped, and audited
 * `mcp_connection.deleted` (`reason: "member_left"`). Agents fall back to their shared account;
 * nobody is notified. Best effort per Connection; never throws.
 */
export async function revokePersonalConnectionsOfDepartedMember(
  input: {
    serverId: string;
    userId: string;
    connectionIds?: readonly string[];
    /** Personal grants already cleared (and configRevision bumped) in-tx during executeMemberRemoval, merged into the deletion audit. */
    preClearedAgentIds?: Readonly<Record<string, readonly string[]>>;
    operationId?: string;
  },
  deps: RevokeDepartedPersonalDeps = {},
): Promise<{ revoked: number; failed: number }> {
  const trace = (outcome: "none" | "revoked" | "partial" | "failed", revoked: number, failed: number) =>
    addTraceEvent("server.managed_mcp.departed_personal_revoke", { outcome, revoked_count: revoked, failed_count: failed });
  if (input.connectionIds && input.connectionIds.length === 0) {
    trace("none", 0, 0);
    return { revoked: 0, failed: 0 };
  }
  try {
    const rows = await getDb()
      .select({
        id: managedMcpCredentials.id,
        mcpServerId: managedMcpCredentials.mcpServerId,
        authKind: managedMcpCredentials.authKind,
        encryptedOAuth: managedMcpCredentials.encryptedOAuth,
        appAuthMode: managedMcpServers.authMode,
      })
      .from(managedMcpCredentials)
      .innerJoin(managedMcpServers, eq(managedMcpServers.id, managedMcpCredentials.mcpServerId))
      .where(and(
        eq(managedMcpCredentials.serverId, input.serverId),
        eq(managedMcpCredentials.ownerKind, "personal"),
        eq(managedMcpCredentials.ownerUserId, input.userId),
        input.connectionIds ? inArray(managedMcpCredentials.id, [...input.connectionIds]) : undefined,
      ))
      .orderBy(asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id));
    if (rows.length === 0) {
      trace("none", 0, 0);
      return { revoked: 0, failed: 0 };
    }
    const disconnectOAuth = deps.disconnectOAuth ?? disconnectManagedMcpOAuthConnection;
    let revoked = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const oauth = (row.authKind ?? (row.appAuthMode === "oauth" ? "oauth" : "headers")) === "oauth";
        let disconnectedOAuth = false;
        let oauthModeDropped = false;
        // Tokens first (Disconnect's helper, under the credential lease). If clearing tokens fails,
        // keep the row rather than deleting it before its tokens are wiped (executeMemberRemoval
        // already cleared its grants and marked it needs_auth, and admission refuses departed owners).
        if (oauth && row.appAuthMode === "oauth" && row.encryptedOAuth !== null) {
          try {
            await disconnectOAuth(input.serverId, row.mcpServerId, row.id);
            disconnectedOAuth = true;
          } catch (error) {
            if (error instanceof ManagedMcpOAuthError && error.code === "managed_mcp_oauth_connection_not_found") {
              continue;
            }
            // Concurrent App delete or authMode switch away from oauth: let the delete tx verify.
            if (error instanceof ManagedMcpOAuthError && error.code === "managed_mcp_oauth_required") {
              oauthModeDropped = true;
            } else {
              throw error;
            }
          }
        }
        const deleted = await getDb().transaction(async (tx) => {
          // FOR NO KEY UPDATE serializes App-level writers against each other without conflicting
          // with FK FOR KEY SHARE locks taken by concurrent managed_mcp_assignments writes.
          const [lockedApp] = await tx
            .select({ id: managedMcpServers.id, name: managedMcpServers.name, authMode: managedMcpServers.authMode })
            .from(managedMcpServers)
            .where(and(eq(managedMcpServers.id, row.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
            .for("no key update");
          if (!lockedApp) return false;
          // If disconnect saw non-OAuth, confirm the App really left OAuth (so encryptedOAuth is gone).
          if (oauthModeDropped && lockedApp.authMode === "oauth") return false;
          const remainingGranted = (await tx
            .select({ agentId: managedMcpPersonalGrants.agentId })
            .from(managedMcpPersonalGrants)
            .where(eq(managedMcpPersonalGrants.connectionId, row.id)))
            .map((grant) => grant.agentId);
          const allGranted = [...new Set([...(input.preClearedAgentIds?.[row.id] ?? []), ...remainingGranted])];
          // Guard against fast-rejoin TOCTOU: never delete an OAuth row that acquired fresh tokens
          // between disconnectOAuth (or the initial read) and this delete. (A re-sign-in on the old
          // row in the commit→disconnect window is still wiped by disconnectOAuth: own data only.)
          // Pending OAuth attempts cascade via managed_mcp_oauth_attempts.connection_id ON DELETE CASCADE.
          const tokenGuard = disconnectedOAuth
            ? and(eq(managedMcpCredentials.authStatus, "needs_auth"), isNull(managedMcpCredentials.signedInByUserId))
            : oauth && row.appAuthMode === "oauth"
              ? isNull(managedMcpCredentials.encryptedOAuth)
              : undefined;
          const [removed] = await tx
            .delete(managedMcpCredentials)
            .where(and(
              eq(managedMcpCredentials.id, row.id),
              eq(managedMcpCredentials.serverId, input.serverId),
              eq(managedMcpCredentials.ownerKind, "personal"),
              eq(managedMcpCredentials.ownerUserId, input.userId),
              tokenGuard,
            ))
            .returning({ id: managedMcpCredentials.id });
          if (!removed) return false;
          // preClearedAgentIds already had configRevision bumped in executeMemberRemoval; bump any
          // grants that remained on this row (e.g. direct/retry revoke calls).
          if (remainingGranted.length > 0) await bumpAgentConfigRevision(tx, remainingGranted);
          await recordMcpConnectionAudit(tx, {
            eventType: "mcp_connection.deleted",
            serverId: input.serverId,
            app: { id: lockedApp.id, name: lockedApp.name },
            connection: { id: row.id, ownerKind: "personal", ownerUserId: input.userId },
            actorUserId: null,
            metadata: {
              wasServerDefault: false,
              reason: "member_left",
              ...(allGranted.length > 0 ? { agentIds: allGranted } : {}),
              ...(input.operationId ? { operationId: input.operationId } : {}),
            },
          });
          return true;
        });
        if (deleted) revoked += 1;
      } catch (error) {
        failed += 1;
        console.error(`[managed-mcp] revoking personal Connection ${row.id} on departure failed:`, serializeErrorForLog(error));
      }
    }
    trace(failed === 0 ? "revoked" : revoked > 0 ? "partial" : "failed", revoked, failed);
    return { revoked, failed };
  } catch (error) {
    trace("failed", 0, 1);
    console.error("[managed-mcp] departed personal Connection lookup failed:", serializeErrorForLog(error));
    return { revoked: 0, failed: 1 };
  }
}

/**
 * After a membership ended (its commit): the server's Connections signed in by the person. Tells
 * the owners and admins once, and emails the person about the OAuth ones. Never throws.
 */
export async function noticeConnectionsOfDepartedMember(
  input: { serverId: string; userId: string; departedAt: Date },
  deps: DepartedSignInDeps = {},
): Promise<void> {
  const trace = (outcome: "none" | "sent" | "failed", recipients: number, emailed: boolean) =>
    addTraceEvent("server.managed_mcp.departed_signin_notice", { trigger: "member_left", outcome, recipient_count: recipients, emailed });
  try {
    const connections = await findConnectionsSignedInBy(getDb(), input.userId, input.serverId);
    if (connections.length === 0) {
      trace("none", 0, false);
      return;
    }
    const person = await personOf(input.userId);
    const serverName = connections[0]!.serverName;
    const departure = `${input.serverId}:${input.userId}:${input.departedAt.getTime()}`;
    const recipients = await noticeServerManagers({
      serverId: input.serverId,
      personUserId: input.userId,
      eventKey: `mcp_connections_departed:${departure}`,
      text: departedSignInNoticeText({ personName: person?.name ?? "Someone", serverName, connections }),
    });
    const oauth = connections.filter((connection) => connection.authKind === "oauth");
    let emailed = false;
    if (oauth.length > 0 && person && !person.retired && person.email) {
      try {
        await (deps.sendLeftEmail ?? sendMcpConnectionsAfterLeavingEmail)(person.email, person.name, {
          serverName,
          connections: oauth.map(signedInConnectionLabel),
        }, `mcp-connections-departed/${departure}`);
        emailed = true;
      } catch (error) {
        console.error("[managed-mcp] departed sign-in email failed:", serializeErrorForLog(error));
      }
    }
    trace("sent", recipients, emailed);
  } catch (error) {
    trace("failed", 0, false);
    console.error("[managed-mcp] departed sign-in notice failed:", serializeErrorForLog(error));
  }
}

/**
 * After an account deletion request committed: on every server with Connections signed in by the
 * person, its owners and admins are told, with the date the OAuth ones stop. Returns the OAuth ones
 * per server for the "scheduled for deletion" email. Never throws (an empty list on failure).
 */
export async function noticeConnectionsBeforeAccountDeletion(input: {
  requestId: string;
  userId: string;
  personName: string;
  scheduledFor: Date;
}): Promise<{ serverName: string; connections: string[] }[]> {
  try {
    // Shared Connections go into both the server admins' notice and the person's deletion email;
    // personal Connections stay live during the 7-day grace period, so include their OAuth ones in
    // the person's own email without telling admins to reconnect someone else's personal account.
    const connections = await findConnectionsSignedInBy(getDb(), input.userId, undefined, { includePersonal: true });
    const byServer = new Map<string, SignedInConnection[]>();
    for (const connection of connections) byServer.set(connection.serverId, [...byServer.get(connection.serverId) ?? [], connection]);
    const ending: { serverName: string; connections: string[] }[] = [];
    let notifiedServers = 0;
    for (const [serverId, list] of byServer) {
      const shared = list.filter((connection) => connection.ownerKind === "shared");
      if (shared.length > 0) {
        notifiedServers += 1;
        try {
          await noticeServerManagers({
            serverId,
            personUserId: input.userId,
            eventKey: `mcp_connections_account_deletion:${input.requestId}:${serverId}`,
            text: departedSignInNoticeText({ personName: input.personName, serverName: shared[0]!.serverName, connections: shared, stopsOn: input.scheduledFor }),
          });
        } catch (error) {
          console.error("[managed-mcp] account deletion sign-in notice failed:", serializeErrorForLog(error));
        }
      }
      const oauth = list.filter((connection) => connection.authKind === "oauth");
      if (oauth.length > 0) ending.push({ serverName: oneLine(list[0]!.serverName, 80), connections: oauth.map(signedInConnectionLabel) });
    }
    addTraceEvent("server.managed_mcp.departed_signin_notice", { trigger: "account_deletion_requested", outcome: notifiedServers > 0 ? "sent" : "none", server_count: notifiedServers });
    return ending;
  } catch (error) {
    console.error("[managed-mcp] account deletion sign-in lookup failed:", serializeErrorForLog(error));
    return [];
  }
}

/**
 * The account deletion's revoke: every OAuth Connection still signed in by the person, on any
 * server, is disconnected as its Disconnect does (disconnectManagedMcpOAuthConnection: tokens
 * deleted, `needs_auth`, row, default flag and pins kept). One that someone else signed in again
 * since no longer names the person and is left alone. Throws after trying them all if any failed,
 * so the cleanup step runs again.
 */
export async function revokeOAuthConnectionsSignedInBy(userId: string): Promise<number> {
  const rows = await getDb()
    .select({ id: managedMcpCredentials.id, serverId: managedMcpCredentials.serverId, mcpServerId: managedMcpCredentials.mcpServerId })
    .from(managedMcpCredentials)
    .innerJoin(managedMcpServers, eq(managedMcpServers.id, managedMcpCredentials.mcpServerId))
    .where(and(
      eq(managedMcpCredentials.signedInByUserId, userId),
      sql`coalesce(${managedMcpCredentials.authKind}, ${managedMcpServers.authMode}) = 'oauth'`,
    ));
  let failed = 0;
  for (const row of rows) {
    try {
      await disconnectManagedMcpOAuthConnection(row.serverId, row.mcpServerId, row.id);
    } catch (error) {
      failed += 1;
      console.error(`[managed-mcp] revoking Connection ${row.id} of a deleted account failed:`, serializeErrorForLog(error));
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${rows.length} MCP Connections could not be disconnected`);
  return rows.length;
}
