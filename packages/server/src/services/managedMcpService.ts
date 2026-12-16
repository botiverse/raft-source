import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  currentDate,
  MANAGED_MCP_TRANSPORT,
  flattenManagedMcpPromptText,
  formatManagedMcpAccountLabel,
  formatManagedMcpPromptName,
  formatManagedMcpRuntimeToolName,
  formatManagedMcpWhoCanConnect,
  type ManagedMcpAgentAccount,
  type ManagedMcpAgentAccountView,
  type ManagedMcpAgentCatalogResponse,
  type ManagedMcpAgentConnectionView,
  type ManagedMcpAgentGrant,
  type ManagedMcpAuthMode,
  type ManagedMcpCallRequest,
  type ManagedMcpCallResult,
  type ManagedMcpCredentialPatch,
  type ManagedMcpProvider,
  type ManagedMcpRuntimeApp,
  type ManagedMcpRuntimeSnapshot,
  type ManagedMcpRuntimeTool,
  type ManagedMcpServerView,
  type ManagedMcpToolCatalogEntry,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  actionCards,
  agents,
  integrationAuditEvents,
  managedMcpAppExclusions,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpOAuthAttempts,
  managedMcpPersonalGrants,
  managedMcpServers,
  serverMembers,
  users,
} from "../db/schema";
import {
  decryptManagedMcpHeaders,
  encryptManagedMcpHeaders,
  normalizeManagedMcpHeaders,
} from "./managedMcpCredentialService";
import {
  callManagedMcpTool,
  callManagedMcpOAuthTool,
  listManagedMcpOAuthTools,
  listManagedMcpTools,
  type McpServerInfoObserver,
  ManagedMcpGatewayError,
  validateManagedMcpEndpoint,
} from "./managedMcpGateway";
import type { McpStoredServerInfo } from "./managedMcpServerSuggestion";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { actorHasServerCapabilityInServer } from "../lib/actorPermissions";
import { connectionAudienceMatches } from "./managedMcpConnectionAudience";
import { mcpAgentGrant, mcpAgentGrantAllows, mcpAutoGrantCoversAgent } from "./managedMcpAgentGrant";
import {
  postgresConstraintName,
  postgresErrorCode,
  resolveOpenMcpConnectionCard,
} from "./managedMcpConnectionCardService";
import {
  LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES,
  ManagedMcpOAuthError,
  VOIDED_MANAGED_MCP_OAUTH_ATTEMPT,
  restoreReadableManagedMcpSignIns,
  withManagedMcpOAuth,
} from "./managedMcpOAuthService";
import { findActiveMcpAppTemplate, listMcpAppTemplates } from "./mcpAppTemplates";
// Cyclic on purpose (the inventory reads this module's catalogue); used only inside functions.
import { listAgentMcpAppsForIntegrationInventory } from "./managedMcpIntegrationInventory";
import { mcpPersonalAccountsEnabled } from "./managedMcpPersonalAccounts";
import { allowedMcpTools, effectiveMcpToolCatalog } from "./managedMcpAccountTools";
import { adoptNewDefaultAsMcpSharedAccount, loadMcpAccountModelIds, loadMcpAccountModelPair, mcpAccountModelEnabled, MCP_LEGACY_WRITE_MESSAGES, resolveMcpAppAccount, type McpAccountModelRows, type McpLegacyWrite } from "./managedMcpAccountModel";
import { assertMcpAppNameAllowed } from "./managedMcpAppName";
import type { McpAccountInUseFacts } from "./managedMcpPersonalGrantRules";
import { liveUserDisplayName } from "./managedMcpSignedInBy";
import { connectionNeedsSignInAgain, notifyMcpConnectionNeedsSignIn, type McpSignInNoticeResult } from "./managedMcpSignInNotice";
import { visibleManagedMcpAccountLabel } from "./managedMcpAccountLabel";

export class ManagedMcpServiceError extends Error {
  constructor(
    message: string,
    readonly code:
      | "managed_mcp_agent_not_found"
      | "managed_mcp_server_not_found"
      // Also the answer for "exists, but belongs to another App". Deliberately indistinguishable;
      // see `resolveAssignmentBinding`.
      | "managed_mcp_connection_not_found"
      // The Connection exists in this App but cannot be pinned: it is a member's personal account
      // (403; see `resolveAssignmentBinding`).
      | "managed_mcp_connection_not_usable"
      // Changing which shared Connection an Agent uses (pin, or back to the default) is an admin's
      // (`manageExternalAuth`) decision (403).
      | "managed_mcp_pin_forbidden"
      // RFC 087 (managedMcpPersonalAccounts.ts, managedMcpAccountsService.ts): the Server flag
      // `mcp_personal_accounts` is off (409); the App doesn't let members connect (403); the person
      // is not a member who may own one (403); a personal Connection of an API-key App (400).
      | "managed_mcp_personal_accounts_off"
      | "managed_mcp_members_cannot_connect"
      | "managed_mcp_personal_not_member"
      | "managed_mcp_personal_oauth_only"
      // Choosing a Connection's agents, or deleting it, by someone it is not theirs to manage (403).
      | "managed_mcp_connection_forbidden"
      // A request a Connection's kind does not take, e.g. `allAgents` for a personal one (400).
      | "managed_mcp_connection_request_invalid"
      | "managed_mcp_assignment_not_found"
      | "managed_mcp_assignment_stale"
      | "managed_mcp_config_stale"
      | "managed_mcp_server_disabled"
      | "managed_mcp_auth_invalid"
      | "managed_mcp_tool_not_allowed"
      // A human switched this App off for this Agent. Not a Connection problem: no card.
      | "managed_mcp_app_off"
      | "managed_mcp_login_required"
      // A Connection must supply exactly the App's header names (400).
      | "managed_mcp_headers_incomplete"
      // An App with no recorded header names and no Connection to take them from (409).
      | "managed_mcp_header_names_unset"
      // The App uses no credentials, so it has no Connections.
      | "managed_mcp_connection_not_needed"
      | "managed_mcp_template_not_found"
      // A recommended App's endpoint and auth kind belong to Raft (409).
      | "managed_mcp_template_field_locked"
      // A PATCH key for a section an MCP App does not have (400).
      | "managed_mcp_app_section_not_supported"
      | "managed_mcp_app_invalid"
      | "managed_mcp_app_name_taken"
      // Using the server's own icon as the App's logo: it suggested none, or it is not a usable image (409).
      | "managed_mcp_server_icon_unavailable"
      // #wg-apps-ux:#61: the Server reads the MCP account model (`mcp_account_model` on), so an old
      // write of who-uses-what (an assignment's on/off, a pin, the server default, the vouch, a new
      // shared Connection) would change nothing anyone reads: refused instead (409,
      // assertMcpLegacyWriteAllowed). The account routes answer 404 while the flag is off.
      | "managed_mcp_legacy_write_retired"
      | "managed_mcp_account_model_off"
      | "managed_mcp_default_account_has_no_list"
      // The account model: the person already has their own account on this App (sign it in again instead).
      | "managed_mcp_account_exists"
      // One Agent's exclusion (#wg-apps-ux:#61, Tenny 3d5aedcd): there is none to remove (404); its
      // creator removing an admin's (403).
      | "managed_mcp_exclusion_not_found"
      | "managed_mcp_exclusion_forbidden",
    /**
     * The message is already worded for the agent (it says what to do next), so the agent API sends
     * it as is rather than the generic text for its code (`managedMcpAgentErrors`).
     */
    readonly agentFacing = false,
  ) {
    super(message);
    this.name = "ManagedMcpServiceError";
  }

  /** The App tool this refusal is about, when it is not the tool the agent called (`call_tool`). */
  toolName?: string;
  /**
   * The App a refusal is about when the call named the Raft Apps tools (`RAFT_APPS_MCP_SERVER_ID`)
   * rather than the App itself, so the route raises the Connect card for that App.
   */
  app?: { id: string; configVersion: number };
  /**
   * A `login_required` that only the owner of the Agent's personal account can resolve (signing it
   * in again): the route raises no Connect card for it, since nobody pressing one could fix it.
   */
  waitsOnPersonalOwner?: boolean;
}

/**
 * Refuses an old write while the Server reads the account model (every old writer of an assignment's
 * `enabled`, a pin, `is_server_default`, the vouch or a new shared Connection calls it first;
 * `src/test/mcpLegacyAccessWriters.structure.test.ts` lists them) (`mcp_account_model`): it would
 * otherwise succeed and change nothing (#wg-apps-ux:#61, Warden 2579a6e5, Tenny 98b0a85e). Read on
 * the caller's executor, so a write in a transaction sees the flag as that transaction does.
 */
export async function assertMcpLegacyWriteAllowed(executor: DatabaseExecutor, serverId: string, write: McpLegacyWrite): Promise<void> {
  if (await mcpAccountModelEnabled(serverId, executor)) {
    throw new ManagedMcpServiceError(MCP_LEGACY_WRITE_MESSAGES[write], "managed_mcp_legacy_write_retired");
  }
}

/**
 * An old path made the App's first server-default Connection (an App created with its credential, an
 * edit that adds one): under the account model it is the App's shared account
 * (adoptNewDefaultAsMcpSharedAccount); a second shared Connection nobody reads is refused.
 */
export async function adoptNewDefaultAsMcpSharedAccountOrRefuse(
  tx: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; connectionId: string; userId: string | null },
): Promise<void> {
  if (await adoptNewDefaultAsMcpSharedAccount(tx, input) === "has_shared_account") {
    throw new ManagedMcpServiceError(MCP_LEGACY_WRITE_MESSAGES.shared_connection, "managed_mcp_legacy_write_retired");
  }
}

/**
 * App names are unique per Raft server (`idx_managed_mcp_servers_server_name`). The services check
 * first for a friendly answer, but two concurrent writes can both pass that check; the loser hits
 * the index and must get the same 409, not a 500.
 */
export function rethrowIfMcpAppNameTaken(error: unknown): never {
  if (postgresErrorCode(error) === "23505" && postgresConstraintName(error) === "idx_managed_mcp_servers_server_name") {
    throw new ManagedMcpServiceError("An MCP App with this name already exists", "managed_mcp_app_name_taken");
  }
  throw error;
}

/** The legacy `recommendations` field, filled from the recommended-App templates it predates. */
async function legacyRecommendations(): Promise<ManagedMcpAgentCatalogResponse["recommendations"]> {
  return (await listMcpAppTemplates())
    .filter((template) => template.authKind === "oauth" && (template.key === "notion" || template.key === "linear"))
    .map((template) => ({
      id: template.key,
      name: template.name,
      description: template.description,
      provider: template.key as "notion" | "linear",
      authMode: "oauth" as const,
      endpointUrl: template.endpointUrl,
      credentialHeaderNames: [],
    }));
}

type ServerRow = typeof managedMcpServers.$inferSelect;
type AssignmentRow = typeof managedMcpAssignments.$inferSelect;
type CredentialRow = typeof managedMcpCredentials.$inferSelect;
type UsageRow = {
  invocationCount: number;
  lastInvokedAt: Date;
  lastToolName: string;
};

/**
 * The Connection columns admission and the catalogue read. Never the encrypted secrets: a reader
 * that only needs "is there one" gets `hasSecret`.
 */
export type ConnectionFacts = Pick<CredentialRow, "id" | "mcpServerId" | "isServerDefault" | "ownerKind" | "authStatus" | "name" | "authorizedEndpointUrl" | "headerNames">;

/** `ConnectionFacts` as select columns. */
export const connectionFactColumns = {
  id: managedMcpCredentials.id,
  mcpServerId: managedMcpCredentials.mcpServerId,
  isServerDefault: managedMcpCredentials.isServerDefault,
  ownerKind: managedMcpCredentials.ownerKind,
  authStatus: managedMcpCredentials.authStatus,
  name: managedMcpCredentials.name,
  authorizedEndpointUrl: managedMcpCredentials.authorizedEndpointUrl,
  headerNames: managedMcpCredentials.headerNames,
};

/**
 * A personal grant as admission reads it (RFC 087 §5): the Connection a member gave the Agent, and
 * whether that member may still act on this Server (a member or above, not a guest, account not
 * retired). Read in the same query as the grant, so no caller looks membership up per Agent or App.
 */
export interface McpPersonalGrantFacts<C extends ConnectionFacts = ConnectionFacts> {
  connection: C;
  ownerIsMember: boolean;
  /** The owning member's Raft handle (`users.name`), for agent-facing `account.authorizedBy` (RFC 087 §8). */
  ownerHandle?: string | null;
  /** Provider account label on the personal Connection (projected on `agentConnection.account`). */
  accountLabel?: string | null;
  /** Owning user id on the personal Connection. */
  ownerUserId?: string | null;
  /** Live display name of the personal owner (`null` when retired or absent). */
  ownerDisplayName?: string | null;
}

const personalOwnerIsMember = sql<boolean>`exists (
  select 1 from ${serverMembers} join ${users} on ${users.id} = ${serverMembers.userId}
   where ${serverMembers.serverId} = ${managedMcpCredentials.serverId}
     and ${serverMembers.userId} = ${managedMcpCredentials.ownerUserId}
     and ${serverMembers.role} <> 'guest'
     and ${users.retiredAt} is null
)`;

/**
 * The personal grants on this Server, of one Agent or of one App, with their Connection's facts:
 * one query whatever the number of Agents and Apps.
 */
export async function loadPersonalGrants(
  executor: DatabaseExecutor,
  serverId: string,
  /** One Agent, one App, or (`{}`: the account-model backfill and diff) the whole Server. */
  scope: { agentId: string; mcpServerId?: undefined } | { agentId?: undefined; mcpServerId: string } | { agentId?: undefined; mcpServerId?: undefined },
): Promise<Array<McpPersonalGrantFacts & { agentId: string; mcpServerId: string }>> {
  const rows = await executor
    .select({
      agentId: managedMcpPersonalGrants.agentId,
      mcpServerId: managedMcpPersonalGrants.mcpServerId,
      connection: connectionFactColumns,
      ownerIsMember: personalOwnerIsMember,
      ownerHandle: users.name,
      accountLabel: managedMcpCredentials.accountLabel,
      ownerUserId: managedMcpCredentials.ownerUserId,
      ownerDisplayName: users.displayName,
      ownerRetiredAt: users.retiredAt,
    })
    .from(managedMcpPersonalGrants)
    .innerJoin(managedMcpCredentials, eq(managedMcpCredentials.id, managedMcpPersonalGrants.connectionId))
    .leftJoin(users, eq(users.id, managedMcpCredentials.ownerUserId))
    .where(and(
      eq(managedMcpPersonalGrants.serverId, serverId),
      scope.agentId !== undefined
        ? eq(managedMcpPersonalGrants.agentId, scope.agentId)
        : scope.mcpServerId !== undefined ? eq(managedMcpPersonalGrants.mcpServerId, scope.mcpServerId) : undefined,
    ));
  return rows.map(({ ownerRetiredAt, ownerDisplayName, ...row }) => ({
    ...row,
    ownerIsMember: row.ownerIsMember === true,
    ownerDisplayName: row.ownerUserId
      ? liveUserDisplayName({ name: row.ownerHandle, displayName: ownerDisplayName, retiredAt: ownerRetiredAt })
      : null,
  }));
}

/**
 * Which of these MCP Apps the Agent has now, by the call path's grant rule (mcpAgentGrant: an
 * explicit off, the automatic grant, a person's grant or a member's personal grant). Read before an
 * assignment write so a revoke is told only when it took the App away (notifyAgentAccessRevoked).
 */
export async function mcpAppsAgentHas(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(mcpServerIds)];
  if (ids.length === 0) return new Set();
  const [agent] = await executor
    .select({ creatorType: agents.creatorType, creatorId: agents.creatorId })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId)))
    .limit(1);
  if (!agent) return new Set();
  const [apps, assignments, grants] = await Promise.all([
    executor
      .select({ id: managedMcpServers.id, authMode: managedMcpServers.authMode, createdByUserId: managedMcpServers.createdByUserId, serverVouchedAt: managedMcpServers.serverVouchedAt })
      .from(managedMcpServers)
      .where(and(eq(managedMcpServers.serverId, serverId), inArray(managedMcpServers.id, ids))),
    executor
      .select({ mcpServerId: managedMcpAssignments.mcpServerId, enabled: managedMcpAssignments.enabled })
      .from(managedMcpAssignments)
      .where(and(eq(managedMcpAssignments.serverId, serverId), eq(managedMcpAssignments.agentId, agentId), inArray(managedMcpAssignments.mcpServerId, ids))),
    loadPersonalGrants(executor, serverId, { agentId }),
  ]);
  const assignmentOf = new Map(assignments.map((row) => [row.mcpServerId, row]));
  const personalOf = new Map(grants.map((grant) => [grant.mcpServerId, grant]));
  const has = new Set<string>();
  for (const app of apps) {
    const personal = app.authMode !== "none" && personalOf.get(app.id)?.ownerIsMember === true;
    if (mcpAgentGrantAllows(mcpAgentGrant(assignmentOf.get(app.id) ?? null, mcpAutoGrantCoversAgent(app, agent), personal))) has.add(app.id);
  }
  return has;
}

