import { Button, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle } from "@botiverse/raft-ui";
import { useCallback, useImperativeHandle, useMemo, useState } from "react";
import type { Ref } from "react";
import { useIntl } from "react-intl";
import type { McpAppReasonStep } from "../../../features/apps/mcpAppStatusReason";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import ConfirmDialog from "../../ConfirmDialog";
import Banner from "../../ui/Banner";
import AvatarSlot from "../../ui/AvatarSlot";
import { showToast } from "../../toastBridge";
import { McpAccountColumnHeads, McpAccountRow } from "./McpAccountRow";
import { McpAccountEditAgentsDialog } from "./McpAccountEditAgentsDialog";
import type { McpAccountSteps } from "./mcpAccountSteps";
import { McpConnectAccountDialog } from "./McpConnectAccountDialog";
import { McpConnectionForm } from "./McpConnectionForm";
import type { McpConnectionFormValues } from "./McpConnectionForm";
import { mcpAppOAuthClientSettings } from "./managedMcpOAuthClient";
import type { McpConnectAccountRequest } from "./McpConnectAccountDialog";
import { McpOAuthWaitingBanner } from "./McpOAuthWaitingBanner";
import { MCP_ACCOUNTS_CONTAINER_CLASS, MCP_ACCOUNT_ROWS_CLASS, mcpAccountLabel, mcpAgentAccountLine, mcpConnectAccountApp } from "./mcpAccountView";
import { deleteMcpConnection, renameMcpConnection, signOutMcpConnection } from "./mcpAccountsApi";
import { mcpAppErrorMessage, mcpOAuthRegistrationRefused } from "./mcpAppApi";
import type { McpAppView, McpConnectionView } from "./mcpAppApi";
import { reauthStartBody, useMcpOAuthDesktopHandoff, useMcpOAuthSignIn } from "./useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "./useMcpOAuthSignIn";

/** A member's rows never call this: Revoke is for others' accounts. */
const noop = () => {};
/** Personal accounts are OAuth only (G10): no API-key headers. */
const NO_HEADERS: string[] = [];

/**
 * An MCP App's Accounts for a member (R15; design `m-app-notion`, `m-app-linear`, `m-app-gmail`),
 * while the Server flag `mcp_personal_accounts` is on. Read-only except the member's own accounts:
 *
 * - Your agents (`view.myAgents`): each of the member's own Agents and the account it actually uses
 *   for the App now: the shared one, theirs, or someone's whose personal account it was given. None
 *   at all: no section.
 * - Your accounts (`view.connections`, which for a member holds only their own): the admins' rows
 *   (McpAccountRow) with Edit (who uses it), Sign in again (`kind: "personal"`), OAuth client (the
 *   replace form under the row: a sign-in that replaces or clears the account's own client), Rename,
 *   Sign out and Disconnect (`DELETE /mcp/connections/:id`).
 * - Use my account: a personal sign-in for the Agents they choose, with the App's OAuth client
 *   choice (McpConnectAccountDialog, personal only), while the App lets members connect their own (`membersCanConnect`) and it is an OAuth App
 *   (personal accounts are OAuth only, G10).
 *
 * No shared accounts, no default, no Members can connect switch (admins only). The details' top notice's Sign in again
 * (`stepsRef`, McpAccountSteps) signs the member's own account that ran out in again, when there is one.
 */
