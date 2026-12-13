import { Server } from "lucide-react";
import {
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowTitle,
  ScrollArea,
  Textarea,
  helperText,
  Text,
  TextLink,
} from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { PaywallSurface } from "@botiverse/raft-shared";
import type { ChoiceListItem } from "@botiverse/raft-ui/wip";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { externalInviteSendFailureCode } from "../../analytics/externalInvites";
import type { ExternalInviteTracker } from "../../analytics/externalInvites";
import type { MessageId } from "../../i18n/messages";
import { openUpgradeDialog } from "../../store/upgradeDialogStore";
import { useAuthStore } from "../../store/authStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { showToast } from "../toastBridge";
import Banner from "../ui/Banner";
import FormField from "../ui/FormField";
import AvatarSlot from "../ui/AvatarSlot";
import { DialogCardFooter, DialogCommit, DialogSheetFooterLink } from "../ui/NarrowDialog";
import { refusalAsError } from "../externalInvite/externalInviteAccept";
import type { ConnectableServer } from "../externalInvite/externalInviteAccept";
import {
  EXTERNAL_INVITE_MAX_EMAILS,
  externalInviteErrorCode,
  externalInviteErrorText,
  NO_EMAILS_PREVIEW,
  parseEmailEntries,
  previewExternalInvites,
  previewExternalInvitesForNewChannel,
  sendInvitesAndConnectServers,
  useChannelExternalInvites,
} from "./externalInvites";
import type { ExternalInvitePreview, SendExternalInvitesResult } from "./externalInvites";
import { currentExternalSlotContext } from "./externalChannelSlot";
import { channelDisplayName } from "../agent/channelDisplayName";

/**
 * The invite steps shared by Invite People Outside <server>
 * (AddExternalMemberDialog) and Create Channel's External choice
 * (CreateChannelDialog): the emails field, the review of what the server
 * makes of them, and the send. Rendered inside the caller's DialogCard.
 */

/** The server's EXTERNAL_INVITE_EXPIRY_DAYS: how long an invite link works. */
const EXTERNAL_INVITE_EXPIRY_DAYS = 14;

const CHANNEL_FULL_ID: MessageId = "channel.externalInvite.error.channelFull";

/**
 * "This channel is full", with "disconnect a server" among the ways to make
 * room only where the inviter (the host's owner/admin) has that action: a
 * joint channel (servers connected; #wg-rbac:#52, #55; channel settings'
 * Connected servers).
 */
function useChannelFullMessageId(channelId: string | null): MessageId {
  const isJoint = useChannelStore((s) => findStoredChannel(s, channelId)?.type === "joint");
  return isJoint ? "channel.externalInvite.error.channelFullOrDisconnect" : CHANNEL_FULL_ID;
}

/** A failed preview or send, as the dialog shows it: the server's sentence; `upgrade` offers the upgrade dialog (free_external_limit, listed). */
export type ExternalInviteFailure = { text: string; upgrade: boolean };

export function externalInviteFailure(err: unknown, formatMessage: IntlShape["formatMessage"]): ExternalInviteFailure {
  return {
    text: externalInviteErrorText(err, formatMessage),
    upgrade: externalInviteErrorCode(err) === "free_external_limit",
  };
}

/** The pasted text as the entries the server counts, and how many over the limit they are. */
export function useExternalInviteEntries(text: string): { entries: string[]; overBy: number } {
  const entries = useMemo(() => parseEmailEntries(text), [text]);
  return { entries, overBy: entries.length - EXTERNAL_INVITE_MAX_EMAILS };
}

/**
 * The channel's slots as a send would take them (design E2: checked servers
 * take one each too), said only once it could reach them: within the 20 at a
 * time. Null when there is nothing to say. Past them nothing can be sent.
 */
