// #140: send `computer:upgrade:prefetch` to the Computers connected to this
// replica (packages/shared computerUpgradePrefetch.ts).
//
// One timer per connected Computer. It first fires at the Computer's own
// offset in the hour after its `ready` (0 to 60 min, by machine id), then
// every hour while the connection lasts; a new `ready` starts it over and a
// disconnect stops it. Each firing sends the frame only when all of these
// hold, read again every time:
//   - the connection that armed it is still the machine's connection and
//     advertises COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1;
//   - computer_upgrade_prefetch_v0 is on for the machine's server (an
//     evaluation failure reads as off) and privacy mode is off;
//   - the Computer's version can be upgraded from the web
//     (isRemoteUpgradeSupported), and the hourly cached Hands version says
//     it is behind (no Hands request per Computer when nothing is new);
//   - the broadcast policy, read the same way as for a web upgrade, says
//     `eligible` with a target: not Desktop-managed, platform not held,
//     service reachable, a matching Hands artifact.
// Then the policy's target is sent. Nothing is stored and nothing is retried
// here: the next firing is the retry. A skip is traced once per connection
// until its reason changes.

import {
  COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1,
  COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS,
  computerUpgradePrefetchOffsetMs,
  isComputerOutdated,
  isRemoteUpgradeSupported,
  type ComputerUpgradePrefetchMessage,
} from "@botiverse/raft-shared";
import type { ComputerBroadcastPolicyDecision, ComputerSourceFact } from "./computerBroadcastPolicyService";

/** Why a firing sent nothing (`server.computer.upgrade_prefetch` `outcome` skipped). */
export type ComputerUpgradePrefetchSkipReason =
  | "connection_gone"
  | "unsupported"
  | "flag_off"
  | "privacy_mode"
  | "version_unknown"
  | "remote_upgrade_unsupported"
  | "already_current"
  | "not_eligible"
  | "failed_internal";

export interface ComputerUpgradePrefetchSchedulerDeps {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  /** The armed connection is still this machine's, and it advertises `capability`. */
  connectionHas(machineId: string, connectionEpochId: string, capability: string): boolean;
  isFlagOn(serverId: string): Promise<boolean>;
  isPrivacyModeOn(): boolean;
  /** Hands' latest Computer version as cached by the hourly check (computerVersionService); null when unknown. */
  cachedLatestVersion(): Promise<string | null>;
  sourceFact(machineId: string): Promise<ComputerSourceFact | null>;
  /** The broadcast policy for this machine, as for a web upgrade with no requested target. */
  evaluatePolicy(machineId: string, serverId: string, source: ComputerSourceFact): Promise<ComputerBroadcastPolicyDecision>;
  send(machineId: string, message: ComputerUpgradePrefetchMessage): Promise<boolean>;
  record(event: string, attrs: Record<string, string | number | boolean>): void;
}

interface Armed {
  connectionEpochId: string;
  serverId: string;
  timer: unknown;
  /** The last skip traced for this connection: the same skip hour after hour is traced once. */
  lastSkip?: string;
}

export class ComputerUpgradePrefetchScheduler {
  private readonly armed = new Map<string, Armed>();

  constructor(private readonly deps: ComputerUpgradePrefetchSchedulerDeps) {}

  /** On `ready`: (re)arm this machine's pushes for this connection, if it can take them. */
  arm(machineId: string, serverId: string, connectionEpochId: string): void {
    this.disarm(machineId);
    if (!this.deps.connectionHas(machineId, connectionEpochId, COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1)) return;
    const entry: Armed = { connectionEpochId, serverId, timer: null };
    this.armed.set(machineId, entry);
    this.schedule(machineId, entry, computerUpgradePrefetchOffsetMs(machineId));
  }

  /** On disconnect, or a connection that is not this one any more. */
  disarm(machineId: string, connectionEpochId?: string): void {
    const entry = this.armed.get(machineId);
    if (!entry || (connectionEpochId !== undefined && entry.connectionEpochId !== connectionEpochId)) return;
    if (entry.timer) this.deps.clearTimeout(entry.timer);
    this.armed.delete(machineId);
  }

