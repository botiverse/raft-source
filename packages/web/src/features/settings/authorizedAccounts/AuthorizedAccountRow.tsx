import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ListRow,
} from "@botiverse/raft-ui";
import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { EllipsisVertical, LogIn, Unplug } from "lucide-react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import AppTooltip from "../../../components/ui/Tooltip";
import { ConnectedAppLogo } from "../../../components/settings/ConnectedAppLogo";
import { AccountAgentFaces } from "../../../components/settings/mcpApps/McpAccountRow";
import type { AccountRowAgent } from "../../../components/settings/mcpApps/McpAccountRow";
import { mcpAccountOwnerName } from "../../../components/settings/mcpApps/mcpAccountView";
import type { McpAccountRow } from "../../../components/settings/mcpApps/mcpAppApi";
import { accountRowExpired, accountRowSignsIn } from "./authorizedAccountsView";
import type { AuthorizedAccountsSectionKind } from "./authorizedAccountsView";

/** The names line names this many Agents, then "and N more". */
const MAX_NAMES = 3;

/**
 * Account · Agents · actions from 32rem of the list's width (the App detail's columns, R36, less
 * its Type: each part of this page holds one kind); one account per line below it, actions at the
 * end of the first line and the Agents across the line under it. There the account keeps at least
 * 12rem and the actions wrap under each other, rather than squeezing the account's name to a few
 * letters a line (a phone).
 */
const ROW_GRID_CLASS = "grid w-full min-w-0 grid-cols-[minmax(min(12rem,100%),1fr)_auto] items-start gap-x-3 gap-y-1.5 @lg/mcp-accounts:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto] @lg/mcp-accounts:items-center";

/**
 * One account on Settings › App authorizations (RFC 087, Q5; design `settings`, `m-settings`, the
 * Members' accounts mock): the App and the account (who signed in, for a member's account), the
 * Agents that use it (faces open the list, with the "In external channels" mark), and
 * what the viewer may do with it here:
 *
 * - Connected accounts (the viewer's own): Edit agents, Disconnect; Sign in again beside them once
 *   the sign-in ran out, else in ⋯.
 * - Team accounts (admins): Edit agents, View app; for an OAuth account (`authKind: "oauth"`)
 *   Sign in again beside them once it ran out, ⋯ Sign in again and Sign out. An API-key account, or
 *   one whose kind the server doesn't say, has neither: it is fixed from its App's page in Apps,
 *   which View app opens on its Overview, Accounts first (the App's own address, #wg-apps-ux:#21).
 * - Members' accounts (admins): Disconnect only. An admin never edits who uses another person's
 *   account, nor signs in as them.
 *
 * No Type badge (App detail v6): the part it is in already says whose it is.
 */
