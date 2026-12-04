import { Badge, Status } from "@botiverse/raft-ui";
import { runtimeAuthSignsInPerProvider } from "@botiverse/raft-shared";
import type { RuntimeAuthRuntime, RuntimeAuthStatus } from "@botiverse/raft-shared";
import { useIntl } from "react-intl";
import { accountText } from "../../features/computer/accountText";
import { hasProviderKey } from "./runtimeProviderKey";

/**
 * The signed-in account named under the title, only when the usage block does
 * not already name the plan and email below. One rule for the line and the chip:
 * a card shows the account line or the "Signed in" chip, never both.
 */
function headerAccountText(runtime: RuntimeAuthRuntime, status: RuntimeAuthStatus | null, usageShowsAccount: boolean): string | null {
  if (runtimeAuthSignsInPerProvider(runtime) || hasProviderKey(runtime)) return null;
  return status?.kind === "logged_in" && !usageShowsAccount ? accountText(status.account) : null;
}

/** Remembered account identity on an expired/signed-out status (OAR `lastAccount`, e.g. Claude Code / Grok / Antigravity). */
function headerLastAccountText(runtime: RuntimeAuthRuntime, status: RuntimeAuthStatus | null): string | null {
  if (runtimeAuthSignsInPerProvider(runtime) || hasProviderKey(runtime)) return null;
  if (status?.kind !== "logged_out" || !status.lastAccount) return null;
  return status.lastAccount.maskedLabel ?? status.lastAccount.displayName ?? null;
}

/**
 * The runtime's sign-in state as a chip, at the end of the card's title line
 * (Kirby: where an account's "Used up" sits on its row), so the version line
 * stays the second line. A card with no usage (Qoder) and no account line says
 * it is signed in, as nothing else on it would.
 */
export function RuntimeAuthHeaderBadge({ runtime, status, usageShowsAccount, authOnly }: { runtime: RuntimeAuthRuntime; status: RuntimeAuthStatus | null; usageShowsAccount: boolean; authOnly: boolean }) {
  const { formatMessage } = useIntl();
  if (runtimeAuthSignsInPerProvider(runtime)) return null;
  if (hasProviderKey(runtime)) {
    // Presence only: configured or not; anything else (unknown, unavailable) says nothing.
    if (status?.kind !== "logged_in" && status?.kind !== "logged_out") return null;
    const configured = status.kind === "logged_in";
    return (
      <Badge appearance="soft" variant={configured ? "success" : "warning"} className="shrink-0" data-testid={configured ? "runtime-provider-configured" : "runtime-provider-not-configured"}>
        <Status size="md" variant={configured ? "success" : "warning"} aria-hidden="true" />
        {formatMessage({ id: configured ? "machine.runtimeAuth.provider.configured" : "machine.runtimeAuth.provider.notConfigured" })}
      </Badge>
    );
  }
  if (status?.kind === "logged_out") {
    return (
      // A soft chip in words, no pixel: a status light is for presence and
      // task status, not for a runtime's sign-in (Raft DS Status), as the
      // runtime chip says it.
      <Badge appearance="soft" variant="warning" className="shrink-0" data-testid="runtime-auth-logged-out">
        {formatMessage({ id: "machine.runtimeAuth.notSignedIn" })}
      </Badge>
    );
  }
  if (authOnly && status?.kind === "logged_in" && !headerAccountText(runtime, status, usageShowsAccount)) {
    return (
      <Badge appearance="soft" variant="success" className="shrink-0" data-testid="runtime-auth-logged-in">
        {formatMessage({ id: "machine.runtimeAuth.signedIn" })}
      </Badge>
    );
  }
  return null;
}

/** The sign-in state in words under the title: Pi's "no providers", the remembered last account when signed out, or the signed-in account when usage draws none. */
export function RuntimeAuthHeaderLine({ runtime, status, usageShowsAccount }: { runtime: RuntimeAuthRuntime; status: RuntimeAuthStatus | null; usageShowsAccount: boolean }) {
  const { formatMessage } = useIntl();
  if (runtimeAuthSignsInPerProvider(runtime)) {
    // Its providers are listed below. None stored is no "signed out": a key in the
    // Computer's environment or Pi's models.json may still sign it in, unseen here.
    if (status?.kind !== "logged_out") return null;
    return (
      <div className="mt-1 text-callout text-foreground-muted" data-testid="runtime-auth-no-providers">
        {formatMessage({ id: "machine.runtimeAuth.pi.noProviders" })}
      </div>
    );
  }
  const lastAccount = headerLastAccountText(runtime, status);
  if (lastAccount) {
    return (
      <div className="mt-1 truncate text-caption text-foreground-muted" data-testid="runtime-auth-last-account">
        {formatMessage(
          { id: "machine.runtimeAuth.lastSignedInAs" },
          { account: <span key="account" className="font-mono text-mono-meta">{lastAccount}</span> },
        )}
      </div>
    );
  }
  const account = headerAccountText(runtime, status, usageShowsAccount);
  if (!account) return null;
  return (
    <div className="mt-1 truncate text-callout font-bold text-foreground" data-testid="runtime-auth-account">
      {account}
    </div>
  );
}
