/**
 * MCP App Connections: the server default, and what happens around a Connection's sign-in.
 *
 * Every Connection is shared by the Raft server. An Agent uses the App's server default unless it
 * is pinned to a specific Connection (managed_mcp_assignments); there is at most one default per
 * App (`idx_managed_mcp_credentials_default`).
 */
import { mcpAgentGrant, mcpAgentGrantAllows, mcpAutoGrantCoversAgent } from "./managedMcpAgentGrant";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { currentDate, type ManagedMcpToolCatalogEntry, type McpPersonalGrantNotGiven, type ServerRole } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, managedMcpAppAccounts, managedMcpAssignments, managedMcpCredentials, managedMcpServers } from "../db/schema";
import { actorHasServerCapabilityInServer } from "../lib/actorPermissions";
import { encryptManagedMcpHeaders, normalizeManagedMcpHeaders } from "./managedMcpCredentialService";
import { listManagedMcpTools, type McpServerInfoObserver } from "./managedMcpGateway";
import type { McpStoredServerInfo } from "./managedMcpServerSuggestion";
import {
  APP_OAUTH_STATUS_FOR_CONNECTION,
  completeManagedMcpOAuthConnection,
  type ManagedMcpOAuthAttemptRow,
  type ManagedMcpOAuthCompletion,
} from "./managedMcpOAuthService";
import { hasConfiguredManagedMcpOAuthClient } from "./managedMcpOAuthClient";
import { readSignedInAt, readSignedInByDeparted, signedInByView, type ManagedMcpSignedInBy, type SignedInByLookup } from "./managedMcpSignedInBy";
import { assertMcpLegacyWriteAllowed, ManagedMcpServiceError, resolveAdmittedConnectionCardsForApp } from "./managedMcpService";
import { adoptNewDefaultAsMcpSharedAccount, mcpAccountModelEnabled } from "./managedMcpAccountModel";
import { summarizePersonalGrantWrite } from "./managedMcpAccountGrantSummary";
import { deleteUnusedReplacementConnection, ManagedMcpOAuthError, recordMcpSignInGrantResult } from "./managedMcpOAuthService";
import { swapMcpSharedAccountConnection, type McpSharedAccountSwap } from "./managedMcpSharedAccountSwap";
import { recordMcpConnectionAudit } from "./managedMcpConnectionAudit";
import { notifyPersonalGrants } from "./managedMcpAccountNotices";
import { recordMcpAccountRequestSignIn } from "./managedMcpAccountRequests";
// A cycle (managedMcpAccountsService imports setServerDefaultConnection): both are only called, never read at load.
import { setMcpConnectionAgents } from "./managedMcpAccountsService";
import { ServerMembershipRevokedError, withActorMembershipFence } from "../lib/actorMembershipFence";

/**
 * Makes `connectionId` the App's server default (`null` leaves the App with none), in the caller's
 * transaction, then closes the Connect cards of every Agent this admits.
 *
 * The App row is locked first so two concurrent changes serialize instead of racing into the
 * one-default index. For an OAuth App the App-level `oauth_status` mirror follows the new default.
 */
