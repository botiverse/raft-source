import { ComboboxSelect } from "@botiverse/raft-ui/wip";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { AlertTriangle, Plus } from "lucide-react";
import { useIntl } from "react-intl";
import {
  Badge,
  Button,
  Card,
  Separator,
  Step,
  Steps,
} from "@botiverse/raft-ui";
import type { MessageId } from "../../i18n/messages";
import Banner from "../ui/Banner";
import FormField from "../ui/FormField";
import SectionEyebrow from "../ui/SectionEyebrow";
import {
  applyManagedSlackBridgeChannelPairs,
  finishSlackBridgeSetup,
  isSlackBridgePreflightPassed,
  projectSlackBridgeHealth,
  SlackBridgePartialUpdateError,
  validateSlackBridgeChannelPairs,
  verifyAndEnableSlackBridge,
} from "./slackBridgeProvisioning";
import type {
  SlackBridgeChannelPair,
  SlackBridgeHealthAction,
  SlackBridgeHealthState,
  SlackBridgeProvisioningProvider,
  SlackBridgeProvisioningView,
  SlackBridgeSetupSnapshot,
  SlackBridgeSetupStage,
} from "./slackBridgeProvisioning";
import { slackBridgeErrorMessageId } from "./slackBridgeErrors";
import { RemovePairButton } from "./RemovePairButton";
import { slackPairWaitingReasonId } from "../channel/slackSyncHeaderState";
import {
  DeliveryRetryButton,
  InboundIsolationNotice,
  PairInvalidNote,
  SlackAttachmentSourceBanner,
  SlackCardEditNoticeBanner,
  SlackChannelsReadFailed,
} from "./SlackBridgeNoticeBanners";
import { channelPairKey, HEALTH_REASON_ID, healthNoticesWaiting, membershipRecovery } from "./slackBridgeHealth";
import { useStatusRecheck } from "../../hooks/useStatusRecheck";
import {
  noteSlackBridgeRead,
  readSlackBridge,
  slackBridgeReadWaitMs,
  waitSlackBridgeFloor,
  withSlackBridgeCheckTimeout,
} from "./slackBridgeReadFloor";
import { useSlackChannelListRead } from "./useSlackChannelListRead";
import { AuthorizerMissingNotice, PreflightResults } from "./SlackBridgePreflightResults";
import type { StatusBadgeVariant } from "./SlackBridgePreflightResults";

type SlackBridgeDisplayStage = "connect" | "channels" | "health";

const DISPLAY_STAGES: SlackBridgeDisplayStage[] = ["connect", "channels", "health"];

const STAGE_LABEL_ID: Record<SlackBridgeSetupStage, MessageId> = {
  connect: "settings.slackBridge.stage.connect",
  oauth: "settings.slackBridge.stage.oauth",
  channels: "settings.slackBridge.stage.channels",
  preflight: "settings.slackBridge.stage.preflight",
  enable: "settings.slackBridge.stage.enable",
  health: "settings.slackBridge.stage.health",
};

const HEALTH_LABEL_ID: Record<SlackBridgeHealthState, MessageId> = {
  connected: "settings.slackBridge.health.connected",
  degraded: "settings.slackBridge.health.degraded",
  unverified: "settings.slackBridge.health.unverified",
  disconnected: "settings.slackBridge.health.disconnected",
};

const HEALTH_ACTION_ID: Record<SlackBridgeHealthAction, MessageId> = {
  none: "settings.slackBridge.action.none",
  connect: "settings.slackBridge.action.connect",
  finish_oauth: "settings.slackBridge.action.finishOauth",
  reauthorize: "settings.slackBridge.action.reauthorize",
  reconnect: "settings.slackBridge.action.reconnect",
  resolve_quarantine: "settings.slackBridge.action.resolveQuarantine",
  verify_credential: "settings.slackBridge.action.verifyCredential",
  configure_binding: "settings.slackBridge.action.configureBinding",
  resume_binding: "settings.slackBridge.action.resumeBinding",
  repair_binding: "settings.slackBridge.action.repairBinding",
  repair_audience: "settings.slackBridge.action.repairAudience",
  // #587 site 12 renamed this action to Check again; name it the same way.
  retry_verification: "statusLine.recheck",
  retry_delivery: "settings.slackBridge.retryDelivery",
};

const HEALTH_BADGE_VARIANT: Record<SlackBridgeHealthState, StatusBadgeVariant> = {
  connected: "success",
  degraded: "warning",
  unverified: "muted",
  disconnected: "warning",
};

/**
 * Mention sync is an enhancement (Slack's @ menu), never a delivery problem:
 * typing a unique @name in Slack still reaches Raft members. So the banner only shows
 * when an admin can do something about it. A free Slack plan (`paid_only`)
 * and transient failures (no `slackError`; the next tick retries) show nothing.
 */
const MENTION_SYNC_SILENT_ERRORS = new Set(["paid_only", "paid_teams_only"]);

const MENTION_SYNC_HINT_ID: Record<string, MessageId> = {
  restricted_action: "settings.slackBridge.mentionSyncRestricted",
  permission_denied: "settings.slackBridge.mentionSyncRestricted",
  missing_scope: "settings.slackBridge.mentionSyncMissingScope",
  name_taken: "settings.slackBridge.mentionSyncNameTaken",
};

function mentionSyncHintId(slackError: string | null): MessageId | null {
  if (!slackError || MENTION_SYNC_SILENT_ERRORS.has(slackError)) return null;
  return MENTION_SYNC_HINT_ID[slackError] ?? "settings.slackBridge.mentionSyncGeneric";
}

const FAILING_SURFACE_ID: Record<Exclude<NonNullable<SlackBridgeSetupSnapshot["rawHealth"]>["failingSurface"], null>, MessageId> = {
  install: "settings.slackBridge.surface.install",
  credential: "settings.slackBridge.surface.credential",
  binding: "settings.slackBridge.surface.binding",
  audience: "settings.slackBridge.surface.audience",
  connection: "settings.slackBridge.surface.connection",
  scope: "settings.slackBridge.surface.scope",
  delivery: "settings.slackBridge.surface.delivery",
};

function displayStage(stage: SlackBridgeSetupStage): SlackBridgeDisplayStage {
  if (stage === "connect" || stage === "oauth") return "connect";
  if (stage === "health") return "health";
  return "channels";
}

