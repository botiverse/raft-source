import type { ReactNode } from "react";
import { DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { useAuthStore } from "../../store/authStore";

/**
 * The facts a Login with Raft consent is decided on, the same on the web authorize page and in Raft Desktop's sheet
 * (#wg-apps-ux:#22), as one DescriptionList: where the answer goes (the exact host, after `http://` when it
 * isn't https; first and never folded), which
 * account signs in (always the email: SignedInAs), and on which Server: one Server is its avatar and name, several
 * a raft-ui Select (`server`, the page's). An App that signs in with the account alone names no Server.
 * The address and the email break anywhere, so a long one never moves the labels above their values.
 */
export function LoginConsentFacts({ returnOrigin, server, serverHelp }: {
  /** Where the answer will be sent (returnOrigin.ts: host[:port], `http://` kept when not https); null: the request names none. */
  returnOrigin: string | null;
  /** The Server, or the choice of one; null: none (account mode). */
  server: ReactNode | null;
  /** Something the person can do about the Server (install the App on one to go on). */
  serverHelp?: string | null;
}) {
  const { formatMessage } = useIntl();
  const email = useAuthStore((s) => s.user?.email) || formatMessage({ id: "auth.signedInAs.unknownUser" });
  return (
    // In a div: the list resets its own margin, so the body's spacing between parts lands on the wrapper.
    <div data-testid="login-consent-facts">
    <DescriptionList direction="horizontal">
      {returnOrigin ? (
        <DescriptionItem>
          <DescriptionTerm>{formatMessage({ id: "pages.humanLogin.returnsTo" })}</DescriptionTerm>
          <DescriptionDetails>
            <span className="font-mono text-mono-meta font-bold text-foreground [overflow-wrap:anywhere]" data-testid="login-consent-return-origin">{returnOrigin}</span>
          </DescriptionDetails>
        </DescriptionItem>
      ) : null}
      <DescriptionItem>
        <DescriptionTerm>{formatMessage({ id: "pages.humanLogin.accountFact" })}</DescriptionTerm>
        <DescriptionDetails>
          <span className="text-callout text-foreground [overflow-wrap:anywhere]" data-testid="login-consent-account">{email}</span>
        </DescriptionDetails>
      </DescriptionItem>
      {server !== null ? (
        <DescriptionItem>
          <DescriptionTerm id="slock-login-server-label">{formatMessage({ id: "pages.humanLogin.serverFact" })}</DescriptionTerm>
          <DescriptionDetails>
            {/* The whole value column: a Select here is a form field, as wide as the field's column (raft-ui Select). */}
            <div id="slock-login-server" className="w-full min-w-0">{server}</div>
            {serverHelp ? <p className="mt-1.5 text-footnote text-foreground">{serverHelp}</p> : null}
          </DescriptionDetails>
        </DescriptionItem>
      ) : null}
    </DescriptionList>
    </div>
  );
}
