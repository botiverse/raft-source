import { useCallback, useMemo } from "react";

import ChannelFilesCard from "../../components/message/ChannelFilesCard";
import { DeferredChannelTasksPanel as ChannelTasksPanel } from "../../components/task/DeferredChannelTasksPanel";
import { SideCardContext } from "../../components/task/sideCardsLayout";
import type { SideCardState } from "../../components/task/sideCardsLayout";
import type { Channel } from "../../store/channelStore";
import type { OpenThreadRequest } from "../../store/threadStore";
import { ThreadPanel } from "../thread/DeferredThreadPanel";

/**
 * Window-local right column inside a Chat object window: hosts the window's
 * independent Thread pane and/or its local Tasks and Files cards stacked
 * vertically, completely isolated from the main window's global side-area stores.
 */
export function ChatWindowRightColumn({
  channel,
  localThread,
  sideCards,
  collapsedCards,
  onToggleCollapse,
  onCloseTasks,
  onCloseFiles,
  onCloseThread,
  onFocusedMessageConsumed,
  onOpenProfile,
}: {
  channel: Channel | null;
  localThread: OpenThreadRequest | null;
  sideCards: { tasks: boolean; files: boolean };
  collapsedCards: { tasks: boolean; files: boolean };
  onToggleCollapse: (card: "tasks" | "files", collapsed: boolean) => void;
  onCloseTasks: () => void;
  onCloseFiles: () => void;
  onCloseThread: () => void;
  onFocusedMessageConsumed: () => void;
  onOpenProfile: (kind: "agent" | "human", id: string) => void;
}) {
  const showTasks = Boolean(channel && sideCards.tasks);
  const showFiles = Boolean(channel && sideCards.files);
  const sections = (localThread ? 1 : 0) + (showTasks ? 1 : 0) + (showFiles ? 1 : 0);
  const collapsible = sections > 1;
  const tasksCollapsed = collapsible && collapsedCards.tasks;
  const filesCollapsed = collapsible && collapsedCards.files;

  const localThreadIdentity = useMemo(
    () => (localThread ? {
      parentChannelId: localThread.parentChannelId,
      parentMessageId: localThread.parentMessageId,
      threadChannelId: localThread.threadChannelId ?? localThread.initialThreadChannelId ?? null,
      focusedMessageId: localThread.focusedMessageId ?? null,
      parentTaskId: null,
    } : null),
    [localThread],
  );

  const onTasksCollapsedChange = useCallback(
    (next: boolean) => onToggleCollapse("tasks", next),
    [onToggleCollapse],
  );
  const onFilesCollapsedChange = useCallback(
    (next: boolean) => onToggleCollapse("files", next),
    [onToggleCollapse],
  );

  const tasksContext = useMemo<SideCardState>(
    () => ({
      card: "tasks",
      mode: "beside",
      collapsible,
      collapsed: tasksCollapsed,
      onCollapsedChange: onTasksCollapsedChange,
    }),
    [collapsible, onTasksCollapsedChange, tasksCollapsed],
  );
  const filesContext = useMemo<SideCardState>(
    () => ({
      card: "files",
      mode: "beside",
      collapsible,
      collapsed: filesCollapsed,
      onCollapsedChange: onFilesCollapsedChange,
    }),
    [collapsible, filesCollapsed, onFilesCollapsedChange],
  );

  if (sections === 0) return null;

  return (
    <div
      className="flex h-full min-h-0 w-[min(42%,420px)] min-w-[260px] shrink-0 flex-col border-l border-line-seam bg-layer-canvas"
      data-testid="chat-window-right-column"
    >
      {localThreadIdentity && localThread ? (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-window-thread-pane">
          <ThreadPanel
            key={`${localThread.parentChannelId}:${localThread.parentMessageId}`}
            threadIdentity={localThreadIdentity}
            presentation="side"
            edge="inset"
            onClose={onCloseThread}
            onFocusedMessageConsumed={onFocusedMessageConsumed}
            onOpenProfile={onOpenProfile}
          />
        </div>
      ) : null}
      {channel && showTasks ? (
        <div className={`${localThreadIdentity ? "border-t border-line-seam " : ""}${tasksCollapsed ? "shrink-0" : "flex min-h-0 flex-1 flex-col"}`}>
          <SideCardContext.Provider value={tasksContext}>
            <ChannelTasksPanel key={channel.id} channelId={channel.id} onClose={onCloseTasks} />
          </SideCardContext.Provider>
        </div>
      ) : null}
      {channel && showFiles ? (
        <div className={`${localThreadIdentity || showTasks ? "border-t border-line-seam " : ""}${filesCollapsed ? "shrink-0" : "flex min-h-0 flex-1 flex-col"}`}>
          <SideCardContext.Provider value={filesContext}>
            <ChannelFilesCard key={channel.id} channel={channel} onClose={onCloseFiles} />
          </SideCardContext.Provider>
        </div>
      ) : null}
    </div>
  );
}
