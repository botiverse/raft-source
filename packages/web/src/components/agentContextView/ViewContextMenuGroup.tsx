import { useIntl } from "react-intl";
import { RefreshCw, ScanText } from "lucide-react";
import { ContextMenuItem, ContextMenuItemLabel, Spinner } from "@botiverse/raft-ui";
import ContextMenuDivider from "../ui/ContextMenuDivider";
import { useViewContextMenuAction } from "./useViewContextMenuAction";

/**
 * View Context in an agent message's menu (⋯, right-click): its own last group.
 * Mounted only while the menu is open so status loading and `slock.context_view`
 * telemetry run once per opening via `useViewContextMenuAction`.
 */
export function ViewContextMenuGroup({ agentId, onOpen }: { agentId: string; onOpen: () => void }) {
  const { formatMessage } = useIntl();
  const state = useViewContextMenuAction(agentId, onOpen);

  if (state.kind === "open") {
    return (
      <>
        <ContextMenuDivider />
        <ContextMenuItem onClick={state.onOpen} data-testid="message-context-view-context">
          <ScanText />
          <ContextMenuItemLabel>{formatMessage({ id: "message.messageItem.viewContext" })}</ContextMenuItemLabel>
        </ContextMenuItem>
      </>
    );
  }
  if (state.kind === "retry") {
    return (
      <>
        <ContextMenuDivider />
        <ContextMenuItem disabled={state.retrying} onClick={state.onRetry} data-testid="message-context-view-retry">
          <RefreshCw />
          <ContextMenuItemLabel>
            <span className="block truncate">{formatMessage({ id: "message.messageItem.viewContextRetry" })}</span>
            <span className="block truncate text-xs text-foreground-muted">{formatMessage({ id: "message.messageItem.viewContextCheckFailed" })}</span>
          </ContextMenuItemLabel>
          {state.retrying ? <Spinner size="sm" aria-hidden="true" /> : null}
        </ContextMenuItem>
      </>
    );
  }
  return null;
}
