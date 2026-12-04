import {
  runtimeAuthRuntimeFor,
  runtimePreflightResultSchema,
  sharedCredentialsAuthRuntime,
  type RuntimeConfigHydrationInput,
  type RuntimePreflightResult,
} from "@botiverse/raft-shared";
import { runtimeAuthService } from "./runtimeAuthService";
import { canSeeComputerRuntimeAccounts } from "./computerControlAuthorization";
import { serializeErrorForLog } from "../tracing/safeErrorLog";

/**
 * #proj-raft-computer:#135 item 4: before a person moves an agent to another
 * Computer, whether the agent's runtime could answer there
 * (docs/contracts/runtime-auth.md §6f, docs/contracts/agent-migration-preflight.md).
 *
 * - Only for an agent on the target's own login for its runtime
 *   (`sharedCredentialsAuthRuntime`): an agent on its own credentials or
 *   provider is not asked about (`unverified`, `source: "not_asked"`).
 * - The target answers (`machine:runtime:preflight`) when its daemon
 *   advertises DAEMON_CAPABILITY_RUNTIME_PREFLIGHT, within
 *   RUNTIME_PREFLIGHT_RELAY_BUDGET_MS. An old daemon, no answer, an answer the
 *   server cannot read, or a person over the rate limit falls back to the
 *   sign-in status the target last reported (`source: "stored_status"`): that
 *   record reading signed out is `needs_login`, anything else `unverified`.
 * - Who may ask is whoever may start this migration (the caller has already
 *   checked); asking is bounded per person and target Computer
 *   (`allowProviderRequest("migration_preflight")`, the provider-list limit).
 *   Over the limit, nothing is sent to the Computer.
 */
export type MigrationPreflightSource = "computer" | "stored_status" | "not_asked";

export interface MigrationPreflight {
  result: RuntimePreflightResult;
  source: MigrationPreflightSource;
  /**
   * True on a `stored_status` fallback when the target's last reported status
   * for the runtime was `logged_in`. The preflight result stays `unverified`
   * (the stored report may be stale, never upgraded to live `usable`), while
   * the start response omits `preflight` so the dialog does not pop a noisy
   * "couldn't verify" toast on every move to an older Computer (#triage:04f1713b).
   */
  storedSignedIn?: boolean;
}

export interface MigrationPreflightOrchestrator {
  runtimePreflight(machineId: string, runtime: string, model: string | null): Promise<unknown>;
}

export interface MigrationPreflightDeps {
  allow(userId: string, machineId: string): Promise<boolean>;
  storedStatus(machineId: string): ReturnType<typeof runtimeAuthService.getStatus>;
}

const defaultDeps: MigrationPreflightDeps = {
  allow: (userId, machineId) => runtimeAuthService.allowProviderRequest("migration_preflight", userId, machineId),
  storedStatus: (machineId) => runtimeAuthService.getStatus(machineId),
};

export async function runMigrationTargetPreflight(input: {
  orchestrator: MigrationPreflightOrchestrator | undefined;
  userId: string;
  targetMachineId: string;
  /** The agent's runtime columns (runtime, model, runtimeConfig, envVars), opened. */
  agent: RuntimeConfigHydrationInput & { runtime: string; model: string | null };
  deps?: MigrationPreflightDeps;
}): Promise<MigrationPreflight> {
  const deps = input.deps ?? defaultDeps;
  const authRuntime = sharedCredentialsAuthRuntime(input.agent);
  if (!authRuntime) return { result: { kind: "unverified" }, source: "not_asked" };
  // A failing rate-limit store counts as over the limit: nothing is sent, and the start never fails for it.
  try {
    if (input.orchestrator && await deps.allow(input.userId, input.targetMachineId)) {
      const raw = await input.orchestrator.runtimePreflight(input.targetMachineId, input.agent.runtime, input.agent.model);
      if (raw !== null) {
        const parsed = runtimePreflightResultSchema.safeParse(raw);
        if (parsed.success) return { result: parsed.data, source: "computer" };
      }
    }
  } catch (err) {
    console.warn("[agentMigrationPreflight] target preflight failed:", serializeErrorForLog(err));
  }
  const stored = await deps.storedStatus(input.targetMachineId).catch(() => null);
  const status = stored?.runtimes[runtimeAuthRuntimeFor(input.agent.runtime) ?? authRuntime];
  if (status?.kind === "logged_out") return { result: { kind: "needs_login" }, source: "stored_status" };
  return {
    result: { kind: "unverified" },
    source: "stored_status",
    ...(status?.kind === "logged_in" ? { storedSignedIn: true } : {}),
  };
}

/**
 * Whether `userId` may see the runtime accounts (sign-in state, usage) of the
 * Computer `machineId`: docs/contracts/runtime-auth.md §3,
 * `canSeeComputerRuntimeAccounts` (its live attacher, or a role with
 * `editMachines`). Anyone else who may move an agent there is told a
 * collapsed `not_ready` (agentMigrationPreflightShown). False on any lookup
 * error: the collapsed answer is the safe one.
 */
export async function seesComputerRuntimeAccounts(serverId: string, machineId: string, userId: string): Promise<boolean> {
  try {
    return await canSeeComputerRuntimeAccounts(serverId, machineId, userId);
  } catch (err) {
    console.warn("[agentMigrationPreflight] runtime account sight lookup failed:", serializeErrorForLog(err));
    return false;
  }
}
