/**
 * The MCP account model's backfill and its count-only diff (#wg-apps-ux:#61, Tenny's migration shape).
 * Run per Server by scripts/mcp-account-backfill.ts and scripts/mcp-account-diff.ts (ECS one-offs);
 * both print counts and ids only, never a name, label, endpoint or secret.
 *
 * Backfill (`planMcpAccountBackfill` → `applyMcpAccountBackfill`): makes the account tables say what
 * the old rule (assignments, pins, the server default, the vouch) says for every Agent on the Server
 * now. Idempotent: a second run over unchanged data writes nothing. It never deletes a Connection
 * (its transaction sets raft.mcp_account_unlink_only), and it keeps an existing exclusion's `source`.
 * - Shared accounts: every shared Connection is one; the default is `defaultSharedPolicy` (the server
 *   default, else the App's only shared Connection, else none: #61 round 2, cindyz 12-04).
 * - Personal account per (App, owner): the one with the most grants, then a ready one, then the newest.
 * - Exclusions: `enabled = false` (migrated_disabled); a pin to a deleted Connection (migrated_dead_pin);
 *   `unvouchedAppPolicy` (Q1) for Apps not vouched for every agent.
 * - Named Agents: a pin to a shared Connection of the App that is not its default shared account
 *   (round 2: the 15 multi-shared Apps' pinned Agents keep their account). The old
 *   managed_mcp_legacy_shared_pins is no longer read or written (drop: #proj-apps:#142).
 *
 * Diff (`diffMcpAccountModel`): for every non-deleted Agent × App, the old answer (`admitFromRows`
 * without account rows) against the new one (with them): admitted or not, the Connection, and the
 * status. Differences are counted by category; `unexplained` must be 0 before the flag is turned on.
 * Runnable after the flip too: then it checks the old columns still agree (rollback depends on them).
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import {
  agents,
  managedMcpAppAccounts,
  managedMcpAppExclusions,
  managedMcpAssignments,
  managedMcpCredentials,
  managedMcpServers,
  managedMcpSharedAccountAgents,
} from "../db/schema";
import { mcpAgentGrant, mcpAgentGrantAllows, mcpAutoGrantCoversAgent } from "./managedMcpAgentGrant";
import { McpAccountModelIds } from "./managedMcpAccountModel";
import { admitFromRows, connectionFactColumns, loadPersonalGrants, type ConnectionFacts, type McpAdmissionDecision } from "./managedMcpService";

type Executor = DatabaseExecutor;
type AppRow = Pick<typeof managedMcpServers.$inferSelect, "id" | "enabled" | "authMode" | "oauthStatus" | "endpointUrl" | "membersCanConnect" | "createdByUserId" | "serverVouchedAt">;
type Connection = ConnectionFacts & { ownerUserId: string | null; createdAt: Date };
type AgentRow = { id: string; creatorType: string | null; creatorId: string | null };
type AssignmentRow = Pick<typeof managedMcpAssignments.$inferSelect, "agentId" | "mcpServerId" | "enabled" | "connectionMode" | "boundConnectionId">;
type ExclusionSource = typeof managedMcpAppExclusions.$inferSelect["source"];

/**
 * Q2 (cindyz card 9eff6347 `many`, 0a212d1f `first_all`): every shared Connection is a shared
 * account; the App's default one is the server default, else its only shared Connection. With 2+
 * shared Connections and no server default it has no default (reported `sharedNoDefault`), as the
 * old rule gave Agents following the default nothing. Agents pinned to another shared Connection are
 * named on it, so none of them changes.
 */
export function defaultSharedPolicy(shared: readonly Connection[]): Connection | null {
  return shared.find((connection) => connection.isServerDefault) ?? (shared.length === 1 ? shared[0]! : null);
}

