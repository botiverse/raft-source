import { useEffect, useId } from "react";
import type { ReactNode } from "react";
import { Button, Text, TextLink } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { Link as RouterLink } from "react-router-dom";
import { serverPlanRequiresProUpgrade } from "../../components/billing/proPlanGate";
import Banner from "../../components/ui/Banner";
import { useServerStore } from "../../store/serverStore";
import { ConnectedAppShareLinks } from "../../components/settings/ConnectedAppShareLinks";
import { ConnectedAppEditorActionRow } from "./connected-apps/ConnectedAppEditorActionRow";
import { sourceOwnedConnectedAppStatusHint } from "./connected-apps/connectedAppStatus";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";

export type AppEditorShareRowsProps = {
  client: OAuthClientRecord;
  /** A request for this App is on its way: its buttons wait. */
  saving: boolean;
  /** The form's profile can't be sent as it is (Request publishing saves it first). */
  publishDisabled: boolean;
  onWithdrawPublish: () => void;
  onRequestPublish: () => void;
  onClientUpdated: (client: OAuthClientRecord) => void;
  onError: (error: string) => void;
};

/**
 * The App editor's Distribution rows after the server vouch: where the App
 * stands with the Marketplace, Withdraw while a publish request waits, share
 * links and Request publishing while it is private (or rejected), and the
 * published note. In the editor dialog's Distribution section; on an App
 * built here's Sharing tab under Who can install it (OwnAppSharing), which
 * lists the share links itself and asks for Request publishing only once
 * Everyone, in Marketplace is chosen.
 */
export function AppEditorShareRows({
  client,
  saving,
  publishDisabled,
  onWithdrawPublish,
  onRequestPublish,
  onClientUpdated,
  onError,
  shareLinks = true,
  publishRequest = true,
}: AppEditorShareRowsProps & {
  /** The share-link form and list (false: the caller has them). */
  shareLinks?: boolean;
  /** Request publishing, while the App is private or rejected (false: not chosen). */
  publishRequest?: boolean;
}) {
  const { formatMessage } = useIntl();
  const statusHint = sourceOwnedConnectedAppStatusHint(client.publishStatus);
  const privateOrRejected = client.publishStatus === "private" || client.publishStatus === "rejected";
  const offersPublishRequest = publishRequest && privateOrRejected;
  // A new Marketplace listing needs a paid plan on this Server (#proj-apps:#156; the
  // server refuses it with publish_requires_paid_plan). Billing first, as the paywalls read it.
  const plan = useServerStore((s) => s.billing?.plan || s.current?.plan);
  const serverSlug = useServerStore((s) => s.current?.slug);
  const ensureBilling = useServerStore((s) => s.ensureBilling);
  // Reused when fresh; a member or guest (no billing view) reads `current`.
  useEffect(() => {
    void ensureBilling();
  }, [ensureBilling]);
  const needsPaidPlan = serverPlanRequiresProUpgrade(plan);
  const paidPlanReasonId = useId();
  const billingPath = serverSlug ? `/s/${encodeURIComponent(serverSlug)}/settings/billing` : null;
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
      {shareLinks && privateOrRejected && (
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
      {offersPublishRequest && (
        <ConnectedAppEditorActionRow
          testId="connected-app-publish-request-card"
          title={formatMessage({ id: "settings.connectedApps.publishRequestTitle" })}
          description={formatMessage({ id: "settings.connectedApps.distributionMetadataNote" })}
          action={(
            <Button
              type="button"
              onClick={onRequestPublish}
              disabled={publishDisabled || saving || needsPaidPlan}
              aria-describedby={needsPaidPlan ? paidPlanReasonId : undefined}
              size="md"
              data-testid="connected-app-request-publish-button"
            >
              {saving ? formatMessage({ id: "settings.connectedApps.requesting" }) : formatMessage({ id: "settings.connectedApps.requestPublish" })}
            </Button>
          )}
        >
          {/* Why it is off, as text (no hover on mobile), with the way to Plan & billing. */}
          {needsPaidPlan ? (
            <Text.Sans size="small" variant="note" render={<p id={paidPlanReasonId} />} data-testid="connected-app-publish-paid-plan">
              {formatMessage({ id: "settings.connectedApps.publishRequiresPaidPlan" }, {
                link: (chunks: ReactNode) => (billingPath
                  ? <TextLink key="billing" variant="strong" render={<RouterLink to={billingPath} />}>{chunks}</TextLink>
                  : chunks),
              })}
            </Text.Sans>
          ) : null}
        </ConnectedAppEditorActionRow>
      )}
      {client.publishStatus === "published" ? (
        <Banner live={false} intent="success" density="sm">
          {formatMessage({ id: "settings.connectedApps.publishedMarketplaceNote" })}
        </Banner>
      ) : null}
    </>
  );
}
