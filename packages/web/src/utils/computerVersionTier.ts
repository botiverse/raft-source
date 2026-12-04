import {
  COMPUTER_VERSION_FLOOR,
  COMPUTER_VERSION_REFUSED_RECENTLY_MS,
  currentTimeMs,
  getComputerVersionFloorStanding,
  isRemoteUpgradeSupported,
} from "@botiverse/raft-shared";
import type { ComputerVersionGate, ComputerVersionGateReason } from "@botiverse/raft-shared";
import type { Machine } from "../store/machineStore";

/**
 * What a Computer card says about the Computer's version against the version
 * floor, on every surface (detail page, sidebar row, phone list), so they
 * cannot disagree.
 *
 * Source: the server's per-machine `versionGate` (#10343) when the server sends
 * the field (null = not gated: no notice). Older servers that do not send it:
 * the same judgement on the client against COMPUTER_VERSION_FLOOR (never
 * enforced, since only the server holds agents).
 *
 * - `none`: no gate, not a managed Computer, or no verdict (offline with no
 *   version and no recent refusal: the server sends no version for an offline
 *   Computer, so its gate says "unknown" for every offline row).
 * - `upgrade`: below a deployment's raised floor but at or above the built-in
 *   one (COMPUTER_VERSION_FLOOR), so the web's one-click upgrade works.
 * - `reinstall`: below the built-in floor (computer_version_unsupported), or a
 *   version that is not SemVer (computer_version_unknown). The server refuses
 *   such a Computer at connect, so it is usually offline, and the machine
 *   list sends no `computerVersion` for an offline machine. Offline with a
 *   version (the store kept it from when it was online): the tier is read
 *   from it. Offline without one: a refusal at `ready` within
 *   COMPUTER_VERSION_REFUSED_RECENTLY_MS (`versionRefusedAt`: its owner still
 *   runs it, refused every minute) is the signal, with the reason read from
 *   `refusedComputerVersion` (the version it was refused with: too old,
 *   computer_version_unsupported) or, without one,
 *   computer_version_unknown (reports no version). The notice gives the
 *   install command to re-run. A supported ready clears `versionRefusedAt` on
 *   the server and records the version, so the notice ends with the
 *   reinstall.
 * - `unreported`: online with no version yet (computer_version_unknown).
 *   Usually it is a moment away (the online event lands before the Computer's
 *   `ready`), so cards wait UNREPORTED_VERSION_GRACE_MS before treating it as
 *   `reinstall` (useComputerVersionTier).
 */
export type ComputerVersionTier =
  | { kind: "none" }
  | {
    kind: "upgrade" | "reinstall" | "unreported";
    /** The server's `versionGate.reason`: too old, or no (SemVer) version reported. */
    reason: ComputerVersionGateReason;
    minVersion: string;
    enforced: boolean;
    enforcedAt: string | null;
  };

/** How long an online Computer may go without a version before the cards say
 *  it needs a reinstall. */
export const UNREPORTED_VERSION_GRACE_MS = 20 * 1000;

/**
 * The server refused this machine at `ready` within
 * COMPUTER_VERSION_REFUSED_RECENTLY_MS (shared with the server's machine list):
 * its owner still runs it. Drives the reinstall tier of an offline Computer
 * with no version and the Notification Center's `computer-reinstall` entry
 * for offline machines.
 */
export function refusedRecently(versionRefusedAt: string | null | undefined, nowMs: number): boolean {
  const at = versionRefusedAt ? Date.parse(versionRefusedAt) : NaN;
  return Number.isFinite(at) && nowMs - at <= COMPUTER_VERSION_REFUSED_RECENTLY_MS;
}

const NONE: ComputerVersionTier = { kind: "none" };

/** The client-side gate for servers that do not send `versionGate`. */
function fallbackGate(version: string | null | undefined): ComputerVersionGate | null {
  const standing = getComputerVersionFloorStanding(version);
  if (standing === "current") return null;
  return {
    reason: standing === "upgrade" || standing === "reinstall" ? "computer_version_unsupported" : "computer_version_unknown",
    minVersion: COMPUTER_VERSION_FLOOR.minVersion,
    enforcedAt: COMPUTER_VERSION_FLOOR.enforcedAt,
    enforced: false,
  };
}

export function computerVersionTier(
  machine: Pick<Machine, "isComputer" | "status" | "computerVersion" | "versionGate" | "versionRefusedAt" | "refusedComputerVersion">,
  nowMs: number = currentTimeMs(),
): ComputerVersionTier {
  if (machine.isComputer !== true) return NONE;
  const gate = machine.versionGate !== undefined ? machine.versionGate : fallbackGate(machine.computerVersion);
  if (!gate) return NONE;
  const version = machine.computerVersion?.trim() || null;
  const facts = { reason: gate.reason, minVersion: gate.minVersion, enforced: gate.enforced, enforcedAt: gate.enforcedAt };
  if (!version) {
    if (machine.status === "online") return { kind: "unreported", ...facts, reason: "computer_version_unknown" };
    if (!refusedRecently(machine.versionRefusedAt, nowMs)) return NONE;
    // The server's gate was judged on no version ("unknown"); the version it
    // was refused with, when the list sends one, says why instead.
    const refused = refusedComputerVersion(machine);
    return { kind: "reinstall", ...facts, reason: refused ? fallbackGate(refused)?.reason ?? "computer_version_unknown" : "computer_version_unknown" };
  }
  // Reinstall or upgrade is about what the web can do for this version: it
  // drives an upgrade from the built-in floor on.
  return { kind: isRemoteUpgradeSupported(version) === true ? "upgrade" : "reinstall", ...facts };
}

function refusedComputerVersion(machine: Pick<Machine, "refusedComputerVersion">): string | null {
  return machine.refusedComputerVersion?.trim() || null;
}

/**
 * The version the reinstall notice names: the machine's version, else (offline,
 * refused at `ready` recently) the version it was refused with. Only for
 * ComputerVersionNotice; everything else reads `computerVersion`.
 */
export function noticeComputerVersion(
  machine: Pick<Machine, "computerVersion" | "refusedComputerVersion">,
  tier: ComputerVersionTier,
): string | null {
  const version = machine.computerVersion?.trim() || null;
  if (version || tier.kind !== "reinstall") return version;
  return refusedComputerVersion(machine);
}
