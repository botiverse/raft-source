/**
 * #proj-apps:#143 (Tenny cbc9c103): the App's shared account signed in again keeps its old tokens
 * until the new sign-in succeeds. The start signs in a new shared Connection
 * (`intent.replacesAccountConnectionId`); its successful callback swaps it in here, in one
 * transaction: the account row names the new Connection, it becomes the default (the old model's
 * mirror, with the App's `oauth_status` from its own state), an old-model pin on the old one follows
 * it, and the old Connection is deleted (its tokens go with its row). A failed or abandoned sign-in
 * never reaches this: the account is untouched and only the new Connection goes
 * (deleteUnusedReplacementConnection, or the abandoned-start reclaim).
 *
 * Two admins signing it in again at once: each callback swaps in its own Connection; the later one
 * wins and deletes the earlier one's (the account it found), so the App ends with one shared account.
 * The account deleted meanwhile (DELETE /accounts/:id by another admin): the swap refuses, so a
 * deleted account never comes back through a sign-in that started before (Warden b78a3eab).
 */
import type { ServerRole } from "@botiverse/raft-shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import { agents, managedMcpAppAccounts, managedMcpAppExclusions, managedMcpAssignments, managedMcpCredentials, managedMcpServers, managedMcpSharedAccountAgents } from "../db/schema";
import { lockActorMembershipRow } from "../lib/actorMembershipFence";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import { APP_OAUTH_STATUS_FOR_CONNECTION } from "./managedMcpOAuthService";
import { roleManagesSharedAccounts } from "./managedMcpPersonalGrantRules";
import { ManagedMcpServiceError } from "./managedMcpService";

export interface McpSharedAccountSwap {
  /** The Connection the account named before (deleted); null when it had none or already this one. */
  replacedConnectionId: string | null;
  /** Agents the App is given to (not excluded): their configs moved. */
  changedAgentIds: string[];
  actorRole: ServerRole | null;
}

/**
 * Swaps `connectionId` (a just signed-in shared Connection of the App) in as the App's shared
 * account. The starter must still be an owner or admin, read under their membership row lock
 * (Warden 93d28e97); then the App row lock. Runs in `tx`.
 */
export async function swapMcpSharedAccountConnection(tx: DatabaseExecutor, input: {
  serverId: string;
  mcpServerId: string;
  connectionId: string;
  actorUserId: string;
  /** The account Connection the sign-in started from: there must still be a shared account. */
  replacesAccountConnectionId: string;
  /** Its account row (#61 round 2; absent on a sign-in started before it: found by the Connection). */
  replacesAccountRowId?: string;
}): Promise<McpSharedAccountSwap> {
  const actorRole = await lockActorMembershipRow(tx, input.serverId, input.actorUserId);
  if (!roleManagesSharedAccounts(actorRole)) {
    throw new ManagedMcpServiceError("Only a server owner or admin can sign in the App's shared account.", "managed_mcp_connection_forbidden");
  }
  const [app] = await tx.select({ id: managedMcpServers.id, authMode: managedMcpServers.authMode })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  const [next] = await tx.select({ id: managedMcpCredentials.id, authStatus: managedMcpCredentials.authStatus })
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.id, input.connectionId),
      eq(managedMcpCredentials.mcpServerId, app.id),
      eq(managedMcpCredentials.serverId, input.serverId),
      eq(managedMcpCredentials.ownerKind, "shared"),
    ))
    .for("update");
  if (!next) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  // The account this sign-in started from (an App may have several shared accounts): by its row, so
  // a second re-sign-in racing the first still finds it after the first swapped its Connection.
  const [account] = await tx.select({ id: managedMcpAppAccounts.id, connectionId: managedMcpAppAccounts.connectionId, isDefault: managedMcpAppAccounts.isDefault })
    .from(managedMcpAppAccounts)
    .where(and(
      eq(managedMcpAppAccounts.mcpServerId, app.id),
      eq(managedMcpAppAccounts.kind, "shared"),
      input.replacesAccountRowId !== undefined
        ? eq(managedMcpAppAccounts.id, input.replacesAccountRowId)
        : eq(managedMcpAppAccounts.connectionId, input.replacesAccountConnectionId),
    ))
    .for("update");
  if (!account) {
    throw new ManagedMcpServiceError("The App's shared account was removed while it was being signed in again.", "managed_mcp_connection_not_found");
  }
  const old = account.connectionId;
  if (old === next.id) return { replacedConnectionId: null, changedAgentIds: [], actorRole };

  // The default account's old-model mirror moves first (one default per App), then the account row;
  // the guard trigger checks the new Connection is a shared one of the same App and Server. A named
  // account is no server default: only its row (and the old pins below) follow.
  if (account.isDefault) {
    await tx.update(managedMcpCredentials).set({ isServerDefault: false, updatedAt: new Date() })
      .where(and(eq(managedMcpCredentials.mcpServerId, app.id), eq(managedMcpCredentials.isServerDefault, true)));
    await tx.update(managedMcpCredentials).set({ isServerDefault: true, updatedAt: new Date() })
      .where(eq(managedMcpCredentials.id, next.id));
  }
  await tx.update(managedMcpAppAccounts).set({ connectionId: next.id, updatedAt: new Date() }).where(eq(managedMcpAppAccounts.id, account.id));
  if (app.authMode === "oauth" && account.isDefault) {
    await tx.update(managedMcpServers)
      .set({ oauthStatus: APP_OAUTH_STATUS_FOR_CONNECTION[next.authStatus], updatedAt: new Date() })
      .where(eq(managedMcpServers.id, app.id));
  }
  if (old) {
    // What named the old Connection follows the account to the new one: an old-model pin (dual-written
    // columns mobile reads). Named Agents reference the account row and need nothing.
    await tx.update(managedMcpAssignments).set({ boundConnectionId: next.id, updatedAt: new Date() })
      .where(and(eq(managedMcpAssignments.mcpServerId, app.id), eq(managedMcpAssignments.boundConnectionId, old)));
    // Its tokens go with the row; a live attempt on it goes too (cascade).
    await tx.delete(managedMcpCredentials).where(and(
      eq(managedMcpCredentials.id, old),
      eq(managedMcpCredentials.mcpServerId, app.id),
      eq(managedMcpCredentials.ownerKind, "shared"),
    ));
  }
  // The default: the Agents the App is given to (not excluded); a named account: its named Agents.
  const given = account.isDefault
    ? await tx.select({ id: agents.id }).from(agents)
      .where(and(
        eq(agents.serverId, input.serverId),
        isNull(agents.deletedAt),
        sql`NOT EXISTS (SELECT 1 FROM ${managedMcpAppExclusions} WHERE ${managedMcpAppExclusions.mcpServerId} = ${app.id} AND ${managedMcpAppExclusions.agentId} = ${agents.id})`,
      ))
    : await tx.select({ id: managedMcpSharedAccountAgents.agentId }).from(managedMcpSharedAccountAgents)
      .where(eq(managedMcpSharedAccountAgents.accountId, account.id));
  const changedAgentIds = given.map((row) => row.id);
  await bumpAgentConfigRevision(tx, changedAgentIds);
  return { replacedConnectionId: old, changedAgentIds, actorRole };
}
