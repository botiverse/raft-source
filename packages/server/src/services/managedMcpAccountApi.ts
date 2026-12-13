/**
 * The MCP account model's API (#wg-apps-ux:#61, page "MCP 账号结构", shape ea5cc160 as amended in
 * #61): every route is live only while the Server flag `mcp_account_model` is on.
 *
 *   GET    /api/mcp/apps/:appId/accounts      getMcpAppAccountsView
 *   PUT    /api/mcp/apps/:appId/exclusions    setMcpAppExclusions
 *   DELETE /api/mcp/accounts/:accountId       deleteMcpAccount
 *   GET    /api/mcp/me/accounts               listMyMcpAccounts
 *   GET    /api/mcp/agents/:agentId/apps      listAgentMcpApps
 *
 * An account is one Connection: one of the App's shared accounts (managed_mcp_app_accounts, kind
 * shared: at most one the default, the others given to the Agents named on them; #61 round 2) or a
 * member's own (a personal Connection). `accountId` is that Connection's id.
 *
 *   PUT    /api/mcp/accounts/:accountId/default   setMcpDefaultSharedAccount (`?dryRun=1`)
 *   PUT    /api/mcp/accounts/:accountId/agents    a named shared account's Agents (setMcpAccountAgents)
 *   DELETE /api/mcp/accounts/:accountId           any shared account (`?dryRun=1`), with its impact
 *
 * Who sees what (page "谁看到什么", Warden faa955ad, Tenny #18095 rule 6):
 * - agent lists only ever name Agents the viewer can find (agentFindableBy), excluded ones included;
 * - a personal account's label: its owner and those who manage integrations; everyone else null;
 * - personal accounts: managers see every one; others their own and those given to their own Agents
 *   (and on those, only their own Agents);
 * - the tool list (mcpAppToolsForViewer): the App's, else ONLY the viewer's own account's;
 * - no API key, header value or token is ever read here.
 *
 * Giving (cindyz c_e44814ec): the account's owner decides which Agents get it; no consent step.
 * `canTakeBack` is PR A's mayTakeBackPersonalGrant, as the take-back write reads it.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { lockActorMembershipRow } from "../lib/actorMembershipFence";
import { getDb, type DatabaseExecutor } from "../db/index";
import type { ServerRole } from "@botiverse/raft-shared";
import { agents, managedMcpAppAccounts, managedMcpAppExclusions, managedMcpAssignments, managedMcpCredentials, managedMcpServers, managedMcpSharedAccountAgents, users } from "../db/schema";
import { clientLogoUrl } from "../config/privacyMode";
import { activeAppBotOrOrdinaryAgent, agentFindableBy } from "./agentMemberListPolicy";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import { visibleManagedMcpAccountLabel } from "./managedMcpAccountLabel";
// The take-back rule and "own Agent", one definition each (managedMcpPersonalGrantRules.ts).
import { classifySharedAccountNameTarget, isPersonsOwnAgent, mayTakeBackPersonalGrant, mayTakeOffSharedAccount, mcpExclusionPermissions, mcpExclusionSetBy, roleManagesSharedAccounts, type McpExclusionSetBy, type McpExclusionSource, type McpSharedAccountNameRefusal } from "./managedMcpPersonalGrantRules";
import { adoptNewDefaultAsMcpSharedAccount, loadMcpAccountModelIds, mcpAccountModelEnabled, mcpExclusionEffect, resolveMcpAppAccount, type McpAccountModelIds, type McpAccountResolution, type McpAccountUse } from "./managedMcpAccountModel";
import { mcpAppToolsForViewer, type McpAppToolsView } from "./managedMcpAccountTools";
import { recordMcpConnectionAudit, recordMcpExclusionsAudit, recordMcpSharedAccountsAudit } from "./managedMcpConnectionAudit";
import { APP_OAUTH_STATUS_FOR_CONNECTION } from "./managedMcpOAuthService";
import { connectionAudienceMatches } from "./managedMcpConnectionAudience";
import { mcpPersonalAccountsEnabled, roleCanAlwaysConnectPersonal } from "./managedMcpPersonalAccounts";
import { liveUserDisplayName } from "./managedMcpSignedInBy";
import { deleteMcpConnection, setMcpConnectionAgents } from "./managedMcpAccountsService";
import { summarizePersonalGrantWrite, type McpAccountGrantSummary } from "./managedMcpAccountGrantSummary";
import type { PersonalGrantNotice } from "./managedMcpAccountNotices";
import { createMcpSharedHeaderAccount, updateManagedMcpConnection } from "./managedMcpConnectionService";
import { loadAgentsVisibleTo, type PersonalGrantsResult } from "./managedMcpPersonalGrants";
import { connectionFactColumns, loadPersonalGrants, ManagedMcpServiceError, mcpAccountInUse, type ConnectionFacts, type McpPersonalGrantFacts } from "./managedMcpService";

export const MCP_ACCOUNT_MODEL_OFF_MESSAGE = "The account view is not on for this server yet.";

/** 404 `managed_mcp_account_model_off` unless the Server reads the account model. */
export async function requireMcpAccountModel(serverId: string, executor: DatabaseExecutor = getDb()): Promise<void> {
  if (!await mcpAccountModelEnabled(serverId, executor)) {
    throw new ManagedMcpServiceError(MCP_ACCOUNT_MODEL_OFF_MESSAGE, "managed_mcp_account_model_off");
  }
}

/* ------------------------------------------------------------------ shapes */

export type McpAccountStatusView = "ready" | "needs_sign_in";

export type McpAgentAccountUseView =
  /**
   * One of the App's shared accounts: its default, or one the Agent is named on. `label`: which one
   * (Kirby 25b5c143), as `sharedAccounts[].label` shows it. (`legacyPin`: no longer sent.)
   */
  | { kind: "shared"; accountId: string; isDefault: boolean; label: string | null; legacyPin?: true }
  | { kind: "personal"; accountId: string; ownerUserId: string | null; ownerDisplayName: string | null }
  | { kind: "none"; reason: "excluded" | "no_shared_account" | "app_disabled"; /** With `excluded`: who set it. */ setBy?: McpExclusionSetBy }
  | { kind: "no_sign_in" };

export interface McpPersonName { userId: string; displayName: string | null }

/** What an exclusion row means (#61 round 2): the creator turned the App off; an admin excluded it from the default. */
export interface McpExclusionFlags {
  /** Its creator turned the App off for it: no account works. */
  creatorOff: boolean;
  /** An admin's "all agents except …": it doesn't use the default shared account. */
  adminExcluded: boolean;
}

/** One of an App's shared accounts (#61 round 2). */
export interface McpSharedAccountView {
  accountId: string;
  /** The default: every Agent uses it unless excluded. Otherwise only the Agents named on it. */
  isDefault: boolean;
  status: McpAccountStatusView;
  label: string | null;
  signedInBy: McpPersonName | null;
  createdAt: string;
  canSignIn: boolean;
  canRemove: boolean;
  /** The Agents named on it that the viewer can see (always [] on the default). */
  agents: Array<{
    agentId: string;
    canTakeOff: boolean;
    /** active: uses it; disabled_by_creator: its creator turned the App off; uses_personal: someone's own account given to it wins. */
    status: "active" | "disabled_by_creator" | "uses_personal";
  }>;
  /** Named Agents the viewer can't see: counted, never listed. */
  hiddenAgentCount: number;
  canEditAgents: boolean;
  canMakeDefault: boolean;
  /** Admins only (else []): the visible Agents that use it now and would have no account if it were removed. */
  removalLeavesWithoutAccount: string[];
}

/**
 * What a change to the App's shared accounts does (Tenny 7e3ad05e, Warden 4fe9aa1f / 2d909a12): the
 * counts cover every Agent on the Server; the id lists only those the caller can see.
 */
export interface McpSharedAccountImpact {
  /** Agents that end up on another account. */
  changedAccount: number;
  changedAccountAgentIds: string[];
  /** Agents that had an account and end up with none. */
  lostAccess: number;
  lostAccessAgentIds: string[];
}

export interface McpAppAccountsView {
  appId: string;
  authMode: "oauth" | "headers" | "none";
  membersCanConnect: boolean;
  can: { connectShared: boolean; connectPersonal: boolean; manageExclusions: boolean; /** Add another shared account (`add: true`). */ addShared: boolean };
  tools: McpAppToolsView;
  excludedAgentIds: string[];
  /** The same Agents, with who set each exclusion (Kirby b440b5e7) and what it means. */
  exclusions: Array<{ agentId: string; setBy: McpExclusionSetBy } & McpExclusionFlags>;
  /** The default shared account (as in round 1), or null when the App has none. */
  shared: McpSharedAccountView | null;
  /** Every shared account: the default first, then oldest first. */
  sharedAccounts: McpSharedAccountView[];
  personal: Array<{
    accountId: string;
    isMine: boolean;
    owner: McpPersonName;
    label: string | null;
    status: McpAccountStatusView;
    /** `disabled_by_admin`: no longer sent (an admin's exclusion doesn't stop a personal account). */
    agents: Array<{ agentId: string; canTakeBack: boolean; status: "active" | "disabled_by_admin" | "disabled_by_creator" }>;
    canEdit: boolean;
    canSignIn: boolean;
    canRemove: boolean;
  }>;
  agents: Array<{
    agentId: string;
    excluded: boolean;
    uses: McpAgentAccountUseView;
    status: "ready" | "needs_sign_in" | "none";
  } & McpExclusionFlags>;
}

export interface MyMcpAccountView {
  app: { id: string; name: string; logoUrl: string | null };
  accountId: string;
  label: string | null;
  status: McpAccountStatusView;
  agentIds: string[];
}

export interface AgentMcpAppView {
  appId: string;
  app: { id: string; name: string; logoUrl: string | null };
  uses: McpAgentAccountUseView;
  status: "ready" | "needs_sign_in" | "none";
  /** Whether the Agent is excluded from the App, and who set it. */
  excluded: boolean;
  setBy: McpExclusionSetBy | null;
  creatorOff: boolean;
  adminExcluded: boolean;
  /** mcpExclusionPermissions, as `PUT` / `DELETE /apps/:appId/exclusions/:agentId` decide (Warden b551d339). */
  canExclude: boolean;
  canUnexclude: boolean;
}

/* ------------------------------------------------------------------ reads */

type AppRow = Pick<typeof managedMcpServers.$inferSelect,
  "id" | "serverId" | "name" | "enabled" | "authMode" | "oauthStatus" | "endpointUrl" | "membersCanConnect" | "toolCatalog" | "logoUrl">;

const appColumns = {
  id: managedMcpServers.id,
  serverId: managedMcpServers.serverId,
  name: managedMcpServers.name,
  enabled: managedMcpServers.enabled,
  authMode: managedMcpServers.authMode,
  oauthStatus: managedMcpServers.oauthStatus,
  endpointUrl: managedMcpServers.endpointUrl,
  membersCanConnect: managedMcpServers.membersCanConnect,
  toolCatalog: managedMcpServers.toolCatalog,
  logoUrl: managedMcpServers.logoUrl,
};