  /** Machines with a push armed (tests, diagnostics). */
  armedMachineIds(): string[] {
    return [...this.armed.keys()];
  }

  private schedule(machineId: string, entry: Armed, delayMs: number): void {
    entry.timer = this.deps.setTimeout(() => {
      if (this.armed.get(machineId) !== entry) return;
      void this.fire(machineId, entry).finally(() => {
        if (this.armed.get(machineId) === entry) this.schedule(machineId, entry, COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS);
      });
    }, delayMs);
    (entry.timer as { unref?: () => void } | null)?.unref?.();
  }

  /** One firing: send the frame or say why not. Exposed for tests. */
  async fire(machineId: string, entry: Pick<Armed, "connectionEpochId" | "serverId" | "lastSkip">): Promise<"sent" | ComputerUpgradePrefetchSkipReason | "not_sent"> {
    type Decision = Awaited<ReturnType<ComputerUpgradePrefetchScheduler["decide"]>>;
    const outcome: Decision = await this.decide(machineId, entry).catch((): Decision => ({ skip: "failed_internal" }));
    if ("skip" in outcome) {
      // A Computer that is current is the common case every hour: not traced.
      // Any other skip is traced when it changes (a Desktop-managed or held
      // machine stays not eligible for as long as a newer version exists).
      const key = `${outcome.skip}:${outcome.policyReason ?? ""}`;
      const changed = entry.lastSkip !== key;
      entry.lastSkip = key;
      if (changed && outcome.skip !== "already_current" && outcome.skip !== "flag_off") {
        this.deps.record("server.computer.upgrade_prefetch", {
          machine_id: machineId,
          outcome: "skipped",
          reason: outcome.skip,
          ...(outcome.policyReason ? { policy_reason_code: outcome.policyReason } : {}),
        });
      }
      return outcome.skip;
    }
    entry.lastSkip = undefined;
    const sent = await this.deps.send(machineId, { type: "computer:upgrade:prefetch", targetVersion: outcome.targetVersion })
      .catch(() => false);
    this.deps.record("server.computer.upgrade_prefetch", {
      machine_id: machineId,
      outcome: sent ? "sent" : "not_sent",
      target_version: outcome.targetVersion,
      source_version: outcome.sourceVersion,
    });
    return sent ? "sent" : "not_sent";
  }

  private async decide(
    machineId: string,
    entry: Pick<Armed, "connectionEpochId" | "serverId">,
  ): Promise<{ skip: ComputerUpgradePrefetchSkipReason; policyReason?: string } | { targetVersion: string; sourceVersion: string }> {
    const stillHere = () => this.deps.connectionHas(machineId, entry.connectionEpochId, COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1);
    if (!stillHere()) return { skip: "connection_gone" };
    if (this.deps.isPrivacyModeOn()) return { skip: "privacy_mode" };
    if (!await this.deps.isFlagOn(entry.serverId).catch(() => false)) return { skip: "flag_off" };
    const source = await this.deps.sourceFact(machineId);
    if (!source?.version) return { skip: "version_unknown" };
    if (isRemoteUpgradeSupported(source.version) !== true) return { skip: "remote_upgrade_unsupported" };
    const latest = await this.deps.cachedLatestVersion();
    if (!latest) return { skip: "version_unknown" };
    if (!isComputerOutdated(source.version, latest)) return { skip: "already_current" };
    const decision = await this.deps.evaluatePolicy(machineId, entry.serverId, source);
    if (decision.eligibility !== "eligible" || !decision.targetVersion) {
      return decision.reasonCode === "already_current"
        ? { skip: "already_current" }
        : { skip: "not_eligible", policyReason: decision.reasonCode };
    }
    // The policy read can take seconds; the Computer may have gone meanwhile.
    if (!stillHere()) return { skip: "connection_gone" };
    return { targetVersion: decision.targetVersion, sourceVersion: source.version };
  }
}
