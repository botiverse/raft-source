/**
 * The MCP account model (#wg-apps-ux:#61, page "MCP 账号结构", cindyz's final answers 12-04): which
 * account an Agent uses on an MCP App, read from managed_mcp_app_accounts /
 * managed_mcp_shared_account_agents / managed_mcp_app_exclusions and the personal grants. Used instead
 * of the old rule (assignments, pins, the server default, the vouch) while the Server flag
 * `mcp_account_model` is on (`mcpAccountModelEnabled`).
 *
 * An App may have several shared accounts: at most one is its default (every Agent uses it unless
 * excluded), each other one is used only by the Agents named on it. An exclusion row says two things:
 * - `creator_excluded` (`creatorOff`): the Agent's creator turned the App off for it: NO account
 *   works, whoever gave it (rule 5, cindyz 8999b277 "关掉就是关掉");
 * - held by an admin (`adminExcluded`, "all agents except Rex"): the Agent does not use the DEFAULT
 *   shared account only; a personal account or a named shared account still works (rule 4, cindyz
 *   8999b277 "只是不用团队账号"). On an App without sign-in it can't use the App.
 *
 * `resolveMcpAppAccount` answers in admission's own shape (`McpAdmissionDecision`), so every reader
 * of `admitFromRows` (the call path, the runtime snapshot, the catalogue, the App view) switches by
 * handing it `accountModel` rows. Exactly one account or none, never a fallback when it is broken:
 * 1. the App is off on the Server → blocked;
 * 2. creatorOff → blocked as `managed_mcp_app_off` (grant rows stay: turning it on restores them);
 * 3. a member's own account given to the Agent → used if its owner is a member and it is usable,
 *    otherwise the Agent waits for its owner to sign in again (`PERSONAL_FALLS_BACK_TO_SHARED`, Q3);
 * 4. a shared account the Agent is named on → used if usable, else waits for its sign-in;
 * 5. adminExcluded → no account (blocked as `managed_mcp_app_off`);
 * 6. an App without sign-in → admitted with no credential;
 * 7. the App's default shared account → used if usable, else waits for its sign-in; none → no account.
 */
import type { McpExclusionSource } from "./managedMcpPersonalGrantRules";
import { and, asc, eq } from "drizzle-orm";
import type { ManagedMcpAgentGrant } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { managedMcpAppAccounts, managedMcpAppExclusions, managedMcpCredentials, managedMcpServers, managedMcpSharedAccountAgents } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { evaluateFeatureFlag, MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY } from "./featureFlagService";
import { connectionAudienceMatches } from "./managedMcpConnectionAudience";
import type { ConnectionFacts, McpAdmissionDecision, McpPersonalGrantFacts } from "./managedMcpService";

/**
 * Q3 (cindyz card 9eff6347, recommended answer): a personal account that can't be used (expired,
 * signed out, its owner gone) does NOT hand the Agent to the shared account; the Agent waits for its
 * owner to sign in again. `true` falls back to the shared account (or the legacy pin) instead.
 */
export const PERSONAL_FALLS_BACK_TO_SHARED = false;

/**
 * What an old write was about, for its refusal (#wg-apps-ux:#61). Every old writer of an assignment's
 * `enabled`, a pin (`connection_mode` / `bound_connection_id`), `is_server_default`, the vouch
 * (`server_vouched_at`) or a new shared Connection is refused while `mcp_account_model` is on
 * (`assertMcpLegacyWriteAllowed`, and in the OAuth start `ManagedMcpOAuthError` with the same code),
 * or writes the account tables (adoptNewDefaultAsMcpSharedAccount);
 * `src/test/mcpLegacyAccessWriters.structure.test.ts` lists them, so a new writer fails until it is
 * classified. `allowed_tools` stays writable: the account model keeps reading it (page "MCP 账号结构",
 * 现有数据怎么搬: "照旧生效，这次不进新结构").
 */
export type McpLegacyWrite = "assignment_enabled" | "pin" | "server_default" | "vouch" | "shared_connection" | "revoke_personal";

