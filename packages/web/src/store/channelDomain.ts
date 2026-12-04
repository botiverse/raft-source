import { channelTypeSupportsActivityMute } from "@botiverse/raft-shared";
import { sameJsonData } from "../utils/sameJsonData";
import type { DmlessLounge } from "./agentLoungeRequests";
import type { AgentLoungeSummary, ApiChannel, Channel } from "./channelStore";

export interface ChannelDomainState {
  channels: Channel[];
  dmChannels: Channel[];
  /**
   * Agent Lounges (Agent Lounge v0). A Lounge is a public channel on the wire;
   * every reducer here keeps it out of `channels` so no channel list, ⌘K,
   * forward target or browse view can show it. Optional so a state without
   * it reads as having none.
   */
  loungeChannels?: Channel[];
  /**
   * Agent Lounge v0: the Lounges the sidebar lists for this person of agents
   * they have no DM with (the DM list's `lounges`, DmlessLounge). An agent's
   * DM row that carries its Lounge comes first wherever both are read
   * (findAgentLoungeSummary). Absent: none.
   */
  dmlessLounges?: DmlessLounge[];
  /**
   * Agent Lounge v0: per Lounge, the patch clock (`nextPatchSeq`) when this
   * client last saw its person follow a thread there (markLoungesListed). A
   * DM list answer asked before that was worked out before the follow, so it
   * does not unlist the Lounge (hydrateDmChannels); one asked after settles
   * it. Absent: none.
   */
  loungeFollowedAt?: Record<string, number>;
  /**
   * The last GET /channels/dm answer applied: the patch clock its request
   * took, and whether it was the object that names the Lounges of agents
   * with no DM (a server that says `listed`). A new record with every
   * answer, so a read that applied none leaves it as it was. Absent: none yet.
   */
  dmListAnswer?: { seq: number; namesLounges: boolean };
  channelActivity: Record<string, string | null>;
  channelLocalMembership?: Record<string, boolean>;
  /**
   * Per row, the patch-clock value its local data was observed at (#239):
   * see `nextPatchSeq`. A GET /channels answer does not undo a row stamped
   * after that request started (see hydrateChannels). Absent: none.
   */
  channelPatchStamps?: Record<string, number>;
}

let patchClock = 0;

/**
 * The next value of the local patch clock (#239). It only counts up, across
 * servers. A read (GET /channels, a single-row GET) takes one when its request
 * starts; a write that is not a read answer (a mutation result, a socket row)
 * takes one when it applies. A row's stamp is the value its data was observed at.
 */
export function nextPatchSeq(): number {
  patchClock += 1;
  return patchClock;
}

/** The state with `channelId` stamped as observed at `seq` (default: now). */
function stampPatch<S extends ChannelDomainState>(state: S, channelId: string, seq = nextPatchSeq()): S {
  return { ...state, channelPatchStamps: { ...state.channelPatchStamps, [channelId]: seq } };
}

export interface ActivityMuteState {
  activityMuted: boolean;
  muteFromSeq: string | number | null;
  activityMuteSupported?: boolean;
  prefsVersion?: number;
}

export interface MessageDisplayPrefsState {
  collapseLongMessages: boolean;
  prefsVersion?: number;
}

export function normalizeMessageDisplayPrefs(data: unknown): MessageDisplayPrefsState {
  const record = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const prefsVersion = typeof record.prefsVersion === "number"
    && Number.isSafeInteger(record.prefsVersion)
    && record.prefsVersion >= 0
    ? record.prefsVersion
    : undefined;
  return {
    // A missing/legacy payload means the default: long messages render in full.
    collapseLongMessages: record.collapseLongMessages === true,
    ...(prefsVersion === undefined ? {} : { prefsVersion }),
  };
}

export function normalizeActivityMuteState(data: unknown): ActivityMuteState {
  const record = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const muteFromSeq = typeof record.muteFromSeq === "string" || typeof record.muteFromSeq === "number"
    ? record.muteFromSeq
    : null;
  const prefsVersion = typeof record.prefsVersion === "number"
    && Number.isSafeInteger(record.prefsVersion)
    && record.prefsVersion >= 0
    ? record.prefsVersion
    : undefined;
  return {
    activityMuted: record.activityMuted === true,
    muteFromSeq,
    activityMuteSupported: record.activityMuteSupported === true,
    ...(prefsVersion === undefined ? {} : { prefsVersion }),
  };
}

