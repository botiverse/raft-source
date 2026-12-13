import { useCallback, useEffect } from "react";
import { useIntl } from "react-intl";
import { showToast } from "../../../components/toastBridge";
import { McpOAuthWaitingBanner } from "../../../components/settings/mcpApps/McpOAuthWaitingBanner";
import { mcpAppErrorMessage } from "../../../components/settings/mcpApps/mcpAppApi";
import type { McpAccountRow } from "../../../components/settings/mcpApps/mcpAppApi";
import { reauthStartBody, useMcpOAuthSignIn } from "../../../components/settings/mcpApps/useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../../../components/settings/mcpApps/useMcpOAuthSignIn";
import { AuthorizedAccountRow } from "./AuthorizedAccountRow";
import type { AuthorizedAccountsSectionKind } from "./authorizedAccountsView";

/**
 * An account row the viewer may sign in again (their own, or a shared one for an admin): the row
 * with its own sign-in (useMcpOAuthSignIn is per App, and each row is one App's). The popup opens
 * in the click; while it waits the banner under the row says so. Only rows that sign in with
 * OAuth mount this (one sign-in listener each). A personal account signs in again
 * with `kind: "personal"` (the server finds it only so).
 */
export function AuthorizedAccountSignInRow({
  row,
  section,
  someUseOwnAccount,
  onEditAgents,
  onSignOut,
  onDisconnect,
  onViewApp,
  onError,
  onReload,
  signingIn,
}: {
  row: McpAccountRow;
  section: Exclude<AuthorizedAccountsSectionKind, "members">;
  someUseOwnAccount: boolean;
  onEditAgents: (row: McpAccountRow) => void;
  onSignOut?: (row: McpAccountRow) => void;
  onDisconnect?: (row: McpAccountRow) => void;
  onViewApp?: (row: McpAccountRow) => void;
  /** A failed or unfinished sign-in, said once at the top of the page ("" clears it). */
  onError: (message: string) => void;
  onReload: () => Promise<void>;
  /**
   * The page's set of rows whose own sign-in is under way; this row is in it while its sign-in is.
   * A result for no row's sign-in (finished after Cancel, or from another tab) is the page's to
   * reload, once (AuthorizedAccountsSections), not each row's.
   */
  signingIn: Set<string>;
}) {
  const { formatMessage } = useIntl();
  const handleOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind === "connected") {
      onError("");
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.connections.signedIn" }) });
    } else {
      onError(formatMessage({
        id: outcome.kind === "expired"
          ? "settings.mcpApp.connections.signInExpired"
          : outcome.kind === "closed"
            ? "settings.mcpApp.connections.signInWindowClosed"
            : "settings.mcpApp.connections.signInFailed",
      }));
    }
    void onReload();
  }, [formatMessage, onError, onReload]);
  const handleStartError = useCallback((error: unknown) => {
    onError(mcpAppErrorMessage(error, formatMessage));
    void onReload();
  }, [formatMessage, onError, onReload]);
  const { start, cancel, openSignInPage, blocked, waiting, inBrowser, starting } = useMcpOAuthSignIn({
    appId: row.app.id,
    onOutcome: handleOutcome,
    onStartError: handleStartError,
  });
  const active = starting || waiting;
  useEffect(() => {
    if (!active) return undefined;
    const connectionId = row.connectionId;
    signingIn.add(connectionId);
    return () => { signingIn.delete(connectionId); };
  }, [active, row.connectionId, signingIn]);
  // Synchronous to the click: the sign-in popup opens in it.
  const handleSignIn = useCallback((target: McpAccountRow) => {
    onError("");
    void start(reauthStartBody({ id: target.connectionId, ownerKind: target.kind }));
  }, [onError, start]);

  return (
    <AuthorizedAccountRow
      row={row}
      section={section}
      someUseOwnAccount={someUseOwnAccount}
      busy={starting || waiting}
      onEditAgents={onEditAgents}
      onSignIn={handleSignIn}
      onSignOut={onSignOut}
      onDisconnect={onDisconnect}
      onViewApp={onViewApp}
    >
      {waiting ? (
        <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={openSignInPage} onCancel={cancel} data-testid={`authorized-account-oauth-waiting-${row.connectionId}`} />
      ) : null}
    </AuthorizedAccountRow>
  );
}
