import { FormSection, ListRow, ListRowBody, ListRowDescription, ListRowGroup, helperText } from "@botiverse/raft-ui";
import type { HelperText } from "@botiverse/raft-ui";
import { MANAGED_MCP_OAUTH_RESULT_CHANNEL } from "@botiverse/raft-shared";
import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";
import ConfirmDialog from "../../../components/ConfirmDialog";
import Banner from "../../../components/ui/Banner";
import { showToast } from "../../../components/toastBridge";
import { McpAccountEditAgentsDialog } from "../../../components/settings/mcpApps/McpAccountEditAgentsDialog";
import { deleteMcpConnection, signOutMcpConnection } from "../../../components/settings/mcpApps/mcpAccountsApi";
import { MCP_ACCOUNTS_CONTAINER_CLASS, mcpAccountOwnerName } from "../../../components/settings/mcpApps/mcpAccountView";
import { mcpAppErrorMessage } from "../../../components/settings/mcpApps/mcpAppApi";
import type { McpAccountRow, McpAccountsView } from "../../../components/settings/mcpApps/mcpAppApi";
import { mcpAppDetailSearch } from "../../apps/useAppDetailAddress";
import { useServerStore } from "../../../store/serverStore";
import { AuthorizedAccountRow } from "./AuthorizedAccountRow";
import { AuthorizedAccountSignInRow } from "./AuthorizedAccountSignInRow";
import { accountRowConnection, accountRowSignsIn, appsWithOwnAccountsInUse } from "./authorizedAccountsView";

/** Rethrows a failed request as its explained message, for ConfirmDialog to show. */
function explained(error: unknown, formatMessage: Parameters<typeof mcpAppErrorMessage>[1]): Error {
  return new Error(mcpAppErrorMessage(error, formatMessage));
}

/**
 * One part of the accounts. An empty part isn't drawn (App detail v6: hide empty sections); only
 * `empty`, given to Connected accounts when no part has an account, says what to do instead.
 */
function AccountsSection({
  id,
  title,
  description,
  empty,
  rows,
  children,
}: {
  id: string;
  title: string;
  description: HelperText;
  empty?: string;
  rows: readonly McpAccountRow[];
  children: ReactNode;
}) {
  if (rows.length === 0 && empty === undefined) return null;
  return (
    <FormSection id={id} title={title} description={description} data-testid={id}>
      {rows.length === 0 ? (
        // In the list's own box, as Link previews' empty state is (App detail v6).
        <ListRowGroup data-testid={`${id}-empty`}>
          <ListRow variant="plain" interactive={false}>
            <ListRowBody>
              <ListRowDescription wrap>{empty}</ListRowDescription>
            </ListRowBody>
          </ListRow>
        </ListRowGroup>
      ) : (
        <ListRowGroup>{children}</ListRowGroup>
      )}
    </FormSection>
  );
}

/**
 * Settings › App authorizations' accounts (RFC 087, Q5, Q27, R18; design `settings`, `m-settings`,
 * the Members' accounts mock; renamed in App detail v6), from one `GET /mcp/accounts`, each part in
 * the server's order (by App, then oldest first):
 *
 * - Connected accounts (`mine`), for everyone: Edit agents (the W1 picker), Sign in again,
 *   Disconnect.
 * - Team accounts (`shared`, admins): Edit agents, View app (the App's details on the Apps page, on
 *   its Overview, Accounts first: `?mcp_app=<id>`); Sign in again and Sign out only for an OAuth account (`authKind: "oauth"`).
 * - Members' accounts (`members`, admins): who signed in, and Disconnect only (it signs the account
 *   out, takes it from every Agent and tells the member; an admin doesn't choose another person's
 *   Agents).
 *
 * A member's answer has no `shared` and no `members`, so those parts aren't drawn for them. A part
 * with no account isn't drawn either; with none in any part, Connected accounts says where one is
 * connected.
 */
