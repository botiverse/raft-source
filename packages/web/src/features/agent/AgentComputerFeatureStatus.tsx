import { Badge, Button, TextLink } from "@botiverse/raft-ui";
import type { Readiness } from "@botiverse/raft-shared";
import { useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ComputerActionConfirms } from "../../components/machine/ComputerActionConfirms";
import { useComputerUpgradeCard } from "../../components/machine/useComputerUpgradeCard";
import Tooltip from "../../components/ui/Tooltip";
import StatusDot from "../../components/ui/StatusDot";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";
import { canControlComputer } from "../../utils/canManageMachine";
import { readinessLight } from "../../utils/readinessCopy";
import {
  formatComputerFeatureTooOldDetail,
  parseComputerFeatureTooOldParams,
  resolutionShowsUpgradeButton,
  resolveComputerFeatureUpgradeAction,
} from "./computerFeatureUpgradeState";
import type { ComputerFeatureUpgradeResolution } from "./computerFeatureUpgradeState";
import { SHRINKING_STATUS_CHIP_CLASS_NAME } from "./statusRowClassNames";

const BLOCKED_STATUS_CHIP_CLASS_NAME = "h-auto! min-h-[22px] max-w-full whitespace-normal! py-0.5";

function machineOwnerName(machine: Machine | null, fallbackActorName: string | undefined): string | null {
  return machine?.owner?.displayName
    ?? machine?.owner?.name
    ?? machine?.creator?.displayName
    ?? machine?.creator?.name
    ?? fallbackActorName
    ?? null;
}

function useEnsureMachineLoaded(machineId: string | null | undefined): { machine: Machine | null; loaded: boolean } {
  const machines = useMachineStore((s) => s.machines);
  const loadStatus = useMachineStore((s) => s.loadStatus);
  const machine = useMemo(
    () => (machineId ? machines.find((candidate) => candidate.id === machineId) ?? null : null),
    [machineId, machines],
  );
  useEffect(() => {
    const state = useMachineStore.getState();
    // oxlint-disable-next-line react-doctor/no-event-handler -- Hydrate full machine row on mount when arriving on an agent page before the Computers list loaded (Archer #1, #proj-runtime:#150).
    if (machineId && !state.machines.some((candidate) => candidate.id === machineId)) {
      void state.loadMachines();
    }
  }, [machineId]);
  return { machine, loaded: loadStatus !== "loading" };
}

function useMachineAgentCount(machineId: string): number {
  const agents = useAgentStore((s) => s.agents);
  return useMemo(
    () => agents.filter((agent) => !agent.deletedAt && agent.machineId === machineId).length,
    [agents, machineId],
  );
}