type CredentialSummary = Pick<CredentialRow, "headerNames"> & (
  | Pick<CredentialRow, "encryptedHeaders" | "encryptedOAuth">
  | { hasSecret: boolean }
);

/** Display an endpoint without components that may contain credentials. */
export function publicManagedMcpEndpoint(endpointUrl: string): string {
  try {
    const url = new URL(endpointUrl);
    if (url.protocol !== "https:" || !url.hostname) return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // Legacy data may not be a URL. An empty display is safer than returning
    // the raw value or failing the entire App list.
    return "";
  }
}

function serializeServer(
  row: ServerRow,
  assignment: AssignmentRow | null,
  credential: CredentialSummary | null,
  usage: UsageRow | null = null,
): ManagedMcpServerView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    provider: row.provider,
    authMode: row.authMode,
    oauthStatus: row.oauthStatus,
    transport: MANAGED_MCP_TRANSPORT,
    endpointUrl: publicManagedMcpEndpoint(row.endpointUrl),
    enabled: row.enabled,
    configVersion: row.configVersion,
    catalogVersion: row.catalogVersion,
    toolCatalog: row.toolCatalog,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastCheckError: row.lastCheckError,
    credentialHeaderNames: credential?.headerNames ?? [],
    // Canonicalised here rather than through a shared helper with the new path: if both sides
    // called one function, the parity comparison for this field would be an identity and the
    // case/sort-drift tooth could never fail.
    requiredCredentialHeaderNames: [...new Set(row.requiredHeaderNames ?? [])]
      .sort((left, right) => left.localeCompare(right)),
    hasCredentials: credential === null
      ? false
      : "hasSecret" in credential ? credential.hasSecret : Boolean(credential.encryptedHeaders || credential.encryptedOAuth),
    assignment: assignment ? {
      enabled: assignment.enabled,
      allowedTools: assignment.allowedTools,
      version: assignment.assignmentVersion,
      hasBoundConnection: assignment.boundConnectionId !== null,
    } : null,
    usage: usage ? {
      invocationCount: usage.invocationCount,
      lastInvokedAt: usage.lastInvokedAt.toISOString(),
      lastToolName: usage.lastToolName,
    } : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function requireAgent(serverId: string, agentId: string, db: DatabaseExecutor = getDb()) {
  const [agent] = await db
    .select({ id: agents.id, creatorType: agents.creatorType, creatorId: agents.creatorId })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId)))
    .limit(1);
  if (!agent) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
  return agent;
}

async function loadServer(serverId: string, mcpServerId: string, db: DatabaseExecutor = getDb()): Promise<ServerRow> {
  const [row] = await db
    .select()
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, mcpServerId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!row) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  return row;
}

/**
 * Every column of a new server-default Connection, written explicitly. The table's defaults
 * (`is_server_default = true`, `auth_status = 'ready'`) exist only so that rows an older binary
 * inserts during a rolling deploy keep today's meaning; new code must not lean on them.
 */
function newConnectionFields(input: { authMode: "oauth" | "headers"; name: string; userId: string | null }) {
  return {
    isServerDefault: true,
    name: input.name,
    authKind: input.authMode,
    authStatus: input.authMode === "oauth" ? "needs_auth" as const : "ready" as const,
    createdByUserId: input.userId,
  };
}

/**
 * The App's server-default Connection: what an Agent in `default` mode uses, and what App-level
 * flows (catalogue refresh, the original single-credential edit and test paths, the catalogue view)
 * mean by "this MCP server's credential". At most one exists per App
 * (`idx_managed_mcp_credentials_default`). An App can have further Connections that are only used
 * by Agents explicitly granted them.
 */
async function loadDefaultConnection(serverId: string, mcpServerId: string, db: DatabaseExecutor = getDb()): Promise<CredentialRow | null> {
  const [row] = await db
    .select()
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.serverId, serverId),
      eq(managedMcpCredentials.mcpServerId, mcpServerId),
      eq(managedMcpCredentials.isServerDefault, true),
    ))
    .limit(1);
  return row ?? null;
}

/**
 * The API key the App's own check sends: the default's, else (no default) the oldest ready shared
 * one still valid for this address, so an App whose keys are only pinned to Agents can be checked.
 */
async function loadCatalogHeaderConnection(server: ServerRow, defaultConnection: CredentialRow | null): Promise<CredentialRow | null> {
  if (defaultConnection || server.authMode !== "headers") return defaultConnection;
  const shared = await getDb()
    .select()
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.serverId, server.serverId),
      eq(managedMcpCredentials.mcpServerId, server.id),
      eq(managedMcpCredentials.ownerKind, "shared"),
      eq(managedMcpCredentials.authKind, "headers"),
      eq(managedMcpCredentials.authStatus, "ready"),
    ))
    .orderBy(asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id));
  return shared.find((row) => connectionAudienceMatches(row, server)) ?? null;
}

function prepareHeaders(headers: Record<string, string>): Pick<CredentialRow, "encryptedHeaders" | "headerNames"> {
  const normalized = normalizeManagedMcpHeaders(headers);
  const headerNames = Object.keys(normalized).sort((left, right) => left.localeCompare(right));
  return {
    encryptedHeaders: headerNames.length > 0 ? encryptManagedMcpHeaders(normalized) : null,
    headerNames,
  };
}

function applyHeaderPatch(
  currentHeaders: Record<string, string>,
  patch: ManagedMcpCredentialPatch,
): Record<string, string> {
  if (!Array.isArray(patch.removeHeaderNames) || patch.removeHeaderNames.length > 64) {
    throw new ManagedMcpServiceError("Credential header patch is invalid", "managed_mcp_auth_invalid");
  }
  const removals = new Set(patch.removeHeaderNames.map((name) => {
    if (typeof name !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u.test(name.trim())) {
      throw new ManagedMcpServiceError("Credential header patch is invalid", "managed_mcp_auth_invalid");
    }
    return name.trim().toLowerCase();
  }));
  const result = Object.fromEntries(Object.entries(currentHeaders).filter(([name]) => !removals.has(name.toLowerCase())));
  const upserts = normalizeManagedMcpHeaders(patch.upsertHeaders);
  for (const [name, value] of Object.entries(upserts)) {
    for (const existingName of Object.keys(result)) {
      if (existingName.toLowerCase() === name.toLowerCase()) delete result[existingName];
    }
    result[name] = value;
  }
  return result;
}

function headersEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const normalizeEntries = (headers: Record<string, string>) => Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([leftName], [rightName]) => leftName.localeCompare(rightName));
  return JSON.stringify(normalizeEntries(left)) === JSON.stringify(normalizeEntries(right));
}

function endpointOrigin(endpointUrl: string): string {
  return validateManagedMcpEndpoint(endpointUrl).origin;
}

export function validateManagedMcpConfiguredEndpoint(raw: string): URL {
  const url = validateManagedMcpEndpoint(raw);
  if (url.search) {
    throw new ManagedMcpGatewayError(
      "MCP endpoint query parameters are not allowed; use encrypted credential headers",
      "managed_mcp_endpoint_invalid",
    );
  }
  return url;
}

function patchExplicitlyReplacesStoredHeaders(
  currentHeaders: Record<string, string>,
  patch: ManagedMcpCredentialPatch,
): boolean {
  const upsertedNames = new Set(
    Object.keys(normalizeManagedMcpHeaders(patch.upsertHeaders)).map((name) => name.toLowerCase()),
  );
  const removedNames = new Set(patch.removeHeaderNames.map((name) => name.trim().toLowerCase()));
  return Object.keys(currentHeaders).every((name) => {
    const normalizedName = name.toLowerCase();
    return upsertedNames.has(normalizedName) || removedNames.has(normalizedName);
  });
}

function assertNoImplicitCrossOriginHeaderReuse(input: {
  previousEndpointUrl: string;
  nextEndpointUrl: string;
  currentHeaders: Record<string, string>;
  replacementHeaders?: Record<string, string>;
  credentialPatch?: ManagedMcpCredentialPatch;
}): void {
  if (
    endpointOrigin(input.previousEndpointUrl) === endpointOrigin(input.nextEndpointUrl)
    || input.replacementHeaders !== undefined
    || Object.keys(input.currentHeaders).length === 0
    || (input.credentialPatch !== undefined
      && patchExplicitlyReplacesStoredHeaders(input.currentHeaders, input.credentialPatch))
  ) return;
  throw new ManagedMcpServiceError(
    "Credential headers cannot be reused across endpoint origins; provide every header value again",
    "managed_mcp_auth_invalid",
  );
}

async function normalizeConnection(input: {
  provider: ManagedMcpProvider;
  authMode: ManagedMcpAuthMode;
  endpointUrl: string;
  headers?: Record<string, string>;
}): Promise<{ endpointUrl: string; preparedHeaders: Pick<CredentialRow, "encryptedHeaders" | "headerNames"> | null }> {
  if (input.provider !== "custom" && input.authMode !== "oauth") {
    throw new ManagedMcpServiceError("Notion and Linear connections require OAuth", "managed_mcp_auth_invalid");
  }
  const managedTemplate = input.provider === "custom" ? null : await findActiveMcpAppTemplate(input.provider);
  if (input.provider !== "custom" && !managedTemplate) {
    // Retired/unknown managed provider: refuse creation outright rather than silently treating it
    // as a free endpoint. Existing Apps of that provider are unaffected (logo/detail lookups use
    // the retired-tolerant findMcpAppTemplate).
    throw new ManagedMcpServiceError("MCP App template not found", "managed_mcp_template_not_found");
  }
  const fixedEndpoint = managedTemplate?.endpointUrl;
  const endpointUrl = validateManagedMcpConfiguredEndpoint(input.endpointUrl).toString();
  if (fixedEndpoint && endpointUrl !== fixedEndpoint) {
    throw new ManagedMcpServiceError("Managed provider endpoint cannot be changed", "managed_mcp_auth_invalid");
  }
  if (input.authMode === "oauth" && input.headers !== undefined && Object.keys(input.headers).length > 0) {
    throw new ManagedMcpServiceError("OAuth connections cannot also use credential headers", "managed_mcp_auth_invalid");
  }
  if (input.authMode === "none" && input.headers !== undefined && Object.keys(input.headers).length > 0) {
    throw new ManagedMcpServiceError("Unauthenticated connections cannot include credential headers", "managed_mcp_auth_invalid");
  }
  return {
    endpointUrl: fixedEndpoint ?? endpointUrl,
    preparedHeaders: input.authMode === "headers" && input.headers !== undefined ? prepareHeaders(input.headers) : null,
  };
}

/** Where an App came from. A NULL `source_kind` is a row older than MCP Apps: a named provider is a template. */
export function mcpAppSourceKind(app: Pick<ServerRow, "sourceKind" | "provider">): "url" | "template" {
  return app.sourceKind ?? (app.provider !== "custom" ? "template" : "url");
}

/**
 * A recommended App's endpoint and auth kind belong to Raft. Enforced for EVERY write path (the
 * MCP App PATCH and the original `PATCH /servers/:id`), so neither can move a template App.
 */
export function assertTemplateFieldsUnchanged(
  app: ServerRow,
  next: { provider: ManagedMcpProvider; authMode: ManagedMcpAuthMode; endpointUrl: string },
): void {
  if (mcpAppSourceKind(app) !== "template") return;
  if (next.provider !== app.provider || next.authMode !== app.authMode || next.endpointUrl !== app.endpointUrl) {
    throw new ManagedMcpServiceError("A recommended App's server and sign-in are maintained by Raft", "managed_mcp_template_field_locked");
  }
}

/** Profile fields a caller may write in the same statement as an endpoint / auth change. */
export type McpAppRowValues = Partial<Pick<ServerRow, "name" | "description" | "enabled" | "homepageUrl" | "category" | "whenToUse" | "requiredHeaderNames" | "updatedByUserId">>;

/**
 * The ONE implementation of "this App now talks to a different server, or signs in differently".
 * Both PATCH routes call it, so the rules cannot drift between them:
 *
 *   - the App row is locked and must still be the configuration the caller validated against
 *   - catalogue, health, server info and auth probe describe the old server: all cleared
 *   - config and catalogue versions are bumped; pending sign-ins are failed
 *   - EVERY Connection (not only the default) loses its OAuth tokens: they are bound to the server
 *   - a new origin, or a new auth kind, also clears every Connection's API-key values and marks it
 *     `needs_auth`, so a key is never sent to a host it was not entered for
 *   - auth kind `none`: the App has no Connections; pins go back to "follow the default"
 *
 * `authorized_endpoint_url` is left as it was: a cleared Connection is re-stamped when it is
 * signed in or validated again, and until then a stale stamp is one more reason it is refused.
 */
async function lockServerConfigUnchanged(tx: DatabaseExecutor, current: ServerRow): Promise<void> {
  const [locked] = await tx
    .select({
      configVersion: managedMcpServers.configVersion,
      endpointUrl: managedMcpServers.endpointUrl,
      authMode: managedMcpServers.authMode,
    })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, current.id), eq(managedMcpServers.serverId, current.serverId)))
    .for("update");
  if (!locked) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  if (locked.configVersion !== current.configVersion
    || locked.endpointUrl !== current.endpointUrl
    || locked.authMode !== current.authMode) {
    throw new ManagedMcpServiceError("MCP server configuration changed; reload and try again", "managed_mcp_config_stale");
  }
}

export async function applyMcpAppServerChange(
  tx: DatabaseExecutor,
  current: ServerRow,
  next: { endpointUrl: string; authMode: ManagedMcpAuthMode; provider: ManagedMcpProvider },
  appValues: McpAppRowValues = {},
): Promise<ServerRow> {
  const [locked] = await tx
    .select({ configVersion: managedMcpServers.configVersion })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, current.id), eq(managedMcpServers.serverId, current.serverId)))
    .for("update");
  if (!locked) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  if (locked.configVersion !== current.configVersion) {
    throw new ManagedMcpServiceError("MCP server configuration changed; reload and try again", "managed_mcp_config_stale");
  }
  const [row] = await tx.update(managedMcpServers).set({
    ...appValues,
    endpointUrl: next.endpointUrl,
    authMode: next.authMode,
    provider: next.provider,
    oauthStatus: next.authMode === "oauth" ? "disconnected" : "connected",
    toolCatalog: [],
    catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
    configVersion: sql`${managedMcpServers.configVersion} + 1`,
    lastCheckedAt: null,
    lastCheckError: null,
    serverInfo: null,
    authProbe: null,
    updatedAt: currentDate(),
  }).where(eq(managedMcpServers.id, current.id)).returning();
  // Including a desktop app sign-in waiting for the app (#proj-desktop:#63): its held code was
  // issued for the old endpoint.
  await tx.update(managedMcpOAuthAttempts).set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT).where(and(
    eq(managedMcpOAuthAttempts.serverId, current.serverId),
    eq(managedMcpOAuthAttempts.mcpServerId, current.id),
    inArray(managedMcpOAuthAttempts.status, LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES),
  ));
  if (next.authMode === "none") {
    // An App that needs no credential has no Connections. Its pins go back to "follow the default"
    // in the same transaction: left alone they would sit pinned to nothing, and if the App later
    // needed credentials again those Agents would stay refused with no visible reason.
    await tx.update(managedMcpAssignments)
      .set({ connectionMode: "default", boundConnectionId: null, updatedAt: currentDate() })
      .where(and(
        eq(managedMcpAssignments.serverId, current.serverId),
        eq(managedMcpAssignments.mcpServerId, current.id),
        eq(managedMcpAssignments.connectionMode, "pinned"),
      ));
    await tx.delete(managedMcpCredentials).where(eq(managedMcpCredentials.mcpServerId, current.id));
    return row;
  }
  const authChanged = next.authMode !== current.authMode;
  const keepKeys = next.authMode === "headers"
    && !authChanged
    && endpointOrigin(current.endpointUrl) === endpointOrigin(next.endpointUrl);
  await tx.update(managedMcpCredentials).set({
    encryptedOAuth: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    // A personal account's own tool list was the old endpoint's (the App's is reset above).
    toolCatalog: null,
    authKind: next.authMode,
    ...(keepKeys ? {} : {
      encryptedHeaders: null,
      authStatus: "needs_auth" as const,
      // The secret is gone, so the Connection acts as nobody until someone signs it in again.
      signedInByUserId: null,
      // The names stay for the same auth kind, so the UI can ask for the values again.
      ...(authChanged ? { headerNames: [] } : {}),
    }),
    credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
    updatedAt: currentDate(),
  }).where(and(eq(managedMcpCredentials.serverId, current.serverId), eq(managedMcpCredentials.mcpServerId, current.id)));
  return row;
}

