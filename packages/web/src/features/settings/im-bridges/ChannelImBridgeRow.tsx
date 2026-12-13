import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import {
  Badge,
  Button,
  ListRow,
  ListRowBody,
  ListRowBottom,
  ListRowDescription,
  ListRowSubtitle,
  ListRowTitle,
  ListRowTop,
} from "@botiverse/raft-ui";
import type { ImBridgeChannelLinkResponse, ImBridgeProviderId } from "@botiverse/raft-shared";
import { useAppNavigate } from "../../../hooks/useAppNavigate";
import { imBridgeNoticeText, imBridgeProvidersSelect, imBridgeReasonLine, imBridgeReasonValues, imBridgeRemoteLabel } from "./imBridgeCopy";
import { IM_BRIDGE_LINK_ACTION_LABEL_ID, imBridgeConnectionPath, imBridgeLinkDisplay } from "./imBridgeLinkDisplay";
import type { ImBridgeConnectionSection } from "./imBridgeLinkDisplay";
import { ImBridgeLinkDialog } from "./ImBridgeLinkDialog";
import { ImBridgeProviderIcon } from "./ImBridgeProviderIcon";
import type { ImBridgesClient } from "./imBridgesApi";
import { channelImBridgeOffer, channelImBridgeRowShown } from "./channelImBridgeRowShown";
import { useChannelImBridge } from "./useChannelImBridge";
import { useImBridgeLinkChanges, withImBridgeWaitingAnswer } from "./useImBridgeLinkChanges";

// Channel settings' one "IM bridge" row (v3 4.1), whatever IM it is linked to: the
// provider and the IM side on its second line; when the link isn't syncing, a badge, the reason and its next step;
// Connect or Change at its end (owners and admins). A member sees the row only when the channel is linked, with no
// buttons and "· An owner or admin can fix it". With no IM connected on the server, only an owner or admin sees it,
// pointing to Settings › IM bridges. Read when channel settings open (never on a frequent path).

