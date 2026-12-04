import { useEffect, useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useChannelStore } from "../store/channelStore";
import { useServerStore } from "../store/serverStore";
import { findStoredChannel } from "../store/storedChannel";
import { movePageLanding } from "../utils/pageLanding";
import { openMessagePlace, subConversationPlace } from "../utils/messagePlace";
import type { ConversationIdentity } from "../utils/messagePlace";
import { useAppNavigate } from "./useAppNavigate";

/**
 * `/channel/<task or thread conversation>[?msg=…]` is no page of its own:
 * opening a task sub-conversation showed bare `#task-…` with a broken Join,
 * and opening a thread sub-conversation showed bare `#thread-…` and offered
 * nested threads (#wg-rbac:#105, dm:@Warden:#1). Once the channel route knows
 * the conversation is a task or thread (its row from the fetch the route makes
 * anyway), it redirects in place to the parent channel with the task dialog or
 * thread panel open at `msg`.
 *
 * True while it redirects: the route shows its loading state, not the page.
 */
export function useTaskConversationRedirect(channelId: string | undefined): boolean {
  const row = useChannelStore((s) => findStoredChannel(s, channelId)) as ConversationIdentity | undefined;
  const { pathname, search } = useLocation();
  const nav = useAppNavigate();
  const slug = useServerStore((s) => s.current?.slug);
  const messageId = new URLSearchParams(search).get("msg");
  const type = row?.type ?? null;
  const parentChannelId = row?.parentChannelId ?? null;
  const parentMessageId = row?.parentMessageId ?? null;
  const taskId = row?.taskId ?? null;
  const place = useMemo(
    // oxlint-disable-next-line react-doctor/no-event-handler -- No handler sees this: the conversation's row arriving (the route's own fetch) is the event, on a page opened from a link.
    () => (channelId ? subConversationPlace(channelId, { type, parentChannelId, parentMessageId, taskId }, messageId) : null),
    [channelId, type, parentChannelId, parentMessageId, taskId, messageId],
  );

  useEffect(() => {
    if (!place || (place.kind !== "task" && place.kind !== "thread")) return;
    // The landed link keeps its open-in-app offer on the target route, as the
    // root redirect keeps it (`/s/<slug>` to its first channel).
    movePageLanding(pathname, `${slug ? `/s/${slug}` : ""}/${place.parentRouteKind}/${place.parentChannelId}`);
    openMessagePlace(place, nav, { replace: true });
  }, [place, nav, pathname, slug]);

  return place != null;
}
