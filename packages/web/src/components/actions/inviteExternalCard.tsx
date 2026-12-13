// An agent's channel:invite_external card (#wg-rbac:#123), the frame's part
// of it. Its spec has no button: who may send is the viewer's (the host's
// owner or admin, federateChannels: useActionCardAccess), and the addresses
// never travel with the card, only their count. So the spec card draws, by
// the card's type and only for a viewer who may act on it, its two buttons:
//
//   - Invite people (Connect servers on a card with no addresses): reads the
//     card's addresses at the click (GET /actions/:id/external-invite-addresses,
//     which answers only someone who may send them, while the card is open and
//     its flag on) and opens the regular "Invite people outside" dialog with
//     them filled in. They live only in that dialog while it is open, never in
//     the message. A card with no addresses opens that dialog's "Connect your
//     servers" straight away, with no Back, never the email step (connectOnly;
//     with no server the viewer can connect, it says so and offers only
//     Cancel). Whatever the person then sends or connects there, as
//     themselves through the dialog's own routes, marks the card executed
//     (mark-executed; the server decides from what happened whether it was
//     handled, and records the card's own count).
//   - Decline: the card's close (POST /actions/:id/close), which the server
//     runs for an invite card as its Decline, flag or not; nothing is sent.
//
// Since action-card.v1 schemaVersion 11 the spec can hold these buttons
// itself: Invite people as an `open` of intent `invite_external` (the frame
// runs `open` below for it) and Decline as a `close` (useActionCardSpecClose).
// The frame draws each of its own only while the spec has none for it (today's
// builder puts neither in the spec, so the frame still draws both).
//
// Everyone else reads the card (its title says how many people, or that it
// asks to connect servers) with no button and never an address. Done, it
// reads "Handled by <name> · <time>" whatever was sent or connected
// (CommittedByLine); declined, "Declined by <name> · <time>".

import { useCallback, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, MessageActionCardActions } from "@botiverse/raft-ui";
import { isClosedActionCard } from "@botiverse/raft-shared";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import api from "../../api/client";
import { deferredDialog } from "../../boot/deferredUi";
import type { MessageId } from "../../i18n/messages";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useServerStore } from "../../store/serverStore";
import { apiErrorStatus } from "../externalInvite/externalInviteAccept";
import { actionCardErrorText, readActionCardFormSubmitFailure } from "./actionCardCommon";
import type { ActionCardMutationResponse } from "./actionCardCommon";
import type { ActionCardDialogFunnel, MarkActionCardExecuted } from "./actionCardIntentFlows";
import { ActionCardClosedByLine } from "./ActionCardClosedByLine";
import { closeActionCard } from "./questionCardClose";

// Opened from a card on a click: out of the first download (boot/deferredUi).
const AddExternalMemberDialog = deferredDialog(() => import("../channel/AddExternalMemberDialog"));

/** What the frame knows when it draws the buttons. */
interface InviteCardFrame {
  /** The viewer may act on the card and it waits on them (not done, not ended). */
  show: boolean;
  /** Not frozen or busy: a press may change the card now. */
  canMutate: boolean;
  needsReconfirmation: boolean;
  reconfirm: () => void;
  reconfirming: boolean;
  /** The spec has its own Invite people (`open` invite_external): the frame draws none. */
  specInvites: boolean;
  /** The spec has its own close (Decline): the frame draws none. */
  specCloses: boolean;
}

export interface InviteExternalCard {
  /** Done, whether the result shows: not on a card with no addresses ("0 addresses on the card" says nothing). */
  showsResult: boolean;
  /** Declined: who declined it and when; null otherwise. */
  declinedLine: ReactNode;
  /** The card's buttons, for a viewer who may act on it; null otherwise. */
  actions: (frame: InviteCardFrame) => ReactNode;
  /** Whether the card is an invite card: the spec's `open` invite_external has something to open. */
  available: boolean;
  /** Invite people (Connect servers on a card with no addresses): reads the addresses and opens the dialog. */
  open: () => Promise<void>;
  /** The invite dialog, while it is open. */
  dialog: ReactNode;
}

