import { Badge, Button, TextLink } from "@botiverse/raft-ui";
import type { BadgeProps } from "@botiverse/raft-ui";
import Tooltip from "../../components/ui/Tooltip";
import { AgentToolStuckNotice, visibleToolStuck } from "../../components/agent/AgentToolStuckNotice";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import type { AgentActivity, AgentRuntimeErrorState } from "@botiverse/raft-shared";
import { formatRelativeTime } from "../../utils/relativeTime";
import { externalSetupNeedsSignIn, useAgentDisplayState, useAgentCurrentActivityState, useAgentStore } from "../../store/agentStore";
import { formatReadiness, readinessBody, readinessHolds, readinessLight } from "../../utils/readinessCopy";
import type { Agent, ExternalAgentStatus } from "../../store/agentStore";
import { agentNeedsManualRestart, credentialInvalidReasonOf, formatActivityText, formatAgentAttentionParts, formatAgentBlockedText, formatCredentialInvalidText, formatRunningWorkersText, formatSpawnFailureDetail, raftCredentialRefusedOf } from "../../utils/activity";
import { showToast } from "../../components/toastBridge";
import { useAgentStatusCredential } from "./useAgentStatusCredential";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useOpenAgentComputer } from "../../components/agent/useOpenAgentComputer";
import { useAgentRuntimeSignInNeeded } from "../../components/agent/useAgentRuntimeSignInNeeded";
import { useAgentRuntimeRetired } from "../../components/agent/useAgentRuntimeRetired";
import { AgentRuntimeRetiredNotice } from "../../components/agent/AgentRuntimeRetiredNotice";
import { useAgentDeliveryHold } from "../../components/agent/useAgentDeliveryHold";
import StatusDot from "../../components/ui/StatusDot";
import { AgentComputerRevokedNote } from "./AgentComputerRevokedNote";
import { AgentComputerFeatureAdvisoryBadge, AgentComputerFeatureBlockedBadge } from "./AgentComputerFeatureStatus";
import { SHRINKING_STATUS_CHIP_CLASS_NAME } from "./statusRowClassNames";
import type { StatusDotPresence } from "../../components/ui/StatusDot";

// DS StatusChip presence washes: online lime, busy yellow, error orange, offline stone.
const PRESENCE_CHIP_VARIANT = {
  online: "success",
  thinking: "busy",
  working: "busy",
  error: "warning",
  offline: "muted",
} as const satisfies Record<AgentActivity, BadgeProps["variant"]>;

/**
 * #proj-raft-computer:#48: the agent's provider credential is invalid (its
 * own error, or another agent's on the same sign-in), read from typed data
 * by `credentialInvalidReasonOf`. The badge names the reason instead of
 * Online / "Error: <runtime text>". Its Retry is not only for this: the badge
 * offers it to whoever may restart the agent whenever the agent cannot run
 * until someone does (`agentNeedsManualRestart`).
 */
export interface AgentCredentialInvalidInput {
  runtime: string;
  model?: string | null;
  lastRuntimeError?: Pick<AgentRuntimeErrorState, "message" | "errorClass" | "requiredAction"> | null;
  /**
   * The manual restart (`resetAgent(id, "restart")`): the server lifts its
   * wake block and the daemon releases the hold. Absent when the viewer may
   * not restart this agent (or it is deleted): no Retry, whatever the state.
   */
  onRetry?: () => Promise<void>;
}

