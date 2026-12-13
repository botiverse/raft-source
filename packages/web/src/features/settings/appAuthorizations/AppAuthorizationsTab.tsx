import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { canViewAuthorizedAccounts } from "../../../components/settings/settingsNavigation";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import { useServerFeatureFlag } from "../../../store/serverFeatureFlags";
import { AuthorizedAccountsTab } from "../authorizedAccounts/AuthorizedAccountsTab";
import { McpModelMyAccounts } from "../authorizedAccounts/McpModelMyAccounts";
import { useMcpAccountModelFlag } from "../../../components/settings/mcpApps/accountModel/useMcpModelRead";
import { LinkPreviewSwitches } from "./LinkPreviewSwitches";

/** Today's Connected accounts: what 我授权的账号 falls back to while the server says the account model is off. */
const LEGACY_ACCOUNTS = <AuthorizedAccountsTab />;

/**
 * Below Link previews, a hairline over the accounts once they draw anything (a section, a failed
 * read's Retry), as consecutive FormSections are parted (theirs aren't Link previews' siblings, so
 * FormSection can't tell). Nothing drawn (no accounts) or only the account model's unseen loading
 * marker (`data-accounts-pending`): no hairline, nothing visible.
 */
const ACCOUNTS_BELOW = "empty:hidden [&:has(>:not([data-accounts-pending]))]:border-t [&:has(>:not([data-accounts-pending]))]:border-line-hairline [&:has(>:not([data-accounts-pending]))]:pt-[calc(var(--section-gap)/2)]";

/**
 * Settings › App authorizations (App detail v6; formerly Authorized accounts): what the viewer
 * gave Apps on this server, in two sections. Link previews first, the viewer's own switch per App,
 * for everyone, a guest too; then Connected accounts, the accounts they connected for agents (RFC
 * 087; while the Server flag `mcp_personal_accounts` is on, never for a guest), with an admin's Team
 * accounts and Members' accounts after it. The accounts are last so that whatever they turn out to
 * be (none, most often), only the bottom of the page changes; Link previews is outside their states,
 * so loading or reloading them never moves or remounts its switches.
 */
export function AppAuthorizationsTab() {
  const { role } = useServerPermissions();
  const personalAccounts = useServerFeatureFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY).enabled;
  // The account model (#wg-apps-ux:#61): 我授权的账号 in place of Connected accounts.
  const accountModel = useMcpAccountModelFlag();
  const accounts = canViewAuthorizedAccounts(role, personalAccounts || accountModel);
  return (
    <div className="stack-y-6" data-testid="app-authorizations">
      <LinkPreviewSwitches />
      {accounts ? (
        <div className={ACCOUNTS_BELOW} data-testid="app-authorizations-accounts">
          {accountModel ? <McpModelMyAccounts fallback={LEGACY_ACCOUNTS} /> : LEGACY_ACCOUNTS}
        </div>
      ) : null}
    </div>
  );
}