export const MCP_LEGACY_WRITE_MESSAGES: Record<McpLegacyWrite, string> = {
  assignment_enabled: "Turning an App on or off for one agent has been replaced: exclude the agent from the App's shared account instead.",
  pin: "Pinning an agent to a Connection has been replaced: each agent uses the App's shared account, or an account someone gave it.",
  server_default: "The server default Connection has been replaced by the App's shared account.",
  vouch: "Letting every agent use an App has been replaced: the shared account is for every agent not excluded.",
  shared_connection: "A new shared Connection has been replaced: connect or replace the App's shared account instead.",
  revoke_personal: "Removing another member's own account has been replaced: exclude the agent from the App, or take the agent off the account, instead.",
};

/**
 * An old path made the App's first server-default Connection: under the account model (flag on) it
 * becomes the App's default shared account, in the caller's transaction. `has_shared_account`: the
 * App has a default already, so the old path would make a second default; the caller refuses.
 */
export async function adoptNewDefaultAsMcpSharedAccount(
  tx: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; connectionId: string; userId: string | null },
): Promise<"off" | "adopted" | "has_shared_account"> {
  if (!await mcpAccountModelEnabled(input.serverId, tx)) return "off";
  // The App row first, so two adoptions serialize here and the second sees the first's row instead
  // of meeting the one-default index (Tenny 07699945).
  await tx.select({ id: managedMcpServers.id }).from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .for("no key update");
  const [existing] = await tx.select({ id: managedMcpAppAccounts.id })
    .from(managedMcpAppAccounts)
    .where(and(
      eq(managedMcpAppAccounts.serverId, input.serverId),
      eq(managedMcpAppAccounts.mcpServerId, input.mcpServerId),
      eq(managedMcpAppAccounts.isDefault, true),
    ))
    .limit(1);
  if (existing) return "has_shared_account";
  await tx.insert(managedMcpAppAccounts).values({
    serverId: input.serverId,
    mcpServerId: input.mcpServerId,
    kind: "shared",
    connectionId: input.connectionId,
    createdByUserId: input.userId,
    isDefault: true,
  }).onConflictDoUpdate({ target: managedMcpAppAccounts.connectionId, set: { isDefault: true, updatedAt: new Date() } });
  return "adopted";
}

/** The partial unique index: one personal account per person per App (migration 0879). */
export const MCP_PERSONAL_ACCOUNT_INDEX = "idx_managed_mcp_app_accounts_personal";
/** The partial unique index: one default shared account per App (#61 round 2). */
export const MCP_SHARED_ACCOUNT_INDEX = "idx_managed_mcp_app_accounts_default";

/**
 * A personal Connection is the person's own account on the App (#wg-apps-ux:#61): its
 * managed_mcp_app_accounts row, written in the caller's transaction, the one that creates (or reuses)
 * the Connection, only while `mcp_account_model` is on (the backfill writes them for the old rule).
 * Kept if the Connection has one already. `onOtherAccount`:
 * - `refuse`: the person already has another own account on this App: the partial unique index
 *   (MCP_PERSONAL_ACCOUNT_INDEX) refuses the insert; the caller maps isMcpPersonalAccountTaken to
 *   409 `managed_mcp_account_exists` (a new account, or two starts racing);
 * - `keep`: nothing is written (signing in again an older personal Connection that is not the
 *   account, as the old routes allow).
 * Returns whether the Connection is (now) an account.
 */
export async function linkMcpPersonalAccount(
  tx: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; ownerUserId: string; connectionId: string },
  onOtherAccount: "refuse" | "keep",
): Promise<boolean> {
  if (!await mcpAccountModelEnabled(input.serverId, tx)) return false;
  const insert = tx.insert(managedMcpAppAccounts).values({
    serverId: input.serverId,
    mcpServerId: input.mcpServerId,
    kind: "personal",
    ownerUserId: input.ownerUserId,
    connectionId: input.connectionId,
    createdByUserId: input.ownerUserId,
  });
  if (onOtherAccount === "refuse") {
    await insert.onConflictDoNothing({ target: managedMcpAppAccounts.connectionId });
    return true;
  }
  await insert.onConflictDoNothing();
  const [linked] = await tx.select({ id: managedMcpAppAccounts.id }).from(managedMcpAppAccounts)
    .where(eq(managedMcpAppAccounts.connectionId, input.connectionId)).limit(1);
  return linked !== undefined;
}

