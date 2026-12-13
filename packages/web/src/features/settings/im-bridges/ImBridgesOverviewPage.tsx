import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { Link, useNavigate } from "react-router-dom";
import {
  Badge,
  Button,
  EmptyState,
  EmptyStateContent,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
  ListRow,
  ListRowBody,
  ListRowBottom,
  ListRowChevron,
  ListRowDescription,
  ListRowGroup,
  ListRowSubtitle,
  ListRowTitle,
  ListRowTop,
  Text,
  TextLink,
  helperText,
} from "@botiverse/raft-ui";
import { MessagesSquare } from "lucide-react";
import type { ImBridgeChannelLinkResponse, ImBridgeLink, ImBridgeProviderEntry, ImBridgeProviderId } from "@botiverse/raft-shared";
import ConfirmDialog from "../../../components/ConfirmDialog";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import { ListRowSkeletonList } from "../../../components/ui/Skeleton";
import type { SlackOAuthReturnError } from "../../../components/settings/slackOAuthReturn";
import { useAppNavigate } from "../../../hooks/useAppNavigate";
import type { MessageId } from "../../../i18n/messages";
import { channelDisplayName } from "../../../components/agent/channelDisplayName";
import { useChannelStore } from "../../../store/channelStore";
import { imBridgeProviderDefinition, IM_BRIDGE_PROVIDER_DEFINITIONS } from "./imBridgeProviderDefinitions";
import { ImBridgeChannelField } from "./ImBridgeChannelField";
import { ImBridgeLinkDialog } from "./ImBridgeLinkDialog";
import { ImBridgeLinkRow } from "./ImBridgeLinkRow";
import { imBridgeConnectionProblemId, imBridgeNoticeText, imBridgeProvidersSelect, imBridgeReasonValues } from "./imBridgeCopy";
import { useStatementLine } from "./useStatementLine";
import type { ImBridgeLinkRowIntent } from "./ImBridgeLinkRow";
import { ImBridgeProviderChooser } from "./ImBridgeProviderChooser";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";
import type { ImBridgesClient } from "./imBridgesApi";
import { imBridgeConnectionPath } from "./imBridgeLinkDisplay";
import type { ImBridgeConnectionSection } from "./imBridgeLinkDisplay";
import { useImBridgeLinkChanges, withImBridgeWaitingAnswer } from "./useImBridgeLinkChanges";
import { useImBridgesOverview } from "./useImBridgesOverview";

// Settings › IM bridges as one feature (v3 design §1; ia-proposal §2): the
// server's connections (one per provider), then every linked channel across providers, from one
// `GET /api/im-bridges`. Owners and admins (a provider's `canManage`) get the buttons and menus; members read the same
// page with "· An owner or admin can fix it" after a reason. A provider whose state can't be read says so on its own
// row and lists none of its channels; the rest of the page still shows.
//
// While the first read is out, the page is already drawn as it will stay: the Connections heading, and after 1 second
// (raft-design Feedback) a placeholder row per IM that could be there (Slack, Feishu), on the page's own container,
// which is `aria-busy` until the read answers. The rows that answer take their place; no block is swapped out
// (#proj-raft-ui:#360).

