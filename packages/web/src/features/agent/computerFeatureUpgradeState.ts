import {
  computerUpgradeTargetReachesMin,
  getRuntimeDisplayName,
  isComputerFeatureTooOldKind,
} from "@botiverse/raft-shared";
import type { ComputerFeatureTooOldKind, ReadinessFact } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import type { ComputerUpgradeCardState } from "../../components/machine/useComputerUpgradeCard";
import { joinLocalizedSentences } from "../computer/runtimeModelUpgradeHint";

export interface ComputerFeatureTooOldParams {
  featureKind: ComputerFeatureTooOldKind;
  runtime: string;
  model: string | null;
  minVersion: string | null;
  currentVersion: string | null;
  managedByDesktop: boolean;
}

/** Read typed params from a `computer_feature_too_old` ReadinessFact. */
export function parseComputerFeatureTooOldParams(
  fact: Pick<ReadinessFact, "resource" | "params">,
  fallbackRuntimeId?: string | null,
): ComputerFeatureTooOldParams {
  const raw = fact.params;
  const featureKind: ComputerFeatureTooOldKind = isComputerFeatureTooOldKind(raw?.featureKind)
    ? raw.featureKind
    : "builtin_catalog_model";
  const runtime = typeof raw?.runtime === "string" && raw.runtime.length > 0
    ? raw.runtime
    : (fallbackRuntimeId ?? "");
  const model = typeof raw?.model === "string" && raw.model.length > 0
    ? raw.model
    : (fact.resource.kind === "model" ? fact.resource.model : null);
  const minVersion = typeof raw?.minVersion === "string" && raw.minVersion.length > 0
    ? raw.minVersion
    : null;
  const currentVersion = typeof raw?.currentVersion === "string" && raw.currentVersion.length > 0
    ? raw.currentVersion
    : null;
  const managedByDesktop = raw?.managedByDesktop === true;
  return { featureKind, runtime, model, minVersion, currentVersion, managedByDesktop };
}

export interface ComputerFeatureUpgradeInputs {
  /** `useComputerUpgradeCard(machine).cardState`; null while the machine row is missing. */
  cardState: ComputerUpgradeCardState | null;
  /** False while `machineStore` is still fetching its initial machine list. */
  machineRowLoaded: boolean;
  /** Same online gate as `useComputerUpgradeCard`'s `upgradeOffered`. */
  machineOnline: boolean;
  /** `canControlComputer(machine, currentUserId, capabilities)`. */
  canControl: boolean;
  /** Minimum Raft Computer version needed, or null for dynamic Built-in catalog mismatch. */
  minVersion: string | null;
  /** Current Raft Computer version, when known. */
  currentVersion: string | null;
  /** Fallback from the readiness fact when the machine row is absent after load. */
  managedByDesktopHint?: boolean;
  /** Computer owner display name, when known. */
  ownerName: string | null;
}

/**
 * Maps `useComputerUpgradeCard`'s `cardState` + control permission + target
 * version check onto one exact UI resolution (Archer #2/#3/#6 & Kirby,
 * #proj-runtime:#150). Never recomputes upgrade eligibility outside the hook.
 */
export type ComputerFeatureUpgradeResolution =
  | { kind: "reading" }
  | { kind: "oneClick"; targetVersion: string }
  | { kind: "upgrading"; targetVersion: string }
  | { kind: "managedByDesktop" }
  | { kind: "noControl"; ownerName: string | null }
  | { kind: "targetBelowMin" }
  | { kind: "openComputer" };