/** A Connection as these views read it: admission's facts plus who it is and its own tool list; never a secret. */
const accountColumns = {
  ...connectionFactColumns,
  ownerUserId: managedMcpCredentials.ownerUserId,
  accountLabel: managedMcpCredentials.accountLabel,
  signedInByUserId: managedMcpCredentials.signedInByUserId,
  toolCatalog: managedMcpCredentials.toolCatalog,
  createdAt: managedMcpCredentials.createdAt,
};
type AccountRow = ConnectionFacts & {
  ownerUserId: string | null;
  accountLabel: string | null;
  signedInByUserId: string | null;
  toolCatalog: (typeof managedMcpCredentials.$inferSelect)["toolCatalog"];
  createdAt: Date;
};

interface Viewer {
  userId: string;
  role: ServerRole | null;
  /** manageIntegrations: sees every account and every personal label. */
  isManager: boolean;
  /** manageIntegrations + manageExternalAuth: exclusions are theirs, and connecting their own always works. */
  isAdmin: boolean;
  /** roleManagesSharedAccounts: the App's shared accounts are theirs. */
  managesShared: boolean;
}

async function loadViewer(serverId: string, userId: string): Promise<Viewer> {
  const role = await getActorServerRoleInServer(serverId, "user", userId);
  return viewerOf(userId, role);
}

function viewerOf(userId: string, role: ServerRole | null): Viewer {
  return {
    userId,
    role,
    isManager: actorRoleHasServerCapability(role, "manageIntegrations"),
    isAdmin: roleCanAlwaysConnectPersonal(role),
    managesShared: roleManagesSharedAccounts(role),
  };
}

type VisibleAgent = { id: string; creatorType: string | null; creatorId: string | null };

async function visibleAgentsOf(db: DatabaseExecutor, serverId: string, viewerUserId: string, onlyAgentId?: string): Promise<VisibleAgent[]> {
  return db
    .select({ id: agents.id, creatorType: agents.creatorType, creatorId: agents.creatorId })
    .from(agents)
    .where(and(
      eq(agents.serverId, serverId),
      ...(onlyAgentId !== undefined ? [eq(agents.id, onlyAgentId)] : []),
      isNull(agents.deletedAt),
      // A leftover personal assistant is shown to no one, its owner included (#proj-assistant:#41).
      isNull(agents.assistantOwnerUserId),
      agentFindableBy({ userId: viewerUserId }),
      activeAppBotOrOrdinaryAgent(),
    ))
    .orderBy(asc(agents.createdAt), asc(agents.id));
}

/** "My own Agent" (page rule 2): its human creator. */
function isOwnAgent(agent: VisibleAgent, userId: string): boolean {
  return isPersonsOwnAgent(agent, userId);
}

function accountStatus(connection: AccountRow, app: AppRow): McpAccountStatusView {
  return connection.authStatus === "ready" && connectionAudienceMatches(connection, app) ? "ready" : "needs_sign_in";
}

function useView(
  resolution: McpAccountResolution,
  personalGrant: (McpPersonalGrantFacts & { ownerDisplayName?: string | null }) | null,
  exclusionSource: McpExclusionSource | null,
  /** A shared account's label as the viewer may see it (visibleManagedMcpAccountLabel). */
  sharedLabel: (connectionId: string) => string | null,
): McpAgentAccountUseView {
  const uses = resolution.uses;
  switch (uses.kind) {
    case "personal":
      return { kind: "personal", accountId: uses.connectionId, ownerUserId: uses.ownerUserId, ownerDisplayName: personalGrant?.ownerDisplayName ?? null };
    case "shared":
      return { kind: "shared", accountId: uses.connectionId, isDefault: uses.isDefault, label: sharedLabel(uses.connectionId) };
    case "no_sign_in":
      return { kind: "no_sign_in" };
    case "none":
      return uses.reason === "excluded" && exclusionSource
        ? { kind: "none", reason: uses.reason, setBy: mcpExclusionSetBy(exclusionSource) }
        : { kind: "none", reason: uses.reason };
  }
}

/** A shared account's label by its Connection id, under the same rule as the accounts view. */
function sharedLabelFor(connectionById: ReadonlyMap<string, AccountRow>, viewer: Viewer): (connectionId: string) => string | null {
  return (connectionId) => {
    const row = connectionById.get(connectionId);
    return row ? visibleManagedMcpAccountLabel(row, { userId: viewer.userId, isServerManager: viewer.isManager }) : null;
  };
}

/** Which account a resolution uses (a Connection id, or "no_sign_in"); null: none. */
function accountUseKey(uses: McpAccountUse): string | null {
  if (uses.kind === "personal" || uses.kind === "shared") return uses.connectionId;
  return uses.kind === "no_sign_in" ? "no_sign_in" : null;
}

/**
 * What changing the App's shared accounts from `before` to `after` does to `agentIds` (nothing is
 * written): who moves to another account, who ends up with none. Ids only for `visible`.
 */
function sharedAccountImpact<C extends ConnectionFacts>(input: {
  app: Pick<AppRow, "id" | "enabled" | "authMode" | "oauthStatus" | "endpointUrl">;
  agentIds: readonly string[];
  visible: ReadonlySet<string>;
  grantByAgent: ReadonlyMap<string, McpPersonalGrantFacts<C>>;
  connectionById: ReadonlyMap<string, C>;
  before: McpAccountModelIds;
  after: McpAccountModelIds;
}): McpSharedAccountImpact & { allChanged: string[]; allLost: string[] } {
  const allChanged: string[] = [];
  const allLost: string[] = [];
  for (const agentId of input.agentIds) {
    const resolve = (model: McpAccountModelIds) => accountUseKey(resolveMcpAppAccount({
      server: input.app,
      personalGrant: input.grantByAgent.get(agentId) ?? null,
      model: model.rowsFor(agentId, input.app.id, input.connectionById),
    }).uses);
    const was = resolve(input.before);
    const now = resolve(input.after);
    if (was === null || was === now) continue;
    (now === null ? allLost : allChanged).push(agentId);
  }
  return {
    changedAccount: allChanged.length,
    changedAccountAgentIds: allChanged.filter((agentId) => input.visible.has(agentId)),
    lostAccess: allLost.length,
    lostAccessAgentIds: allLost.filter((agentId) => input.visible.has(agentId)),
    allChanged,
    allLost,
  };
}

async function loadApp(db: DatabaseExecutor, serverId: string, appId: string): Promise<AppRow> {
  const [app] = await db.select(appColumns).from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, appId), eq(managedMcpServers.serverId, serverId)))
    .limit(1);
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  return app;
}

async function displayNames(db: DatabaseExecutor, userIds: ReadonlyArray<string | null>): Promise<Map<string, string | null>> {
  const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name, displayName: users.displayName, retiredAt: users.retiredAt })
    .from(users).where(inArray(users.id, ids));
  return new Map(rows.map((row) => [row.id, liveUserDisplayName(row)]));
}

export async function getMcpAppAccountsView(serverId: string, appId: string, viewerUserId: string): Promise<McpAppAccountsView> {
  const db = getDb();
  const [app, viewer] = await Promise.all([loadApp(db, serverId, appId), loadViewer(serverId, viewerUserId)]);
  const [connections, model, visibleAgents, grants, personalAccountsOn] = await Promise.all([
    db.select(accountColumns).from(managedMcpCredentials)
      .where(and(eq(managedMcpCredentials.serverId, serverId), eq(managedMcpCredentials.mcpServerId, app.id)))
      .orderBy(asc(managedMcpCredentials.createdAt), asc(managedMcpCredentials.id)) as Promise<AccountRow[]>,
    loadMcpAccountModelIds(db, serverId, { mcpServerId: app.id }),
    visibleAgentsOf(db, serverId, viewerUserId),
    loadPersonalGrants(db, serverId, { mcpServerId: app.id }),
    mcpPersonalAccountsEnabled(serverId, db),
  ]);
  const connectionById = new Map(connections.map((row) => [row.id, row]));
  const sharedLabel = sharedLabelFor(connectionById, viewer);
  const visibleById = new Map(visibleAgents.map((agent) => [agent.id, agent]));
  const grantByAgent = new Map(grants.map((grant) => [grant.agentId, grant]));
  const names = await displayNames(db, connections.flatMap((row) => [row.ownerUserId, row.signedInByUserId]));
  const person = (userId: string): McpPersonName => ({ userId, displayName: names.get(userId) ?? null });

  const resolutions = new Map(visibleAgents.map((agent) => [agent.id, resolveMcpAppAccount({
    server: app,
    personalGrant: grantByAgent.get(agent.id) ?? null,
    model: model.rowsFor(agent.id, app.id, connectionById),
  })]));

  const visibleIds = new Set(visibleById.keys());
  const sharedAccounts: McpSharedAccountView[] = [];
  for (const account of model.sharedAccounts(app.id)) {
    const row = connectionById.get(account.connectionId);
    if (!row || row.ownerKind !== "shared") continue;
    const named = account.isDefault ? [] : model.namedAgentIds(row.id);
    const shownNamed = named.filter((agentId) => visibleById.has(agentId));
    const removal = viewer.managesShared
      ? sharedAccountImpact({
        app,
        agentIds: visibleAgents.map((agent) => agent.id),
        visible: visibleIds,
        grantByAgent,
        connectionById,
        before: model,
        after: model.withSharedChange(app.id, {
          defaultConnectionId: account.isDefault ? null : model.defaultAccountConnectionId(app.id),
          dropNamedOf: new Set(),
          removeConnectionId: row.id,
        }),
      }).lostAccessAgentIds
      : [];
    sharedAccounts.push({
      accountId: row.id,
      isDefault: account.isDefault,
      status: accountStatus(row, app),
      label: visibleManagedMcpAccountLabel(row, { userId: viewer.userId, isServerManager: viewer.isManager }),
      signedInBy: row.signedInByUserId ? person(row.signedInByUserId) : null,
      createdAt: account.createdAt.toISOString(),
      canSignIn: viewer.managesShared && app.authMode === "oauth",
      canRemove: viewer.managesShared,
      agents: shownNamed.map((agentId) => {
        const grant = grantByAgent.get(agentId);
        return {
          agentId,
          canTakeOff: mayTakeOffSharedAccount({ actorUserId: viewer.userId, actorRole: viewer.role, agent: visibleById.get(agentId)! }),
          status: model.exclusionEffect(app.id, agentId).creatorOff
            ? "disabled_by_creator" as const
            : grant && grant.ownerIsMember ? "uses_personal" as const : "active" as const,
        };
      }),
      hiddenAgentCount: named.length - shownNamed.length,
      canEditAgents: viewer.managesShared && !account.isDefault,
      canMakeDefault: viewer.managesShared && !account.isDefault,
      removalLeavesWithoutAccount: removal,
    });
  }
  const shared = sharedAccounts.find((account) => account.isDefault) ?? null;

  const ownAgentIds = new Set(visibleAgents.filter((agent) => isOwnAgent(agent, viewer.userId)).map((agent) => agent.id));
  const personal: McpAppAccountsView["personal"] = [];
  for (const row of connections) {
    if (row.ownerKind !== "personal" || !row.ownerUserId) continue;
    const isMine = row.ownerUserId === viewer.userId;
    const givenTo = grants.filter((grant) => grant.connection.id === row.id && visibleById.has(grant.agentId)).map((grant) => grant.agentId);
    const seesAllAgents = viewer.isManager || isMine;
    const shownAgents = seesAllAgents ? givenTo : givenTo.filter((agentId) => ownAgentIds.has(agentId));
    // Members see their own account and those given to their own Agents (page "App 详情 › 账号").
    if (!seesAllAgents && shownAgents.length === 0) continue;
    personal.push({
      accountId: row.id,
      isMine,
      owner: person(row.ownerUserId),
      label: visibleManagedMcpAccountLabel(row, { userId: viewer.userId, isServerManager: viewer.isManager }),
      status: accountStatus(row, app),
      agents: shownAgents.map((agentId) => ({
        agentId,
        canTakeBack: mayTakeBackPersonalGrant({ actorUserId: viewer.userId, actorRole: viewer.role, accountOwnerUserId: row.ownerUserId, agent: visibleById.get(agentId)! }),
        // Derived on read (#61 round 2): only its creator turning the App off stops it; an admin's
        // exclusion is about the default shared account only.
        status: model.exclusionEffect(app.id, agentId).creatorOff ? "disabled_by_creator" as const : "active" as const,
      })),
      canEdit: isMine,
      canSignIn: isMine && app.authMode === "oauth",
      canRemove: isMine,
    });
  }
  personal.sort((left, right) => Number(right.isMine) - Number(left.isMine)
    || (left.owner.displayName ?? "").localeCompare(right.owner.displayName ?? ""));

  const viewerIsMember = viewer.role !== null && viewer.role !== "guest";
  const ownAccount = connections.find((row) => row.ownerKind === "personal" && row.ownerUserId === viewer.userId) ?? null;
  return {
    appId: app.id,
    authMode: app.authMode,
    membersCanConnect: app.membersCanConnect,
    can: {
      connectShared: viewer.managesShared && app.authMode !== "none",
      // Computed here, never by the web (Kirby cbeb6847): an OAuth App, the personal-accounts flag,
      // a member (not a guest), and the App letting members connect, or an owner/admin.
      connectPersonal: app.authMode === "oauth" && personalAccountsOn && viewerIsMember && (app.membersCanConnect || viewer.isAdmin),
      manageExclusions: viewer.isAdmin,
      addShared: viewer.managesShared && app.authMode !== "none",
    },
    // Only ever the viewer's OWN personal account's list (Tenny 094a6247, Warden 59dac3e4).
    tools: mcpAppToolsForViewer(app.toolCatalog, ownAccount),
    excludedAgentIds: visibleAgents.filter((agent) => model.isExcluded(app.id, agent.id)).map((agent) => agent.id),
    exclusions: visibleAgents.flatMap((agent) => {
      const source = model.exclusionSource(app.id, agent.id);
      return source ? [{ agentId: agent.id, setBy: mcpExclusionSetBy(source), ...model.exclusionEffect(app.id, agent.id) }] : [];
    }),
    shared,
    sharedAccounts,
    personal,
    agents: visibleAgents.map((agent) => {
      const resolution = resolutions.get(agent.id)!;
      return {
        agentId: agent.id,
        excluded: model.isExcluded(app.id, agent.id),
        ...model.exclusionEffect(app.id, agent.id),
        uses: useView(resolution, grantByAgent.get(agent.id) ?? null, model.exclusionSource(app.id, agent.id), sharedLabel),
        status: resolution.status,
      };
    }),
  };
}

