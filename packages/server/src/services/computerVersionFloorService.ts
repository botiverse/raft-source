import {
  COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY,
  COMPUTER_VERSION_FLOOR,
  COMPUTER_VERSION_REFUSED_RECENTLY_MS,
  compareComputerVersions,
  evaluateComputerVersionGate,
  isComputerSemver,
  type ComputerVersionFloorPolicy,
  type ComputerVersionGate,
} from "@botiverse/raft-shared";
import { evaluateFeatureFlag } from "./featureFlagService";

/**
 * Minimum supported Computer version (shared `evaluateComputerVersionGate`).
 *
 * The built-in floor (BUILT_IN_COMPUTER_VERSION_FLOOR, shared
 * COMPUTER_VERSION_FLOOR) always applies: the server keeps no compatibility
 * code for older Computers, so one below it (or reporting no version) is
 * refused on its `ready` (refusesAtConnect) and its owner re-runs the install
 * command from the Computer page, whatever the env or the flag below say.
 *
 * A deployment can only raise it, per deploy:
 *   COMPUTER_MIN_SUPPORTED_VERSION   e.g. "1.0.60"; unset, not SemVer, or not
 *                                    above the built-in floor → no effect
 *   COMPUTER_MIN_VERSION_ENFORCE_AT  ISO time; unset → the raised floor is a
 *                                    hint only, never enforced
 * The `computer_version_enforcement` flag rolls a raised floor out past its
 * deadline: enforcement between the built-in floor and the raised one also
 * needs it on for the Computer's own server, so allow rules can roll it out
 * server by server and switching it off lifts those holds within a minute. It
 * is not an emergency stop: it never lifts the built-in floor. A missing flag
 * counts as off; the flag is server-scoped (evaluated without a server it is
 * always off).
 */
export const BUILT_IN_COMPUTER_VERSION_FLOOR = COMPUTER_VERSION_FLOOR.minVersion;

export function readComputerVersionFloorEnv(env: NodeJS.ProcessEnv = process.env): { minVersion: string; enforceAt: string | null } | null {
  const minVersion = env.COMPUTER_MIN_SUPPORTED_VERSION?.trim();
  if (!minVersion || !isComputerSemver(minVersion)) return null;
  const enforceAtMs = Date.parse(env.COMPUTER_MIN_VERSION_ENFORCE_AT?.trim() ?? "");
  return { minVersion, enforceAt: Number.isFinite(enforceAtMs) ? new Date(enforceAtMs).toISOString() : null };
}

/** Release part only, as evaluateComputerVersionGate compares (1.0.53-rc.1 is 1.0.53). */
function compareReleases(a: string, b: string): number {
  const release = (value: string) => value.split("+", 1)[0]!.split("-", 1)[0]!;
  return compareComputerVersions(release(a), release(b));
}

const ENFORCEMENT_FLAG_CACHE_MS = 60_000;

export class ComputerVersionFloor {
  private readonly flags = new Map<string, { enabled: boolean; readAtMs: number }>();

  constructor(
    private readonly readEnv: () => { minVersion: string; enforceAt: string | null } | null = () => readComputerVersionFloorEnv(),
    private readonly readEnforcementFlag: (serverId: string) => Promise<boolean> = async (serverId) =>
      (await evaluateFeatureFlag({ key: COMPUTER_VERSION_ENFORCEMENT_FEATURE_FLAG_KEY, serverId })).enabled,
  ) {}

  /**
   * The policy for Computers of one server now. Below the built-in floor a
   * Computer is always enforced; a higher env floor adds a hint, enforced
   * past its deadline while the flag is on (read only once the deadline has
   * passed).
   */
  async policy(nowMs: number, serverId: string): Promise<ComputerVersionFloorPolicy> {
    const builtIn = BUILT_IN_COMPUTER_VERSION_FLOOR;
    const env = this.readEnv();
    if (!env || compareReleases(env.minVersion, builtIn) <= 0) {
      return {
        minVersion: builtIn,
        // The deadline a deployment set for this same floor is kept for display.
        enforceAt: env && compareReleases(env.minVersion, builtIn) === 0 ? env.enforceAt : null,
        enforcementEnabled: false,
        alwaysEnforcedMinVersion: builtIn,
      };
    }
    const due = env.enforceAt !== null && nowMs >= Date.parse(env.enforceAt);
    return {
      ...env,
      enforcementEnabled: due ? await this.enforcementEnabled(nowMs, serverId) : false,
      alwaysEnforcedMinVersion: builtIn,
    };
  }

