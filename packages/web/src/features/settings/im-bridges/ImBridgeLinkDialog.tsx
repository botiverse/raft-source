import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import type { ImBridgeChannelLinkResponse, ImBridgeChannelProvider, ImBridgeLink, ImBridgeProviderId } from "@botiverse/raft-shared";
import ConfirmDialog from "../../../components/ConfirmDialog";
import { showToast } from "../../../components/toastBridge";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import { imBridgeConversationLabel, imBridgeLinkedToast, imBridgeReasonValues, imBridgeSavedLead } from "./imBridgeCopy";
import { IM_BRIDGE_LINK_ACTION_LABEL_ID, imBridgeWaitingDisplay } from "./imBridgeLinkDisplay";
import type { ImBridgeConnectionSection, ImBridgeLinkAction } from "./imBridgeLinkDisplay";
import { ImBridgeConversationPicker } from "./ImBridgeConversationPicker";
import { imBridgeProviderDefinition } from "./imBridgeProviderDefinitions";
import { imBridgeConversationRefusal, isImBridgeConnectionChanged, isImBridgeConnectionRefusal, isImBridgeLinkChanged } from "./imBridgesApi";
import type { ImBridgesClient } from "./imBridgesApi";
import { useChannelImBridge } from "./useChannelImBridge";

// One channel's IM bridge dialog (v3 4.2–4.5): connect (choose the IM, then its
// channel or group, then Connect) or change (the same, with Save and an Actions section: pause or resume where the
// provider can pause one link, and disconnect). Everything goes through the channel endpoints. What the channel's
// row then shows follows the answer's `link.status` (Kirby ec102725): a link that syncs closes the dialog with a
// toast; one saved but not yet syncing keeps the dialog open with what is still missing and the one step that helps.
// A 409 `im_bridge_link_changed` reads the channel again first, then says so, and redoes nothing. Choosing another
// conversation for a linked channel (after a confirmation) is one PUT naming the link shown (`replaces`): the server
// removes it and saves the new one in one transaction, so a refusal leaves the channel as it was (#87 option A).

/** The providers a channel can be offered: usable ones, and connected ones that need attention or couldn't be read. */
function offeredProviders(providers: readonly ImBridgeChannelProvider[]): ImBridgeChannelProvider[] {
  return providers.filter((provider) => provider.usable || provider.unusableReason === "needs_attention" || provider.unusableReason === "unavailable");
}

export interface ImBridgeLinkDialogProps {
  client: ImBridgesClient;
  /** The channel; null until one is chosen in `channelField` (Settings' "Connect a channel"). */
  channelId: string | null;
  /** "#design", for the title and the sentences. */
  channelLabel: string;
  /** Settings' "Connect a channel": the Raft channel picker above the rest. */
  channelField?: ReactNode;
  onClose: () => void;
  /**
   * Something was stored (linked, waiting, paused, resumed, disconnected) or refused as changed: the caller reads its
   * state again. A link's answer comes along, so the row keeps what is still missing (peng 18663 #5).
   */
  onChanged: (answer?: ImBridgeChannelLinkResponse) => void;
  /** Leaves for the provider's connection page (its status block says what to do). */
  /** Opens the provider's connection page; at `section` when given (Confirm access: its group_msg statement). */
  onOpenConnection: (provider: ImBridgeProviderId, section?: ImBridgeConnectionSection) => void;
}

export function ImBridgeLinkDialog(props: ImBridgeLinkDialogProps) {
  const { onClose } = props;
  const openChange = useCallback((open: boolean) => { if (!open) onClose(); }, [onClose]);
  return (
    <Dialog open onOpenChange={openChange}>
      <DialogContent size="md" data-testid="im-bridge-link-dialog">
        {/* Drawn afresh for each channel: one channel's state, choices or notices never show for another. */}
        <LinkDialogContent key={props.channelId ?? "none"} {...props} />
      </DialogContent>
    </Dialog>
  );
}

type Busy = null | "save" | "pause" | "resume" | "disconnect";