export function activityFrom(channels: ApiChannel[]): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const c of channels) patch[c.id] = c.lastMessageAt ?? null;
  return patch;
}

export function toChannel(c: ApiChannel, defaultType: Channel["type"] = "channel"): Channel {
  // #632 C1: `readState` is wire-only. The adapter has already consumed it by
  // the time we get here, and it must NOT ride the spread into the domain
  // object — otherwise the store holds a second copy of the union the adapter
  // is supposed to be the only interpreter of.
  const {
    lastMessageAt: _drop,
    readState: _rawUnion,
    // The viewer's authority is per viewer and lives in channelAuthorityStore
    // (written by the per-viewer reads themselves): no row carries it, so no
    // row writer (`channel:updated`, a PATCH answer) can set or erase it.
    channelRole: _role,
    channelAdminBasis: _adminBasis,
    channelCapabilities: _capabilities,
    channelAuthorityRevision: _revision,
    type,
    ...rest
  } = c;
  void _drop;
  void _rawUnion;
  void _role;
  void _adminBasis;
  void _capabilities;
  void _revision;
  // One announcement field per row: a patch merged over the stored row
  // (patchRow) must not leave the other source's older value beside it, and
  // keeps the boolean `hasAnnouncement` hint aligned with live pin/unpin writes.
  const announcementFields = rest.announcementArtifactId !== undefined
    ? { announcement: undefined, hasAnnouncement: rest.announcementArtifactId !== null }
    : rest.announcement !== undefined
      ? { announcementArtifactId: undefined, hasAnnouncement: rest.announcement !== null }
      : rest.hasAnnouncement !== undefined
        ? { announcement: undefined, announcementArtifactId: undefined }
        : {};
  return { ...rest, ...announcementFields, type: (type as Channel["type"]) || defaultType };
}

/** An agent's Lounge (Agent Lounge v0): the server names its agent on the row. */
export function isLoungeChannel(channel: { loungeAgentId?: string | null } | null | undefined): boolean {
  return typeof channel?.loungeAgentId === "string" && channel.loungeAgentId.length > 0;
}

/**
 * Whether this person may react to the messages of `channel` (its own
 * timeline): never in an archived one; in a DM or a thread; in a channel they
 * joined (a Guest in its own channel too). A Lounge has no members among
 * people: whoever may post there reacts (`canPost`, absent = may), which is
 * the server's rule for a reaction, and `joined` is not read for it.
 */
export function canReactInChannel(
  channel: Pick<Channel, "type" | "joined" | "canPost" | "archivedAt" | "loungeAgentId"> | null | undefined,
): boolean {
  if (!channel || channel.archivedAt) return false;
  if (channel.type === "dm" || channel.type === "thread") return true;
  return isLoungeChannel(channel) ? channel.canPost !== false : channel.joined === true;
}

/** The Lounge slice with this row merged in (or added). */
function upsertLounge(loungeChannels: Channel[], channel: Channel): Channel[] {
  const exists = loungeChannels.some((c) => c.id === channel.id);
  return exists
    ? replaceRow(loungeChannels, channel.id, (c) => ({ ...c, ...channel }))
    : [...loungeChannels, channel];
}

/**
 * The list with row `id` replaced by `next(row)`, keeping the previous record
 * when its content is unchanged and the previous array when no row changed: a
 * socket flood re-sends rows that did not change (#532), and a new record or
 * array for them re-renders every subscriber.
 */
function replaceRow(list: Channel[], id: string, next: (row: Channel) => Channel): Channel[] {
  let changed = false;
  const result = list.map((row) => {
    if (row.id !== id) return row;
    const replaced = next(row);
    if (sameJsonData(row, replaced)) return row;
    changed = true;
    return replaced;
  });
  return changed ? result : list;
}

/** The activity map with `id` set, or the same map when it already holds that value. */
function withActivity(activity: Record<string, string | null>, id: string, value: string | null): Record<string, string | null> {
  return Object.hasOwn(activity, id) && activity[id] === value ? activity : { ...activity, [id]: value };
}

export function sortChannels(channels: Channel[]): Channel[] {
  const allCh = channels.filter((c) => c.name === "all");
  const rest = channels.filter((c) => c.name !== "all");
  return [...allCh, ...rest];
}