/**
 * Q1 (cindyz card 9eff6347, recommended answer): an App not vouched for every agent keeps today's
 * access for today's Agents: when some Agent has it, every Agent that doesn't is excluded
 * (migrated_unvouched); Agents created later get it. When no Agent has it, no exclusion is written
 * and the App is reported (`unvouched_unused`, ids) for a later message to its admins.
 */
export function unvouchedAppPolicy(input: { vouched: boolean; agentsWithApp: number }): "none" | "exclude_others" | "report_unused" {
  if (input.vouched) return "none";
  return input.agentsWithApp > 0 ? "exclude_others" : "report_unused";
}

/** Everything both the backfill and the diff read for one Server, in one pass. */
interface ServerState {
  apps: AppRow[];
  agents: AgentRow[];
  connections: Connection[];
  assignments: Map<string, AssignmentRow>;
  personalGrants: Awaited<ReturnType<typeof loadPersonalGrants>>;
  accounts: Array<typeof managedMcpAppAccounts.$inferSelect>;
  exclusions: Array<typeof managedMcpAppExclusions.$inferSelect>;
  named: Array<typeof managedMcpSharedAccountAgents.$inferSelect>;
}

const pairKey = (mcpServerId: string, agentId: string) => `${mcpServerId}:${agentId}`;

async function loadServerState(db: Executor, serverId: string, lock: boolean): Promise<ServerState> {
  const appQuery = db
    .select({
      id: managedMcpServers.id,
      enabled: managedMcpServers.enabled,
      authMode: managedMcpServers.authMode,
      oauthStatus: managedMcpServers.oauthStatus,
      endpointUrl: managedMcpServers.endpointUrl,
      membersCanConnect: managedMcpServers.membersCanConnect,
      createdByUserId: managedMcpServers.createdByUserId,
      serverVouchedAt: managedMcpServers.serverVouchedAt,
    })
    .from(managedMcpServers)
    .where(eq(managedMcpServers.serverId, serverId))
    .orderBy(managedMcpServers.id);
  // The backfill holds every App row of the Server (the order every App-level writer locks in), so
  // no account write lands between reading the old rule and writing its answer.
  const apps = lock ? await appQuery.for("no key update") : await appQuery;
  const [agentRows, connections, assignments, personalGrants, accounts, exclusions, named] = await Promise.all([
    db.select({ id: agents.id, creatorType: agents.creatorType, creatorId: agents.creatorId })
      .from(agents)
      .where(and(eq(agents.serverId, serverId), isNull(agents.deletedAt))),
    db.select({ ...connectionFactColumns, ownerUserId: managedMcpCredentials.ownerUserId, createdAt: managedMcpCredentials.createdAt })
      .from(managedMcpCredentials)
      .where(eq(managedMcpCredentials.serverId, serverId)),
    db.select({
      agentId: managedMcpAssignments.agentId,
      mcpServerId: managedMcpAssignments.mcpServerId,
      enabled: managedMcpAssignments.enabled,
      connectionMode: managedMcpAssignments.connectionMode,
      boundConnectionId: managedMcpAssignments.boundConnectionId,
    }).from(managedMcpAssignments).where(eq(managedMcpAssignments.serverId, serverId)),
    loadPersonalGrants(db, serverId, {}),
    db.select().from(managedMcpAppAccounts).where(eq(managedMcpAppAccounts.serverId, serverId)),
    db.select().from(managedMcpAppExclusions).where(eq(managedMcpAppExclusions.serverId, serverId)),
    db.select().from(managedMcpSharedAccountAgents).where(eq(managedMcpSharedAccountAgents.serverId, serverId)),
  ]);
  return {
    apps,
    agents: agentRows,
    connections,
    assignments: new Map(assignments.map((row) => [pairKey(row.mcpServerId, row.agentId), row])),
    personalGrants,
    accounts,
    exclusions,
    named,
  };
}