function isUniqueViolationOf(error: unknown, index: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; constraint_name?: unknown; cause?: unknown };
    if (candidate.code === "23505" && (candidate.constraint === index || candidate.constraint_name === index)) return true;
    current = candidate.cause;
  }
  return false;
}

/** Whether `error` is the person-already-has-an-account index refusing a personal account row. */
export function isMcpPersonalAccountTaken(error: unknown): boolean {
  return isUniqueViolationOf(error, MCP_PERSONAL_ACCOUNT_INDEX);
}

/** Whether `error` is the one-default index refusing a second default shared account (a race). */
export function isMcpSharedAccountTaken(error: unknown): boolean {
  return isUniqueViolationOf(error, MCP_SHARED_ACCOUNT_INDEX);
}

/**
 * `mcp_account_model` for this Server. Off (the old model) when no rule turns it on, on staging too:
 * the key is in FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS, since it needs the backfill and a clean diff first.
 * An evaluation failure is off as well.
 */
export async function mcpAccountModelEnabled(serverId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY, serverId }, executor)).enabled === true;
  } catch (error) {
    console.error("[managed-mcp] mcp_account_model evaluation failed; treating as off:", serializeErrorForLog(error));
    return false;
  }
}

/** The account-model rows for one (Agent, App), as loaded (scoped again here). */
export interface McpAccountModelRows<C extends ConnectionFacts = ConnectionFacts> {
  /** An exclusion row exists for (App, Agent) (either kind below). */
  excluded: boolean;
  /** Its creator turned the App off for the Agent (`creator_excluded`): no account works. */
  creatorOff: boolean;
  /** An admin's exclusion ("all agents except Rex"): the default shared account only. */
  adminExcluded: boolean;
  /** The Connection of the App's default shared account, if it has one. */
  defaultAccount: C | null;
  /** The Connection of the shared account this Agent is named on, if any. */
  namedAccount: C | null;
}

/** What an exclusion row means (see the header): `creator_excluded`, and whether an admin holds it. */
export function mcpExclusionEffect(row: { source: McpExclusionSource; creatorExcluded: boolean } | null): { creatorOff: boolean; adminExcluded: boolean } {
  if (!row) return { creatorOff: false, adminExcluded: false };
  const creatorsRow = row.source === "creator" || row.source === "migrated_disabled";
  return { creatorOff: row.creatorExcluded || creatorsRow, adminExcluded: !creatorsRow };
}

/** What the Agent uses, for the App view and the diff (never a label or a name). */
export type McpAccountUse =
  | { kind: "personal"; connectionId: string; ownerUserId: string | null }
  | { kind: "shared"; connectionId: string; isDefault: boolean }
  | { kind: "no_sign_in" }
  | { kind: "none"; reason: "excluded" | "no_shared_account" | "app_disabled" };

/** ready: admitted; needs_sign_in: its account exists but can't be used now; none: no account. */
export type McpAccountStatus = "ready" | "needs_sign_in" | "none";

export interface McpAccountResolution<C extends ConnectionFacts = ConnectionFacts> extends McpAdmissionDecision<C> {
  uses: McpAccountUse;
  status: McpAccountStatus;
}

export interface McpAccountResolutionInput<C extends ConnectionFacts = ConnectionFacts> {
  server: { id: string; enabled: boolean; authMode: string; oauthStatus: string; endpointUrl: string };
  personalGrant: McpPersonalGrantFacts<C> | null;
  model: McpAccountModelRows<C>;
}

const DENY = { allowed: false, reason: "login_required" } as const;