/**
 * A fresh list keeps the previous record for every channel whose content is
 * unchanged, and the previous array when nothing changed: a heavy account
 * reads /channels and /channels/dm more than once at boot, and new records for
 * unchanged channels re-rendered every sidebar row (web perf; as
 * reconcileAgentsList does for agents).
 */
export function reconcileChannelList(prev: Channel[], next: Channel[]): Channel[] {
  const prevById = new Map(prev.map((channel) => [channel.id, channel]));
  const reconciled = next.map((incoming) => {
    const previous = prevById.get(incoming.id);
    return previous && sameJsonData(previous, incoming) ? previous : incoming;
  });
  return reconciled.length === prev.length && reconciled.every((channel, index) => channel === prev[index])
    ? prev
    : reconciled;
}

/** The activity map with these entries, or the same map when none changes. */
function mergeChannelActivity(
  current: ChannelDomainState["channelActivity"],
  incoming: ChannelDomainState["channelActivity"],
): ChannelDomainState["channelActivity"] {
  for (const [id, value] of Object.entries(incoming)) {
    if (current[id] !== value) return { ...current, ...incoming };
  }
  return current;
}

/**
 * Applies a GET /channels answer. `requestSeq` is the patch clock its request
 * took when it started (#239): a row whose local data was observed after that
 * (a create or other mutation result, `channel:updated`, a single-row read
 * started later, a removal) is newer than the answer, so the local state wins
 * for it: the local row stays where the answer has it, one the answer lacks is
 * kept at the end, and a removed one stays removed. Every other row follows
 * the answer, so a channel the server no longer lists goes. (Joins and leaves
 * are not stamped: `channelLocalMembership` covers them.) Omitted: the answer
 * is newer than every local write (a plain hydrate).
 */
export function hydrateChannels(
  state: ChannelDomainState,
  apiChannels: ApiChannel[],
  requestSeq = Number.POSITIVE_INFINITY,
): ChannelDomainState {
  const stamps = state.channelPatchStamps ?? {};
  const isNewer = (id: string) => (stamps[id] ?? 0) > requestSeq;
  const newerIds = Object.keys(stamps).filter(isNewer);
  const answered = newerIds.length > 0 ? apiChannels.filter((c) => !isNewer(c.id)) : apiChannels;
  const channelLocalMembership = reconcileLocalMembership(
    state.channelLocalMembership ?? {},
    answered,
  );
  // GET /channels is not meant to list Lounges; one that does still never
  // reaches the channel list (it goes to the Lounge slice instead).
  const lounges = answered.filter(isLoungeChannel);
  const listed = apiChannels.filter((c) => !isLoungeChannel(c));
  let channels = listed
    .map((c) => (isNewer(c.id)
      ? state.channels.find((local) => local.id === c.id)
      : applyLocalMembership(toChannel(c), channelLocalMembership)))
    .filter((c): c is Channel => c !== undefined);
  if (newerIds.length > 0) {
    const listedIds = new Set(listed.map((c) => c.id));
    channels = [...channels, ...state.channels.filter((c) => isNewer(c.id) && !listedIds.has(c.id))];
  }
  return {
    ...state,
    channels: reconcileChannelList(state.channels, sortChannels(channels)),
    ...(lounges.length > 0
      ? {
        loungeChannels: lounges.reduce(
          (slice, c) => upsertLounge(slice, applyLocalMembership(toChannel(c), channelLocalMembership)),
          state.loungeChannels ?? [],
        ),
      }
      : {}),
    channelActivity: mergeChannelActivity(state.channelActivity, activityFrom(answered)),
    channelLocalMembership,
    // The answer settles every stamp up to its start; only newer ones stay.
    ...(Object.keys(stamps).length > newerIds.length
      ? { channelPatchStamps: Object.fromEntries(newerIds.map((id) => [id, stamps[id]])) }
      : {}),
  };
}

/** `rows` with each row `change` answers replaced by its answer; the same array when it answers none (null). */
function mapRows<T>(rows: T[], change: (row: T) => T | null): T[] {
  let changed = false;
  const next = rows.map((row) => {
    const replaced = change(row);
    if (replaced === null) return row;
    changed = true;
    return replaced;
  });
  return changed ? next : rows;
}

