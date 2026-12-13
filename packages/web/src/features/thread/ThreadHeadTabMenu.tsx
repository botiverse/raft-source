import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@botiverse/raft-ui";
import { Maximize2, Minimize2, PanelsTopLeft, X } from "lucide-react";

import { toggleRowExpand, useRowExpand } from "../../components/layout/rowPlanStore";
import { openObjectInShell } from "../../workspace/openObject";
import { useWorkspaceShellShown } from "../../workspace/workspaceShellShown";

/**
 * The thread column's head as the pane beside the conversation (raft-design tabs-and-panes.md, Opening an object:
 * "Open as tab in that pane's head"; the thread module's table, #proj-workspace:#487): with the workspace tabs shell
 * mounted, a right-click on the head (Shift+F10 or the context-menu key in it) opens its menu: Open as tab, the
 * head's Expand (Maximize, where the head shows it) and Close. Open as tab opens the thread as a tab, one per thread,
 * and the column closes: the thread moved into the panes. With the shell not mounted (`workspace_tabs_v0` off) it is
 * its children alone, as today.
 */
export function ThreadHeadTabMenu({
  enabled,
  parentChannelId,
  parentMessageId,
  threadChannelId,
  expandShown,
  onClose,
  children,
}: {
  /** A side thread column's head (not a dialog's, an object window's or a tab's). */
  enabled: boolean;
  parentChannelId: string | null;
  parentMessageId: string | null;
  threadChannelId: string | null;
  /** The head shows its Expand (Focus Mode): the menu has it too. */
  expandShown: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const mounted = useWorkspaceShellShown((s) => s.mounted);
  const { pressed } = useRowExpand("thread");
  const openAsTab = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!parentChannelId || !parentMessageId) return;
    const took = openObjectInShell(
      { kind: "thread", parentMessageId, channelId: parentChannelId, ...(threadChannelId ? { threadChannelId } : {}) },
      { from: "conversation", asTab: true, triggerEl: event.currentTarget },
    );
    if (took) onClose();
  }, [onClose, parentChannelId, parentMessageId, threadChannelId]);
  const toggleExpand = useCallback(() => toggleRowExpand("thread"), []);
  if (!enabled || !mounted || !parentChannelId || !parentMessageId) return <>{children}</>;
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="contents" data-testid="thread-head-tab-menu-trigger" />}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className="max-w-80 min-w-60" data-testid="thread-head-tab-menu">
        <ContextMenuItem onClick={openAsTab} data-testid="thread-head-open-as-tab">
          <PanelsTopLeft />
          {formatMessage({ id: "workspace.tabs.openAsTab" })}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {expandShown ? (
          <ContextMenuItem onClick={toggleExpand} data-testid="thread-head-maximize">
            {pressed ? <Minimize2 /> : <Maximize2 />}
            {formatMessage({ id: pressed ? "workspace.tabs.restore" : "workspace.tabs.maximize" })}
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem onClick={onClose} data-testid="thread-head-close">
          <X />
          {formatMessage({ id: "workspace.tabs.menu.close" })}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