/** The Agent's assignment row for this App before a write, if any. */
async function currentAssignment(
  db: DatabaseExecutor,
  input: { agentId: string; mcpServerId: string },
): Promise<AssignmentRow | null> {
  const [current] = await db
    .select()
    .from(managedMcpAssignments)
    .where(and(eq(managedMcpAssignments.agentId, input.agentId), eq(managedMcpAssignments.mcpServerId, input.mcpServerId)))
    .limit(1);
  return current ?? null;
}

/**
 * How this Agent uses one App right now: its mode and what a call would get, judged by
 * `admitManagedMcpCall` (the call path's rule) from the Connections already loaded.
 * See `ManagedMcpAgentConnectionView`.
 */
function agentConnectionView(
  server: ServerRow,
  assignment: AssignmentRow | null,
  connections: { byId: Map<string, ConnectionFacts>; defaultConnection: ConnectionFacts | null },
  includeConnectionName: boolean,
  autoGranted: boolean,
  personalGrant: McpPersonalGrantFacts | null,
  accountContext?: {
    includeAccount: boolean;
    viewer?: { userId: string; role: "server_manager" | "agent_manager" | "observer" };
    accountLabelById: Map<string, string | null>;
  },
): ManagedMcpAgentConnectionView {
  // The call path's decision, from the rows this catalogue already loaded.
  const decision = admitFromRows({
    server,
    assignment,
    autoGranted,
    personalGrant,
    boundCredential: assignment?.boundConnectionId ? connections.byId.get(assignment.boundConnectionId) ?? null : null,
    defaultCredential: connections.defaultConnection,
  });
  const mode = !mcpAgentGrantAllows(decision.grant) ? "off" : assignment?.connectionMode === "pinned" ? "pinned" : "default";
  const status = decision.block?.code === "managed_mcp_server_disabled"
    ? "disabled"
    : decision.connection.allowed
      ? "ready"
      : decision.used?.authStatus === "expired" ? "authorization_expired" : "login_required";
  // As the call path judges a pin (`admitFromRows`): this App's own shared Connection.
  // `connections.byId` spans the whole server, so another App's Connection is checked out here too.
  const bound = assignment?.boundConnectionId ? connections.byId.get(assignment.boundConnectionId) ?? null : null;
  const connectionMissing = mode === "pinned"
    && (bound === null || bound.mcpServerId !== server.id || bound.ownerKind !== "shared");
  let accountField: { account: ManagedMcpAgentAccountView | null } | undefined;
  if (accountContext?.includeAccount && accountContext.viewer) {
    let account: ManagedMcpAgentAccountView | null = null;
    if (decision.block === null && decision.connection.allowed && decision.used) {
      const isPersonal = decision.used.ownerKind === "personal";
      const matchedGrant = isPersonal && personalGrant?.connection.id === decision.used.id ? personalGrant : null;
      const ownerUserId = matchedGrant?.ownerUserId ?? null;
      const ownsIt = isPersonal && ownerUserId !== null && ownerUserId === accountContext.viewer.userId;
      const isServerManager = accountContext.viewer.role === "server_manager";
      const canSee = isServerManager || accountContext.viewer.role === "agent_manager" || ownsIt;
      const canSeeIdentity = isServerManager || ownsIt;
      if (canSee) {
        account = {
          kind: decision.used.ownerKind,
          ...(canSeeIdentity ? { connectionId: decision.used.id } : {}),
          name: decision.used.name,
          // A shared account's label to everyone who sees it; a personal one's to its owner and
          // server managers only (visibleManagedMcpAccountLabel).
          label: visibleManagedMcpAccountLabel({
            ownerKind: decision.used.ownerKind,
            ownerUserId,
            accountLabel: isPersonal
              ? (matchedGrant?.accountLabel ?? accountContext.accountLabelById.get(decision.used.id) ?? null)
              : (accountContext.accountLabelById.get(decision.used.id) ?? null),
          }, { userId: accountContext.viewer.userId, isServerManager }),
          ...(isPersonal && ownerUserId
            ? { ownerUserId, ownerDisplayName: matchedGrant?.ownerDisplayName ?? null }
            : {}),
        };
      }
    }
    accountField = { account };
  }
  return {
    mode,
    status,
    connectionName: includeConnectionName ? decision.used?.name ?? null : null,
    ...(connectionMissing ? { connectionMissing: true } : {}),
    grant: decision.grant,
    ...accountField,
  };
}

export async function listAgentManagedMcpCatalog(
  serverId: string,
  agentId: string,
  /** Name the Connection each App would use; only for a viewer who may manage this Agent or integrations. */
  options: {
    includeConnectionNames?: boolean;
    /** Paired viewer identity + role for `agentConnection.account` (only projected while `mcp_personal_accounts` is on). */
    viewer?: { userId: string; role: "server_manager" | "agent_manager" | "observer" };
    /** The Agent's creator, when the caller already loaded the Agent in this server (saves a read). */
    agent?: { creatorType: string | null; creatorId: string | null };
  } = {},
): Promise<ManagedMcpAgentCatalogResponse> {
  const agent = options.agent ?? await requireAgent(serverId, agentId);
  const [rows, credentialRows, usageRows, personalGrants, includeAccount] = await Promise.all([
    getDb()
      .select({
        server: managedMcpServers,
        assignment: managedMcpAssignments,
      })
      .from(managedMcpServers)
      .leftJoin(managedMcpAssignments, and(
        eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
        eq(managedMcpAssignments.agentId, agentId),
      ))
      .where(eq(managedMcpServers.serverId, serverId))
      .orderBy(asc(managedMcpServers.name)),
    // ⚠️ Read separately rather than left-joined. The join was single-valued only because of the
    // retained `UNIQUE (mcp_server_id)`; when the contract migration drops it, joining here would
    // multiply every catalogue row by its Connection count -- the same shape the resolver had.
    // Every Connection: the App-level view describes the server default, and the Agent's own
    // state needs the Connection it is pinned to.
    // Only what admission and the view read; the encrypted secrets are never selected here.
    getDb()
      .select({
        ...connectionFactColumns,
        accountLabel: managedMcpCredentials.accountLabel,
        hasSecret: sql<boolean>`(${managedMcpCredentials.encryptedHeaders} IS NOT NULL OR ${managedMcpCredentials.encryptedOAuth} IS NOT NULL)`,
      })
      .from(managedMcpCredentials)
      .where(eq(managedMcpCredentials.serverId, serverId))
      .orderBy(asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id)),
    getDb()
      .select({
        mcpServerId: integrationAuditEvents.targetId,
        invocationCount: sql<number>`count(*)::int`,
        lastInvokedAt: sql<Date>`(array_agg(${integrationAuditEvents.createdAt} ORDER BY ${integrationAuditEvents.createdAt} DESC, ${integrationAuditEvents.id} DESC))[1]`,
        lastToolName: sql<string>`(array_agg((${integrationAuditEvents.metadata} ->> 'toolName') ORDER BY ${integrationAuditEvents.createdAt} DESC, ${integrationAuditEvents.id} DESC))[1]`,
      })
      .from(integrationAuditEvents)
      .where(and(
        eq(integrationAuditEvents.serverId, serverId),
        eq(integrationAuditEvents.eventType, "managed_mcp.tool_invocation_admitted"),
        eq(integrationAuditEvents.outcome, "success"),
        eq(integrationAuditEvents.actorType, "agent"),
        eq(integrationAuditEvents.actorId, agentId),
        eq(integrationAuditEvents.subjectType, "agent"),
        eq(integrationAuditEvents.subjectId, agentId),
        eq(integrationAuditEvents.targetType, "managed_mcp_server"),
      ))
      .groupBy(integrationAuditEvents.targetId),
    loadPersonalGrants(getDb(), serverId, { agentId }),
    options.viewer !== undefined ? mcpPersonalAccountsEnabled(serverId) : Promise.resolve(false),
  ]);
  const personalGrantByMcpServerId = new Map(personalGrants.map((grant) => [grant.mcpServerId, grant]));
  const credentialById = new Map(credentialRows.map((credential) => [credential.id, credential]));
  const accountLabelById = new Map(credentialRows.map((credential) => [credential.id, credential.accountLabel]));
  const credentialByMcpServerId = new Map<string, typeof credentialRows[number]>();
  for (const credential of credentialRows) {
    if (!credential.isServerDefault) continue;
    if (!credentialByMcpServerId.has(credential.mcpServerId)) {
      credentialByMcpServerId.set(credential.mcpServerId, credential);
    }
  }
  const usageByMcpServerId = new Map<string, UsageRow>();
  for (const usage of usageRows) {
    if (!usage.mcpServerId || !usage.lastInvokedAt || !usage.lastToolName) continue;
    const lastInvokedAt = usage.lastInvokedAt instanceof Date
      ? usage.lastInvokedAt
      : new Date(String(usage.lastInvokedAt));
    if (Number.isNaN(lastInvokedAt.getTime())) continue;
    usageByMcpServerId.set(usage.mcpServerId, {
      invocationCount: usage.invocationCount,
      lastInvokedAt,
      lastToolName: usage.lastToolName,
    });
  }
  const accountContext = {
    includeAccount,
    viewer: options.viewer,
    accountLabelById,
  };
  return {
    // The automatic grant reads only the App row (its vouch and creator): no query per App.
    servers: rows.map((row) => {
      const defaultConnection = credentialByMcpServerId.get(row.server.id) ?? null;
      return {
        ...serializeServer(row.server, row.assignment, defaultConnection, usageByMcpServerId.get(row.server.id) ?? null),
        logoUrl: row.server.logoUrl,
        homepageUrl: row.server.homepageUrl,
        agentConnection: agentConnectionView(
          row.server,
          row.assignment,
          { byId: credentialById, defaultConnection },
          options.includeConnectionNames === true,
          mcpAutoGrantCoversAgent(row.server, agent),
          personalGrantByMcpServerId.get(row.server.id) ?? null,
          accountContext,
        ),
      };
    }),
    recommendations: await legacyRecommendations(),
  };
}

export async function listManagedMcpServerCatalog(serverId: string): Promise<ManagedMcpAgentCatalogResponse> {
  const rows = await getDb()
    .select({ server: managedMcpServers, credential: managedMcpCredentials })
    .from(managedMcpServers)
    // Joined on the server-default Connection only: joining every Connection would repeat the App row
    // once per Connection.
    .leftJoin(managedMcpCredentials, and(
      eq(managedMcpCredentials.mcpServerId, managedMcpServers.id),
      eq(managedMcpCredentials.isServerDefault, true),
    ))
    .where(eq(managedMcpServers.serverId, serverId))
    .orderBy(asc(managedMcpServers.name));
  return {
    servers: rows.map((row) => serializeServer(row.server, null, row.credential)),
    recommendations: await legacyRecommendations(),
  };
}

export type McpServerVouchReason = "created_by_admin" | "vouched" | "unvouched";

/** `app.server_vouched` / `app.server_unvouched` for an MCP App, by a person, in the caller's transaction. */
export async function recordMcpServerVouchEvent(
  tx: DatabaseExecutor,
  app: Pick<ServerRow, "id" | "serverId" | "name">,
  actorUserId: string,
  vouched: boolean,
  reason: McpServerVouchReason,
): Promise<void> {
  await recordIntegrationAuditEvent({
    serverId: app.serverId,
    eventType: vouched ? "app.server_vouched" : "app.server_unvouched",
    outcome: "success",
    source: "web",
    actor: { type: "human", id: actorUserId },
    subject: { type: "app", id: app.id },
    // As every MCP audit row names the App (no oauth_clients row, so no client_id).
    target: { type: "managed_mcp_server", id: app.id },
    metadata: { appName: app.name, reason },
  }, tx);
}

/**
 * The vouch columns of a new MCP App: set when its creator is a person in their own session
 * (`vouchAsCreator`: the route decides, `isPersonsOwnSession`) who holds manageExternalAuth on
 * the Server now, read in the creating transaction. Nothing otherwise: a member's App reaches only
 * their own Agents until an owner or admin vouches for it.
 */
async function vouchAtCreation(tx: DatabaseExecutor, serverId: string, userId: string, vouchAsCreator: boolean | undefined) {
  if (vouchAsCreator !== true) return null;
  if (!await actorHasServerCapabilityInServer(serverId, "user", userId, "manageExternalAuth", tx)) return null;
  return { serverVouchedAt: sql`now()`, serverVouchedByUserId: userId };
}

/**
 * Inserts a new MCP App row (both create paths), vouched for and audited when `vouchAsCreator`
 * holds (`vouchAtCreation`), in the caller's transaction.
 */
export async function insertMcpAppRow(
  tx: DatabaseExecutor,
  values: typeof managedMcpServers.$inferInsert & { createdByUserId: string },
  vouchAsCreator: boolean | undefined,
): Promise<ServerRow> {
  const vouch = await vouchAtCreation(tx, values.serverId, values.createdByUserId, vouchAsCreator);
  const [row] = await tx.insert(managedMcpServers).values({ ...values, ...(vouch ?? {}) }).returning();
  if (vouch) await recordMcpServerVouchEvent(tx, row, values.createdByUserId, true, "created_by_admin");
  return row;
}

export async function createManagedMcpServer(input: {
  serverId: string;
  userId: string;
  name: string;
  description?: string | null;
  provider?: ManagedMcpProvider;
  authMode?: ManagedMcpAuthMode;
  endpointUrl: string;
  enabled?: boolean;
  headers?: Record<string, string>;
  /**
   * The creator is a person in their own session (POST /api/mcp/servers): the App is vouched for
   * (`server_vouched_at`) when they hold manageExternalAuth on the Server now.
   */
  vouchAsCreator?: boolean;
}): Promise<ManagedMcpServerView> {
  const provider = input.provider ?? "custom";
  const authMode = input.authMode ?? (input.headers === undefined ? "none" : "headers");
  await assertMcpAppNameAllowed({ serverId: input.serverId, name: input.name });
  const { endpointUrl, preparedHeaders } = await normalizeConnection({ ...input, provider, authMode });
  const result = await getDb().transaction(async (tx) => {
    const row = await insertMcpAppRow(tx, {
      serverId: input.serverId,
      name: input.name,
      description: input.description ?? null,
      provider,
      authMode,
      oauthStatus: authMode === "oauth" ? "disconnected" : "connected",
      endpointUrl,
      enabled: input.enabled ?? true,
      createdByUserId: input.userId,
      updatedByUserId: input.userId,
    }, input.vouchAsCreator);
    const credential = authMode === "none" ? null : (await tx.insert(managedMcpCredentials).values({
      serverId: input.serverId,
      mcpServerId: row.id,
      ...(preparedHeaders ?? {}),
      ...newConnectionFields({ authMode, name: row.name, userId: input.userId }),
      ...(authMode === "headers" ? { authorizedEndpointUrl: endpointUrl } : {}),
      // API-key values saved now act as whoever saved them; an OAuth one is signed in later.
      ...(preparedHeaders?.encryptedHeaders ? { signedInByUserId: input.userId } : {}),
    }).returning())[0];
    if (credential) await adoptNewDefaultAsMcpSharedAccountOrRefuse(tx, { serverId: input.serverId, mcpServerId: row.id, connectionId: credential.id, userId: input.userId });
    return { row, credential };
  }).catch(rethrowIfMcpAppNameTaken);
  return serializeServer(result.row, null, result.credential);
}


/**
 * The original single-credential edit (`PATCH /servers/:id`). Endpoint and auth-kind changes go
 * through `applyMcpAppServerChange`, the same code the MCP App PATCH uses, so this older route
 * enforces the same template lock and the same per-Connection clearing; it only additionally edits
 * the server-default Connection's API-key headers.
 */
