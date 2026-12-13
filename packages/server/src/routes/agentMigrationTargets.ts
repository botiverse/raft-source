// #wg-agent-migration:#36: GET /api/agents/:id/migration-targets, for the
// migrate dialog's target picker: every Computer the viewer may see that one
// agent could move to, and why it can't now. The reasons come from the start's
// own check chain (evaluateAgentMigrationTarget), plus the sign-in state the
// server already holds (never a live preflight), so
// the picker's first reason is the refusal a start answers first.
import { asc, eq } from "drizzle-orm";
import {
  agentRuntimeUsageAccount,
  hydrateRuntimeConfig,
  isRuntimeAccountUsageProvider,
  type AgentMigrationTargetReason,
  type AgentMigrationTargetReasonOwner,
  type AgentMigrationTargetsResponse,
  type AgentMigrationTargetUsage,
  type RuntimeAccountUsageProvider,
  type ServerRole,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { machines, servers, users } from "../db/schema";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { getComputerLinkedMachineAttachers, getComputerLinkedMachineCreators } from "../services/computerCredentialService";
import { computerActorAllowed, computerRoleAllows, controllerUserIdFromAttachers } from "../services/computerControlAuthorization";
import { getComputerOwners } from "../services/computerOwnerService";
import { runMigrationTargetPreflight, type MigrationPreflight, type MigrationPreflightDeps } from "../services/agentMigrationPreflight";
import { runtimeAuthService } from "../services/runtimeAuthService";
import { runtimeAccountUsageCacheService, type RuntimeAccountUsageCacheRead } from "../services/runtimeAccountUsageCacheService";
import { openAgentRowSecrets } from "../services/agentSecretCrypto";
import {
  agentRuntimeColumns,
  evaluateAgentMigrationTarget,
  loadMigrationSubject,
  type ComputerMigrationStartFailure,
  type MigrationCheckFailure,
} from "./agentMigrationStart";

/** Targets checked at once: each asks the orchestrator and makes a few reads (no live preflight). */
const MIGRATION_TARGETS_CONCURRENCY = 8;

/** A person who can fix a reason, or null: only a server owner or admin can. */
type Fixer = { userId: string; name: string } | null;

type StoredNotReady =
  | { detail: "signed_out" }
  | { detail: "rejected" }
  | { detail: "usage_limit"; resetAt?: string };

/** The usage provider a runtime reports through, as the web's usageProviderForRuntime. */
function usageProviderOf(runtime: string): RuntimeAccountUsageProvider | null {
  const provider = runtime === "kimi-sdk" ? "kimi" : runtime;
  return isRuntimeAccountUsageProvider(provider) ? provider : null;
}

/**
 * Whether the agent's runtime is signed out, rejected or at its usage limit on
 * `machineId`, from what the server already holds, never asking the Computer
 * (the start's live preflight still asks it, and only it spends the
 * per-person `migration_preflight` limit):
 * - signed out: the Computer's last reported sign-in status
 *   (runMigrationTargetPreflight's stored fallback, with its live ask and
 *   its rate limit turned off);
 * - rejected / usage limit: the Computer's default account in its fresh
 *   cached usage snapshot (runtimeAccountUsageCacheService, read once per
 *   target and passed in as `usage`): `reauth_required` health is rejected;
 *   `rate_limited` health or, of the windows this agent counts against
 *   (agentRuntimeUsageAccount, the target's `usage`), one at `limit_reached`
 *   that is account-wide or the agent's model group's (#wg-agent-migration:#46:
 *   an Antigravity agent whose group is used up) is the usage limit,
 *   `resetAt` the latest reset of those windows when each has one.
 * Only for an agent on the Computer's own login (the start asks nothing
 * otherwise). Null: nothing known to be wrong.
 */
async function storedRuntimeNotReady(
  agentRuntime: Parameters<typeof runMigrationTargetPreflight>[0]["agent"],
  machineId: string,
  deps: MigrationPreflightDeps,
  usage: RuntimeAccountUsageCacheRead | null,
): Promise<StoredNotReady | null> {
  const stored = await runMigrationTargetPreflight({ orchestrator: undefined, userId: "", targetMachineId: machineId, agent: agentRuntime, deps })
    .catch((): MigrationPreflight => ({ result: { kind: "unverified" }, source: "stored_status" }));
  if (stored.source === "not_asked") return null;
  if (stored.result.kind === "needs_login") return { detail: "signed_out" };
  if (usage?.state !== "fresh" || !usage.snapshot) return null;
  const defaults = usage.snapshot.accounts.filter((account) => account.agentIds === undefined);
  if (defaults.length !== 1) return null;
  const account = defaults[0]!;
  if (account.health === "reauth_required") return { detail: "rejected" };
  const counted = agentRuntimeUsageAccount(usage.snapshot, agentRuntime)?.windows ?? [];
  const reached = counted.filter((window) => window.status === "limit_reached" && (window.scope === undefined || window.scope.kind !== "model"));
  if (account.health !== "rate_limited" && reached.length === 0) return null;
  const resets = reached.map((window) => window.resetsAt);
  const resetAt = reached.length > 0 && resets.every((reset) => reset !== undefined)
    ? new Date(Math.max(...resets.map((reset) => Date.parse(reset!)))).toISOString()
    : undefined;
  return { detail: "usage_limit", ...(resetAt ? { resetAt } : {}) };
}

/**
 * A target's `usage` (AgentMigrationTargetUsage): the agent's windows of the
 * Computer's default account from its cached report, fresh or stale. Null
 * without a report or a default account. The caller sends it only to a
 * viewer who may see the Computer's runtime accounts.
 */
function targetUsage(
  read: RuntimeAccountUsageCacheRead | null,
  agentRuntime: { runtime: string; model: string | null },
): AgentMigrationTargetUsage | null {
  if (!read || read.state === "missing") return null;
  const account = agentRuntimeUsageAccount(read.snapshot, agentRuntime);
  return account ? { collectedAt: read.snapshot.collectedAt, stale: read.state === "stale", account } : null;
}

/** A blocking check failure as a picker reason (the chain only yields target codes in picker mode). */
function blockingReason(failure: MigrationCheckFailure, owner: AgentMigrationTargetReasonOwner): AgentMigrationTargetReason {
  if (failure.code === "COMPUTER_CAPABILITY_INSUFFICIENT") {
    return { code: failure.code, detail: failure.capability ?? "runtime_missing", blocking: true, owner };
  }
  switch (failure.code) {
    case "TARGET_COMPUTER_OFFLINE":
    case "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED":
    case "TARGET_RUNTIME_DETECTION_PENDING":
    case "MIGRATION_TARGET_DISK_FULL":
      return { code: failure.code, blocking: true, owner };
    default:
      throw new Error(`migration-targets: unexpected target check code ${failure.code}`);
  }
}

/**
 * The targets for `viewerUserId`, who the caller has checked may move the
 * agent (the start's own permission). Candidates are the server's Computers
 * (a live attach record) other than the agent's own, in the machine list's
 * order; none for a viewer whose role cannot list Computers (`viewMachines`).
 *
 * Who fixes a reason (the thread's ruling): the Computer's owner; on a Public
 * Computer the person its live Computer is attached by (its controller); for
 * a runtime sign-in always the controller (signing in is the controller's,
 * computerOwnerService.ts); with no such member, a server owner or admin
 * (named: the server's owner). `self` when that is the viewer, or for the
 * admin case when the viewer's role may control any Computer.
 *
 * A viewer who may not see a Computer's runtime accounts
 * (canSeeComputerRuntimeAccounts' rule: its controller, or `editMachines`)
 * gets TARGET_NEEDS_OWNER_ACTION in place of the sign-in reason, as the
 * start's preflight collapses it to `not_ready` for them.
 *
 * The sign-in reason comes from stored data only (storedRuntimeNotReady):
 * the picker never asks a Computer's live preflight, so it neither spends the
 * start's rate limit nor waits on Computers.
 */
export async function buildAgentMigrationTargets(input: {
  serverId: string;
  agentId: string;
  viewerUserId: string;
  orchestrator: AgentOrchestrator | undefined;
  now: Date;
  /** Tests replace the stored sign-in status read. */
  storedStatus?: MigrationPreflightDeps["storedStatus"];
}): Promise<{ failure: ComputerMigrationStartFailure } | { response: AgentMigrationTargetsResponse }> {
  const { serverId, viewerUserId, orchestrator, now } = input;
  const db = getDb();
  const loaded = await loadMigrationSubject(db, serverId, input.agentId);
  if ("failure" in loaded) return loaded;
  const { agent, sourceMachine } = loaded.subject;

  const role: ServerRole | null = await getActorServerRoleInServer(serverId, "user", viewerUserId);
  if (!actorRoleHasServerCapability(role, "viewMachines")) return { response: { targets: [] } };

  const [allMachines, attachers, controllers, owners, [serverOwner]] = await Promise.all([
    db.select().from(machines).where(eq(machines.serverId, serverId)).orderBy(asc(machines.createdAt)),
    getComputerLinkedMachineAttachers(serverId),
    getComputerLinkedMachineCreators(serverId),
    getComputerOwners(serverId),
    db.select({ id: users.id, name: users.name })
      .from(servers)
      .innerJoin(users, eq(users.id, servers.ownerId))
      .where(eq(servers.id, serverId))
      .limit(1),
  ]);
  const candidates = allMachines.filter((machine) => attachers.has(machine.id) && machine.id !== agent.machineId);

  const runtimeConfig = hydrateRuntimeConfig(openAgentRowSecrets(agent));
  const agentRuntime = agentRuntimeColumns(openAgentRowSecrets(agent));
  const viewerControlsAny = computerRoleAllows(role, "control");
  const ownerOf = (fixer: Fixer): AgentMigrationTargetReasonOwner => {
    if (fixer) return fixer.userId === viewerUserId ? { kind: "self" } : { kind: "machineOwner", ...fixer };
    if (!serverOwner || viewerControlsAny || serverOwner.id === viewerUserId) return { kind: "self" };
    return { kind: "admin", userId: serverOwner.id, name: serverOwner.name };
  };
  // Never asks the Computer: no live preflight, no rate limit spent.
  const storedOnly: MigrationPreflightDeps = {
    allow: async () => false,
    storedStatus: input.storedStatus ?? ((machineId) => runtimeAuthService.getStatus(machineId)),
  };

  const targets = await mapWithConcurrency(candidates, MIGRATION_TARGETS_CONCURRENCY, async (machine) => {
    const controller = controllers.get(machine.id);
    const controllerFixer: Fixer = controller ? { userId: controller.id, name: controller.name } : null;
    const owner = owners.get(machine.id);
    const machineFixer: Fixer = owner ? { userId: owner.id, name: owner.name } : controllerFixer;

    const { failures } = await evaluateAgentMigrationTarget({
      serverId,
      agent: { id: agent.id, runtime: agent.runtime, runtimeConfig },
      sourceMachine,
      targetMachine: machine,
      orchestrator,
      executor: db,
      now,
    }, "picker");
    const reasons = failures.map((failure) => blockingReason(failure, ownerOf(machineFixer)));

    // The Computer's cached usage report for the agent's runtime, read once:
    // the usage limit below and the target's `usage`.
    const provider = usageProviderOf(agent.runtime);
    const usageRead = provider ? await runtimeAccountUsageCacheService.read(machine.id, provider).catch(() => null) : null;
    const seesAccounts = computerActorAllowed({ userId: viewerUserId, role }, controllerUserIdFromAttachers(attachers, machine), "edit");
    const usage = seesAccounts ? targetUsage(usageRead, agentRuntime) : null;

    // The start asks the preflight only for a move with a source.
    const notReady = sourceMachine ? await storedRuntimeNotReady(agentRuntime, machine.id, storedOnly, usageRead) : null;
    if (notReady) {
      const loginOwner = ownerOf(controllerFixer);
      // Never blocking, whatever the detail: the start's "Move anyway"
      // (preflightOverride) skips every refusing preflight answer.
      reasons.push(seesAccounts
        ? { code: "TARGET_RUNTIME_NOT_READY", ...notReady, blocking: false, owner: loginOwner }
        : { code: "TARGET_NEEDS_OWNER_ACTION", blocking: false, owner: loginOwner });
    }
    return {
      machineId: machine.id,
      eligibility: { ok: reasons.every((reason) => !reason.blocking), reasons },
      ...(usage ? { usage } : {}),
    };
  });
  return { response: { targets } };
}