/** Another conversation chosen for a linked channel: one PUT that names the link shown, which it replaces. */
type Replacing = { seen: ImBridgeLink; request: { provider: ImBridgeProviderId; conversationId: string }; label: string };

function LinkDialogContent({ client, channelId, channelLabel, channelField, onClose, onChanged, onOpenConnection }: ImBridgeLinkDialogProps) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { state, stale, reload, readNow } = useChannelImBridge(client, channelId, channelId !== null);
  const channel = state.kind === "ready" ? state.channel : null;
  const link = channel?.link ?? null;
  // The dialog's own read decides what it offers: one that says this viewer can't manage the channel shows no
  // choices and no actions (peng 18663 #6).
  const readOnly = channel !== null && !channel.canManage;
  // A save still out when this content goes (another channel chosen, the dialog closed) never closes what is there
  // then (peng 18663 #2).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const closeIfShown = useCallback(() => { if (alive.current) onClose(); }, [onClose]);
  const offered = useMemo(() => offeredProviders(channel?.providers ?? []), [channel]);
  // One IM to offer (prod with Feishu off): the title and the lead name it, not "an IM" (Kirby 7b3f5c0a).
  const sole = offered.length === 1 ? offered[0] : null;
  const [providerChoice, setProviderChoice] = useState<ImBridgeProviderId | null>(null);
  const [conversationChoice, setConversationChoice] = useState<string | null>(null);
  const [conversationLabel, setConversationLabel] = useState<string | null>(null);
  const [confirmingReplace, setConfirmingReplace] = useState<Replacing | null>(null);
  // "connectionChanged": the link is as it was, but the chosen IM's connection changed meanwhile (`confirmFor`).
  // "taken" / "unavailable": the conversation chosen (`refusedLabel`) can't be had; choose another.
  const [notice, setNotice] = useState<"changed" | "failed" | "connectionChanged" | "taken" | "unavailable" | null>(null);
  const [confirmFor, setConfirmFor] = useState<ImBridgeProviderId | null>(null);
  const [refusedLabel, setRefusedLabel] = useState<string | null>(null);
  // Bumped to read the conversation list again (after a refusal about one of them).
  const [listVersion, setListVersion] = useState(0);
  const [refusedFor, setRefusedFor] = useState<ImBridgeProviderId | null>(null);
  const [saved, setSaved] = useState<{ link: ImBridgeLink; waitingReason: string | null } | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState<ImBridgeLink | null>(null);

  const provider = offered.find((entry) => entry.id === (providerChoice ?? link?.provider))
    ?? offered.find((entry) => entry.usable)
    ?? offered[0]
    ?? null;
  const conversationId = conversationChoice ?? (link && provider?.id === link.provider ? link.remoteConversation.id : null);
  const linkProvider = link ? channel?.providers.find((entry) => entry.id === link.provider) ?? null : null;

  // A "taken" / "unavailable" notice is about the conversation refused; another choice drops it (the list keeps a
  // taken one unselectable) (peng c9338beb).
  const dropRefusal = useCallback(() => {
    setNotice((current) => (current === "taken" || current === "unavailable" ? null : current));
    setRefusedLabel(null);
  }, []);
  const chooseProvider = useCallback((next: ImBridgeProviderId) => {
    setProviderChoice(next);
    setConversationChoice(null);
    setConversationLabel(null);
    setRefusedFor(null);
    dropRefusal();
  }, [dropRefusal]);
  const chooseConversation = useCallback((id: string, label: string) => {
    setConversationChoice(id);
    setConversationLabel(label);
    dropRefusal();
  }, [dropRefusal]);
  // Someone else's change took effect: the dialog shows it as it is now, its choices with it; what this person had
  // chosen is dropped, to be chosen again (Kirby 4.5).
  const forgetChoices = useCallback(() => {
    setProviderChoice(null);
    setConversationChoice(null);
    setConversationLabel(null);
    setRefusedFor(null);
  }, []);
  /** Someone else changed the link: read it first, then say so (Kirby e59c4edf); nothing is redone. */
  const changedElsewhere = useCallback(async () => {
    setSaved(null);
    forgetChoices();
    onChanged();
    await reload();
    setNotice("changed");
  }, [forgetChoices, onChanged, reload]);
  // A connect whose outcome is still unknown because the read after it failed: Try again settles it.
  const unsettled = useRef<{ request: { provider: ImBridgeProviderId; conversationId: string }; seen: ImBridgeLink | null } | null>(null);

  /**
   * After a connect whose answer was lost: read what is there now, and say it as that answer would have (peng, Kirby
   * 4.4). The link asked for, syncing: closed with the toast. Saved and waiting: the saved state with its step.
   * Still the link it was to replace (`seen`), or none: nothing changed, and the failure stands. Another link: shown
   * as read, said as changed. The row reads again too.
   */
  const settle = useCallback(async (request: { provider: ImBridgeProviderId; conversationId: string }, seen: ImBridgeLink | null) => {
    const fresh = await readNow();
    onChanged();
    unsettled.current = fresh ? null : { request, seen };
    if (!fresh) return false;
    const found = fresh.link;
    if (!found) {
      // The link shown is gone (someone disconnected it): a change, its choice dropped (peng). A first connect that
      // found nothing keeps its choice, and the failure stands.
      if (seen) {
        setSaved(null);
        setNotice("changed");
        forgetChoices();
      }
      return false;
    }
    if (seen && found.bindingId === seen.bindingId && found.bindingEpoch === seen.bindingEpoch) return false;
    if (found.provider !== request.provider || found.remoteConversation.id !== request.conversationId) {
      setSaved(null);
      setNotice("changed");
      forgetChoices();
      return false;
    }
    setNotice(null);
    if (found.status === "syncing") {
      showToast({ title: imBridgeLinkedToast(intl, channelLabel, found.provider, found.remoteConversation.name), type: "success" });
      closeIfShown();
    } else if (found.status === "pending") {
      setSaved({ link: found, waitingReason: found.reason });
    }
    return true;
  }, [channelLabel, closeIfShown, forgetChoices, intl, onChanged, readNow]);
  /** Off to the connection that was just updated, to confirm its access again. */
  const confirmAccess = useCallback(() => onOpenConnection(confirmFor ?? "feishu", "groupMsgStatement"), [confirmFor, onOpenConnection]);
  const readAgain = useCallback(() => {
    const pending = unsettled.current;
    if (pending) void settle(pending.request, pending.seen);
    else void reload();
  }, [reload, settle]);

  /**
   * PUT the conversation; `seen`: the link shown, which it replaces in the same request (a refusal changes nothing).
   * `label`: the conversation's name as shown, for a refusal's sentence.
   */
  const save = useCallback(async (request: { provider: ImBridgeProviderId; conversationId: string }, seen: ImBridgeLink | null = null, label: string = request.conversationId) => {
    if (!channelId) return;
    setBusy("save");
    setNotice(null);
    setRefusedFor(null);
    try {
      const answer = await client.link(channelId, seen ? { ...request, replaces: { bindingId: seen.bindingId, bindingEpoch: seen.bindingEpoch } } : request);
      onChanged(answer);
      const stored = answer.link;
      if (stored?.status === "syncing") {
        // Kirby ec102725: `link.status` wins over `outcome` and `waitingReason`.
        if (answer.outcome !== "unchanged") {
          showToast({ title: imBridgeLinkedToast(intl, channelLabel, stored.provider, stored.remoteConversation.name), type: "success" });
        }
        closeIfShown();
        return;
      }
      if (answer.waitingReason === "link_changed") {
        await changedElsewhere();
        return;
      }
      if (answer.outcome === "unchanged" || !stored || stored.status !== "pending" || imBridgeWaitingDisplay(answer.waitingReason).group === 5) {
        // Already so, or waiting with nothing to fix (preflight_pending): the row says "Waiting to enable" and Enable.
        closeIfShown();
        return;
      }
      setSaved({ link: stored, waitingReason: answer.waitingReason });
    } catch (cause) {
      const refusal = imBridgeConversationRefusal(cause);
      if (refusal) {
        // Nothing changed. Read the channel and the list again (a taken one shows as such, not choosable), then say
        // which and ask for another: the IM stays chosen, the conversation is dropped (Kirby, #87).
        setSaved(null);
        setConversationChoice(null);
        setConversationLabel(null);
        onChanged();
        await reload();
        setListVersion((version) => version + 1);
        setRefusedLabel(label);
        setNotice(refusal);
      } else if (isImBridgeConnectionChanged(cause)) {
        // Nothing changed; the connection was just updated: read again, then ask to confirm its access (Kirby, #87).
        // The choice stays, so the change can be made again once confirmed.
        setSaved(null);
        onChanged();
        await reload();
        setConfirmFor(request.provider);
        setNotice("connectionChanged");
      } else if (isImBridgeLinkChanged(cause)) {
        await changedElsewhere();
      } else if (isImBridgeConnectionRefusal(cause)) {
        // v3 4.3: nothing was linked (nor the link shown removed); say the connection must be fixed first.
        setSaved(null);
        setRefusedFor(request.provider);
      } else {
        // Refused (nothing changed), or the answer was lost: it may have been linked after all.
        setNotice("failed");
        await settle(request, seen);
      }
    } finally {
      setBusy(null);
    }
  }, [changedElsewhere, channelId, channelLabel, client, closeIfShown, intl, onChanged, reload, settle]);

  const change = useCallback(async (kind: "pause" | "resume" | "disconnect", seen: ImBridgeLink) => {
    if (!channelId) return;
    setBusy(kind);
    setNotice(null);
    const ref = { bindingId: seen.bindingId, bindingEpoch: seen.bindingEpoch };
    try {
      if (kind === "pause") await client.pause(channelId, ref);
      else if (kind === "resume") await client.resume(channelId, ref);
      else await client.unlink(channelId, ref);
      onChanged();
      if (kind === "disconnect") {
        closeIfShown();
        return;
      }
      setSaved(null);
      await reload();
    } catch (cause) {
      // Someone else changed it: show it as it is now, never redo (v3 4.5).
      if (isImBridgeLinkChanged(cause)) await changedElsewhere();
      else setNotice("failed");
    } finally {
      setBusy(null);
    }
  }, [changedElsewhere, channelId, client, closeIfShown, onChanged, reload]);

  const submit = useCallback(() => {
    if (!provider || !conversationId) return;
    const request = { provider: provider.id, conversationId };
    const label = conversationLabel ?? conversationId;
    if (link) setConfirmingReplace({ seen: link, request, label });
    else void save(request, null, label);
  }, [conversationId, conversationLabel, link, provider, save]);
  const closeReplace = useCallback(() => setConfirmingReplace(null), []);
  const confirmReplace = useCallback(async () => {
    if (!confirmingReplace) return;
    setConfirmingReplace(null);
    await save(confirmingReplace.request, confirmingReplace.seen, confirmingReplace.label);
  }, [confirmingReplace, save]);
  const pauseOrResume = useCallback(() => {
    if (link) void change(link.status === "paused" ? "resume" : "pause", link);
  }, [change, link]);
  const askDisconnect = useCallback(() => setConfirmingDisconnect(link), [link]);
  const closeDisconnect = useCallback(() => setConfirmingDisconnect(null), []);
  const confirmDisconnect = useCallback(async () => {
    if (confirmingDisconnect) await change("disconnect", confirmingDisconnect);
  }, [change, confirmingDisconnect]);
  const savedStep = useCallback((action: ImBridgeLinkAction, target: ImBridgeLink) => {
    if (action === "openConnection") onOpenConnection(target.provider);
    else if (action === "change") setSaved(null);
    else if (action === "disconnect") setConfirmingDisconnect(target);
    else void save({ provider: target.provider, conversationId: target.remoteConversation.id }, null, imBridgeConversationLabel(target.provider, target.remoteConversation.name, target.remoteConversation.id));
  }, [onOpenConnection, save]);
  // A link the channel's read shows as waiting carries its step too, above the choices (peng): what an Enable
  // answered is stored as its reason.
  const pending = useMemo(() => (!saved && link?.status === "pending" ? { link, waitingReason: link.reason } : null), [link, saved]);

  const unchanged = !!link && link.provider === provider?.id && link.remoteConversation.id === conversationId;
  // Nothing is sent while what is shown may be old (a failed read after a change; Kirby) or this viewer can't manage it.
  const held = stale || readOnly;
  const canSubmit = !held && !!provider?.usable && refusedFor !== provider.id && !!conversationId && !unchanged && saved === null;
  const pausable = !!linkProvider?.capabilities.pausable && (link?.status === "syncing" || link?.status === "paused");

  let body: ReactNode;
  if (channelId === null) {
    body = null;
  } else if (state.kind === "loading") {
    body = (
      <div aria-busy="true" className="flex min-h-40 items-center justify-center" data-testid="im-bridge-dialog-loading">
        <Spinner size="md" aria-label={formatMessage({ id: "common.loading" })} />
      </div>
    );
  } else if (state.kind === "failed") {
    body = (
      <Banner
        intent="warning"
        withIcon
        data-testid="im-bridge-dialog-load-failed"
        actions={<Button variant="default" size="md" onClick={readAgain}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
      >
        {helperText(formatMessage({ id: "settings.imBridges.dialog.loadFailed" }), { why: "recovery", about: "a channel's IM bridge" })}
      </Banner>
    );
  } else if (readOnly) {
    body = (
      <Text.Sans variant="muted" className="block" data-testid="im-bridge-dialog-read-only">
        {helperText(formatMessage({ id: "settings.imBridges.readOnly" }), { why: "audience", about: "a channel's IM bridge" })}
      </Text.Sans>
    );
  } else if (saved) {
    body = <SavedBanner channelLabel={channelLabel} saved={saved} busy={busy !== null} disabled={held} onStep={savedStep} />;
  } else {
    body = (
      <>
        {pending && <SavedBanner channelLabel={channelLabel} saved={pending} busy={busy !== null} disabled={held} onStep={savedStep} />}
      <ImBridgeConversationPicker
        client={client}
        channelId={channelId}
        providers={offered}
        provider={provider}
        onProviderChange={chooseProvider}
        conversationId={conversationId}
        onConversationChange={chooseConversation}
        needsAttention={refusedFor !== null && refusedFor === provider?.id}
        listVersion={listVersion}
        onOpenConnection={onOpenConnection}
        onReadChannelAgain={readAgain}
        disabled={busy !== null || held}
      />
      </>
    );
  }

  const remoteOf = (target: ImBridgeLink) => imBridgeConversationLabel(target.provider, target.remoteConversation.name, formatMessage({ id: "settings.imBridges.remote.unknown" }));
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {link
            ? sole
              ? formatMessage({ id: "settings.imBridges.dialog.changeTitleOne" }, { channel: channelLabel, provider: sole.id })
              : formatMessage({ id: "settings.imBridges.dialog.changeTitle" }, { channel: channelLabel })
            : sole
              ? formatMessage({ id: "settings.imBridges.dialog.connectTitleTo" }, { channel: channelLabel, provider: formatMessage({ id: imBridgeProviderDefinition(sole.id).nameId }) })
              : formatMessage({ id: "settings.imBridges.dialog.connectTitle" }, { channel: channelLabel })}
        </DialogTitle>
        <DialogClose />
      </DialogHeader>
      <DialogBody className="stack-y-4">
        <DialogDescription>
          {helperText(
            sole ? formatMessage({ id: "settings.imBridges.dialog.leadOne" }, { provider: sole.id }) : formatMessage({ id: "settings.imBridges.dialog.lead" }),
            { why: "consequence", about: "a channel's IM bridge" },
          )}
        </DialogDescription>
        {stale && state.kind === "ready" ? (
          // The read after a change failed: never "here's how it is now" (Kirby), and nothing is sent until a read succeeds.
          <Banner
            intent="warning"
            density="sm"
            withIcon
            actions={<Button variant="default" size="sm" onClick={readAgain}>{formatMessage({ id: "settings.imBridges.retry" })}</Button>}
            data-testid="im-bridge-dialog-notice-unread"
          >
            {helperText(formatMessage({ id: notice === "changed" ? "settings.imBridges.notice.linkChangedUnread" : "settings.imBridges.notice.unread" }), { why: "recovery", about: "a channel's IM bridge" })}
          </Banner>
        ) : notice === "connectionChanged" && provider?.id !== confirmFor ? null : notice === "connectionChanged" ? (
          // Only while that IM is the one chosen: another IM has no such access to confirm (peng, Kirby).
          <Banner
            intent="warning"
            density="sm"
            withIcon
            actions={(
              <Button variant="default" size="sm" onClick={confirmAccess} data-testid="im-bridge-dialog-confirm-access">
                {formatMessage({ id: "settings.imBridges.notice.confirmAccess" })}
              </Button>
            )}
            data-testid="im-bridge-dialog-notice-connection-changed"
          >
            {helperText(formatMessage({ id: "settings.imBridges.notice.feishuConnectionChanged" }), { why: "recovery", about: "a channel's IM bridge" })}
          </Banner>
        ) : notice === "taken" || notice === "unavailable" ? (
          <Banner intent="warning" density="sm" withIcon data-testid={`im-bridge-dialog-notice-${notice}`}>
            {helperText(
              notice === "taken"
                ? formatMessage({ id: "settings.imBridges.notice.conversationTaken" }, { name: refusedLabel ?? "" })
                // Slack says "channel", Feishu "group" (Kirby 7f75d471).
                : formatMessage({ id: "settings.imBridges.notice.conversationUnavailable" }, {
                  noun: formatMessage({ id: provider ? imBridgeProviderDefinition(provider.id).conversationNounId : "settings.imBridges.noun.group" }),
                }),
              { why: "recovery", about: "a channel's IM bridge" },
            )}
          </Banner>
        ) : notice && (
          <Banner
            intent={notice === "changed" ? "info" : "warning"}
            density="sm"
            withIcon
            data-testid={`im-bridge-dialog-notice-${notice}`}
          >
            {helperText(formatMessage({ id: notice === "changed" ? "settings.imBridges.notice.linkChanged" : "settings.imBridges.notice.failed" }), { why: "recovery", about: "a channel's IM bridge" })}
          </Banner>
        )}
        {channelField}
        {body}
        {link && !saved && !readOnly && state.kind === "ready" && (
          <section className="stack-y-2" aria-labelledby="im-bridge-dialog-actions" data-testid="im-bridge-dialog-actions">
            <SectionHeader label={<span id="im-bridge-dialog-actions">{formatMessage({ id: "settings.imBridges.dialog.actions" })}</span>} />
            <div className="flex flex-wrap gap-2">
              {pausable && (
                <Button variant="outline" size="md" disabled={busy !== null || held} loading={busy === "pause" || busy === "resume"} onClick={pauseOrResume} data-testid="im-bridge-dialog-pause-resume">
                  {formatMessage({ id: link.status === "paused" ? "settings.imBridges.dialog.resumeSync" : "settings.imBridges.dialog.pauseSync" })}
                </Button>
              )}
              <Button variant="outline" size="md" disabled={busy !== null || held} onClick={askDisconnect} data-testid="im-bridge-dialog-disconnect">
                {formatMessage({ id: "settings.imBridges.action.disconnect" })}
              </Button>
            </div>
          </section>
        )}
      </DialogBody>
      <DialogFooter>
        {saved || readOnly ? (
          <Button variant="outline" size="md" onClick={onClose} data-testid="im-bridge-dialog-close">{formatMessage({ id: "common.close" })}</Button>
        ) : (
          <>
            <Button variant="outline" size="md" disabled={busy === "save"} onClick={onClose}>{formatMessage({ id: "settings.common.cancel" })}</Button>
            <Button
              variant="accent"
              size="md"
              disabled={!canSubmit || (busy !== null && busy !== "save")}
              loading={busy === "save"}
              loadingLabel={formatMessage({ id: "settings.imBridges.dialog.connecting" })}
              onClick={submit}
              data-testid="im-bridge-dialog-submit"
            >
              {formatMessage({ id: link ? "settings.imBridges.dialog.save" : "settings.imBridges.dialog.connect" })}
            </Button>
          </>
        )}
      </DialogFooter>
      {confirmingReplace && (
        <ConfirmDialog
          title={formatMessage({ id: "settings.imBridges.dialog.replace.title" }, { old: remoteOf(confirmingReplace.seen), new: confirmingReplace.label })}
          message={formatMessage({ id: "settings.imBridges.dialog.replace.body" }, { channel: channelLabel, old: remoteOf(confirmingReplace.seen) })}
          confirmLabel={formatMessage({ id: "settings.imBridges.dialog.replace.confirm" })}
          loadingLabel={formatMessage({ id: "settings.imBridges.dialog.connecting" })}
          confirmVariant="warning"
          onConfirm={confirmReplace}
          onClose={closeReplace}
          confirmTestId="im-bridge-dialog-replace-confirm"
        />
      )}
      {confirmingDisconnect && (
        <ConfirmDialog
          title={formatMessage({ id: "settings.imBridges.disconnectLink.title" }, { channel: channelLabel, remote: remoteOf(confirmingDisconnect) })}
          message={formatMessage({ id: "settings.imBridges.disconnectLink.body" })}
          confirmLabel={formatMessage({ id: "settings.imBridges.action.disconnect" })}
          loadingLabel={formatMessage({ id: "settings.imBridges.disconnecting" })}
          confirmVariant="warning"
          onConfirm={confirmDisconnect}
          onClose={closeDisconnect}
          confirmTestId="im-bridge-dialog-disconnect-confirm"
        />
      )}
    </>
  );
}

