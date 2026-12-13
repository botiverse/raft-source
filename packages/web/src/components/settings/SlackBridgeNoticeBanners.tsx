import { useCallback, useLayoutEffect, useRef } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import Banner from "../ui/Banner";
import type { SlackBridgeRawHealth } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { slackPairWaitingReasonId } from "../channel/slackSyncHeaderState";
import { SLACK_BRIDGE_FAILURE_REASON_MESSAGE_ID } from "./slackBridgeErrors";
import type { SlackBridgeProvisioningFailureReason, SlackBridgeSetupSnapshot } from "./slackBridgeProvisioning";

type CardEditNotice = NonNullable<SlackBridgeRawHealth["cardEditNotices"]>[number];
type AttachmentSourceIssue = NonNullable<SlackBridgeRawHealth["attachmentSourceIssues"]>[number];

/**
 * RFC 082 §4.6: a pair's card notice, by kind (one line per channel and kind,
 * not per card, so the copy says "a card's"). It says "not confirmed", never
 * "failed" or "synced". `updates_cannot_be_shown` is the safe fallback for a
 * stored card message that has files anyway (a send with both is refused).
 */
const CARD_EDIT_NOTICE_ID: Record<CardEditNotice["kind"], MessageId> = {
  not_confirmed: "settings.slackBridge.cardEditNotice.not_confirmed",
  latest_update_not_shown: "settings.slackBridge.cardEditNotice.latest_update_not_shown",
  updates_cannot_be_shown: "settings.slackBridge.cardEditNotice.updates_cannot_be_shown",
  edit_waiting: "settings.slackBridge.cardEditNotice.edit_waiting",
};

