import { isFinalNotFound, isReplayedMessageNotFound, reportMessageNotFound } from "../utils/messageNotFoundTrace";
import type { MessageNotFoundLocation } from "../utils/messageNotFoundTrace";

/**
 * A channel opened around a message (`?msg=`, a jump: messageStore's
 * loadMessageContext) whose context read failed: whether it is a final
 * not-found (not a failed read, not a target behind the window), whether the
 * app replayed the address by itself, and its one report.
 *
 * An address the app knows it replayed by itself (reload, restored tab,
 * desktop resume, Back/Forward, server switch): nobody asked for this message
 * just now, so the channel opens at the latest messages with no toast (bug
 * #555). An open it can't tell (`other`) keeps the toast; a landed link is a
 * person's (external_link), never a replay.
 *
 * `report(shown, superseded)`: superseded defaults to the context read's
 * window having moved on (`owned` false). After the fallback page, the
 * caller says shown only when the window it would be told in is still its own.
 */
export function chatWindowNotFound({ messageId, error, hiddenTarget, owned, prefetched, location }: {
  messageId: string;
  error: unknown;
  hiddenTarget: boolean;
  owned: boolean;
  prefetched: boolean;
  location: MessageNotFoundLocation;
}): { notFound: boolean; replayed: boolean; report: (shown: boolean, superseded?: boolean) => void } {
  const notFound = isFinalNotFound(error) && !hiddenTarget;
  const replayed = notFound && isReplayedMessageNotFound(messageId, location);
  const report = (shown: boolean, superseded = !owned) => {
    if (notFound) reportMessageNotFound({ surface: "chat_window", messageId, error, shown, superseded, prefetched, location });
  };
  return { notFound, replayed, report };
}

/**
 * The latest page the not-found's fallback read holds the message after all
 * (the context read raced it, or answered for another conversation): it is
 * there, so the window shows it and nobody is told it is missing
 * (#triage:#713). Only a page that landed for this read (`landed`): a failed
 * read leaves the cached bucket, which can still hold a message now gone.
 */
export function landedPageHoldsMessage(landed: boolean, messages: readonly { id: string }[] | undefined, messageId: string): boolean {
  return landed && !!messages?.some((message) => message.id === messageId);
}