export async function setServerDefaultConnection(
  tx: DatabaseExecutor,
  input: {
    serverId: string;
    mcpServerId: string;
    connectionId: string | null;
    userId: string;
    /** For the audit (RFC 087 §7.4): the actor's role when the caller read it, and which write it was. */
    actorRole?: ServerRole | null;
    via?: "default" | "agents_api" | "sign_in" | "api_key";
  },
  /** Collects the closed cards' messages, for the caller to announce after commit (announceResolvedActionCards). */
  closedCards?: string[],
): Promise<{ previousDefaultConnectionId: string | null; defaultConnectionId: string | null; resolvedCards: number }> {
  await assertMcpLegacyWriteAllowed(tx, input.serverId, "server_default");
  const [app] = await tx
    .select({ id: managedMcpServers.id, name: managedMcpServers.name, authMode: managedMcpServers.authMode })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("update");
  if (!app) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  const connections = await tx
    .select({
      id: managedMcpCredentials.id,
      isServerDefault: managedMcpCredentials.isServerDefault,
      authStatus: managedMcpCredentials.authStatus,
      ownerKind: managedMcpCredentials.ownerKind,
      ownerUserId: managedMcpCredentials.ownerUserId,
      createdByUserId: managedMcpCredentials.createdByUserId,
    })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.serverId, input.serverId), eq(managedMcpCredentials.mcpServerId, input.mcpServerId)));
  const previous = connections.find((connection) => connection.isServerDefault) ?? null;
  const next = input.connectionId === null ? null : connections.find((connection) => connection.id === input.connectionId);
  if (next === undefined) {
    throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  }
  // A member's personal Connection is never "All agents" (RFC 087 §6; the table's CHECK holds it too).
  if (next?.ownerKind === "personal") {
    throw new ManagedMcpServiceError("A member's own account can't be the App's default Connection.", "managed_mcp_connection_not_usable");
  }
  if (previous && previous.id !== next?.id) {
    await tx.update(managedMcpCredentials)
      .set({ isServerDefault: false, updatedAt: new Date() })
      .where(and(eq(managedMcpCredentials.mcpServerId, input.mcpServerId), eq(managedMcpCredentials.isServerDefault, true)));
  }
  if (next && !next.isServerDefault) {
    await tx.update(managedMcpCredentials)
      .set({ isServerDefault: true, updatedAt: new Date() })
      .where(eq(managedMcpCredentials.id, next.id));
  }
  if (app.authMode === "oauth") {
    await tx.update(managedMcpServers)
      .set({ oauthStatus: next ? APP_OAUTH_STATUS_FOR_CONNECTION[next.authStatus] : "disconnected", updatedAt: new Date() })
      .where(eq(managedMcpServers.id, app.id));
  }
  // "All agents" moved: `mcp_connection.agents_changed` with `allAgents` on the Connection that became
  // the default (true) and the one that stopped being it (false), from whichever write did it.
  for (const [changed, allAgents] of [[next, true], [previous, false]] as const) {
    if (!changed || previous?.id === next?.id) continue;
    await recordMcpConnectionAudit(tx, {
      eventType: "mcp_connection.agents_changed",
      serverId: input.serverId,
      app: { id: app.id, name: app.name },
      connection: { id: changed.id, ownerKind: changed.ownerKind, ownerUserId: changed.ownerUserId },
      actorUserId: input.userId,
      actorRole: input.actorRole ?? null,
      metadata: {
        granted_by: input.userId,
        added: [],
        removed: [],
        moved_from: [],
        allAgents,
        connectionCreatedBy: changed.createdByUserId,
        byConnectionCreator: changed.createdByUserId === input.userId,
        via: input.via ?? "default",
      },
    });
  }
  const resolvedCards = await resolveAdmittedConnectionCardsForApp(tx, input, closedCards);
  return { previousDefaultConnectionId: previous?.id ?? null, defaultConnectionId: next?.id ?? null, resolvedCards };
}

/**
 * The OAuth callback: completes the sign-in on its Connection, then applies what the sign-in was
 * started for.
 *
 * `intent.makeDefault` is honoured only if the person who started the sign-in may STILL manage the
 * server's integrations; their role is re-read now, not trusted from when they started. A shared
 * sign-in without `intent.agentIds` (every older client, and the legacy `intent.agentId`) never pins
 * an Agent: the card then offers the new Connection as its pending grant.
 *
 * A personal sign-in (RFC 087 §7.1; its owner, flag and toggle were re-checked by
 * completeManagedMcpOAuthConnection before any token was stored) is never made the default.
 * `intent.agentIds` (a personal sign-in, or a shared one started while `mcp_personal_accounts` is
 * on) are given the new account with the agents API's own checks at this moment
 * (setMcpConnectionAgents `add`: personal grants by their owner, shared pins by manageExternalAuth):
 * an Agent deleted or no longer findable by the person is skipped, a refused choice gives it to
 * nobody, and the sign-in stands either way. The open Connect cards this sign-in satisfied are
 * closed, and the sign-in is audited (`mcp_connection.signed_in`, and `.created` for a Connection it made).
 */
