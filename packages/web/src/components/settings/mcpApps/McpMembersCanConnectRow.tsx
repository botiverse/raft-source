import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { ImmediateSwitchRow, useImmediateSave } from "../ImmediateSetting";
import { setMcpMembersCanConnect } from "./mcpAccountsApi";
import { mcpAppErrorMessage } from "./mcpAppApi";

/**
 * "Members can connect their own account" for one MCP App (RFC 087 D1; design `notion-accounts`),
 * under the account rows, for an admin while the Server flag `mcp_personal_accounts` is on. It
 * applies at once (`PUT /mcp/apps/:appId/members-can-connect`): on a failure the switch goes back
 * and the failure is said under it. Admins can always connect their own, whatever it says.
 */
export function McpMembersCanConnectRow({
  appId,
  enabled,
  onReload,
}: {
  appId: string;
  enabled: boolean;
  /** Re-read the App after a change. */
  onReload: () => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const { feedback, saving, run } = useImmediateSave();
  // The value being saved; otherwise the App's (a re-read App is the truth).
  const [pending, setPending] = useState<boolean | null>(null);
  const checked = pending ?? enabled;

  const handleChange = useCallback(async (next: boolean) => {
    setPending(next);
    const saved = await run(() => setMcpMembersCanConnect(appId, next), (error) => mcpAppErrorMessage(error, formatMessage));
    if (saved) await onReload();
    setPending(null);
  }, [appId, formatMessage, onReload, run]);
  const handleCheckedChange = useCallback((next: boolean) => { void handleChange(next); }, [handleChange]);

  return (
    <ImmediateSwitchRow
      idPrefix={`mcp-members-can-connect-${appId}`}
      title={formatMessage({ id: "settings.mcpApp.accounts.membersCanConnect" })}
      description={formatMessage({ id: "settings.mcpApp.accounts.membersCanConnectHint" })}
      checked={checked}
      disabled={saving}
      onCheckedChange={handleCheckedChange}
      feedback={feedback}
      testId="mcp-members-can-connect"
    />
  );
}