function BlockedView({
  readiness,
  runtimeId,
  showDetail,
  computerName,
  resolution,
  onOpenModelSettings,
  onOpenComputer,
  onStartUpgrade,
  confirms,
}: {
  readiness: Readiness;
  runtimeId?: string | null;
  showDetail: boolean;
  computerName: string | null;
  resolution: ComputerFeatureUpgradeResolution;
  onOpenModelSettings?: () => void;
  onOpenComputer?: () => void;
  onStartUpgrade?: () => void;
  confirms?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const primary = readiness.primary!;
  const params = useMemo(() => parseComputerFeatureTooOldParams(primary, runtimeId), [primary, runtimeId]);
  const light = readinessLight(readiness);
  const title = formatMessage({ id: "readiness.computer_feature_too_old.title" });
  const detail = useMemo(
    () => formatComputerFeatureTooOldDetail(formatMessage, {
      behaviour: "blocked",
      params,
      computerName,
      resolution,
    }),
    [computerName, formatMessage, params, resolution],
  );
  const showUpgrade = showDetail && resolutionShowsUpgradeButton(resolution) && !!onStartUpgrade;
  const showChangeModel = !showUpgrade && resolution.kind !== "reading" && showDetail && !!onOpenModelSettings;
  const chipRender = resolution.kind === "openComputer" && onOpenComputer
    ? <button type="button" onClick={onOpenComputer} className="outline-none focus-visible:shadow-focus" data-testid="agent-status-computer-feature-too-old" />
    : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2" data-testid="agent-status-row">
        <Badge
          appearance="soft"
          variant={light.variant}
          className={`${BLOCKED_STATUS_CHIP_CLASS_NAME} ${SHRINKING_STATUS_CHIP_CLASS_NAME}`}
          data-testid="agent-status-chip"
          data-readiness-code="computer_feature_too_old"
          render={chipRender}
        >
          <StatusDot presence={light.presence} className="shrink-0" />
          <Tooltip content={detail}><span className="min-w-0 break-words">{title}</span></Tooltip>
        </Badge>
        {showUpgrade && (
          <Button
            variant="default"
            size="compact"
            loading={resolution.kind === "upgrading"}
            loadingLabel={formatMessage({ id: "machine.runtimeUpgrade.running" })}
            onClick={onStartUpgrade}
            data-testid="agent-status-upgrade-computer"
          >
            {formatMessage({ id: "agent.status.upgradeComputer" })}
          </Button>
        )}
        {showChangeModel && (
          <Button
            variant="default"
            size="compact"
            onClick={onOpenModelSettings}
            data-testid="agent-status-change-model"
          >
            {formatMessage({ id: "agent.status.changeModel" })}
          </Button>
        )}
      </div>
      {showDetail && (
        <span className="min-w-0 text-callout text-foreground-secondary" data-testid="agent-readiness-detail">
          {detail}
        </span>
      )}
      {confirms}
    </div>
  );
}

function BlockedLoaded({
  machine,
  readiness,
  runtimeId,
  showDetail,
  onOpenModelSettings,
  onOpenComputer,
}: {
  machine: Machine;
  readiness: Readiness;
  runtimeId?: string | null;
  showDetail: boolean;
  onOpenModelSettings?: () => void;
  onOpenComputer?: () => void;
}) {
  const upgrade = useComputerUpgradeCard(machine);
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const { capabilities } = useServerPermissions();
  const agentCount = useMachineAgentCount(machine.id);
  const primary = readiness.primary!;
  const params = useMemo(() => parseComputerFeatureTooOldParams(primary, runtimeId), [primary, runtimeId]);
  const canControl = canControlComputer(machine, currentUserId, capabilities);
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: upgrade.cardState,
    machineRowLoaded: true,
    machineOnline: machine.status === "online",
    canControl,
    minVersion: params.minVersion,
    currentVersion: machine.computerVersion ?? params.currentVersion ?? machine.daemonVersion ?? null,
    managedByDesktopHint: params.managedByDesktop,
    ownerName: machineOwnerName(machine, readiness.actorName),
  });
  return (
    <BlockedView
      readiness={readiness}
      runtimeId={runtimeId}
      showDetail={showDetail}
      computerName={machine.name}
      resolution={resolution}
      onOpenModelSettings={onOpenModelSettings}
      onOpenComputer={onOpenComputer}
      onStartUpgrade={upgrade.startUpgrade}
      confirms={
        <ComputerActionConfirms
          name={machine.name}
          agentCount={agentCount}
          upgrade={upgrade}
          nameComputerInUpgradeTitle
        />
      }
    />
  );
}

/**
 * Blocked `computer_feature_too_old` agent status badge (#proj-runtime:#150):
 * loads the full machine row on demand, reuses `useComputerUpgradeCard` +
 * `ComputerActionConfirms`, and keeps strictly one action button in the row.
 */