/** Settings › 我授权的账号: the viewer's own accounts on every App of this Server. */
export async function listMyMcpAccounts(serverId: string, viewerUserId: string): Promise<MyMcpAccountView[]> {
  const db = getDb();
  const rows = await db.select({ connection: accountColumns, app: appColumns })
    .from(managedMcpCredentials)
    .innerJoin(managedMcpServers, eq(managedMcpServers.id, managedMcpCredentials.mcpServerId))
    .where(and(
      eq(managedMcpCredentials.serverId, serverId),
      eq(managedMcpCredentials.ownerKind, "personal"),
      eq(managedMcpCredentials.ownerUserId, viewerUserId),
    ))
    .orderBy(asc(managedMcpServers.name), asc(managedMcpCredentials.createdAt));
  if (rows.length === 0) return [];
  const [grants, visibleAgents] = await Promise.all([
    loadPersonalGrants(db, serverId, {}),
    visibleAgentsOf(db, serverId, viewerUserId),
  ]);
  const visible = new Set(visibleAgents.map((agent) => agent.id));
  return rows.map(({ connection, app }) => ({
    app: { id: app.id, name: app.name, logoUrl: clientLogoUrl(app.logoUrl) },
    accountId: connection.id,
    // Its owner's own account: they always see its label.
    label: connection.accountLabel,
    status: accountStatus(connection as AccountRow, app),
    agentIds: grants.filter((grant) => grant.connection.id === connection.id && visible.has(grant.agentId)).map((grant) => grant.agentId),
  }));
}

/** Agent profile › Apps: what this Agent uses on every App of the Server (display only). */
export async function listAgentMcpApps(serverId: string, agentId: string, viewerUserId: string): Promise<AgentMcpAppView[]> {
  const db = getDb();
  // The same Agents the exclusion write finds (visibleAgentsOf), so its flags and the write agree.
  const [agent] = await visibleAgentsOf(db, serverId, viewerUserId, agentId);
  if (!agent) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
  const [apps, connections, grants, model, viewer] = await Promise.all([
    db.select(appColumns).from(managedMcpServers).where(eq(managedMcpServers.serverId, serverId)).orderBy(asc(managedMcpServers.name)),
    db.select(accountColumns).from(managedMcpCredentials).where(eq(managedMcpCredentials.serverId, serverId)) as Promise<AccountRow[]>,
    loadPersonalGrants(db, serverId, { agentId }),
    loadMcpAccountModelIds(db, serverId, { agentId }),
    loadViewer(serverId, viewerUserId),
  ]);
  const connectionById = new Map(connections.map((row) => [row.id, row]));
  const sharedLabel = sharedLabelFor(connectionById, viewer);
  const grantByApp = new Map(grants.map((grant) => [grant.mcpServerId, grant]));
  return apps.map((app) => {
    const grant = grantByApp.get(app.id) ?? null;
    const resolution = resolveMcpAppAccount({ server: app, personalGrant: grant, model: model.rowsFor(agentId, app.id, connectionById) });
    const source = model.exclusionSource(app.id, agentId);
    // creatorOff covers `creator_excluded` under an admin's row: the creator may take that off (round 2).
    const permissions = mcpExclusionPermissions({ actorUserId: viewerUserId, actorRole: viewer.role, agent, exclusion: source ? { source, creatorExcluded: model.exclusionEffect(app.id, agentId).creatorOff } : null });
    return {
      appId: app.id,
      // Every App of the Server is in its App list for whoever may read this route (viewAgents).
      app: { id: app.id, name: app.name, logoUrl: clientLogoUrl(app.logoUrl) },
      uses: useView(resolution, grant, source, sharedLabel),
      status: resolution.status,
      excluded: source !== null,
      setBy: source ? mcpExclusionSetBy(source) : null,
      ...model.exclusionEffect(app.id, agentId),
      canExclude: permissions.canExclude,
      canUnexclude: permissions.canUnexclude,
    };
  });
}

/* ------------------------------------------------------------------ writes */

export interface McpExclusionsResult {
  excludedAgentIds: string[];
  notGiven: Array<{ agentId: string; reason: "not_found" }>;
}

type ExclusionRow = { agentId: string; source: McpExclusionSource; creatorExcluded: boolean };
type ExclusionOutcome = "added" | "removed" | "layered" | "kept";

async function lockExclusionApp(tx: DatabaseExecutor, serverId: string, appId: string): Promise<{ id: string; name: string }> {
  const [app] = await tx.select({ id: managedMcpServers.id, name: managedMcpServers.name })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, appId), eq(managedMcpServers.serverId, serverId)))
    .for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  return app;
}

async function loadExclusionRows(tx: DatabaseExecutor, serverId: string, appId: string): Promise<Map<string, ExclusionRow>> {
  const rows = await tx.select({ agentId: managedMcpAppExclusions.agentId, source: managedMcpAppExclusions.source, creatorExcluded: managedMcpAppExclusions.creatorExcluded })
    .from(managedMcpAppExclusions)
    .where(and(eq(managedMcpAppExclusions.serverId, serverId), eq(managedMcpAppExclusions.mcpServerId, appId)))
    .for("update");
  return new Map(rows.map((row) => [row.agentId, row]));
}

/**
 * One actor's change to one (App, Agent) exclusion, layered (Tenny 3d5aedcd, Warden ab88a004):
 * - an admin over a creator's: the row becomes the admin's and remembers the creator's
 *   (`creator_excluded`); a creator under an admin's: only `creator_excluded` is set;
 * - an admin removing theirs over a creator's: the row goes back to the creator's (still excluded),
 *   otherwise it goes; a creator removes only a creator's (the caller asked mcpExclusionPermissions).
 * `added` / `removed`: whether the Agent has the App changed; `layered`: who holds it changed.
 */
async function writeExclusion(tx: DatabaseExecutor, input: {
  serverId: string;
  appId: string;
  actorUserId: string;
  actsAs: McpExclusionSetBy;
  agent: VisibleAgent;
  current: ExclusionRow | null;
  exclude: boolean;
}): Promise<ExclusionOutcome> {
  const { current } = input;
  const where = and(eq(managedMcpAppExclusions.mcpServerId, input.appId), eq(managedMcpAppExclusions.agentId, input.agent.id));
  const creatorsOwn = current !== null && mcpExclusionSetBy(current.source) === "creator";
  if (input.exclude) {
    if (current === null) {
      await tx.insert(managedMcpAppExclusions).values({
        serverId: input.serverId,
        mcpServerId: input.appId,
        agentId: input.agent.id,
        source: input.actsAs,
        excludedByUserId: input.actorUserId,
        creatorExcluded: input.actsAs === "creator",
      });
      return "added";
    }
    if (input.actsAs === "admin" && creatorsOwn) {
      await tx.update(managedMcpAppExclusions).set({ source: "admin", excludedByUserId: input.actorUserId, creatorExcluded: true }).where(where);
      return "layered";
    }
    if (input.actsAs === "creator" && !creatorsOwn && !current.creatorExcluded) {
      await tx.update(managedMcpAppExclusions).set({ creatorExcluded: true }).where(where);
      return "layered";
    }
    return "kept";
  }
  if (current === null) return "kept";
  // #61 round 2 (Warden 4fe9aa1f): the creator turns their own "off" back on under an admin's
  // exclusion; the admin's stays (it now stops the default shared account only).
  if (input.actsAs === "creator" && !creatorsOwn) {
    if (!current.creatorExcluded) return "kept";
    await tx.update(managedMcpAppExclusions).set({ creatorExcluded: false }).where(where);
    return "layered";
  }
  if (input.actsAs === "admin" && !creatorsOwn && current.creatorExcluded) {
    const creatorId = input.agent.creatorType === "user" ? input.agent.creatorId : null;
    await tx.update(managedMcpAppExclusions).set({ source: "creator", excludedByUserId: creatorId }).where(where);
    return "layered";
  }
  await tx.delete(managedMcpAppExclusions).where(where);
  return "removed";
}