export async function updateManagedMcpServer(input: {
  serverId: string;
  userId: string;
  mcpServerId: string;
  name?: string;
  description?: string | null;
  provider?: ManagedMcpProvider;
  authMode?: ManagedMcpAuthMode;
  endpointUrl?: string;
  enabled?: boolean;
  headers?: Record<string, string>;
  credentialPatch?: ManagedMcpCredentialPatch;
}, deps: { afterRead?: () => Promise<void> } = {}): Promise<ManagedMcpServerView> {
  const current = await loadServer(input.serverId, input.mcpServerId);
  if (input.name !== undefined) await assertMcpAppNameAllowed({ serverId: input.serverId, name: input.name, exceptId: current.id, previousName: current.name });
  // Before anything else, and before any write: a rejected update must leave nothing behind.
  const provider = input.provider ?? current.provider;
  if (input.headers !== undefined && input.credentialPatch !== undefined) {
    throw new ManagedMcpServiceError("Provide headers or credentialPatch, not both", "managed_mcp_auth_invalid");
  }
  const authMode = input.authMode ?? (input.headers !== undefined || input.credentialPatch !== undefined ? "headers" : current.authMode);
  const nextEndpointUrl = input.endpointUrl === undefined
    ? current.endpointUrl
    : validateManagedMcpConfiguredEndpoint(input.endpointUrl).toString();
  assertTemplateFieldsUnchanged(current, { provider, authMode, endpointUrl: nextEndpointUrl });
  const originChanged = endpointOrigin(nextEndpointUrl) !== endpointOrigin(current.endpointUrl);
  const needsCurrentHeaders = input.credentialPatch !== undefined
    || (originChanged && authMode === "headers" && input.headers === undefined);
  const currentHeaders = needsCurrentHeaders
    ? decryptManagedMcpHeaders((await loadDefaultConnection(input.serverId, input.mcpServerId))?.encryptedHeaders)
    : undefined;
  const patchedHeaders = input.credentialPatch === undefined
    ? undefined
    : applyHeaderPatch(currentHeaders!, input.credentialPatch);
  if (originChanged && authMode === "headers") {
    assertNoImplicitCrossOriginHeaderReuse({
      previousEndpointUrl: current.endpointUrl,
      nextEndpointUrl,
      currentHeaders: currentHeaders ?? {},
      ...(input.headers !== undefined ? { replacementHeaders: input.headers } : {}),
      ...(input.credentialPatch !== undefined ? { credentialPatch: input.credentialPatch } : {}),
    });
  }
  const identityChanged = provider !== current.provider
    || authMode !== current.authMode
    || nextEndpointUrl !== current.endpointUrl;
  const patchChanged = patchedHeaders !== undefined && !headersEqual(currentHeaders!, patchedHeaders);
  const connectionChanged = identityChanged || input.headers !== undefined || patchChanged;
  const runtimeChanged = connectionChanged || (input.enabled !== undefined && input.enabled !== current.enabled);
  const normalized = connectionChanged ? await normalizeConnection({
    provider,
    authMode,
    endpointUrl: nextEndpointUrl,
    ...(input.headers !== undefined ? { headers: input.headers } : patchedHeaders !== undefined ? { headers: patchedHeaders } : {}),
  }) : null;
  const preparedHeaders = normalized?.preparedHeaders ?? null;
  const appValues: McpAppRowValues = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    updatedByUserId: input.userId,
  };
  // Test seam: the window between reading `current` and writing, where a concurrent edit can land.
  await deps.afterRead?.();
  const result = await getDb().transaction(async (tx) => {
    let row: ServerRow;
    if (identityChanged) {
      row = await applyMcpAppServerChange(tx, current, { endpointUrl: normalized!.endpointUrl, authMode, provider }, appValues);
    } else {
      // A key change must be fenced like a move: these values were validated against `current`, so a
      // concurrent endpoint or auth change since the read would store them for a server they were
      // never entered for (and stamp them with that server's URL below).
      if (connectionChanged) await lockServerConfigUnchanged(tx, current);
      [row] = await tx.update(managedMcpServers).set({
        ...appValues,
        ...(runtimeChanged ? { configVersion: sql`${managedMcpServers.configVersion} + 1` } : {}),
        ...(connectionChanged ? {
          oauthStatus: authMode === "oauth" ? "disconnected" : "connected",
          toolCatalog: [],
          catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
          lastCheckedAt: null,
          lastCheckError: null,
        } : {}),
        updatedAt: currentDate(),
      }).where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId))).returning();
      if (runtimeChanged) {
        await tx
          .update(managedMcpOAuthAttempts)
          .set(VOIDED_MANAGED_MCP_OAUTH_ATTEMPT)
          .where(and(
            eq(managedMcpOAuthAttempts.serverId, input.serverId),
            eq(managedMcpOAuthAttempts.mcpServerId, input.mcpServerId),
            inArray(managedMcpOAuthAttempts.status, LIVE_MANAGED_MCP_OAUTH_ATTEMPT_STATUSES),
          ));
      }
    }
    let credential: CredentialRow | null = null;
    if (connectionChanged && authMode !== "none") {
      // This route edits the App's own credential, which is its server-default Connection.
      const existing = await loadDefaultConnection(input.serverId, input.mcpServerId, tx);
      const connectionAuthKind = authMode === "oauth" ? "oauth" as const : "headers" as const;
      // Header values written here are for THIS endpoint; recorded so admission can tell.
      // The URL the caller validated, never the row as written: that may have moved since.
      const audience = connectionAuthKind === "headers" ? { authorizedEndpointUrl: normalized!.endpointUrl } : {};
      if (existing && preparedHeaders) {
        [credential] = await tx.update(managedMcpCredentials).set({
          ...preparedHeaders,
          ...audience,
          authKind: "headers",
          authStatus: "ready",
          signedInByUserId: preparedHeaders.encryptedHeaders ? input.userId : null,
          lastError: null,
          credentialVersion: sql`${managedMcpCredentials.credentialVersion} + 1`,
          updatedAt: currentDate(),
        }).where(eq(managedMcpCredentials.id, existing.id)).returning();
      } else if (!existing) {
        [credential] = await tx.insert(managedMcpCredentials).values({
          serverId: input.serverId,
          mcpServerId: input.mcpServerId,
          ...(preparedHeaders ?? {}),
          ...newConnectionFields({ authMode: connectionAuthKind, name: row.name, userId: input.userId }),
          ...audience,
          ...(preparedHeaders?.encryptedHeaders ? { signedInByUserId: input.userId } : {}),
        }).returning();
        await adoptNewDefaultAsMcpSharedAccountOrRefuse(tx, { serverId: input.serverId, mcpServerId: input.mcpServerId, connectionId: credential!.id, userId: input.userId });
      }
    }
    return { row, credential };
  }).catch(rethrowIfMcpAppNameTaken);
  return serializeServer(
    result.row,
    null,
    result.credential ?? await loadDefaultConnection(input.serverId, input.mcpServerId),
  );
}

export async function deleteManagedMcpServer(serverId: string, mcpServerId: string): Promise<void> {
  const rows = await getDb().delete(managedMcpServers)
    .where(and(eq(managedMcpServers.id, mcpServerId), eq(managedMcpServers.serverId, serverId)))
    .returning({ id: managedMcpServers.id });
  if (rows.length === 0) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
}

type ManagedMcpCatalogLoader = (
  server: ServerRow,
  credential: CredentialRow | null,
  onServerInfo?: McpServerInfoObserver,
) => Promise<ManagedMcpToolCatalogEntry[]>;

const loadManagedMcpCatalog: ManagedMcpCatalogLoader = async (
  server,
  credential,
  onServerInfo,
) => server.authMode === "oauth"
  ? withManagedMcpOAuth(
      server.serverId,
      server.id,
      (oauthServer, provider) =>
        listManagedMcpOAuthTools(oauthServer.endpointUrl, provider, onServerInfo),
      server.configVersion,
    )
  : listManagedMcpTools(
      server.endpointUrl,
      server.authMode === "headers"
        ? decryptManagedMcpHeaders(credential?.encryptedHeaders)
        : {},
      onServerInfo,
    );

async function refreshManagedMcpCatalogWithLoader(
  serverId: string,
  mcpServerId: string,
  loader: ManagedMcpCatalogLoader,
): Promise<ManagedMcpServerView> {
  const server = await loadServer(serverId, mcpServerId);
  // A sign-in expired only because a wrong credential key could not read it comes back first, so
  // this check runs on it (and the App's other Connections are usable again).
  if (server.authMode === "oauth") await restoreReadableManagedMcpSignIns(serverId, mcpServerId);
  const credential = await loadDefaultConnection(serverId, mcpServerId);
  const configFence = and(
    eq(managedMcpServers.id, server.id),
    eq(managedMcpServers.serverId, server.serverId),
    eq(managedMcpServers.configVersion, server.configVersion),
    eq(managedMcpServers.provider, server.provider),
    eq(managedMcpServers.authMode, server.authMode),
    eq(managedMcpServers.endpointUrl, server.endpointUrl),
  );
  try {
    // Never send a key to a server it was not validated for (see `connectionAudienceMatches`).
    if (server.authMode === "headers" && credential && !connectionAudienceMatches(credential, server)) {
      throw new ManagedMcpServiceError("The MCP server address changed; enter the API key again", "managed_mcp_login_required");
    }
    let serverInfo: McpStoredServerInfo | undefined;
    const toolCatalog = await loader(server, await loadCatalogHeaderConnection(server, credential), (info) => { serverInfo = info; });
    const [updated] = await getDb().update(managedMcpServers).set({
      toolCatalog,
      ...(serverInfo ? { serverInfo } : {}),
      catalogVersion: sql`${managedMcpServers.catalogVersion} + 1`,
      lastCheckedAt: currentDate(),
      lastCheckError: null,
      updatedAt: currentDate(),
    }).where(configFence).returning();
    if (!updated) {
      throw new ManagedMcpServiceError(
        "MCP server configuration changed during catalog refresh",
        "managed_mcp_config_stale",
      );
    }
    return serializeServer(updated, null, credential);
  } catch (error) {
    await getDb().update(managedMcpServers).set({
      lastCheckedAt: currentDate(),
      lastCheckError: error instanceof Error ? error.message.slice(0, 500) : "MCP catalog refresh failed",
      updatedAt: currentDate(),
    }).where(configFence);
    throw error;
  }
}

export async function refreshManagedMcpCatalog(
  serverId: string,
  mcpServerId: string,
): Promise<ManagedMcpServerView> {
  return refreshManagedMcpCatalogWithLoader(
    serverId,
    mcpServerId,
    loadManagedMcpCatalog,
  );
}

export async function __refreshManagedMcpCatalogWithLoaderForTest(
  serverId: string,
  mcpServerId: string,
  loader: ManagedMcpCatalogLoader,
): Promise<ManagedMcpServerView> {
  return refreshManagedMcpCatalogWithLoader(serverId, mcpServerId, loader);
}

/** Refusing a pin to a member's personal Connection (`managed_mcp_connection_not_usable`). */
export const MCP_CONNECTION_NOT_PINNABLE_MESSAGE =
  "This Connection is a member's own account. An agent can be pinned only to a shared Connection.";

/**
 * Resolves which Connection an Agent should use, from what the caller asked for.
 *
 * `undefined` leaves the current choice alone, `null` means "follow the App's server default", and a
 * string pins the Agent to that Connection, which must belong to this App on this Raft server.
 *
 * ⚠️ A Connection that does not exist and one that belongs to another App produce the IDENTICAL
 * error, so the response cannot be used to probe ids. Same stance as `resolveMcpCallOrigin`.
 *
 * A pin names a SHARED Connection (RFC 087 §4: "only these agents" for a shared account is the set
 * of Agents pinned to it), whoever created it. A member's personal Connection is given to Agents by
 * its owner through a personal grant, never pinned: refused with `managed_mcp_connection_not_usable`.
 * Who may pin at all (admins, `manageExternalAuth`) is the route's check, under its membership
 * fence. Following the default (`null`) is always allowed.
 */
async function resolveAssignmentBinding(input: {
  serverId: string;
  mcpServerId: string;
  connectionId: string | null | undefined;
  db: DatabaseExecutor;
}): Promise<{ connectionMode: "default" | "pinned"; boundConnectionId: string | null } | null> {
  if (input.connectionId === undefined) return null;
  if (input.connectionId === null) return { connectionMode: "default", boundConnectionId: null };
  const [credential] = await input.db
    .select({ id: managedMcpCredentials.id, ownerKind: managedMcpCredentials.ownerKind })
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.id, input.connectionId),
      eq(managedMcpCredentials.serverId, input.serverId),
      eq(managedMcpCredentials.mcpServerId, input.mcpServerId),
    ))
    .limit(1);
  if (!credential) {
    throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  }
  if (credential.ownerKind !== "shared") {
    throw new ManagedMcpServiceError(MCP_CONNECTION_NOT_PINNABLE_MESSAGE, "managed_mcp_connection_not_usable");
  }
  return { connectionMode: "pinned", boundConnectionId: credential.id };
}

export async function setManagedMcpAssignment(input: {
  serverId: string;
  userId: string;
  agentId: string;
  mcpServerId: string;
  /** Omit to keep the current value (a new row starts enabled). */
  enabled?: boolean;
  /** Omit to keep the current restriction (a new row starts unrestricted); `null` lifts it. */
  allowedTools?: string[] | null;
  /** Omit to leave the current choice; `null` follows the server default; an id pins. See `resolveAssignmentBinding`. */
  connectionId?: string | null;
}, options: { executor?: DatabaseExecutor; closedCards?: string[] } = {}): Promise<ManagedMcpServerView> {
  // Inside a fenced transaction every read goes through the executor: a separate getDb() read would wait on the
  // caller's transaction on a single-connection database and needlessly take a second pool connection on Postgres.
  const db = options.executor ?? getDb();
  // `allowed_tools` alone stays writable under the account model; on/off and the pin do not.
  if (input.enabled !== undefined) await assertMcpLegacyWriteAllowed(db, input.serverId, "assignment_enabled");
  if (input.connectionId !== undefined) await assertMcpLegacyWriteAllowed(db, input.serverId, "pin");
  const agent = await requireAgent(input.serverId, input.agentId, db);
  const server = await loadServer(input.serverId, input.mcpServerId, db);
  if (input.allowedTools !== undefined && input.allowedTools !== null) {
    const catalogNames = new Set(server.toolCatalog.map((tool) => tool.name));
    if (input.allowedTools.some((toolName) => !catalogNames.has(toolName))) {
      throw new ManagedMcpServiceError("Assignment contains a tool outside the current catalog", "managed_mcp_tool_not_allowed");
    }
  }
  // Judged as the CALLER, inside the caller's fence when there is one, and before the write.
  const binding = await resolveAssignmentBinding({
    serverId: input.serverId,
    mcpServerId: input.mcpServerId,
    connectionId: input.connectionId,
    db,
  });
  // Granting needs no usable Connection (yezizp, #wg-mcp b3f9feed 1): the Agent is offered the
  // App's tools (or the connect request), and its first call is refused by admission with
  // login_required, which raises the Connect card. Admission is where "connected" is decided.
  const current = await currentAssignment(db, input);
  // A first row written without `enabled` keeps what the Agent had: the automatic grant decides.
  const enabledForNewRow = input.enabled
    ?? (current ? current.enabled : mcpAutoGrantCoversAgent(server, agent));
  // The upsert is the authority write; with an executor it joins the caller's fenced transaction.
  const [assignment] = await db.insert(managedMcpAssignments).values({
    serverId: input.serverId,
    agentId: input.agentId,
    mcpServerId: input.mcpServerId,
    enabled: enabledForNewRow,
    allowedTools: input.allowedTools ?? null,
    ...(binding ?? {}),
    updatedByUserId: input.userId,
  }).onConflictDoUpdate({
    target: [managedMcpAssignments.agentId, managedMcpAssignments.mcpServerId],
    set: {
      // Only what the caller sent. A control that changes the Connection must not silently lift a
      // tool restriction or switch an Agent back on (@Huarong).
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
      // Spread only when the caller said something about the binding; otherwise the existing
      // columns are left in place rather than being silently cleared by an unrelated edit.
      ...(binding ?? {}),
      assignmentVersion: sql`${managedMcpAssignments.assignmentVersion} + 1`,
      updatedByUserId: input.userId,
      updatedAt: currentDate(),
    },
  }).returning();
  // An authorization granted here satisfies any open Connect card for this (Agent, MCP), even
  // though the operator never opened the card's dialog. Leaving it `prepared` would both mislead
  // the channel and block the next genuine refusal from raising a fresh card (reuse finds the
  // stale one). Best-effort by construction: it only ever closes a card the runtime would now
  // admit, and it is computed with the runtime's own predicate. The caller announces a closed card
  // after commit (announceResolvedActionCards), so the Agent that asked hears how it ended.
  const closed = await resolveOpenMcpConnectionCard(db, {
    serverId: input.serverId,
    agentId: input.agentId,
    mcpServerId: input.mcpServerId,
    userId: input.userId,
    authorized: await isMcpConnectionAuthorized(db, input.serverId, input.agentId, input.mcpServerId),
  });
  if (closed) options.closedCards?.push(closed.messageId);
  return serializeServer(await loadServer(input.serverId, input.mcpServerId, db), assignment, await loadDefaultConnection(input.serverId, input.mcpServerId, db));
}