/**
 * Applies a GET /channels/dm answer: its DMs and its Lounges of agents this
 * person has no DM with (`lounges` of readDmListAnswer; null or left out: an
 * older server, which names none, so those are as they were).
 *
 * The answer is the freshest word on where each Lounge is listed: a Lounge
 * row the store holds takes the `listed` its summary has (the agent DM row's,
 * or its entry's), and one with no summary in an answer that names every
 * listed Lounge is not listed. Except where a thread was followed there after
 * the answer was asked for (`requestSeq`, the patch clock its request took;
 * left out: the answer is newer than every local follow): the answer was
 * worked out before that follow, so the Lounge stays listed until a later one.
 */
export function hydrateDmChannels(
  state: ChannelDomainState,
  apiDms: ApiChannel[],
  lounges?: DmlessLounge[] | null,
  requestSeq = Number.POSITIVE_INFINITY,
): ChannelDomainState {
  const followedAt = state.loungeFollowedAt ?? {};
  const followedSince = (loungeId: string) => (followedAt[loungeId] ?? 0) > requestSeq;
  const keepFollowed = <T extends AgentLoungeSummary>(summary: T): T => (
    summary.listed === false && followedSince(summary.channelId) ? { ...summary, listed: true } : summary
  );
  const fetched = apiDms.map((c) => {
    const dm = toChannel(c, "dm");
    const lounge = dm.lounge && keepFollowed(dm.lounge);
    return lounge === dm.lounge ? dm : { ...dm, lounge };
  });
  const dmless = lounges?.map((entry) => {
    const lounge = keepFollowed(entry.lounge);
    return lounge === entry.lounge ? entry : { ...entry, lounge };
  });
  const said = new Map<string, boolean>();
  for (const summary of [...fetched.map((dm) => dm.lounge), ...(dmless ?? []).map((entry) => entry.lounge)]) {
    if (typeof summary?.listed === "boolean") said.set(summary.channelId, summary.listed);
  }
  const loungeChannels = state.loungeChannels && mapRows(state.loungeChannels, (row) => {
    const listed = said.get(row.id) ?? (dmless && typeof row.listed === "boolean" && !followedSince(row.id) ? false : row.listed);
    return listed === row.listed ? null : { ...row, listed };
  });
  const fetchedIds = new Set(fetched.map((c) => c.id));
  const localOnly = state.dmChannels.filter((c) => !fetchedIds.has(c.id));
  const stillNewer = Object.entries(followedAt).filter(([, seq]) => seq > requestSeq);
  return {
    ...state,
    dmChannels: reconcileChannelList(state.dmChannels, [...fetched, ...localOnly]),
    // The same list as before keeps its array: nothing that reads it renders again.
    ...(dmless && !sameJsonData(state.dmlessLounges ?? [], dmless) ? { dmlessLounges: dmless } : {}),
    ...(loungeChannels && loungeChannels !== state.loungeChannels ? { loungeChannels } : {}),
    // The answer settles every follow up to its request; only newer ones are kept.
    ...(stillNewer.length < Object.keys(followedAt).length ? { loungeFollowedAt: Object.fromEntries(stillNewer) } : {}),
    dmListAnswer: { seq: requestSeq, namesLounges: Array.isArray(lounges) },
    channelActivity: mergeChannelActivity(state.channelActivity, activityFrom(apiDms)),
  };
}

export function patchChannel(
  state: ChannelDomainState,
  apiChannel: ApiChannel,
  defaultType: Channel["type"] = "channel",
  /** For a read answer: the patch clock its request took (`nextPatchSeq`). Default: now. */
  observedSeq?: number,
): ChannelDomainState {
  return patchRow(stampPatch(state, apiChannel.id, observedSeq), apiChannel, defaultType);
}