export function resolveMcpAppAccount<C extends ConnectionFacts>(input: McpAccountResolutionInput<C>): McpAccountResolution<C> {
  const { server, model } = input;
  const requiresCredential = server.authMode !== "none";
  const usable = (connection: C) => connection.authStatus === "ready" && connectionAudienceMatches(connection, server);
  const ofThisApp = (connection: C | null, kind: "shared" | "personal") =>
    connection && connection.mcpServerId === server.id && connection.ownerKind === kind ? connection : null;

  const decide = (grant: ManagedMcpAgentGrant, admitted: C | null, used: C | null, uses: McpAccountUse, block: McpAdmissionDecision<C>["block"] = null): McpAccountResolution<C> => {
    const connection = admitted
      ? { allowed: true as const, credentialId: admitted.id, accountKind: admitted.ownerKind }
      : uses.kind === "no_sign_in" ? { allowed: true as const, credentialId: null, accountKind: null } : DENY;
    const status: McpAccountStatus = block ? "none" : connection.allowed ? "ready" : used ? "needs_sign_in" : "none";
    return { block, grant, connection, used, uses, status };
  };

  if (!server.enabled) {
    return decide("automatic", null, null, { kind: "none", reason: "app_disabled" }, { code: "managed_mcp_server_disabled", message: "MCP server is disabled" });
  }

  // Rule 5: the creator turned the App off for this Agent: no account works, whoever gave it.
  if (model.creatorOff) {
    return decide("revoked", null, null, { kind: "none", reason: "excluded" }, { code: "managed_mcp_app_off", message: "This agent's creator turned this MCP App off for it" });
  }

  const personalConnection = requiresCredential ? ofThisApp(input.personalGrant?.connection ?? null, "personal") : null;
  if (personalConnection) {
    const grant = input.personalGrant!;
    const live = grant.ownerIsMember && usable(personalConnection);
    if (live) return decide("person", personalConnection, personalConnection, { kind: "personal", connectionId: personalConnection.id, ownerUserId: grant.ownerUserId ?? null });
    if (!PERSONAL_FALLS_BACK_TO_SHARED || model.adminExcluded) {
      return decide("person", null, personalConnection, { kind: "personal", connectionId: personalConnection.id, ownerUserId: grant.ownerUserId ?? null });
    }
  }

  // A shared account the Agent is named on: an admin's exclusion (default account only) doesn't stop it.
  const named = requiresCredential ? ofThisApp(model.namedAccount, "shared") : null;
  if (named) return decide("person", usable(named) ? named : null, named, { kind: "shared", connectionId: named.id, isDefault: false });

  if (model.adminExcluded) {
    return decide("revoked", null, null, { kind: "none", reason: "excluded" }, { code: "managed_mcp_app_off", message: "This MCP App is not given to this agent" });
  }
  if (!requiresCredential) return decide("automatic", null, null, { kind: "no_sign_in" });

  const shared = ofThisApp(model.defaultAccount, "shared");
  if (!shared) return decide("automatic", null, null, { kind: "none", reason: "no_shared_account" });
  // As the old rule judged the server default: an OAuth App's `oauth_status` mirror (kept by older
  // binaries) must say connected too, so the two models agree while both are written.
  const mirrorOk = !(shared.isServerDefault && server.authMode === "oauth" && server.oauthStatus !== "connected");
  return decide("automatic", usable(shared) && mirrorOk ? shared : null, shared, { kind: "shared", connectionId: shared.id, isDefault: true });
}

type CredentialRow = typeof managedMcpCredentials.$inferSelect;

/**
 * One (Agent, App)'s account-model rows with whole Connection rows (the call path sends the secret):
 * three point reads, scoped to the Server and App.
 */