export function useInviteExternalCard({ messageId, metadata, dialogFunnel, markExecuted, applyMutation, setError }: {
  messageId: string;
  metadata: ActionCardMetadata;
  dialogFunnel: ActionCardDialogFunnel;
  markExecuted: MarkActionCardExecuted;
  applyMutation: (mutation: ActionCardMutationResponse) => void;
  setError: (error: string | null) => void;
}): InviteExternalCard {
  const { formatMessage } = useIntl();
  const action = metadata.action.type === "channel:invite_external" ? metadata.action : null;
  const channel = useChannelStore((state) => (action ? findStoredChannel(state, action.channel) : undefined));
  const serverName = useServerStore((state) => state.current?.name ?? "");
  // The addresses while the dialog is open (null: closed); never kept past it.
  const [emails, setEmails] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<"open" | "decline" | null>(null);
  // One mark-executed per opening: a connect, then a send, in the same dialog is one handling.
  const markedRef = useRef(false);

  const open = useCallback(async () => {
    setError(null);
    setBusy("open");
    try {
      const { data } = await api.get<{ emails?: unknown }>(`/actions/${messageId}/external-invite-addresses`);
      const read = Array.isArray(data?.emails) ? data.emails.filter((email): email is string => typeof email === "string") : [];
      markedRef.current = false;
      dialogFunnel.open();
      setEmails(read);
    } catch (err) {
      // One 404 for every reason (anti-probe): handled, declined or expired meanwhile, or the card's flag off.
      setError(apiErrorStatus(err) === 404
        ? formatMessage({ id: "actionCard.inviteExternal.unavailable" })
        : actionCardErrorText(err, formatMessage({ id: "actionCard.executeFailed" })));
    } finally {
      setBusy(null);
    }
  }, [dialogFunnel, formatMessage, messageId, setError]);

  const close = useCallback(() => {
    dialogFunnel.close();
    setEmails(null);
  }, [dialogFunnel]);

  // Invites sent or a server connected: the card is marked executed, which the server checks against what happened.
  const done = useCallback(() => {
    if (markedRef.current) return;
    markedRef.current = true;
    dialogFunnel.succeeded();
    dialogFunnel.submitStart();
    void markExecuted.externalInvites();
  }, [dialogFunnel, markExecuted]);

  const decline = useCallback(async () => {
    setError(null);
    setBusy("decline");
    try {
      applyMutation(await closeActionCard(messageId));
    } catch (err) {
      const failure = readActionCardFormSubmitFailure(err, formatMessage({ id: "actionCard.executeFailed" }));
      // Handled first: the card says by whom. Any other refusal in the server's words.
      if (failure.kind === "already_executed" || failure.kind === "ended") applyMutation({ messageId, metadata: failure.metadata });
      else if (failure.kind === "failed") setError(failure.message);
    } finally {
      setBusy(null);
    }
  }, [applyMutation, formatMessage, messageId, setError]);

  const openClick = useCallback(() => { void open(); }, [open]);
  const declineClick = useCallback(() => { void decline(); }, [decline]);

  const actions = ({ show, canMutate, needsReconfirmation, reconfirm, reconfirming, specInvites, specCloses }: InviteCardFrame): ReactNode => {
    // The spec's own buttons say both; when the card is to be confirmed again, the spec's Invite people says Confirm Again.
    if (!action || !show || (specInvites && (specCloses || needsReconfirmation))) return null;
    const disabled = !canMutate || busy !== null;
    const label = (id: MessageId, pressed: boolean) => formatMessage({ id: pressed ? "actionCard.busy.working" : id });
    return (
      <MessageActionCardActions data-action-card-stack="actions">
        {needsReconfirmation ? (
          <Button type="button" size="md" variant="outline" className="max-w-full" disabled={!canMutate} loading={reconfirming} onClick={reconfirm} data-action-card-frame-button="reconfirm">
            {formatMessage({ id: reconfirming ? "actionCard.busy.reconfirming" : "actionCard.reconfirm" })}
          </Button>
        ) : (
          <>
            {specInvites ? null : (
              <Button type="button" size="md" variant="outline" className="max-w-full" disabled={disabled} loading={busy === "open"} onClick={openClick} data-action-card-frame-button="invite-external">
                {label(action.addresses > 0 ? "actionCard.verb.inviteExternal" : "actionCard.verb.connectOwnServers", busy === "open")}
              </Button>
            )}
            {specCloses ? null : (
              <Button type="button" size="md" variant="outline" className="max-w-full" disabled={disabled} loading={busy === "decline"} onClick={declineClick} data-action-card-frame-button="decline">
                {label("actionCard.verb.declineInvite", busy === "decline")}
              </Button>
            )}
          </>
        )}
      </MessageActionCardActions>
    );
  };

  const channelType = channel?.type === "channel" || channel?.type === "private" ? channel.type : "joint";
  const dialog = action && emails !== null ? (
    <AddExternalMemberDialog
      channelId={action.channel}
      channelType={channelType}
      serverName={serverName}
      inviteEntry="action_card"
      initialEmails={emails.join(", ")}
      connectOnly={action.addresses === 0}
      onClose={close}
      onDone={done}
    />
  ) : null;

  return {
    showsResult: !(action && metadata.result?.kind === "external-invites" && metadata.result.addresses === 0),
    declinedLine: action && isClosedActionCard(metadata) ? <ActionCardClosedByLine metadata={metadata} declined /> : null,
    actions,
    available: action !== null,
    open,
    dialog,
  };
}