function SlotsLine({ slotsLeft, taking, channelFullId }: { slotsLeft: number | undefined; taking: number; channelFullId: MessageId }) {
  const { formatMessage } = useIntl();
  if (slotsLeft === undefined) return null;
  const over = taking - slotsLeft;
  if (slotsLeft === 0) {
    // No room at all: the channel is full, not "room for 0 more".
    return (
      <Banner intent="warning" data-testid="external-invite-over-slots">
        {formatMessage({ id: channelFullId })}
      </Banner>
    );
  }
  if (over > 0) {
    return (
      <Banner intent="warning" data-testid="external-invite-over-slots">
        {formatMessage({ id: "channel.externalInvite.dialog.overSlots" }, { room: slotsLeft, count: over })}
      </Banner>
    );
  }
  if (taking === 0 || slotsLeft > EXTERNAL_INVITE_MAX_EMAILS) return null;
  return (
    <p className="text-callout text-foreground-muted" data-testid="external-invite-slots-left">
      {over === 0
        ? formatMessage({ id: "channel.externalInvite.dialog.fillsChannel" })
        : formatMessage({ id: "channel.externalInvite.dialog.slotsLeft" }, { count: -over })}
    </p>
  );
}

/**
 * Invite by email: the textarea, its hint and the over-the-limit error.
 * `slotsHint`, when given: the channel's slots as typed so far, under the hint (design E2).
 * `channelName` (without its #), when given: the hint is one sentence of who
 * gets what (an email, with or without a Raft account; only this channel,
 * its earlier messages too: a Guest reads the one channel, history whole),
 * #wg-rbac:#125. Without it (Create Channel's own step, the channel not
 * named yet): the link line, and `historyHint`: an invitee may connect their
 * server, which then sees the channel's earlier messages.
 */
export function ExternalInviteEmailsField({
  value,
  onChange,
  overBy,
  autoFocus = false,
  slotsHint,
  historyHint = false,
  channelName,
}: {
  value: string;
  onChange: (value: string) => void;
  overBy: number;
  autoFocus?: boolean;
  slotsHint?: ReactNode;
  historyHint?: boolean;
  channelName?: string;
}) {
  const { formatMessage } = useIntl();
  const textareaId = useId();
  const handleChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value), [onChange]);
  return (
    <FormField
      label={formatMessage({ id: "channel.externalInvite.dialog.emailsLabel" })}
      htmlFor={textareaId}
      hint={helperText(
        channelName ? (
          <span className="block" data-testid="external-invite-emails-audience">
            {formatMessage({ id: "channel.externalInvite.dialog.emailsAudience" }, { channel: channelDisplayName({ name: channelName }, { formatMessage }).label })}
          </span>
        ) : <>
          <span className="block" data-testid="external-invite-emails-join-by-link">
            {formatMessage({ id: "channel.externalInvite.dialog.emailsJoinByLink" })}
          </span>
          {historyHint ? (
            <span className="block" data-testid="external-invite-emails-history">
              {formatMessage({ id: "channel.externalInvite.dialog.emailsSeeHistory" })}
            </span>
          ) : null}
        </>,
        { why: "audience", about: "invite email" },
      )}
      error={overBy > 0
        ? formatMessage({ id: "channel.externalInvite.dialog.tooMany" }, { max: EXTERNAL_INVITE_MAX_EMAILS, count: overBy })
        : undefined}
    >
      <Textarea
        id={textareaId}
        value={value}
        onChange={handleChange}
        className="w-full"
        rows={4}
        placeholder={formatMessage({ id: "channel.externalInvite.dialog.emailsPlaceholder" })}
        aria-invalid={overBy > 0 || undefined}
        autoFocus={autoFocus}
        data-testid="external-invite-emails"
      />
      {/* How many more fit: a count that changes as they type, read out as a status, not helper text. */}
      {slotsHint ? (
        <Text.Sans size="small" role="status" data-testid="external-invite-slots-left">{slotsHint}</Text.Sans>
      ) : null}
    </FormField>
  );
}

/**
 * "Your servers": the viewer's other servers they own or administer, as
 * checkboxes (DS ChoiceList, multiple). Each one checked connects when the
 * review is confirmed, with no email and no approval. One at the free plan's
 * external-channel limit is listed, not chosen. Not drawn without any.
 * `historyHint`: say under the list that a server connected sees the
 * channel's earlier messages (a channel that isn't joint yet and has some).
 */