/** Counts (and, where the next step needs them, ids) a backfill run reports. */
export interface McpAccountBackfillReport {
  apps: number;
  agents: number;
  sharedAccounts: number;
  personalAccounts: number;
  exclusions: Record<"migrated_disabled" | "migrated_dead_pin" | "migrated_unvouched", number>;
  /** Agents named on a shared account that is not the default (their old pins). */
  namedShared: number;
  /** Apps with 2+ shared Connections (Q2). */
  multiShared: string[];
  /** Apps with shared accounts and none of them the default (2+ shared, no server default). */
  sharedNoDefault: string[];
  /** Apps whose only shared Connection is not the default: its default-following Agents gain it (page). */
  singleSharedNotDefault: string[];
  /** Apps not vouched with no Agent using them: no exclusion list (Q1). */
  unvouchedUnused: string[];
  /** Extra personal Connections of one person on one App, left unlinked. */
  personalDuplicates: number;
  /** What `--apply` changed (all zero on a dry run, and on a re-run over unchanged data). */
  written: { accounts: number; defaultsChanged: number; exclusionsAdded: number; exclusionsRemoved: number; namedAdded: number; namedRemoved: number };
}

interface Plan {
  report: McpAccountBackfillReport;
  /** Per App: every shared Connection, and which one is the default (null: none). */
  shared: Map<string, { connectionIds: string[]; defaultId: string | null }>;
  personal: Array<{ mcpServerId: string; ownerUserId: string; connectionId: string }>;
  exclusions: Map<string, { mcpServerId: string; agentId: string; source: ExclusionSource }>;
  named: Map<string, { mcpServerId: string; agentId: string; connectionId: string }>;
}