function patchRow(
  state: ChannelDomainState,
  apiChannel: ApiChannel,
  defaultType: Channel["type"],
): ChannelDomainState {
  const channel = toChannel(apiChannel, apiChannel.type === "dm" ? "dm" : defaultType);
  const channelWithMembership = applyLocalMembership(channel, state.channelLocalMembership ?? {});
  const nextActivity = apiChannel.lastMessageAt ?? state.channelActivity[channel.id] ?? null;
  // A Lounge, or a row already kept as one (a later patch may leave the
  // field off), goes to the Lounge slice and never into `channels`.
  if (channelWithMembership.type !== "dm" && (
    isLoungeChannel(channelWithMembership)
    || (state.loungeChannels ?? []).some((c) => c.id === channelWithMembership.id)
  )) {
    return {
      ...state,
      channels: state.channels.some((c) => c.id === channelWithMembership.id)
        ? state.channels.filter((c) => c.id !== channelWithMembership.id)
        : state.channels,
      loungeChannels: upsertLounge(state.loungeChannels ?? [], channelWithMembership),
      channelActivity: withActivity(state.channelActivity, channelWithMembership.id, nextActivity),
    };
  }
  if (channelWithMembership.type === "dm") {
    const exists = state.dmChannels.some((c) => c.id === channelWithMembership.id);
    const isSyntheticBareDmRow = /^dm:/iu.test(apiChannel.name)
      && channelWithMembership.peerType === undefined
      && channelWithMembership.peerId === undefined;
    if (isSyntheticBareDmRow && !exists) {
      // A bare DB row (channel:updated) has no peer metadata; never append a synthetic dm:... row.
      return state;
    }
    return {
      ...state,
      dmChannels: exists
        ? replaceRow(state.dmChannels, channelWithMembership.id, (row) => {
          if (isSyntheticBareDmRow) {
            return {
              ...row,
              ...channelWithMembership,
              name: row.name,
              ...(row.lounge !== undefined && channelWithMembership.lounge === undefined ? { lounge: row.lounge } : {}),
            };
          }
          // Only the DM list carries the agent's Lounge (`lounge`): a single row without it keeps the one the list gave.
          return channelWithMembership.lounge === undefined && row.lounge
            ? { ...channelWithMembership, lounge: row.lounge }
            : channelWithMembership;
        })
        : [...state.dmChannels, channelWithMembership],
      channelActivity: withActivity(state.channelActivity, channelWithMembership.id, nextActivity),
    };
  }

  const hiddenAllChannel = channelWithMembership.name === "all" && channelWithMembership.type === "private";
  if (hiddenAllChannel) {
    const { [channelWithMembership.id]: _removed, ...channelActivity } = state.channelActivity;
    void _removed;
    return {
      ...state,
      channels: state.channels.filter((c) => c.id !== channelWithMembership.id),
      channelActivity,
    };
  }

  const exists = state.channels.some((c) => c.id === channelWithMembership.id);
  const channels = exists
    ? replaceRow(state.channels, channelWithMembership.id, (c) => ({ ...c, ...channelWithMembership }))
    : [...state.channels, channelWithMembership];
  return {
    ...state,
    // An unchanged row keeps the list as it was (already sorted).
    channels: channels === state.channels ? channels : sortChannels(channels),
    channelActivity: withActivity(state.channelActivity, channelWithMembership.id, nextActivity),
  };
}

export function removeChannel(
  state: ChannelDomainState,
  channelId: string,
  opts?: { includeDm?: boolean; observedSeq?: number },
): ChannelDomainState {
  const { [channelId]: _removed, ...channelActivity } = state.channelActivity;
  void _removed;
  return {
    ...stampPatch(state, channelId, opts?.observedSeq),
    channels: state.channels.filter((c) => c.id !== channelId),
    dmChannels: opts?.includeDm === false ? state.dmChannels : state.dmChannels.filter((c) => c.id !== channelId),
    ...(state.loungeChannels ? { loungeChannels: state.loungeChannels.filter((c) => c.id !== channelId) } : {}),
    channelActivity,
  };
}

export function touchChannelActivity(
  state: ChannelDomainState,
  channelId: string,
  lastMessageAt: string | null,
): ChannelDomainState {
  return {
    ...state,
    channelActivity: { ...state.channelActivity, [channelId]: lastMessageAt },
  };
}

export function refreshExistingDm(
  state: ChannelDomainState,
  channelId: string,
  lastMessageAt: string,
): ChannelDomainState {
  const existing = state.dmChannels.find((c) => c.id === channelId);
  if (!existing) return state;
  return {
    ...state,
    dmChannels: [existing, ...state.dmChannels.filter((c) => c.id !== channelId)],
    channelActivity: { ...state.channelActivity, [channelId]: lastMessageAt },
  };
}