/** The setup panel's card-edit notices: one line per pair and kind, only those the viewer may see (the server filters). */
export function SlackCardEditNoticeBanner({
  notices,
  channelNames,
}: {
  notices: readonly CardEditNotice[] | undefined;
  channelNames: ReadonlyMap<string, string>;
}) {
  const { formatMessage } = useIntl();
  if (!notices || notices.length === 0) return null;
  return (
    <Banner className="mt-4" intent="warning" density="sm" withIcon
      title={formatMessage({ id: "settings.slackBridge.cardEditNoticeTitle" })}
      data-testid="slack-card-edit-notice">
      <ul className="stack-y-1">
        {notices.map((notice) => (
          <li key={`${notice.bindingId}:${notice.kind}`}>
            {formatMessage({ id: CARD_EDIT_NOTICE_ID[notice.kind] }, {
              channel: channelNames.get(notice.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" }),
              reason: notice.reason ? formatMessage({ id: slackPairWaitingReasonId({ reason: notice.reason }) }) : "",
            })}
          </li>
        ))}
      </ul>
    </Banner>
  );
}

/**
 * The setup panel's attachment-source issues. No button: the server retries
 * the waiting messages by itself, and the panel looks again when the person
 * comes back to the tab (#587 site 10).
 */
export function SlackAttachmentSourceBanner({
  issues,
  channelNames,
}: {
  issues: readonly AttachmentSourceIssue[] | undefined;
  channelNames: ReadonlyMap<string, string>;
}) {
  const { formatMessage } = useIntl();
  if (!issues || issues.length === 0) return null;
  return (
    <Banner className="mt-4" intent="warning" density="sm" withIcon
      title={formatMessage({ id: "settings.slackBridge.attachmentSourceTitle" })}
      data-testid="slack-attachment-source-issue">
      {issues.map((issue, index) => (
        <p key={`${issue.raftChannelId}:${issue.reason}:${index}`}>{formatMessage({
          id: issue.reason === "size_mismatch"
            ? "settings.slackBridge.attachmentSourceSizeMismatch"
            : "settings.slackBridge.attachmentSourceUnavailable",
        }, { channel: channelNames.get(issue.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" }) })}</p>
      ))}
    </Banner>
  );
}

// Moved here from SlackBridgeSetupWizard.tsx unchanged (#587 site 10 split).

/** A saved pair that no longer matches current channel authority. */
export function PairInvalidNote({ reason }: { reason: SlackBridgeProvisioningFailureReason }) {
  const { formatMessage } = useIntl();
  return (
    <span className="block text-footnote font-normal text-warning-strong" data-testid="slack-bridge-pair-invalid">
      {formatMessage(
        { id: "settings.slackBridge.pairNoLongerValid" },
        { reason: formatMessage({ id: SLACK_BRIDGE_FAILURE_REASON_MESSAGE_ID[reason] }) },
      )}
    </span>
  );
}

type StalledDelivery = NonNullable<NonNullable<SlackBridgeSetupSnapshot["rawHealth"]>["outboundDeliveries"]>[number];

export function DeliveryRetryButton({ delivery, onRetry, disabled, channelLabel }: {
  delivery: StalledDelivery;
  onRetry: (delivery: StalledDelivery) => void;
  disabled: boolean;
  /** The Raft channel as channelDisplayName labels it (`#name`), or the words for one this client can't name. */
  channelLabel: string;
}) {
  const { formatMessage } = useIntl();
  const retry = useCallback(() => onRetry(delivery), [delivery, onRetry]);
  return (
    <div className="min-w-0 max-w-full stack-y-2">
      <div className="text-callout [overflow-wrap:anywhere]">{formatMessage({ id: "settings.slackBridge.retryChannel" }, { channel: channelLabel })}</div>
      <Button size="md" variant="outline" disabled={disabled || delivery.retryRequested} onClick={retry}>
        {formatMessage({ id: delivery.retryRequested ? "settings.slackBridge.retryDeliveryRequested" : "settings.slackBridge.retryDelivery" })}
      </Button>
    </div>
  );
}

function InboundReplayButton({ bindingId, bindingEpoch, eventId, reason, busy, onReplay }: {
  bindingId: string; bindingEpoch: number; eventId?: string; reason?: string; busy: boolean;
  onReplay: (event: { bindingId: string; bindingEpoch: number; eventId?: string; reason?: string }) => void;
}) {
  const { formatMessage } = useIntl();
  const replay = useCallback(() => onReplay(eventId
    ? { bindingId, bindingEpoch, eventId }
    : { bindingId, bindingEpoch, reason }), [bindingId, bindingEpoch, eventId, reason, onReplay]);
  return <Button className={eventId ? "ml-2" : undefined} size="md" variant="outline" disabled={busy} onClick={replay}>
    {formatMessage({ id: eventId ? "settings.slackBridge.inboundReplay" : "settings.slackBridge.inboundReplayBatch" })}
  </Button>;
}

export function InboundIsolationNotice({ snapshot, channelNames, canManage, busy, onReplayInbound }: {
  snapshot: SlackBridgeSetupSnapshot;
  channelNames: Map<string, string>;
  canManage: boolean;
  busy: boolean;
  onReplayInbound?: (event: { bindingId: string; bindingEpoch: number; eventId?: string; reason?: string }) => void;
}) {
  const { formatDate, formatMessage } = useIntl();
  const health = snapshot.rawHealth;
  if (!health || (!health.inboundIsolated?.length && !health.inboundIsolatedSummary?.count)) return null;
  return <Banner className="mt-4" intent="warning" density="sm" withIcon
    title={formatMessage({ id: "settings.slackBridge.inboundHeldTitle" })} data-testid="slack-inbound-isolated">
    <p>{formatMessage({ id: "settings.slackBridge.inboundHeldDescription" })}</p>
    {health.inboundIsolatedSummary && <p>{formatMessage({ id: "settings.slackBridge.inboundHeldSummary" }, {
      count: health.inboundIsolatedSummary.count,
      undisplayed: health.inboundIsolatedSummary.undisplayed,
    })}{health.inboundIsolatedSummary.oldestFirstFailureAt && <> {formatMessage({ id: "settings.slackBridge.inboundHeldOldest" })} <time dateTime={health.inboundIsolatedSummary.oldestFirstFailureAt}>{formatDate(health.inboundIsolatedSummary.oldestFirstFailureAt, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })}</time></>}</p>}
    {canManage && onReplayInbound && (health.inboundIsolatedGroups ?? []).map(group => <div key={`${group.bindingId}:${group.reason}`}>
      {formatMessage({ id: "settings.slackBridge.inboundHeldGroup" }, {
        channel: channelNames.get(group.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" }),
        reason: formatMessage({ id: group.reason === "bot_sync_disabled" ? "settings.slackBridge.inboundHeldBotDisabled" : group.reason === "bot_outbound_pending" ? "settings.slackBridge.inboundHeldOutbound" : group.reason === "bot_identity_pending" || group.reason === "actor_identity_pending" ? "settings.slackBridge.inboundHeldIdentity" : "settings.slackBridge.inboundHeldFormat" }),
        count: group.count,
      })} <InboundReplayButton bindingId={group.bindingId} bindingEpoch={group.bindingEpoch} reason={group.reason} busy={busy} onReplay={onReplayInbound} />
    </div>)}
    <ul className="mt-3 stack-y-2">
      {(health.inboundIsolated ?? []).map((event) => <li key={event.eventId} className="min-w-0 max-w-full">
        <span>{formatMessage({ id: "settings.slackBridge.inboundHeldItem" }, {
          channel: channelNames.get(event.raftChannelId) ?? formatMessage({ id: "settings.slackBridge.raftChannel" }),
          reason: formatMessage({ id: event.reason === "bot_sync_disabled" ? "settings.slackBridge.inboundHeldBotDisabled" : event.reason === "bot_outbound_pending" ? "settings.slackBridge.inboundHeldOutbound" : event.reason === "bot_identity_pending" || event.reason === "actor_identity_pending"
            ? "settings.slackBridge.inboundHeldIdentity" : "settings.slackBridge.inboundHeldFormat" }),
        })}</span>
        {event.heldAt && <time className="ml-2" dateTime={event.heldAt}>{formatDate(event.heldAt,
          { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })}</time>}
        {canManage && onReplayInbound && <InboundReplayButton bindingId={event.bindingId} bindingEpoch={event.bindingEpoch}
          eventId={event.eventId} busy={busy} onReplay={onReplayInbound} />}
      </li>)}
    </ul>
  </Banner>;
}

/**
 * #587 site 11: the Slack channel list couldn't be read (on opening the menu,
 * or Retry). The last list stays in the menu; Retry reads it again. The menu
 * has no room for it (raft-ui ComboboxSelect has no status slot), so it sits
 * under the field, which points at it (`id`, for aria-describedby), and is
 * polite: the person may be in the menu. When Retry works and it goes with
 * focus inside, focus returns to the field.
 */
export function SlackChannelsReadFailed({ id, retrying, disabled, onRetry, returnFocusTo }: {
  id: string;
  retrying: boolean;
  disabled?: boolean;
  onRetry: () => void;
  returnFocusTo: () => HTMLElement | null;
}) {
  const { formatMessage } = useIntl();
  const rootRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef(returnFocusTo);
  useLayoutEffect(() => { returnFocusRef.current = returnFocusTo; }, [returnFocusTo]);
  useLayoutEffect(() => {
    const root = rootRef.current;
    return () => {
      if (root?.contains(document.activeElement)) returnFocusRef.current()?.focus();
    };
  }, []);
  return (
    <Banner ref={rootRef} id={id} intent="warning" density="sm" withIcon role="status" data-testid="slack-channels-read-failed"
      title={formatMessage({ id: "settings.slackBridge.channelsReadFailed" })}
      actions={(
        <Button type="button" size="md" variant="ghost" disabled={disabled && !retrying} loading={retrying}
          loadingLabel={formatMessage({ id: "statusLine.checking" })} onClick={onRetry}>
          {formatMessage({ id: "statusLine.retry" })}
        </Button>
      )} />
  );
}
