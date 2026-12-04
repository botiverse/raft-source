// #154: a `raft proc` job calls `raft` through its agent's stable entry,
// which carries the token of the launch that last wrote it. When that
// session ends idle while the agent has a running job, the launch's runner
// credential and its proxy registration are kept as the agent's DORMANT
// launch instead of being revoked, so the job can still send, reply in
// tasks, react, upload and list, read the logs of or stop jobs (agentProxyLaunchLifecycle.ts
// noSessionRoute) until one of the ends below. Same credential, same scopes,
// same expiry and renewal; nothing more.
//
// Never a live launch: the dormant state lives here and in the credential
// proxy's own map (agentCredentialProxy.ts dormantRegistrations), never in a
// host's agents, its running ids, `ready.runningAgents`, presence, wake or
// guard decisions, launch limits or load metrics. It only adds its credential
// ids to what the renewer and `ready` count as held.
//
// Module state, like the proxy's registrations: one daemon core per process
// installs it (installDormantLaunches).

import {
  hasDormantAgentCredentialProxy,
  holdAgentCredentialProxyDormant,
  retireDormantAgentCredentialProxy,
  setAgentProxyDormantCredentialRefusedHandler,
} from "./agentCredentialProxy";
import { logger } from "./logger";

/** Why a dormancy ended (the `cause` of `daemon.agent.dormant.ended`). */
export type DormancyEndCause =
  /** A new launch of the agent wrote the stable entry (its credential takes over). */
  | "next_launch"
  /** The agent's last running job exited. */
  | "last_job"
  /** A stop of the agent: a person's, a delete, a move off this Computer, a lifecycle stop. */
  | "stop"
  /** The Server refused to renew the dormant credential for good. */
  | "refused_renewal"
  /** A proxied call found the dormant credential revoked (a person's reset, at the new key's first use) or unknown. */
  | "reset"
  /** The daemon is shutting down. */
  | "shutdown"
  /** A newer dormancy of the agent took its place (a later session ended idle with no launch taking over in between). */
  | "replaced";

type DormantLaunch = {
  agentId: string;
  launchId: string | null;
  /** The launch's runner credential ids (their first ids, as the hosts hold them). */
  credentialIds: readonly string[];
  /** Revokes the launch's runner credential(s), as its release would have. */
  revoke: () => void;
  host: string;
  sinceMs: number;
};

export type DormantLaunchDeps = {
  /** Whether `agentId` has a `raft proc` job in state "running" (procJobs.ts). */
  hasRunningJob: (agentId: string) => boolean;
  recordEvent: (name: string, attrs: Record<string, unknown>, status?: "ok" | "error") => void;
  now?: () => number;
};

const dormant = new Map<string, DormantLaunch>();
/**
 * Revokes of handed-over dormancies (next_launch) waiting for the no-session
 * requests in flight: run at once at shutdown, so a key never outlives the
 * daemon that could revoke it.
 */
const pendingRevokes = new Set<() => void>();
let deps: DormantLaunchDeps | null = null;

/** Installs the daemon's dormancy rules; returns its uninstall (ends nothing: shutdown ends them first). */
export function installDormantLaunches(next: DormantLaunchDeps): () => void {
  deps = next;
  setAgentProxyDormantCredentialRefusedHandler((owner) => endAgentDormancy(owner, "reset"));
  return () => {
    if (deps !== next) return;
    deps = null;
    setAgentProxyDormantCredentialRefusedHandler(null);
  };
}

export function __resetDormantLaunchesForTest(): void {
  dormant.clear();
  pendingRevokes.clear();
  deps = null;
  setAgentProxyDormantCredentialRefusedHandler(null);
}

/**
 * At an idle end of `agentId`'s session (the caller decides which ends are
 * idle): when the agent has a running `raft proc` job, keep the launch's
 * credential and proxy registration as its dormant launch. True: the launch
 * is dormant, and the caller must NOT revoke its credential (`revoke` does,
 * at the dormancy's end). False: nothing kept; the caller revokes as before.
 * A dormancy the agent already had ends first (one per agent).
 */