export function applyActivityMuteState(
  state: ChannelDomainState,
  channelId: string,
  muteState: ActivityMuteState,
): ChannelDomainState {
  const apply = (channel: Channel) => {
    if (channel.id !== channelId) return channel;
    if (isStaleActivityMutePatch(channel, muteState)) return channel;
    const activityMuteSupported = muteState.activityMuteSupported ?? channel.activityMuteSupported;
    // The answer a channel already holds (every open re-reads it) changes nothing.
    if (
      channel.activityMuted === muteState.activityMuted
      && channel.muteFromSeq === muteState.muteFromSeq
      && channel.activityMuteSupported === activityMuteSupported
      && (muteState.prefsVersion === undefined || channel.prefsVersion === muteState.prefsVersion)
    ) return channel;
    return {
      ...channel,
      activityMuted: muteState.activityMuted,
      muteFromSeq: muteState.muteFromSeq,
      activityMuteSupported,
      ...(muteState.prefsVersion === undefined ? {} : { prefsVersion: muteState.prefsVersion }),
    };
  };
  return applyToChannelCollections(state, apply);
}

export function matchesActivityMuteState(
  channel: Pick<Channel, "activityMuted" | "muteFromSeq" | "prefsVersion"> | undefined,
  muteState: ActivityMuteState,
) {
  return channel?.activityMuted === muteState.activityMuted
    && (channel.muteFromSeq ?? null) === muteState.muteFromSeq
    && channel.prefsVersion === muteState.prefsVersion;
}

export function applyMessageDisplayPrefsState(
  state: ChannelDomainState,
  channelId: string,
  prefs: MessageDisplayPrefsState,
): ChannelDomainState {
  const apply = (channel: Channel) => {
    if (channel.id !== channelId) return channel;
    if (isStaleMessageDisplayPrefsPatch(channel, prefs)) return channel;
    if (
      channel.collapseLongMessages === prefs.collapseLongMessages
      && (prefs.prefsVersion === undefined || channel.displayPrefsVersion === prefs.prefsVersion)
    ) return channel;
    return {
      ...channel,
      collapseLongMessages: prefs.collapseLongMessages,
      ...(prefs.prefsVersion === undefined ? {} : { displayPrefsVersion: prefs.prefsVersion }),
    };
  };
  return applyToChannelCollections(state, apply);
}

export function matchesMessageDisplayPrefsState(
  channel: Pick<Channel, "collapseLongMessages" | "displayPrefsVersion"> | undefined,
  prefs: MessageDisplayPrefsState,
) {
  return channel?.collapseLongMessages === prefs.collapseLongMessages
    && channel.displayPrefsVersion === prefs.prefsVersion;
}

export function canToggleActivityMute(
  channel: Pick<Channel, "type" | "joined" | "activityMuted" | "activityMuteSupported" | "loungeAgentId"> | undefined,
) {
  // A DM: the server decides which DMs can be muted (a DM with an App bot) and
  // says so in `activityMuteSupported`; it is not recomputed here. A stored
  // mute keeps its Unmute even when the DM no longer qualifies (its bot was
  // removed), so a mute can always be undone.
  if (channel?.type === "dm") return channel.activityMuteSupported === true || channel.activityMuted === true;
  // A Lounge has no Mute: a person follows threads there and it has no unread
  // of its own to hold back. One muted before keeps its Unmute, as a DM does.
  if (isLoungeChannel(channel)) return channel?.activityMuted === true;
  // Channel-type eligibility is the shared contract (`@botiverse/raft-shared`); the
  // `joined` requirement is client-side only. Both halves must hold.
  return channelTypeSupportsActivityMute(channel?.type)
    && channel?.joined === true;
}

/**
 * This person follows a thread in each of these conversations now. For an
 * agent's Lounge the server lists by `listed` (the field is there, false),
 * that lists it: `listed` turns true on its summary (the agent DM row's, or
 * the one of an agent with no DM) and on the Lounge row the store holds,
 * without waiting for the DM list to be read again. Nothing for any other
 * conversation, and nothing from an older server, which sends no `listed` to
 * turn. `followedSeq`: the follow happened just now, at this value of the
 * patch clock; it is kept for each Lounge among them (`loungeFollowedAt`), so
 * a DM list answer asked before it does not unlist the Lounge. The same state
 * when nothing changes.
 */
