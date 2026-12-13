/**
 * The one place that says what a channel is called on screen (#triage:#789,
 * artin's call): an agent's Lounge is "{Name}'s Lounge" (zh "{name} 的会客厅"),
 * with no leading `#`, and never its channel name, which is a reserved slug
 * (`_lounge-<agent>-<id4>`, raft-shared agentLoungeSlug) that does not follow
 * the agent's renames. While the Lounge's agent can't be found it is the bare
 * "Lounge" (会客厅). Any other channel is its name, shown with a `#`.
 *
 * A Lounge is recognised by, in order: the server's word on the payload,
 * `loungeAgent` (ChannelLoungeAgent: whose it is; named by the loaded agent of
 * that id, which follows renames, else by the payload's names, so a Lounge
 * the stores don't hold still shows its title; a null `id`, its agent gone,
 * is the bare "Lounge"); the row's own `loungeAgentId`; the stores' Lounges (the Lounge
 * slice, the agent DM rows' summaries, the Lounges of agents with no DM:
 * findLoungeAgentId); its reserved slug. A pre-slug
 * `<agent>-lounge` name is not one by itself: Lounges were renamed to their
 * slug, and that form is an ordinary name a person may take now, so only the
 * first two say a channel so named is a Lounge.
 *
 * With utils/channelSigil.ts, the only module that puts a `#` before a
 * channel's name (tests/channelDisplayName.guard.test.ts).
 */
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import { isAgentLoungeSlug } from "@botiverse/raft-shared";
import type { ChannelLoungeAgent } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import { useShallow } from "zustand/react/shallow";
import { useAgentStore } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import { findLoungeAgentId } from "../../store/storedChannel";
import { formatLoungeTitle, loungeAgentDisplayName } from "./agentLounge";
import type { loungeTitleFromAgents } from "./agentLounge";
import { channelSigil } from "../../utils/channelSigil";
import { loungeSlugAgent } from "./loungeTargets";

/** A channel as a place that names it knows it: a stored row, or a server-sent ref (id and name). */
export interface ChannelDisplayNameSource {
  id?: string | null;
  name: string;
  loungeAgentId?: string | null;
  /**
   * The server's word that this channel is a Lounge, and whose (a payload's `loungeAgent`): ahead of the stores'
   * lookup. Its names are the fallback: the loaded agent of its `id` names it (a payload isn't resent on a rename).
   */
  loungeAgent?: ChannelLoungeAgent | null;
}

export interface ChannelDisplayName {
  /** The name, without any `#`. */
  text: string;
  /** What a line or a label says: `#name` for a channel, the Lounge's title as it is. */
  label: string;
  /** An agent's Lounge (show its sofa where the place shows icons). */
  isLounge: boolean;
  /** Whether `#` goes before `text` (false for a Lounge). */
  showHash: boolean;
}

type DisplayAgent = Parameters<typeof loungeTitleFromAgents>[2][number] & { name: string };

export interface ChannelDisplayNameDeps {
  formatMessage: IntlShape["formatMessage"];
  /** The agent whose Lounge a channel id is, from the stores (findLoungeAgentId), null for anything else. */
  loungeAgentOf?: (channelId: string) => string | null;
  /** The agents loaded, to name a Lounge by its agent (none: a Lounge known only by its slug is the bare "Lounge"). */
  agents?: readonly DisplayAgent[];
}

const NO_AGENTS: readonly DisplayAgent[] = [];

function lounge(text: string): ChannelDisplayName {
  return { text, label: text, isLounge: true, showHash: false };
}

/**
 * What `channel` is called on screen (see the file's head). Never a Lounge's
 * slug. Its agent is found through loungeDisplayAgent's maps, so a list's rows
 * don't each scan the agents.
 */
export function channelDisplayName(channel: ChannelDisplayNameSource, deps: ChannelDisplayNameDeps): ChannelDisplayName {
  const { formatMessage, agents = NO_AGENTS } = deps;
  // Runtime data may lack a name it is typed to have: nothing to name it by, never a throw.
  const name = channel.name ?? "";
  const named = channel.loungeAgent;
  if (named) {
    if (named.id === null) return lounge(formatLoungeTitle(formatMessage, null));
    const loaded = loungeDisplayAgent(agents, named.id, name);
    return lounge(formatLoungeTitle(formatMessage, loaded ? loungeAgentDisplayName(loaded) : named.displayName || named.name));
  }
  const loungeAgentId = channel.loungeAgentId || (channel.id ? deps.loungeAgentOf?.(channel.id) ?? null : null);
  if (!loungeAgentId && !isAgentLoungeSlug(name)) {
    return { text: name, label: channelSigil(name), isLounge: false, showHash: true };
  }
  const agent = loungeDisplayAgent(agents, loungeAgentId, name) ?? undefined;
  return lounge(formatLoungeTitle(formatMessage, loungeAgentDisplayName(agent)));
}

