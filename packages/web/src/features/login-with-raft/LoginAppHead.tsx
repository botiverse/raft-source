import type { ReactNode } from "react";
import { Badge } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import type { LoginClientSummary } from "./loginClientSummary";

/**
 * Who is asking, at the head of the Login with Raft consent (the sheet's header, the page's card), as the Apps pages
 * head an App (App detail v6): the logo, the name and one sentence, all from the server's lookup by client_id.
 * Nothing here leaves the decision: no link, no ↗, no Ready tag, no long intro (#wg-apps-ux:#22). The one sentence is
 * the App's "when to use", else its description cut to two lines. Suspended still says so: it is why there is
 * nothing to approve. No homepage: the developer typed it and nothing checked it, and beside the checked return
 * address it would only blur which address to check; "Returns to" in the facts is the one address shown.
 *
 * `title` is the name as its surface draws it: the sheet's DialogTitle, the page's h1 (`client.name`).
 */
export function LoginAppHead({ client, title }: {
  client: LoginClientSummary;
  title: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const sentence = client.whenToUse?.trim() || client.description?.trim() || "";
  return (
    <div className="flex min-w-0 items-start gap-3" data-testid="login-app-head">
      <ConnectedAppLogo name={client.name} logoUrl={client.logoUrl} seed={client.clientId} size="lg" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {title}
          {client.availability === "suspended" ? (
            <Badge variant="muted" appearance="soft">{formatMessage({ id: "pages.humanLogin.suspendedCompact" })}</Badge>
          ) : null}
        </div>
        {sentence ? <p className="mt-0.5 line-clamp-2 break-words text-callout text-foreground">{sentence}</p> : null}
      </div>
    </div>
  );
}