export function ChannelImBridgeRow({
  client,
  channelId,
  channelLabel,
  canManageHint,
  disabled,
  bridge,
}: {
  client: ImBridgesClient;
  channelId: string;
  /** "#design". */
  channelLabel: string;
  /** The channel's own authority says this viewer manages it: a failed read is said to them, not to members. */
  canManageHint: boolean;
  disabled?: boolean;
  /**
   * The channel's read, when the caller makes it (channel settings, to know whether the row shows before drawing its
   * section). Without it the row reads the channel itself.
   */
  bridge?: ReturnType<typeof useChannelImBridge>;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const appNavigate = useAppNavigate();
  const ownRead = useChannelImBridge(client, channelId, !bridge);
  const { state, stale, reload } = bridge ?? ownRead;
  const changes = useImBridgeLinkChanges(client, reload);
  const [dialogOpen, setDialogOpen] = useState(false);
  const channel = state.kind === "ready" ? state.channel : null;
  // A pending link carries what its last Enable answered, while that binding and epoch are pending (peng 18663 #5).
  const storedLink = channel?.link ?? null;
  const waitingAnswer = changes.waiting.get(channelId);
  const link = useMemo(() => (storedLink ? withImBridgeWaitingAnswer(storedLink, waitingAnswer) : null), [storedLink, waitingAnswer]);
  const canManage = channel?.canManage ?? false;
  const providers = useMemo(() => channel?.providers ?? [], [channel]);
  const { connectable, noneConnected } = useMemo(() => channelImBridgeOffer(providers), [providers]);
  const pausable = link ? providers.find((provider) => provider.id === link.provider)?.capabilities.pausable ?? false : false;

  const openDialog = useCallback(() => setDialogOpen(true), []);
  const closeDialog = useCallback(() => setDialogOpen(false), []);
  const { remember } = changes;
  const changed = useCallback((answer?: ImBridgeChannelLinkResponse) => {
    if (answer) remember(channelId, answer);
    void reload();
  }, [channelId, remember, reload]);
  const openConnection = useCallback((provider: ImBridgeProviderId, section?: ImBridgeConnectionSection) => {
    setDialogOpen(false);
    const path = imBridgeConnectionPath(provider, section);
    appNavigate.toSettings(`im-bridges/${path}`);
  }, [appNavigate]);
  const openSettings = useCallback(() => appNavigate.toSettings("im-bridges"), [appNavigate]);
  const readAgain = useCallback(() => { void reload(); }, [reload]);
  const display = link ? imBridgeLinkDisplay(link, { pausable }) : null;
  // "Change" and "Disconnect" are the row's own Change button (v3 4.1), never a second one.
  const step = display?.action && display.action !== "change" && display.action !== "disconnect" ? display.action : null;
  const runStep = useCallback(() => {
    if (!link || !step) return;
    if (step === "openConnection") openConnection(link.provider);
    else void changes.run(step, link);
  }, [changes, link, openConnection, step]);

  // The same rule channel settings use to count this row (and draw their section): never two that disagree.
  if (!channelImBridgeRowShown(state, canManageHint)) return null;
  if (state.kind === "failed") {
    return (
      <ListRow variant="plain" interactive={false} data-testid="channel-settings-im-bridge" data-state="failed">
        <ListRowBody>
          <ListRowTitle id="channel-settings-im-bridge-label">{formatMessage({ id: "settings.imBridges.channel.title" })}</ListRowTitle>
          <ListRowDescription wrap>{formatMessage({ id: "settings.imBridges.dialog.loadFailed" })}</ListRowDescription>
        </ListRowBody>
        <Button type="button" size="md" variant="outline" className="shrink-0" onClick={readAgain} aria-describedby="channel-settings-im-bridge-label">
          {formatMessage({ id: "settings.imBridges.retry" })}
        </Button>
      </ListRow>
    );
  }

  const title = <ListRowTitle id="channel-settings-im-bridge-label">{formatMessage({ id: "settings.imBridges.channel.title" })}</ListRowTitle>;
  if (!link) {
    return (
      <ListRow variant="plain" interactive={false} data-testid="channel-settings-im-bridge" data-state={noneConnected ? "none-connected" : "not-linked"}>
        <ListRowBody>
          {title}
          <ListRowDescription wrap>
            {noneConnected
              // Only the IMs that are on for this server (Slack alone in production while Feishu's flag is off).
              ? formatMessage({ id: "settings.imBridges.channel.connectFirst" }, { providers: imBridgeProvidersSelect(connectable.map((provider) => provider.id)) })
              : formatMessage({ id: "settings.imBridges.channel.notConnected" })}
          </ListRowDescription>
        </ListRowBody>
        <Button
          type="button"
          size="md"
          variant="outline"
          className="shrink-0"
          disabled={disabled}
          onClick={noneConnected ? openSettings : openDialog}
          aria-describedby="channel-settings-im-bridge-label"
          data-testid="channel-settings-im-bridge-open"
        >
          {formatMessage({ id: noneConnected ? "settings.imBridges.channel.openSettings" : "settings.imBridges.channel.connect" })}
        </Button>
        {dialogOpen && (
          <ImBridgeLinkDialog client={client} channelId={channelId} channelLabel={channelLabel} onClose={closeDialog} onChanged={changed} onOpenConnection={openConnection} />
        )}
      </ListRow>
    );
  }

  const values = imBridgeReasonValues(intl, link.provider, link.remoteConversation.name);
  const reason = display?.reasonId ? formatMessage({ id: display.reasonId }, values) : null;
  const suffix = !canManage && display?.needsManager ? formatMessage({ id: "settings.imBridges.reason.managerCanFix" }) : null;
  const reasonLine = imBridgeReasonLine(intl, reason, suffix);
  return (
    <ListRow variant="plain" interactive={false} className="items-start" data-testid="channel-settings-im-bridge" data-state="linked" data-status={link.status}>
      <ListRowBody>
        <ListRowTop>{title}</ListRowTop>
        <ListRowSubtitle className="flex items-center gap-1.5">
          <ImBridgeProviderIcon provider={link.provider} size="xs" />
          <span className="min-w-0 truncate">{imBridgeRemoteLabel(intl, link.provider, link.remoteConversation.name)}</span>
        </ListRowSubtitle>
        {display?.badge && (
          <ListRowBottom className="flex-wrap items-center gap-x-2 gap-y-1">
            <Badge appearance="soft" variant={display.badge.variant} className="shrink-0" data-testid="channel-settings-im-bridge-badge">
              {formatMessage({ id: display.badge.labelId })}
            </Badge>
            {canManage && step && (
              <Button size="compact" variant="outline" className="shrink-0" disabled={disabled || stale || changes.busy.size > 0} onClick={runStep} data-testid={`channel-settings-im-bridge-step-${step}`}>
                {formatMessage({ id: IM_BRIDGE_LINK_ACTION_LABEL_ID[step] }, values)}
              </Button>
            )}
            {reasonLine && <ListRowDescription wrap className="min-w-0 basis-full" data-testid="channel-settings-im-bridge-reason">{reasonLine}</ListRowDescription>}
          </ListRowBottom>
        )}
        {stale ? (
          // The read after a change failed: what is shown may be old, so its step waits for Try again (Kirby).
          <ListRowBottom className="flex-wrap items-center gap-x-2 gap-y-1">
            <ListRowDescription wrap className="min-w-0 text-warning-strong" role="status" data-testid="channel-settings-im-bridge-notice-unread">
              {imBridgeNoticeText(intl, changes.notice?.kind === "unread" ? changes.notice : { kind: "unread", changed: false })}
            </ListRowDescription>
            <Button size="compact" variant="outline" className="shrink-0" onClick={readAgain}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>
          </ListRowBottom>
        ) : changes.notice && changes.notice.kind !== "unread" && (
          <ListRowDescription wrap className="text-warning-strong" role="status" data-testid={`channel-settings-im-bridge-notice-${changes.notice.kind}`}>
            {imBridgeNoticeText(intl, changes.notice)}
          </ListRowDescription>
        )}
      </ListRowBody>
      {canManage && (
        <Button
          type="button"
          size="md"
          variant="outline"
          className="shrink-0"
          disabled={disabled}
          onClick={openDialog}
          aria-describedby="channel-settings-im-bridge-label"
          data-testid="channel-settings-im-bridge-open"
        >
          {formatMessage({ id: "settings.imBridges.action.change" })}
        </Button>
      )}
      {dialogOpen && (
        <ImBridgeLinkDialog client={client} channelId={channelId} channelLabel={channelLabel} onClose={closeDialog} onChanged={changed} onOpenConnection={openConnection} />
      )}
    </ListRow>
  );
}