/**
 * Whether a write ended a `migrated_dead_pin` exclusion (Tenny 07699945, Warden 93d28e97): removed, or
 * an admin's removal that fell back to the creator's layered under it. Either way the row no longer
 * says "dead pin", so the dead pin goes with it and a backfill re-run does not exclude the Agent again.
 */
function endsDeadPin(current: ExclusionRow | null, outcome: ExclusionOutcome, exclude: boolean): boolean {
  return current?.source === "migrated_dead_pin" && (outcome === "removed" || (outcome === "layered" && !exclude));
}

/**
 * After writeExclusion: the old columns follow (mirrorExclusionsToAssignments; a removed dead-pin
 * exclusion drops its dead pin too), the changed Agents' configs move, and it is audited
 * `mcp_app.exclusions_changed` (who it was set as; no label).
 */
async function finishExclusionChanges(tx: DatabaseExecutor, input: {
  serverId: string;
  app: { id: string; name: string };
  actorUserId: string;
  actorRole: ServerRole | null;
  actsAs: McpExclusionSetBy;
  added: string[];
  removed: string[];
  layered: string[];
  deadPinsCleared: string[];
}): Promise<void> {
  if (input.added.length === 0 && input.removed.length === 0 && input.layered.length === 0) return;
  await mirrorExclusionsToAssignments(tx, { serverId: input.serverId, appId: input.app.id, actorUserId: input.actorUserId, added: input.added, removed: input.removed, deadPinsCleared: input.deadPinsCleared });
  // Layered ones too: creator's "off" and an admin's exclusion now decide different things.
  await bumpAgentConfigRevision(tx, [...input.added, ...input.removed, ...input.layered]);
  await recordMcpExclusionsAudit(tx, {
    serverId: input.serverId,
    app: input.app,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    added: input.added,
    removed: input.removed,
    layered: input.layered,
    setBy: input.actsAs,
  });
}

async function excludedVisibleAgentIds(tx: DatabaseExecutor, serverId: string, appId: string, visible: ReadonlySet<string>): Promise<string[]> {
  return (await tx.select({ agentId: managedMcpAppExclusions.agentId }).from(managedMcpAppExclusions)
    .where(and(eq(managedMcpAppExclusions.serverId, serverId), eq(managedMcpAppExclusions.mcpServerId, appId))))
    .map((row) => row.agentId)
    .filter((agentId) => visible.has(agentId));
}

/**
 * The full set of Agents this App is not given to, as the admin sees them (PUT, admin only; the route
 * checks the person's own session). Ids not on this Server or not findable by the admin go to
 * `notGiven` as not_found, never a 403 (Warden faa955ad); exclusions of Agents the admin can't see
 * (a legacy personal assistant, say) are kept. An Agent already excluded stays as it is, whoever set
 * it (saving the list never takes a creator's exclusion over); one left out is removed as an admin
 * removes it (writeExclusion: an admin's over a creator's goes back to the creator's). Under the
 * admin's membership row lock and the App row lock; changed Agents' configs move; audited. Runs in `tx`.
 */
export async function setMcpAppExclusions(tx: DatabaseExecutor, input: {
  serverId: string;
  appId: string;
  actorUserId: string;
  actorRole: ServerRole | null;
  agentIds: readonly string[];
}): Promise<McpExclusionsResult & { added: string[]; removed: string[] }> {
  if (!roleCanAlwaysConnectPersonal(input.actorRole)) {
    throw new ManagedMcpServiceError("Only a server admin can choose which agents an App is not given to.", "managed_mcp_connection_forbidden");
  }
  const app = await lockExclusionApp(tx, input.serverId, input.appId);
  const visibleAgents = await visibleAgentsOf(tx, input.serverId, input.actorUserId);
  const visibleById = new Map(visibleAgents.map((agent) => [agent.id, agent]));
  const visible = new Set(visibleById.keys());
  const requested = [...new Set(input.agentIds)];
  const notGiven = requested.filter((agentId) => !visible.has(agentId)).map((agentId) => ({ agentId, reason: "not_found" as const }));
  const wanted = new Set(requested.filter((agentId) => visible.has(agentId)));
  const current = await loadExclusionRows(tx, input.serverId, app.id);
  const changes = { added: [] as string[], removed: [] as string[], layered: [] as string[], deadPinsCleared: [] as string[] };
  // Only Agents the admin can see change; the others' exclusions stay as they are.
  for (const agent of visibleAgents) {
    const row = current.get(agent.id) ?? null;
    const exclude = wanted.has(agent.id);
    if (exclude === (row !== null)) continue;
    const outcome = await writeExclusion(tx, { serverId: input.serverId, appId: app.id, actorUserId: input.actorUserId, actsAs: "admin", agent, current: row, exclude });
    if (outcome === "added" || outcome === "removed" || outcome === "layered") changes[outcome].push(agent.id);
    if (endsDeadPin(row, outcome, exclude)) changes.deadPinsCleared.push(agent.id);
  }
  await finishExclusionChanges(tx, { serverId: input.serverId, app, actorUserId: input.actorUserId, actorRole: input.actorRole, actsAs: "admin", ...changes });
  return { excludedAgentIds: await excludedVisibleAgentIds(tx, input.serverId, app.id, visible), notGiven, added: changes.added, removed: changes.removed };
}

/**
 * Dual-write (#wg-apps-ux:#61, "old columns keep being written; old APIs stay read-only for mobile"):
 * the old model's `enabled` on the Agent's assignment says what the account model decides: false while
 * the Agent has an exclusion row, true once it has none (under the account model an exclusion is the
 * only way an App is off for an Agent; a creator's under an admin's keeps the row, so it stays false).
 * A removed `migrated_dead_pin` exclusion also drops its dead pin (Tenny 07699945), so the old rule
 * agrees and a backfill re-run does not exclude the Agent again. `allowed_tools` is left as it is.
 */
async function mirrorExclusionsToAssignments(tx: DatabaseExecutor, input: {
  serverId: string;
  appId: string;
  actorUserId: string;
  added: readonly string[];
  removed: readonly string[];
  deadPinsCleared: readonly string[];
}): Promise<void> {
  const deadPin = new Set(input.deadPinsCleared);
  const removed = new Set(input.removed);
  const rows = [
    ...input.added.map((agentId) => ({ agentId, enabled: false, unpin: false })),
    ...input.removed.map((agentId) => ({ agentId, enabled: true, unpin: deadPin.has(agentId) })),
    // A dead pin that ended while a creator's exclusion stays under it: the pin goes and the old rule
    // now reads the App as off (it read "on, pinned to a dead Connection" before).
    ...input.deadPinsCleared.filter((agentId) => !removed.has(agentId)).map((agentId) => ({ agentId, enabled: false, unpin: true })),
  ];
  if (rows.length === 0) return;
  await tx.insert(managedMcpAssignments).values(rows.map((row) => ({
    serverId: input.serverId,
    agentId: row.agentId,
    mcpServerId: input.appId,
    enabled: row.enabled,
    updatedByUserId: input.actorUserId,
    ...(row.unpin ? { connectionMode: "default" as const, boundConnectionId: null } : {}),
  }))).onConflictDoUpdate({
    target: [managedMcpAssignments.agentId, managedMcpAssignments.mcpServerId],
    set: {
      enabled: sql`excluded.enabled`,
      updatedByUserId: sql`excluded.updated_by_user_id`,
      assignmentVersion: sql`${managedMcpAssignments.assignmentVersion} + 1`,
      updatedAt: sql`now()`,
    },
  });
  if (deadPin.size > 0) {
    await tx.update(managedMcpAssignments)
      .set({ connectionMode: "default", boundConnectionId: null })
      .where(and(eq(managedMcpAssignments.mcpServerId, input.appId), inArray(managedMcpAssignments.agentId, [...deadPin])));
  }
}

/** Re-reads the actor's role under their membership row lock, then setMcpAppExclusions. */
export async function setMcpAppExclusionsFenced(input: { serverId: string; appId: string; actorUserId: string; agentIds: readonly string[] }): Promise<McpExclusionsResult> {
  return getDb().transaction(async (tx) => {
    const role = await lockActorMembershipRow(tx, input.serverId, input.actorUserId);
    const { excludedAgentIds, notGiven } = await setMcpAppExclusions(tx, { ...input, actorRole: role });
    return { excludedAgentIds, notGiven };
  });
}

/** One Agent's exclusion from an App, as `PUT/DELETE /apps/:appId/exclusions/:agentId` answer it. */
export interface McpAgentExclusionResult {
  agentId: string;
  excluded: boolean;
  /** Who holds it now; null when not excluded. */
  setBy: McpExclusionSetBy | null;
  /** What it means now (#61 round 2): the creator's "off", an admin's exclusion from the default. */
  creatorOff: boolean;
  adminExcluded: boolean;
  canExclude: boolean;
  canUnexclude: boolean;
}

/**
 * `PUT` (exclude) / `DELETE` (remove) `/apps/:appId/exclusions/:agentId` (Tenny 3d5aedcd, Kirby
 * b440b5e7): an admin for any Agent they can find, the Agent's creator for their own
 * (mcpExclusionPermissions, read under the actor's membership row lock and the App row lock).
 * Anyone else, or an Agent they can't find: 404 `managed_mcp_agent_not_found`. Removing when there
 * is none: 404 `managed_mcp_exclusion_not_found`; a creator removing an admin's: 403
 * `managed_mcp_exclusion_forbidden`. Changed configs move; audited.
 */
