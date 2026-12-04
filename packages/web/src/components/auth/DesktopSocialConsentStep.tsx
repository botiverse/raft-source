import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { TextLink } from "@botiverse/raft-ui";
import AuthPageFrame, { AuthPageIntro } from "./AuthPageFrame";
import { LegalAcceptanceForm } from "./LegalAcceptanceForm";
import { clearDesktopSocialConsent, useDesktopSocialConsent } from "./desktopSocialConsent";

/** The consent a Raft Desktop social sign-up waits on (useDesktopSocialConsent), or null. */
export function PendingDesktopSocialConsentStep() {
  const { formatMessage } = useIntl();
  const pending = useDesktopSocialConsent((state) => state.pending);
  const [busy, setBusy] = useState(false);
  const accept = pending?.accept;
  const handleContinue = useCallback(() => {
    if (!accept) return;
    setBusy(true);
    void accept().finally(() => setBusy(false));
  }, [accept]);
  if (!pending) return null;
  return (
    <AuthPageFrame>
      <div className="w-full" data-testid="desktop-social-consent">
        <AuthPageIntro title={formatMessage({ id: "pages.socialCallback.providerSignInTitle" }, { provider: pending.providerLabel })} />
        <LegalAcceptanceForm
          warning={pending.termsChanged ? formatMessage({ id: "pages.socialCallback.legalChanged" }) : ""}
          busy={busy}
          onContinue={handleContinue}
        />
        <div className="mt-4 text-center">
          <TextLink variant="strong" onClick={clearDesktopSocialConsent} disabled={busy}>
            {formatMessage({ id: "auth.backToSignIn.link" })}
          </TextLink>
        </div>
      </div>
    </AuthPageFrame>
  );
}
