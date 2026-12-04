import { DialogDescription, helperText } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import ConfirmDialog from "../../components/ConfirmDialog";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import type { AppRemoveLine } from "./appRemoveLines";

/**
 * Remove an App from this Server? (App detail v6, the design's remove
 * confirmation; both kinds of App, `appRemoveLines` / `mcpAppRemoveLines`):
 * the App's logo and "Remove {app} from {server}?" in the head, one bullet
 * per thing removing it does, then that it can be added again. A `sm`
 * confirmation (ConfirmDialog, raft-ui Dialog) whose red Remove carries the
 * consequence; the bullets are its body, in the base ink, not a banner (the
 * design's list), and the line after them a helper text (`recovery`).
 */
export function AppRemoveDialog({
  appName,
  logoUrl,
  logoSeed,
  serverName,
  lines,
  confirmTestId,
  layer,
  closeOnConfirm,
  onConfirm,
  onClose,
}: {
  appName: string;
  logoUrl: string | null;
  logoSeed: string;
  serverName: string;
  lines: readonly AppRemoveLine[];
  confirmTestId: string;
  layer?: number;
  closeOnConfirm?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <ConfirmDialog
      title={formatMessage({ id: "apps.detail.remove.confirmTitle" }, { app: appName, server: serverName })}
      titleLeading={<ConnectedAppLogo name={appName} logoUrl={logoUrl} seed={logoSeed} size="xs" />}
      plainMessage
      message={(
        <div className="stack-y-3" data-testid="app-remove-dialog-body">
          <ul className="m-0 list-disc stack-y-1 ps-5" data-testid="app-remove-lines">
            {lines.map((line) => (
              <li key={line.key} data-line={line.key}>{formatMessage({ id: line.id }, line.values)}</li>
            ))}
          </ul>
          <DialogDescription>
            {helperText(formatMessage({ id: "apps.detail.remove.addAgain" }), { why: "recovery", about: "App" })}
          </DialogDescription>
        </div>
      )}
      confirmLabel={formatMessage({ id: "apps.detail.remove.confirm" })}
      loadingLabel={formatMessage({ id: "apps.detail.remove.removing" })}
      confirmTestId={confirmTestId}
      initialFocus="cancel"
      layer={layer}
      closeOnConfirm={closeOnConfirm}
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}
