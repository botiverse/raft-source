import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { FEISHU_BRIDGE_DELIVERY_ISSUE_KINDS } from "@botiverse/raft-shared";
import type { FeishuBridgeDeliveryIssue } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { useStatusRecheck } from "../../hooks/useStatusRecheck";
import { formatRelativeTime } from "../../utils/relativeTime";
import Banner from "../ui/Banner";
import Tooltip from "../ui/Tooltip";
import {
  feishuBridgeErrorMessageId,
  feishuBridgeRefusalCode,
  isFeishuBridgeAccessRefused,
  isFeishuBridgeAuthorityRefused,
} from "./feishuBridgeProvisioningApi";
import type { FeishuBridgeProvisioningClient } from "./feishuBridgeProvisioningApi";

// Settings › IM bridges › Feishu, for owners and admins (F6d; design "飞书 bridge MVP" 5.6-5.7; F5b's
// routes): the Feishu deliveries that wait on a person, apart by what is known of them — never sent and
// waiting for authorization, sent with an unknown outcome, failed — each timed from the server's `since`.
// Retry (a duplicate risk, acknowledged in its confirmation) and Skip (the message never reaches Feishu)
// act on exactly the head the confirmation was opened for. The card mounts this per connection and only
// while the person manages it, so a server switch, a new connection or a demotion drops the list, its
// pages and any confirmation (peng #74).

type Kind = FeishuBridgeDeliveryIssue["kind"];
type Decision = "retry" | "skip";

const GROUP_TITLE_ID: Record<Kind, MessageId> = {
  awaiting_authorization: "settings.feishuBridge.deliveries.group.awaitingAuthorization",
  outcome_unknown: "settings.feishuBridge.deliveries.group.outcomeUnknown",
  failed: "settings.feishuBridge.deliveries.group.failed",
};
const GROUP_DESCRIPTION_ID: Record<Kind, MessageId> = {
  awaiting_authorization: "settings.feishuBridge.deliveries.group.awaitingAuthorizationDescription",
  outcome_unknown: "settings.feishuBridge.deliveries.group.outcomeUnknownDescription",
  failed: "settings.feishuBridge.deliveries.group.failedDescription",
};

/** The head a confirmation was opened for: still on the list exactly as shown, or it changed. */
function sameHead(a: FeishuBridgeDeliveryIssue, b: FeishuBridgeDeliveryIssue): boolean {
  return a.deliveryId === b.deliveryId && a.bindingId === b.bindingId && a.bindingEpoch === b.bindingEpoch
    && a.kind === b.kind && a.providerAttempts === b.providerAttempts && a.leaseGeneration === b.leaseGeneration;
}

/** Pages added together, each delivery once (the latest page's copy of it). */
function merge(current: readonly FeishuBridgeDeliveryIssue[], page: readonly FeishuBridgeDeliveryIssue[]): FeishuBridgeDeliveryIssue[] {
  const byId = new Map(current.map((issue) => [issue.deliveryId, issue]));
  for (const issue of page) byId.set(issue.deliveryId, issue);
  return [...byId.values()];
}

type Listing = { issues: readonly FeishuBridgeDeliveryIssue[]; nextAfter: string | null };
type Pinned = { decision: Decision; issue: FeishuBridgeDeliveryIssue };

/** A confirmation still stands on this list: its head is listed exactly as opened, and nobody has decided on it since. */
function stillOpen(pinned: Pinned, issues: readonly FeishuBridgeDeliveryIssue[]): "open" | "changed" | "gone" {
  const now = issues.find((issue) => issue.deliveryId === pinned.issue.deliveryId);
  if (!now) return "gone";
  return sameHead(now, pinned.issue) && !now.retryRequested && !now.skipRequested ? "open" : "changed";
}