export async function setMcpAgentExclusion(input: {
  serverId: string;
  appId: string;
  agentId: string;
  actorUserId: string;
  exclude: boolean;
}): Promise<McpAgentExclusionResult & { changed: boolean }> {
  return getDb().transaction(async (tx) => {
    const role = await lockActorMembershipRow(tx, input.serverId, input.actorUserId);
    const app = await lockExclusionApp(tx, input.serverId, input.appId);
    const agent = (await visibleAgentsOf(tx, input.serverId, input.actorUserId, input.agentId))[0];
    if (!agent) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
    const current = (await loadExclusionRows(tx, input.serverId, app.id)).get(agent.id) ?? null;
    const permissions = mcpExclusionPermissions({ actorUserId: input.actorUserId, actorRole: role, agent, exclusion: current });
    if (permissions.actsAs === null) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
    if (input.exclude ? !permissions.canExclude : !permissions.canUnexclude) {
      if (current === null) throw new ManagedMcpServiceError("This agent is not excluded from this App.", "managed_mcp_exclusion_not_found");
      throw new ManagedMcpServiceError("A server admin turned this App off for this agent; only an admin can turn it back on.", "managed_mcp_exclusion_forbidden");
    }
    const outcome = await writeExclusion(tx, { serverId: input.serverId, appId: app.id, actorUserId: input.actorUserId, actsAs: permissions.actsAs, agent, current, exclude: input.exclude });
    await finishExclusionChanges(tx, {
      serverId: input.serverId,
      app,
      actorUserId: input.actorUserId,
      actorRole: role,
      actsAs: permissions.actsAs,
      added: outcome === "added" ? [agent.id] : [],
      removed: outcome === "removed" ? [agent.id] : [],
      layered: outcome === "layered" ? [agent.id] : [],
      deadPinsCleared: endsDeadPin(current, outcome, input.exclude) ? [agent.id] : [],
    });
    const after = (await loadExclusionRows(tx, input.serverId, app.id)).get(agent.id) ?? null;
    const now = mcpExclusionPermissions({ actorUserId: input.actorUserId, actorRole: role, agent, exclusion: after });
    return {
      agentId: agent.id,
      excluded: after !== null,
      setBy: after ? mcpExclusionSetBy(after.source) : null,
      ...mcpExclusionEffect(after),
      canExclude: now.canExclude,
      canUnexclude: now.canUnexclude,
      changed: outcome === "added" || outcome === "removed" || outcome === "layered",
    };
  });
}

/** A change to an App's shared accounts, as `PUT /accounts/:id/default` and a shared `DELETE /accounts/:id` answer it. */
export interface McpSharedAccountChangeResult {
  accountId: string;
  dryRun: boolean;
  /** PUT default only: the account that was the default (null: none). */
  previousDefaultAccountId?: string | null;
  /**
   * PUT default only (Warden 4fe9aa1f): Agents named on the new default that an admin excluded from
   * the default. Their named row goes and the default doesn't reach them (no account unless their
   * own). Count of all; ids only of Agents the caller can see.
   */
  excludedNamedDropped?: { count: number; agentIds: string[] };
  impact: McpSharedAccountImpact;
}

/** What a shared-account change reads to judge its impact: the App's accounts, grants and every live Agent. */
async function loadSharedImpactContext(db: DatabaseExecutor, serverId: string, appId: string) {
  const app = await loadApp(db, serverId, appId);
  const [connections, model, grants, agentRows] = await Promise.all([
    db.select(accountColumns).from(managedMcpCredentials)
      .where(and(eq(managedMcpCredentials.serverId, serverId), eq(managedMcpCredentials.mcpServerId, app.id))) as Promise<AccountRow[]>,
    loadMcpAccountModelIds(db, serverId, { mcpServerId: app.id }),
    loadPersonalGrants(db, serverId, { mcpServerId: app.id }),
    db.select({ id: agents.id }).from(agents).where(and(eq(agents.serverId, serverId), isNull(agents.deletedAt))),
  ]);
  return {
    app,
    model,
    connectionById: new Map(connections.map((row) => [row.id, row])),
    grantByAgent: new Map(grants.map((grant) => [grant.agentId, grant])),
    agentIds: agentRows.map((row) => row.id),
  };
}

function publicImpact(impact: McpSharedAccountImpact): McpSharedAccountImpact {
  return {
    changedAccount: impact.changedAccount,
    changedAccountAgentIds: impact.changedAccountAgentIds,
    lostAccess: impact.lostAccess,
    lostAccessAgentIds: impact.lostAccessAgentIds,
  };
}

/** Old-model pins to `connectionId` on this App (of `agentIds`, or all) follow the default again. */
async function unpinOldAssignments(tx: DatabaseExecutor, appId: string, connectionId: string, agentIds?: readonly string[]): Promise<void> {
  if (agentIds && agentIds.length === 0) return;
  await tx.update(managedMcpAssignments)
    .set({ connectionMode: "default", boundConnectionId: null, assignmentVersion: sql`${managedMcpAssignments.assignmentVersion} + 1`, updatedAt: new Date() })
    .where(and(
      eq(managedMcpAssignments.mcpServerId, appId),
      eq(managedMcpAssignments.connectionMode, "pinned"),
      eq(managedMcpAssignments.boundConnectionId, connectionId),
      ...(agentIds ? [inArray(managedMcpAssignments.agentId, [...agentIds])] : []),
    ));
}

/**
 * Removes an account (ea5cc160): a member's own by its owner (→ null, 204); any of the App's shared
 * accounts by an owner or admin (#61 round 2) → its impact (Tenny 7e3ad05e, Warden 4fe9aa1f): who
 * moves to another account (named Agents back to the default), who is left with none. `dryRun`: the
 * same check and answer, nothing written. Removing the default leaves the App without one until an
 * admin picks one (AppFather 12-04). Any other Connection id answers as not found. Then the old delete
 * path (deleteMcpConnection: under the fence, tokens first, grants with it, audited); in its
 * transaction the named Agents' old pins are dropped (so the old rule doesn't leave them on a dead
 * pin), the moved Agents' configs bump, and it is audited `mcp_app.shared_accounts_changed`.
 */
export async function deleteMcpAccount(input: { serverId: string; accountId: string; actorUserId: string; dryRun?: boolean }): Promise<(McpSharedAccountChangeResult & { changedAgentIds: string[] }) | null> {
  const db = getDb();
  const [row] = await db.select({ id: managedMcpCredentials.id, mcpServerId: managedMcpCredentials.mcpServerId, ownerKind: managedMcpCredentials.ownerKind, ownerUserId: managedMcpCredentials.ownerUserId })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.id, input.accountId), eq(managedMcpCredentials.serverId, input.serverId)))
    .limit(1);
  const notFound = new ManagedMcpServiceError("MCP account not found", "managed_mcp_connection_not_found");
  if (!row) throw notFound;
  const viewer = await loadViewer(input.serverId, input.actorUserId);
  if (row.ownerKind === "personal") {
    if (row.ownerUserId !== input.actorUserId) {
      // Someone else's own account: an admin sees it (403), anyone else may not know it exists (404).
      if (viewer.isManager) throw new ManagedMcpServiceError("Only the person whose own account this is can remove it.", "managed_mcp_connection_forbidden");
      throw notFound;
    }
    if (input.dryRun) throw new ManagedMcpServiceError("dryRun is for a shared account.", "managed_mcp_connection_request_invalid");
    await deleteMcpConnection({ serverId: input.serverId, connectionId: row.id, actorUserId: input.actorUserId });
    return null;
  }
  const forbidden = "Only a server owner or admin can remove a shared account.";
  const judge = async (tx: DatabaseExecutor) => {
    const ctx = await loadSharedImpactContext(tx, input.serverId, row.mcpServerId);
    const account = ctx.model.sharedAccountByConnectionId(row.id);
    if (!account) throw notFound;
    const visible = new Set((await visibleAgentsOf(tx, input.serverId, input.actorUserId)).map((agent) => agent.id));
    const after = ctx.model.withSharedChange(ctx.app.id, {
      defaultConnectionId: account.isDefault ? null : ctx.model.defaultAccountConnectionId(ctx.app.id),
      dropNamedOf: new Set(),
      removeConnectionId: row.id,
    });
    return { ctx, account, impact: sharedAccountImpact({ ...ctx, app: ctx.app, visible, before: ctx.model, after }) };
  };
  if (input.dryRun) {
    // The same owner/admin check as the real removal, under the membership row lock (Warden b52e125c).
    return db.transaction(async (tx) => {
      await lockSharedAccountAdmin(tx, input.serverId, input.actorUserId, forbidden);
      const { impact } = await judge(tx);
      return { accountId: row.id, dryRun: true, impact: publicImpact(impact), changedAgentIds: [] };
    });
  }
  if (!viewer.managesShared) throw new ManagedMcpServiceError(forbidden, "managed_mcp_connection_forbidden");
  let result: (McpSharedAccountChangeResult & { changedAgentIds: string[] }) | null = null;
  await deleteMcpConnection({
    serverId: input.serverId,
    connectionId: row.id,
    actorUserId: input.actorUserId,
    beforeDelete: async (tx, lockedRole) => {
      if (!roleManagesSharedAccounts(lockedRole)) throw new ManagedMcpServiceError(forbidden, "managed_mcp_connection_forbidden");
      const { ctx, account, impact } = await judge(tx);
      if (!account.isDefault) await unpinOldAssignments(tx, ctx.app.id, row.id);
      const moved = [...impact.allChanged, ...impact.allLost];
      await bumpAgentConfigRevision(tx, moved);
      await recordMcpSharedAccountsAudit(tx, {
        serverId: input.serverId,
        app: { id: ctx.app.id, name: ctx.app.name },
        actorUserId: input.actorUserId,
        actorRole: lockedRole,
        action: "removed",
        accountId: row.id,
        changedAccount: impact.allChanged,
        lostAccess: impact.allLost,
      });
      result = { accountId: row.id, dryRun: false, impact: publicImpact(impact), changedAgentIds: moved };
    },
  });
  return result;
}

/**
 * `PUT /accounts/:accountId/default` (#61 round 2, Tenny 7e3ad05e, Warden 4fe9aa1f): an owner or admin
 * makes this shared account the App's default. Its named list is cleared (those Agents now get it as
 * the default, unless an admin excluded them: they are in `lostAccess`, Warden's
 * `excludedNamedDropped`); the old default becomes a named account with no Agents; exclusions stay.
 * The old model follows (is_server_default, its App `oauth_status`, pins to either Connection back to
 * the default). `dryRun`: the same check and answer, nothing written. Audited
 * `mcp_app.shared_accounts_changed` with every moved Agent.
 */