export async function completeManagedMcpOAuthCallback(input: {
  state: string;
  authorizationCode: string;
  /** A desktop app sign-in its completion claimed (#proj-desktop:#63; completeManagedMcpOAuthConnection). */
  appAttempt?: ManagedMcpOAuthAttemptRow;
}, closedCards?: string[]): Promise<ManagedMcpOAuthCompletion & { changedAgentIds: string[]; notGiven: McpPersonalGrantNotGiven[] }> {
  const completion = await completeManagedMcpOAuthConnection(input);
  const personal = completion.intent?.kind === "personal";
  const wantsDefault = !personal && completion.intent?.makeDefault === true
    && await actorHasServerCapabilityInServer(completion.serverId, "user", completion.userId, "manageIntegrations");
  // The start refuses "make it the default" while the account model is read (#wg-apps-ux:#61); a
  // flag turned on between the start and this callback drops it here, logged, and the sign-in stands.
  const makeDefault = wantsDefault && !await mcpAccountModelEnabled(completion.serverId);
  if (wantsDefault && !makeDefault) console.warn("mcp.oauth.callback_make_default_retired", { mcpServerId: completion.mcpServerId });
  // #proj-apps:#143: a shared account signed in again through a new Connection is swapped in now that
  // its sign-in succeeded; the old Connection (and its tokens) kept serving the agents until here.
  const replacing = !personal && completion.intent?.replacesAccountConnectionId !== undefined;
  let swapped: McpSharedAccountSwap | null = null;
  try {
    await getDb().transaction(async (tx) => {
      const target = { serverId: completion.serverId, mcpServerId: completion.mcpServerId, userId: completion.userId };
      if (replacing) {
        swapped = await swapMcpSharedAccountConnection(tx, { serverId: completion.serverId, mcpServerId: completion.mcpServerId, connectionId: completion.connectionId, actorUserId: completion.userId, replacesAccountConnectionId: completion.intent!.replacesAccountConnectionId!, replacesAccountRowId: completion.intent!.replacesAccountRowId });
      }
      await auditSignIn(tx, {
        serverId: completion.serverId,
        mcpServerId: completion.mcpServerId,
        connectionId: completion.connectionId,
        actorUserId: completion.userId,
        created: completion.intent?.name !== undefined && !replacing,
        completedVia: completion.completedVia,
        ...(swapped ? { replacedConnectionId: (swapped as McpSharedAccountSwap).replacedConnectionId, actorRole: (swapped as McpSharedAccountSwap).actorRole } : {}),
      });
      if (makeDefault) {
        await setServerDefaultConnection(tx, { ...target, connectionId: completion.connectionId, via: "sign_in" }, closedCards);
      } else {
        await resolveAdmittedConnectionCardsForApp(tx, target, closedCards);
      }
    });
  } catch (error) {
    // The swap refused (the starter is no longer an admin, the account was removed meanwhile, or the
    // App went): the new sign-in is not
    // kept, and the account stays as it was.
    if (replacing) {
      await deleteUnusedReplacementConnection(completion.serverId, completion.connectionId);
      if (error instanceof ManagedMcpServiceError) {
        throw new ManagedMcpOAuthError("MCP OAuth authorization is no longer permitted", "managed_mcp_oauth_invalid_state");
      }
    }
    throw error;
  }
  const swapChanged = (swapped as McpSharedAccountSwap | null)?.changedAgentIds ?? [];
  const agentIds = completion.intent?.agentIds ?? [];
  if (agentIds.length === 0) return { ...completion, changedAgentIds: swapChanged, notGiven: [] };
  // The agent choice (RFC 087 §7.1), as the agents API writes it (setMcpConnectionAgents `add`):
  // under the starter's membership row lock, their role read there, §6 asked again now (a personal
  // Connection: its owner, flag on, a member not a guest; a shared one: manageExternalAuth) and
  // audited. When this sign-in also made the new shared Connection the default, an Agent already
  // following the default stays unpinned (onlyWhenPinnedElsewhere) so future default changes keep
  // moving it; an Agent pinned elsewhere gets pinned to it. An Agent deleted since the start, or
  // no longer one the starter can find, is skipped. A refusal (the flag, the role or the person
  // changed in the instant since the sign-in's own check) leaves the Connection standing, given to
  // nobody.
  let given: Awaited<ReturnType<typeof setMcpConnectionAgents>> | null = null;
  try {
    given = await withActorMembershipFence(completion.serverId, completion.userId, (tx, role) => setMcpConnectionAgents(tx, {
      serverId: completion.serverId,
      connectionId: completion.connectionId,
      actorUserId: completion.userId,
      actorRole: role,
      agentIds,
      mode: "add",
      onUnavailable: "skip",
      onlyWhenPinnedElsewhere: makeDefault,
      via: "sign_in",
    }, closedCards));
  } catch (error) {
    if (!(error instanceof ManagedMcpServiceError) && !(error instanceof ServerMembershipRevokedError)) throw error;
    console.warn("mcp.oauth.callback_grant_refused", { code: (error as { code?: string }).code ?? null });
  }
  if (given?.personal?.notice) await notifyPersonalGrants(given.personal.notice);
  // A personal sign-in that chose Agents: what it gave whom, for its starter's
  // GET /api/mcp/oauth/attempts/:attemptId (`result`), kept on the attempt's intent.
  if (personal) {
    await recordMcpSignInGrantResult(completion.attemptId, summarizePersonalGrantWrite({ asked: agentIds, personal: given?.personal ?? null }));
  }
  // Started from a card asking this person for their account (#wg-apps-ux:#49 item 4): it records
  // "granted" once the card's Agent holds the new account (the addressee only; best effort).
  const requestCard = completion.intent?.actionCardMessageId;
  if (personal && requestCard && given?.personal) {
    const recorded = await recordMcpAccountRequestSignIn({
      serverId: completion.serverId,
      messageId: requestCard,
      userId: completion.userId,
      mcpServerId: completion.mcpServerId,
      connectionId: completion.connectionId,
      grantedAgentIds: given.personal.agentIds,
    });
    if (recorded.ended) closedCards?.push(requestCard);
  }
  // The `agentIds` are the attempt's, saved when its starter began the sign-in, and each was decided
  // again just now by the settings page's rule (#wg-apps-ux:#61): a refused one is in `notGiven`.
  return { ...completion, changedAgentIds: given?.changedAgentIds ?? [], notGiven: given?.personal?.notGiven ?? [] };
}

