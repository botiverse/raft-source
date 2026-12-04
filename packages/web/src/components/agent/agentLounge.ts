/**
 * Agent Lounge v0 (zh 会客厅, #proj-chat:30a58e4d): the one public
 * conversation per agent where the server's members talk with that agent.
 * On the wire it is a public channel with a reserved slug
 * (`_lounge-<agent>-<id4>`, fixed at creation) that carries `loungeAgentId`;
 * the web keeps it in its own store slice (channelDomain) and always names it
 * after its agent's current name: "{Name}'s Lounge" (the bare "Lounge" while
 * the agent is not loaded), never from the channel name.
 *
 * Everything here is gated by the server's `agent_lounge_v0` flag, and a
 * Guest never gets it (the server answers 403 for them anyway).
 */
import { Sofa } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { useShallow } from "zustand/react/shallow";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useChannelRoom } from "../../hooks/useChannelRoom";
import { useAgentStore } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import { findLoungeAgentId } from "../../store/storedChannel";
import type { AgentLoungeOpenResult, AgentLoungeSummary, Channel } from "../../store/channelStore";
import { useProfileStore } from "../../store/profileStore";
import { useRwFreshnessStore } from "../../store/rwFreshness";
import { AGENT_LOUNGE_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";
import { useMessageStore } from "../../store/messageStore";
import { useThreadStore } from "../../store/threadStore";
import type { FollowedThread } from "../../store/threadStore";
import { sumParentThreadUnreadReplies } from "../../utils/threadUnreadByParent";
import type { ParentThreadUnreadReplies } from "../../utils/threadUnreadByParent";
import { loungeRefAgentName } from "../../utils/loungeRef";
import type { LoungeRefAgent, ResolvedLounge } from "../../utils/loungeRef";
import { resolveAgentDmProfileSource } from "../layout/agentDmProfileSource";
import { showToast } from "../toastBridge";

/** The Lounge's glyph (its sidebar row, the mark on the conversation head's avatar and the Lounge item of its menu). */
export const AgentLoungeIcon = Sofa;

/** The server has Lounges on and this person is not a Guest. Loading or unknown: off. */
export function useAgentLoungeEnabled(): boolean {
  const enabled = useServerFeatureFlag(AGENT_LOUNGE_FLAG_KEY).enabled;
  const isGuest = useServerStore((s) => s.current?.role === "guest");
  return enabled && !isGuest;
}

/**
 * Whether an agent offers a Lounge: not a deleted agent, and not someone's
 * personal assistant (it works for one person; a room for the whole server
 * makes no sense for it).
 */
export function agentOffersLounge(agent: { deletedAt?: string | null; assistantOwnerUserId?: string | null }): boolean {
  return !agent.deletedAt && !agent.assistantOwnerUserId;
}

type LoungeAgent = Parameters<typeof resolveAgentDmProfileSource>[0];

/**
 * The name a Lounge is shown under, outside React: its agent's current
 * display name, or null while the agent is not loaded. Never read from the
 * Lounge's channel name: that is a reserved slug fixed at creation
 * (`_lounge-<agent>-<id4>`), which does not follow a rename.
 */
export function loungeAgentDisplayName(agent: LoungeAgent | undefined): string | null {
  return agent ? resolveAgentDmProfileSource(agent).displayName : null;
}

/** "{Name}'s Lounge" for an agent's name, or the bare "Lounge" while the agent is not loaded. */
export function formatLoungeTitle(formatMessage: IntlShape["formatMessage"], agentName: string | null | undefined): string {
  return agentName
    ? formatMessage({ id: "agent.lounge.title" }, { name: agentName })
    : formatMessage({ id: "agent.lounge.label" });
}

/** "{Name}'s Lounge" for the Lounge of `agentId`, from an agent list (the bare "Lounge" when it does not have the agent). */
export function loungeTitleFromAgents(
  formatMessage: IntlShape["formatMessage"],
  agentId: string,
  agents: readonly (LoungeAgent & { id: string })[],
): string {
  return formatLoungeTitle(formatMessage, loungeAgentDisplayName(agents.find((agent) => agent.id === agentId)));
}

/**
 * "{Name}'s Lounge" for a conversation read from the stores at call time
 * (an event handler's label), or null when it is not a Lounge.
 */
export function loungeTitleNow(
  formatMessage: IntlShape["formatMessage"],
  channelId: string | null | undefined,
): string | null {
  const agentId = findLoungeAgentId(useChannelStore.getState(), channelId);
  if (!agentId) return null;
  return loungeTitleFromAgents(formatMessage, agentId, useAgentStore.getState().agents);
}

/** The name a Lounge is shown under: its agent's display name, null while the agent is not loaded. */
export function useLoungeAgentName(agentId: string | null | undefined): string | null {
  // The name itself, not the agent row: another change to the agent doesn't re-render its Lounge's places.
  return useAgentStore((s) => (
    agentId ? loungeAgentDisplayName(s.agents.find((candidate) => candidate.id === agentId)) : null
  ));
}

/**
 * "{Name}'s Lounge" for the Lounge of `agentId` (null: not a Lounge), the
 * bare "Lounge" while the agent is not loaded.
 */
export function useLoungeTitle(agentId: string | null | undefined): string | null {
  const { formatMessage } = useIntl();
  const name = useLoungeAgentName(agentId);
  return agentId ? formatLoungeTitle(formatMessage, name) : null;
}

/**
 * "{Name}'s Lounge" when `channelId` is a Lounge (its own row, or the agent
 * DM row that carries it), else null. For a place that knows a conversation
 * only by id and a server-sent name (a saved message, an Artifact's home, an
 * Activity row), which for a Lounge is its reserved slug.
 */
export function useLoungeTitleForChannel(channelId: string | null | undefined): string | null {
  const agentId = useChannelStore((s) => findLoungeAgentId(s, channelId));
  return useLoungeTitle(agentId);
}

const NO_CHANNELS: Channel[] = [];

/**
 * useLoungeTitleForChannel for many conversations at once (a list's rows):
 * a function giving "{Name}'s Lounge" for a Lounge's id, null for anything
 * else; a new one as the Lounges, agent DMs or agents change.
 */
export function useLoungeTitleLookup(): (channelId: string | null | undefined) => string | null {
  const { formatMessage } = useIntl();
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const dmlessLounges = useChannelStore((s) => s.dmlessLounges);
  const agents = useAgentStore((s) => s.agents);
  return useCallback((channelId: string | null | undefined) => {
    const agentId = findLoungeAgentId({ channels: NO_CHANNELS, dmChannels, loungeChannels, dmlessLounges }, channelId);
    return agentId ? loungeTitleFromAgents(formatMessage, agentId, agents) : null;
  }, [agents, dmChannels, dmlessLounges, formatMessage, loungeChannels]);
}

/**
 * Whether the server lists Lounges by `listed`: it sends the field on the
 * agent DM row's summary and in the answers of GET / POST /agents/:id/lounge
 * (kept on the Lounge row the store holds). The web then lists a Lounge by it
 * and counts a person's unread there by the threads they follow, whether the
 * server still has people as members of a Lounge (`joined`) or not. An older
 * server sends it nowhere.
 */
export function loungeListedByServer(
  summary: Pick<AgentLoungeSummary, "listed"> | undefined,
  slice: Pick<Channel, "listed"> | undefined,
): boolean {
  return typeof summary?.listed === "boolean" || typeof slice?.listed === "boolean";
}

/**
 * Whether an agent's Lounge has a sidebar row (not one row for every agent):
 * where the server says so (`listed`: you follow a thread there, or are a
 * member), or someone mentioned you there. From an older server, which does
 * not send `listed`: only once you joined it, or were mentioned. `summary` is
 * what the DM list said of this Lounge (findAgentLoungeSummary); `slice` is
 * the Lounge row the store holds, whose `listed` a DM list read settles
 * (hydrateDmChannels) and a thread followed since turns on (markLoungesListed).
 */
export function isAgentLoungeListed(
  summary: Pick<AgentLoungeSummary, "joined" | "listed" | "mentionCount"> | undefined,
  slice: Pick<Channel, "joined" | "listed"> | undefined,
): boolean {
  const listed = loungeListedByServer(summary, slice)
    ? slice?.listed === true || summary?.listed === true
    : slice?.joined === true || summary?.joined === true;
  return listed || (summary?.mentionCount ?? 0) > 0;
}

/** What a Lounge's unread is worked out from, beside what the client holds live: its summary's snapshot and the rules that hold. */
export interface LoungeUnreadSource {
  channelId: string;
  /** The agent DM row's `lounge` summary, as of the last time the DM list was read (0 / false when it sent none). */
  summaryUnread: number;
  summaryMentioned: boolean;
  /** The server lists Lounges by `listed` (loungeListedByServer): this one's unread is that of the threads followed there. */
  listedByServer: boolean;
  /** Still a member of it (`joined`; nobody is once the server ends people's membership): its channel's own unread is theirs too. */
  member: boolean;
}

/** What the client holds live for one Lounge. */
export interface LoungeLiveUnread {
  /** The count and @ the client keeps for the Lounge's own channel, its top-level messages (messageStore); undefined: none. */
  channelUnread: number | undefined;
  channelMention: boolean;
  /**
   * Unread replies in the threads followed there (threadStore's followed
   * list); null until the server has answered that list (rwFreshness
   * `followed.answered`), while it is empty or the copy saved on the last visit.
   */
  threads: ParentThreadUnreadReplies | null;
}

export interface LoungeUnread {
  unread: number;
  mentioned: boolean;
}

const NO_LOUNGE_UNREAD: LoungeUnread = Object.freeze({ unread: 0, mentioned: false });

/**
 * A Lounge's unread and @ as the sidebar shows them, the one place that
 * decides it.
 *
 * Where the server lists by `listed` (`listedByServer`), a person's unread
 * there is that of the threads they follow:
 * - until the followed-thread list has been answered (`live.threads` null),
 *   the summary's snapshot, alone (it already counts those threads, and a
 *   member's channel unread);
 * - from then on the live followed threads instead of the snapshot, never on
 *   top of it: their unread replies, which rise with a reply and fall with a
 *   read. While the person is still a member, the channel's own live count is
 *   added, as the snapshot counted it; for anyone else that count (messages
 *   arriving while the Lounge is open) is not theirs and is left out.
 *
 * From an older server: the channel's live count once the client has one,
 * else the summary.
 */
export function agentLoungeUnread(
  lounge: Pick<LoungeUnreadSource, "summaryUnread" | "summaryMentioned" | "listedByServer" | "member">,
  live: LoungeLiveUnread,
): LoungeUnread {
  if (!lounge.listedByServer) {
    return {
      unread: live.channelUnread ?? lounge.summaryUnread,
      mentioned: live.channelMention || (live.channelUnread === undefined && lounge.summaryMentioned),
    };
  }
  if (!live.threads) return { unread: lounge.summaryUnread, mentioned: lounge.summaryMentioned };
  return {
    unread: live.threads.unread + (lounge.member ? live.channelUnread ?? 0 : 0),
    mentioned: live.threads.mentioned || (lounge.member && live.channelMention),
  };
}

/** What the two stores hold live for a Lounge (agentLoungeUnread's `live`); its threads only where they are its unread. */
export function loungeLiveUnread(
  lounge: Pick<LoungeUnreadSource, "channelId" | "listedByServer">,
  messages: { unreadCounts: Readonly<Record<string, number>>; mentionFlags: Readonly<Record<string, boolean>> },
  threads: { followedThreads: readonly FollowedThread[]; answered: boolean },
): LoungeLiveUnread {
  return {
    channelUnread: messages.unreadCounts[lounge.channelId],
    channelMention: messages.mentionFlags[lounge.channelId] === true,
    threads: lounge.listedByServer && threads.answered
      ? sumParentThreadUnreadReplies(threads.followedThreads, lounge.channelId)
      : null,
  };
}

/** agentLoungeUnread from the stores as they are now: a menu's entry (read when it opens), or inside useLoungeUnreadStores. */
export function agentLoungeUnreadNow(lounge: LoungeUnreadSource): LoungeUnread {
  return agentLoungeUnread(lounge, loungeLiveUnread(lounge, useMessageStore.getState(), {
    followedThreads: useThreadStore.getState().followedThreads,
    answered: useRwFreshnessStore.getState().surfaces.followed.answered,
  }));
}

/**
 * A value worked out from Lounges' unread (agentLoungeUnreadNow), kept
 * current. That unread comes from several stores (messages, followed threads,
 * whether their list was answered): `select` reads them as they are now, and
 * this subscribes to each through it, so the caller renders again only when
 * the value itself changes (compared shallowly), whichever store moved.
 */
export function useLoungeUnreadStores<T>(select: () => T): T {
  const value = useMessageStore(useShallow(select));
  useThreadStore(useShallow(select));
  useRwFreshnessStore(useShallow(select));
  return value;
}

/** agentLoungeUnread for one Lounge, kept current (a row); none without one. */
export function useAgentLoungeUnread(lounge: LoungeUnreadSource | null | undefined): LoungeUnread {
  return useLoungeUnreadStores(() => (lounge ? agentLoungeUnreadNow(lounge) : NO_LOUNGE_UNREAD));
}

/**
 * While a Lounge is the conversation this person has open (ChatPanel, in the
 * main view or a window of its own), this connection is in its room, however
 * it was opened: from its agent's row, a link, a refresh, and again after the
 * socket reconnects (useChannelRoom). Nobody is in a Lounge's room by
 * membership, so without this the messages posted there while it is open
 * would not arrive. Only the open one: a Lounge merely listed in the sidebar
 * is not joined (the replies in its followed threads reach their followers by
 * themselves, and they are its row's count). Nothing for any other channel.
 */
export function useOpenLoungeRoom(channel: Pick<Channel, "id" | "loungeAgentId"> | null | undefined): void {
  useChannelRoom(channel?.loungeAgentId ? channel.id : null);
}

/**
 * Open an agent's Lounge (POST /agents/:id/lounge makes it the first time)
 * and go to it. A failure says so in a toast and stays where it is.
 */
export function useOpenAgentLounge(): (agentId: string) => Promise<void> {
  const openLounge = useChannelStore((s) => s.openLounge);
  const nav = useAppNavigate();
  const { formatMessage } = useIntl();
  return useCallback(async (agentId: string) => {
    let channelId: string;
    try {
      channelId = (await openLounge(agentId)).channel.id;
    } catch {
      showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
      return;
    }
    useProfileStore.getState().closeProfile();
    useThreadStore.getState().closeThread();
    nav.toChannel(channelId);
  }, [formatMessage, nav, openLounge]);
}

/**
 * Go back from an agent's Lounge to your private DM with it: the DM you
 * have, else POST /channels/dm opens one. A failure says so in a toast and
 * stays where it is.
 */
export function useOpenAgentDm(): (agentId: string) => Promise<void> {
  const nav = useAppNavigate();
  const { formatMessage } = useIntl();
  return useCallback(async (agentId: string) => {
    const { dmChannels, openDM } = useChannelStore.getState();
    let dmId = dmChannels.find((dm) => dm.peerType === "agent" && dm.peerId === agentId)?.id;
    if (!dmId) {
      try {
        dmId = (await openDM(agentId)).id;
      } catch {
        showToast({ title: formatMessage({ id: "agent.lounge.openPrivateFailed" }), type: "error" });
        return;
      }
    }
    useProfileStore.getState().closeProfile();
    useThreadStore.getState().closeThread();
    nav.toDm(dmId);
  }, [formatMessage, nav]);
}

/**
 * The agents a `lounge:@<agent>` ref can name (id, current name; deleted
 * agents and personal assistants, which have no Lounge, left out), as a list
 * that changes only when one of those does: an agent's status or activity
 * changing does not hand a message's Markdown a new list (which would parse
 * every message again). None while Lounges are off here or for a Guest
 * (useAgentLoungeEnabled): every Lounge ref then reads as the text written.
 */
export function useLoungeRefAgents(): readonly LoungeRefAgent[] {
  return useLoungeRefAgentList(useAgentLoungeEnabled());
}

function useLoungeRefAgentList(enabled: boolean): readonly LoungeRefAgent[] {
  const key = useAgentStore((s) => !enabled ? "" : s.agents
    .filter(agentOffersLounge)
    .map((agent) => `${agent.id}\t${agent.name}`)
    .join("\n"));
  return useMemo(() => (key
    ? key.split("\n").map((line) => {
      const tab = line.indexOf("\t");
      return { id: line.slice(0, tab), name: line.slice(tab + 1) };
    })
    : []), [key]);
}

/**
 * The name `channelId` is addressed by as a Lounge (`lounge:@<name>`): its
 * agent's current name, or null when it is not a Lounge or its agent is not
 * loaded. A handle, not the display name the Lounge's title shows.
 */
export function useLoungeRefName(channelId: string | null | undefined): string | null {
  const agentId = useChannelStore((s) => findLoungeAgentId(s, channelId));
  return useAgentStore((s) => loungeRefAgentName(s.agents, agentId));
}

/**
 * useLoungeRefName for many conversations at once (a list's rows): the
 * `lounge:@<name>` name of a Lounge's id, null for anything else.
 */
export function useLoungeRefNameLookup(): (channelId: string | null | undefined) => string | null {
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const dmlessLounges = useChannelStore((s) => s.dmlessLounges);
  // Writing a ref, not following one: the name of a Lounge the stores hold, whoever reads it.
  const agents = useLoungeRefAgentList(true);
  return useCallback((channelId: string | null | undefined) => (
    loungeRefAgentName(agents, findLoungeAgentId({ channels: NO_CHANNELS, dmChannels, loungeChannels, dmlessLounges }, channelId))
  ), [agents, dmChannels, dmlessLounges, loungeChannels]);
}

/**
 * The Lounge row a `lounge:@<agent>` ref resolved to, loading it when the
 * reader's stores know it only from the agent's DM row (a Lounge they have not
 * opened here): GET /agents/:id/lounge finds it and never makes one (only opening
 * it from the agent, useOpenAgentLounge, does). No Lounge after all (404
 * agent_lounge_not_found: none, or the reader can't see it) or any other
 * failure says so in a toast and answers null.
 */
export async function ensureLoungeChannel(
  lounge: Pick<ResolvedLounge, "agentId" | "channel">,
  formatMessage: IntlShape["formatMessage"],
): Promise<Channel | null> {
  if (lounge.channel) return lounge.channel;
  let found: AgentLoungeOpenResult | null;
  try {
    found = await useChannelStore.getState().findLounge(lounge.agentId);
  } catch {
    showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
    return null;
  }
  if (!found) {
    showToast({ title: formatMessage({ id: "agent.lounge.notFound" }), type: "error" });
    return null;
  }
  return found.channel;
}
