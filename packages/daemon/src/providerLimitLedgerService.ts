import type { RuntimeAuthRuntime } from "@botiverse/raft-shared";
import {
  ProviderLimitLedger,
  sharedProviderLimitCredentialKey,
  type ProviderLimitBackoffRecord,
  type ProviderLimitChangeSource,
  type ProviderLimitCredentialKey,
  type ProviderLimitReleaseCause,
} from "./providerLimitLedger";
import { ProviderQuotaState, type ProviderQuotaLevel } from "./providerQuotaState";
import type { RuntimeAuthCredentialsChange } from "./runtimeAuth/runtimeAuthHost";
import type { StickyFailureRecords } from "./stickyFailureRecords";

/** What a credentials change needs from the legacy host (`bindHost`). */
export interface ProviderLimitLedgerHost {
  /**
   * The host a credentials change releases as. Its own waits are ended here
   * (`endWaits`); every other subscriber of the ledger ends its own on the
   * change, and the legacy host skips limit changes of its own.
   */
  source: ProviderLimitChangeSource;
  /** The clock the release prunes expired records by, and quota readings are stamped with (the legacy host's, which tests fake). */
  now: () => number;
  /** Ends the live backoffs and closed agents' cooldowns a released limit armed on the host. */
  endWaits: (
    key: ProviderLimitCredentialKey,
    record: ProviderLimitBackoffRecord,
    cause: ProviderLimitReleaseCause,
  ) => { liveBackoffsEnded: number; cooldownsEnded: number };
  recordEvent: (name: string, attrs: Record<string, unknown>) => void;
}

/**
 * #proj-raft-computer:#46: the provider limits and invalid sign-ins per
 * credential (`ProviderLimitLedger`), shared by every agent host (the legacy
 * `AgentProcessManager`, the OAR host) and the daemon's credential checks
 * (disk watch, trials, preflight, runtime readiness, account-usage reads): a
 * limit either host's agent hits on a shared sign-in holds the agents of
 * both. core.ts creates one; a legacy host constructed on its own (tests)
 * makes its own.
 *
 * A web login or provider connect (`noteRuntimeCredentialsChanged`) releases
 * the machine-shared sign-in here. The legacy host binds its clock, the end
 * of its own waits and its trace (`bindHost`), so the release ends and
 * reports as it did when it lived there.
 *
 * It also keeps each agent's latest provider quota reading
 * (`providerQuota`; Claude's `rate_limit_event`), which the stale-agent
 * cleaner reads in core (`quotaFor`). Only the legacy host observes one today;
 * the readings are stamped on its clock and traced on its trace (`bindHost`).
 */
export class ProviderLimitLedgerService {
  readonly ledger = new ProviderLimitLedger();
  /**
   * Each agent's latest provider quota reading (Claude `rate_limit_event`).
   * Quota is account state, so it outlives a process and is kept across
   * launches; it is dropped with the agent's workspace.
   */
  readonly providerQuota = new ProviderQuotaState({
    now: () => this.host.now(),
    recordEvent: (name, attrs) => this.host.recordEvent(name, attrs),
  });
  /** Reconciler step 12: the unusable-model records both hosts share (`ExitStreaks.sticky`). */
  private readonly sticky: StickyFailureRecords;
  private host: ProviderLimitLedgerHost = {
    source: { host: "legacy" },
    now: Date.now,
    endWaits: () => ({ liveBackoffsEnded: 0, cooldownsEnded: 0 }),
    recordEvent: () => {},
  };

  constructor(options: { sticky: StickyFailureRecords }) {
    this.sticky = options.sticky;
  }

  /** The legacy host's release source, clock, waits and trace, read at each credentials change and quota reading. */
  bindHost(host: ProviderLimitLedgerHost): void {
    this.host = host;
  }

  /**
   * #proj-raft-computer:#46: a web login or provider connect for `authRuntime`
   * succeeded on this Computer (RuntimeAuthHost `onCredentialsChanged`): the
   * runtime's machine-shared credential (`shared:<runtime>`;
   * `sharedCredentialsAuthRuntime`) has a new version. What its old version
   * left ends, for every agent on it on both hosts:
   * - it is no longer invalid (reconciler step 4a): the agents it held get
   *   their held deliveries in the same process, with no human message
   *   (`applyCredentialInvalidChange`);
   * - its provider limit (the new account may have quota), and the live
   *   backoffs or closed agents' cooldowns it armed. Those end as if their
   *   wait had run out, through the same handlers their timers call: held
   *   deliveries go to the process, or the agent starts from its pending
   *   inbox (`releaseProviderLimit`).
   * Own credentials (`agent:<id>`: own credential home or key) stay. Live
   * sessions on the shared credential whose account changed (or Antigravity
   * sessions whose account cannot be verified as unchanged) restart once idle
   * on their existing session id; same-account re-logins stay release-only. A
   * logout clears nothing.
   */
  noteRuntimeCredentialsChanged(authRuntime: RuntimeAuthRuntime, reason: RuntimeAuthCredentialsChange): void {
    if (reason === "logout") return;
    const host = this.host;
    // Reconciler step 12: a new sign-in or plan may have the model (both hosts' records).
    for (const [agentId, unusable] of this.sticky.unusableModelAgents()) {
      if (unusable.runtime === authRuntime) this.sticky.forgetUnusableModel(agentId);
    }
    const key = sharedProviderLimitCredentialKey(authRuntime);
    const invalidReleased = this.ledger.releaseInvalid(key, "credentials_changed", host.source);
    // Prune expired records first, then release every pool on this shared credential.
    const releasedRecords = this.ledger.releaseMatching(key, "credentials_changed", host.source, () => true, host.now());
    let liveBackoffsEnded = 0;
    let cooldownsEnded = 0;
    for (const releasedRecord of releasedRecords) {
      const ended = host.endWaits(key, releasedRecord, "credentials_changed");
      liveBackoffsEnded += ended.liveBackoffsEnded;
      cooldownsEnded += ended.cooldownsEnded;
    }
    this.ledger.notifyCredentialsChanged({ key, runtime: authRuntime, reason });
    host.recordEvent("daemon.agent.runtime_credentials_changed.cleared", {
      runtime: authRuntime,
      reason,
      ...(releasedRecords.length > 0 || invalidReleased.length > 0 ? { release_cause: "credentials_changed" } : {}),
      credential_invalid_released: invalidReleased.length,
      ...(invalidReleased.length > 0 ? { credential_invalid_reason: invalidReleased.map((each) => each.invalidReason).join(",") } : {}),
      provider_limit_backoffs_cleared: releasedRecords.length,
      live_backoffs_ended: liveBackoffsEnded,
      cooldowns_ended: cooldownsEnded,
    });
  }

  /** The stale-agent cleaner's read of an agent's quota (`ProviderQuotaState.quotaFor`); undefined without a reading. */
  quotaFor(agentId: string): { state: ProviderQuotaLevel; utilization?: number } | undefined {
    return this.providerQuota.quotaFor(agentId);
  }
}
