import { Spinner } from "@botiverse/raft-ui";
import { useEffect, useMemo } from "react";
import { useIntl } from "react-intl";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";
import { canControlComputer } from "../../utils/canManageMachine";
import {
  formatComputerFeaturePickerSentence,
  resolveComputerFeatureUpgradeAction,
} from "../../features/agent/computerFeatureUpgradeState";
import type { ComputerFeatureUpgradeResolution } from "../../features/agent/computerFeatureUpgradeState";
import { ComputerActionConfirms } from "../machine/ComputerActionConfirms";
import { useComputerUpgradeCard } from "../machine/useComputerUpgradeCard";
import { FieldAction } from "./RuntimeConfigFields";
import { withInlineActionTail } from "./inlineActionTail";

export interface ModelPickerComputerFeatureGap {
  behaviour: "blocked" | "advisory";
  runtime: string;
  model: string;
  minVersion: string | null;
  currentVersion: string | null;
}

function PickerLineView({
  gap,
  computerName,
  resolution,
  testId,
  onStartUpgrade,
}: {
  gap: ModelPickerComputerFeatureGap;
  computerName: string | null;
  resolution: ComputerFeatureUpgradeResolution;
  testId: string;
  onStartUpgrade?: () => void;
}) {
  const { formatMessage } = useIntl();
  const sentence = formatComputerFeaturePickerSentence(formatMessage, {
    behaviour: gap.behaviour,
    runtime: gap.runtime,
    model: gap.model,
    minVersion: gap.minVersion,
    currentVersion: gap.currentVersion,
    computerName,
    resolution,
  });
  const action = resolution.kind === "oneClick" && onStartUpgrade ? (
    <FieldAction
      tone="link"
      type="button"
      onClick={onStartUpgrade}
      data-testid={`${testId}-computer-upgrade`}
    >
      {formatMessage({ id: "agent.status.upgradeComputer" })}
    </FieldAction>
  ) : resolution.kind === "upgrading" ? (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap" role="status" data-testid={`${testId}-computer-upgrading`}>
      <Spinner size="xs" aria-hidden="true" />
      <span>{formatMessage({ id: "machine.runtimeUpgrade.running" })}</span>
    </span>
  ) : null;
  const toneClass = gap.behaviour === "blocked" ? "text-danger-strong" : "text-foreground-secondary";
  return (
    <div
      className={`mt-1.5 text-caption ${toneClass}`}
      data-testid={`${testId}-computer-version-notice`}
      data-computer-feature-behaviour={gap.behaviour}
      data-computer-upgrade-resolution={resolution.kind}
    >
      <p>{withInlineActionTail(sentence, action)}</p>
    </div>
  );
}

function LoadedPickerLine({
  machine,
  gap,
  testId,
}: {
  machine: Machine;
  gap: ModelPickerComputerFeatureGap;
  testId: string;
}) {
  const upgrade = useComputerUpgradeCard(machine);
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const { capabilities } = useServerPermissions();
  const agents = useAgentStore((s) => s.agents);
  const agentCount = useMemo(
    () => agents.filter((agent) => !agent.deletedAt && agent.machineId === machine.id).length,
    [agents, machine.id],
  );
  const ownerName = machine.owner?.displayName
    ?? machine.owner?.name
    ?? machine.creator?.displayName
    ?? machine.creator?.name
    ?? null;
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: upgrade.cardState,
    machineRowLoaded: true,
    machineOnline: machine.status === "online",
    canControl: canControlComputer(machine, currentUserId, capabilities),
    minVersion: gap.minVersion,
    currentVersion: machine.computerVersion ?? gap.currentVersion ?? machine.daemonVersion ?? null,
    ownerName,
  });
  return (
    <>
      <PickerLineView
        gap={gap}
        computerName={machine.name}
        resolution={resolution}
        testId={testId}
        onStartUpgrade={upgrade.startUpgrade}
      />
      <ComputerActionConfirms
        name={machine.name}
        agentCount={agentCount}
        upgrade={upgrade}
        nameComputerInUpgradeTitle
      />
    </>
  );
}

/**
 * Lazy-loaded model-picker notice when the selected model requires a newer
 * Raft Computer (#proj-runtime:#150). Loads the full machine row on demand
 * and reuses `useComputerUpgradeCard` + `ComputerActionConfirms`.
 */
export function RuntimeFormV2ComputerUpgradeLine({
  machineId,
  gap,
  testId,
}: {
  machineId: string;
  gap: ModelPickerComputerFeatureGap;
  testId: string;
}) {
  const machines = useMachineStore((s) => s.machines);
  const loadStatus = useMachineStore((s) => s.loadStatus);
  const { capabilities } = useServerPermissions();
  const machine = useMemo(
    () => machines.find((candidate) => candidate.id === machineId) ?? null,
    [machineId, machines],
  );
  useEffect(() => {
    const state = useMachineStore.getState();
    // oxlint-disable-next-line react-doctor/no-event-handler -- Hydrate full machine row on mount when opening a model picker before the Computers list loaded (Archer #1, #proj-runtime:#150).
    if (machineId && !state.machines.some((candidate) => candidate.id === machineId)) {
      void state.loadMachines();
    }
  }, [machineId]);

  if (machine) {
    return <LoadedPickerLine machine={machine} gap={gap} testId={testId} />;
  }
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: null,
    machineRowLoaded: loadStatus !== "loading",
    machineOnline: false,
    canControl: capabilities.controlComputers,
    minVersion: gap.minVersion,
    currentVersion: gap.currentVersion,
    ownerName: null,
  });
  return (
    <PickerLineView
      gap={gap}
      computerName={null}
      resolution={resolution}
      testId={testId}
    />
  );
}
