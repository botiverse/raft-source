import { Button } from "@botiverse/raft-ui";
import { Trash2 } from "lucide-react";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import api from "../../../api/client";
import ConfirmDialog from "../../ConfirmDialog";
import { ConnectedAppEditorActionRow } from "../../../features/apps/connected-apps/ConnectedAppEditorActionRow";
import { AppRemoveDialog } from "../../../features/apps/AppRemoveDialog";
import { AppRemoveSection } from "../../../features/apps/AppRemoveSection";
import { mcpAppRemoveLines } from "../../../features/apps/appRemoveLines";
import { useServerStore } from "../../../store/serverStore";
import { mcpAppErrorMessage } from "./mcpAppApi";
import type { McpAppView } from "./mcpAppApi";

/**
 * Delete an MCP App, after a confirmation that says what goes with it. One
 * added from Raft's list (`source.kind === "template"`, as from Discover) is
 * removed from this Server instead, in the words of an installed App's details
 * (App detail v6): "Remove from {server}", "Remove {app}" and Remove {app} from
 * {server}? listing what goes (AppRemoveDialog). The same request either way
 * (`DELETE /mcp/apps/:id`); one connected by its URL keeps Delete, as an App
 * built here does.
 */
export function McpAppDangerZone({ view, onDeleted }: { view: McpAppView; onDeleted: () => void }) {
  const { formatMessage } = useIntl();
  const serverName = useServerStore((state) => state.current?.name ?? "");
  const [confirming, setConfirming] = useState(false);
  const handleRequest = useCallback(() => setConfirming(true), []);
  const handleClose = useCallback(() => setConfirming(false), []);
  const handleConfirm = useCallback(async () => {
    try {
      await api.delete(`/mcp/apps/${view.id}`);
    } catch (error) {
      throw new Error(mcpAppErrorMessage(error, formatMessage));
    }
    onDeleted();
  }, [formatMessage, onDeleted, view.id]);
  const name = view.profile.name;
  if (view.source.kind === "template") {
    // Its accounts, shared and members' own (a connection with no owner kind is a shared one, as older servers send).
    const personalAccounts = view.connections.filter((connection) => connection.ownerKind === "personal").length;
    const sharedAccounts = view.connections.length - personalAccounts;
    return (
      <>
        {/* The same section as an installed App's details. */}
        <AppRemoveSection
          appName={name}
          serverName={serverName}
          accounts={view.connections.length > 0}
          busy={false}
          testId="mcp-app-delete"
          sectionTestId="mcp-app-delete-card"
          onRemove={handleRequest}
        />
        {confirming ? (
          <AppRemoveDialog
            appName={name}
            logoUrl={view.profile.logoUrl}
            logoSeed={view.id}
            serverName={serverName}
            lines={mcpAppRemoveLines({ name, sharedAccounts, personalAccounts })}
            confirmTestId="mcp-app-delete-confirm"
            layer={1}
            closeOnConfirm={false}
            onConfirm={handleConfirm}
            onClose={handleClose}
          />
        ) : null}
      </>
    );
  }
  return (
    <>
      {/* The ordinary App editor's delete row (ConnectedAppEditorActionRow), with an MCP App's copy. */}
      <ConnectedAppEditorActionRow
        testId="mcp-app-delete-card"
        title={formatMessage({ id: "settings.connectedApps.deleteApp" })}
        description={formatMessage({ id: "settings.mcpApp.danger.deleteDescription" })}
        action={(
          <Button type="button" size="md" variant="danger" onClick={handleRequest} data-testid="mcp-app-delete">
            <Trash2 size={16} />
            {formatMessage({ id: "settings.connectedApps.delete" })}
          </Button>
        )}
      />
      {confirming ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.mcpApp.danger.deleteConfirmTitle" }, { name })}
          message={formatMessage({ id: "settings.mcpApp.danger.deleteConfirmMessage" }, { agents: view.agentsSummary.total, connections: view.connections.length })}
          confirmLabel={formatMessage({ id: "settings.connectedApps.deleteApp" })}
          confirmTestId="mcp-app-delete-confirm"
          onConfirm={handleConfirm}
          onClose={handleClose}
          closeOnConfirm={false}
          layer={1}
        />
      ) : null}
    </>
  );
}
