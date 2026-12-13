import { Plus } from "lucide-react";
import { Button, ListRowGroup } from "@botiverse/raft-ui";
import { useCallback, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { Ref } from "react";
import { useIntl } from "react-intl";
import api from "../../../api/client";
import type { McpAppReasonStep } from "../../../features/apps/mcpAppStatusReason";
import { useAuthStore } from "../../../store/authStore";
import ConfirmDialog from "../../ConfirmDialog";
import Banner from "../../ui/Banner";
import { showToast } from "../../toastBridge";
import { McpConnectionForm } from "./McpConnectionForm";
import type { McpConnectionFormValues } from "./McpConnectionForm";
import { connectionDisplayName, McpConnectionRow } from "./McpConnectionRow";
import { McpAccountColumnHeads, McpAccountRow } from "./McpAccountRow";
import { MCP_ACCOUNTS_CONTAINER_CLASS, MCP_ACCOUNT_ROWS_CLASS, mcpAccountKind, mcpAccountLabel, mcpAccountOwnerName, mcpConnectAccountApp } from "./mcpAccountView";
import { McpAccountEditAgentsDialog } from "./McpAccountEditAgentsDialog";
import type { McpAccountSteps } from "./mcpAccountSteps";
import { McpConnectAccountDialog } from "./McpConnectAccountDialog";
import { McpDefaultChangeDialog } from "./McpDefaultChangeDialog";
import { mcpDefaultFollowers } from "./mcpAccountAgentRows";
import { mcpAppOAuthClientSettings } from "./managedMcpOAuthClient";
import type { McpConnectAccountRequest } from "./McpConnectAccountDialog";
import { McpMembersCanConnectRow } from "./McpMembersCanConnectRow";
import { McpOAuthWaitingBanner } from "./McpOAuthWaitingBanner";
import { mcpOAuthBlockedMessages, mcpOAuthWaitingMessage } from "./mcpOAuthBlocked";
import { deleteMcpConnection, ensureMcpAppEnabled, fetchMcpAccountAgents } from "./mcpAccountsApi";
import { mcpAppErrorMessage, mcpOAuthRegistrationRefused } from "./mcpAppApi";
import type { McpAccountKind, McpAppAccountAgent, McpAppView, McpConnectionView, McpDefaultImpact } from "./mcpAppApi";
import { reauthStartBody, useMcpOAuthDesktopHandoff, useMcpOAuthSignIn } from "./useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "./useMcpOAuthSignIn";

/** Rethrows a failed request as its explained message, for ConfirmDialog to show. */
function explained(error: unknown, formatMessage: Parameters<typeof mcpAppErrorMessage>[1]): Error {
  return new Error(mcpAppErrorMessage(error, formatMessage));
}

/**
 * An MCP App's Connections: the accounts (OAuth) or keys (API-key headers) Agents call it with.
 * Unpinned Agents follow the server default; an admin may pin an Agent to any shared Connection
 * (RFC 087). An auth-less App has no Connections.
 *
 * While the Server flag `mcp_personal_accounts` is on (`view.personalAccounts`) the section is
 * Accounts (RFC 087 §7.3, design `notion-accounts`): one row per account, the team's and members' own
 * (McpAccountRow), "Connect account" (McpConnectAccountDialog: whose account, mine or the team's, its
 * OAuth client, and which Agents; an API-key App goes to the add form), which Agents use an account
 * (McpAccountEditAgentsDialog), a team account's Make default / Remove default in its menu
 * (McpDefaultChangeDialog, naming the Agents that follow the default from
 * `GET /mcp/apps/:id/account-agents`, then `PUT /mcp/apps/:id/default`; #proj-apps:#121), Revoke for
 * a member's own account, and "Members can connect their own account". With the flag off it is
 * today's Connections list, unchanged.
 *
 * The details' top notice starts its step here (`stepsRef`, McpAccountSteps): Sign in opens Connect account with the
 * team's account chosen (an API-key App's Add key, and the list without the flag, the add form), Sign in again signs
 * the default team account in again, or the only account that ran out.
 */
export function McpAppConnectionsSection({
  view,
  canManage,
  onReload,
  stepsRef,
}: {
  view: McpAppView;
  canManage: boolean;
  /** Re-read the App (connections, default, catalogue) after a change. */
  onReload: () => Promise<void>;
  /** The details' top notice's step, started from here (McpAccountSteps). */
  stepsRef?: Ref<McpAccountSteps>;
}) {
  const { formatMessage } = useIntl();
  const [adding, setAdding] = useState(false);
  const [renewing, setRenewing] = useState<McpConnectionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [defaultTarget, setDefaultTarget] = useState<{ connection: McpConnectionView; impact: McpDefaultImpact } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpConnectionView | null>(null);
  const [signOutTarget, setSignOutTarget] = useState<McpConnectionView | null>(null);
  const [editTarget, setEditTarget] = useState<McpConnectionView | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<McpConnectionView | null>(null);
  const [connecting, setConnecting] = useState(false);
  /** Whose account Connect account starts on: the admin's own, or the team's from the details' notice. */
  const [connectKind, setConnectKind] = useState<McpAccountKind>("personal");
  /** Make default / Remove default, asked with the Agents that follow the default now. */
  const [defaultChange, setDefaultChange] = useState<{ mode: "make" | "remove"; connection: McpConnectionView; followers: McpAppAccountAgent[] } | null>(null);
  /** A new shared account's Agents without the App: turned on once its sign-in connects. */
  const pendingEnableRef = useRef<string[]>([]);
  const viewerUserId = useAuthStore((state) => state.user?.id ?? null);
  const accountsUi = view.personalAccounts === true;
  const authKind = view.server.authKind;
  const clientSettings = useMemo(() => mcpAppOAuthClientSettings(view.server), [view.server]);
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  // The header names every Connection must supply: the App's, or for an App older than recorded
  // names, its default Connection's (the server holds new Connections to the same set).
  const headerNames = useMemo(() => {
    if (view.server.requiredHeaderNames.length > 0) return view.server.requiredHeaderNames;
    return view.connections.find((connection) => connection.isServerDefault)?.headerNames ?? [];
  }, [view.connections, view.server.requiredHeaderNames]);

  const handleOAuthOutcome = useCallback((outcome: McpOAuthOutcome) => {
    const enable = pendingEnableRef.current;
    pendingEnableRef.current = [];
    if (outcome.kind === "connected") {
      setAdding(false);
      setRenewing(null);
      setConnecting(false);
      setError("");
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedIn" }) });
      if (enable.length > 0) {
        // Pinning to a shared account never turns the App on: the Agents named without it get it now.
        void ensureMcpAppEnabled(view.id, enable)
          .catch((enableError: unknown) => setError(mcpAppErrorMessage(enableError, formatMessage)))
          .finally(() => { void onReload(); });
        return;
      }
    } else {
      setError(formatMessage({
        id: outcome.kind === "expired"
          ? "settings.mcpApp.connections.signInExpired"
          : outcome.kind === "closed"
            ? "settings.mcpApp.connections.signInWindowClosed"
            : "settings.mcpApp.connections.signInFailed",
      }));
    }
    void onReload();
  }, [formatMessage, onReload, view.id]);
  const [refusedMessage, setRefusedMessage] = useState<string | null>(null);
  const handleOAuthStartError = useCallback((startError: unknown) => {
    pendingEnableRef.current = [];
    const message = mcpAppErrorMessage(startError, formatMessage);
    setError(message);
    // Which message is the provider refusing automatic registration: the Connect dialog offers a registered client on it.
    setRefusedMessage(mcpOAuthRegistrationRefused(startError) ? message : null);
    void onReload();
  }, [formatMessage, onReload]);
  const handleOAuthLateResult = useCallback(() => {
    void onReload();
  }, [onReload]);
  const {
    start: startOAuth,
    cancel: cancelOAuth,
    openSignInPage,
    blocked: oauthBlocked,
    waiting: oauthWaiting,
    inBrowser: oauthInBrowser,
    starting: oauthStarting,
  } = useMcpOAuthSignIn({ appId: view.id, onOutcome: handleOAuthOutcome, onStartError: handleOAuthStartError, onLateResult: handleOAuthLateResult });
  // Raft Desktop: an OAuth form (a name, a client) would be thrown away, so its place says to go on in the web app.
  const handoff = useMcpOAuthDesktopHandoff(view.id);
  const desktopHandoff = (testId: string) => handoff ? (
    <McpOAuthWaitingBanner blocked={handoff.blocked} inBrowser={false} onOpenSignInPage={handoff.open} onCancel={handleCancelForm} data-testid={testId} />
  ) : null;

  const handleStartAdd = useCallback(() => {
    setAdding(true);
    setRenewing(null);
    setError("");
  }, []);
  const handleCancelForm = useCallback(() => {
    setAdding(false);
    setRenewing(null);
    cancelOAuth();
  }, [cancelOAuth]);

  const handleOpenConnect = useCallback(() => {
    setError("");
    setRenewing(null);
    setConnectKind("personal");
    // An API-key App has only shared accounts: straight to the add form.
    if (authKind === "oauth") setConnecting(true);
    else setAdding(true);
  }, [authKind]);
  const handleCloseConnect = useCallback(() => {
    pendingEnableRef.current = [];
    cancelOAuth();
    setConnecting(false);
    setError("");
  }, [cancelOAuth]);
  const handleCancelSignIn = useCallback(() => {
    pendingEnableRef.current = [];
    cancelOAuth();
  }, [cancelOAuth]);
  // Synchronous to the click: the sign-in popup opens in it.
  const handleConnect = useCallback((request: McpConnectAccountRequest) => {
    setError("");
    pendingEnableRef.current = request.enableAgentIds;
    void startOAuth(request.body);
  }, [startOAuth]);

  const handleEdit = useCallback((connection: McpConnectionView) => {
    setError("");
    setEditTarget(connection);
  }, []);
  const handleCloseEdit = useCallback(() => setEditTarget(null), []);

  const handleRequestRevoke = useCallback((connection: McpConnectionView) => {
    setError("");
    setRevokeTarget(connection);
  }, []);
  const handleConfirmRevoke = useCallback(async () => {
    if (!revokeTarget) return;
    try {
      await deleteMcpConnection(revokeTarget.id);
    } catch (revokeError) {
      throw explained(revokeError, formatMessage);
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.accounts.revoked" }, { owner: mcpAccountOwnerName(revokeTarget, formatMessage) }) });
    await onReload();
  }, [formatMessage, onReload, revokeTarget]);
  const handleCloseRevoke = useCallback(() => setRevokeTarget(null), []);

  const handleAdd = useCallback(async (values: McpConnectionFormValues) => {
    setError("");
    if (authKind === "oauth") {
      await startOAuth({ name: values.name, makeDefault: values.makeDefault, oauthClient: values.oauthClient });
      return;
    }
    setBusy(true);
    try {
      await api.post(`/mcp/apps/${view.id}/connections`, { name: values.name, headers: values.headers, makeDefault: values.makeDefault });
      setAdding(false);
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.added" }) });
      await onReload();
    } catch (addError) {
      setError(mcpAppErrorMessage(addError, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [authKind, formatMessage, onReload, startOAuth, view.id]);

  const handleRenew = useCallback((connection: McpConnectionView) => {
    setError("");
    setAdding(false);
    if (connection.authKind === "oauth") {
      void startOAuth(reauthStartBody(connection));
      return;
    }
    setRenewing(connection);
  }, [startOAuth]);

  const handleConfigureClient = useCallback((connection: McpConnectionView) => {
    setAdding(false);
    setRenewing(connection);
    setError("");
  }, []);

  // The top notice's step, through the same flows as the rows and Connect account (#proj-workspace:#507).
  const startStep = useCallback((step: McpAppReasonStep): boolean => {
    if (busy || oauthStarting || oauthWaiting || adding || renewing !== null || connecting) return false;
    if (step === "signInAgain") {
      // As a row's Sign in again: a team account that ran out (the default first, else the only one), else the
      // admin's own; never another member's.
      const expired = view.connections.filter((connection) => connection.authKind === "oauth" && connection.status === "expired");
      const team = expired.filter((connection) => mcpAccountKind(connection) === "shared");
      const own = expired.filter((connection) => mcpAccountKind(connection) === "personal" && viewerUserId !== null && connection.owner?.userId === viewerUserId);
      const target = team.find((connection) => connection.id === view.defaultConnectionId)
        ?? (team.length === 1 ? team[0] : team.length === 0 && own.length === 1 ? own[0] : undefined);
      if (!target) return false;
      handleRenew(target);
      return true;
    }
    if (accountsUi && authKind === "oauth") {
      // Connect account, the team's account chosen: what the notice says is missing.
      setError("");
      setConnectKind("shared");
      setConnecting(true);
      return true;
    }
    // The add form opens under the rows, with no dialog to take focus: the caller brings Accounts into view.
    handleStartAdd();
    return false;
  }, [accountsUi, adding, authKind, busy, connecting, handleRenew, handleStartAdd, oauthStarting, oauthWaiting, renewing, view.connections, view.defaultConnectionId, viewerUserId]);
  useImperativeHandle(stepsRef, () => ({ start: startStep }), [startStep]);

  const handleReplaceKey = useCallback(async (values: McpConnectionFormValues) => {
    if (!renewing) return;
    if (renewing.authKind === "oauth") {
      await startOAuth(reauthStartBody(renewing, values.oauthClient));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.patch(`/mcp/apps/${view.id}/connections/${renewing.id}`, { headers: values.headers });
      setRenewing(null);
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.keyReplaced" }) });
      await onReload();
    } catch (replaceError) {
      setError(mcpAppErrorMessage(replaceError, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [formatMessage, onReload, renewing, startOAuth, view.id]);

  const handleRename = useCallback(async (connection: McpConnectionView, name: string) => {
    setBusy(true);
    setError("");
    try {
      await api.patch(`/mcp/apps/${view.id}/connections/${connection.id}`, { name });
      await onReload();
      return true;
    } catch (renameError) {
      setError(mcpAppErrorMessage(renameError, formatMessage));
      return false;
    } finally {
      setBusy(false);
    }
  }, [formatMessage, onReload, view.id]);

  const handleMakeDefault = useCallback(async (connection: McpConnectionView) => {
    setBusy(true);
    setError("");
    try {
      const { data } = await api.get<McpDefaultImpact>(`/mcp/apps/${view.id}/default/impact`, { params: { connectionId: connection.id } });
      setDefaultTarget({ connection, impact: data });
    } catch (impactError) {
      setError(mcpAppErrorMessage(impactError, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [formatMessage, view.id]);
  const handleConfirmDefault = useCallback(async () => {
    if (!defaultTarget) return;
    try {
      await api.put(`/mcp/apps/${view.id}/default`, { connectionId: defaultTarget.connection.id });
    } catch (defaultError) {
      throw explained(defaultError, formatMessage);
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.defaultChanged" }, { name: connectionDisplayName(defaultTarget.connection, unnamed) }) });
    await onReload();
  }, [defaultTarget, formatMessage, onReload, unnamed, view.id]);
  const handleCloseDefault = useCallback(() => setDefaultTarget(null), []);

  const requestDefaultChange = useCallback(async (mode: "make" | "remove", connection: McpConnectionView) => {
    setBusy(true);
    setError("");
    try {
      const { agents } = await fetchMcpAccountAgents(view.id);
      setDefaultChange({ mode, connection, followers: mcpDefaultFollowers(agents) });
    } catch (loadError) {
      setError(mcpAppErrorMessage(loadError, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [formatMessage, view.id]);
  const handleRequestMakeDefault = useCallback((connection: McpConnectionView) => { void requestDefaultChange("make", connection); }, [requestDefaultChange]);
  const handleRequestRemoveDefault = useCallback((connection: McpConnectionView) => { void requestDefaultChange("remove", connection); }, [requestDefaultChange]);
  const handleConfirmDefaultChange = useCallback(async () => {
    if (!defaultChange) return;
    const make = defaultChange.mode === "make";
    try {
      await api.put(`/mcp/apps/${view.id}/default`, { connectionId: make ? defaultChange.connection.id : null });
    } catch (defaultError) {
      throw explained(defaultError, formatMessage);
    }
    showToast({
      type: "success",
      data: { hasIcon: false },
      title: make
        ? formatMessage({ id: "settings.mcpApp.accounts.defaultMade" }, { account: mcpAccountLabel(defaultChange.connection, unnamed) })
        : formatMessage({ id: "settings.mcpApp.accounts.defaultRemoved" }, { app: view.profile.name }),
    });
    await onReload();
  }, [defaultChange, formatMessage, onReload, unnamed, view.id, view.profile.name]);
  const handleCloseDefaultChange = useCallback(() => setDefaultChange(null), []);

  const handleRequestDelete = useCallback((connection: McpConnectionView) => {
    setError("");
    setDeleteTarget(connection);
  }, []);
  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    try {
      // The viewer's own account (Disconnect) is the owner's delete; a shared one the App's.
      if (mcpAccountKind(deleteTarget) === "personal") await deleteMcpConnection(deleteTarget.id);
      else await api.delete(`/mcp/apps/${view.id}/connections/${deleteTarget.id}`);
    } catch (deleteError) {
      throw explained(deleteError, formatMessage);
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.deleted" }, { name: connectionDisplayName(deleteTarget, unnamed) }) });
    await onReload();
  }, [deleteTarget, formatMessage, onReload, unnamed, view.id]);
  const handleCloseDelete = useCallback(() => setDeleteTarget(null), []);

  const handleRequestSignOut = useCallback((connection: McpConnectionView) => {
    setError("");
    setSignOutTarget(connection);
  }, []);
  const handleConfirmSignOut = useCallback(async () => {
    if (!signOutTarget) return;
    try {
      await api.delete(`/mcp/apps/${view.id}/connections/${signOutTarget.id}/oauth`);
    } catch (signOutError) {
      throw explained(signOutError, formatMessage);
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedOut" }, { name: connectionDisplayName(signOutTarget, unnamed) }) });
    await onReload();
  }, [formatMessage, onReload, signOutTarget, unnamed, view.id]);
  const handleCloseSignOut = useCallback(() => setSignOutTarget(null), []);

  if (authKind === "none") {
    return <div className="text-caption text-foreground-muted" data-testid="mcp-connections-not-needed">{formatMessage({ id: "settings.mcpApp.connections.notNeeded" })}</div>;
  }
  if (!canManage) {
    return <div className="text-caption text-foreground-muted">{formatMessage({ id: "settings.mcpApp.connections.managersOnly" })}</div>;
  }

  const defaultConnection = view.connections.find((connection) => connection.isServerDefault);
  const hasDefault = defaultConnection !== undefined;
  // Replace key / OAuth client under a row, and the add form: the same in both layouts.
  const replaceForm = (connection: McpConnectionView) => (connection.authKind === "oauth" ? desktopHandoff("mcp-connection-form-replace-desktop") : null) ?? (
    <McpConnectionForm
      mode="replace"
      title={formatMessage({ id: connection.authKind === "oauth" ? "settings.mcpApp.oauthClient.label" : "settings.mcpApp.connections.replaceKey" })}
      authKind={connection.authKind}
      hasConfiguredOAuthClient={connection.hasConfiguredOAuthClient}
      oauthClientPolicy={clientSettings.policy}
      raftOAuthClient={clientSettings.raftClient}
      oauthClientMode={clientSettings.mode}
      oauthClientSetup={clientSettings.setup}
      headerNames={connection.headerNames.length > 0 ? connection.headerNames : headerNames}
      defaultMakeDefault={false}
      busy={busy}
      waiting={oauthStarting || oauthWaiting}
      submitLabel={formatMessage({ id: connection.authKind === "oauth" ? "settings.mcpApp.connections.signIn" : "settings.mcpApp.connections.replaceKey" })}
      onSubmit={handleReplaceKey}
      onCancel={handleCancelForm}
    />
  );
  const addForm = (authKind === "oauth" ? desktopHandoff("mcp-connection-form-add-desktop") : null) ?? (
    <McpConnectionForm
      mode="add"
      authKind={authKind}
      oauthClientPolicy={clientSettings.policy}
      raftOAuthClient={clientSettings.raftClient}
      oauthClientMode={clientSettings.mode}
      oauthClientSetup={clientSettings.setup}
      headerNames={headerNames}
      defaultMakeDefault={!hasDefault}
      busy={busy}
      waiting={oauthStarting || oauthWaiting}
      submitLabel={formatMessage({ id: authKind === "oauth" ? "settings.mcpApp.connections.signIn" : "settings.mcpApp.connections.add" })}
      onSubmit={handleAdd}
      onCancel={handleCancelForm}
    />
  );
  if (accountsUi) {
    const appName = view.profile.name;
    const rowBusy = busy || oauthStarting || oauthWaiting;
    // "All agents" isn't everyone when some Agent is given a working personal account.
    const someUseOwnAccount = view.connections.some((connection) => mcpAccountKind(connection) === "personal" && connection.status === "ready" && (connection.agents?.length ?? 0) > 0);
    return (
      <div className={`${MCP_ACCOUNTS_CONTAINER_CLASS} stack-y-3`} data-testid="mcp-accounts">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <p className="min-w-0 flex-1 basis-60 text-caption text-foreground-muted" data-testid="mcp-accounts-intro">{formatMessage({ id: "settings.mcpApp.accounts.intro" })}</p>
          <Button type="button" size="md" variant="outline" onClick={handleOpenConnect} disabled={oauthWaiting || adding} data-testid="mcp-account-connect">
            {formatMessage({ id: "settings.mcpApp.accounts.connect" })}
          </Button>
        </div>
        {error && !connecting ? <Banner intent="warning" density="sm" data-testid="mcp-connections-error">{error}</Banner> : null}
        {view.connections.length === 0 && !adding ? (
          <div className="text-caption text-foreground-muted" data-testid="mcp-accounts-empty">{formatMessage({ id: "settings.mcpApp.accounts.empty" })}</div>
        ) : null}
        {view.connections.length > 0 ? (
          <ListRowGroup className={MCP_ACCOUNT_ROWS_CLASS} data-testid="mcp-account-rows">
            <McpAccountColumnHeads />
            {view.connections.map((connection) => (
              <McpAccountRow
                key={connection.id}
                connection={connection}
                viewerUserId={viewerUserId}
                someUseOwnAccount={someUseOwnAccount}
                busy={rowBusy}
                onEdit={handleEdit}
                onRenew={handleRenew}
                onConfigureClient={handleConfigureClient}
                onRename={handleRename}
                onSignOut={handleRequestSignOut}
                onDelete={handleRequestDelete}
                onRevoke={handleRequestRevoke}
                onMakeDefault={handleRequestMakeDefault}
                onRemoveDefault={handleRequestRemoveDefault}
              >
                {renewing?.id === connection.id ? replaceForm(connection) : null}
              </McpAccountRow>
            ))}
          </ListRowGroup>
        ) : null}
        {oauthWaiting && !connecting ? (
          <McpOAuthWaitingBanner blocked={oauthBlocked} inBrowser={oauthInBrowser} onOpenSignInPage={openSignInPage} onCancel={cancelOAuth} data-testid="mcp-connections-oauth-waiting" />
        ) : null}
        {adding ? addForm : null}
        {/* Personal accounts are OAuth only (G10): an API-key App has no members' accounts to allow. */}
        {authKind === "oauth" ? <McpMembersCanConnectRow appId={view.id} enabled={view.membersCanConnect === true} onReload={onReload} /> : null}

        {connecting ? (
          <McpConnectAccountDialog
            appId={view.id}
            appName={appName}
            app={mcpConnectAccountApp(view)}
            canConnectShared={canManage}
            initialKind={connectKind}
            currentDefault={defaultConnection ? mcpAccountLabel(defaultConnection, unnamed) : null}
            clientSettings={clientSettings}
            error={error}
            registrationRefused={refusedMessage !== null && refusedMessage === error}
            starting={oauthStarting}
            waiting={oauthWaiting}
            blocked={oauthBlocked}
            inBrowser={oauthInBrowser}
            onOpenSignInPage={openSignInPage}
            onCancelSignIn={handleCancelSignIn}
            onConnect={handleConnect}
            onClose={handleCloseConnect}
          />
        ) : null}
        {defaultChange ? (
          <McpDefaultChangeDialog
            mode={defaultChange.mode}
            appName={appName}
            account={mcpAccountLabel(defaultChange.connection, unnamed)}
            currentDefault={defaultConnection && defaultConnection.id !== defaultChange.connection.id ? mcpAccountLabel(defaultConnection, unnamed) : null}
            followers={defaultChange.followers}
            onConfirm={handleConfirmDefaultChange}
            onClose={handleCloseDefaultChange}
          />
        ) : null}
        {editTarget ? (
          <McpAccountEditAgentsDialog appId={view.id} appName={appName} connection={editTarget} onClose={handleCloseEdit} onSaved={onReload} />
        ) : null}
        {revokeTarget ? (
          <ConfirmDialog
            title={formatMessage({ id: "settings.mcpApp.accounts.revokeTitle" }, { owner: mcpAccountOwnerName(revokeTarget, formatMessage), app: appName })}
            message={formatMessage({ id: "settings.mcpApp.accounts.revokeMessage" })}
            confirmLabel={formatMessage({ id: "settings.mcpApp.accounts.revoke" })}
            confirmTestId="mcp-account-revoke-confirm"
            onConfirm={handleConfirmRevoke}
            onClose={handleCloseRevoke}
            maxWidthClass="max-w-md"
            layer={1}
          />
        ) : null}
        {signOutTarget ? (
          <ConfirmDialog
            title={formatMessage({ id: "settings.mcpApp.connections.signOutConfirmTitle" }, { name: mcpAccountLabel(signOutTarget, unnamed) })}
            message={(
              <div className="stack-y-2" data-testid="mcp-sign-out-connection-message">
                {mcpAccountKind(signOutTarget) === "personal" ? (
                  // Someone else's: an admin's sign-out takes it back from its agents (RFC 087 §7.3).
                  <p>{formatMessage({ id: viewerUserId !== null && signOutTarget.owner?.userId === viewerUserId
                    ? "settings.mcpApp.accounts.signOutPersonal"
                    : "settings.mcpApp.accounts.signOutMemberPersonal" })}</p>
                ) : (
                  <>
                    <p>{formatMessage({ id: "settings.mcpApp.connections.signOutKeeps" })}</p>
                    {signOutTarget.isServerDefault ? <p>{formatMessage({ id: "settings.mcpApp.connections.signOutDefault" })}</p> : null}
                  </>
                )}
              </div>
            )}
            confirmLabel={formatMessage({ id: "settings.mcpApp.connections.signOut" })}
            confirmTestId="mcp-sign-out-connection-confirm"
            onConfirm={handleConfirmSignOut}
            onClose={handleCloseSignOut}
            maxWidthClass="max-w-md"
            layer={1}
          />
        ) : null}
        {deleteTarget ? (
          mcpAccountKind(deleteTarget) === "personal" ? (
            <ConfirmDialog
              title={formatMessage({ id: "settings.mcpApp.accounts.disconnectTitle" }, { app: appName })}
              message={formatMessage({ id: "settings.mcpApp.accounts.disconnectMessage" })}
              confirmLabel={formatMessage({ id: "settings.mcpApp.accounts.disconnect" })}
              confirmTestId="mcp-delete-connection-confirm"
              onConfirm={handleConfirmDelete}
              onClose={handleCloseDelete}
              maxWidthClass="max-w-md"
              layer={1}
            />
          ) : (
            <ConfirmDialog
              title={formatMessage({ id: "settings.mcpApp.connections.deleteConfirmTitle" }, { name: mcpAccountLabel(deleteTarget, unnamed) })}
              message={(
                <div className="stack-y-2" data-testid="mcp-delete-connection-message">
                  <p>{formatMessage({ id: "settings.mcpApp.connections.deletePinned" })}</p>
                  {deleteTarget.isServerDefault ? <p>{formatMessage({ id: "settings.mcpApp.connections.deleteDefault" })}</p> : null}
                </div>
              )}
              confirmLabel={formatMessage({ id: "settings.mcpApp.connections.deleteConfirm" })}
              confirmTestId="mcp-delete-connection-confirm"
              onConfirm={handleConfirmDelete}
              onClose={handleCloseDelete}
              maxWidthClass="max-w-md"
              layer={1}
            />
          )
        ) : null}
      </div>
    );
  }

  return (
    <div className="stack-y-3" data-testid="mcp-connections">
      {error ? <Banner intent="warning" density="sm" data-testid="mcp-connections-error">{error}</Banner> : null}
      {defaultConnection ? (
        <div className="stack-y-1" data-testid="mcp-default-explanation">
          <p className="text-footnote font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.connections.currentDefault" }, { name: connectionDisplayName(defaultConnection, unnamed) })}</p>
          <p className="text-caption text-foreground-muted">{formatMessage({ id: "settings.mcpApp.connections.defaultUsage" })}</p>
        </div>
      ) : null}
      {view.connections.length > 0 && !hasDefault ? (
        <Banner intent="warning" density="sm">{formatMessage({ id: "settings.mcpApp.connections.noDefault" })}</Banner>
      ) : null}
      {view.connections.length === 0 && !adding ? (
        <div className="text-caption text-foreground-muted">{formatMessage({ id: "settings.mcpApp.connections.empty" })}</div>
      ) : null}
      {view.connections.map((connection) => (
          <McpConnectionRow
            key={connection.id}
            connection={connection}
            canManage={canManage}
            busy={busy || oauthStarting || oauthWaiting}
            onMakeDefault={handleMakeDefault}
            onRename={handleRename}
            onRenew={handleRenew}
            onSignOut={handleRequestSignOut}
            onDelete={handleRequestDelete}
            onConfigureClient={handleConfigureClient}
          >
          {renewing?.id === connection.id ? replaceForm(connection) : null}
          </McpConnectionRow>
      ))}
      {oauthWaiting ? (
        <Banner
          intent="info"
          density="sm"
          data-testid="mcp-connections-oauth-waiting"
          actions={(
            <>
              {oauthBlocked ? (
                <Button type="button" size="md" variant="primary" onClick={openSignInPage} data-testid="mcp-connections-open-sign-in">
                  {formatMessage({ id: mcpOAuthBlockedMessages(oauthBlocked).action })}
                </Button>
              ) : null}
              <Button type="button" size="md" variant="outline" onClick={cancelOAuth} data-testid="mcp-connections-cancel-sign-in">
                {formatMessage({ id: oauthBlocked ? mcpOAuthBlockedMessages(oauthBlocked).dismiss : "settings.mcpApp.connections.cancelSignIn" })}
              </Button>
            </>
          )}
        >
          {formatMessage({ id: mcpOAuthWaitingMessage(oauthBlocked, oauthInBrowser, "settings.mcpApp.connections.waitingForSignIn") })}
        </Banner>
      ) : null}
      {adding ? (
        addForm
      ) : (
        <Button type="button" size="md" variant="outline" onClick={handleStartAdd} disabled={oauthWaiting} data-testid="mcp-connection-add">
          <Plus size={13} />
          {formatMessage({ id: "settings.mcpApp.connections.addConnection" })}
        </Button>
      )}

      {defaultTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.connections.defaultConfirmTitle" }, { name: connectionDisplayName(defaultTarget.connection, unnamed) })}
          message={(
            <div className="stack-y-2" data-testid="mcp-default-impact">
              <p>{formatMessage({ id: "settings.mcpApp.connections.defaultImpactFollowing" }, { count: defaultTarget.impact.agentsChangingNow, name: connectionDisplayName(defaultTarget.connection, unnamed) })}</p>
              <p>{formatMessage({ id: "settings.mcpApp.connections.defaultImpactUnchanged" }, { pinned: defaultTarget.impact.pinnedUnchanged, off: defaultTarget.impact.offUnchanged })}</p>
            </div>
          )}
          confirmLabel={formatMessage({ id: "settings.mcpApp.connections.makeDefault" })}
          confirmVariant="primary"
          confirmTestId="mcp-default-confirm"
          onConfirm={handleConfirmDefault}
          onClose={handleCloseDefault}
          maxWidthClass="max-w-md"
          layer={1}
        />
      ) : null}
      {signOutTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.connections.signOutConfirmTitle" }, { name: connectionDisplayName(signOutTarget, unnamed) })}
          message={(
            <div className="stack-y-2" data-testid="mcp-sign-out-connection-message">
              <p>{formatMessage({ id: "settings.mcpApp.connections.signOutKeeps" })}</p>
              {signOutTarget.isServerDefault ? <p>{formatMessage({ id: "settings.mcpApp.connections.signOutDefault" })}</p> : null}
            </div>
          )}
          confirmLabel={formatMessage({ id: "settings.mcpApp.connections.signOut" })}
          confirmTestId="mcp-sign-out-connection-confirm"
          onConfirm={handleConfirmSignOut}
          onClose={handleCloseSignOut}
          maxWidthClass="max-w-md"
          layer={1}
        />
      ) : null}
      {deleteTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.connections.deleteConfirmTitle" }, { name: connectionDisplayName(deleteTarget, unnamed) })}
          message={(
            <div className="stack-y-2" data-testid="mcp-delete-connection-message">
              <p>{formatMessage({ id: "settings.mcpApp.connections.deletePinned" })}</p>
              {deleteTarget.isServerDefault ? <p>{formatMessage({ id: "settings.mcpApp.connections.deleteDefault" })}</p> : null}
            </div>
          )}
          confirmLabel={formatMessage({ id: "settings.mcpApp.connections.deleteConfirm" })}
          confirmTestId="mcp-delete-connection-confirm"
          onConfirm={handleConfirmDelete}
          onClose={handleCloseDelete}
          maxWidthClass="max-w-md"
          layer={1}
        />
      ) : null}
    </div>
  );
}
