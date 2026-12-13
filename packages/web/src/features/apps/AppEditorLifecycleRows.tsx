import { Button, Input, helperText } from "@botiverse/raft-ui";
import { Trash2 } from "lucide-react";
import { useId } from "react";
import { useIntl } from "react-intl";
import FormField from "../../components/ui/FormField";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";

/*
 * The App editor's Danger zone rows, one component each, as an App built
 * here's tabs place them apart: a new client secret (Sign-in and permissions,
 * as a field: AppClientSecretField),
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

/** What the secret field holds, drawn as dots (a password field): a secret exists, and Raft never shows it again. */
const HIDDEN_SECRET = "0000000000000000";

/**
 * An App built here's client secret on its Sign-in and permissions tab (v33
 * E2 app-ff-signin): a field that shows one exists but not what it is, and
 * Make a new one beside it (it asks first; the old one stops working). The
 * new secret then shows once (ClientSecretReveal).
 */
export function AppClientSecretField({ disabled, regenerating, onRegenerate }: { disabled: boolean; regenerating: boolean; onRegenerate: () => void }) {
  const { formatMessage } = useIntl();
  const inputId = useId();
  return (
    <FormField
      label={formatMessage({ id: "settings.connectedApps.editor.clientSecretTitle" })}
      htmlFor={inputId}
      hint={helperText(formatMessage({ id: "apps.detail.own.clientSecret.hint" }), { why: "recovery", about: "client secret" })}
    >
      <div className="flex gap-2">
        <Input id={inputId} type="password" readOnly autoComplete="off" value={HIDDEN_SECRET} className="min-w-0 flex-1 font-mono" data-testid="connected-app-client-secret-hidden" />
        <Button
          type="button"
          size="lg"
          variant="outline"
          onClick={onRegenerate}
          disabled={disabled || regenerating}
          // Read on its own it names what it makes.
          aria-label={regenerating ? undefined : formatMessage({ id: "apps.detail.own.clientSecret.makeNewAria" })}
          data-testid="connected-app-regenerate-secret-button"
        >
          {formatMessage({ id: regenerating
            ? "settings.connectedApps.editor.regeneratingClientSecret"
            : "apps.detail.own.clientSecret.makeNew" })}
        </Button>
      </div>
    </FormField>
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