/** `mcp_connection.signed_in` (and `.created` first, for a new Connection), in the caller's transaction. */
async function auditSignIn(tx: DatabaseExecutor, input: {
  serverId: string;
  mcpServerId: string;
  connectionId: string;
  actorUserId: string;
  created: boolean;
  /** `app`: finished by the desktop app (#proj-desktop:#63). Never a code, verifier or token. */
  completedVia?: "app";
  /** #proj-apps:#143: the shared account's Connection this sign-in replaced (deleted with its tokens). */
  replacedConnectionId?: string | null;
  actorRole?: ServerRole | null;
}): Promise<void> {
  const [row] = await tx
    .select({
      id: managedMcpCredentials.id,
      ownerKind: managedMcpCredentials.ownerKind,
      ownerUserId: managedMcpCredentials.ownerUserId,
      authKind: managedMcpCredentials.authKind,
      appName: managedMcpServers.name,
      appAuthMode: managedMcpServers.authMode,
    })
    .from(managedMcpCredentials)
    .innerJoin(managedMcpServers, eq(managedMcpServers.id, managedMcpCredentials.mcpServerId))
    .where(and(eq(managedMcpCredentials.id, input.connectionId), eq(managedMcpCredentials.serverId, input.serverId)))
    .limit(1);
  if (!row) return;
  const common = {
    serverId: input.serverId,
    app: { id: input.mcpServerId, name: row.appName },
    connection: { id: row.id, ownerKind: row.ownerKind, ownerUserId: row.ownerUserId },
    actorUserId: input.actorUserId,
    metadata: { authKind: row.authKind ?? (row.appAuthMode === "oauth" ? "oauth" : "headers") },
  };
  if (input.created) await recordMcpConnectionAudit(tx, { ...common, eventType: "mcp_connection.created" });
  const replaced = input.replacedConnectionId !== undefined ? { replaced: true, replacedConnectionId: input.replacedConnectionId } : {};
  await recordMcpConnectionAudit(tx, {
    ...common,
    eventType: "mcp_connection.signed_in",
    ...(input.actorRole ? { actorRole: input.actorRole } : {}),
    ...(input.completedVia || input.replacedConnectionId !== undefined
      ? { metadata: { ...common.metadata, ...(input.completedVia ? { completedVia: input.completedVia } : {}), ...replaced } }
      : {}),
  });
}

/* ------------------------------------------------------------------ Connection CRUD (API-key headers) */

type CredentialRow = typeof managedMcpCredentials.$inferSelect;
type AppRow = typeof managedMcpServers.$inferSelect;
type ToolLister = (endpoint: string, headers: Record<string, string>, onServerInfo?: McpServerInfoObserver) => Promise<ManagedMcpToolCatalogEntry[]>;
/** A handshake's tools and what the server said about itself (list-02's pre-fill). */
type Handshake = { toolCatalog: ManagedMcpToolCatalogEntry[]; serverInfo?: McpStoredServerInfo };

async function handshake(listTools: ToolLister, endpoint: string, headers: Record<string, string>): Promise<Handshake> {
  let serverInfo: McpStoredServerInfo | undefined;
  const toolCatalog = await listTools(endpoint, headers, (info) => { serverInfo = info; });
  return { toolCatalog, ...(serverInfo ? { serverInfo } : {}) };
}