export function FeishuBridgeDeliveries({ client, channelNames, revision, onAuthorityLost }: {
  client: FeishuBridgeProvisioningClient;
  /** Raft channel names by id. */
  channelNames: ReadonlyMap<string, string>;
  /** The card's latest read: a new one reads the list again. */
  revision: unknown;
  /** The server refused this person the list or a decision: the card reads again and stops managing. */
  onAuthorityLost: () => void;
}) {
  const { formatMessage } = useIntl();
  const [listing, setListing] = useState<Listing | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<Pinned | null>(null);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<MessageId | null>(null);
  // Bumped by every first-page read and on unmount: a page asked for before it answers for an older list
  // and is dropped (a late page never brings back a list that was replaced or left).
  const generation = useRef(0);
  // This section belongs to one connection (the card mounts one per connection): an answer that arrives after it
  // is gone (a decision's, say) never acts on the connection shown since (peng #17892).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);
  // What is shown, for the answers that build on it (a next page, the confirmation's check).
  const listingRef = useRef<Listing | null>(null);
  const confirmingRef = useRef<Pinned | null>(null);
  const pin = useCallback((next: Pinned | null) => {
    confirmingRef.current = next;
    setConfirming(next);
  }, []);
  /**
   * Show a list; a confirmation it no longer bears out is dropped, not just hidden (peng #74): its head
   * changed or someone decided on it (said), or it is no longer listed (a page not read again).
   */
  const show = useCallback((next: Listing | null) => {
    listingRef.current = next;
    setListing(next);
    const pinned = confirmingRef.current;
    if (!pinned) return;
    const verdict = next ? stillOpen(pinned, next.issues) : "gone";
    if (verdict === "open") return;
    pin(null);
    if (verdict === "changed") setChanged(true);
  }, [pin]);

  const refused = useCallback((cause: unknown) => {
    if (!isFeishuBridgeAuthorityRefused(cause) && !isFeishuBridgeAccessRefused(cause)) return false;
    generation.current += 1;
    pin(null);
    show(null);
    onAuthorityLost();
    return true;
  }, [onAuthorityLost, pin, show]);

  const read = useCallback(async () => {
    // A new first page takes over: a next page still out answers for the old list (dropped), and paging
    // starts again from this one (peng #74).
    generation.current += 1;
    const mine = generation.current;
    setLoadingMore(false);
    try {
      const page = await client.listDeliveries(null);
      if (mine !== generation.current) return;
      show({ issues: merge([], page.deliveries), nextAfter: page.nextAfter });
      setReadFailed(false);
    } catch (cause) {
      if (mine !== generation.current || refused(cause)) return;
      // A passing failure keeps the list shown; with nothing shown yet, say so.
      setReadFailed(true);
    }
  }, [client, refused, show]);
  const { recheck } = useStatusRecheck({ check: read, waiting: false });
  // The first read, and again after each of the card's reads (a pair paused or resumed, a new state).
  useEffect(() => { recheck(); }, [recheck, revision]);

  const nextAfter = listing?.nextAfter ?? null;
  const showMore = useCallback(async () => {
    if (!nextAfter) return;
    const mine = generation.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await client.listDeliveries(nextAfter);
      const current = listingRef.current;
      if (mine !== generation.current || !current) return;
      show({ issues: merge(current.issues, page.deliveries), nextAfter: page.nextAfter });
    } catch (cause) {
      if (mine !== generation.current || refused(cause)) return;
      setError(feishuBridgeErrorMessageId(cause));
    } finally {
      if (mine === generation.current) setLoadingMore(false);
    }
  }, [client, nextAfter, refused, show]);

  const decide = useCallback(async () => {
    const target = confirmingRef.current;
    pin(null);
    if (!target) return;
    setBusy(true);
    setChanged(false);
    setError(null);
    try {
      await client.decideDelivery(target.decision, target.issue);
    } catch (cause) {
      if (!mounted.current || refused(cause)) return;
      // The head moved on since the page was read: read again; the person chooses again (peng #74).
      if (feishuBridgeRefusalCode(cause) === "feishu_state_changed") setChanged(true);
      else setError(feishuBridgeErrorMessageId(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current) recheck();
  }, [client, pin, recheck, refused]);

  const issues = listing?.issues;
  // Each list shown checks the confirmation (show): one that is still pinned stands.
  const open = confirming !== null;
  const groups = useMemo(() => FEISHU_BRIDGE_DELIVERY_ISSUE_KINDS.map((kind) => ({
    kind,
    // Oldest first: within a channel the earliest holds the ones after it (Kirby #74).
    issues: (issues ?? []).filter((issue) => issue.kind === kind).sort((a, b) => a.since.localeCompare(b.since)),
  })).filter((group) => group.issues.length > 0), [issues]);
  const openChange = useCallback((next: boolean) => { if (!next) pin(null); }, [pin]);
  const dismissChanged = useCallback(() => setChanged(false), []);
  const dismissError = useCallback(() => setError(null), []);
  const ask = useCallback((decision: Decision, issue: FeishuBridgeDeliveryIssue) => {
    setChanged(false);
    pin({ decision, issue });
  }, [pin]);
  const retryRead = useCallback(() => recheck(), [recheck]);

  // Nothing waits (every page read, none left): no section at all.
  if (listing && listing.issues.length === 0 && listing.nextAfter === null && !changed && !error) return null;
  if (!listing && !readFailed) return null;

  const channelOf = (issue: FeishuBridgeDeliveryIssue) => {
    const name = channelNames.get(issue.raftChannelId);
    return name === undefined
      ? formatMessage({ id: "settings.feishuBridge.deliveries.unknownChannel" })
      : formatMessage({ id: "settings.feishuBridge.pair.channelName" }, { name });
  };

  return (
    <section className="stack-y-3 border-t border-line-hairline pt-4" aria-labelledby="feishu-bridge-deliveries-title" data-testid="feishu-bridge-deliveries">
      <h4 id="feishu-bridge-deliveries-title" className="text-subhead font-semibold text-foreground">
        {formatMessage({ id: "settings.feishuBridge.deliveries.title" })}
      </h4>

      {changed && (
        <Banner intent="warning" density="sm" withIcon onClose={dismissChanged} closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-delivery-changed">
          {formatMessage({ id: "settings.feishuBridge.deliveries.changed" })}
        </Banner>
      )}

      {error && (
        <Banner intent="warning" density="sm" withIcon onClose={dismissError} closeLabel={formatMessage({ id: "common.close" })}
          data-testid="feishu-bridge-delivery-error">
          {formatMessage({ id: error })}
        </Banner>
      )}

      {!listing && readFailed && (
        <Banner intent="warning" density="sm" withIcon role="status" data-testid="feishu-bridge-deliveries-read-failed"
          actions={<Button size="md" variant="outline" onClick={retryRead}>{formatMessage({ id: "settings.feishuBridge.pair.retry" })}</Button>}>
          {formatMessage({ id: "settings.feishuBridge.deliveries.readFailed" })}
        </Banner>
      )}

      {listing && listing.issues.length === 0 && listing.nextAfter !== null && (
        <Text.Sans size="caption" variant="muted" className="block" data-testid="feishu-bridge-deliveries-none-yet">
          {helperText(formatMessage({ id: "settings.feishuBridge.deliveries.noneYet" }), { why: "recovery", about: "Feishu deliveries" })}
        </Text.Sans>
      )}

      {groups.map((group) => (
        <div key={group.kind} className="stack-y-2" data-testid={`feishu-bridge-deliveries-${group.kind}`}>
          <div>
            <div className="text-footnote font-semibold text-foreground">
              {formatMessage({ id: GROUP_TITLE_ID[group.kind] }, { count: group.issues.length })}
            </div>
            <Text.Sans size="caption" variant="muted" className="block">
              {helperText(formatMessage({ id: GROUP_DESCRIPTION_ID[group.kind] }), { why: "consequence", about: "Feishu deliveries" })}
            </Text.Sans>
          </div>
          <ul className="stack-y-2" aria-label={formatMessage({ id: GROUP_TITLE_ID[group.kind] }, { count: group.issues.length })}>
            {group.issues.map((issue) => (
              <DeliveryRow key={issue.deliveryId} issue={issue} channel={channelOf(issue)} busy={busy} onAsk={ask} />
            ))}
          </ul>
        </div>
      ))}

      {listing?.nextAfter && (
        <div>
          <Button size="sm" variant="outline" disabled={loadingMore} onClick={showMore} data-testid="feishu-bridge-deliveries-more">
            {formatMessage({ id: loadingMore ? "common.loading" : "settings.feishuBridge.deliveries.showMore" })}
          </Button>
        </div>
      )}

      <AlertDialog open={open} onOpenChange={openChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {formatMessage({ id: confirming?.decision === "skip" ? "settings.feishuBridge.deliveries.skipTitle" : "settings.feishuBridge.deliveries.retryTitle" },
                { channel: confirming ? channelOf(confirming.issue) : "" })}
            </AlertDialogTitle>
            <AlertDialogClose />
          </AlertDialogHeader>
          <AlertDialogBody>
            <AlertDialogDescription>
              {helperText(formatMessage({
                id: confirming?.decision === "skip" ? "settings.feishuBridge.deliveries.skipDescription" : "settings.feishuBridge.deliveries.retryDescription",
              }), { why: "consequence", about: "Feishu delivery" })}
            </AlertDialogDescription>
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel size="md">{formatMessage({ id: "settings.common.cancel" })}</AlertDialogCancel>
            <AlertDialogAction variant={confirming?.decision === "skip" ? "danger" : "accent"} size="md" onClick={decide}
              data-testid="feishu-bridge-delivery-confirm">
              {formatMessage({ id: confirming?.decision === "skip" ? "settings.feishuBridge.deliveries.skipConfirm" : "settings.feishuBridge.deliveries.retryConfirm" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function DeliveryRow({ issue, channel, busy, onAsk }: {
  issue: FeishuBridgeDeliveryIssue;
  channel: string;
  busy: boolean;
  onAsk: (decision: Decision, issue: FeishuBridgeDeliveryIssue) => void;
}) {
  const { formatMessage, formatDate, locale } = useIntl();
  const retry = useCallback(() => onAsk("retry", issue), [issue, onAsk]);
  const skip = useCallback(() => onAsk("skip", issue), [issue, onAsk]);
  const decided = issue.retryRequested || issue.skipRequested;
  // F5b refuses a retry of a head that never left: it goes out by itself once it can be sent.
  const canRetry = issue.kind !== "awaiting_authorization";
  return (
    <li className="flex min-h-11 items-start justify-between gap-3 rounded-control bg-fill-muted px-3 py-2" data-testid={`feishu-bridge-delivery-${issue.deliveryId}`}>
      <div className="min-w-0 flex-1 stack-y-1">
        <div className="break-words text-callout font-semibold text-foreground">{channel}</div>
        <div className="text-footnote text-foreground">
          <Tooltip content={formatDate(issue.since, { dateStyle: "medium", timeStyle: "short" })}>
            <time dateTime={issue.since}>{formatRelativeTime(issue.since, locale) ?? ""}</time>
          </Tooltip>
        </div>
      </div>
      {/* A decision already recorded takes the buttons' place, in their verb (Kirby #74). */}
      {decided ? (
        <Text.Sans size="caption" variant="muted" className="shrink-0 self-center" data-testid="feishu-bridge-delivery-requested">
          {helperText(formatMessage({
            id: issue.skipRequested ? "settings.feishuBridge.deliveries.skipRequested" : "settings.feishuBridge.deliveries.retryRequested",
          }), { why: "consequence", about: "Feishu delivery" })}
        </Text.Sans>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          {canRetry && (
            <Button size="sm" variant="outline" disabled={busy} onClick={retry}>
              {formatMessage({ id: "settings.feishuBridge.deliveries.retry" })}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={skip}>
            {formatMessage({ id: "settings.feishuBridge.deliveries.skip" })}
          </Button>
        </div>
      )}
    </li>
  );
}