export function resolveComputerFeatureUpgradeAction(
  input: ComputerFeatureUpgradeInputs,
): ComputerFeatureUpgradeResolution {
  const { cardState, machineRowLoaded, machineOnline, canControl, minVersion, currentVersion, managedByDesktopHint, ownerName } = input;
  if (!cardState) {
    if (!machineRowLoaded) return { kind: "reading" };
    if (!canControl) return { kind: "noControl", ownerName };
    return managedByDesktopHint ? { kind: "managedByDesktop" } : { kind: "openComputer" };
  }
  if (cardState.kind === "reading") {
    // Machine row is loaded, but `computerVersion` is unknown (e.g. raw daemon
    // or version not yet reported): never offer Upgrade, and don't suppress
    // Change model on a blocked agent by keeping the pre-load `reading` hold.
    if (!machineRowLoaded) return { kind: "reading" };
    if (!canControl) return { kind: "noControl", ownerName };
    return managedByDesktopHint ? { kind: "managedByDesktop" } : { kind: "openComputer" };
  }
  // Latest published Computer release is already installed, yet this feature still needs newer.
  if (cardState.kind === "upToDate") return { kind: "targetBelowMin" };
  // Archer #3 & Tenny: never offer (or ask an owner for) an upgrade whose target does not reach minVersion.
  if ("version" in cardState && !computerUpgradeTargetReachesMin(cardState.version, minVersion, currentVersion)) {
    return { kind: "targetBelowMin" };
  }
  if (!canControl) return { kind: "noControl", ownerName };
  if (cardState.kind === "upgrading") return { kind: "upgrading", targetVersion: cardState.version };
  if (cardState.kind === "oneClick" && machineOnline) return { kind: "oneClick", targetVersion: cardState.version };
  if (cardState.kind === "managedByDesktop") return { kind: "managedByDesktop" };
  return { kind: "openComputer" };
}

/** True when the resolution offers the one-click Upgrade Computer button (or its Upgrading… spinner). */
export function resolutionShowsUpgradeButton(
  resolution: ComputerFeatureUpgradeResolution,
): resolution is Extract<ComputerFeatureUpgradeResolution, { kind: "oneClick" | "upgrading" }> {
  return resolution.kind === "oneClick" || resolution.kind === "upgrading";
}

function formatEndingSentence(
  formatMessage: IntlShape["formatMessage"],
  resolution: ComputerFeatureUpgradeResolution,
  computer: string,
  includeOpenComputer = false,
): string | null {
  switch (resolution.kind) {
    case "managedByDesktop":
      return formatMessage({ id: "readiness.computer_feature_too_old.endingDesktop" }, { computer });
    case "noControl":
      return resolution.ownerName
        ? formatMessage({ id: "readiness.computer_feature_too_old.endingNoControl" }, { owner: resolution.ownerName, computer })
        : formatMessage({ id: "readiness.computer_feature_too_old.endingNoControlUnknownOwner" }, { computer });
    case "targetBelowMin":
      return formatMessage({ id: "readiness.computer_feature_too_old.endingTargetBelowMin" });
    case "openComputer":
      return includeOpenComputer
        ? formatMessage(
            { id: "readiness.computer_feature_too_old.endingOpenComputer" },
            { link: formatMessage({ id: "readiness.computer_feature_too_old.computerPageLink" }, { computer }) },
          )
        : null;
    default:
      return null;
  }
}

/**
 * Formats Kirby's exact agent-page detail sentence for `computer_feature_too_old`
 * (both blocked and advisory, with/without minVersion & currentVersion).
 * Set `omitOpenComputerEnding: true` when the caller renders the `openComputer`
 * ending with an interactive `<TextLink>` to open the Computer.
 */