export async function setMcpDefaultSharedAccount(input: { serverId: string; accountId: string; actorUserId: string; dryRun?: boolean }): Promise<McpSharedAccountChangeResult & { changedAgentIds: string[] }> {
  const forbidden = "Only a server owner or admin can choose the App's default shared account.";
  await requireAdmin(input.serverId, input.actorUserId);
  return getDb().transaction(async (tx) => {
    const role = await lockSharedAccountAdmin(tx, input.serverId, input.actorUserId, forbidden);
    const row = await loadAccountRow(tx, input.serverId, input.accountId);
    if (!row || row.ownerKind !== "shared") throw accountNotFound();
    // The App row, as every App-level account write locks it (after the membership row).
    await tx.select({ id: managedMcpServers.id }).from(managedMcpServers)
      .where(and(eq(managedMcpServers.id, row.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
      .for("no key update");
    const ctx = await loadSharedImpactContext(tx, input.serverId, row.mcpServerId);
    const account = ctx.model.sharedAccountByConnectionId(row.id);
    if (!account) throw accountNotFound();
    const previousDefaultAccountId = ctx.model.defaultAccountConnectionId(ctx.app.id);
    const visible = new Set((await visibleAgentsOf(tx, input.serverId, input.actorUserId)).map((agent) => agent.id));
    const after = ctx.model.withSharedChange(ctx.app.id, { defaultConnectionId: row.id, dropNamedOf: new Set([row.id]) });
    const impact = sharedAccountImpact({ ...ctx, app: ctx.app, visible, before: ctx.model, after });
    const named = ctx.model.namedAgentIds(row.id);
    const excludedNamedDropped = account.isDefault ? [] : named.filter((agentId) => ctx.model.exclusionEffect(ctx.app.id, agentId).adminExcluded);
    const answer = {
      accountId: row.id,
      previousDefaultAccountId,
      impact: publicImpact(impact),
      excludedNamedDropped: { count: excludedNamedDropped.length, agentIds: excludedNamedDropped.filter((agentId) => visible.has(agentId)) },
    };
    if (input.dryRun || account.isDefault) return { ...answer, dryRun: input.dryRun === true, changedAgentIds: [] };

    await tx.delete(managedMcpSharedAccountAgents).where(eq(managedMcpSharedAccountAgents.accountId, account.rowId));
    // The old default first (one default per App), then this one (the guard: no named Agents left).
    await tx.update(managedMcpAppAccounts).set({ isDefault: false, updatedAt: new Date() })
      .where(and(eq(managedMcpAppAccounts.mcpServerId, ctx.app.id), eq(managedMcpAppAccounts.isDefault, true)));
    await tx.update(managedMcpAppAccounts).set({ isDefault: true, updatedAt: new Date() }).where(eq(managedMcpAppAccounts.id, account.rowId));
    // The old model: this Connection becomes the server default; pins to it or to the old default
    // follow the default again (the account model has no named Agents on a default).
    await mirrorSharedAccountAsDefault(tx, { serverId: input.serverId, appId: ctx.app.id, connectionId: row.id, actorUserId: input.actorUserId, actorRole: role, bumpAgents: false });
    await unpinOldAssignments(tx, ctx.app.id, row.id, named);
    if (previousDefaultAccountId) await unpinOldAssignments(tx, ctx.app.id, previousDefaultAccountId);
    const moved = [...impact.allChanged, ...impact.allLost];
    await bumpAgentConfigRevision(tx, moved);
    await recordMcpSharedAccountsAudit(tx, {
      serverId: input.serverId,
      app: { id: ctx.app.id, name: ctx.app.name },
      actorUserId: input.actorUserId,
      actorRole: role,
      action: "default_changed",
      accountId: row.id,
      previousDefaultAccountId,
      changedAccount: impact.allChanged,
      lostAccess: impact.allLost,
      excludedNamedDropped,
    });
    return { ...answer, dryRun: false, changedAgentIds: moved };
  });
}

/* ------------------------------------------------------------------ accounts: agents, connecting, signing in */

type AccountRowFacts = { id: string; mcpServerId: string; ownerKind: "shared" | "personal"; ownerUserId: string | null; authStatus: string };

async function loadAccountRow(db: DatabaseExecutor, serverId: string, accountId: string): Promise<AccountRowFacts | null> {
  const [row] = await db
    .select({ id: managedMcpCredentials.id, mcpServerId: managedMcpCredentials.mcpServerId, ownerKind: managedMcpCredentials.ownerKind, ownerUserId: managedMcpCredentials.ownerUserId, authStatus: managedMcpCredentials.authStatus })
    .from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.id, accountId), eq(managedMcpCredentials.serverId, serverId)))
    .limit(1);
  return row ?? null;
}

const accountNotFound = () => new ManagedMcpServiceError("MCP account not found", "managed_mcp_connection_not_found");

/**
 * A member's own account, for a write only its owner makes. Someone else's: those who manage
 * integrations see it (403), anyone else may not know it exists (404). A shared Connection is not a
 * personal account (404 here; the shared account has no list of Agents, exclusions say who doesn't get it).
 */
async function ownPersonalAccount(db: DatabaseExecutor, serverId: string, accountId: string, actorUserId: string, actorRole: ServerRole | null): Promise<AccountRowFacts> {
  const row = await loadAccountRow(db, serverId, accountId);
  if (!row || row.ownerKind !== "personal") throw accountNotFound();
  if (row.ownerUserId !== actorUserId) {
    if (actorRoleHasServerCapability(actorRole, "manageIntegrations")) {
      throw new ManagedMcpServiceError("Only the person whose own account this is can do this.", "managed_mcp_connection_forbidden");
    }
    throw accountNotFound();
  }
  return row;
}

export interface McpAccountAgentsResult {
  given: string[];
  notGiven: McpAccountGrantSummary["notGiven"];
  removed: string[];
}

/**
 * `PUT /accounts/:accountId/agents`: exactly these Agents use the owner's own account (PR A's grant
 * write, `replace`, with all its checks). Ids the owner can't find, or not on this Server, are left
 * out of the write and answered `not_found` (Warden faa955ad). In the owner's fenced transaction.
 */
export async function setMcpAccountAgents(tx: DatabaseExecutor, input: {
  serverId: string;
  accountId: string;
  actorUserId: string;
  actorRole: ServerRole;
  agentIds: readonly string[];
}, closedCards?: string[]): Promise<{ result: McpAccountAgentsResult; changedAgentIds: string[]; notice: PersonalGrantNotice | null; appId: string }> {
  const shared = await loadAccountRow(tx, input.serverId, input.accountId);
  if (shared?.ownerKind === "shared") {
    const written = await setMcpSharedAccountAgents(tx, { ...input, mode: "replace" });
    return { ...written, notice: null };
  }
  const account = await ownPersonalAccount(tx, input.serverId, input.accountId, input.actorUserId, input.actorRole);
  const asked = [...new Set(input.agentIds)];
  const visible = await loadAgentsVisibleTo(tx, input.serverId, input.actorUserId, asked);
  const notFound = asked.filter((agentId) => !visible.has(agentId));
  const written = await setMcpConnectionAgents(tx, {
    serverId: input.serverId,
    connectionId: account.id,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    agentIds: asked.filter((agentId) => visible.has(agentId)),
  }, closedCards);
  const summary = summarizePersonalGrantWrite({ asked, notFound, personal: written.personal });
  return {
    result: { given: summary.given, notGiven: summary.notGiven, removed: written.personal?.removed ?? [] },
    changedAgentIds: written.changedAgentIds,
    notice: written.personal?.notice ?? null,
    appId: account.mcpServerId,
  };
}

/**
 * `DELETE /accounts/:accountId/agents/:agentId`: takes a member's own account off one Agent: its
 * owner, an admin or the Agent's creator (mayTakeBackPersonalGrant, via setMcpConnectionAgents
 * `remove`); anyone else, or an Agent not on it, 404. The shared account: 404 (exclusions instead).
 */
export async function removeMcpAccountAgent(tx: DatabaseExecutor, input: {
  serverId: string;
  accountId: string;
  agentId: string;
  actorUserId: string;
  actorRole: ServerRole;
}, closedCards?: string[]): Promise<{ removed: string[]; changedAgentIds: string[]; personal: PersonalGrantsResult | null }> {
  const account = await loadAccountRow(tx, input.serverId, input.accountId);
  if (account?.ownerKind === "shared") {
    const written = await setMcpSharedAccountAgents(tx, { ...input, agentIds: [input.agentId], mode: "remove" });
    if (written.result.removed.length === 0) throw new ManagedMcpServiceError("Agent not found", "managed_mcp_agent_not_found");
    return { removed: written.result.removed, changedAgentIds: written.changedAgentIds, personal: null };
  }
  if (!account || account.ownerKind !== "personal") throw accountNotFound();
  const written = await setMcpConnectionAgents(tx, {
    serverId: input.serverId,
    connectionId: account.id,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    agentIds: [input.agentId],
    mode: "remove",
  }, closedCards);
  return { removed: written.personal?.removed ?? [], changedAgentIds: written.changedAgentIds, personal: written.personal };
}

async function requireAdmin(serverId: string, actorUserId: string): Promise<Viewer> {
  const viewer = await loadViewer(serverId, actorUserId);
  // An owner or admin only; members_can_connect never opens the shared account.
  if (!viewer.managesShared) throw new ManagedMcpServiceError("Only a server owner or admin can connect or replace the App's shared account.", "managed_mcp_connection_forbidden");
  return viewer;
}

/**
 * Dual-write: the App's shared account is the old model's default Connection
 * (`is_server_default`), so old readers route Agents following the default to it. Under the App's
 * row lock. When the default moves, the App's `oauth_status` follows the Connection's OWN state in the
 * same write (as setServerDefaultConnection does), so a sign-in that only starts never takes a
 * working shared account away from every Agent (Tenny 07699945); the move is audited as the old
 * writer audits it (`mcp_connection.agents_changed`, `allAgents`, via `shared_account`) and the
 * configs of the Agents the App is given to move.
 */
async function mirrorSharedAccountAsDefault(tx: DatabaseExecutor, input: { serverId: string; appId: string; connectionId: string; actorUserId: string; actorRole: ServerRole | null; /** false: the caller bumps exactly the Agents it moved (PUT default). */ bumpAgents?: boolean }): Promise<string[]> {
  const [app] = await tx.select({ id: managedMcpServers.id, name: managedMcpServers.name, authMode: managedMcpServers.authMode })
    .from(managedMcpServers).where(eq(managedMcpServers.id, input.appId)).for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  const connectionFacts = {
    id: managedMcpCredentials.id,
    authStatus: managedMcpCredentials.authStatus,
    ownerKind: managedMcpCredentials.ownerKind,
    ownerUserId: managedMcpCredentials.ownerUserId,
    createdByUserId: managedMcpCredentials.createdByUserId,
  };
  const [current] = await tx.select(connectionFacts).from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.mcpServerId, input.appId), eq(managedMcpCredentials.isServerDefault, true)))
    .limit(1);
  if (current?.id === input.connectionId) return [];
  const [next] = await tx.select(connectionFacts).from(managedMcpCredentials)
    .where(and(eq(managedMcpCredentials.id, input.connectionId), eq(managedMcpCredentials.mcpServerId, input.appId)))
    .limit(1);
  if (!next) throw new ManagedMcpServiceError("MCP connection not found", "managed_mcp_connection_not_found");
  if (current) await tx.update(managedMcpCredentials).set({ isServerDefault: false, updatedAt: new Date() }).where(eq(managedMcpCredentials.id, current.id));
  await tx.update(managedMcpCredentials).set({ isServerDefault: true, updatedAt: new Date() }).where(eq(managedMcpCredentials.id, next.id));
  if (app.authMode === "oauth") {
    await tx.update(managedMcpServers)
      .set({ oauthStatus: APP_OAUTH_STATUS_FOR_CONNECTION[next.authStatus], updatedAt: new Date() })
      .where(eq(managedMcpServers.id, app.id));
  }
  for (const [changed, allAgents] of [[next, true], [current ?? null, false]] as const) {
    if (!changed) continue;
    await recordMcpConnectionAudit(tx, {
      eventType: "mcp_connection.agents_changed",
      serverId: input.serverId,
      app: { id: app.id, name: app.name },
      connection: { id: changed.id, ownerKind: changed.ownerKind, ownerUserId: changed.ownerUserId },
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      metadata: {
        granted_by: input.actorUserId,
        added: [],
        removed: [],
        moved_from: [],
        allAgents,
        connectionCreatedBy: changed.createdByUserId,
        byConnectionCreator: changed.createdByUserId === input.actorUserId,
        via: "shared_account",
      },
    });
  }
  if (input.bumpAgents === false) return [];
  // The Agents the App is given to (not excluded from it); deleted Agents need nothing.
  const given = await tx.select({ id: agents.id }).from(agents)
    .where(and(
      eq(agents.serverId, input.serverId),
      isNull(agents.deletedAt),
      sql`NOT EXISTS (SELECT 1 FROM ${managedMcpAppExclusions} WHERE ${managedMcpAppExclusions.mcpServerId} = ${app.id} AND ${managedMcpAppExclusions.agentId} = ${agents.id})`,
    ));
  const changed = given.map((row) => row.id);
  await bumpAgentConfigRevision(tx, changed);
  return changed;
}

