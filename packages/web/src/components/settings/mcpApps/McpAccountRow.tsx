import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  ListRow,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  ScrollArea,
} from "@botiverse/raft-ui";
import { useCallback, useId, useMemo, useState } from "react";
import { Bot, EllipsisVertical, KeyRound, LogIn, Pencil, Settings, Star, StarOff, Trash2, Unplug } from "lucide-react";
import type { ChangeEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import AppTooltip from "../../ui/Tooltip";
import AvatarSlot from "../../ui/AvatarSlot";
import { FaceStack } from "../../layout/FaceStack";
import { connectionDisplayName } from "./McpConnectionRow";
import { MCP_ACCOUNT_GRID_CLASS, MCP_ACCOUNT_ROW_CLASS, mcpAccountKind, mcpAccountLabel, mcpAccountOwnerName, mcpLapsedSignerLines } from "./mcpAccountView";
import type { McpConnectionView } from "./mcpAppApi";

/** Faces on the Agents column's stack, then the count says the rest. */
const MAX_FACES = 3;
/** The names line names this many Agents, then "and N more". */
const MAX_NAMES = 3;

/** One Agent on an account, named and pictured from the agent store (display name, else name). */
export interface AccountRowAgent {
  agentId: string;
  name: string;
  avatarUrl: string | null;
  inExternalChannels: boolean;
}

/**
 * The Agents column's faces: the Agents using the account, at most three faces and their count, as a
 * button. Who they are is in the list it opens, never a hover-only tooltip (R34); an Agent in an
 * external channel says so there with the picker's badge. Settings › App authorizations shows the same.
 * The first face, not the button's edge, starts where the column's words do (its inset is the 6px padding
 * and the 1px border; raft-design alignment.md).
 */
export function AccountAgentFaces({ agents, accountLabel, connectionId }: { agents: AccountRowAgent[]; accountLabel: string; connectionId: string }) {
  const { formatMessage } = useIntl();
  const title = formatMessage({ id: "settings.mcpApp.accounts.agentsUsing" }, { account: accountLabel });
  return (
    <Popover>
      <PopoverTrigger
        render={(
          <Button
            type="button"
            size="md"
            variant="ghost"
            className="-ml-1.75 h-7 gap-1.5 px-1.5"
            aria-label={title}
            data-testid={`mcp-account-agents-${connectionId}`}
          />
        )}
      >
        <FaceStack still>
          {agents.slice(0, MAX_FACES).map((agent) => (
            <AvatarSlot key={agent.agentId} context="face-stack" type="agent" agentAvatarUrl={agent.avatarUrl} />
          ))}
        </FaceStack>
        <span className="font-mono text-mono-meta text-foreground-muted">{agents.length}</span>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 p-0" data-testid={`mcp-account-agents-list-${connectionId}`}>
        <PopoverHeader className="border-b border-line-seam px-4 py-3">
          <PopoverTitle>{title}</PopoverTitle>
        </PopoverHeader>
        <ScrollArea tabIndex={-1} className="max-h-72 min-h-0" contentClassName="p-2">
          <ul>
            {agents.map((agent) => (
              <li key={agent.agentId} className="flex min-w-0 items-center gap-2 px-2 py-1.5">
                <AvatarSlot context="compact-row" type="agent" agentAvatarUrl={agent.avatarUrl} />
                <span className="min-w-0 truncate text-subhead text-foreground">{agent.name}</span>
                {agent.inExternalChannels ? (
                  <Badge variant="information" className="shrink-0">
                    {formatMessage({ id: "settings.mcpApp.accountPicker.inExternalChannels" })}
                  </Badge>
                ) : null}
              </li>
            ))}
          </ul>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The column heads over the account rows, on a wide container only (on a narrow one each row says
 * what each line is by itself): Account · Agents.
 */
export function McpAccountColumnHeads() {
  const { formatMessage } = useIntl();
  return (
    <ListRow variant="plain" interactive={false} className={`hidden py-2 ${MCP_ACCOUNT_ROW_CLASS}`} data-testid="mcp-account-column-heads" aria-hidden="true">
      <div className={`${MCP_ACCOUNT_GRID_CLASS} text-caption font-bold text-foreground-muted`}>
        <span>{formatMessage({ id: "settings.mcpApp.accounts.column.account" })}</span>
        <span>{formatMessage({ id: "settings.mcpApp.accounts.column.agents" })}</span>
        <span />
      </div>
    </ListRow>
  );
}

/**
 * One account of an MCP App in the Accounts section (RFC 087 §7.3; design `notion-accounts`,
 * `m-notion-accounts`), for an admin while the Server flag `mcp_personal_accounts` is on.
 *
 * - Account: the provider's label, and whose it is ("Team account", "Your account", "Bob's
 *   account"): that line is the account's kind, there is no Type column (#proj-apps:#121). The
 *   default team account has a Default badge. A sign-in that ran out says so as a badge, and who can
 *   sign in again: any admin for a team one, its owner for a personal one (an admin never signs in
 *   as someone else).
 * - Agents: the default team account is "All agents" (new Agents too, unless some use their own
 *   account); another team account is "Only these agents" and their names; a personal one the Agents its
 *   owner gave it. The faces open the list of who (R34: no hover-only information).
 * - Actions: Edit (which Agents use it) for a team account and the viewer's own; Revoke for another
 *   member's; Sign in again in Edit's place when the sign-in ran out, with Edit agents in the ⋯ menu.
 *   The rest is in that menu: Sign in again, Replace key, OAuth client, Rename, Sign out, Delete /
 *   Disconnect. A team account's menu starts with Make default / Remove default and a separator
 *   (#proj-apps:#121; Edit agents comes after it); a personal one never has it. Make default on a
 *   team account whose sign-in ran out stays in the menu, disabled, with "Sign in again first" as its
 *   second line and description (DS DropdownMenu › States: a menu item has no tooltip); Remove default
 *   is always allowed (Kirby).
 *
 * Rename edits inline, as in the Connections list; an open Replace key / OAuth client form is
 * `children`, under the row.
 */
export function McpAccountRow({
  connection,
  viewerUserId,
  someUseOwnAccount,
  busy,
  onEdit,
  onRenew,
  onConfigureClient,
  onRename,
  onSignOut,
  onDelete,
  onRevoke,
  onMakeDefault,
  onRemoveDefault,
  children,
}: {
  connection: McpConnectionView;
  viewerUserId: string | null;
  /** The App's other personal accounts are given to some Agent: "All agents" isn't everyone in practice. */
  someUseOwnAccount: boolean;
  busy: boolean;
  /** Who uses the account (a shared one, or the viewer's own). */
  onEdit: (connection: McpConnectionView) => void;
  /** Sign in again (OAuth), or replace the key (API-key headers). */
  onRenew: (connection: McpConnectionView) => void;
  onConfigureClient: (connection: McpConnectionView) => void;
  onRename: (connection: McpConnectionView, name: string) => Promise<boolean>;
  onSignOut: (connection: McpConnectionView) => void;
  /** Delete a shared account, or disconnect the viewer's own. */
  onDelete: (connection: McpConnectionView) => void;
  /** Take away another member's own account (an admin). */
  onRevoke: (connection: McpConnectionView) => void;
  /** A team account that isn't the default: Make default (asks first, with the Agents that move). */
  onMakeDefault?: (connection: McpConnectionView) => void;
  /** The default: Remove default (asks first, with the Agents left without an account). */
  onRemoveDefault?: (connection: McpConnectionView) => void;
  children?: ReactNode;
}) {
  const { formatMessage, formatList, locale } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const [renaming, setRenaming] = useState<string | null>(null);
  const kind = mcpAccountKind(connection);
  const shared = kind === "shared";
  const mine = !shared && viewerUserId !== null && connection.owner?.userId === viewerUserId;
  const othersPersonal = !shared && !mine;
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const label = mcpAccountLabel(connection, unnamed);
  const displayName = connectionDisplayName(connection, unnamed);
  const ownerName = mcpAccountOwnerName(connection, formatMessage);
  const oauth = connection.authKind === "oauth";
  const expired = connection.status === "needs_auth" || connection.status === "expired";
  const signedIn = oauth && connection.status !== "needs_auth";
  const actionsLabel = formatMessage({ id: "settings.mcpApp.connections.actionsName" }, { name: label });
  // A default nobody can use until someone signs in again is no default: Make default waits for the sign-in.
  const makeDefaultBlocked = expired;
  const makeDefaultReasonId = useId();

  const agents = useMemo((): AccountRowAgent[] => {
    const byId = new Map(storeAgents.map((agent) => [agent.id, agent]));
    return (connection.agents ?? []).map((row) => {
      const agent = byId.get(row.agentId);
      return {
        agentId: row.agentId,
        name: agent?.displayName || agent?.name || row.agentId.slice(0, 8),
        avatarUrl: agent?.avatarUrl ?? null,
        inExternalChannels: row.inExternalChannels,
      };
    });
  }, [connection.agents, storeAgents]);

  const handleEdit = useCallback(() => onEdit(connection), [connection, onEdit]);
  const handleRenew = useCallback(() => onRenew(connection), [connection, onRenew]);
  const handleConfigureClient = useCallback(() => onConfigureClient(connection), [connection, onConfigureClient]);
  const handleSignOut = useCallback(() => onSignOut(connection), [connection, onSignOut]);
  const handleDelete = useCallback(() => onDelete(connection), [connection, onDelete]);
  const handleRevoke = useCallback(() => onRevoke(connection), [connection, onRevoke]);
  const handleMakeDefault = useCallback(() => onMakeDefault?.(connection), [connection, onMakeDefault]);
  const handleRemoveDefault = useCallback(() => onRemoveDefault?.(connection), [connection, onRemoveDefault]);
  const handleStartRename = useCallback(() => setRenaming(connection.name ?? ""), [connection.name]);
  const handleCancelRename = useCallback(() => setRenaming(null), []);
  const handleRenameChange = useCallback((event: ChangeEvent<HTMLInputElement>) => setRenaming(event.target.value), []);
  const handleSaveRename = useCallback(async () => {
    if (renaming === null || !renaming.trim()) return;
    if (await onRename(connection, renaming.trim())) setRenaming(null);
  }, [connection, onRename, renaming]);

  const who = shared
    ? formatMessage({ id: "settings.mcpApp.accounts.sharedAccount" })
    : mine
      ? formatMessage({ id: "settings.mcpApp.accounts.yourAccount" })
      : formatMessage({ id: "settings.mcpApp.accounts.ownerAccount" }, { owner: ownerName });
  const whoCanSignIn = shared
    ? formatMessage({ id: "settings.mcpApp.accounts.anyAdminCanSignIn" })
    : mine
      ? formatMessage({ id: "settings.mcpApp.accounts.youCanSignIn" })
      : formatMessage({ id: "settings.mcpApp.accounts.ownerCanSignIn" }, { owner: ownerName });

  // A team account whose sign-in ran out names who signed it in, to ask them (#wg-apps-ux:#51).
  const signer = shared ? mcpLapsedSignerLines(connection, viewerUserId, formatMessage, locale) : null;
  // Beside the status badge: who can sign in again (the signer, when known), for a sign-in that ran out or failed.
  const statusNote = expired ? signer?.who ?? whoCanSignIn : connection.status === "error" ? signer?.who ?? null : null;

  const names = agents.map((agent) => agent.name);
  const namesLine = names.length > MAX_NAMES
    ? formatMessage({ id: "settings.mcpApp.accounts.namesMore" }, { names: formatList(names.slice(0, MAX_NAMES), { type: "conjunction", style: "narrow" }), count: names.length - MAX_NAMES })
    : formatList(names, { type: "conjunction" });
  const agentsColumn = (() => {
    if (shared && connection.isServerDefault) {
      return (
        <>
          <span className="block text-subhead text-foreground">{formatMessage({ id: "settings.mcpApp.accounts.allAgents" })}</span>
          <span className="block text-caption text-foreground-muted">
            {formatMessage({ id: someUseOwnAccount ? "settings.mcpApp.accounts.someUseOwn" : "settings.mcpApp.accounts.newAgentsToo" })}
          </span>
        </>
      );
    }
    if (agents.length === 0) {
      return <span className="block text-subhead text-foreground-muted">{formatMessage({ id: "settings.mcpApp.accounts.noAgents" })}</span>;
    }
    return (
      <div className="flex min-w-0 items-center gap-2">
        <AccountAgentFaces agents={agents} accountLabel={label} connectionId={connection.id} />
        <span className="min-w-0">
          {shared ? <span className="block text-subhead text-foreground">{formatMessage({ id: "settings.mcpApp.accounts.onlyTheseAgents" })}</span> : null}
          <span className={shared ? "block break-words text-caption text-foreground-muted" : "block break-words text-subhead text-foreground"} data-testid="mcp-account-agent-names">{namesLine}</span>
        </span>
      </div>
    );
  })();

  // A sign-in that ran out makes Sign in again the row's one button, and Edit goes into the menu ("Edit
  // agents", near Rename), so every row keeps one button and ⋯; never on another member's own account.
  const signInVisible = expired && oauth && !othersPersonal;
  const visibleAction = othersPersonal ? (
    <Button type="button" size="md" variant="outline" onClick={handleRevoke} disabled={busy} data-testid={`mcp-account-revoke-${connection.id}`}>
      {formatMessage({ id: "settings.mcpApp.accounts.revoke" })}
    </Button>
  ) : signInVisible ? (
    <Button type="button" size="md" variant="primary" onClick={handleRenew} disabled={busy} data-testid={`mcp-account-sign-in-${connection.id}`}>
      {formatMessage({ id: "settings.mcpApp.accounts.signInAgain" })}
    </Button>
  ) : (
    <Button
      type="button"
      size="md"
      variant="outline"
      onClick={handleEdit}
      disabled={busy}
      aria-label={formatMessage({ id: "settings.mcpApp.accounts.editName" }, { name: label })}
      data-testid={`mcp-account-edit-${connection.id}`}
    >
      {formatMessage({ id: "settings.mcpApp.accounts.edit" })}
    </Button>
  );

  // An admin never signs in as another member (their own account is theirs to sign in again); a
  // member's own account offers only Sign out to an admin.
  const menuItems: ReactNode[] = [];
  // The App's default is a team account's own state: first in its menu, and the row's badge says which it is.
  if (shared && onMakeDefault && onRemoveDefault) {
    menuItems.push(connection.isServerDefault ? (
      <DropdownMenuItem key="default" onClick={handleRemoveDefault} disabled={busy} data-testid={`mcp-account-remove-default-${connection.id}`}>
        <StarOff />{formatMessage({ id: "settings.mcpApp.accounts.stopDefault" })}
      </DropdownMenuItem>
    ) : (
      <DropdownMenuItem
        key="default"
        onClick={makeDefaultBlocked ? undefined : handleMakeDefault}
        disabled={busy || makeDefaultBlocked}
        aria-describedby={makeDefaultBlocked ? makeDefaultReasonId : undefined}
        data-testid={`mcp-account-make-default-${connection.id}`}
      >
        <Star />
        {makeDefaultBlocked ? (
          // The reason is the item's second line (it can't carry a tooltip) and its description.
          <span className="flex min-w-0 flex-1 flex-col">
            <DropdownMenuItemLabel>{formatMessage({ id: "settings.mcpApp.accounts.makeDefault" })}</DropdownMenuItemLabel>
            <span id={makeDefaultReasonId} className="text-footnote font-normal break-words" data-testid={`mcp-account-make-default-reason-${connection.id}`}>
              {formatMessage({ id: "settings.mcpApp.accounts.makeDefaultSignInFirst" })}
            </span>
          </span>
        ) : formatMessage({ id: "settings.mcpApp.accounts.makeDefault" })}
      </DropdownMenuItem>
    ));
    menuItems.push(<DropdownMenuSeparator key="sep-default" />);
  }
  if (signInVisible) {
    menuItems.push(
      <DropdownMenuItem key="edit" onClick={handleEdit} disabled={busy} data-testid={`mcp-account-edit-${connection.id}`}>
        <Bot />{formatMessage({ id: "settings.authorizedAccounts.editAgents" })}
      </DropdownMenuItem>,
    );
  }
  if (!othersPersonal && oauth && !signInVisible) {
    menuItems.push(
      <DropdownMenuItem key="sign-in" onClick={handleRenew} disabled={busy} data-testid={`mcp-account-sign-in-${connection.id}`}>
        <LogIn />{formatMessage({ id: "settings.mcpApp.accounts.signInAgain" })}
      </DropdownMenuItem>,
    );
  }
  if (shared && !oauth) {
    menuItems.push(
      <DropdownMenuItem key="replace-key" onClick={handleRenew} disabled={busy}>
        <KeyRound />{formatMessage({ id: "settings.mcpApp.connections.replaceKey" })}
      </DropdownMenuItem>,
    );
  }
  // A shared account's client is the admins'; a personal one's its owner's (each account keeps its own).
  if (!othersPersonal && oauth) {
    menuItems.push(
      <DropdownMenuItem key="client" onClick={handleConfigureClient} disabled={busy} data-testid={`mcp-connection-client-${connection.id}`}>
        <Settings />{formatMessage({ id: "settings.mcpApp.oauthClient.label" })}
      </DropdownMenuItem>,
    );
  }
  if (!othersPersonal) {
    if (menuItems.length > 0) menuItems.push(<DropdownMenuSeparator key="sep-rename" />);
    menuItems.push(
      <DropdownMenuItem key="rename" onClick={handleStartRename} disabled={busy} aria-label={formatMessage({ id: "settings.mcpApp.connections.renameName" }, { name: displayName })}>
        <Pencil />{formatMessage({ id: "settings.mcpApp.connections.rename" })}
      </DropdownMenuItem>,
    );
  }
  if (signedIn || !othersPersonal) {
    if (menuItems.length > 0) menuItems.push(<DropdownMenuSeparator key="sep-end" />);
  }
  if (signedIn) {
    menuItems.push(
      <DropdownMenuItem key="sign-out" onClick={handleSignOut} disabled={busy} aria-label={formatMessage({ id: "settings.mcpApp.connections.signOutName" }, { name: label })} data-testid={`mcp-account-sign-out-${connection.id}`}>
        <Unplug />{formatMessage({ id: "settings.mcpApp.connections.signOut" })}
      </DropdownMenuItem>,
    );
  }
  if (!othersPersonal) {
    menuItems.push(
      <DropdownMenuItem key="delete" onClick={handleDelete} disabled={busy} data-testid={`mcp-account-delete-${connection.id}`}>
        <Trash2 />{formatMessage({ id: mine ? "settings.mcpApp.accounts.disconnect" : "settings.mcpApp.connections.delete" })}
      </DropdownMenuItem>,
    );
  }

  return (
    <ListRow
      variant="plain"
      interactive={false}
      className={`flex-col items-stretch gap-3 ${MCP_ACCOUNT_ROW_CLASS}`}
      data-testid="mcp-account-row"
      data-connection-id={connection.id}
      data-account-kind={kind}
    >
      <div className={MCP_ACCOUNT_GRID_CLASS}>
        <div className="col-start-1 row-start-1 min-w-0">
          {renaming === null ? (
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="min-w-0 break-words text-subhead font-bold text-foreground">{label}</span>
              {shared && connection.isServerDefault ? (
                <Badge appearance="outline" className="shrink-0" data-testid="mcp-account-default">{formatMessage({ id: "settings.mcpApp.accounts.defaultBadge" })}</Badge>
              ) : null}
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="text"
                autoFocus
                value={renaming}
                onChange={handleRenameChange}
                className="min-w-0 flex-1"
                aria-label={formatMessage({ id: "settings.mcpApp.connections.renameLabel" }, { name: displayName })}
              />
              <Button type="button" size="md" variant="primary" onClick={handleSaveRename} disabled={busy || !renaming.trim()}>
                {formatMessage({ id: "settings.common.save" })}
              </Button>
              <Button type="button" size="md" variant="outline" onClick={handleCancelRename} disabled={busy}>
                {formatMessage({ id: "settings.mcpApp.cancel" })}
              </Button>
            </div>
          )}
          <span className="block break-words text-caption text-foreground-muted" data-testid="mcp-account-who">{who}</span>
          {expired || connection.status === "error" || connection.status === "pending" ? (
            <span className="mt-1 flex flex-wrap items-center gap-1.5">
              <Badge variant="warning" data-testid="mcp-account-status">
                {formatMessage({ id: expired
                  ? "settings.mcpApp.accounts.signInExpired"
                  : connection.status === "pending" ? "settings.mcpApp.connections.status.pending" : "settings.mcpApp.connections.status.error" })}
              </Badge>
              {statusNote ? (
                <span className="text-caption text-foreground-muted">
                  <span data-testid="mcp-account-who-can-sign-in">{statusNote}</span>
                  {signer?.when ? <span className="block" data-testid="mcp-account-signed-in-at">{signer.when}</span> : null}
                </span>
              ) : null}
            </span>
          ) : null}
          {connection.lastError ? <span className="mt-1 block text-caption text-danger-strong">{connection.lastError}</span> : null}
        </div>
        <div className="col-span-2 col-start-1 min-w-0 @lg/mcp-accounts:col-span-1 @lg/mcp-accounts:col-start-2 @lg/mcp-accounts:row-start-1" data-testid="mcp-account-agents-column">
          {agentsColumn}
        </div>
        <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1 @lg/mcp-accounts:col-start-3">
          {renaming === null && !children ? (
            <>
              {visibleAction}
              {menuItems.length > 0 ? (
                <DropdownMenu>
                  <AppTooltip content={actionsLabel}>
                    <DropdownMenuTrigger render={<Button type="button" size="icon-md" variant="ghost" disabled={busy} aria-label={actionsLabel} data-testid={`mcp-account-actions-${connection.id}`} />}>
                      <EllipsisVertical aria-hidden="true" />
                    </DropdownMenuTrigger>
                  </AppTooltip>
                  <DropdownMenuContent align="end" aria-label={actionsLabel}>
                    {menuItems}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      {children ? <div className="w-full border-t border-line-hairline pt-3 @lg/mcp-accounts:col-span-full">{children}</div> : null}
    </ListRow>
  );
}