export function AuthorizedAccountsSections({ view, onReload }: { view: McpAccountsView; onReload: () => Promise<void> }) {
  const { formatMessage } = useIntl();
  const navigate = useNavigate();
  const serverName = useServerStore((s) => s.current?.name ?? "");
  const serverSlug = useServerStore((s) => s.current?.slug ?? null);
  const [error, setError] = useState("");
  const [editTarget, setEditTarget] = useState<McpAccountRow | null>(null);
  // The account to disconnect and whether it is another member's, fixed at the click: a reload
  // while the confirm is open can't turn it into the other dialog.
  const [disconnecting, setDisconnecting] = useState<{ row: McpAccountRow; member: boolean } | null>(null);
  const disconnectTarget = disconnecting?.row ?? null;
  const memberDisconnect = disconnecting?.member === true;
  const [signOutTarget, setSignOutTarget] = useState<McpAccountRow | null>(null);
  // The rows whose own sign-in is under way: they handle its result themselves.
  const [signingIn] = useState(() => new Set<string>());
  // A sign-in result no row is waiting for (finished after Cancel, or from another tab): one reload
  // for the page, never one per row.
  const handleLateResult = useEffectEvent(() => {
    if (signingIn.size === 0) void onReload();
  });
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    const channel = new BroadcastChannel(MANAGED_MCP_OAUTH_RESULT_CHANNEL);
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null;
      if (data?.type === MANAGED_MCP_OAUTH_RESULT_CHANNEL) handleLateResult();
    };
    channel.addEventListener("message", handleMessage);
    return () => {
      channel.removeEventListener("message", handleMessage);
      channel.close();
    };
  }, []);
  const ownAccountsInUse = useMemo(() => appsWithOwnAccountsInUse(view), [view]);
  // No account in any part: Connected accounts alone stays, saying where one is connected.
  const noAccounts = view.mine.length === 0 && (view.shared?.length ?? 0) === 0 && (view.members?.length ?? 0) === 0;
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const labelOf = useCallback((row: McpAccountRow) => row.label?.trim() || row.name?.trim() || unnamed, [unnamed]);

  const handleEdit = useCallback((row: McpAccountRow) => {
    setError("");
    setEditTarget(row);
  }, []);
  const handleCloseEdit = useCallback(() => setEditTarget(null), []);
  // The row's own App, on its Overview, whose Accounts (first) are where its accounts (this one too) are fixed.
  const handleViewApp = useCallback((row: McpAccountRow) => {
    if (serverSlug) void navigate(`/s/${encodeURIComponent(serverSlug)}/apps${mcpAppDetailSearch(row.app.id)}`);
  }, [navigate, serverSlug]);

  const handleRequestDisconnect = useCallback((row: McpAccountRow) => {
    setError("");
    setDisconnecting({ row, member: false });
  }, []);
  // Another member's account (admins): its own confirm, which says what Disconnect does to them.
  const handleRequestMemberDisconnect = useCallback((row: McpAccountRow) => {
    setError("");
    setDisconnecting({ row, member: true });
  }, []);
  const handleCloseDisconnect = useCallback(() => setDisconnecting(null), []);
  const handleConfirmDisconnect = useCallback(async () => {
    if (!disconnectTarget) return;
    try {
      await deleteMcpConnection(disconnectTarget.connectionId);
    } catch (disconnectError) {
      throw explained(disconnectError, formatMessage);
    }
    const app = disconnectTarget.app.name;
    showToast({
      type: "success",
      data: { hasIcon: false },
      title: memberDisconnect
        ? formatMessage({ id: "settings.authorizedAccounts.memberDisconnected" }, { owner: mcpAccountOwnerName(disconnectTarget, formatMessage), app })
        : formatMessage({ id: "settings.authorizedAccounts.disconnected" }, { app }),
    });
    await onReload();
  }, [disconnectTarget, formatMessage, memberDisconnect, onReload]);

  const handleRequestSignOut = useCallback((row: McpAccountRow) => {
    setError("");
    setSignOutTarget(row);
  }, []);
  const handleCloseSignOut = useCallback(() => setSignOutTarget(null), []);
  const handleConfirmSignOut = useCallback(async () => {
    if (!signOutTarget) return;
    try {
      await signOutMcpConnection(signOutTarget.app.id, signOutTarget.connectionId);
    } catch (signOutError) {
      throw explained(signOutError, formatMessage);
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedOut" }, { name: labelOf(signOutTarget) }) });
    await onReload();
  }, [formatMessage, labelOf, onReload, signOutTarget]);

  return (
    <div className={`${MCP_ACCOUNTS_CONTAINER_CLASS} stack-y-6`} data-testid="authorized-accounts">
      {error ? <Banner intent="warning" density="sm" data-testid="authorized-accounts-error">{error}</Banner> : null}
      <AccountsSection
        id="connected-accounts"
        title={formatMessage({ id: "settings.authorizedAccounts.mine.title" })}
        description={helperText(formatMessage({ id: "settings.authorizedAccounts.mine.description" }, { serverName }), { why: "consequence", about: "authorized account" })}
        empty={noAccounts ? formatMessage({ id: "settings.authorizedAccounts.mine.empty" }) : undefined}
        rows={view.mine}
      >
        {view.mine.map((row) => (
          <AuthorizedAccountSignInRow
            key={row.connectionId}
            row={row}
            section="mine"
            someUseOwnAccount={false}
            onEditAgents={handleEdit}
            onDisconnect={handleRequestDisconnect}
            onError={setError}
            onReload={onReload}
            signingIn={signingIn}
          />
        ))}
      </AccountsSection>
      {view.shared ? (
        <AccountsSection
          id="shared-accounts"
          title={formatMessage({ id: "settings.authorizedAccounts.shared.title" })}
          description={helperText(formatMessage({ id: "settings.authorizedAccounts.shared.description" }), { why: "audience", about: "authorized account" })}
          rows={view.shared}
        >
          {view.shared.map((row) => (accountRowSignsIn(row) ? (
            <AuthorizedAccountSignInRow
              key={row.connectionId}
              row={row}
              section="shared"
              someUseOwnAccount={ownAccountsInUse.has(row.app.id)}
              onEditAgents={handleEdit}
              onSignOut={handleRequestSignOut}
              onViewApp={handleViewApp}
              onError={setError}
              onReload={onReload}
              signingIn={signingIn}
            />
          ) : (
            // An API-key account (or one of unknown kind) has no sign-in here: no OAuth listener.
            <AuthorizedAccountRow
              key={row.connectionId}
              row={row}
              section="shared"
              someUseOwnAccount={ownAccountsInUse.has(row.app.id)}
              onEditAgents={handleEdit}
              onViewApp={handleViewApp}
            />
          )))}
        </AccountsSection>
      ) : null}
      {view.members ? (
        <AccountsSection
          id="members-accounts"
          title={formatMessage({ id: "settings.authorizedAccounts.members.title" })}
          description={helperText(formatMessage({ id: "settings.authorizedAccounts.members.description" }, { serverName }), { why: "consequence", about: "authorized account" })}
          rows={view.members}
        >
          {view.members.map((row) => (
            <AuthorizedAccountRow
              key={row.connectionId}
              row={row}
              section="members"
              someUseOwnAccount={false}
              onDisconnect={handleRequestMemberDisconnect}
            />
          ))}
        </AccountsSection>
      ) : null}

      {editTarget ? (
        <McpAccountEditAgentsDialog
          appId={editTarget.app.id}
          appName={editTarget.app.name}
          connection={accountRowConnection(editTarget)}
          onClose={handleCloseEdit}
          onSaved={onReload}
        />
      ) : null}
      {disconnectTarget ? (
        memberDisconnect ? (
          <ConfirmDialog
            title={formatMessage({ id: "settings.authorizedAccounts.memberDisconnectTitle" }, { owner: mcpAccountOwnerName(disconnectTarget, formatMessage), app: disconnectTarget.app.name })}
            message={formatMessage({ id: "settings.authorizedAccounts.memberDisconnectMessage" }, { owner: mcpAccountOwnerName(disconnectTarget, formatMessage) })}
            confirmLabel={formatMessage({ id: "settings.mcpApp.accounts.disconnect" })}
            confirmTestId="authorized-account-disconnect-confirm"
            onConfirm={handleConfirmDisconnect}
            onClose={handleCloseDisconnect}
            maxWidthClass="max-w-md"
          />
        ) : (
          <ConfirmDialog
            title={formatMessage({ id: "settings.mcpApp.accounts.disconnectTitle" }, { app: disconnectTarget.app.name })}
            message={formatMessage({ id: "settings.mcpApp.accounts.disconnectMessage" })}
            confirmLabel={formatMessage({ id: "settings.mcpApp.accounts.disconnect" })}
            confirmTestId="authorized-account-disconnect-confirm"
            onConfirm={handleConfirmDisconnect}
            onClose={handleCloseDisconnect}
            maxWidthClass="max-w-md"
          />
        )
      ) : null}
      {signOutTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.connections.signOutConfirmTitle" }, { name: labelOf(signOutTarget) })}
          message={(
            <div className="stack-y-2" data-testid="authorized-account-sign-out-message">
              <p>{formatMessage({ id: "settings.mcpApp.connections.signOutKeeps" })}</p>
              {signOutTarget.allAgents ? <p>{formatMessage({ id: "settings.mcpApp.connections.signOutDefault" })}</p> : null}
            </div>
          )}
          confirmLabel={formatMessage({ id: "settings.mcpApp.connections.signOut" })}
          confirmTestId="authorized-account-sign-out-confirm"
          onConfirm={handleConfirmSignOut}
          onClose={handleCloseSignOut}
          maxWidthClass="max-w-md"
        />
      ) : null}
    </div>
  );
}