export async function loadMcpAccountModelPair(
  executor: DatabaseExecutor,
  serverId: string,
  agentId: string,
  mcpServerId: string,
): Promise<McpAccountModelRows<CredentialRow>> {
  const [exclusion, defaultAccount, named] = await Promise.all([
    executor.select({ source: managedMcpAppExclusions.source, creatorExcluded: managedMcpAppExclusions.creatorExcluded })
      .from(managedMcpAppExclusions)
      .where(and(
        eq(managedMcpAppExclusions.serverId, serverId),
        eq(managedMcpAppExclusions.mcpServerId, mcpServerId),
        eq(managedMcpAppExclusions.agentId, agentId),
      ))
      .limit(1),
    executor.select({ connection: managedMcpCredentials })
      .from(managedMcpAppAccounts)
      .innerJoin(managedMcpCredentials, eq(managedMcpCredentials.id, managedMcpAppAccounts.connectionId))
      .where(and(
        eq(managedMcpAppAccounts.serverId, serverId),
        eq(managedMcpAppAccounts.mcpServerId, mcpServerId),
        eq(managedMcpAppAccounts.kind, "shared"),
        eq(managedMcpAppAccounts.isDefault, true),
      ))
      .limit(1),
    executor.select({ connection: managedMcpCredentials })
      .from(managedMcpSharedAccountAgents)
      .innerJoin(managedMcpAppAccounts, eq(managedMcpAppAccounts.id, managedMcpSharedAccountAgents.accountId))
      .innerJoin(managedMcpCredentials, eq(managedMcpCredentials.id, managedMcpAppAccounts.connectionId))
      .where(and(
        eq(managedMcpSharedAccountAgents.serverId, serverId),
        eq(managedMcpSharedAccountAgents.mcpServerId, mcpServerId),
        eq(managedMcpSharedAccountAgents.agentId, agentId),
        eq(managedMcpAppAccounts.mcpServerId, mcpServerId),
        eq(managedMcpAppAccounts.kind, "shared"),
        eq(managedMcpAppAccounts.isDefault, false),
      ))
      .limit(1),
  ]);
  return {
    excluded: exclusion.length > 0,
    ...mcpExclusionEffect(exclusion[0] ?? null),
    defaultAccount: defaultAccount[0]?.connection ?? null,
    namedAccount: named[0]?.connection ?? null,
  };
}

/** One shared account of an App, as ids. */
export interface McpSharedAccountIds {
  /** managed_mcp_app_accounts.id (named rows reference it). */
  rowId: string;
  mcpServerId: string;
  /** The Connection: what the API calls `accountId`. */
  connectionId: string;
  isDefault: boolean;
  createdAt: Date;
}

/**
 * The account-model rows of one Agent (all Apps) or one App (all Agents) on a Server, as ids: the
 * caller maps them onto the Connection rows it already holds. One query per table.
 */
export async function loadMcpAccountModelIds(
  executor: DatabaseExecutor,
  serverId: string,
  scope: { agentId: string; mcpServerId?: undefined } | { agentId?: undefined; mcpServerId: string } | { agentId?: undefined; mcpServerId?: undefined },
): Promise<McpAccountModelIds> {
  const [exclusions, accounts, named] = await Promise.all([
    executor.select({ agentId: managedMcpAppExclusions.agentId, mcpServerId: managedMcpAppExclusions.mcpServerId, source: managedMcpAppExclusions.source, creatorExcluded: managedMcpAppExclusions.creatorExcluded })
      .from(managedMcpAppExclusions)
      .where(and(
        eq(managedMcpAppExclusions.serverId, serverId),
        ...(scope.agentId !== undefined ? [eq(managedMcpAppExclusions.agentId, scope.agentId)] : []),
        ...(scope.mcpServerId !== undefined ? [eq(managedMcpAppExclusions.mcpServerId, scope.mcpServerId)] : []),
      )),
    executor.select({ rowId: managedMcpAppAccounts.id, mcpServerId: managedMcpAppAccounts.mcpServerId, connectionId: managedMcpAppAccounts.connectionId, isDefault: managedMcpAppAccounts.isDefault, createdAt: managedMcpAppAccounts.createdAt })
      .from(managedMcpAppAccounts)
      .where(and(
        eq(managedMcpAppAccounts.serverId, serverId),
        eq(managedMcpAppAccounts.kind, "shared"),
        ...(scope.mcpServerId !== undefined ? [eq(managedMcpAppAccounts.mcpServerId, scope.mcpServerId)] : []),
      ))
      .orderBy(asc(managedMcpAppAccounts.createdAt), asc(managedMcpAppAccounts.id)),
    executor.select({ agentId: managedMcpSharedAccountAgents.agentId, mcpServerId: managedMcpSharedAccountAgents.mcpServerId, accountRowId: managedMcpSharedAccountAgents.accountId })
      .from(managedMcpSharedAccountAgents)
      .where(and(
        eq(managedMcpSharedAccountAgents.serverId, serverId),
        ...(scope.agentId !== undefined ? [eq(managedMcpSharedAccountAgents.agentId, scope.agentId)] : []),
        ...(scope.mcpServerId !== undefined ? [eq(managedMcpSharedAccountAgents.mcpServerId, scope.mcpServerId)] : []),
      )),
  ]);
  return new McpAccountModelIds(exclusions, accounts, named);
}