export function markLoungesListed<S extends ChannelDomainState>(state: S, channelIds: readonly string[], followedSeq?: number): S {
  if (channelIds.length === 0) return state;
  const followedIn = new Set(channelIds);
  const lounges = new Set<string>();
  const turn = <T extends { listed?: boolean }>(loungeId: string, at: T): T | null => {
    if (!followedIn.has(loungeId)) return null;
    lounges.add(loungeId);
    return at.listed === false ? { ...at, listed: true } : null;
  };
  const dmChannels = mapRows(state.dmChannels, (dm) => {
    const lounge = dm.lounge && turn(dm.lounge.channelId, dm.lounge);
    return lounge ? { ...dm, lounge } : null;
  });
  const loungeChannels = state.loungeChannels && mapRows(state.loungeChannels, (row) => turn(row.id, row));
  const dmlessLounges = state.dmlessLounges && mapRows(state.dmlessLounges, (entry) => {
    const lounge = turn(entry.lounge.channelId, entry.lounge);
    return lounge ? { ...entry, lounge } : null;
  });
  const stamped = followedSeq !== undefined && lounges.size > 0;
  if (!stamped && dmChannels === state.dmChannels && loungeChannels === state.loungeChannels && dmlessLounges === state.dmlessLounges) return state;
  return {
    ...state,
    dmChannels,
    ...(loungeChannels ? { loungeChannels } : {}),
    ...(dmlessLounges ? { dmlessLounges } : {}),
    ...(stamped ? { loungeFollowedAt: { ...state.loungeFollowedAt, ...Object.fromEntries([...lounges].map((id) => [id, followedSeq])) } } : {}),
  };
}

export function setLocalChannelMembership(
  state: ChannelDomainState,
  channelId: string,
  joined: boolean,
): ChannelDomainState {
  const channelLocalMembership = {
    ...state.channelLocalMembership,
    [channelId]: joined,
  };
  return {
    ...state,
    channels: state.channels.map((channel) =>
      channel.id === channelId ? { ...channel, joined } : channel,
    ),
    ...(state.loungeChannels
      ? {
        loungeChannels: state.loungeChannels.map((channel) =>
          channel.id === channelId ? { ...channel, joined } : channel,
        ),
      }
      : {}),
    channelLocalMembership,
  };
}

/**
 * One channel's change applied to every collection it can be in. A collection
 * none of whose rows changed keeps its array, and a patch that changed no row
 * returns the state it was given: every mounted message row reads these arrays
 * (MessageItem), so a new array for the same rows rendered all of them again
 * on each channel open (task #441).
 */
function applyToChannelCollections(
  state: ChannelDomainState,
  apply: (channel: Channel) => Channel,
): ChannelDomainState {
  const applyTo = (list: Channel[]) => {
    let changed = false;
    const next = list.map((channel) => {
      const applied = apply(channel);
      if (applied !== channel) changed = true;
      return applied;
    });
    return changed ? next : list;
  };
  const channels = applyTo(state.channels);
  const dmChannels = applyTo(state.dmChannels);
  const loungeChannels = state.loungeChannels ? applyTo(state.loungeChannels) : state.loungeChannels;
  if (channels === state.channels && dmChannels === state.dmChannels && loungeChannels === state.loungeChannels) return state;
  return {
    ...state,
    channels,
    dmChannels,
    ...(state.loungeChannels ? { loungeChannels } : {}),
  };
}

function isStaleActivityMutePatch(channel: Channel, muteState: ActivityMuteState) {
  return channel.prefsVersion !== undefined
    && muteState.prefsVersion !== undefined
    && muteState.prefsVersion < channel.prefsVersion;
}

function isStaleMessageDisplayPrefsPatch(channel: Channel, prefs: MessageDisplayPrefsState) {
  return channel.displayPrefsVersion !== undefined
    && prefs.prefsVersion !== undefined
    && prefs.prefsVersion < channel.displayPrefsVersion;
}

function applyLocalMembership(
  channel: Channel,
  channelLocalMembership: Record<string, boolean>,
): Channel {
  if (channelLocalMembership[channel.id] === undefined) return channel;
  return { ...channel, joined: channelLocalMembership[channel.id] };
}

function reconcileLocalMembership(
  channelLocalMembership: Record<string, boolean>,
  apiChannels: ApiChannel[],
): Record<string, boolean> {
  let next = channelLocalMembership;
  for (const apiChannel of apiChannels) {
    const localJoined = next[apiChannel.id];
    if (localJoined === undefined || apiChannel.joined !== localJoined) continue;
    if (next === channelLocalMembership) next = { ...channelLocalMembership };
    delete next[apiChannel.id];
  }
  return next;
}