function plan(state: ServerState): Plan {
  const report: McpAccountBackfillReport = {
    apps: state.apps.length,
    agents: state.agents.length,
    sharedAccounts: 0,
    personalAccounts: 0,
    exclusions: { migrated_disabled: 0, migrated_dead_pin: 0, migrated_unvouched: 0 },
    namedShared: 0,
    multiShared: [],
    sharedNoDefault: [],
    singleSharedNotDefault: [],
    unvouchedUnused: [],
    personalDuplicates: 0,
    written: { accounts: 0, defaultsChanged: 0, exclusionsAdded: 0, exclusionsRemoved: 0, namedAdded: 0, namedRemoved: 0 },
  };
  const shared: Plan["shared"] = new Map();
  const personal: Plan["personal"] = [];
  const exclusions: Plan["exclusions"] = new Map();
  const named: Plan["named"] = new Map();
  const grantCount = new Map<string, number>();
  for (const grant of state.personalGrants) grantCount.set(grant.connection.id, (grantCount.get(grant.connection.id) ?? 0) + 1);
  const personalByAgent = new Map(state.personalGrants.map((grant) => [pairKey(grant.mcpServerId, grant.agentId), grant]));

  for (const app of state.apps) {
    const ofApp = state.connections.filter((connection) => connection.mcpServerId === app.id);
    const sharedConnections = ofApp.filter((connection) => connection.ownerKind === "shared");
    const account = defaultSharedPolicy(sharedConnections);
    shared.set(app.id, { connectionIds: sharedConnections.map((connection) => connection.id), defaultId: account?.id ?? null });
    report.sharedAccounts += sharedConnections.length;
    if (sharedConnections.length >= 2) {
      report.multiShared.push(app.id);
      if (!account) report.sharedNoDefault.push(app.id);
    } else if (account && !account.isServerDefault) {
      report.singleSharedNotDefault.push(app.id);
    }

    const byOwner = new Map<string, Connection[]>();
    for (const connection of ofApp) {
      if (connection.ownerKind !== "personal" || !connection.ownerUserId) continue;
      byOwner.set(connection.ownerUserId, [...byOwner.get(connection.ownerUserId) ?? [], connection]);
    }
    for (const [ownerUserId, owned] of byOwner) {
      const chosen = [...owned].sort((left, right) =>
        (grantCount.get(right.id) ?? 0) - (grantCount.get(left.id) ?? 0)
        || Number(right.authStatus === "ready") - Number(left.authStatus === "ready")
        || right.createdAt.getTime() - left.createdAt.getTime()
        || left.id.localeCompare(right.id))[0]!;
      personal.push({ mcpServerId: app.id, ownerUserId, connectionId: chosen.id });
      report.personalAccounts += 1;
      report.personalDuplicates += owned.length - 1;
    }

    const exclude = (agentId: string, source: ExclusionSource & `migrated_${string}`) => {
      exclusions.set(pairKey(app.id, agentId), { mcpServerId: app.id, agentId, source });
      report.exclusions[source] += 1;
    };
    // Who has the App today by the old rule's grant (a member's personal grant included, as the call
    // path counts it), before any Connection question.
    const hasApp = new Set<string>();
    for (const agent of state.agents) {
      const assignment = state.assignments.get(pairKey(app.id, agent.id)) ?? null;
      const personalGrant = app.authMode !== "none" && personalByAgent.get(pairKey(app.id, agent.id))?.ownerIsMember === true;
      if (mcpAgentGrantAllows(mcpAgentGrant(assignment, mcpAutoGrantCoversAgent(app, agent), personalGrant))) hasApp.add(agent.id);
      const disabled = assignment !== null && !assignment.enabled;
      if (disabled) exclude(agent.id, "migrated_disabled");
      if (assignment?.connectionMode !== "pinned") continue;
      const bound = assignment.boundConnectionId ? sharedConnections.find((connection) => connection.id === assignment.boundConnectionId) : undefined;
      if (!bound) {
        if (!disabled) exclude(agent.id, "migrated_dead_pin");
      } else if (bound.id !== account?.id) {
        // Named even while the App is off for it (its pin is what the old columns keep, and what the
        // account API dual-writes for a named Agent an admin excluded), so a re-run never drops a name.
        named.set(pairKey(app.id, agent.id), { mcpServerId: app.id, agentId: agent.id, connectionId: bound.id });
        report.namedShared += 1;
      }
    }
    const policy = unvouchedAppPolicy({ vouched: app.serverVouchedAt !== null, agentsWithApp: hasApp.size });
    if (policy === "report_unused") report.unvouchedUnused.push(app.id);
    if (policy === "exclude_others") {
      for (const agent of state.agents) {
        if (!hasApp.has(agent.id) && !exclusions.has(pairKey(app.id, agent.id))) exclude(agent.id, "migrated_unvouched");
      }
    }
  }
  return { report, shared, personal, exclusions, named };
}

/** The backfill's answer for one Server, without writing. */
export async function planMcpAccountBackfill(db: Executor, serverId: string): Promise<McpAccountBackfillReport> {
  return plan(await loadServerState(db, serverId, false)).report;
}

/**
 * Writes the plan in ONE transaction, with every App row of the Server locked. Never deletes a
 * Connection; an exclusion that already exists keeps its `source` (an admin's stays an admin's).
 */