export interface ManagedMcpConnectionView {
  id: string;
  name: string | null;
  authKind: "headers" | "oauth";
  isServerDefault: boolean;
  status: CredentialRow["authStatus"];
  accountLabel: string | null;
  /** Presence only; omitted when encrypted state cannot be read. */
  hasConfiguredOAuthClient?: boolean;
  /** Names only; header values are write-only. */
  headerNames: string[];
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
  /**
   * Whose account the stored secret acts as (who last signed it in or saved its key), and whether
   * they have left this server (no membership, or account deleted); computed on read. Null when
   * nobody's sign-in is recorded.
   */
  signedInBy: ManagedMcpSignedInBy;
  /** RFC 087: `shared` (the admins') or `personal` (a member's own). */
  ownerKind: CredentialRow["ownerKind"];
  /** A personal Connection's owner, and whether they have left this server; null for a shared one. */
  owner: ManagedMcpSignedInBy;
}

export function serializeConnection(
  row: CredentialRow,
  app: Pick<AppRow, "authMode">,
  people: ReadonlyMap<string, SignedInByLookup>,
  signedInAt: ReadonlyMap<string, Date>,
): ManagedMcpConnectionView {
  return {
    id: row.id,
    name: row.name,
    authKind: row.authKind ?? (app.authMode === "oauth" ? "oauth" : "headers"),
    isServerDefault: row.isServerDefault,
    status: row.authStatus,
    accountLabel: row.accountLabel,
    hasConfiguredOAuthClient: hasConfiguredManagedMcpOAuthClient(row.encryptedOAuth),
    headerNames: row.headerNames,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    signedInBy: signedInByView(row.signedInByUserId, people, { connectionId: row.id, at: signedInAt }),
    ownerKind: row.ownerKind,
    owner: signedInByView(row.ownerUserId, people),
  };
}

/** Views of one server's Connections, with one read for whether their signers and owners have left. */
export async function serializeConnections(db: DatabaseExecutor, serverId: string, rows: CredentialRow[], app: Pick<AppRow, "authMode">): Promise<ManagedMcpConnectionView[]> {
  const [departed, signedInAt] = await Promise.all([
    readSignedInByDeparted(db, serverId, rows.flatMap((row) => [row.signedInByUserId, row.ownerUserId])),
    readSignedInAt(db, serverId, rows),
  ]);
  return rows.map((row) => serializeConnection(row, app, departed, signedInAt));
}

async function loadApp(db: DatabaseExecutor, serverId: string, mcpServerId: string, lock = false): Promise<AppRow> {
  const query = db
    .select()
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, mcpServerId), eq(managedMcpServers.serverId, serverId)));
  const [app] = lock ? await query.for("update") : await query;
  if (!app) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  return app;
}

export async function listManagedMcpConnections(serverId: string, mcpServerId: string, db: DatabaseExecutor = getDb()): Promise<ManagedMcpConnectionView[]> {
  const app = await loadApp(db, serverId, mcpServerId);
  const rows = await db
    .select()
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.serverId, serverId), eq(managedMcpCredentials.mcpServerId, mcpServerId)))
    .orderBy(asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id));
  return serializeConnections(db, serverId, rows, app);
}

/**
 * The header names every Connection of this App must supply, as a complete set: the App's
 * `required_header_names`, or for an App created before they were recorded, the names its
 * Connections already use (the default's first, then the oldest). With neither, the names are
 * never invented from the request: the admin sets them on the App first (409).
 */
async function requiredHeaderNames(db: DatabaseExecutor, app: AppRow): Promise<string[]> {
  if (app.requiredHeaderNames && app.requiredHeaderNames.length > 0) return app.requiredHeaderNames;
  const rows = await db
    .select({ headerNames: managedMcpCredentials.headerNames })
    .from(managedMcpCredentials)
    .where(eq(managedMcpCredentials.mcpServerId, app.id))
    .orderBy(desc(managedMcpCredentials.isServerDefault), asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id));
  const recorded = rows.find((row) => row.headerNames.length > 0);
  if (recorded) return recorded.headerNames;
  throw new ManagedMcpServiceError(
    "This App doesn't list the API-key headers it needs yet. Add them in the App's settings, then add the key.",
    "managed_mcp_header_names_unset",
  );
}

function assertCompleteHeaderSet(headers: Record<string, string>, required: string[]): void {
  const supplied = Object.keys(headers).map((name) => name.toLowerCase()).sort();
  const expected = required.map((name) => name.toLowerCase()).sort();
  const complete = supplied.length === expected.length && supplied.every((name, index) => name === expected[index]);
  if (!complete) {
    throw new ManagedMcpServiceError(`Provide exactly these headers: ${required.join(", ")}`, "managed_mcp_headers_incomplete");
  }
}

function assertHeaderApp(app: AppRow): void {
  if (app.authMode === "none") {
    throw new ManagedMcpServiceError("This MCP App needs no connection", "managed_mcp_connection_not_needed");
  }
  if (app.authMode !== "headers") {
    throw new ManagedMcpServiceError("This MCP App signs in with OAuth; start a sign-in instead", "managed_mcp_auth_invalid");
  }
}