/**
 * The actor's role read under their membership row lock, in the write's own transaction: a just-demoted
 * admin writes nothing (Warden 93d28e97), as on the API-key path.
 */
async function lockSharedAccountAdmin(tx: DatabaseExecutor, serverId: string, actorUserId: string, message: string): Promise<ServerRole | null> {
  const role = await lockActorMembershipRow(tx, serverId, actorUserId);
  if (!roleManagesSharedAccounts(role)) throw new ManagedMcpServiceError(message, "managed_mcp_connection_forbidden");
  return role;
}

/** Tests only: the dual-write alone, without a sign-in around it. */
export const __mirrorSharedAccountAsDefaultForTests = mirrorSharedAccountAsDefault;

/**
 * A shared account signed in again keeps its tokens until the new sign-in's callback succeeds
 * (#proj-apps:#143, Tenny cbc9c103): when its Connection is a ready OAuth sign-in, the start signs in
 * a NEW Connection (named as the account's, with its OAuth client) and the callback swaps it in
 * (swapMcpSharedAccountConnection). A Connection with no usable sign-in (pending, needs_auth,
 * expired, error) is signed in again on itself, as before: there is nothing to keep.
 */
export interface McpSharedAccountSwapFrom {
  connectionId: string;
  name: string | null;
}

async function sharedAccountSwapFrom(executor: DatabaseExecutor, connectionId: string): Promise<McpSharedAccountSwapFrom | undefined> {
  const [row] = await executor.select({ id: managedMcpCredentials.id, name: managedMcpCredentials.name, authKind: managedMcpCredentials.authKind, authStatus: managedMcpCredentials.authStatus })
    .from(managedMcpCredentials).where(eq(managedMcpCredentials.id, connectionId)).limit(1);
  return row && row.authKind === "oauth" && row.authStatus === "ready" ? { connectionId: row.id, name: row.name } : undefined;
}

/**
 * Where a shared OAuth sign-in from `POST /apps/:appId/accounts` lands:
 * - `add` (#61 round 2) on an App that has a shared account: a NEW shared account, given to no
 *   Agent yet (a pending Connection with its account row; sign-in starts on it);
 * - otherwise the App's default shared account (a ready one through a new Connection swapped in at
 *   the callback, `swapFrom`; else on itself); else the App's current server default, adopted as
 *   the default account; else none yet (the sign-in start creates the default and adopts it).
 * Admin only.
 */
export async function sharedAccountSignInTarget(serverId: string, appId: string, actorUserId: string, add = false): Promise<{ connectionId: string; changedAgentIds: string[]; swapFrom?: McpSharedAccountSwapFrom } | null> {
  await requireAdmin(serverId, actorUserId);
  return getDb().transaction(async (tx) => {
    const role = await lockSharedAccountAdmin(tx, serverId, actorUserId, "Only a server owner or admin can connect or replace the App's shared account.");
    const app = await loadApp(tx, serverId, appId);
    await tx.select({ id: managedMcpServers.id }).from(managedMcpServers).where(eq(managedMcpServers.id, app.id)).for("no key update");
    const model = await loadMcpAccountModelIds(tx, serverId, { mcpServerId: app.id });
    if (add && model.sharedAccounts(app.id).length > 0) {
      const connectionId = await insertNamedSharedAccount(tx, { serverId, app, actorUserId, connection: { authKind: "oauth", authStatus: "needs_auth" } });
      return { connectionId, changedAgentIds: [] };
    }
    let connectionId = model.defaultAccountConnectionId(app.id);
    if (!connectionId) {
      const [current] = await tx.select({ id: managedMcpCredentials.id }).from(managedMcpCredentials)
        .where(and(eq(managedMcpCredentials.mcpServerId, app.id), eq(managedMcpCredentials.isServerDefault, true)))
        .limit(1);
      if (!current) return null;
      // Another admin's start may have adopted one meanwhile (serialized on the App row): use theirs.
      connectionId = await adoptNewDefaultAsMcpSharedAccount(tx, { serverId, mcpServerId: app.id, connectionId: current.id, userId: actorUserId }) === "has_shared_account"
        ? (await loadMcpAccountModelIds(tx, serverId, { mcpServerId: app.id })).defaultAccountConnectionId(app.id)!
        : current.id;
    }
    const changedAgentIds = await mirrorSharedAccountAsDefault(tx, { serverId, appId: app.id, connectionId, actorUserId, actorRole: role });
    const swapFrom = await sharedAccountSwapFrom(tx, connectionId);
    return { connectionId, changedAgentIds, ...(swapFrom ? { swapFrom } : {}) };
  });
}

/**
 * Before a new personal sign-in from `POST /apps/:appId/accounts`: one own account per person and
 * App (409 `managed_mcp_account_exists`; sign it in again instead). A Connection of theirs that was
 * never signed in (an abandoned start) is reused, the one that is their account first. This read is
 * the friendly answer only: the rule is the unique index on managed_mcp_app_accounts, which the
 * start's insert of the account row meets (two starts racing: the second gets the same 409).
 */
export async function personalAccountStartTarget(serverId: string, appId: string, userId: string): Promise<{ connectionId: string } | null> {
  const db = getDb();
  await loadApp(db, serverId, appId);
  const mine = await db.select({ id: managedMcpCredentials.id, authStatus: managedMcpCredentials.authStatus, account: managedMcpAppAccounts.id })
    .from(managedMcpCredentials)
    .leftJoin(managedMcpAppAccounts, eq(managedMcpAppAccounts.connectionId, managedMcpCredentials.id))
    .where(and(
      eq(managedMcpCredentials.serverId, serverId),
      eq(managedMcpCredentials.mcpServerId, appId),
      eq(managedMcpCredentials.ownerKind, "personal"),
      eq(managedMcpCredentials.ownerUserId, userId),
    ));
  if (mine.some((row) => row.authStatus !== "pending")) {
    throw new ManagedMcpServiceError("You already have your own account on this App; sign it in again instead.", "managed_mcp_account_exists");
  }
  const reuse = mine.find((row) => row.account !== null) ?? mine[0];
  return reuse ? { connectionId: reuse.id } : null;
}

/**
 * `POST /accounts/:accountId/sign-in`: the App's shared account by an owner or admin; a member's own
 * by its owner (anyone else: 403 for those who manage integrations, else 404). Another shared
 * Connection is not an account (404).
 */
export async function accountSignInTarget(serverId: string, accountId: string, actorUserId: string): Promise<{ appId: string; kind: "shared" | "personal"; connectionId: string; changedAgentIds: string[]; swapFrom?: McpSharedAccountSwapFrom }> {
  const db = getDb();
  const viewer = await loadViewer(serverId, actorUserId);
  const row = await loadAccountRow(db, serverId, accountId);
  if (!row) throw accountNotFound();
  if (row.ownerKind === "personal") {
    await ownPersonalAccount(db, serverId, accountId, actorUserId, viewer.role);
    return { appId: row.mcpServerId, kind: "personal", connectionId: row.id, changedAgentIds: [] };
  }
  const model = await loadMcpAccountModelIds(db, serverId, { mcpServerId: row.mcpServerId });
  const account = model.sharedAccountByConnectionId(row.id);
  if (!account) throw accountNotFound();
  if (!viewer.managesShared) throw new ManagedMcpServiceError("Only a server owner or admin can sign in the App's shared account.", "managed_mcp_connection_forbidden");
  const { changedAgentIds, swapFrom } = await getDb().transaction(async (tx) => {
    const role = await lockSharedAccountAdmin(tx, serverId, actorUserId, "Only a server owner or admin can sign in the App's shared account.");
    // Only the default is the old model's server default; a named account has nothing to mirror.
    const changed = account.isDefault
      ? await mirrorSharedAccountAsDefault(tx, { serverId, appId: row.mcpServerId, connectionId: row.id, actorUserId, actorRole: role })
      : [];
    return { changedAgentIds: changed, swapFrom: await sharedAccountSwapFrom(tx, row.id) };
  });
  return { appId: row.mcpServerId, kind: "shared", connectionId: row.id, changedAgentIds, ...(swapFrom ? { swapFrom } : {}) };
}

/** A typed label (trimmed, at most 100 characters), else the fixed name an API-key account shows. */
export const MCP_API_KEY_ACCOUNT_LABEL = "API key";

/**
 * `POST /apps/:appId/accounts {kind: "shared", headers}`: connect the App's shared account with an
 * API key, or replace the key of the one it has ("替换共享账号"). An owner or admin only. Replacing
 * is the old Connection edit on the shared account (handshake first; audited `mcp_connection.signed_in`
 * as a new sign-in, without the key or the label). The key is never returned or logged.
 */
