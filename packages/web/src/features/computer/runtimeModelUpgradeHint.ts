import type { SuggestedVersionAdvice, SuggestedVersionsManifest } from "@botiverse/oar/suggested-versions";
import type { runtimeFormV2SourceStatus } from "@botiverse/raft-runtime-form";
import { runtimeAuthRuntimeFor } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages/en";
import type { RuntimeUpgradeState } from "./runtimeUpgradeOutcomeCopy";
import { checkSuggestedVersionWithServed } from "./servedSuggestedVersions";

type SourceStatusInfo = NonNullable<ReturnType<typeof runtimeFormV2SourceStatus>>;

/**
 * The single upgrade hint a model field may show under its control, ordered by
 * severity so at most one line appears at a time:
 *  1. `runtime_outdated` (danger tone): CLI too old to list models at all.
 *  2. `unavailable_models` (muted tone): live model list disabled >=1 model for
 *     a CLI version/upgrade reason (Layer 1).
 *  3. `suggested_version` (muted tone): installed CLI version is strictly below
 *     OAR's suggested minimum version, so newer models may be silently absent
 *     (Layer 2).
 */
export type RuntimeModelUpgradeHint =
  | { kind: "runtime_outdated"; tone: "danger" }
  | { kind: "unavailable_models"; tone: "muted"; count: number }
  | { kind: "suggested_version"; tone: "muted"; installedVersion: string; suggestedMinVersion: string };

const UPGRADE_REASON_PATTERN =
  /\b(?:update|upgrade|newer\s+version|cli\s+version|minimum\s+version|version\s+\d|v?\d+\.\d+\.\d+)\b|升级|更新.*版本/iu;

const SEMVER_IN_REASON_PATTERN = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u;

const CJK_TERMINAL_PUNCT = /[。！？：]$/u;

/**
 * Whether a disabled model option's reason from the runtime describes a CLI
 * version/upgrade gate rather than a plan or account restriction (e.g. Claude
 * Code's "Update Claude Code to use this model" vs Qoder's "Needs a paid plan").
 */
export function isUpgradeRelatedUnavailableReason(reason: string | undefined): boolean {
  return typeof reason === "string" && UPGRADE_REASON_PATTERN.test(reason);
}

/**
 * Classifies a disabled model's raw runtime reason so upgrade-gated entries
 * render with unified localized copy (with or without a minimum version) while
 * non-upgrade reasons (e.g. paid plan notes) stay verbatim.
 */
export type UnavailableModelReasonDisplay =
  | { kind: "upgrade_version"; version: string }
  | { kind: "upgrade_generic" }
  | { kind: "raw"; text: string };

export function classifyUnavailableModelReason(reason: string | undefined): UnavailableModelReasonDisplay | null {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (!isUpgradeRelatedUnavailableReason(trimmed)) return { kind: "raw", text: trimmed };
  const version = SEMVER_IN_REASON_PATTERN.exec(trimmed)?.[1];
  return version ? { kind: "upgrade_version", version } : { kind: "upgrade_generic" };
}

/** Number of disabled model options gated by an outdated runtime CLI. */
export function countUpgradeGatedUnavailableModels(
  unavailableOptions: readonly { reason?: string }[] | undefined,
): number {
  if (!Array.isArray(unavailableOptions) || unavailableOptions.length === 0) return 0;
  let count = 0;
  for (const option of unavailableOptions) {
    if (isUpgradeRelatedUnavailableReason(option.reason)) count += 1;
  }
  return count;
}

/**
 * Checks the Computer's installed runtime CLI version against OAR's
 * suggested-versions floor: the server's live copy (`served`, machine list
 * `suggestedRuntimeVersions`) for a runtime it lists, else the bundled one.
 * Maps Raft runtime IDs (e.g. `kimi-sdk` → `kimi`) to OAR's runtime IDs
 * before checking. Display only: the upgrade itself never reads this.
 */
export function suggestedVersionAdviceForRuntime(
  runtimeId: string | undefined,
  installedVersion: string | null | undefined,
  served?: SuggestedVersionsManifest | null,
): SuggestedVersionAdvice | null {
  if (!runtimeId || !installedVersion) return null;
  const oarRuntimeId = runtimeAuthRuntimeFor(runtimeId) ?? runtimeId;
  return checkSuggestedVersionWithServed(oarRuntimeId, installedVersion, served);
}

