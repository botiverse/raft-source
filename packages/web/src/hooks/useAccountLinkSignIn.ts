import api from "../api/client";
import { authServerErrorMessage } from "../components/auth/authErrors";
import { useState } from "react";
import { useIntl } from "react-intl";
import { useAuthStore } from "../store/authStore";
import { accountLinkErrorCode, accountLinkHttpStatus, clearPendingAccountLink, failPendingAccountLink, usePendingAccountLink } from "../utils/pendingAccountLink";
import { takePendingInviteRedirectPath } from "../utils/socialAuth";
import { startSocialSignIn } from "../utils/socialSignIn";
import type { AccountLinkSignIn } from "../components/auth/LoginPage";
import { afterSecondFactorSignIn } from "../components/auth/secondFactorSignIn";

/** What ends an account-link sign-in: listed codes (REFUSAL_CODES), and the client's own `account_link_unconfirmed`. */
const ACCOUNT_LINK_ENDED: ReadonlySet<string> = new Set(["pending_link_expired", "provider_conflict", "account_link_unconfirmed"]);

export function endsAccountLink(code: string | null): boolean {
  return code !== null && ACCOUNT_LINK_ENDED.has(code);
}

export function useAccountLinkSignIn(): AccountLinkSignIn | undefined {
  const pending = usePendingAccountLink((state) => state.pending);
  const failure = usePendingAccountLink((state) => state.failure);
  const { formatMessage } = useIntl();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!pending) return undefined;
  const providerLabel = { google: "Google", github: "GitHub", apple: "Apple" }[pending.provider];
  // refusal-ok (left for the copy-map slice): the callback page and desktop OAuth also end a
  // link on pending_link_account_mismatch, whose local line names the link's email and provider.
  const failureId = failure === "pending_link_expired" ? "auth.accountLink.expired"
    : failure === "pending_link_account_mismatch" ? "auth.accountLink.mismatch"
    : failure === "provider_conflict" ? "auth.accountLink.providerConflict"
    : failure === "account_link_unconfirmed" ? "auth.accountLink.failed" : "pages.login.failed";
  const terminal = failure === "pending_link_expired" ? "expired" : failure === "provider_conflict" ? "conflict" : null;
  return {
    terminal,
    restart() {
      clearPendingAccountLink(pending.token);
      startSocialSignIn(pending.provider, pending.returnTo, formatMessage);
    },
    attemptId: pending.token, provider: pending.provider, providerLabel, email: pending.email, signInMethods: pending.signInMethods, busy, error: failure ? formatMessage({ id: failureId }, { provider: providerLabel, email: pending.email }) : error,
    async signIn(email, password) {
      if (busy) return;
      setBusy(true);
      setError("");
      usePendingAccountLink.setState({ failure: null });
      try {
        const outcome = await useAuthStore.getState().login(email, password, pending);
        const land = () => {
          clearPendingAccountLink(pending.token);
          window.location.replace(takePendingInviteRedirectPath() ?? pending.returnTo);
        };
        // Two-step verification is on: the link is made, and the page left,
        // once the second step signs in.
        if (outcome === "secondFactor") afterSecondFactorSignIn(land);
        else land();
      } catch (err) {
        const code = accountLinkErrorCode(err);
        // The link can't be made (listed codes, and the client's own account_link_unconfirmed): it ends.
        if (endsAccountLink(code)) failPendingAccountLink(pending.token, err);
        else {
          const status = accountLinkHttpStatus(err);
          setError(status === null || status >= 500
            ? formatMessage({ id: "pages.login.failed" })
            : authServerErrorMessage(err, formatMessage({ id: "pages.login.failed" })));
        }
      } finally { setBusy(false); }
    },
    socialSignIn(provider) {
      if (busy) return;
      startSocialSignIn(provider, pending.returnTo, formatMessage);
    },
    cancel() {
      setBusy(true);
      setError("");
      usePendingAccountLink.setState({ failure: null });
      void api.post("/auth/pending-link/cancel", { pendingLinkToken: pending.token }).then(() => {
        clearPendingAccountLink(pending.token);
      }).catch(() => {
        setError(formatMessage({ id: "pages.login.failed" }));
      }).finally(() => setBusy(false));
    },
  };
}