// Isolated status badge — subscribes to activity for this agent only.
export function AgentStatusBadge({ agentId, showDetail, fallbackStatus, externalStatus, onStop, credentialAgent, canRestart = false, onOpenModelSettings }: {
  agentId: string;
  showDetail: boolean;
  fallbackStatus?: Agent["status"];
  externalStatus?: ExternalAgentStatus | null;
  onStop?: () => void;
  /** #proj-raft-computer:#48: the agent record whose credential state the badge reads; none, no reason. */
  credentialAgent?: Pick<Agent, "id" | "runtime" | "model" | "lastRuntimeError" | "deletedAt">;
  /**
   * Whoever may restart this agent now (the reset route's
   * `controlAgentRuntime`, and its Computer online, as for the menu's
   * Restart): Retry, while the agent cannot run until someone restarts it.
   */
  canRestart?: boolean;
  /**
   * Opens the agent's model setting (the profile's runtime editor), for
   * whoever may change it: Change model, while a start failed because the
   * runtime cannot use the agent's model (`model_unsupported`) or the context
   * no longer fits it (`session_needs_reset`).
   */
  onOpenModelSettings?: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const rawDisplayState = useAgentDisplayState(agentId, fallbackStatus ? { status: fallbackStatus } : undefined);
  const activityState = useAgentCurrentActivityState(agentId);
  const agentName = useAgentStore((state) => {
    const found = state.agents.find((candidate) => candidate.id === agentId);
    return found ? found.displayName ?? found.name : "";
  });
  const { options: timeOptions } = useTimeFormatter();
  const credential = useAgentStatusCredential(credentialAgent, canRestart);
  const [retrying, setRetrying] = useState(false);
  const onRetry = credential?.onRetry;
  const retry = useCallback(async () => {
    if (!onRetry) return;
    setRetrying(true);
    try {
      await onRetry();
    } catch {
      showToast({ title: formatMessage({ id: "agent.reset.failed" }), type: "error" });
    } finally {
      setRetrying(false);
    }
  }, [formatMessage, onRetry]);
  const { open: openComputer } = useOpenAgentComputer(agentId);
  // #proj-raft-computer:#68: the server's composed readiness (already trimmed for this viewer).
  const readiness = useAgentStore((state) => state.agents.find((agent) => agent.id === agentId)?.readiness);
  // task #1123 + #triage:#655: a failed start carries a typed reason (from live
  // activity, or before activity loads from `rawDisplayState.attention.spawnFailure`);
  // pick catalog copy by reason and let it stand in for the daemon's detail.
  const spawnFailure = rawDisplayState.activityDetailKind === "runtime_unavailable"
    ? (activityState?.spawnFailure
      ?? (rawDisplayState.attention?.kind === "start_failure" ? rawDisplayState.attention.spawnFailure : undefined))
    : undefined;
  const spawnFailureText = formatSpawnFailureDetail(formatMessage, spawnFailure, rawDisplayState.activityDetail ?? "", timeOptions);
  const displayState = spawnFailureText
    ? { ...rawDisplayState, activityDetail: spawnFailureText }
    : rawDisplayState;
  // #triage:#494: a start waiting for the runtime's sign-in names it ("Sign-in
  // needed for Kimi Code") on the error light, the sentence on hover, as the
  // sidebar, the member list and the DM's header do.
  const runtimeSignIn = useAgentRuntimeSignInNeeded(agentId, rawDisplayState);
  // A retired runtime: the server refuses its starts. The chip names the
  // runtime ("Kimi CLI is no longer supported") with the sentence on hover; the detailed
  // badge adds the sentence and Change runtime under it.
  const runtimeRetired = useAgentRuntimeRetired(agentId, rawDisplayState);
  // The daemon holds the agent's deliveries (a current daemon says so on
  // every frame): it can't respond, whatever its activity, and every member
  // sees why, so whoever mentions it knows at once.
  const heldView = useAgentDeliveryHold(agentId, rawDisplayState);
  const deliveryHold = heldView?.hold ?? null;
  const deliveryHoldText = heldView?.text ?? null;

  // External agents: presence = credential seen within the online window
  // (same rule as every other agent dot); managers also see setup state.
  // While seen with a non-idle activity (thinking/working/error from forwarded
  // activity events) the badge renders exactly like a managed agent's.
  const externalActivityShown = displayState.isExternal && displayState.isOnline && displayState.activity !== "online";
  if (displayState.isExternal && !externalActivityShown) {
    const setupState = externalStatus?.setupState;
    const lastSeenRelative = !displayState.isOnline
      ? formatRelativeTime(displayState.lastSeenAt, intl.locale)
      : null;
    // Not signed in yet is something a person must do (status.md "needs
    // attention"): the error light, and the step for whoever can take it (Jasper).
    const needsSetup = externalSetupNeedsSignIn(setupState);
    const activityPresence: StatusDotPresence = displayState.isOnline
      ? "online"
      : needsSetup
        ? "error"
        : "external";
    const chipVariant: BadgeProps["variant"] = displayState.isOnline
      ? "success"
      : needsSetup
        ? "warning"
        : "information";
    let externalText = formatMessage({ id: "agent.detail.external" });
    let externalTooltip: string | null = null;
    if (showDetail && needsSetup) {
      externalText = formatMessage({ id: "agent.detail.externalSetUp" });
      externalTooltip = formatMessage({ id: "agent.detail.externalSetUpLong" }, { name: agentName });
    } else if (displayState.isOnline) {
      externalText = formatMessage({ id: "agent.detail.externalOnline" });
    } else if (lastSeenRelative) {
      externalText = formatMessage({ id: "agent.detail.externalLastActive" }, { time: lastSeenRelative });
    } else if (showDetail && (setupState === "credential_minted" || setupState === "connected")) {
      externalText = formatMessage({ id: "agent.detail.externalNoRaftActivity" });
    } else if (showDetail && externalStatus) {
      externalText = formatMessage({ id: "agent.detail.externalNotConfigured" });
    }
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <Badge appearance="soft" variant={chipVariant} className="max-w-full">
          <StatusDot presence={activityPresence} className="shrink-0" />
          <Tooltip content={externalTooltip ?? externalText}><span className="min-w-0 truncate">
            {externalText}
          </span></Tooltip>
        </Badge>
      </div>
    );
  }

  // #proj-raft-computer:#68: when the agent can't work now, the chip reads the
  // first broken link of its readiness: what is stuck, whose problem it is and
  // who fixes it (a viewer who may not see the reason gets the generic
  // sentence). A Computer the live status shows offline, too old or revoked
  // keeps its own chip (its link and button; the live status is fresher than
  // the list). Without readiness (an older server) the old paths below decide.
  if (readinessHolds(readiness) && !displayState.blocked) {
    if (readiness.primary?.code === "computer_feature_too_old") {
      return (
        <AgentComputerFeatureBlockedBadge
          agentId={agentId}
          readiness={readiness}
          runtimeId={credentialAgent?.runtime}
          showDetail={showDetail}
          onOpenModelSettings={onOpenModelSettings}
          onOpenComputer={openComputer ?? undefined}
        />
      );
    }
    const copy = formatReadiness(formatMessage, readiness, credentialAgent?.runtime, true);
    // Restarting / updating: yellow (in progress); a limit wait or a block: orange; Computer offline: stone.
    const light = readinessLight(readiness);
    const body = readinessBody(formatMessage, copy);
    const tooltip = copy.scope ? formatMessage({ id: "readiness.scoped" }, { scope: copy.scope, text: body }) : body;
    const readinessRetry = !!onRetry && (
      readiness.primary?.code === "verification_required"
      || readiness.primary?.code === "quota_exhausted"
    );
    const readinessChangeModel = showDetail && !!onOpenModelSettings && readiness.primary?.code === "model_unavailable";
    // The row is the chip and one action, the one most likely to get the
    // agent working again (Kirby, #triage:01ad51b6): Retry, or Change model
    // for a model the runtime no longer offers. A help link (verification_required's
    // Anthropic verification portal: verify first, then Retry) goes on the
    // line below, at the end of the sentence, where it does not crowd Retry
    // off a phone-wide card.
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2" data-testid="agent-status-row">
          <Badge
            appearance="soft"
            variant={light.variant}
            className={`${BLOCKED_STATUS_CHIP_CLASS_NAME} ${SHRINKING_STATUS_CHIP_CLASS_NAME}`}
            data-testid="agent-status-chip"
            data-readiness-code={readiness.primary?.code}
          >
            <StatusDot presence={light.presence} className="shrink-0" />
            <Tooltip content={tooltip}><span className="min-w-0 break-words">{copy.title}</span></Tooltip>
          </Badge>
          {readinessChangeModel && (
            <Button variant="default" size="compact" onClick={onOpenModelSettings} data-testid="agent-status-change-model">
              {formatMessage({ id: "agent.status.changeModel" })}
            </Button>
          )}
          {readinessRetry && (
            <Button variant="default" size="compact" loading={retrying} loadingLabel={formatMessage({ id: "agent.reset.loading" })} onClick={retry} data-testid="agent-status-retry">
              {formatMessage({ id: "agent.status.retry" })}
            </Button>
          )}
        </div>
        {showDetail && (
          <span className="min-w-0 text-callout text-foreground-muted" data-testid="agent-readiness-detail">
            {tooltip}
            {copy.link && (
              <>
                {" "}
                <TextLink
                  render={<a href={copy.link.href} target="_blank" rel="noopener noreferrer" aria-label={copy.link.text} />}
                  data-testid="agent-readiness-link"
                >
                  {copy.link.text}
                </TextLink>
              </>
            )}
          </span>
        )}
      </div>
    );
  }

  const credentialReason = credential && !displayState.blocked && !displayState.likelyOnline
    ? credentialInvalidReasonOf({
      activity: displayState.activity,
      activityDetail: displayState.activityDetail,
      activityDetailKind: displayState.activityDetailKind,
      credentialHold: activityState?.credentialHold,
      lastRuntimeError: credential.lastRuntimeError,
    }) ?? (deliveryHold?.reason === "credential_invalid" ? deliveryHold.detail ?? null : null)
    : null;
  // #proj-o11y:#47: its Raft credential is refused and its Computer could not
  // get it a new one: it cannot reach Raft until it is restarted. Every
  // member sees it (as a delivery hold), the error light, Retry for whoever
  // may restart it.
  const raftCredentialRefused = !credentialReason && !deliveryHold && !displayState.blocked && !displayState.likelyOnline
    && raftCredentialRefusedOf({
      activity: displayState.activity,
      activityDetailKind: displayState.activityDetailKind,
      raftCredentialHold: activityState?.raftCredentialHold,
    });
  // Held or not, it cannot run until someone acts: the error light. The
  // reason is a detail of the error, for its managers only (DS presence:
  // "Error, or Error and the reason"); a delivery hold's reason is shown to
  // every member on the detailed badge, the compact one says "Can't respond".
  const chipActivity: AgentActivity = credentialReason || runtimeSignIn || deliveryHold || raftCredentialRefused ? "error" : displayState.activity;
  // Online, its Workers working: busy yellow, "Working through a Worker" (nothing above holds it).
  const workersBusy = !runtimeRetired && chipActivity === "online" && !displayState.blocked && !displayState.likelyOnline
    && (displayState.runningWorkers ?? 0) > 0;
  const startFailureAttention = !runtimeRetired && !(runtimeSignIn && !credentialReason) && !deliveryHoldText
    && !credentialReason && !displayState.blocked && !displayState.likelyOnline && !workersBusy
    && displayState.attention?.kind === "start_failure"
    ? formatAgentAttentionParts(formatMessage, displayState.attention, displayState.activityDetail)
    : null;
  const activityText = runtimeRetired
    ? runtimeRetired.fullText
    : runtimeSignIn && !credentialReason
    ? runtimeSignIn.fullText
    : deliveryHoldText
    ? (showDetail ? deliveryHoldText : formatMessage({ id: "agent.status.cantRespondShort" }))
    : credentialReason
    ? (showDetail
      ? formatCredentialInvalidText(formatMessage, credentialReason, credential!)
      : formatActivityText(formatMessage, "error", ""))
    : raftCredentialRefused
    ? formatMessage({ id: showDetail ? "agent.status.raftCredentialRefused.detail" : "agent.status.raftCredentialRefused" })
    : displayState.blocked
    ? formatAgentBlockedText(formatMessage, displayState.blocked)
    : displayState.likelyOnline
    ? formatMessage({ id: "activity.status.likelyOnline" })
    : workersBusy
    ? formatRunningWorkersText(formatMessage, displayState.runningWorkers!, displayState.runningWorkersPresenceOnly === true)
    : startFailureAttention
    ? startFailureAttention.short
    : showDetail
    ? formatActivityText(
      formatMessage,
      displayState.activity,
      displayState.activityDetail,
      displayState.activityDetailKind,
      displayState.activityErrorCode,
    )
    // #wg-rbac:#57: the code's title is catalog copy for every viewer; the detail is not.
    : formatActivityText(formatMessage, displayState.activity, "", undefined, displayState.activityErrorCode);
  // Revoked Computer access (reconciler step 15) is a sentence: on a narrow
  // (phone) profile the chip wraps its text instead of cutting it.
  const blocked = displayState.blocked === "computer_access_revoked" || displayState.blocked === "runtime_retired";
  // #proj-runtime:#121: while a warm session is still live, model_unavailable
  // is advisory: the chip stays green/working, the owner-only sentence goes
  // on its own line below, and Change model is the row's action.
  // A retired runtime or revoked Computer shows its own notice instead.
  const modelAdvisory = showDetail && !runtimeRetired && !displayState.blocked && readiness?.state === "advisory" && readiness.primary?.code === "model_unavailable"
    ? formatReadiness(formatMessage, readiness, credentialAgent?.runtime, true)
    : null;
  // #proj-runtime:#150: advisory computer_feature_too_old (Antigravity explicit
  // model on Computer < 1.25.8, or live warm Built-in session): chip stays as is,
  // sentence sits below, and Upgrade Computer is offered only when one-click +
  // control + target >= minVersion. Suppressed whenever live state blocks the
  // agent (e.g. computer_too_old floor or computer_offline; Tenny / Archer #5).
  const computerFeatureAdvisory = showDetail && !runtimeRetired && !displayState.blocked
    && readiness?.state === "advisory" && readiness.primary?.code === "computer_feature_too_old"
    ? readiness
    : null;
  // The row shows one action: the one most likely to get the agent working
  // again (Kirby, #triage:01ad51b6). Reconciler step 12: the runtime cannot
  // use the agent's model, so Change model, not Retry, even where a restart
  // is allowed (the server lifts the pause on the change). A context too
  // large for the model (`session_needs_reset`) gets Change model too: a
  // model with a larger context is one way out (Reset session & restart, in
  // the menu, is the other; it has no Retry, a restart resumes the same
  // session). So does a live session's model the runtime no longer offers
  // (the advisory), unless a restart is needed. Every other state that needs a restart: Retry. Change model
  // opens the agent's runtime editor directly (`onOpenModelSettings`).
  const needsRestart = agentNeedsManualRestart({
    activity: displayState.activity,
    activityDetailKind: displayState.activityDetailKind,
    credentialReason,
    raftCredentialRefused,
    deliveryHold,
    spawnFailureReason: spawnFailure?.reason,
    spawnFailurePaused: spawnFailure?.autoRestartPaused,
    runtimeErrorClass: credential?.lastRuntimeError?.errorClass,
    isExternal: displayState.isExternal,
    blocked: displayState.blocked,
    likelyOnline: displayState.likelyOnline,
  });
  // Ranked: a model the runtime refuses at start or a context too large for
  // it (Change model), then a needed restart (Retry: it is what releases a
  // credential or quota hold), then the advisory's Change model.
  const showChangeModel = showDetail && !!onOpenModelSettings
    && (spawnFailure?.reason === "model_unsupported" || spawnFailure?.reason === "session_needs_reset" || (!!modelAdvisory && !(onRetry && needsRestart)));
  const showRetry = !showChangeModel && !!onRetry && needsRestart;
  // task #1116: when the daemon reports deliveries the runtime never consumed,
  // surface the typed counts (ids/classes only) in a truncating sibling so a
  // human can see the observation without opening the trajectory log.
  const deliveryConsumption = showDetail && displayState.activityDetailKind === "delivery_unconsumed"
    ? activityState?.deliveryConsumption
    : undefined;
  const wakeCrashLoop = showDetail && displayState.activityDetailKind === "wake_crash_loop_blocked"
    ? activityState?.wakeCrashLoop
    : undefined;
  const deliveryConsumptionText = deliveryConsumption
    ? formatMessage(
      { id: "activity.status.deliveryUnconsumedDetail" },
      {
        count: deliveryConsumption.unconsumedDeliveries,
        episode: deliveryConsumption.episode,
        path: deliveryConsumption.lastDeliveryPath ?? "unknown",
      },
    )
    : wakeCrashLoop
      ? formatMessage(
        { id: "activity.status.wakeCrashLoopBlockedDetail" },
        {
          count: wakeCrashLoop.earlyExitCount,
          episode: wakeCrashLoop.episode,
          exitKind: wakeCrashLoop.lastExitKind ?? "unknown",
          signal: wakeCrashLoop.lastSignal ? ` ${wakeCrashLoop.lastSignal}` : "",
        },
      )
      : null;
  // Computer offline (#triage:#206) or Computer update required: the chip
  // itself opens that Computer (raft-design identity-and-presence, An agent
  // on an offline computer), where the steps are.
  const computerChip = displayState.blocked === "computer_offline" ? "offline" : displayState.blocked === "computer_too_old" ? "too-old" : null;
  const chipRender = computerChip && openComputer
    ? <button type="button" onClick={openComputer} className="outline-none focus-visible:shadow-focus" data-testid={`agent-status-computer-${computerChip}`} />
    : undefined;
  const statusRowLeading = (
    <>
      <Badge appearance="soft" variant={workersBusy ? "busy" : PRESENCE_CHIP_VARIANT[chipActivity]} className={blocked ? `${BLOCKED_STATUS_CHIP_CLASS_NAME} ${SHRINKING_STATUS_CHIP_CLASS_NAME}` : `max-w-full ${SHRINKING_STATUS_CHIP_CLASS_NAME}`} data-testid="agent-status-chip" data-credential-reason={credentialReason ?? (raftCredentialRefused ? "raft_credential_refused" : undefined)} data-delivery-hold={deliveryHold?.reason} render={chipRender}>
        <StatusDot activity={chipActivity} runningWorkers={workersBusy ? displayState.runningWorkers : undefined} className="shrink-0" />
        <Tooltip content={runtimeRetired?.detail ?? (runtimeSignIn && !credentialReason ? runtimeSignIn.detail : deliveryHoldText ?? (startFailureAttention?.detail || activityText))}><span className={blocked ? "min-w-0 break-words" : "min-w-0 truncate"}>
          {activityText}
        </span></Tooltip>
      </Badge>
      {deliveryConsumptionText && (
        <Tooltip content={deliveryConsumptionText}><span className="min-w-0 truncate font-mono text-mono-meta text-foreground-hint">
          {deliveryConsumptionText}
        </span></Tooltip>
      )}
      {/* The chip's action is an outline Button at size="compact" (Button ›
          Status-line actions);
          while the restart runs, Retry shows the Button's spinner. */}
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
      {showRetry && (
        <Button
          variant="default"
          size="compact"
          loading={retrying}
          loadingLabel={formatMessage({ id: "agent.reset.loading" })}
          onClick={retry}
          data-testid="agent-status-retry"
        >
          {formatMessage({ id: "agent.status.retry" })}
        </Button>
      )}
    </>
  );
  const statusRow = (
    // One line: the chip, then its action (Retry, Change model, or Upgrade Computer)
    // right after it, never cut or wrapped (#triage:#693). The chip gives up
    // the width instead: raft-ui Badge is shrink-0, so it is let shrink here,
    // a long chip ends in "…" (full text in its tooltip) and a blocked chip
    // wraps its text.
    <div className="flex min-w-0 items-center gap-2" data-testid="agent-status-row">
      {statusRowLeading}
    </div>
  );
  // The stuck notice is not a private surface: every member sees it (Guests
  // never receive the stuck signal), as in a
  // DM's status line and the App; its Stop shows only for whoever may stop
  // the turn (`onStop`). Stop Current Turn lives only here (artin, 2026-11-03,
  // #proj-raft-ui:#191).
  // #603: on the agent's page, when and why its Computer was revoked and both ways back.
  if (runtimeRetired && showDetail) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        {statusRow}
        <AgentRuntimeRetiredNotice agentId={agentId} onChangeRuntime={onOpenModelSettings} />
      </div>
    );
  }
  if (blocked && showDetail) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        {statusRow}
        <AgentComputerRevokedNote agentId={agentId} />
      </div>
    );
  }
  const toolStuck = visibleToolStuck(activityState?.toolStuck, displayState);
  const startFailureDetail = showDetail && startFailureAttention?.detail ? startFailureAttention.detail : null;
  if (computerFeatureAdvisory) {
    const belowStatusRow = (startFailureDetail || toolStuck) ? (
      <>
        {startFailureDetail && (
          <span className="min-w-0 text-callout text-foreground-secondary" data-testid="agent-start-failure-detail">
            {startFailureDetail}
          </span>
        )}
        {toolStuck && <AgentToolStuckNotice toolStuck={toolStuck} onStop={onStop} />}
      </>
    ) : undefined;
    return (
      <AgentComputerFeatureAdvisoryBadge
        agentId={agentId}
        readiness={computerFeatureAdvisory}
        runtimeId={credentialAgent?.runtime}
        rowHasExistingAction={showChangeModel || showRetry}
        statusRowLeading={statusRowLeading}
        belowStatusRow={belowStatusRow}
        onOpenComputer={openComputer ?? undefined}
      />
    );
  }
  if (!toolStuck && !modelAdvisory && !startFailureDetail) return statusRow;
  // task #25: stuck on one tool call — its own line under the status chip, so
  // the chip never truncates it; with the way out for whoever can stop the agent.
  // #proj-runtime:#121: the model advisory's sentence (its Change model is in the row);
  // a failed start shows its short title in the chip and the full sentence below.
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {statusRow}
      {startFailureDetail && (
        <span className="min-w-0 text-callout text-foreground-secondary" data-testid="agent-start-failure-detail">
          {startFailureDetail}
        </span>
      )}
      {toolStuck && <AgentToolStuckNotice toolStuck={toolStuck} onStop={onStop} />}
      {modelAdvisory && (
        // When Retry holds the row, the advisory is a second thing to do: its own
        // line, with its own Change model right after the sentence (Kirby,
        // #triage:01ad51b6 msg 70864b5b: one state, one action, a line each).
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 text-callout text-foreground-secondary" data-testid="agent-readiness-advisory">
            {modelAdvisory.detail}
          </span>
          {showRetry && showDetail && onOpenModelSettings && (
            <Button
              variant="default"
              size="compact"
              onClick={onOpenModelSettings}
              data-testid="agent-advisory-change-model"
            >
              {formatMessage({ id: "agent.status.changeModel" })}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// raft-ui's Badge is one 22px nowrap line and does not merge classes, so the
// wrapping chip overrides its height and nowrap outright.
const BLOCKED_STATUS_CHIP_CLASS_NAME = "h-auto! min-h-[22px] max-w-full whitespace-normal! py-0.5";