/**
 * Resolves the highest-priority upgrade hint for a model field, or null when
 * no upgrade hint applies (e.g. up-to-date live list, or a non-outdated source
 * failure like `probe_timeout` / `not_signed_in` that keeps its own status).
 */
export function resolveModelUpgradeHint(input: {
  runtimeId: string | undefined;
  installedVersion: string | null | undefined;
  sourceStatus: SourceStatusInfo | null;
  unavailableOptions: readonly { reason?: string }[] | undefined;
  /** The server's live suggested-versions copy; null/absent: the bundled one. */
  servedSuggestedVersions?: SuggestedVersionsManifest | null;
}): RuntimeModelUpgradeHint | null {
  if (input.sourceStatus) {
    if (input.sourceStatus.reason === "runtime_outdated" && !input.sourceStatus.stale) {
      return { kind: "runtime_outdated", tone: "danger" };
    }
    return null;
  }
  const upgradeGatedCount = countUpgradeGatedUnavailableModels(input.unavailableOptions);
  if (upgradeGatedCount > 0) {
    return { kind: "unavailable_models", tone: "muted", count: upgradeGatedCount };
  }
  const advice = suggestedVersionAdviceForRuntime(input.runtimeId, input.installedVersion, input.servedSuggestedVersions);
  if (advice) {
    return {
      kind: "suggested_version",
      tone: "muted",
      installedVersion: advice.installedVersion,
      suggestedMinVersion: advice.suggestedMinVersion,
    };
  }
  return null;
}

/**
 * Joins two localized sentences without inserting an extra space after CJK
 * full-width terminal punctuation (`。！？：`), while keeping a space in English.
 */
export function joinLocalizedSentences(first: string, second: string): string {
  const trimmedFirst = first.trimEnd();
  if (!trimmedFirst) return second;
  if (!second) return trimmedFirst;
  return CJK_TERMINAL_PUNCT.test(trimmedFirst) ? `${trimmedFirst}${second}` : `${trimmedFirst} ${second}`;
}

/** Whether an upgrade finished with a usable CLI (upgraded or already current). */
export function isRuntimeUpgradeSuccess(state: RuntimeUpgradeState): boolean {
  return state.kind === "done" && (state.result.kind === "upgraded" || state.result.kind === "current");
}

/**
 * Inline failure sentence for the model field's status line when an in-place
 * upgrade did not succeed. Includes a specific reason whenever the server or
 * Computer reported one, and whether retrying inline can help.
 */
export function runtimeModelUpgradeFailureCopy(
  state: RuntimeUpgradeState,
): { id: MessageId; retryable: boolean } | null {
  if (state.kind === "idle" || state.kind === "running") return null;
  if (state.kind === "refused") {
    switch (state.reason) {
      case "computer_offline":
        return { id: "agent.runtimeFormV2.upgradeHint.failedOffline", retryable: true };
      case "computer_timeout":
        return { id: "agent.runtimeFormV2.upgradeHint.failedTimeout", retryable: true };
      case "rate_limited":
        return { id: "agent.runtimeFormV2.upgradeHint.failedRateLimited", retryable: true };
      case "computer_upgrade_required":
        return { id: "agent.runtimeFormV2.upgradeHint.failedComputerTooOld", retryable: false };
      case "failed":
        return { id: "agent.runtimeFormV2.upgradeHint.failed", retryable: true };
    }
  }
  switch (state.result.kind) {
    case "upgraded":
    case "current":
      return null;
    case "unchanged":
      return { id: "agent.runtimeFormV2.upgradeHint.failedUnchanged", retryable: true };
    case "failed":
      return { id: "agent.runtimeFormV2.upgradeHint.failed", retryable: true };
    case "broken":
      return { id: "agent.runtimeFormV2.upgradeHint.failedBroken", retryable: false };
    case "unsupported":
      return state.result.reason === "requires_terminal"
        ? { id: "agent.runtimeFormV2.upgradeHint.failedRequiresTerminal", retryable: false }
        : { id: "agent.runtimeFormV2.upgradeHint.failedUnsupportedInstallation", retryable: false };
    case "not_installed":
      return { id: "agent.runtimeFormV2.upgradeHint.failedNotInstalled", retryable: false };
    case "error":
      return state.result.code === "in_progress"
        ? { id: "agent.runtimeFormV2.upgradeHint.failedInProgress", retryable: true }
        : { id: "agent.runtimeFormV2.upgradeHint.failed", retryable: true };
  }
}