/** The App row as the handshake saw it; a write after a concurrent endpoint change is refused. */
function sameAppConfig(app: AppRow) {
  return and(
    eq(managedMcpServers.id, app.id),
    eq(managedMcpServers.configVersion, app.configVersion),
    eq(managedMcpServers.endpointUrl, app.endpointUrl),
    eq(managedMcpServers.authMode, app.authMode),
  );
}

async function writeCatalogFromHandshake(tx: DatabaseExecutor, app: AppRow, { toolCatalog, serverInfo }: Handshake): Promise<void> {
  await tx.update(managedMcpServers).set({
    toolCatalog,
    ...(serverInfo ? { serverInfo } : {}),
    catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
    lastCheckedAt: currentDate(),
    lastCheckError: null,
    updatedAt: currentDate(),
  }).where(sameAppConfig(app));
}

/**
 * Adds an API-key Connection. The handshake runs FIRST, with the supplied headers: a server that
 * refuses them, or cannot be reached, leaves no row behind. The App's tool catalogue is taken from
 * that handshake when the Connection becomes the default, or while the App has no catalogue yet: an
 * Agent pinned to a non-default Connection reads the App's catalogue too.
 */
export async function createManagedMcpHeaderConnection(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  /** Null or omitted: the App's name. */
  name?: string | null;
  headers: Record<string, string>;
  makeDefault?: boolean;
}, deps: { listTools?: ToolLister } = {}, closedCards?: string[]): Promise<ManagedMcpConnectionView> {
  // A new shared API-key Connection: the account routes add or replace the App's shared account.
  await assertMcpLegacyWriteAllowed(getDb(), input.serverId, "shared_connection");
  const app = await loadApp(getDb(), input.serverId, input.mcpServerId);
  assertHeaderApp(app);
  const headers = normalizeManagedMcpHeaders(input.headers);
  assertCompleteHeaderSet(headers, await requiredHeaderNames(getDb(), app));
  const checked = await handshake(deps.listTools ?? listManagedMcpTools, app.endpointUrl, headers);
  return getDb().transaction(async (tx) => {
    const locked = await loadApp(tx, input.serverId, input.mcpServerId, true);
    if (locked.configVersion !== app.configVersion || locked.endpointUrl !== app.endpointUrl || locked.authMode !== app.authMode) {
      throw new ManagedMcpServiceError("MCP server configuration changed during the handshake", "managed_mcp_config_stale");
    }
    const headerNames = Object.keys(headers).sort((left, right) => left.localeCompare(right));
    const [row] = await tx.insert(managedMcpCredentials).values({
      serverId: input.serverId,
      mcpServerId: input.mcpServerId,
      isServerDefault: false,
      name: input.name ?? locked.name,
      authKind: "headers",
      authStatus: "ready",
      encryptedHeaders: encryptManagedMcpHeaders(headers),
      headerNames,
      // The server the handshake just validated these values against.
      authorizedEndpointUrl: app.endpointUrl,
      lastCheckedAt: currentDate(),
      createdByUserId: input.userId,
      signedInByUserId: input.userId,
    }).returning();
    // Saving the key is this person's sign-in: the key acts as them (signed_in_by_user_id).
    await auditSignIn(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: row.id, actorUserId: input.userId, created: true });
    if (input.makeDefault) {
      await setServerDefaultConnection(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: row.id, userId: input.userId, via: "api_key" }, closedCards);
    }
    if (input.makeDefault || locked.toolCatalog.length === 0) await writeCatalogFromHandshake(tx, app, checked);
    const [saved] = await tx.select().from(managedMcpCredentials).where(eq(managedMcpCredentials.id, row.id));
    return (await serializeConnections(tx, input.serverId, [saved], app))[0]!;
  });
}

/**
 * Re-checks who may write, first in the write's own transaction (e.g. the actor's role under their
 * membership row lock), so a right lost during the handshake writes nothing.
 */
export type WriteAuthorizer = (tx: DatabaseExecutor) => Promise<void>;

/**
 * The account model's "connect the shared account" with an API key, on an App that has no shared
 * account and no default yet (#wg-apps-ux:#61; replacing an existing one is updateManagedMcpConnection
 * on it). The handshake runs first; then, under the App's lock, the new Connection is written as the
 * App's default (the old column, dual-write) and as its shared account, the tool list is taken from
 * the handshake, and it is audited as a sign-in. The key is never returned, logged or audited; the
 * label is the one typed, else a fixed name. Only behind `mcp_account_model` (the route's gate);
 * the caller checks the admin.
 */
