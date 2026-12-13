import type { DmlessLounge } from "./agentLoungeRequests";
import type { AgentLoungeSummary, ApiChannel, Channel } from "./channelStore";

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
  return summaryLoungeAgents(state.dmChannels, state.dmlessLounges).get(channelId) ?? null;
}

const NO_DMLESS: DmlessLounge[] = [];
const summaryLoungeCache = new WeakMap<readonly Channel[], WeakMap<readonly DmlessLounge[], Map<string, string>>>();

/**
 * Lounge id -> agent id from what the DM list said (the agent DM rows'
 * summaries, then the DM-less Lounges), built once per pair of lists, so a
 * list's rows look a Lounge up without scanning them.
 */
function summaryLoungeAgents(dmChannels: readonly Channel[], dmlessLounges: readonly DmlessLounge[] = NO_DMLESS): Map<string, string> {
  let byDmless = summaryLoungeCache.get(dmChannels);
  if (!byDmless) {
    byDmless = new WeakMap();
    summaryLoungeCache.set(dmChannels, byDmless);
  }
  let index = byDmless.get(dmlessLounges);
  if (!index) {
    index = new Map();
    for (const entry of dmlessLounges) if (!index.has(entry.lounge.channelId)) index.set(entry.lounge.channelId, entry.agentId);
    // A DM row's summary wins over a DM-less entry for the same Lounge.
    const fromDms = new Map<string, string>();
    for (const dm of dmChannels) {
      if (dm.peerType === "agent" && dm.peerId && dm.lounge?.channelId && !fromDms.has(dm.lounge.channelId)) fromDms.set(dm.lounge.channelId, dm.peerId);
    }
    for (const [loungeId, agentId] of fromDms) index.set(loungeId, agentId);
    byDmless.set(dmlessLounges, index);
  }
  return index;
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

/**
 * GET /channels/:id's answer, when it is one: a channel has an id and a name.
 * Anything else is stored as nothing (a row without a name breaks every place
 * that names it).
 */
export function isChannelAnswer(data: unknown): data is ApiChannel {
  return typeof data === "object" && data !== null
    && "id" in data && typeof data.id === "string"
    && "name" in data && typeof data.name === "string";
}