export async function applyMcpAccountBackfill(
  db: { transaction: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T> },
  serverId: string,
): Promise<McpAccountBackfillReport> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL raft.mcp_account_unlink_only = 'on'`);
    const state = await loadServerState(tx, serverId, true);
    const { report, shared, personal, exclusions, named } = plan(state);
    const written = report.written;

    // Shared accounts: one per shared Connection (never unlinked: a shared Connection IS one).
    const sharedRows = new Map(state.accounts.filter((row) => row.kind === "shared").map((row) => [row.connectionId, row]));
    for (const [mcpServerId, wanted] of shared) {
      for (const connectionId of wanted.connectionIds) {
        if (sharedRows.has(connectionId)) continue;
        const [row] = await tx.insert(managedMcpAppAccounts)
          .values({ serverId, mcpServerId, kind: "shared", ownerUserId: null, connectionId, isDefault: false })
          .returning();
        sharedRows.set(connectionId, row!);
        written.accounts += 1;
      }
    }
    // Named Agents that should not be (or not there) go first: a default can't have any.
    const accountRowIdOf = (connectionId: string) => sharedRows.get(connectionId)!.id;
    const removeNamed = state.named.filter((row) => {
      const want = named.get(pairKey(row.mcpServerId, row.agentId));
      return !want || accountRowIdOf(want.connectionId) !== row.accountId;
    });
    for (const row of removeNamed) {
      await tx.delete(managedMcpSharedAccountAgents).where(and(eq(managedMcpSharedAccountAgents.mcpServerId, row.mcpServerId), eq(managedMcpSharedAccountAgents.agentId, row.agentId)));
    }
    written.namedRemoved = removeNamed.length;
    // The default: the wrong one is cleared before the right one is set (one default per App).
    for (const [mcpServerId, wanted] of shared) {
      const rows = [...sharedRows.values()].filter((row) => row.mcpServerId === mcpServerId);
      for (const row of rows.filter((candidate) => candidate.isDefault && candidate.connectionId !== wanted.defaultId)) {
        await tx.update(managedMcpAppAccounts).set({ isDefault: false, updatedAt: new Date() }).where(eq(managedMcpAppAccounts.id, row.id));
        row.isDefault = false;
        written.defaultsChanged += 1;
      }
      const next = wanted.defaultId ? sharedRows.get(wanted.defaultId) : undefined;
      if (next && !next.isDefault) {
        await tx.update(managedMcpAppAccounts).set({ isDefault: true, updatedAt: new Date() }).where(eq(managedMcpAppAccounts.id, next.id));
        next.isDefault = true;
        written.defaultsChanged += 1;
      }
    }
    // Personal accounts: one per (App, owner).
    const personalRows = new Map(state.accounts.filter((row) => row.kind === "personal").map((row) => [pairKey(row.mcpServerId, row.ownerUserId!), row]));
    for (const wanted of personal) {
      const current = personalRows.get(pairKey(wanted.mcpServerId, wanted.ownerUserId));
      if (current?.connectionId === wanted.connectionId) continue;
      if (current) {
        await tx.update(managedMcpAppAccounts).set({ connectionId: wanted.connectionId, updatedAt: new Date() }).where(eq(managedMcpAppAccounts.id, current.id));
      } else {
        await tx.insert(managedMcpAppAccounts).values({ serverId, mcpServerId: wanted.mcpServerId, kind: "personal", ownerUserId: wanted.ownerUserId, connectionId: wanted.connectionId });
      }
      written.accounts += 1;
    }
    // Exclusions: exactly the old rule's, keeping the source of those that exist.
    const currentExclusions = new Set(state.exclusions.map((row) => pairKey(row.mcpServerId, row.agentId)));
    const removeExclusions = state.exclusions.filter((row) => !exclusions.has(pairKey(row.mcpServerId, row.agentId)));
    for (const row of removeExclusions) {
      await tx.delete(managedMcpAppExclusions).where(and(eq(managedMcpAppExclusions.mcpServerId, row.mcpServerId), eq(managedMcpAppExclusions.agentId, row.agentId)));
    }
    written.exclusionsRemoved = removeExclusions.length;
    const addExclusions = [...exclusions.entries()].filter(([key]) => !currentExclusions.has(key)).map(([, row]) => ({ serverId, ...row, creatorExcluded: row.source === "migrated_disabled" }));
    for (let index = 0; index < addExclusions.length; index += 500) {
      await tx.insert(managedMcpAppExclusions).values(addExclusions.slice(index, index + 500));
    }
    written.exclusionsAdded = addExclusions.length;
    // Named Agents: exactly the old rule's pins to a non-default shared Connection.
    const keptNamed = new Set(state.named.filter((row) => !removeNamed.includes(row)).map((row) => pairKey(row.mcpServerId, row.agentId)));
    const addNamed = [...named.entries()]
      .filter(([key]) => !keptNamed.has(key))
      .map(([, row]) => ({ serverId, mcpServerId: row.mcpServerId, agentId: row.agentId, accountId: accountRowIdOf(row.connectionId) }));
    if (addNamed.length > 0) await tx.insert(managedMcpSharedAccountAgents).values(addNamed);
    written.namedAdded = addNamed.length;
    return report;
  });
}

export type McpAccountDiffCategory =
  | "multi_shared"
  | "named_over_exclusion"
  | "single_shared_not_default"
  | "unvouched_unused"
  | "unvouched_new_agent"
  | "personal_owner_left"
  | "personal_over_exclusion"
  | "not_backfilled"
  | "unexplained";

/**
 * Categories cindyz / the page approved; any other difference blocks the flip. `multi_shared` is no
 * longer one (#61 round 2: the extra shared Connections are named shared accounts, so it must be 0).
 * `personal_over_exclusion` / `named_over_exclusion`: an admin's exclusion stops only the default
 * shared account (cindyz 8999b277), which the old columns (`enabled = false`) can't say.
 */
export const APPROVED_DIFF_CATEGORIES: ReadonlySet<McpAccountDiffCategory> = new Set([
  "named_over_exclusion",
  "single_shared_not_default",
  "unvouched_unused",
  "unvouched_new_agent",
  "personal_owner_left",
  "personal_over_exclusion",
]);
/** Pairs that resolve differently when the flag is turned off again (Tenny): listed in the rollback note. */
export const ROLLBACK_CHANGES: ReadonlySet<McpAccountDiffCategory> = new Set(["personal_over_exclusion", "named_over_exclusion", "personal_owner_left", "unvouched_new_agent", "unvouched_unused", "single_shared_not_default"]);

export const DIFF_IDS_PER_CATEGORY = 200;

export interface McpAccountDiffReport {
  apps: number;
  agents: number;
  pairs: number;
  same: number;
  differ: number;
  byCategory: Partial<Record<McpAccountDiffCategory, number>>;
  /** At most DIFF_IDS_PER_CATEGORY per category: ids only. */
  ids: Partial<Record<McpAccountDiffCategory, Array<{ appId: string; agentId: string }>>>;
  unexplained: number;
}

type Answer = { allowed: boolean; connectionId: string | null; status: "ready" | "needs_sign_in" | "none" };

function answerOf(decision: McpAdmissionDecision): Answer {
  if (decision.block) return { allowed: false, connectionId: null, status: "none" };
  if (decision.connection.allowed) return { allowed: true, connectionId: decision.connection.credentialId, status: "ready" };
  return { allowed: false, connectionId: null, status: decision.used ? "needs_sign_in" : "none" };
}

/** Old rule against the account model for every (Agent, App) of the Server. Reads only. */
export async function diffMcpAccountModel(db: Executor, serverId: string): Promise<McpAccountDiffReport> {
  const state = await loadServerState(db, serverId, false);
  const connectionById = new Map(state.connections.map((row) => [row.id, row]));
  const defaultByApp = new Map<string, Connection>();
  for (const row of state.connections) if (row.isServerDefault && !defaultByApp.has(row.mcpServerId)) defaultByApp.set(row.mcpServerId, row);
  const personalByPair = new Map(state.personalGrants.map((grant) => [pairKey(grant.mcpServerId, grant.agentId), grant]));
  const model = new McpAccountModelIds(
    state.exclusions,
    state.accounts.filter((row) => row.kind === "shared").map((row) => ({ rowId: row.id, mcpServerId: row.mcpServerId, connectionId: row.connectionId, isDefault: row.isDefault, createdAt: row.createdAt })),
    state.named.map((row) => ({ agentId: row.agentId, mcpServerId: row.mcpServerId, accountRowId: row.accountId })),
  );
  const exclusionSet = new Set(state.exclusions.map((row) => pairKey(row.mcpServerId, row.agentId)));
  const namedSet = new Set(state.named.map((row) => pairKey(row.mcpServerId, row.agentId)));
  const appsWithAccountRows = new Set([...state.accounts.map((row) => row.mcpServerId), ...state.exclusions.map((row) => row.mcpServerId), ...state.named.map((row) => row.mcpServerId)]);
  const sharedCount = new Map<string, Connection[]>();
  for (const row of state.connections) if (row.ownerKind === "shared") sharedCount.set(row.mcpServerId, [...sharedCount.get(row.mcpServerId) ?? [], row]);
  const { report: planned } = plan(state);
  const unvouchedUnused = new Set(planned.unvouchedUnused);

  const report: McpAccountDiffReport = { apps: state.apps.length, agents: state.agents.length, pairs: 0, same: 0, differ: 0, byCategory: {}, ids: {}, unexplained: 0 };
  for (const app of state.apps) {
    const shared = sharedCount.get(app.id) ?? [];
    for (const agent of state.agents) {
      const key = pairKey(app.id, agent.id);
      const assignment = state.assignments.get(key) ?? null;
      const personalGrant = personalByPair.get(key) ?? null;
      const rows = {
        server: app,
        assignment,
        autoGranted: mcpAutoGrantCoversAgent(app, agent),
        personalGrant,
        boundCredential: assignment?.boundConnectionId ? connectionById.get(assignment.boundConnectionId) ?? null : null,
        defaultCredential: defaultByApp.get(app.id) ?? null,
      };
      const before = answerOf(admitFromRows(rows));
      const after = answerOf(admitFromRows({ ...rows, accountModel: model.rowsFor(agent.id, app.id, connectionById) }));
      report.pairs += 1;
      if (before.allowed === after.allowed && before.connectionId === after.connectionId && before.status === after.status) {
        report.same += 1;
        continue;
      }
      report.differ += 1;
      const category: McpAccountDiffCategory = personalGrant && !personalGrant.ownerIsMember
        ? "personal_owner_left"
        : personalGrant && exclusionSet.has(key)
          ? "personal_over_exclusion"
          : namedSet.has(key) && exclusionSet.has(key)
            ? "named_over_exclusion"
          : !appsWithAccountRows.has(app.id) && (defaultByApp.has(app.id) || assignment !== null)
            ? "not_backfilled"
            : app.serverVouchedAt === null && unvouchedUnused.has(app.id)
              ? "unvouched_unused"
              : app.serverVouchedAt === null && !exclusionSet.has(key) && !before.allowed && before.status === "none"
                ? "unvouched_new_agent"
                : shared.length >= 2
                  ? "multi_shared"
                  : shared.length === 1 && !shared[0]!.isServerDefault
                    ? "single_shared_not_default"
                    : "unexplained";
      report.byCategory[category] = (report.byCategory[category] ?? 0) + 1;
      const ids = report.ids[category] ??= [];
      if (ids.length < DIFF_IDS_PER_CATEGORY) ids.push({ appId: app.id, agentId: agent.id });
      if (!APPROVED_DIFF_CATEGORIES.has(category)) report.unexplained += 1;
    }
  }
  return report;
}

/** The Servers that have at least one MCP App (what `--all-servers` walks), in id order. */
export async function serversWithMcpApps(db: Executor, after: string | null, limit: number): Promise<string[]> {
  const rows = await db
    .selectDistinct({ serverId: managedMcpServers.serverId })
    .from(managedMcpServers)
    .where(after ? sql`${managedMcpServers.serverId} > ${after}` : undefined)
    .orderBy(managedMcpServers.serverId)
    .limit(limit);
  return rows.map((row) => row.serverId);
}

/** For tests and the scripts: whether these Servers exist (ids only). */
export async function existingServerIds(db: Executor, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.selectDistinct({ serverId: managedMcpServers.serverId }).from(managedMcpServers).where(inArray(managedMcpServers.serverId, [...ids]));
  return new Set(rows.map((row) => row.serverId));
}