export function formatComputerFeatureTooOldDetail(
  formatMessage: IntlShape["formatMessage"],
  input: {
    behaviour: "blocked" | "advisory";
    params: ComputerFeatureTooOldParams;
    computerName: string | null | undefined;
    resolution: ComputerFeatureUpgradeResolution;
    omitOpenComputerEnding?: boolean;
  },
): string {
  const computer = input.computerName?.trim() || formatMessage({ id: "machine.runtimeAuth.thisComputer" });
  const runtime = input.params.runtime ? getRuntimeDisplayName(input.params.runtime) : "";
  const model = input.params.model ?? "";
  const min = input.params.minVersion;
  const current = input.params.currentVersion;
  const ending = formatEndingSentence(
    formatMessage,
    input.resolution,
    computer,
    input.behaviour === "advisory" && input.omitOpenComputerEnding !== true,
  );

  if (input.behaviour === "blocked") {
    const lead = min
      ? (current
          ? formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadWithMinAndCurrent" }, { model, min, computer, current })
          : formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadWithMin" }, { model, min }))
      : (current
          ? formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadNewerWithCurrent" }, { model, computer, current })
          : formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadNewer" }, { model }));
    const kept = formatMessage({ id: "readiness.computer_feature_too_old.messagesKept" });
    if (input.resolution.kind === "targetBelowMin") {
      const pickAnother = formatMessage({ id: "readiness.computer_feature_too_old.blockedActionPickAnother" });
      return joinLocalizedSentences(joinLocalizedSentences(joinLocalizedSentences(lead, ending!), pickAnother), kept);
    }
    if (ending) {
      return joinLocalizedSentences(joinLocalizedSentences(lead, ending), kept);
    }
    const defaultAction = formatMessage({ id: "readiness.computer_feature_too_old.blockedActionDefault" }, { computer });
    return joinLocalizedSentences(joinLocalizedSentences(lead, defaultAction), kept);
  }

  // Advisory: Antigravity explicit model below 1.25.8, or live warm Built-in session.
  const lead = input.params.featureKind === "antigravity_model_selection" && min
    ? (current
        ? formatMessage({ id: "readiness.computer_feature_too_old.advisoryAntigravityWithCurrent" }, { runtime, computer, min, current })
        : formatMessage({ id: "readiness.computer_feature_too_old.advisoryAntigravity" }, { runtime, computer, min }))
    : joinLocalizedSentences(
        min
          ? (current
              ? formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadWithMinAndCurrent" }, { model, min, computer, current })
              : formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadWithMin" }, { model, min }))
          : (current
              ? formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadNewerWithCurrent" }, { model, computer, current })
              : formatMessage({ id: "readiness.computer_feature_too_old.blockedLeadNewer" }, { model })),
        formatMessage({ id: "readiness.computer_feature_too_old.advisorySessionKeepsGoing" }, { computer }),
      );
  return ending ? joinLocalizedSentences(lead, ending) : lead;
}

/**
 * Formats Kirby's exact model-picker sentence (without the inline Upgrade button,
 * which is appended via `withInlineActionTail` when `resolution.kind === "oneClick"` or `"upgrading"`).
 */
export function formatComputerFeaturePickerSentence(
  formatMessage: IntlShape["formatMessage"],
  input: {
    behaviour: "blocked" | "advisory";
    runtime: string;
    model: string;
    minVersion: string | null;
    currentVersion: string | null;
    computerName: string | null | undefined;
    resolution: ComputerFeatureUpgradeResolution;
  },
): string {
  const computer = input.computerName?.trim() || formatMessage({ id: "machine.runtimeAuth.thisComputer" });
  const runtime = input.runtime ? getRuntimeDisplayName(input.runtime) : "";
  const min = input.minVersion;
  const current = input.currentVersion;
  const lead = input.behaviour === "advisory" && min
    ? (current
        ? formatMessage({ id: "readiness.computer_feature_too_old.pickerAdvisoryWithCurrent" }, { min, computer, current, runtime })
        : formatMessage({ id: "readiness.computer_feature_too_old.pickerAdvisory" }, { min, runtime }))
    : (min
        ? (current
            ? formatMessage({ id: "readiness.computer_feature_too_old.pickerBlockedWithMinAndCurrent" }, { model: input.model, min, computer, current })
            : formatMessage({ id: "readiness.computer_feature_too_old.pickerBlockedWithMin" }, { model: input.model, min }))
        : (current
            ? formatMessage({ id: "readiness.computer_feature_too_old.pickerBlockedNewerWithCurrent" }, { model: input.model, computer, current })
            : formatMessage({ id: "readiness.computer_feature_too_old.pickerBlockedNewer" }, { model: input.model })));
  const ending = formatEndingSentence(formatMessage, input.resolution, computer);
  return ending ? joinLocalizedSentences(lead, ending) : lead;
}
