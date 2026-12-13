import type { useAppNavigate } from "../../hooks/useAppNavigate";
import { useChannelStore } from "../../store/channelStore";
import { useProfileStore } from "../../store/profileStore";
import { findStoredChannel } from "../../store/storedChannel";
import { requestChannelDetails } from "../channelDetailsRequest";
import type { PanelObjectRef } from "../openObject";

export type PanelOpenerNav = Pick<ReturnType<typeof useAppNavigate>, "toChannel" | "toDm">;

/**
 * Opens a channel's panel the way it opens today:
 *
 * - `tasks`, `files`: the channel with that card open, `?chatTab=` (as an
 *   action card's task ref and a legacy task's `toChannelTasks` do:
 *   `nav.toChannel(channelId, { chatTab })`).
 * - `memberDetails`: the member's profile panel, as the channel's member list
 *   opens it (ChannelMembers): a person's with the channel, an agent's
 *   without; a Computer's as everywhere else. Priming the profile cache from
 *   the member row, and closing the channel's details first, stay the
 *   caller's: they need the row and the panel's own state.
 * - `channelDetails`: the conversation with its details open, as its
 *   header's details button opens them. Their open state is ChatPanel's own,
 *   so the opener navigates to the conversation (a DM at its own address, as
 *   the thread opener tells them apart) and, once that navigation has
 *   happened, leaves a request (channelDetailsRequest) the ChatPanel showing
 *   it there takes: it runs its own openOverflow. A page whose conversation
 *   has no details takes none: the request is dropped with the next address.
 */
export function openPanelLegacy(ref: PanelObjectRef, nav: PanelOpenerNav): boolean {
  switch (ref.panel) {
    case "tasks":
    case "files":
      nav.toChannel(ref.channelId, { chatTab: ref.panel });
      return true;
    case "memberDetails": {
      const { openProfile } = useProfileStore.getState();
      if (ref.memberType === "human") openProfile("human", ref.memberId, { channelId: ref.channelId });
      else openProfile(ref.memberType, ref.memberId);
      return true;
    }
    case "channelDetails": {
      const { channelId } = ref;
      const onNavigated = () => requestChannelDetails(channelId);
      if (findStoredChannel(useChannelStore.getState(), channelId)?.type === "dm") nav.toDm(channelId, { onNavigated });
      else nav.toChannel(channelId, { onNavigated });
      return true;
    }
  }
}