export function ImBridgesOverviewPage({
  client,
  serverSlug,
  oauthReturnError,
  onConnectSlack,
}: {
  client: ImBridgesClient;
  serverSlug: string;
  /** Set when Slack's OAuth callback sent the installer back with a failure. */
  oauthReturnError: SlackOAuthReturnError | null;
  /** Slack's connect and authorize (it leaves for Slack); false when it failed. */
  onConnectSlack: () => Promise<boolean>;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const navigate = useNavigate();
  const appNavigate = useAppNavigate();
  const { state, stale, reload } = useImBridgesOverview(client);
  const changes = useImBridgeLinkChanges(client, reload);
  const [choosing, setChoosing] = useState(false);
  const [disconnecting, setDisconnecting] = useState<ImBridgeLink | null>(null);
  /** The channel IM bridge dialog: a row's Change (its channel), or "Connect a channel" (chosen in the dialog). */
  const [linking, setLinking] = useState<{ channelId: string | null; choosable: boolean } | null>(null);
  const channels = useChannelStore((store) => store.channels);
  const channelNames = useMemo(() => new Map(channels.map((channel) => [channel.id, channel.name])), [channels]);
  /** "#design", as every channel is named on screen (channelDisplayName). */
  const channelLabels = useMemo(
    () => new Map(channels.map((channel) => [channel.id, channelDisplayName(channel, { formatMessage }).label])),
    [channels, formatMessage],
  );
  const statementLine = useStatementLine();
  const base = `/s/${serverSlug}/settings/im-bridges`;

  const loading = state.kind === "loading";
  const overview = state.kind === "ready" ? state.overview : null;
  const providers = useMemo(() => (overview?.providers ?? []).filter((provider) => provider.enabled), [overview]);
  const byId = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);
  const canManage = providers.some((provider) => provider.canManage);
  const connected = providers.filter((provider) => provider.connection !== null || provider.error !== null);
  const links = useMemo(() => [...(overview?.links ?? [])]
    .filter((link) => byId.has(link.provider))
    .sort((a, b) => (channelNames.get(a.raftChannelId) ?? "").localeCompare(channelNames.get(b.raftChannelId) ?? "")), [byId, channelNames, overview]);
  const linkedChannelIds = useMemo(() => new Set((overview?.links ?? []).map((link) => link.raftChannelId)), [overview]);
  const canConnectChannel = providers.some((provider) => provider.canManage && provider.connection !== null && provider.connection.state !== "setting_up");
  const canChooseMore = canManage && providers.some((provider) => provider.canManage && provider.connection === null && provider.error === null);

  const openChooser = useCallback(() => setChoosing(true), []);
  const closeChooser = useCallback(() => setChoosing(false), []);
  const continueWith = useCallback(async (provider: ImBridgeProviderId) => {
    if (provider === "slack") return onConnectSlack();
    setChoosing(false);
    navigate(`${base}/${provider}`);
    return true;
  }, [base, navigate, onConnectSlack]);

  const onIntent = useCallback((intent: ImBridgeLinkRowIntent, link: ImBridgeLink) => {
    if (intent === "openChannel") appNavigate.toChannel(link.raftChannelId);
    else if (intent === "openConnection") navigate(`${base}/${link.provider}`);
    else if (intent === "disconnect") setDisconnecting(link);
    else if (intent === "change") setLinking({ channelId: link.raftChannelId, choosable: false });
    else void changes.run(intent, link);
  }, [appNavigate, base, changes, navigate]);
  const closeDisconnect = useCallback(() => setDisconnecting(null), []);
  const connectChannel = useCallback(() => setLinking({ channelId: null, choosable: true }), []);
  const chooseChannel = useCallback((channelId: string) => setLinking({ channelId, choosable: true }), []);
  const closeLinking = useCallback(() => setLinking(null), []);
  const { remember } = changes;
  const linkingChanged = useCallback((answer?: ImBridgeChannelLinkResponse) => {
    if (answer?.link) remember(answer.link.raftChannelId, answer);
    void reload();
  }, [remember, reload]);
  const openConnection = useCallback((provider: ImBridgeProviderId, section?: ImBridgeConnectionSection) => {
    setLinking(null);
    navigate(`${base}/${imBridgeConnectionPath(provider, section)}`);
  }, [base, navigate]);
  const channelLabel = useCallback((channelId: string | null) => (channelId ? channelLabels.get(channelId) : undefined)
    ?? formatMessage({ id: channelId ? "settings.imBridges.link.unknownChannel" : "settings.imBridges.dialog.thisChannel" }), [channelLabels, formatMessage]);
  const confirmDisconnect = useCallback(async () => {
    if (!disconnecting) return;
    await changes.run("disconnect", disconnecting);
  }, [changes, disconnecting]);

  if (state.kind === "failed") {
    return (
      <Banner
        intent="warning"
        density="lg"
        withIcon
        data-testid="im-bridges-overview-failed"
        actions={<Button variant="default" size="md" onClick={reload}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
      >
        {helperText(formatMessage({ id: "settings.imBridges.loadFailed" }), { why: "recovery", about: "IM bridges" })}
      </Banner>
    );
  }

  // A member on a server with nothing connected: one empty state that says who can connect.
  if (!loading && !canManage && connected.length === 0) {
    return (
      <EmptyState data-testid="im-bridges-member-empty">
        <EmptyStateContent>
          <EmptyStateIcon><MessagesSquare /></EmptyStateIcon>
          <EmptyStateTitle>{formatMessage({ id: "settings.imBridges.empty.title" })}</EmptyStateTitle>
          <EmptyStateDescription>
            {helperText(formatMessage({ id: "settings.imBridges.empty.member" }, { providers: imBridgeProvidersSelect(providers.map((provider) => provider.id)) }), { why: "audience", about: "IM bridges" })}
          </EmptyStateDescription>
        </EmptyStateContent>
      </EmptyState>
    );
  }

  return (
    <div className="stack-y-6" aria-busy={loading || undefined} data-testid="im-bridges-overview">
      {oauthReturnError && (
        <Banner
          intent="warning"
          density="lg"
          withIcon
          title={formatMessage({ id: "settings.slackBridge.oauthReturn.title" })}
          data-testid="slack-oauth-return-error"
        >
          {helperText(formatMessage({ id: oauthReturnError.messageId }, { code: oauthReturnError.code }), { why: "recovery", about: "Slack authorization" })}
        </Banner>
      )}
      {!loading && !canManage && (
        <Text.Sans variant="muted" className="block" data-testid="im-bridges-read-only">
          {helperText(formatMessage({ id: "settings.imBridges.readOnly" }), { why: "audience", about: "IM bridges" })}
        </Text.Sans>
      )}
      {changes.notice && changes.notice.kind !== "unread" && (
        <Banner
          intent={changes.notice.kind === "changed" ? "info" : "warning"}
          density="sm"
          withIcon
          onClose={changes.dismiss}
          closeLabel={formatMessage({ id: "common.close" })}
          data-testid={`im-bridges-notice-${changes.notice.kind}`}
        >
          {helperText(imBridgeNoticeText(intl, changes.notice), { why: "recovery", about: "a channel's IM bridge" })}
        </Banner>
      )}
      {stale && (
        // The last read failed, so what is shown may be old: say so, and hold every row's actions until a read
        // succeeds (peng 18656 #3; Kirby).
        <Banner
          intent="warning"
          density="sm"
          withIcon
          actions={<Button variant="default" size="sm" onClick={reload}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
          data-testid="im-bridges-notice-unread"
        >
          {helperText(
            imBridgeNoticeText(intl, changes.notice?.kind === "unread" ? changes.notice : { kind: "unread", changed: false }),
            { why: "recovery", about: "IM bridges" },
          )}
        </Banner>
      )}

      <section aria-labelledby="im-bridges-connections" data-testid="im-bridges-connections">
        <SectionHeader
          className="mb-3"
          label={<span id="im-bridges-connections">{formatMessage({ id: "settings.imBridges.connections" })}</span>}
          action={canChooseMore && connected.length > 0 ? (
            <TextLink variant="strong" onClick={openChooser} data-testid="im-bridges-connect-im">
              {formatMessage({ id: "settings.imBridges.connectIm" })}
            </TextLink>
          ) : undefined}
        />
        <ListRowGroup>
          {loading
            // Not drawn for the first second, so a quick read goes straight to its rows.
            ? <ListRowSkeletonList count={IM_BRIDGE_PROVIDER_DEFINITIONS.length} variant="plain" leading description data-testid="im-bridges-overview-loading-row" />
            : connected.length > 0
            ? connected.map((provider) => (
              <ConnectionRow
                key={provider.id}
                provider={provider}
                href={`${base}/${provider.id}`}
                statementLine={statementLine}
                onRetry={reload}
              />
            ))
            // Nothing connected yet (an owner or admin): the providers they can connect, each with Connect (v3 §1.2).
            : IM_BRIDGE_PROVIDER_DEFINITIONS.flatMap((definition) => {
              const provider = byId.get(definition.id);
              return provider?.canManage ? [<ConnectableRow key={definition.id} provider={provider} onConnect={continueWith} />] : [];
            })}
        </ListRowGroup>
      </section>

      {(links.length > 0 || canConnectChannel) && (
        <section aria-labelledby="im-bridges-links" data-testid="im-bridges-links">
          <SectionHeader
            className="mb-3"
            label={<span id="im-bridges-links">{formatMessage({ id: "settings.imBridges.links" })}</span>}
            action={canConnectChannel ? (
              <TextLink variant="strong" onClick={connectChannel} data-testid="im-bridges-connect-channel">
                {formatMessage({ id: "settings.imBridges.connectChannel" })}
              </TextLink>
            ) : undefined}
          />
          {links.length === 0 && (
            <Text.Sans size="small" className="block" data-testid="im-bridges-links-empty">
              {formatMessage({ id: "settings.imBridges.links.empty" })}
            </Text.Sans>
          )}
          {links.length > 0 && <ListRowGroup>
            {links.map((link) => {
              const provider = byId.get(link.provider)!;
              return (
                <ImBridgeLinkRow
                  key={link.bindingId}
                  link={withImBridgeWaitingAnswer(link, changes.waiting.get(link.raftChannelId))}
                  channelLabel={channelLabels.get(link.raftChannelId) ?? null}
                  pausable={provider.capabilities.pausable}
                  canManage={provider.canManage}
                  busy={stale || changes.busy.has(link.raftChannelId)}
                  canChange
                  onIntent={onIntent}
                />
              );
            })}
          </ListRowGroup>}
        </section>
      )}

      {linking && (
        <ImBridgeLinkDialog
          client={client}
          channelId={linking.channelId}
          channelLabel={channelLabel(linking.channelId)}
          channelField={linking.choosable ? <ImBridgeChannelField linkedChannelIds={linkedChannelIds} value={linking.channelId} onValueChange={chooseChannel} /> : undefined}
          onClose={closeLinking}
          onChanged={linkingChanged}
          onOpenConnection={openConnection}
        />
      )}
      {choosing && <ImBridgeProviderChooser providers={providers} onContinue={continueWith} onClose={closeChooser} />}
      {disconnecting && (
        <ConfirmDialog
          title={formatMessage(
            { id: "settings.imBridges.disconnectLink.title" },
            {
              channel: channelLabels.get(disconnecting.raftChannelId) ?? formatMessage({ id: "settings.imBridges.link.unknownChannel" }),
              remote: imBridgeReasonValues(intl, disconnecting.provider, disconnecting.remoteConversation.name).remote,
            },
          )}
          message={formatMessage({ id: "settings.imBridges.disconnectLink.body" })}
          confirmLabel={formatMessage({ id: "settings.imBridges.action.disconnect" })}
          loadingLabel={formatMessage({ id: "settings.imBridges.disconnecting" })}
          confirmVariant="warning"
          confirmTestId="im-bridge-disconnect-confirm"
          onConfirm={confirmDisconnect}
          onClose={closeDisconnect}
        />
      )}
    </div>
  );
}

function ConnectionRow({
  provider,
  href,
  statementLine,
  onRetry,
}: {
  provider: ImBridgeProviderEntry;
  href: string;
  statementLine: (statement: { byUserId: string; at: string }) => string;
  onRetry: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const definition = imBridgeProviderDefinition(provider.id);
  const providerName = formatMessage({ id: definition.nameId });
  const connection = provider.connection;

  if (provider.error !== null || !connection) {
    // Its state couldn't be read: none of its channels are listed, and it says so here (v3 §1.4).
    return (
      <ListRow variant="plain" interactive={false} data-testid={`im-bridges-connection-${provider.id}`} data-error="">
        <ImBridgeProviderIcon provider={provider.id} size="md" />
        <ListRowBody>
          <ListRowTitle>{providerName}</ListRowTitle>
          <ListRowDescription wrap>{formatMessage({ id: "settings.imBridges.providerUnavailable" }, { provider: providerName })}</ListRowDescription>
        </ListRowBody>
        <Button variant="outline" size="sm" onClick={onRetry} className="shrink-0">{formatMessage({ id: "settings.imBridges.retry" })}</Button>
      </ListRow>
    );
  }

  const badgeId: MessageId | null = connection.state === "setting_up"
    ? "settings.imBridges.connection.settingUp"
    : connection.state === "needs_attention" ? "settings.imBridges.connection.needsAttention" : null;
  const problemId = connection.state === "connected" ? null : imBridgeConnectionProblemId(provider.id, connection.health.reason);
  // Feishu's connection-wide statement: who made it, or (owners and admins) that it is the next step.
  const statement = connection.groupMsgStatement;
  const nextStatement = provider.id === "feishu" && provider.canManage && statement === null && connection.state === "connected";
  const subtitle = [
    providerName,
    formatMessage({ id: "settings.imBridges.connection.channels" }, { count: connection.linkCount }),
    ...(statement ? [statementLine(statement)] : []),
  ].join(" · ");

  return (
    <ListRow variant="plain" render={<Link to={href} />} data-testid={`im-bridges-connection-${provider.id}`} data-state={connection.state}>
      <ImBridgeProviderIcon provider={provider.id} size="md" />
      <ListRowBody>
        <ListRowTop>
          <ListRowTitle>{connection.accountName ?? providerName}</ListRowTitle>
        </ListRowTop>
        <ListRowSubtitle>{subtitle}</ListRowSubtitle>
        {(badgeId || problemId || nextStatement) && (
          <ListRowBottom className="flex-wrap items-center gap-x-2 gap-y-1">
            {badgeId && <Badge appearance="soft" variant="warning" className="shrink-0">{formatMessage({ id: badgeId })}</Badge>}
            {(problemId || nextStatement) && (
              <ListRowDescription wrap>
                {formatMessage({ id: problemId ?? "settings.imBridges.statement.next" })}
              </ListRowDescription>
            )}
          </ListRowBottom>
        )}
      </ListRowBody>
      <ListRowChevron />
    </ListRow>
  );
}

function ConnectableRow({ provider, onConnect }: { provider: ImBridgeProviderEntry; onConnect: (provider: ImBridgeProviderId) => Promise<boolean> }) {
  const { formatMessage } = useIntl();
  const definition = imBridgeProviderDefinition(provider.id);
  const [busy, setBusy] = useState(false);
  // A connect that didn't start says so under the row, and the button tries again (peng 18656 #4).
  const [failed, setFailed] = useState(false);
  const connect = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    const started = await onConnect(provider.id);
    setBusy(false);
    if (!started) setFailed(true);
  }, [onConnect, provider.id]);
  return (
    <ListRow variant="plain" interactive={false} data-testid={`im-bridges-connectable-${provider.id}`}>
      <ImBridgeProviderIcon provider={provider.id} size="md" />
      <ListRowBody>
        <ListRowTitle>{formatMessage({ id: definition.nameId })}</ListRowTitle>
        <ListRowSubtitle>
          {formatMessage({ id: "settings.imBridges.provider.howAndDuration" }, { how: formatMessage({ id: definition.howToConnectId }), duration: formatMessage({ id: definition.durationId }) })}
        </ListRowSubtitle>
        {failed && (
          <ListRowBottom>
            <ListRowDescription wrap data-testid={`im-bridges-connectable-${provider.id}-failed`}>
              {formatMessage({ id: "settings.imBridges.choose.failed" })}
            </ListRowDescription>
          </ListRowBottom>
        )}
      </ListRowBody>
      <Button variant="outline" size="md" loading={busy} onClick={connect} className="shrink-0">
        {formatMessage({ id: failed ? "settings.imBridges.retry" : "settings.imBridges.connect" })}
      </Button>
    </ListRow>
  );
}
