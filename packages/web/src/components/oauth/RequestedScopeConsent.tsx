import { useIntl } from "react-intl";

import { AppAccessLines } from "../../features/apps/InstalledAppPrivacy";
import { appPrivacyRequestLines } from "../../features/apps/appPrivacyLines";
import { hasAgentInboundOAuthScope } from "../../lib/oauthScopePresentation";

/**
 * What a Login with Raft request lets the App see, the same block on the web authorize page (/login-with-raft/setup)
 * and in Raft Desktop's sheet (#wg-apps-ux:#22), drawn as the App detail's "What it can see in Raft"
 * (InstalledAppPrivacy's AppAccessLines, as an add confirmation draws it): one ✓ line per requested login scope, in
 * the order the request lists them (as the server accepted it) and in the detail's words (`openid` has none: signing
 * in is the whole request), a scope this build has no line for on a line of its own by its raw name ("Another
 * permission: …", never dropped or merged), then Messages and Files, "Can't see" unless the App's bot joins with
 * this step (`sender`: the same "Also add @bot" value Install and continue sends). Flat: no box around it, nothing
 * folded. Agent messaging, which needs Agent Login, says so under the lines.
 */
export default function RequestedScopeConsent({
  scopes,
  sender = null,
  className = "mt-5",
}: {
  scopes: readonly string[];
  /** The bot that joins with this step ("Also add @bot" checked); null: none. */
  sender?: { handle: string } | null;
  className?: string;
}) {
  const { formatMessage } = useIntl();
  const requested = scopes.map((scope) => scope.trim()).filter(Boolean);
  return (
    <section className={`stack-y-2 ${className}`.trim()} data-testid="login-with-raft-requested-scopes" aria-labelledby="login-with-raft-requested-scopes-title">
      <h2 id="login-with-raft-requested-scopes-title" className="text-subhead font-semibold text-foreground">
        {formatMessage({ id: "apps.detail.privacy.sees.title" })}
      </h2>
      <AppAccessLines sees={appPrivacyRequestLines(requested)} reads={null} sender={sender} />
      {hasAgentInboundOAuthScope(requested) ? (
        // ONE message: a translation can reorder or merge its sentences.
        <p className="pt-1 text-callout text-foreground">{formatMessage({ id: "oauth.consent.agentLoginRequiredNotice" })}</p>
      ) : null}
    </section>
  );
}
