import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent as ReactMouseEvent } from "react";
import { useIntl } from "react-intl";
import { agentRuntimeUsageAccount, getRuntimeDisplayName } from "@botiverse/raft-shared";
import {
  Banner,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  TextLink,
} from "@botiverse/raft-ui";
import { Link } from "react-router-dom";
import api from "../../api/client";
import { trackAgentMigrationDialogClosed, trackAgentMigrationDialogOpened } from "../../analytics/agentMigrationDialog";
import type { AgentMigrationDialogEntry, AgentMigrationDialogOutcome, AgentMigrationDialogSession } from "../../analytics/agentMigrationDialog";
import { useServerStore } from "../../store/serverStore";
import { useAuthStore } from "../../store/authStore";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { runtimeAccountUsageClient } from "../../utils/runtimeAccountUsageClient";
import type { RuntimeAccountUsageReadResult } from "../../utils/runtimeAccountUsageClient";
import { canViewMachineRuntimeAccountUsage } from "../../utils/machineRuntimeUsageVisibility";
import { usageProviderForRuntime } from "../../utils/runtimeUsageProvider";
import { runtimeUsageWindowsLine } from "../machine/runtimeUsageText";
import { useAgentStore } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import type { Machine } from "../../store/machineStore";
import { useMachineStore } from "../../store/machineStore";
import { isMyComputer } from "../layout/sidebarMachineOrder";
import { rackRemaining } from "../../features/computer/computersRackSort";
import { HostedModelChoice, hostedModelPickerShown, initialHostedModel, useHostedRuntimeModels } from "../agent/HostedModelChoice";
import { isMigrationProPlanRequiredError } from "./billing";
import type { MigrationErrorPresentation } from "./errors";
import { parseMigrationTargetRuntimeNotReady } from "./errors";
import { showToast } from "../toastBridge";
import { migrationStartErrorPresentation, migrationTargetLabel } from "./presentation";
import { MigrationErrorContent } from "./MigrationErrorContent";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../ui/NarrowDialog";
import { TargetComputerDetails } from "./TargetComputerDetails";
import type { TargetComputerUsageDetails } from "./TargetComputerDetails";
import { targetComputerDiskLowWarning, targetComputerInfoFacts, targetRowRuntimes, targetRuntimeSignedOut } from "./targetComputerInfo";
import { localRuntimeReasonText, targetReasonText, targetVerdict, useMigrationTargetEligibility } from "./targetEligibility";
import { orderTargets, runtimeFilterIds, runtimeFilterKey, TARGET_GROUPS, targetHasRuntime, targetRunsRuntime, targetRuntimeChoices, targetSortPreference } from "./targetOrder";
import type { TargetGroup, TargetReadiness, TargetSort } from "./targetOrder";
import { TargetComputerList } from "./TargetComputerList";
import { LeaveOutPicker } from "./LeaveOutPicker";
import { useMigrationRunningWorkersLine } from "./migrationRunningWorkers";
import type { LeaveOutCandidate } from "./leaveOut";
import type { TargetOption } from "./TargetComputerList";
import { useLocalComputerIdentity } from "../machine/localComputer/localComputerStore";
import { correlateSelfMachine } from "../machine/localComputer/localComputerLogic";

export interface MigrationStartResponse {
  /** null when an agent on no Computer was placed on the target at once (no migration to follow). */
  migrationRef: string | null;
  state: string;
  sourceMachineId: string | null;
  // null for a move to the cloud.
  targetMachineId: string | null;
  /** `placed_without_source`: the agent had no Computer and is now on the target. */
  outcome?: "placed_without_source";
  deadlines?: Record<string, string>;
  /** #proj-raft-computer:#135: the target's preflight answer, when it was asked (a move with a source). */
  preflight?: { kind: string };
}

/** The target option for the cloud; never a machine id. */
const HOSTED_TARGET_CHOICE = "__cloud__";

