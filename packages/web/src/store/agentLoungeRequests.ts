import { isAxiosError } from "axios";
import type { AgentLoungeSummary, ApiChannel } from "./channelStore";
import { DM_LIST_PARAMS } from "./dmListQuery";

/** GET /channels/dm's request config: the DMs and the Lounges of agents with no DM (dmListQuery; readDmListAnswer reads the answer). */
export const DM_LIST_REQUEST = { params: DM_LIST_PARAMS };

/** GET /agents/:id/lounge's refusal while the agent has no Lounge (or the reader can't see it). */
export function isAgentLoungeNotFound(error: unknown): boolean {
  // refusal-ok: status only: any 404 reads as no lounge here (none yet, the flag off, the agent gone,
  // or a server older than the route); agent_lounge_not_found only names the first.
  return isAxiosError(error) && error.response?.status === 404;
}

/**
 * The row of a GET / POST /agents/:id/lounge answer: the answer's own
 * `joined` / `canPost` / `listed` win over the row's, and it is always the
 * agent's Lounge, even from a server that left `loungeAgentId` off it.
 */
export function loungeAnswerChannel(agentId: string, data: unknown): ApiChannel {
  const payload = data as { channel: ApiChannel; joined?: boolean; canPost?: boolean; listed?: boolean };
  return {
    ...payload.channel,
    loungeAgentId: payload.channel.loungeAgentId ?? agentId,
    ...(typeof payload.joined === "boolean" ? { joined: payload.joined } : {}),
    ...(typeof payload.canPost === "boolean" ? { canPost: payload.canPost } : {}),
    ...(typeof payload.listed === "boolean" ? { listed: payload.listed } : {}),
  };
}

/** One request per key at a time: a caller while one runs shares its promise. */
export function singleFlight<T>(inFlight: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = run().finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

/**
 * A Lounge the sidebar lists for a person who has no DM with its agent (the
 * `lounges` of GET /channels/dm?include=lounges): the agent, named as a DM
 * row names its peer, and its Lounge's summary, the one an agent DM row
 * carries. Never a DM: there is no channel between the two, and none is made
 * up for it. Only what the web reads of an entry is kept.
 */
export interface DmlessLounge {
  agentId: string;
  peerName: string;
  peerDisplayName: string | null;
  peerAvatarUrl: string | null;
  lounge: AgentLoungeSummary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);

/** One entry of `lounges`, or null for one that names no agent or no Lounge. */
function readDmlessLounge(value: unknown): DmlessLounge | null {
  if (!isRecord(value) || !isRecord(value.lounge)) return null;
  const agentId = text(value.agentId);
  const channelId = text(value.lounge.channelId);
  if (!agentId || !channelId) return null;
  return {
    agentId,
    peerName: text(value.peerName) ?? "",
    peerDisplayName: text(value.peerDisplayName),
    peerAvatarUrl: text(value.peerAvatarUrl),
    lounge: {
      channelId,
      joined: value.lounge.joined === true,
      ...(typeof value.lounge.listed === "boolean" ? { listed: value.lounge.listed } : {}),
      unreadCount: count(value.lounge.unreadCount),
      mentionCount: count(value.lounge.mentionCount),
    },
  };
}

/**
 * A GET /channels/dm answer, in either shape. The object asked for with
 * `include=lounges` (`{ dms, lounges }`): its DMs and its Lounges of agents
 * with no DM, every one the server lists for this person (none for a Guest).
 * The bare array of DMs an older server answers, which ignores the
 * parameter: `lounges` is null, it named none. An entry that names no agent
 * or no Lounge is left out; anything else reads as nothing.
 */
export function readDmListAnswer(data: unknown): { dms: ApiChannel[]; lounges: DmlessLounge[] | null } {
  if (Array.isArray(data)) return { dms: data as ApiChannel[], lounges: null };
  if (!isRecord(data)) return { dms: [], lounges: null };
  return {
    dms: Array.isArray(data.dms) ? data.dms as ApiChannel[] : [],
    // No `lounges` list in the answer: it says nothing of them (as the bare array), so nothing is unlisted by it.
    lounges: Array.isArray(data.lounges) ? data.lounges.flatMap((entry) => readDmlessLounge(entry) ?? []) : null,
  };
}
