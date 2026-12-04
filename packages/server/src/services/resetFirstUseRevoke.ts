// #wg-rbac:#79 step 2: a person's reset whose stopped launch's exit the
// server did not see revokes the agent's old runner keys at the first use of
// a newer one (revokeAgentRunnerCredentialsOnFirstUse, which also names the
// re-mint caveat). The replica that claims the key's first use runs it, in
// the claim's transaction (claimAgentCredentialFirstUse), off the request
// path: a replica that dies first leaves the key unclaimed for the next request.
//
// Event `server.agent.reset.runner_credentials_revoked`, `trigger:
// "first_use"`, with the reset's id (its agent_operator_events row), as the
// exit path's events carry it: `ok` (keys revoked), `noop` (none were left:
// the exit path revoked them, or an earlier first use did), `error`. A first
// use with no reset to complete records nothing. It runs on the first use of
// any newer key, whatever the exit path did, and may come before that
// path's skip (the skip waits for the exit timeout): join on `reset_id`.

import { errorClassOf, recordTraceEvent } from "../tracing/semanticTrace";
import { broadcastAgentCredentialRevocation } from "../replicaRouter";
import { claimAgentCredentialFirstUse } from "./agentCredentialService";

export const RESET_RUNNER_CREDENTIALS_REVOKED_EVENT = "server.agent.reset.runner_credentials_revoked";

const inFlight = new Set<Promise<unknown>>();

/**
 * Claim this key's first use and complete the reset revoke it may finish.
 * Resolves the `last_used_at` written (null when this call wrote none), and
 * `settled`: whether the key's first use is decided (won here or by another
 * replica); otherwise its next use claims again. Never throws. Tracked, so
 * shutdown waits for it.
 */
export function claimFirstUseAndRevoke(input: { credentialId: string; ip: string | null; userAgent: string | null }): Promise<{ usedAt: Date | null; settled: boolean }> {
  const work = runFirstUse(input).catch((error: unknown) => {
    console.error(`[AgentCredential] the first use of ${input.credentialId} failed:`, error);
    return { usedAt: null, settled: true };
  });
  const tracked = work.finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
  return work;
}

/** The first-use claims started so far, settled (shutdown, tests). */
export async function firstUseResetRevokesSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

async function runFirstUse(input: { credentialId: string; ip: string | null; userAgent: string | null }): Promise<{ usedAt: Date | null; settled: boolean }> {
  let claim: Awaited<ReturnType<typeof claimAgentCredentialFirstUse>>;
  try {
    claim = await claimAgentCredentialFirstUse(input);
  } catch (error) {
    recordTraceEvent(RESET_RUNNER_CREDENTIALS_REVOKED_EVENT, {
      trigger: "first_use", credential_id: input.credentialId, outcome: "error", error_class: errorClassOf(error),
    });
    return { usedAt: null, settled: false };
  }
  if (claim.result === "lost") return { usedAt: null, settled: true };
  if (claim.result !== "won") return { usedAt: null, settled: false };
  if (claim.revokeErrorClass) {
    recordTraceEvent(RESET_RUNNER_CREDENTIALS_REVOKED_EVENT, {
      trigger: "first_use", credential_id: input.credentialId, outcome: "error", error_class: claim.revokeErrorClass,
    });
    return { usedAt: claim.usedAt, settled: true };
  }
  const result = claim.resetRevoke;
  if (!result) return { usedAt: claim.usedAt, settled: true };
  recordTraceEvent(RESET_RUNNER_CREDENTIALS_REVOKED_EVENT, {
    agent_id: result.agentId,
    trigger: "first_use",
    reset_id: result.resetId,
    credential_id: input.credentialId,
    outcome: result.revoked.length > 0 ? "ok" : "noop",
    revoked_count: result.revoked.length,
    bound_age_ms: result.boundAgeMs,
  });
  // After commit: close the revoked keys' open streams on every replica.
  if (result.revoked.length > 0) {
    await broadcastAgentCredentialRevocation(result.agentId).catch((error: unknown) => {
      console.error(`[AgentCredential] broadcasting the reset revoke of agent ${result.agentId} failed:`, error);
    });
  }
  return { usedAt: claim.usedAt, settled: true };
}