export function ExternalInviteServersField({
  servers,
  value,
  onChange,
  disabled = false,
  historyHint = false,
}: {
  servers: readonly ConnectableServer[];
  value: readonly string[];
  onChange: (serverIds: string[]) => void;
  disabled?: boolean;
  historyHint?: boolean;
}) {
  const { formatMessage } = useIntl();
  const labelId = useId();
  const items = useMemo<ChoiceListItem[]>(() => servers.map((server) => ({
    value: server.id,
    label: server.name,
    searchText: `${server.name} ${server.slug ?? ""}`,
    meta: server.atLimit ? formatMessage({ id: "externalInvite.connect.atLimit" }) : undefined,
    disabled: server.atLimit === true,
    media: <AvatarSlot context="choice-row" type="server" serverAvatarUrl={server.avatarUrl ?? null} serverInitial={server.name.slice(0, 1)} />,
  })), [servers, formatMessage]);
  if (servers.length === 0) return null;
  return (
    <Field data-testid="external-invite-servers">
      <FieldLabel id={labelId}>{formatMessage({ id: "channel.externalInvite.dialog.serversLabel" })}</FieldLabel>
      <ChoiceList
        multiple
        aria-labelledby={labelId}
        items={items}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        searchLabel={formatMessage({ id: "channel.externalInvite.dialog.serversSearch" })}
        searchPlaceholder={formatMessage({ id: "channel.externalInvite.dialog.serversSearch" })}
        clearSearchLabel={formatMessage({ id: "search.clearSearch" })}
        noMatchLabel={formatMessage({ id: "ui.selectionPopover.emptyLabel" })}
      />
      {historyHint ? (
        <FieldDescription data-testid="external-invite-servers-history">
          {helperText(formatMessage({ id: "channel.externalInvite.dialog.serversSeeHistory" }), { why: "audience", about: "channel history" })}
        </FieldDescription>
      ) : null}
    </Field>
  );
}

/**
 * After the confirm: a toast for what the chosen servers came to (connected,
 * being connected while the channel is converted) and one per server refused,
 * saying why. When the whole connect failed, one toast says so, not one per
 * server.
 */
function toastServerOutcomes(
  result: SendExternalInvitesResult,
  servers: readonly ConnectableServer[],
  formatMessage: ReturnType<typeof useIntl>["formatMessage"],
): void {
  const outcomes = result.servers ?? [];
  if (result.serversFailed) {
    showToast({ title: formatMessage({ id: "channel.externalInvite.serversNotConnected" }), type: "error" });
    return;
  }
  const connected = outcomes.filter((outcome) => outcome.state === "connected").length;
  const connecting = outcomes.filter((outcome) => outcome.state === "connecting").length;
  if (connected > 0) showToast({ title: formatMessage({ id: "channel.externalInvite.serversConnected" }, { count: connected }), type: "success" });
  if (connecting > 0) showToast({ title: formatMessage({ id: "channel.externalInvite.serversConnecting" }, { count: connecting }), type: "success" });
  for (const outcome of outcomes) {
    if (outcome.state !== "refused") continue;
    const name = servers.find((server) => server.id === outcome.serverId)?.name ?? "";
    // The server's sentence (its codes only picked wording, #wg-ax:#13 P3).
    const reason = externalInviteErrorText(refusalAsError(outcome), formatMessage);
    showToast({ title: formatMessage({ id: "channel.externalInvite.serverRefused" }, { server: name }), description: reason, type: "error" });
  }
}

/**
 * The viewer's own address among those typed: inviting yourself sends
 * nothing (AppFather, #wg-rbac:#126). As the server names it (`self`), and,
 * until every server does, the typed address that is the signed-in account's
 * (compared only with the viewer's own, so it tells nothing of anyone else;
 * Warden). The server refuses it too.
 */
function selfEmails(preview: ExternalInvitePreview, ownEmail: string | null): string[] {
  const typed = [...preview.valid, ...(preview.guestsElsewhere ?? []).map((guest) => guest.email), ...preview.alreadyMembers, ...(preview.alreadyInChannelMembers ?? [])];
  const own = ownEmail ? typed.filter((email) => email.toLowerCase() === ownEmail) : [];
  return [...new Set([...(preview.self ?? []), ...own])];
}

