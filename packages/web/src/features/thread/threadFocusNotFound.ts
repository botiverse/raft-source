import type { IntlShape } from "react-intl";
import api from "../../api/client";
import { showToast } from "../../components/toastBridge";
import { useMessageStore } from "../../store/messageStore";
import { isAddressReplayMessageNotFound, isFinalNotFound, isReplayedMessageNotFound, reportMessageNotFound } from "../../utils/messageNotFoundTrace";
import type { MessageNotFoundLocation } from "../../utils/messageNotFoundTrace";
import { traceIdFromError } from "../../utils/requestTraceId";

/**
 * `messageId` is a message of `parentChannelId` itself, not a reply of any of
 * its threads: in the channel's loaded window, or so its context read scoped
 * to the channel answers (the read a `?msg=` of the channel makes; a miss there
 * looks like any other, #triage:#713). Unsure (the read failed): false.
 */
export async function isParentChannelMessage(messageId: string, parentChannelId: string): Promise<boolean> {
  if (useMessageStore.getState().channelMessages[parentChannelId]?.some((message) => message.id === messageId)) return true;
  try {
    const { data } = await api.get(`/messages/context/${messageId}`, { params: { channelId: parentChannelId, before: 0, after: 0 } });
    const targetId = typeof data?.targetMessageId === "string" ? data.targetMessageId : messageId;
    const messages: unknown = data?.messages;
    return Array.isArray(messages) && messages.some((message: { id?: unknown; channelId?: unknown } | null) => message?.id === targetId && message?.channelId === parentChannelId);
  } catch {
    return false;
  }
}

/**
 * A thread opened on a reply it doesn't have (`error`: the context read's
 * 4xx; none for a 200 without it): reports it, and says "Message not found"
 * unless nobody asked for it just now. `isCurrent` says the open is still the
 * one on screen, for its viewer and server state.
 */
export function tellThreadFocusNotFound({ messageId, parentChannelId, error, prefetched, location, formatMessage, isCurrent }: {
  messageId: string | null;
  parentChannelId: string | null;
  error?: unknown;
  prefetched: boolean;
  location: MessageNotFoundLocation;
  formatMessage: IntlShape["formatMessage"];
  isCurrent: () => boolean;
}): void {
  const tell = (shown: boolean, superseded?: boolean) => {
    reportMessageNotFound({ surface: "thread_focus", messageId, shown, prefetched, location, ...(superseded ? { superseded } : {}), ...(error !== undefined ? { error } : {}) });
    const traceId = error !== undefined ? traceIdFromError(error) : null;
    // Not behind the window (the route says so with history_limited): the
    // reply is not there, or not for this reader.
    if (shown) {
      showToast({
        title: formatMessage({ id: "message.chatPanel.messageNotFound" }),
        description: formatMessage({ id: "message.chatPanel.messageNotFoundHint" }),
        type: "warning",
        ...(traceId ? { data: { traceId } } : {}),
      });
    }
  };
  // An address the app knows it replayed by itself (reload, restored tab,
  // desktop resume, Back/Forward, server switch): nobody asked for this
  // reply just now, so the thread opens at its latest replies without a
  // word (bug #555). An open it can't tell (`other`) keeps the toast.
  if (isReplayedMessageNotFound(messageId, location)) {
    tell(false);
  } else if (messageId && parentChannelId && error !== undefined && isFinalNotFound(error) && isAddressReplayMessageNotFound(messageId, location)) {
    // An address the app wrote and replayed (`other`) can name the parent
    // channel's own message beside its thread: the channel's `msg`, kept
    // for when the thread closes, which the URL's sync can't tell from a
    // reply until the channel's window holds it (a restore, a window
    // elsewhere). The thread's read answers it `wrong_channel`; the
    // channel's own read says whether it is right there, and then nobody
    // is told it is missing (#triage:#713). A person's open is told as is.
    // An answer after the panel moved on, or for an earlier viewer or
    // server state (as every other answer of the open), tells nobody.
    void isParentChannelMessage(messageId, parentChannelId).then((own) => {
      if (!isCurrent()) tell(false, true);
      else tell(!own);
    });
  } else {
    tell(true);
  }
}