function StepRail({ stage }: { stage: SlackBridgeSetupStage }) {
  const { formatMessage } = useIntl();
  const current = displayStage(stage);
  const activeIndex = DISPLAY_STAGES.indexOf(current);
  return (
    <Steps current={activeIndex + 1} aria-label={formatMessage({ id: "settings.slackBridge.progress" })}>
      {DISPLAY_STAGES.map((item) => (
        <Step key={item} title={formatMessage({ id: STAGE_LABEL_ID[item] })} />
      ))}
    </Steps>
  );
}

function HealthPanel({
  snapshot,
  channelNames,
  canManage,
  onManage,
  busy,
  checking,
  onRecheck,
  onRetryDelivery,
  onReplayInbound,
}: {
  snapshot: SlackBridgeSetupSnapshot;
  channelNames: { raft: Map<string, string>; slack: Map<string, string> };
  canManage: boolean;
  onManage: () => void;
  busy: boolean;
  checking: boolean;
  onRecheck: () => void;
  onRetryDelivery?: (delivery: { bindingId: string; bindingEpoch: number; deliveryId: string; providerAttempts: number }) => void;
  onReplayInbound?: (event: { bindingId: string; bindingEpoch: number; eventId?: string; reason?: string }) => void;
}) {
  const { formatDate, formatMessage } = useIntl();
  const [showInviteHelp, setShowInviteHelp] = useState(false);
  const toggleInviteHelp = useCallback(() => setShowInviteHelp((visible) => !visible), []);
  // Providers predating these diagnostics may have no health snapshot. Treat
  // absent fields as unverified rather than crashing or claiming health.
  const rawHealth = {
    ...snapshot.rawHealth,
    install: snapshot.rawHealth?.install ?? null,
    credential: snapshot.rawHealth?.credential ?? null,
    bindings: snapshot.rawHealth?.bindings ?? [],
    audiences: snapshot.rawHealth?.audiences ?? [],
    lastVerifiedAt: snapshot.rawHealth?.lastVerifiedAt ?? null,
    agentMentionSync: snapshot.rawHealth?.agentMentionSync ?? null,
    failingSurface: snapshot.rawHealth?.failingSurface ?? null,
  };
  const health = projectSlackBridgeHealth(rawHealth);
  const mentionSync = rawHealth.agentMentionSync;
  const mentionCleanupPending = mentionSync?.state === "synced" && mentionSync.slackError === "cleanup_pending";
  const mentionSyncHint = mentionCleanupPending ? "settings.slackBridge.mentionCleanupPending"
    : mentionSync ? mentionSyncHintId(mentionSync.slackError) : null;
  const {
    show: showMembershipRecovery,
    missing: channelsMissingMembership,
    unknown: hasUnknownMembership,
  } = membershipRecovery(snapshot);
  // Check again goes away with its notice when access is back: if it had
  // focus, focus moves to the health status (which then reads the new
  // state), not the page.
  const statusRef = useRef<HTMLDivElement>(null);
  const recheckFocusedRef = useRef(false);
  useLayoutEffect(() => {
    if (showMembershipRecovery || !recheckFocusedRef.current) return;
    recheckFocusedRef.current = false;
    if (document.activeElement === null || document.activeElement === document.body) statusRef.current?.focus();
  }, [showMembershipRecovery]);
  const noteRecheckFocused = useCallback(() => { recheckFocusedRef.current = true; }, []);
  // Some browsers blur an element as it is removed: forget the focus only
  // after the hand-off above has had its look.
  const noteRecheckBlurred = useCallback(() => {
    setTimeout(() => { recheckFocusedRef.current = false; }, 0);
  }, []);
  return (
    <div className="border-t border-line-hairline pt-4" data-testid="slack-bridge-health">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div ref={statusRef} tabIndex={-1} className="min-w-0 rounded-control" data-testid="slack-bridge-health-status">
          <SectionEyebrow as="div">{formatMessage({ id: "settings.slackBridge.healthLabel" })}</SectionEyebrow>
          <Badge className="mt-2" appearance="soft" variant={HEALTH_BADGE_VARIANT[health.state]}>
            {formatMessage({ id: HEALTH_LABEL_ID[health.state] })}
          </Badge>
          <div className="mt-1 text-footnote text-foreground-muted">
            {formatMessage({ id: HEALTH_REASON_ID[health.reason] })}
          </div>
        </div>
        {snapshot.workspaceName && (
          <Badge appearance="soft" variant="default">{snapshot.workspaceName}</Badge>
        )}
      </div>
      {(mentionSync?.state === "degraded" || mentionCleanupPending) && mentionSyncHint && (
        <Banner
          className="mt-4"
          intent="info"
          density="sm"
          withIcon
          title={formatMessage({ id: mentionCleanupPending ? "settings.slackBridge.mentionCleanupTitle" : "settings.slackBridge.mentionSyncTitle" })}
          data-testid="slack-mention-sync-hint"
        >
          <p>{formatMessage(
            { id: mentionSyncHint },
            {
              count: Math.max(1, mentionSync.expected - mentionSync.actual),
              code: mentionSync.slackError ?? "",
            },
          )}</p>
        </Banner>
      )}
      {showMembershipRecovery && (
        <Banner
          className="mt-4"
          intent="warning"
          density="sm"
          withIcon
          title={formatMessage({
            id: hasUnknownMembership
              ? "settings.slackBridge.membershipRecoveryUnknownTitle"
              : "settings.slackBridge.membershipRecoveryTitle",
          })}
        >
          <p>{hasUnknownMembership
            ? formatMessage({ id: "settings.slackBridge.membershipRecoveryUnknownDescription" })
            : formatMessage(
              { id: "settings.slackBridge.membershipRecoveryDescription" },
              {
                channels: channelsMissingMembership
                  .map((channel) => `#${channel.name}`)
                  .join(", "),
              },
            )}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="md" variant="ghost" onClick={toggleInviteHelp}>
              {formatMessage({ id: "settings.slackBridge.showInviteSteps" })}
            </Button>
            {/* #587 site 10: the page also looks by itself when the person
                comes back from Slack; a press waits out the same minute. */}
            <Button
              size="md"
              variant="ghost"
              disabled={busy}
              loading={checking}
              loadingLabel={formatMessage({ id: "statusLine.checking" })}
              onClick={onRecheck}
              onFocus={noteRecheckFocused}
              onBlur={noteRecheckBlurred}
              data-testid="slack-bridge-membership-recheck"
            >
              {formatMessage({ id: "statusLine.recheck" })}
            </Button>
          </div>
          {showInviteHelp && (
            <ol className="mt-3 list-decimal stack-y-1 pl-5">
              <li>{formatMessage({ id: "settings.slackBridge.inviteStepOpen" })}</li>
              <li>{formatMessage({ id: "settings.slackBridge.inviteStepInvite" })}</li>
            </ol>
          )}
        </Banner>
      )}
      {(rawHealth.outboundPairBlocks?.length ?? 0) > 0 && (
        <Banner className="mt-4" intent="warning" density="sm" withIcon
          title={formatMessage({ id: "settings.slackBridge.pairWaitingTitle" })}
          data-testid="slack-pair-delivery-waiting">
          <p>{formatMessage({ id: "settings.slackBridge.pairWaitingDescription" })}</p>
          <ul className="mt-2 stack-y-1">
            {rawHealth.outboundPairBlocks?.map((block) => (
              <li key={block.bindingId}>
                {formatMessage({ id: "settings.slackBridge.pairWaitingItem" }, {
                  channel: channelNames.raft.get(block.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" }),
                  reason: formatMessage({ id: slackPairWaitingReasonId(block) }),
                })}
              </li>
            ))}
          </ul>
        </Banner>
      )}
      <SlackAttachmentSourceBanner issues={rawHealth.attachmentSourceIssues} channelNames={channelNames.raft} />
      <SlackCardEditNoticeBanner notices={rawHealth.cardEditNotices} channelNames={channelNames.raft} />
      {(rawHealth.outboundDeliveries?.length ?? 0) > 0 && (
        <Banner className="mt-4" intent="warning" density="sm" withIcon
          title={formatMessage({ id: "settings.slackBridge.reason.deliveryBlocked" })}
          data-testid="slack-delivery-recovery">
          <p>{formatMessage({ id: "settings.slackBridge.retryDeliveryDescription" })}</p>
          {canManage && onRetryDelivery && <div className="mt-3 flex flex-wrap gap-2">
            {rawHealth.outboundDeliveries?.map((delivery) => {
              const binding = rawHealth.bindings.find((candidate) => candidate.id === delivery.bindingId);
              return <DeliveryRetryButton key={delivery.deliveryId} delivery={delivery} onRetry={onRetryDelivery}
                disabled={busy || binding?.state !== "active"}
                channelName={channelNames.raft.get(delivery.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" })} />;
            })}
          </div>}
        </Banner>
      )}
      <InboundIsolationNotice snapshot={snapshot} channelNames={channelNames.raft} canManage={canManage}
        busy={busy} onReplayInbound={onReplayInbound} />
      <dl className="mt-4 grid gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-footnote font-medium text-foreground-hint">{formatMessage({ id: "settings.slackBridge.lastVerifiedLabel" })}</dt>
          <dd className="mt-0.5 text-callout text-foreground">
            {health.lastVerifiedAt
              ? formatMessage(
                { id: "settings.slackBridge.lastVerified" },
                {
                  when: formatDate(health.lastVerifiedAt, {
                    dateStyle: "medium",
                    timeStyle: "short",
                    timeZone: "UTC",
                  }),
                },
              )
              : formatMessage({ id: "settings.slackBridge.notVerified" })}
          </dd>
        </div>
        <div>
          <dt className="text-footnote font-medium text-foreground-hint">{formatMessage({ id: "settings.slackBridge.failingSurfaceLabel" })}</dt>
          <dd className="mt-0.5 text-callout text-foreground">
            {health.failingSurface
              ? formatMessage({ id: FAILING_SURFACE_ID[health.failingSurface] })
              : formatMessage({ id: "settings.slackBridge.failingSurfaceNone" })}
          </dd>
        </div>
        <div>
          <dt className="text-footnote font-medium text-foreground-hint">{formatMessage({ id: "settings.slackBridge.nextActionLabel" })}</dt>
          <dd className="mt-0.5 text-callout text-foreground">{formatMessage({ id: HEALTH_ACTION_ID[health.action] })}</dd>
        </div>
      </dl>
      <div className="mt-4">
        <Separator className="mb-3" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SectionEyebrow as="div">
            {formatMessage({ id: "settings.slackBridge.selectedPairs" })}
          </SectionEyebrow>
          {canManage && (
            <Button size="md" variant="outline" onClick={onManage}>
              {formatMessage({ id: "settings.slackBridge.managePairs" })}
            </Button>
          )}
        </div>
        <ul className="mt-2 stack-y-1.5">
          {snapshot.channelPairs.map((pair) => (
            <li key={channelPairKey(pair)} className="rounded-control bg-fill-muted px-3 py-2 text-callout font-semibold text-foreground">
              {formatMessage(
                { id: "settings.slackBridge.channelPair" },
                {
                  raftName: channelNames.raft.get(pair.raftChannelId),
                  slackName: channelNames.slack.get(pair.slackChannelId),
                },
              )}
              {pair.invalidReason && <PairInvalidNote reason={pair.invalidReason} />}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

interface SlackBridgeSetupWizardProps {
  canManage: boolean;
  provider: SlackBridgeProvisioningProvider;
  onOAuthRedirect?: (url: string) => void;
}

interface WizardState {
  view: SlackBridgeProvisioningView | null;
  busy: boolean;
  error: MessageId | null;
  partialSuccess: boolean;
  pairs: SlackBridgeChannelPair[];
  raftChannelId: string;
  slackChannelId: string;
  disconnectConfirmed: boolean;
  editingMappings: boolean;
  mappingBaseline: SlackBridgeSetupSnapshot | null;
}

type WizardAction =
  | { type: "start" }
  | { type: "view"; view: SlackBridgeProvisioningView }
  | { type: "error"; partialSuccess?: boolean; message?: MessageId }
  | { type: "pairs"; pairs: SlackBridgeChannelPair[] }
  | { type: "raft_channel"; channelId: string }
  | { type: "slack_channel"; channelId: string }
  | { type: "confirm_disconnect" }
  | { type: "cancel_disconnect" }
  | { type: "edit_mappings" }
  | { type: "refresh_view"; view: SlackBridgeProvisioningView }
  | { type: "checked"; view: SlackBridgeProvisioningView; manual: boolean }
  | { type: "slack_channels"; view: SlackBridgeProvisioningView };

const INITIAL_WIZARD_STATE: WizardState = {
  view: null,
  busy: false,
  error: null,
  partialSuccess: false,
  pairs: [],
  raftChannelId: "",
  slackChannelId: "",
  disconnectConfirmed: false,
  editingMappings: false,
  mappingBaseline: null,
};

function wizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "start":
      return { ...state, busy: true, error: null, partialSuccess: false };
    case "view": {
      const snapshot = action.view.kind === "ready" ? action.view.snapshot : null;
      if (snapshot?.stage === "channels") {
        return {
          ...state,
          view: action.view,
          busy: false,
          error: null,
          partialSuccess: false,
          pairs: snapshot.channelPairs,
          raftChannelId: snapshot.raftChannels[0]?.id ?? "",
          slackChannelId: snapshot.slackChannels.find((channel) => channel.isMember === true)?.id ?? "",
          disconnectConfirmed: false,
          editingMappings: false,
          mappingBaseline: null,
        };
      }
      return {
        ...state,
        view: action.view,
        busy: false,
        error: null,
        partialSuccess: false,
        disconnectConfirmed: false,
        pairs: snapshot?.channelPairs ?? state.pairs,
        editingMappings: false,
        mappingBaseline: null,
      };
    }
    case "error":
      return { ...state, busy: false, error: action.message ?? "settings.slackBridge.operationFailed", partialSuccess: action.partialSuccess ?? false };
    case "pairs":
      return { ...state, pairs: action.pairs };
    case "raft_channel":
      return { ...state, raftChannelId: action.channelId };
    case "slack_channel":
      return { ...state, slackChannelId: action.channelId };
    case "confirm_disconnect":
      return { ...state, disconnectConfirmed: true };
    case "cancel_disconnect":
      return { ...state, disconnectConfirmed: false };
    case "edit_mappings":
      return {
        ...state,
        editingMappings: true,
        pairs: state.view?.kind === "ready" ? state.view.snapshot.channelPairs : state.pairs,
        slackChannelId: state.view?.kind === "ready"
          ? state.view.snapshot.slackChannels.find((channel) => channel.isMember === true)?.id ?? ""
          : state.slackChannelId,
        mappingBaseline: state.view?.kind === "ready" ? state.view.snapshot : null,
      };
    case "refresh_view": {
      const snapshot = action.view.snapshot;
      if (state.editingMappings && snapshot.stage === "health") {
        const raftChannelId = snapshot.raftChannels.some((channel) => channel.id === state.raftChannelId)
          ? state.raftChannelId
          : snapshot.raftChannels[0]?.id ?? "";
        const slackChannelId = snapshot.slackChannels.some((channel) =>
          channel.id === state.slackChannelId && channel.isMember === true)
          ? state.slackChannelId
          : snapshot.slackChannels.find((channel) => channel.isMember === true)?.id ?? "";
        return {
          ...state,
          view: action.view,
          busy: false,
          error: null,
          partialSuccess: false,
          raftChannelId,
          slackChannelId,
          mappingBaseline: snapshot,
        };
      }
      return wizardReducer(state, { type: "view", view: action.view });
    }
    case "checked": {
      // A look the page took (or Check again) changes what it shows, not
      // what the person is doing: an open disconnect confirmation stays,
      // and a look the page took by itself leaves an error on show.
      const next = wizardReducer(state, { type: "refresh_view", view: action.view });
      return action.manual
        ? { ...next, disconnectConfirmed: state.disconnectConfirmed }
        : { ...next, disconnectConfirmed: state.disconnectConfirmed, error: state.error, partialSuccess: state.partialSuccess };
    }
    case "slack_channels": {
      // #587 site 11: the channel menu's own read. Only the Slack channel
      // list changes; the pairs being chosen and the edit's baseline stay.
      // A stage that moved meanwhile is a different page: show it.
      const current = state.view?.kind === "ready" ? state.view.snapshot : null;
      const next = action.view.snapshot;
      if (!current || current.stage !== next.stage) return wizardReducer(state, { type: "checked", view: action.view, manual: false });
      const slackChannelId = next.slackChannels.some((channel) => channel.id === state.slackChannelId && channel.isMember === true)
        ? state.slackChannelId
        : next.slackChannels.find((channel) => channel.isMember === true)?.id ?? "";
      return {
        ...state,
        view: { kind: "ready", snapshot: { ...current, slackChannels: next.slackChannels } },
        slackChannelId,
      };
    }
  }
}

function redirectToOAuth(url: string) {
  window.location.assign(url);
}

export default function SlackBridgeSetupWizard({
  canManage,
  provider,
  onOAuthRedirect = redirectToOAuth,
}: SlackBridgeSetupWizardProps) {
  const { formatMessage } = useIntl();
  const [state, dispatch] = useReducer(wizardReducer, INITIAL_WIZARD_STATE);
  const {
    view,
    busy,
    error,
    partialSuccess,
    pairs,
    raftChannelId,
    slackChannelId,
    disconnectConfirmed,
    editingMappings,
    mappingBaseline,
  } = state;

  // Bumped by every request the person starts: a health check that was
  // already out when one starts doesn't overwrite its answer.
  const requestRevision = useRef(0);
  const busyRef = useRef(busy);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    dispatch({ type: "start" });
    void readSlackBridge(provider)
      .then((next) => {
        if (active) dispatch({ type: "view", view: next });
      })
      .catch(() => {
        if (active) dispatch({ type: "error" });
      });
    return () => {
      active = false;
    };
  }, [provider]);

  const snapshot = view?.kind === "ready" ? view.snapshot : null;
  const invalidReasonByPair = useMemo(() => new Map(
    (snapshot?.channelPairs ?? []).flatMap((pair) =>
      pair.invalidReason ? [[channelPairKey(pair), pair.invalidReason] as const] : []),
  ), [snapshot]);

  const channelNames = useMemo(() => {
    const raft = new Map(snapshot?.raftChannels.map((channel) => [channel.id, channel.name]) ?? []);
    const slack = new Map(snapshot?.slackChannels.map((channel) => [channel.id, channel.name]) ?? []);
    return { raft, slack };
  }, [snapshot]);

  const mutate = useCallback(async (operation: () => Promise<SlackBridgeProvisioningView>) => {
    requestRevision.current++;
    // These requests make the server call Slack too: they start the floor.
    noteSlackBridgeRead();
    dispatch({ type: "start" });
    try {
      dispatch({ type: "view", view: await operation() });
    } catch (cause) {
      dispatch({
        type: "error",
        partialSuccess: cause instanceof SlackBridgePartialUpdateError,
        message: slackBridgeErrorMessageId(cause instanceof SlackBridgePartialUpdateError ? cause.cause : cause),
      });
    }
  }, []);

  const connectAndAuthorize = useCallback(async () => {
    requestRevision.current++;
    dispatch({ type: "start" });
    try {
      const connected = await provider.connect();
      if (connected.snapshot.stage !== "oauth") {
        dispatch({ type: "view", view: connected });
        return;
      }
      const result = await provider.beginOAuth();
      if (result.kind === "redirect") onOAuthRedirect(result.url);
      else dispatch({ type: "view", view: result.view });
    } catch {
      dispatch({ type: "error" });
    }
  }, [onOAuthRedirect, provider]);

  const authorize = useCallback(() => {
    requestRevision.current++;
    dispatch({ type: "start" });
    void provider.beginOAuth()
      .then((result) => {
        if (result.kind === "redirect") onOAuthRedirect(result.url);
        else dispatch({ type: "view", view: result.view });
      })
      .catch(() => dispatch({ type: "error" }));
  }, [onOAuthRedirect, provider]);

  const addPair = useCallback(() => {
    if (snapshot?.slackChannels.find((channel) => channel.id === slackChannelId)?.isMember !== true) return;
    const candidate = [...pairs, { raftChannelId, slackChannelId }];
    if (!validateSlackBridgeChannelPairs(candidate).valid) return;
    dispatch({ type: "pairs", pairs: candidate });
  }, [pairs, raftChannelId, slackChannelId, snapshot]);

  const removePair = useCallback(
    (pair: SlackBridgeChannelPair) => dispatch({ type: "pairs", pairs: pairs.filter((item) => item !== pair) }),
    [pairs],
  );

  const selectRaftChannel = useCallback((value: string | number | null) => {
    if (typeof value === "string") dispatch({ type: "raft_channel", channelId: value });
  }, []);

  const selectSlackChannel = useCallback((value: string | number | null) => {
    if (typeof value === "string") dispatch({ type: "slack_channel", channelId: value });
  }, []);

  const savePairs = useCallback(() => {
    void mutate(() => editingMappings && mappingBaseline
      ? applyManagedSlackBridgeChannelPairs({ provider, baseline: mappingBaseline, desiredPairs: pairs })
      : finishSlackBridgeSetup({ provider, pairs }));
  }, [editingMappings, mappingBaseline, mutate, pairs, provider]);

  const startEditingMappings = useCallback(() => {
    // An automatic read already out doesn't swap the edit's baseline.
    requestRevision.current++;
    dispatch({ type: "edit_mappings" });
  }, []);
  const confirmDisconnect = useCallback(() => dispatch({ type: "confirm_disconnect" }), []);
  const cancelDisconnect = useCallback(() => dispatch({ type: "cancel_disconnect" }), []);

  const pairValidation = validateSlackBridgeChannelPairs(pairs);
  // Already-saved pairs are kept as-is by the server even if they went stale;
  // only new pairs must use a Slack channel the Raft app has joined.
  const savedPairKeys = new Set((snapshot?.channelPairs ?? []).map(channelPairKey));
  const pairsUseMemberChannels = pairs.every((pair) =>
    savedPairKeys.has(channelPairKey(pair))
    || snapshot?.slackChannels.find((channel) => channel.id === pair.slackChannelId)?.isMember === true);
  const pairChangesValid = editingMappings && pairs.length === 0
    ? true
    : pairValidation.valid && pairsUseMemberChannels;
  const raftChannelOptions = useMemo(
    () => (snapshot?.raftChannels ?? []).map((channel) => ({
      value: channel.id,
      label: formatMessage({ id: "settings.slackBridge.channelName" }, { name: channel.name }),
    })),
    [formatMessage, snapshot],
  );
  const slackChannelOptions = useMemo(
    () => (snapshot?.slackChannels ?? []).map((channel) => ({
      value: channel.id,
      label: formatMessage(
        { id: channel.isMember === true
          ? "settings.slackBridge.channelName"
          : "settings.slackBridge.channelMembershipRequiredOption" },
        { name: channel.name },
      ),
      disabled: channel.isMember !== true,
    })),
    [formatMessage, snapshot],
  );
  const availableSlackChannelCount = snapshot?.slackChannels
    .filter((channel) => channel.isMember === true).length ?? 0;
  const inviteRequiredSlackChannelCount = snapshot?.slackChannels
    .filter((channel) => channel.isMember !== true).length ?? 0;
  const selectedSlackChannelIsMember = snapshot?.slackChannels
    .find((channel) => channel.id === slackChannelId)?.isMember === true;
  const preflightPassed = isSlackBridgePreflightPassed(snapshot?.preflight ?? null);
  const existingActiveBridge = (snapshot?.rawHealth?.bindings?.length ?? 0) > 0
    && !!snapshot?.rawHealth?.bindings?.every((binding) => binding.state === "active");
  const verificationReason = existingActiveBridge && snapshot?.rawHealth
    ? projectSlackBridgeHealth(snapshot.rawHealth).reason : "verification_required";
  const preflightFailureMessageId: MessageId = existingActiveBridge
    ? HEALTH_REASON_ID[verificationReason === "healthy" ? "verification_required" : verificationReason]
    : "settings.slackBridge.preflightNotPassed";
  const disconnectConnectionEpoch = Number(snapshot?.rawHealth?.install?.epochs?.connection ?? NaN);
  const canDisconnect = canManage
    && !!provider.disconnect
    && snapshot?.stage !== "connect"
    && snapshot?.rawHealth?.install?.state !== "revoked"
    && Number.isSafeInteger(disconnectConnectionEpoch)
    && disconnectConnectionEpoch > 0;

  const retryDelivery = useCallback((delivery: { bindingId: string; bindingEpoch: number; deliveryId: string; providerAttempts: number }) => {
    if (provider.retryDelivery) void mutate(() => provider.retryDelivery!(delivery));
  }, [mutate, provider]);
  const replayInbound = useCallback((event: { bindingId: string; bindingEpoch: number; eventId?: string; reason?: string }) => {
    if (provider.replayInbound) void mutate(() => provider.replayInbound!(event));
  }, [mutate, provider]);

  // #587 site 12: a verify press shows its own loading state ("Verifying…",
  // or "Checking…" for a bridge already in use) until the answer lands. Never
  // run by itself: verifying and enabling are one request, and the page
  // doesn't enable the bridge on the person's behalf.
  const [verifying, setVerifying] = useState(false);
  const verify = useCallback(async (operation: () => Promise<SlackBridgeProvisioningView>) => {
    setVerifying(true);
    try {
      await mutate(operation);
    } finally {
      setVerifying(false);
    }
  }, [mutate]);

  const retryFinishSetup = useCallback(() => {
    void verify(() => verifyAndEnableSlackBridge(provider));
  }, [verify, provider]);

  const enableBridge = useCallback(() => {
    void verify(() => preflightPassed
      ? provider.enable()
      : verifyAndEnableSlackBridge(provider));
  }, [verify, preflightPassed, provider]);

  // When the verify button that had focus goes (the step passed, or moved,
  // or Check again moved into a new failure notice), focus moves to the
  // bridge's title, not the page.
  const titleRef = useRef<HTMLHeadingElement>(null);
  const verifyFocusedRef = useRef(false);
  const stage = snapshot?.stage;
  const hasPreflight = !!snapshot?.preflight;
  useLayoutEffect(() => {
    if (!verifyFocusedRef.current) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    verifyFocusedRef.current = false;
    titleRef.current?.focus();
  }, [stage, hasPreflight]);
  const noteVerifyFocused = useCallback(() => { verifyFocusedRef.current = true; }, []);
  // Some browsers blur an element as it is removed: forget the focus only
  // after the hand-off above has had its look.
  const noteVerifyBlurred = useCallback(() => {
    setTimeout(() => { verifyFocusedRef.current = false; }, 0);
  }, []);

  const disconnect = useCallback(() => {
    void mutate(() => provider.disconnect!(disconnectConnectionEpoch));
  }, [disconnectConnectionEpoch, mutate, provider]);

  // Re-authorizing keeps the channel pairs (the server resumes them on the
  // OAuth callback); disconnecting revokes them. Offered wherever disconnect is.
  const canReauthorize = canDisconnect && snapshot?.stage !== "oauth" && !!provider.beginReauthorization;
  const reauthorize = useCallback(() => {
    requestRevision.current++;
    dispatch({ type: "start" });
    void provider.beginReauthorization!()
      .then((result) => {
        if (result.kind === "redirect") onOAuthRedirect(result.url);
        else dispatch({ type: "view", view: result.view });
      })
      .catch(() => dispatch({ type: "error" }));
  }, [onOAuthRedirect, provider]);

  // The pairs-editing area keeps its own hint; elsewhere the notice carries the action.
  const showAuthorizerMissing = !!snapshot?.needsSlackReauthorization
    && (snapshot.stage === "enable" || (snapshot.stage === "health" && !editingMappings));

  // #587 site 10: while a health notice waits on Slack, look again when the
  // person comes back to the tab, at most once a minute per tab (Slack's
  // shared quota, see slackBridgeReadFloor). Check again waits out the same
  // minute. A look the page takes by itself is silent: a failure keeps what
  // is shown, and it skips while one of the person's requests is out.
  const check = useCallback(async (manual: boolean) => {
    // Taken before Check again waits out the minute: a request the person
    // starts meanwhile has its own answer, and this check gives way to it.
    const revision = requestRevision.current;
    if (manual) await waitSlackBridgeFloor(slackBridgeReadWaitMs());
    else if (slackBridgeReadWaitMs() > 0) return;
    // The person left the page, or started a request of their own, while
    // Check again waited out the minute.
    if (!mounted.current || busyRef.current || requestRevision.current !== revision) return;
    try {
      const next = await withSlackBridgeCheckTimeout(readSlackBridge(provider));
      if (requestRevision.current === revision) dispatch({ type: "checked", view: next, manual });
    } catch {
      if (manual && requestRevision.current === revision) dispatch({ type: "error" });
    }
  }, [provider]);
  const healthWaiting = snapshot?.stage === "health" && !editingMappings && healthNoticesWaiting(snapshot);
  const { checking, recheck } = useStatusRecheck({ check, waiting: healthWaiting, enabled: healthWaiting });

  const readSlackChannels = useCallback(async () => {
    // Not while one of the person's requests is out: its answer is the page.
    if (busyRef.current) return false;
    const revision = requestRevision.current;
    const next = await readSlackBridge(provider);
    if (requestRevision.current !== revision || busyRef.current) return false;
    dispatch({ type: "slack_channels", view: next });
    return true;
  }, [provider]);
  const slackChannelInput = useRef<HTMLInputElement>(null);
  const focusSlackChannelInput = useCallback(() => slackChannelInput.current, []);
  const choosingChannels = canManage
    && (snapshot?.stage === "channels" || (snapshot?.stage === "health" && editingMappings));
  const slackChannelRead = useSlackChannelListRead({ read: readSlackChannels, enabled: choosingChannels });

  // A bridge already in use that fails its checks: Check again, in the
  // failure. It runs the checks again; only if they pass and every binding is
  // still active in that fresh answer does it confirm the bridge (enable()),
  // which the server needs before it shows Health. A bridge paused elsewhere
  // meanwhile is not switched back on.
  const recheckInFailure = canManage && existingActiveBridge && !preflightPassed;
  const recheckBridge = useCallback(() => {
    void verify(async () => {
      const checked = await provider.runPreflight();
      const bindings = checked.snapshot.rawHealth?.bindings ?? [];
      const stillInUse = bindings.length > 0 && bindings.every((binding) => binding.state === "active");
      if (!isSlackBridgePreflightPassed(checked.snapshot.preflight) || !stillInUse) return checked;
      return provider.enable();
    });
  }, [verify, provider]);
  const checkAgain = (
    <Button
      variant="ghost"
      size="md"
      disabled={busy && !verifying}
      loading={verifying}
      loadingLabel={formatMessage({ id: "statusLine.checking" })}
      onClick={recheckBridge}
      onFocus={noteVerifyFocused}
      onBlur={noteVerifyBlurred}
      data-testid="slack-bridge-verify-recheck"
    >
      {formatMessage({ id: "statusLine.recheck" })}
    </Button>
  );

  if (busy && !view) {
    return <Card className="p-4 text-callout text-foreground-muted">{formatMessage({ id: "settings.slackBridge.loading" })}</Card>;
  }

  if (!view && error) {
    return (
      <Banner intent="warning" density="lg" withIcon title={formatMessage({ id: "settings.slackBridge.title" })}>
        {formatMessage({ id: "settings.slackBridge.operationFailed" })}
      </Banner>
    );
  }

  if (!snapshot) return null;

  return (
    <Card render={<section />} className="stack-y-4 p-4" data-testid="slack-bridge-setup-wizard">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <SectionEyebrow as="div">{formatMessage({ id: "settings.slackBridge.eyebrow" })}</SectionEyebrow>
          {/* The title and the step rail say it; each step keeps its own setup line (setup steps are out of scope for cuts). */}
          <h3 ref={titleRef} tabIndex={-1} className="mt-1 rounded-control text-headline text-foreground" data-testid="slack-bridge-title">{formatMessage({ id: "settings.slackBridge.title" })}</h3>
        </div>
        {!canManage && (
          <Badge appearance="soft" variant="muted">
            {formatMessage({ id: "settings.slackBridge.readOnly" })}
          </Badge>
        )}
      </div>
      <StepRail stage={snapshot.stage} />
      {error && (
        <Banner intent="warning" density="sm" withIcon>
          {partialSuccess && <p>{formatMessage({ id: "settings.slackBridge.mappingPartialFailure" })}</p>}
          {(!partialSuccess || error !== "settings.slackBridge.operationFailed") && <p>{formatMessage({ id: error })}</p>}
        </Banner>
      )}

      {snapshot.stage === "connect" && (
        <div className="border-t border-line-hairline pt-4">
          <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.slackBridge.connectTitle" })}</div>
          {canManage && (
            <Button className="mt-3" variant="accent" size="md" disabled={busy} onClick={connectAndAuthorize}>
              {formatMessage({ id: "settings.slackBridge.connect" })}
            </Button>
          )}
        </div>
      )}

      {snapshot.stage === "oauth" && (
        <div className="border-t border-line-hairline pt-4">
          <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.slackBridge.oauthTitle" })}</div>
          {canManage && (
            <Button
              className="mt-3"
              variant="accent"
              size="md"
              disabled={busy}
              onClick={authorize}
            >
              {formatMessage({ id: "settings.slackBridge.authorize" })}
            </Button>
          )}
        </div>
      )}

      {(snapshot.stage === "channels" || (snapshot.stage === "health" && editingMappings)) && (
        <div className="@container stack-y-3 border-t border-line-hairline pt-4">
          {snapshot.needsSlackReauthorization && (
            <Banner intent="warning" density="sm" data-testid="slack-bridge-private-reauthorize-hint">
              {formatMessage({ id: "settings.slackBridge.privateReauthorizationHint" })}
            </Banner>
          )}
          <div>
            <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.slackBridge.channelsTitle" })}</div>
            <p className="mt-1 text-footnote text-foreground-muted">{formatMessage({ id: "settings.slackBridge.channelsDescription" })}</p>
          </div>
          <p className="text-footnote font-semibold text-foreground-muted" aria-live="polite">
            {formatMessage(
              { id: "settings.slackBridge.channelAvailabilitySummary" },
              {
                availableCount: availableSlackChannelCount,
                inviteRequiredCount: inviteRequiredSlackChannelCount,
              },
            )}
          </p>
          {canManage && (
            <div
              className="grid gap-x-2 gap-y-1 @lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
              data-testid="slack-bridge-channel-pair-grid"
            >
              <FormField label={formatMessage({ id: "settings.slackBridge.raftChannel" })} size="compact">
                <ComboboxSelect
                  value={raftChannelId || null}
                  onValueChange={selectRaftChannel}
                  options={raftChannelOptions}
                  aria-label={formatMessage({ id: "settings.slackBridge.raftChannel" })}
                  placeholder={formatMessage({ id: "settings.slackBridge.searchChannels" })}
                  emptyContent={formatMessage({ id: "settings.slackBridge.noMatchingChannels" })}
                  disabled={busy}
                  showArrow
                  autoHighlight
                />
              </FormField>
              <FormField
                label={formatMessage({ id: "settings.slackBridge.slackChannel" })}
                size="compact"
              >
                <ComboboxSelect
                  ref={slackChannelInput}
                  value={slackChannelId || null}
                  onValueChange={selectSlackChannel}
                  onOpenChange={slackChannelRead.onMenuOpenChange}
                  options={slackChannelOptions}
                  aria-label={formatMessage({ id: "settings.slackBridge.slackChannel" })}
                  aria-describedby={slackChannelRead.failed ? "slack-bridge-channels-read-failed" : undefined}
                  status={slackChannelRead.failed ? "warning" : undefined}
                  placeholder={formatMessage({ id: "settings.slackBridge.searchChannels" })}
                  emptyContent={formatMessage({ id: "settings.slackBridge.noMatchingChannels" })}
                  loading={slackChannelRead.reading && slackChannelRead.menuOpen}
                  loadingContent={formatMessage({ id: "settings.slackBridge.readingChannels" })}
                  disabled={busy}
                  showArrow
                  autoHighlight
                />
              </FormField>
              <p
                className="text-caption text-foreground-hint @lg:col-start-2 @lg:row-start-2"
                data-testid="slack-bridge-channel-membership-hint"
              >
                {formatMessage({ id: "settings.slackBridge.slackChannelMembershipHint" })}
              </p>
              <div
                className="flex items-center gap-2 self-end @lg:col-start-3 @lg:row-start-1"
                data-testid="slack-bridge-channel-pair-actions"
              >
                <Button size="md" variant="outline" disabled={!raftChannelId || !slackChannelId || !selectedSlackChannelIsMember} onClick={addPair}>
                  <Plus size={16} />
                  {formatMessage({ id: "settings.slackBridge.addPair" })}
                </Button>
              </div>
            </div>
          )}
          {canManage && slackChannelRead.failed && (
            <SlackChannelsReadFailed id="slack-bridge-channels-read-failed" retrying={slackChannelRead.retrying}
              disabled={busy} onRetry={slackChannelRead.retry} returnFocusTo={focusSlackChannelInput} />
          )}
          <ul className="stack-y-2" aria-label={formatMessage({ id: "settings.slackBridge.selectedPairs" })}>
            {pairs.map((pair) => {
              const invalidReason = invalidReasonByPair.get(channelPairKey(pair));
              return (
                <li key={channelPairKey(pair)} className="flex min-h-11 items-center justify-between gap-3 rounded-control bg-fill-muted px-3 py-2 text-callout font-semibold text-foreground">
                  <span>
                    {formatMessage(
                      { id: "settings.slackBridge.channelPair" },
                      {
                        raftName: channelNames.raft.get(pair.raftChannelId),
                        slackName: channelNames.slack.get(pair.slackChannelId),
                      },
                    )}
                    {invalidReason && <PairInvalidNote reason={invalidReason} />}
                  </span>
                  {canManage && (
                    <RemovePairButton pair={pair} onRemove={removePair} />
                  )}
                </li>
              );
            })}
          </ul>
          {!pairChangesValid && pairs.length > 0 && (
            <Banner intent="warning" density="sm">{formatMessage({ id: "settings.slackBridge.pairInvalid" })}</Banner>
          )}
          {canManage && (
            <div className="flex justify-end">
              <Button
                variant="accent"
                size="md"
                disabled={!pairChangesValid || busy || (editingMappings && !mappingBaseline)}
                onClick={savePairs}
              >
                {formatMessage({
                  id: editingMappings
                    ? "settings.slackBridge.applyPairChanges"
                    : "settings.slackBridge.finishSetup",
                })}
              </Button>
            </div>
          )}
        </div>
      )}

      {snapshot.stage === "preflight" && (
        <div className="border-t border-line-hairline pt-4">
          <div className="text-subhead font-semibold text-foreground">{formatMessage({ id: "settings.slackBridge.preflightTitle" })}</div>
          <p className="mt-1 text-footnote text-foreground-muted">{formatMessage({ id: "settings.slackBridge.preflightDescription" })}</p>
          {snapshot.preflight && (
            <PreflightResults preflight={snapshot.preflight} passed={preflightPassed} />
          )}
          {canManage && (
            <Button
              className="mt-3"
              variant="accent"
              size="md"
              disabled={busy && !verifying}
              loading={verifying}
              loadingLabel={formatMessage({ id: "settings.slackBridge.verifying" })}
              onClick={retryFinishSetup}
              onFocus={noteVerifyFocused}
              onBlur={noteVerifyBlurred}
            >
              {formatMessage({ id: "settings.slackBridge.retryFinishSetup" })}
            </Button>
          )}
        </div>
      )}

      {snapshot.stage === "enable" && (
        <div className="stack-y-3 border-t border-line-hairline pt-4">
          {showAuthorizerMissing && (
            <AuthorizerMissingNotice canReauthorize={canReauthorize} busy={busy} onReauthorize={reauthorize} />
          )}
          {snapshot.preflight ? (
            <PreflightResults preflight={snapshot.preflight} passed={preflightPassed} failureMessageId={preflightFailureMessageId}
              failureAction={recheckInFailure ? checkAgain : undefined} />
          ) : (
            <Banner intent="warning" density="sm" icon={<AlertTriangle size={16} />} actions={recheckInFailure ? checkAgain : undefined}>
              {formatMessage({ id: preflightFailureMessageId })}
            </Banner>
          )}
          {canManage && !recheckInFailure && (
            <div className="flex justify-end">
              <Button
                variant={showAuthorizerMissing ? "outline" : "accent"}
                size="md"
                disabled={busy && !verifying}
                loading={verifying}
                loadingLabel={formatMessage({ id: "settings.slackBridge.verifying" })}
                onClick={enableBridge}
                onFocus={noteVerifyFocused}
                onBlur={noteVerifyBlurred}
              >
                {formatMessage({ id: "settings.slackBridge.retryFinishSetup" })}
              </Button>
            </div>
          )}
        </div>
      )}

      {snapshot.stage === "health" && showAuthorizerMissing && (
        <AuthorizerMissingNotice canReauthorize={canReauthorize} busy={busy} onReauthorize={reauthorize} />
      )}
      {snapshot.stage !== "health" && <InboundIsolationNotice snapshot={snapshot} channelNames={channelNames.raft}
        canManage={canManage} busy={busy} onReplayInbound={provider.replayInbound ? replayInbound : undefined} />}
      {snapshot.stage === "health" && !editingMappings && (
        <HealthPanel
          snapshot={snapshot}
          channelNames={channelNames}
          canManage={canManage}
          onManage={startEditingMappings}
          busy={busy}
          checking={checking}
          onRecheck={recheck}
          onRetryDelivery={provider.retryDelivery ? retryDelivery : undefined}
          onReplayInbound={provider.replayInbound ? replayInbound : undefined}
        />
      )}

      {canReauthorize && snapshot.workspaceName && (
        <p className="break-words text-caption text-foreground-muted" data-testid="slack-bridge-reauthorize-workspace">
          {formatMessage({ id: "settings.slackBridge.reauthorizeWorkspace" }, { workspace: snapshot.workspaceName })}
        </p>
      )}
      {canDisconnect && !disconnectConfirmed && (
        <div className="flex flex-wrap justify-end gap-2" data-testid="slack-bridge-connection-actions">
          {canReauthorize && !showAuthorizerMissing && (
            <Button size="md" variant="outline" disabled={busy} onClick={reauthorize} data-testid="slack-bridge-reauthorize">
              {formatMessage({ id: "settings.slackBridge.reauthorize" })}
            </Button>
          )}
          <Button variant="warning" size="md" disabled={busy} onClick={confirmDisconnect}>
            {formatMessage({ id: "settings.slackBridge.disconnect" })}
          </Button>
        </div>
      )}
      {canDisconnect && disconnectConfirmed && (
        <Banner intent="destructive" density="sm" data-testid="slack-bridge-disconnect-confirmation">
          <p>{formatMessage({ id: "settings.slackBridge.disconnectDescription" })}</p>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button size="md" variant="ghost" disabled={busy} onClick={cancelDisconnect}>
              {formatMessage({ id: "settings.common.cancel" })}
            </Button>
            <Button
              variant="danger"
              size="md"
              disabled={busy}
              onClick={disconnect}
            >
              {formatMessage({ id: "settings.slackBridge.disconnectConfirm" })}
            </Button>
          </div>
        </Banner>
      )}
    </Card>
  );
}
