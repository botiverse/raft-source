import { Button } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import Banner from "../../ui/Banner";

/**
 * A dialog's body in Raft Desktop where an MCP sign-in would follow a form (useMcpOAuthDesktopHandoff): why it
 * goes on in the web app, in place of the form. Its Open in browser is the dialog's commit
 * (McpOAuthOpenInBrowserButton).
 */
export function McpOAuthDesktopNotice({ "data-testid": testId }: { "data-testid": string }) {
  const { formatMessage } = useIntl();
  return (
    <Banner intent="info" density="sm" data-testid={testId}>
      {formatMessage({ id: "settings.mcpApp.connections.desktopSignIn" })}
    </Banner>
  );
}

/** Open in browser: the hand-off's page in the system browser (never window.open: Desktop opens Raft's own addresses in the app). */
export function McpOAuthOpenInBrowserButton({
  onOpen,
  size,
  "data-testid": testId,
}: {
  onOpen: () => void;
  size: "md" | "lg";
  "data-testid": string;
}) {
  const { formatMessage } = useIntl();
  return (
    <Button type="button" variant="primary" size={size} onClick={onOpen} data-testid={testId}>
      {formatMessage({ id: "settings.mcpApp.connections.openInBrowser" })}
    </Button>
  );
}