export async function connectSharedHeaderAccount(input: {
  serverId: string;
  appId: string;
  actorUserId: string;
  headers: Record<string, string>;
  label: string | null;
  /** #61 round 2: add another shared account (given to no Agent yet) when the App has one. */
  add?: boolean;
  /** #61 round 2: replace the key of this shared account (any of the App's), not the default's. */
  accountId?: string;
}, closedCards?: string[]): Promise<{ accountId: string; replaced: boolean; changedAgentIds: string[] }> {
  // A quick refusal before the handshake; every write below re-checks under the actor's membership
  // row lock (Warden ec6ff19b), so an admin demoted meanwhile writes nothing.
  await requireAdmin(input.serverId, input.actorUserId);
  const authorize = async (tx: DatabaseExecutor): Promise<ServerRole | null> => {
    const role = await lockActorMembershipRow(tx, input.serverId, input.actorUserId);
    if (!roleManagesSharedAccounts(role)) throw new ManagedMcpServiceError("Only a server owner or admin can connect or replace the App's shared account.", "managed_mcp_connection_forbidden");
    return role;
  };
  const label = input.label ?? MCP_API_KEY_ACCOUNT_LABEL;
  const db = getDb();
  const app = await loadApp(db, input.serverId, input.appId);
  const model = await loadMcpAccountModelIds(db, input.serverId, { mcpServerId: app.id });
  if (input.accountId === undefined && input.add === true && model.sharedAccounts(app.id).length > 0) {
    const created = await createMcpSharedHeaderAccount({ serverId: input.serverId, userId: input.actorUserId, mcpServerId: app.id, headers: input.headers, label, named: true }, { authorize: async (tx) => { await authorize(tx); } }, closedCards);
    return { accountId: created.accountId, replaced: false, changedAgentIds: [] };
  }
  let target = input.accountId !== undefined ? input.accountId : model.defaultAccountConnectionId(app.id);
  if (input.accountId !== undefined && !model.sharedAccountByConnectionId(input.accountId)) throw accountNotFound();
  const targetIsDefault = target !== null && model.sharedAccountByConnectionId(target)?.isDefault !== false;
  if (!target) {
    const [current] = await db.select({ id: managedMcpCredentials.id }).from(managedMcpCredentials)
      .where(and(eq(managedMcpCredentials.mcpServerId, app.id), eq(managedMcpCredentials.isServerDefault, true)))
      .limit(1);
    if (!current) {
      const created = await createMcpSharedHeaderAccount({ serverId: input.serverId, userId: input.actorUserId, mcpServerId: app.id, headers: input.headers, label }, { authorize: async (tx) => { await authorize(tx); } }, closedCards);
      return { accountId: created.accountId, replaced: false, changedAgentIds: [] };
    }
    // Another admin may have adopted one meanwhile (serialized on the App row): replace theirs.
    target = await db.transaction(async (tx) => {
      await authorize(tx);
      return await adoptNewDefaultAsMcpSharedAccount(tx, { serverId: input.serverId, mcpServerId: app.id, connectionId: current.id, userId: input.actorUserId }) === "has_shared_account"
        ? (await loadMcpAccountModelIds(tx, input.serverId, { mcpServerId: app.id })).defaultAccountConnectionId(app.id)!
        : current.id;
    });
  }
  await updateManagedMcpConnection({ serverId: input.serverId, userId: input.actorUserId, mcpServerId: app.id, connectionId: target, headers: input.headers }, { authorize: async (tx) => { await authorize(tx); } }, closedCards);
  const changedAgentIds = await db.transaction(async (tx) => {
    const role = await authorize(tx);
    await tx.update(managedMcpCredentials).set({ accountLabel: label, updatedAt: new Date() }).where(eq(managedMcpCredentials.id, target!));
    if (targetIsDefault) return mirrorSharedAccountAsDefault(tx, { serverId: input.serverId, appId: app.id, connectionId: target!, actorUserId: input.actorUserId, actorRole: role });
    // A named account's new key: its Agents' configs move.
    const named = (await loadMcpAccountModelIds(tx, input.serverId, { mcpServerId: app.id })).namedAgentIds(target!);
    await bumpAgentConfigRevision(tx, named);
    return named;
  });
  return { accountId: target, replaced: true, changedAgentIds };
}

/**
 * A new shared account that is not the default (#61 round 2): its Connection (never the server
 * default) and its account row, given to no Agent yet. Under the caller's admin check and App lock.
 */
async function insertNamedSharedAccount(tx: DatabaseExecutor, input: {
  serverId: string;
  app: Pick<AppRow, "id" | "name">;
  actorUserId: string;
  connection: { authKind: "oauth"; authStatus: "needs_auth" };
}): Promise<string> {
  const [created] = await tx.insert(managedMcpCredentials).values({
    serverId: input.serverId,
    mcpServerId: input.app.id,
    isServerDefault: false,
    name: input.app.name,
    authKind: input.connection.authKind,
    authStatus: input.connection.authStatus,
    createdByUserId: input.actorUserId,
  }).returning({ id: managedMcpCredentials.id });
  await tx.insert(managedMcpAppAccounts).values({
    serverId: input.serverId,
    mcpServerId: input.app.id,
    kind: "shared",
    connectionId: created!.id,
    createdByUserId: input.actorUserId,
    isDefault: false,
  });
  return created!.id;
}

/**
 * The Agents named on a shared account that is not the App's default (#61 round 2, Warden 4fe9aa1f):
 * `PUT /accounts/:accountId/agents` (`replace`: exactly these, an owner or admin) and
 * `DELETE /accounts/:accountId/agents/:agentId` (`remove`: an owner or admin, or the Agent's creator:
 * mayTakeOffSharedAccount). In the actor's fenced transaction (role read under the membership row
 * lock), then the App row lock.
 * - Agents are the actor's normal Agent visibility (visibleAgentsOf); any other id answers
 *   `not_found` whether it exists or not. Named Agents the actor can't see are kept.
 * - classifySharedAccountNameTarget decides each new name: never a silent move
 *   (`uses_another_shared_account`), a personal account would win (`uses_another_personal_account`),
 *   its creator turned the App off (`app_off_for_agent`). An admin's exclusion doesn't refuse it.
 * - A named row a member's later personal grant makes unused is kept (shown `uses_personal`): the
 *   member's give never edits the admin's list (deliberate, Warden 4fe9aa1f).
 * - The default account has no list: 409 `managed_mcp_default_account_has_no_list` (exclusions instead).
 * - The old model follows: a named Agent is pinned to the account's Connection, one taken off
 *   follows the default again. No notice (AppFather 12-04, like exclusions). Audited
 *   `mcp_app.shared_accounts_changed` (`agents_changed`); the moved Agents' configs bump.
 */
async function setMcpSharedAccountAgents(tx: DatabaseExecutor, input: {
  serverId: string;
  accountId: string;
  actorUserId: string;
  actorRole: ServerRole | null;
  agentIds: readonly string[];
  mode: "replace" | "remove";
}): Promise<{ result: McpAccountAgentsResult; changedAgentIds: string[]; appId: string }> {
  const row = await loadAccountRow(tx, input.serverId, input.accountId);
  if (!row || row.ownerKind !== "shared") throw accountNotFound();
  const isManager = roleManagesSharedAccounts(input.actorRole);
  if (input.mode === "replace" && !isManager) {
    throw new ManagedMcpServiceError("Only a server owner or admin can choose who uses a shared account.", "managed_mcp_connection_forbidden");
  }
  const [app] = await tx.select(appColumns).from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, row.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("no key update");
  if (!app) throw new ManagedMcpServiceError("MCP App not found", "managed_mcp_server_not_found");
  const before = await loadMcpAccountModelIds(tx, input.serverId, { mcpServerId: app.id });
  const account = before.sharedAccountByConnectionId(row.id);
  if (!account) throw accountNotFound();
  if (account.isDefault) {
    throw new ManagedMcpServiceError("The default shared account goes to every agent not excluded; it has no list of agents.", "managed_mcp_default_account_has_no_list");
  }
  const visible = new Map((await visibleAgentsOf(tx, input.serverId, input.actorUserId)).map((agent) => [agent.id, agent]));
  const asked = [...new Set(input.agentIds)];
  const current = before.namedAgentIds(row.id);
  const notGiven: McpAccountAgentsResult["notGiven"] = asked.filter((agentId) => !visible.has(agentId)).map((agentId) => ({ agentId, reason: "not_found" as const }));
  const added: string[] = [];
  const given: string[] = [];
  let removed: string[];
  if (input.mode === "remove") {
    removed = asked.filter((agentId) => visible.has(agentId) && current.includes(agentId)
      && mayTakeOffSharedAccount({ actorUserId: input.actorUserId, actorRole: input.actorRole, agent: visible.get(agentId)! }));
  } else {
    const wanted = new Set(asked.filter((agentId) => visible.has(agentId)));
    for (const agentId of wanted) {
      const target = classifySharedAccountNameTarget({ connectionId: row.id, inUse: await mcpAccountInUse(tx, input.serverId, agentId, app.id) });
      if (target.kind === "refused") notGiven.push({ agentId, reason: target.reason });
      else {
        given.push(agentId);
        if (target.kind === "named") added.push(agentId);
      }
    }
    removed = current.filter((agentId) => visible.has(agentId) && !wanted.has(agentId));
  }
  if (added.length === 0 && removed.length === 0) {
    return { result: { given, notGiven, removed: [] }, changedAgentIds: [], appId: app.id };
  }
  if (removed.length > 0) {
    await tx.delete(managedMcpSharedAccountAgents).where(and(eq(managedMcpSharedAccountAgents.accountId, account.rowId), inArray(managedMcpSharedAccountAgents.agentId, removed)));
    await unpinOldAssignments(tx, app.id, row.id, removed);
  }
  if (added.length > 0) {
    await tx.insert(managedMcpSharedAccountAgents).values(added.map((agentId) => ({
      serverId: input.serverId, mcpServerId: app.id, agentId, accountId: account.rowId, createdByUserId: input.actorUserId,
    })));
    // The old model: pinned to this Connection (`enabled` as it was; a new row is on).
    await tx.insert(managedMcpAssignments).values(added.map((agentId) => ({
      serverId: input.serverId, agentId, mcpServerId: app.id, enabled: true, connectionMode: "pinned" as const, boundConnectionId: row.id, updatedByUserId: input.actorUserId,
    }))).onConflictDoUpdate({
      target: [managedMcpAssignments.agentId, managedMcpAssignments.mcpServerId],
      set: {
        connectionMode: sql`excluded.connection_mode`,
        boundConnectionId: sql`excluded.bound_connection_id`,
        updatedByUserId: sql`excluded.updated_by_user_id`,
        assignmentVersion: sql`${managedMcpAssignments.assignmentVersion} + 1`,
        updatedAt: sql`now()`,
      },
    });
  }
  const after = await loadMcpAccountModelIds(tx, input.serverId, { mcpServerId: app.id });
  const [connections, grants] = await Promise.all([
    tx.select(accountColumns).from(managedMcpCredentials).where(and(eq(managedMcpCredentials.serverId, input.serverId), eq(managedMcpCredentials.mcpServerId, app.id))) as Promise<AccountRow[]>,
    loadPersonalGrants(tx, input.serverId, { mcpServerId: app.id }),
  ]);
  const impact = sharedAccountImpact({
    app,
    agentIds: [...added, ...removed],
    visible: new Set(visible.keys()),
    grantByAgent: new Map(grants.map((grant) => [grant.agentId, grant])),
    connectionById: new Map(connections.map((connection) => [connection.id, connection])),
    before,
    after,
  });
  const changedAgentIds = [...added, ...removed];
  await bumpAgentConfigRevision(tx, changedAgentIds);
  await recordMcpSharedAccountsAudit(tx, {
    serverId: input.serverId,
    app: { id: app.id, name: app.name },
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "agents_changed",
    accountId: row.id,
    changedAccount: impact.allChanged,
    lostAccess: impact.allLost,
    added,
    removed,
  });
  return { result: { given, notGiven, removed }, changedAgentIds, appId: app.id };
}
