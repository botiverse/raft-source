import { Button, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, ScrollArea } from "@botiverse/raft-ui";
import type { ComponentProps, ReactNode, RefCallback } from "react";
import { useIntl } from "react-intl";
import SignedInAs from "../../components/auth/SignedInAs";
import RequestedScopeConsent from "../../components/oauth/RequestedScopeConsent";
import Banner from "../../components/ui/Banner";
import { useAuthStore } from "../../store/authStore";
import { AccountLoginRefusalBanner } from "./AccountLoginRefusalBanner";
import type { AccountLoginPanelProps } from "./AccountLoginPanel";
import { LoginAppHead } from "./LoginAppHead";
import { LoginConsentFacts } from "./LoginConsentFacts";
import { LoginLookupLoadingCard } from "./LoginLookupLoadingCard";
import { LoginScopeConfigurationAlert } from "./LoginScopeConfigurationAlert";
import type { LoginClientSummary } from "./loginClientSummary";
import type { AccountLoginRefusal } from "./loginErrors";
import { LOGIN_STATUS_CLASS } from "./loginSetupClassNames";

/** The approving button as the setup worded and wired it; where it is drawn is the layout's. */
export type LoginSetupCommit = Pick<ComponentProps<typeof Button>, "disabled" | "loading" | "loadingLabel" | "onClick" | "children"> & { "data-testid"?: string };

/**
 * The Login with Raft setup (pages/HumanLoginSetupPage.tsx) inside a raft-ui
 * Dialog (loginSetupHost.ts `embedded`: Raft Desktop's sheet): the dialog's
 * own parts, written straight into its `DialogContent`.
 *
 * - Header: who is asking, as the Apps pages head an App (LoginAppHead: logo,
 *   name as the dialog's title, one sentence), and ×.
 * - Body (it scrolls when the window is short): the host's one sentence (who
 *   asks, for what), then the facts (LoginConsentFacts: exactly where the
 *   answer goes, first; the account; the Server, a line or a choice), what
 *   it will see (RequestedScopeConsent: the App detail's lines, flat), and anything that stops or
 *   failed (#wg-apps-ux:#22).
 * - Footer (always in view): Cancel, as visible as the approving button
 *   (outline, the same size), then the one approving button, named for this
 *   step: Allow and continue (Install and continue for an App installed first).
 *
 * The page decides everything shown here and owns the button's state (the
 * approve lock, `disabled`, `loading`); this is layout only.
 */