export function AgentComputerFeatureBlockedBadge({
  agentId,
  readiness,
  runtimeId,
  showDetail,
  onOpenModelSettings,
  onOpenComputer,
}: {
  agentId: string;
  readiness: Readiness;
  runtimeId?: string | null;
  showDetail: boolean;
  onOpenModelSettings?: () => void;
  onOpenComputer?: () => void;
}) {
  const machineId = useAgentStore((s) => s.agents.find((agent) => agent.id === agentId)?.machineId ?? null);
  const { capabilities } = useServerPermissions();
  const { machine, loaded } = useEnsureMachineLoaded(machineId);
  if (machine) {
    return (
      <BlockedLoaded
        machine={machine}
        readiness={readiness}
        runtimeId={runtimeId}
        showDetail={showDetail}
        onOpenModelSettings={onOpenModelSettings}
        onOpenComputer={onOpenComputer}
      />
    );
  }
  const params = parseComputerFeatureTooOldParams(readiness.primary!, runtimeId);
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: null,
    machineRowLoaded: loaded,
    machineOnline: false,
    canControl: capabilities.controlComputers,
    minVersion: params.minVersion,
    currentVersion: params.currentVersion,
    managedByDesktopHint: params.managedByDesktop,
    ownerName: readiness.actorName ?? null,
  });
  return (
    <BlockedView
      readiness={readiness}
      runtimeId={runtimeId}
      showDetail={showDetail}
      computerName={null}
      resolution={resolution}
      onOpenModelSettings={onOpenModelSettings}
      onOpenComputer={onOpenComputer}
    />
  );
}

function AdvisoryView({
  readiness,
  runtimeId,
  computerName,
  resolution,
  rowHasExistingAction,
  statusRowLeading,
  belowStatusRow,
  onOpenComputer,
  onStartUpgrade,
  confirms,
}: {
  readiness: Readiness;
  runtimeId?: string | null;
  computerName: string | null;
  resolution: ComputerFeatureUpgradeResolution;
  rowHasExistingAction: boolean;
  statusRowLeading: ReactNode;
  belowStatusRow?: ReactNode;
  onOpenComputer?: () => void;
  onStartUpgrade?: () => void;
  confirms?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const primary = readiness.primary!;
  const params = useMemo(() => parseComputerFeatureTooOldParams(primary, runtimeId), [primary, runtimeId]);
  const hasInteractiveOpenComputerLink = resolution.kind === "openComputer" && !!onOpenComputer;
  const detail = useMemo(
    () => formatComputerFeatureTooOldDetail(formatMessage, {
      behaviour: "advisory",
      params,
      computerName,
      resolution,
      omitOpenComputerEnding: hasInteractiveOpenComputerLink,
    }),
    [computerName, formatMessage, hasInteractiveOpenComputerLink, params, resolution],
  );
  const computerLabel = computerName?.trim() || formatMessage({ id: "machine.runtimeAuth.thisComputer" });
  const detailNode: ReactNode = hasInteractiveOpenComputerLink
    ? formatMessage(
        { id: "readiness.computer_feature_too_old.detailWithSuffix" },
        {
          lead: detail,
          suffix: formatMessage(
            { id: "readiness.computer_feature_too_old.endingOpenComputer" },
            {
              link: (
                <TextLink
                  render={<button type="button" onClick={onOpenComputer} />}
                  data-testid="agent-advisory-open-computer"
                >
                  {formatMessage({ id: "readiness.computer_feature_too_old.computerPageLink" }, { computer: computerLabel })}
                </TextLink>
              ),
            },
          ),
        },
      )
    : detail;
  const showUpgrade = resolutionShowsUpgradeButton(resolution) && !!onStartUpgrade;
  const upgradeButton = showUpgrade ? (
    <Button
      variant="default"
      size="compact"
      loading={resolution.kind === "upgrading"}
      loadingLabel={formatMessage({ id: "machine.runtimeUpgrade.running" })}
      onClick={onStartUpgrade}
      data-testid={rowHasExistingAction ? "agent-advisory-upgrade-computer" : "agent-status-upgrade-computer"}
    >
      {formatMessage({ id: "agent.status.upgradeComputer" })}
    </Button>
  ) : null;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2" data-testid="agent-status-row">
        {statusRowLeading}
        {rowHasExistingAction ? null : upgradeButton}
      </div>
      {belowStatusRow}
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 text-callout text-foreground-secondary" data-testid="agent-readiness-advisory">
          {detailNode}
        </span>
        {rowHasExistingAction ? upgradeButton : null}
      </div>
      {confirms}
    </div>
  );
}

