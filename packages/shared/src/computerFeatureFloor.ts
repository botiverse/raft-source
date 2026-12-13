import { compareComputerVersions, isComputerSemver, normalizeComputerReleaseVersion } from "./computerSemver";

/**
 * Identifies which runtime/model feature requires a newer Raft Computer in a
 * `computer_feature_too_old` readiness fact (#proj-runtime:#150). One readiness
 * code carries `featureKind` instead of minting a code per feature.
 */
export type ComputerFeatureTooOldKind =
  | "antigravity_model_selection"
  | "builtin_catalog_model";

export function isComputerFeatureTooOldKind(value: unknown): value is ComputerFeatureTooOldKind {
  return value === "antigravity_model_selection" || value === "builtin_catalog_model";
}

export interface StaticComputerFeatureRequirement {
  readonly featureKind: "antigravity_model_selection";
  readonly runtime: "antigravity";
  readonly minVersion: string;
  readonly appliesToModel: (model: string | null | undefined) => boolean;
}

/**
 * Minimum Raft Computer versions for runtime/model gaps that ALREADY shipped
 * before capability advertising, where an old Computer cannot tell the Server
 * what it lacks (cs70 / #proj-runtime:#150).
 *
 * Design rule (Tenny, #proj-runtime:#150): do NOT add new features to this
 * table. For any new runtime or model capability, the Computer must advertise
 * a capability in `ready` (as it does for View Context / Codex access) and the
 * Server must read that capability, so we do not grow a manual version table
 * that must be kept in step with daemon code by hand.
 */
export const STATIC_COMPUTER_FEATURE_FLOORS: readonly StaticComputerFeatureRequirement[] = [
  {
    // #15445: legacy Antigravity did not pass `--model` until Computer 1.25.8,
    // silently running agy's default model on older Computers.
    featureKind: "antigravity_model_selection",
    runtime: "antigravity",
    minVersion: "1.25.8",
    appliesToModel: (model) => {
      const trimmed = typeof model === "string" ? model.trim() : "";
      return trimmed.length > 0 && trimmed !== "default" && trimmed !== "auto";
    },
  },
];

/** True when `currentVersion` is a parseable Computer version strictly below `minVersion`. */
export function computerVersionBelowMin(
  currentVersion: string | null | undefined,
  minVersion: string,
): boolean {
  const current = normalizeComputerReleaseVersion(currentVersion);
  const floor = normalizeComputerReleaseVersion(minVersion);
  if (!current || !floor) return false;
  return compareComputerVersions(current, floor) < 0;
}

/**
 * Whether upgrading to `targetVersion` actually fixes a `computer_feature_too_old`
 * requirement (Archer #3 / Tenny, #proj-runtime:#150).
 * - When `minVersion` is known (e.g. `1.25.8`): requires `targetVersion >= minVersion`.
 * - When `minVersion` is absent (dynamic Built-in catalog mismatch): requires
 *   a parseable `targetVersion` strictly newer than `currentVersion` (or any
 *   parseable `targetVersion` when `currentVersion` is unknown).
 */
export function computerUpgradeTargetReachesMin(
  targetVersion: string | null | undefined,
  minVersion: string | null | undefined,
  currentVersion?: string | null,
): boolean {
  const targetRaw = targetVersion?.trim();
  if (!targetRaw || !isComputerSemver(targetRaw)) return false;
  const floor = normalizeComputerReleaseVersion(minVersion);
  if (floor) {
    const targetCore = normalizeComputerReleaseVersion(targetRaw);
    return targetCore !== null && compareComputerVersions(targetCore, floor) >= 0;
  }
  const currentRaw = currentVersion?.trim();
  if (!currentRaw || !isComputerSemver(currentRaw)) return true;
  return compareComputerVersions(targetRaw, currentRaw) > 0;
}

export interface StaticComputerFeatureGap {
  featureKind: "antigravity_model_selection";
  minVersion: string;
  currentVersion: string;
}

/**
 * Returns the static Computer-version gap for an agent's `(runtime, model)` on
 * a Computer reporting `computerVersion`, or null when none applies or the
 * version is unknown.
 */
export function staticComputerFeatureRequirementForAgent(input: {
  runtime: string;
  model?: string | null;
  computerVersion?: string | null;
}): StaticComputerFeatureGap | null {
  const current = normalizeComputerReleaseVersion(input.computerVersion);
  if (!current) return null;
  for (const rule of STATIC_COMPUTER_FEATURE_FLOORS) {
    if (rule.runtime !== input.runtime) continue;
    if (!rule.appliesToModel(input.model)) continue;
    if (compareComputerVersions(current, rule.minVersion) < 0) {
      return {
        featureKind: rule.featureKind,
        minVersion: rule.minVersion,
        currentVersion: current,
      };
    }
  }
  return null;
}

/**
 * Minimum Computer version required for one selectable model option on a
 * Computer reporting `computerVersion`, or null when the Computer already
 * meets the requirement (or its version is unknown). Used by the model picker
 * to mark options with "Needs v{min}".
 */
export function staticComputerModelOptionMinVersion(input: {
  runtime: string;
  model: string;
  computerVersion?: string | null;
}): string | null {
  return staticComputerFeatureRequirementForAgent(input)?.minVersion ?? null;
}