export function keepLaunchDormantForJobs(input: {
  agentId: string;
  launchId: string | null;
  credentialIds: readonly string[];
  revoke: () => void;
  host: string;
  reason: string;
}): boolean {
  if (!deps || input.credentialIds.length === 0 || !deps.hasRunningJob(input.agentId)) return false;
  // One per agent: an older one (a launch that never wrote the stable entry
  // came in between) is retired and revoked before this one takes its place.
  endAgentDormancy(input.agentId, "replaced");
  if (!holdAgentCredentialProxyDormant({ agentId: input.agentId, launchId: input.launchId })) return false;
  dormant.set(input.agentId, {
    agentId: input.agentId,
    launchId: input.launchId,
    credentialIds: [...input.credentialIds],
    revoke: input.revoke,
    host: input.host,
    sinceMs: now(),
  });
  deps.recordEvent("daemon.agent.dormant.started", {
    agentId: input.agentId,
    launchId: input.launchId ?? undefined,
    host: input.host,
    reason: input.reason,
  });
  logger.info(`[Agent ${input.agentId}] Session ended (${input.reason}) with raft proc jobs running: its credential stays for them (no session)`);
  return true;
}

/**
 * End `agentId`'s dormancy, if any: its proxy registration is retired (its
 * token refused as an ended launch's) and its credential revoked. At
 * `next_launch` the new launch already wrote the stable entry: the old local
 * proxy token is routed to that launch (its credential) for as long as its
 * registration lives, and the old credential is revoked on the Server once
 * the no-session requests in flight have finished. True when there was one.
 */
export function endAgentDormancy(agentId: string, cause: DormancyEndCause): boolean {
  const entry = dormant.get(agentId);
  if (!entry) return false;
  dormant.delete(agentId);
  const drained = retireDormantAgentCredentialProxy(agentId, { handover: cause === "next_launch" });
  // Only a next launch lets requests in flight finish: every other end takes
  // the access away now (a stop, the daemon going away), or the key is dead.
  if (cause === "next_launch") {
    const revoke = () => {
      if (pendingRevokes.delete(revoke)) entry.revoke();
    };
    pendingRevokes.add(revoke);
    void drained.then(revoke);
  } else {
    entry.revoke();
  }
  deps?.recordEvent("daemon.agent.dormant.ended", {
    agentId,
    launchId: entry.launchId ?? undefined,
    host: entry.host,
    cause,
    dormant_ms: Math.max(0, now() - entry.sinceMs),
  }, cause === "refused_renewal" || cause === "reset" ? "error" : "ok");
  logger.info(`[Agent ${agentId}] No-session credential for its raft proc jobs ended (${cause})`);
  return true;
}

/**
 * Every dormancy ends (`shutdown`): the daemon going away leaves no key
 * behind it can revoke, a handed-over one still waiting for its requests in
 * flight included.
 */
export function endAllDormancy(cause: DormancyEndCause): void {
  for (const agentId of [...dormant.keys()]) endAgentDormancy(agentId, cause);
  for (const revoke of pendingRevokes) revoke();
}

/** The agent's last running job exited: its dormancy ends. */
export function noteProcJobExited(agentId: string): void {
  if (!dormant.has(agentId) || deps?.hasRunningJob(agentId)) return;
  endAgentDormancy(agentId, "last_job");
}

/** The runner credential `rootId` is a dormant launch's (renewed while held; never re-minted). */
export function isDormantRunnerCredential(rootId: string): boolean {
  for (const entry of dormant.values()) if (entry.credentialIds.includes(rootId)) return true;
  return false;
}

/** The dormant launches' credential ids: held by this daemon (renewal, `ready`). */
export function dormantRunnerCredentialIds(): string[] {
  return [...dormant.values()].flatMap((entry) => entry.credentialIds);
}

/** The Server refused to renew the dormant credential `rootId` for good: retired, never replaced. */
export function endDormancyForRefusedCredential(rootId: string, cause: Extract<DormancyEndCause, "refused_renewal" | "reset">): void {
  for (const entry of [...dormant.values()]) {
    if (entry.credentialIds.includes(rootId)) endAgentDormancy(entry.agentId, cause);
  }
}

/** Whether `agentId` is dormant here (tests and telemetry; never a liveness signal). */
export function isAgentDormant(agentId: string): boolean {
  return dormant.has(agentId) && hasDormantAgentCredentialProxy(agentId);
}

function now(): number {
  return deps?.now?.() ?? Date.now();
}