export interface ManagedMcpAssignmentUpdate {
  mcpServerId: string;
  /** Omit to keep the current value (a new row starts enabled). */
  enabled?: boolean;
  /** Omit to keep the current restriction (a new row starts unrestricted); `null` lifts it. */
  allowedTools?: string[] | null;
  /** Omit to leave the current choice; `null` follows the server default; an id pins. See `resolveAssignmentBinding`. */
  connectionId?: string | null;
}

export async function applyManagedMcpAssignments(input: {
  serverId: string;
  userId: string;
  agentId: string;
  assignments: ManagedMcpAssignmentUpdate[];
}): Promise<ManagedMcpAgentCatalogResponse> {
  await writeManagedMcpAssignments(input);
  return listAgentManagedMcpCatalog(input.serverId, input.agentId);
}

/**
 * Validates and upserts a bulk assignment update. With an executor the upserts join the caller's fenced transaction
 * (task #91) as a savepoint; the caller reads the catalog back after its commit.
 */
export async function writeManagedMcpAssignments(input: {
  serverId: string;
  userId: string;
  agentId: string;
  assignments: ManagedMcpAssignmentUpdate[];
}, options: { executor?: DatabaseExecutor; closedCards?: string[] } = {}): Promise<void> {
  const db = options.executor ?? getDb();
  // `allowed_tools` alone stays writable under the account model; on/off and the pin do not.
  if (input.assignments.some((assignment) => assignment.enabled !== undefined)) await assertMcpLegacyWriteAllowed(db, input.serverId, "assignment_enabled");
  if (input.assignments.some((assignment) => assignment.connectionId !== undefined)) await assertMcpLegacyWriteAllowed(db, input.serverId, "pin");
  const agent = await requireAgent(input.serverId, input.agentId, db);
  const uniqueIds = new Set(input.assignments.map((assignment) => assignment.mcpServerId));
  if (uniqueIds.size !== input.assignments.length) {
    throw new ManagedMcpServiceError("MCP assignment updates must be unique", "managed_mcp_assignment_stale");
  }

  const servers: ServerRow[] = [];
  for (const assignment of input.assignments) servers.push(await loadServer(input.serverId, assignment.mcpServerId, db));
  input.assignments.forEach((assignment, index) => {
    if (assignment.allowedTools === undefined || assignment.allowedTools === null) return;
    const catalogNames = new Set(servers[index].toolCatalog.map((tool) => tool.name));
    if (assignment.allowedTools.some((toolName) => !catalogNames.has(toolName))) {
      throw new ManagedMcpServiceError("Assignment contains a tool outside the current catalog", "managed_mcp_tool_not_allowed");
    }
  });

  // With an executor the caller already owns the transaction, so write on it directly rather than opening a nested
  // savepoint; without one the upserts still commit atomically in their own transaction.
  const writeAll = async (tx: DatabaseExecutor) => {
    for (const [index, assignment] of input.assignments.entries()) {
      // Each binding is resolved against ITS own MCP server, inside this transaction, so a bulk
      // update cannot smuggle one Agent a Connection from a different App.
      const binding = await resolveAssignmentBinding({
        serverId: input.serverId,
        mcpServerId: assignment.mcpServerId,
        connectionId: assignment.connectionId,
        db: tx,
      });
      const current = await currentAssignment(tx, { agentId: input.agentId, mcpServerId: assignment.mcpServerId });
      await tx.insert(managedMcpAssignments).values({
        serverId: input.serverId,
        agentId: input.agentId,
        mcpServerId: assignment.mcpServerId,
        enabled: assignment.enabled ?? (current ? current.enabled : mcpAutoGrantCoversAgent(servers[index], agent)),
        allowedTools: assignment.allowedTools ?? null,
        ...(binding ?? {}),
        updatedByUserId: input.userId,
      }).onConflictDoUpdate({
        target: [managedMcpAssignments.agentId, managedMcpAssignments.mcpServerId],
        set: {
          ...(assignment.enabled !== undefined ? { enabled: assignment.enabled } : {}),
          ...(assignment.allowedTools !== undefined ? { allowedTools: assignment.allowedTools } : {}),
          ...(binding ?? {}),
          assignmentVersion: sql`${managedMcpAssignments.assignmentVersion} + 1`,
          updatedByUserId: input.userId,
          updatedAt: currentDate(),
        },
      });
      // Same rule as the single-assignment path: an authorization granted here closes the open
      // Connect card for that (Agent, MCP), whichever surface granted it.
      const closed = await resolveOpenMcpConnectionCard(tx, {
        serverId: input.serverId,
        agentId: input.agentId,
        mcpServerId: assignment.mcpServerId,
        userId: input.userId,
        authorized: await isMcpConnectionAuthorized(tx, input.serverId, input.agentId, assignment.mcpServerId),
      });
      if (closed) options.closedCards?.push(closed.messageId);
    }
  };
  if (options.executor) {
    await writeAll(options.executor);
  } else {
    await getDb().transaction(writeAll);
  }
}

export async function testManagedMcpConfiguration(input: {
  serverId: string;
  mcpServerId?: string;
  endpointUrl: string;
  authMode?: Exclude<ManagedMcpAuthMode, "oauth">;
  headers?: Record<string, string>;
  credentialPatch?: ManagedMcpCredentialPatch;
}): Promise<ManagedMcpToolCatalogEntry[]> {
  const current = input.mcpServerId ? await loadServer(input.serverId, input.mcpServerId) : null;
  if (input.headers !== undefined && input.credentialPatch !== undefined) {
    throw new ManagedMcpServiceError("Provide headers or credentialPatch, not both", "managed_mcp_auth_invalid");
  }
  if (input.authMode === "none" && input.headers !== undefined && Object.keys(input.headers).length > 0) {
    throw new ManagedMcpServiceError("Unauthenticated connections cannot include credential headers", "managed_mcp_auth_invalid");
  }
  const storedHeaders = input.mcpServerId
    ? decryptManagedMcpHeaders((await loadDefaultConnection(input.serverId, input.mcpServerId))?.encryptedHeaders)
    : {};
  const endpointUrl = validateManagedMcpConfiguredEndpoint(input.endpointUrl).toString();
  const headers = input.credentialPatch !== undefined
    ? applyHeaderPatch(storedHeaders, input.credentialPatch)
    : input.headers === undefined ? storedHeaders : normalizeManagedMcpHeaders(input.headers);
  if (current && input.authMode !== "none") {
    assertNoImplicitCrossOriginHeaderReuse({
      previousEndpointUrl: current.endpointUrl,
      nextEndpointUrl: endpointUrl,
      currentHeaders: storedHeaders,
      ...(input.headers !== undefined ? { replacementHeaders: input.headers } : {}),
      ...(input.credentialPatch !== undefined ? { credentialPatch: input.credentialPatch } : {}),
    });
  }
  return listManagedMcpTools(endpointUrl, input.authMode === "none" ? {} : headers);
}

/**
 * The Raft Apps tools: three fixed tools every Agent's managed MCP snapshot carries, whatever Apps
 * the Server has. They are how an Agent reaches an MCP App whose own tools are not in its tool list:
 * a runtime reads tools/list once per session and the managed MCP proxy sends no list_changed, so an
 * App created, granted or connected after the session started (even one whose session began with no
 * Apps at all) is otherwise unreachable until a restart.
 *
 *   raft_apps_list   the Apps this Agent can see (the `raft integration list` inventory), with grant,
 *                    state and the `raft integration login` request for any that need one
 *   raft_app_tools   {app}: one App's current tools for this Agent (allowedTools honoured)
 *   raft_app_call    {app, name, arguments}: calls one of them through the same path as a native
 *                    tool call (`executeManagedMcpCall`: grant, allowedTools, admission, Connection,
 *                    usage audit)
 *
 * They are addressed by a reserved App id (`RAFT_APPS_MCP_SERVER_ID`, never a real App), so the
 * snapshot and call shapes stay as daemons know them; their names are namespaced so none can be
 * mistaken for an App's own tool. A refusal about an App (`login_required` while it has no usable
 * Connection) raises that App's Connect card, as its own tool would.
 */
export const RAFT_APPS_MCP_SERVER_ID = "7a17a995-0000-4000-8000-000000000000";
export const RAFT_APPS_LIST_TOOL = "raft_apps_list";
export const RAFT_APP_TOOLS_TOOL = "raft_app_tools";
export const RAFT_APP_CALL_TOOL = "raft_app_call";

const RAFT_APPS_WHEN = "Use this when an MCP App's own tools are not in your tool list (for example, it was added or connected after your session started).";
const RAFT_APP_ARG = { type: "string", description: `The App's id or exact name, as listed by ${RAFT_APPS_LIST_TOOL}.` };

function raftAppsTools(): ManagedMcpRuntimeTool[] {
  const tools: Array<Pick<ManagedMcpRuntimeTool, "toolName" | "title" | "description" | "inputSchema" | "annotations">> = [
    {
      toolName: RAFT_APPS_LIST_TOOL,
      title: "List Raft MCP Apps",
      description: `${RAFT_APPS_WHEN} Lists the MCP Apps on this Raft Server you can see: whether you have each one, whether it is connected, and for any you cannot use yet the \`raft integration login --service <id> --target <channel-or-thread>\` command that asks a person for it. If there are none, it returns an empty list and says no MCP Apps are available: there is nothing to request.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      toolName: RAFT_APP_TOOLS_TOOL,
      title: "List an MCP App's tools",
      description: `${RAFT_APPS_WHEN} Lists one App's current tools (name, description, input schema) that you may call with ${RAFT_APP_CALL_TOOL}. If you do not have the App it says so and gives the login command to ask for it; if it is not connected for you yet, the call asks a person in this conversation to connect it (wait for them, then call again).`,
      inputSchema: { type: "object", properties: { app: RAFT_APP_ARG }, required: ["app"] },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      toolName: RAFT_APP_CALL_TOOL,
      title: "Call an MCP App's tool",
      description: `${RAFT_APPS_WHEN} Calls one of an App's tools by name (see ${RAFT_APP_TOOLS_TOOL}) with its arguments, exactly as if it were in your tool list. If you do not have the App it says so and gives the login command to ask for it; if it is not connected for you yet, the call asks a person in this conversation to connect it (wait for them, then call again).`,
      inputSchema: {
        type: "object",
        properties: {
          app: RAFT_APP_ARG,
          name: { type: "string", description: `The tool to call, as listed by ${RAFT_APP_TOOLS_TOOL}.` },
          arguments: { type: "object", description: "The tool's arguments, matching its input schema." },
        },
        required: ["app", "name"],
      },
      annotations: {},
    },
  ];
  return tools.map((tool) => ({
    mcpServerId: RAFT_APPS_MCP_SERVER_ID,
    serverName: "Raft Apps",
    toolName: tool.toolName,
    // Fixed and namespaced: App tools are always `mcp_<app>_<tool>_<hash>`.
    runtimeName: tool.toolName,
    ...(tool.title ? { title: tool.title } : {}),
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(tool.annotations && Object.keys(tool.annotations).length > 0 ? { annotations: tool.annotations } : {}),
    configVersion: 1,
    assignmentVersion: 1,
  }));
}

/**
 * The per-App generic tools an earlier snapshot offered (`list_tools`, `call_tool`, and before them
 * `request_connection`). New snapshots carry the Raft Apps tools instead; a session started on the
 * earlier snapshot may still name these, so the call path keeps answering them.
 */
const MANAGED_MCP_LIST_TOOLS_TOOL = "list_tools";
const MANAGED_MCP_CALL_TOOL_TOOL = "call_tool";
const LEGACY_CONNECT_REQUEST_TOOL = "request_connection";

type GenericToolKind = "list" | "call";

/** Whether this call names a per-App generic tool (and not a real tool of the App with that name). */
function genericToolKind(server: Pick<ServerRow, "toolCatalog">, toolName: string): GenericToolKind | null {
  if (server.toolCatalog.some((tool) => tool.name === toolName)) return null;
  if (toolName === MANAGED_MCP_LIST_TOOLS_TOOL || toolName === LEGACY_CONNECT_REQUEST_TOOL) return "list";
  if (toolName === MANAGED_MCP_CALL_TOOL_TOOL) return "call";
  return null;
}

/** Where the per-App generic tools were offered: Apps that sign in, unless limited to no tools. */
// Now only serves legacy snapshots that still list the per-App list_tools / call_tool / request_connection.
function offersGenericTools(
  server: Pick<ServerRow, "authMode">,
  assignment: Pick<AssignmentRow, "allowedTools"> | null,
): boolean {
  return server.authMode !== "none" && !(assignment?.allowedTools && assignment.allowedTools.length === 0);
}

/** The App's tools this Agent may call, for `list_tools`. */
function listToolsResult(server: ServerRow, assignment: AssignmentRow | null): ManagedMcpCallResult {
  const allowed = assignment?.allowedTools ?? null;
  const tools = server.toolCatalog
    .filter((tool) => allowed === null || allowed.includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema,
    }));
  const appName = formatManagedMcpPromptName(server.name);
  const text = tools.length === 0
    ? `${appName} is connected for you, but its tool list has not been read yet. A person can refresh it in the App's settings.`
    : `${appName} has ${tools.length} tool${tools.length === 1 ? "" : "s"} you may call with ${RAFT_APP_CALL_TOOL} {"app": ${JSON.stringify(server.id)}, "name": "<tool>", "arguments": {...}}:\n${JSON.stringify(tools, null, 2)}`;
  return { content: [{ type: "text", text }], isError: false, structuredContent: { app: { id: server.id, name: server.name }, tools } };
}

/**
 * The agent-facing account summary from `admitFromRows` (RFC 087 §8, D9).
 * Only returned when the Agent is admitted right now with a credential (`block === null` and
 * `connection.allowed === true`, `accountKind !== null`). Carries NO email or account label —
 * only `kind` and, for a personal account, the owning member's Raft handle (`users.name`).
 */
function agentMcpAccountFromDecision(
  decision: McpAdmissionDecision,
  personalGrant: McpPersonalGrantFacts | null,
): ManagedMcpAgentAccount | null {
  if (decision.block !== null || !decision.connection.allowed || decision.connection.accountKind === null) return null;
  if (decision.connection.accountKind === "personal") {
    return personalGrant?.ownerHandle
      ? { kind: "personal", authorizedBy: personalGrant.ownerHandle }
      : { kind: "personal" };
  }
  return { kind: "shared" };
}

/** Whether a non-admin member can connect their own account for this App right now (RFC 087 §8, §10). */
export function appAllowsMemberPersonalAccounts(
  server: Pick<ServerRow, "enabled" | "authMode" | "membersCanConnect">,
  personalAccountsEnabled: boolean,
): boolean {
  return personalAccountsEnabled && server.enabled && server.authMode === "oauth" && server.membersCanConnect === true;
}

export interface AgentManagedMcpInventoryRow {
  server: ServerRow;
  assignment: AssignmentRow | null;
  decision: McpAdmissionDecision;
  status: "ready" | "login_required" | "authorization_expired" | "disabled";
  account: ManagedMcpAgentAccount | null;
  membersCanConnect: boolean;
}

/**
 * Every MCP App on this Server as an Agent sees it (RFC 087 §8): shared by both the runtime
 * snapshot (`getManagedMcpRuntimeSnapshot`) and `raft integration list` / `raft_apps_list`
 * (`listAgentMcpAppsForIntegrationInventory`) so they read the exact same admission decision,
 * active account kind (without label/email), and effective `membersCanConnect`.
 */