export function AuthorizedAccountRow({
  row,
  section,
  someUseOwnAccount,
  busy = false,
  onEditAgents,
  onSignIn,
  onSignOut,
  onDisconnect,
  onViewApp,
  children,
}: {
  row: McpAccountRow;
  section: AuthorizedAccountsSectionKind;
  /** The App's shared default isn't everyone's: some Agent uses a member's own account. */
  someUseOwnAccount: boolean;
  /** A sign-in of this row is starting or waiting in its popup. */
  busy?: boolean;
  onEditAgents?: (row: McpAccountRow) => void;
  onSignIn?: (row: McpAccountRow) => void;
  onSignOut?: (row: McpAccountRow) => void;
  onDisconnect?: (row: McpAccountRow) => void;
  /** A shared account's App, its details on the Apps page (on Accounts). */
  onViewApp?: (row: McpAccountRow) => void;
  /** Under the row: its sign-in waiting in a popup. */
  children?: ReactNode;
}) {
  const { formatMessage, formatList } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const shared = row.kind === "shared";
  const expired = accountRowExpired(row);
  const oauth = accountRowSignsIn(row);
  const label = row.label?.trim() || row.name?.trim() || formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const accountName = `${row.app.name} · ${label}`;

  const agents = useMemo((): AccountRowAgent[] => {
    const byId = new Map(storeAgents.map((agent) => [agent.id, agent]));
    return row.agents.map((entry) => {
      const agent = byId.get(entry.agentId);
      return {
        agentId: entry.agentId,
        name: agent?.displayName || agent?.name || entry.agentId.slice(0, 8),
        avatarUrl: agent?.avatarUrl ?? null,
        inExternalChannels: entry.inExternalChannels,
      };
    });
  }, [row.agents, storeAgents]);

  const handleEdit = useCallback(() => onEditAgents?.(row), [onEditAgents, row]);
  const handleSignIn = useCallback(() => onSignIn?.(row), [onSignIn, row]);
  const handleSignOut = useCallback(() => onSignOut?.(row), [onSignOut, row]);
  const handleDisconnect = useCallback(() => onDisconnect?.(row), [onDisconnect, row]);
  const handleViewApp = useCallback(() => onViewApp?.(row), [onViewApp, row]);

  const names = agents.map((agent) => agent.name);
  const namesLine = names.length > MAX_NAMES
    ? formatMessage({ id: "settings.mcpApp.accounts.namesMore" }, { names: formatList(names.slice(0, MAX_NAMES), { type: "conjunction", style: "narrow" }), count: names.length - MAX_NAMES })
    : formatList(names, { type: "conjunction" });
  const agentsColumn = shared && row.allAgents ? (
    <>
      <span className="block text-subhead text-foreground">{formatMessage({ id: "settings.mcpApp.accounts.allAgents" })}</span>
      <span className="block text-caption text-foreground-muted">
        {formatMessage({ id: someUseOwnAccount ? "settings.mcpApp.accounts.someUseOwn" : "settings.mcpApp.accounts.newAgentsToo" })}
      </span>
    </>
  ) : agents.length === 0 ? (
    <span className="block text-subhead text-foreground-muted">{formatMessage({ id: "settings.mcpApp.accounts.noAgents" })}</span>
  ) : (
    <div className="flex min-w-0 items-center gap-2">
      <AccountAgentFaces agents={agents} accountLabel={label} connectionId={row.connectionId} />
      <span className="min-w-0 break-words text-subhead text-foreground" data-testid="authorized-account-agent-names">{namesLine}</span>
    </div>
  );

  // Who signed in: a member's account names its owner ("Former member" once they left).
  const accountLine = section === "members"
    ? `${label} · ${formatMessage({ id: "settings.authorizedAccounts.signedInBy" }, { name: mcpAccountOwnerName({ owner: row.owner }, formatMessage) })}`
    : label;

  const canSignIn = section !== "members" && oauth && onSignIn !== undefined;
  const signInVisible = canSignIn && expired;
  const menuItems: ReactNode[] = [];
  if (canSignIn && !expired) {
    menuItems.push(
      <DropdownMenuItem key="sign-in" onClick={handleSignIn} disabled={busy} data-testid={`authorized-account-sign-in-${row.connectionId}`}>
        <LogIn />{formatMessage({ id: "settings.mcpApp.accounts.signInAgain" })}
      </DropdownMenuItem>,
    );
  }
  // Signed in (or out of date): not while it waits for its first sign-in or one is under way.
  if (section === "shared" && oauth && row.status !== "needs_auth" && row.status !== "pending" && onSignOut) {
    menuItems.push(
      <DropdownMenuItem key="sign-out" onClick={handleSignOut} disabled={busy} data-testid={`authorized-account-sign-out-${row.connectionId}`}>
        <Unplug />{formatMessage({ id: "settings.mcpApp.connections.signOut" })}
      </DropdownMenuItem>,
    );
  }
  const actionsLabel = formatMessage({ id: "settings.mcpApp.connections.actionsName" }, { name: accountName });

  return (
    <ListRow
      variant="plain"
      interactive={false}
      className="flex-col items-stretch gap-3"
      data-testid="authorized-account-row"
      data-connection-id={row.connectionId}
      data-section={section}
    >
      <div className={ROW_GRID_CLASS}>
        <div className="col-start-1 row-start-1 flex min-w-0 items-start gap-3">
          <ConnectedAppLogo name={row.app.name} logoUrl={row.app.logoUrl} seed={row.app.id} size="sm" />
          <div className="min-w-0">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="break-words text-subhead font-bold text-foreground">{row.app.name}</span>
              {expired ? (
                <Badge variant="warning" data-testid="authorized-account-status">{formatMessage({ id: "settings.mcpApp.accounts.signInExpired" })}</Badge>
              ) : row.status === "error" || row.status === "pending" ? (
                <Badge variant="warning" data-testid="authorized-account-status">
                  {formatMessage({ id: row.status === "pending" ? "settings.mcpApp.connections.status.pending" : "settings.mcpApp.connections.status.error" })}
                </Badge>
              ) : null}
            </span>
            <span className="block break-words text-caption text-foreground-muted" data-testid="authorized-account-label">{accountLine}</span>
            {expired && shared && !oauth ? (
              <span className="mt-1 block text-caption text-foreground-muted" data-testid="authorized-account-fix-hint">
                {formatMessage({ id: "settings.authorizedAccounts.fixInApps" }, { app: row.app.name })}
              </span>
            ) : null}
          </div>
        </div>
        <div className="col-span-2 col-start-1 min-w-0 @lg/mcp-accounts:col-span-1 @lg/mcp-accounts:col-start-2 @lg/mcp-accounts:row-start-1" data-testid="authorized-account-agents">
          {agentsColumn}
        </div>
        <div className="col-start-2 row-start-1 flex shrink-0 flex-wrap items-center justify-end gap-1 @lg/mcp-accounts:col-start-3">
          {signInVisible ? (
            <Button
              type="button"
              size="md"
              variant="outline"
              onClick={handleSignIn}
              disabled={busy}
              aria-label={formatMessage({ id: "settings.authorizedAccounts.signInAgainName" }, { name: accountName })}
              data-testid={`authorized-account-sign-in-${row.connectionId}`}
            >
              {formatMessage({ id: "settings.mcpApp.accounts.signInAgain" })}
            </Button>
          ) : null}
          {section !== "members" && onEditAgents ? (
            <Button
              type="button"
              size="md"
              variant="ghost"
              onClick={handleEdit}
              disabled={busy}
              aria-label={formatMessage({ id: "settings.authorizedAccounts.editAgentsName" }, { name: accountName })}
              data-testid={`authorized-account-edit-${row.connectionId}`}
            >
              {formatMessage({ id: "settings.authorizedAccounts.editAgents" })}
            </Button>
          ) : null}
          {section === "shared" && onViewApp ? (
            <Button
              type="button"
              size="md"
              variant="ghost"
              onClick={handleViewApp}
              aria-label={formatMessage({ id: "settings.authorizedAccounts.viewAppName" }, { app: row.app.name })}
              data-testid={`authorized-account-view-app-${row.connectionId}`}
            >
              {formatMessage({ id: "settings.authorizedAccounts.viewApp" })}
            </Button>
          ) : null}
          {section !== "shared" && onDisconnect ? (
            <Button
              type="button"
              size="md"
              variant="ghost"
              onClick={handleDisconnect}
              disabled={busy}
              aria-label={formatMessage({ id: "settings.authorizedAccounts.disconnectName" }, { name: accountName })}
              data-testid={`authorized-account-disconnect-${row.connectionId}`}
            >
              {formatMessage({ id: "settings.mcpApp.accounts.disconnect" })}
            </Button>
          ) : null}
          {menuItems.length > 0 ? (
            <DropdownMenu>
              <AppTooltip content={actionsLabel}>
                <DropdownMenuTrigger render={<Button type="button" size="icon-md" variant="ghost" disabled={busy} aria-label={actionsLabel} data-testid={`authorized-account-actions-${row.connectionId}`} />}>
                  <EllipsisVertical aria-hidden="true" />
                </DropdownMenuTrigger>
              </AppTooltip>
              <DropdownMenuContent align="end" aria-label={actionsLabel}>
                {menuItems}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      {children ? <div className="w-full">{children}</div> : null}
    </ListRow>
  );
}
