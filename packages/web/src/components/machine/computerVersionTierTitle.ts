import type { IntlShape } from "react-intl";
import type { ResolvedComputerVersionTier } from "../../hooks/useComputerVersionTier";

/**
 * The title of a below-floor version tier: the Computer page's notice
 * (ComputerVersionNotice) and the list row's "Update required" tooltip
 * (ComputerRowVersionFact) say the same. Not enforced yet with a deadline: the
 * date ("Upgrade soon: from Dec 9, 2026, …"), so the row keeps it once the
 * Computers notice leaves "Update required" to the row (#triage:#748).
 */
export function computerVersionTierTitle(
  tier: Exclude<ResolvedComputerVersionTier, { kind: "none" }>,
  { formatMessage, formatDate }: Pick<IntlShape, "formatMessage" | "formatDate">,
): string {
  const unknown = tier.reason === "computer_version_unknown";
  if (tier.enforced) return formatMessage({ id: unknown ? "machine.versionNotice.enforcedTitleUnknown" : "machine.versionNotice.enforcedTitle" });
  const date = tier.enforcedAt ? formatDate(tier.enforcedAt, { year: "numeric", month: "short", day: "numeric" }) : null;
  if (tier.kind === "upgrade") {
    return date ? formatMessage({ id: "machine.versionNotice.upgradeTitleScheduled" }, { date }) : formatMessage({ id: "machine.versionNotice.upgradeTitle" });
  }
  if (date) return formatMessage({ id: "machine.versionNotice.reinstallTitleScheduled" }, { date });
  return formatMessage({ id: unknown ? "machine.versionNotice.unknownTitle" : "machine.versionNotice.reinstallTitle" });
}

/**
 * The row's short label for a below-floor tier: "Update by Dec 9" while the
 * floor is not enforced yet and has a date (the row is the only place that
 * says when its agents stop, Kirby #triage:#748; the full sentence is its
 * tooltip, computerVersionTierTitle), otherwise "Update required".
 */
export function computerVersionChipLabel(
  tier: Exclude<ResolvedComputerVersionTier, { kind: "none" }>,
  { formatMessage, formatDate }: Pick<IntlShape, "formatMessage" | "formatDate">,
): string {
  if (tier.enforced || !tier.enforcedAt) return formatMessage({ id: "machine.versionNotice.chipRequired" });
  return formatMessage({ id: "machine.versionNotice.chipUpdateBy" }, { date: formatDate(tier.enforcedAt, { month: "short", day: "numeric" }) });
}