/**
 * Who a send emails, as the review lists them: people outside the Server
 * (Guests of another channel among them), then the Server's members (those it
 * adds to the channel, then those in it already). Never the viewer's own
 * address (`self`, selfEmails).
 */
function inviteeEmails(preview: ExternalInvitePreview, self: readonly string[]): { outsiders: string[]; members: string[] } {
  const isSelf = (email: string) => self.includes(email);
  return {
    outsiders: [...preview.valid, ...(preview.guestsElsewhere ?? []).map((guest) => guest.email)].filter((email) => !isSelf(email)),
    members: [...preview.alreadyMembers, ...(preview.alreadyInChannelMembers ?? [])].filter((email) => !isSelf(email)),
  };
}

/** A review row: the address and, under "Not sent", why not. */
type ReviewRow = { key: string; email: string; reason?: MessageId };
type ReviewGroup = { key: "invited" | "notSent"; title: MessageId; rows: ReviewRow[] };

/**
 * The review in two groups, by what happens to each address (#wg-rbac:#125,
 * design v5): "Invited by email", everyone the send emails, as plain rows
 * with nothing to tell them apart (people outside the Server, Guests of
 * another channel, the Server's members, added to the channel or in it
 * already: what each can do is decided on the invite page, for them alone,
 * so the review never says whether an address has a Raft account); then
 * "Not sent" and why (already in the channel as its Guest, already invited,
 * not an email, the viewer's own address). An address typed twice is one
 * row, one invite.
 */
function reviewGroups(preview: ExternalInvitePreview, self: readonly string[]): ReviewGroup[] {
  const { outsiders, members } = inviteeEmails(preview, self);
  const invited: ReviewRow[] = [...outsiders, ...members].map((email) => ({ key: `invited:${email}`, email }));
  const inChannelMembers = new Set(preview.alreadyInChannelMembers ?? []);
  const notSent: ReviewRow[] = [];
  for (const email of self) notSent.push({ key: `self:${email}`, email, reason: "channel.externalInvite.dialog.status.self" });
  for (const email of preview.alreadyInChannel ?? []) {
    if (!inChannelMembers.has(email) && !self.includes(email)) notSent.push({ key: `in-channel:${email}`, email, reason: "channel.externalInvite.dialog.status.alreadyInChannel" });
  }
  for (const email of preview.alreadyPending) notSent.push({ key: `pending:${email}`, email, reason: "channel.externalInvite.dialog.status.alreadyInvited" });
  preview.invalid.forEach((entry, index) => {
    notSent.push({ key: `invalid:${index}:${entry}`, email: entry, reason: "channel.externalInvite.dialog.status.invalid" });
  });
  const groups: ReviewGroup[] = [
    { key: "invited", title: "channel.externalInvite.dialog.group.invited", rows: invited },
    { key: "notSent", title: "channel.externalInvite.dialog.group.notSent", rows: notSent },
  ];
  return groups.filter((group) => group.rows.length > 0);
}

/** One group of the review: its heading, then its rows (a display-only list, named by the heading). */
function ReviewGroupList({ group }: { group: ReviewGroup }) {
  const { formatMessage } = useIntl();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="grid gap-1.5" data-testid={`external-invite-review-group-${group.key}`}>
      <Text.Sans size="group" render={<h3 id={headingId}>{formatMessage({ id: group.title })}</h3>} />
      <ListRowGroup>
        {group.rows.map((row) => (
          <ListRow key={row.key} variant="plain" interactive={false} data-testid="external-invite-review-row" data-invites={row.reason ? "false" : "true"}>
            <ListRowBody>
              <ListRowTitle className="break-all">{row.email}</ListRowTitle>
              {row.reason ? <ListRowDescription wrap>{formatMessage({ id: row.reason })}</ListRowDescription> : null}
            </ListRowBody>
          </ListRow>
        ))}
      </ListRowGroup>
    </section>
  );
}

