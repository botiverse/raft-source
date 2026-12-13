import { Badge, Button, Checkbox, ListRow, ListRowBody, ListRowDescription, ListRowIcon, ListRowTitle, TextLink } from "@botiverse/raft-ui";
import { Bot } from "lucide-react";
import { useCallback, useEffect, useId, useRef } from "react";
import { useIntl } from "react-intl";
import ConfirmDialog from "../ConfirmDialog";
import Banner from "../ui/Banner";

/**
 * An App's bot on the current Server, as the App lists carry it
 * (`bot` on GET /integrations/marketplace and /integrations/clients): absent
 * when the App ships no bot. An installation that never chose reads "pending".
 */
export type AppBotOffer = {
  offered: true;
  grant: "pending" | "granted" | "revoked";
  handle: string;
  /** The bot agent, while it is in the Server. */
  agentId?: string;
};

/** The warning code an install (or a grant) answers with when the bot's handle is taken. */
export const APP_BOT_HANDLE_CONFLICT = "app_bot_handle_conflict";

export function isAppBotHandleConflictError(err: unknown): boolean {
  const response = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  return response?.status === 409 && response.data?.code === APP_BOT_HANDLE_CONFLICT;
}

/**
 * The Bot row of an installed App's "What it does in Raft" (App detail v6):
 * "Bot · @handle", one line on what the App's own bot account does, and,
 * for owners and admins, whether it is in this Server with its Add or Remove
 * on the row (the old "Posts as" section and the pending bot's banner are
 * this row now). While no one has decided (`pending`), Don't add beside Add
 * declines it (`revoke`, as the old banner's), so the Marketplace stops
 * offering it (useMarketplaceBotHint). Members read what the bot is, not
 * whether it was added (they get no Add, Don't add or Remove either). The
 * actions are named by the row,
 * a group labelled with its title. Opened from the App's add link
 * (`?app_bot=`), the row scrolls into view and takes focus, and a member
 * reads who can add it, with a way to find them.
 */
