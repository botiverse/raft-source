import { Button, Text, helperText } from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ChoiceListItem } from "@botiverse/raft-ui/wip";
import { useCallback, useId, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";
import type { MessageId } from "../../i18n/messages";
import { useChannelStore } from "../../store/channelStore";
import { enterOrActivateServer } from "../../host/serverViews";
import { useServerStore } from "../../store/serverStore";
import { openUpgradeDialog } from "../../store/upgradeDialogStore";
import { showToast } from "../toastBridge";
import AvatarSlot from "../ui/AvatarSlot";
import Banner from "../ui/Banner";
import DialogCard from "../ui/DialogCard";
import { DialogCardFooter, DialogCommit } from "../ui/NarrowDialog";
import { ConnectNewServerForm } from "./ConnectNewServerForm";
import { connectOwnServers, useOwnConnectableServers } from "./externalInvites";
import { refusalMessageText } from "../externalInvite/externalInviteAccept";
import type { ServerConnectOutcome } from "../externalInvite/externalInviteAccept";
import {
  connectMyServers,
  connectRefusalMessage,
  hostConnectRequestError,
  markConnectedByYou,
  memberConnectRefusalRowState,
  memberConnectRequestError,
  useMemberConnectLimits,
} from "./memberConnect";
import type { MemberConnectLimit, MemberConnectRow, MemberConnectRowState } from "./memberConnect";
import { channelDisplayName } from "../agent/channelDisplayName";

type Refused = Extract<ServerConnectOutcome, { state: "refused" }>;

const ROW_REASON_IDS: Record<Exclude<MemberConnectRowState, "eligible">, MessageId> = {
  connected: "channel.memberConnect.row.alreadyConnected",
  notAdmin: "channel.memberConnect.row.notAdmin",
};

/**
 * Connect your servers (#wg-rbac:#36, design §2): the viewer's servers, the
 * ones they own or administer and that aren't in the channel chosen with a
 * checkbox; the rest listed with why not. The confirmation is this dialog
 * (no second one): the line under the title says they connect now with no
 * host approval, the line under the list what people in those servers see.
 *
 * Every server is answered on its own. All of them connected (or being
 * connected while a private channel is shared): the dialog closes with one
 * toast. All already connected: closes with an info toast. Otherwise it
 * stays open with a warning banner; a server that did connect reads
 * "Connected just now" and Cancel becomes Close.
 *
 * A free server already in an external channel (design v4 F, the server's
 * list: useMemberConnectLimits) is listed but can't be chosen. Its owner sees
 * Upgrade, an admin asks an owner; either goes to that server and opens its
 * upgrade dialog there (the row's server, not this one).
 *
 * `guestEntry` (a Guest's Add member, cindyz): one line at the top says why
 * they connect instead of adding, and "Create a server and connect" opens a
 * new server's name and slug in the same dialog (ConnectNewServerForm).
 *
 * `hostAdmin` (the host's owner or admin, from Invite people outside's
 * footer link, #wg-rbac:#125): the line under the title doesn't say the host
 * isn't asked (they are the host); the caller passes only the rows they can
 * connect.
 *
 * `publicChannel` (that link, on a public channel; #wg-rbac:#127), which
 * the member's connect refuses. `canMakePrivate` (federateChannels: the
 * host's owner or admin): they connect through the host's own connect
 * (external-connect-servers, makePrivate), as the invite dialog's "Your
 * servers" did, its servers and limits read from that side too; the line
 * under the title says the channel becomes private once connected, as the
 * invite page does. Anyone else (a member may invite too, #16635): the line
 * says to ask an owner or admin to make it private first, and nothing can
 * be chosen (Warden).
 *
 * `onBack` (that link too): the dialog sits over the invite dialog, and
 * leaving it without connecting (Back, the ×, Esc) goes back to the emails
 * as they were, focus on the link that opened it; a connect or an upgrade
 * still ends the whole flow (`onClose`).
 *
 * `onConnected`: a server was connected (or started connecting) here, said
 * before the dialog closes or shows what didn't (an agent's invite card is
 * marked handled with it).
 *
 * `sayWhenEmpty` (an agent's invite card that only asks to connect servers,
 * opened straight onto this dialog; Kirby): with no server to list, the
 * list's place says so and there is no Connect, only Cancel. Elsewhere an
 * empty list stays as it was (the footer link isn't drawn without a server;
 * a Guest's list keeps its create action).
 */
export function ConnectYourServersDialog({
  channelId,
  channelName,
  channelType,
  hostName,
  guest,
  rows,
  guestEntry = false,
  hostAdmin = false,
  publicChannel,
  onBack,
  onClose,
  onConnected,
  sayWhenEmpty = false,
}: {
  channelId: string;
  /** Without its #. */
  channelName: string;
  channelType: "joint" | "private";
  hostName: string;
  /** The viewer is a Guest of the host bound to this channel: connecting ends that seat. */
  guest: boolean;
  rows: readonly MemberConnectRow[];
  /** Opened from a Guest's Add member: the why line and the create action. */
  guestEntry?: boolean;
  /** Opened by the host's owner or admin from Invite people outside. */
  hostAdmin?: boolean;
  /** The channel is public; `canMakePrivate`: the viewer may make it private by connecting. */
  publicChannel?: { canMakePrivate: boolean };
  /** Over the dialog that opened it: leaving without connecting goes back there. */
  onBack?: () => void;
  onClose: () => void;
  onConnected?: () => void;
  /** With no server to list, say so in its place and draw no Connect. */
  sayWhenEmpty?: boolean;
}) {
  const { formatMessage, formatList } = useIntl();
  const labelId = useId();
  const channel = channelDisplayName({ name: channelName }, { formatMessage }).label;
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  /** Servers this dialog connected (or started connecting). */
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  /** A row's state after a refusal changed it (no longer an admin, already connected). */
  const [rowStates, setRowStates] = useState<ReadonlyMap<string, MemberConnectRowState>>(() => new Map());
  const [lines, setLines] = useState<string[]>([]);
  const [closed, setClosed] = useState(false);
  const [creating, setCreating] = useState(false);
  const openCreate = useCallback(() => setCreating(true), []);
  const dismiss = onBack ?? onClose;
  const closeCreate = useCallback(() => setCreating(false), []);

  const hostConnect = publicChannel?.canMakePrivate === true;
  const locked = publicChannel !== undefined && !hostConnect;
  const memberLimits = useMemberConnectLimits(channelId, publicChannel === undefined);
  // The host's side of a public channel: its own list of the viewer's servers, each one's limit with it.
  const ownServers = useOwnConnectableServers(hostConnect);
  const shownRows = useMemo(() => (hostConnect && ownServers.length > 0
    ? rows.filter((row) => ownServers.some((server) => server.id === row.server.id && server.canConnectDirectly))
    : rows), [hostConnect, ownServers, rows]);
  const limits = useMemo<ReadonlyMap<string, MemberConnectLimit>>(() => (hostConnect
    ? new Map(ownServers.map((server) => [server.id, { atLimit: server.atLimit === true, canUpgrade: server.canUpgrade === true, owners: server.owners ?? [] }]))
    : memberLimits), [hostConnect, ownServers, memberLimits]);
  const nameOf = useCallback((serverId: string) => shownRows.find((row) => row.server.id === serverId)?.server.name ?? "", [shownRows]);
  const selectedNames = selected.map(nameOf);

  // A row's Upgrade or Ask an owner: into that server, its upgrade dialog open there (the app's dialog is the current server's).
  const navigate = useNavigate();
  const upgradeOn = useCallback((serverId: string) => {
    const state = useServerStore.getState();
    const server = state.servers.find((candidate) => candidate.id === serverId);
    if (!server) return;
    onClose();
    enterOrActivateServer({
      server,
      servers: state.servers,
      current: state.current,
      route: `/s/${server.slug}/settings/billing`,
      onEnterInPlace: () => {
        state.setCurrent(server);
        openUpgradeDialog("external_channel_free_limit", { serverId: server.id });
      },
      navigate,
    });
  }, [navigate, onClose]);

  const items = useMemo<ChoiceListItem[]>(() => shownRows.map(({ server, state: initial }) => {
    const state = rowStates.get(server.id) ?? initial;
    const limit = state === "eligible" && !done.has(server.id) ? limits.get(server.id) : undefined;
    const atLimit = limit?.atLimit === true;
    const reason = done.has(server.id)
      ? formatMessage({ id: "channel.memberConnect.row.connectedNow" })
      : atLimit
        ? formatMessage({ id: "channel.memberConnect.row.atLimit" })
        : state === "eligible"
          ? formatMessage({ id: server.role === "owner" ? "channel.memberConnect.row.owner" : "channel.memberConnect.row.admin" })
          : formatMessage({ id: ROW_REASON_IDS[state] });
    return {
      value: server.id,
      label: server.name,
      searchText: `${server.name} ${server.slug}`,
      meta: (
        <span>
          <span className="font-mono text-mono-meta">{server.slug}</span>
          <span aria-hidden="true"> · </span>
          {reason}
        </span>
      ),
      disabled: closed || locked || state !== "eligible" || done.has(server.id) || atLimit,
      action: atLimit ? <LimitAction serverId={server.id} serverName={server.name} owner={limit.canUpgrade} onUpgrade={upgradeOn} /> : undefined,
      media: <AvatarSlot context="choice-row" type="server" serverAvatarUrl={server.avatarUrl ?? null} serverInitial={server.name.slice(0, 1)} />,
    };
  }), [shownRows, rowStates, done, closed, locked, limits, upgradeOn, formatMessage]);

  const finish = useCallback((connectedIds: string[], connectingIds: string[]) => {
    markConnectedByYou(channelId, [...connectedIds, ...connectingIds]);
    // The new rows come with the channel read again (and the channel:updated the server sends).
    void useChannelStore.getState().ensureChannel(channelId, { refresh: true }).catch(() => null);
    onConnected?.();
  }, [channelId, onConnected]);

  const submit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (selected.length === 0 || busy) return;
    setBusy(true);
    setLines([]);
    let outcomes: ServerConnectOutcome[];
    try {
      outcomes = hostConnect ? await connectOwnServers(channelId, selected, true) : await connectMyServers(channelId, selected);
    } catch (err) {
      const failure = hostConnect ? hostConnectRequestError(err) : memberConnectRequestError(err);
      setLines([refusalMessageText(failure, formatMessage, { channel })]);
      if (failure.closed) setClosed(true);
      setBusy(false);
      return;
    }
    setBusy(false);
    const connected = outcomes.filter((outcome) => outcome.state === "connected").map((outcome) => outcome.serverId);
    const connecting = outcomes.filter((outcome) => outcome.state === "connecting").map((outcome) => outcome.serverId);
    const refused = outcomes.filter((outcome): outcome is Refused => outcome.state === "refused");
    const names = (ids: string[]) => formatList(ids.map(nameOf), { type: "conjunction" });
    if (connected.length + connecting.length > 0) finish(connected, connecting);

    if (refused.length === 0) {
      if (connected.length > 0) showToast({ title: formatMessage({ id: "channel.memberConnect.toast.connected" }, { servers: names(connected) }), type: "success" });
      if (connecting.length > 0) showToast({ title: formatMessage({ id: "channel.memberConnect.toast.connecting" }, { servers: names(connecting), count: connecting.length }), type: "success" });
      onClose();
      return;
    }
    if (connected.length + connecting.length === 0 && refused.every((outcome) => outcome.code === "already_connected")) {
      showToast({ title: formatMessage({ id: "channel.memberConnect.toast.alreadyConnected" }, { servers: names(refused.map((outcome) => outcome.serverId)), count: refused.length }), type: "info" });
      onClose();
      return;
    }

    // Some or none went through: say which, and why each other one didn't.
    const nextLines: string[] = [];
    if (connected.length + connecting.length > 0) {
      nextLines.push(formatMessage({ id: "channel.memberConnect.partial.connected" }, { servers: names([...connected, ...connecting]), count: connected.length + connecting.length }));
    }
    for (const outcome of refused) {
      nextLines.push(formatMessage({ id: "channel.memberConnect.error.serverRefused" }, { target: nameOf(outcome.serverId), reason: refusalMessageText(connectRefusalMessage(outcome), formatMessage) }));
    }
    setLines(nextLines);
    setDone((prev) => new Set([...prev, ...connected, ...connecting]));
    setRowStates((prev) => {
      const next = new Map(prev);
      for (const outcome of refused) {
        const state = memberConnectRefusalRowState(outcome);
        if (state) next.set(outcome.serverId, state);
      }
      return next;
    });
    // Only what can still be tried stays chosen.
    setSelected((prev) => prev.filter((id) => refused.some((outcome) => outcome.serverId === id && !memberConnectRefusalRowState(outcome))));
  }, [selected, busy, channelId, hostConnect, formatMessage, formatList, channel, nameOf, finish, onClose]);

  // A new server connected (or connecting): said as the list's connect says it.
  const created = useCallback((server: { id: string; name: string }, state: "connected" | "connecting") => {
    finish(state === "connected" ? [server.id] : [], state === "connecting" ? [server.id] : []);
    showToast({
      title: state === "connected"
        ? formatMessage({ id: "channel.memberConnect.toast.connected" }, { servers: server.name })
        : formatMessage({ id: "channel.memberConnect.toast.connecting" }, { servers: server.name, count: 1 }),
      type: "success",
    });
    onClose();
  }, [finish, formatMessage, onClose]);

  if (creating) {
    return (
      <DialogCard
        title={formatMessage({ id: "externalInvite.newServer.title" })}
        description={helperText(formatMessage({ id: "externalInvite.newServer.description" }, { channel, server: hostName }), { why: "consequence", about: "external channel" })}
        onClose={dismiss}
        narrow="sheet"
        layer={1}
        maxWidthClass="max-w-lg"
        testId="member-connect-dialog"
      >
        <ConnectNewServerForm channelId={channelId} channel={channel} onBack={closeCreate} onConnected={created} />
      </DialogCard>
    );
  }

  // A public channel, as the invite page says it: what connecting does to it
  // (a consequence), or, for someone who can't make it private, who can (recovery).
  const connectLine = hostConnect
    ? helperText(
      <span data-testid="member-connect-becomes-private">{formatMessage({ id: "externalInvite.publicChannel.becomesPrivate" }, { channel })}</span>,
      { why: "consequence", about: "public channel" },
    )
    : locked ? helperText(
      <span data-testid="member-connect-public-refused">{formatMessage({ id: "externalInvite.error.channelPublic" }, { channel })}</span>,
      { why: "recovery", about: "public channel" },
    ) : helperText(
      hostAdmin
        ? formatMessage({ id: "channel.memberConnect.dialog.descriptionHostAdmin" })
        : formatMessage({ id: "channel.memberConnect.dialog.description" }, { host: hostName }),
      { why: "audience", about: "external channel" },
    );
  const guestLine = helperText(<span data-testid="member-connect-guest-entry">{formatMessage({ id: "channel.memberConnect.guestEntry.why" })}</span>, { why: "recovery", about: "add member" });
  const noServers = sayWhenEmpty && items.length === 0;
  const commitLabel = formatMessage({ id: "channel.memberConnect.dialog.commit" }, { count: Math.max(1, selected.length) });
  const servers = formatList(selectedNames, { type: "conjunction" });

  return (
    <DialogCard
      title={formatMessage({ id: "channel.memberConnect.dialog.title" })}
      // From a Guest's Add member, the line that says why the dialog opened comes first; the usual one follows in the body.
      description={guestEntry ? guestLine : connectLine}
      onClose={dismiss}
      narrow="sheet"
      layer={1}
      maxWidthClass="max-w-lg"
      testId="member-connect-dialog"
    >
      <form onSubmit={submit} className="stack-y-4 md:pointer-fine:stack-y-3">
        {guestEntry && <Text.Sans size="small" variant="muted">{connectLine}</Text.Sans>}
        {lines.length > 0 && (
          <Banner intent="warning" data-testid="member-connect-error">
            {lines.map((line, index) => <p key={index}>{line}</p>)}
          </Banner>
        )}
        <h3 id={labelId} className="sr-only">{formatMessage({ id: "channel.memberConnect.dialog.listLabel" })}</h3>
        <ChoiceList
          multiple
          aria-labelledby={labelId}
          items={items}
          value={selected}
          onValueChange={setSelected}
          disabled={busy}
          searchLabel={formatMessage({ id: "channel.externalInvite.dialog.serversSearch" })}
          searchPlaceholder={formatMessage({ id: "channel.externalInvite.dialog.serversSearch" })}
          clearSearchLabel={formatMessage({ id: "search.clearSearch" })}
          noMatchLabel={formatMessage({ id: "ui.selectionPopover.emptyLabel" })}
          empty={noServers ? <span data-testid="member-connect-empty">{formatMessage({ id: "channel.memberConnect.dialog.empty" }, { channel })}</span> : undefined}
        />
        {selected.length > 0 && (
          <div className="stack-y-2 text-callout text-foreground-muted" data-testid="member-connect-consequence">
            <p>{formatMessage({ id: "channel.memberConnect.dialog.visibility" }, { servers })}</p>
            {channelType === "private" && (
              <p>{formatMessage({ id: "channel.memberConnect.dialog.becomesShared" }, { channel })}</p>
            )}

            {guest && (
              <p className="font-semibold text-foreground" data-testid="member-connect-guest">
                {formatMessage({ id: "channel.memberConnect.dialog.guest" }, { channel, server: selectedNames[0] ?? "" })}
              </p>
            )}
          </div>
        )}
        {guestEntry && (
          // A quiet secondary under the list (dialog.md: the footer's start takes no action; the frame is the commit's).
          <div>
            <Button size="md" variant="ghost" type="button" onClick={openCreate} disabled={busy || closed} data-testid="member-connect-create-server">
              {formatMessage({ id: "channel.memberConnect.guestEntry.createServer" })}
            </Button>
          </div>
        )}
        <DialogCardFooter>
          <Button size="lg" variant="ghost" type="button" onClick={dismiss} disabled={busy} data-testid="member-connect-dismiss">
            {formatMessage({ id: done.size > 0 ? "settings.common.close" : onBack ? "channel.externalInvite.dialog.back" : "settings.common.cancel" })}
          </Button>
          {!noServers && <DialogCommit>
            {(inHead) => (
              <Button
                size={inHead ? "md" : "lg"}
                variant="primary"
                type="submit"
                disabled={selected.length === 0 || closed}
                loading={busy}
                loadingLabel={formatMessage({ id: "channel.memberConnect.dialog.connecting" })}
                data-testid="member-connect-submit"
              >
                {commitLabel}
              </Button>
            )}
          </DialogCommit>}
        </DialogCardFooter>
      </form>
    </DialogCard>
  );
}

/** A row at the free plan's limit: Upgrade for its owner, Ask an owner for an admin; both open that server's upgrade dialog. */
function LimitAction({ serverId, serverName, owner, onUpgrade }: { serverId: string; serverName: string; owner: boolean; onUpgrade: (serverId: string) => void }) {
  const { formatMessage } = useIntl();
  const handleClick = useCallback(() => onUpgrade(serverId), [onUpgrade, serverId]);
  return (
    <Button
      size="sm"
      variant="outline"
      type="button"
      onClick={handleClick}
      aria-label={formatMessage({ id: owner ? "externalInvite.connect.upgradeServer" : "channel.memberConnect.row.askOwnerServer" }, { server: serverName })}
      data-testid={owner ? "member-connect-upgrade" : "member-connect-ask-owner"}
    >
      {formatMessage({ id: owner ? "externalInvite.upgrade" : "channel.memberConnect.row.askOwner" })}
    </Button>
  );
}