export class McpAccountModelIds {
  private readonly exclusions: Map<string, { source: McpExclusionSource; creatorExcluded: boolean }>;
  private readonly sharedByApp: Map<string, McpSharedAccountIds[]>;
  private readonly sharedByRowId: Map<string, McpSharedAccountIds>;
  private readonly sharedByConnectionId: Map<string, McpSharedAccountIds>;
  /** `${mcpServerId}:${agentId}` → the account row id it is named on. */
  private readonly named: Map<string, string>;

  constructor(
    exclusions: ReadonlyArray<{ agentId: string; mcpServerId: string; source: McpExclusionSource; creatorExcluded: boolean }>,
    accounts: ReadonlyArray<McpSharedAccountIds>,
    named: ReadonlyArray<{ agentId: string; mcpServerId: string; accountRowId: string }>,
  ) {
    this.exclusions = new Map(exclusions.map((row) => [`${row.mcpServerId}:${row.agentId}`, { source: row.source, creatorExcluded: row.creatorExcluded }]));
    const sorted = [...accounts].sort((left, right) => Number(right.isDefault) - Number(left.isDefault)
      || left.createdAt.getTime() - right.createdAt.getTime() || left.rowId.localeCompare(right.rowId));
    this.sharedByApp = new Map();
    for (const row of sorted) this.sharedByApp.set(row.mcpServerId, [...this.sharedByApp.get(row.mcpServerId) ?? [], row]);
    this.sharedByRowId = new Map(sorted.map((row) => [row.rowId, row]));
    this.sharedByConnectionId = new Map(sorted.map((row) => [row.connectionId, row]));
    this.named = new Map(named.map((row) => [`${row.mcpServerId}:${row.agentId}`, row.accountRowId]));
  }

  /** The Connection id of the App's default shared account, if it has one. */
  defaultAccountConnectionId(mcpServerId: string): string | null {
    return this.sharedByApp.get(mcpServerId)?.find((row) => row.isDefault)?.connectionId ?? null;
  }

  /** The App's shared accounts: the default first, then oldest first. */
  sharedAccounts(mcpServerId: string): readonly McpSharedAccountIds[] {
    return this.sharedByApp.get(mcpServerId) ?? [];
  }

  /** The shared account whose Connection is `connectionId`, if that Connection is one. */
  sharedAccountByConnectionId(connectionId: string): McpSharedAccountIds | null {
    return this.sharedByConnectionId.get(connectionId) ?? null;
  }

  /** The Agents named on a shared account (by its Connection id). */
  namedAgentIds(connectionId: string): string[] {
    const account = this.sharedByConnectionId.get(connectionId);
    if (!account) return [];
    const prefix = `${account.mcpServerId}:`;
    return [...this.named].filter(([key, rowId]) => rowId === account.rowId && key.startsWith(prefix)).map(([key]) => key.slice(prefix.length));
  }

  /** The Connection id of the shared account (App, Agent) is named on, if any. */
  namedAccountConnectionId(mcpServerId: string, agentId: string): string | null {
    const rowId = this.named.get(`${mcpServerId}:${agentId}`);
    const account = rowId ? this.sharedByRowId.get(rowId) : undefined;
    return account && !account.isDefault && account.mcpServerId === mcpServerId ? account.connectionId : null;
  }

