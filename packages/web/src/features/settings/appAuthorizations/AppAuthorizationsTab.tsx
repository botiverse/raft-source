import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { canViewAuthorizedAccounts } from "../../../components/settings/settingsNavigation";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import { useServerFeatureFlag } from "../../../store/serverFeatureFlags";
import { AuthorizedAccountsTab } from "../authorizedAccounts/AuthorizedAccountsTab";
import { LinkPreviewSwitches } from "./LinkPreviewSwitches";

/**
 * Settings › App authorizations (App detail v6; formerly Authorized accounts): what the viewer
 * gave Apps on this server, in two sections. Connected accounts, the accounts they connected for
 * agents (RFC 087; while the Server flag `mcp_personal_accounts` is on, never for a guest), with an
 * admin's Team accounts and Members' accounts after it; then Link previews, the viewer's own
 * switch per App, for everyone, a guest too. Link previews is last and outside the accounts' own
 * states, so loading or reloading the accounts never remounts its switches.
 */
export function AppAuthorizationsTab() {
  const { role } = useServerPermissions();
  const personalAccounts = useServerFeatureFlag(MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY).enabled;
  const accounts = canViewAuthorizedAccounts(role, personalAccounts);
  return (
    <div className="stack-y-6" data-testid="app-authorizations">
      {accounts ? <AuthorizedAccountsTab /> : null}
      <LinkPreviewSwitches afterAccounts={accounts} />
    </div>
  );
}