export function AgentMigrationDialog({
  entry,
  agent,
  machines,
  sourceMachineId,
  placesWithoutSource: placesWithoutSourceProp = false,
  hostedAvailable = false,
  initialTarget,
  leaveOutCandidates = null,
  onClose,
  onProRequired,
  onStarted,
}: {
  /** What opened it, for its product events (agent_migration_dialog_*). */
  entry: AgentMigrationDialogEntry;
  agent: Agent;
  machines: Machine[];
  sourceMachineId: string | null;
  /** The source cannot bring anything over (its Computer's access was revoked): placed like an agent on no Computer. */
  placesWithoutSource?: boolean;
  /** Offer the cloud as a target (the server's hosted-migration gate; see useHostedMigrationAvailable). */
  hostedAvailable?: boolean;
  /** Preselected target computer (Try Again after a failure); ignored when it is not offered. */
  initialTarget?: string | null;
  /**
   * The last move from this source was over the size limit: offer "Leave out
   * this time" with these paths (migrationLeaveOutCandidates). Null: not offered.
   */
  leaveOutCandidates?: readonly LeaveOutCandidate[] | null;
  onClose: () => void;
  onProRequired: () => void;
  onStarted: (result: MigrationStartResponse) => Promise<void>;
}) {
  const { formatMessage, locale } = useIntl();
  // An agent on no Computer is placed on the target: no files to bring over, and the cloud is
  // not offered (a move to the cloud uploads from a source).
  const placesWithoutSource = sourceMachineId === null || placesWithoutSourceProp;
  // Its running Workers, named (a warning, never a block): the move's stop ends them.
  const runningWorkersLine = useMigrationRunningWorkersLine(agent.id, !placesWithoutSource);
  const offersHosted = hostedAvailable && !placesWithoutSource;
  const serverSlug = useServerStore((state) => state.current?.slug);
  const serverId = useServerStore((state) => state.current?.id);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const { capabilities } = useServerPermissions();
  // This device among the computers given (the same match as the Computers list's).
  const localIdentity = useLocalComputerIdentity();
  const pinnedMachineId = useMemo(
    () => correlateSelfMachine(machines, localIdentity)?.id ?? null,
    [machines, localIdentity],
  );
  // Every computer but the source; the list orders them (groups, then the person's sort).
  const targetComputers = useMemo(() =>
    machines.filter((machine) =>
      machine.id !== sourceMachineId &&
      machine.isComputer === true
    ),
  [machines, sourceMachineId]);
  const targetSort = targetSortPreference.useValue();
  // #wg-agent-migration:#36: the Server's per-target answer (would a move
  // there be refused, and why), read again when a target comes or goes
  // online. No answer from a Server without it: then an offline computer, or
  // one without the agent's runtime, can't be chosen and stays in its group,
  // dimmed, as before.
  const eligibilityState = useMigrationTargetEligibility(
    agent.id,
    targetComputers.map((machine) => `${machine.id}:${machine.status}`).join(","),
  );
  const eligibility = eligibilityState.targets;
  const serverUsage = eligibilityState.usage;
  // The runtime filter ("Only computers with"), the agent's own runtime by
  // default. It holds the entries' keys: runtimes under one name (`pi` and
  // `pi-sdk`, "Pi") are one entry (runtimeFilterKey).
  const agentRuntimeKey = runtimeFilterKey(agent.runtime);
  const [runtimeFilter, setRuntimeFilter] = useState<string[]>([agentRuntimeKey]);
  const runtimeChoices = useMemo(() => targetRuntimeChoices(agent.runtime, targetComputers), [agent.runtime, targetComputers]);
  // Only entries still offered: a runtime whose last computer went away leaves the filter.
  const chosenRuntimes = useMemo(
    () => runtimeFilter.filter((key) => runtimeChoices.some((choice) => choice.runtime === key)),
    [runtimeFilter, runtimeChoices],
  );
  const runtimesAreDefault = chosenRuntimes.length === 1 && chosenRuntimes[0] === agentRuntimeKey;
  // When this tab saw each computer go offline: the rows' "last seen" agrees with the details popover's.
  const offlineObservedAt = useMachineStore((state) => state.computerOfflineObservedAt);
  const shownComputers = useMemo(
    () => {
      const chosen = runtimeFilterIds(runtimeChoices, chosenRuntimes);
      return targetComputers.filter((machine) => targetHasRuntime(machine.runtimes ?? [], chosen));
    },
    [targetComputers, runtimeChoices, chosenRuntimes],
  );
  // What is left of the account the agent runs on, per target computer: the
  // same read, cache (60 s) and visibility rule as the runtime usage badge and
  // the bulk Change model picker. Reads run in parallel and never block the
  // picker; a missing snapshot or a failed read shows nothing.
  const usageProvider = usageProviderForRuntime(agent.runtime);
  const usageMachineKey = targetComputers
    .filter((machine) => canViewMachineRuntimeAccountUsage(machine, currentUserId, capabilities))
    .map((machine) => machine.id)
    .join("\n");
  // The whole read result per computer, not only its snapshot: the info
  // popover shows the computer page's usage card, which reads the state too.
  const [usageByMachine, setUsageByMachine] = useState<Record<string, RuntimeAccountUsageReadResult | "failed">>({});
  useEffect(() => {
    if (!usageProvider || !serverId || !usageMachineKey) return;
    let cancelled = false;
    for (const machineId of usageMachineKey.split("\n")) {
      void runtimeAccountUsageClient.read(serverId, machineId, usageProvider)
        .then((result) => {
          if (cancelled) return;
          setUsageByMachine((current) => ({ ...current, [machineId]: result }));
        })
        .catch(() => {
          if (cancelled) return;
          setUsageByMachine((current) => ({ ...current, [machineId]: "failed" }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [serverId, usageMachineKey, usageProvider]);
  // How many agents each computer already has, as its Computer page counts
  // them; unknown until the agent list has loaded.
  const allAgents = useAgentStore((state) => state.agents);
  const agentsLoading = useAgentStore((state) => state.loading);
  const agentCountByMachine = useMemo(() => {
    if (agentsLoading) return null;
    const counts = new Map<string, number>();
    for (const candidate of allAgents) {
      if (candidate.deletedAt || !candidate.machineId) continue;
      counts.set(candidate.machineId, (counts.get(candidate.machineId) ?? 0) + 1);
    }
    return counts;
  }, [allAgents, agentsLoading]);
  const usageRuntimeName = getRuntimeDisplayName(agent.runtime);
  // #wg-agent-migration:#33: the groups in their order (Your computers, Other
  // people's computers, the cloud, Can't move here), and inside each the
  // person's sort (targetOrder.ts).
  const targetComputerOptions = useMemo<TargetOption[]>(() => {
    const computers = shownComputers.map((machine) => {
      const read = usageByMachine[machine.id];
      // The agent's windows as the Server picked them (#wg-agent-migration:#46);
      // from a Server that sends none, the same pick from this dialog's read.
      const usageAccount = serverUsage?.get(machine.id)?.account
        ?? (read && read !== "failed" && read.snapshot ? agentRuntimeUsageAccount(read.snapshot, { runtime: agent.runtime, model: agent.model }) : null);
      const usage = runtimeUsageWindowsLine(usageAccount, formatMessage, locale);
      const agentCount = agentCountByMachine ? agentCountByMachine.get(machine.id) ?? 0 : null;
      const info = targetComputerInfoFacts(machine, agentCount, formatMessage);
      const diskLow = targetComputerDiskLowWarning(machine, formatMessage);
      const online = machine.status === "online";
      // Whose it is, as the Computers page says it (#wg-agent-migration:#37):
      // the same group (isMyComputer, attached or owned by the viewer), and
      // in the owner slot what ComputerOwnerLabel says (owner v1 #wg-rbac:#32):
      // the owner's name only while it has one, never who attached it, and
      // Public (no owner) for a Computer with none, in either group. The
      // viewer's own owned computers say nothing there.
      const mine = isMyComputer(machine, currentUserId);
      const owner = !machine.ownerUserId
        ? formatMessage({ id: "machine.owner.public" })
        : mine ? null : machine.owner?.displayName || machine.owner?.name || null;
      const reasonContext = {
        runtimeName: usageRuntimeName,
        lastHeartbeat: machine.lastHeartbeat,
        offlineObservedAtMs: offlineObservedAt[machine.id] ?? null,
      };
      // With the Server's answer for it, a target it would refuse moves to
      // Can't move here with its reason; one it only warns about stays and
      // says so. Without one (no answer, or a computer the answer doesn't
      // list yet), the dialog judges it: an offline computer, or one that
      // lacks the agent's runtime (a move keeps it), stays in its group,
      // dimmed, saying so.
      const entry = eligibility?.get(machine.id);
      const verdict = entry ? targetVerdict(entry, online) : null;
      const runtimes = machine.runtimes ?? [];
      const localReason = verdict || !online || targetRunsRuntime(runtimes, agent.runtime)
        ? null
        : localRuntimeReasonText(machine.runtimeDetection?.status === "pending", usageRuntimeName, formatMessage);
      const group: TargetGroup = verdict?.blocked ? "cantMove" : mine ? "mine" : "others";
      // Under Can't move here every row is unavailable: no pin, the names' order.
      const readiness: TargetReadiness = verdict
        ? verdict.blocked ? "unavailable" : verdict.warning ? "warning" : "ready"
        : online && !localReason ? "ready" : "unavailable";
      const reason = verdict?.reason ? targetReasonText(verdict.reason, reasonContext, formatMessage) : localReason;
      const warning = verdict?.warning ? targetReasonText(verdict.warning, reasonContext, formatMessage) : null;
      const option: TargetOption = {
        value: machine.id,
        label: machine.name,
        group,
        ...(machine.id === pinnedMachineId ? { thisDevice: true } : {}),
        ...(owner ? { owner } : {}),
        ...(machine.description?.trim() ? { description: machine.description.trim() } : {}),
        ...(usage ? { usage } : {}),
        runtimes: targetRowRuntimes(runtimes, agent.runtime).map((runtime) => ({ runtime, signedOut: targetRuntimeSignedOut(machine.readiness, runtime) })),
        ...(info.length > 0 ? { info } : {}),
        ...(diskLow ? { diskLow } : {}),
        ...(reason ? { reason } : {}),
        ...(readiness === "warning" ? { warned: true } : {}),
        ...(warning ? { warning } : {}),
        ...(verdict?.blocked || readiness === "unavailable" ? { disabled: true } : {}),
      };
      return {
        option,
        name: machine.name,
        thisDevice: machine.id === pinnedMachineId,
        readiness,
        usageLeft: read && read !== "failed" ? rackRemaining(read) : null,
        agentCount,
      };
    });
    return TARGET_GROUPS.flatMap((group): TargetOption[] => {
      if (group === "cloud") {
        // The cloud takes this agent as it is: listed while the filter keeps the agent's runtime.
        return offersHosted && chosenRuntimes.includes(agentRuntimeKey)
          ? [{ value: HOSTED_TARGET_CHOICE, label: formatMessage({ id: "agent.migration.hosted.option" }), group: "cloud" }]
          : [];
      }
      // Can't move here keeps the computers' names in order, whatever the sort.
      return orderTargets(computers.filter((entry) => entry.option.group === group), group === "cantMove" ? "name" : targetSort)
        .map((entry) => entry.option);
    });
  }, [shownComputers, offersHosted, formatMessage, locale, usageByMachine, agentCountByMachine, currentUserId, pinnedMachineId, usageRuntimeName, eligibility, targetSort, chosenRuntimes, agentRuntimeKey, agent.runtime, agent.model, offlineObservedAt, serverUsage]);
  // What the info popover shows of the usage: only where the badge would read it.
  const usageDetailsFor = useCallback((machineId: string): TargetComputerUsageDetails | null => {
    if (!usageProvider || !serverId || !usageMachineKey.split("\n").includes(machineId)) return null;
    const read = usageByMachine[machineId];
    return {
      runtimeName: usageRuntimeName,
      result: read && read !== "failed" ? read : null,
      loading: read === undefined,
      loadError: read === "failed",
    };
  }, [usageProvider, serverId, usageMachineKey, usageByMachine, usageRuntimeName]);
  // The computers that can be chosen, in the list's order: the default is
  // the first of them. A target that can no longer be chosen (it went
  // offline, the Server would refuse it, the filter hides it) falls back to
  // the first one that can.
  const selectableTargetComputers = useMemo(
    () => targetComputerOptions.filter((option) => option.group !== "cloud" && !option.disabled).map((option) => option.value),
    [targetComputerOptions],
  );
  // The default: the first ready row, in the list's order; a row the Server only warns about when none is.
  const defaultTargetComputer = targetComputerOptions.find((option) => option.group !== "cloud" && !option.disabled && !option.warned)?.value
    ?? selectableTargetComputers[0]
    ?? "";
  // Null until the person picks (or Try Again preselects): the default
  // follows the list only while it is still settling (the usage reads, the
  // agent counts, the Server's answer), then holds, so a row never changes
  // under the person's eyes or hand.
  const [targetComputer, setTargetComputer] = useState<string | null>(initialTarget ?? null);
  const [submitting, setSubmitting] = useState(false);
  // The paths to leave out this time; sent only on a move to another computer.
  const [leaveOut, setLeaveOut] = useState<string[]>([]);
  const [error, setError] = useState<MigrationErrorPresentation | null>(null);
  // #proj-raft-computer:#135: the target the server said the agent could not answer on; the
  // button then reads "Move anyway" for that target, and only a person's click sends the override.
  const [notReady, setNotReady] = useState<{ targetId: string } | null>(null);
  const cloudListed = targetComputerOptions.some((option) => option.group === "cloud");
  const hostedSelected = cloudListed
    && (targetComputer === HOSTED_TARGET_CHOICE || selectableTargetComputers.length === 0);
  const selectedTargetComputer = hostedSelected
    ? HOSTED_TARGET_CHOICE
    : targetComputer && selectableTargetComputers.includes(targetComputer)
      ? targetComputer
      : defaultTargetComputer;
  const listSettled = eligibilityState.loaded
    && agentCountByMachine !== null
    && (!usageProvider || !serverId || usageMachineKey.split("\n").every((machineId) => !machineId || usageByMachine[machineId] !== undefined));
  const choiceHeld = targetComputer === HOSTED_TARGET_CHOICE ? hostedSelected : targetComputer !== null && selectableTargetComputers.includes(targetComputer);
  if (listSettled && selectedTargetComputer && !choiceHeld && targetComputer !== selectedTargetComputer) {
    // The settled default becomes the choice (adjusting state while rendering, as React documents).
    setTargetComputer(selectedTargetComputer);
  }
  // The model the cloud agent starts on, as in the create-agent form: `null` is
  // the provider's default, and nothing is picked where the server decides.
  const hostedModels = useHostedRuntimeModels("antiproton", hostedSelected);
  const [hostedModelPick, setHostedModelPick] = useState<string | null | undefined>(undefined);
  const hostedModelsView = hostedModels.state.kind === "ready" ? hostedModels.state.view : null;
  const hostedModel = hostedModelsView === null || hostedModelsView.locked || !hostedModelPickerShown(hostedModelsView)
    ? null
    : hostedModelPick !== undefined ? hostedModelPick : initialHostedModel(hostedModelsView);
  const sourceComputerName = machines.find((machine) => machine.id === sourceMachineId)?.name;
  const source = migrationTargetLabel(formatMessage, machines, sourceMachineId);
  const targetComputerName = hostedSelected
    ? formatMessage({ id: "agent.migration.hosted.targetName" })
    : machines.find((machine) => machine.id === selectedTargetComputer)?.name;
  const recoveryComputerId = error?.recoveryComputerId;
  const moveAnyway = !hostedSelected && notReady !== null && notReady.targetId === selectedTargetComputer;
  const offersLeaveOut = leaveOutCandidates !== null && !hostedSelected && !placesWithoutSource;

  // Product events (agent_migration_dialog_*): every caller opens the dialog by
  // mounting it (from a click, or a `?move=` link in Delete Account), so being
  // displayed is the opening: recorded once on mount, the ref keeping a
  // re-run of the effect (StrictMode) from sending it twice. The close is
  // recorded by the handlers below, at most once per opening, with the
  // targets on screen then: at mount the machine list and the caller's cloud
  // gate (useHostedMigrationAvailable) may not have loaded yet.
  const eventSession = useRef<AgentMigrationDialogSession | null>(null);
  useEffect(() => {
    if (eventSession.current) return;
    eventSession.current = trackAgentMigrationDialogOpened(entry);
  }, [entry]);
  const closeTargetCount = selectableTargetComputers.length;
  const trackClosed = useCallback((outcome: AgentMigrationDialogOutcome) => {
    trackAgentMigrationDialogClosed(eventSession.current, outcome, error ? "start_error" : "choose_target", {
      targetCount: closeTargetCount,
      cloudOffered: offersHosted,
    });
  }, [error, closeTargetCount, offersHosted]);
  const dismiss = useCallback(() => {
    trackClosed("dismissed");
    onClose();
  }, [trackClosed, onClose]);

  const handleTargetComputerChange = useCallback((value: string) => setTargetComputer(value), []);
  // A new order or filter never changes the choice by itself: the default in view becomes the person's.
  const keepChoice = useCallback(() => {
    if (selectedTargetComputer) setTargetComputer(selectedTargetComputer);
  }, [selectedTargetComputer]);
  const handleTargetSortChange = useCallback((sort: TargetSort) => {
    keepChoice();
    targetSortPreference.write(sort);
  }, [keepChoice]);
  const handleRuntimeFilterChange = useCallback((runtimes: string[]) => {
    keepChoice();
    setRuntimeFilter(runtimes);
  }, [keepChoice]);
  const resetRuntimeFilter = useCallback(() => {
    keepChoice();
    setRuntimeFilter([agentRuntimeKey]);
  }, [keepChoice, agentRuntimeKey]);
  const showAllRuntimes = useCallback(() => {
    keepChoice();
    setRuntimeFilter(runtimeChoices.map((choice) => choice.runtime));
  }, [keepChoice, runtimeChoices]);
  const renderTargetDetails = useCallback((option: TargetOption) => {
    const machine = targetComputers.find((candidate) => candidate.id === option.value);
    if (!machine) return null;
    const agentCount = agentCountByMachine ? agentCountByMachine.get(machine.id) ?? 0 : null;
    return <TargetComputerDetails machine={machine} usage={usageDetailsFor(machine.id)} agentCount={agentCount} />;
  }, [targetComputers, usageDetailsFor, agentCountByMachine]);
  // Recovery happens on the Computers page, inside Raft: an in-app link in
  // this tab (no ↗, no new tab; raft-design navigation.md "Links that leave
  // Raft"), rendered as the raft-ui TextLink. Following it closes the dialog.
  const recoveryComputersHref = serverSlug
    ? `/s/${serverSlug}/${recoveryComputerId ? `computer/${recoveryComputerId}` : "computers"}`
    : null;
  const recoveryComputersLabel = formatMessage({
    id: recoveryComputerId
      ? "agent.migration.error.openComputerSettings"
      : "agent.migration.error.openComputers",
  });

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedTargetComputer) return;
    // What was sent is the choice from now on: a list that reorders after a refusal keeps it (and its Move anyway).
    setTargetComputer(selectedTargetComputer);
    setSubmitting(true);
    setError(null);
    try {
      // `preflight: "v1"`: this dialog reads TARGET_RUNTIME_NOT_READY and offers "Move anyway".
      const { data } = await api.post<MigrationStartResponse>(`/agents/${agent.id}/migrate`, hostedSelected
        ? { target: { kind: "hosted", ...(hostedModel ? { hostedModel } : {}) } }
        : {
            targetComputer: selectedTargetComputer,
            preflight: "v1",
            ...(moveAnyway ? { preflightOverride: true } : {}),
            ...(offersLeaveOut && leaveOut.length > 0 ? { leaveOut } : {}),
          });
      // The request was accepted: recorded before the caller's follow-up, which may close the dialog or fail.
      trackClosed(data.outcome === "placed_without_source" ? "placed" : "started");
      if (data.preflight?.kind === "unverified" && targetComputerName) {
        // Not a refusal: said, so a silent agent after the move has an explanation.
        showToast({
          title: formatMessage({ id: "agent.migration.preflightUnverified" }, {
            runtime: getRuntimeDisplayName(agent.runtime),
            computer: targetComputerName,
          }),
          type: "info",
        });
      }
      await onStarted(data);
    } catch (err: unknown) {
      if (isMigrationProPlanRequiredError(err)) {
        trackClosed("pro_required");
        onProRequired();
        return;
      }
      const details = (err as { response?: { data?: { code?: string; details?: unknown } } } | null)?.response?.data;
      // By the data: details that parse as a target runtime not ready (TARGET_RUNTIME_NOT_READY only names it).
      const refused = parseMigrationTargetRuntimeNotReady(details?.details);
      setNotReady(refused && !hostedSelected ? { targetId: selectedTargetComputer } : null);
      setError(migrationStartErrorPresentation(err, formatMessage, {
        sourceComputerName,
        targetComputerName,
        sourceComputerId: sourceMachineId,
        targetComputerId: hostedSelected ? null : selectedTargetComputer,
      }));
    } finally {
      setSubmitting(false);
    }
  }

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !submitting) dismiss();
  }, [dismiss, submitting]);
  // The Computers link navigates in place; a modified click opens it in a new
  // tab and keeps this dialog (and the chosen target) open.
  const closeOnPlainClick = useCallback((event: ReactMouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    dismiss();
  }, [dismiss]);

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      {/* Size follows the viewport: width about a third of it (28–40rem), both
          axes capped at 90% with a 16–32px gutter, no fixed height. raft-ui's
          DialogBody scrolls and the header/footer stay pinned when it overflows. */}
      <NarrowDialogContent
        narrow="sheet"
        className="w-[calc(100%_-_2*clamp(16px,3vw,32px))] max-w-[min(90vw,clamp(28rem,32vw,40rem))] max-h-[min(90dvh,calc(100dvh_-_2*clamp(16px,3vh,32px)))]"
        aria-busy={submitting}
        title={formatMessage({ id: offersHosted ? "agent.migration.hosted.dialogTitle" : "agent.detail.moveToAnotherComputer" })}
        closeLabel={formatMessage({ id: "common.close" })}
        closeDisabled={submitting}
        header={null}
      >
        <form onSubmit={handleSubmit} className="contents">
          {/* The head sits inside the form here; the phone's own head replaces it. */}
          <DialogActions as={DialogHeader}>
            <DialogTitle>
              {formatMessage({ id: offersHosted ? "agent.migration.hosted.dialogTitle" : "agent.detail.moveToAnotherComputer" })}
            </DialogTitle>
            <DialogClose disabled={submitting} aria-label={formatMessage({ id: "common.close" })} />
          </DialogActions>
          <DialogBody className="grid gap-4">
            <Field>
              <FieldLabel id="agent-migration-target-computer-label">
                {formatMessage({ id: offersHosted ? "agent.migration.hosted.targetLabel" : "agent.detail.targetComputer" })}
              </FieldLabel>
              {/* Always open, for any number of targets: the rows, their lines and
                  each computer's info button (see TargetComputerList). */}
              <TargetComputerList
                options={targetComputerOptions}
                value={selectedTargetComputer}
                onValueChange={handleTargetComputerChange}
                disabled={submitting}
                labelledBy="agent-migration-target-computer-label"
                renderDetails={renderTargetDetails}
                sort={targetSort}
                onSortChange={handleTargetSortChange}
                runtimeChoices={runtimeChoices}
                runtimes={chosenRuntimes}
                onRuntimesChange={handleRuntimeFilterChange}
                runtimesAreDefault={runtimesAreDefault}
                onRuntimesReset={resetRuntimeFilter}
                onRuntimesShowAll={showAllRuntimes}
                hasTargets={targetComputers.length > 0 || offersHosted}
                hiddenByRuntime={targetComputers.length - shownComputers.length}
                agentName={agent.displayName || agent.name}
                agentRuntime={agent.runtime}
              />
            </Field>
            {hostedSelected && hostedModelPickerShown(hostedModelsView) ? (
              <Field>
                <FieldLabel>{formatMessage({ id: "agent.detail.hostedModel.title" })}</FieldLabel>
                <HostedModelChoice
                  state={hostedModels.state}
                  value={hostedModel}
                  onChange={setHostedModelPick}
                  onReload={hostedModels.reload}
                  testId="agent-migration-hosted-model"
                />
              </Field>
            ) : null}
            {offersLeaveOut && leaveOutCandidates ? (
              <LeaveOutPicker
                candidates={leaveOutCandidates}
                sourceName={source}
                value={leaveOut}
                onValueChange={setLeaveOut}
                disabled={submitting}
              />
            ) : null}
            {/* The one choice first; what happens next follows as the dialog's body text. */}
            {hostedSelected ? (
              // Said before starting: the move to the cloud is final once confirmed.
              <ul className="list-disc stack-y-2 pl-5" data-testid="agent-migration-hosted-notes">
                <li>{formatMessage({ id: "agent.migration.hosted.noteStopped" }, { source })}</li>
                <li>{formatMessage({ id: "agent.migration.hosted.noteFiles" }, { source })}</li>
                <li>{formatMessage({ id: "agent.migration.hosted.noteSession" })}</li>
                <li>{formatMessage({ id: "agent.migration.hosted.noteGithub" })}</li>
                <li>{formatMessage({ id: "agent.migration.hosted.noteFinal" })}</li>
              </ul>
            ) : placesWithoutSource ? (
              <p data-testid="agent-migration-place-note">
                {formatMessage({ id: sourceMachineId === null ? "agent.migration.placeWithoutSourceNote" : "agent.migration.placeFromRevokedComputerNote" })}
              </p>
            ) : (
              <div className="stack-y-2">
                <p>{formatMessage({ id: "agent.detail.migrationModeStopBeforeExport" })}</p>
                <p>{formatMessage({ id: "agent.detail.migrationSessionResetDetailed" })}</p>
              </div>
            )}
            {runningWorkersLine && !placesWithoutSource ? (
              <Banner status="warning" size="sm" data-testid="agent-migration-running-workers">
                {runningWorkersLine}
              </Banner>
            ) : null}
            {error ? (
              <Banner status="warning" size="sm" role="alert">
                <MigrationErrorContent presentation={error} />
              </Banner>
            ) : null}
            {error?.recovery === "open_computers_and_retry" && recoveryComputersHref ? (
              <TextLink
                render={<Link to={recoveryComputersHref} onClick={closeOnPlainClick} aria-label={recoveryComputersLabel} />}
                className="w-fit text-callout"
              >
                {recoveryComputersLabel}
              </TextLink>
            ) : null}
          </DialogBody>
          <DialogActions as={DialogFooter}>
            <Button variant="ghost" size="lg"
              type="button"
              onClick={dismiss}
              disabled={submitting}
            >
              {formatMessage({ id: "agent.detail.cancel" })}
            </Button>
            <DialogCommit>
              {(inHead) => (
                // Orange (DS button.md "Which color"): moving pauses the agent
                // but can be undone by moving it back, as Restart and Reset.
                <Button variant="warning" size={inHead ? "md" : "lg"}
                  type="submit"
                  disabled={submitting || !selectedTargetComputer || (hostedSelected && hostedModels.state.kind === "loading")}
                >
                  {submitting
                    ? formatMessage({ id: "agent.detail.starting" })
                    : moveAnyway
                      ? formatMessage({ id: "agent.migration.moveAnyway" })
                    : error?.recovery === "open_computers_and_retry"
                      ? formatMessage({ id: "agent.migration.error.tryAgain" })
                      : hostedSelected
                        ? formatMessage({ id: "agent.migration.hosted.start" })
                        : formatMessage({ id: offersHosted ? "agent.detail.startMigration" : "agent.migration.moveConfirm" })}
                </Button>
              )}
            </DialogCommit>
          </DialogActions>
        </form>
      </NarrowDialogContent>
    </Dialog>
  );
}