export function McpAppMemberAccounts({
  view,
  onReload,
  stepsRef,
}: {
  view: McpAppView;
  /** Re-read the App after a change. */
  onReload: () => Promise<void>;
  /** The details' top notice's step, started from here (McpAccountSteps). */
  stepsRef?: Ref<McpAccountSteps>;
}) {
  const { formatMessage } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const viewerUserId = useAuthStore((state) => state.user?.id ?? null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [editTarget, setEditTarget] = useState<McpConnectionView | null>(null);
  /** The account whose OAuth client form is open under its row. */
  const [clientTarget, setClientTarget] = useState<McpConnectionView | null>(null);
  const [signOutTarget, setSignOutTarget] = useState<McpConnectionView | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<McpConnectionView | null>(null);
  const appName = view.profile.name;
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const canConnect = view.server.authKind === "oauth" && view.membersCanConnect === true;
  const clientSettings = useMemo(() => mcpAppOAuthClientSettings(view.server), [view.server]);

  const handleOAuthOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind === "connected") {
      setConnecting(false);
      setClientTarget(null);
      setError("");
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedIn" }) });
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
  }, [formatMessage, onReload]);
  const [refusedMessage, setRefusedMessage] = useState<string | null>(null);
  const handleOAuthStartError = useCallback((startError: unknown) => {
    const message = mcpAppErrorMessage(startError, formatMessage);
    setError(message);
    // Which message is the provider refusing automatic registration: the Connect dialog offers a registered client on it.
    setRefusedMessage(mcpOAuthRegistrationRefused(startError) ? message : null);
    void onReload();
  }, [formatMessage, onReload]);
  const handleOAuthLateResult = useCallback(() => { void onReload(); }, [onReload]);
  const {
    start: startOAuth,
    cancel: cancelOAuth,
    openSignInPage,
    blocked,
    waiting,
    inBrowser,
    starting,
  } = useMcpOAuthSignIn({ appId: view.id, onOutcome: handleOAuthOutcome, onStartError: handleOAuthStartError, onLateResult: handleOAuthLateResult });
  // Raft Desktop: the OAuth client form would be thrown away, so its place says to go on in the web app.
  const handoff = useMcpOAuthDesktopHandoff(view.id);
  const rowBusy = busy || starting || waiting;

  const myAgents = useMemo(() => {
    const byId = new Map(storeAgents.map((agent) => [agent.id, agent]));
    return (view.myAgents ?? []).map(({ agentId, account }) => {
      const agent = byId.get(agentId);
      return {
        agentId,
        name: agent?.displayName || agent?.name || agentId.slice(0, 8),
        avatarUrl: agent?.avatarUrl ?? null,
        line: mcpAgentAccountLine(account, viewerUserId, formatMessage),
      };
    });
  }, [formatMessage, storeAgents, view.myAgents, viewerUserId]);

  const handleOpenConnect = useCallback(() => {
    setError("");
    setConnecting(true);
  }, []);
  const handleCloseConnect = useCallback(() => {
    cancelOAuth();
    setConnecting(false);
    setError("");
  }, [cancelOAuth]);
  // Synchronous to the click: the sign-in popup opens in it. A member's dialog only signs in their own.
  const handleConnect = useCallback((request: McpConnectAccountRequest) => {
    setError("");
    void startOAuth(request.body);
  }, [startOAuth]);

  const handleEdit = useCallback((connection: McpConnectionView) => {
    setError("");
    setEditTarget(connection);
  }, []);
  const handleCloseEdit = useCallback(() => setEditTarget(null), []);
  const handleRenew = useCallback((connection: McpConnectionView) => {
    setError("");
    setClientTarget(null);
    void startOAuth(reauthStartBody(connection));
  }, [startOAuth]);
  // The top notice's Sign in again (#proj-workspace:#507): the member's own account that ran out, as its row's.
  const startStep = useCallback((step: McpAppReasonStep): boolean => {
    if (step !== "signInAgain" || rowBusy) return false;
    // What the notice counts as theirs to sign in again: their own account whose sign-in ran out.
    const expired = view.connections.filter((connection) => connection.authKind === "oauth" && connection.ownerKind === "personal" && connection.status === "expired");
    const [only] = expired;
    if (!only || expired.length > 1) return false;
    handleRenew(only);
    return true;
  }, [handleRenew, rowBusy, view.connections]);
  useImperativeHandle(stepsRef, () => ({ start: startStep }), [startStep]);
  const handleConfigureClient = useCallback((connection: McpConnectionView) => {
    setError("");
    setClientTarget(connection);
  }, []);
  const handleCancelClient = useCallback(() => {
    cancelOAuth();
    setClientTarget(null);
  }, [cancelOAuth]);
  // Synchronous to the click: the sign-in popup opens in it. Kind personal: the server finds the member's own only so.
  const handleReplaceClient = useCallback((values: McpConnectionFormValues) => {
    if (!clientTarget) return;
    setError("");
    void startOAuth(reauthStartBody(clientTarget, values.oauthClient));
  }, [clientTarget, startOAuth]);
  const handleRename = useCallback(async (connection: McpConnectionView, name: string) => {
    setBusy(true);
    setError("");
    try {
      await renameMcpConnection(view.id, connection.id, name);
      await onReload();
      return true;
    } catch (renameError) {
      setError(mcpAppErrorMessage(renameError, formatMessage));
      return false;
    } finally {
      setBusy(false);
    }
  }, [formatMessage, onReload, view.id]);

  const handleRequestSignOut = useCallback((connection: McpConnectionView) => {
    setError("");
    setSignOutTarget(connection);
  }, []);
  const handleConfirmSignOut = useCallback(async () => {
    if (!signOutTarget) return;
    try {
      await signOutMcpConnection(view.id, signOutTarget.id);
    } catch (signOutError) {
      throw new Error(mcpAppErrorMessage(signOutError, formatMessage));
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedOut" }, { name: mcpAccountLabel(signOutTarget, unnamed) }) });
    await onReload();
  }, [formatMessage, onReload, signOutTarget, unnamed, view.id]);
  const handleCloseSignOut = useCallback(() => setSignOutTarget(null), []);

  const handleRequestDisconnect = useCallback((connection: McpConnectionView) => {
    setError("");
    setDisconnectTarget(connection);
  }, []);
  const handleConfirmDisconnect = useCallback(async () => {
    if (!disconnectTarget) return;
    try {
      await deleteMcpConnection(disconnectTarget.id);
    } catch (deleteError) {
      throw new Error(mcpAppErrorMessage(deleteError, formatMessage));
    }
    showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.deleted" }, { name: mcpAccountLabel(disconnectTarget, unnamed) }) });
    await onReload();
  }, [disconnectTarget, formatMessage, onReload, unnamed]);
  const handleCloseDisconnect = useCallback(() => setDisconnectTarget(null), []);

  if (view.server.authKind === "none") {
    return <div className="text-caption text-foreground-muted" data-testid="mcp-connections-not-needed">{formatMessage({ id: "settings.mcpApp.connections.notNeeded" })}</div>;
  }

  return (
    <div className={`${MCP_ACCOUNTS_CONTAINER_CLASS} stack-y-4`} data-testid="mcp-member-accounts">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-60 text-caption text-foreground-muted" data-testid="mcp-member-accounts-intro">
          {/* "Below, each of your agents…" only while that list is there. */}
          {formatMessage({ id: !canConnect ? "settings.mcpApp.memberAccounts.adminsOnly" : myAgents.length > 0 ? "settings.mcpApp.memberAccounts.intro" : "settings.mcpApp.memberAccounts.introNoAgents" })}
        </p>
        {canConnect ? (
          <Button type="button" size="md" variant="outline" onClick={handleOpenConnect} disabled={waiting} data-testid="mcp-member-account-connect">
            {formatMessage({ id: "settings.mcpApp.memberAccounts.useMyAccount" })}
          </Button>
        ) : null}
      </div>
      {error && !connecting ? <Banner intent="warning" density="sm" data-testid="mcp-member-accounts-error">{error}</Banner> : null}

      {/* Each of the member's own agents and the account it uses; a member with none has no section (App detail v6:
          an empty section isn't drawn, accounts-07). */}
      {myAgents.length > 0 ? (
        <section className="stack-y-2" aria-label={formatMessage({ id: "settings.mcpApp.memberAccounts.yourAgents" })} data-testid="mcp-member-agents">
          <div className="text-subhead font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.memberAccounts.yourAgents" })}</div>
          <ListRowGroup>
            {myAgents.map((agent) => (
              <ListRow key={agent.agentId} variant="plain" interactive={false} data-testid="mcp-member-agent-row" data-agent-id={agent.agentId}>
                <AvatarSlot context="compact-row" type="agent" agentAvatarUrl={agent.avatarUrl} />
                <ListRowBody>
                  <ListRowTitle>{agent.name}</ListRowTitle>
                  <ListRowDescription wrap data-testid="mcp-member-agent-account">{agent.line}</ListRowDescription>
                </ListRowBody>
              </ListRow>
            ))}
          </ListRowGroup>
        </section>
      ) : null}

      {view.connections.length > 0 ? (
        <section className="stack-y-2" aria-label={formatMessage({ id: "settings.mcpApp.memberAccounts.yourAccounts" })} data-testid="mcp-member-own-accounts">
          <div className="text-subhead font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.memberAccounts.yourAccounts" })}</div>
          <ListRowGroup className={MCP_ACCOUNT_ROWS_CLASS} data-testid="mcp-account-rows">
            <McpAccountColumnHeads />
            {view.connections.map((connection) => (
              <McpAccountRow
                key={connection.id}
                connection={connection}
                viewerUserId={viewerUserId}
                someUseOwnAccount={false}
                busy={rowBusy}
                onEdit={handleEdit}
                onRenew={handleRenew}
                onConfigureClient={handleConfigureClient}
                onRename={handleRename}
                onSignOut={handleRequestSignOut}
                onDelete={handleRequestDisconnect}
                onRevoke={noop}
              >
                {clientTarget?.id === connection.id ? handoff ? (
                  <McpOAuthWaitingBanner blocked={handoff.blocked} inBrowser={false} onOpenSignInPage={handoff.open} onCancel={handleCancelClient} data-testid="mcp-member-client-desktop" />
                ) : (
                  <McpConnectionForm
                    mode="replace"
                    title={formatMessage({ id: "settings.mcpApp.oauthClient.label" })}
                    authKind="oauth"
                    hasConfiguredOAuthClient={connection.hasConfiguredOAuthClient}
                    oauthClientPolicy={clientSettings.policy}
                    raftOAuthClient={clientSettings.raftClient}
                    oauthClientMode={clientSettings.mode}
                    oauthClientSetup={clientSettings.setup}
                    headerNames={NO_HEADERS}
                    defaultMakeDefault={false}
                    busy={busy}
                    waiting={starting || waiting}
                    submitLabel={formatMessage({ id: "settings.mcpApp.connections.signIn" })}
                    onSubmit={handleReplaceClient}
                    onCancel={handleCancelClient}
                  />
                ) : null}
              </McpAccountRow>
            ))}
          </ListRowGroup>
        </section>
      ) : null}
      {waiting && !connecting ? (
        <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={openSignInPage} onCancel={cancelOAuth} data-testid="mcp-member-accounts-oauth-waiting" />
      ) : null}

      {connecting ? (
        <McpConnectAccountDialog
          appId={view.id}
          appName={appName}
          app={mcpConnectAccountApp(view)}
          canConnectShared={false}
          clientSettings={clientSettings}
          error={error}
          registrationRefused={refusedMessage !== null && refusedMessage === error}
          starting={starting}
          waiting={waiting}
          blocked={blocked}
          inBrowser={inBrowser}
          onOpenSignInPage={openSignInPage}
          onCancelSignIn={cancelOAuth}
          onConnect={handleConnect}
          onClose={handleCloseConnect}
        />
      ) : null}
      {editTarget ? (
        <McpAccountEditAgentsDialog appId={view.id} appName={appName} connection={editTarget} onClose={handleCloseEdit} onSaved={onReload} />
      ) : null}
      {signOutTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.connections.signOutConfirmTitle" }, { name: mcpAccountLabel(signOutTarget, unnamed) })}
          message={formatMessage({ id: "settings.mcpApp.accounts.signOutPersonal" })}
          confirmLabel={formatMessage({ id: "settings.mcpApp.connections.signOut" })}
          confirmTestId="mcp-sign-out-connection-confirm"
          onConfirm={handleConfirmSignOut}
          onClose={handleCloseSignOut}
          maxWidthClass="max-w-md"
          layer={1}
        />
      ) : null}
      {disconnectTarget ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.accounts.disconnectTitle" }, { app: appName })}
          message={formatMessage({ id: "settings.mcpApp.accounts.disconnectMessage" })}
          confirmLabel={formatMessage({ id: "settings.mcpApp.accounts.disconnect" })}
          confirmTestId="mcp-delete-connection-confirm"
          onConfirm={handleConfirmDisconnect}
          onClose={handleCloseDisconnect}
          maxWidthClass="max-w-md"
          layer={1}
        />
      ) : null}
    </div>
  );
}
