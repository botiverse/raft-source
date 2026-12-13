import { useCallback, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import {
  Badge,
  Button,
  CopyableCode,
  CopyableCodeAction,
  CopyableCodeRoot,
  DialogDescription,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowIcon,
  ListRowTitle,
  Switch,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { SaveStatus, SaveStatusError } from "@botiverse/raft-ui/wip";
import { SquareMousePointer } from "lucide-react";
import { useIntl } from "react-intl";
import ConfirmDialog from "../../../components/ConfirmDialog";
import Banner from "../../../components/ui/Banner";
import type { MessageId } from "../../../i18n/messages";
import { ConnectedAppEditorActionRow } from "./ConnectedAppEditorActionRow";
import { ConnectedAppEditorSection } from "./ConnectedAppEditorSection";
import { useOwnServerCardButtons } from "../useOwnServerCardButtons";
import type { AllowCardButtonsOutcome, CardButtonsMode, CardButtonsRead, OwnServerCardButtons, OwnServerCardButtonsState } from "./ownServerCardButtons";

const STATUS: Record<OwnServerCardButtonsState, MessageId> = {
  no_endpoint: "settings.connectedApps.cardButtons.status.off",
  off: "settings.connectedApps.cardButtons.status.off",
  not_allowed: "settings.connectedApps.cardButtons.status.off",
  on: "settings.connectedApps.cardButtons.status.on",
  allowed: "settings.connectedApps.cardButtons.status.allowed",
  pending_review: "settings.connectedApps.cardButtons.status.pendingReview",
  endpoint_changed: "settings.connectedApps.cardButtons.status.changed",
  suspended: "settings.connectedApps.cardButtons.status.paused",
};

type OpenDialog =
  /** `url`: the endpoint shown, and sent exactly; `changed`: it replaced the one shown before (409). */
  | { kind: "allow"; url: string; changed: boolean }
  /** Withdraw the allow (`allow`), or switch an own-Server App's buttons off. */
  | { kind: "revoke" };

/** An action endpoint, in mono with its copy button (raft-ui CopyableCode); long ones wrap. */
function ActionEndpoint({ url }: { url: string }) {
  const { formatMessage } = useIntl();
  return (
    <CopyableCodeRoot className="w-full min-w-0">
      <CopyableCode className="break-all" data-card-buttons-endpoint="">{url}</CopyableCode>
      <CopyableCodeAction aria-label={formatMessage({ id: "settings.connectedApps.cardButtons.copyEndpoint" })} />
    </CopyableCodeRoot>
  );
}

/**
 * Where the Card buttons are drawn: `editor`, a section of the App editor (an
 * App made on this Server), with its action endpoint; `row`, one row of an
 * installed App's "What it does in Raft" (App detail v6), a switch and what
 * it does, with no address.
 */
type CardButtonsFrame = "editor" | "row";

/** The App editor's section. No description line: "whether its buttons can run actions here" restated the title. */
function Frame({ status, children }: { status: string; children: ReactNode }) {
  const { formatMessage } = useIntl();
  return (
    <ConnectedAppEditorSection sectionId="card-buttons" title={formatMessage({ id: "settings.connectedApps.cardButtons.title" })} status={status}>
      {children}
    </ConnectedAppEditorSection>
  );
}

/**
 * The row of an installed App's "What it does in Raft": its icon, the title,
 * what its card buttons are (and, for an App from elsewhere, what allowing
 * them sends it), a state line, and the switch, if there is anything to
 * switch. Never the action endpoint: a changed one is approved in Approve
 * update, not here.
 */
function CardButtonsRow({ appName: app, titleId: givenTitleId, badge, state, consequence, status, control, mode }: {
  appName: string;
  /** The title's id, which the row's switch is named by; one of its own without a switch. */
  titleId?: string;
  badge?: ReactNode;
  /** The view's state, or `official`. */
  state: string;
  consequence: boolean;
  status?: ReactNode;
  control?: ReactNode;
  mode?: string;
}) {
  const { formatMessage } = useIntl();
  const ownTitleId = useId();
  const titleId = givenTitleId ?? ownTitleId;
  return (
    <ListRow variant="plain" interactive={false} data-testid="connected-app-card-buttons-row" data-card-buttons={state} data-card-buttons-mode={mode}>
      <ListRowIcon><SquareMousePointer /></ListRowIcon>
      <ListRowBody>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ListRowTitle id={titleId} className="flex-initial">{formatMessage({ id: "apps.detail.inRaft.cards.title" })}</ListRowTitle>
          {badge}
        </span>
        <ListRowDescription wrap>
          {formatMessage({ id: consequence ? "apps.detail.inRaft.cards.descriptionAllow" : "apps.detail.inRaft.cards.description" }, { app })}
        </ListRowDescription>
        {status}
      </ListRowBody>
      {control}
    </ListRow>
  );
}

/**
 * The Card buttons section (RFC 076 §17; Kirby's drawings, #proj-apps:#60 and
 * #73): whether the buttons on this App's cards may act on this Server. In the
 * App editor (an App made here) as below; on an installed App's page as one
 * row of "What it does in Raft" (`frame="row"`, `CardButtonsRowView`). It draws
 * what the read gives it, deriving nothing:
 * - `official`: one line: Raft reviewed it, its buttons work everywhere, there
 *   is nothing to change here (an allow would be refused);
 * - an App made here (`own_server`), on by default: `on` (who switched it on
 *   and when, or "on by default"), Switch off; `off` (who switched it off),
 *   the endpoint in force, Switch on;
 * - an App from elsewhere (`allow`): `not_allowed`, the endpoint in force,
 *   copyable, and Allow; `allowed`, who allowed it and when (the date alone
 *   without a name), and Withdraw; `endpoint_changed`, a line saying Approve
 *   update approves it (the only place: the server refuses an allow here,
 *   #wg-apps-ux:#16, #35), the new endpoint, the one allowed before muted
 *   under it, and Withdraw — never Allow again;
 *   `pending_review`, the new endpoint muted and that it can be allowed once
 *   Raft has reviewed it;
 * - both: `no_endpoint`, that the App has none, so its buttons only open
 *   links; `suspended`, an info banner (Raft can't verify the domain now) over
 *   the row, Withdraw or Switch off still there.
 * Allow, Withdraw and Switch off confirm in a small dialog, Cancel first;
 * Switch on, back to the default, does not. Allow repeats the endpoint and
 * sends exactly it; when the App changed it meanwhile the dialog stays open
 * with the new one and a warning, to be checked and allowed. There is no
 * view-only state here: only owners and admins get this answer (anyone else reads MemberCardButtonsRow).
 */
export function ConnectedAppCardButtonsSection({ read, frame = "editor", appName, serverName, onAllow, onWithdraw }: {
  read: NonNullable<CardButtonsRead>;
  frame?: CardButtonsFrame;
  appName: string;
  serverName: string;
  onAllow: (actionEndpoint: string) => Promise<AllowCardButtonsOutcome>;
  onWithdraw: () => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  if (read.kind === "official") {
    // Raft reviewed it and decides its buttons everywhere: what they are, and no switch (App detail v6).
    if (frame === "row") return <CardButtonsRow appName={appName} state="official" consequence={false} />;
    return (
      <Frame status={formatMessage({ id: "settings.connectedApps.cardButtons.status.on" })}>
        <div className="contents" data-card-buttons="official">
          {/* The section's state in words (there is nothing to change): body text, not helper text. */}
          <Text.Sans size="small">{formatMessage({ id: "settings.connectedApps.cardButtons.official" }, { app: appName })}</Text.Sans>
        </div>
      </Frame>
    );
  }
  return <CardButtonsView view={read.view} frame={frame} appName={appName} serverName={serverName} onAllow={onAllow} onWithdraw={onWithdraw} />;
}

function CardButtonsView({ view, frame, appName, serverName, onAllow, onWithdraw }: {
  view: OwnServerCardButtons;
  frame: CardButtonsFrame;
  appName: string;
  serverName: string;
  onAllow: (actionEndpoint: string) => Promise<AllowCardButtonsOutcome>;
  onWithdraw: () => Promise<void>;
}) {
  const { formatMessage, formatDate } = useIntl();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [switching, setSwitching] = useState(false);
  // A failed switch-on is about the state it was tried in: a new read (switched off, changed elsewhere) clears it.
  const [switchFailedOn, setSwitchFailedOn] = useState<OwnServerCardButtons | null>(null);
  const switchFailed = switchFailedOn === view;
  // Where focus goes when a dialog closes: the row's button (DS: the nearest related element).
  const actionRef = useRef<HTMLButtonElement>(null);
  const switchRef = useRef<HTMLElement>(null);
  const closeDialog = useCallback(() => setDialog(null), []);
  const failed = useCallback(() => new Error(formatMessage({ id: "settings.connectedApps.cardButtons.failed" })), [formatMessage]);

  const allowShown = useCallback(async () => {
    if (dialog?.kind !== "allow") return;
    let outcome: AllowCardButtonsOutcome;
    try {
      outcome = await onAllow(dialog.url);
    } catch {
      throw failed();
    }
    // In the editor the new endpoint is shown to be checked; on the installed page (no address) it is allowed as it is.
    if (outcome.kind === "endpoint_changed") setDialog({ ...dialog, url: outcome.actionEndpoint, changed: true });
    else setDialog(null);
  }, [dialog, failed, onAllow]);
  const withdraw = useCallback(async () => {
    try {
      await onWithdraw();
    } catch {
      throw failed();
    }
  }, [failed, onWithdraw]);

  const { mode, state, actionEndpoint, pendingActionEndpoint, allowedActionEndpoint, changedAt, changedBy } = view;
  // Switching an own-Server App's buttons back on is going back to the default: no dialog. A changed endpoint (409)
  // reads the section again, which then shows the new one to switch on.
  const switchOn = useCallback(async () => {
    if (!actionEndpoint || switching) return;
    setSwitching(true);
    setSwitchFailedOn(null);
    try {
      await onAllow(actionEndpoint);
    } catch {
      setSwitchFailedOn(view);
    } finally {
      setSwitching(false);
    }
  }, [actionEndpoint, onAllow, switching, view]);
  // The installed page's switch: on is Switch on (an App made here) or Allow, with its confirmation, the first time
  // only (a changed endpoint keeps it on: Approve update approves it); off asks first.
  const switchOnFromRow = useCallback(() => {
    if (mode === "own_server") void switchOn();
    else if (actionEndpoint && state === "not_allowed") setDialog({ kind: "allow", url: actionEndpoint, changed: false });
  }, [actionEndpoint, mode, state, switchOn]);
  const askSwitchOff = useCallback(() => setDialog({ kind: "revoke" }), []);

  const endpointTitle = formatMessage({ id: "settings.connectedApps.cardButtons.endpoint" });
  const actionButton = (label: MessageId, onClick: () => void, loading = false) => (
    <Button ref={actionRef} type="button" size="md" onClick={onClick} loading={loading} data-card-buttons-action="">
      {formatMessage({ id: label })}
    </Button>
  );
  const openAllow = () => { if (actionEndpoint) setDialog({ kind: "allow", url: actionEndpoint, changed: false }); };
  const when = changedAt ? formatDate(new Date(changedAt), { dateStyle: "medium" }) : "";
  // Who made the change in place and when, in the row's words; the date alone when Raft no longer knows who.
  const madeBy = (withName: MessageId, dateOnly: MessageId) => changedBy
    ? formatMessage({ id: withName }, { name: changedBy.name, date: when })
    : formatMessage({ id: dateOnly }, { date: when });

  const dialogs = (
    <>
      {dialog?.kind === "allow" ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.connectedApps.cardButtons.allowDialog.title" })}
          message={(
            <div className="grid gap-3" data-card-buttons-dialog="allow">
              {dialog.changed ? (
                <Banner intent="warning" density="sm" data-card-buttons-changed-meanwhile="">
                  {formatMessage({ id: frame === "row" ? "apps.detail.inRaft.cards.changedMeanwhile" : "settings.connectedApps.cardButtons.allowDialog.changedMeanwhile" }, { app: appName })}
                </Banner>
              ) : null}
              {/* The installed page names no address (App detail v6): the presses go to the App. */}
              {frame === "row" ? (
                <DialogDescription>{helperText(formatMessage({ id: "apps.detail.inRaft.cards.allowLead" }, { app: appName, server: serverName }), { why: "audience", about: "card buttons" })}</DialogDescription>
              ) : (
                <>
                  <DialogDescription>{helperText(formatMessage({ id: "settings.connectedApps.cardButtons.allowDialog.lead" }, { app: appName, server: serverName }), { why: "audience", about: "card buttons" })}</DialogDescription>
                  <ActionEndpoint url={dialog.url} />
                </>
              )}
              <DialogDescription>{helperText(formatMessage({ id: "settings.connectedApps.cardButtons.allowDialog.rest" }, { app: appName }), { why: "consequence", about: "card buttons" })}</DialogDescription>
            </div>
          )}
          plainMessage
          confirmLabel={formatMessage({ id: "settings.connectedApps.cardButtons.allowDialog.confirm" })}
          confirmVariant="primary"
          size="sm"
          layer={1}
          closeOnConfirm={false}
          finalFocus={frame === "row" ? switchRef : actionRef}
          onConfirm={allowShown}
          onClose={closeDialog}
          confirmTestId="connected-app-card-buttons-allow-confirm"
        />
      ) : null}
      {dialog?.kind === "revoke" ? (
        <ConfirmDialog
          title={formatMessage({ id: mode === "own_server" ? "settings.connectedApps.cardButtons.switchOffDialog.title" : "settings.connectedApps.cardButtons.revokeDialog.title" })}
          message={formatMessage({ id: mode === "own_server" ? "settings.connectedApps.cardButtons.switchOffDialog.body" : "settings.connectedApps.cardButtons.revokeDialog.body" }, { app: appName })}
          confirmLabel={formatMessage({ id: mode === "own_server" ? "settings.connectedApps.cardButtons.switchOff" : "settings.connectedApps.cardButtons.revoke" })}
          confirmVariant="warning"
          size="sm"
          layer={1}
          finalFocus={frame === "row" ? switchRef : actionRef}
          onConfirm={withdraw}
          onClose={closeDialog}
          confirmTestId="connected-app-card-buttons-revoke-confirm"
        />
      ) : null}
    </>
  );

  if (frame === "row") {
    return (
      <CardButtonsRowView
        view={view}
        appName={appName}
        switching={switching}
        switchFailed={switchFailed}
        switchRef={switchRef}
        onSwitchOn={switchOnFromRow}
        onSwitchOff={askSwitchOff}
        dialogs={dialogs}
      />
    );
  }

  return (
    <Frame status={formatMessage({ id: STATUS[state] })}>
      <div className="contents" data-card-buttons={state} data-card-buttons-mode={mode}>
        {state === "suspended" ? (
          <Banner intent="info" density="sm" live={false} title={formatMessage({ id: "settings.connectedApps.cardButtons.pausedTitle" })}>
            {formatMessage({ id: "settings.connectedApps.cardButtons.pausedBody" })}
          </Banner>
        ) : null}
        {switchFailed ? (
          <Banner intent="warning" density="sm">{formatMessage({ id: "settings.connectedApps.cardButtons.failed" })}</Banner>
        ) : null}
        {state === "no_endpoint" ? (
          <ConnectedAppEditorActionRow title={endpointTitle} description={formatMessage({ id: "settings.connectedApps.cardButtons.noEndpoint" })} />
        ) : null}

        {/* An App made here: on by default, switched off and on. */}
        {mode === "own_server" && (state === "on" || state === "suspended") && actionEndpoint ? (
          <ConnectedAppEditorActionRow
            title={endpointTitle}
            description={changedAt
              ? madeBy("settings.connectedApps.cardButtons.onBy", "settings.connectedApps.cardButtons.onOn")
              : formatMessage({ id: "settings.connectedApps.cardButtons.onByDefault" })}
            action={actionButton("settings.connectedApps.cardButtons.switchOff", () => setDialog({ kind: "revoke" }))}
          >
            <ActionEndpoint url={actionEndpoint} />
          </ConnectedAppEditorActionRow>
        ) : null}
        {mode === "own_server" && state === "off" && actionEndpoint ? (
          <ConnectedAppEditorActionRow
            title={endpointTitle}
            description={changedAt
              ? madeBy("settings.connectedApps.cardButtons.offBy", "settings.connectedApps.cardButtons.offOn")
              : formatMessage({ id: "settings.connectedApps.cardButtons.offDescriptionOwn" })}
            action={actionButton("settings.connectedApps.cardButtons.switchOn", () => void switchOn(), switching)}
          >
            <ActionEndpoint url={actionEndpoint} />
          </ConnectedAppEditorActionRow>
        ) : null}

        {/* An App from elsewhere: allowed here, or not. */}
        {mode === "allow" && state === "pending_review" && pendingActionEndpoint ? (
          <ConnectedAppEditorActionRow title={endpointTitle} description={formatMessage({ id: "settings.connectedApps.cardButtons.pendingReview" })}>
            <Text.Mono size="meta" variant="note" className="break-all" data-card-buttons-pending-endpoint="">{pendingActionEndpoint}</Text.Mono>
          </ConnectedAppEditorActionRow>
        ) : null}
        {mode === "allow" && state === "not_allowed" && actionEndpoint ? (
          <ConnectedAppEditorActionRow
            title={endpointTitle}
            description={formatMessage({ id: "settings.connectedApps.cardButtons.offDescription" })}
            action={actionButton("settings.connectedApps.cardButtons.allow", openAllow)}
          >
            <ActionEndpoint url={actionEndpoint} />
          </ConnectedAppEditorActionRow>
        ) : null}
        {mode === "allow" && (state === "allowed" || state === "suspended") && allowedActionEndpoint ? (
          <ConnectedAppEditorActionRow
            title={endpointTitle}
            description={madeBy("settings.connectedApps.cardButtons.allowedBy", "settings.connectedApps.cardButtons.allowedOn")}
            action={actionButton("settings.connectedApps.cardButtons.revoke", () => setDialog({ kind: "revoke" }))}
          >
            <ActionEndpoint url={allowedActionEndpoint} />
          </ConnectedAppEditorActionRow>
        ) : null}
        {/* A changed endpoint is approved in Approve update, on the App's page, never allowed again here (#wg-apps-ux:#35). */}
        {mode === "allow" && state === "endpoint_changed" && actionEndpoint ? (
          <ConnectedAppEditorActionRow
            title={endpointTitle}
            description={formatMessage({ id: "settings.connectedApps.cardButtons.changedApproveUpdate" })}
            action={actionButton("settings.connectedApps.cardButtons.revoke", () => setDialog({ kind: "revoke" }))}
          >
            <ActionEndpoint url={actionEndpoint} />
            {allowedActionEndpoint ? (
              <div className="grid gap-1">
                <Text.Sans size="small">{formatMessage({ id: "settings.connectedApps.cardButtons.allowedBefore" })}</Text.Sans>
                <Text.Mono size="meta" variant="note" className="break-all" data-card-buttons-old-endpoint="">{allowedActionEndpoint}</Text.Mono>
              </div>
            ) : null}
          </ConnectedAppEditorActionRow>
        ) : null}
      </div>

      {dialogs}
    </Frame>
  );
}

/**
 * The installed page's row for a view (`frame="row"`): the switch is on while
 * the buttons are on here (switched on, allowed, paused, or waiting for an
 * update's approval); turning it on is Switch on (an App made here) or Allow
 * (from elsewhere, with its confirmation); off is Switch off or Revoke, with
 * theirs. No row without an endpoint: there is nothing on its cards to press.
 * A changed endpoint is approved in Approve update, always (the server refuses
 * an allow of it, #wg-apps-ux:#35): the row says so with a badge and a line,
 * and its switch stays on, so it can still turn the buttons off (withdraw).
 */
function CardButtonsRowView({ view, appName, switching, switchFailed, switchRef, onSwitchOn, onSwitchOff, dialogs }: {
  view: OwnServerCardButtons;
  appName: string;
  switching: boolean;
  switchFailed: boolean;
  switchRef: RefObject<HTMLElement | null>;
  onSwitchOn: () => void;
  onSwitchOff: () => void;
  dialogs: ReactNode;
}) {
  const { formatMessage, formatDate } = useIntl();
  const titleId = useId();
  const { mode, state, changedAt, changedBy } = view;
  const when = changedAt ? formatDate(new Date(changedAt), { dateStyle: "medium" }) : "";
  // Who made the change in place and when; the date alone when Raft no longer knows who.
  const madeBy = (withName: MessageId, dateOnly: MessageId) => changedBy
    ? formatMessage({ id: withName }, { name: changedBy.name, date: when })
    : formatMessage({ id: dateOnly }, { date: when });
  const handleCheckedChange = useCallback((on: boolean) => (on ? onSwitchOn() : onSwitchOff()), [onSwitchOff, onSwitchOn]);
  if (state === "no_endpoint") return null;
  // A changed endpoint stays on: approving it is the update, and turning it off withdraws the allow.
  const on = state === "on" || state === "allowed" || state === "suspended" || state === "endpoint_changed";
  // An App made here and on (its default) says nothing more: there is nothing to decide.
  let status: string | null;
  if (state === "suspended") status = formatMessage({ id: "apps.detail.inRaft.cards.paused" }, { app: appName });
  else if (state === "endpoint_changed") status = formatMessage({ id: "apps.detail.inRaft.cards.changed" });
  else if (state === "pending_review") status = formatMessage({ id: "apps.detail.inRaft.cards.pendingReview" });
  else if (state === "on") status = null;
  else if (state === "allowed") status = madeBy("apps.detail.inRaft.cards.allowedBy", "apps.detail.inRaft.cards.allowedOn");
  else if (state === "off" && changedAt) status = madeBy("settings.connectedApps.cardButtons.offBy", "settings.connectedApps.cardButtons.offOn");
  else status = formatMessage({ id: "apps.detail.inRaft.cards.off" });
  const badge = state === "endpoint_changed" ? (
    <Badge appearance="soft" variant="warning" className="shrink-0">{formatMessage({ id: "apps.detail.inRaft.cards.changedBadge" })}</Badge>
  ) : state === "suspended" ? (
    <Badge appearance="soft" variant="muted" className="shrink-0">{formatMessage({ id: "settings.connectedApps.cardButtons.status.paused" })}</Badge>
  ) : null;
  return (
    <>
      <CardButtonsRow
        appName={appName}
        state={state}
        mode={mode}
        badge={badge}
        // What allowing sends is said for an App from elsewhere; one made here is on by default.
        consequence={mode === "allow"}
        status={(
          <>
            {status ? <ListRowDescription wrap data-testid="connected-app-card-buttons-status">{status}</ListRowDescription> : null}
            <SaveStatus>
              {switchFailed ? <SaveStatusError>{formatMessage({ id: "settings.connectedApps.cardButtons.failed" })}</SaveStatusError> : null}
            </SaveStatus>
          </>
        )}
        titleId={titleId}
        control={(
          <Switch
            ref={switchRef}
            checked={on}
            disabled={switching || state === "pending_review"}
            onCheckedChange={handleCheckedChange}
            aria-labelledby={titleId}
            data-testid="connected-app-card-buttons-switch"
          />
        )}
      />
      {dialogs}
    </>
  );
}

/**
 * What a member reads of each state (App detail v6, 13-member-panel): the state in a word, and who can change it
 * where someone has to (raft-design status.md, name who can act: "an admin", as a member sees no names here).
 */
const MEMBER_STATUS: Record<Exclude<OwnServerCardButtonsState, "no_endpoint">, MessageId> = {
  on: "settings.connectedApps.cardButtons.status.on",
  allowed: "settings.connectedApps.cardButtons.status.allowed",
  off: "apps.detail.inRaft.cards.member.off",
  not_allowed: "apps.detail.inRaft.cards.member.notAllowed",
  endpoint_changed: "apps.detail.inRaft.cards.member.changed",
  pending_review: "settings.connectedApps.cardButtons.status.pendingReview",
  suspended: "settings.connectedApps.cardButtons.status.paused",
};

/**
 * Card buttons as anyone but an owner or admin reads them on an installed App's page (#wg-apps-ux:#43, from
 * `GET .../installed-detail`): the row with what they are and their state in words, never a switch. `cardButtons`:
 * its view, or null with `linkPreviews` (an App with link previews whose buttons Raft decides: official), what they
 * are alone; nothing for an App with no link previews or none to press (no endpoint), as the admins' row.
 */
export function MemberCardButtonsRow({ appName, cardButtons, linkPreviews }: {
  appName: string;
  cardButtons: { mode: CardButtonsMode; state: OwnServerCardButtonsState } | null;
  linkPreviews: boolean;
}) {
  const { formatMessage } = useIntl();
  if (!cardButtons) return linkPreviews ? <CardButtonsRow appName={appName} state="official" consequence={false} /> : null;
  const { mode, state } = cardButtons;
  if (state === "no_endpoint") return null;
  return (
    <CardButtonsRow
      appName={appName}
      state={state}
      mode={mode}
      consequence={mode === "allow"}
      status={<ListRowDescription wrap data-testid="connected-app-card-buttons-status">{formatMessage({ id: MEMBER_STATUS[state] })}</ListRowDescription>}
    />
  );
}

/**
 * Card buttons on the page of an App installed here (#proj-apps:#73): read only for owners and admins (others get
 * no answer, so nothing shows), as one row of its "What it does in Raft". `onChanged`: after an allow or a withdraw
 * went through (either can settle what Approve update showed); `reloadToken`: a new value reads the row again,
 * keeping the view meanwhile. `read`: the row's read when its page reads it itself (the installed App's details, whose
 * Remove says its cards stop responding only while its buttons answer), instead of its own.
 */
export function InstalledAppCardButtons({ appId, appName, serverName, reloadToken, onChanged, read }: {
  appId: string | null;
  appName: string;
  serverName: string;
  reloadToken?: number;
  onChanged?: () => void;
  read?: ReturnType<typeof useOwnServerCardButtons>;
}) {
  const own = useOwnServerCardButtons(read ? null : appId, { installed: true, reloadToken });
  const cardButtons = read ?? own;
  const { allow, withdraw } = cardButtons;
  const allowAndTell = useCallback(async (actionEndpoint: string) => {
    const outcome = await allow(actionEndpoint);
    if (outcome.kind === "allowed") onChanged?.();
    return outcome;
  }, [allow, onChanged]);
  const withdrawAndTell = useCallback(async () => {
    await withdraw();
    onChanged?.();
  }, [onChanged, withdraw]);
  if (!cardButtons.view) return null;
  return (
    <ConnectedAppCardButtonsSection
      read={cardButtons.view}
      frame="row"
      appName={appName}
      serverName={serverName}
      onAllow={allowAndTell}
      onWithdraw={withdrawAndTell}
    />
  );
}