export async function createMcpSharedHeaderAccount(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  headers: Record<string, string>;
  label: string;
  /** #61 round 2: another shared account, not the default (the App has one already). */
  named?: boolean;
}, deps: { listTools?: ToolLister; authorize?: WriteAuthorizer } = {}, closedCards?: string[]): Promise<{ accountId: string }> {
  const app = await loadApp(getDb(), input.serverId, input.mcpServerId);
  assertHeaderApp(app);
  const headers = normalizeManagedMcpHeaders(input.headers);
  assertCompleteHeaderSet(headers, await requiredHeaderNames(getDb(), app));
  const checked = await handshake(deps.listTools ?? listManagedMcpTools, app.endpointUrl, headers);
  return getDb().transaction(async (tx) => {
    await deps.authorize?.(tx);
    const locked = await loadApp(tx, input.serverId, input.mcpServerId, true);
    if (locked.configVersion !== app.configVersion || locked.endpointUrl !== app.endpointUrl || locked.authMode !== app.authMode) {
      throw new ManagedMcpServiceError("MCP server configuration changed during the handshake", "managed_mcp_config_stale");
    }
    const [current] = input.named ? [] : await tx.select({ id: managedMcpCredentials.id }).from(managedMcpCredentials)
      .where(and(eq(managedMcpCredentials.mcpServerId, input.mcpServerId), eq(managedMcpCredentials.isServerDefault, true)))
      .limit(1);
    if (current) throw new ManagedMcpServiceError("The App's shared account changed meanwhile; reload and try again.", "managed_mcp_config_stale");
    const [row] = await tx.insert(managedMcpCredentials).values({
      serverId: input.serverId,
      mcpServerId: input.mcpServerId,
      // A named (non-default) shared account is never the old model's default.
      ...(input.named ? { isServerDefault: false } : { isServerDefault: true }),
      name: locked.name,
      authKind: "headers",
      authStatus: "ready",
      encryptedHeaders: encryptManagedMcpHeaders(headers),
      headerNames: Object.keys(headers).sort((left, right) => left.localeCompare(right)),
      accountLabel: input.label,
      authorizedEndpointUrl: app.endpointUrl,
      lastCheckedAt: currentDate(),
      createdByUserId: input.userId,
      signedInByUserId: input.userId,
    }).returning({ id: managedMcpCredentials.id });
    if (input.named) {
      await tx.insert(managedMcpAppAccounts).values({ serverId: input.serverId, mcpServerId: input.mcpServerId, kind: "shared", connectionId: row!.id, createdByUserId: input.userId, isDefault: false });
    } else if (await adoptNewDefaultAsMcpSharedAccount(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: row!.id, userId: input.userId }) !== "adopted") {
      throw new ManagedMcpServiceError("The App's shared account changed meanwhile; reload and try again.", "managed_mcp_config_stale");
    }
    await auditSignIn(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: row!.id, actorUserId: input.userId, created: true });
    await writeCatalogFromHandshake(tx, app, checked);
    await resolveAdmittedConnectionCardsForApp(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, userId: input.userId }, closedCards);
    return { accountId: row!.id };
  });
}

/**
 * Renames a Connection and/or replaces its API-key headers. New header values are a full,
 * write-only replacement checked by a handshake before anything is written.
 */
