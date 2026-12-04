import { useEffect, useMemo } from "react";
import { LOADING_CHANNEL_AUTHORITY, selectChannelAuthority, useChannelAuthorityStore } from "../store/channelAuthorityStore";
import type { ChannelAuthorityView } from "../store/channelAuthorityStore";
import { requestChannelAuthority } from "../store/channelAuthorityFetch";

/**
 * The one read of the viewer's authority on a channel (Add member, Remove,
 * roles, edit, archive, connect servers...). `loading` until a per-viewer
 * answer has said; while it is, the entries it gates stay hidden (no spinner,
 * no disabled control). A channel shown without it is read once.
 *
 * `channelId` null: nothing to read (a DM has no channel authority; a
 * thread's is its parent channel's, so pass the parent's id).
 */
export function useChannelAuthority(channelId: string | null | undefined): ChannelAuthorityView {
  const authority = useChannelAuthorityStore((state) => selectChannelAuthority(state, channelId));
  const known = authority !== undefined;
  // The channel is on screen and the server has not said yet: ask it (a
  // known one asks nothing; one read in flight per channel).
  useEffect(() => {
    if (!channelId || known) return;
    requestChannelAuthority(channelId);
  }, [channelId, known]);
  return useMemo(
    () => (authority ? { status: "known", ...authority } : LOADING_CHANNEL_AUTHORITY),
    [authority],
  );
}
