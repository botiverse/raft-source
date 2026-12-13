import { Button } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../../ui/Banner";
import { mcpOAuthBlockedMessages, mcpOAuthWaitingMessage } from "./mcpOAuthBlocked";
import type { McpOAuthBlocked } from "./mcpOAuthBlocked";

/**
 * A sign-in waiting in its popup, or in the system browser from Raft Desktop (useMcpOAuthSignIn): what is happening, and Cancel. Where the sign-in
 * can't go on in a popup (McpOAuthBlocked: the browser blocked it, or Raft Desktop) it says why, with
 * the one action that goes on (Open sign-in page, Open in browser; Raft Desktop's other button is Close:
 * nothing started). The Connect card's two bodies show the same banner.
 */
export function McpOAuthWaitingBanner({
  blocked,
  inBrowser,
  onOpenSignInPage,
  onCancel,
  "data-testid": testId,
}: {
  blocked: McpOAuthBlocked | null;
  /** Raft Desktop's sign-in waiting in the system browser (useMcpOAuthSignIn `inBrowser`). */
  inBrowser: boolean;
  onOpenSignInPage: () => void;
  onCancel: () => void;
  "data-testid": string;
}) {
  const { formatMessage } = useIntl();
  const messages = blocked ? mcpOAuthBlockedMessages(blocked) : null;
  return (
    <Banner
      intent="info"
      density="sm"
      data-testid={testId}
      actions={(
        <>
          {messages ? (
            <Button type="button" size="md" variant="outline" onClick={onOpenSignInPage}>
              {formatMessage({ id: messages.action })}
            </Button>
          ) : null}
          <Button type="button" size="md" variant="outline" onClick={onCancel}>
            {formatMessage({ id: messages?.dismiss ?? "settings.mcpApp.connections.cancelSignIn" })}
          </Button>
        </>
      )}
    >
      {formatMessage({ id: mcpOAuthWaitingMessage(blocked, inBrowser) })}
    </Banner>
  );
}