  /**
   * Whether a Computer reporting this version on `ready` is refused: no
   * (SemVer) version, or below the built-in floor (release part only, so
   * 1.0.53-rc.1 is accepted). A raised floor never refuses; it only holds.
   */
  refusesAtConnect(version: string | null | undefined): boolean {
    const trimmed = version?.trim();
    if (!trimmed || !isComputerSemver(trimmed)) return true;
    return compareReleases(trimmed, BUILT_IN_COMPUTER_VERSION_FLOOR) < 0;
  }

  async gate(version: string | null | undefined, nowMs: number, serverId: string): Promise<ComputerVersionGate | null> {
    return evaluateComputerVersionGate(version, await this.policy(nowMs, serverId), nowMs);
  }

  private async enforcementEnabled(nowMs: number, serverId: string): Promise<boolean> {
    const cached = this.flags.get(serverId);
    if (cached && nowMs - cached.readAtMs < ENFORCEMENT_FLAG_CACHE_MS) return cached.enabled;
    let enabled: boolean;
    try {
      enabled = await this.readEnforcementFlag(serverId);
    } catch {
      // Unreadable flag: keep the last answer, and never start enforcing a raised floor on a guess.
      enabled = cached?.enabled ?? false;
    }
    this.flags.set(serverId, { enabled, readAtMs: nowMs });
    return enabled;
  }
}

/** The process-wide floor: the orchestrator's gates and the list projections read the same flag cache. */
export const computerVersionFloor = new ComputerVersionFloor();

/**
 * The machine list's `refusedComputerVersion`: the version an OFFLINE machine
 * was refused with at `ready`, while that refusal is within
 * COMPUTER_VERSION_REFUSED_RECENTLY_MS; else null. For the web's reinstall
 * notice only ("v1.0.40 is too old"): `computerVersion` stays null for an
 * offline machine, since other readers take it as the running version.
 *
 * No column records the refused version: the refusal stores the reported
 * one on the row (refuseUnsupportedComputerAtReady), or clears it for a ready
 * with no version (recordMachineVersionRefused). It is sent only while it is
 * itself refused (refusesAtConnect, the rule the agent hold applies to the
 * same row), so a supported version from before is never named; otherwise
 * null, and the notice says the machine reports no version. A failed version
 * write can leave an earlier refused version (same action, re-run the
 * install command).
 */
export function refusedComputerVersionOf(
  status: "online" | "offline",
  row: { computerVersion?: string | null; versionRefusedAt?: Date | null },
  nowMs: number,
): string | null {
  if (status === "online") return null;
  const refusedAtMs = row.versionRefusedAt?.getTime() ?? NaN;
  if (!Number.isFinite(refusedAtMs) || nowMs - refusedAtMs > COMPUTER_VERSION_REFUSED_RECENTLY_MS) return null;
  const stored = row.computerVersion?.trim();
  return stored && computerVersionFloor.refusesAtConnect(stored) ? stored : null;
}

/**
 * The machine list's `versionGate`. The listed `computerVersion` is null for
 * an offline machine (machineReadModel), so a Computer refused at `ready` for
 * an old version would read `computer_version_unknown`; its refused version
 * (refusedComputerVersionOf) is the version it reported, so the gate says
 * `computer_version_unsupported` for it, as the refusal itself did.
 */
export function machineListVersionGate(
  machine: { computerVersion: string | null; refusedComputerVersion: string | null },
  policy: ComputerVersionFloorPolicy | null,
  nowMs: number,
): ComputerVersionGate | null {
  return evaluateComputerVersionGate(machine.computerVersion ?? machine.refusedComputerVersion, policy, nowMs);
}