export async function listAgentManagedMcpInventoryRows(
  serverId: string,
  agentId: string,
): Promise<AgentManagedMcpInventoryRow[]> {
  const db = getDb();
  const [agent, rows, connectionRows, personalGrants, personalAccountsEnabled, accountModel] = await Promise.all([
    requireAgent(serverId, agentId),
    db.select({ server: managedMcpServers, assignment: managedMcpAssignments })
      .from(managedMcpServers)
      .leftJoin(managedMcpAssignments, and(
        eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
        eq(managedMcpAssignments.serverId, serverId),
        eq(managedMcpAssignments.agentId, agentId),
      ))
      .where(eq(managedMcpServers.serverId, serverId))
      .orderBy(asc(managedMcpServers.name)),
    db.select(connectionFactColumns)
      .from(managedMcpCredentials)
      .where(eq(managedMcpCredentials.serverId, serverId)),
    loadPersonalGrants(db, serverId, { agentId }),
    mcpPersonalAccountsEnabled(serverId, db),
    mcpAccountModelEnabled(serverId, db).then((on) => on ? loadMcpAccountModelIds(db, serverId, { agentId }) : null),
  ]);
  const personalGrantByMcpServerId = new Map(personalGrants.map((grant) => [grant.mcpServerId, grant]));
  const connectionById = new Map(connectionRows.map((row) => [row.id, row]));
  const defaultByMcpServerId = new Map<string, ConnectionFacts>();
  for (const row of connectionRows) {
    if (row.isServerDefault && !defaultByMcpServerId.has(row.mcpServerId)) {
      defaultByMcpServerId.set(row.mcpServerId, row);
    }
  }
  return rows.map(({ server, assignment }) => {
    const personalGrant = personalGrantByMcpServerId.get(server.id) ?? null;
    const decision = admitFromRows({
      server,
      assignment,
      autoGranted: mcpAutoGrantCoversAgent(server, agent),
      personalGrant,
      boundCredential: assignment?.boundConnectionId ? connectionById.get(assignment.boundConnectionId) ?? null : null,
      defaultCredential: defaultByMcpServerId.get(server.id) ?? null,
      accountModel: accountModel?.rowsFor(agentId, server.id, connectionById) ?? null,
    });
    const status = decision.block?.code === "managed_mcp_server_disabled"
      ? "disabled"
      : decision.connection.allowed
        ? "ready"
        : decision.used?.authStatus === "expired" ? "authorization_expired" : "login_required";
    return {
      server,
      assignment,
      decision,
      status,
      account: agentMcpAccountFromDecision(decision, personalGrant),
      membersCanConnect: appAllowsMemberPersonalAccounts(server, personalAccountsEnabled),
    };
  });
}

export async function getManagedMcpRuntimeSnapshot(serverId: string, agentId: string): Promise<ManagedMcpRuntimeSnapshot> {
  const inventory = await listAgentManagedMcpInventoryRows(serverId, agentId);
  // Not granted to this Agent (revoked, or never granted automatically or by a person, a member's
  // personal grant included): no tools at all. The same decision as the call path (`admitFromRows`).
  const enabledGranted = inventory.filter((row) => row.server.enabled && mcpAgentGrantAllows(row.decision.grant));
  // An App this Agent has but cannot use yet (no usable Connection: never signed in, signing in,
  // expired, or the OAuth sign-in dropped) is ALSO listed apart, so an agent that reads this list
  // (raft-sdk) can tell the user it needs (re)connecting instead of acting as if it were never set
  // up. Its tools stay offered below: a call is what raises the Connect card.
  const unavailable = enabledGranted
    .filter((row) => row.server.authMode !== "none" && row.decision.block === null && !row.decision.connection.allowed)
    .map(({ server }) => ({ mcpServerId: server.id, serverName: server.name, status: "reconnect_required" as const }));
  // While an App has no catalogue, an Agent on a member's own account is offered that account's list
  // (effectiveMcpToolCatalog); one read for those Connections only, never a shared one's.
  const personalIds = enabledGranted
    .filter((row) => row.server.toolCatalog.length === 0 && row.decision.used?.ownerKind === "personal")
    .map((row) => row.decision.used!.id);
  const personalTools = new Map(personalIds.length === 0 ? [] : (await getDb()
    .select({ id: managedMcpCredentials.id, ownerKind: managedMcpCredentials.ownerKind, toolCatalog: managedMcpCredentials.toolCatalog })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.serverId, serverId), inArray(managedMcpCredentials.id, personalIds))))
    .map((row) => [row.id, row]));
  const apps: ManagedMcpRuntimeApp[] = enabledGranted.map(({ server, account, membersCanConnect }) => ({
    mcpServerId: server.id,
    serverName: server.name,
    account,
    membersCanConnect,
  }));
  return {
    catalogVersion: 1,
    ...(unavailable.length > 0 ? { unavailable } : {}),
    ...(apps.length > 0 ? { apps } : {}),
    tools: [...enabledGranted.flatMap(({ server, assignment, decision }) => {
      // Offered whatever the state of the Connection (missing, signing in, expired): a call is then
      // refused with `login_required`, which raises the card that tells a human what to fix. Hiding
      // the tools instead left nothing to call, so nobody was ever asked.
      const catalog = effectiveMcpToolCatalog(server.toolCatalog, decision.used ? personalTools.get(decision.used.id) ?? null : null).tools;
      return allowedMcpTools(catalog, assignment?.allowedTools).map((tool) => ({
        mcpServerId: server.id,
        serverName: server.name,
        toolName: tool.name,
        runtimeName: formatManagedMcpRuntimeToolName(server.id, tool.name),
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        configVersion: server.configVersion,
        assignmentVersion: assignment?.assignmentVersion ?? 1,
      }));
    }), ...raftAppsTools()],
  };
}


/**
 * Which Connection, if any, an Agent's MCP call may use. One rule for every MCP App (RFC 087 §5).
 *
 * Inputs are already narrowed to THIS App: `personal` is the member's Connection given to this Agent
 * (a personal grant), `boundCredential` the shared Connection the Agent is pinned to (looked up by id
 * and scoped to this App, null if it no longer exists), and `defaultCredential` the App's server
 * default. The caller must send exactly the credential this names and no other.
 *
 * Whether the Agent has the App at all (an explicit off, never granted) is decided before this
 * function (`admitFromRows`: managed_mcp_app_off). Then:
 *
 *   1. personal grant whose owner is still a member (not a guest, not retired) of the Server:
 *      its Connection ready and authorized for this endpoint → that Connection (`accountKind: 'personal'`)
 *      otherwise (expired, signed out, signing in, another endpoint) → login_required, waiting on
 *      its owner: NO fallback to the shared layer
 *   2. no personal grant (none given, taken back, revoked, or its owner left / became a guest / was
 *      retired): the admin layer, only for an Agent that holds the App apart from the personal
 *      grant (`sharedAccess`):
 *      connection_mode 'pinned'               → the bound shared Connection, or nothing
 *      no assignment row / 'default'          → the server default
 *   3. nothing usable                         → login_required (the Connect card)
 *
 * The rules with teeth: a pin whose Connection was deleted (or is not a shared Connection of this
 * App) does NOT fall back to the server default. A pin is an admin's deliberate narrowing; falling
 * back would silently re-grant, through another credential, access nobody chose. Nor does a
 * personal grant whose Connection cannot be used fall back to the shared account (yezizp,
 * #proj-apps:#120): an Agent a member gave their own account acts as that member, and acting as the
 * company account instead could write the App's data under the wrong identity (a comment posted as
 * the company, not the person). Only once the grant is gone does the shared layer apply again.
 * Every denial is the same `login_required`, so nothing here tells a caller whether a Connection
 * exists.
 *
 * An App whose auth mode is `none` needs no Connection: it is admitted with `credentialId: null`.
 */
export type McpAccountKind = "personal" | "shared";

type ManagedMcpAdmission =
  | { allowed: true; credentialId: null; accountKind: null }
  /** `accountKind`: whose account the call acts as (RFC 087 §8; surfaced on the call by a later change). */
  | { allowed: true; credentialId: string; accountKind: McpAccountKind }
  | { allowed: false; reason: "login_required" };

type AdmissionConnection = {
  id: string;
  authStatus: string;
  isServerDefault: boolean;
  ownerKind: McpAccountKind;
  /** `connectionAudienceMatches`: false when the secret was recorded for another server. */
  audienceMatches?: boolean;
};

export function admitManagedMcpCall(input: {
  requiresCredential: boolean;
  /** The member's Connection given to this Agent, and whether its owner may still act on this Server. */
  personal: (AdmissionConnection & { ownerIsMember: boolean }) | null;
  /** The Agent holds the App through the admin layer (granted automatically or by an enabled row), not only through `personal`. */
  sharedAccess: boolean;
  assignment: { connectionMode: "default" | "pinned"; boundConnectionId: string | null } | null;
  boundCredential: AdmissionConnection | null;
  defaultCredential: AdmissionConnection | null;
  /**
   * For an OAuth App: `server.oauth_status === 'connected'`, the mirror of its default Connection
   * that older binaries maintain. Only consulted when the admitted Connection IS the default, so a
   * Connection pinned to an Agent is judged by its own status alone.
   */
  appOAuthConnected?: boolean;
}): ManagedMcpAdmission {
  const deny = { allowed: false, reason: "login_required" } as const;
  if (!input.requiresCredential) return { allowed: true, credentialId: null, accountKind: null };
  // Waiting for sign-in, expired, or authorized for a different server than the App now points at.
  const usable = (connection: AdmissionConnection) => connection.authStatus === "ready" && connection.audienceMatches !== false;
  const { personal } = input;
  // A member's account given to this Agent and still theirs to give decides alone: usable, it is
  // used; not usable, the call waits for its owner to sign in again. Never another identity meanwhile.
  if (personal && personal.ownerKind === "personal" && personal.ownerIsMember) {
    return usable(personal) ? { allowed: true, credentialId: personal.id, accountKind: "personal" } : deny;
  }
  if (!input.sharedAccess) return deny;
  const pinned = input.assignment?.connectionMode === "pinned";
  const connection = pinned
    ? (input.assignment?.boundConnectionId ? input.boundCredential : null)
    : input.defaultCredential;
  if (!connection || connection.ownerKind !== "shared" || !usable(connection)) return deny;
  if (connection.isServerDefault && input.appOAuthConnected === false) return deny;
  return { allowed: true, credentialId: connection.id, accountKind: "shared" };
}

/**
 * Server-level reasons a call is refused before any Connection question is asked.
 *
 * Extracted so `executeManagedMcpCall` and `isMcpConnectionAuthorized` cannot drift: the card's
 * "executed" is defined as "the runtime would admit this call now", and that has to include the
 * states that refuse every Agent regardless of their Connection.
 */
export function managedMcpServerCallBlock(
  server: Pick<typeof managedMcpServers.$inferSelect, "enabled">,
): { code: ManagedMcpServiceError["code"]; message: string } | null {
  // An OAuth App whose sign-in is missing or expired is NOT blocked here: that is a question about
  // a Connection, answered by admission per Agent (a pinned Connection can be ready while the
  // default is not), and its refusal is `login_required`, which raises a Connect card.
  if (!server.enabled) return { code: "managed_mcp_server_disabled", message: "MCP server is disabled" };
  return null;
}

/** What admission reads from one App, one assignment row, one personal grant and the Connections they name. */
export interface McpAdmissionRows<C extends ConnectionFacts = ConnectionFacts> {
  server: Pick<ServerRow, "id" | "enabled" | "authMode" | "oauthStatus" | "endpointUrl"> & Partial<Pick<ServerRow, "membersCanConnect">>;
  assignment: Pick<AssignmentRow, "enabled" | "connectionMode" | "boundConnectionId"> | null;
  /** `mcpAutoGrantCoversAgent` for this Agent and App. */
  autoGranted: boolean;
  /** This Agent's personal grant for the App, as loaded (its Connection is scoped here). */
  personalGrant: McpPersonalGrantFacts<C> | null;
  /** The row named by `boundConnectionId`, as looked up (it may belong to another App; it is scoped here). */
  boundCredential: C | null;
  /** The App's server-default Connection. */
  defaultCredential: C | null;
  /**
   * The account model's rows (#wg-apps-ux:#61), given while the Server flag `mcp_account_model` is
   * on: then they alone decide (`resolveMcpAppAccount`), and the assignment, pin, default and vouch
   * above are not read.
   */
  accountModel?: McpAccountModelRows<C> | null;
}

export interface McpAdmissionDecision<C extends ConnectionFacts = ConnectionFacts> {
  /** Refused before any Connection question: the App is disabled, or this Agent does not have it. */
  block: { code: "managed_mcp_server_disabled" | "managed_mcp_app_off"; message: string } | null;
  grant: ManagedMcpAgentGrant;
  /** Whether the Connection this Agent would use is admitted, judged even when `block` is set. */
  connection: ReturnType<typeof admitManagedMcpCall>;
  /** That Connection (scoped to this App), or the one a refusal is about; null when there is none. */
  used: C | null;
}

/**
 * THE admission decision, from rows already loaded. Pure, so the call path (`executeManagedMcpCall`),
 * `isMcpConnectionAuthorized`, the runtime snapshot and an Agent's catalogue (`agentConnectionView`)
 * cannot disagree: each loads the rows its own way and asks this. Order: a disabled App, then the
 * grant (revoked / never granted; a member's personal grant counts, an explicit off beats it), then
 * the Connection (`admitManagedMcpCall`).
 */
export function admitFromRows<C extends ConnectionFacts>(input: McpAdmissionRows<C>): McpAdmissionDecision<C> {
  if (input.accountModel) {
    const { uses: _uses, status: _status, ...decision } = resolveMcpAppAccount({
      server: input.server,
      personalGrant: input.personalGrant,
      model: input.accountModel,
    });
    return decision;
  }
  const { server, assignment } = input;
  const requiresCredential = server.authMode !== "none";
  // A personal grant counts only for an App that has accounts, with a personal Connection of this
  // App (the table's trigger guarantees it; checked again here) whose owner is still a member.
  const personalGrant = requiresCredential && input.personalGrant?.connection.mcpServerId === server.id
    && input.personalGrant.connection.ownerKind === "personal"
    ? input.personalGrant
    : null;
  const grant = mcpAgentGrant(assignment, input.autoGranted, personalGrant?.ownerIsMember === true);
  const sharedAccess = mcpAgentGrantAllows(mcpAgentGrant(assignment, input.autoGranted, false));
  const pinned = assignment?.connectionMode === "pinned";
  // A bound id from another App is not this App's Connection: refused, never followed.
  const boundCredential = pinned && assignment?.boundConnectionId && input.boundCredential?.mcpServerId === server.id
    && input.boundCredential.id === assignment.boundConnectionId
    ? input.boundCredential
    : null;
  const defaultCredential = input.defaultCredential?.mcpServerId === server.id && input.defaultCredential.isServerDefault
    ? input.defaultCredential
    : null;
  const judged = (row: C | null) => row && { ...row, audienceMatches: connectionAudienceMatches(row, server) };
  const connection = admitManagedMcpCall({
    requiresCredential,
    personal: personalGrant && { ...judged(personalGrant.connection)!, ownerIsMember: personalGrant.ownerIsMember },
    sharedAccess,
    assignment: assignment ? { connectionMode: assignment.connectionMode, boundConnectionId: assignment.boundConnectionId } : null,
    boundCredential: judged(boundCredential),
    defaultCredential: judged(defaultCredential),
    ...(server.authMode === "oauth" ? { appOAuthConnected: server.oauthStatus === "connected" } : {}),
  });
  const serverBlock = managedMcpServerCallBlock(server);
  const block = serverBlock
    ? { code: "managed_mcp_server_disabled" as const, message: serverBlock.message }
    : grant === "revoked"
      ? { code: "managed_mcp_app_off" as const, message: "This MCP App was revoked for this agent" }
      : grant === "not_granted"
        ? { code: "managed_mcp_app_off" as const, message: "This MCP App is not granted to this agent" }
        : null;
  const adminLayer = pinned ? boundCredential : defaultCredential;
  // A live personal grant is the only layer this Agent's calls may use (`admitManagedMcpCall`).
  const personalDecides = personalGrant?.ownerIsMember === true;
  const used = !requiresCredential
    ? null
    : personalDecides
      ? personalGrant!.connection
      : sharedAccess ? adminLayer : null;
  return { block, grant, connection, used };
}

/**
 * Loads the rows admission needs (scoped to this App and Agent) and runs `admitFromRows`.
 * The ONLY place the call path and `isMcpConnectionAuthorized` get their answer from, so the
 * "would the runtime admit this now?" question cannot be answered two ways.
 */
