import { useCallback } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { MessageSquareCheck, MessageSquareDot } from "lucide-react";
import { useMessageStore } from "../../store/messageStore";
import { useScopeMarkedUnread } from "../../store/markedUnreadStore";
import { useParentThreadUnread } from "../../hooks/useParentThreadUnread";
import { useAgentLoungeUnread } from "../agent/agentLounge";
import type { LoungeUnread, LoungeUnreadSource } from "../agent/agentLounge";
import { ContextMenuItem, ContextMenuItemLabel } from "@botiverse/raft-ui";

/** A Lounge has something to read: unread, or a mention (which its row shows without a count). */
const loungeHasUnread = ({ unread, mentioned }: LoungeUnread) => unread > 0 || mentioned;

/**
 * A row menu's Mark as read / Mark as unread. `alsoReadChannelId`: the other
 * conversation an agent's row stands for (Agent Lounge v0: its DM and its
 * Lounge): its unread counts toward "unread" and Mark as read clears it too;
 * Mark as unread marks only `channelId`.
 *
 * A Lounge, as the conversation itself (`lounge`) or as the other one
 * (`alsoLounge`), is unread as its row shows it (useAgentLoungeUnread: the
 * threads followed there, a mention included), never by its channel's own
 * count, and is read with those threads. The Lounge itself has no Mark as
 * unread (what is unread there is a thread): with nothing unread the item
 * draws nothing, nor `trailing`, the divider after it.
 */
export function SidebarReadToggleMenuItem({
  channelId,
  hasUnread = false,
  onDone,
  includeThreads = false,
  lounge,
  alsoReadChannelId,
  alsoLounge,
  trailing = null,
  onChoose,
}: {
  channelId: string;
  /** Whether a channel or a DM has unread, read when the menu opens; a Lounge's comes from `lounge`. */
  hasUnread?: boolean;
  onDone: () => void;
  includeThreads?: boolean;
  lounge?: LoungeUnreadSource;
  alsoReadChannelId?: string;
  alsoLounge?: LoungeUnreadSource;
  trailing?: ReactNode;
  /** Told which it was before it acts (`read` includes Mark all as read): the sidebar's sidebar_action_selected. */
  onChoose?: (read: boolean) => void;
}) {
  const { formatMessage } = useIntl();
  const markRead = useMessageStore((s) => s.markRead);
  const markConversationRead = useMessageStore((s) => s.markConversationRead);
  const withThreads = includeThreads || lounge !== undefined;
  const threadUnread = useParentThreadUnread(withThreads ? channelId : null);
  // Marked unread with no count reads as unread: Mark as Read clears the mark.
  const markedUnread = useScopeMarkedUnread(channelId);
  const loungeUnread = useAgentLoungeUnread(lounge);
  const alsoLoungeUnread = useAgentLoungeUnread(alsoLounge);
  const alsoChannelUnread = useMessageStore((s) => (alsoReadChannelId && !alsoLounge ? (s.unreadCounts[alsoReadChannelId] || 0) > 0 || s.mentionFlags[alsoReadChannelId] === true : false));
  const alsoMarkedUnread = useScopeMarkedUnread(alsoReadChannelId);
  const ownUnread = lounge ? loungeHasUnread(loungeUnread) : hasUnread;
  const alsoUnread = alsoLounge ? loungeHasUnread(alsoLoungeUnread) : alsoChannelUnread;
  const anyUnread = ownUnread || markedUnread || threadUnread.count > 0 || alsoUnread || alsoMarkedUnread;
  const markUnread = useMessageStore((s) => s.markUnread);
  const alsoWithThreads = alsoLounge !== undefined;
  const toggleRead = useCallback(() => {
    onChoose?.(anyUnread);
    onDone();
    const reload = () => {
      void useMessageStore.getState().loadUnreadCounts();
    };
    if (anyUnread && alsoReadChannelId) {
      void (alsoWithThreads ? markConversationRead(alsoReadChannelId) : markRead(alsoReadChannelId)).catch(reload);
    }
    const action = anyUnread
      ? (withThreads ? markConversationRead(channelId) : markRead(channelId))
      : markUnread(channelId);
    void action.catch(reload);
  }, [channelId, alsoReadChannelId, alsoWithThreads, anyUnread, withThreads, markConversationRead, markRead, markUnread, onChoose, onDone]);
  if (!anyUnread && lounge) return null;
  return (
    <>
      <ContextMenuItem onClick={toggleRead}>
        {anyUnread ? <MessageSquareCheck /> : <MessageSquareDot />}
        <ContextMenuItemLabel>
          {anyUnread
            ? formatMessage({ id: withThreads ? "layout.sidebar.markAllAsRead" : "layout.sidebar.markAsRead" })
            : formatMessage({ id: "layout.sidebar.markAsUnread" })}
        </ContextMenuItemLabel>
      </ContextMenuItem>
      {trailing}
    </>
  );
}