/**
 * The emails, then the review, then the send. `channelId` null: a channel
 * not created yet (Create Channel's External, design E1), which `commit`
 * creates before it sends. `initialText` / `initialPreview` / `initialError`
 * let Create Channel open it where its own step left off; `notice` is a
 * banner above both stages. `dismissLabel` names the button beside Next and
 * `onDismiss` is what it and the upgrade do; `onBackFromReview`, when given,
 * is where the review's Back goes instead of the emails. `commitLabel`
 * names the review's button. `serversHistoryHint`: both fields say a
 * server connected sees the channel's earlier messages (the emails' line
 * conditional: those invited may join as a guest instead). `tracker`: the
 * caller's product events for this opening (analytics/externalInvites).
 * `onConnectServers`, when given: the emails' footer has one quiet link,
 * "Connect your servers", that opens that dialog (connecting a server of the
 * viewer's own is its own flow, no invite; #wg-rbac:#125); in a phone sheet,
 * where the footer is hidden, it ends the body.
 */
const NO_SERVERS: readonly ConnectableServer[] = [];
const NO_SERVER_IDS: string[] = [];

export function ExternalInviteSteps({
  channelId,
  willBecomePrivate,
  dismissLabel,
  onDismiss,
  onSent,
  initialText = "",
  initialPreview = null,
  initialError = null,
  notice,
  commit,
  commitLabel = "channel.externalInvite.dialog.commit",
  onBackFromReview,
  servers = NO_SERVERS,
  initialServerIds = NO_SERVER_IDS,
  channelName = "",
  serversHistoryHint = false,
  upgradeSurface = "external_invite_dialog",
  tracker,
  onConnectServers,
}: {
  channelId: string | null;
  willBecomePrivate: boolean;
  dismissLabel: string;
  onDismiss: () => void;
  onSent: () => void;
  initialText?: string;
  initialPreview?: ExternalInvitePreview | null;
  initialError?: ExternalInviteFailure | null;
  notice?: ReactNode;
  /**
   * What the review's button does with the addresses; default: send them to
   * `channelId`. `connectMemberEmails`: the Server's members among them, each
   * sent an invite of their own (to connect a server of theirs): all of them.
   */
  commit?: (addresses: string[], serverIds: string[], connectMemberEmails: string[]) => Promise<SendExternalInvitesResult>;
  commitLabel?: MessageId;
  onBackFromReview?: () => void;
  /** "Your servers" offered beside the emails (useOwnConnectableServers); none: the section isn't drawn. */
  servers?: readonly ConnectableServer[];
  /** The servers already checked where Create Channel's own step left off. */
  initialServerIds?: string[];
  /** The channel's name, for the emails' audience line. */
  channelName?: string;
  serversHistoryHint?: boolean;
  /** Where its Upgrade (the Free plan's one external channel) is met: the invite dialog, or Create Channel's own review. */
  upgradeSurface?: Extract<PaywallSurface, "external_invite_dialog" | "create_channel">;
  tracker: ExternalInviteTracker;
  onConnectServers?: () => void;
}) {
  const { formatMessage } = useIntl();
  const [text, setText] = useState(initialText);
  const [preview, setPreview] = useState<ExternalInvitePreview | null>(initialPreview);
  const [serverIds, setServerIds] = useState<string[]>(initialServerIds);
  // The checked servers still offered, in the list's order: what the confirm connects.
  const chosenServers = useMemo(() => servers.filter((server) => serverIds.includes(server.id)), [servers, serverIds]);
  const [busy, setBusy] = useState(false);
  const sendInFlightRef = useRef(false);
  const [error, setError] = useState<ExternalInviteFailure | null>(initialError);
  const { entries, overBy } = useExternalInviteEntries(text);
  const ownEmail = useAuthStore((s) => s.user?.email?.toLowerCase() ?? null);
  const self = useMemo(() => (preview ? selfEmails(preview, ownEmail) : []), [preview, ownEmail]);
  const groups = useMemo(() => (preview ? reviewGroups(preview, self) : []), [preview, self]);
  // Invites to people outside the Server: Guests of another channel are invited as they are.
  const outsiderEmails = useMemo(() => (preview ? inviteeEmails(preview, self).outsiders : []), [preview, self]);
  const inviteCount = outsiderEmails.length;
  // The Server's members: those the send adds to the channel, and those in
  // it already; every one is emailed an invite of their own (cindyz, #wg-rbac:#125).
  const memberEmails = useMemo(() => (preview ? inviteeEmails(preview, self).members : []), [preview, self]);
  // Invited (outside the Server or a member of it), or servers connected: what the button does.
  const actionCount = inviteCount + memberEmails.length + chosenServers.length;
  const reviewsEmails = groups.length > 0;
  // The channel's 30 slots, open invites counted (an older server sends no
  // slotsLeft); each invite and each server checked takes one, members added
  // none. Before the review, as the channel's invites read them (none for a
  // channel not created yet, far from its slots).
  const { slotsLeft: channelSlotsLeft } = useChannelExternalInvites(channelId ?? "", channelId !== null);
  const channelFullId = useChannelFullMessageId(channelId);
  const slotsLeft = preview?.slotsLeft;
  const overSlots = slotsLeft === undefined ? 0 : inviteCount + chosenServers.length - slotsLeft;
  // While typing: every entry counted as an invite until the review sorts
  // them (duplicates, members), servers checked too; past the slots, the
  // review's own words (design E2 e2_invite_over). Next stays open: the
  // review counts what is really sent, and refuses past them.
  const typedLeft = (channelSlotsLeft ?? 0) - entries.length - chosenServers.length;
  const typedSlotsHint = channelSlotsLeft === undefined || channelSlotsLeft > EXTERNAL_INVITE_MAX_EMAILS || entries.length === 0
    ? undefined
    : channelSlotsLeft === 0
      ? formatMessage({ id: channelFullId })
      : typedLeft < 0
        ? formatMessage({ id: "channel.externalInvite.dialog.overSlots" }, { room: channelSlotsLeft, count: -typedLeft })
        : formatMessage({ id: typedLeft === 0 ? "channel.externalInvite.dialog.fillsChannel" : "channel.externalInvite.dialog.slotsLeft" }, { count: typedLeft });

  const handleTextChange = useCallback((value: string) => {
    setText(value);
    setError(null);
  }, []);

  const handleNext = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (busy || (entries.length === 0 && chosenServers.length === 0) || overBy > 0) return;
    const review = (checked: ExternalInvitePreview) => {
      setPreview(checked);
      // Counted as the review lists them: everyone emailed, members in the channel too, never the viewer.
      const invitees = inviteeEmails(checked, selfEmails(checked, ownEmail));
      tracker.reviewed({
        emails: invitees.outsiders.length + invitees.members.length,
        servers: chosenServers.length,
        historyWarningShown: serversHistoryHint,
        becomesPrivate: willBecomePrivate && invitees.outsiders.length + chosenServers.length > 0,
      });
    };
    // Only servers: nothing for the server to classify.
    if (entries.length === 0) {
      setError(null);
      review(NO_EMAILS_PREVIEW);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      review(await (channelId === null ? previewExternalInvitesForNewChannel(entries) : previewExternalInvites(channelId, entries)));
    } catch (err) {
      setError(externalInviteFailure(err, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [busy, channelId, entries, formatMessage, overBy, chosenServers, ownEmail, serversHistoryHint, tracker, willBecomePrivate]);

  const handleSend = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    // A channel not created yet has no send of its own: its caller's `commit` creates it first.
    // The ref, not `busy`: two submits in one tick both see busy false (one create, one send).
    if (sendInFlightRef.current || busy || !preview || actionCount === 0 || overSlots > 0 || (!commit && channelId === null)) return;
    sendInFlightRef.current = true;
    setBusy(true);
    setError(null);
    // The send answered: a throw after that (a toast, the caller's close) is not a failed send.
    let answered = false;
    try {
      // The previewed addresses, so what is sent is what was reviewed: the
      // invites (Guests of another channel among them), and the Server's
      // members, added to the channel (or in it already, not added again),
      // each sent an invite of their own.
      const addresses = [...outsiderEmails, ...memberEmails];
      const connectMemberEmails = memberEmails;
      const chosenIds = chosenServers.map((server) => server.id);
      const result = commit
        ? await commit(addresses, chosenIds, connectMemberEmails)
        : await sendInvitesAndConnectServers(channelId as string, addresses, chosenIds, willBecomePrivate, connectMemberEmails);
      answered = true;
      tracker.sendSucceeded(result);
      if (result.sent.length > 0) {
        showToast({
          title: formatMessage({ id: "channel.externalInvite.sent" }, { count: result.sent.length }),
          type: "success",
        });
      }
      const added = result.added?.length ?? 0;
      if (added > 0) {
        showToast({ title: formatMessage({ id: "channel.externalInvite.added" }, { count: added }), type: "success" });
      }
      toastServerOutcomes(result, servers, formatMessage);
      sendInFlightRef.current = false;
      onSent();
    } catch (err) {
      sendInFlightRef.current = false;
      const failure = externalInviteFailure(err, formatMessage);
      if (!answered) tracker.sendFailed(externalInviteSendFailureCode(err, externalInviteErrorCode(err)), failure.upgrade);
      setError(failure);
      setBusy(false);
    }
  }, [actionCount, busy, channelId, chosenServers, commit, formatMessage, memberEmails, onSent, outsiderEmails, overSlots, preview, servers, tracker, willBecomePrivate]);

  const handleBack = useCallback(() => {
    if (onBackFromReview) {
      onBackFromReview();
      return;
    }
    setPreview(null);
    setError(null);
    tracker.backToInput();
  }, [onBackFromReview, tracker]);

  const handleUpgrade = useCallback(() => {
    onDismiss();
    // The channel holding the server's one Free external channel is another one.
    openUpgradeDialog("external_channel_free_limit", { surface: upgradeSurface, externalContext: currentExternalSlotContext(formatMessage, channelId) });
  }, [channelId, formatMessage, onDismiss, upgradeSurface]);

  const errorBanner = error && (
    <Banner
      intent="warning"
      data-testid="external-invite-error"
      actions={error.upgrade ? (
        <Button size="md" variant="outline" type="button" onClick={handleUpgrade}>
          {formatMessage({ id: "channel.externalInvite.upgrade" })}
        </Button>
      ) : undefined}
    >
      {error.text}
    </Banner>
  );

  // Only people outside the Server (or a server connected) make it private: a
  // member's invite leaves a public channel public (#16635). Before the review
  // no one is sorted yet, so the emails say it as a rule.
  const privateWarning = willBecomePrivate && (!preview || inviteCount + chosenServers.length > 0) && (
    <Banner intent="warning" data-testid="external-invite-private-warning">
      {formatMessage({ id: "channel.externalInvite.dialog.becomesPrivate" })}
    </Banner>
  );

  if (preview) {
    return (
      <form onSubmit={handleSend} className="stack-y-4 md:pointer-fine:stack-y-3" data-testid="external-invite-review">
        {notice}
        {privateWarning}
        {errorBanner}
        {reviewsEmails ? (
          <p className="text-callout text-foreground-muted">
            {formatMessage({ id: "channel.externalInvite.dialog.reviewIntro" }, { days: EXTERNAL_INVITE_EXPIRY_DAYS })}
          </p>
        ) : null}
        {reviewsEmails ? (
          // The groups scroll together in a raft-ui ScrollArea. The rows
          // don't take focus, so the area is a named region (a tab stop once
          // it overflows), and it sits in the dialog's scroller: a scroll at
          // its end carries on.
          <ScrollArea
            role="region"
            aria-label={formatMessage({ id: "channel.externalInvite.dialog.reviewListLabel" })}
            overscroll="auto"
            className="max-h-96"
            contentClassName="stack-y-3"
          >
            {groups.map((group) => <ReviewGroupList key={group.key} group={group} />)}
          </ScrollArea>
        ) : null}
        {chosenServers.length > 0 ? (
          <ListRowGroup aria-label={formatMessage({ id: "channel.externalInvite.dialog.serversLabel" })} data-testid="external-invite-review-servers">
            {chosenServers.map((server) => (
              <ListRow key={server.id} interactive={false} data-testid="external-invite-review-server">
                <span className="shrink-0" aria-hidden="true">
                  <AvatarSlot context="list-row" type="server" serverAvatarUrl={server.avatarUrl ?? null} serverInitial={server.name.slice(0, 1)} />
                </span>
                <ListRowBody>
                  <ListRowTitle>{server.name}</ListRowTitle>
                  <ListRowDescription wrap>{formatMessage({ id: "channel.externalInvite.dialog.status.willConnect" }, { server: server.name })}</ListRowDescription>
                </ListRowBody>
              </ListRow>
            ))}
          </ListRowGroup>
        ) : null}
        {actionCount === 0 && (
          <p className="text-callout text-foreground-muted" data-testid="external-invite-nothing-to-send">
            {formatMessage({ id: "channel.externalInvite.dialog.nothingToSend" })}
          </p>
        )}
        {/* The slots, said only when this send could reach them (design E2):
            over them nothing is sent, as with the 20 at a time. */}
        <SlotsLine slotsLeft={slotsLeft} taking={inviteCount + chosenServers.length} channelFullId={channelFullId} />
        <DialogCardFooter>
          <Button size="lg" variant="ghost" type="button" onClick={handleBack} disabled={busy}>
            {formatMessage({ id: "channel.externalInvite.dialog.back" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                size={inHead ? "md" : "lg"}
                variant="primary"
                type="submit"
                disabled={actionCount === 0 || overSlots > 0}
                loading={busy}
                loadingLabel={formatMessage({ id: "channel.externalInvite.dialog.sending" })}
                data-testid="external-invite-send"
              >
                {formatMessage({ id: commitLabel })}
              </Button>
            )}
          </DialogCommit>
        </DialogCardFooter>
      </form>
    );
  }

  return (
    <form onSubmit={handleNext} className="stack-y-4 md:pointer-fine:stack-y-3" data-testid="external-invite-input">
      {notice}
      {privateWarning}
      {errorBanner}
      <ExternalInviteEmailsField
        value={text}
        onChange={handleTextChange}
        overBy={overBy}
        autoFocus
        slotsHint={typedSlotsHint}
        historyHint={serversHistoryHint}
        channelName={channelName || undefined}
      />
      <ExternalInviteServersField servers={servers} value={serverIds} onChange={setServerIds} disabled={busy} historyHint={serversHistoryHint} />
      {/* The footer's one quiet link (dialog.md, "The footer"); a phone sheet hides the footer, so there it ends the body. */}
      {onConnectServers ? (
        <DialogSheetFooterLink icon={Server}>
          <TextLink variant="muted" type="button" onClick={onConnectServers} disabled={busy} data-testid="external-invite-connect-servers-sheet">
            {formatMessage({ id: "channel.externalInvite.dialog.connectServersLink" })}
          </TextLink>
        </DialogSheetFooterLink>
      ) : null}
      <DialogCardFooter>
        {onConnectServers ? (
          <TextLink variant="muted" type="button" onClick={onConnectServers} disabled={busy} className="me-auto" data-testid="external-invite-connect-servers">
            {formatMessage({ id: "channel.externalInvite.dialog.connectServersLink" })}
          </TextLink>
        ) : null}
        <Button size="lg" variant="ghost" type="button" onClick={onDismiss} disabled={busy} data-testid="external-invite-dismiss">
          {dismissLabel}
        </Button>
        <DialogCommit>
          {(inHead) => (
            <Button
              size={inHead ? "md" : "lg"}
              variant="primary"
              type="submit"
              disabled={(entries.length === 0 && chosenServers.length === 0) || overBy > 0}
              loading={busy}
              loadingLabel={formatMessage({ id: "channel.externalInvite.dialog.checking" })}
              data-testid="external-invite-next"
            >
              {formatMessage({ id: "channel.externalInvite.dialog.next" })}
            </Button>
          )}
        </DialogCommit>
      </DialogCardFooter>
    </form>
  );
}
