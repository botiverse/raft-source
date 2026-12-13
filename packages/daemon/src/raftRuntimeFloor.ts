import type { InstallationSnapshot, VersionUnsupportedInstallation } from "@botiverse/oar";

/**
 * Raft's own minimum Bottega version, above OAR's (BOTTEGA_MINIMUM_VERSION,
 * 0.3.0). Older Bottega cannot read Raft's wake and inbox format (RFC 081
 * D16: the wake lists `raft inbox check` rows, each preview on its own line
 * above `read:`): 0.3.6 and older miss DMs and the onboarding task; 0.3.7
 * misses reminder rows ("1 fired, not acked"), muted-conversation counts and
 * the Computer's own app rows (only do:/dismiss:), so a reminder never wakes
 * its agent; 0.3.8 drops the stdout of a send held as a draft
 * (SEND_HELD_AS_DRAFT: the new messages and the draft commands), so the agent
 * has to re-read the conversation before it can revise and send. A host requirement, not an OAR protocol one: OAR keeps its floor at
 * 0.3.0 by its maintainer's choice, so Raft applies this one on top.
 */
export const RAFT_BOTTEGA_MINIMUM_VERSION = "0.3.9";

const SEMVER_TRIPLE = /^v?(\d+)\.(\d+)\.(\d+)/;

function olderThan(version: string, minimum: string): boolean | null {
  const actual = SEMVER_TRIPLE.exec(version.trim());
  const floor = SEMVER_TRIPLE.exec(minimum);
  if (!actual || !floor) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(actual[index]) - Number(floor[index]);
    if (difference !== 0) return difference < 0;
  }
  // Same release: a prerelease of it (0.3.9-rc.1) is still older.
  return /^[^-+\s]*-/.test(version.trim().replace(/^v/, ""));
}

/**
 * OAR's installation answer with Raft's host floors applied: a Bottega
 * executable whose version reads below RAFT_BOTTEGA_MINIMUM_VERSION becomes
 * OAR's own `version_unsupported`, so detection, launch and the Computer
 * page's status say "too old" exactly as for one below OAR's floor. A bundled
 * copy (versionless; the lockfile pins it) and an unreadable version pass as
 * OAR answered. Every other runtime and answer is returned unchanged.
 */
export function withRaftRuntimeFloor<T extends InstallationSnapshot>(runtimeId: string, installation: T): T | VersionUnsupportedInstallation {
  if (runtimeId !== "bottega" || installation.kind !== "available" || installation.via !== "executable" || !installation.version) return installation;
  if (olderThan(installation.version, RAFT_BOTTEGA_MINIMUM_VERSION) !== true) return installation;
  return {
    kind: "unsupported",
    code: "version_unsupported",
    via: "executable",
    command: installation.command,
    reason: `Raft needs bottega ${RAFT_BOTTEGA_MINIMUM_VERSION} or later (its wake and inbox format); the selected bottega reports ${installation.version}`,
    installedVersion: installation.version,
    requiredVersion: RAFT_BOTTEGA_MINIMUM_VERSION,
  };
}
