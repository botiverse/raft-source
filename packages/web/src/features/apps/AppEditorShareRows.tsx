import { Button } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../../components/ui/Banner";
import { ConnectedAppShareLinks } from "../../components/settings/ConnectedAppShareLinks";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";
import { sourceOwnedConnectedAppStatusHint } from "./connected-apps/connectedAppStatus";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";

/**
 * The App editor's Distribution rows after the server vouch: where the App
 * stands with the Marketplace, Withdraw while a publish request waits, share
 * links and Request publishing while it is private (or rejected), and the
 * published note. In the editor dialog's Distribution section, and on an App
 * built here's Sharing tab.
 */
export function AppEditorShareRows({
  client,
  saving,
  publishDisabled,
  onWithdrawPublish,
  onRequestPublish,
  onClientUpdated,
  onError,
}: {
  client: OAuthClientRecord;
  /** A request for this App is on its way: its buttons wait. */
  saving: boolean;
  /** The form's profile can't be sent as it is (Request publishing saves it first). */
  publishDisabled: boolean;
  onWithdrawPublish: () => void;
  onRequestPublish: () => void;
  onClientUpdated: (client: OAuthClientRecord) => void;
  onError: (error: string) => void;
}) {
  const { formatMessage } = useIntl();
  const statusHint = sourceOwnedConnectedAppStatusHint(client.publishStatus);
  const privateOrRejected = client.publishStatus === "private" || client.publishStatus === "rejected";
  return (
    <>
      {statusHint ? (
        <Banner live={false} intent="warning" density="sm">
          {formatMessage({ id: statusHint })}
        </Banner>
      ) : null}
      {(client.publishStatus === "publish_requested" || client.publishStatus === "in_review") && (
        <ConnectedAppEditorActionRow
          testId="connected-app-withdraw-publish-card"
          title={formatMessage({ id: "settings.connectedApps.editor.withdrawPublishTitle" })}
          description={formatMessage({ id: "settings.connectedApps.editor.withdrawPublishDescription" })}
          action={(
            <Button
              type="button"
              size="md"
              onClick={onWithdrawPublish}
              disabled={saving}
              data-testid="connected-app-withdraw-publish-button"
            >
              {formatMessage({ id: "settings.connectedApps.editor.withdrawPublish" })}
            </Button>
          )}
        />
      )}
      {privateOrRejected && (
        <ConnectedAppEditorActionRow
          testId="connected-app-private-share-card"
          title={formatMessage({ id: "settings.connectedApps.privateShareTitle" })}
          description={formatMessage({ id: "settings.connectedApps.privateShareTargetDesc" })}
        >
          <ConnectedAppShareLinks
            key={client.id}
            clientId={client.id}
            onClientUpdated={onClientUpdated}
            onError={onError}
          />
        </ConnectedAppEditorActionRow>
      )}
      {privateOrRejected && (
        <ConnectedAppEditorActionRow
          title={formatMessage({ id: "settings.connectedApps.publishRequestTitle" })}
          description={formatMessage({ id: "settings.connectedApps.distributionMetadataNote" })}
          action={(
            <Button
              type="button"
              onClick={onRequestPublish}
              disabled={publishDisabled || saving}
              size="md"
            >
              {saving ? formatMessage({ id: "settings.connectedApps.requesting" }) : formatMessage({ id: "settings.connectedApps.requestPublish" })}
            </Button>
          )}
        />
      )}
      {client.publishStatus === "published" ? (
        <Banner live={false} intent="success" density="sm">
          {formatMessage({ id: "settings.connectedApps.publishedMarketplaceNote" })}
        </Banner>
      ) : null}
    </>
  );
}