/** v3 4.4: the link is stored, so this is never a failure: what is connected, what is still missing, and the one step. */
function SavedBanner({
  channelLabel,
  saved,
  busy,
  disabled,
  onStep,
}: {
  channelLabel: string;
  saved: { link: ImBridgeLink; waitingReason: string | null };
  busy: boolean;
  /** What is shown may be old (a failed read): its step waits for Try again. */
  disabled: boolean;
  onStep: (action: ImBridgeLinkAction, link: ImBridgeLink) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { link, waitingReason } = saved;
  const display = imBridgeWaitingDisplay(waitingReason);
  const remoteName = link.remoteConversation.name;
  const values = imBridgeReasonValues(intl, link.provider, remoteName);
  const lead = imBridgeSavedLead(intl, channelLabel, link.provider, remoteName, display.group === 2);
  const reason = display.group === 2
    ? null
    : waitingReason === "authorization_unverified" && link.provider === "slack"
      ? formatMessage({ id: "settings.imBridges.dialog.authorizationUnverified" })
      : display.reasonId ? formatMessage({ id: display.reasonId }, values) : null;
  const step = useCallback(() => onStep(display.action, link), [display.action, link, onStep]);
  return (
    <Banner
      intent="warning"
      withIcon
      data-testid="im-bridge-dialog-saved"
      data-group={display.group}
      actions={(
        <Button variant="default" size="md" loading={busy} disabled={disabled} onClick={step} data-testid={`im-bridge-dialog-saved-${display.action}`}>
          {formatMessage({ id: IM_BRIDGE_LINK_ACTION_LABEL_ID[display.action] }, values)}
        </Button>
      )}
    >
      {helperText(reason ? formatMessage({ id: "settings.imBridges.dialog.savedWith" }, { lead, reason }) : lead, { why: "recovery", about: "a channel's IM bridge" })}
    </Banner>
  );
}
