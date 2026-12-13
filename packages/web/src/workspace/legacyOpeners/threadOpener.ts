import type { IntlShape } from "react-intl";

import { isChatNewWindowClick, openThreadInWindowOrWarn } from "../../features/objectWindows";
import { useChannelStore } from "../../store/channelStore";
import { useProfileStore } from "../../store/profileStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useThreadStore } from "../../store/threadStore";
import type { OpenOptions, ThreadObjectRef } from "../openObject";
import { mouseTriggerOf, triggerElementOf } from "./triggerElement";

/**
 * Opens a thread the way a message's thread replies do today
 * (MessageItem handleOpenThreadReplies): ⌘-click (Ctrl-click off macOS) opens
 * it in its own object window where that is on (with the at-most-N toast),
 * stopping the click's propagation; otherwise the side thread opens
 * (threadStore.openThread). A message's thread (`from: "conversation"`,
 * wherever the message is shown) closes a profile covering it first, as
 * MessageItem does; a list's row (Search, Activity, Saved) does not, as they
 * don't.
 *
 * `threadChannelId` goes to openThread as `threadChannelId` (Search's hit
 * does the same); MessageItem's draft hint went as `initialThreadChannelId`,
 * which openThread reads the same way for a message's full ids.
 *
 * Not here, staying with the caller until Phase 2: the side effects a surface
 * adds around today's open (Activity's and Search's detail slot and
 * bookkeeping, a row's onBeforeOpenThread, a read-only projection that never
 * opens windows: pass no trigger there).
 */
export function openThreadLegacy(
  ref: ThreadObjectRef,
  opts: OpenOptions,
  formatMessage: IntlShape["formatMessage"],
): boolean {
  const { channelId, parentMessageId, threadChannelId, focusedMessageId } = ref;
  const click = mouseTriggerOf(opts);
  if (click && isChatNewWindowClick(click)) {
    const parentRouteKind = findStoredChannel(useChannelStore.getState(), channelId)?.type === "dm" ? "dm" : "channel";
    const opened = openThreadInWindowOrWarn(channelId, parentMessageId, {
      from: triggerElementOf(opts),
      threadChannelId,
      focusedMessageId,
      parentRouteKind,
    }, formatMessage);
    if (opened !== "disabled") {
      click.stopPropagation();
      return true;
    }
  }
  if (opts.from === "conversation") useProfileStore.getState().closeProfile();
  void useThreadStore.getState().openThread({
    parentChannelId: channelId,
    parentMessageId,
    threadChannelId,
    focusedMessageId,
  });
  return true;
}
