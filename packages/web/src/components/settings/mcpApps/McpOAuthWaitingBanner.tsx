import { Button } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../../ui/Banner";

/**
 * A sign-in waiting in its popup (useMcpOAuthSignIn): what is happening, Open sign-in page when the
 * browser blocked the popup, and Cancel. The Connect card's two bodies show the same banner.
 */
export function McpOAuthWaitingBanner({
  blockedUrl,
  onOpenSignInPage,
  onCancel,
  "data-testid": testId,
}: {
  blockedUrl: string | null;
  onOpenSignInPage: () => void;
  onCancel: () => void;
  "data-testid": string;
}) {
  const { formatMessage } = useIntl();
  return (
    <Banner
      intent="info"
      density="sm"
      data-testid={testId}
      actions={(
        <>
          {blockedUrl ? (
            <Button type="button" size="md" variant="outline" onClick={onOpenSignInPage}>
              {formatMessage({ id: "settings.mcpApp.connections.openSignInPage" })}
            </Button>
          ) : null}
          <Button type="button" size="md" variant="outline" onClick={onCancel}>
            {formatMessage({ id: "settings.mcpApp.connections.cancelSignIn" })}
          </Button>
        </>
      )}
    >
      {formatMessage({ id: blockedUrl ? "settings.mcpApp.connections.popupBlocked" : "agent.mcpApps.drawer.waiting" })}
    </Banner>
  );
}
