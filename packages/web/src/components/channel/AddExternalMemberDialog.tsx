import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import DialogCard from "../ui/DialogCard";
import { ExternalInviteSteps } from "./ExternalInviteSteps";
import { ConnectYourServersDialog } from "./DeferredConnectYourServersDialog";
import { useMemberConnectRows, useMemberConnectRowsOncePrivate } from "./memberConnect";
import { useChannelStore } from "../../store/channelStore";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useExternalInviteTracker } from "../../analytics/externalInvites";
import type { ExternalInviteEntry } from "../../analytics/externalInvites";

/**
 * Invite People Outside <server> (#wg-rbac:#16, design v5.0 A2; regular flow
 * #wg-rbac:#125): a host Server owner or admin pastes up to 20 emails, checks
 * what the server makes of them, then sends. A public channel becomes private
 * with the first invite, and the dialog says so before anything is sent.
 *
 * One way in per intent: the emails invite a few people (each one's situation
 * is decided on their own invite page); a partner's whole team is told in the
 * email that they can connect their server instead; connecting a server of
 * the viewer's own is "Connect your servers", the footer's quiet link, which
 * opens that dialog over this one (Back returns to the emails as typed). It lists only the servers the viewer
 * can connect now (they own or administer it, it isn't in the channel), and
 * the link is not drawn without one; the connect route checks the viewer's
 * role on each server again, so the list only spares a refused click.
 * A public channel takes no member's connect: the link is there all the
 * same for a viewer with a server to connect, and the dialog it opens
 * connects through the host's own connect, making the channel private, for
 * whoever may (federateChannels), or says to ask an owner or admin
 * (#wg-rbac:#127).
 *
 * `initialEmails`: the emails field filled in (an agent's channel:invite_external card).
 * `connectOnly` (that card with no addresses, which only asks to connect
 * servers; Kirby): Connect your servers opens straight away, always, with no
 * invite dialog beneath it, so it has no Back (the ×, Esc and Cancel close
 * it). With no server the viewer can connect, it says so where the list would
 * be and offers only Cancel (sayWhenEmpty); the email step never opens.
 * `onDone`: something went through, invites sent or a server of the viewer's
 * connected (that card is then marked handled); said before the dialog closes.
 */
export default function AddExternalMemberDialog({
  channelId,
  channelType,
  serverName,
  onClose,
  layer,
  inviteEntry,
  initialEmails = "",
  connectOnly = false,
  onDone,
}: {
  channelId: string;
  channelType: "channel" | "private" | "joint";
  serverName: string;
  onClose: () => void;
  layer?: number;
  /** What opened it (product events: `external_invite_opened.entry`). */
  inviteEntry: ExternalInviteEntry;
  initialEmails?: string;
  connectOnly?: boolean;
  onDone?: () => void;
}) {
  const { formatMessage } = useIntl();
  // Every way out (the ×, Esc, Cancel, the upgrade, a send that went through) is one close.
  const tracker = useExternalInviteTracker("existing_channel", inviteEntry);
  const close = useCallback(() => {
    tracker.closed();
    onClose();
  }, [onClose, tracker]);
  const sent = useCallback(() => {
    onDone?.();
    close();
  }, [close, onDone]);
  const channel = useChannelStore((s) => s.channels.find((row) => row.id === channelId));
  const channelName = channel?.name ?? "";
  // The viewer's servers they can connect to this channel now; the rest aren't offered.
  const { rows } = useMemberConnectRows(channel);
  const eligibleRows = useMemo(() => rows.filter((row) => row.state === "eligible"), [rows]);
  const rowsOncePrivate = useMemberConnectRowsOncePrivate(channel);
  const publicChannel = channel?.type === "channel";
  // Who may make it private by connecting (the host's owner or admin); a member who invites can't.
  const canMakePrivate = Boolean(useServerPermissions().capabilities.federateChannels);
  const publicConnect = useMemo(() => (publicChannel ? { canMakePrivate } : undefined), [publicChannel, canMakePrivate]);
  const connectRows = publicChannel ? rowsOncePrivate : eligibleRows;
  const [connecting, setConnecting] = useState(false);
  const openConnect = useCallback(() => setConnecting(true), []);
  const closeConnect = useCallback(() => setConnecting(false), []);
  const connectType = channel?.type === "joint" ? "joint" : channel?.type === "private" || publicChannel ? "private" : null;
  if (connectOnly) {
    return (
      <ConnectYourServersDialog
        channelId={channelId}
        channelName={channelName}
        // A channel not read yet has no rows to choose, so its type changes no words here.
        channelType={connectType ?? (channelType === "joint" ? "joint" : "private")}
        hostName={serverName}
        guest={false}
        rows={connectRows}
        hostAdmin
        publicChannel={publicConnect}
        onClose={close}
        onConnected={onDone}
        sayWhenEmpty
      />
    );
  }
  return (
    <DialogCard
      title={formatMessage({ id: "channel.externalInvite.title" }, { server: serverName })}
      onClose={close}
      narrow="sheet"
      layer={layer}
      testId="add-external-member-dialog"
    >
      <ExternalInviteSteps
        channelId={channelId}
        willBecomePrivate={channelType === "channel"}
        dismissLabel={formatMessage({ id: "settings.common.cancel" })}
        onDismiss={close}
        onSent={sent}
        initialText={initialEmails}
        channelName={channelName}
        tracker={tracker}
        onConnectServers={connectType && connectRows.length > 0 ? openConnect : undefined}
      />
      {/* In this dialog's tree, so it stacks over it (Esc closes only it) and focus goes back to the link. */}
      {connecting && connectType ? (
        <ConnectYourServersDialog
          channelId={channelId}
          channelName={channelName}
          channelType={connectType}
          hostName={serverName}
          guest={false}
          rows={connectRows}
          hostAdmin
          publicChannel={publicConnect}
          onBack={closeConnect}
          onClose={close}
          onConnected={onDone}
        />
      ) : null}
    </DialogCard>
  );
}