/** Names a channel (useChannelDisplayName's function, or storelessChannelNamer). */
export type ChannelNamer = (channel: ChannelDisplayNameSource) => ChannelDisplayName;

/** channelDisplayName without the stores (a pure formatter's default): a Lounge known only by its slug reads as the bare "Lounge". */
export function storelessChannelNamer(formatMessage: IntlShape["formatMessage"]): ChannelNamer {
  return (channel) => channelDisplayName(channel, { formatMessage });
}

const NO_CHANNELS: Channel[] = [];

/**
 * channelDisplayName from the stores, for any number of channels (a list's
 * rows): a new function as the Lounges, agent DMs or agents change (not the
 * regular channel list, which holds no Lounge). Each call is map lookups.
 */
export function useChannelDisplayName(): ChannelNamer {
  const { formatMessage } = useIntl();
  const lists = useChannelStore(useShallow((s) => ({ dmChannels: s.dmChannels, loungeChannels: s.loungeChannels, dmlessLounges: s.dmlessLounges })));
  const agents = useAgentStore((s) => s.agents);
  return useCallback((channel: ChannelDisplayNameSource) => channelDisplayName(channel, {
    formatMessage,
    agents,
    loungeAgentOf: (channelId) => findLoungeAgentId({ channels: NO_CHANNELS, ...lists }, channelId),
  }), [agents, formatMessage, lists]);
}

const agentIndexCache = new WeakMap<readonly DisplayAgent[], { byId: Map<string, DisplayAgent>; bySlug: Map<string, DisplayAgent | null> }>();

/**
 * The agent a channel is the Lounge of (by its id, else by its slug), from
 * maps built once per agent list: a list's rows find it without scanning.
 */
export function loungeDisplayAgent(agents: readonly DisplayAgent[], agentId: string | null, name: string): DisplayAgent | null {
  let index = agentIndexCache.get(agents);
  if (!index) {
    index = { byId: new Map(agents.map((agent) => [agent.id, agent])), bySlug: new Map() };
    agentIndexCache.set(agents, index);
  }
  if (agentId) return index.byId.get(agentId) ?? null;
  if (!isAgentLoungeSlug(name)) return null;
  let bySlug = index.bySlug.get(name);
  if (bySlug === undefined) {
    const slugAgentId = loungeSlugAgent(name, agents)?.agentId ?? null;
    bySlug = slugAgentId ? index.byId.get(slugAgentId) ?? null : null;
    index.bySlug.set(name, bySlug);
  }
  return bySlug;
}

/**
 * channelDisplayName for one channel (a row of its own), null for none. It
 * selects that channel's Lounge agent id and that agent's row (map lookups:
 * findLoungeAgentId, loungeDisplayAgent), so another agent's change does not
 * render the row again; a change to that agent's row does.
 */
export function useChannelDisplayNameOf(channel: ChannelDisplayNameSource | null | undefined): ChannelDisplayName | null {
  const { formatMessage } = useIntl();
  const id = channel?.id ?? null;
  const name = channel?.name ?? null;
  const ownAgentId = channel?.loungeAgentId ?? null;
  // The payload's `loungeAgent` says whose Lounge it is ahead of the stores' lookup; that agent's row, when loaded,
  // names it (renames follow). Read by its fields: a new payload object each render is the same name.
  const named = channel?.loungeAgent ?? null;
  const namedId = named ? named.id : undefined;
  const namedName = named?.name ?? null;
  const namedDisplayName = named?.displayName ?? null;
  const loungeAgentId = useChannelStore((s) => (namedId !== undefined ? namedId : ownAgentId ?? findLoungeAgentId(s, id)));
  const agent = useAgentStore((s) => (name === null || namedId === null ? null : loungeDisplayAgent(s.agents, loungeAgentId, name)));
  return useMemo(() => {
    if (name === null) return null;
    const loungeAgent = namedId === undefined ? null : { id: namedId, name: namedName, displayName: namedDisplayName };
    return channelDisplayName({ id, name, loungeAgentId, loungeAgent }, { formatMessage, agents: agent ? [agent] : NO_AGENTS });
  }, [agent, formatMessage, id, loungeAgentId, name, namedDisplayName, namedId, namedName]);
}
