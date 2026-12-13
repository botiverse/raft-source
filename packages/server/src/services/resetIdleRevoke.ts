// #wg-rbac:#79 step 3: the hourly sweep that completes a person's reset whose
// new launch's key was never used (revokeIdleResetRunnerCredentials, which
// says what it revokes and what it spares). Each replica tries it once a
// minute after start and then hourly while the primary is available; a
// transaction advisory lock lets one replica run at a time, the others skip.
// Every run passes the person resets of the last RESET_IDLE_WINDOW (14 days:
// covers the oldest live case, 11-28, on the day this shipped).

import { primaryJobReady } from "../db/primaryAvailability";
import { broadcastAgentCredentialRevocation } from "../replicaRouter";
import { errorClassOf, recordTraceEvent } from "../tracing/semanticTrace";
import { revokeIdleResetRunnerCredentials } from "./agentCredentialService";
import { RESET_RUNNER_CREDENTIALS_REVOKED_EVENT } from "./resetFirstUseRevoke";

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** The resets a run passes: those that occurred in this window (and more than 24 h ago). */
const RESET_IDLE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** One sweep: revoke, record one event per candidate, broadcast after commit. Never throws. */
export async function sweepIdleResetRunnerCredentials(deps: {
  revoke?: typeof revokeIdleResetRunnerCredentials;
  broadcast?: (agentId: string) => Promise<unknown>;
  /** Only resets that occurred at or after this; null, every reset. */
  resetsSince?: Date | null;
} = {}): Promise<void> {
  const revoke = deps.revoke ?? revokeIdleResetRunnerCredentials;
  const broadcast = deps.broadcast ?? broadcastAgentCredentialRevocation;
  let results: Awaited<ReturnType<typeof revokeIdleResetRunnerCredentials>>;
  try {
    results = await revoke({ resetsSince: deps.resetsSince ?? null });
  } catch (error) {
    console.error("[AgentCredential] the idle reset revoke sweep failed:", error);
    recordTraceEvent(RESET_RUNNER_CREDENTIALS_REVOKED_EVENT, { trigger: "idle", outcome: "error", error_class: errorClassOf(error) });
    return;
  }
  for (const result of results) {
    recordTraceEvent(RESET_RUNNER_CREDENTIALS_REVOKED_EVENT, {
      agent_id: result.agentId,
      trigger: "idle",
      reset_id: result.resetId,
      outcome: result.revoked.length > 0 ? "ok" : "noop",
      revoked_count: result.revoked.length,
    });
    if (result.revoked.length > 0) {
      await broadcast(result.agentId).catch((error: unknown) => {
        console.error(`[AgentCredential] broadcasting the idle reset revoke of agent ${result.agentId} failed:`, error);
      });
    }
  }
}

export function startResetIdleRevokeWorker(): { stop(): void } {
  const ready = primaryJobReady();
  const sweep = () => {
    if (!ready()) return;
    void sweepIdleResetRunnerCredentials({ resetsSince: new Date(Date.now() - RESET_IDLE_WINDOW_MS) });
  };
  const first = setTimeout(sweep, 60_000);
  first.unref?.();
  const interval = setInterval(sweep, SWEEP_INTERVAL_MS);
  interval.unref?.();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(interval);
    },
  };
}