export async function updateManagedMcpConnection(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  connectionId: string;
  name?: string;
  headers?: Record<string, string>;
}, deps: { listTools?: ToolLister; authorize?: WriteAuthorizer } = {}, closedCards?: string[]): Promise<ManagedMcpConnectionView> {
  const app = await loadApp(getDb(), input.serverId, input.mcpServerId);
  const existing = await loadConnection(getDb(), input);
  let replacement: { headers: Record<string, string>; checked: Handshake } | null = null;
  if (input.headers !== undefined) {
    assertHeaderApp(app);
    const headers = normalizeManagedMcpHeaders(input.headers);
    assertCompleteHeaderSet(headers, await requiredHeaderNames(getDb(), app));
    replacement = { headers, checked: await handshake(deps.listTools ?? listManagedMcpTools, app.endpointUrl, headers) };
  }
  return getDb().transaction(async (tx) => {
    await deps.authorize?.(tx);
    let appHasCatalog = true;
    if (replacement) {
      // Same fence as the create path: the key is stored as `ready` only for the configuration the
      // handshake ran against. A concurrent endpoint change would otherwise get a key validated for
      // the old server written as ready on the new one.
      const locked = await loadApp(tx, input.serverId, input.mcpServerId, true);
      if (locked.configVersion !== app.configVersion || locked.endpointUrl !== app.endpointUrl || locked.authMode !== app.authMode) {
        throw new ManagedMcpServiceError("MCP server configuration changed during the handshake", "managed_mcp_config_stale");
      }
      appHasCatalog = locked.toolCatalog.length > 0;
    }
    const [row] = await tx.update(managedMcpCredentials).set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(replacement ? {
        encryptedHeaders: encryptManagedMcpHeaders(replacement.headers),
        headerNames: Object.keys(replacement.headers).sort((left, right) => left.localeCompare(right)),
        authStatus: "ready" as const,
        authorizedEndpointUrl: app.endpointUrl,
        lastError: null,
        lastCheckedAt: currentDate(),
        credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
        signedInByUserId: input.userId,
      } : {}),
      updatedAt: currentDate(),
    }).where(eq(managedMcpCredentials.id, existing.id)).returning();
    if (!row) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
    if (replacement) await auditSignIn(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: row.id, actorUserId: input.userId, created: false });
    if (replacement && (row.isServerDefault || !appHasCatalog)) await writeCatalogFromHandshake(tx, app, replacement.checked);
    if (replacement) await resolveAdmittedConnectionCardsForApp(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, userId: input.userId }, closedCards);
    return (await serializeConnections(tx, input.serverId, [row], app))[0]!;
  });
}

async function loadConnection(
  db: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; connectionId: string },
): Promise<CredentialRow> {
  const [row] = await db
    .select()
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.id, input.connectionId),
      eq(managedMcpCredentials.serverId, input.serverId),
      eq(managedMcpCredentials.mcpServerId, input.mcpServerId),
    ))
    .limit(1);
  if (!row) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  return row;
}

/* ------------------------------------------------------------------ server default: impact */

export interface ManagedMcpDefaultImpact {
  currentDefaultConnectionId: string | null;
  /** Agents that follow the default and would switch Connection if this one became the default. */
  agentsChangingNow: number;
  agentsTotal: number;
  /** Agents following the default, whichever Connection it is. */
  agentsFollowingDefault: number;
  pinnedUnchanged: number;
  offUnchanged: number;
  futureAgentsInherit: true;
}

/**
 * What changing the App's server default to `connectionId` (null: no default) would affect. An Agent
 * with no assignment row follows the default, as does an enabled row in `default` mode; pinned and
 * switched-off Agents are not affected.
 */
export async function describeManagedMcpDefaultImpact(input: {
  serverId: string;
  mcpServerId: string;
  connectionId: string | null;
}): Promise<ManagedMcpDefaultImpact> {
  const db = getDb();
  const app = await loadApp(db, input.serverId, input.mcpServerId);
  const connections = await db
    .select({ id: managedMcpCredentials.id, isServerDefault: managedMcpCredentials.isServerDefault })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.serverId, input.serverId), eq(managedMcpCredentials.mcpServerId, input.mcpServerId)));
  if (input.connectionId !== null && !connections.some((connection) => connection.id === input.connectionId)) {
    throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  }
  const currentDefaultConnectionId = connections.find((connection) => connection.isServerDefault)?.id ?? null;
  const rows = await db
    .select({
      agentId: agents.id,
      enabled: managedMcpAssignments.enabled,
      connectionMode: managedMcpAssignments.connectionMode,
      creatorType: agents.creatorType,
      creatorId: agents.creatorId,
    })
    .from(agents)
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.agentId, agents.id),
      eq(managedMcpAssignments.mcpServerId, input.mcpServerId),
    ))
    .where(and(eq(agents.serverId, input.serverId), isNull(agents.deletedAt)));
  let following = 0;
  let pinned = 0;
  let off = 0;
  for (const row of rows) {
    // An Agent without the App (revoked, or never granted) is unaffected by the default, like one switched off.
    // So is one that has it only through a member's personal grant: it never falls back to the default
    // (`admitManagedMcpCall`), so only the admin layer's grant is asked here.
    const assignment = row.enabled === null ? null : { enabled: row.enabled };
    if (!mcpAgentGrantAllows(mcpAgentGrant(assignment, mcpAutoGrantCoversAgent(app, row), false))) off += 1;
    else if (row.connectionMode === "pinned") pinned += 1;
    else following += 1;
  }
  return {
    currentDefaultConnectionId,
    agentsChangingNow: input.connectionId === currentDefaultConnectionId ? 0 : following,
    agentsTotal: rows.length,
    agentsFollowingDefault: following,
    pinnedUnchanged: pinned,
    offUnchanged: off,
    futureAgentsInherit: true,
  };
}
