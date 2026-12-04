import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Spinner, Text, helperText } from "@botiverse/raft-ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import Banner from "../../ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../ui/NarrowDialog";
import { showToast } from "../../toastBridge";
import { McpAccountAgentPicker } from "./McpAccountAgentPicker";
import { mcpPickerAgents, mcpPickerSummary } from "./mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerValue } from "./mcpAccountAgentRows";
import { ensureMcpAppEnabled, fetchMcpAccountAgents, setMcpConnectionAgents } from "./mcpAccountsApi";
import { mcpAppErrorMessage } from "./mcpAppApi";
import type { McpConnectionView } from "./mcpAppApi";
import { initialMcpAccountAgents, mcpAccountKind, mcpAccountLabel } from "./mcpAccountView";

/**
 * Who uses one account of an MCP App (RFC 087 §7.2; design `edit-notion`, `m-edit-notion`): the
 * W1 agent picker over `GET /mcp/apps/:appId/account-agents`, named from the agent store.
 *
 * Under the picker it says what saving does besides the choice itself: the App turned on for the
 * chosen Agents that don't have it (a shared account: pinning never grants the App), and who moves
 * here from another account. Save replaces the account's Agents (`PUT /mcp/connections/:id/agents`,
 * only `agentIds`: no "All agents" switch here, the default is the row menu's Make default / Remove
 * default and a save leaves it as it is; #proj-apps:#121), then turns the App on for those Agents.
 * Editing the default team account says in one line that it is the default. A failure stays in the
 * dialog.
 *
 * A pick from a list: on a phone it is the bottom sheet (Save in its head), like the other pickers.
 */
export function McpAccountEditAgentsDialog({
  appId,
  appName,
  connection,
  onClose,
  onSaved,
}: {
  appId: string;
  appName: string;
  connection: McpConnectionView;
  onClose: () => void;
  /** Re-read the App after a save. */
  onSaved: () => Promise<void>;
}) {
  const { formatMessage, formatList } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const titleId = useId();
  const kind = mcpAccountKind(connection);
  const shared = kind === "shared";
  const account = useMemo((): McpPickerAccount => ({ kind, connectionId: connection.id }), [connection.id, kind]);
  const [rows, setRows] = useState<Awaited<ReturnType<typeof fetchMcpAccountAgents>>["agents"] | null>(null);
  const [value, setValue] = useState<McpPickerValue>(() => initialMcpAccountAgents(connection));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    fetchMcpAccountAgents(appId)
      .then((view) => { if (live) setRows(view.agents); })
      .catch((loadError: unknown) => { if (live) setError(mcpAppErrorMessage(loadError, formatMessage)); });
    return () => { live = false; };
  }, [appId, formatMessage]);

  const agents = useMemo((): McpPickerAgent[] => (rows ? mcpPickerAgents(rows, storeAgents) : []), [rows, storeAgents]);
  // The summary the picker reports with each change, for the value as it is now (the first one too).
  const summary = useMemo(() => mcpPickerSummary(account, agents, value), [account, agents, value]);
  const names = useCallback((list: readonly McpPickerAgent[]) => formatList(list.map((agent) => agent.name), { type: "conjunction" }), [formatList]);

  const handleChange = useCallback((next: McpPickerValue) => setValue(next), []);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !saving) onClose();
  }, [onClose, saving]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError("");
    let agentsSaved = false;
    try {
      await setMcpConnectionAgents(connection.id, { agentIds: value.agentIds });
      agentsSaved = true;
      if (shared && summary.needsEnable.length > 0) await ensureMcpAppEnabled(appId, summary.needsEnable.map((agent) => agent.agentId));
      showToast({ type: "success", data: { hasIcon: false }, title: formatMessage({ id: "settings.mcpApp.saved" }) });
      await onSaved();
      onClose();
    } catch (saveError) {
      // The Agents were saved but turning the App on failed: show the saved list behind the error.
      if (agentsSaved) await onSaved().catch(() => undefined);
      setError(mcpAppErrorMessage(saveError, formatMessage));
    } finally {
      setSaving(false);
    }
  }, [appId, connection.id, formatMessage, onClose, onSaved, shared, summary.needsEnable, value]);
  const handleSaveClick = useCallback(() => { void handleSave(); }, [handleSave]);

  const title = formatMessage({ id: shared ? "settings.mcpApp.accounts.editSharedTitle" : "settings.mcpApp.accounts.editPersonalTitle" });
  const closeLabel = formatMessage({ id: "common.confirm.closeDialog" });
  const label = mcpAccountLabel(connection, formatMessage({ id: "settings.mcpApp.connections.unnamed" }));

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        size="md"
        aria-labelledby={titleId}
        data-testid="mcp-account-edit-dialog"
        title={title}
        titleId={titleId}
        closeLabel={closeLabel}
        closeDisabled={saving}
        header={null}
      >
        <DialogActions as={DialogHeader}>
          <DialogTitle id={titleId}>{title}</DialogTitle>
          <DialogClose disabled={saving} aria-label={closeLabel} />
        </DialogActions>
        <DialogBody className="stack-y-3">
          {/* Which App and account: data under the title, not helper text. */}
          <Text.Sans size="small" variant="note" data-testid="mcp-account-edit-subtitle">
            {formatMessage({ id: "settings.mcpApp.accounts.editSubtitle" }, { app: appName, account: label })}
          </Text.Sans>
          {shared && connection.isServerDefault ? (
            <Text.Sans size="small" variant="muted" data-testid="mcp-account-edit-default-note">
              {helperText(formatMessage({ id: "settings.mcpApp.accounts.editDefaultNote" }), { why: "audience", about: "default account" })}
            </Text.Sans>
          ) : null}
          {error ? <Banner intent="warning" density="sm" data-testid="mcp-account-edit-error">{error}</Banner> : null}
          {rows === null ? (
            error ? null : <div className="flex justify-center py-6"><Spinner /></div>
          ) : (
            <>
              <McpAccountAgentPicker account={account} agents={agents} value={value} onChange={handleChange} disabled={saving} allAgentsSwitch={false} aria-labelledby={titleId} />
              {summary.needsEnable.length > 0 ? (
                <p className="text-caption text-foreground-muted" data-testid="mcp-account-edit-enables">
                  {formatMessage({ id: "settings.mcpApp.accounts.alsoTurnsOn" }, { app: appName, names: names(summary.needsEnable) })}
                </p>
              ) : null}
              {summary.moved.length > 0 ? (
                <p className="text-caption text-foreground-muted" data-testid="mcp-account-edit-moves">
                  {formatMessage({ id: "settings.mcpApp.accounts.willMove" }, { names: names(summary.moved) })}
                </p>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" disabled={saving} onClick={onClose} data-testid="mcp-account-edit-cancel">
            {formatMessage({ id: "settings.mcpApp.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={saving}
                disabled={rows === null}
                onClick={handleSaveClick}
                data-testid="mcp-account-edit-save"
              >
                {formatMessage({ id: "settings.common.save" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
