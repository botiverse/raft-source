import { useState } from "react";

/**
 * True once the composer text in this channel has been edited to contain an
 * "@", so the channel members load as soon as someone starts a mention
 * instead of waiting for the deferred secondary loads (first message page,
 * join idle). A private or joint channel's @ list comes only from its roster,
 * so until it arrives the picker has nothing to show (Hands f157b679).
 *
 * Latched per channel (React's adjust-state-during-render pattern): clearing
 * the text after a send must not turn the members fetch, and with it the
 * roster's socket listener, back off. Only a change of the text within a
 * channel latches: after a channel switch the text still holds the previous
 * channel's draft until this channel's own draft is restored, and that text
 * must not start this channel's fetch. A draft restored after a switch that
 * holds an "@" does latch; one seeded at mount waits for an edit.
 */
export function useMentionStartedLatch(channelId: string, text: string): boolean {
  const [seen, setSeen] = useState({ channelId, text });
  const [latchedChannelId, setLatchedChannelId] = useState<string | null>(null);

  if (seen.channelId !== channelId) {
    setSeen({ channelId, text });
  } else if (seen.text !== text) {
    setSeen({ channelId, text });
    if (channelId && latchedChannelId !== channelId && text.includes("@")) setLatchedChannelId(channelId);
  }

  return Boolean(channelId) && latchedChannelId === channelId;
}