function AdvisoryLoaded({
  machine,
  readiness,
  runtimeId,
  rowHasExistingAction,
  statusRowLeading,
  belowStatusRow,
  onOpenComputer,
}: {
  machine: Machine;
  readiness: Readiness;
  runtimeId?: string | null;
  rowHasExistingAction: boolean;
  statusRowLeading: ReactNode;
  belowStatusRow?: ReactNode;
  onOpenComputer?: () => void;
}) {
  const upgrade = useComputerUpgradeCard(machine);
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const { capabilities } = useServerPermissions();
  const agentCount = useMachineAgentCount(machine.id);
  const primary = readiness.primary!;
  const params = useMemo(() => parseComputerFeatureTooOldParams(primary, runtimeId), [primary, runtimeId]);
  const canControl = canControlComputer(machine, currentUserId, capabilities);
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: upgrade.cardState,
    machineRowLoaded: true,
    machineOnline: machine.status === "online",
    canControl,
    minVersion: params.minVersion,
    currentVersion: machine.computerVersion ?? params.currentVersion ?? machine.daemonVersion ?? null,
    managedByDesktopHint: params.managedByDesktop,
    ownerName: machineOwnerName(machine, readiness.actorName),
  });
  return (
    <AdvisoryView
      readiness={readiness}
      runtimeId={runtimeId}
      computerName={machine.name}
      resolution={resolution}
      rowHasExistingAction={rowHasExistingAction}
      statusRowLeading={statusRowLeading}
      belowStatusRow={belowStatusRow}
      onOpenComputer={onOpenComputer}
      onStartUpgrade={upgrade.startUpgrade}
      confirms={
        <ComputerActionConfirms
          name={machine.name}
          agentCount={agentCount}
          upgrade={upgrade}
          nameComputerInUpgradeTitle
        />
      }
    />
  );
}

/**
 * Advisory `computer_feature_too_old` agent status wrapper (#proj-runtime:#150):
 * keeps the green/working status chip intact, adds the Upgrade Computer action
 * to the status row only when one-click + control + target>=min (and no higher-
 * priority action already holds the row), and renders Kirby's advisory line below.
 */
export function AgentComputerFeatureAdvisoryBadge({
  agentId,
  readiness,
  runtimeId,
  rowHasExistingAction,
  statusRowLeading,
  belowStatusRow,
  onOpenComputer,
}: {
  agentId: string;
  readiness: Readiness;
  runtimeId?: string | null;
  rowHasExistingAction: boolean;
  statusRowLeading: ReactNode;
  belowStatusRow?: ReactNode;
  onOpenComputer?: () => void;
}) {
  const machineId = useAgentStore((s) => s.agents.find((agent) => agent.id === agentId)?.machineId ?? null);
  const { capabilities } = useServerPermissions();
  const { machine, loaded } = useEnsureMachineLoaded(machineId);
  if (machine) {
    return (
      <AdvisoryLoaded
        machine={machine}
        readiness={readiness}
        runtimeId={runtimeId}
        rowHasExistingAction={rowHasExistingAction}
        statusRowLeading={statusRowLeading}
        belowStatusRow={belowStatusRow}
        onOpenComputer={onOpenComputer}
      />
    );
  }
  const params = parseComputerFeatureTooOldParams(readiness.primary!, runtimeId);
  const resolution = resolveComputerFeatureUpgradeAction({
    cardState: null,
    machineRowLoaded: loaded,
    machineOnline: false,
    canControl: capabilities.controlComputers,
    minVersion: params.minVersion,
    currentVersion: params.currentVersion,
    managedByDesktopHint: params.managedByDesktop,
    ownerName: readiness.actorName ?? null,
  });
  return (
    <AdvisoryView
      readiness={readiness}
      runtimeId={runtimeId}
      computerName={null}
      resolution={resolution}
      rowHasExistingAction={rowHasExistingAction}
      statusRowLeading={statusRowLeading}
      belowStatusRow={belowStatusRow}
      onOpenComputer={onOpenComputer}
    />
  );
}
