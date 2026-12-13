// What a "To answer" row and its menu (ToAnswerRowMenu) act on: where its card
// opens in Activity's detail slot, whether its card may be closed from the
// row, its message's link, and its conversation's window.
import type { IntlShape } from "react-intl";
import type { ToAnswerItem } from "@botiverse/raft-shared";

import { openChatInWindowOrWarn, openThreadInWindowOrWarn } from "../objectWindows";
import type { OpenChatWindowResult } from "../objectWindows";
import { buildMessagePermalink } from "../../hooks/useAppNavigate";
import { taskObjectRef } from "../../components/task/openTaskObject";
import { releaseAutoRead } from "../../store/autoReadHold";
import { useSearchContentStore } from "../../store/searchContentStore";
import type { SearchContentSlot } from "../../store/searchContentStore";
import { useThreadStore } from "../../store/threadStore";
import { noteMessageOpenIntent } from "../../utils/messageNotFoundTrace";
import type { MessagePlace } from "../../utils/messagePlace";
import { openObject } from "../../workspace/openObject";

/**
 * Where the card's message is, from what its row carries: a thread reply in
 * its thread (the row names its parent), a DM or channel message in place.
 * Null for a task's conversation, whose task the row doesn't name, and a
 * thread whose parent it doesn't: those are asked of the server
 * (resolveMessagePlace).
 */
export function toAnswerItemPlace(item: ToAnswerItem): MessagePlace | null {
  const { conversation, messageId } = item;
  if (conversation.type === "thread") {
    if (!conversation.parent || !conversation.parentMessageId) return null;
    return {
      kind: "thread",
      parentChannelId: conversation.parent.id,
      parentMessageId: conversation.parentMessageId,
      parentRouteKind: conversation.parent.type === "dm" ? "dm" : "channel",
      messageId,
    };
  }
  if (conversation.type === "task") return null;
  if (conversation.type === "dm") return { kind: "dm", channelId: conversation.id, messageId };
  return { kind: "channel", channelId: conversation.id, messageId };
}

/**
 * Opens the card's place in Activity's detail slot, as an ordinary Activity
 * row opens its conversation (useThreadsInboxOpen's `handleOpen`): beside the
 * list on desktop, a page pushed in place of it on a phone, at the card.
 * A thread opens as the thread itself, a task's conversation as its task.
 * `threadChannelId`: the thread's own conversation (the row's). Returns the
 * slot opened.
 */
export function openToAnswerPlaceInActivity(place: MessagePlace, threadChannelId: string): SearchContentSlot {
  const openContentSlot = useSearchContentStore.getState().open;
  // Picking any row ends a hold on the reopened one without reading it.
  releaseAutoRead({ read: false });
  // The person's pick asks for the slot's message, as an ordinary row's does (#555).
  if (place.messageId) noteMessageOpenIntent(place.messageId, "activity");
  let slot: SearchContentSlot;
  switch (place.kind) {
    case "thread":
      void useThreadStore.getState().openThread({
        parentChannelId: place.parentChannelId,
        parentMessageId: place.parentMessageId,
        focusedMessageId: place.messageId,
        initialThreadChannelId: threadChannelId,
      });
      slot = { kind: "thread", id: threadChannelId, messageId: place.messageId };
      break;
    case "task":
      // Swapping what is open drops a col-4 thread of the previous conversation.
      useThreadStore.getState().closeThread();
      openObject(taskObjectRef({
        taskId: place.taskId,
        channelId: place.parentChannelId,
        conversationChannelId: place.conversationChannelId,
        focusedMessageId: place.messageId,
      }), { from: "list", list: "activity" });
      slot = { kind: "task", id: place.taskId };
      break;
    default:
      useThreadStore.getState().closeThread();
      slot = { kind: place.kind, id: place.channelId, messageId: place.messageId };
  }
  openContentSlot(slot);
  return slot;
}

/**
 * Whether the viewer may close the card from its row. A listed card is one
 * that still waits and that the viewer may answer (shared toAnswer.ts), and a
 * question card (`question:ask`: the kinds `question` and `confirm`) that
 * still waits is one whose answerer may close it (the server's
 * `answererCanClose`, actionCardExpiry.ts). A request card can't be closed.
 * The server checks again as it closes.
 */
export function canCloseToAnswerItem(item: ToAnswerItem): boolean {
  return item.kind === "question" || item.kind === "confirm";
}

/** The card's message permalink, as a message's Copy link builds it: a thread reply's in its parent with the thread open. */
export function toAnswerMessageLink(serverSlug: string, item: ToAnswerItem): string {
  const { conversation } = item;
  if (conversation.type === "thread" && conversation.parent && conversation.parentMessageId) {
    return buildMessagePermalink(serverSlug, conversation.parent.id, item.messageId, {
      routeKind: conversation.parent.type === "dm" ? "dm" : "channel",
      threadParentMessageId: conversation.parentMessageId,
    });
  }
  // A task's own conversation: its link opens the task over its channel (useTaskConversationRedirect).
  return buildMessagePermalink(serverSlug, conversation.id, item.messageId, {
    routeKind: conversation.type === "dm" ? "dm" : "channel",
  });
}

/** Whether the card's conversation opens in a chat or thread window (a task's has none, as its Activity row's). */
export function canOpenToAnswerItemInWindow(item: ToAnswerItem): boolean {
  const { conversation } = item;
  if (conversation.type === "task") return false;
  if (conversation.type === "thread") return Boolean(conversation.parent && conversation.parentMessageId);
  return true;
}

/** Opens (or raises) the card's conversation in its own window, at the card. */
export function openToAnswerItemInWindow(
  item: ToAnswerItem,
  from: Element | null,
  formatMessage: IntlShape["formatMessage"],
): OpenChatWindowResult {
  if (!canOpenToAnswerItemInWindow(item)) return "disabled";
  const { conversation } = item;
  if (conversation.type === "thread" && conversation.parent && conversation.parentMessageId) {
    return openThreadInWindowOrWarn(conversation.parent.id, conversation.parentMessageId, {
      from,
      threadChannelId: conversation.id,
      focusedMessageId: item.messageId,
      parentRouteKind: conversation.parent.type === "dm" ? "dm" : "channel",
    }, formatMessage);
  }
  return openChatInWindowOrWarn(conversation.id, { from }, formatMessage);
}
