import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import { Dialog, DialogContent } from "@botiverse/raft-ui";

import { useSecondFactorStepUpStore } from "../../components/settings/secondFactorStepUp";
import HumanLoginSetupPage from "../../pages/HumanLoginSetupPage";
import { LoginSetupHostContext } from "../login-with-raft/loginSetupHost";
import type { LoginSetupHost } from "../login-with-raft/loginSetupHost";
import { APPROVE_AFTER_MS } from "./desktopBrowserSignInRequest";
import type { DesktopBrowserSignInRequest } from "./desktopBrowserSignInRequest";

/**
 * Raft Desktop: Login with Raft for a page of the built-in browser, in the
 * app's own window. A page cannot draw
 * here: the sheet is a raft-ui Dialog over the whole window, and while it is
 * open the browser's native view is hidden behind a still of the page under
 * the scrim (webPreviewOverlays.ts), so the page can neither cover the sheet
 * nor take a press meant for it.
 *
 * What it shows is Raft's: the Login with Raft setup itself, as the dialog's
 * parts (features/login-with-raft/EmbeddedLoginSetup.tsx). The head is the
 * App as the lookup returns it (logo, registered name as the title, one
 * sentence); the body, which scrolls in a short window, says who asks, then
 * where the answer will go, the account, the Server and what is asked for,
 * fed the request Raft's server answered with; the footer, always in view, holds Cancel and the setup's own
 * approving button. Nothing is approved without a press on that button, every
 * time, and not in the first APPROVE_AFTER_MS it can be pressed, nor in the
 * first after the window regains the focus (useApproveLock.ts: the setup
 * keeps the lock, since only it knows when its button appears); "Verify it's
 * you" opens over it as on the page. Only the App registered with the
 * request's own return address is shown (the host checks it before the sheet
 * opens).
 *
 * Closing (×, Cancel, Esc) cancels the request. The focus starts on ×, the
 * first control in the dialog, so Enter or Space on a sheet that has only just
 * appeared cancels. A press outside does not close it
 * (the scrim covers a web page the person may be trying to click), and
 * nothing closes it while "Verify it's you" is open over it.
 */
export function DesktopBrowserSignInSheet({ request, preferredServerId, railApp = null, onResult, onClose }: {
  request: DesktopBrowserSignInRequest;
  /** The Server of the conversation the browser sits beside. */
  preferredServerId: string | null;
  /**
   * The App whose page in the main area asked (an App opened from the rail, with no conversation beside it), by
   * name: the notice names it. Null: a page in the browser beside a conversation asked.
   */
  railApp?: string | null;
  /** The address the setup would have gone to: the App's return address with the code, or with its error. */
  onResult: (url: string) => void;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const { returnOrigin } = request;
  const host = useMemo<LoginSetupHost>(() => ({
    search: request.setupSearch,
    deliver: onResult,
    embedded: true,
    // Who asks, and for what, in one sentence (#wg-apps-ux:#22); where the answer goes is the first of the facts
    // under it (`returnOrigin`), never folded.
    notice: (
      <p className="text-callout text-foreground" data-testid="desktop-browser-sign-in-notice">
        {railApp !== null ? formatMessage(
          { id: "pages.humanLogin.lead" },
          { serviceName: railApp, b: (chunks) => <strong key="app">{chunks}</strong> },
        ) : formatMessage({ id: "desktopBrowserSignIn.leadBesideConversation" })}
      </p>
    ),
    returnOrigin,
    preferredServerId,
    source: "desktop_browser",
    registeredReturnOnly: true,
    approveAfterMs: APPROVE_AFTER_MS,
  }), [formatMessage, onResult, preferredServerId, railApp, request.setupSearch, returnOrigin]);
  const handleOpenChange = useCallback((open: boolean) => {
    if (open || useSecondFactorStepUpStore.getState().pending) return;
    onClose();
  }, [onClose]);
  return (
    <Dialog open disablePointerDismissal onOpenChange={handleOpenChange}>
      <DialogContent size="lg" data-testid="desktop-browser-sign-in">
        <LoginSetupHostContext.Provider value={host}>
          <HumanLoginSetupPage />
        </LoginSetupHostContext.Provider>
      </DialogContent>
    </Dialog>
  );
}
