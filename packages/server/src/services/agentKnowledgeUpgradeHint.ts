// The one environment-specific line a Manual page may carry (#proj-apps:#94):
// a Manual page describes the current Raft, and an agent on an older
// Computer may meet a command or flag its CLI does not have. When the
// caller's Computer reports a version older than the latest release, the page
// opens with a line saying so and who can upgrade. Everything else on the
// page is the same for every caller. Recorded as served_variant
// `computer_upgrade_hint` (agent_knowledge_events).

import { isComputerOutdated } from "@botiverse/raft-shared";

export const COMPUTER_UPGRADE_HINT_VARIANT = "computer_upgrade_hint";

/** The hint line, or null when the Computer is current or either version is unknown. */
export function manualComputerUpgradeHint(computerVersion: string | null, latestVersion: string | null): string | null {
  if (!computerVersion || !latestVersion || !isComputerOutdated(computerVersion, latestVersion)) return null;
  // No "Upgrade on the Computers page": the page offers it only when the
  // upgrade policy allows (computerBroadcastPolicyService), which this line
  // does not know.
  return `> Note: your Computer runs Raft Computer ${computerVersion}, and the latest release is ${latestVersion}. This page describes the latest release, so a command or flag on it may be unknown to your CLI. If one is, tell the person who runs your Computer that it needs upgrading.`;
}