async function admitWithConnections(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  server: McpAdmissionRows["server"],
  assignment: Pick<AssignmentRow, "enabled" | "connectionMode" | "boundConnectionId"> | null,
  autoGranted: boolean,
): Promise<McpAdmissionDecision<CredentialRow> & {
  credentials: CredentialRow[];
  personalGrant: McpPersonalGrantFacts<CredentialRow> | null;
  /** The account-model rows, while `mcp_account_model` is on; null under the old rule. */
  accountModel: { excluded: boolean; creatorOff: boolean; adminExcluded: boolean; namedSharedConnectionId: string | null } | null;
}> {
  const pinned = assignment?.connectionMode === "pinned";
  const accountModel = await mcpAccountModelEnabled(serverId, executor)
    ? await loadMcpAccountModelPair(executor, serverId, agentId, server.id)
    : null;
  const [boundCredential, defaultCredential, personalGrant] = await Promise.all([
    pinned && assignment?.boundConnectionId
      ? executor.select().from(managedMcpCredentials).where(and(
          eq(managedMcpCredentials.id, assignment.boundConnectionId),
          eq(managedMcpCredentials.serverId, serverId),
          eq(managedMcpCredentials.mcpServerId, server.id),
        )).limit(1).then((rows) => rows[0] ?? null)
      : null,
    pinned ? null : loadDefaultConnection(serverId, server.id, executor),
    // The grant, its whole Connection (the call sends its secret), its owner's membership and handle
    // (a refusal names whose sign-in it waits on): one read.
    executor
      .select({ connection: managedMcpCredentials, ownerIsMember: personalOwnerIsMember, ownerHandle: users.name })
      .from(managedMcpPersonalGrants)
      .innerJoin(managedMcpCredentials, eq(managedMcpCredentials.id, managedMcpPersonalGrants.connectionId))
      .leftJoin(users, eq(users.id, managedMcpCredentials.ownerUserId))
      .where(and(
        eq(managedMcpPersonalGrants.serverId, serverId),
        eq(managedMcpPersonalGrants.agentId, agentId),
        eq(managedMcpPersonalGrants.mcpServerId, server.id),
      ))
      .limit(1)
      .then((rows) => rows[0]
        ? { connection: rows[0].connection, ownerIsMember: rows[0].ownerIsMember === true, ownerHandle: rows[0].ownerHandle }
        : null),
  ]);
  return {
    ...admitFromRows({ server, assignment, autoGranted, personalGrant, boundCredential, defaultCredential, accountModel }),
    credentials: (accountModel
      ? [personalGrant?.connection, accountModel.namedAccount, accountModel.defaultAccount]
      : [personalGrant?.connection, boundCredential, defaultCredential]
    ).filter((row): row is CredentialRow => row != null),
    personalGrant,
    accountModel: accountModel
      ? { excluded: accountModel.excluded, creatorOff: accountModel.creatorOff, adminExcluded: accountModel.adminExcluded, namedSharedConnectionId: accountModel.namedAccount?.id ?? null }
      : null,
  };
}

/**
 * Is this Agent REALLY authorized to use this MCP App right now?
 *
 * Exists so the `integration:connect_mcp` action card can be marked executed against the world
 * rather than against a client's claim (@Huarong). It uses `admitWithConnections`, the same path the
 * runtime call takes, so a card can never say "connected" for an Agent that is still refused.
 */
export async function isMcpConnectionAuthorized(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<boolean> {
  return (await agentMcpAdmission(executor, serverId, agentId, mcpServerId)).authorized;
}

/**
 * The Connection this Agent's calls to the App are admitted with right now, or null when they are
 * refused (or the App needs no Connection). Same decision as `isMcpConnectionAuthorized`.
 */
export async function admittedMcpConnectionId(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<string | null> {
  const admission = await agentMcpAdmission(executor, serverId, agentId, mcpServerId);
  return admission.authorized ? admission.credentialId : null;
}

/**
 * The account this Agent's calls to the App are admitted with right now (RFC 087 §5: its personal
 * grant first, then its shared pin or the default), or null when they are refused or the App needs
 * no Connection. Same decision as `isMcpConnectionAuthorized`; for the Connect card's "Uses …".
 */
export async function admittedMcpAccount(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<{ connectionId: string; kind: McpAccountKind } | null> {
  const admission = await agentMcpAdmission(executor, serverId, agentId, mcpServerId);
  return admission.authorized && admission.credentialId && admission.accountKind
    ? { connectionId: admission.credentialId, kind: admission.accountKind }
    : null;
}

/**
 * The refusal this Agent's calls to the App get right now when only the owner of its personal
 * account can lift it (its personal grant decides, and that Connection can't be used:
 * `personalConnectionRefusal`), else null. For `raft integration login`, which must not post a
 * Connect card nobody could resolve; same decision as the call path.
 */
export async function mcpPersonalOwnerWaitRefusal(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<ManagedMcpServiceError | null> {
  return (await agentMcpAdmission(executor, serverId, agentId, mcpServerId)).personalOwnerWait;
}

async function agentMcpAdmission(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<{
  authorized: boolean;
  credentialId: string | null;
  accountKind: McpAccountKind | null;
  /** Refused only because the Agent's personal account needs its owner to sign in again. */
  personalOwnerWait: ManagedMcpServiceError | null;
}> {
  const [row] = await executor
    .select({
      server: managedMcpServers,
      assignment: managedMcpAssignments,
      agent: { creatorType: agents.creatorType, creatorId: agents.creatorId },
    })
    .from(managedMcpServers)
    .innerJoin(agents, and(eq(agents.id, agentId), eq(agents.serverId, serverId)))
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.agentId, agentId),
    ))
    .where(and(eq(managedMcpServers.id, mcpServerId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!row) return { authorized: false, credentialId: null, accountKind: null, personalOwnerWait: null };
  // The call path's own decision (`admitFromRows`): a disabled App, a revoked or never-granted App,
  // and a Connection problem all mean "not authorized".
  const autoGranted = mcpAutoGrantCoversAgent(row.server, row.agent);
  const decision = await admitWithConnections(executor, serverId, agentId, row.server, row.assignment, autoGranted);
  const authorized = decision.block === null && decision.connection.allowed;
  if (decision.connection.allowed) {
    return { authorized, credentialId: decision.connection.credentialId, accountKind: decision.connection.accountKind, personalOwnerWait: null };
  }
  // As the call path refuses it (`admissionRefusal`), only when nothing before the Connection refuses.
  const personalOwnerWait = decision.block === null && decision.personalGrant?.ownerIsMember
    ? personalConnectionRefusal(row.server.name, decision.personalGrant.ownerHandle)
    : null;
  return { authorized, credentialId: null, accountKind: null, personalOwnerWait };
}

/**
 * The account this Agent is on for the App now, whatever its readiness (#wg-apps-ux:#61, §6): the
 * Connection admission would use (`admitFromRows`'s `used`: a live member's personal grant, else
 * its shared pin or the default while the Agent holds the App), with its owner; null when it is on
 * none (not granted, turned off, or the App has no such Connection). `explicitlyOff`: someone turned
 * the App off for this Agent (`enabled = false`), a decision of its own, under the old rule.
 * `excluded`: while `mcp_account_model` is on, the Agent has an exclusion on the App (an admin's, or
 * the backfill's from `enabled = false`); `explicitlyOff` is then false, the old column being only
 * the exclusion's mirror (#wg-apps-ux:#61 dual-write). Read in the caller's
 * transaction (writePersonalGrants: under the App's lock). The App being off on the Server is not
 * asked: it changes nobody's account.
 */
export async function mcpAccountInUse(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<McpAccountInUseFacts> {
  const [row] = await executor
    .select({
      server: managedMcpServers,
      assignment: managedMcpAssignments,
      agent: { creatorType: agents.creatorType, creatorId: agents.creatorId },
    })
    .from(managedMcpServers)
    .innerJoin(agents, and(eq(agents.id, agentId), eq(agents.serverId, serverId)))
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.agentId, agentId),
    ))
    .where(and(eq(managedMcpServers.id, mcpServerId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!row) return { used: null, explicitlyOff: false };
  const decision = await admitWithConnections(executor, serverId, agentId, row.server, row.assignment, mcpAutoGrantCoversAgent(row.server, row.agent));
  // A live member's personal grant counts as "in use" whether or not it takes effect right now: with
  // the account model on, an exclusion the account can't override leaves admission's `used` null while
  // the grant stands, and a give must never replace it (Tenny 858e197a).
  const grant = decision.personalGrant;
  const used = grant && grant.ownerIsMember ? grant.connection : decision.used;
  const model = decision.accountModel;
  return {
    used: used ? { connectionId: used.id, ownerKind: used.ownerKind, ownerUserId: used.ownerUserId ?? null } : null,
    explicitlyOff: model === null && row.assignment?.enabled === false,
    ...(model ? {
      creatorOff: model.creatorOff,
      adminExcluded: model.adminExcluded,
      namedSharedConnectionId: model.namedSharedConnectionId,
      personalGrantOwnerUserId: grant && grant.ownerIsMember ? grant.connection.ownerUserId ?? null : null,
    } : {}),
  };
}

/**
 * Closes every open Connect card for this App whose Agent the runtime would now admit.
 *
 * For writes that change admission for many Agents at once (a new server default, a completed
 * sign-in): the Agents are the ones with an open card for the App, each re-judged with the same
 * predicate the call path uses. Returns how many cards were closed.
 */
export async function resolveAdmittedConnectionCardsForApp(
  executor: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; userId: string },
  /** Collects each closed card's message, for the caller to announce after commit. */
  closedCards?: string[],
): Promise<number> {
  const open = await executor
    .selectDistinct({ agentId: actionCards.requesterAgentId })
    .from(actionCards)
    .where(and(
      eq(actionCards.serverId, input.serverId),
      eq(actionCards.actionType, "integration:connect_mcp"),
      eq(actionCards.state, "prepared"),
      sql`${actionCards.payload} ->> 'mcpServerId' = ${input.mcpServerId}`,
    ));
  let resolved = 0;
  for (const { agentId } of open) {
    // connect_mcp cards are agent-asked; a person's card never matches the type filter.
    if (!agentId) continue;
    const closed = await resolveOpenMcpConnectionCard(executor, {
      serverId: input.serverId,
      agentId,
      mcpServerId: input.mcpServerId,
      userId: input.userId,
      authorized: await isMcpConnectionAuthorized(executor, input.serverId, agentId, input.mcpServerId),
    });
    if (closed) {
      resolved += 1;
      closedCards?.push(closed.messageId);
    }
  }
  return resolved;
}

async function recordManagedMcpUsage(input: {
  serverId: string;
  agentId: string;
  mcpServerId: string;
  toolName: string;
  accountKind: McpAccountKind | null;
}): Promise<void> {
  // This records successful Server admission, before provider I/O. Arguments
  // and results never enter the audit ledger; the Agent usage view needs only
  // the MCP identity, aggregate count, most recently admitted tool, and (for
  // credentialed Apps) which account kind was admitted (RFC 087 §8, O5).
  await recordIntegrationAuditEvent({
    serverId: input.serverId,
    eventType: "managed_mcp.tool_invocation_admitted",
    outcome: "success",
    source: "api",
    actor: { type: "agent", id: input.agentId },
    subject: { type: "agent", id: input.agentId },
    target: { type: "managed_mcp_server", id: input.mcpServerId },
    metadata: { toolName: input.toolName, ...(input.accountKind ? { accountKind: input.accountKind } : {}) },
  });
}

/**
 * The call path's refusal for a Connection admission denied. Always `login_required`, which raises the
 * Connect card so a human can fix it.
 */
function connectionRefusal(): ManagedMcpServiceError {
  return new ManagedMcpServiceError("MCP connection is not authorized for this agent", "managed_mcp_login_required");
}

/**
 * The refusal of an Agent whose personal grant decides its calls (`admitManagedMcpCall`: the owner is
 * still a member) but whose Connection cannot be used: expired, signed out, signing in, or authorized
 * for another endpoint. Still `login_required`, worded for the agent: only the owner can fix it, Raft
 * does not switch to another account meanwhile, and no Connect card is raised for it
 * (`waitsOnPersonalOwner`; the owner is told by `notifyMcpConnectionNeedsSignIn`).
 */
function personalConnectionRefusal(appName: string, ownerHandle: string | null | undefined): ManagedMcpServiceError {
  const handle = ownerHandle ? flattenManagedMcpPromptText(ownerHandle) : "";
  const owner = handle ? `@${handle}` : "the member who gave it to you";
  const account = handle ? `@${handle}'s personal account` : "a member's personal account";
  const app = formatManagedMcpPromptName(appName);
  const error = new ManagedMcpServiceError(
    `${app} uses ${account}, which needs signing in again; only ${owner} can do that, in Raft (Settings › Apps). `
      + "Raft will not use another account for these calls meanwhile, and no connection request was posted. "
      + `Tell the person who asked (or ${owner}); retrying will not help until ${owner} signs in again.`,
    "managed_mcp_login_required",
    true,
  );
  error.waitsOnPersonalOwner = true;
  return error;
}

/** A shared Connection whose sign-in a person has to renew: what `sharedConnectionRefusal` needs of it. */
type SharedSignInConnection = { ownerKind?: "shared" | "personal"; authStatus: string; authorizedEndpointUrl: string | null };

/** Whether `connection` is a shared (or server default) OAuth Connection that needs signing in again. */
function sharedConnectionNeedsSignIn(
  authMode: string,
  connection: SharedSignInConnection | null | undefined,
): connection is SharedSignInConnection {
  return authMode === "oauth" && !!connection && connection.ownerKind !== "personal" && connectionNeedsSignInAgain(connection);
}

/**
 * The refusal of an Agent whose shared Connection (the App's default, or the one it is pinned to)
 * needs signing in again: its sign-in expired (the provider refused to renew it), or the App's
 * address changed. Still `login_required` (the Connect card is raised as before), worded for the
 * agent: only a Server owner or admin can sign it in again, and retrying will not help until then.
 * "They have been told" only when the sign-in notice is in their notifications (`told`).
 */
function sharedConnectionRefusal(appName: string, connection: SharedSignInConnection, told: boolean): ManagedMcpServiceError {
  const app = formatManagedMcpPromptName(appName);
  const state = connection.authStatus === "expired"
    ? "has expired and needs signing in again"
    : "needs signing in again because the App's address changed";
  return new ManagedMcpServiceError(
    `The shared ${app} connection on this server ${state}; only a server owner or admin can do that, in Raft (Settings › Apps › ${app}). `
      + (told ? "They have been told. " : "")
      + "Tell the person who asked; retrying will not help until one of them signs in again.",
    "managed_mcp_login_required",
    true,
  );
}

/** The refusal for an admission that did not admit (`decision.connection.allowed === false`). */
function admissionRefusal(
  appName: string,
  personalGrant: { ownerIsMember: boolean; ownerHandle?: string | null } | null,
  shared: { connection: SharedSignInConnection; told: boolean } | null,
): ManagedMcpServiceError {
  if (personalGrant?.ownerIsMember) return personalConnectionRefusal(appName, personalGrant.ownerHandle);
  // "Not authorized for this agent" stays for everything else (no Connection, never signed in, ...).
  return shared ? sharedConnectionRefusal(appName, shared.connection, shared.told) : connectionRefusal();
}

type ManagedMcpToolCaller = typeof callManagedMcpTool;
type ManagedMcpOAuthToolCaller = typeof callManagedMcpOAuthTool;

export async function executeManagedMcpCall(
  serverId: string,
  agentId: string,
  request: ManagedMcpCallRequest,
  callTool: ManagedMcpToolCaller = callManagedMcpTool,
  callOAuthTool: ManagedMcpOAuthToolCaller = callManagedMcpOAuthTool,
): Promise<ManagedMcpCallResult> {
  if (request.mcpServerId === RAFT_APPS_MCP_SERVER_ID) return executeRaftAppsTool(serverId, agentId, request, callTool, callOAuthTool);
  const agent = await requireAgent(serverId, agentId);
  const db = getDb();
  // The credential is NOT joined here: "a credential for this MCP" is the wrong question once an
  // App can have several Connections. Admission below names the one this Agent may use.
  const [row] = await db.select({ server: managedMcpServers, assignment: managedMcpAssignments })
    .from(managedMcpServers)
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.agentId, agentId),
    ))
    .where(and(
      eq(managedMcpServers.id, request.mcpServerId),
      eq(managedMcpServers.serverId, serverId),
    ))
    .limit(1);
  if (!row) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  const serverBlock = managedMcpServerCallBlock(row.server);
  if (serverBlock) throw new ManagedMcpServiceError(serverBlock.message, serverBlock.code);
  if (row.server.configVersion !== request.expectedConfigVersion) throw new ManagedMcpServiceError("MCP server configuration changed", "managed_mcp_config_stale");
  // The per-App `list_tools` / `call_tool` of an earlier snapshot: the same grant and admission checks as a real
  // tool below; the tool restriction applies to the tool `call_tool` names, in the nested call.
  const namedGeneric = genericToolKind(row.server, request.toolName);
  const generic = namedGeneric;
  // An App with no catalogue yet: an Agent on a member's own account is checked against that account's
  // list (effectiveMcpToolCatalog), which only admission can name; checked below, after admission.
  if (generic === null && row.server.toolCatalog.length > 0 && !row.server.toolCatalog.some((tool) => tool.name === request.toolName)) throw new ManagedMcpServiceError("MCP tool is not in the current catalog", "managed_mcp_tool_not_allowed");
  // Refused exactly where the snapshot does not offer them (an auth-less App, an Agent limited to no tools).
  if (generic !== null && !offersGenericTools(row.server, row.assignment)) throw new ManagedMcpServiceError("MCP tool is not allowed for this agent", "managed_mcp_tool_not_allowed");
  // No assignment inherits the App with its server default; explicit restrictions always govern
  // admission, including calls from older runtimes with stale snapshots.
  //
  // ⚠️ Order matters. A tool restriction and "switched off" are not Connection problems: no amount
  // of connecting widens `allowedTools` or turns the App back on, so neither may answer
  // `login_required` (which raises a Connect card that could never resolve anything).
  if (row.assignment && generic === null) {
    if (row.assignment.allowedTools !== null && !row.assignment.allowedTools.includes(request.toolName)) {
      throw new ManagedMcpServiceError("MCP tool is not allowed for this agent", "managed_mcp_tool_not_allowed");
    }
  }
  // The credential this call may use, and the ONLY one it may send. Lookups are scoped to THIS App,
  // so a pin naming another App's Connection resolves to nothing and is refused, not followed.
  // Revoked / never granted is decided here too (`admitFromRows`), before any Connection question.
  const autoGranted = mcpAutoGrantCoversAgent(row.server, agent);
  const { block, connection: admission, credentials, used, personalGrant } = await admitWithConnections(
    db, serverId, agentId, row.server, row.assignment, autoGranted,
  );
  if (block) throw new ManagedMcpServiceError(block.message, block.code);
  if (!admission.allowed) {
    // A Connection that needs signing in again: tell whoever can fix it (once per expiry; a retry
    // costs no query), since a call without a conversation raises no Connect card (#proj-apps:#70,
    // RFC 087 §7.3). `used` is the Connection the refusal is about: a live personal grant's own
    // (routed only to its owner, naming the Agents waiting on it), else the shared one (managers).
    let notice: McpSignInNoticeResult = "not_needed";
    if (row.server.authMode === "oauth" && used) {
      notice = await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId, mcpServerId: row.server.id, connection: used });
    }
    throw admissionRefusal(
      row.server.name,
      personalGrant,
      sharedConnectionNeedsSignIn(row.server.authMode, used) ? { connection: used, told: notice === "told" } : null,
    );
  }
  // Take the credential admission NAMED; never re-derive one.
  const credential = admission.credentialId === null
    ? null
    : credentials.find((row) => row.id === admission.credentialId) ?? null;
  // The App's list, or (only while the App has none) the list of the member's own account this Agent
  // is on. Never a personal list for an Agent on the shared account or a legacy pin.
  const catalog = effectiveMcpToolCatalog(row.server.toolCatalog, credential).tools;
  if (generic === null && !catalog.some((tool) => tool.name === request.toolName)) throw new ManagedMcpServiceError("MCP tool is not in the current catalog", "managed_mcp_tool_not_allowed");
  const accountMeta = admission.accountKind ? { account: { kind: admission.accountKind } } : {};
  if (generic === "list") return { ...listToolsResult({ ...row.server, toolCatalog: catalog }, row.assignment), ...accountMeta };
  if (generic === "call") {
    const name = request.arguments.name;
    const args = request.arguments.arguments ?? {};
    // Names come from the App's setup and the remote server: quoted on one line (formatManagedMcpPromptName).
    const appName = formatManagedMcpPromptName(row.server.name);
    if (typeof name !== "string" || name.trim() === "") {
      throw new ManagedMcpServiceError(`${MANAGED_MCP_CALL_TOOL_TOOL} needs "name": one of ${appName}'s tools (see ${MANAGED_MCP_LIST_TOOLS_TOOL})`, "managed_mcp_tool_not_allowed", true);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new ManagedMcpServiceError(`${MANAGED_MCP_CALL_TOOL_TOOL} needs "arguments" as an object`, "managed_mcp_tool_not_allowed", true);
    }
    if (!catalog.some((tool) => tool.name === name)) {
      throw new ManagedMcpServiceError(`${appName} has no tool named ${formatManagedMcpPromptName(name)}; call ${RAFT_APP_TOOLS_TOOL} for its current tools`, "managed_mcp_tool_not_allowed", true);
    }
    // The named tool goes through this whole function again, as a native call would: catalogue,
    // allowedTools, grant, admission, Connection, usage audit, provider call. It is a real tool of
    // the catalogue (checked above), so it cannot be a generic tool again. A refusal is about that
    // tool, so it names it rather than `call_tool`.
    return executeManagedMcpCall(serverId, agentId, { ...request, toolName: name, arguments: args as Record<string, unknown> }, callTool, callOAuthTool)
      .catch((error: unknown) => {
        if (error instanceof ManagedMcpServiceError && error.toolName === undefined) error.toolName = name;
        throw error;
      });
  }
  if (!credential && admission.credentialId !== null) {
    throw new ManagedMcpServiceError("MCP connection is not authorized for this agent", "managed_mcp_login_required");
  }
  await recordManagedMcpUsage({
    serverId,
    agentId,
    mcpServerId: row.server.id,
    toolName: request.toolName,
    accountKind: admission.accountKind,
  });
  if (row.server.authMode === "oauth") {
    try {
      // Under THIS Connection's lease, with its tokens: a pinned Agent never borrows the default's.
      const result = await withManagedMcpOAuth(
        serverId,
        row.server.id,
        (server, provider) => callOAuthTool({
          endpoint: server.endpointUrl,
          provider,
          name: request.toolName,
          arguments: request.arguments,
        }),
        request.expectedConfigVersion,
        credential!.id,
      );
      return { ...result, ...accountMeta };
    } catch (error) {
      // The sign-in expired (refresh failed) and the Connection is now marked `expired`. To the Agent
      // this is the same Connection problem admission refuses, so it gets the same refusal: a
      // personal account's waits on its owner (no card), a shared one's raises the card.
      if (
        (error instanceof ManagedMcpGatewayError || error instanceof ManagedMcpOAuthError)
        && error.code === "managed_mcp_oauth_required"
      ) {
        if (admission.accountKind === "personal") throw personalConnectionRefusal(row.server.name, personalGrant?.ownerHandle);
        // A shared Connection this call just found expired (withManagedMcpOAuth marked it and sent
        // the notice): read as it is now, so the refusal says so only while it still needs a sign-in.
        const [current] = await db.select().from(managedMcpCredentials)
          .where(eq(managedMcpCredentials.id, credential!.id))
          .limit(1);
        if (sharedConnectionNeedsSignIn(row.server.authMode, current)) {
          const notice = await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId, mcpServerId: row.server.id, connection: current });
          throw sharedConnectionRefusal(row.server.name, current, notice === "told");
        }
        throw connectionRefusal();
      }
      throw error;
    }
  }
  const result = await callTool({
    endpoint: row.server.endpointUrl,
    headers: row.server.authMode === "headers" ? decryptManagedMcpHeaders(credential?.encryptedHeaders) : {},
    name: request.toolName,
    arguments: request.arguments,
  });
  return { ...result, ...accountMeta };
}

