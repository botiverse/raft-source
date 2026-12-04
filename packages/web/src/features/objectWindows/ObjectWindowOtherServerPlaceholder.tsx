import { Server } from "lucide-react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";

import EmptyState from "../../components/ui/EmptyState";

/**
 * Shown inside an open object window when the main window has switched to a
 * different server than the one this object belongs to (#proj-workspace:#377).
 * The window stays open with its frame bar and OS title intact, offers a single
 * button to switch the main window back to the owning server, and automatically
 * recovers its live view once that server becomes active again.
 */
export function ObjectWindowOtherServerPlaceholder({
  kind,
  serverName,
  canSwitch,
  onSwitch,
}: {
  kind: "chat" | "artifact";
  serverName: string;
  canSwitch: boolean;
  onSwitch: () => void;
}) {
  const { formatMessage } = useIntl();
  const messageId = kind === "chat" ? "objectWindow.otherServer.chat" : "objectWindow.otherServer.artifact";
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-testid="object-window-other-server">
      <EmptyState
        icon={<Server size={36} />}
        title={formatMessage({ id: messageId }, { server: serverName })}
        titleHeading="h2"
        action={canSwitch ? (
          <Button
            type="button"
            variant="default"
            size="md"
            onClick={onSwitch}
            data-testid="object-window-switch-server"
          >
            {formatMessage({ id: "objectWindow.otherServer.switchTo" }, { server: serverName })}
          </Button>
        ) : undefined}
      />
    </div>
  );
}
