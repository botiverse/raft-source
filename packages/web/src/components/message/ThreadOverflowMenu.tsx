import { useCallback, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import {
  EllipsisVertical,
  List,
  MapPin,
  MessageSquareDot,
  Search,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PanelAction,
} from "@botiverse/raft-ui";
import { FollowThreadIcon, OpenInNewWindowIcon, UnfollowThreadIcon } from "@botiverse/ricons";
import { useOpenThreadMarkUnread } from "./threadUnreadHold";
import { useThreadFollowCommand } from "./threadFollowCommand";
import type { ConversationFollowCommand } from "./threadFollowCommand";
import Tooltip from "../ui/Tooltip";

/**
 * Thread topbar vertical-ellipsis action menu.
 *
 * A Thread only has a few immediate commands, so a full settings drawer is
 * too heavy. Raft UI's DropdownMenu supplies the correct command-menu
 * semantics (focus management, arrow-key navigation, Escape and outside
 * dismissal); PopSelect would incorrectly imply a selected value. Structural
 * Back / Close stay in the header. Mark as Unread is the thread's Activity
 * row's own (inboxRowActions): the thread shows unread in its channel and in
 * Activity, and stays open and unread while the person is in it
 * (threadUnreadHold). A thread the person doesn't follow has none, as its
 * Activity row has none. Rows whose identity anchor is missing are omitted.
 *
 * Order (menu order v4, cindyz 2026-11-22): Follow / Unfollow and Mark as
 * Unread; then Search, Timeline, View in Channel and the head's folded
 * Following agents; then the caller's trailing items (Move Left / Move Right
 * for a thread, Delete Task for a task), which bring their own separator.
 *
 * Task v2: the task dialog reuses this menu (`subject="task"`), so its rows
 * sit in the same order, with the same icons and behaviour, for a task
 * conversation as for a thread: Follow / Unfollow Task, Search in Task, View
 * in Channel. A task has no Mark as Unread, so its Follow shares the next
 * group rather than standing alone above a divider. Focus Mode is not in this menu: it is the header's own
 * button (the row's Expand, RowExpandAction), as every expand-type action is. A task
 * conversation has no parent message, so the caller supplies its follow
 * command (`follow`), and View in Channel is anchored by the task instead.
 */
export type { ConversationFollowCommand };

/** What the thread header records of its ⋯ (conversation_header_action_selected): the menu opening, then each item. */
export type ThreadOverflowEntry = "open_menu" | "search" | "open_timeline" | "view_in_channel" | "mark_unread" | "follow" | "unfollow";

export interface ThreadOverflowMenuProps {
  /** "task": the task dialog's menu (task labels, `task-overflow-*` test ids). */
  subject?: "thread" | "task";
  /** The thread's own channel id — anchors unfollow. */
  threadChannelId: string | null;
  /** Parent message id — anchors follow/unfollow and View in Channel (a
   *  task's View in Channel is anchored by the task: the caller decides). */
  parentMessageId: string | null;
  /** Replaces the thread follow command (a task conversation's follow). */
  follow?: ConversationFollowCommand;
  viewInChannelLabel?: string;
  onViewInChannel?: () => void;
  onSearch?: () => void;
  /** The thread's outline as a list (ConversationOutline), where the thread has one; it opens under this menu's button. */
  onTimeline?: (trigger: HTMLElement | null) => void;
  /** The head's own actions that didn't fit it (#189 rule 6), last of the conversation's group. */
  foldedItems?: ReactNode;
  /** After the thread's commands: Move Left / Move Right (#189 rule 7). */
  trailingItems?: ReactNode;
  /** Opens this thread in a standalone Desktop object window and closes the side thread. */
  onOpenInNewWindow?: () => void;
  /** Told of the menu opening and of each of its own items chosen, before the item acts (the thread header's tracking). */
  onEntry?: (entry: ThreadOverflowEntry) => void;
}

export default function ThreadOverflowMenu({
  subject = "thread",
  threadChannelId,
  parentMessageId,
  follow,
  viewInChannelLabel,
  onViewInChannel,
  onSearch,
  onTimeline,
  foldedItems,
  trailingItems,
  onOpenInNewWindow,
  onEntry,
}: ThreadOverflowMenuProps) {
  const { formatMessage } = useIntl();
  const thread = useMemo(() => ({ threadChannelId, parentMessageId }), [threadChannelId, parentMessageId]);
  // The thread's messages' menus in the panel share this command
  // (threadFollowCommand), as they share Mark as Unread.
  const threadFollowCommand = useThreadFollowCommand(thread);
  const markUnread = useOpenThreadMarkUnread(subject === "thread" ? thread : null);
  const task = subject === "task";
  const testIdPrefix = task ? "task-overflow" : "thread-overflow";
  const menuLabel = formatMessage({ id: task ? "task.modal.overflow.open" : "message.threadPanel.overflow.open" });
  const followCommand: ConversationFollowCommand | null = follow ?? threadFollowCommand;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const showViewInChannel = Boolean((parentMessageId || task) && onViewInChannel);
  const hasConversationItems = Boolean(onSearch || onTimeline || showViewInChannel || foldedItems);
  const openTimeline = useCallback(() => {
    onEntry?.("open_timeline");
    onTimeline?.(triggerRef.current);
  }, [onEntry, onTimeline]);
  const handleOpenChange = useCallback((open: boolean) => {
    if (open) onEntry?.("open_menu");
  }, [onEntry]);
  const handleSearch = useCallback(() => {
    onEntry?.("search");
    onSearch?.();
  }, [onEntry, onSearch]);
  const handleViewInChannel = useCallback(() => {
    onEntry?.("view_in_channel");
    onViewInChannel?.();
  }, [onEntry, onViewInChannel]);
  const handleMarkUnread = useCallback(() => {
    onEntry?.("mark_unread");
    markUnread?.();
  }, [markUnread, onEntry]);
  const handleFollowAction = useCallback(() => {
    if (!followCommand) return;
    onEntry?.(followCommand.followed ? "unfollow" : "follow");
    followCommand.onFollowAction();
  }, [followCommand, onEntry]);
  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <Tooltip content={menuLabel}>
        <DropdownMenuTrigger
          render={(
            <PanelAction
              ref={triggerRef}
              aria-label={menuLabel}
              data-testid={`${testIdPrefix}-trigger`}
            >
              <EllipsisVertical />
            </PanelAction>
          )}
        />
      </Tooltip>
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={4}
        aria-label={menuLabel}
        data-testid={`${testIdPrefix}-menu`}
      >
        {followCommand && (
          <DropdownMenuItem
            onClick={handleFollowAction}
            disabled={followCommand.disabled}
            data-testid={`${testIdPrefix}-follow-action`}
          >
            {followCommand.followed ? <UnfollowThreadIcon /> : <FollowThreadIcon />}
            {formatMessage({
              id: task
                ? followCommand.followed ? "task.follow.unfollow" : "task.follow.follow"
                : followCommand.followed ? "message.messageItem.unfollowThread" : "message.messageItem.followThread",
            })}
          </DropdownMenuItem>
        )}
        {markUnread && (
          <DropdownMenuItem onClick={handleMarkUnread} data-testid="thread-overflow-mark-unread">
            <MessageSquareDot />
            {formatMessage({ id: "thread.contextMenu.markAsUnread" })}
          </DropdownMenuItem>
        )}
        {!task && (followCommand || markUnread) && hasConversationItems ? <DropdownMenuSeparator /> : null}
        {onSearch && (
          <DropdownMenuItem onClick={handleSearch} data-testid={`${testIdPrefix}-search`}>
            <Search />
            {formatMessage({ id: task ? "task.modal.overflow.search" : "message.threadPanel.searchInThread" })}
          </DropdownMenuItem>
        )}
        {onTimeline && (
          <DropdownMenuItem onClick={openTimeline} data-testid={`${testIdPrefix}-timeline`}>
            <List />
            {formatMessage({ id: "message.outline.listTitle" })}
          </DropdownMenuItem>
        )}
        {showViewInChannel && (
          <DropdownMenuItem
            onClick={handleViewInChannel}
            data-testid={`${testIdPrefix}-view-in-channel`}
          >
            <MapPin />
            {viewInChannelLabel}
          </DropdownMenuItem>
        )}
        {foldedItems}
        {onOpenInNewWindow ? (
          <>
            {(followCommand || markUnread || hasConversationItems) ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              onClick={onOpenInNewWindow}
              data-testid={`${testIdPrefix}-open-in-new-window`}
            >
              <OpenInNewWindowIcon />
              {formatMessage({ id: "objectWindow.openInNewWindow" })}
            </DropdownMenuItem>
          </>
        ) : null}
        {trailingItems}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