/* ------------------------------------------------------------------ Raft Apps tools */

type InventoryApp = Awaited<ReturnType<typeof listAgentMcpAppsForIntegrationInventory>>[number];

function raftAppLoginCommand(app: Pick<InventoryApp, "id">): string {
  return `raft integration login --service ${JSON.stringify(app.id)} --target <channel-or-thread>`;
}

function raftAppsResult(text: string, structuredContent: Record<string, unknown>): ManagedMcpCallResult {
  return { content: [{ type: "text", text }], isError: false, structuredContent };
}

/** `raft_apps_list`: the `raft integration list` inventory, with the next step for each App. */
function raftAppsListResult(apps: readonly InventoryApp[]): ManagedMcpCallResult {
  if (apps.length === 0) {
    return raftAppsResult("No MCP Apps are available to you on this Raft Server. There is nothing to request.", { apps: [] });
  }
  const rows = apps.map((app) => {
    const granted = app.grant === undefined || app.grant === "granted";
    const whoCanConnect = formatManagedMcpWhoCanConnect(app.membersCanConnect === true, "connect");
    const accountNote = app.account ? ` (${formatManagedMcpAccountLabel(app.account)})` : "";
    const next = app.state === "disabled"
      ? "switched off on this Server; a Server owner/admin can switch it on"
      : granted && app.state === "ready"
        ? `ready${accountNote}: call its tools (or ${RAFT_APP_CALL_TOOL})`
        : `${granted ? "not connected for you yet" : "you do not have it yet"}: run \`${raftAppLoginCommand(app)}\` to ask a person for it`
          + (granted ? ` (${whoCanConnect}), or call one of its tools (or ${RAFT_APP_CALL_TOOL}) from a conversation, which asks there` : "");
    return {
      id: app.id,
      name: app.name,
      description: app.description,
      grant: app.grant ?? "granted",
      state: app.state,
      account: app.account ?? null,
      membersCanConnect: app.membersCanConnect ?? false,
      toolCount: app.toolCount,
      next,
    };
  });
  const text = `${rows.length} MCP App${rows.length === 1 ? "" : "s"} on this Raft Server:\n`
    + rows.map((row) => `- ${formatManagedMcpPromptName(row.name)} (id ${row.id}): ${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}; ${row.next}`).join("\n");
  return raftAppsResult(text, { apps: rows });
}

/** The `app` argument: an id, or an exact name; an ambiguous name lists the ids it could mean. */
function resolveRaftApp(apps: readonly InventoryApp[], value: unknown): InventoryApp {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ManagedMcpServiceError(`"app" is required: an App id or exact name from ${RAFT_APPS_LIST_TOOL}`, "managed_mcp_tool_not_allowed");
  }
  const wanted = value.trim();
  const byId = apps.find((app) => app.id === wanted);
  if (byId) return byId;
  const byName = apps.filter((app) => app.name === wanted);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new ManagedMcpServiceError(`Several MCP Apps are named "${wanted}"; name one by id: ${byName.map((app) => app.id).join(", ")}`, "managed_mcp_tool_not_allowed");
  }
  throw new ManagedMcpServiceError(
    apps.length === 0
      ? "No MCP Apps are available to you on this Raft Server. There is nothing to request."
      : `No MCP App "${wanted}" is available to you; call ${RAFT_APPS_LIST_TOOL} for the ones that are`,
    "managed_mcp_server_not_found",
  );
}

/**
 * The checks a call to the App would pass before its tool is looked at: the App is on, this Agent
 * has it (`admitFromRows` grant), and a Connection admits it. Throws what that call would throw.
 */
async function admitAgentForApp(serverId: string, agentId: string, appId: string) {
  const agent = await requireAgent(serverId, agentId);
  const db = getDb();
  const [row] = await db.select({ server: managedMcpServers, assignment: managedMcpAssignments })
    .from(managedMcpServers)
    .leftJoin(managedMcpAssignments, and(
      eq(managedMcpAssignments.mcpServerId, managedMcpServers.id),
      eq(managedMcpAssignments.serverId, serverId),
      eq(managedMcpAssignments.agentId, agentId),
    ))
    .where(and(eq(managedMcpServers.id, appId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!row) throw new ManagedMcpServiceError("MCP server not found", "managed_mcp_server_not_found");
  const autoGranted = mcpAutoGrantCoversAgent(row.server, agent);
  const { block, connection, personalGrant, credentials, used } = await admitWithConnections(db, serverId, agentId, row.server, row.assignment, autoGranted);
  if (block) throw new ManagedMcpServiceError(block.message, block.code);
  if (!connection.allowed) {
    // A shared Connection that needs signing in again is refused as the App's own tool call is
    // (`executeManagedMcpCall`), with the notice its admins get (once per expiry).
    const shared = sharedConnectionNeedsSignIn(row.server.authMode, used) && !personalGrant?.ownerIsMember
      ? {
          connection: used,
          told: await notifyMcpConnectionNeedsSignIn({ trigger: "admission", serverId, mcpServerId: row.server.id, connection: used }) === "told",
        }
      : null;
    throw admissionRefusal(row.server.name, personalGrant, shared);
  }
  // `server.toolCatalog` is the list this Agent is checked against (effectiveMcpToolCatalog): the
  // App's, or while it has none, the list of the member's own account the Agent is on.
  const credential = connection.credentialId === null ? null : credentials.find((entry) => entry.id === connection.credentialId) ?? null;
  const toolCatalog = effectiveMcpToolCatalog(row.server.toolCatalog, credential).tools;
  return { ...row, server: { ...row.server, toolCatalog }, accountKind: connection.accountKind };
}

async function executeRaftAppsTool(
  serverId: string,
  agentId: string,
  request: ManagedMcpCallRequest,
  callTool: ManagedMcpToolCaller,
  callOAuthTool: ManagedMcpOAuthToolCaller,
): Promise<ManagedMcpCallResult> {
  await requireAgent(serverId, agentId);
  const apps = await listAgentMcpAppsForIntegrationInventory(serverId, agentId);
  if (request.toolName === RAFT_APPS_LIST_TOOL) return raftAppsListResult(apps);
  if (request.toolName !== RAFT_APP_TOOLS_TOOL && request.toolName !== RAFT_APP_CALL_TOOL) {
    throw new ManagedMcpServiceError(`There is no Raft Apps tool named "${request.toolName}"`, "managed_mcp_tool_not_allowed");
  }
  const app = resolveRaftApp(apps, request.arguments.app);
  try {
    let row: Awaited<ReturnType<typeof admitAgentForApp>>;
    try {
      row = await admitAgentForApp(serverId, agentId, app.id);
    } catch (error) {
      // Not this Agent's App: no card (connecting would not grant it); say how to ask for it.
      if (error instanceof ManagedMcpServiceError && error.code === "managed_mcp_app_off") {
        throw new ManagedMcpServiceError(
          `You do not have the MCP App ${formatManagedMcpPromptName(app.name)} (${app.grant === "revoked" ? "revoked" : "not granted"}). Ask a person for it: ${raftAppLoginCommand(app)}`,
          "managed_mcp_app_off",
        );
      }
      throw error;
    }
    if (request.toolName === RAFT_APP_TOOLS_TOOL) {
      return {
        ...listToolsResult(row.server, row.assignment),
        ...(row.accountKind ? { account: { kind: row.accountKind } } : {}),
      };
    }
    const name = request.arguments.name;
    const args = request.arguments.arguments ?? {};
    if (typeof name !== "string" || name.trim() === "") {
      throw new ManagedMcpServiceError(`${RAFT_APP_CALL_TOOL} needs "name": one of ${formatManagedMcpPromptName(app.name)}'s tools (see ${RAFT_APP_TOOLS_TOOL})`, "managed_mcp_tool_not_allowed", true);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new ManagedMcpServiceError(`${RAFT_APP_CALL_TOOL} needs "arguments" as an object`, "managed_mcp_tool_not_allowed", true);
    }
    if (!row.server.toolCatalog.some((tool) => tool.name === name)) {
      throw new ManagedMcpServiceError(`${formatManagedMcpPromptName(app.name)} has no tool named ${formatManagedMcpPromptName(name)}; call ${RAFT_APP_TOOLS_TOOL} for its current tools`, "managed_mcp_tool_not_allowed", true);
    }
    // The named tool takes the whole native path again: catalogue, allowedTools, grant, admission,
    // Connection, usage audit, provider call. It is a real catalogue tool, so it is never re-routed.
    return await executeManagedMcpCall(serverId, agentId, {
      ...request,
      mcpServerId: app.id,
      toolName: name,
      arguments: args as Record<string, unknown>,
      expectedConfigVersion: row.server.configVersion,
      expectedAssignmentVersion: row.assignment?.assignmentVersion ?? 1,
    }, callTool, callOAuthTool);
  } catch (error) {
    // Refusals about the App go back as the App's: the route raises its Connect card.
    if (error instanceof ManagedMcpServiceError && !error.app) {
      const [current] = await getDb().select({ configVersion: managedMcpServers.configVersion }).from(managedMcpServers)
        .where(eq(managedMcpServers.id, app.id)).limit(1);
      error.app = { id: app.id, configVersion: current?.configVersion ?? 1 };
    }
    throw error;
  }
}