  /** Whether (App, Agent) has an exclusion row (either kind). */
  isExcluded(mcpServerId: string, agentId: string): boolean {
    return this.exclusions.has(`${mcpServerId}:${agentId}`);
  }

  /** creatorOff / adminExcluded of (App, Agent) (mcpExclusionEffect). */
  exclusionEffect(mcpServerId: string, agentId: string): { creatorOff: boolean; adminExcluded: boolean } {
    return mcpExclusionEffect(this.exclusions.get(`${mcpServerId}:${agentId}`) ?? null);
  }

  /** The exclusion's `source`, when (App, Agent) has one (loaded by loadMcpAccountModelIds). */
  exclusionSource(mcpServerId: string, agentId: string): McpExclusionSource | null {
    return this.exclusions.get(`${mcpServerId}:${agentId}`)?.source ?? null;
  }

  /** One Agent's exclusions (with what they mean) and named accounts, sorted: what its config fingerprint covers. */
  fingerprintFor(agentId: string): { excluded: string[]; named: string[] } {
    const suffix = `:${agentId}`;
    return {
      excluded: [...this.exclusions].filter(([key]) => key.endsWith(suffix)).map(([key]) => {
        const effect = mcpExclusionEffect(this.exclusions.get(key)!);
        return `${key.slice(0, -suffix.length)}:${effect.creatorOff ? "c" : ""}${effect.adminExcluded ? "a" : ""}`;
      }).sort(),
      named: [...this.named].filter(([key]) => key.endsWith(suffix)).map(([key, rowId]) => `${key.slice(0, -suffix.length)}:${rowId}`).sort(),
    };
  }

  /** The rows for (Agent, App), with Connections looked up in `connectionById`. */
  rowsFor<C extends ConnectionFacts>(agentId: string, mcpServerId: string, connectionById: ReadonlyMap<string, C>): McpAccountModelRows<C> {
    const defaultId = this.defaultAccountConnectionId(mcpServerId);
    const namedId = this.namedAccountConnectionId(mcpServerId, agentId);
    return {
      excluded: this.isExcluded(mcpServerId, agentId),
      ...this.exclusionEffect(mcpServerId, agentId),
      defaultAccount: defaultId ? connectionById.get(defaultId) ?? null : null,
      namedAccount: namedId ? connectionById.get(namedId) ?? null : null,
    };
  }

  /**
   * The same rows after a change to the App's shared accounts (an impact preview): `defaultConnectionId`
   * replaces the default (null: none), `dropNamedOf` clears the named rows of those Connections'
   * accounts. Nothing is written.
   */
  withSharedChange(mcpServerId: string, change: { defaultConnectionId: string | null; dropNamedOf: ReadonlySet<string>; removeConnectionId?: string }): McpAccountModelIds {
    const exclusions = [...this.exclusions].map(([key, row]) => {
      const [appId, agentId] = key.split(":") as [string, string];
      return { mcpServerId: appId, agentId, ...row };
    });
    const accounts = [...this.sharedByRowId.values()]
      .filter((row) => !(row.mcpServerId === mcpServerId && row.connectionId === change.removeConnectionId))
      .map((row) => row.mcpServerId === mcpServerId ? { ...row, isDefault: row.connectionId === change.defaultConnectionId } : row);
    const dropRows = new Set([...this.sharedByRowId.values()].filter((row) => row.mcpServerId === mcpServerId && (change.dropNamedOf.has(row.connectionId) || row.connectionId === change.removeConnectionId)).map((row) => row.rowId));
    const named = [...this.named].filter(([, rowId]) => !dropRows.has(rowId)).map(([key, accountRowId]) => {
      const [appId, agentId] = key.split(":") as [string, string];
      return { mcpServerId: appId, agentId, accountRowId };
    });
    return new McpAccountModelIds(exclusions, accounts, named);
  }
}
