import type { DmlessLounge } from "./agentLoungeRequests";
import type { AgentLoungeSummary, Channel } from "./channelStore";

/**
 * A row from any slice the store keeps: channels, DMs, Lounges. Every lookup
 * of a conversation by id goes through this (or `useStoredChannel`): a
 * Lounge is never in `channels`, so `channels.find` by id misses it and the
 * caller takes it for a channel it doesn't know (a Lounge's thread lost its
 * composer that way). tests/storedChannelLookupRatchet.test.ts keeps by-id
 * lookups on the raw list out of the app.
 */
const channelMapCache = new WeakMap<readonly Channel[], Map<string, Channel>>();

function findInChannelSlice(slice: readonly Channel[] | undefined, channelId: string): Channel | undefined {
  if (!slice || slice.length === 0) return undefined;
  let byId = channelMapCache.get(slice);
  if (!byId) {
    byId = new Map();
    for (const channel of slice) byId.set(channel.id, channel);
    channelMapCache.set(slice, byId);
  }
  return byId.get(channelId);
}

export function findStoredChannel(
  state: { channels: Channel[]; dmChannels: Channel[]; loungeChannels?: Channel[] },
  channelId: string | null | undefined,
): Channel | undefined {
  if (!channelId) return undefined;
  return findInChannelSlice(state.channels, channelId)
    ?? findInChannelSlice(state.dmChannels, channelId)
    ?? findInChannelSlice(state.loungeChannels, channelId);
}

/**
 * The agent a conversation is the Lounge of, or null: from the Lounge's own
 * row when the store holds it, else from what the DM list said (GET
 * /channels/dm): the agent DM row that carries it (`lounge.channelId`), or
 * its entry among the Lounges of agents with no DM (`dmlessLounges`). So a
 * Lounge not opened this session (an Activity row, a search hit) still reads
 * as its agent's.
 */
export function findLoungeAgentId(
  state: { channels: Channel[]; dmChannels: Channel[]; loungeChannels?: Channel[]; dmlessLounges?: DmlessLounge[] },
  channelId: string | null | undefined,
): string | null {
  if (!channelId) return null;
  const stored = findStoredChannel(state, channelId)?.loungeAgentId;
  if (stored) return stored;
  const dm = state.dmChannels.find((c) => c.lounge?.channelId === channelId && c.peerType === "agent");
  return dm?.peerId ?? state.dmlessLounges?.find((entry) => entry.lounge.channelId === channelId)?.agentId ?? null;
}

/**
 * What the DM list said of an agent's Lounge: the summary on the agent's DM
 * row, else (no DM with the agent, or a DM row that carries none) the one of
 * its entry among the Lounges of agents with no DM. The DM row's comes first:
 * an agent has one Lounge, and a DM opened since the list was read does not
 * make two of it.
 */
export function findAgentLoungeSummary(
  state: { dmChannels: Channel[]; dmlessLounges?: DmlessLounge[] },
  agentId: string,
): AgentLoungeSummary | undefined {
  return state.dmChannels.find((dm) => dm.peerType === "agent" && dm.peerId === agentId && dm.lounge)?.lounge
    ?? state.dmlessLounges?.find((entry) => entry.agentId === agentId)?.lounge;
}
