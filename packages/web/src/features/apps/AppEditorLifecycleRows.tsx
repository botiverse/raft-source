import { Button } from "@botiverse/raft-ui";
import { Trash2 } from "lucide-react";
import { useIntl } from "react-intl";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";

/*
 * The App editor's Danger zone rows, one component each, as an App built
 * here's tabs place them apart: a new client secret (Login and permissions),
 * asking to take a listed App off the Marketplace and deleting the App
 * (Sharing). The editor dialog keeps all three in its Danger zone.
 */

/** Make a new client secret (it asks first; the old one stops working). */
export function AppClientSecretRow({ disabled, regenerating, onRegenerate }: { disabled: boolean; regenerating: boolean; onRegenerate: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <ConnectedAppEditorActionRow
      title={formatMessage({ id: "settings.connectedApps.editor.clientSecretTitle" })}
      description={formatMessage({ id: "settings.connectedApps.editor.clientSecretDescription" })}
      action={(
        <Button
          type="button"
          size="md"
          variant="warning"
          onClick={onRegenerate}
          disabled={disabled || regenerating}
          data-testid="connected-app-regenerate-secret-button"
        >
          {formatMessage({ id: regenerating
            ? "settings.connectedApps.editor.regeneratingClientSecret"
            : "settings.connectedApps.editor.regenerateClientSecret" })}
        </Button>
      )}
    />
  );
}

/** Ask Raft to take a listed App off the Marketplace (it asks first). */
export function AppRequestOfflineRow({ onRequest }: { onRequest: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <ConnectedAppEditorActionRow
      title={formatMessage({ id: "settings.connectedApps.editor.marketplaceLifecycleTitle" })}
      description={formatMessage({ id: "settings.connectedApps.editor.marketplaceLifecycleDescription" })}
      action={(
        <Button type="button" size="md" onClick={onRequest}>
          {formatMessage({ id: "settings.connectedApps.editor.requestOffline" })}
        </Button>
      )}
    />
  );
}

/** Delete the App (it asks first). */
export function AppDeleteRow({ onDelete }: { onDelete: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <ConnectedAppEditorActionRow
      testId="connected-app-delete-card"
      title={formatMessage({ id: "settings.connectedApps.deleteApp" })}
      description={formatMessage({ id: "settings.connectedApps.deleteAppDescription" })}
      action={(
        <Button type="button" size="md" variant="danger" onClick={onDelete}>
          <Trash2 size={16} />
          {formatMessage({ id: "settings.connectedApps.delete" })}
        </Button>
      )}
    />
  );
}