export function EmbeddedLoginSetup({
  notice,
  returnOrigin,
  loading,
  notAvailable,
  serviceName,
  account,
  accountRefusal,
  client,
  clientError,
  serverChoice,
  serverHelp,
  scopes,
  scopeSender,
  scopeAlert,
  commitBody,
  commitBusy,
  commit,
  status,
  titleRef,
}: {
  notice: ReactNode;
  /** Where the answer goes (returnOrigin.ts: host[:port], `http://` kept when not https), first among the facts; null: none. */
  returnOrigin: string | null;
  /** The App is still looked up: its mode is unknown, so neither layout below. */
  loading: boolean;
  /** The App isn't open to this person: one sentence, nothing to approve. */
  notAvailable: boolean;
  /** The App's registered name, once the lookup has it. */
  serviceName: string | null;
  /** An App that signs in with the Raft account (no Server chosen): what its panel on the page is given. */
  account: AccountLoginPanelProps | null;
  /** A press's refusal in account mode while the Server rows show (the install step). */
  accountRefusal: AccountLoginRefusal | null;
  client: LoginClientSummary | null;
  clientError: string;
  /** The Server, as on the page: the Marketplace rows, the one Server in a line, or the Select. */
  serverChoice: ReactNode;
  /** Help the person can act on (install it on a Server to go on); null: none. */
  serverHelp: string | null;
  scopes: string[];
  /** The bot that joins with this step ("Also add @bot" checked): the Messages and Files lines say what it reads. */
  scopeSender: { handle: string } | null;
  scopeAlert: ReactNode;
  /** What the Marketplace commit says about the Server picked; null for an App with no install step. */
  commitBody: ReactNode;
  commitBusy: boolean;
  commit: LoginSetupCommit | null;
  /** A failure the server worded. */
  status: string;
  titleRef?: RefCallback<HTMLHeadingElement>;
}) {
  const { formatMessage } = useIntl();
  const user = useAuthStore((s) => s.user);
  const signedInAs = (
    <p className="text-caption text-foreground-hint">
      <SignedInAs user={user} prefix={formatMessage({ id: "pages.humanLogin.signedInAsPrefix" })} />
    </p>
  );
  const statusLine = (text: string) => (text ? (
    <ScrollArea render={<pre />} orientation="horizontal" overscroll="auto" role="region" aria-label={formatMessage({ id: "pages.humanLogin.loginStatus" })} className={LOGIN_STATUS_CLASS.replace("mt-4 ", "")}>{text}</ScrollArea>
  ) : null);
  const ready = !loading && !notAvailable;
  const accountRefused = account !== null && (account.refusal !== null || !!account.error);
  const accountDisallowed = account?.client?.scopeValidation?.disallowedScopes ?? [];
  // The approving button: the account's own in account mode (none once refused), else the setup's.
  const approve: LoginSetupCommit | null = !ready ? null : account ? (accountRefused ? null : {
    disabled: !account.canLogin,
    loading: account.submitting,
    loadingLabel: formatMessage({ id: "pages.humanLogin.continuing" }),
    onClick: account.onLogin,
    children: formatMessage({ id: "pages.humanLogin.allowAndContinue" }),
  }) : commit;
  // The App the head names: the account's, else the setup's; before the lookup (or when none answered), the step's name.
  const headClient = ready ? (account ? account.client : client) : null;
  const plainTitle = ready && (account?.serviceName || serviceName)
    ? formatMessage({ id: "pages.humanLogin.sheetTitle" }, { serviceName: account?.serviceName || serviceName })
    : formatMessage({ id: "pages.humanLogin.loginWithRaft" });
  const titleNode = (text: string) => (
    <DialogTitle ref={titleRef} tabIndex={-1} className="break-words outline-none">{text}</DialogTitle>
  );

  return (
    <>
      <DialogHeader className="items-start">
        {headClient ? <LoginAppHead client={headClient} title={titleNode(headClient.name)} /> : titleNode(plainTitle)}
        <DialogClose aria-label={formatMessage({ id: "common.confirm.closeDialog" })} />
      </DialogHeader>
      <DialogBody data-testid="login-setup-sheet-body">
        <div className="stack-y-4 font-display text-foreground" data-testid="human-login-setup-embedded" aria-busy={loading}>
          {notice}
          {loading ? (
            <LoginLookupLoadingCard />
          ) : notAvailable ? (
            <div className="stack-y-2" data-testid="app-not-available">
              <p className="text-callout text-foreground">{formatMessage({ id: "pages.humanLogin.appNotAvailable" })}</p>
              {signedInAs}
            </div>
          ) : account ? (
            <>
              <AccountLoginRefusalBanner refusal={account.refusal} error={account.error} takeFocus={account.refusalAfterLogin} />
              {account.loginModeChanged ? (
                <Banner intent="info" density="sm" role="status" data-testid="account-login-mode-changed">
                  {formatMessage({ id: "pages.humanLogin.account.loginModeChanged" }, { serviceName: account.serviceName })}
                </Banner>
              ) : null}
              {/* Account mode names no Server: what the App learns, and who decides the rest, is said instead. */}
              <p className="text-callout text-foreground">
                {formatMessage({ id: "pages.humanLogin.account.body" }, { serviceName: account.serviceName, b: (chunks) => <strong key="service">{chunks}</strong> })}
              </p>
              <LoginConsentFacts returnOrigin={returnOrigin} server={null} />
              <RequestedScopeConsent scopes={account.scopes} className="" />
              {accountDisallowed.length > 0 ? (
                <LoginScopeConfigurationAlert appName={account.serviceName} scopeList={accountDisallowed.join(", ")} />
              ) : null}
              {account.notice}
              {statusLine(account.status)}
            </>
          ) : (
            <>
              <AccountLoginRefusalBanner refusal={accountRefusal} error="" takeFocus />
              {client ? null : (
                <p className="text-callout text-foreground">{clientError || formatMessage({ id: "pages.humanLogin.selectServerFallback" })}</p>
              )}
              <LoginConsentFacts
                returnOrigin={returnOrigin}
                server={serverChoice}
                serverHelp={serverHelp}
              />
              <RequestedScopeConsent scopes={scopes} sender={scopeSender} className="" />
              {scopeAlert}
              {commitBody ? (
                <div className="rounded-container border border-line-hairline bg-fill-muted p-4" data-testid="marketplace-login-commit-zone" aria-busy={commitBusy}>
                  {commitBody}
                </div>
              ) : null}
              {statusLine(status)}
            </>
          )}
        </div>
      </DialogBody>
      <DialogFooter data-testid="login-setup-sheet-footer">
        {/* Cancel as visible as the button that grants: outline, the same size. */}
        <DialogClose render={<Button variant="outline" size="lg" />}>{formatMessage({ id: "common.confirm.cancel" })}</DialogClose>
        {approve ? <Button {...approve} size="lg" variant="accent" /> : null}
      </DialogFooter>
    </>
  );
}