export function ConnectedAppBotRow({
  appName,
  bot,
  canManage,
  busy,
  onAdd,
  onDecline,
  onRequestRemove,
  onViewProfile,
  addLink,
}: {
  appName: string;
  bot: AppBotOffer;
  canManage: boolean;
  busy: boolean;
  onAdd: () => void;
  /** Declines a bot no one decided on yet (`pending`): the Marketplace stops offering it. */
  onDecline: () => void;
  onRequestRemove: () => void;
  onViewProfile: (agentId: string) => void;
  addLink?: { onFindAdmin: () => void };
}) {
  const { formatMessage } = useIntl();
  const granted = bot.grant === "granted";
  const agentId = bot.agentId;
  const handleViewProfile = useCallback(() => {
    if (agentId) onViewProfile(agentId);
  }, [agentId, onViewProfile]);
  const titleId = useId();
  // A display-only ListRow is a div, though its props are typed for a button: the ref takes any element.
  const rowRef = useRef<HTMLElement | null>(null);
  const setRow = useCallback((element: HTMLElement | null) => { rowRef.current = element; }, []);
  const fromAddLink = addLink !== undefined;
  useEffect(() => {
    if (!fromAddLink) return;
    rowRef.current?.scrollIntoView?.({ block: "center" });
    rowRef.current?.focus({ preventScroll: true });
  }, [fromAddLink]);
  const handle = formatMessage({ id: "common.handle" }, { name: bot.handle });
  return (
    <ListRow
      ref={setRow}
      variant="plain"
      interactive={false}
      role="group"
      aria-labelledby={titleId}
      // Focus is taken only when the add link opened it; its ring is the DS focus shadow.
      tabIndex={fromAddLink ? -1 : undefined}
      className="outline-none focus-visible:shadow-focus"
      data-testid="connected-app-bot-section"
      data-bot-grant={bot.grant}
    >
      <ListRowIcon><Bot /></ListRowIcon>
      <ListRowBody>
        {/* The state follows the title inline and wraps with it: the title wraps (a long handle in a narrow panel or on
            a phone is read whole, never cut to "Posts as …"), and the state sits after its last word where it fits. */}
        <span className="min-w-0 text-pretty">
          <ListRowTitle id={titleId} className="inline whitespace-normal break-words">
            {/* The bot's profile, while it is in the Server: its handle opens it. */}
            {formatMessage({ id: "apps.detail.inRaft.bot.title" }, {
              handle: agentId ? (
                // Named for what it does: the handle alone doesn't say it opens the profile. The inline link (a span,
                // raft-ui's in-text form), so a long handle wraps with the title's words instead of being a box of its own.
                <TextLink
                  key="handle"
                  nativeButton={false}
                  variant="strong"
                  onClick={handleViewProfile}
                  aria-label={formatMessage({ id: "members.page.openProfile" }, { name: handle })}
                  data-testid="connected-app-bot-profile"
                >
                  {handle}
                </TextLink>
              ) : handle,
            })}
          </ListRowTitle>
          {canManage ? (
            <Badge appearance="soft" variant={granted ? "success" : "muted"} className="ms-1.5 align-text-bottom" data-testid="connected-app-bot-state">
              {formatMessage({ id: granted ? "settings.connectedApps.appIdentity.joined" : "apps.detail.inRaft.bot.notAdded" })}
            </Badge>
          ) : null}
        </span>
        <ListRowDescription wrap>
          {formatMessage({ id: "apps.detail.inRaft.bot.description" }, { app: appName, handle: bot.handle })}
        </ListRowDescription>
        {!canManage && !granted && addLink ? (
          <span className="mt-2 flex flex-wrap items-center gap-2" data-testid="connected-app-bot-admin-only">
            <ListRowDescription wrap>{formatMessage({ id: "settings.connectedApps.appIdentity.adminOnlyAdd" }, { handle: bot.handle })}</ListRowDescription>
            <Button type="button" variant="outline" size="md" onClick={addLink.onFindAdmin} data-testid="connected-app-bot-find-admin">
              {formatMessage({ id: "pages.humanLogin.findServerAdmin" })}
            </Button>
          </span>
        ) : null}
      </ListRowBody>
      {canManage ? granted ? (
        // What removing does is said once, in the confirmation.
        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={onRequestRemove}
          data-testid="connected-app-bot-remove"
        >
          {formatMessage({ id: "settings.connectedApps.appIdentity.remove" })}
        </Button>
      ) : (
        <span className="flex shrink-0 items-center gap-2">
          {bot.grant === "pending" ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={busy}
              onClick={onDecline}
              data-testid="connected-app-bot-decline"
            >
              {formatMessage({ id: "settings.connectedApps.appIdentity.decline" })}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="default"
            size="md"
            disabled={busy}
            onClick={onAdd}
            data-testid="connected-app-bot-add"
          >
            {formatMessage({ id: "apps.card.add" })}
          </Button>
        </span>
      ) : null}
    </ListRow>
  );
}

/**
 * f3: confirm removing the bot. Removing can be undone (adding it again
 * re-activates the same bot, back in its channels), so this is an ordinary
 * confirmation: plain text and a default (ink) confirm, not the red one.
 */
export function ConnectedAppBotRemoveDialog({
  appName,
  handle,
  onConfirm,
  onClose,
}: {
  appName: string;
  handle: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <ConfirmDialog
      title={formatMessage({ id: "settings.connectedApps.appIdentity.removeTitle" }, { handle })}
      message={formatMessage({ id: "settings.connectedApps.appIdentity.removeDescription" }, { handle, app: appName })}
      confirmLabel={formatMessage({ id: "settings.connectedApps.appIdentity.remove" })}
      confirmVariant="warning"
      confirmTestId="connected-app-bot-remove-confirm"
      layer={1}
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}

/**
 * f4: in the install dialog, below the permissions it approves and above the
 * Install button. Checked by default; unchecked declines the bot for this Server.
 */
export function ConnectedAppBotInstallOption({
  appName,
  bot,
  serverName,
  checked,
  disabled,
  onCheckedChange,
}: {
  appName: string;
  /** Only the handle is shown: the Login with Raft lookup carries no more than that. */
  bot: Pick<AppBotOffer, "handle">;
  serverName: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <label className="mt-3 flex items-start gap-2" data-testid="connected-app-bot-install-option">
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        data-testid="connected-app-bot-install-checkbox"
      />
      <span className="min-w-0">
        <span className="block text-callout font-semibold text-foreground">
          {formatMessage({ id: "settings.connectedApps.appIdentity.installOption" }, { handle: bot.handle, server: serverName })}
        </span>
        <span className="mt-0.5 block text-footnote text-foreground-muted">
          {formatMessage({ id: "settings.connectedApps.appIdentity.installOptionDescription" }, { app: appName })}
        </span>
      </span>
    </label>
  );
}

/**
 * f4: the install went through, only the bot didn't join (its handle is
 * taken; the install answered app_bot_handle_conflict). The notice the
 * marketplace install shows, for the installs that keep their own page.
 */
export function ConnectedAppBotHandleConflictNotice({ handle }: { handle: string }) {
  const { formatMessage } = useIntl();
  return (
    <Banner intent="warning" density="sm" data-testid="connected-app-bot-handle-conflict">
      {formatMessage({ id: "settings.connectedApps.appIdentity.handleConflict" }, { handle })}
    </Banner>
  );
}

/**
 * The Marketplace's hint for an App this Server has installed whose bot is
 * still undecided (#proj-apps:#35 layer 2), on its card and in its listing:
 * owners and admins get the Add of Settings › Apps (with its second step), a
 * member reads who can add it. Not a badge, and nothing counts it as unread.
 */
export function ConnectedAppBotMarketplaceHint({
  appId,
  bot,
  serverName,
  canManage,
  busy,
  onAdd,
}: {
  /** The installed App's row id, which the add call takes. */
  appId: string;
  bot: AppBotOffer;
  serverName: string;
  canManage: boolean;
  busy: boolean;
  onAdd: (appId: string, bot: AppBotOffer) => void;
}) {
  const { formatMessage } = useIntl();
  const handleAdd = useCallback(() => onAdd(appId, bot), [appId, bot, onAdd]);
  return canManage ? (
    <Button type="button" variant="default" size="md" disabled={busy} onClick={handleAdd} data-testid="connected-app-bot-marketplace-add">
      {formatMessage({ id: "settings.connectedApps.appIdentity.addToServer" }, { handle: bot.handle, server: serverName })}
    </Button>
  ) : (
    <div className="text-footnote font-normal text-foreground-muted" data-testid="connected-app-bot-marketplace-admin-only">
      {formatMessage({ id: "settings.connectedApps.appIdentity.adminOnlyAdd" }, { handle: bot.handle })}
    </div>
  );
}

/**
 * The bot add link (`?app_bot=<client_id>`) named an App this Server doesn't
 * have installed, or no App at all: the one notice for both, so the link
 * can't be used to find out whether a private App exists.
 */
export function ConnectedAppBotLinkNotInstalledNotice({ onClose }: { onClose: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <Banner
      intent="info"
      density="sm"
      onClose={onClose}
      closeLabel={formatMessage({ id: "common.close" })}
      data-testid="connected-apps-bot-link-not-installed"
    >
      {formatMessage({ id: "settings.connectedApps.appIdentity.linkNotInstalled" })}
    </Banner>
  );
}
